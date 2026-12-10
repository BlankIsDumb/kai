import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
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
import { budgetGuard, runRequest, setTerminalCheck, type SharedOptions } from '../src/commands/request.js';
import { runReview, type ReviewOptions } from '../src/commands/review.js';
import { KaiError } from '../src/errors.js';
import { emptyResult, Output } from '../src/output.js';
import * as localPaths from '../src/paths.js';
import { tuning } from '../src/util/estimate.js';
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
const ask = { timeout: 30, raw: true };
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
  const writes: [string, string][] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    stdout.push(String(chunk)); writes.push(['stdout', String(chunk)]); return true;
  });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    stderr.push(String(chunk)); writes.push(['stderr', String(chunk)]); return true;
  });
  try {
    const exit = await fn();
    const events = machine ? stdout.join('').trim().split('\n').map(line => JSON.parse(line)) : [];
    return { exit, events, stderr, stdout: stdout.join(''), writes };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

async function withStdoutTty<T>(isTTY: boolean, run: () => Promise<T>) {
  const keys = ['isTTY', 'columns', 'rows'] as const;
  const previous = keys.map(key => Object.getOwnPropertyDescriptor(process.stdout, key));
  const values = [isTTY, 100, 30];
  keys.forEach((key, index) =>
    Object.defineProperty(process.stdout, key, { configurable: true, value: values[index] }));
  try {
    return await run();
  } finally {
    keys.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(process.stdout, key, descriptor);
      else Reflect.deleteProperty(process.stdout, key);
    });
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

function quotaAt(daily: number, weekly: number, combined: number) {
  const bucket = (remainingPercent: number, resetAt: number) =>
    ({ usedPercent: 100 - remainingPercent, remainingPercent, resetAt, status: 'available' });
  return { daily: bucket(daily, 1000), weekly: bucket(weekly, 2000), combined: bucket(combined, 1000) };
}

async function budgetFixture(api: Awaited<ReturnType<typeof setup>>, quota: ReturnType<typeof quotaAt>) {
  const model = 'model-a';
  const row = { cmd: 'ask', model, sends: 1, turns: [{ modelId: null, matched: false,
    promptTokens: 100, completionTokens: 0, noCacheTokens: 100, cacheReadTokens: 0, usdMicros: 20_000 }] };
  await writeFile(api.storage.history, (JSON.stringify(row) + '\n').repeat(3));
  const transport = api.fetcher.getMockImplementation()!;
  api.fetcher.mockImplementation(async (input, init) => {
    switch (new URL(String(input)).pathname) {
      case '/_serverFn/' + 'a'.repeat(64): return Response.json(toJSON({ result: quota }).t);
      case '/_serverFn/' + 'b'.repeat(64):
        return Response.json(toJSON({ result: { estimates: { [model]: { weeklyPercent: 0, weeklyPercentPer100kTokens: 0 } } } }).t);
      default: return transport(input, init);
    }
  });
  return model;
}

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
  expect(blocked.events[0].estimate).toEqual({
    dailyPct: null, combinedPct: null, weeklyDrawPct: null, basis: null,
    usd: { low: null, likely: null, high: null }, tokens: { fresh: null, cached: null, output: null },
  });
  expect(budget.events[0].estimate).toEqual({
    dailyPct: expect.any(Number), combinedPct: expect.any(Number), weeklyDrawPct: expect.any(Number), basis: expect.any(String),
    usd: { low: expect.any(Number), likely: expect.any(Number), high: expect.any(Number) },
    tokens: { fresh: expect.any(Number), cached: 0, output: expect.any(Number) },
  });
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
  else expect(response.stderr.join('')).toContain('$0.0021 · 1.2% of today');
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
    chars: 5, matched: true, messageId: 'answer-[redacted]', modelId: 'model-[redacted]', usdMicros: 2100,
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

test('budget guard uses both pots, distinguishes unknown statuses, and puts the user cap first', () => {
  const bucket = (status: string, remainingPercent: number) =>
    ({ usedPercent: 100 - remainingPercent, remainingPercent, resetAt: 1000, status });
  const defaults = { pots: { dailyUsd: 2, weeklyUsd: 4, totalUsd: 6 }, chat: false, confirmCost: true,
    maxCost: null, weeklyCap: 20 };
  const check = (daily: number, weekly: number, likely: number, settings = {}, status = 'available') =>
    budgetGuard({ ...defaults, ...settings, likely,
      quota: { daily: bucket('low', daily), weekly: bucket('UNLIMITED', weekly), combined: bucket(status, 80) } });
  expect(check(0, 100, .25)).toMatchObject({ fired: [], weeklyDrawPct: 6.25 });
  expect(check(10, 100, .3)).toMatchObject({ fired: [], weeklyDraw: expect.closeTo(.1) });
  expect(check(100, 0, .3).fired).toEqual([]);
  expect(check(0, 0, .3).fired).toEqual(['G1', 'G2']);
  expect(check(10, 1, 1.1, { maxCost: 2 }, 'limited').fired).toEqual(['G4', 'G1', 'G2', 'G3']);
  expect(check(0, 100, .8).fired).toEqual([]);
  expect(check(0, 100, .801).fired).toEqual(['G3']);
  expect(check(0, 100, .1, { weeklyCap: null }).fired).toEqual([]);
  expect(check(0, 100, .1, { weeklyCap: 0 }).fired).toEqual(['G3']);
  expect(check(0, 100, .2, { chat: true, confirmCost: false }).fired).toEqual(['G3']);
  expect(check(100, 100, .1, { chat: true }).fired).toEqual(['G5']);
  const unknown = budgetGuard({ ...defaults, likely: .1,
    quota: { daily: bucket('mystery', 0), weekly: bucket('mystery', 50), combined: bucket('mystery', 80) } });
  expect(unknown).toMatchObject({ fired: [], unknownStatus: ['daily', 'weekly', 'combined'] });
  const blocked = budgetGuard({ ...defaults, likely: .1,
    quota: { daily: bucket('blocked', 95), weekly: bucket('available', 50), combined: bucket('available', 80) } });
  expect(blocked).toMatchObject({ fired: [], dailyLeft: 0, weeklyLeft: 2 });
});

test.each([
  ['G1', quotaAt(100, 100, 0), 'The site reports no quota left.'],
  ['G2', quotaAt(0, .3, 1), 'That is more than the $0.0150 left in both pots.'],
  ['G3', quotaAt(0, 100, 80), 'It would use about 28.0% of the weekly reserve.'],
] as const)('ask explains the estimate in a %s refusal without posting chat', async (_guard, quota, reason) => {
  const api = await setup([]);
  const model = await budgetFixture(api, quota);
  const result = await capture(() => runRequest(shared, { ...ask, model }, ['x'.repeat(1964)], signal()));
  expect(api.chats).toHaveLength(0);
  expect(result.exit).toBe(3);
  expect(result.events[0].error).toEqual({ code: 'BUDGET', message:
    `This request is estimated at ≈$1.3982 (140% of a day, up to $3.0879). ${reason} Use --force to send anyway.` });
});

test('budget guard tolerates tiny rounding errors at strict caps and exact pot limits', () => {
  const defaults = { pots: { dailyUsd: 1, weeklyUsd: 1, totalUsd: 2 }, chat: false, confirmCost: true,
    maxCost: null, weeklyCap: null };
  const day = { ...defaults, quota: quotaAt(100, 100, 100), maxCost: 28 };
  expect(budgetGuard({ ...day, likely: .28 }).fired).toEqual([]);
  expect(budgetGuard({ ...day, likely: .281 }).fired).toEqual(['G4']);
  const total = { ...defaults, quota: quotaAt(10, 70, 40) };
  expect(budgetGuard({ ...total, likely: .8 }).fired).toEqual([]);
  expect(budgetGuard({ ...total, likely: .801 }).fired).toEqual(['G2']);
  const week = { ...defaults, quota: quotaAt(0, 100, 50), weeklyCap: 28 };
  expect(budgetGuard({ ...week, likely: .28 }).fired).toEqual([]);
  expect(budgetGuard({ ...week, likely: .281 }).fired).toEqual(['G3']);
});

test('budget guard zeros a rounding-only weekly draw and keeps inclusive chat thresholds', () => {
  const defaults = { pots: { dailyUsd: 1, weeklyUsd: 1, totalUsd: 2 }, chat: true, confirmCost: true,
    maxCost: null, weeklyCap: null };
  expect(budgetGuard({ ...defaults, quota: quotaAt(30, 100, 65), likely: .1 + .2 }))
    .toMatchObject({ weeklyDraw: 0, weeklyDrawPct: 0 });
  expect(budgetGuard({ ...defaults, quota: quotaAt(0, 100, 50), likely: .05 - 1e-12 }).fired).toEqual(['G3', 'G5']);
  expect(budgetGuard({ ...defaults, quota: quotaAt(0, 100, 50), likely: .049 }).fired).toEqual([]);
});

test('ask warns with the full prompt size when its price crosses the step', async () => {
  const { chats } = await setup(sse({ type: 'finish', finishReason: 'stop' }, '[DONE]'));
  // 1,090,000 characters / 4 plus the 2,500-token overhead makes 275,000 input tokens.
  const prompt = 'x'.repeat(1_090_000);
  const result = await withStderrTty(false, () => capture(() => runRequest(
    { ...shared, quiet: false, maxInput: prompt.length, force: true }, ask, [prompt], signal())));
  expect(result.exit).toBe(0);
  expect(chats).toHaveLength(1);
  expect(result.stderr.join('').split('\n')).toContain('kai: This message is about 275k tokens, close to or above the 272k point where ' +
    'the price roughly doubles; the estimate assumes the higher price.');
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
  const expectedTokens = Math.round(tuning.overhead + (text!.length + 16 + tuning.binaryAttachmentChars) / tuning.charsPerToken.ask);
  expect(JSON.parse(history)).toMatchObject({ pre: { textChars: text!.length + 16, binaryAttachments: 1, attachments: 2 },
    estimatedTokens: expectedTokens });
  expect(response.events.at(-1).estimate.tokens.fresh).toBe(expectedTokens);
});

const demoThreadId = 'synthetic-chat-thread';
const demoThread = { id: demoThreadId, title: 'Imaginary thread', createdAt: 1, updatedAt: 2, isLive: false };
const demoImageMessage: Message = { id: 'synthetic-user', messageId: 'synthetic-message', role: 'user', createdAt: 1,
  parts: [{ type: 'file', mediaType: 'image/png' }] };

test.each([
  ['new thread with ID', false, true, true, false, 'The image may already be in this chat'],
  ['new thread without ID', false, true, false, false, 'Try another model.'],
  ['continued without ID', true, true, false, true, 'The image may already be in this chat'],
  ['saved image', true, false, false, false, 'This chat has an image in it.'],
  ['failed history read', true, false, false, true, null],
] as const)('ask adds the matching early-error image hint for %s', async (_label, continued, image, id, failRead, hint) => {
  const reply = sse(...(id ? [{ type: 'data-threadid', data: demoThreadId }] : []),
    { type: 'error', errorText: 'Synthetic image failure' });
  const { storage, fetcher } = await setup(reply);
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => {
    switch (new URL(String(input)).pathname) {
      case '/_serverFn/' + threadId: return Response.json(toJSON({ result: demoThread }).t);
      case '/_serverFn/' + messagesId:
        if (failRead) throw new Error('Synthetic history unavailable');
        return savedMessages([demoImageMessage]);
      default: return transport(input, init);
    }
  });
  const file = join(storage.data, 'synthetic.png');
  await writeFile(file, Buffer.from([0, 1]));
  const result = await capture(() => runRequest(shared, {
    ...ask, ...(continued ? { thread: demoThreadId } : {}), ...(image ? { file: [file] } : {}),
  }, ['fixture question'], signal()));
  expect(result.exit).toBe(1);
  const message = result.events[0].error.message;
  if (hint) expect(message).toContain(hint);
  else expect(message).toBe('The site failed before the model started answering (it said: "Synthetic image failure").');
});

