import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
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

async function setup(events: string, economyEnabled = false, messagesStatus = 200) {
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
      await expect(stat(storage.lock + '.lock')).rejects.toMatchObject({ code: 'ENOENT' });
      const form = await new Response(init?.body).formData();
      const file = form.get('file') as File;
      const name = form.get('fileName') as string;
      const bytes = Buffer.from(await file.arrayBuffer());
      uploads.push({ name, filename: file.name, content: bytes.toString('utf8'), bytes, mimeType: file.type });
      return Response.json({ key: 'fixture-key-' + uploads.length });
    }
    if (url.pathname === '/api/chat') {
      chats.push(JSON.parse(String(init?.body)));
      return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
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
      expect(quotaCalls).toBe(0);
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

test.each([false, true])('review --inline preserves the legacy prompt and respects --diff-only (%s)', async diffOnly => {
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
    'You are a strict code reviewer validating a change against its brief. You cannot run code. You are given',
    'the BRIEF, the DIFF, and the FULL CURRENT CONTENT of the changed files (use the full files to check context',
    'before claiming a bug: a symbol defined outside the diff hunk is not missing).',
    '',
    'Check, item by item, whether the change implements every requirement in the brief, and look for real bugs',
    '(logic, timing/threading, null handling, missed cases, settings not wired up, resource leaks).',
    '',
    'Output format (Markdown):',
    'VERDICT: PASS | PASS WITH ISSUES | FAIL',
    '## REQUIREMENTS',
    'one line per brief requirement: met / partial / missing, with file:line evidence',
    '## BUGS',
    'numbered; severity high/med/low; file:line; a concrete failure scenario',
    '## NITS',
    'short list',
    'Be specific. Do not pad. If you are unsure whether something is a bug, say what to check instead of asserting.',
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
  const options: ReviewOptions = { ...ask, brief, diff, base: 'HEAD', include: [source], failOn: 'fail' };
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
