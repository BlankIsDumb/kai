import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { SITE, SessionStore } from '../src/auth/cookies.js';
import { budgetGuard, runRequest, setTerminalCheck, type SharedOptions, type ReviewOptions } from '../src/commands/request.js';
import { emptyResult, Output } from '../src/output.js';
import { paths } from '../src/paths.js';
import { takeLock } from '../src/util/lock.js';

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: vi.fn(async () => undefined),
}));

const fixture = (name: string) => readFile(join('docs', 'fixtures', name), 'utf8');
const scratch: string[] = [];
const shared: SharedOptions = { maxInput: 600_000, lockWait: 0, lock: true, json: true, quiet: true };
const ask = { timeout: 30 };

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(path => rm(path, { force: true, recursive: true })));
});

async function setup(events: string, economyEnabled = false) {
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
    fns: { quota: quotaID, estimates: estimatesID, economy: economyID },
  }));

  const chats: unknown[] = [];
  const downloads: string[] = [];
  let quotaCalls = 0;
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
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
    throw new Error('Unstubbed request: ' + url.pathname);
  });
  return { storage, chats, downloads, fetcher };
}

async function capture(fn: () => Promise<number>) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout.push(String(chunk)); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr.push(String(chunk)); return true; });
  try {
    const exit = await fn();
    return { exit, events: stdout.join('').trim().split('\n').map(line => JSON.parse(line)), stderr };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

const signal = () => new AbortController().signal;
const sse = (...events: unknown[]) => events.map(value =>
  'data: ' + (value === '[DONE]' ? value : JSON.stringify(value)) + '\n\n').join('');

test('streams a truncated ask, pulls the last safe version and records only request metadata', async () => {
  const input = (toolCallId: string, name: string) =>
    ({ type: 'tool-input-available', toolCallId, toolName: name, input: { path: 'probe.txt' } });
  const output = (toolCallId: string, path: string, versionId: string) =>
    ({ type: 'tool-output-available', toolCallId, output: { path, versionId } });
  const stream = sse(
    { type: 'data-threadid', data: 'fixture-thread' },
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
    type: 'result', ok: false, text: 'fixture-response', threadId: 'fixture-thread', truncated: true,
    cost: { dailyPct: 1.2, combinedPct: 0.2 }, error: { code: 'TRUNCATED' },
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
    { type: 'text-delta', id: 'text', delta: reviewText }, { type: 'finish', finishReason: 'stop' }, '[DONE]',
  ));
  const brief = join(storage.data, 'brief.md');
  const diff = join(storage.data, 'patch');
  const out = join(storage.data, 'reports', 'review.md');
  await writeFile(brief, 'Work item');
  await writeFile(diff, 'Supplied patch\n');
  const review: ReviewOptions = { ...ask, brief, diff, out, base: 'HEAD', failOn: 'fail', web: true, diffOnly: true };
  const response = await capture(() => runRequest(shared, review, [], signal(), review));
  expect(response.exit).toBe(10);
  expect(response.stderr).toEqual([]);
  expect(response.events).toEqual([expect.objectContaining({
    text: reviewText, verdict: 'FAIL', model: 'gpt-6-1-sol', effort: 'high', base: 'HEAD', files: [], out,
    error: expect.objectContaining({ code: 'REVIEW_FAIL' }),
  })]);
  expect(chats).toEqual([expect.objectContaining({ enabledTools: [] })]);
  expect(await readFile(out, 'utf8')).toContain('- Verdict: FAIL\n- Truncated: false\n\n' + reviewText);
  expect(JSON.parse(await readFile(storage.history, 'utf8'))).toMatchObject({ cmd: 'review', errorCode: 'REVIEW_FAIL' });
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
