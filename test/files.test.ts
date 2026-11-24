import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { chatBody } from '../src/api/chat.js';
import { maxUploadBytes, mimeFor, uploadExtensions, uploadFile, uploadName } from '../src/api/files.js';
import { Http } from '../src/api/http.js';
import { SessionStore, SITE } from '../src/auth/cookies.js';
import { completeAttachment } from '../src/chat/attachments.js';
import { loadConfig, setConfig, updateConfig } from '../src/config.js';
import { expandAttachment, prepareAttachment, uniqueAttachments, workspacePath } from '../src/util/attachments.js';
import { saveWorkspace } from '../src/util/workspace.js';

const scratch: string[] = [];
const signal = new AbortController().signal;

async function tmp() {
  await mkdir('.tmp-test', { recursive: true });
  const dir = await mkdtemp(resolve('.tmp-test', 'files-'));
  scratch.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(scratch.splice(0).map(dir => rm(dir, { force: true, recursive: true })));
});

test('names allowed files by their last extension, adds .txt to other text, and maps MIME types', () => {
  for (const ext of uploadExtensions) expect(uploadName('src/file.' + ext.toUpperCase(), true)).toBe('src/file.' + ext.toUpperCase());
  expect(uploadName('Makefile', true)).toBe('Makefile.txt');
  expect(uploadName('src/Foo.txt.cs', true)).toBe('src/Foo.txt.cs.txt');
  expect(uploadName('scan.PDF', false)).toBe('scan.PDF');
  expect(() => uploadName('movie.mp4', false)).toThrow("Cannot attach movie.mp4: binary files other than images, PDF, DOCX and XLSX aren't supported.");
  expect(Object.fromEntries(['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'docx', 'xlsx', 'json', 'ts', 'bin']
    .map(ext => [ext, mimeFor('a.txt.' + ext.toUpperCase())]))).toEqual({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', json: 'application/json',
    ts: 'text/plain', bin: 'text/plain',
  });
});

test('validates local workspace paths, bytes, binary content, and final-name collisions', () => {
  const base = resolve('.tmp-test', 'inside');
  expect(workspacePath(base, join(base, 'src', 'main.ts'))).toBe('src/main.ts');
  expect(workspacePath(base, resolve(base, '..', 'outside', 'main.ts'))).toBe('main.ts');
  expect(() => workspacePath(base, join(base, 'CON.txt'))).toThrow('Unsafe attachment path: CON.txt');
  const text = prepareAttachment('a.cs', Buffer.from('€😊'), base);
  expect(text).toMatchObject({ name: 'a.cs.txt', chars: 3 });
  expect(() => uniqueAttachments([text, prepareAttachment('a.cs.txt', Buffer.from('second'), base)]))
    .toThrow('Two attachments would both be named a.cs.txt.');
  expect(() => prepareAttachment('fake.ts', new Uint8Array([0]), base)).toThrow('binary files other than images');
  expect(prepareAttachment('image.png', new Uint8Array([0]), base).chars).toBe(4000);
  expect(prepareAttachment('scan.pdf', new Uint8Array([0]), base).chars).toBe(4000);
  expect(prepareAttachment('sheet.xlsx', new Uint8Array(maxUploadBytes), base).bytes.byteLength).toBe(maxUploadBytes);
  expect(() => prepareAttachment('large.txt', new Uint8Array(maxUploadBytes + 1), base))
    .toThrow("large.txt is 5.0 MB; the site's limit is 5 MB per file.");
});

test('POSTs multipart with both filenames, session cookies and no bearer, and hides the key', async () => {
  const dir = await tmp();
  const session = new SessionStore(join(dir, 'session'));
  await session.jar.setCookie('fixture=upload-cookie; Secure; Path=/', SITE);
  session.setToken('header.' + Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 1000 })).toString('base64url') + '.signature');
  const key = 'fixture-upload-key';
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe(SITE + '/api/files/upload');
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('cookie')).toBe('fixture=upload-cookie');
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('origin')).toBe(SITE);
    expect(headers.get('referer')).toBe(SITE + '/chat');
    const form = await new Response(init?.body).formData();
    expect([...form.keys()]).toEqual(['file', 'fileName']);
    expect(form.get('fileName')).toBe('src/report.PDF');
    const blob = form.get('file') as File;
    expect([blob.name, blob.type, await blob.text()]).toEqual(['src/report.PDF', 'application/pdf', 'pdf']);
    return Response.json({ key, fileName: blob.name, fileType: blob.type, fileSize: 3, success: true, pdf: { pageCount: 2 } });
  });
  const http = new Http(session, signal, fetcher);
  expect(await uploadFile(http, { name: 'src/report.PDF', bytes: Buffer.from('pdf') })).toEqual({
    key, name: 'src/report.PDF', mimeType: 'application/pdf', size: 3, pdfPages: 2,
  });
  expect(http.redact(key)).toBe('[redacted]');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test.each([
  [400, { error: 'Unsupported fixture-secret file' }, 'USAGE', 'The site rejected test.txt: Unsupported [redacted] file'],
  [400, {}, 'API_ERROR', 'Upload failed (HTTP 400).'],
  [503, {}, 'API_ERROR', 'Upload failed (HTTP 503).'],
  [200, { key: 3 }, 'SITE_CHANGED', 'The upload reply had no file key.'],
  [200, {}, 'SITE_CHANGED', 'The upload reply had no file key.'],
] as const)('maps upload response %d (%j)', async (status, response, code, message) => {
  const dir = await tmp();
  const http = new Http(new SessionStore(join(dir, 'session')), signal, async () => Response.json(response, { status }));
  http.hide('fixture-secret');
  await expect(uploadFile(http, { name: 'test.txt', bytes: new Uint8Array() })).rejects.toMatchObject({ code, message });
});