test('an attached ask --thread --no-lock stops when upload changes the sign-in', async () => {
  const { storage, fetcher, chats } = await setup(sse('[DONE]'));
  const transport = fetcher.getMockImplementation()!;
  let uploads = 0;
  vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
  });
  fetcher.mockImplementation(async (input, init) => {
    switch (new URL(String(input)).pathname) {
      case '/_serverFn/' + threadId: return Response.json(toJSON({ result: demoThread }).t);
      case '/_serverFn/' + messagesId: return savedMessages([]);
      case '/api/files/upload':
        if (++uploads === 1) return new Response(null, { status: 401 });
    }
    return transport(input, init);
  });
  const file = join(storage.data, 'synthetic.txt');
  await writeFile(file, 'Synthetic text');
  const response = await capture(() => runRequest({ ...shared, lock: false },
    { ...ask, file: [file], thread: demoThreadId }, ['fixture'], signal()));
  expect(uploads).toBe(2);
  expect(chats).toHaveLength(0);
  expect(response.events[0].error).toEqual({ code: 'AUTH_REQUIRED', message: 'The sign-in changed after upload. Run the request again.' });
});

test('ask without attachments reports a sign-in change during preparation', async () => {
  const api = await setup([]);
  const model = await budgetFixture(api, quotaAt(100, 10, 25));
  const event = Output.prototype.event;
  vi.spyOn(Output.prototype, 'event').mockImplementation(function (this: Output, value) {
    // The deciding check has already captured its epoch when it warns about the weekly draw.
    if (value.type === 'warning' && value.message.includes('of the weekly reserve will be used too')) {
      vi.spyOn(SessionStore.prototype, 'loadedEpoch', 'get').mockReturnValue('replacement-sign-in');
    }
    event.call(this, value);
  });
  const result = await capture(() => runRequest(shared, { ...ask, model }, ['fixture'], signal()));
  expect(api.chats).toHaveLength(0);
  expect(result.exit).toBe(2);
  expect(result.events[0].error).toEqual({ code: 'AUTH_REQUIRED',
    message: 'The sign-in changed while this request was being prepared. Run the request again.' });
});

test('ask stops when the deciding quota read signs in again after upload', async () => {
  const { storage, fetcher, chats, uploads } = await setup(sse({ type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const transport = fetcher.getMockImplementation()!;
  const recover = vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
  });
  let quotaReads = 0;
  fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname === '/_serverFn/' + 'a'.repeat(64) && ++quotaReads === 2) {
      expect(uploads).toHaveLength(1);
      return new Response(null, { status: 401 });
    }
    return transport(input, init);
  });
  const file = join(storage.data, 'synthetic.txt');
  await writeFile(file, 'Synthetic text');
  const result = await capture(() => runRequest(shared, { ...ask, file: [file] }, ['fixture'], signal()));
  expect(recover).toHaveBeenCalledOnce();
  expect(quotaReads).toBeGreaterThanOrEqual(3);
  expect(chats).toHaveLength(0);
  expect(result.exit).toBe(2);
  expect(result.events[0].error).toEqual({ code: 'AUTH_REQUIRED', message: 'The sign-in changed after upload. Run the request again.' });
});

test('ask discards positive settlement read after a sign-in change', async () => {
  const { storage, fetcher, chats } = await setup(sse({ type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const transport = fetcher.getMockImplementation()!;
  const recover = vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
  });
  let quotaCalls = 0;
  fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname === '/_serverFn/' + 'a'.repeat(64) && ++quotaCalls === 2) {
      return new Response(null, { status: 401 });
    }
    return transport(input, init);
  });
  const response = await capture(() => runRequest(shared, ask, ['fixture'], signal()));
  expect(recover).toHaveBeenCalledOnce();
  expect(chats).toHaveLength(1);
  expect(response.exit).toBe(0);
  expect(response.events[0]).toMatchObject({ cost: null, warnings: expect.arrayContaining([
    "The cost couldn't be measured: the sign-in changed or the lock was lost.",
  ]) });
  expect(JSON.parse(await readFile(storage.history, 'utf8')).cost).toBeNull();
});

test('ask ignores loaded context and images when preflight reauthenticates', async () => {
  const { storage, fetcher } = await setup(sse({ type: 'error', errorText: 'Synthetic stream failure' }));
  const transport = fetcher.getMockImplementation()!;
  let quotaReads = 0;
  let threadReads = 0;
  vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
  });
  fetcher.mockImplementation(async (input, init) => {
    switch (new URL(String(input)).pathname) {
      case '/_serverFn/' + threadId:
        threadReads++;
        return Response.json(toJSON({ result: demoThread }).t);
      case '/_serverFn/' + messagesId: return savedMessages([demoImageMessage,
        { id: 'synthetic-assistant', messageId: 'synthetic-answer', createdAt: 2, role: 'assistant',
          parts: [], metadata: { modelId: 'gpt-6-1-sol', promptTokens: 5000, completionTokens: 80 } }]);
      case '/_serverFn/' + 'a'.repeat(64):
        if (++quotaReads === 1) return new Response(null, { status: 401 });
    }
    return transport(input, init);
  });
  const response = await capture(() => runRequest(shared, { ...ask, thread: demoThreadId }, ['fixture'], signal()));
  expect(threadReads).toBe(2);
  expect(response.events[0].error.message).not.toContain('image');
  expect(response.events[0].warnings).toContain("The size of this chat isn't known; the estimate ignores its earlier messages.");
  expect(JSON.parse(await readFile(storage.history, 'utf8')).pre).toMatchObject({
    contextTokens: null, priorPromptTokens: null, secondsSinceLastAnswer: null, sameModel: false,
  });
});

test.each(['second passes', 'second refuses', 'no lock'] as const)('only the deciding attachment check warns (%s)', async mode => {
  const { storage, fetcher, chats } = await setup(sse({ type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const row = { cmd: 'ask', model: 'gpt-6-1-sol', sends: 1, turns: [{
    matched: true, promptTokens: 100, completionTokens: 0, noCacheTokens: 100, cacheReadTokens: 0, usdMicros: 10_000,
  }] };
  await writeFile(storage.history, (JSON.stringify(row) + '\n').repeat(3));
  const file = join(storage.data, 'synthetic.txt');
  await writeFile(file, 'Fixture content');
  const transport = fetcher.getMockImplementation()!;
  const snapshot = (daily: number, weekly: number) => {
    const bucket = (remainingPercent: number, resetAt: number) => ({
      usedPercent: 100 - remainingPercent, remainingPercent, status: 'available', resetAt,
    });
    return Response.json(toJSON({ result: { daily: bucket(daily, 1000), weekly: bucket(weekly, 2000),
      combined: bucket(95, 1000) } }).t);
  };
  let reads = 0;
  let readsBeforeSend = 0;
  fetcher.mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/chat') readsBeforeSend = reads;
    if (pathname === '/_serverFn/' + 'a'.repeat(64)) {
      if (reads++ === 0) return snapshot(0, 100);
      return snapshot(10, mode === 'second refuses' ? 1 : 90);
    }
    return transport(input, init);
  });
  const result = await capture(() => runRequest({ ...shared, lock: mode !== 'no lock' }, { ...ask, file: [file] },
    ['fixture'], signal()));
  const draw = result.events[0].warnings.filter((message: string) => /weekly reserve (?:\(|will be used)|above what the site/.test(message));
  if (mode === 'second refuses') {
    expect(result.exit).toBe(3);
    expect(draw).toEqual([]);
    expect(chats).toHaveLength(0);
  } else {
    expect(result.exit).toBe(0);
    expect(chats).toHaveLength(1);
    expect(readsBeforeSend).toBe(mode === 'no lock' ? 1 : 2);
    expect(draw).toEqual([expect.stringContaining(mode === 'no lock' ? "Today's allowance is used up" : "Today's allowance has 10.0% left")]);
  }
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

test('models displays learned input price and marks cold starts in text and JSON', async () => {
  const { storage } = await setup([]);
  const row = { cmd: 'ask', model: 'gpt-6-1-sol', sends: 1, turns: [{ usdMicros: 250, modelId: 'gpt-6-1-sol',
    promptTokens: 100, noCacheTokens: 100, cacheReadTokens: 0, completionTokens: 0 }] };
  await writeFile(storage.history, (JSON.stringify(row) + '\n').repeat(3));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await manageCommand('models', {}, signal())).toBe(0);
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^Model\s+%week\/message\s+%week\/100k\s+\$\/1M in$/));
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^gpt-6-1-sol\s+0\.36\s+2\s+\$2\.5000$/));
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^claude-opus-5-5\s+2\.8\s+8\.4\s+—$/));
  // The JSON payload is an array, so read it directly from stdout.
  const result = await capture(() => manageCommand('models', { json: true, sort: 'cost' }, signal()), false);
  expect(result.exit).toBe(0);
  const rows = JSON.parse(result.stdout);
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'gpt-6-1-sol', inputUsdPerMTok: 2.5, priceBasis: 'learned' }),
    expect.objectContaining({ id: 'claude-opus-5-5', inputUsdPerMTok: null, priceBasis: 'site' }),
  ]));
  expect(rows.every((row: object) => !Object.hasOwn(row, 'multiplier'))).toBe(true);
  expect(rows.map((row: { weeklyPercent: number }) => row.weeklyPercent)).toEqual([0.36, 2.8, 6.7]);
});

test('kai quota JSON keeps all three site buckets and the existing Economy Mode shape', async () => {
  const api = await setup([]);
  const transport = api.fetcher.getMockImplementation()!;
  const quota = { daily: { usedPercent: 5, remainingPercent: 95, resetAt: 1000, status: 'available' },
    weekly: { usedPercent: .1, remainingPercent: 99.9, resetAt: 2000, status: 'ok' },
    combined: { usedPercent: .9, remainingPercent: 99.1, resetAt: 1000, status: 'available' } };
  const economy = { enabled: false, allowedModelIds: ['example-model'], fallbackModelId: null };
  api.fetcher.mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/_serverFn/' + 'a'.repeat(64)) return Response.json(toJSON({ result: quota }).t);
    if (pathname === '/_serverFn/' + 'c'.repeat(64)) return Response.json(toJSON({ result: economy }).t);
    return transport(input, init);
  });
  const result = await capture(() => manageCommand('quota', { json: true }, signal()));
  expect(result.exit).toBe(0);
  expect(result.events[0]).toEqual({ ...quota, economy });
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

test('only human streamed answers strip terminal controls', async () => {
  const delta = 'answer\x00\x08\tA\r\x0b\x1b[B\x1f\x7f\x9b\nlast';
  await setup(sse({ type: 'text-delta', id: 't', delta }, { type: 'text-delta', id: 't', delta: '\x1b' }, '[DONE]'));
  const run = (options: SharedOptions) => runRequest(options, ask, ['question'], signal());
  const human = await capture(() => run({ ...shared, json: false, lock: false }), false);
  expect(human.stdout).toBe('answer\tA[B\nlast\n');
  const json = await capture(() => run({ ...shared, lock: false }));
  expect(json.events[0]).toMatchObject({ text: delta + '\x1b' });
  const ndjson = await capture(() => run({ ...shared, json: false, streamJson: true, lock: false }));
  expect(ndjson.events.filter(event => event.type === 'text').map(event => event.delta)).toEqual([
    delta.slice(0, -4), 'last\x1b',
  ]);
});

