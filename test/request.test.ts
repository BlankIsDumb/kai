import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { fromJSON, toJSON } from 'seroval';
import { afterEach, expect, test, vi } from 'vitest';
import { Http } from '../src/api/http.js';
import { decodeServerFn } from '../src/api/seroval.js';
import type { Message, Thread } from '../src/api/threads.js';
import { SITE, SSO, SessionStore } from '../src/auth/cookies.js';
import { manageCommand } from '../src/commands/manage.js';
import { budgetGuard, runRequest, setTerminalCheck, type SharedOptions, type ReviewOptions } from '../src/commands/request.js';
import { emptyResult, Output } from '../src/output.js';
import * as localPaths from '../src/paths.js';
import { inlineFiles, portablePath } from '../src/util/files.js';
import { takeLock } from '../src/util/lock.js';
import { assembleReview, inlineReview, runGit } from '../src/util/review.js';

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: vi.fn(async () => undefined),
}));

const fixture = (name: string) => readFile(join('docs', 'fixtures', name), 'utf8');
const { paths } = localPaths;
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

async function setup(events: string | (string | Response)[], economyEnabled = false, messagesStatus = 200) {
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
      if (turn instanceof Response) return turn;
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

async function withStderrTty<T>(isTTY: boolean, run: () => Promise<T>) {
  const stderr = process.stderr;
  const descriptor = Object.getOwnPropertyDescriptor(stderr, 'isTTY');
  Object.defineProperty(stderr, 'isTTY', { configurable: true, value: isTTY });
  try {
    return await run();
  } finally {
    if (descriptor) Object.defineProperty(stderr, 'isTTY', descriptor);
    else Reflect.deleteProperty(stderr, 'isTTY');
  }
}

const signal = () => new AbortController().signal;
const sse = (...events: unknown[]) => events.map(value =>
  'data: ' + (value === '[DONE]' ? value : JSON.stringify(value)) + '\n\n').join('');

const savedMessages = (messages: Message[]) => Response.json(toJSON({ result: messages }).t);
const unmatchedTurn = {
  matched: false, messageId: null, modelId: null, usdMicros: null, promptTokens: null, completionTokens: null,
  reasoningTokens: null, noCacheTokens: null, cacheReadTokens: null, secondsSincePreviousAnswer: null,
};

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
  const row = JSON.parse(await readFile(storage.history, 'utf8'));
  expect(row).toMatchObject({ errorCode: 'INTERRUPTED', turns: [unmatchedTurn] });
  expect(row.sends).toBe(row.turns.length);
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

test('ask records the stream-matched turn with cache fields and redacts the model and IDs', async () => {
  const secret = 'synthetic-ask-turn-secret';
  const messageId = 'answer-' + secret;
  const model = 'selected-model-' + secret;
  const { storage, chats, fetcher } = await setup(sse({ type: 'start', messageId },
    { type: 'data-threadid', data: fixtureThread }, { type: 'finish', finishReason: 'stop' }, '[DONE]'));
  vi.stubEnv('KAI_PASSWORD', secret);
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/_serverFn/' + 'b'.repeat(64)) {
      return Response.json(toJSON({ result: {
        estimates: { [model]: { weeklyPercent: 1, weeklyPercentPer100kTokens: 2 } },
      } }).t);
    }
    if (pathname !== '/_serverFn/' + messagesId) return transport(input, init);
    const { proposedNewAssistantId } = chats[0] as { proposedNewAssistantId: string };
    return savedMessages([
      { id: 'stream', messageId, role: 'assistant', parts: [], createdAt: 1_000,
        metadata: { modelId: 'model-' + secret, usdMicros: 2100, promptTokens: 9900, completionTokens: 100, reasoningTokens: 25,
          rawUsage: { aiSdk: { inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 9800 } } } } },
      { id: 'proposed', messageId: proposedNewAssistantId, role: 'assistant', parts: [], createdAt: 2_000 },
    ]);
  });
  const result = await capture(() => runRequest(shared, { ...ask, model }, ['input'], signal()));
  expect(result.exit).toBe(0);
  expect(result.events[0].usage).toMatchObject({ usdMicros: 2100, modelId: 'model-[redacted]' });
  expect(result.events[0]).not.toHaveProperty('turns');
  expect(result.events[0]).not.toHaveProperty('sends');
  const jsonl = await readFile(storage.history, 'utf8');
  expect(JSON.parse(jsonl)).toMatchObject({ model: 'selected-model-[redacted]', sends: 1 });
  expect(JSON.parse(jsonl).turns).toEqual([{
    matched: true, messageId: 'answer-[redacted]', modelId: 'model-[redacted]', usdMicros: 2100,
    promptTokens: 9900, completionTokens: 100, reasoningTokens: 25, noCacheTokens: 100, cacheReadTokens: 9800,
    secondsSincePreviousAnswer: null,
  }]);
  expect(jsonl).not.toContain(secret);
});

test('a throwing send records an unmatched turn without a message read', async () => {
  const { storage, chats, fetcher } = await setup([new Response(null, { status: 500 })]);
  const result = await capture(() => runRequest(shared, ask, ['input'], signal()));
  expect(result.events[0]).toMatchObject({ ok: false, error: { code: 'API_ERROR' } });
  expect(chats).toHaveLength(1);
  expect(fetcher.mock.calls.some(([input]) => new URL(String(input)).pathname.endsWith(messagesId))).toBe(false);
  expect(JSON.parse(await readFile(storage.history, 'utf8'))).toMatchObject({ sends: 1, turns: [unmatchedTurn] });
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
  const history = await readFile(storage.history, 'utf8');
  expect(history).not.toContain('fixture-key-');
  const { text } = (chats[0] as { message: { parts: { text?: string }[] } }).message.parts.at(-1)!;
  expect(JSON.parse(history).estimatedTokens).toBe(Math.round((text!.length + 16 + 4000) / 4));
});

test('ask rejects 11 --file paths before making an upload or chat request', async () => {
  const { storage, fetcher } = await setup([]);
  const files = Array.from({ length: 11 }, (_, i) => join(storage.data, 'file-' + i + '.txt'));
  await Promise.all(files.map(path => writeFile(path, 'fixture')));
  const result = await capture(() => runRequest(shared, { ...ask, file: files }, ['read these'], signal()));
  expect(result.exit).toBe(1);
  expect(result.events[0].error).toEqual({
    code: 'USAGE', message: 'The site accepts at most 10 files per message; this request has 11.',
  });
  expect(fetcher).not.toHaveBeenCalled();
});

test('models displays the calibrated multiplier and marks missing samples in text and JSON', async () => {
  const { storage } = await setup([]);
  const row = (raw: number, multiplier: number) => ({
    cmd: 'ask', model: 'gpt-6-1-sol', ok: true, estimatedCombinedPctRaw: raw, cost: { combinedPct: raw * multiplier },
  });
  await writeFile(storage.history, [row(0.4, 2.5), row(0.1, 20), row(0.001, 500)].map(item => JSON.stringify(item)).join('\n'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await manageCommand('models', {}, signal())).toBe(0);
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^Model\s+%week\/message\s+%week\/100k\s+Multiplier$/));
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^gpt-6-1-sol\s+0\.36\s+2\s+2\.5x$/));
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^claude-opus-5-5\s+2\.8\s+8\.4\s+—$/));
  // The JSON payload is an array, so read it directly from stdout.
  const result = await capture(() => manageCommand('models', { json: true }, signal()), false);
  expect(result.exit).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'gpt-6-1-sol', multiplier: 2.5 }),
    expect.objectContaining({ id: 'claude-opus-5-5', multiplier: null }),
  ]));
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
    'Scope: a supplied patch. Files outside this scope are not part of the change.',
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
    "Output: reply with exactly one fenced json block and nothing else:",
    "{\"verdict\": \"PASS\" | \"PASS WITH ISSUES\" | \"FAIL\",",
    " \"requirements\": [{\"id\": \"<brief item id or short name>\", \"status\": \"met\" | \"partial\" | \"missing\", \"where\": \"<file:line or null>\", \"note\": \"<short>\"}],",
    " \"unrequested\": [\"<short description>\"],",
    " \"findings\": [{\"severity\": \"high\" | \"med\" | \"low\", \"kind\": \"BUG\" | \"CHECK\" | \"BRIEF\", \"file\": \"<path or null>\", \"line\": <number or null>, \"summary\": \"<one sentence>\", \"scenario\": \"<failure scenario>\", \"fix\": \"<suggested fix or null>\"}],",
    " \"previous\": [],",
    " \"needFiles\": [],",
    " \"nits\": [\"<short>\"]}",
    'Leave "previous" empty unless this is a follow-up round that asks you to fill it.',
    'If you need files that are not attached, do not write the review yet: reply with only {"needFiles": ["<repository path>", ...]} in the json block, and you will receive them.',
    '',
    '# BRIEF',
    'requirement\r\n',
    '',
    '# DIFF',
    'patch\r\n',
    '',
    'Scope: a supplied patch. Files outside this scope are not part of the change.',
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
  // Commit the colliding names first: a new file isn't sent in full (the diff holds it), but a modified one is.
  const collisions = ['changes.diff', ...(scenario === 'different source' ? ['brief.md'] : [])];
  for (const name of collisions) await writeFile(join(repo, name), 'base\n');
  await runGit(repo, ['add', '--', ...collisions]);
  await runGit(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks', 'commit', '-qm', 'collisions']);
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
}, 20_000);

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

