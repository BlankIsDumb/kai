import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { fromJSON, toJSON } from 'seroval';
import { afterEach, expect, test, vi } from 'vitest';
import type { Economy, Estimates, Quota } from '../src/api/data.js';
import { Discovery } from '../src/api/discovery.js';
import { Http } from '../src/api/http.js';
import { decodeServerFn } from '../src/api/seroval.js';
import { ChatStream } from '../src/api/sse.js';
import type { Message, Thread } from '../src/api/threads.js';
import { SITE, SSO, SessionStore } from '../src/auth/cookies.js';
import { ChatInput } from '../src/chat/input.js';
import { ChatRenderer } from '../src/chat/render.js';
import { LineUI } from '../src/chat/ui.js';
import { chatCommand } from '../src/commands/chat.js';
import * as request from '../src/commands/request.js';
import { paths } from '../src/paths.js';
import { renderHistory } from '../src/render/history.js';
import { StreamRenderer } from '../src/render/stream.js';
import { readListCache } from '../src/util/chatref.js';
import { spend, tuning } from '../src/util/estimate.js';
import { exactUsage, readHistory } from '../src/util/history.js';
import { takeLock } from '../src/util/lock.js';
import { runGit } from '../src/util/review.js';

vi.mock('node:timers/promises', async original => {
  const timers = await original<typeof import('node:timers/promises')>();
  return { ...timers, setTimeout: vi.fn<typeof timers.setTimeout>((ms, value, options) =>
    ms === accountingDelay ? Promise.resolve(value) : timers.setTimeout(ms, value, options)) };
});

const accountingDelay = 73;
const originalAccountingDelay = tuning.usageRereadMs;
const scratch: string[] = [];
const running: { controller: AbortController; exit: Promise<number> }[] = [];
const names = ['quota', 'estimates', 'economy', 'thread', 'messages', 'threadList', 'threadSearch', 'settings', 'workspaceFiles'] as const;
const fns = Object.fromEntries(names.map((name, i) => [name, String(i + 1).repeat(64)]));
const fixture = (name: string) => readFile(join('docs', 'fixtures', name), 'utf8');
const value = async <T>(name: string) => (decodeServerFn(JSON.parse(await fixture(name))) as { result: T }).result;
const threadId = 'TMtYWB_eUvllGCXcOwtl9';
const originalThreadId = 'wF0qVq7q7D8Lc-kmrVJal';
const token = () => 'header.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 10_000 }))
  .toString('base64url') + '.signature';
const serverFn = (result: unknown) => Response.json(toJSON({ result }).t);
const stream = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });
function unfinishedAnswer(events: string, signal: AbortSignal,
  { releaseWord = true, onConsumed }: { releaseWord?: boolean; onConsumed?: () => void } = {}) {
  const prefix = events.slice(0, events.indexOf('data: {"type":"text-end"'));
  // Most interruption tests wait for a visible word before pressing Ctrl-C.
  const text = releaseWord ? prefix.replace('"delta":"pong"', '"delta":"pong "') : prefix;
  let sent = false;
  const body = new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode(text));
      } else {
        // With no prefetch, the next pull means the renderer has seen the delta.
        onConsumed?.();
        return new Promise<void>(() => {});
      }
    },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

type WirePage = { page: Thread[]; isDone: boolean; continueCursor: string };
type Body = {
  id?: string; model: string; reasoningEffort: string; proposedNewAssistantId: string; enabledTools: string[];
  message: { parts: { type: string; text?: string; data?: string; mimeType?: string; filename?: string }[] };
};
type FetchHook = (url: URL, init: RequestInit) => Promise<Response | undefined> | Response | undefined;

afterEach(async () => {
  // Abort every fake session before removing its real on-disk fixture state.
  for (const { controller } of running) controller.abort();
  await Promise.all(running.splice(0).map(({ exit }) => exit));
  tuning.usageRereadMs = originalAccountingDelay;
  vi.mocked(delay).mockClear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(path => rm(path, { force: true, recursive: true })));
});

async function temp() {
  await mkdir('.tmp-test', { recursive: true });
  const dir = await mkdtemp(resolve('.tmp-test', 'chat-'));
  scratch.push(dir);
  return dir;
}

function terminal(prompt = '› ', columns = 100) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 30 });
  const stderr = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 30 });
  const io = { stdin, stdout, stderr };
  const log = { stdout: '', stderr: '', all: '' };
  let promptAt = -1;
  const waiters = new Set<() => void>();
  for (const channel of ['stdout', 'stderr'] as const) {
    io[channel].on('data', chunk => {
      const text = String(chunk);
      if (channel === 'stdout' && text.endsWith(prompt) && !text.includes('\n')) promptAt = log.all.length;
      log[channel] += text;
      log.all += text;
      for (const waiter of waiters) waiter();
    });
  }
  const waitFor = (text: string, from = 0) => new Promise<void>(done => {
    const check = () => {
      if (text === prompt ? promptAt < from : !log.all.includes(text, from)) return;
      waiters.delete(check);
      done();
    };
    waiters.add(check);
    check();
  });
  const send = (line: string, until = prompt) => {
    const from = log.all.length;
    stdin.write(line + '\r');
    return waitFor(until, from);
  };
  return { io, log, waitFor, send };
}

async function stopAnswer(tty: ReturnType<typeof terminal>) {
  await tty.send('stop me', 'pong');
  const from = tty.log.all.length;
  tty.io.stdin.write('\x03');
  await tty.waitFor('› ', from);
}

async function setup() {
  tuning.usageRereadMs = accountingDelay;
  const home = await temp();
  vi.stubEnv('KAI_HOME', home);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  vi.stubEnv('NO_COLOR', '1');
  const storage = paths();
  const session = new SessionStore(storage.session);
  session.jar.setCookieSync('session=synthetic-session; Secure; Path=/', SITE);
  session.setToken(token());
  await session.save();

  const [rawEstimates, economy, quota, messages, list, search, textSse, toolSse] = await Promise.all([
    value<{ estimates: Estimates }>('serverfn-estimates.json'), value<Economy>('serverfn-economy.json'),
    value<Quota>('serverfn-quota.json'), value<Message[]>('serverfn-thread-messages-tools.json'),
    value<WirePage>('serverfn-thread-list.json'), value<WirePage>('serverfn-thread-search.json'),
    fixture('sse-text.txt'), fixture('sse-tools-truncated.txt'),
  ]);
  await writeFile(storage.endpoints, JSON.stringify({
    bundle: 'index-fixture.js', discoveredAt: Date.now(), checkedAt: Date.now(), candidates: [], fns,
  }));
  const estimates = {
    ...rawEstimates.estimates,
    'claude-opus-5': { weeklyPercent: 2, weeklyPercentPer100kTokens: 7 },
    'gemini-3.1-flash-lite': { weeklyPercent: 0.3, weeklyPercentPer100kTokens: 1 },
    'gemini-3.8-flash': { weeklyPercent: 0.2, weeklyPercentPer100kTokens: 0.5 },
    'gpt-6-luna': { weeklyPercent: 0.1, weeklyPercentPer100kTokens: 0.4 },
  } satisfies Estimates;
  const thread = list.page.find(thread => thread.id === threadId)!;
  const firstPage = [thread, ...Array.from({ length: 9 }, (_, i) =>
    ({ ...list.page[1]!, id: 'synthetic-row-' + i }))];
  const messageId = messages[1]!.messageId;
  const textEvents = textSse.replace(originalThreadId, threadId).replace('0xlYBu2URLOyCQDi4xdCB', messageId);
  const toolEvents = toolSse.replace(originalThreadId, threadId).replace('3aszrdwwckz1uwrvh79n', messageId);
  const options = {
    hook: undefined as FetchHook | undefined,
    silenceUsage: false,
    livePolls: 0,
    events: textEvents,
    workspace: [] as unknown[],
  };
  const chats: Body[] = [];
  const threadCalls: string[] = [];
  const searches: string[] = [];
  const unexpected: string[] = [];
  let quotaCalls = 0;
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/chat') chats.push(JSON.parse(String(init.body)) as Body);
    const custom = await options.hook?.(url, init);
    if (custom) return custom;
    if (url.pathname === '/api/chat') return stream(options.events);
    const kind = names.find(name => url.pathname === '/_serverFn/' + fns[name]);
    const payload = url.searchParams.get('payload');
    const args = payload ? (fromJSON(JSON.parse(payload)) as {
      data: { threadId?: string; cursor?: string; query?: string };
    }).data : {};
    switch (kind) {
      case 'workspaceFiles': return serverFn(options.workspace);
      case 'quota': quotaCalls++; return serverFn(quota);
      case 'estimates': return serverFn({ estimates });
      case 'economy': return serverFn(economy);
      case 'messages': return serverFn(args.threadId === threadId && !options.silenceUsage ? messages : []);
      case 'thread':
        threadCalls.push(args.threadId!);
        if (args.threadId === threadId && options.livePolls > 0) {
          options.livePolls--;
          return serverFn({ ...thread, isLive: true });
        }
        return serverFn([...list.page, ...search.page].find(thread => thread.id === args.threadId) ?? null);
      case 'threadList':
        return serverFn(args.cursor ? { page: [list.page[0]], isDone: true, continueCursor: '' }
          : { ...list, page: firstPage });
      case 'threadSearch':
        searches.push(args.query!);
        return serverFn(search);
    }
    unexpected.push(url.pathname);
    throw new Error('Unexpected fetch in offline chat test');
  });

  async function open(flags: Partial<Parameters<typeof chatCommand>[0]> = {}, columns = 100,
    prompt = flags.raw === false ? '▌ ' : '› ') {
    const tty = terminal(prompt, columns);
    const controller = new AbortController();
    const exit = chatCommand({ timeout: 30, lockWait: 0, raw: true, ui: 'line', ...flags }, controller.signal, tty.io, home);
    running.push({ controller, exit });
    // If startup unexpectedly ends, surface its diagnostic instead of waiting for a prompt.
    await Promise.race([tty.waitFor(prompt), exit.then(code => {
      throw new Error('Chat exited ' + code + ' before prompting.\n' + tty.log.all);
    })]);
    return { ...tty, exit, controller, async quit(command = '/exit') {
      tty.io.stdin.write(command === '\x04' ? command : command + '\r');
      expect(await exit).toBe(0);
      expect(unexpected).toEqual([]);
    } };
  }

  return { storage, open, chats, options, estimates, economy, quota, messages, thread, threadCalls,
    searches, textEvents, toolEvents, messageId, fetcher, get quotaCalls() { return quotaCalls; } };
}

test('chat uses display.longWords for answers and slash history', async () => {
  const api = await setup();
  const url = 'https://example.com/' + 'x'.repeat(60);
  const rows = (width: number) => url.match(new RegExp('.{1,' + width + '}', 'g'))!;
  api.options.events = 'data: ' + JSON.stringify({ type: 'text-delta', id: 'text', delta: url }) + '\n\ndata: [DONE]\n\n';
  api.messages[0]!.parts = [{ type: 'text', text: url }];
  await writeFile(api.storage.configFile, '{"display":{"longWords":"break"}}');
  const tty = await api.open({ raw: false, select: threadId }, 41);
  const from = tty.log.stdout.length;
  await tty.send('/history 2');
  expect(tty.log.stdout.slice(from)).toContain(rows(38).map(part => '▌ ' + part).join('\n') + '\n');
  const beforeAnswer = tty.log.stdout.length;
  await tty.send('question');
  expect(tty.log.stdout.slice(beforeAnswer)).toContain(rows(40).join('\n') + '\n');
  await tty.quit();
});

test('formatted chat prints a status and continuation bar and keeps slash commands off the answer path', async () => {
  const api = await setup();
  const tty = await api.open({ raw: false });
  const first = 'gpt-6-1-sol · medium · 17%\n';
  expect(tty.log.stdout).toContain(first);
  const from = tty.log.stdout.length;
  await tty.send('first\\');
  expect(tty.log.stdout.slice(from)).not.toContain(first);
  expect(tty.log.stdout.slice(from)).toContain('▌ ');
  await tty.send('second');
  expect(api.chats[0]?.message.parts[0]?.text).toBe('first\nsecond');
  expect(tty.log.stdout).toMatch(/\n\n── [^\n]+\npong\n/u);
  expect(tty.log.stderr).toMatch(/\n— .* tok/u);
  const headers = tty.log.stdout.match(/── [^\n]+─\n/gu)?.length;
  await tty.send('/thinking');
  expect(tty.log.stdout).toContain('Thinking: off\n');
  expect(tty.log.stdout.match(/── [^\n]+─\n/gu)).toHaveLength(headers!);
  await tty.send('//literal');
  expect(api.chats[1]?.message.parts[0]?.text).toBe('/literal');
  await tty.quit();
});

test('formatted chat uses the model event for its header, otherwise it uses the requested model', async () => {
  const api = await setup();
  api.options.events = api.textEvents.replace(/^data: .*"data-modelname".*\n\n/m, '');
  const tty = await api.open({ raw: false }, 41);
  await tty.send('first');
  expect(tty.log.stdout).toMatch(/^── gpt-6-1-sol ─+$/mu);
  api.options.events = 'data: ' + JSON.stringify({ type: 'data-modelname', data: 'Model\x1b[31m\nDisplay\tName' }) +
    '\n\n' + api.options.events;
  await tty.send('second');
  expect(tty.log.stdout).toMatch(/^── Model Display Name ─+$/mu);
  await tty.quit();
});

