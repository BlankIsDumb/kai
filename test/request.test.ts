import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fromJSON, toJSON } from 'seroval';
import { afterEach, expect, test, vi } from 'vitest';
import { decodeServerFn } from '../src/api/seroval.js';
import type { Message, Thread } from '../src/api/threads.js';
import { SITE, SSO, SessionStore } from '../src/auth/cookies.js';
import { budgetGuard, runRequest, setTerminalCheck, type SharedOptions, type ReviewOptions } from '../src/commands/request.js';
import { emptyResult, Output } from '../src/output.js';
import { paths } from '../src/paths.js';
import { inlineFiles, portablePath } from '../src/util/files.js';
import { takeLock } from '../src/util/lock.js';
import { runGit } from '../src/util/review.js';

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: vi.fn(async () => undefined),
}));

const fixture = (name: string) => readFile(join('docs', 'fixtures', name), 'utf8');
const scratch: string[] = [];
const shared: SharedOptions = { maxInput: 600_000, lockWait: 0, lock: true, json: true, quiet: true };
const ask = { timeout: 30 };
const fixtureThread = 'TMtYWB_eUvllGCXcOwtl9';
const fixtureMessage = 'kWC9e5q03F6aU9nJO4KV5';
const messagesId = 'd'.repeat(64);
const threadId = 'e'.repeat(64);

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(path => rm(path, { force: true, recursive: true })));
});

async function setup(events: string | string[], economyEnabled = false, messagesStatus = 200) {
  await mkdir('.tmp-test', { recursive: true });
  const dir = await mkdtemp(resolve('.tmp-test', 'request-'));
  scratch.push(dir);
  vi.stubEnv('KAI_HOME', dir);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  const storage = paths();
  const session = new SessionStore(storage.session);
  session.jar.setCookieSync('session=fixture-session; Secure; Path=/', SITE);
  const exp = Math.floor(Date.now() / 1000) + 10_000;
  session.setToken('header.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.signature');
  await session.save();

  const quota = JSON.parse(await fixture('serverfn-quota.json'));
  const after = structuredClone(quota);
  after.p.v[0].p.v[0].p.v[0].s += 1.2;
  after.p.v[0].p.v[2].p.v[0].s += 0.2;
  const estimates = await fixture('serverfn-estimates.json');
  const economy = JSON.parse(await fixture('serverfn-economy.json'));
  economy.p.v[0].p.v[0].s = economyEnabled ? 2 : 3;
  const ids = ['a', 'b', 'c'].map(char => char.repeat(64));
  const [quotaID, estimatesID, economyID] = ids;
  await writeFile(storage.endpoints, JSON.stringify({
    bundle: 'index-fixture.js', discoveredAt: Date.now(), checkedAt: Date.now(),
    candidates: [], fns: { quota: quotaID, estimates: estimatesID, economy: economyID, messages: messagesId, thread: threadId },
  }));
  const messages = await fixture('serverfn-thread-messages-tools.json');
  const threads = decodeServerFn(JSON.parse(await fixture('serverfn-thread-list.json'))) as { result: { page: Thread[] } };
  const checks: string[] = [];

  const chats: unknown[] = [];
  const downloads: string[] = [];
  const uploads: { name: string; filename: string; content: string; bytes: Buffer; mimeType: string }[] = [];
  let quotaCalls = 0;
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/files/upload') {
      if (typeof events === 'string' || chats.length === 0) {
        await expect(stat(storage.lock + '.lock')).rejects.toMatchObject({ code: 'ENOENT' });
      }
      const form = await new Response(init?.body).formData();
      const file = form.get('file') as File;
      const name = form.get('fileName') as string;
      const bytes = Buffer.from(await file.arrayBuffer());
      uploads.push({ name, filename: file.name, content: bytes.toString('utf8'), bytes, mimeType: file.type });
      return Response.json({ key: 'fixture-key-' + uploads.length });
    }
    if (url.pathname === '/api/chat') {
      chats.push(JSON.parse(String(init?.body)));
      const turn = typeof events === 'string' ? events : events[chats.length - 1];
      if (turn === undefined) throw new Error('An unexpected review message was sent.');
      return new Response(turn, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.pathname === '/api/workspace/file') {
      downloads.push(url.searchParams.get('v')!);
      return new Response('last version');
    }
    if (url.pathname === '/_serverFn/' + quotaID) return Response.json(quotaCalls++ ? after : quota);
    if (url.pathname === '/_serverFn/' + estimatesID) return new Response(estimates);
    if (url.pathname === '/_serverFn/' + economyID) return Response.json(economy);
    if (url.pathname === '/_serverFn/' + messagesId) {
      if (messagesStatus !== 200) return new Response(null, { status: messagesStatus });
      const { data } = fromJSON(JSON.parse(url.searchParams.get('payload')!)) as { data: { threadId: string } };
      return data.threadId === fixtureThread ? new Response(messages) : Response.json(toJSON({ result: [] }).t);
    }
    if (url.pathname === '/_serverFn/' + threadId) {
      // The verification request must precede the lock and quota reads.
      await expect(stat(storage.lock + '.lock')).rejects.toMatchObject({ code: 'ENOENT' });
      if (typeof events === 'string') expect(quotaCalls).toBe(0);
      const { data } = fromJSON(JSON.parse(url.searchParams.get('payload')!)) as { data: { threadId: string } };
      checks.push(data.threadId);
      return Response.json(toJSON({ result: threads.result.page.find(thread => thread.id === data.threadId) ?? null }).t);
    }
    throw new Error('Unstubbed request: ' + url.pathname);
  });
  return { storage, chats, downloads, uploads, fetcher, checks };
}