const jsonBlock = (value: Record<string, unknown>) => '```json\n' + JSON.stringify(value) + '\n```';
const reviewReport = (structured: Record<string, unknown> = {}) => jsonBlock({ verdict: 'PASS', ...structured });

const reviewAnswer = (structured: Record<string, unknown> = {}, options: {
  raw?: string; id?: string; thread?: string; finishReason?: 'stop' | 'length';
} = {}) =>
  sse({ type: 'start', messageId: options.id ?? fixtureMessage }, { type: 'data-threadid', data: options.thread ?? fixtureThread },
    { type: 'text-delta', id: 'text', delta: options.raw ?? reviewReport(structured) },
    { type: 'finish', finishReason: options.finishReason ?? 'stop' }, '[DONE]');

const requestAnswer = (needFiles: string[]) => reviewAnswer({}, { raw: jsonBlock({ needFiles }) });

async function reviewFixture(events: (string | Response)[], extra: Partial<ReviewOptions> = {}) {
  const api = await setup(events);
  const repo = await reviewRepo(api.storage.data);
  await writeFile(join(repo, 'brief.md'), 'Fixture requirements');
  await writeFile(join(repo, 'change.patch'), 'Fixture patch');
  const options: ReviewOptions = { ...ask, brief: 'brief.md', diff: 'change.patch', base: 'HEAD', failOn: 'fail', ...extra };
  const run = (patch: Partial<ReviewOptions> = {}, flags: Partial<SharedOptions> = {}, runSignal = signal()) => {
    const opts = { ...options, ...patch };
    const output = { ...shared, quiet: false, ...flags };
    return capture(() => runRequest(output, opts, [], runSignal, opts), output.json);
  };
  const chats = api.chats as { message: { parts: { type: string; text?: string; filename?: string; data?: string }[] } }[];
  const prompt = (turn: number) => chats[turn]!.message.parts.at(-1)?.text;
  const filesFor = (turn: number) => chats[turn]!.message.parts.filter(part => part.type === 'file');
  return { ...api, chats, repo, run, prompt, filesFor, entries: join(api.storage.data, 'reviews.json') };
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

test('saves rendered Markdown and all warnings in the sidecar and session, and writes only JSON when asked', async () => {
  const requirements = [{ id: 'a', status: 'met', where: 'a.ts:4', note: 'Met.' }];
  const answer = reviewAnswer({ requirements, findings: [{}] });
  const { repo, run, entries } = await reviewFixture([answer, answer]);
  await writeFile(join(repo, 'guide.md'), 'Guide');
  const result = await run({ out: 'reports/report.md', guide: 'guide.md' });
  expect(result.exit).toBe(0);
  const saved = await readFile(join(repo, 'reports/report.md'), 'utf8');
  expect(saved).toContain('- Round: 1\n- Guide: guide.md\n- Scope: --diff change.patch\n- Requested files: none');
  expect(saved).toContain('## REQUIREMENTS\n- a: met — a.ts:4 — Met.');
  expect(saved).not.toContain('```');
  const body = result.events[0];
  expect(body.warnings).toContain('Dropped 1 malformed entries.');
  expect(saved).toContain('## Warnings\n\n' + body.warnings.map((message: string) => '- ' + message + '\n').join(''));
  const expected = { ...body.review, verdict: body.verdict, threadId: body.threadId, model: body.model, usage: body.usage,
    warnings: body.warnings };
  expect(JSON.parse(await readFile(join(repo, 'reports/report.json'), 'utf8'))).toEqual(expected);
  const [{ resultFile }] = Object.values(JSON.parse(await readFile(entries, 'utf8'))) as { resultFile: string }[];
  expect(JSON.parse(await readFile(resultFile, 'utf8'))).toEqual(expected);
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
  const [key, firstEntry] = Object.entries(JSON.parse(await readFile(entries, 'utf8')))[0] as
    [string, { resultFile: string }];
  expect(firstEntry.resultFile).toBe(join(storage.data, 'reviews', key + '.r1.json'));
  await writeFile(join(repo, 'change.patch'), 'Recomputed patch');
  const two = await run();
  expect(two.exit).toBe(0);
  expect(two.events[0].review.round).toBe(2);
  expect(two.stderr).toContain('kai: review round 2, continuing chat ' + fixtureThread + ' (use --fresh for a new review)\n');
  expect(chats[1]).toMatchObject({ id: fixtureThread });
  expect(prompt(1)).toContain('This is round 2 of the same review. Since the previous round, the author changed the code to address the\nfindings.');
  expect(uploads.at(-1)?.content).toBe('Recomputed patch');
  const entry = JSON.parse(await readFile(entries, 'utf8'))[key];
  expect(entry).toMatchObject({ threadId: fixtureThread, round: 2, model: 'gpt-6-1-sol', promptTokens: 7995,
    resultFile: join(storage.data, 'reviews', key + '.r2.json') });
  expect(JSON.parse(await readFile(entry.resultFile, 'utf8'))).toMatchObject({ round: 2, json: 'ok', threadId: fixtureThread });
  await expect(stat(firstEntry.resultFile)).rejects.toMatchObject({ code: 'ENOENT' });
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
  expect(prompt(3)).toContain('# DIFF\nFixture patch\n\n# PREVIOUS REVIEW\nPrevious findings\n\n' +
    'Scope: a supplied patch. Files outside this scope are not part of the change.\n\n# FULL FILES\n');
});

async function trackReviewFiles(repo: string, files: Record<string, string | Uint8Array>) {
  for (const [file, content] of Object.entries(files)) await writeFile(join(repo, file), content);
  await runGit(repo, ['add', '-f', '--', ...Object.keys(files)]);
}

test.each([true, false])('records all review sends across successful and failed reads (file round read succeeds: %s)', async succeeds => {
  const ids = ['stage-answer', 'review-answer', 'files-answer', 'more-files-answer', 'report-answer'];
  const api = await reviewFixture([
    reviewAnswer({}, { raw: 'OK', id: ids[0] }),
    reviewAnswer({ needFiles: ['context.txt'] }, { id: ids[1] }),
    reviewAnswer({}, { raw: jsonBlock({ needFiles: ['more.txt'] }), id: ids[2] }),
    reviewAnswer({}, { raw: jsonBlock({ needFiles: ['leftover.txt'] }), id: ids[3] }),
    reviewAnswer({}, { id: ids[4] }),
  ]);
  const include = Array.from({ length: 9 }, (_, i) => `file-${i}.txt`);
  await Promise.all(include.map(path => writeFile(join(api.repo, path), 'Fixture file')));
  await trackReviewFiles(api.repo, { 'context.txt': 'Fixture context' });
  const transport = api.fetcher.getMockImplementation()!;
  const reads: number[] = [];
  api.fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname !== '/_serverFn/' + messagesId) return transport(input, init);
    const sends = api.chats.length;
    reads.push(sends);
    const answer = (id: string, index: number, cost: number): Message => ({
      id, messageId: id, role: 'assistant', parts: [], createdAt: 1_000 + index * 2_000,
      updatedAt: 1_500 + index * 2_000, metadata: { usdMicros: cost, promptTokens: 9000 },
    });
    if (sends === 1) return savedMessages([answer(ids[0]!, 0, 11)]);
    if (sends === 3 && succeeds) return savedMessages(ids.slice(0, 3).map((id, index) => answer(id, index, 21 + index)));
    return new Response(null, { status: 500 });
  });
  const result = await api.run({ include }, { lock: false });
  expect(result.exit).toBe(0);
  expect(api.chats).toHaveLength(5);
  expect(api.prompt(4)).toMatch(/leftover\.txt \(extra round limit reached\).*Do not request more files\.$/);
  expect(reads).toEqual([1, 2, 3, 4, 5]);
  expect(result.events[0]).toMatchObject({ usage: { usdMicros: succeeds ? 34 : 11 }, cost: { dailyPct: 1.2, combinedPct: 0.2 } });
  const row = JSON.parse(await readFile(api.storage.history, 'utf8'));
  expect(row.sends).toBe(row.turns.length);
  expect(row.sends).toBe(5);
  expect(row.turns.slice(0, 3)).toMatchObject(succeeds ? [
    { matched: true, messageId: ids[0], usdMicros: 21, secondsSincePreviousAnswer: null },
    { matched: true, messageId: ids[1], usdMicros: 22, secondsSincePreviousAnswer: 2 },
    { matched: true, messageId: ids[2], usdMicros: 23, secondsSincePreviousAnswer: 2 },
  ] : [{ matched: true, messageId: ids[0], usdMicros: 11 }, unmatchedTurn, unmatchedTurn]);
  expect(row.turns.slice(3)).toEqual([unmatchedTurn, unmatchedTurn]);
});