test.each(['stop', 'length', 'error'])('formatted ask completes a pending line on %s before reporting status', async reason => {
  vi.stubEnv('NO_COLOR', '1');
  const end = reason === 'error' ? { type: 'error', errorText: 'fixture stream failure' } : { type: 'finish', finishReason: reason };
  await setup(sse(
    { type: 'tool-input-available', toolName: 'read_file', toolCallId: 'tool', input: { path: 'one\x1b[31m\ntwo\tthree' } },
    { type: 'text-delta', id: 'p', delta: '**held fixture-' },
    { type: 'tool-output-available', toolCallId: 'tool', output: {} },
    { type: 'text-delta', id: 'p', delta: 'dummy-credential answer**' },
    end, '[DONE]',
  ));
  vi.stubEnv('KAI_PASSWORD', 'fixture-dummy-credential');
  const result = await withStdoutTty(true, () => capture(() => runRequest({ ...shared, json: false, quiet: false },
    { ...ask, raw: false }, ['question'], signal()), false));
  expect(result.stdout).toBe('held [redacted] answer\n');
  const tool = result.writes.findIndex(([channel, text]) => channel === 'stderr' && text === '· read_file one two three\n');
  expect(tool).toBeGreaterThanOrEqual(0);
  expect(result.writes[tool + 1]).toEqual(['stdout', 'held [redacted] answer\n']);
  expect(result.stderr).toContain('\n');
  expect(result.stderr.join('')).toContain('— gpt-6-1-sol · effort medium');
  if (reason === 'error') expect(result.stderr.join('')).toContain('fixture stream failure');
  if (reason === 'length') expect(result.stderr.join('')).toContain('finish reason: length');
  expect(result.exit === 0).toBe(reason === 'stop');
});

test('ask keeps piped and machine bytes, drops the internal SSE marker, and honours quiet and reasoning', async () => {
  vi.stubEnv('NO_COLOR', '1');
  const text = '**before**<think>private</think>**after**';
  await setup(sse({ type: 'text-delta', id: 'one', delta: '**before**' },
    { type: 'text-delta', id: 'two', delta: '<think>private</think>**after**' },
    { type: 'text-end', id: 'two' }, { type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const run = (opts: Partial<SharedOptions>, reasoning = false) =>
    runRequest({ ...shared, ...opts }, { ...ask, raw: false, reasoning }, ['question'], signal());
  const piped = await withStdoutTty(false, () => capture(() => run({ json: false }), false));
  expect(piped.stdout).toBe(text + '\n');
  const json = await withStdoutTty(true, () => capture(() => run({ json: true })));
  expect(json.events[0].text).toBe(text);
  const ndjson = await withStdoutTty(true, () => capture(() => run({ json: false, streamJson: true })));
  expect(ndjson.events.filter(event => event.type !== 'warning').map(event => event.type))
    .toEqual(['start', 'text', 'text', 'result']);
  const hidden = await withStdoutTty(true, () => capture(() => run({ json: false }), false));
  expect(hidden.stdout).toBe('before\n· thinking hidden (use --reasoning to show it)\nafter\n');
  expect(hidden.stderr).toEqual([]);
  const shown = await withStdoutTty(true, () => capture(() => run({ json: false }, true), false));
  expect(shown.stdout).toBe('before\n  private\nafter\n');
  expect(shown.stderr).toEqual([]);
});

test('ask stream JSON preserves the bytes of interleaved reasoning, tools and partial words', async () => {
  await setup(sse(
    { type: 'reasoning-start', id: 'reason' }, { type: 'reasoning-delta', id: 'reason', delta: 'fixture thought' },
    { type: 'tool-input-start', toolCallId: 'a', toolName: 'read_file' },
    { type: 'tool-input-available', toolCallId: 'a', toolName: 'read_file', input: { path: 'a.txt' } },
    { type: 'text-delta', id: 'text', delta: 'par' },
    { type: 'tool-input-start', toolCallId: 'b', toolName: 'read_file' },
    { type: 'tool-input-available', toolCallId: 'b', toolName: 'read_file', input: { path: 'b.txt' } },
    { type: 'tool-output-available', toolCallId: 'b', output: { content: 'B' } },
    { type: 'reasoning-end', id: 'reason' },
    { type: 'tool-input-start', toolCallId: 'c', toolName: 'start_only' },
    { type: 'text-delta', id: 'text', delta: 'tial' },
    { type: 'tool-output-available', toolCallId: 'a', output: { content: 'A' } },
    { type: 'finish', finishReason: 'stop' }, '[DONE]',
  ));
  vi.spyOn(performance, 'now').mockReturnValue(1234);
  const { stdout } = await capture(() => runRequest({ ...shared, json: false, streamJson: true }, ask, ['question'], signal()));
  expect(stdout).toMatchSnapshot();
});

test('ask reads display.longWords from config and only breaks words in formatted output', async () => {
  vi.stubEnv('NO_COLOR', '1');
  const url = 'https://example.com/' + 'x'.repeat(110);
  const delta = '<b>' + url + '</b>';
  const { storage } = await setup(sse({ type: 'text-delta', id: 'text', delta }, '[DONE]'));
  await writeFile(storage.configFile, '{"display":{"longWords":"break"}}');
  const run = (raw: boolean) => capture(() => runRequest({ ...shared, json: false }, { ...ask, raw }, ['question'], signal()), false);
  expect((await withStdoutTty(true, () => run(false))).stdout).toBe(url.slice(0, 99) + '\n' + url.slice(99) + '\n');
  expect((await withStdoutTty(true, () => run(true))).stdout).toBe(delta + '\n');
  expect((await withStdoutTty(false, () => run(false))).stdout).toBe(delta + '\n');
});

test.each([
  ['FAIL', 'fail', 10], ['FAIL', 'never', 0], ['PASS WITH ISSUES', 'fail', 0], ['PASS WITH ISSUES', 'issues', 10],
] as const)('preserves exit status for a %s verdict and --fail-on %s', async (verdict, failOn, exit) => {
  const { run } = await reviewFixture([reviewAnswer({ verdict })]);
  const result = await run({ failOn });
  expect(result.exit).toBe(exit);
  expect(result.events[0]).toMatchObject({ verdict, ok: exit === 0, review: { json: 'ok' } });
});

test('review emits its Markdown report unchanged on a formatting-capable TTY', async () => {
  const raw = '# Review\n\n**Summary with Markdown**\n\n' + jsonBlock({ verdict: 'PASS' });
  const events = reviewAnswer({}, { raw }).replace('data: {"type":"finish"',
    'data: {"type":"text-end","id":"text"}\n\ndata: {"type":"finish"');
  const { run } = await reviewFixture([events]);
  const result = await withStdoutTty(true, () => run({}, { json: false }));
  expect(result.exit).toBe(0);
  expect(result.stdout).toBe([
    'VERDICT: PASS', '', '## REQUIREMENTS', '- none', '', '## UNREQUESTED CHANGES', '- none',
    '', '## FINDINGS', '- none', '', '## NITS', '- none', '',
  ].join('\n'));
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

test('reads a brief or guide from stdin into a new chat', async () => {
  const { run, prompt, checks } = await reviewFixture([reviewAnswer(), reviewAnswer(), reviewAnswer()]);
  const stdin = vi.spyOn(process.stdin, Symbol.asyncIterator)
    .mockImplementation(() => Readable.from(['Piped ', 'brief'])[Symbol.asyncIterator]());
  setTerminalCheck(() => false);
  try {
    for (let n = 0; n < 2; n++) {
      const result = await run({ brief: '-' });
      expect(result.events[0].review.round).toBe(1);
      expect(prompt(n)).toContain('# BRIEF\nPiped brief');
    }
    expect(checks).toEqual([]);
    stdin.mockImplementation(() => Readable.from(['Piped guide'])[Symbol.asyncIterator]());
    expect((await run({ guide: '-' })).exit).toBe(0);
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
    expect(empty.events[0].error).toEqual({ code: 'USAGE', message: 'The ' + flag + ' is empty.' });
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


const jsonBlock = (value: Record<string, unknown>) => '~~~json\n' + JSON.stringify(value) + '\n~~~';
const reviewReport = (structured: Record<string, unknown> = {}) => jsonBlock({ verdict: 'PASS', ...structured });
const patchText = '--- a/changed.txt\n+++ b/changed.txt\n@@ -1 +1 @@\n-old\n+current\n';
const firstId = 'first-answer';
const roundId = 'round-answer';
const sol = 'GPT 6.1 Sol';

function reviewAnswer(structured: Record<string, unknown> = {}, options: {
  raw?: string; id?: string; thread?: string | null; model?: string; finish?: string; error?: string; disconnect?: boolean;
} = {}) {
  const { raw = reviewReport(structured), id = firstId, thread = fixtureThread, model, finish = 'stop', error, disconnect } = options;
  return sse({ type: 'start', messageId: id },
    ...(thread === null ? [] : [{ type: 'data-threadid', data: thread }]),
    ...(model === undefined ? [] : [{ type: 'data-modelname', data: model }]),
    { type: 'text-delta', id: 'text', delta: raw },
    ...(error === undefined && !disconnect || finish === 'length' ? [{ type: 'finish', finishReason: finish }] : []),
    ...(error === undefined ? disconnect ? [] : ['[DONE]'] : [{ type: 'error', errorText: error }]));
}

const requestAnswer = (needFiles: readonly string[], options: Parameters<typeof reviewAnswer>[1] = {}) =>
  reviewAnswer({}, { ...options, raw: jsonBlock({ needFiles }) });

async function reviewFixture(events: (string | Response)[], extra: Partial<ReviewOptions> = {}, economy = false) {
  const api = await setup(events, economy);
  const repo = await reviewRepo(api.storage.data);
  await writeFile(join(repo, 'brief.md'), 'Fixture requirements');
  await writeFile(join(repo, 'change.patch'), patchText);
  const options: ReviewOptions = { ...ask, brief: 'brief.md', diff: 'change.patch', base: 'HEAD', failOn: 'fail', ...extra };
  const run = (patch: Partial<ReviewOptions> = {}, flags: Partial<SharedOptions> = {}, runSignal = signal()) => {
    const { maxInput: _, ...unlimited } = shared;
    const output = { ...unlimited, quiet: false, ...flags };
    return capture(() => runReview(output, { ...options, ...patch }, runSignal), output.json);
  };
  const chats = api.chats as { id?: string; model: string; reasoningEffort: string; enabledTools: string[];
    proposedNewAssistantId: string; message: { parts: { type: string; text?: string }[] } }[];
  const prompt = (turn: number) => chats[turn]?.message.parts[0]?.text;
  return { ...api, chats, repo, run, prompt };
}

async function trackReviewFiles(repo: string, files: Record<string, string | Uint8Array>) {
  for (const [file, content] of Object.entries(files)) await writeFile(join(repo, file), content);
  await runGit(repo, ['add', '-f', '--', ...Object.keys(files)]);
}

test('review explains the estimate in a no-quota refusal without posting chat', async () => {
  const api = await reviewFixture([]);
  const model = await budgetFixture(api, quotaAt(100, 100, 0));
  const material = await assembleReview({ brief: 'brief.md', diff: 'change.patch', base: 'HEAD' }, api.repo);
  const input = 2500 + inlineReview(material).length / 3.7;
  const likely = .0002 * (input + 5 * 8000);
  const high = .0002 * (1.15 * input + 5 * 24000);
  const result = await api.run({ model, noAutoFiles: true });
  expect(api.chats).toHaveLength(0);
  expect(result.exit).toBe(3);
  expect(result.events[0].error).toEqual({ code: 'BUDGET', message:
    `This request is estimated at ≈$${likely.toFixed(4)} (${(likely * 100).toFixed(0)}% of a day, up to $${high.toFixed(4)}). ` +
    'The site reports no quota left. Use --force to send anyway.' });
});

test.each([.0004, .0046])('a saved review and its footer show a tiny measured weekly share (%s)', async weekly => {
  const api = await reviewFixture([reviewAnswer()]);
  const transport = api.fetcher.getMockImplementation()!;
  let reads = 0;
  api.fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname !== '/_serverFn/' + 'a'.repeat(64)) return transport(input, init);
    const after = reads++ > 0;
    const bucket = (usedPercent: number, resetAt: number) =>
      ({ usedPercent, remainingPercent: 100 - usedPercent, status: 'available', resetAt });
    return Response.json(toJSON({ result: { daily: bucket(after ? 1.6 : 0, 1000),
      weekly: bucket(after ? weekly : 0, 2000), combined: bucket(after ? .3 : 0, 1000) } }).t);
  });
  messageReads(api);
  const result = await api.run({ out: 'fixture-report.md' }, { json: false });
  const measured = '$0.0001 · 1.6% of today + <0.01% of the week';
  expect(result.exit).toBe(0);
  expect(result.stderr.join('')).toContain(measured);
  expect(await readFile(join(api.repo, 'fixture-report.md'), 'utf8')).toContain('- Cost: ' + measured);
});

const saved = (role: Message['role'], id: string, createdAt: number, metadata?: Message['metadata'], updatedAt?: number): Message =>
  ({ id, messageId: id, role, createdAt, updatedAt, parts: [], metadata });

const initialUser = saved('user', 'first-user', 100);
const firstSaved = saved('assistant', firstId, 200, { modelId: 'sol-model', usdMicros: 100, promptTokens: 9000 }, 500);
const roundUser = saved('user', 'round-user', 5400);
const roundSaved = saved('assistant', roundId, 5500, { modelId: 'sol-model', usdMicros: 50, promptTokens: 9100 }, 6000);
const summary = (time: number, metadata: Message['metadata'] = { compactionSourceMessageIds: [initialUser.messageId] }) =>
  saved('system', 'summary', time, metadata);

function messageReads(api: Awaited<ReturnType<typeof setup>>, read: (turn: number, read: number) => Response | Promise<Response> = turn =>
  savedMessages(turn === 1 ? [initialUser, firstSaved] : [initialUser, firstSaved, roundSaved])) {
  const transport = api.fetcher.getMockImplementation()!;
  const reads: number[] = [];
  api.fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname !== '/_serverFn/' + messagesId) return transport(input, init);
    reads.push(api.chats.length);
    return read(api.chats.length, reads.length);
  });
  return reads;
}

test.each(['normal', 'late', 'zero', 'site error', 'unrelated', 'no metadata', 'no charge', 'failed reread'] as const)(
  'ask accounts for its own saved answer (%s)', async variant => {
    const failed = variant === 'site error' || variant === 'unrelated';
    const api = await setup(reviewAnswer({}, { error: failed ? 'Fixture stream broke' : undefined }));
    const unpriced = { ...firstSaved, metadata: variant === 'no charge' ? { promptTokens: 55 } : undefined };
    const reads = messageReads(api, (_turn, n) => {
      if (variant === 'unrelated') return savedMessages([saved('assistant', 'fake-other-answer', Date.now() + 100, { usdMicros: 800 })]);
      if (variant === 'failed reread' && n === 2) return new Response(null, { status: 500 });
      if (variant === 'zero') return savedMessages([{ ...firstSaved, metadata: { usdMicros: 0 } }]);
      return savedMessages([variant === 'normal' || ((variant === 'late' || variant === 'site error') && n === 2)
        ? firstSaved : unpriced]);
    });
    const run = await capture(() => runRequest(shared, ask, ['fixture question'], signal()));
    const count = variant === 'normal' || variant === 'zero' ? 1 :
      variant === 'unrelated' || variant === 'no metadata' || variant === 'no charge' ? 5 : 2;
    expect(reads).toEqual(Array(count).fill(1));
    expect(run.exit).toBe(failed ? 1 : 0);
    const result = run.events[0];
    expect(result.error).toEqual(failed ? { code: 'API_ERROR', message: 'The site reported an error: Fixture stream broke' } : null);
    expect(result.cost).toMatchObject({ dailyPct: expect.any(Number) });
    const known = ['normal', 'late', 'site error', 'zero'].includes(variant);
    const micros = variant === 'zero' ? 0 : 100;
    if (known) expect(result.usage).toMatchObject({ usd: micros / 1e6 });
    else if (variant === 'no charge') expect(result.usage).toMatchObject({ usd: null, promptTokens: 55 });
    else expect(result.usage).toBeNull();
    expect(result.warnings).not.toEqual(expect.arrayContaining([expect.stringContaining('Could not read the exact cost')]));
    expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
      turns: [{ messageId: variant === 'unrelated' ? null : firstId, usdMicros: known ? micros : null }],
      usage: result.usage, cost: result.cost,
    });
  },
);