test('formatted chat keeps thinking hidden across tools and applies /reasoning to later answers and history', async () => {
  const api = await setup();
  const events = [
    { type: 'tool-input-available', toolCallId: 'tool1', toolName: 'web_search', input: {} },
    { type: 'tool-output-available', toolCallId: 'tool1', output: {} },
    { type: 'text-delta', id: 'p', delta: '<thi' },
    { type: 'tool-input-available', toolCallId: 'tool2', toolName: 'read_file', input: { path: 'sample.txt' } },
    { type: 'tool-output-available', toolCallId: 'tool2', output: {} },
    { type: 'text-delta', id: 'p', delta: 'nking>\nprivate line</thinking>**public answer**' },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n';
  api.options.events = events;
  api.messages[1]!.parts.push({ type: 'reasoning', text: 'fixture history reasoning' });
  const tty = await api.open({ raw: false, select: threadId });
  expect(tty.log.stdout).not.toContain('fixture history reasoning');
  const from = tty.log.all.length;
  await tty.send('hidden');
  const output = tty.log.all.slice(from);
  expect(output).not.toContain('private line');
  expect(output.indexOf('── ')).toBeLessThan(output.indexOf('· web_search'));
  expect(output.indexOf('· read_file sample.txt')).toBeLessThan(output.indexOf('public answer'));
  expect(tty.log.stdout).toContain('thinking hidden (use /thinking on to show it)');
  expect(tty.log.stdout).toContain('public answer\n');
  await tty.send('/reasoning on');
  await tty.send('shown');
  expect(tty.log.stdout).toContain('  private line\npublic answer\n');
  const beforeHistory = tty.log.stdout.length;
  await tty.send('/history 1');
  expect(tty.log.stdout.slice(beforeHistory)).toMatch(/^── /mu);
  expect(tty.log.stdout.slice(beforeHistory)).toContain('fixture history reasoning');
  const beforeSelect = tty.log.stdout.length;
  await tty.send('/select ' + threadId);
  expect(tty.log.stdout.slice(beforeSelect)).toContain('fixture history reasoning');
  await tty.send('/reasoning off');
  expect(tty.log.stdout).toContain('Thinking: off\n');
  await tty.quit();
  const reopened = await api.open({ raw: false, reasoning: true, select: threadId });
  expect(reopened.log.stdout).toContain('fixture history reasoning');
  await reopened.quit();
});

test.each([false, true])('line mode drops an incomplete reasoning word at the first answer text (raw=%s)', async raw => {
  const api = await setup();
  const redact = Http.prototype.redact;
  vi.spyOn(Http.prototype, 'redact').mockImplementation(function (this: Http, value) {
    this.hide('fixtureSECRET');
    return redact.call(this, value);
  });
  api.options.events = [{ type: 'reasoning-delta', id: 'think', delta: 'explanation fixtureSEC' },
    { type: 'text-delta', id: 'text', delta: 'answer line\n' },
    { type: 'reasoning-delta', id: 'think', delta: 'RET' }, { type: 'reasoning-end', id: 'think' }]
    .map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n';
  const tty = await api.open({ raw, reasoning: true });
  await tty.send('question');
  expect(tty.log.stdout).toContain('explanation');
  expect(tty.log.stdout).toContain('answer line');
  expect(tty.log.all).not.toContain('fixtureSEC');
  await tty.send('/thinking last');
  expect(tty.log.stdout).toContain('explanation [redacted]');
  await tty.quit();
});

test.each([false, true])('line reasoning buffers a late secret containing a space (raw=%s)', raw => {
  const { io, log } = terminal('› ');
  let secret = '';
  const render = new ChatRenderer(io, text => secret ? text.replaceAll(secret, '[redacted]') : text,
    false, !raw, 'basic', raw);
  render.beginAnswer('fixture-model', true, () => secret.includes(' '));
  try {
    render.event({ type: 'reasoning', id: 'reason', delta: 'ordinary phrase ' });
    secret = 'fixture SECRET';
    render.event({ type: 'reasoning', id: 'reason', delta: 'fixture ' });
    render.event({ type: 'text', delta: 'answer line\n' });
    render.event({ type: 'reasoning', id: 'reason', delta: 'SECRET' });
  } finally {
    render.endAnswer();
  }
  expect(log.stdout).toContain('ordinary phrase');
  expect(log.stdout).toContain('answer line');
  expect(log.stdout).not.toMatch(/\b(?:fixture(?!-model)|SECRET)\b/u);
});

test('line /cost rereads quota and Economy Mode for consecutive commands', async () => {
  const api = await setup();
  const tty = await api.open();
  await tty.send('/cost');
  expect(tty.log.stdout).toContain('Economy Mode: off');
  api.economy.enabled = true;
  api.economy.title = 'Fixture economy';
  const from = tty.log.stdout.length;
  await tty.send('/cost');
  expect(tty.log.stdout.slice(from)).toMatch(/This session:[^\n]+\ntoday /u);
  expect(tty.log.stdout.slice(from)).toContain('Economy Mode: on — Fixture economy');
  await tty.quit();
});

test('live chat draws a held table at text-end before a tool and later text', async () => {
  vi.stubEnv('NO_COLOR', undefined);
  vi.useFakeTimers();
  const { io, log } = terminal('▌ ');
  const render = new ChatRenderer(io, text => text, false, true, 'basic');
  const stream = new ChatStream(render.event);
  const event = (data: unknown) => Buffer.from('data: ' + JSON.stringify(data) + '\n\n');
  let held: { stdout: string; stderr: string } | undefined;
  async function* source() {
    yield event({ type: 'text-delta', id: 'one', delta: '| A |\n| -- |\n| first |' });
    held = { stdout: log.stdout, stderr: log.stderr };
    yield event({ type: 'text-end', id: 'one' });
    yield event({ type: 'tool-input-available', toolCallId: 'tool', toolName: 'read_file', input: { path: 'sample.txt' } });
    yield event({ type: 'tool-output-available', toolCallId: 'tool', output: {} });
    yield event({ type: 'text-delta', id: 'two', delta: 'After' });
    yield event({ type: 'text-end', id: 'two' });
    yield Buffer.from('data: [DONE]\n\n');
  }
  try {
    render.beginAnswer('model', false);
    await stream.consume(source());
    render.endAnswer();
    expect(held?.stdout).toBe('');
    expect(held?.stderr).toContain('drawing a table');
    expect(log.stdout).toContain('│ first │\n└───────┘\nAfter\n');
    expect(log.stderr).toContain('· read_file sample.txt');
    expect(log.all).toMatch(/└───────┘\n[\s\S]*· read_file sample\.txt[^\n]*\nAfter\n/u);
    expect(log.stderr.match(/drawing a table/g)).toHaveLength(1);
  } finally {
    render.stopSpinner();
  }
});

test('live chat shows drawing maths after earlier rows, draws the block at text-end and clears a released hold', async () => {
  vi.stubEnv('NO_COLOR', undefined);
  vi.useFakeTimers();
  const { io, log } = terminal('▌ ');
  const render = new ChatRenderer(io, text => text, false, true, 'basic');
  const stream = new ChatStream(render.event);
  const event = (data: unknown) => Buffer.from('data: ' + JSON.stringify(data) + '\n\n');
  const held: { stdout: string; stderr: string }[] = [];
  async function* source() {
    yield event({ type: 'text-delta', id: 'one', delta: 'Intro\n\\[\nx^2' });
    held.push({ stdout: log.stdout, stderr: log.stderr });
    yield event({ type: 'text-end', id: 'one' });
    yield event({ type: 'tool-input-available', toolCallId: 'tool', toolName: 'read_file', input: { path: 'sample.txt' } });
    yield event({ type: 'tool-output-available', toolCallId: 'tool', output: {} });
    yield event({ type: 'text-delta', id: 'two', delta: '$$\n' });
    held.push({ stdout: log.stdout, stderr: log.stderr });
    yield event({ type: 'text-delta', id: 'two', delta: '$$\nAfter' });
    held.push({ stdout: log.stdout, stderr: log.stderr });
    yield event({ type: 'text-end', id: 'two' });
    yield Buffer.from('data: [DONE]\n\n');
  }
  try {
    render.beginAnswer('model', false);
    await stream.consume(source());
    render.endAnswer();
    expect(held[0]?.stdout).toMatch(/Intro\n$/u);
    expect(held[0]?.stderr).toMatch(/drawing maths$/u);
    expect(log.all).toMatch(/ {2}x²\n[\s\S]*· read_file sample\.txt[^\n]*\n[\s\S]*After\n/u);
    expect(held[1]?.stderr).toMatch(/drawing maths$/u);
    expect(held[2]?.stderr.endsWith('\r\x1b[K')).toBe(true);
    expect(log.stderr.match(/drawing maths/g)).toHaveLength(2);
  } finally {
    render.stopSpinner();
  }
});

test('ending an answer stops a hold spinner even when the final flush emits no rows', () => {
  vi.stubEnv('NO_COLOR', undefined);
  vi.useFakeTimers();
  const { io, log } = terminal('▌ ');
  const render = new ChatRenderer(io, text => text, false, true, 'basic');
  try {
    for (const [delta, status] of [['Intro\n$$\n', 'drawing maths'], ['Intro\n| A |\n| - |\n', 'drawing a table']] as const) {
      render.beginAnswer('model', false);
      render.event({ type: 'text', delta });
      expect(log.stderr).toMatch(new RegExp(status + '$', 'u'));
      expect(vi.getTimerCount()).toBe(1);
      render.endAnswer();
      expect(log.stderr.endsWith('\r\x1b[K')).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    }
  } finally {
    render.stopSpinner();
  }
});

test('beginning a rendered answer restarts a cleared spinner and preserves a running spinner', () => {
  vi.stubEnv('NO_COLOR', undefined);
  vi.useFakeTimers();
  const { io, log } = terminal('▌ ');
  const render = new ChatRenderer(io, text => text, false, true, 'basic');
  try {
    render.startSpinner();
    render.note('Waiting for another kai request…');
    const afterNote = log.stderr.length;
    render.beginAnswer('model', false);
    render.event({ type: 'text', delta: 'First line' });
    expect(log.stdout).toBe('');
    expect(log.stderr.slice(afterNote)).toMatch(/^\r. thinking 0s$/u);
    render.event({ type: 'text-end' });
    expect(log.stderr.endsWith('\r\x1b[K')).toBe(true);
    expect(log.stdout).toContain('First line\n');
    render.endAnswer();

    render.startSpinner('existing status');
    const beforeAnswer = log.stderr;
    render.beginAnswer('model', false);
    expect(log.stderr).toBe(beforeAnswer);
    render.endAnswer();
  } finally {
    render.stopSpinner();
  }
});

test('formatted Ctrl-C releases the delivered pending line once before the stop note; resize stays gated through accounting', async () => {
  const api = await setup();
  const delivered = deferred<void>();
  const usage = deferred<void>();
  const allowUsage = deferred<void>();
  const push = StreamRenderer.prototype.push;
  vi.spyOn(StreamRenderer.prototype, 'push').mockImplementation(function (this: StreamRenderer, text: string) {
    const rows = push.call(this, text);
    if (text === 'pong') delivered.resolve();
    return rows;
  });
  api.options.hook = async (url, init) => {
    if (url.pathname === '/api/chat') return unfinishedAnswer(api.textEvents, init.signal!, { releaseWord: false });
    if (url.pathname === '/_serverFn/' + fns.messages) {
      usage.resolve();
      await allowUsage.promise;
    }
  };
  const tty = await api.open({ raw: false });
  try {
    const nextPrompt = tty.send('stop');
    await delivered.promise;
    expect(tty.log.stdout).not.toContain('pong');
    const beforeResize = tty.log.stdout;
    tty.io.stdout.columns = 16;
    tty.io.stdout.emit('resize');
    expect(tty.log.stdout).toBe(beforeResize);
    tty.io.stdin.write('\x03');
    await usage.promise;
    expect(tty.log.stdout).toContain('pong\n');
    const accounting = tty.log.stdout;
    tty.io.stdout.emit('resize');
    expect(tty.log.stdout).toBe(accounting);
    allowUsage.resolve();
    await nextPrompt;
    expect(tty.log.stdout.match(/pong/g)).toHaveLength(1);
    expect(tty.log.all.indexOf('pong\n')).toBeLessThan(tty.log.all.indexOf('(stopped'));
    expect(tty.log.stderr).toContain('\n(stopped');
    expect(tty.log.stdout).toMatch(/gpt-6-1-sol · mediu…\n/u);
    await tty.quit();
    expect(tty.io.stdout.listenerCount('resize')).toBe(0);
  } finally {
    allowUsage.resolve();
  }
});

test('the startup width fallback keeps the raw prompt for the whole session', async () => {
  const api = await setup();
  const tty = await api.open({ raw: false }, 20, '› ');
  tty.io.stdout.columns = 100;
  expect(tty.log.stdout).toContain('gpt-6-1-sol · medium · 17% › ');
  await tty.send('hi');
  expect(tty.log.stdout).toContain('pong\n');
  expect(tty.log.stdout).not.toContain('▌ ');
  await tty.quit();
});

test('new chat adopts the stream thread, announces its title once, and uses exact usage in the footer and cost', async () => {
  const api = await setup();
  const tty = await api.open();
  expect(tty.log.stdout.startsWith('kai chat · gpt-6-1-sol · effort medium · web off · today 16.8% left · week 100% left\n')).toBe(true);
  expect(tty.log.stdout).not.toContain(api.thread.title);
  await tty.send('first');
  await tty.send('second');
  expect(api.chats[0]).not.toHaveProperty('id');
  expect(api.chats[1]?.id).toBe(threadId);
  expect(tty.log.stderr.match(/Chat: File Writing Test/g)).toHaveLength(1);
  expect(tty.log.stderr).toMatch(/— Gemini 3.1 Flash Lite · \$0\.0021 \(≈0\.21% of today\) · 8085 tok · \d+\.\ds\n\n/);
  expect((await readHistory(api.storage.history)).map(row => [row.cmd, row.cost, row.ok])).toEqual([
    ['chat', null, true], ['chat', null, true],
  ]);
  const before = api.quotaCalls;
  await tty.send('/cost');
  expect(api.quotaCalls).toBe(before + 1);
  expect(tty.log.stdout).toContain('This session: 2 messages · $0.0043 (≈0.43% of a day) · today 16.8% left (was 16.8%) · week 100% left (was 100%)');
  await tty.quit();
  expect(tty.log.stderr).toContain('Session: 2 messages · $0.0043 · continue with: kai chat --select ' + threadId);
});

test('two turns with distinct assistant ids use their own exact USD in the footer', async () => {
  const api = await setup();
  const first = structuredClone(api.messages[1]!);
  const secondId = 'synthetic-second-assistant';
  api.messages.push({ ...first, id: secondId, messageId: secondId, createdAt: Date.now() + 60_000,
    metadata: { ...first.metadata, usdMicros: 8700 } });
  const tty = await api.open();
  await tty.send('first');
  expect(tty.log.stderr).toContain('· $0.0021 (≈0.21% of today)');
  expect(tty.log.stderr).not.toContain('$0.0087');
  api.options.events = api.textEvents.replace(api.messageId, secondId);
  await tty.send('second');
  expect(tty.log.stderr).toContain('· $0.0087 (≈0.87% of today)');
  const rows = await readHistory(api.storage.history);
  expect(rows.map(row => row.usage)).toMatchObject([{ usdMicros: 2134 }, { usdMicros: 8700 }]);
  await tty.quit();
  expect(tty.log.stderr).toContain('Session: 2 messages · $0.0108');
});

test('chat leaves usage unknown when only an unrelated newer assistant is saved', async () => {
  const api = await setup();
  const tty = await api.open();
  await tty.send('first');
  const unrelated = api.messages[1]!;
  unrelated.messageId = 'synthetic-unrelated-assistant';
  unrelated.createdAt = Date.now() + 60_000;
  api.options.events = api.textEvents.replace(api.messageId, 'synthetic-missing-assistant');
  await tty.send('second');
  expect(tty.log.stderr).toMatch(/— Gemini 3\.1 Flash Lite · cost unknown · \d+\.\ds/);
  expect((await readHistory(api.storage.history))[1]).toMatchObject({ usage: null });
  await tty.quit();
  expect(tty.log.stderr).toContain('Session: 2 messages · $0.0021 · 1 without exact cost');
});

test('select renders show history, maps the last model and feeds assistant tokens into preflight', async () => {
  const api = await setup();
  const preflight = vi.spyOn(request, 'preflight');
  const tty = await api.open({ select: threadId, history: 1, full: true });
  const history = renderHistory(api.thread, api.messages, { limit: 1, full: true }).join('\n');
  expect(tty.log.stdout).toContain(history + '\n\nkai chat · gemini-3.1-flash-lite');
  await tty.send('test');
  expect(preflight).toHaveBeenLastCalledWith(expect.objectContaining({ pre: expect.objectContaining({ textChars: 4, contextTokens: 8085, priorPromptTokens: 7995 }) }));
  expect(api.chats[0]).toMatchObject({ id: threadId, model: 'gemini-3.1-flash-lite' });
  await tty.quit();
});

test('chat --select shows a compacted chat ending in a system message and resumes from its last assistant', async () => {
  const api = await setup();
  const saved = (role: Message['role'], id: string, createdAt: number, text: string): Message => ({
    id, messageId: id, threadId, type: 'chat', role, parts: [{ type: 'text', text }], createdAt, updatedAt: createdAt + 100,
  });
  api.messages.splice(0, api.messages.length, saved('user', 'u1', 1_000, 'Earlier prompt'),
    saved('assistant', 'a1', 2_000, 'Earlier answer'), {
      ...saved('system', 's1', 6_000, 'Summary placeholder'), metadata: {
        compactionModelId: 'fixture-model', compactedThroughMessageId: 'a1', compactedThroughCreatedAt: 2_000.5,
        compactionSourceMessageIds: ['u1', 'a1'], compactionSourceMessageCount: 2,
      },
    }, saved('user', 'u2', 4_000, 'Recent prompt'), {
      ...saved('assistant', 'a2', 5_000, 'Recent answer'),
      metadata: { modelId: 'google/gemini-3.1-flash-lite', promptTokens: 4000, completionTokens: 20 },
    }, saved('system', 's2', 7_000, 'Trailing system placeholder'));
  const preflight = vi.spyOn(request, 'preflight');
  const tty = await api.open({ select: threadId, history: 3 });
  expect(tty.log.stdout).toContain(' · 4 messages · ');
  expect(tty.log.stdout).toContain('1 earlier message hidden');
  expect(tty.log.stdout).toContain('Earlier answer\n(summary of 2 earlier messages)\n');
  expect(tty.log.stdout).toContain('kai chat · gemini-3.1-flash-lite');
  expect(tty.log.stdout).toContain('Recent answer\n(site message)\n');
  expect(tty.log.stdout).not.toMatch(/Earlier prompt|Summary placeholder|Trailing system placeholder/);
  await tty.send('test');
  expect(preflight).toHaveBeenLastCalledWith(expect.objectContaining({ pre: expect.objectContaining({ textChars: 4, contextTokens: 4020, priorPromptTokens: 4000 }) }));
  await tty.quit();
});

test('chat /history counts conversational messages and keeps summaries inside the selected window', async () => {
  const api = await setup();
  const saved = (role: Message['role'], id: string, createdAt: number, text: string): Message => ({
    id, messageId: id, threadId, type: 'chat', role, parts: [{ type: 'text', text }], createdAt, updatedAt: createdAt + 100,
  });
  api.messages.splice(0, api.messages.length, saved('user', 'u1', 1_000, 'Prompt one'),
    saved('assistant', 'a1', 2_000, 'Answer one'), {
      ...saved('system', 's1', 6_000, 'Placeholder summary text'), metadata: {
        compactionModelId: 'fixture-model', compactedThroughMessageId: 'a1', compactedThroughCreatedAt: 2_000.5,
        compactionSourceMessageIds: ['u1', 'a1'],
      },
    }, saved('user', 'u2', 4_000, 'Prompt two'), saved('assistant', 'a2', 5_000, 'Answer two'));
  const tty = await api.open({ select: threadId, history: 1 });
  let from = tty.log.stdout.length;
  await tty.send('/history 2');
  expect(tty.log.stdout.slice(from)).toContain('2 earlier messages hidden');
  expect(tty.log.stdout.slice(from)).not.toContain('(summary of');
  from = tty.log.stdout.length;
  await tty.send('/history 3');
  const history = tty.log.stdout.slice(from);
  expect(history).toContain(' · 4 messages · ');
  expect(history).toContain('1 earlier message hidden');
  expect(history).toContain('Answer one\n(summary of 2 earlier messages)\n');
  expect(history).toContain('Answer two');
  expect(history).not.toMatch(/Prompt one|Placeholder summary text/);
  await tty.quit();
});

test('chat records one matched turn and redacts saved assistant IDs', async () => {
  const api = await setup();
  const secret = 'synthetic-turn-secret';
  vi.stubEnv('KAI_PASSWORD', secret);
  const assistant = api.messages[1]!;
  assistant.messageId = 'answer-' + secret;
  assistant.metadata = { ...assistant.metadata, modelId: 'model-' + secret,
    rawUsage: { aiSdk: { inputTokenDetails: { noCacheTokens: 99, cacheReadTokens: 7896 } } } };
  api.options.events = api.textEvents.replace(api.messageId, assistant.messageId);
  const tty = await api.open();
  await tty.send('test');
  const [row] = await readHistory(api.storage.history);
  expect(row?.sends).toBe(1);
  expect(row?.turns).toEqual([{
    chars: 4, matched: true, messageId: 'answer-[redacted]', modelId: 'model-[redacted]', usdMicros: 2134,
    promptTokens: 7995, completionTokens: 90, reasoningTokens: 0, noCacheTokens: 99, cacheReadTokens: 7896,
    secondsSincePreviousAnswer: null,
  }]);
  expect(await readFile(api.storage.history, 'utf8')).not.toContain(secret);
  await tty.quit();
});

test('a later chat usage lookup leaves the recorded turn as it was at write time', async () => {
  const api = await setup();
  let messageReads = 0;
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/chat') return unfinishedAnswer(api.textEvents, init.signal!);
    if (url.pathname === '/_serverFn/' + fns.messages) return serverFn(++messageReads === 1 ? [] : api.messages);
  };
  const tty = await api.open();
  await stopAnswer(tty);
  const history = await readFile(api.storage.history, 'utf8');
  expect(JSON.parse(history)).toMatchObject({ sends: 1, turns: [{ matched: false }], usage: null });
  await tty.send('/cost');
  expect(tty.log.stdout).toContain('This session: 1 message · $0.0021');
  expect(messageReads).toBe(2);
  expect(await readFile(api.storage.history, 'utf8')).toBe(history);
  await tty.quit();
});