async function capture(fn: () => Promise<number>, machine = true) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout.push(String(chunk)); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr.push(String(chunk)); return true; });
  try {
    const exit = await fn();
    const events = machine ? stdout.join('').trim().split('\n').map(line => JSON.parse(line)) : [];
    return { exit, events, stderr, stdout: stdout.join('') };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

const signal = () => new AbortController().signal;
const sse = (...events: unknown[]) => events.map(value =>
  'data: ' + (value === '[DONE]' ? value : JSON.stringify(value)) + '\n\n').join('');

async function reviewRepo(home: string) {
  const repo = join(home, 'repo');
  await mkdir(repo);
  await runGit(repo, ['init', '-q']);
  await runGit(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks', 'commit', '--allow-empty', '-qm', 'base']);
  vi.spyOn(process, 'cwd').mockReturnValue(repo);
  return repo;
}

test('streams a truncated ask, pulls the last safe version and records only request metadata', async () => {
  const input = (toolCallId: string, name: string) =>
    ({ type: 'tool-input-available', toolCallId, toolName: name, input: { path: 'probe.txt' } });
  const output = (toolCallId: string, path: string, versionId: string) =>
    ({ type: 'tool-output-available', toolCallId, output: { path, versionId } });
  const stream = sse(
    { type: 'start', messageId: fixtureMessage }, { type: 'data-threadid', data: fixtureThread },
    { type: 'data-modelname', data: 'Gemini 3.1 Flash Lite' },
    input('one', 'edit_file'), input('two', 'write_file'), input('three', 'write_file'),
    output('two', 'probe.txt', 'older'), output('one', 'probe.txt', 'last'), output('three', '../unsafe', 'unsafe'),
    { type: 'text-delta', id: 'text', delta: 'fixture-response' }, { type: 'finish', finishReason: 'length' }, '[DONE]',
  );
  const { storage, downloads, chats } = await setup(stream);
  const pull = join(storage.data, 'downloads');
  const response = await capture(() => runRequest(
    { ...shared, json: false, streamJson: true }, { ...ask, pull }, ['fixture-prompt'], signal(),
  ));
  expect(response.exit).toBe(6);
  expect(response.stderr).toEqual([]);
  expect(response.events[0]).toEqual({ type: 'start', model: 'gpt-6-1-sol', effort: 'medium' });
  expect(response.events.map(event => event.type)).toEqual(expect.arrayContaining(['thread', 'model', 'tool', 'text', 'warning', 'pulled']));
  expect(response.events.at(-1)).toMatchObject({
    type: 'result', ok: false, text: 'fixture-response', threadId: fixtureThread, truncated: true,
    cost: { dailyPct: 1.2, combinedPct: 0.2 }, usage: { usdMicros: 2134 }, error: { code: 'TRUNCATED' },
    pulled: [{ path: 'probe.txt', bytes: 12 }],
  });
  expect(await readFile(join(pull, 'probe.txt'), 'utf8')).toBe('last version');
  expect(downloads).toEqual(['last']);
  expect(chats).toHaveLength(1);
  const log = await readFile(storage.history, 'utf8');
  expect(JSON.parse(log)).toMatchObject({ cmd: 'ask', errorCode: 'TRUNCATED', promptChars: 14, swapped: true });
  expect(log).not.toMatch(/fixture-(?:prompt|response|session)/);
});

test('pulls distinct case variants and retains the last occurrence in stream order', async () => {
  const calls = [['Readme.txt', 'earlier'], ['README.txt', 'upper'], ['Readme.txt', 'latest']] as const;
  const events = calls.flatMap(([path, versionId]) => [
    { type: 'tool-input-available', toolCallId: versionId, toolName: 'write_file', input: { path } },
    { type: 'tool-output-available', toolCallId: versionId, output: { path, versionId } },
  ]);
  const { storage, downloads } = await setup(sse(...events, { type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const pull = join(storage.data, 'downloads');
  const response = await capture(() => runRequest(shared, { ...ask, pull }, ['input'], signal()));
  expect(response.exit).toBe(0);
  expect(downloads).toEqual(['upper', 'latest']);
  expect(response.events[0].pulled.map(({ path }: { path: string }) => path)).toEqual(['README.txt', 'Readme.txt']);
});

test('allowed Economy Mode requests are marked swapped even when the displayed model matches', async () => {
  const { storage } = await setup(sse(
    { type: 'data-modelname', data: 'GPT 6.1 Sol' }, { type: 'finish', finishReason: 'stop' }, '[DONE]',
  ), true);
  const response = await capture(() => runRequest(shared, { ...ask, allowSwap: true }, ['input'], signal()));
  expect(response.exit).toBe(0);
  expect(JSON.parse(await readFile(storage.history, 'utf8'))).toMatchObject({ ok: true, swapped: true });
});

test.each([
  { deltas: ['hello', ''], quiet: false, chunks: ['hello', '\n'] },
  { deltas: ['hello\n', ''], quiet: false, chunks: ['hello\n'] },
  { deltas: ['hello'], quiet: true, chunks: ['hello', '\n'] },
  { deltas: [''], quiet: false, chunks: [] },
])('human output terminates the last nonempty delta before the footer ($deltas, quiet=$quiet)', ({ deltas, quiet, chunks }) => {
  const writes: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { writes.push(String(chunk)); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => { writes.push('footer'); return true; });
  try {
    const output = new Output({ quiet });
    for (const delta of deltas) output.event({ type: 'text', delta });
    output.finish({ ...emptyResult(), finishReason: 'stop' });
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  expect(writes).toEqual(quiet ? chunks : [...chunks, 'footer']);
});

test('returns structured budget and Economy Mode failures without sending chat', async () => {
  const { chats } = await setup('', true);
  const blocked = await capture(() => runRequest(shared, ask, ['input'], signal()));
  expect(blocked.exit).toBe(5);
  expect(blocked.events).toEqual([expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'MODEL_SWAP' }) })]);
  const budget = await capture(() => runRequest(shared, { ...ask, allowSwap: true, maxCost: 0 }, ['input'], signal()));
  expect(budget.exit).toBe(3);
  expect(budget.events).toEqual([expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'BUDGET' }) })]);
  expect(chats).toHaveLength(0);
});

test('Ctrl-C keeps the partial answer, records the interruption and releases the lock', async () => {
  const { storage, fetcher } = await setup('');
  const transport = fetcher.getMockImplementation()!;
  const abort = new AbortController();
  const partial = sse({ type: 'text-delta', id: 'text', delta: 'partial' });
  fetcher.mockImplementation((url, init) => {
    if (new URL(String(url)).pathname !== '/api/chat') return transport(url, init);
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(partial));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
        setImmediate(() => abort.abort());
      },
    });
    return Promise.resolve(new Response(source, { headers: { 'content-type': 'text/event-stream' } }));
  });
  const response = await capture(() => runRequest(shared, ask, ['input'], abort.signal));
  expect(response.exit).toBe(130);
  expect(response.events.at(-1)).toMatchObject({ text: 'partial', error: { code: 'INTERRUPTED' } });
  expect(JSON.parse(await readFile(storage.history, 'utf8'))).toMatchObject({ errorCode: 'INTERRUPTED' });
  await (await takeLock(storage.lock, 0, signal(), error => { throw error; }))();
});

test('uses the reviewer profile, writes a report and maps the verdict to exit 10', async () => {
  const reviewText = 'VERDICT: FAIL\n\n## REQUIREMENTS\nfixture evidence';
  const { storage, chats } = await setup(sse(
    { type: 'start', messageId: fixtureMessage }, { type: 'data-threadid', data: fixtureThread },
    { type: 'text-delta', id: 'text', delta: reviewText }, { type: 'finish', finishReason: 'stop' }, '[DONE]',
  ));
  const brief = join(storage.data, 'brief.md');
  const diff = join(storage.data, 'patch');
  const out = join(storage.data, 'reports', 'review.md');
  await writeFile(brief, 'Work item');
  await writeFile(diff, 'Supplied patch\n');
  const review: ReviewOptions = { ...ask, brief, diff, out, base: 'HEAD', failOn: 'fail', web: true, diffOnly: true, inline: true };
  const response = await capture(() => runRequest(shared, review, [], signal(), review));
  expect(response.exit).toBe(10);
  expect(response.stderr).toEqual([]);
  expect(response.events).toEqual([expect.objectContaining({
    text: reviewText, verdict: 'FAIL', model: 'gpt-6-1-sol', effort: 'high', base: 'HEAD', files: [], out,
    error: expect.objectContaining({ code: 'REVIEW_FAIL' }), usage: expect.objectContaining({ usdMicros: 2134 }),
  })]);
  expect(chats).toEqual([expect.objectContaining({ enabledTools: [] })]);
  expect(await readFile(out, 'utf8')).toContain('- Verdict: FAIL\n- Truncated: false\n\n' + reviewText);
  expect(JSON.parse(await readFile(storage.history, 'utf8'))).toMatchObject({ cmd: 'review', errorCode: 'REVIEW_FAIL' });
});