test('ask --thread refusal makes no post-send read and does not settle quota', async () => {
  const api = await setup([new Response(null, { status: 403 })]);
  const reads = messageReads(api);
  const run = await capture(() => runRequest(shared, { ...ask, thread: fixtureThread }, ['fixture question'], signal()));
  expect(run.exit).not.toBe(0);
  expect(api.chats).toHaveLength(1);
  expect(reads).toEqual([0]); // The existing preflight context read is still required.
  expect(run.events[0]).toMatchObject({ usage: null, cost: null, quota: { after: null } });
});

test('an accepted ask error without a chat ID settles quota without a transcript read', async () => {
  const api = await setup(reviewAnswer({}, { thread: null, error: 'Fixture stream broke' }));
  const reads = messageReads(api);
  const run = await capture(() => runRequest(shared, ask, ['fixture question'], signal()));
  expect(run.exit).toBe(1);
  expect(reads).toEqual([]);
  expect(run.events[0]).toMatchObject({ threadId: null, usage: null, cost: { dailyPct: expect.any(Number) },
    error: { code: 'API_ERROR', message: 'The site reported an error: Fixture stream broke' } });
});

test.each([1, 2])('ask keeps the accepted send NETWORK error when charge read %i loses the lock', async loseOnRead => {
  const api = await setup(reviewAnswer({}, { disconnect: true }));
  const endpoints = JSON.parse(await readFile(api.storage.endpoints, 'utf8'));
  endpoints.fns.settings = 'f'.repeat(64);
  await writeFile(api.storage.endpoints, JSON.stringify(endpoints));
  const lose = loseRequestLock();
  const reads = messageReads(api, (_turn, n) => {
    if (n < loseOnRead) return savedMessages([{ ...firstSaved, metadata: undefined }]);
    lose();
    return new Promise<Response>(() => {});
  });
  const run = await capture(() => runRequest(shared, ask, ['fixture question'], signal()));
  expect(reads).toEqual(Array(loseOnRead).fill(1));
  expect(run.exit).toBe(8);
  expect(run.events[0]).toMatchObject({ error: { code: 'NETWORK' }, cost: null });
  expect(run.events[0].warnings).toEqual([expect.stringContaining('the lock was lost')]);
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({ errorCode: 'NETWORK' });
});

test('aborting during the charge timer keeps the initial ask snapshot without another read', async () => {
  const api = await setup(reviewAnswer());
  const controller = new AbortController();
  const reads = messageReads(api, () => savedMessages([{ ...firstSaved, metadata: { promptTokens: 55 } }]));
  vi.mocked(delay).mockImplementationOnce((ms, _value, options) => {
    expect(ms).toBe(2000);
    expect(options?.signal?.aborted).toBe(false);
    controller.abort();
    return new Promise(() => {});
  });
  const run = await capture(() => runRequest(shared, ask, ['fixture question'], controller.signal));
  expect(run.exit).toBe(130);
  expect(reads).toEqual([1]);
  expect(run.events[0]).toMatchObject({ usage: { usd: null, promptTokens: 55 }, error: { code: 'INTERRUPTED' } });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
    turns: [{ messageId: firstId, promptTokens: 55 }],
  });
});

test('review reads late charges for both sends and ignores an earlier owned stream ID', async () => {
  const api = await reviewFixture([reviewAnswer({ needFiles: ['context.txt'] }), reviewAnswer({}, { id: firstId })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'fixture context' });
  const reads = messageReads(api, (turn, n) => {
    if (turn === 1) return savedMessages([initialUser, n === 1 ? { ...firstSaved, metadata: undefined } : firstSaved]);
    const answer = { ...roundSaved, messageId: api.chats[1]!.proposedNewAssistantId };
    return savedMessages([initialUser, firstSaved, roundUser, n === 3 ? { ...answer, metadata: undefined } : answer]);
  });
  const run = await api.run();
  expect(reads).toEqual([1, 1, 2, 2]);
  expect(run.events[0]).toMatchObject({ usage: { usd: 0.00015 } });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
    turns: [{ messageId: firstId, usdMicros: 100 }, { messageId: api.chats[1]!.proposedNewAssistantId, usdMicros: 50 }],
  });
});

test('review keeps rereading when an unmatched earlier send can claim the reported ID', async () => {
  const api = await reviewFixture([reviewAnswer({ needFiles: ['context.txt'] }), reviewAnswer({}, { id: firstId })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'fixture context' });
  let fileReads = 0;
  const reads = messageReads(api, turn => {
    if (turn === 1) return savedMessages([initialUser]);
    const answer = { ...roundSaved, messageId: api.chats[1]!.proposedNewAssistantId };
    const secondSaved = ++fileReads === 1 ? { ...answer, metadata: { modelId: 'sol-model' } } : answer;
    return savedMessages([initialUser, firstSaved, roundUser, secondSaved]);
  });
  const run = await api.run();
  expect(reads).toEqual([1, 1, 1, 1, 1, 2, 2]);
  expect(run.events[0]).toMatchObject({ review: { fileRound: 'updated' }, usage: { usdMicros: 150 } });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
    turns: [{ messageId: firstId, usdMicros: 100 }, { messageId: api.chats[1]!.proposedNewAssistantId, usdMicros: 50 }],
  });
});

test('review file-round lock loss rejects the read for verification but retains its snapshot for usage', async () => {
  const api = await reviewFixture([reviewAnswer({ needFiles: ['context.txt'] }), reviewAnswer({}, { id: roundId })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'fixture context' });
  const lose = loseRequestLock();
  const reads = messageReads(api, (turn, n) => {
    if (turn === 1) return savedMessages([initialUser, firstSaved]);
    if (n === 3) {
      lose();
      return new Promise<Response>(() => {});
    }
    return savedMessages([initialUser, firstSaved, roundUser, { ...roundSaved, metadata: { modelId: 'sol-model' } }]);
  });
  const run = await api.run();
  expect(reads).toEqual([1, 2, 2]);
  expect(run.events[0]).toMatchObject({ review: { fileRound: 'kept-first' } });
  expect(run.events[0].warnings).toEqual(expect.arrayContaining([expect.stringContaining("the messages couldn't be read")]));
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
    turns: [{ usdMicros: 100 }, { messageId: roundId, matched: true, usdMicros: null }],
  });
});