test('select falls back for an unavailable model and honors starting flag and profile precedence', async () => {
  const api = await setup();
  api.messages[1]!.metadata!.modelId = 'provider/removed-model';
  const unavailable = await api.open({ select: threadId, all: true });
  expect(unavailable.log.stderr).toContain("(this chat last used provider/removed-model; that model isn't available now, using gpt-6-1-sol)");
  expect(unavailable.log.stdout).toContain('kai chat · gpt-6-1-sol');
  await unavailable.quit();
  const profile = await api.open({ select: threadId, profile: 'cheap', web: true });
  expect(profile.log.stdout).toContain('kai chat · gpt-6-luna · effort low · web on');
  await profile.quit();
  const flag = await api.open({ select: threadId, profile: 'cheap', model: 'FABLE', effort: 'high' });
  expect(flag.log.stdout).toContain('kai chat · claude-fable-5-2 · effort high · web off');
  await flag.quit();
});

test('invalid select references fail before fetch and unknown models fail before opening the terminal', async () => {
  const api = await setup();
  const signal = new AbortController().signal;
  const invalid = terminal();
  expect(await chatCommand({ timeout: 30, select: 'junk', ui: 'line' }, signal, invalid.io)).toBe(1);
  expect(api.fetcher).not.toHaveBeenCalled();
  expect(invalid.log.stderr).toContain('kai: Not a chat id or list number: junk');
  const unknown = terminal();
  expect(await chatCommand({ timeout: 30, model: 'unknown', ui: 'line' }, signal, unknown.io)).toBe(1);
  expect(unknown.log.stderr).toContain('kai: Unknown model. Valid ids: ');
  expect(unknown.io.stdin.setRawMode).not.toHaveBeenCalled();
  expect(unknown.log.stdout).not.toContain('kai chat ·');
});

test('unsafe and redacted server model ids stay out of readline completion, lists and errors', async () => {
  const api = await setup();
  const escapeId = 'gpt-x\x1b[31m';
  const secretId = 'gpt-x-synthetic-secret';
  vi.stubEnv('TERM', 'xterm');
  vi.stubEnv('KAI_PASSWORD', secretId);
  api.estimates[escapeId] = { ...api.estimates['gpt-6-1-sol'] };
  api.estimates[secretId] = { ...api.estimates['gpt-6-1-sol'] };
  const tty = await api.open();
  tty.io.stdin.write('/model gpt-x');
  tty.io.stdin.write('\t');
  await tty.send('');
  expect(tty.log.stderr).toContain('No model matches "gpt-x".');
  await tty.send('/model');
  const beforeCompletion = tty.log.stdout.length;
  tty.io.stdin.write('/model gpt-6-lun');
  tty.io.stdin.write('\t');
  expect(tty.log.stdout.slice(beforeCompletion)).toContain('/model gpt-6-luna');
  await tty.send('');
  await tty.quit();
  const unknown = terminal();
  expect(await chatCommand({ timeout: 30, model: 'gpt-x', ui: 'line' }, tty.controller.signal, unknown.io)).toBe(1);
  expect(unknown.log.stderr).toContain('Unknown model. Valid ids:');
  for (const output of [tty.log.all, unknown.log.all]) {
    expect(output).not.toContain(escapeId);
    expect(output).not.toContain('[31m');
    expect(output).not.toContain(secretId);
    expect(output).not.toContain('[redacted]');
  }
});