test.each([true, false])('resolves ask before the lock and reports exact usage alongside quota deltas (json: %s)', async json => {
  const { storage, chats, checks } = await setup(sse(
    { type: 'start', messageId: fixtureMessage },
    { type: 'text-delta', id: 'text', delta: 'Done.' }, { type: 'finish', finishReason: 'stop' }, '[DONE]',
  ));
  await writeFile(storage.listCache, JSON.stringify({
    savedAt: new Date().toISOString(), mode: 'recent', query: null, cursor: null, isDone: true,
    items: [{ n: 1, id: fixtureThread, title: 'File Writing Test', updatedAt: 1795442843246 }],
  }));
  const response = await capture(() =>
    runRequest({ ...shared, json, quiet: false }, { ...ask, thread: '1' }, ['input'], signal()), json);
  expect(response.exit).toBe(0);
  if (json) expect(response.events[0]).toMatchObject({ ok: true, usage: { usdMicros: 2134 } });
  else expect(response.stderr.join('')).toContain('$0.0021 · 1.2% day / 0.2% week');
  expect(checks).toEqual([fixtureThread]);
  expect(chats).toEqual([expect.objectContaining({ id: fixtureThread })]);
  expect(JSON.parse(await readFile(storage.history, 'utf8'))).toMatchObject({
    cost: { dailyPct: 1.2, combinedPct: 0.2 },
    usage: { usdMicros: 2134, usd: 0.002134, promptTokens: 7995, completionTokens: 90, reasoningTokens: 0,
      totalTokens: 8085, incomplete: false, quotaCharged: true, modelId: 'google/gemini-3.1-flash-lite' },
  });
});

test('a failed messages lookup warns once and does not change the ask result', async () => {
  await setup(sse({ type: 'data-threadid', data: fixtureThread }, { type: 'finish', finishReason: 'stop' }, '[DONE]'), false, 500);
  const response = await capture(() => runRequest({ ...shared, quiet: false }, ask, ['input'], signal()));
  expect(response.exit).toBe(0);
  expect(response.events[0]).toMatchObject({ ok: true, usage: null, cost: { dailyPct: 1.2, combinedPct: 0.2 } });
  expect(response.stderr.filter(line => line.includes('Could not read the exact cost:'))).toHaveLength(1);
  expect(response.stderr.join('')).toContain('HTTP 500');
});

test('ask reads exact usage through the proposed assistant ID without a stream message ID', async () => {
  const { chats, fetcher } = await setup(sse({ type: 'start' }, { type: 'data-threadid', data: fixtureThread },
    { type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const { result: messages } = decodeServerFn(JSON.parse(await fixture('serverfn-thread-messages-tools.json'))) as { result: Message[] };
  const assistant = messages.find(message => message.role === 'assistant')!;
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((input, init) => {
    if (new URL(String(input)).pathname !== '/_serverFn/' + messagesId) return transport(input, init);
    const { proposedNewAssistantId } = chats[0] as { proposedNewAssistantId: string };
    // An older message can only match by ID, so the timestamp fallback cannot make this pass.
    return Promise.resolve(Response.json(toJSON({ result: [{ ...assistant,
      messageId: proposedNewAssistantId, createdAt: 1,
    }] }).t));
  });
  const response = await capture(() => runRequest(shared, ask, ['input'], signal()));
  expect(response.exit).toBe(0);
  expect(response.events[0]).toMatchObject({ ok: true, usage: { usdMicros: 2134 } });
});

test('ask --thread keeps one password submission when logout clears the verified session during lock wait', async () => {
  const { storage, fetcher, chats } = await setup('');
  const signalForRun = signal();
  const release = await takeLock(storage.lock, 0, signalForRun, error => { throw error; });
  let released = false;
  const logout = new SessionStore(storage.session, undefined, storage.lock);
  const originalEpoch = JSON.parse(await readFile(storage.session, 'utf8')).epoch;
  let verifiedEpoch: string | undefined;
  vi.mocked(delay).mockImplementationOnce(async () => {
    verifiedEpoch = JSON.parse(await readFile(storage.session, 'utf8')).epoch;
    await logout.clear();
    await release();
    released = true;
  });
  vi.stubEnv('KAI_USERNAME', 'fixture-user');
  vi.stubEnv('KAI_PASSWORD', 'fixture-password');
  const form = await fixture('keycloak-login-excerpt.html');
  const { result } = decodeServerFn(JSON.parse(await fixture('serverfn-thread-list.json'))) as { result: { page: Thread[] } };
  const thread = result.page.find(thread => thread.id === fixtureThread)!;
  const token = 'header.' + Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 10_000 })).toString('base64url') + '.signature';
  const transport = fetcher.getMockImplementation()!;
  let passwordPosts = 0;
  let verified = false;
  fetcher.mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/_serverFn/' + threadId) {
      if (!new Headers(init?.headers).get('cookie')?.includes('session=signed-in')) {
        return new Response(null, { status: 401 });
      }
      verified = true;
      return Response.json(toJSON({ result: thread }).t);
    }
    if (pathname === '/api/auth/sign-in/sso') return Response.json({ url: SSO + '/form' });
    if (pathname === '/form') return new Response(form);
    if (pathname.startsWith('/realms/kmitl/login-actions/')) {
      passwordPosts++;
      expect(init?.method).toBe('POST');
      return new Response(null, { status: 302, headers: { location: SITE + '/callback' } });
    }
    if (pathname === '/callback') return new Response('', { headers: { 'set-cookie': 'session=signed-in; Secure; Path=/' } });
    if (pathname === '/api/auth/get-session') return Response.json({ user: {}, session: { expiresAt: '2026-11-30' } });
    if (pathname === '/api/auth/token') return Response.json({ token });
    return transport(input, init);
  });
  try {
    const response = await capture(() => runRequest({ ...shared, lockWait: 2 }, { ...ask, thread: fixtureThread }, ['input'], signalForRun));
    expect(verified).toBe(true);
    expect(released).toBe(true);
    expect(verifiedEpoch).toEqual(expect.any(String));
    expect(verifiedEpoch).not.toBe(originalEpoch);
    expect(passwordPosts).toBe(1);
    expect(response.exit).toBe(2);
    expect(response.events[0]).toMatchObject({ error: { code: 'AUTH_REQUIRED' } });
    expect(chats).toEqual([]);
  } finally {
    if (!released) await release();
    vi.mocked(delay).mockReset().mockResolvedValue(undefined);
  }
});

test('ask --thread re-verifies the resolved ID after the session is replaced while waiting', async () => {
  const { storage, fetcher, chats } = await setup('');
  const signalForRun = signal();
  const release = await takeLock(storage.lock, 0, signalForRun, error => { throw error; });
  let released = false;
  vi.mocked(delay).mockImplementationOnce(async () => {
    const previous = JSON.parse(await readFile(storage.session, 'utf8'));
    await writeFile(storage.session, JSON.stringify({ ...previous, epoch: 'replacement-session' }));
    await release();
    released = true;
  });
  const { result } = decodeServerFn(JSON.parse(await fixture('serverfn-thread-list.json'))) as { result: { page: Thread[] } };
  const thread = result.page.find(thread => thread.id === fixtureThread)!;
  const transport = fetcher.getMockImplementation()!;
  const underLock: boolean[] = [];
  fetcher.mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname !== '/_serverFn/' + threadId) return transport(input, init);
    underLock.push(released);
    return Response.json(toJSON({ result: released ? null : thread }).t);
  });
  try {
    const response = await capture(() => runRequest({ ...shared, lockWait: 2 }, { ...ask, thread: fixtureThread }, ['input'], signalForRun));
    expect(underLock).toEqual([false, true]);
    expect(response.exit).toBe(1);
    expect(response.events[0]).toMatchObject({ error: { code: 'USAGE', message: "No such chat (or it isn't yours): " + fixtureThread } });
    expect(chats).toEqual([]);
  } finally {
    if (!released) await release();
    vi.mocked(delay).mockReset().mockResolvedValue(undefined);
  }
});