function loseRequestLock() {
  const lock = lockfile.lock;
  let lose: (() => void) | undefined;
  vi.spyOn(lockfile, 'lock').mockImplementation((path, options) => {
    if (path === paths().lock) lose = () => options?.onCompromised?.(new Error('Fixture lock loss'));
    return lock(path, options);
  });
  return () => lose!();
}

test('the first ask --stream-json event redacts stored cookies from the selected model', async () => {
  await setup('');
  const result = await capture(() => runRequest({ ...shared, json: false, streamJson: true },
    { ...ask, model: 'model-fixture-session' }, ['prompt'], signal()));
  expect(result.events[0]).toEqual({ type: 'start', model: 'model-[redacted]', effort: 'medium' });
  expect(result.stdout + result.stderr.join('')).not.toContain('fixture-session');
});

test('the human ask footer redacts a stored cookie in the selected model', async () => {
  const model = 'model-fixture-session';
  const { fetcher } = await setup(sse({ type: 'finish', finishReason: 'stop' }, '[DONE]'));
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname !== '/_serverFn/' + 'b'.repeat(64)) return transport(input, init);
    return Response.json(toJSON({ result: {
      estimates: { [model]: { weeklyPercent: 1, weeklyPercentPer100kTokens: 2 } },
    } }).t);
  });
  const result = await withStderrTty(false, () => capture(() => runRequest({ ...shared, json: false, quiet: false },
    { ...ask, model }, ['prompt'], signal()), false));
  expect(result.exit).toBe(0);
  expect(result.stderr.join('')).toContain('— model-[redacted] · effort medium');
  expect(result.stderr.join('')).not.toContain('fixture-session');
});

test.each([false, true])('one inline review includes explicit context with --diff-only %s', async diffOnly => {
  const api = await reviewFixture([reviewAnswer()]);
  await writeFile(join(api.repo, 'changed.txt'), 'current\n');
  await writeFile(join(api.repo, 'context.txt'), 'extra\r\n');
  await writeFile(join(api.repo, 'guide.md'), 'Settled decision');
  await writeFile(api.storage.configFile, '{"defaults":{"web":true}}');
  const result = await api.run({ diffOnly, include: ['context.txt'], guide: 'guide.md', maxFindings: 3 });
  expect(result.exit).toBe(0);
  expect(api.chats).toHaveLength(1);
  expect(api.chats[0]).not.toHaveProperty('id');
  expect(api.chats[0]).toMatchObject({ enabledTools: [], reasoningEffort: 'high', model: 'gpt-6-1-sol' });
  expect(api.prompt(0)).toContain('- At most 3 findings, most severe first.');
  expect(api.prompt(0)).toContain('Give the complete review now. List any missing repository paths in needFiles.');
  expect(api.prompt(0)).toContain('# BRIEF\nFixture requirements\n\n# REVIEW GUIDE\nSettled decision\n\n# DIFF\n' + patchText);
  expect(api.prompt(0)).toContain('<file path="context.txt">\nextra\r\n\n</file>');
  expect(api.prompt(0)?.includes('<file path="changed.txt">')).toBe(!diffOnly);
  expect(api.uploads).toEqual([]);
  expect(result.events[0]).toMatchObject({ attachments: [], files: diffOnly ? ['context.txt'] : ['changed.txt', 'context.txt'],
    review: { round: 1, fileRound: 'none' } });
});

test('an explicit --max-input refuses the full prompt before sign-in or lock', async () => {
  const api = await reviewFixture([reviewAnswer()]);
  const first = await api.run({}, { maxInput: 100 });
  expect(first.exit).toBe(1);
  expect(api.fetcher).not.toHaveBeenCalled();
  await expect(stat(api.storage.lock)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await api.run()).exit).toBe(0);
  expect(first.events[0].error).toEqual({ code: 'USAGE', message: 'Input has ' + api.prompt(0)!.length + ' characters (limit 100).' });
});

test.each([false, true])('an uncapped large review warns once and sends the complete material (JSON: %s)', async json => {
  const api = await reviewFixture([reviewAnswer()]);
  const content = 'x'.repeat(5 * 1024 * 1024 + 1);
  await writeFile(join(api.repo, 'changed.txt'), content);
  const result = await withStderrTty(false, () => api.run({}, { json, force: true }));
  expect(result.exit).toBe(0);
  expect(api.chats).toHaveLength(1);
  expect(api.uploads).toEqual([]);
  expect(api.prompt(0)).toContain('<file path="changed.txt">\n' + content + '\n</file>');
  expect(result.stderr.filter(line => line.includes('big review:'))).toEqual([
    'kai: warning: big review: about 1420.1k tokens (1 full file 1417.0k, other prompt text 0.6k, site overhead 2.5k).\n',
  ]);
  expect(result.stderr.join('')).not.toContain('chat so far');
});

test('old review state is ignored and --previous starts a new chat with the exact follow-up instruction', async () => {
  const api = await reviewFixture([reviewAnswer(), reviewAnswer()]);
  const registry = join(api.storage.data, 'reviews.json');
  const marker = '{"fixture":"old registry"}';
  await writeFile(registry, marker);
  await mkdir(join(api.storage.data, 'reviews'));
  const oldReport = join(api.storage.data, 'reviews', 'old.json');
  await writeFile(oldReport, marker);
  const first = await api.run({ out: 'prior.json' });
  expect(first.events[0].review.round).toBe(1);
  const second = await api.run({ previous: 'prior.json' });
  expect(second.events[0].review.round).toBe(2);
  expect(api.chats.every(chat => !Object.hasOwn(chat, 'id'))).toBe(true);
  expect(api.prompt(1)).toContain([
    "This is round 2 of a review. The previous round's review is under PREVIOUS REVIEW below. Since then, the",
    'author changed the code to address its findings, and the diff and full files below are current. First, check',
    'every finding from the previous review: for each one, add {"ref": "<its number or short summary>", "status":',
    '"fixed" | "not fixed" | "partial", "note": "<short>"} to the json "previous" list. Then review the current',
    'change as usual, reporting only new or still-open issues in "findings".',
  ].join('\n'));
  expect(api.prompt(1)).toContain('# PREVIOUS REVIEW\n{\n');
  expect(await readFile(registry, 'utf8')).toBe(marker);
  expect(await readFile(oldReport, 'utf8')).toBe(marker);
});

test('review preflight refuses an Economy Mode swap, enforces max cost, and credits the observed model', async () => {
  const api = await reviewFixture([reviewAnswer({}, { model: 'Gemini' })], {}, true);
  expect((await api.run()).exit).toBe(5);
  const blocked = await api.run({ allowSwap: true, maxCost: 0 });
  expect(blocked.exit).toBe(3);
  expect(blocked.events[0].estimate.dailyPct).toBeGreaterThan(0);
  expect(api.chats).toHaveLength(0);
  const allowed = await api.run({ allowSwap: true });
  expect(allowed.exit).toBe(0);
  expect(allowed.events[0]).toMatchObject({ modelUsed: 'Gemini', warnings: expect.arrayContaining([
    'The site used Gemini for a request to gpt-6-1-sol.',
  ]) });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({ modelUsed: 'Gemini', swapped: true });
});

test.each([true, false])('credits the observed swapped model after a verified update (JSON: %s)', async json => {
  const api = await reviewFixture([reviewAnswer({ verdict: 'FAIL', needFiles: ['context.txt'] }, { model: 'Gemini' }),
    reviewAnswer({ nits: ['updated'] }, { id: roundId })], {}, true);
  await trackReviewFiles(api.repo, { 'context.txt': 'context' });
  const first = { ...firstSaved, metadata: { modelId: 'gemini-model' } };
  const next = { ...roundSaved, metadata: { modelId: 'gemini-model' } };
  messageReads(api, turn => savedMessages(turn === 1 ? [initialUser, first] : [initialUser, first, next]));
  const result = await withStderrTty(false, () => api.run({ allowSwap: true, out: 'review.md' }, { json }));
  expect(result.exit).toBe(0);
  if (json) expect(result.events[0]).toMatchObject({ modelUsed: 'Gemini', review: { fileRound: 'updated' } });
  else expect(result.stderr.join('')).toContain('— Gemini · effort high');
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({ modelUsed: 'Gemini', swapped: true });
  expect(await readFile(join(api.repo, 'review.md'), 'utf8')).toContain('\n- Model used: Gemini\n');
});

test.each([false, true])('keeps a review after the first read fails and requires a successful second read (fails: %s)', async secondFails => {
  const initial = { verdict: 'FAIL', needFiles: ['context.txt'] };
  const api = await reviewFixture([reviewAnswer(initial), reviewAnswer({}, { id: roundId })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'context' });
  const reads = messageReads(api, turn => turn === 1 || secondFails ? new Response(null, { status: 500 }) :
    savedMessages([initialUser, firstSaved, roundUser, roundSaved]));
  const result = await api.run();
  expect(reads).toEqual([1, 2]);
  expect(result.exit).toBe(secondFails ? 10 : 0);
  const body = result.events[0];
  expect(body).toMatchObject({
    text: secondFails ? reviewReport(initial) : reviewReport(),
    review: { fileRound: secondFails ? 'kept-first' : 'updated' },
    warnings: expect.arrayContaining([expect.stringContaining('Could not read the exact cost:')]),
  });
});

test.each([
  ['plain-text FAIL', reviewAnswer({}, { raw: 'VERDICT: FAIL\n\nfixture evidence' }), 1, 'API_ERROR', 'UNKNOWN'],
  ['bad JSON', reviewAnswer({}, { raw: 'VERDICT: PASS\n\n~~~json\n{broken}\n~~~' }), 1, 'API_ERROR', 'UNKNOWN'],
  ['invalid verdict with needFiles', reviewAnswer({ verdict: 'UNKNOWN', needFiles: ['context.txt'] }), 1, 'API_ERROR', 'UNKNOWN'],
  ['parsable cutoff', reviewAnswer({}, { finish: 'length' }), 6, 'TRUNCATED', 'UNKNOWN'],
  ['parsable cutoff with a later site error', reviewAnswer({}, { finish: 'length', error: 'Out of quota' }), 6, 'TRUNCATED', 'UNKNOWN'],
  ['verdict before disconnect', reviewAnswer({}, { disconnect: true }), 0, undefined, 'PASS'],
  ['FAIL before site error', reviewAnswer({ verdict: 'FAIL' }, { error: 'Out of quota' }), 10, 'REVIEW_FAIL', 'FAIL'],
  ['partial text before site error', reviewAnswer({}, { raw: 'partial fixture-session', error: 'Out of quota' }), 4, 'QUOTA', 'UNKNOWN'],
  ['request before disconnect', requestAnswer(['context.txt'], { disconnect: true }), 8, 'NETWORK', 'UNKNOWN'],
] as const)('classifies the first answer before reading usage (%s)', async (_name, stream, exit, code, verdict) => {
  const api = await reviewFixture([stream]);
  const reads = messageReads(api);
  const response = await api.run({ out: 'review.md' });
  expect(response.exit).toBe(exit);
  const result = response.events[0];
  expect(result.verdict).toBe(verdict);
  expect(result.error?.code).toBe(code);
  expect(result.text).not.toContain('fixture-session');
  expect(result.text).not.toBe('');
  expect(reads).toEqual([1]);
  expect(api.chats).toHaveLength(1);
  expect(result.outFiles).toEqual(['review.json', 'review.md']);
  const sidecar = JSON.parse(await readFile(join(api.repo, 'review.json'), 'utf8'));
  expect(sidecar).toMatchObject({ fileRound: 'none', error: result.error, verdict });
  const markdown = await readFile(join(api.repo, 'review.md'), 'utf8');
  if (verdict === 'UNKNOWN') {
    expect(sidecar.text).toBe(result.text);
    expect(markdown).toContain('No review: ' + result.error.message + '\n\n' + result.text);
  } else {
    expect(sidecar).not.toHaveProperty('text');
    expect(markdown).toContain('VERDICT: ' + verdict);
  }
});