test.each([
  ['keeps an earlier match when a successful read omits its answer', ['first'], ['followUp'], null, 23],
  ['updates an earlier match with metadata from a later read', ['first'], ['updated', 'followUp'], 21, 23],
  ['ignores an older read that contains a later send’s answer ID', ['first', 'followUp'], ['first'], null, null],
] as const)('%s', async (_name, firstRead, secondRead, firstCost, followUpCost) => {
  const first: Message = { id: 'first', messageId: 'first', role: 'assistant', createdAt: 1000, parts: [],
    metadata: { promptTokens: 9000 } };
  const followUp: Message = { id: 'follow-up', messageId: 'follow-up', role: 'assistant', createdAt: 2000, parts: [],
    metadata: { usdMicros: 23 } };
  const answers = { first, updated: { ...first, metadata: { ...first.metadata, usdMicros: 21 } }, followUp };
  const api = await reviewFixture([
    reviewAnswer({ needFiles: ['context.txt'] }, { id: first.messageId }),
    reviewAnswer({}, { id: followUp.messageId }),
  ]);
  await trackReviewFiles(api.repo, { 'context.txt': 'Fixture context' });
  const transport = api.fetcher.getMockImplementation()!;
  const reads: number[] = [];
  api.fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname !== '/_serverFn/' + messagesId) return transport(input, init);
    reads.push(api.chats.length);
    return savedMessages((api.chats.length === 1 ? firstRead : secondRead).map(name => answers[name]));
  });
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(reads).toEqual([1, 2]);
  expect(result.events[0].usage.usdMicros).toBe(followUpCost);
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
    sends: 2, turns: [
      { matched: true, messageId: first.messageId, usdMicros: firstCost, promptTokens: 9000 },
      followUpCost === null ? unmatchedTurn : { matched: true, messageId: followUp.messageId, usdMicros: followUpCost },
    ],
  });
});

test('a non-staged review still uses the timestamp fallback for usage but not for its recorded turn', async () => {
  const api = await reviewFixture([reviewAnswer({}, { id: 'stream-review-answer' })]);
  const transport = api.fetcher.getMockImplementation()!;
  api.fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname !== '/_serverFn/' + messagesId) return transport(input, init);
    const nonAssistant = (role: 'user' | 'system'): Message => ({
      id: role, messageId: 'stream-review-answer', role, parts: [], createdAt: Date.now(),
    });
    return savedMessages([nonAssistant('user'), nonAssistant('system'), {
      id: 'saved-answer', messageId: 'different-answer-id', role: 'assistant', parts: [], createdAt: Date.now(),
      metadata: { usdMicros: 123, promptTokens: 9000 },
    }]);
  });
  const result = await api.run({ inline: true });
  expect(result.exit).toBe(0);
  expect(api.chats).toHaveLength(1);
  expect(result.events[0].warnings).not.toContainEqual(expect.stringContaining('Could not read the exact cost'));
  expect(result.events[0].usage).toMatchObject({ usdMicros: 123 });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
    sends: 1, turns: [unmatchedTurn], usage: { usdMicros: 123 },
  });
});

test('a workspace review with exactly ten files sends one message with the original prompt', async () => {
  const { run, repo, chats, uploads, prompt, filesFor } = await reviewFixture([reviewAnswer()]);
  const names = Array.from({ length: 8 }, (_, i) => 'file-' + i + '.txt');
  await Promise.all(names.map(name => writeFile(join(repo, name), 'Full file')));
  const result = await run({ include: names });
  expect(result.exit).toBe(0);
  expect(chats).toHaveLength(1);
  expect(filesFor(0).map(file => file.filename)).toEqual(['brief.md', 'changes.diff.txt', ...names]);
  expect(uploads).toHaveLength(10);
  const material = await assembleReview({ brief: 'brief.md', diff: 'change.patch', base: 'HEAD' }, repo);
  const instructions = inlineReview(material).split('\n\n# BRIEF\n')[0];
  expect(prompt(0)).toBe([
    instructions, '', 'The review material is in your workspace:', '- brief.md: the requirements (read it first)',
    '- changes.diff.txt: the patch under review', 'Scope: a supplied patch. Files outside this scope are not part of the change.',
    ...names.map(name => '- ' + name + ': full file'),
    'These files are attached to this message, so their contents are already in your context; they are also saved in your workspace. Do not call read_file for them. Do not edit any file.',
  ].join('\n'));
  expect(result.events[0].warnings).not.toContainEqual(expect.stringContaining('sending the review material'));
});

test.each(['immediate', 'late'])('stages one full file before a guided review and uses the final turn context (%s usage)', async availability => {
  const names = ['first.cs', ...Array.from({ length: 7 }, (_, i) => 'file-' + i + '.txt')];
  const ids = ['material-answer', 'review-answer', 'extra-answer'];
  const { run, repo, chats, uploads, prompt, filesFor, fetcher, entries, storage } = await reviewFixture([
    reviewAnswer({ verdict: 'FAIL' }, { id: ids[0] }),
    reviewAnswer({}, { raw: jsonBlock({ needFiles: ['first.cs', 'context.txt'] }), id: ids[1] }),
    reviewAnswer({ nits: ['Final answer'] }, { id: ids[2] }),
  ]);
  await trackReviewFiles(repo, { 'first.cs': 'x'.repeat(64), 'context.txt': 'Context' });
  await writeFile(join(repo, 'change.patch'), 'diff --git a/first.cs b/first.cs\n--- a/first.cs\n+++ b/first.cs\n');
  await writeFile(join(repo, 'guide.txt'), 'Fixture guide');
  await Promise.all(names.slice(1).map(name => writeFile(join(repo, name), 'Full file')));
  const transport = fetcher.getMockImplementation()!;
  const quotaReadsAtSend: number[] = [];
  const historyReadsAfterSend: number[] = [];
  let quotaReads = 0;
  fetcher.mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/_serverFn/' + 'a'.repeat(64)) quotaReads++;
    if (pathname === '/api/chat') quotaReadsAtSend.push(quotaReads);
    if (pathname !== '/_serverFn/' + messagesId) return transport(url, init);
    historyReadsAfterSend.push(chats.length);
    const result: Message[] = ids.slice(0, chats.length).map((id, index) => ({
      id: id!, messageId: id!, role: 'assistant', parts: [], createdAt: Date.now(),
      metadata: { usdMicros: index + 1, promptTokens: [12_000, 9_000, 10_000][index], completionTokens: 2 },
    }));
    if (availability === 'late') {
      // An unrelated fresh reply must never match a pending staging turn by timestamp.
      const unrelated: Message = {
        id: 'unrelated-answer', messageId: 'unrelated-answer', role: 'assistant', parts: [], createdAt: Date.now(),
        metadata: { usdMicros: 1000 },
      };
      if (chats.length === 1) result.shift();
      result.push(unrelated);
    }
    return Response.json(toJSON({ result }).t);
  });
  const result = await run({ guide: 'guide.txt', include: names.slice(1), maxTokens: 18_000, web: true });
  expect(result.exit).toBe(0);
  expect(chats).toHaveLength(3);
  expect(chats[0]).not.toHaveProperty('id');
  expect(chats[0]).toMatchObject({ model: 'gpt-6-1-sol', reasoningEffort: 'low', enabledTools: [] });
  expect(chats[1]).toMatchObject({ id: fixtureThread, model: 'gpt-6-1-sol', reasoningEffort: 'high', enabledTools: [] });
  expect(chats[2]).toMatchObject({ id: fixtureThread });
  expect(prompt(0)).toBe('Review material, part 1 of 2: full copies of 1 files (first.cs.txt). They are attached to this ' +
    'message, so their contents are already in your context. The review request follows in a later message. Do not review yet. Reply with just: OK');
  const fixed = ['brief.md', 'review-guide.md', 'changes.diff.txt'];
  expect(filesFor(0)).toMatchObject([{ filename: 'first.cs.txt', data: 'fixture-key-4' }]);
  expect(filesFor(1).map(file => file.filename)).toEqual([...fixed, ...names.slice(1)]);
  expect(uploads.map(file => file.name)).toEqual([...fixed, 'first.cs.txt', ...names.slice(1), 'context.txt']);
  expect(prompt(1)).toContain('- first.cs.txt: full file (attached to an earlier message)\n- file-0.txt: full file\n');
  expect(prompt(1)?.split('\n').at(-1)).toBe('These files are attached to this message or to an earlier message in this chat, ' +
    'so their contents are already in your context; they are also saved in your workspace. Do not call read_file for them. Do not edit any file.');
  expect(prompt(2)).toContain('Here are the files you asked for: context.txt. Not sent: first.cs (already attached)');
  expect(quotaReadsAtSend[1]).toBe(quotaReadsAtSend[0]);
  expect(quotaReadsAtSend[2]).toBe(quotaReadsAtSend[1]! + 1);
  expect(historyReadsAfterSend).toEqual([1, 2, 3]);
  const estimateChars = prompt(1)!.length + uploads.slice(0, -1).reduce((sum, file) => sum + file.content.length, 0) + 10;
  const totalEstimateChars = estimateChars + 9_000 * 4 + 'Context'.length + prompt(2)!.length;
  const row = JSON.parse(await readFile(storage.history, 'utf8'));
  expect(row.estimatedCombinedPctRaw).toBeCloseTo(totalEstimateChars / 4 / 100_000 * 2, 12);
  expect(row.estimatedTokens).toBe(Math.round(totalEstimateChars / 4));
  const warning = 'the site accepts 10 files per message; sending the review material in 2 messages';
  expect(result.events[0].warnings.filter((message: string) => message.includes('sending the review material'))).toEqual([warning]);
  expect(result.events[0]).toMatchObject({
    text: reviewReport({ nits: ['Final answer'] }), verdict: 'PASS',
    usage: { usdMicros: 6, promptTokens: 31_000, completionTokens: 6 },
    review: { round: 1, requestedFiles: [{ path: 'first.cs', sent: false, reason: 'already attached' },
      { path: 'context.txt', sent: true, reason: null }] },
  });
  const [entry] = Object.values(JSON.parse(await readFile(entries, 'utf8')));
  expect(entry).toMatchObject({ round: 1, threadId: fixtureThread, promptTokens: 10_000 });
});

