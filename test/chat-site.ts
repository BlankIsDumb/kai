import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fromJSON, toJSON } from 'seroval';
import { vi } from 'vitest';
import type { Economy, Estimates, Quota } from '../src/api/data.js';
import { decodeServerFn } from '../src/api/seroval.js';
import type { Message, Thread } from '../src/api/threads.js';
import { SITE, SessionStore } from '../src/auth/cookies.js';
import type { ChatIO } from '../src/chat/input.js';
import { chatCommand } from '../src/commands/chat.js';
import { paths } from '../src/paths.js';
import { tuning } from '../src/util/estimate.js';
import { emulator } from './tui-harness.js';

// The offline fake site used by chat.test.ts, for the full interface's end-to-end tests.

export const accountingDelay = 73;
const keyNoticeMs = tuning.keyNoticeMs;
export const names = ['quota', 'estimates', 'economy', 'thread', 'messages', 'threadList', 'threadSearch', 'settings', 'workspaceFiles'] as const;
export const fns = Object.fromEntries(names.map((name, i) => [name, String(i + 1).repeat(64)])) as Record<typeof names[number], string>;
export const threadId = 'TMtYWB_eUvllGCXcOwtl9';
const originalThreadId = 'wF0qVq7q7D8Lc-kmrVJal';
const fixture = (name: string) => readFile(join('docs', 'fixtures', name), 'utf8');
const value = async <T>(name: string) => (decodeServerFn(JSON.parse(await fixture(name))) as { result: T }).result;
export const token = () => 'header.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 10_000 }))
  .toString('base64url') + '.signature';
export const serverFn = (result: unknown) => Response.json(toJSON({ result }).t);
export const stream = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });
export const sse = (...events: unknown[]) =>
  events.map(event => 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n').join('');

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export type Body = {
  id?: string; model: string; reasoningEffort: string; proposedNewAssistantId: string; enabledTools: string[];
  message: { parts: { type: string; text?: string; data?: string; mimeType?: string; filename?: string }[] };
};
type FetchHook = (url: URL, init: RequestInit) => Promise<Response | undefined> | Response | undefined;
type WirePage = { page: Thread[]; isDone: boolean; continueCursor: string };

const scratch: string[] = [];
export const running: { controller: AbortController; exit: Promise<number> }[] = [];

export async function cleanup() {
  tuning.keyNoticeMs = keyNoticeMs;
  for (const { controller } of running) controller.abort();
  await Promise.all(running.splice(0).map(({ exit }) => exit));
  await Promise.all(scratch.splice(0).map(path => rm(path, { force: true, recursive: true })));
}

export async function temp() {
  await mkdir('.tmp-test', { recursive: true });
  const dir = await mkdtemp(resolve('.tmp-test', 'chat-full-'));
  scratch.push(dir);
  return dir;
}

export function unfinishedAnswer(events: string, signal: AbortSignal, onConsumed?: () => void) {
  const text = events.slice(0, events.indexOf('data: {"type":"text-end"')).replace('"delta":"pong"', '"delta":"pong "');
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
        onConsumed?.();
        return new Promise<void>(() => {});
      }
    },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

export async function fakeSite() {
  tuning.usageRereadMs = accountingDelay;
  // A loaded test run can take longer than two seconds between the presses of a double Esc or Ctrl+C.
  tuning.keyNoticeMs = 10_000;
  const home = await temp();
  vi.stubEnv('KAI_HOME', home);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  vi.stubEnv('TERM', 'xterm-256color');
  vi.stubEnv('NO_COLOR', undefined);
  const storage = paths();
  const session = new SessionStore(storage.session);
  session.jar.setCookieSync('session=synthetic-session; Secure; Path=/', SITE);
  session.setToken(token());
  await session.save();

  const [rawEstimates, economy, quota, messages, list, textSse] = await Promise.all([
    value<{ estimates: Estimates }>('serverfn-estimates.json'), value<Economy>('serverfn-economy.json'),
    value<Quota>('serverfn-quota.json'), value<Message[]>('serverfn-thread-messages-tools.json'),
    value<WirePage>('serverfn-thread-list.json'), fixture('sse-text.txt'),
  ]);
  await writeFile(storage.endpoints, JSON.stringify({
    bundle: 'index-fixture.js', discoveredAt: Date.now(), checkedAt: Date.now(), candidates: [], fns,
  }));
  const estimates = {
    ...rawEstimates.estimates,
    'gpt-6-luna': { weeklyPercent: 0.1, weeklyPercentPer100kTokens: 0.4 },
  } satisfies Estimates;
  const thread = list.page.find(thread => thread.id === threadId)!;
  const messageId = messages[1]!.messageId;
  const textEvents = textSse.replace(originalThreadId, threadId).replace('0xlYBu2URLOyCQDi4xdCB', messageId);
  const options = { hook: undefined as FetchHook | undefined, events: textEvents, messages };
  const chats: Body[] = [];
  const uploads: string[] = [];
  const unexpected: string[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/chat') chats.push(JSON.parse(String(init.body)) as Body);
    if (url.pathname === '/api/files/upload') {
      uploads.push(String((await new Response(init.body as FormData).formData()).get('fileName')));
    }
    const custom = await options.hook?.(url, init);
    if (custom) return custom;
    if (url.pathname === '/api/chat') return stream(options.events);
    if (url.pathname === '/api/files/upload') return Response.json({ key: 'synthetic-upload-' + uploads.length });
    const kind = names.find(name => url.pathname === '/_serverFn/' + fns[name]);
    const payload = url.searchParams.get('payload');
    const args = payload ? (fromJSON(JSON.parse(payload)) as { data: { threadId?: string } }).data : {};
    switch (kind) {
      case 'workspaceFiles': return serverFn([]);
      case 'quota': return serverFn(quota);
      case 'estimates': return serverFn({ estimates });
      case 'economy': return serverFn(economy);
      case 'messages': return serverFn(args.threadId === threadId ? options.messages : []);
      case 'thread': return serverFn(list.page.find(item => item.id === args.threadId) ?? null);
      case 'threadList': return serverFn({ page: [thread], isDone: true, continueCursor: '' });
    }
    unexpected.push(url.pathname);
    throw new Error('Unexpected fetch in offline chat test');
  });
  return { home, storage, options, chats, uploads, unexpected, quota, messages, thread, textEvents, messageId, fetcher };
}