test('human mode prints the redacted invalid answer and reports the API error', async () => {
  const api = await reviewFixture([reviewAnswer({}, { raw: 'VERDICT: PASS\n\n~~~json\n{broken fixture-session}\n~~~' })]);
  const response = await withStderrTty(false, () => api.run({}, { json: false }));
  expect(response.exit).toBe(1);
  expect(response.stdout).toBe('VERDICT: PASS\n\n~~~json\n{broken [redacted]}\n~~~\n');
  expect(response.stderr.join('')).toContain('kai: The answer had no valid review JSON.\n');
});

test('redacts a JSON-escaped password in the raw review text and both output files', async () => {
  const secret = 'synthetic-"quoted\\password';
  const api = await reviewFixture([reviewAnswer({}, { raw: jsonBlock({ echo: secret }) })]);
  vi.stubEnv('KAI_PASSWORD', secret);
  const result = await api.run({ out: 'review.md' });
  expect(result.exit).toBe(1);
  const redacted = jsonBlock({ echo: '[redacted]' });
  expect(result.events[0].text).toBe(redacted);
  expect(JSON.parse(await readFile(join(api.repo, 'review.json'), 'utf8')).text).toBe(redacted);
  expect(await readFile(join(api.repo, 'review.md'), 'utf8'))
    .toContain('No review: The answer had no valid review JSON.\n\n' + redacted);
});

test.each([
  ['first review with no needFiles', false, false, false, [], 'none', undefined],
  ['disabled with review', false, true, false, ['context.txt'], 'none', 'automatic file requests disabled'],
  ['disabled with request', true, true, false, ['context.txt'], 'none', 'automatic file requests disabled'],
  ['no chat with review', false, false, true, ['context.txt'], 'skipped', 'no chat ID'],
  ['no chat with request', true, false, true, ['context.txt'], 'skipped', 'no chat ID'],
  ['no sendable files with review', false, false, false, ['context.txt'], 'skipped', 'not tracked'],
  ['no sendable files with request', true, false, false, ['context.txt'], 'skipped', 'not tracked'],
] as const)('records why the file round did not run (%s)', async (_name, request, noAutoFiles, noChat, files, status, reason) => {
  const stream = { thread: noChat ? null : fixtureThread };
  const api = await reviewFixture([request ? requestAnswer(files, stream) : reviewAnswer({ needFiles: files }, stream)]);
  const result = await api.run({ noAutoFiles });
  expect(result.exit).toBe(request ? 1 : 0);
  expect(api.chats).toHaveLength(1);
  expect(api.uploads).toEqual([]);
  expect(result.events[0].review).toMatchObject({ fileRound: status,
    requestedFiles: files.map(path => ({ path, sent: false, reason })) });
  if (request) expect(result.events[0].error).toEqual({
    code: 'API_ERROR', message: 'The reviewer asked for files instead of reviewing, and none could be sent.',
  });
  if (noChat) expect(result.events[0].warnings).toContain("The site didn't report a chat ID, so the requested files weren't sent.");
});

test('updates a review, sends only safe tracked context and accounts for two sends against one estimate', async () => {
  const requested = ['context.cs', 'missing.txt', '.env', '../x', 'extra.txt', 'latin.txt', 'picture.png', 'large.txt', 'folder', 'deleted.txt'];
  const api = await reviewFixture([reviewAnswer({ verdict: 'FAIL', needFiles: requested }),
    reviewAnswer({ needFiles: ['again.txt'], nits: ['updated'] }, { id: roundId, thread: null })]);
  await mkdir(join(api.repo, 'folder'));
  await trackReviewFiles(api.repo, { 'context.cs': 'context', '.env': 'synthetic', 'latin.txt': Buffer.from([0xe9]),
    'picture.png': Buffer.from([0]), 'large.txt': 'x'.repeat(64 * 1024 + 1),
    'folder/member.txt': 'member', 'deleted.txt': 'deleted' });
  await rm(join(api.repo, 'deleted.txt'));
  await writeFile(join(api.repo, 'extra.txt'), 'explicit context');
  const reads = messageReads(api);
  vi.mocked(delay).mockClear();
  const result = await api.run({ include: ['extra.txt'] });
  expect(result.exit).toBe(0);
  expect(reads).toEqual([1, 2]);
  expect(api.chats).toHaveLength(2);
  expect(api.chats[1]).toMatchObject({ id: fixtureThread, model: 'gpt-6-1-sol', reasoningEffort: 'high', enabledTools: [] });
  expect(api.prompt(1)).toBe('Here are the files you asked for: context.cs. Not sent: missing.txt (not tracked), ' +
    '.env (looks like a secret), ../x (outside the repo), extra.txt (already attached), latin.txt (not UTF-8 text), ' +
    'picture.png (binary), large.txt (too large for an automatic request (65 KB); add it with --include), ' +
    'folder (a folder; ask for files), deleted.txt (not found).' +
    '\n\n<file path="context.cs">\ncontext\n</file>\n\nNow give the complete updated review as the json block. Do not request more files.');
  expect(api.uploads).toEqual([]);
  const body = result.events[0];
  expect(body).toMatchObject({ verdict: 'PASS', files: ['extra.txt', 'context.cs'], attachments: [],
    usage: { usdMicros: 150, usd: 0.00015, promptTokens: 18100 }, cost: { dailyPct: 1.2, combinedPct: 0.2 },
    review: { fileRound: 'updated', nits: ['updated'] } });
  expect(body.review.requestedFiles.map((entry: { path: string }) => entry.path)).toEqual([...requested, 'again.txt']);
  expect(body.review.requestedFiles.slice(-3, -1)).toEqual([
    { path: 'folder', sent: false, reason: 'a folder; ask for files' },
    { path: 'deleted.txt', sent: false, reason: 'not found' },
  ]);
  expect(body.review.requestedFiles.at(-1)).toEqual({ path: 'again.txt', sent: false, reason: 'no more file rounds' });
  expect(api.fetcher.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/_serverFn/' + 'a'.repeat(64))).toHaveLength(2);
  expect(vi.mocked(delay).mock.calls.filter(([time]) => time === 3000)).toHaveLength(1);
  expect(body.estimate).toMatchObject({ weeklyDrawPct: 0, basis: 'seed',
    tokens: { fresh: Math.round(2500 + api.prompt(0)!.length / 3.7), cached: 0, output: 8000 } });
  const input = tuning.overhead + api.prompt(0)!.length / tuning.charsPerToken.review;
  const output = tuning.output.review;
  const { inUsdPerMTok, cachedFactor = tuning.cachedFactor, outFactor = tuning.outFactor } = tuning.seeds['gpt-6-1-sol']!;
  const roundOutput = output * tuning.fileRoundOutShare;
  const firstOutput = output - roundOutput;
  const single = input + output * outFactor;
  const double = input + firstOutput * outFactor + tuning.fileRoundTokens +
    (input + firstOutput) * cachedFactor + roundOutput * outFactor;
  const expectedUsd = inUsdPerMTok / 1e6 * ((1 - tuning.fileRoundShare) * single + tuning.fileRoundShare * double);
  expect(body.estimate.usd.likely).toBe(Number(expectedUsd.toFixed(6)));
  expect(body.estimate.dailyPct / 6).toBeCloseTo(body.estimate.combinedPct, 12);
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
    sends: 2, promptChars: api.prompt(0)!.length + api.prompt(1)!.length, estimatedCombinedPctRaw: null, fileRound: 'updated',
    turns: [{ matched: true, messageId: firstId, usdMicros: 100, chars: api.prompt(0)!.length }, { matched: true, messageId: roundId,
      usdMicros: 50, secondsSincePreviousAnswer: 5, chars: api.prompt(1)!.length }],
  });
}, 20_000);

test.each([
  ['stream fallback and later compaction', [summary(5501)], undefined, sol, sol],
  ['equal timestamp and metadata over stream names', [summary(5500)], 'sol-model', 'Sol', 'Other name'],
  ['earlier unrelated summary', [summary(300, { compactionSourceMessageIds: ['unrelated'] })], 'sol-model', undefined, undefined],
] as const)('accepts a verified file round (%s)', async (_label, system, modelId, firstModel, nextModel) => {
  const api = await reviewFixture([requestAnswer(['context.txt'], { model: firstModel }),
    reviewAnswer({}, { id: 'alternate-round-id', model: nextModel })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'context' });
  const first = { ...firstSaved, metadata: { modelId, usdMicros: 100 } };
  messageReads(api, turn => savedMessages(turn === 1 ? [initialUser, first] : [initialUser, first, ...system,
    { ...roundSaved, messageId: api.chats[1]!.proposedNewAssistantId, metadata: { modelId, usdMicros: 50 } }]));
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(result.events[0]).toMatchObject({ verdict: 'PASS', review: { fileRound: 'updated' } });
});

