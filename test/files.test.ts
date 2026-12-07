import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fromJSON, toJSON } from 'seroval';
import { afterEach, expect, test, vi } from 'vitest';
import { chatBody } from '../src/api/chat.js';
import { Discovery, getCachedEndpoints } from '../src/api/discovery.js';
import { maxUploadBytes, mimeFor, uploadFile, uploadName } from '../src/api/files.js';
import { Http } from '../src/api/http.js';
import { SessionStore, SITE, SSO } from '../src/auth/cookies.js';
import { Auth } from '../src/auth/session.js';
import { completeAttachment } from '../src/chat/attachments.js';
import { defaults, loadConfig, setConfig, updateConfig } from '../src/config.js';
import { paths } from '../src/paths.js';
import { expandAttachment, prepareAttachment, uniqueAttachments, workspacePath } from '../src/util/attachments.js';
import { pullPath } from '../src/util/files.js';
import { saveWorkspace } from '../src/util/workspace.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, link: vi.fn(fs.link) };
});

const scratch: string[] = [];
const signal = new AbortController().signal;

async function tmp() {
  await mkdir('.tmp-test', { recursive: true });
  const dir = await mkdtemp(resolve('.tmp-test', 'files-'));
  scratch.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(dir => rm(dir, { force: true, recursive: true })));
});