export type Site = Awaited<ReturnType<typeof fakeSite>>;

/**
 * The full interface through chatCommand: an emulator with seeded shell rows, a stdin that tracks raw mode, a
 * recorder of every output frame, and readiness detected from the screen's cells.
 */
export async function openFull(site: Site, flags: Partial<Parameters<typeof chatCommand>[0]> = {},
  { columns = 80, rows = 24, raw = false, ui = 'full' as 'full' | 'line' | 'auto', failWrite }: {
    columns?: number; rows?: number; raw?: boolean; ui?: 'full' | 'line' | 'auto'; failWrite?: (data: string) => boolean;
  } = {}) {
  const term = emulator(columns, rows);
  await term.seed(rows);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: raw, setRawMode: vi.fn() });
  stdin.setRawMode.mockImplementation((enabled: boolean) => { stdin.isRaw = enabled; return stdin; });
  let failed = false;
  // The window size is read live (Object.assign would copy the getters' values once).
  const sized = Object.defineProperties(new EventEmitter(), {
    columns: { get: () => term.size.columns },
    rows: { get: () => term.size.rows },
  }) as EventEmitter & { readonly columns: number; readonly rows: number };
  const stdout = Object.assign(sized, {
    isTTY: true,
    getColorDepth: () => 24,
    write(data: string, callback?: (error?: Error | null) => void) {
      if (!failed && failWrite?.(data)) {
        failed = true;
        throw new Error('Synthetic write failure');
      }
      return term.output.write(data, callback);
    },
  });
  const stderr = Object.assign(new PassThrough(), { isTTY: true });
  let errors = '';
  stderr.on('data', chunk => { errors += String(chunk); });
  const io = { stdin, stdout, stderr } as unknown as ChatIO;
  const controller = new AbortController();
  const exit = chatCommand({ timeout: 30, lockWait: 0, ...(ui === 'auto' ? {} : { ui }), ...flags }, controller.signal, io, site.home);
  running.push({ controller, exit });
  const view = async () => (await term.viewport()).join('\n');
  const waitFor = async (predicate: (screen: string, all: string) => boolean, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    let exited = false;
    void exit.then(() => { exited = true; });
    // Decoding the whole buffer is costly; only do it for predicates that read it.
    const whole = async () => predicate.length > 1 ? (await term.all()).join('\n') : '';
    for (;;) {
      const screen = await view();
      const all = await whole();
      if (predicate(screen, all)) return;
      if (Date.now() > deadline) throw new Error('Timed out waiting for the screen. Viewport:\n' + screen + '\nstderr: ' + errors);
      if (exited && !predicate(screen, all)) {
        await new Promise(done => setTimeout(done, 20));
        const after = await view();
        if (!predicate(after, await whole())) {
          throw new Error('Chat exited (' + await exit + ') while waiting. Viewport:\n' + after + '\nstderr: ' + errors);
        }
        return;
      }
      await new Promise(done => setTimeout(done, 15));
    }
  };
  // The box's bottom edge with the status bar under it.
  const idle = (screen: string) => /╰─+╯\n \S[^\n]*today /u.test(screen);
  // Awaits a promise, failing with the screen instead of hanging until the test timeout.
  const within = async <T>(promise: Promise<T>, label: string, timeout = 8000): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        void view().then(screen => reject(new Error('Timed out waiting for ' + label + '. Viewport:\n' + screen +
          '\nstderr: ' + errors)));
      }, timeout);
    });
    try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
  };
  // A turn has finished once its footer row (`<model> · <effort> · <s> s · …`) or stopped row is in the transcript.
  const footers = (all: string) => all.split('\n').filter(line => / · (?:low|medium|high) · \d+ s · /u.test(line) ||
    line.startsWith('(stopped')).length;
  const turns = (count: number) => waitFor((screen, all) => footers(all) >= count && idle(screen) &&
    !/^(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] |sending: )/mu.test(screen));
  return {
    term, stdin, stdout, io, exit, controller, view, waitFor, within, turns,
    get stderr() { return errors; },
    type: (text: string | Buffer) => { stdin.write(text); },
    ready: () => waitFor(screen => idle(screen)),
    idle,
    async quit(key = '\x04') {
      stdin.write(key);
      return within(exit, 'the chat to exit');
    },
  };
}