test('slash settings stay local, list commands cache a generation, /select resolves it and /new resets context', async () => {
  const api = await setup();
  api.economy.enabled = true;
  api.economy.allowedModelIds.push('gpt-6-1-sol', 'gemini-3.1-flash-lite');
  const tty = await api.open();
  await tty.send('/help');
  const help = tty.log.stdout.slice(tty.log.stdout.indexOf('/help     Show commands and keys.')).split('\n');
  expect(help[0]).toBe('/help     Show commands and keys.');
  expect(help[3]).toBe("/thinking Show or hide the model's thinking, or show its last reasoning.");
  expect(help[8]).toBe('/history  Show the last 10 messages, or specify a count.');
  expect(help[12]).toBe('/clear    Clear the screen. The chat itself is kept.');
  expect(help[6]).toMatch(/^\/copy +\S/);
  expect(help[7]).toMatch(/^\/retry +\S/);
  expect(help[14]).toBe('/quit     Exit the session.');
  expect(help.join('\n')).not.toMatch(/^\/(reasoning|quota)\b/m);
  expect(help.slice(0, 15).map(line => line.search(/\s\S/) + 1)).toEqual(Array(15).fill(10));
  expect(help.slice(15, 17)).toEqual([
    'Enter sends · \\ at line end continues · Ctrl-C stops an answer or clears the line · Ctrl-D or /exit quits',
    'Use // for a literal slash.',
  ]);
  await tty.send('/history');
  expect(tty.log.stdout).toContain('Nothing to show yet; this chat has no messages.');
  await tty.send('/model');
  expect(tty.log.stdout).toMatch(/\* gpt-6-1-sol +2/);
  expect(tty.log.stdout).toMatch(/claude-opus-5-5 +8.4 \(economy blocked\)/);
  await tty.send('/model opus');
  expect(tty.log.stderr).toContain('"opus" matches several models: claude-opus-5, claude-opus-5-5.');
  await tty.send('/model nowhere');
  expect(tty.log.stderr).toContain('No model matches "nowhere". Type /model to list them.');
  await tty.send('/model claude-opus-5-5');
  expect(tty.log.stderr).toContain('Economy Mode may swap claude-opus-5-5 to gemini-3.8-flash.');
  await tty.send('/MoDeL 3.8');
  expect(tty.log.stdout).toContain('Model: gemini-3.8-flash (≈0.5% of the week per 100k tokens)');
  await tty.send('/model gpt-6-1-sol');
  expect(tty.log.stdout).toContain('Model: gpt-6-1-sol (≈2% of the week per 100k tokens)');
  await tty.send('/effort high');
  await tty.send('/web');
  await tty.send('/web off');
  await tty.send('/web on');
  expect(tty.log.stdout).toContain('Effort: high');
  expect(tty.log.stdout).toContain('Web search: off');
  expect(tty.log.stdout).toContain('Web search: on');
  await tty.send('/quota');
  expect(tty.log.stderr).toContain('Unknown command /quota. Did you mean /cost?');
  await tty.send('/reasoning last');
  expect(tty.log.stderr).toContain('Usage: /reasoning [on|off]');
  const costStart = tty.log.stdout.length;
  await tty.send('/cost');
  expect(tty.log.stdout.slice(costStart)).toMatch(/This session: [^\n]+\ntoday    \[.*\] 16.828% remaining/);
  expect(tty.log.stdout).toMatch(/today    \[.*\] 16.828% remaining/);
  expect(tty.log.stdout).toContain('Economy Mode: on');
  await tty.send('/unknown');
  await tty.send('/effort absurd');
  expect(tty.log.stderr).toContain('kai: Unknown command /unknown. Type /help.');
  expect(tty.log.stderr).toContain('kai: Usage: /effort [low|medium|high]');
  await tty.send('/list');
  const list = await readListCache(api.storage.listCache);
  expect(list?.items[0]?.id).toBe(threadId);
  expect(list?.generation).toBeTruthy();
  expect(tty.log.stderr).toContain('More: kai list --more');
  await tty.send('/list --more');
  expect((await readListCache(api.storage.listCache))?.generation).toBe(list?.generation);
  await tty.send('/select 1');
  expect(tty.log.stdout).toContain('── Gemini 3.1 Flash Lite');
  expect(tty.log.stderr).toContain('(this chat last used gemini-3.1-flash-lite; still using gpt-6-1-sol, /model to switch)');
  await tty.send('/history 1');
  expect(tty.log.stdout).toContain('1 earlier message hidden');
  await tty.send('//literal');
  expect(api.chats[0]).toMatchObject({ id: threadId, model: 'gpt-6-1-sol', reasoningEffort: 'high',
    enabledTools: ['web_search'], message: { parts: [{ text: '/literal' }] } });
  await tty.send('/new');
  await tty.send('next');
  expect(tty.log.stdout).toContain('New chat.');
  expect(api.chats[1]).not.toHaveProperty('id');
  await tty.send('/list --search two  words');
  expect(api.searches).toEqual(['two  words']);
  const search = await readListCache(api.storage.listCache);
  expect(search).toMatchObject({ mode: 'search', query: 'two  words' });
  expect(search?.generation).not.toBe(list?.generation);
  await expect(readFile(api.storage.configFile)).rejects.toMatchObject({ code: 'ENOENT' });
  await tty.quit('/quit');
});

test('a budget rejection reports the error and a smaller next message works', async () => {
  const api = await setup();
  await trainChatPrice(api.storage.history, 2, 0);
  const tty = await api.open({ maxCost: 1 });
  await tty.send('x'.repeat(16_000));
  expect(tty.log.stderr).toContain('kai: Estimated cost 1.3% of a day exceeds the 1.0% limit.');
  expect(api.chats).toHaveLength(0);
  await tty.send('x');
  expect(api.chats).toHaveLength(1);
  expect(await readHistory(api.storage.history)).toHaveLength(4);
  await tty.quit();
});

async function trainChatPrice(history: string, dollarsPerMillion: number, output: number) {
  const row = { cmd: 'chat', model: 'gpt-6-1-sol', sends: 1, turns: [{
    matched: true, promptTokens: 100, noCacheTokens: 100, cacheReadTokens: 0,
    completionTokens: output, usdMicros: (100 + 5 * output) * dollarsPerMillion,
  }] };
  await writeFile(history, (JSON.stringify(row) + '\n').repeat(3));
}

test('confirmation is per message, with no send or history on no and force skipping the question', async () => {
  const api = await setup();
  await trainChatPrice(api.storage.history, 10, 1000);
  const tty = await api.open();
  const question = 'This message is estimated at ≈$0.0750 (7.5% of a day, up to $0.1788) (chat context ≈0k tokens). Send? [y/N] ';
  await tty.send('x', question);
  await tty.send('n');
  expect(tty.log.stdout).toContain('Not sent.');
  expect(api.chats).toHaveLength(0);
  expect(await readHistory(api.storage.history)).toHaveLength(3);
  await tty.send('x', question);
  await tty.send('YES');
  expect(api.chats).toHaveLength(1);
  await tty.quit();
  const forced = await api.open({ force: true, maxCost: 0 });
  await forced.send('x');
  expect(api.chats).toHaveLength(2);
  expect(forced.log.stdout).not.toContain('Send? [y/N]');
  await forced.quit();
});

test.each([false, true])('chat.confirmCost controls the daily-only question (on: %s)', async confirm => {
  const api = await setup();
  Object.assign(api.quota.daily, { usedPercent: 0, remainingPercent: 100, status: 'available' });
  Object.assign(api.quota.weekly, { usedPercent: 0, remainingPercent: 100, status: 'available' });
  Object.assign(api.quota.combined, { usedPercent: 0, remainingPercent: 100, status: 'available' });
  await trainChatPrice(api.storage.history, 10, 1000);
  if (!confirm) await writeFile(api.storage.configFile, '{"chat":{"confirmCost":false}}');
  const tty = await api.open();
  if (confirm) {
    await tty.send('x', 'This message is estimated at ≈$0.0750 (7.5% of a day, up to $0.1788) (chat context ≈0k tokens). Send? [y/N] ');
    expect(api.chats).toHaveLength(0);
    await tty.send('yes');
  } else {
    await tty.send('x');
    expect(tty.log.all).not.toContain('Send? [y/N]');
  }
  expect(api.chats).toHaveLength(1);
  expect(tty.log.stderr).not.toContain('weekly reserve');
  await tty.quit();
});

test.each([
  [false, 'The sign-in changed while this message was being prepared. Send the message again.'],
  [true, 'The sign-in changed after upload. Send the message again.'],
] as const)('chat explains a sign-in change before sending (attached: %s)', async (attached, message) => {
  const api = await setup();
  const tty = await api.open({ force: true });
  if (attached) {
    await writeFile(join(api.storage.data, 'synthetic.txt'), 'Synthetic attachment');
    await tty.send('/attach synthetic.txt');
  }
  const signedInAgain = vi.fn(async () => {
    const session = JSON.parse(await readFile(api.storage.session, 'utf8'));
    await writeFile(api.storage.session, JSON.stringify({ ...session, epoch: 'replacement-sign-in' }));
  });
  api.options.events = chatSse({ type: 'finish', finishReason: 'stop' }, '[DONE]');
  api.options.hook = async url => {
    if (!attached && url.pathname === '/_serverFn/' + fns.quota) await signedInAgain();
    if (attached && url.pathname === '/api/files/upload') {
      await signedInAgain();
      return Response.json({ key: 'synthetic-upload' });
    }
  };
  await tty.send('test message');
  expect(signedInAgain).toHaveBeenCalledOnce();
  expect(api.chats).toHaveLength(0);
  expect(tty.log.stderr).toContain('kai: ' + message + '\n');
  await tty.quit();
});

test('request lock covers the send only and the wait notice appears once when a turn is cancelled', async () => {
  const api = await setup();
  const tty = await api.open({ lockWait: 600 });
  const release = await takeLock(api.storage.lock, 0, tty.controller.signal, () => {});
  try {
    const notice = 'Waiting for another kai request… (Ctrl-C to cancel)';
    await tty.send('cancel me', notice);
    const at = tty.log.all.length;
    tty.io.stdin.write('\x03');
    await tty.waitFor('› ', at);
    expect(tty.log.stderr.split(notice)).toHaveLength(2);
    expect(tty.log.stderr).toContain('(cancelled; not sent)');
    expect(api.chats).toHaveLength(0);
    expect(await readHistory(api.storage.history)).toEqual([]);
  } finally {
    await release();
  }
  const check = vi.fn();
  api.options.hook = async url => {
    if (url.pathname === '/api/chat' || url.pathname === '/_serverFn/' + fns.messages) {
      check(url.pathname, await lockfile.check(api.storage.lock));
    }
    return undefined;
  };
  await tty.send('sent');
  expect(check.mock.calls).toEqual([['/api/chat', true], ['/_serverFn/' + fns.messages, false]]);
  expect(await lockfile.check(api.storage.lock)).toBe(false);
  await tty.quit();
});

test('discards input during exact usage accounting and accepts the next message after the prompt', async () => {
  const api = await setup();
  const reading = deferred<void>();
  const usage = deferred<Response>();
  api.options.hook = url => {
    if (url.pathname !== '/_serverFn/' + fns.messages) return;
    reading.resolve();
    return usage.promise;
  };
  const tty = await api.open();
  const nextPrompt = tty.send('first');
  await reading.promise;
  try {
    tty.io.stdin.write('discard during accounting\r');
    tty.io.stdin.write('\x03');
    expect(tty.log.stdout).not.toContain('discard during accounting');
    expect(tty.log.stderr).not.toContain('press Ctrl-C again');
    expect(api.chats).toHaveLength(1);
  } finally {
    api.options.hook = undefined;
    usage.resolve(serverFn(api.messages));
  }
  await nextPrompt;
  await tty.send('second');
  expect(api.chats.map(chat => chat.message.parts[0]?.text)).toEqual(['first', 'second']);
  expect((await readHistory(api.storage.history))[0]).toMatchObject({ ok: true, usage: { usdMicros: 2134 } });
  await tty.quit();
});

test('chat reads a late charge into the footer and saved turn', async () => {
  const api = await setup();
  let reads = 0;
  vi.mocked(delay).mockResolvedValueOnce(undefined);
  api.options.hook = url => {
    if (url.pathname !== '/_serverFn/' + fns.messages) return;
    return serverFn(++reads === 1 ? api.messages.map(message => ({ ...message, metadata: undefined })) : api.messages);
  };
  const tty = await api.open();
  await tty.send('fake question');
  expect(reads).toBe(2);
  expect(tty.log.stderr).toContain('$0.0021');
  expect(await readHistory(api.storage.history)).toMatchObject([{ usage: { usd: 0.002134 },
    turns: [{ usdMicros: 2134 }] }]);
  await tty.quit();
});

test('line mode resolves an unstopped turn’s late price on /cost', async () => {
  const api = await setup();
  api.options.silenceUsage = true;
  const tty = await api.open();
  await tty.send('fake question');
  expect((await readHistory(api.storage.history))[0]).toMatchObject({ ok: true, usage: null });
  expect(api.chats).toHaveLength(1);
  api.options.silenceUsage = false;
  const beforeCost = tty.log.all.length;
  await tty.send('/cost');
  const cost = tty.log.all.slice(beforeCost);
  expect(cost).toContain('This session: 1 message · $0.0021');
  expect(cost).not.toContain('without exact cost');
  await tty.quit();
  expect(tty.log.all).toContain('Session: 1 message · $0.0021 · continue with:');
});

test('line confirmation redacts the question and its suffix together before readline writes it', async () => {
  const tty = terminal();
  const redact = (text: string) => text.replaceAll('fixture? [y/N]', '[redacted]');
  const ui = new LineUI(new ChatRenderer(tty.io, redact));
  ui.input = new ChatInput(tty.io, {
    prompt: () => '› ', dim: text => text, completer: text => [[], text], submit: vi.fn(), close: vi.fn(),
  });
  ui.input.start();
  try {
    const answer = ui.confirm('Send fixture?', new AbortController().signal);
    expect(tty.log.stdout).toContain('Send [redacted] ');
    expect(tty.log.stdout).not.toContain('fixture? [y/N]');
    tty.io.stdin.write('n\r');
    expect(await answer).toBe(false);
  } finally {
    ui.input.close();
  }
});