test('names allowed files by their last extension, adds .txt to other text, and maps MIME types', () => {
  const allowed = ('md mdx txt csv tsv log tex js jsx ts tsx py java c cpp go rs php rb swift kt dart sql sh toml ini vue svelte css ' +
    'scss html xml json yaml yml docx xlsx pdf png jpg jpeg gif webp').split(' ');
  for (const ext of allowed) expect(uploadName('src/file.' + ext.toUpperCase(), true)).toBe('src/file.' + ext.toUpperCase());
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
  expect(prepareAttachment('image.png', new Uint8Array([0]), base)).toMatchObject({ chars: 0, mime: 'image/png' });
  expect(prepareAttachment('scan.pdf', new Uint8Array([0]), base)).toMatchObject({ chars: 0, mime: 'application/pdf' });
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

test('expands only tracked folder files, skips binary and oversize files and caps expansion at 10', async () => {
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
    : Array.from({ length: 11 }, (_, index) => 'tracked/' + index + '.ts\0').join(''));
  await expect(expandAttachment(dir, nested, warn, signal, git))
    .rejects.toMatchObject({ code: 'USAGE',
      message: 'tracked has 11 tracked files; the site accepts at most 10 files per message. Attach a smaller folder or individual files.' });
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

test('workspace pull falls back to an exclusive copy when hard links are denied', async () => {
  const base = await tmp();
  const target = join(base, 'report.md');
  const denied = Object.assign(new Error('Hard links unavailable'), { code: 'EPERM' });
  vi.mocked(link).mockImplementationOnce(async (_temp, path) => {
    // Another writer claims the leaf after the existence check but before the fallback.
    await writeFile(path, 'raced', { flag: 'wx' });
    throw denied;
  }).mockRejectedValueOnce(denied);
  const result = await saveWorkspace(
    { downloadVersion: async () => Buffer.from('new') }, [{ path: 'report.md', versionId: 'v' }],
    { base, id: 'fixture', title: '', to: '.' }, vi.fn(), vi.fn(),
  );
  expect(result.saved.map(file => file.savedAs)).toEqual(['report (2).md']);
  expect(await readFile(target, 'utf8')).toBe('raced');
  expect(await readFile(join(base, 'report (2).md'), 'utf8')).toBe('new');
});

test.each([
  ['a'.repeat(250) + '.txt', 'a'.repeat(247) + ' (2).txt'],
  ['a'.repeat(247) + '😀x.md', 'a'.repeat(247) + ' (2).md'],
])('workspace pull shortens a long conflicting basename without splitting UTF-16 pairs (%#)', async (name, renamed) => {
  const base = await tmp();
  const folder = join(base, 'sub');
  await mkdir(folder);
  await writeFile(join(folder, name), 'kept');
  const result = await saveWorkspace(
    { downloadVersion: async () => Buffer.from('new') }, [{ path: 'sub/' + name, versionId: 'v' }],
    { base, id: 'fixture', title: '', to: '.' }, vi.fn(), vi.fn(),
  );
  expect(result.saved.map(file => file.savedAs)).toEqual(['sub/' + renamed]);
  expect(await readFile(join(folder, name), 'utf8')).toBe('kept');
  expect(await readFile(join(folder, renamed), 'utf8')).toBe('new');
});

test.each(['CONIN$', 'conin$.log', 'CONOUT$', 'sub/conOut$.Md'])('rejects reserved pull paths (%s)', path => {
  expect(pullPath(resolve('.tmp-test'), path)).toBeUndefined();
});

const workspaceId = '1'.repeat(64);
async function workspaceDiscovery(fetcher: typeof fetch) {
  const dir = await tmp();
  vi.stubEnv('KAI_HOME', dir);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  const storage = paths();
  await writeFile(storage.endpoints, JSON.stringify({
    bundle: 'index-fixture.js', checkedAt: Date.now(), discoveredAt: Date.now(),
    fns: { quota: '2'.repeat(64), estimates: '3'.repeat(64) }, candidates: [workspaceId],
  }));
  const keychain = { get: vi.fn(async () => 'fixture-password'), save: vi.fn(), forget: vi.fn() };
  const config = defaults();
  config.auth.username = 'fixture-user';
  const auth = new Auth(storage, config, keychain, signal, vi.fn(), fetcher);
  await auth.load();
  return { discovery: new Discovery(storage.endpoints, auth.http), keychain, storage };
}

test.each([true, false])('a workspace hint 401 uses only cookie recovery (SSO succeeds: %s)', async ssoSucceeds => {
  const attempts: string[] = [];
  let recovered = false;
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/_serverFn/' + workspaceId) {
      const { data } = fromJSON(JSON.parse(url.searchParams.get('payload')!)) as { data: { threadId: string } };
      attempts.push(data.threadId);
      if (data.threadId === 'older-chat' && !recovered) return new Response(null, { status: 401 });
      return Response.json(toJSON({ result: data.threadId === 'older-chat'
        ? [{ path: 'report.md', versionId: 'v1', kind: 'text' }] : [] }).t);
    }
    if (url.pathname === '/api/auth/sign-in/sso') {
      return Response.json({ url: SSO + '/fixture-login' });
    }
    if (url.pathname === '/fixture-login' && init?.method !== 'POST') {
      return ssoSucceeds ? new Response(null, { status: 302, headers: { location: SITE + '/chat' } }) : new Response();
    }
    if (url.pathname === '/chat') return new Response(null, { headers: { 'set-cookie': 'session=new; Secure; Path=/' } });
    if (url.pathname === '/api/auth/get-session') {
      recovered = true;
      return Response.json({ user: { name: 'Fixture' } });
    }
    throw new Error('Unexpected request during workspace discovery');
  });
  const { discovery, storage, keychain } = await workspaceDiscovery(fetcher);
  const result = discovery.findWorkspaceFn(['older-chat', 'empty-chat'], signal);
  if (ssoSucceeds) {
    await expect(result).resolves.toBe(workspaceId);
    expect((await getCachedEndpoints(storage.endpoints))?.fns.workspaceFiles).toBe(workspaceId);
  } else await expect(result).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(attempts).toEqual(['older-chat', 'empty-chat', ...(ssoSucceeds ? ['older-chat'] : [])]);
  expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/api/auth/sign-in/sso'))).toHaveLength(1);
  expect(keychain.get).not.toHaveBeenCalled();
});

test.each([403, 'network'])('reports a failed workspace probe instead of returning empty (%s)', async problem => {
  const { discovery } = await workspaceDiscovery(async () => {
    if (problem === 'network') throw new Error('Fixture connection failure');
    return new Response(null, { status: problem });
  });
  await expect(discovery.findWorkspaceFn(['hint'], signal)).rejects.toMatchObject({
    code: problem === 'network' ? 'NETWORK' : 'API_ERROR',
  });
});

test('workspace discovery shares one 20-second deadline with its fallback hints', async () => {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  const timeouts = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 20_000 ? deadline.signal : timeout(ms));
  const { discovery } = await workspaceDiscovery(async () => Response.json(toJSON({ result: [] }).t));
  const moreHints = vi.fn(async () => {
    deadline.abort();
    return new Promise<string[]>(() => {});
  });
  await expect(discovery.findWorkspaceFn(['hint'], signal, moreHints)).rejects.toMatchObject({
    code: 'NETWORK', message: 'The request timed out.',
  });
  expect(moreHints).toHaveBeenCalledOnce();
  expect(timeouts.mock.calls.filter(([ms]) => ms === 20_000)).toHaveLength(1);
});