test('keeps all four fixed attachments in the final message of an overflow review', async () => {
  const { run, repo, chats, filesFor, prompt } = await reviewFixture([reviewAnswer({}, { raw: 'OK' }), reviewAnswer()]);
  const names = Array.from({ length: 8 }, (_, i) => 'file-' + i + '.txt');
  await Promise.all([...names, 'guide.txt', 'prior.json'].map(name => writeFile(join(repo, name), 'Fixture')));
  const result = await run({ guide: 'guide.txt', previous: 'prior.json', include: names });
  expect(result.exit).toBe(0);
  expect(chats).toHaveLength(2);
  expect(filesFor(0).map(file => file.filename)).toEqual(names.slice(0, 2));
  expect(filesFor(1).map(file => file.filename)).toEqual([
    'brief.md', 'review-guide.md', 'changes.diff.txt', 'previous-review.json', ...names.slice(2),
  ]);
  expect(prompt(1)?.match(/^- .*: full file \(attached to an earlier message\)$/gm)).toEqual(
    names.slice(0, 2).map(name => '- ' + name + ': full file (attached to an earlier message)'),
  );
});

test('stages an auto-continued overflow review in its existing chat and advances one registry round', async () => {
  const { run, repo, chats, entries, checks } = await reviewFixture([
    reviewAnswer(), reviewAnswer({}, { raw: 'OK' }),
    sse({ type: 'text-delta', id: 'text', delta: reviewReport() }, '[DONE]'),
  ]);
  expect((await run()).exit).toBe(0);
  const previous = JSON.parse(await readFile(entries, 'utf8'));
  const [key] = Object.keys(previous);
  const names = Array.from({ length: 9 }, (_, i) => 'file-' + i + '.txt');
  await Promise.all(names.map(name => writeFile(join(repo, name), 'Full file')));
  const result = await run({ include: names });
  expect(result.exit).toBe(0);
  expect(result.events[0]).toMatchObject({ threadId: fixtureThread, review: { round: 2 } });
  expect(checks).toEqual([fixtureThread]);
  expect(chats.slice(1)).toEqual([
    expect.objectContaining({ id: fixtureThread, reasoningEffort: 'low' }),
    expect.objectContaining({ id: fixtureThread, reasoningEffort: 'high' }),
  ]);
  expect(JSON.parse(await readFile(entries, 'utf8'))).toEqual({
    [key!]: expect.objectContaining({ threadId: fixtureThread, round: previous[key!].round + 1 }),
  });
});