const roundCases: { name: string; reply?: () => string | Response; message?: Message; system?: Message; firstHasNoUser?: boolean;
  dropsOriginalMessages?: boolean;
  readFailed?: boolean; rereads?: boolean; exit: number; code: string; reason: string }[] = [
  { name: 'cut off', reply: () => reviewAnswer({}, { id: roundId, finish: 'length' }), exit: 6, code: 'TRUNCATED', reason: 'cut off' },
  { name: 'invalid', reply: () => reviewAnswer({}, { id: roundId, raw: 'partial fixture-session' }), exit: 1, code: 'API_ERROR', reason: 'no valid review JSON' },
  { name: 'another request', reply: () => requestAnswer(['more.txt'], { id: roundId }), exit: 1, code: 'API_ERROR', reason: 'no valid review JSON' },
  { name: 'HTTP quota error', reply: () => Response.json({ code: 'rate_limit:chat', message: 'Out of quota' }, { status: 429 }),
    rereads: true, exit: 4, code: 'QUOTA', reason: 'The site rejected the message (HTTP 429): Out of quota' },
  { name: 'early stream error', reply: () => sse({ type: 'error', errorText: 'Synthetic file round failure' }),
    rereads: true, exit: 1, code: 'API_ERROR', reason: 'The site failed before the model started answering (it said: "Synthetic file round failure").' },
  { name: 'disconnect with partial text', reply: () => reviewAnswer({}, { id: roundId, raw: 'partial fixture-session', disconnect: true }),
    exit: 8, code: 'NETWORK', reason: 'The connection closed before the stream finished.' },
  { name: 'different model', message: { ...roundSaved, metadata: { modelId: 'other-model' } },
    rereads: true, exit: 5, code: 'MODEL_SWAP', reason: 'the model changed' },
  { name: 'unknown model', message: { ...roundSaved, metadata: {} },
    rereads: true, exit: 7, code: 'SITE_CHANGED', reason: "the model couldn't be verified" },
  { name: 'read failed', readFailed: true, exit: 7, code: 'SITE_CHANGED', reason: "the messages couldn't be read" },
  { name: 'compacted before answer', system: summary(5000), exit: 7, code: 'SITE_CHANGED', reason: 'the chat was summarized' },
  { name: 'summary names the missing original prompt', system: summary(5000), dropsOriginalMessages: true,
    exit: 7, code: 'SITE_CHANGED', reason: 'the chat was summarized' },
  { name: 'summary names the missing first answer', system: summary(5000, { compactionSourceMessageIds: [firstId] }),
    dropsOriginalMessages: true, exit: 7, code: 'SITE_CHANGED', reason: 'the chat was summarized' },
  { name: 'compacted through timestamp', system: summary(5000, { compactedThroughCreatedAt: 100 }), dropsOriginalMessages: true,
    exit: 7, code: 'SITE_CHANGED', reason: 'the chat was summarized' },
  { name: 'unknown compaction order', system: summary(5000), firstHasNoUser: true, dropsOriginalMessages: true,
    exit: 7, code: 'SITE_CHANGED', reason: "the summary's order couldn't be verified" },
  { name: 'unmatched answer', message: { ...roundSaved, messageId: 'other-id' },
    rereads: true, exit: 7, code: 'SITE_CHANGED', reason: "the answer couldn't be matched" },
  { name: 'different chat', reply: () => reviewAnswer({}, { id: roundId, thread: 'different_review_thread' }),
    exit: 7, code: 'SITE_CHANGED', reason: 'the site reported a different chat ID' },
];

test.each(roundCases.flatMap(item => [
  { ...item, firstIsRequest: false }, { ...item, firstIsRequest: true },
]))('an unsuccessful file round preserves an earlier review or fails with its own code ($name, first answer request: $firstIsRequest)', async item => {
  const { firstIsRequest } = item;
  const initial = { nits: ['first answer'], needFiles: ['context.txt'] };
  const first = firstIsRequest ? requestAnswer(initial.needFiles) : reviewAnswer(initial);
  const api = await reviewFixture([first, item.reply?.() ?? reviewAnswer({}, { id: roundId })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'context' });
  const original = item.firstHasNoUser ? [firstSaved] : [initialUser, firstSaved];
  const reads = messageReads(api, turn => {
    if (turn === 1) return savedMessages(original);
    if (item.readFailed) return new Response(null, { status: 500 });
    return savedMessages([...(item.dropsOriginalMessages ? [] : original), ...(item.system ? [item.system] : []),
      roundUser, item.message ?? roundSaved]);
  });
  const result = await api.run();
  expect(reads).toEqual(item.rereads ? [1, 2, 2, 2, 2, 2] : [1, 2]);
  expect(api.chats).toHaveLength(2);
  expect(result.exit).toBe(firstIsRequest ? item.exit : 0);
  const body = result.events[0];
  expect(body.review.fileRound).toBe(firstIsRequest ? 'failed' : 'kept-first');
  if (firstIsRequest) {
    expect(body.error.code).toBe(item.code);
    expect(body.verdict).toBe('UNKNOWN');
    if (item.name.includes('partial') || item.name === 'invalid') expect(body.text).toBe('partial [redacted]');
    if (item.name === 'HTTP quota error') expect(body.text).toBe(jsonBlock({ needFiles: ['context.txt'] }));
    if (item.name === 'early stream error') expect(body.error.message).toBe(item.reason);
  } else {
    expect(body.error).toBeNull();
    expect(body.text).toBe(reviewReport(initial));
    expect(body.warnings).toContain("The file round wasn't completed (" + item.reason + '); this is the first answer.');
  }
  if (item.readFailed) {
    expect(body.usage).toMatchObject({ usd: null, usdMicros: null, promptTokens: 9000 });
    expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
      sends: 2, turns: [{ matched: true, usdMicros: 100 }, unmatchedTurn],
    });
  }
}, 20_000);

test.each([false, true])('a repeated stream ID cannot charge for the first answer twice (distinct proposed ID: %s)', async distinct => {
  const initial = { needFiles: ['context.txt'] };
  const api = await reviewFixture([reviewAnswer(initial), reviewAnswer({ verdict: 'FAIL' }, { id: firstId })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'context' });
  messageReads(api, turn => savedMessages([initialUser, firstSaved, ...(turn === 2 && distinct ?
    [{ ...roundSaved, messageId: api.chats[1]!.proposedNewAssistantId }] : [])]));
  const result = await api.run();
  expect(result.exit).toBe(distinct ? 10 : 0);
  expect(result.events[0]).toMatchObject({
    usage: { usd: distinct ? 0.00015 : null, usdMicros: distinct ? 150 : null },
    review: { fileRound: distinct ? 'updated' : 'kept-first' },
  });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({ sends: 2, turns: [
    { matched: true, messageId: firstId, usdMicros: 100 },
    distinct ? { matched: true, messageId: api.chats[1]!.proposedNewAssistantId, usdMicros: 50 } : unmatchedTurn,
  ] });
});

test.each([
  ['keeps an earlier match when a successful read omits its answer', ['first'], ['followUp'], null, 23],
  ['updates an earlier match with metadata from a later read', ['first'], ['updated', 'followUp'], 21, 23],
  ['ignores an older read that contains a later send’s answer ID', ['first', 'followUp'], ['first'], null, null],
] as const)('%s', async (_name, firstRead, secondRead, firstCost, followUpCost) => {
  const first = { ...firstSaved, metadata: { modelId: 'sol-model', promptTokens: 9000 } };
  const followUp = { ...roundSaved, metadata: { modelId: 'sol-model', usdMicros: 23 } };
  const answers = { first, updated: { ...first, metadata: { ...first.metadata, usdMicros: 21 } }, followUp };
  const api = await reviewFixture([reviewAnswer({ needFiles: ['context.txt'] }), reviewAnswer({}, { id: roundId })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'Fixture context' });
  const reads = messageReads(api, turn => savedMessages([initialUser, ...(turn === 1 ? firstRead : secondRead).map(name => answers[name])]));
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(reads).toEqual(followUpCost === null ? [1, 1, 1, 1, 1, 2, 2, 2, 2, 2] : [1, 1, 1, 1, 1, 2]);
  expect(result.events[0].usage.usdMicros).toBe(firstCost != null && followUpCost != null ? firstCost + followUpCost : null);
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({
    sends: 2, turns: [
      { matched: true, messageId: firstId, usdMicros: firstCost, promptTokens: 9000 },
      followUpCost === null ? unmatchedTurn : { matched: true, messageId: roundId, usdMicros: followUpCost },
    ],
  });
});

test('review uses timestamp fallback for usage but never for a recorded turn', async () => {
  const api = await reviewFixture([reviewAnswer()]);
  messageReads(api, () => savedMessages([saved('user', firstId, Date.now()), saved('system', firstId, Date.now()),
    saved('assistant', 'alternate', Date.now(), { usdMicros: 123 })]));
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(result.events[0].usage).toMatchObject({ usdMicros: 123 });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({ sends: 1, turns: [unmatchedTurn] });
});

test('sends 20 of 21 requested files in one message and lists any subsequent request', async () => {
  const requested = Array.from({ length: 21 }, (_, index) => 'context-' + index + '.txt');
  const api = await reviewFixture([requestAnswer(requested), reviewAnswer({ needFiles: ['later.txt'] }, { id: roundId })]);
  await trackReviewFiles(api.repo, Object.fromEntries(requested.map(path => [path, 'Context'])));
  messageReads(api);
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(api.chats).toHaveLength(2);
  expect(result.events[0].files).toEqual(requested.slice(0, 20));
  expect(api.prompt(1)?.match(/<file path=/g)).toHaveLength(20);
  expect(result.events[0].review.requestedFiles.slice(20)).toEqual([
    { path: requested[20], sent: false, reason: 'file limit reached' },
    { path: 'later.txt', sent: false, reason: 'no more file rounds' },
  ]);
}, 20_000);

test('allows exactly 64 KB per requested file and 160 KB across the whole run', async () => {
  const api = await reviewFixture([requestAnswer(['a.txt', 'b.txt', 'c.txt', 'd.txt']), reviewAnswer({}, { id: roundId })]);
  await trackReviewFiles(api.repo, {
    'a.txt': 'x'.repeat(64 * 1024), 'b.txt': 'x'.repeat(64 * 1024), 'c.txt': 'x'.repeat(32 * 1024), 'd.txt': 'x',
  });
  messageReads(api);
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(result.events[0].files).toEqual(['a.txt', 'b.txt', 'c.txt']);
  expect(result.events[0].review.requestedFiles.at(-1)).toEqual({ path: 'd.txt', sent: false, reason: 'run limit reached; add it with --include' });
});

test('reports complete new files already in a diff-only review', async () => {
  const api = await reviewFixture([reviewAnswer({ needFiles: ['added.txt'] })]);
  await trackReviewFiles(api.repo, { 'added.txt': 'new content\r\n' });
  await writeFile(join(api.repo, 'change.patch'), 'diff --git a/added.txt b/added.txt\nnew file mode 100644\n' +
    '--- /dev/null\n+++ b/added.txt\n@@ -0,0 +1 @@\n+new content\n');
  const result = await api.run({ diffOnly: true });
  expect(result.exit).toBe(0);
  expect(api.prompt(0)).toContain('New files, complete in the diff above and not repeated as full files: added.txt.');
  expect(result.events[0].review).toMatchObject({ fileRound: 'skipped',
    requestedFiles: [{ path: 'added.txt', sent: false, reason: 'a new file; complete in the diff' }] });
});

test('treats a new file with a UTF-8 BOM as complete in its Git diff', async () => {
  const api = await reviewFixture([reviewAnswer()]);
  await writeFile(join(api.repo, 'bom.cs'), '\uFEFFclass A {}\r\n');
  const result = await api.run({ diff: undefined, path: ['bom.cs'] });
  expect(result.exit).toBe(0);
  expect(result.events[0].files).toEqual([]);
  expect(api.prompt(0)).toContain('New files, complete in the diff above and not repeated as full files: bom.cs.');
  expect(api.prompt(0)).not.toContain('<file path="bom.cs">');
});

test('sends the full current file when a supplied new-file patch has stale text with the same line count', async () => {
  const api = await reviewFixture([reviewAnswer()]);
  await writeFile(join(api.repo, 'added.txt'), 'current\n');
  const patch = 'diff --git a/added.txt b/added.txt\nnew file mode 100644\n' +
    '--- /dev/null\n+++ b/added.txt\n@@ -0,0 +1 @@\n+stale\n';
  await writeFile(join(api.repo, 'change.patch'), patch);
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(result.events[0].files).toEqual(['added.txt']);
  expect(api.prompt(0)).toContain('# DIFF\n' + patch);
  expect(api.prompt(0)).toContain('<file path="added.txt">\ncurrent\n\n</file>');
  expect(api.prompt(0)).not.toContain('New files, complete in the diff');
});