test('an unknown ask reference returns usage before taking the lock or sending anything', async () => {
  const { storage, chats, checks } = await setup('');
  const response = await capture(() => runRequest(shared, { ...ask, thread: 'no-such-thread' }, ['input'], signal()));
  expect(response.exit).toBe(1);
  expect(response.events[0].error).toEqual({ code: 'USAGE', message: "No such chat (or it isn't yours): no-such-thread" });
  expect(checks).toEqual(['no-such-thread']);
  expect(chats).toEqual([]);
  await expect(stat(storage.lock)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a bare ask in an interactive terminal fails fast with USAGE instead of waiting for stdin', async () => {
  await mkdir('.tmp-test', { recursive: true });
  const home = await mkdtemp(join('.tmp-test', 'bare-ask-'));
  vi.stubEnv('KAI_HOME', home);
  const fetcher = vi.spyOn(globalThis, 'fetch');
  setTerminalCheck(() => true);
  try {
    const response = await capture(() => runRequest(shared, ask, [], signal()));
    expect(response.exit).toBe(1);
    expect(response.events.at(-1)).toMatchObject({ ok: false, error: { code: 'USAGE' } });
    expect(response.events.at(-1).error.message).toContain('A prompt is required');
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    setTerminalCheck(() => process.stdin.isTTY === true);
    vi.unstubAllEnvs();
    fetcher.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
});

test('budget guard: "low" is a warning, used-up or blocked buckets stop, and estimates above the remainder stop', () => {
  const bucket = (status: string, remainingPercent: number) =>
    ({ usedPercent: 100 - remainingPercent, remainingPercent, resetAt: 1795485600000, status });
  const quota = (daily: ReturnType<typeof bucket>, combined = bucket('available', 80)) =>
    ({ daily, weekly: bucket('available', 100), combined });
  // Live 2026-11-23: daily status turned "low" at 10.5% remaining. That must not block a 1% request.
  expect(() => budgetGuard(quota(bucket('low', 10.5)), { dailyPct: 1 }, null)).not.toThrow();
  expect(() => budgetGuard(quota(bucket('low', 10.5)), { dailyPct: 12 }, null)).toThrow(/exceeds the 10\.5% remaining/);
  expect(() => budgetGuard(quota(bucket('exhausted', 0)), { dailyPct: 0.1 }, null)).toThrow(/used up/);
  expect(() => budgetGuard(quota(bucket('available', 50), bucket('limited', 5)), { dailyPct: 0.1 }, null)).toThrow(/used up/);
  expect(() => budgetGuard(quota(bucket('available', 50)), { dailyPct: 5 }, 2)).toThrow(/exceeds the 2% limit/);
  const warnings: string[] = [];
  budgetGuard(quota(bucket('mystery', 50)), { dailyPct: 1 }, null, message => warnings.push(message));
  expect(warnings).toEqual(['Unrecognised daily quota status "mystery"; continuing.']);
});

test('ask uploads --file attachments with the manifest line and returns NDJSON metadata', async () => {
  const { storage, chats, uploads, downloads } = await setup(sse(
    { type: 'tool-input-available', toolCallId: 'write', toolName: 'write_file', input: { path: 'out.txt' } },
    { type: 'tool-output-available', toolCallId: 'write', output: { path: 'out.txt', versionId: 'v', size: 12 } },
    { type: 'finish', finishReason: 'stop' }, '[DONE]',
  ));
  const source = join(storage.data, 'class.cs');
  const image = join(storage.data, 'photo.png');
  await writeFile(source, 'class Fixture {}');
  await writeFile(image, Buffer.from([0, 1]));
  await writeFile(storage.configFile, '{"chat":{"autopull":true}}');
  const label = portablePath(relative(process.cwd(), source));
  const picture = portablePath(relative(process.cwd(), image));
  const response = await capture(() => runRequest({ ...shared, json: false, streamJson: true },
    { ...ask, file: [source, image] }, ['review it'], signal()));
  expect(response.exit).toBe(0);
  expect(uploads).toMatchObject([
    { name: label + '.txt', filename: label + '.txt', content: 'class Fixture {}', mimeType: 'text/plain' },
    { name: picture, filename: picture, mimeType: 'image/png' },
  ]);
  expect(chats[0]).toMatchObject({ message: { parts: [
    { type: 'file', data: 'fixture-key-1', mimeType: 'text/plain', filename: label + '.txt' },
    { type: 'file', data: 'fixture-key-2', mimeType: 'image/png', filename: picture },
    { type: 'text', text: 'review it\nAttached files (their contents are in this message): ' + label + '.txt, ' + picture },
  ] } });
  expect(response.events.at(-1)).toMatchObject({ type: 'result', attachments: [
    { path: label, uploadedAs: label + '.txt', bytes: 16 }, { path: picture, uploadedAs: picture, bytes: 2 },
  ] });
  expect(downloads).toEqual([]);
  expect(JSON.stringify(response.events)).not.toContain('fixture-key-');
  expect(await readFile(storage.history, 'utf8')).not.toContain('fixture-key-');
});

test('ask --inline reproduces the old prompt byte for byte', async () => {
  const { storage, chats, uploads } = await setup(sse({ type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const path = join(storage.data, 'code.cs');
  await writeFile(path, 'with final newline\r\n');
  const result = await capture(() => runRequest(shared, { ...ask, inline: true, file: [path] }, ['read this'], signal()));
  expect(chats[0]).toMatchObject({ message: { parts: [{ type: 'text', text: await inlineFiles('read this', [path]) }] } });
  expect(result.events[0]).toMatchObject({ ok: true, attachments: [] });
  expect(uploads).toEqual([]);
});

test.each([false, true])('review workspace prompt and uploads honor --diff-only (%s)', async diffOnly => {
  const { storage, chats, uploads } = await setup(sse({ type: 'text-delta', id: 't', delta: 'VERDICT: PASS' },
    { type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const brief = join(storage.data, 'requirements.textile');
  const diff = join(storage.data, 'patch.diff');
  const source = join(storage.data, 'Foo.cs');
  await writeFile(brief, 'Requirement fixture');
  await writeFile(diff, 'Diff fixture');
  await writeFile(source, 'class Foo {}');
  const label = portablePath(relative(process.cwd(), source)) + '.txt';
  const options: ReviewOptions = { ...ask, brief, diff, base: 'HEAD', include: [source], diffOnly, failOn: 'fail' };
  const result = await capture(() => runRequest(shared, options, [], signal(), options));
  expect(result.exit).toBe(0);
  const expected = ['brief.md', 'changes.diff.txt', ...(diffOnly ? [] : [label])];
  expect(uploads.map(({ name, filename, content }) => [name, filename, content])).toEqual(expected.map((name, i) =>
    [name, name, ['Requirement fixture', 'Diff fixture', 'class Foo {}'][i]]));
  const parts = (chats[0] as { message: { parts: { filename?: string; text?: string }[] } }).message.parts;
  expect(parts.slice(0, -1).map(part => part.filename)).toEqual(expected);
  const tail = [
    'The review material is in your workspace:',
    '- brief.md: the requirements (read it first)',
    '- changes.diff.txt: the patch under review',
    ...(diffOnly ? [] : ['- ' + label + ': full file']),
    'These files are attached to this message, so their contents are already in your context; they are also saved in your workspace. Do not call read_file for them. Do not edit any file.',
  ].join('\n');
  expect(parts.at(-1)?.text).toContain('\n\n' + tail);
  expect(parts.at(-1)?.text).not.toContain('Requirement fixture');
  expect(result.events[0]).toMatchObject({ files: expected, verdict: 'PASS' });
});

test.each([false, true])('review --inline sends the structured instructions and respects --diff-only (%s)', async diffOnly => {
  const { storage, chats, uploads } = await setup(sse({ type: 'text-delta', id: 't', delta: 'VERDICT: PASS' },
    { type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const repo = await reviewRepo(storage.data);
  const brief = join(repo, 'brief.md');
  const diff = join(repo, 'patch.diff');
  const source = join(repo, 'Foo.cs');
  await writeFile(brief, 'requirement\r\n');
  await writeFile(diff, 'patch\r\n');
  await writeFile(source, 'context\r\n');
  const options: ReviewOptions = { ...ask, brief, diff, base: 'HEAD', include: [source], inline: true, diffOnly, failOn: 'fail' };
  const result = await capture(() => runRequest(shared, options, [], signal(), options));
  const prompt = [
    "You are a strict code reviewer validating a change against its brief. You cannot run code or browse the",
    "repository: you see only the material listed below. Use the full files to check context before claiming a bug",
    "(a symbol defined outside the diff hunk is not missing).",
    "",
    "If a review guide is present, follow it: its settled decisions are out of scope (never report a finding that",
    "only argues against one), and its focus areas and file list come first. The guide does not change the output",
    "format.",
    "",
    "Check, item by item, whether the change implements every requirement in the brief, list any change the brief did",
    "not ask for, and look for real bugs (logic, timing/threading, null handling, missed cases, settings not wired up,",
    "resource leaks).",
    "",
    "Rules for findings:",
    "- At most 10 findings, most severe first.",
    "- Each finding has a kind: BUG (a defect you can show), CHECK (you are unsure; say exactly how to settle it) or",
    "  BRIEF (a problem in the brief itself).",
    "- Each finding needs file:line and a concrete failure scenario (inputs or state, then the wrong result). No",
    "  scenario, no finding. No style-only findings.",
    "- If you need a file that is not attached to judge something, list its repository path in needFiles instead of",
    "  guessing.",
    "",
    "Output: first a Markdown report:",
    "VERDICT: PASS | PASS WITH ISSUES | FAIL",
    "## REQUIREMENTS",
    "one line per brief requirement: met / partial / missing, with file:line evidence",
    "## UNREQUESTED CHANGES",
    "none, or a list",
    "## FINDINGS",
    "numbered; [severity] [kind] file:line, then the scenario and a suggested fix",
    "## NITS",
    "short list",
    "",
    "Then end your answer with exactly one fenced json block, and nothing after it:",
    "{\"verdict\": \"PASS\" | \"PASS WITH ISSUES\" | \"FAIL\",",
    " \"requirements\": [{\"id\": \"<brief item id or short name>\", \"status\": \"met\" | \"partial\" | \"missing\", \"where\": \"<file:line or null>\", \"note\": \"<short>\"}],",
    " \"unrequested\": [\"<short description>\"],",
    " \"findings\": [{\"severity\": \"high\" | \"med\" | \"low\", \"kind\": \"BUG\" | \"CHECK\" | \"BRIEF\", \"file\": \"<path or null>\", \"line\": <number or null>, \"summary\": \"<one sentence>\", \"scenario\": \"<failure scenario>\", \"fix\": \"<suggested fix or null>\"}],",
    " \"previous\": [],",
    " \"needFiles\": [],",
    " \"nits\": [\"<short>\"]}",
    '',
    '# BRIEF',
    'requirement\r\n',
    '',
    '# DIFF',
    'patch\r\n',
    '',
    '# FULL FILES',
    diffOnly ? '' : '<file path="Foo.cs">\ncontext\r\n\n</file>',
  ].join('\n');
  expect(chats[0]).toMatchObject({ message: { parts: [{ type: 'text', text: prompt }] } });
  expect(result.events[0]).toMatchObject({ ok: true, files: diffOnly ? [] : ['Foo.cs'] });
  expect(uploads).toEqual([]);
});

test.each(['same source', 'different source'])('workspace review handles reserved attachment names (%s)', async scenario => {
  const { storage, chats, uploads } = await setup(sse({ type: 'text-delta', id: 't', delta: 'VERDICT: PASS' }, '[DONE]'));
  const repo = await reviewRepo(storage.data);
  const brief = join(scenario === 'same source' ? repo : storage.data, 'brief.md');
  await writeFile(brief, 'The requirements\n');
  if (scenario === 'different source') await writeFile(join(repo, 'brief.md'), 'Unrelated full file\n');
  await writeFile(join(repo, 'changes.diff'), 'The changed diff file\n');
  const options: ReviewOptions = { ...ask, brief, base: 'HEAD', failOn: 'fail' };
  const result = await capture(() => runRequest(shared, options, [], signal(), options));
  expect(result.exit).toBe(0);
  const names = ['brief.md', 'changes.diff.txt', ...(scenario === 'same source' ? [] : ['files/brief.md']),
    'files/changes.diff.txt'];
  expect(uploads.map(file => file.name)).toEqual(names);
  expect(uploads[0]?.content).toBe('The requirements\n');
  expect(uploads.at(-1)?.content).toBe('The changed diff file\n');
  if (scenario === 'different source') expect(uploads[2]?.content).toBe('Unrelated full file\n');
  const parts = (chats[0] as { message: { parts: { filename?: string; text?: string }[] } }).message.parts;
  expect(parts.slice(0, -1).map(part => part.filename)).toEqual(names);
  expect(parts.at(-1)?.text?.match(/^- .*: full file$/gm)).toEqual(names.slice(2).map(name => '- ' + name + ': full file'));
  expect(result.events[0]).toMatchObject({ files: names });
});

test('workspace review uploads original non-UTF-8 bytes and checks their original length', async () => {
  const { storage, uploads } = await setup(sse({ type: 'text-delta', id: 't', delta: 'VERDICT: PASS' }, '[DONE]'));
  const brief = join(storage.data, 'brief.md');
  const diff = join(storage.data, 'patch.diff');
  const source = join(storage.data, 'latin1.txt');
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0xe9);
  await writeFile(brief, 'requirement');
  await writeFile(diff, 'patch');
  await writeFile(source, bytes);
  const options: ReviewOptions = { ...ask, brief, diff, base: 'HEAD', include: [source], failOn: 'fail', maxTokens: 600_000 };
  const result = await capture(() => runRequest({ ...shared, force: true }, options, [], signal(), options));
  expect(result.exit).toBe(0);
  expect(uploads).toHaveLength(3);
  expect(uploads[2]?.bytes.equals(bytes)).toBe(true);
});

test('only human streamed answers strip terminal controls', async () => {
  const delta = 'answer\x00\x08\tA\r\x0b\x1b[B\x1f\x7f\x9b\nlast';
  await setup(sse({ type: 'text-delta', id: 't', delta }, { type: 'text-delta', id: 't', delta: '\x1b' }, '[DONE]'));
  const run = (options: SharedOptions) => runRequest(options, ask, ['question'], signal());
  const human = await capture(() => run({ ...shared, json: false, lock: false }), false);
  expect(human.stdout).toBe('answer\tA[B\nlast\n');
  const json = await capture(() => run({ ...shared, lock: false }));
  expect(json.events[0]).toMatchObject({ text: delta + '\x1b' });
  const ndjson = await capture(() => run({ ...shared, json: false, streamJson: true, lock: false }));
  expect(ndjson.events.filter(event => event.type === 'text').map(event => event.delta)).toEqual([delta, '\x1b']);
});

test('workspace reviews skip oversize changed files and reject an oversize mandatory file before upload', async () => {
  const { storage, uploads } = await setup(sse({ type: 'text-delta', id: 't', delta: 'VERDICT: PASS' },
    { type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const brief = join(storage.data, 'brief.md');
  const diff = join(storage.data, 'patch.diff');
  const large = join(storage.data, 'big.txt');
  await writeFile(brief, 'brief');
  await writeFile(diff, 'patch');
  await writeFile(large, 'x'.repeat(6 * 1024 * 1024));
  const options: ReviewOptions = { ...ask, brief, diff, base: 'HEAD', include: [large], failOn: 'fail' };
  const result = await capture(() => runRequest(shared, options, [], signal(), options));
  expect(result.events[0]).toMatchObject({ ok: true, files: ['brief.md', 'changes.diff.txt'],
    warnings: expect.arrayContaining([expect.stringContaining("big.txt (6.0 MB); the site's limit is 5 MB per file.")]) });
  expect(uploads).toHaveLength(2);
  const failure = await capture(() => runRequest(shared, options, [], signal(), { ...options, brief: large }));
  expect(failure.exit).toBe(1);
  expect(failure.events[0].error).toMatchObject({ code: 'USAGE', message: expect.stringContaining('Try --inline.') });
  expect(uploads).toHaveLength(2);
});

const reviewReport = (structured: Record<string, unknown> = {}, markdown = 'VERDICT: PASS\n\n## REQUIREMENTS\nMet.') =>
  markdown + '\n\n```json\n' + JSON.stringify({ verdict: 'PASS', ...structured }) + '\n```';

const reviewAnswer = (structured: Record<string, unknown> = {}, options: { markdown?: string; id?: string; thread?: string } = {}) =>
  sse({ type: 'start', messageId: options.id ?? fixtureMessage }, { type: 'data-threadid', data: options.thread ?? fixtureThread },
    { type: 'text-delta', id: 'text', delta: reviewReport(structured, options.markdown) }, { type: 'finish', finishReason: 'stop' }, '[DONE]');

async function reviewFixture(events: string[], extra: Partial<ReviewOptions> = {}) {
  const api = await setup(events);
  const repo = await reviewRepo(api.storage.data);
  await writeFile(join(repo, 'brief.md'), 'Fixture requirements');
  await writeFile(join(repo, 'change.patch'), 'Fixture patch');
  const options: ReviewOptions = { ...ask, brief: 'brief.md', diff: 'change.patch', base: 'HEAD', failOn: 'fail', ...extra };
  const run = (patch: Partial<ReviewOptions> = {}, flags: Partial<SharedOptions> = {}) => {
    const opts = { ...options, ...patch };
    const output = { ...shared, quiet: false, ...flags };
    return capture(() => runRequest(output, opts, [], signal(), opts), output.json);
  };
  const prompt = (turn: number) => (api.chats[turn] as { message: { parts: { text?: string }[] } })
    .message.parts.at(-1)?.text;
  return { ...api, repo, run, prompt, entries: join(api.storage.data, 'reviews.json') };
}

test('review guide is uploaded in order and inlined after the brief, with the requested findings limit', async () => {
  const { repo, run, uploads, prompt } = await reviewFixture([reviewAnswer(), reviewAnswer()]);
  await writeFile(join(repo, 'guide.txt'), 'Settled decision');
  expect((await run({ guide: 'guide.txt', maxFindings: 3 })).exit).toBe(0);
  expect(uploads.map(file => [file.name, file.content])).toEqual([
    ['brief.md', 'Fixture requirements'], ['review-guide.md', 'Settled decision'], ['changes.diff.txt', 'Fixture patch'],
  ]);
  expect(prompt(0)).toContain('- brief.md: the requirements (read it first)\n- review-guide.md: the reviewer guide\n- changes.diff.txt:');
  expect(prompt(0)).toContain('- At most 3 findings, most severe first.');
  expect((await run({ guide: 'guide.txt', inline: true, fresh: true })).exit).toBe(0);
  expect(prompt(1)).toContain('# BRIEF\nFixture requirements\n\n# REVIEW GUIDE\nSettled decision\n\n# DIFF\nFixture patch');
  expect(uploads).toHaveLength(3);
});

test('reads a brief or guide from stdin and never looks up a cached review for a stdin brief', async () => {
  const { run, prompt, checks } = await reviewFixture([reviewAnswer(), reviewAnswer(), reviewAnswer()]);
  const stdin = vi.spyOn(process.stdin, Symbol.asyncIterator)
    .mockImplementation(() => Readable.from(['Piped ', 'brief'])[Symbol.asyncIterator]());
  setTerminalCheck(() => false);
  try {
    for (let n = 0; n < 2; n++) {
      const result = await run({ brief: '-', inline: true });
      expect(result.events[0].review.round).toBe(1);
      expect(prompt(n)).toContain('# BRIEF\nPiped brief');
    }
    expect(checks).toEqual([]);
    stdin.mockImplementation(() => Readable.from(['Piped guide'])[Symbol.asyncIterator]());
    expect((await run({ guide: '-', inline: true })).exit).toBe(0);
    expect(prompt(2)).toContain('# REVIEW GUIDE\nPiped guide');
  } finally {
    setTerminalCheck(() => process.stdin.isTTY === true);
  }
});

test.each(['brief', 'guide'] as const)('rejects empty and TTY stdin for the %s before sending anything', async flag => {
  const { run, chats, uploads } = await reviewFixture([]);
  const stdin = vi.spyOn(process.stdin, Symbol.asyncIterator)
    .mockImplementation(() => Readable.from([' \n'])[Symbol.asyncIterator]());
  try {
    setTerminalCheck(() => false);
    const empty = await run({ [flag]: '-' });
    expect(empty.exit).toBe(1);
    expect(empty.events[0].error).toEqual({ code: 'USAGE', message: 'The ' + flag + ' from stdin is empty.' });
    stdin.mockClear();
    setTerminalCheck(() => true);
    const terminal = await run({ [flag]: '-' });
    expect(terminal.exit).toBe(1);
    expect(terminal.events[0].error).toEqual({ code: 'USAGE', message: 'Pipe the ' + flag + ' into kai review --' + flag + ' -.' });
    expect(stdin).not.toHaveBeenCalled();
    expect(chats).toEqual([]);
    expect(uploads).toEqual([]);
  } finally {
    setTerminalCheck(() => process.stdin.isTTY === true);
  }
});

test('saves Markdown without the final JSON block and writes only JSON when asked', async () => {
  const { repo, run } = await reviewFixture([reviewAnswer(), reviewAnswer()]);
  await writeFile(join(repo, 'guide.md'), 'Guide');
  const result = await run({ out: 'reports/report.md', guide: 'guide.md' });
  expect(result.exit).toBe(0);
  const saved = await readFile(join(repo, 'reports/report.md'), 'utf8');
  expect(saved).toContain('- Round: 1\n- Guide: guide.md\n- Scope: --diff change.patch\n- Requested files: none');
  expect(saved).toContain('## REQUIREMENTS\nMet.');
  expect(saved).not.toContain('```');
  const body = result.events[0];
  const expected = { ...body.review, verdict: body.verdict, threadId: body.threadId, model: body.model, usage: body.usage };
  expect(JSON.parse(await readFile(join(repo, 'reports/report.json'), 'utf8'))).toEqual(expected);
  const json = await run({ out: 'reports/only.json', guide: 'guide.md', fresh: true });
  expect(json.exit).toBe(0);
  expect(JSON.parse(await readFile(join(repo, 'reports/only.json'), 'utf8'))).toEqual(expected);
  await expect(stat(join(repo, 'reports/only.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('continues the cached review, publishes its round and exact prompt usage, and supports --fresh', async () => {
  const { repo, run, prompt, chats, uploads, checks, entries, storage } = await reviewFixture([
    reviewAnswer(), reviewAnswer(), reviewAnswer({}, { thread: 'different_review_thread' }),
  ]);
  expect((await run()).events[0].review.round).toBe(1);
  await writeFile(join(repo, 'change.patch'), 'Recomputed patch');
  const two = await run();
  expect(two.exit).toBe(0);
  expect(two.events[0].review.round).toBe(2);
  expect(two.stderr).toContain('kai: review round 2, continuing chat ' + fixtureThread + ' (use --fresh for a new review)\n');
  expect(chats[1]).toMatchObject({ id: fixtureThread });
  expect(prompt(1)).toContain('This is round 2 of the same review. Since the previous round, the author changed the code to address the\nfindings.');
  expect(uploads.at(-1)?.content).toBe('Recomputed patch');
  const [key] = Object.keys(JSON.parse(await readFile(entries, 'utf8')));
  const entry = JSON.parse(await readFile(entries, 'utf8'))[key!];
  expect(entry).toMatchObject({ threadId: fixtureThread, round: 2, model: 'gpt-6-1-sol', promptTokens: 7995,
    resultFile: join(storage.data, 'reviews', key + '.json') });
  expect(JSON.parse(await readFile(entry.resultFile, 'utf8'))).toMatchObject({ round: 2, json: 'ok', threadId: fixtureThread });
  expect((await run({ fresh: true })).events[0].review.round).toBe(1);
  expect(chats[2]).not.toHaveProperty('id');
  expect(checks).toEqual([fixtureThread]);
});

test.each(['expired', 'deleted'] as const)('starts a fresh review if the cached session is %s', async scenario => {
  const { run, chats, checks, entries } = await reviewFixture([reviewAnswer(), reviewAnswer()]);
  await run();
  const existing = JSON.parse(await readFile(entries, 'utf8'));
  const [key] = Object.keys(existing);
  if (scenario === 'expired') {
    existing[key!].savedAt = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    existing['0'.repeat(64)] = existing[key!];
  } else existing[key!].threadId = 'deleted_fixture_chat';
  await writeFile(entries, JSON.stringify(existing));
  const result = await run();
  expect(result.events[0].review.round).toBe(1);
  expect(chats[1]).not.toHaveProperty('id');
  expect(checks).toEqual(scenario === 'expired' ? [] : ['deleted_fixture_chat']);
  expect(Object.keys(JSON.parse(await readFile(entries, 'utf8')))).toEqual([key]);
});

test('resolves an explicit thread by list number and attaches previous reviews with or without a thread', async () => {
  const { storage, run, repo, chats, uploads, prompt } = await reviewFixture(
    [reviewAnswer(), reviewAnswer(), reviewAnswer(), reviewAnswer()],
  );
  await writeFile(storage.listCache, JSON.stringify({
    savedAt: new Date().toISOString(), mode: 'recent', query: null, cursor: null, isDone: true,
    items: [{ n: 1, id: fixtureThread, title: 'Fixture', updatedAt: Date.now() }],
  }));
  await writeFile(join(repo, 'prior.json'), '{"findings":[]}');
  await writeFile(join(repo, 'prior.md'), 'Previous findings');
  expect((await run({ thread: '1' })).events[0].review.round).toBe(2);
  expect(chats[0]).toMatchObject({ id: fixtureThread });
  expect((await run({ thread: fixtureThread, previous: 'prior.json' })).events[0].review.round).toBe(3);
  expect(chats[1]).toMatchObject({ id: fixtureThread });
  expect(uploads.at(-1)?.name).toBe('previous-review.json');
  expect(prompt(1)).toContain('previous round and from the attached previous-review file');
  expect((await run({ previous: 'prior.md' })).events[0].review.round).toBe(2);
  expect(chats[2]).not.toHaveProperty('id');
  expect(uploads.at(-1)?.name).toBe('previous-review.md');
  expect((await run({ previous: 'prior.md', inline: true })).events[0].review.round).toBe(2);
  expect(prompt(3)).toContain('# DIFF\nFixture patch\n\n# PREVIOUS REVIEW\nPrevious findings\n\n# FULL FILES\n');
});

async function trackReviewFiles(repo: string, files: Record<string, string | Uint8Array>) {
  for (const [file, content] of Object.entries(files)) await writeFile(join(repo, file), content);
  await runGit(repo, ['add', '-f', '--', ...Object.keys(files)]);
}

test('sends only safe new tracked requests and sums usage from the two assistant messages', async () => {
  const first = 'review_assistant_1';
  const last = 'review_assistant_2';
  const { run, repo, chats, uploads, prompt, fetcher, entries } = await reviewFixture([
    reviewAnswer({ verdict: 'FAIL', needFiles: ['tracked.cs', 'untracked.txt', '.env', '../x', 'already.txt'] },
      { markdown: 'VERDICT: FAIL', id: first }),
    reviewAnswer({ nits: ['Final note'] }, { id: last }),
  ]);
  await trackReviewFiles(repo, { 'tracked.cs': 'class Fixture {}', '.env': 'synthetic fixture', 'already.txt': 'Already sent' });
  await writeFile(join(repo, 'untracked.txt'), 'Untracked');
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname !== '/_serverFn/' + messagesId) return transport(url, init);
    const result: Message[] = [first, last].slice(0, chats.length).map((id, index) => ({
      id, messageId: id, role: 'assistant', parts: [], createdAt: Date.now(),
      metadata: {
        usdMicros: 100 + index, promptTokens: 9000 + index * 10, completionTokens: 50 + index,
        reasoningTokens: 2 + index, totalTokens: 9050 + index * 11, incomplete: false, quotaCharged: true,
      },
    }));
    return Response.json(toJSON({ result }).t);
  });
  const result = await run({ include: ['already.txt'], out: 'review.md' });
  expect(result.exit).toBe(0);
  expect(chats[1]).toMatchObject({ id: fixtureThread });
  expect(uploads.map(file => file.name)).toEqual(['brief.md', 'changes.diff.txt', 'already.txt', 'tracked.cs.txt']);
  expect(prompt(1)).toBe('Here are the files you asked for: tracked.cs.txt. Not sent: untracked.txt (not tracked), ' +
    '.env (looks like a secret), ../x (outside the repo), already.txt (already attached)' +
    ' Now give the complete review again in the full output format, ending with the json block.');
  expect(result.stderr).toContain('kai: the reviewer asked for 5 files; sending 1 (extra round 1 of 2)\n');
  expect(result.events[0]).toMatchObject({
    text: reviewReport({ nits: ['Final note'] }), verdict: 'PASS',
    quota: { before: expect.any(Object), after: expect.any(Object) },
    usage: { usdMicros: 201, usd: 0.000201, promptTokens: 18010, completionTokens: 101, reasoningTokens: 5, totalTokens: 18111 },
    review: { round: 1, nits: ['Final note'], requestedFiles: [
      { path: 'tracked.cs', sent: true, reason: null },
      { path: 'untracked.txt', sent: false, reason: 'not tracked' },
      { path: '.env', sent: false, reason: 'looks like a secret' },
      { path: '../x', sent: false, reason: 'outside the repo' },
      { path: 'already.txt', sent: false, reason: 'already attached' },
    ] },
  });
  expect(await readFile(join(repo, 'review.md'), 'utf8')).toContain('tracked.cs (sent), untracked.txt (not tracked)');
  const [entry] = Object.values(JSON.parse(await readFile(entries, 'utf8'))) as { promptTokens: number }[];
  expect(entry?.promptTokens).toBe(9010);
});

test('caps file fulfilment at 20 files and two extra messages and records remaining requests', async () => {
  const requested = Array.from({ length: 22 }, (_, index) => 'context-' + index + '.txt');
  const { run, repo, chats, uploads, prompt } = await reviewFixture([
    reviewAnswer({ needFiles: requested.slice(0, 21) }),
    reviewAnswer({ needFiles: requested.slice(21) }),
    reviewAnswer({ needFiles: ['final.txt'] }),
  ]);
  await trackReviewFiles(repo, Object.fromEntries(requested.map(path => [path, 'Context'])));
  const result = await run();
  expect(result.exit).toBe(0);
  expect(chats).toHaveLength(3);
  expect(uploads.slice(2).map(file => file.name)).toEqual(requested.slice(0, 20));
  expect(prompt(2)).toContain('Here are the files you asked for: none. Not sent: context-21.txt (file limit reached)');
  expect(result.events[0].review.requestedFiles.slice(20)).toEqual([
    { path: 'context-20.txt', sent: false, reason: 'file limit reached' },
    { path: 'context-21.txt', sent: false, reason: 'file limit reached' },
    { path: 'final.txt', sent: false, reason: 'extra round limit reached' },
  ]);
  expect(result.stderr).toContain('kai: The reviewer still wanted: final.txt. Add them with --include.\n');
});

test('records disabled file requests without another message or upload', async () => {
  const { repo, run, chats, uploads } = await reviewFixture([reviewAnswer({ needFiles: ['context.txt'] })]);
  await trackReviewFiles(repo, { 'context.txt': 'Context' });
  const result = await run({ noAutoFiles: true });
  expect(result.exit).toBe(0);
  expect(result.events[0].review.requestedFiles).toEqual([
    { path: 'context.txt', sent: false, reason: 'automatic file requests disabled' },
  ]);
  expect(chats).toHaveLength(1);
  expect(uploads).toHaveLength(2);
});

test('streams both review answers in human mode and inlines requested files when asked', async () => {
  const { repo, run, chats, uploads, prompt } = await reviewFixture([
    reviewAnswer({ needFiles: ['tracked.txt'] }), reviewAnswer({ nits: ['Final'] }),
  ]);
  await trackReviewFiles(repo, { 'tracked.txt': 'Requested context' });
  const result = await run({ inline: true }, { json: false, quiet: true });
  expect(result.exit).toBe(0);
  expect(result.stdout).toBe(reviewReport({ needFiles: ['tracked.txt'] }) + '\n' + reviewReport({ nits: ['Final'] }) + '\n');
  expect(chats[1]).toMatchObject({ id: fixtureThread });
  expect(prompt(1)).toContain('\n\n<file path="tracked.txt">\nRequested context\n</file>');
  expect(uploads).toEqual([]);
});

test('refuses oversized initial and continued contexts before uploading even with --force', async () => {
  const { run, uploads, chats, checks } = await reviewFixture([reviewAnswer(), reviewAnswer()]);
  const initial = await run({ maxTokens: 8000 }, { force: true });
  expect(initial.exit).toBe(1);
  expect(initial.events[0].error).toEqual({ code: 'USAGE',
    message: 'This review would send about 8.009k tokens (limit 8k). Narrow it with --path, --diff-only or fewer --include, or raise --max-tokens.' });
  expect(uploads).toEqual([]);
  expect((await run({ maxTokens: 9000 })).exit).toBe(0);
  const continued = await run({ maxTokens: 9000 });
  expect(continued.exit).toBe(1);
  expect(continued.events[0].error.message).toContain('about 16.004k tokens (limit 9k)');
  expect(uploads).toHaveLength(2);
  expect(chats).toHaveLength(1);
  expect(checks).toEqual([fixtureThread]);
  expect((await run({ maxTokens: 17_000 })).events[0].review.round).toBe(2);
  expect(uploads).toHaveLength(4);
});

test('checks the size again before uploading files for the reviewer', async () => {
  const { repo, run, uploads, chats } = await reviewFixture([reviewAnswer({ needFiles: ['tracked.txt'] })]);
  await trackReviewFiles(repo, { 'tracked.txt': 'Requested context' });
  const result = await run({ maxTokens: 9000 }, { force: true });
  expect(result.exit).toBe(1);
  expect(result.events[0].error).toMatchObject({ code: 'USAGE', message: expect.stringContaining('limit 9k') });
  expect(result.events[0].review.requestedFiles).toEqual([{ path: 'tracked.txt', sent: false, reason: 'not sent' }]);
  expect(uploads).toHaveLength(2);
  expect(chats).toHaveLength(1);
});

test('rechecks the quota before an extra message and retains the initial review when the quota blocks it', async () => {
  const { repo, run, uploads, chats, fetcher } = await reviewFixture([reviewAnswer({ needFiles: ['tracked.txt'] })]);
  await trackReviewFiles(repo, { 'tracked.txt': 'Requested context' });
  const quota = JSON.parse(await fixture('serverfn-quota.json'));
  quota.p.v[0].p.v[0].p.v[0].s = 100;
  quota.p.v[0].p.v[0].p.v[1].s = 0;
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((url, init) => {
    if (chats.length === 1 && new URL(String(url)).pathname === '/_serverFn/' + 'a'.repeat(64)) {
      return Promise.resolve(Response.json(quota));
    }
    return transport(url, init);
  });
  const result = await run();
  expect(result.exit).toBe(3);
  expect(result.events[0]).toMatchObject({ text: reviewReport({ needFiles: ['tracked.txt'] }), verdict: 'PASS',
    error: { code: 'BUDGET' }, quota: { before: { daily: { remainingPercent: expect.any(Number) } },
      after: { daily: { remainingPercent: 0 } } } });
  expect(result.events[0].quota.before.daily.remainingPercent).toBeGreaterThan(0);
  expect(uploads).toHaveLength(2);
  expect(chats).toHaveLength(1);
});

test('skips oversized, unsupported binary and missing tracked requests', async () => {
  const { repo, run, uploads, prompt } = await reviewFixture([
    reviewAnswer({ needFiles: ['large.txt', 'packed.bin', 'missing.txt'] }), reviewAnswer(),
  ]);
  await trackReviewFiles(repo, { 'large.txt': 'x', 'packed.bin': Buffer.from([0, 1]), 'missing.txt': 'Now deleted' });
  await writeFile(join(repo, 'large.txt'), 'x'.repeat(5 * 1024 * 1024 + 1));
  await rm(join(repo, 'missing.txt'));
  const result = await run();
  expect(result.exit).toBe(0);
  expect(result.events[0].review.requestedFiles).toEqual([
    { path: 'large.txt', sent: false, reason: 'too large' },
    { path: 'packed.bin', sent: false, reason: 'binary' },
    { path: 'missing.txt', sent: false, reason: 'not found' },
  ]);
  expect(prompt(1)).toContain('Here are the files you asked for: none. Not sent: large.txt (too large), ' +
    'packed.bin (binary), missing.txt (not found)');
  expect(uploads).toHaveLength(2);
});

test('rejects an oversized workspace guide and an oversized previous review even in inline mode', async () => {
  const { repo, run, chats, uploads } = await reviewFixture([]);
  await writeFile(join(repo, 'large.md'), 'x'.repeat(5 * 1024 * 1024 + 1));
  const guide = await run({ guide: 'large.md' });
  const previous = await run({ previous: 'large.md', inline: true });
  expect(guide.exit).toBe(1);
  expect(guide.events[0].error.message).toContain('review-guide.md is');
  expect(previous.exit).toBe(1);
  expect(previous.events[0].error.message).toContain('The previous review exceeds the 5 MB per-file limit.');
  expect(uploads).toEqual([]);
  expect(chats).toEqual([]);
});

test.each([
  ['FAIL', 'fail', 10], ['FAIL', 'never', 0], ['PASS WITH ISSUES', 'fail', 0], ['PASS WITH ISSUES', 'issues', 10],
] as const)('preserves exit status for a %s verdict and --fail-on %s', async (verdict, failOn, exit) => {
  const { run } = await reviewFixture([reviewAnswer({ verdict }, { markdown: 'VERDICT: ' + verdict })]);
  const result = await run({ failOn });
  expect(result.exit).toBe(exit);
  expect(result.events[0]).toMatchObject({ verdict, ok: exit === 0, review: { json: 'ok' } });
});