test.each([
  ['the usage lookup before the final send', 9, false],
  ['the usage lookup before a second staging send', 19, false],
  ['recovery of the final POST', 9, true],
] as const)('blocks the staged review when auth changes during %s', async (_when, fileCount, rejectPost) => {
  const { run, repo, chats, fetcher, entries } = await reviewFixture([reviewAnswer({}, { raw: 'OK' }), reviewAnswer()]);
  const names = Array.from({ length: fileCount }, (_, i) => 'file-' + i + '.txt');
  await Promise.all(names.map(name => writeFile(join(repo, name), 'Full file')));
  const recover = vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
  });
  const transport = fetcher.getMockImplementation()!;
  let laterPosts = 0;
  let expired = false;
  fetcher.mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    const laterPost = chats.length > 0 && pathname === '/api/chat';
    if (laterPost) laterPosts++;
    if (!expired && (rejectPost ? laterPost : pathname === '/_serverFn/' + messagesId)) {
      expired = true;
      return new Response(null, { status: 401 });
    }
    return transport(url, init);
  });
  const result = await run({ include: names });
  expect(result.exit).toBe(2);
  expect(result.events[0].error).toEqual({ code: 'AUTH_REQUIRED', message: 'The sign-in changed during the review. Run the request again.' });
  expect(recover).toHaveBeenCalledOnce();
  expect(chats).toHaveLength(1);
  expect(laterPosts).toBe(rejectPost ? 1 : 0);
  await expect(stat(entries)).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['complete', 'partial'])('rejects a %s final review from a different chat without saving a verdict', async state => {
  const conflicting = sse({ type: 'text-delta', id: 'text', delta: reviewReport() },
    { type: 'data-threadid', data: 'different_review_thread' },
    ...(state === 'complete' ? ['[DONE]'] : []));
  const { run, repo, chats, entries } = await reviewFixture([reviewAnswer({}, { raw: 'OK' }), conflicting]);
  const names = Array.from({ length: 9 }, (_, i) => 'file-' + i + '.txt');
  await Promise.all(names.map(name => writeFile(join(repo, name), 'Full file')));
  const result = await run({ include: names, out: 'review.md' });
  expect(result.exit).toBe(7);
  expect(chats[1]).toMatchObject({ id: fixtureThread });
  expect(result.events[0]).toMatchObject({ threadId: fixtureThread, text: '', verdict: 'UNKNOWN', out: null,
    error: { code: 'SITE_CHANGED', message: 'The site returned a different chat ID.' } });
  await expect(stat(entries)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(join(repo, 'review.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(join(repo, 'review.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('rejects an extra answer from a different chat and keeps the last valid staged review', async () => {
  const initial = { nits: ['Verified review'], needFiles: ['context.txt'] };
  const { run, repo, chats, entries } = await reviewFixture([
    reviewAnswer({}, { raw: 'OK' }), reviewAnswer(initial),
    reviewAnswer({ verdict: 'FAIL' }, { thread: 'different_review_thread' }),
  ]);
  const names = Array.from({ length: 9 }, (_, i) => 'file-' + i + '.txt');
  await Promise.all(names.map(name => writeFile(join(repo, name), 'Full file')));
  await trackReviewFiles(repo, { 'context.txt': 'Requested context' });
  const result = await run({ include: names, out: 'review.md' });
  expect(result.exit).toBe(7);
  expect(chats[2]).toMatchObject({ id: fixtureThread });
  expect(result.events[0]).toMatchObject({ threadId: fixtureThread, verdict: 'PASS', text: reviewReport(initial),
    review: { requestedFiles: [{ path: 'context.txt', sent: false, reason: 'send failed' }] },
    error: { code: 'SITE_CHANGED', message: 'The site returned a different chat ID.' } });
  expect(JSON.parse(await readFile(join(repo, 'review.json'), 'utf8'))).toMatchObject({ threadId: fixtureThread, verdict: 'PASS' });
  const [{ resultFile }] = Object.values(JSON.parse(await readFile(entries, 'utf8'))) as { resultFile: string }[];
  expect(JSON.parse(await readFile(resultFile, 'utf8'))).toMatchObject({ threadId: fixtureThread, verdict: 'PASS' });
});

test('stages full files in batches of ten and seven before reviewing in an explicit thread', async () => {
  const names = Array.from({ length: 25 }, (_, i) => 'file-' + i + '.txt');
  const { run, repo, chats, uploads, prompt, filesFor, entries } = await reviewFixture([
    reviewAnswer({}, { raw: 'OK' }), reviewAnswer({}, { raw: 'OK' }), reviewAnswer(),
  ]);
  await Promise.all(names.map(name => writeFile(join(repo, name), 'Full file')));
  await writeFile(join(repo, 'oversize.txt'), Buffer.alloc(5 * 1024 * 1024 + 1));
  const result = await withStderrTty(true, () => run({
    thread: fixtureThread, include: [...names.slice(0, 4), 'oversize.txt', ...names.slice(4)],
  }, { json: false }));
  expect(result.exit).toBe(0);
  expect(chats).toHaveLength(3);
  expect(chats[0]).toMatchObject({ id: fixtureThread, reasoningEffort: 'low' });
  expect(chats[1]).toMatchObject({ id: fixtureThread, reasoningEffort: 'low' });
  expect(chats[2]).toMatchObject({ id: fixtureThread, reasoningEffort: 'high' });
  const fixed = ['brief.md', 'changes.diff.txt'];
  expect(filesFor(0).map(file => file.filename)).toEqual(names.slice(0, 10));
  expect(filesFor(1).map(file => file.filename)).toEqual(names.slice(10, 17));
  expect(filesFor(2).map(file => file.filename)).toEqual([...fixed, ...names.slice(17)]);
  expect(uploads.map(file => file.name)).toEqual([...fixed, ...names]);
  expect(prompt(1)).toContain('Review material, part 2 of 3: full copies of 7 files (' + names.slice(10, 17).join(', ') + ').');
  expect(prompt(2)?.match(/\(attached to an earlier message\)/g)).toHaveLength(17);
  const stderr = result.stderr.join('');
  expect(stderr.match(/the site accepts 10 files per message; sending the review material in 3 messages/g)).toHaveLength(1);
  expect(stderr).toContain('sending review material 1/2');
  expect(stderr).toContain('sending review material 2/2');
  expect(stderr).toContain('reviewing');
  expect(stderr.indexOf('sending the review material')).toBeLessThan(stderr.indexOf('sending review material 1/2'));
  const [entry] = Object.values(JSON.parse(await readFile(entries, 'utf8')));
  expect(entry).toMatchObject({ round: 2, threadId: fixtureThread });
});

test.each([
  ['HTTP quota rejection', () => Response.json({ code: 'rate_limit:chat', message: 'Out of quota' }, { status: 429 }),
    4, 'QUOTA', 'The site rejected the message (HTTP 429): Out of quota'],
  ['stream error after an apparent verdict', () => sse({ type: 'start', messageId: 'stage-reply' },
    { type: 'text-delta', id: 't', delta: reviewReport() }, { type: 'error', errorText: 'Staging failed' }),
    1, 'API_ERROR', 'The site reported an error: Staging failed'],
  ['unaccepted stream', () => sse({ type: 'finish', finishReason: 'stop' }, '[DONE]'),
    8, 'NETWORK', 'The event stream ended before the review was accepted.'],
] as const)('a failed staging send preserves its error code and writes no review entry (%s)', async (_label, reply, exit, code, message) => {
  const { run, repo, chats, uploads, entries } = await reviewFixture([reply()]);
  const names = Array.from({ length: 9 }, (_, i) => 'file-' + i + '.txt');
  await Promise.all(names.map(name => writeFile(join(repo, name), 'Full file')));
  const result = await run({ include: names, out: 'review.md' });
  expect(result.exit).toBe(exit);
  expect(result.events[0]).toMatchObject({ text: '', verdict: 'UNKNOWN', out: null, review: { round: 1 },
    error: { code, message: 'Sending review material part 1 of 2 failed: ' + message } });
  expect(chats).toHaveLength(1);
  expect(uploads).toHaveLength(11);
  await expect(stat(entries)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(join(repo, 'review.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('sends only safe new tracked requests and sums usage from the two assistant messages', async () => {
  const first = 'review_assistant_1';
  const last = 'review_assistant_2';
  const { run, repo, chats, uploads, prompt, fetcher, entries } = await reviewFixture([
    reviewAnswer({ verdict: 'FAIL', needFiles: ['tracked.cs', 'untracked.txt', '.env', '../x', 'already.txt'] },
      { id: first }),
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
    ' Now give the complete review as the json block.');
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
  const { run, repo, chats, uploads, prompt, filesFor } = await reviewFixture([
    reviewAnswer({ needFiles: requested.slice(0, 10) }),
    reviewAnswer({ needFiles: requested.slice(10) }),
    reviewAnswer({ needFiles: ['final.txt'] }),
  ]);
  await trackReviewFiles(repo, Object.fromEntries(requested.map(path => [path, 'Context'])));
  const result = await run();
  expect(result.exit).toBe(0);
  expect(chats).toHaveLength(3);
  expect(uploads.slice(2).map(file => file.name)).toEqual(requested.slice(0, 20));
  expect(filesFor(2).map(file => file.filename)).toEqual(requested.slice(10, 20));
  const messageLimit = 'message limit reached (10 files per message)';
  expect(prompt(2)).toContain('Not sent: context-20.txt (' + messageLimit + '), context-21.txt (' + messageLimit + ')');
  expect(prompt(2)).toMatch(/Now give the complete review as the json block\. Do not request more files\.$/);
  expect(result.events[0].review.requestedFiles.slice(20)).toEqual([
    { path: 'context-20.txt', sent: false, reason: messageLimit },
    { path: 'context-21.txt', sent: false, reason: messageLimit },
    { path: 'final.txt', sent: false, reason: 'extra round limit reached' },
  ]);
  expect(result.stderr).toContain('The reviewer still wanted: final.txt. Add them with --include.\n');
}, 20_000);

test('caps one automatic file round at 10 and tells the reviewer why the other files were skipped', async () => {
  const requested = Array.from({ length: 12 }, (_, i) => 'context-' + i + '.txt');
  const { run, repo, uploads, prompt, filesFor } = await reviewFixture([requestAnswer(requested), reviewAnswer()]);
  await trackReviewFiles(repo, Object.fromEntries(requested.map(path => [path, 'Context'])));
  const result = await run();
  expect(result.exit).toBe(0);
  expect(uploads.slice(2).map(file => file.name)).toEqual(requested.slice(0, 10));
  expect(filesFor(1).map(file => file.filename)).toEqual(requested.slice(0, 10));
  expect(prompt(1)).toContain('Not sent: context-10.txt (message limit reached (10 files per message)), ' +
    'context-11.txt (message limit reached (10 files per message))');
  expect(result.events[0].review.requestedFiles.slice(10)).toEqual(requested.slice(10).map(path => ({
    path, sent: false, reason: 'message limit reached (10 files per message)',
  })));
}, 20_000);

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

test('prints only the rendered report in human mode and inlines requested files when asked', async () => {
  const { repo, run, chats, uploads, prompt } = await reviewFixture([
    requestAnswer(['tracked.txt']), reviewAnswer({ nits: ['Final'] }),
  ]);
  await trackReviewFiles(repo, { 'tracked.txt': 'Requested context' });
  vi.stubEnv('NO_COLOR', '1');
  const result = await withStderrTty(true, () => run({ inline: true }, { json: false }));
  expect(result.exit).toBe(0);
  expect(result.stdout).toBe('VERDICT: PASS\n\n## REQUIREMENTS\n- none\n\n## UNREQUESTED CHANGES\n- none\n\n## FINDINGS\n- none\n\n## NITS\n- Final\n');
  expect(result.stderr).toContain('\r⠋ reviewing 0s');
  expect(result.stderr).toContain('kai: the reviewer asked for 1 file; sending 1 (extra round 1 of 2)\n');
  expect(chats[1]).toMatchObject({ id: fixtureThread });
  expect(prompt(1)).toContain('\n\n<file path="tracked.txt">\nRequested context\n</file>');
  expect(uploads).toEqual([]);
});

test('refuses oversized initial and continued contexts before uploading even with --force', async () => {
  const { run, uploads, chats, checks } = await reviewFixture([reviewAnswer(), reviewAnswer()]);
  const initial = await run({ maxTokens: 8000 }, { force: true });
  expect(initial.exit).toBe(1);
  expect(initial.events[0].error).toEqual({ code: 'USAGE',
    message: 'This review would send about 8.009k tokens (limit 8k): diff <0.1k, brief <0.1k, fixed overhead 8k. ' +
      'Raise or drop --max-tokens to send it.' });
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
  const warning = 'The reviewer asked for 1 file; not sent (--max-tokens limit). Add them with --include.';
  expect(result.exit).toBe(0);
  expect(result.events[0]).toMatchObject({ error: null, verdict: 'PASS', warnings: expect.arrayContaining([warning]),
    review: { requestedFiles: [{ path: 'tracked.txt', sent: false, reason: '--max-tokens limit' }] } });
  expect(uploads).toHaveLength(2);
  expect(chats).toHaveLength(1);
});

test('rechecks the quota before an extra message and retains the initial review when the quota blocks it', async () => {
  const initial = { verdict: 'FAIL', needFiles: ['tracked.txt', '.env'] };
  const { repo, run, uploads, chats, fetcher, storage } = await reviewFixture([reviewAnswer(initial)]);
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
  const result = await run({ out: 'review.md' });
  const warning = 'The reviewer asked for 1 file; not sent (budget guard). Add them with --include.';
  expect(result.exit).toBe(10);
  expect(result.events[0]).toMatchObject({ text: reviewReport(initial), verdict: 'FAIL',
    error: { code: 'REVIEW_FAIL' }, quota: { before: { daily: { remainingPercent: expect.any(Number) } },
      after: { daily: { remainingPercent: 0 } } } });
  expect(result.events[0].warnings.filter((item: string) => item.includes('budget guard'))).toEqual([warning]);
  const { requestedFiles } = result.events[0].review;
  expect(requestedFiles).toEqual([{ path: 'tracked.txt', sent: false, reason: 'budget guard' },
    { path: '.env', sent: false, reason: 'looks like a secret' }]);
  expect(result.events[0].usage).toMatchObject({ usdMicros: 2134 });
  const row = JSON.parse(await readFile(storage.history, 'utf8'));
  expect(result.events[0].estimate.combinedPct).toBeCloseTo(row.estimatedCombinedPctRaw * 5);
  expect(JSON.parse(await readFile(join(repo, 'review.json'), 'utf8'))).toMatchObject({
    warnings: result.events[0].warnings, requestedFiles,
  });
  expect(await readFile(join(repo, 'review.md'), 'utf8')).toContain(warning);
  expect(result.events[0].quota.before.daily.remainingPercent).toBeGreaterThan(0);
  expect(uploads).toHaveLength(2);
  expect(chats).toHaveLength(1);
});

test('skips oversized, binary, folder and missing tracked requests', async () => {
  const { repo, run, uploads, prompt } = await reviewFixture([
    requestAnswer(['large.txt', 'packed.bin', 'photo.png', 'document.pdf', 'document.docx', 'book.xlsx', 'src/', 'missing.txt']),
    reviewAnswer(),
  ]);
  await mkdir(join(repo, 'src'));
  await trackReviewFiles(repo, { 'large.txt': 'x'.repeat(64 * 1024 + 1), 'packed.bin': Buffer.from([0, 1]),
    'photo.png': Buffer.from([0, 1]), 'document.pdf': Buffer.from([0, 1]), 'document.docx': Buffer.from([0, 1]),
    'book.xlsx': Buffer.from([0, 1]), 'src/context.txt': 'Context', 'missing.txt': 'Now deleted' });
  await rm(join(repo, 'missing.txt'));
  const result = await run();
  expect(result.exit).toBe(0);
  expect(result.events[0].review.requestedFiles).toEqual([
    { path: 'large.txt', sent: false, reason: 'too large for an automatic request (65 KB); add it with --include' },
    ...['packed.bin', 'photo.png', 'document.pdf', 'document.docx', 'book.xlsx'].map(path => ({
      path, sent: false, reason: 'binary; add it with --include',
    })),
    { path: 'src/', sent: false, reason: 'a folder; ask for files' },
    { path: 'missing.txt', sent: false, reason: 'not found' },
  ]);
  expect(prompt(1)).toContain('src/ (a folder; ask for files), missing.txt (not found)');
  expect(uploads).toHaveLength(2);
}, 20_000);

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
  const { run } = await reviewFixture([reviewAnswer({ verdict })]);
  const result = await run({ failOn });
  expect(result.exit).toBe(exit);
  expect(result.events[0]).toMatchObject({ verdict, ok: exit === 0, review: { json: 'ok' } });
});

test('prints and saves raw output when the JSON block is invalid', async () => {
  const raw = 'VERDICT: PASS\n\n```json\n{broken}\n```';
  const { repo, run, entries } = await reviewFixture([reviewAnswer({}, { raw })]);
  const result = await withStderrTty(false, () => run({ out: 'review.md' }, { json: false }));
  expect(result.exit).toBe(0);
  expect(result.stdout).toBe(raw + '\n');
  expect(result.stderr).toContain("kai: The review's JSON block was missing or invalid; structured findings are unavailable.\n");
  expect(result.stderr.join('')).not.toContain('reviewing');
  expect((await readFile(join(repo, 'review.md'), 'utf8')).endsWith(raw + '\n')).toBe(true);
  await expect(stat(entries)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('keeps a valid JSON FAIL verdict when needFiles contains a malformed entry', async () => {
  const raw = jsonBlock({ verdict: 'FAIL', needFiles: [false] });
  const { run, chats } = await reviewFixture([reviewAnswer({}, { raw })]);
  const result = await run({ failOn: 'fail' });
  expect(result.exit).toBe(10);
  expect(result.events[0]).toMatchObject({ text: raw, verdict: 'FAIL', warnings: expect.arrayContaining(['Dropped 1 malformed entries.']),
    review: { json: 'ok', requestedFiles: [] } });
  expect(chats).toHaveLength(1);
});

test('asks for the final review without files when request-only replies outlast both file rounds', async () => {
  const { run, chats, uploads, prompt } = await reviewFixture([
    requestAnswer(['one.txt']), requestAnswer(['two.txt']), requestAnswer(['three.txt']), reviewAnswer({ nits: ['Final'] }),
  ]);
  const result = await run();
  expect(result.exit).toBe(0);
  expect(result.events[0]).toMatchObject({ text: reviewReport({ nits: ['Final'] }), verdict: 'PASS',
    review: { requestedFiles: ['one.txt', 'two.txt', 'three.txt'].map((path, index) => ({
      path, sent: false, reason: index === 2 ? 'extra round limit reached' : 'not tracked',
    })) } });
  expect(chats).toHaveLength(4);
  expect(uploads).toHaveLength(2);
  expect(prompt(2)).toMatch(/Do not request more files\.$/);
  expect(prompt(3)).toBe('Here are the files you asked for: none. Not sent: three.txt (extra round limit reached)' +
    ' Now give the complete review as the json block. Do not request more files.');
  expect(result.stderr).toContain('The reviewer still wanted: three.txt. Add them with --include.\n');
});

test('never promotes a request-only reply to the final result, including with auto files disabled', async () => {
  const { run, entries, chats, uploads, prompt } = await reviewFixture([
    requestAnswer(['one.txt']), requestAnswer(['two.txt']),
  ]);
  const result = await run({ noAutoFiles: true, out: 'review.md' });
  expect(result.events[0]).toMatchObject({ text: '', verdict: 'UNKNOWN', out: null, review: { json: 'missing', findings: null,
    requestedFiles: ['one.txt', 'two.txt'].map(path => ({ path, sent: false, reason: 'automatic file requests disabled' })) } });
  expect(chats).toHaveLength(2);
  expect(uploads).toHaveLength(2);
  expect(prompt(1)).toMatch(/Do not request more files\.$/);
  await expect(stat(entries)).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each([
  ['commit', { commit: 'HEAD' }, 'committed context', false],
  ['range', { range: 'HEAD^..HEAD' }, 'committed context', false],
  ['staged', { staged: true }, 'staged context', true],
  ['base', {}, 'working context', true],
  ['supplied patch', { diff: 'change.patch' }, 'working context', true],
] as const)('fulfills file requests from the %s snapshot', async (mode, selection, expected, indexTracks) => {
  const { repo, run, uploads } = await reviewFixture([
    requestAnswer(['context.txt', 'index-only.txt']), reviewAnswer(),
  ]);
  await trackReviewFiles(repo, { 'context.txt': 'committed context' });
  await runGit(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks', 'commit', '-qm', 'target']);
  await trackReviewFiles(repo, { 'context.txt': 'staged context', 'index-only.txt': 'Index only' });
  await writeFile(join(repo, 'context.txt'), 'working context');
  const result = await run({ diff: undefined, diffOnly: true, out: 'review.md', ...selection });
  expect(result.exit).toBe(0);
  const report = await readFile(join(repo, 'review.md'), 'utf8');
  if (mode === 'base') expect(report).toContain('\n- Base: HEAD\n');
  else expect(report).not.toContain('\n- Base:');
  expect(uploads.slice(2).map(({ name, content }) => [name, content])).toEqual([
    ['context.txt', expected], ...(indexTracks ? [['index-only.txt', 'Index only']] : []),
  ]);
  expect(result.events[0].review.requestedFiles).toEqual([
    { path: 'context.txt', sent: true, reason: null },
    { path: 'index-only.txt', sent: indexTracks, reason: indexTracks ? null : 'not tracked' },
  ]);
}, 20_000);

test('allows exactly 64 KB per requested file and 160 KB across the whole run', async () => {
  const { repo, run, uploads } = await reviewFixture([
    requestAnswer(['a.txt', 'b.txt']), requestAnswer(['c.txt', 'd.txt']), reviewAnswer(),
  ]);
  await trackReviewFiles(repo, {
    'a.txt': 'x'.repeat(64 * 1024), 'b.txt': 'x'.repeat(64 * 1024), 'c.txt': 'x'.repeat(32 * 1024), 'd.txt': 'x',
  });
  const result = await run({}, { force: true });
  expect(result.exit).toBe(0);
  expect(uploads.slice(2).map(({ name, bytes }) => [name, bytes.byteLength])).toEqual([
    ['a.txt', 64 * 1024], ['b.txt', 64 * 1024], ['c.txt', 32 * 1024],
  ]);
  expect(result.events[0].review.requestedFiles.map(({ sent, reason }: { sent: boolean; reason: string | null }) =>
    [sent, reason])).toEqual([[true, null], [true, null], [true, null], [false, 'run limit reached; add it with --include']]);
});

test('allows a supported binary as an explicit workspace include', async () => {
  const { repo, run, uploads } = await reviewFixture([reviewAnswer()]);
  const bytes = Buffer.from([0, 1, 2]);
  await writeFile(join(repo, 'document.pdf'), bytes);
  expect((await run({ include: ['document.pdf'] })).exit).toBe(0);
  expect(uploads.at(-1)).toMatchObject({ name: 'document.pdf', bytes, mimeType: 'application/pdf' });
});

test('a rejected initial continuation leaves its registry entry and report intact', async () => {
  const { repo, run, entries } = await reviewFixture([reviewAnswer(), new Response('Rejected', { status: 500 })]);
  const options = { out: 'review.md' };
  await run(options);
  const registry = await readFile(entries, 'utf8');
  const [{ resultFile }] = Object.values(JSON.parse(registry)) as { resultFile: string }[];
  const saved = await readFile(resultFile, 'utf8');
  const out = join(repo, 'review.md');
  const report = await readFile(out, 'utf8');
  const failed = await run(options);
  expect(failed.exit).toBe(1);
  expect(failed.events[0]).toMatchObject({ text: '', verdict: 'UNKNOWN', out: null, error: { code: 'API_ERROR' } });
  expect(await readFile(entries, 'utf8')).toBe(registry);
  expect(await readFile(resultFile, 'utf8')).toBe(saved);
  expect(await readFile(out, 'utf8')).toBe(report);
});

test.each([
  ['HTTP error', () => new Response('Rejected', { status: 500 }), 'API_ERROR'],
  ['HTTP 201', () => new Response(reviewAnswer(), { status: 201, headers: { 'content-type': 'text/event-stream' } }), 'API_ERROR'],
  ['no acceptance event', () => sse({ type: 'finish', finishReason: 'stop' }, '[DONE]'), 'NETWORK'],
])('marks an unaccepted extra send as failed and keeps the cached round (%s)', async (_label, rejected, code) => {
  const { run, repo, entries, uploads } = await reviewFixture([
    reviewAnswer({ nits: ['Saved'] }), requestAnswer(['context.txt']), rejected(),
  ]);
  await trackReviewFiles(repo, { 'context.txt': 'Requested context' });
  await run();
  const registry = await readFile(entries, 'utf8');
  const [{ resultFile }] = Object.values(JSON.parse(registry)) as { resultFile: string }[];
  const saved = await readFile(resultFile, 'utf8');
  const failed = await run();
  expect(failed.events[0]).toMatchObject({ ok: false, error: { code }, text: '', verdict: 'UNKNOWN',
    review: { round: 2, requestedFiles: [{ path: 'context.txt', sent: false, reason: 'send failed' }] } });
  expect(uploads.at(-1)?.name).toBe('context.txt');
  expect(failed.events[0].files).not.toContain('context.txt');
  expect(await readFile(entries, 'utf8')).toBe(registry);
  expect(await readFile(resultFile, 'utf8')).toBe(saved);
});

test('retains the last valid review and accepted files when a later send fails', async () => {
  const structured = { needFiles: ['second.txt'], nits: ['Keep this review'] };
  const { run, repo } = await reviewFixture([
    requestAnswer(['first.txt']), reviewAnswer(structured), new Response('Rejected', { status: 500 }),
  ]);
  await trackReviewFiles(repo, { 'first.txt': 'First context', 'second.txt': 'Second context' });
  const result = await run({ out: 'review.md' });
  expect(result.exit).toBe(1);
  expect(result.events[0]).toMatchObject({ text: reviewReport(structured), verdict: 'PASS', error: { code: 'API_ERROR' },
    files: ['brief.md', 'changes.diff.txt', 'first.txt'], review: { json: 'ok', requestedFiles: [
      { path: 'first.txt', sent: true, reason: null }, { path: 'second.txt', sent: false, reason: 'send failed' },
    ] } });
  expect(await readFile(join(repo, 'review.md'), 'utf8')).toContain('## NITS\n- Keep this review');
});

test.each([false, true])('keeps the previous result if the atomic registry write fails (reuse round: %s)', async fresh => {
  const { run, entries } = await reviewFixture([reviewAnswer({ nits: ['Original'] }), reviewAnswer({ nits: ['Replacement'] })]);
  await run();
  const registry = await readFile(entries, 'utf8');
  const [{ resultFile }] = Object.values(JSON.parse(registry)) as { resultFile: string }[];
  const saved = await readFile(resultFile, 'utf8');
  const files: string[] = [];
  const write = localPaths.writeAtomic;
  vi.spyOn(localPaths, 'writeAtomic').mockImplementation(async (path, ...args) => {
    if (path === entries) throw new Error('Simulated registry write failure');
    await write(path, ...args);
    files.push(path);
  });
  const next = await run({ fresh });
  expect(next.exit).toBe(0);
  expect(next.stderr).toContain('kai: Could not save the review session.\n');
  expect(files).toHaveLength(1);
  expect(files[0]).not.toBe(resultFile);
  expect(await readFile(entries, 'utf8')).toBe(registry);
  expect(await readFile(resultFile, 'utf8')).toBe(saved);
});

test.each(['registry', 'history'] as const)('guards an explicit thread with a stdin brief using prior %s tokens', async source => {
  const { run, entries, fetcher, uploads, chats } = await reviewFixture([]);
  const prior = (thread: string, age: number, promptTokens: number) => ({
    threadId: thread, savedAt: new Date(Date.now() - age).toISOString(), round: 1,
    model: 'gpt-6-1-sol', promptTokens, resultFile: 'prior.json',
  });
  if (source === 'registry') {
    await writeFile(entries, JSON.stringify({
      ['a'.repeat(64)]: prior(fixtureThread, 1000, 143_000),
      ['b'.repeat(64)]: prior(fixtureThread, 2000, 1000),
      ['c'.repeat(64)]: prior('unrelated_thread', 0, 1000),
    }));
  }
  const message = (age: number, promptTokens: number, completionTokens: number): Message => ({
    id: 'from-history', messageId: 'from-history', role: 'assistant', parts: [], createdAt: Date.now() - age,
    metadata: { promptTokens, completionTokens },
  });
  const transport = fetcher.getMockImplementation()!;
  let historyReads = 0;
  fetcher.mockImplementation((url, init) => {
    if (new URL(String(url)).pathname !== '/_serverFn/' + messagesId) return transport(url, init);
    historyReads++;
    return Promise.resolve(Response.json(toJSON({ result: [
      message(1000, 81_000, 62_000), message(2000, 1_000, 10),
      { ...message(0, 0, 0), role: 'user' },
    ] }).t));
  });
  vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(() => Readable.from(['Piped brief'])[Symbol.asyncIterator]());
  setTerminalCheck(() => false);
  try {
    const result = await run({ thread: fixtureThread, brief: '-', maxTokens: 150_000 });
    expect(result.exit).toBe(1);
    expect(result.events[0].error.message).toContain('about 151.006k tokens (limit 150k)');
    expect(historyReads).toBe(source === 'registry' ? 0 : 1);
    expect(uploads).toEqual([]);
    expect(chats).toEqual([]);
  } finally {
    setTerminalCheck(() => process.stdin.isTTY === true);
  }
});


const bigReviewLine = 'Give the complete review now. List any missing repository paths in needFiles. If kai sends them, give an updated review.';

test.each([false, true])('sends an uncapped 200k-token inline review and warns once (JSON: %s)', async json => {
  const { repo, run, chats, uploads, prompt } = await reviewFixture([reviewAnswer()]);
  await writeFile(join(repo, 'change.patch'), 'x'.repeat(767_980));
  const blocked = await run({ inline: true, maxTokens: 199_999 }, { force: true, maxInput: Number.MAX_SAFE_INTEGER });
  expect(blocked.events[0].error).toEqual({ code: 'USAGE',
    message: 'This review would send about 200k tokens (limit 199.999k): diff 192k, brief <0.1k, fixed overhead 8k. ' +
      'Raise or drop --max-tokens to send it.' });
  expect(blocked.exit).toBe(1);
  expect(chats).toEqual([]);
  const result = await run({ inline: true }, { json, force: true, maxInput: Number.MAX_SAFE_INTEGER });
  const warning = 'warning: big review: about 200k tokens (diff 192k, brief <0.1k, fixed overhead 8k).';
  expect(result.exit).toBe(0);
  expect(chats).toHaveLength(1);
  expect(uploads).toEqual([]);
  expect(result.stderr.filter(line => line.includes(warning))).toHaveLength(1);
  if (json) expect(result.events[0].warnings.filter((item: string) => item.includes('big review:'))).toEqual([warning]);
  else expect(result.stdout).toContain('VERDICT: PASS');
  expect(prompt(0)).toContain(bigReviewLine);
  expect(prompt(0)).not.toContain('do not write the review yet');
});

test('warns before any workspace upload or staging and counts all prepared attachments', async () => {
  const { repo, run, chats, fetcher, prompt } = await reviewFixture([reviewAnswer({}, { raw: 'OK' }), reviewAnswer()]);
  const names = Array.from({ length: 9 }, (_, i) => 'file-' + i + '.txt');
  await Promise.all(names.map(name => writeFile(join(repo, name), 'x'.repeat(64_000))));
  await writeFile(join(repo, 'too-large.txt'), Buffer.alloc(5 * 1024 * 1024 + 1));
  const transport = fetcher.getMockImplementation()!;
  const order: string[] = [];
  const event = Output.prototype.event;
  vi.spyOn(Output.prototype, 'event').mockImplementation(function (this: Output, value) {
    if (value.type === 'warning' && value.message.includes('big review:')) order.push('warning');
    event.call(this, value);
  });
  fetcher.mockImplementation((url, init) => {
    if (new URL(String(url)).pathname === '/api/files/upload') order.push('upload');
    return transport(url, init);
  });
  const result = await withStderrTty(true, () => run({ include: [...names, 'too-large.txt'] }, { json: false, force: true }));
  expect(result.exit).toBe(0);
  const warning = 'warning: big review: about 152k tokens (diff <0.1k, 9 full files 144k, brief <0.1k, fixed overhead 8k).';
  const diagnostics = result.stderr.join('');
  expect(diagnostics).toContain(warning);
  expect(diagnostics.indexOf(warning)).toBeLessThan(diagnostics.indexOf('sending the review material'));
  expect(order).toEqual(['warning', ...Array(11).fill('upload')]);
  expect(chats).toHaveLength(2);
  expect(prompt(1)).toContain(bigReviewLine);
});

test.each(['explicit thread', 'automatic continuation'] as const)('the big-review threshold includes history from %s', async mode => {
  const { run, fetcher, chats, prompt, entries } = await reviewFixture([reviewAnswer(), reviewAnswer()]);
  if (mode === 'automatic continuation') {
    const small = await run();
    expect(small.events[0].warnings).not.toContainEqual(expect.stringContaining('big review:'));
    expect(prompt(0)).toContain('do not write the review yet');
    expect(prompt(0)).not.toContain(bigReviewLine);
    const saved = JSON.parse(await readFile(entries, 'utf8'));
    const key = Object.keys(saved)[0]!;
    saved[key].promptTokens = null;
    await writeFile(entries, JSON.stringify(saved));
  }
  const transport = fetcher.getMockImplementation()!;
  const previous: Message = { id: 'prior', messageId: 'prior', role: 'assistant', parts: [], createdAt: 1,
    metadata: { promptTokens: 140_000, completionTokens: 2000 } };
  fetcher.mockImplementation((url, init) => new URL(String(url)).pathname === '/_serverFn/' + messagesId
    ? Promise.resolve(Response.json(toJSON({ result: [previous] }).t)) : transport(url, init));
  const result = await run(mode === 'explicit thread' ? { thread: fixtureThread } : {}, { force: true });
  expect(result.exit).toBe(0);
  expect(result.events[0]).toMatchObject({ threadId: fixtureThread, review: { round: 2 } });
  expect(result.events[0].warnings).toContain(
    'warning: big review: about 150k tokens (diff <0.1k, brief <0.1k, chat so far 142k, fixed overhead 8k).');
  expect(prompt(chats.length - 1)).toContain(bigReviewLine);
});

async function exhaustFollowUpQuota(api: Awaited<ReturnType<typeof reviewFixture>>, after = 1, onFirst?: () => Response) {
  const quota = JSON.parse(await fixture('serverfn-quota.json'));
  quota.p.v[0].p.v[0].p.v[0].s = 100;
  quota.p.v[0].p.v[0].p.v[1].s = 0;
  const transport = api.fetcher.getMockImplementation()!;
  let attempted = false;
  api.fetcher.mockImplementation((url, init) => {
    if (api.chats.length === after && new URL(String(url)).pathname === '/_serverFn/' + 'a'.repeat(64)) {
      if (!attempted && onFirst) {
        attempted = true;
        return Promise.resolve(onFirst());
      }
      return Promise.resolve(Response.json(quota));
    }
    return transport(url, init);
  });
}

test.each(['size', 'budget', 'missing usage'] as const)('a %s refusal after a request-only review explains the cost', async refusal => {
  const api = await reviewFixture([refusal === 'missing usage'
    ? reviewAnswer({}, { id: 'unrecorded', raw: jsonBlock({ needFiles: ['tracked.txt'] }) })
    : requestAnswer(['tracked.txt'])]);
  await trackReviewFiles(api.repo, { 'tracked.txt': 'Requested context' });
  if (refusal === 'budget') await exhaustFollowUpQuota(api);
  const result = await api.run(refusal === 'budget' ? {} : { maxTokens: 9000 });
  expect(result.exit).toBe(refusal === 'budget' ? 3 : 1);
  expect(result.events[0]).toMatchObject({
    text: '', verdict: 'UNKNOWN',
    error: { code: refusal === 'budget' ? 'BUDGET' : 'USAGE', message: expect.stringContaining(
      'The review was already sent; cost so far ' + (refusal === 'missing usage' ? 'unknown.' : '0.002134 USD.')) },
    review: { requestedFiles: [{ path: 'tracked.txt', sent: false, reason: refusal === 'budget' ? 'budget guard' : '--max-tokens limit' }] },
    quota: { before: expect.any(Object), after: expect.any(Object) },
  });
  expect(api.chats).toHaveLength(1);
  expect(api.uploads).toHaveLength(2);
});

test('keeps the latest complete verdict when a truncated verdict requests another file and the guard refuses it', async () => {
  const initial = { nits: ['Complete first verdict'], needFiles: ['first.txt'] };
  const api = await reviewFixture([
    reviewAnswer(initial),
    reviewAnswer({ verdict: 'FAIL', nits: ['Truncated second verdict'], needFiles: ['missing.txt'] },
      { id: 'second', finishReason: 'length' }),
  ]);
  await trackReviewFiles(api.repo, { 'first.txt': 'First context' });
  const result = await api.run({ maxTokens: 20_000 }, { force: true });
  expect(result.exit).toBe(0);
  const warning = 'The follow-up review request was not sent (--max-tokens limit).';
  expect(result.events[0]).toMatchObject({ verdict: 'PASS', text: reviewReport(initial), truncated: false,
    warnings: expect.arrayContaining(['The response was truncated (finish reason: length).', warning]),
    review: { requestedFiles: [
      { path: 'first.txt', sent: true, reason: null }, { path: 'missing.txt', sent: false, reason: 'not tracked' },
    ] },
  });
  const [{ resultFile }] = Object.values(JSON.parse(await readFile(api.entries, 'utf8'))) as { resultFile: string }[];
  expect(JSON.parse(await readFile(resultFile, 'utf8'))).toMatchObject({ verdict: 'PASS', nits: initial.nits });
  expect(api.chats).toHaveLength(2);
});

test.each([false, true])('a refused report-only retry preserves a complete review or reports unknown partial cost (%s)', async kept => {
  const initial = { nits: ['Complete first verdict'], needFiles: ['one.txt'] };
  const request = (id: string, path: string) => reviewAnswer({}, { id, raw: jsonBlock({ needFiles: [path] }) });
  const api = await reviewFixture([
    kept ? reviewAnswer(initial) : requestAnswer(['one.txt']),
    request('followup-one', 'two.txt'), request('followup-two', 'three.txt'),
  ]);
  const result = await api.run({ maxTokens: 25_000 }, { force: true });
  expect(api.chats).toHaveLength(3);
  const body = result.events[0];
  expect(body.review.requestedFiles).toEqual(['one.txt', 'two.txt', 'three.txt'].map((path, index) => ({
    path, sent: false, reason: index === 2 ? 'extra round limit reached' : 'not tracked',
  })));
  if (kept) {
    expect(result.exit).toBe(0);
    expect(body.text).toBe(reviewReport(initial));
    expect(body.warnings.filter((warning: string) => warning.includes('not sent'))).toEqual([
      'The final report request was not sent (--max-tokens limit).',
    ]);
  } else {
    expect(result.exit).toBe(1);
    expect(body.error).toMatchObject({ code: 'USAGE', message: expect.stringContaining('cost so far unknown.') });
  }
  expect(body.usage).toMatchObject({ usdMicros: 2134 });
});

test('an auth epoch change during a budget refusal still fails the review', async () => {
  const api = await reviewFixture([reviewAnswer({ needFiles: ['tracked.txt'] })]);
  await trackReviewFiles(api.repo, { 'tracked.txt': 'Requested context' });
  const recover = vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
  });
  await exhaustFollowUpQuota(api, 1, () => new Response(null, { status: 401 }));
  const result = await api.run();
  expect(result.exit).toBe(2);
  expect(recover).toHaveBeenCalledOnce();
  expect(result.events[0]).toMatchObject({
    error: { code: 'AUTH_REQUIRED', message: 'The sign-in changed during the review. Run the request again.' },
    review: { requestedFiles: [{ path: 'tracked.txt', sent: false, reason: 'not sent' }] },
  });
  expect(result.events[0].warnings).not.toContainEqual(expect.stringContaining('budget guard'));
  expect(api.chats).toHaveLength(1);
  expect(api.uploads).toHaveLength(2);
});

test.each(['stop', 'length'] as const)('a site quota rejection after a %s verdict keeps the site error and report', async finishReason => {
  const initial = { needFiles: ['tracked.txt'], nits: ['Keep this review'] };
  const api = await reviewFixture([reviewAnswer(initial, { finishReason }),
    Response.json({ code: 'rate_limit:chat', message: 'Out of quota' }, { status: 429 })]);
  await trackReviewFiles(api.repo, { 'tracked.txt': 'Requested context' });
  const result = await api.run({ out: 'review.md' });
  expect(result.exit).toBe(4);
  expect(result.events[0]).toMatchObject({ text: reviewReport(initial), verdict: 'PASS', truncated: finishReason === 'length',
    error: { code: 'QUOTA' },
    review: { requestedFiles: [{ path: 'tracked.txt', sent: false, reason: 'send failed' }] } });
  expect(await readFile(join(api.repo, 'review.md'), 'utf8')).toContain('## NITS\n- Keep this review');
  expect(JSON.parse(await readFile(join(api.repo, 'review.json'), 'utf8'))).toMatchObject({ verdict: 'PASS', nits: initial.nits });
  expect(api.chats).toHaveLength(2);
});

test.each([
  ['abort', 130, 'INTERRUPTED', 'Interrupted.'],
  ['lock loss', 1, 'INTERNAL', 'The request lock was lost.'],
] as const)('%s during a refusing follow-up preflight takes priority over the budget guard', async (kind, exit, code, message) => {
  const api = await reviewFixture([reviewAnswer({ needFiles: ['tracked.txt'] })], { inline: true });
  await trackReviewFiles(api.repo, { 'tracked.txt': 'Requested context' });
  const abort = new AbortController();
  const lock = lockfile.lock;
  let loseLock: (() => void) | undefined;
  vi.spyOn(lockfile, 'lock').mockImplementation((path, options) => {
    if (path === api.storage.lock) loseLock = () => options?.onCompromised?.(new Error('Fixture lock loss'));
    return lock(path, options);
  });
  await exhaustFollowUpQuota(api);
  const transport = api.fetcher.getMockImplementation()!;
  let refused = false;
  api.fetcher.mockImplementation(async (url, init) => {
    const response = await transport(url, init);
    if (api.chats.length === 1 && new URL(String(url)).pathname === '/_serverFn/' + 'a'.repeat(64) && !refused) {
      refused = true;
      if (kind === 'abort') abort.abort();
      else loseLock!();
    }
    return response;
  });
  const result = await api.run({}, {}, abort.signal);
  expect(refused).toBe(true);
  expect(result.exit).toBe(exit);
  expect(result.events[0]).toMatchObject({ error: { code, message },
    review: { requestedFiles: [{ path: 'tracked.txt', sent: false, reason: 'not sent' }] } });
  expect(result.events[0].warnings).not.toContainEqual(expect.stringContaining('budget guard'));
  expect(api.chats).toHaveLength(1);
  expect(api.uploads).toEqual([]);
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
    sends: 1, turns: [{ matched: true, messageId: fixtureMessage }],
  });
});