test('reviews a real Git diff consisting of one binary deletion', async () => {
  const api = await reviewFixture([reviewAnswer()]);
  await trackReviewFiles(api.repo, { 'image.png': Buffer.from([0, 1]) });
  await runGit(api.repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks', 'commit', '-qm', 'add image']);
  await rm(join(api.repo, 'image.png'));
  const result = await api.run({ diff: undefined, path: ['image.png'] });
  expect(result.exit).toBe(0);
  expect(result.events[0]).toMatchObject({ verdict: 'PASS', files: [] });
  expect(api.chats).toHaveLength(1);
  expect(api.prompt(0)).toContain('deleted file mode ');
  expect(api.prompt(0)).toContain('Binary files a/image.png and /dev/null differ');
});

test.each([
  ['commit', { commit: 'HEAD' }, 'committed context', false],
  ['range', { range: 'HEAD^..HEAD' }, 'committed context', false],
  ['staged', { staged: true }, 'staged context', true],
  ['base', {}, 'working context', true],
  ['supplied patch', { diff: 'change.patch' }, 'working context', true],
] as const)('fulfills inline file requests from the %s snapshot', async (mode, selection, expected, indexTracks) => {
  const api = await reviewFixture([requestAnswer(['context.txt', 'index-only.txt']), reviewAnswer({}, { id: roundId })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'committed context', 'changed.txt': 'target version' });
  await runGit(api.repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks', 'commit', '-qm', 'target']);
  await trackReviewFiles(api.repo, { 'context.txt': 'staged context', 'index-only.txt': 'Index only', 'changed.txt': 'staged version' });
  await writeFile(join(api.repo, 'context.txt'), 'working context');
  messageReads(api);
  const result = await api.run({ diff: undefined, diffOnly: true, out: 'review.md',
    path: mode === 'supplied patch' ? undefined : ['changed.txt'], ...selection });
  expect(result.exit).toBe(0);
  const report = await readFile(join(api.repo, 'review.md'), 'utf8');
  expect(report.includes('\n- Base: HEAD\n')).toBe(mode === 'base');
  expect(api.prompt(1)).toContain('<file path="context.txt">\n' + expected + '\n</file>');
  expect(result.events[0].review.requestedFiles).toEqual([
    { path: 'context.txt', sent: true, reason: null },
    { path: 'index-only.txt', sent: indexTracks, reason: indexTracks ? null : 'not tracked' },
  ]);
}, 20_000);

test.each([1, 2])('Ctrl-C during send %s preserves the correct answer and skips measurement', async interruptedSend => {
  const initial = { needFiles: ['context.txt'], nits: ['first answer'] };
  const api = await reviewFixture([reviewAnswer(initial)]);
  await trackReviewFiles(api.repo, { 'context.txt': 'context' });
  const transport = api.fetcher.getMockImplementation()!;
  const abort = new AbortController();
  let posts = 0;
  api.fetcher.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname !== '/api/chat' || ++posts !== interruptedSend) return transport(url, init);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse({ type: 'text-delta', id: 'partial', delta: 'partial fixture-session' })));
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
        setImmediate(() => abort.abort());
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });
  vi.mocked(delay).mockClear();
  const result = await api.run({ out: 'review.md' }, {}, abort.signal);
  expect(result.exit).toBe(130);
  expect(result.events[0]).toMatchObject({ cost: null, error: { code: 'INTERRUPTED' },
    text: interruptedSend === 1 ? 'partial [redacted]' : reviewReport(initial),
    outFiles: interruptedSend === 1 ? [] : ['review.json', 'review.md'],
  });
  expect(vi.mocked(delay).mock.calls.filter(([ms]) => ms === 3000)).toHaveLength(0);
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({ sends: interruptedSend, errorCode: 'INTERRUPTED' });
  if (interruptedSend === 1) {
    await expect(stat(join(api.repo, 'review.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(api.repo, 'review.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    expect(await readFile(join(api.repo, 'review.md'), 'utf8')).toContain('VERDICT: PASS');
  }
});

test('lock loss before the first send returns INTERNAL and sends nothing', async () => {
  const api = await reviewFixture([]);
  const lose = loseRequestLock();
  const transport = api.fetcher.getMockImplementation()!;
  api.fetcher.mockImplementation(async (url, init) => {
    const result = await transport(url, init);
    if (new URL(String(url)).pathname === '/_serverFn/' + 'b'.repeat(64)) lose();
    return result;
  });
  const result = await api.run({ out: 'review.json' });
  expect(result.exit).toBe(1);
  expect(result.events[0]).toMatchObject({ outFiles: [], error: { code: 'INTERNAL', message: 'The request lock was lost.' } });
  expect(api.chats).toHaveLength(0);
  await expect(stat(api.storage.history)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('lock loss before the file round preserves a paid review with a warning', async () => {
  const api = await reviewFixture([reviewAnswer({ needFiles: ['context.txt'] })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'context' });
  const lose = loseRequestLock();
  messageReads(api, () => {
    lose();
    return savedMessages([initialUser, firstSaved]);
  });
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(api.chats).toHaveLength(1);
  expect(result.events[0]).toMatchObject({ verdict: 'PASS', cost: null, review: { fileRound: 'kept-first' },
    warnings: expect.arrayContaining(["The file round wasn't completed (The request lock was lost.); this is the first answer."]) });
});

test('an authentication recovery cannot retry a file POST under another sign-in', async () => {
  const api = await reviewFixture([reviewAnswer({ needFiles: ['context.txt'] })]);
  await trackReviewFiles(api.repo, { 'context.txt': 'context' });
  messageReads(api);
  const recover = vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
  });
  const transport = api.fetcher.getMockImplementation()!;
  let attempts = 0;
  api.fetcher.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname !== '/api/chat' || ++attempts === 1) return transport(url, init);
    return new Response(null, { status: 401 });
  });
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(attempts).toBe(2);
  expect(recover).toHaveBeenCalledOnce();
  expect(result.events[0]).toMatchObject({ cost: null, review: { fileRound: 'kept-first' }, warnings: expect.arrayContaining([
    "The file round wasn't completed (The sign-in changed during the review. Run the request again.); this is the first answer.",
  ]) });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({ sends: 2 });
});

test('an authentication recovery cannot retry the first review POST under another sign-in', async () => {
  const api = await reviewFixture([new Response(null, { status: 401 }), reviewAnswer()]);
  const recover = vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
  });
  const result = await api.run();
  expect(recover).toHaveBeenCalledOnce();
  expect(api.chats).toHaveLength(1);
  expect(result.exit).toBe(2);
  expect(result.events[0].error).toEqual({ code: 'AUTH_REQUIRED',
    message: 'The sign-in changed during the review. Run the request again.' });
});

test.each(['epoch', 'lock'] as const)('discards the measured cost when the %s changes during measurement', async kind => {
  const api = await reviewFixture([reviewAnswer()]);
  const lose = kind === 'lock' ? loseRequestLock() : undefined;
  const recover = vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
  });
  const transport = api.fetcher.getMockImplementation()!;
  let quotaCalls = 0;
  api.fetcher.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname === '/_serverFn/' + 'a'.repeat(64) && ++quotaCalls === 2) {
      if (kind === 'epoch') return new Response(null, { status: 401 });
      lose!();
    }
    return transport(url, init);
  });
  const result = await api.run({ out: 'review.json' });
  expect(result.exit).toBe(0);
  expect(recover).toHaveBeenCalledTimes(kind === 'epoch' ? 1 : 0);
  expect(result.events[0]).toMatchObject({ cost: null, out: 'review.json', outFiles: ['review.json'],
    warnings: expect.arrayContaining(["The cost couldn't be measured: the sign-in changed or the lock was lost."]) });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({ cost: null, ok: true });
  await expect(stat(join(api.repo, 'review.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['json', 'md'] as const)('a failed %s write does not prevent the other report or change the result', async failed => {
  const api = await reviewFixture([reviewAnswer({ verdict: 'FAIL', findings: [{}] })]);
  const path = join(api.repo, 'review.' + failed);
  const write = localPaths.writeAtomic;
  const order: string[] = [];
  vi.spyOn(localPaths, 'writeAtomic').mockImplementation(async (file, ...args) => {
    order.push(file);
    if (file === path) throw new KaiError('USAGE', 'Fixture write failure');
    return write(file, ...args);
  });
  const result = await api.run({ out: 'review.md' });
  expect(result.exit).toBe(10);
  expect(order).toEqual([join(api.repo, 'review.json'), join(api.repo, 'review.md')]);
  expect(result.events[0]).toMatchObject({ out: failed === 'json' ? 'review.md' : null,
    outFiles: [failed === 'json' ? 'review.md' : 'review.json'],
    warnings: expect.arrayContaining(['Could not write the review output file: review.' + failed + '.']) });
  if (failed === 'json') {
    expect(await readFile(join(api.repo, 'review.md'), 'utf8')).toMatch(/## Warnings\n\n.*\n.*\n\nVERDICT: FAIL/s);
  } else {
    expect(JSON.parse(await readFile(join(api.repo, 'review.json'), 'utf8'))).toMatchObject({
      verdict: 'FAIL', error: { code: 'REVIEW_FAIL' }, fileRound: 'none',
    });
  }
});

test('a failed history append warns and preserves the accepted verdict exit', async () => {
  const api = await reviewFixture([reviewAnswer({ verdict: 'FAIL' })]);
  const transport = api.fetcher.getMockImplementation()!;
  api.fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname !== '/_serverFn/' + messagesId) return transport(input, init);
    // Occupy the history path after preflight has read it, so the real append fails.
    await mkdir(api.storage.history);
    return savedMessages([initialUser, firstSaved]);
  });
  const result = await api.run({ out: 'review.json' });
  expect(result.exit).toBe(10);
  expect(result.events[0]).toMatchObject({
    verdict: 'FAIL', error: { code: 'REVIEW_FAIL' }, outFiles: ['review.json'],
    warnings: expect.arrayContaining(['Could not append to request history.']),
  });
});

test('rejects non-UTF-8 stdin before making a site request', async () => {
  const api = await reviewFixture([]);
  const stdin = vi.spyOn(process.stdin, Symbol.asyncIterator)
    .mockImplementation(() => Readable.from([Buffer.from([0xe9])])[Symbol.asyncIterator]());
  setTerminalCheck(() => false);
  try {
    const result = await api.run({ brief: '-' });
    expect(result.exit).toBe(1);
    expect(result.events[0].error).toEqual({ code: 'USAGE', message: "stdin isn't valid UTF-8 text; kai review sends text only." });
    expect(api.fetcher).not.toHaveBeenCalled();
  } finally {
    stdin.mockRestore();
    setTerminalCheck(() => process.stdin.isTTY === true);
  }
});

test('lock loss during the file send keeps the first verdict and still accounts for the send', async () => {
  const initial = { needFiles: ['context.txt'] };
  const api = await reviewFixture([reviewAnswer(initial)]);
  await trackReviewFiles(api.repo, { 'context.txt': 'context' });
  messageReads(api);
  const lose = loseRequestLock();
  const transport = api.fetcher.getMockImplementation()!;
  api.fetcher.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname !== '/api/chat' || api.chats.length === 0) return transport(url, init);
    lose();
    throw new Error('Fixture connection interrupted');
  });
  const result = await api.run();
  expect(result.exit).toBe(0);
  expect(result.events[0]).toMatchObject({ text: reviewReport(initial), cost: null, review: { fileRound: 'kept-first' },
    warnings: expect.arrayContaining(["The file round wasn't completed (The request lock was lost.); this is the first answer."]) });
  expect(JSON.parse(await readFile(api.storage.history, 'utf8'))).toMatchObject({ sends: 2 });
});