test('retries an upload once through the shared 401 recovery path', async () => {
  const dir = await tmp();
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ key: 'fixture-key' }));
  const http = new Http(new SessionStore(join(dir, 'session')), signal, fetcher);
  http.recover = vi.fn(async () => {});
  await uploadFile(http, { name: 'test.txt', bytes: new Uint8Array() });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(http.recover).toHaveBeenCalledTimes(1);
  for (const [, init] of fetcher.mock.calls) expect(new Headers(init?.headers).has('authorization')).toBe(false);
});

test('serializes ordered file parts before text and preserves the no-file wire body', () => {
  const request = { model: 'fixture', effort: 'low', prompt: 'text', thread: 'thread', web: true } as const;
  const body = chatBody(request);
  const old = {
    id: 'thread', proposedNewAssistantId: body.proposedNewAssistantId, model: 'fixture',
    message: { role: 'user', messageId: body.message.messageId, parts: [{ type: 'text', text: 'text' }] },
    enabledTools: ['web_search'], tutorMode: false, imageSize: '1:1', reasoningEffort: 'low', mcpOverrides: {},
    trigger: 'submit-message',
  };
  expect(JSON.stringify(body)).toBe(JSON.stringify(old));
  const files = [
    { key: 'first', mimeType: 'text/plain', filename: 'src/Foo.cs.txt' },
    { key: 'second', mimeType: 'image/png', filename: 'photo.png' },
  ];
  expect(chatBody({ ...request, files }).message.parts).toEqual([
    ...files.map(({ key, ...file }) => ({ type: 'file', data: key, ...file })), { type: 'text', text: 'text' },
  ]);
});

test('expands only tracked folder files, skips binary and oversize files and caps expansion at 50', async () => {
  const dir = await tmp();
  const nested = join(dir, 'tracked');
  await mkdir(nested);
  await writeFile(join(dir, '.git'), 'stubbed discovery boundary');
  await writeFile(join(nested, 'Foo.cs'), 'read me');
  await writeFile(join(nested, 'extra.txt'), 'untracked');
  await writeFile(join(nested, 'a.bin'), Buffer.from([0, 1]));
  await writeFile(join(nested, 'large.log'), Buffer.alloc(6 * 1024 * 1024));
  const git = vi.fn(async (_cwd: string, args: string[]) => args[0] === 'rev-parse' ? dir
    : ['tracked/Foo.cs', 'tracked/a.bin', 'tracked/large.log', ''].join('\0'));
  const warn = vi.fn();
  const files = await expandAttachment(dir, nested, warn, signal, git);
  expect(files?.map(({ file }) => file.name)).toEqual(['tracked/Foo.cs.txt']);
  expect(git).toHaveBeenLastCalledWith(dir, ['--literal-pathspecs', 'ls-files', '-z', '--', 'tracked'], signal);
  expect(warn).toHaveBeenCalledExactlyOnceWith('· skipped 2 files: tracked/a.bin (binary), tracked/large.log (6.0 MB)');
  git.mockImplementation(async (_cwd, args) => args[0] === 'rev-parse' ? dir
    : Array.from({ length: 51 }, (_, index) => 'tracked/' + index + '.ts\0').join(''));
  await expect(expandAttachment(dir, nested, warn, signal, git))
    .rejects.toThrow('tracked has 51 tracked files (limit 50); attach a smaller folder.');
  git.mockImplementation(async () => '');
  await expect(expandAttachment(dir, nested, warn, signal, git))
    .rejects.toThrow("tracked isn't in a git repository; attach its files individually.");
});

test('completes paths in messages and attach commands, and uses staged files for detach', async () => {
  const base = await tmp();
  const dir = join(base, 'src');
  await mkdir(dir);
  await writeFile(join(dir, 'hello.ts'), '');
  await writeFile(join(base, 'some notes.txt'), '');
  const staged = [{ absolute: join(dir, 'hello.ts'), path: 'src/hello.ts', name: 'src/hello.ts', size: 0 }];
  const complete = (line: string) => completeAttachment(line, base, staged, text => text);
  expect(complete('look @sr')).toEqual(['look @src/']);
  expect(complete('look @src/he')).toEqual(['look @src/hello.ts']);
  expect(complete('/attach "some n')).toEqual(['/attach "some notes.txt"']);
  expect(complete('/detach src/he')).toEqual(['/detach src/hello.ts']);
  expect(complete('/detach some')).toEqual([]);
  expect(complete('a@b.c')).toBeUndefined();
});

test('simultaneous config updates preserve both preferences', async () => {
  const configFile = join(await tmp(), 'config.json');
  await Promise.all([
    updateConfig(configFile, config => { config.chat.autopull = true; }),
    updateConfig(configFile, config => setConfig(config, 'defaults.web', 'true')),
  ]);
  expect(await loadConfig(configFile)).toMatchObject({ chat: { autopull: true }, defaults: { web: true } });
});

test('concurrent workspace pulls publish complete separate files and rename around an existing directory', async () => {
  const base = await tmp();
  const destination = { base, id: 'file-thread', title: '', to: 'output' };
  await mkdir(join(base, 'output', 'report.md'), { recursive: true });
  const pull = (versionId: string) => saveWorkspace(
    { downloadVersion: async id => Buffer.from(id) },
    [{ path: 'report.md', versionId }], destination, vi.fn(), vi.fn(),
  );
  const results = await Promise.all([pull('first'), pull('second')]);
  expect(results.flatMap(result => result.saved.map(file => file.savedAs)).sort()).toEqual(['report (2).md', 'report (3).md']);
  expect((await Promise.all(['report (2).md', 'report (3).md'].map(name => readFile(join(base, 'output', name), 'utf8'))))
    .sort()).toEqual(['first', 'second']);
});