test('Ctrl-C cuts short a pending chat reread without stopping the answer or discarding the first snapshot', async () => {
  const api = await setup();
  const rereading = deferred<void>();
  const response = deferred<Response>();
  let reads = 0;
  vi.mocked(delay).mockResolvedValueOnce(undefined);
  api.options.hook = url => {
    if (url.pathname !== '/_serverFn/' + fns.messages) return;
    if (++reads === 1) return serverFn(api.messages.map(message => ({ ...message, metadata: { promptTokens: 55 } })));
    rereading.resolve();
    return response.promise;
  };
  const tty = await api.open();
  const ready = tty.send('fake question');
  try {
    await Promise.race([rereading.promise, ready.then(() => { throw new Error('Chat never started a reread.'); })]);
    tty.io.stdin.write('\x03');
    await ready;
    expect(reads).toBe(2);
    expect(tty.log.all).not.toContain('(stopped');
    expect(await readHistory(api.storage.history)).toMatchObject([{ ok: true, usage: { usd: null, promptTokens: 55 },
      turns: [{ matched: true, promptTokens: 55 }] }]);
  } finally {
    response.resolve(serverFn(api.messages));
    api.options.hook = undefined;
  }
  await tty.quit();
});

test('raw chat flushes a held word before the stop note and starts the next answer empty', async () => {
  const api = await setup();
  const held = deferred<void>();
  let reads = 0;
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/chat' && api.chats.length === 1) {
      return unfinishedAnswer(api.textEvents, init.signal!, { releaseWord: false, onConsumed: held.resolve });
    }
    if (url.pathname === '/_serverFn/' + fns.messages) {
      reads++;
      return serverFn(reads === 1 ? [] : api.messages);
    }
  };
  const tty = await api.open();
  const ready = tty.send('fake question');
  await held.promise;
  const before = tty.log.stdout;
  tty.io.stdin.write('\x03');
  await ready;
  expect(before).not.toContain('pong');
  expect(reads).toBe(1);
  expect(tty.log.all).toContain('(stopped');
  expect(tty.log.stdout.match(/pong\n/g)).toHaveLength(1);
  expect(tty.log.all.indexOf('pong\n')).toBeLessThan(tty.log.all.indexOf('(stopped'));
  await tty.send('next question');
  expect(tty.log.stdout.match(/pong\n/g)).toHaveLength(2);
  expect(tty.log.stdout).not.toContain('pongpong');
  await tty.quit();
});

test('Ctrl-D during accounting waits for the message count, cost and continuation id', async () => {
  const api = await setup();
  const reading = deferred<void>();
  const usage = deferred<Response>();
  api.options.hook = url => {
    if (url.pathname !== '/_serverFn/' + fns.messages) return;
    reading.resolve();
    return usage.promise;
  };
  const tty = await api.open();
  tty.io.stdin.write('first\r');
  await reading.promise;
  try {
    tty.io.stdin.write('\x04');
    expect(tty.log.stderr).not.toContain('Session:');
  } finally {
    usage.resolve(serverFn(api.messages));
  }
  expect(await tty.exit).toBe(0);
  expect(tty.log.stderr).toContain('Session: 1 message · $0.0021 · continue with: kai chat --select ' + threadId);
});

test('global abort exits 130 after at most two seconds of held accounting', async () => {
  const api = await setup();
  const reading = deferred<void>();
  const usage = deferred<Response>();
  api.options.hook = url => {
    if (url.pathname !== '/_serverFn/' + fns.messages) return;
    reading.resolve();
    return usage.promise;
  };
  const tty = await api.open();
  tty.io.stdin.write('first\r');
  await reading.promise;
  const waiting = deferred<void>();
  const timer = deferred<void>();
  vi.mocked(delay).mockImplementationOnce(ms => {
    expect(ms).toBe(2000);
    waiting.resolve();
    return timer.promise;
  });
  try {
    tty.controller.abort();
    await waiting.promise;
    expect(tty.io.stdin.setRawMode).toHaveBeenLastCalledWith(false);
    timer.resolve();
    expect(await tty.exit).toBe(130);
    expect(tty.log.stderr).not.toContain('Session:');
  } finally {
    timer.resolve();
    usage.resolve(serverFn(api.messages));
  }
  await expect.poll(() => readHistory(api.storage.history), { interval: 10 }).toHaveLength(1);
});

test('Ctrl-C cancels preflight by the next tick even when quota remains pending', async () => {
  const api = await setup();
  const tty = await api.open();
  const reading = deferred<void>();
  const quota = deferred<Response>();
  api.options.hook = url => {
    if (url.pathname !== '/_serverFn/' + fns.quota) return;
    reading.resolve();
    return quota.promise;
  };
  tty.io.stdin.write('cancel before send\r');
  await reading.promise;
  try {
    const before = tty.log.all.length;
    tty.io.stdin.write('\x03');
    await new Promise<void>(done => setImmediate(done));
    expect(tty.log.all.slice(before)).toContain('(cancelled; not sent)');
    expect(tty.log.all.slice(before)).toContain('› ');
    expect(api.chats).toEqual([]);
    expect(await readHistory(api.storage.history)).toEqual([]);
  } finally {
    quota.resolve(serverFn(api.quota));
  }
  await tty.quit();
});

test('a cancelled chat POST holds the request lock until its 401 recovery finishes', async () => {
  const api = await setup();
  const keycloak = await fixture('keycloak-login-excerpt.html');
  vi.stubEnv('KAI_USERNAME', 'synthetic-user');
  vi.stubEnv('KAI_PASSWORD', 'synthetic-auth-password');
  const signingIn = deferred<void>();
  const recovery = deferred<Response>();
  let passwordPosts = 0;
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/chat') return new Response(null, { status: 401 });
    if (url.pathname === '/api/auth/sign-in/sso') return Response.json({ url: SSO + '/realms/kmitl/auth-fixture' });
    if (url.pathname === '/realms/kmitl/auth-fixture') return new Response(keycloak);
    if (url.pathname === '/realms/kmitl/login-actions/authenticate') {
      expect(init.method).toBe('POST');
      passwordPosts++;
      signingIn.resolve();
      return recovery.promise;
    }
    if (url.pathname === '/api/auth/sso/callback/kmitl') return new Response(null, {
      headers: { 'set-cookie': 'session=synthetic-refreshed-session; Secure; Path=/' },
    });
    if (url.pathname === '/api/auth/get-session') return Response.json({ user: { id: 'synthetic-user' } });
    if (url.pathname === '/api/auth/token') return Response.json({ token: token() });
  };
  const tty = await api.open();
  const nextPrompt = tty.send('stop while recovering');
  await signingIn.promise;
  try {
    const before = tty.log.all.length;
    tty.io.stdin.write('\x03');
    await new Promise<void>(done => setImmediate(done));
    expect(await lockfile.check(api.storage.lock)).toBe(true);
    expect(tty.log.all.slice(before)).not.toContain('› ');
  } finally {
    recovery.resolve(new Response(null, { status: 302, headers: { location: SITE + '/api/auth/sso/callback/kmitl' } }));
  }
  await nextPrompt;
  expect(await lockfile.check(api.storage.lock)).toBe(false);
  expect(tty.log.stderr).toContain('(stopped — the site may still finish and bill this answer)');
  expect(api.chats).toHaveLength(1);
  expect(passwordPosts).toBe(1);
  await tty.quit();
});

test('Ctrl-C stops only the stream, saves metadata, polls live state before the next send and supports EOF', async () => {
  const api = await setup();
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/chat' && api.chats.length === 1) return unfinishedAnswer(api.textEvents, init.signal!);
  };
  const tty = await api.open();
  await tty.send('stop me', 'pong');
  tty.io.stdin.write('throw this away');
  const from = tty.log.all.length;
  tty.io.stdin.write('\x03');
  await tty.waitFor('› ', from);
  expect(tty.log.stderr).toContain('(stopped — the site may still finish and bill this answer)');
  expect(tty.log.stdout).not.toContain('throw this away');
  expect((await readHistory(api.storage.history))[0]).toMatchObject({
    cmd: 'chat', threadId, ok: false, errorCode: 'INTERRUPTED', usage: { usdMicros: 2134 },
  });

  api.options.livePolls = 1;
  let continuePoll!: () => void;
  vi.mocked(delay).mockImplementationOnce(ms => new Promise<void>(done => {
    expect(ms).toBe(2000);
    continuePoll = done;
  }));
  const calls = api.threadCalls.length;
  const next = tty.send('next');
  await tty.waitFor('The site is still finishing the previous answer; waiting… (Ctrl-C to cancel)');
  expect(api.chats).toHaveLength(1);
  continuePoll();
  await next;
  expect(api.threadCalls.slice(calls)).toEqual([threadId, threadId]);
  expect(api.chats[1]?.id).toBe(threadId);
  await tty.quit('\x04');
  expect(tty.log.stderr).toContain(' · continue with: kai chat --select ' + threadId);
});

test.each(['/cost', '/exit'])('%s retries a stopped answer once its exact charge is saved', async command => {
  const api = await setup();
  const saved = api.messages[1]!;
  saved.metadata!.usdMicros = 100;
  let messageReads = 0;
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/chat') return unfinishedAnswer(api.textEvents, init.signal!);
    if (url.pathname === '/_serverFn/' + fns.messages) return serverFn(++messageReads === 1 ? [] : [saved]);
  };
  const tty = await api.open();
  await stopAnswer(tty);
  expect(messageReads).toBe(1);
  expect((await readHistory(api.storage.history))[0]).toMatchObject({ usage: null, errorCode: 'INTERRUPTED' });
  if (command === '/cost') {
    await tty.send(command);
    expect(tty.log.stdout).toContain('This session: 1 message · $0.0001 (≈0.01% of a day) · today 16.8% left (was 16.8%) · week 100% left (was 100%)\n');
  }
  await tty.quit();
  expect(tty.log.stderr).toContain('Session: 1 message · $0.0001 · continue with: kai chat --select ' + threadId);
  expect(messageReads).toBe(2);
});

test('a stopped answer stays unknown when retries only find an unrelated assistant', async () => {
  const api = await setup();
  const unrelated = { ...api.messages[1]!, messageId: 'synthetic-unrelated-assistant', createdAt: Date.now() + 60_000 };
  let messageReads = 0;
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/chat') return unfinishedAnswer(api.textEvents, init.signal!);
    if (url.pathname === '/_serverFn/' + fns.messages) return serverFn(++messageReads === 1 ? [] : [unrelated]);
  };
  const tty = await api.open();
  await stopAnswer(tty);
  await tty.send('/cost');
  expect(tty.log.stdout).toContain('This session: 1 message · $0.0000 (≈0% of a day) · today 16.8% left (was 16.8%) · week 100% left (was 100%) · 1 without exact cost\n');
  await tty.quit();
  expect(tty.log.stderr).toContain('Session: 1 message · $0.0000 · 1 without exact cost');
  expect(messageReads).toBe(3);
});

test('exit abandons a stalled stopped-answer lookup after five seconds', async () => {
  const api = await setup();
  const reading = deferred<void>();
  const response = deferred<Response>();
  let messageReads = 0;
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/chat') return unfinishedAnswer(api.textEvents, init.signal!);
    if (url.pathname !== '/_serverFn/' + fns.messages) return;
    if (++messageReads === 1) return serverFn([]);
    reading.resolve();
    return response.promise;
  };
  const tty = await api.open();
  await stopAnswer(tty);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    if (ms !== 5000) return timeout(ms);
    // Node's native AbortSignal timer is outside Vitest's fake timer clock.
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return deadline.signal;
  });
  const from = tty.log.stderr.length;
  const exiting = tty.quit();
  try {
    await reading.promise;
    await vi.advanceTimersByTimeAsync(4999);
    expect(tty.log.stderr).not.toContain('Session:');
    await vi.advanceTimersByTimeAsync(1);
    await exiting;
    expect(tty.log.stderr.slice(from)).toBe('Session: 1 message · $0.0000 · 1 without exact cost · continue with: kai chat --select ' + threadId + '\n');
  } finally {
    response.resolve(serverFn(api.messages));
  }
});

test('the next turn reuses its message lookup to recover a stopped charge in the same thread', async () => {
  const api = await setup();
  const saved = api.messages[1]!;
  const nextId = 'synthetic-next-assistant';
  const next = { ...structuredClone(saved), id: nextId, messageId: nextId, createdAt: saved.createdAt + 1 };
  saved.metadata = { ...saved.metadata, usdMicros: 100_000 };
  let messageReads = 0;
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/chat' && api.chats.length === 1) return unfinishedAnswer(api.textEvents, init.signal!);
    if (url.pathname === '/_serverFn/' + fns.messages) return serverFn(++messageReads === 1 ? [] : [saved, next]);
  };
  const tty = await api.open();
  await stopAnswer(tty);
  api.options.events = api.textEvents.replace(api.messageId, nextId);
  await tty.send('next');
  // The recovered older charge is already in the quota read by this turn, so it isn't subtracted again.
  expect(tty.log.stdout).toContain('gpt-6-1-sol · medium · 17% › ');
  expect(tty.log.stdout).not.toContain('gpt-6-1-sol · medium · 7% › ');
  expect(messageReads).toBe(2);
  await tty.quit();
  expect(tty.log.stderr).toContain('Session: 2 messages · $0.1021 · continue with: kai chat --select ' + threadId);
  expect(messageReads).toBe(2);
});

test('the live poll deadline covers endpoint discovery before the thread request', async () => {
  const api = await setup();
  const sending = deferred<void>();
  api.options.hook = (url, init) => {
    if (url.pathname !== '/api/chat') return;
    const body = new ReadableStream({
      start(controller) {
        init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
        sending.resolve();
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };
  const tty = await api.open({ select: threadId });
  const firstPrompt = tty.send('stop');
  await sending.promise;
  tty.io.stdin.write('\x03');
  await firstPrompt;

  const discovering = deferred<void>();
  const release = deferred<void>();
  const original = Discovery.prototype.endpoints;
  vi.spyOn(Discovery.prototype, 'endpoints').mockImplementationOnce(async function (this: Discovery, ...args) {
    discovering.resolve();
    await release.promise;
    return original.apply(this, args);
  });
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 60_000 ? deadline.signal : timeout(ms));
  const nextPrompt = tty.send('wait');
  await discovering.promise;
  try {
    deadline.abort(new DOMException('Timed out', 'TimeoutError'));
    await new Promise<void>(done => setImmediate(done));
    expect(tty.log.stderr).toContain('The site is still finishing the previous answer. Try again in a moment.');
    expect(api.chats).toHaveLength(1);
  } finally {
    release.resolve();
  }
  await nextPrompt;
  await tty.quit();
});

test('double Ctrl-C uses a two-second window and exits cleanly from an empty prompt', async () => {
  const api = await setup();
  const tty = await api.open();
  vi.useFakeTimers({ toFake: ['Date'] });
  tty.io.stdin.write('clear this\x03');
  expect(tty.log.stderr).not.toContain('press Ctrl-C again');
  tty.io.stdin.write('\x03');
  expect(tty.log.stderr).toContain('(press Ctrl-C again or Ctrl-D to exit)');
  vi.advanceTimersByTime(2001);
  tty.io.stdin.write('\x03');
  expect(tty.log.stderr.match(/press Ctrl-C again/g)).toHaveLength(2);
  vi.advanceTimersByTime(1500);
  tty.io.stdin.write('\x03');
  expect(await tty.exit).toBe(0);
  expect(tty.log.stderr).toContain('Session: 0 messages · $0.0000');
  expect(tty.io.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
});

test('an expired session submits one Keycloak password across turns and picks up an external login', async () => {
  const api = await setup();
  const keycloak = await fixture('keycloak-login-excerpt.html');
  vi.stubEnv('KAI_USERNAME', 'synthetic-user');
  vi.stubEnv('KAI_PASSWORD', 'synthetic-auth-password');
  let passwordPosts = 0;
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/chat') {
      const latest = api.chats.at(-1)!.message.parts[0]!.text;
      if ((latest === 'first' && passwordPosts === 0) || latest === 'second') return new Response(null, { status: 401 });
      if (latest === 'third') expect(new Headers(init.headers).get('cookie')).toContain('external-session');
      return undefined;
    }
    if (url.pathname === '/api/auth/sign-in/sso') return Response.json({ url: SSO + '/realms/kmitl/auth-fixture' });
    if (url.pathname === '/realms/kmitl/auth-fixture') return new Response(keycloak);
    if (url.pathname === '/realms/kmitl/login-actions/authenticate') {
      expect(init.method).toBe('POST');
      passwordPosts++;
      return new Response(null, { status: 302, headers: { location: SITE + '/api/auth/sso/callback/kmitl' } });
    }
    if (url.pathname === '/api/auth/sso/callback/kmitl') return new Response(null, {
      headers: { 'set-cookie': 'session=synthetic-refreshed-session; Secure; Path=/' },
    });
    if (url.pathname === '/api/auth/get-session') return Response.json({ user: { id: 'synthetic-user' } });
    if (url.pathname === '/api/auth/token') return Response.json({ token: token() });
    return undefined;
  };
  const tty = await api.open();
  await tty.send('first');
  expect(passwordPosts).toBe(1);
  await tty.send('second');
  expect(passwordPosts).toBe(1);
  expect(tty.log.stderr).toContain('kai: Not signed in. Run: kai login\nSign in from another terminal (kai login), then send again.');
  const external = new SessionStore(api.storage.session);
  await external.load();
  await external.freshLogin(async () => {
    external.jar.setCookieSync('session=external-session; Secure; Path=/', SITE);
    external.setToken(token());
  });
  await tty.send('third');
  expect(api.chats).toHaveLength(4);
  expect(passwordPosts).toBe(1);
  await tty.quit();
});

test.each(['slash', 'eof', 'sigint', 'stream error'] as const)('restores raw mode and paste mode on %s exit', async path => {
  const api = await setup();
  const oldExitListeners = process.listenerCount('exit');
  const tty = await api.open();
  expect(tty.log.stdout).toContain('\x1b[?2004h');
  expect(process.listenerCount('exit')).toBe(oldExitListeners + 1);
  if (path === 'slash') tty.io.stdin.write('/exit\r');
  if (path === 'eof') tty.io.stdin.write('\x04');
  if (path === 'sigint') tty.controller.abort();
  if (path === 'stream error') tty.io.stdin.destroy(new Error('fixture I/O crash'));
  expect(await tty.exit).toBe(path === 'sigint' ? 130 : path === 'stream error' ? 1 : 0);
  expect(tty.io.stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
  expect(tty.log.stdout).toContain('\x1b[?2004l');
  expect(process.listenerCount('exit')).toBe(oldExitListeners);
  if (path === 'stream error') {
    expect(tty.log.all.indexOf('\x1b[?2004l')).toBeLessThan(tty.log.all.indexOf('kai: An unexpected local error occurred.'));
  }
});

test('redacts errors and stream fields, strips delta controls and handles tools, truncation and unknown costs', async () => {
  const api = await setup();
  const secret = 'synthetic-redaction-password';
  vi.stubEnv('KAI_PASSWORD', secret);
  api.options.silenceUsage = true;
  api.options.events = api.toolEvents.replace('"delta":"done."', '"delta":' + JSON.stringify('\x1b[31m\rtext\tend'));
  api.options.hook = url => {
    if (url.pathname === '/api/chat' && api.chats.length === 1) {
      return Response.json({ message: 'Backend said ' + secret }, { status: 400 });
    }
    return undefined;
  };
  const tty = await api.open();
  await tty.send('trigger error');
  expect(tty.log.stderr).toContain('kai: The site rejected the message (HTTP 400): Backend said [redacted]');
  await tty.send('try again');
  expect(tty.log.stdout).toContain('[31mtext\tend');
  expect(tty.log.stdout).not.toContain('\x1b[31m\rtext');
  expect(tty.log.stderr).toContain('· write_file probe.txt');
  expect(tty.log.stderr).toContain('(cut off at the output limit)');
  expect(tty.log.stderr).toContain('cost unknown');
  expect(tty.log.all).not.toContain(secret);
  expect((await readHistory(api.storage.history)).map(row => row.errorCode)).toEqual(['API_ERROR', 'TRUNCATED']);
  await tty.send('/cost');
  expect(tty.log.stdout).toContain('2 without exact cost');
  await tty.quit();
  expect(tty.log.stderr).toContain('Session: 2 messages · $0.0000 · 2 without exact cost');
});

test.each([false, true])('a failed stream prints a footer only when usage was found (%s)', async exact => {
  const api = await setup();
  api.options.silenceUsage = !exact;
  api.options.events = api.textEvents.split('\n\n').slice(0, 2).join('\n\n') +
    '\n\ndata: {"type":"error","errorText":"Synthetic stream failure."}\n\n';
  const tty = await api.open();
  await tty.send('first');
  const error = 'kai: The site failed before the model started answering (it said: "Synthetic stream failure.").\n';
  expect(tty.log.stderr).toContain(error);
  if (exact) expect(tty.log.stderr).toMatch(/— .*\$0\.0021[^\n]*\n\nkai: The site failed before the model started answering/);
  else expect(tty.log.stderr).toBe(error);
  expect((await readHistory(api.storage.history))[0]).toMatchObject({
    ok: false, errorCode: 'API_ERROR', threadId, usage: exact ? { usdMicros: 2134 } : null,
  });
  await tty.quit();
});

const demoChatId = 'synthetic-image-thread';
const demoChat = { id: demoChatId, title: 'Imaginary image chat', createdAt: 1, updatedAt: 2, isLive: false };
const chatSse = (...values: unknown[]) => values.map(value => 'data: ' +
  (value === '[DONE]' ? value : JSON.stringify(value)) + '\n\n').join('');
const demoFailure = { type: 'error', errorText: 'Synthetic answer failure' };
const imageMessage: Message = { id: 'image-user', messageId: 'image-message', role: 'user', createdAt: 1,
  parts: [{ type: 'file', mimeType: 'image/png' }] };

test.each(['saved image', 'successful read without image', 'no successful read', 'no stream ID'] as const)(
  'chat remembers image status only for its current chat (%s)', async scenario => {
    const api = await setup();
    const hasId = scenario !== 'no stream ID';
    api.options.events = chatSse(...(hasId ? [{ type: 'data-threadid', data: demoChatId }] : []), demoFailure);
    api.options.hook = url => {
      if (url.pathname === '/api/files/upload') return Response.json({ key: 'synthetic-image-upload' });
      if (url.pathname === '/_serverFn/' + fns.thread) return serverFn(demoChat);
      if (url.pathname === '/_serverFn/' + fns.messages) {
        if (scenario === 'no successful read') throw new Error('Synthetic history unavailable');
        return serverFn(scenario === 'saved image' ? [imageMessage] : [
          { ...imageMessage, parts: [{ type: 'file', mimeType: 'application/pdf' }] },
          { ...imageMessage, id: 'assistant-image', messageId: 'assistant-image', role: 'assistant' },
        ]);
      }
    };
    await writeFile(join(api.storage.data, 'fixture.png'), Buffer.from([0, 1]));
    const tty = await api.open();
    await tty.send('/attach fixture.png');
    await tty.send('describe it');
    expect(tty.log.stderr).toContain(hasId ? 'The image may already be in this chat' :
      'This message had an image attached. Some models on the site fail on images. Try another model.');
    const before = tty.log.stderr.length;
    await tty.send('try again');
    const next = tty.log.stderr.slice(before);
    if (scenario === 'saved image') expect(next).toContain('This chat has an image in it.');
    else if (scenario === 'no successful read') expect(next).toContain('An image was sent to this chat earlier and may still be in it.');
    else expect(next).not.toContain('image');
    expect(api.chats[1]?.message.parts).toEqual([{ type: 'text', text: 'try again' }]);
    if (scenario === 'saved image') {
      await tty.send('/new');
      api.options.events = chatSse(demoFailure);
      const afterNew = tty.log.stderr.length;
      await tty.send('fresh question');
      expect(tty.log.stderr.slice(afterNew)).not.toContain('image');
      await tty.send('/select ' + demoChatId);
      const afterSelect = tty.log.stderr.length;
      await tty.send('resume');
      expect(tty.log.stderr.slice(afterSelect)).toContain('This chat has an image in it.');
    }
    await tty.quit();
  });

test('the newest assistant with missing usage makes loaded context unknown even if an older answer has usage', async () => {
  const api = await setup();
  api.options.events = chatSse(demoFailure);
  const older: Message = { id: 'older-assistant', messageId: 'older-assistant', role: 'assistant',
    createdAt: 1, parts: [], metadata: { promptTokens: 500, completionTokens: 10 } };
  const newest: Message = { ...older, id: 'newer-assistant', messageId: 'newer-assistant', createdAt: 2, parts: [], metadata: null };
  api.options.hook = url => {
    if (url.pathname === '/_serverFn/' + fns.thread) return serverFn(demoChat);
    if (url.pathname === '/_serverFn/' + fns.messages) return serverFn([older, newest]);
  };
  const tty = await api.open({ select: demoChatId });
  await tty.send('continue');
  expect(tty.log.stderr).toContain("The size of this chat isn't known");
  expect((await readHistory(api.storage.history))[0]).toMatchObject({
    pre: { newChat: false, contextTokens: null, priorPromptTokens: null, sameModel: false },
  });
  await tty.quit();
});

test('switching model away and back retains cache eligibility, but web changes and failed answers clear it', async () => {
  const api = await setup();
  let failed = false;
  const answerId = () => 'synthetic-answer-' + api.chats.length;
  api.options.hook = url => {
    if (url.pathname === '/api/chat') return stream(chatSse({ type: 'start', messageId: answerId() },
      { type: 'data-threadid', data: demoChatId },
      ...(failed ? [demoFailure] : [{ type: 'finish', finishReason: 'stop' }, '[DONE]'])));
    if (url.pathname === '/_serverFn/' + fns.thread) return serverFn(demoChat);
    if (url.pathname === '/_serverFn/' + fns.messages) return serverFn([{
      id: answerId(), messageId: answerId(), createdAt: api.chats.length, role: 'assistant', parts: [],
      metadata: { modelId: 'provider/gpt.6.1.sol', promptTokens: 5000, completionTokens: 30, usdMicros: 10_000 },
    }]);
  };
  const tty = await api.open({ force: true });
  await tty.send('first');
  await tty.send('/model gpt-6-luna');
  await tty.send('/model gpt-6-1-sol');
  await tty.send('second');
  await tty.send('/web on');
  failed = true;
  await tty.send('failed with paid usage');
  await tty.send('after failure');
  const rows = await readHistory(api.storage.history);
  expect(rows[1]).toMatchObject({ pre: { sameModel: true, contextTokens: 5030, priorPromptTokens: 5000,
    secondsSinceLastAnswer: expect.any(Number) } });
  expect(rows[2]).toMatchObject({ pre: { sameModel: true, secondsSinceLastAnswer: null }, errorCode: 'API_ERROR',
    usage: { usdMicros: 10_000 } });
  expect(rows[3]).toMatchObject({ pre: { contextTokens: 5030, priorPromptTokens: null, secondsSinceLastAnswer: null,
    sameModel: false } });
  await tty.send('/cost');
  expect(tty.log.stdout).toContain('4 messages · $0.0400');
  await tty.quit();
});

test.each([
  [0, 100, 0, 'The site reports no quota left.'],
  [0, 1, 90, 'That is more than the $0.0500 left in both pots.'],
  [0, 100, 90, 'It would use about 5.0% of the weekly reserve.'],
] as const)('chat.confirmCost off still asks at %s daily, %s weekly, %s total', async (daily, weekly, total, reason) => {
  const api = await setup();
  const bucket = (remainingPercent: number, resetAt: number) => ({
    usedPercent: 100 - remainingPercent, remainingPercent, resetAt, status: 'available',
  });
  Object.assign(api.quota, { daily: bucket(daily, 1000), weekly: bucket(weekly, 2000), combined: bucket(total, 1000) });
  await trainChatPrice(api.storage.history, 100, 0);
  await writeFile(api.storage.configFile, '{"chat":{"confirmCost":false}}');
  const tty = await api.open();
  expect(tty.log.stdout).toContain('· 0% · week ' + weekly + '%');
  await tty.send('go', 'Send? [y/N] ');
  expect(tty.log.all).toContain(reason);
  await tty.send('n');
  expect(tty.log.stdout).toContain('Not sent.');
  expect(api.chats).toHaveLength(0);
  expect(tty.log.stderr).not.toMatch(/it may refuse this|this will use/);
  await tty.quit();
});

test('maxCost refuses before the weekly question and force sends with the applicable warning', async () => {
  const api = await setup();
  Object.assign(api.quota.daily, { usedPercent: 100, remainingPercent: 0, status: 'exhausted' });
  Object.assign(api.quota.weekly, { usedPercent: 99, remainingPercent: 1, status: 'low' });
  Object.assign(api.quota.combined, { usedPercent: 95, remainingPercent: 5, status: 'available' });
  await trainChatPrice(api.storage.history, 100, 0);
  const tty = await api.open({ maxCost: 0 });
  await tty.send('refuse');
  expect(tty.log.stderr).toContain('exceeds the 0% limit');
  expect(tty.log.all).not.toContain('Send? [y/N]');
  expect(api.chats).toHaveLength(0);
  await tty.quit();
  const forced = await api.open({ maxCost: 0, force: true });
  await forced.send('send');
  expect(forced.log.all).not.toContain('Send? [y/N]');
  expect(forced.log.stderr).toContain('It would use all that is left of today');
  expect(api.chats).toHaveLength(1);
  await forced.quit();
});

test.each([
  [.8, 2, .032, '$0.0320 (≈1.6% of today)'],
  [0, 2, .005, '$0.0050 (≈0.10% of the week)'],
  [.8, 2, 1.4, '$1.4000 (≈40.0% of today + 12.0% of the week)'],
  [.1, .05, .4, '$0.4000 ·'],
] as const)('chat footer allocates a real charge with %s USD today and %s USD weekly', (daily, weekly, usd, expected) => {
  const tty = terminal('› ');
  const renderer = new ChatRenderer(tty.io, text => text, false, false);
  const usage = exactUsage([{ id: 'demo-answer', messageId: 'demo-answer', role: 'assistant', parts: [], createdAt: 1,
    metadata: { usdMicros: usd * 1e6 } }], ['demo-answer'], 0);
  renderer.footer('demo-model', usage, 1, spend(daily, weekly, usd), { dailyUsd: 2, weeklyUsd: 5, totalUsd: 7 });
  expect(tty.log.stderr).toContain(expected);
});

test('discovery retries an endpoint refresh after a rejected promise', async () => {
  const api = await setup();
  await writeFile(api.storage.endpoints, JSON.stringify({
    bundle: 'index-fixture.js', discoveredAt: 0, checkedAt: 0, candidates: [], fns,
  }));
  let attempts = 0;
  api.options.hook = url => {
    if (url.pathname !== '/chat') return;
    return ++attempts === 1 ? new Response(null, { status: 503 })
      : new Response('<script type="module" src="/assets/index-fixture.js"></script>');
  };
  const http = new Http(new SessionStore(api.storage.session), new AbortController().signal);
  const discovery = new Discovery(api.storage.endpoints, http);
  await expect(discovery.endpoints()).rejects.toMatchObject({ code: 'SITE_CHANGED' });
  await expect(discovery.endpoints()).resolves.toMatchObject({ bundle: 'index-fixture.js', fns });
  expect(attempts).toBe(2);
});

test('an empty-account /list is reprobed after the first send so /history works', async () => {
  const api = await setup();
  await writeFile(api.storage.endpoints, JSON.stringify({
    bundle: 'index-fixture.js', discoveredAt: Date.now(), checkedAt: Date.now(),
    candidates: [fns.threadList, fns.threadSearch, fns.thread, fns.messages],
    fns: { quota: fns.quota, estimates: fns.estimates, economy: fns.economy, settings: fns.settings },
  }));
  const empty = { page: [], isDone: true, continueCursor: '' };
  api.options.hook = url => {
    if (url.pathname === '/_serverFn/' + fns.threadList && !api.chats.length) return serverFn(empty);
    if (url.pathname === '/_serverFn/' + fns.threadSearch) {
      const payload = url.searchParams.get('payload');
      const query = payload && (fromJSON(JSON.parse(payload)) as { data: { query?: string } }).data.query;
      return query ? serverFn(empty) : new Response(null, { status: 400 });
    }
  };
  const tty = await api.open();
  await tty.send('/list');
  expect(tty.log.stdout).toContain('No chats yet.');
  await tty.send('first');
  expect(tty.log.stderr).toContain('Chat: ' + api.thread.title + ' · ' + threadId);
  expect(tty.log.stderr).toContain('$0.0021');
  await tty.send('/history');
  expect(tty.log.stdout).toContain(renderHistory(api.thread, api.messages, { limit: 10 }).join('\n'));
  expect(tty.log.stderr).not.toContain('No chats yet; start one first.');
  await tty.quit();
});

test('quiet hides warnings while preserving turn errors, tools and footers', async () => {
  const api = await setup();
  api.options.events = api.toolEvents;
  const tty = await api.open({ quiet: true });
  await tty.send('/bad');
  await tty.send('ok');
  expect(tty.log.stderr).toContain('kai: Unknown command /bad.');
  expect(tty.log.stderr).not.toContain('The site used');
  expect(tty.log.stderr).toContain('· write_file probe.txt');
  expect(tty.log.stderr).toContain('— Gemini 3.1 Flash Lite');
  await tty.quit();
});

test.each([
  [['chat', '--json'], 'kai chat is interactive; use kai ask --json for scripts.'],
  [['--stream-json', 'chat'], 'kai chat is interactive; use kai ask --json for scripts.'],
  [['chat', '--history', '3'], '--history, --all and --full need --select.'],
  [['chat', '--full'], '--history, --all and --full need --select.'],
  [['chat', '--all'], '--history, --all and --full need --select.'],
  [['chat', '--select', threadId, '--history', '3', '--all'], 'Choose either --history or --all.'],
  [['chat', 'hello'], 'kai chat takes no arguments. Use kai ask "…" for a one-shot question, or --select <chat> to open a chat.'],
  [['--force', '--lock-wait', '0', 'chat'], 'kai chat needs an interactive terminal; use kai ask for scripts and agents.'],
  [['chat'], 'kai chat needs an interactive terminal; use kai ask for scripts and agents.'],
])('real commander rejects %j before making a network call', async (args, message) => {
  const dir = await temp();
  const offline = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = () => { process.exit(99); };');
  const result = spawnSync(process.execPath, ['--import', offline, 'dist/cli.js', ...args], {
    input: 'hi\n', env: { ...process.env, KAI_HOME: dir }, encoding: 'utf8', timeout: 4000, windowsHide: true,
  });
  if (result.error) throw result.error;
  expect(result.status).toBe(1);
  expect(result.stderr.trim()).toBe('kai: ' + message);
  expect(result.stdout).toBe('');
});

test('stages, lists, completes, detaches, and uploads local mentions with their final workspace names', async () => {
  vi.stubEnv('TERM', 'xterm');
  const api = await setup();
  await mkdir(join(api.storage.data, 'src'));
  await writeFile(join(api.storage.data, 'src', 'Foo.cs'), 'fixture source');
  await writeFile(join(api.storage.data, 'keep.txt'), 'kept');
  await writeFile(join(api.storage.data, 'some notes.txt'), 'notes');
  const uploads: string[] = [];
  api.options.hook = async (url, init) => {
    if (url.pathname !== '/api/files/upload') return;
    expect(await lockfile.check(api.storage.lock, { realpath: false })).toBe(false);
    const form = await new Response(init.body).formData();
    const name = form.get('fileName') as string;
    uploads.push(name);
    expect((form.get('file') as File).name).toBe(name);
    return Response.json({ key: 'fixture-key-' + uploads.length });
  };
  const checked = vi.spyOn(request, 'preflight');
  const tty = await api.open();
  expect(tty.log.stdout).toContain('/help for commands · Enter sends · \\ + Enter for a new line · Ctrl-C stops an answer · Ctrl-D exits\n');
  await tty.send('/attach keep.txt "some notes.txt"');
  expect(tty.log.stdout).toContain('Attached: keep.txt, some notes.txt (9 B)');
  expect(tty.log.stdout).toContain('Staged: 2 files');
  expect(tty.log.stdout).toMatch(/· \+2 files · \d+%/);
  await tty.send('/attach');
  expect(tty.log.stdout).toContain('some notes.txt (5 B)');
  tty.io.stdin.write('/detach "some n');
  tty.io.stdin.write('\t');
  await tty.send('');
  expect(tty.log.stdout).toContain('Detached: some notes.txt');
  expect(tty.log.stdout).toMatch(/· \+1 file · \d+%/);
  const prompt = 'review ' + '\u0060src/Foo.cs.txt\u0060' + ' @nothing a@b.c';
  await tty.send('review @src/Foo.cs @nothing a@b.c');
  expect(uploads).toEqual(['keep.txt', 'src/Foo.cs.txt']);
  expect(api.chats[0]?.message.parts).toEqual([
    { type: 'file', filename: 'keep.txt', mimeType: 'text/plain', data: 'fixture-key-1' },
    { type: 'file', filename: 'src/Foo.cs.txt', mimeType: 'text/plain', data: 'fixture-key-2' },
    { type: 'text', text: prompt },
  ]);
  expect(checked.mock.lastCall?.[0].pre.textChars).toBe(prompt.length + 4 + 14);
  await tty.send('see @"some notes.txt"');
  expect(api.chats[1]?.message.parts).toMatchObject([
    { type: 'file', filename: 'some notes.txt' }, { type: 'text', text: 'see ' + '\u0060some notes.txt\u0060' },
  ]);
  await tty.send('/attach');
  expect(tty.log.stdout).toContain('No files staged.');
  await tty.send('/attach keep.txt');
  await tty.send('/detach --all');
  expect(tty.log.stdout).toContain('Detached: keep.txt');
  await tty.quit();
});

test('/attach over the message limit leaves the existing staging list intact', async () => {
  const api = await setup();
  const files = Array.from({ length: 11 }, (_, i) => 'file-' + i + '.txt');
  await Promise.all(files.map(file => writeFile(join(api.storage.data, file), 'fixture')));
  const tty = await api.open();
  await tty.send('/attach ' + files[0]);
  await tty.send('/attach ' + files.slice(1).join(' '));
  expect(tty.log.stderr).toContain('kai: That would stage 11 files; the site accepts at most 10 per message. Nothing was added.\n');
  const from = tty.log.stdout.length;
  await tty.send('/attach');
  expect(tty.log.stdout.slice(from)).toContain('file-0.txt (7 B)');
  expect(tty.log.stdout.slice(from)).not.toContain('file-1.txt (7 B)');
  expect(tty.log.stdout.slice(from)).toContain('+1 file');
  expect(api.chats).toEqual([]);
  await tty.quit();
});

test('a chat send over the message limit keeps staging and allows another turn', async () => {
  const api = await setup();
  const staged = Array.from({ length: 9 }, (_, i) => 'file-' + i + '.txt');
  await Promise.all([...staged, 'mention-a.txt', 'mention-b.txt', '.env'].map(file =>
    writeFile(join(api.storage.data, file), 'fixture')));
  const uploads: string[] = [];
  api.options.hook = async (url, init) => {
    if (url.pathname !== '/api/files/upload') return;
    uploads.push((await new Response(init.body).formData()).get('fileName') as string);
    return Response.json({ key: 'fixture-upload-' + uploads.length });
  };
  const tty = await api.open();
  await tty.send('/attach ' + [...staged, '.env'].join(' '));
  await tty.send('read @mention-a.txt @mention-b.txt', '.env looks like it may contain secrets. Attach it anyway? [y/N] ');
  await tty.send('n');
  expect(tty.log.stderr).toContain('kai: This message would attach 11 files; the site accepts at most 10 per message. ' +
    'Nothing was sent. Use /detach, or send the files over several messages.\n');
  expect(api.chats).toEqual([]);
  expect(uploads).toEqual([]);
  await expect(readHistory(api.storage.history)).resolves.toEqual([]);
  const from = tty.log.stdout.length;
  await tty.send('/attach');
  const list = tty.log.stdout.slice(from);
  for (const path of staged) expect(list).toContain(path + ' (7 B)');
  expect(list).toContain('+9 files');
  expect(list).not.toMatch(/\.env|mention-[ab]\.txt/);
  await tty.send('try again with @mention-a.txt');
  expect(api.chats).toHaveLength(1);
  expect(uploads).toEqual([...staged, 'mention-a.txt']);
  await tty.quit();
});

test('asks about secret-like attachments and sends the accepted file only', async () => {
  const api = await setup();
  await writeFile(join(api.storage.data, '.env.local'), 'secret fixture');
  await writeFile(join(api.storage.data, '.npmrc'), 'npm fixture');
  const uploads: string[] = [];
  api.options.hook = async (url, init) => {
    if (url.pathname !== '/api/files/upload') return;
    uploads.push((await new Response(init.body).formData()).get('fileName') as string);
    return Response.json({ key: 'fixture-upload' });
  };
  const tty = await api.open();
  await tty.send('/attach .env.local .npmrc');
  await tty.send('check', '.env.local looks like it may contain secrets. Attach it anyway? [y/N] ');
  await tty.send('n', '.npmrc looks like it may contain secrets. Attach it anyway? [y/N] ');
  await tty.send('y');
  expect(uploads).toEqual(['.npmrc.txt']);
  expect(api.chats[0]?.message.parts.map(part => part.type)).toEqual(['file', 'text']);
  await tty.quit();
});

test('groups tracked secret files from a folder into a single confirmation', async () => {
  const api = await setup();
  const base = api.storage.data;
  const folder = join(base, 'src');
  await runGit(base, ['init', '-q']);
  await mkdir(folder);
  await writeFile(join(folder, '.env.local'), 'fixture env');
  await writeFile(join(folder, '.npmrc'), 'fixture npm');
  await writeFile(join(folder, 'keep.ts'), 'fixture source');
  await runGit(base, ['add', '-f', '--', 'src']);
  const uploads: string[] = [];
  api.options.hook = async (url, init) => {
    if (url.pathname !== '/api/files/upload') return;
    uploads.push((await new Response(init.body).formData()).get('fileName') as string);
    return Response.json({ key: 'fixture-upload' });
  };
  const tty = await api.open();
  await tty.send('/attach src');
  await tty.send('inspect the folder',
    'src/.env.local, src/.npmrc look like they may contain secrets. Attach them anyway? [y/N] ');
  await tty.send('n');
  expect(tty.log.all.match(/may contain secrets/g)).toHaveLength(1);
  expect(uploads).toEqual(['src/keep.ts']);
  await tty.quit();
});

test('detaches a local path with different casing on a case-insensitive platform', async () => {
  const api = await setup();
  const folder = join(api.storage.data, 'src');
  await mkdir(folder);
  await writeFile(join(folder, 'a.ts'), 'fixture');
  const tty = await api.open();
  await tty.send('/attach src/a.ts');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    await tty.send('/detach SRC/A.TS');
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
  expect(tty.log.stdout).toContain('Detached: src/a.ts');
  await tty.send('inspect');
  expect(api.chats[0]?.message.parts).toEqual([{ type: 'text', text: 'inspect' }]);
  await tty.quit();
});

test('skips a staged folder entry when a parent is redirected outside the attached folder', async () => {
  const api = await setup();
  const base = api.storage.data;
  const nested = join(base, 'src', 'nested');
  const outside = join(base, 'outside');
  await runGit(base, ['init', '-q']);
  await mkdir(nested, { recursive: true });
  await mkdir(outside);
  await writeFile(join(nested, 'a.ts'), 'tracked');
  await writeFile(join(outside, 'a.ts'), 'outside');
  await writeFile(join(base, 'src', 'keep.ts'), 'kept');
  await runGit(base, ['add', '--', 'src']);
  const uploads: string[] = [];
  api.options.hook = async (url, init) => {
    if (url.pathname !== '/api/files/upload') return;
    uploads.push((await new Response(init.body).formData()).get('fileName') as string);
    return Response.json({ key: 'fixture-upload' });
  };
  const tty = await api.open();
  await tty.send('/attach src');
  expect(tty.log.stdout).toContain('Staged: 2 files');
  await rename(nested, join(base, 'previous-nested'));
  await symlink(outside, nested, process.platform === 'win32' ? 'junction' : 'dir');
  await tty.send('inspect');
  expect(uploads).toEqual(['src/keep.ts']);
  expect(tty.log.stderr).toContain('· skipped src/nested/a.ts (it moved outside src)');
  await tty.quit();
});

test.each([
  ['/files', 'workspaceFiles'], ['/pull fixture.txt', 'workspaceFiles'], ['/list', 'threadList'],
  ['/select ' + threadId, 'thread'], ['/history', 'thread'], ['/cost', 'economy'], ['/cost', 'quota'],
] as const)('Ctrl-C cancels %s and returns to the prompt', async (command, kind) => {
  const api = await setup();
  const tty = await api.open({ select: threadId });
  const started = deferred<AbortSignal>();
  const held = deferred<Response>();
  api.options.hook = (url, init) => {
    if (url.pathname !== '/_serverFn/' + fns[kind]) return;
    started.resolve(init.signal!);
    return held.promise;
  };
  const finished = tty.send(command);
  const requestSignal = await started.promise;
  tty.io.stdin.write('\x03');
  await finished;
  expect(tty.log.stderr).toContain('(cancelled)\n');
  expect(requestSignal.aborted).toBe(true);
  // A response that arrives after cancellation must not render or replace the prompt.
  held.resolve(serverFn(kind === 'quota' ? api.quota : null));
  await tty.send('/web on');
  expect(tty.log.stdout).toContain('Web search: on');
  expect(tty.log.stderr).not.toContain('kai:');
  await tty.quit();
});

test('rejected or interrupted uploads retain staging and leave history untouched', async () => {
  const api = await setup();
  await writeFile(join(api.storage.data, 'retry.txt'), 'retry');
  const tty = await api.open();
  api.options.hook = url => url.pathname === '/api/files/upload'
    ? Response.json({ error: 'synthetic rejection' }, { status: 400 }) : undefined;
  await tty.send('review @retry.txt');
  expect(tty.log.stderr).toContain('kai: The site rejected retry.txt: synthetic rejection');
  expect(tty.log.stderr).toContain('Nothing was sent; your attachments are still staged.');
  expect(tty.log.stdout).toMatch(/· \+1 file · \d+%/);
  expect(await readHistory(api.storage.history)).toEqual([]);
  expect(api.chats).toEqual([]);

  const uploading = deferred<void>();
  api.options.hook = async (url, init) => {
    if (url.pathname !== '/api/files/upload') return;
    uploading.resolve();
    return new Promise<Response>((_accept, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  };
  const sent = tty.send('retry it');
  await uploading.promise;
  tty.io.stdin.write('\x03');
  await sent;
  expect(tty.log.stderr).toContain('(cancelled; not sent)');
  expect(await readHistory(api.storage.history)).toEqual([]);
  expect(api.chats).toEqual([]);

  api.options.hook = url => url.pathname === '/api/files/upload' ? Response.json({ key: 'fixture-retry' }) : undefined;
  await tty.send('retry @retry.txt');
  expect(api.chats).toHaveLength(1);
  expect(api.chats[0]?.message.parts[0]?.filename).toBe('retry.txt');
  expect((await readHistory(api.storage.history)).map(row => row.cmd)).toEqual(['chat']);
  await tty.quit();
});

const workspaceFile = (path: string, versionId: string, version = 1) => ({
  id: 'file-' + versionId, path, versionId, version, size: 2217, kind: 'text',
  contentType: 'text/plain', source: 'model', editable: true, createdAt: Date.now(), updatedAt: Date.now(),
});

const writesSse = (files: [string, string][]) => files.flatMap(([path, versionId], index) => [
  { type: 'tool-input-available', toolCallId: String(index), toolName: index ? 'edit_file' : 'write_file', input: { path } },
  { type: 'tool-output-available', toolCallId: String(index), output: { path, versionId, size: 2217 } },
]).map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');

test('lists the last version per written path, caps the note at five, and pulls the last answer into a reused folder', async () => {
  const api = await setup();
  const previous = join(api.storage.data, 'kai-files', 'old-title-' + threadId.slice(0, 6));
  await mkdir(previous, { recursive: true });
  const files: [string, string][] = [
    ['report.md', 'old'], ['report.md', 'new'], ['a.txt', 'a'], ['b.txt', 'b'],
    ['c.txt', 'c'], ['d.txt', 'd'], ['e.txt', 'e'], ['../escape.txt', 'unsafe'],
  ];
  api.options.events = api.textEvents.replace('data: [DONE]', writesSse(files) + 'data: [DONE]');
  const versions: string[] = [];
  api.options.hook = url => {
    if (url.pathname !== '/api/workspace/file') return;
    const version = url.searchParams.get('v')!;
    versions.push(version);
    return new Response(version);
  };
  const tty = await api.open();
  const from = tty.log.all.length;
  await tty.send('write');
  expect(tty.log.stderr).toContain('· wrote report.md (2.2 KB), a.txt (2.2 KB), b.txt (2.2 KB), c.txt (2.2 KB), d.txt (2.2 KB) and 2 more — /pull to save');
  expect(tty.log.all.slice(from).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')).toMatch(/— Gemini[^\n]+\n· wrote report\.md[^\n]+\n\n[^\n]*› $/);
  await tty.send('/pull');
  await tty.send('/pull');
  await tty.send('/pull');
  expect(await readFile(join(previous, 'report.md'), 'utf8')).toBe('new');
  expect(await readFile(join(previous, 'report (2).md'), 'utf8')).toBe('new');
  expect(await readFile(join(previous, 'report (3).md'), 'utf8')).toBe('new');
  expect(tty.log.stderr).toContain('· saved report.md as report (3).md (report.md already exists)');
  expect(tty.log.stderr).toContain('Skipped unsafe workspace path: "../escape.txt"');
  expect(versions).not.toContain('old');
  expect(versions).not.toContain('unsafe');
  api.options.events = api.textEvents;
  await tty.send('plain answer');
  await tty.send('/pull');
  expect(tty.log.stdout).toContain("The last answer didn't write any files. Use /files to see the workspace.");
  await tty.quit();
});

test.each(['stopped', 'failed'] as const)('pull retains the previous write after a %s turn without output', async outcome => {
  const api = await setup();
  const tty = await api.open();
  api.options.events = api.textEvents.replace('data: [DONE]', writesSse([['report.md', 'written']]) + 'data: [DONE]');
  await tty.send('write');
  const started = deferred<void>();
  api.options.hook = (url, init) => {
    if (url.pathname === '/api/workspace/file') return new Response(url.searchParams.get('v'));
    if (url.pathname !== '/api/chat') return;
    if (outcome === 'failed') return new Response(null, { status: 500 });
    const response = new Response(new ReadableStream({
      start(controller) {
        init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
    started.resolve();
    return response;
  };
  const finished = tty.send('no answer');
  if (outcome === 'stopped') {
    await started.promise;
    tty.io.stdin.write('\x03');
  }
  await finished;
  await tty.send('/pull --to output');
  expect(await readFile(join(api.storage.data, 'output', 'report.md'), 'utf8')).toBe('written');
  await tty.quit();
});

test('pulls from selected chat history, lists sorted workspace files, and saves named latest versions to --to', async () => {
  const api = await setup();
  const downloads: string[] = [];
  api.options.hook = url => {
    if (url.pathname !== '/api/workspace/file') return;
    const version = url.searchParams.get('v')!;
    downloads.push(version);
    return new Response(version);
  };
  const newChat = await api.open();
  await newChat.send('/files');
  expect(newChat.log.stdout).toContain('No chat yet; nothing in the workspace.');
  await newChat.quit();

  const tty = await api.open({ select: threadId });
  await tty.send('/files');
  expect(tty.log.stdout).toContain("This chat's workspace is empty.");
  await tty.send('/pull --to "history output"');
  expect(downloads).toHaveLength(2);
  expect(tty.log.stderr).toContain('· saved ');
  api.options.workspace = [
    workspaceFile('z.txt', 'old'), workspaceFile('a/a.txt', 'a'), workspaceFile('z.txt', 'latest', 2),
  ];
  await tty.send('/files');
  expect(tty.log.stdout).toMatch(/a\/a\.txt · v1 · 2\.2 KB · text · model · just now\nz\.txt · v1/);
  await tty.send('/pull --to "named output" z.txt a/a.txt');
  expect(downloads.slice(-2)).toEqual(['latest', 'a']);
  expect(await readFile(join(api.storage.data, 'named output', 'a', 'a.txt'), 'utf8')).toBe('a');
  await tty.send('/pull missing.md');
  expect(tty.log.stderr).toContain('No workspace file named missing.md. Use /files.');
  await tty.send('/help pull');
  expect(tty.log.stdout).toContain('Example: /pull --to output report.md');
  await tty.send('/help x');
  expect(tty.log.stdout).toContain('No help for /x. Type /help.');
  await tty.quit();
});

test('saves autopull to fresh config, restores it for the next chat, and uses the full id when title is empty', async () => {
  const api = await setup();
  api.thread.title = '';
  api.options.events = api.toolEvents;
  api.options.hook = url => url.pathname === '/api/workspace/file' ? new Response('saved') : undefined;
  const first = await api.open();
  await first.send('/autopull');
  expect(first.log.stdout).toContain('Autopull: off');
  await writeFile(api.storage.configFile, '{"defaults":{"web":true}}');
  await first.send('/autopull on');
  expect(first.log.stdout).toContain('Autopull: on (saved; applies to future kai chat sessions)');
  expect(JSON.parse(await readFile(api.storage.configFile, 'utf8'))).toMatchObject({
    chat: { autopull: true }, defaults: { web: true },
  });
  await first.quit();
  const next = await api.open();
  await next.send('/autopull');
  expect(next.log.stdout).toContain('Autopull: on');
  const from = next.log.all.length;
  await next.send('write');
  expect(next.log.stderr).toContain('· saved probe.txt (5 B)');
  expect(next.log.all.slice(from).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')).toMatch(/— [^\n]+\n· saved probe\.txt \(5 B\)\n\n[^\n]*› $/);
  expect(next.log.stderr).not.toContain('— /pull to save');
  expect(await readFile(join(api.storage.data, 'kai-files', threadId, 'probe.txt'), 'utf8')).toBe('saved');
  await next.quit();
});
