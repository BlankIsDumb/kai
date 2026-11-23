import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fromJSON, toJSON } from 'seroval';
import { afterEach, expect, test, vi } from 'vitest';
import { Discovery, getCachedEndpoints } from '../src/api/discovery.js';
import { Http } from '../src/api/http.js';
import { decodeServerFn } from '../src/api/seroval.js';
import { Threads, type Message, type Thread } from '../src/api/threads.js';
import { SessionStore, SITE } from '../src/auth/cookies.js';
import { listCommand, showCommand } from '../src/commands/threads.js';
import { paths } from '../src/paths.js';
import { historyJson, relativeTime, renderHistory, renderMessages } from '../src/render/history.js';
import { ChatReferences, readListCache } from '../src/util/chatref.js';
import { exactUsage } from '../src/util/history.js';

const id = (digit: string) => digit.repeat(64);
const ids = { quota: id('a'), estimates: id('b'), economy: id('c'), settings: id('d'), threadList: id('1'),
  threadSearch: id('2'), thread: id('3'), messages: id('4'), workspaceFiles: id('5'), unavailable: id('6') };
const scratch: string[] = [];
const fixture = (name: string) => readFile(join('docs', 'fixtures', `serverfn-${name}.json`), 'utf8');
const response = (result: unknown) => Response.json(toJSON({ result }).t, { headers: { 'x-tss-serialized': 'true' } });
const signal = () => new AbortController().signal;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(scratch.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function tmp() {
  await mkdir('.tmp-test', { recursive: true });
  const directory = await mkdtemp(resolve('.tmp-test', 'threads-'));
  scratch.push(directory);
  vi.stubEnv('KAI_HOME', directory);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  return paths();
}

async function result<T>(name: string): Promise<T> {
  return (decodeServerFn(JSON.parse(await fixture(name))) as { result: T }).result;
}

async function fakeSite({ single = false, empty = false, extraChats = 0 } = {}) {
  const storage = await tmp();
  const [recent, search, messages, workspace, quota, estimates, economy] = await Promise.all([
    result<{ page: Thread[] }>('thread-list'), result<{ page: Thread[] }>('thread-search'),
    result<Message[]>('thread-messages-tools'), result<unknown>('workspace-list'), fixture('quota'), fixture('estimates'), fixture('economy'),
  ]);
  const fileChat = recent.page[2]!;
  for (let n = 0; n < extraChats; n++) recent.page.push({ ...fileChat, id: `fixture-chat-${n}` });
  const session = new SessionStore(storage.session);
  await session.jar.setCookie('session=fixture-cookie; Secure; Path=/', SITE);
  session.setToken('header.' + Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 10_000 })).toString('base64url') + '.signature');
  await session.save();
  const requests: { path: string; args?: { numItems?: number; query?: string; threadId?: string; cursor?: string } }[] = [];
  let stale: 404 | 'malformed' | undefined;
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const payload = url.searchParams.get('payload');
    const args = payload ? (fromJSON(JSON.parse(payload)) as { data: (typeof requests)[number]['args'] }).data : undefined;
    requests.push({ path, args });
    const messagesId = stale ? id('8') : ids.messages;
    if (path === '/chat') return new Response(`<script type="module" src="/assets/index-${stale ? 'two' : 'one'}.js"></script>`);
    if (path.startsWith('/assets/index-')) {
      const all = [ids.quota, ids.estimates, ids.economy, ids.settings, ids.threadList, ids.threadSearch,
        ids.thread, messagesId, ids.workspaceFiles, ids.unavailable].filter(hash => !single || hash !== ids.threadSearch);
      return new Response(all.map(hash => 'X=pe({method:`GET`}).handler(de(`' + hash + '`))').join(';'));
    }
    expect(new Headers(init?.headers).get('referer')).toBe(SITE + '/chat');
    expect(new Headers(init?.headers).get('x-tsr-serverfn')).toBe('true');
    const hash = path.split('/').at(-1);
    if (hash === ids.quota) return new Response(quota);
    if (hash === ids.estimates) return new Response(estimates);
    if (hash === ids.economy) return new Response(economy);
    if (hash === ids.settings) return response({ defaultModelId: 'm', coreAIProviders: {} });
    if (stale && hash === ids.messages) return stale === 404 ? new Response(null, { status: 404 }) : response({ messages });
    if (args?.numItems !== undefined && (hash === ids.threadList || hash === ids.threadSearch)) {
      const source = empty ? [] : hash === ids.threadList || args.query === undefined ? recent.page
        : args.query === 'Beat' ? search.page : [];
      const offset = Number(args.cursor ?? 0);
      const end = offset + args.numItems;
      return response({ page: source.slice(offset, end), isDone: end >= source.length,
        continueCursor: end >= source.length ? '' : String(end) });
    }
    if (args?.threadId !== undefined) {
      if (hash === ids.thread) return response([...recent.page, ...search.page].find(thread => thread.id === args.threadId) ?? null);
      if (hash === messagesId) return response(messages.map(message => ({ ...message, threadId: args.threadId })));
      if (hash === ids.workspaceFiles) return response(workspace);
    }
    return new Response(null, { status: 500 });
  });
  const warn = vi.fn();
  const discovery = () => new Discovery(storage.endpoints, new Http(session, signal(), fetcher), warn);
  return { discovery, storage, requests, warn, fileChat, fetcher, recent: recent.page, search: search.page,
    redeploy: (failure: 404 | 'malformed') => { stale = failure; } };
}

test('lazily classifies all thread kinds, ignores a 500 and reuses the on-disk results without probes', async () => {
  const { discovery, storage, requests, fileChat, recent } = await fakeSite();
  const instance = discovery();
  const base = await instance.endpoints();
  expect(base.fns).toEqual({ quota: ids.quota, estimates: ids.estimates, economy: ids.economy, settings: ids.settings });
  expect(base.candidates).toEqual([ids.threadList, ids.threadSearch, ids.thread, ids.messages, ids.workspaceFiles, ids.unavailable]);
  expect(requests.every(({ args }) => args === undefined)).toBe(true);

  const threads = new Threads(instance);
  expect((await threads.listThreads({ numItems: 3 })).page).toEqual(recent.slice(0, 3));
  const { unavailable: _ignored, ...expected } = ids;
  expect((await instance.endpoints()).fns).toEqual(expected);
  expect((await getCachedEndpoints(storage.endpoints))?.fns).toEqual(expected);
  expect(requests.filter(item => item.path.endsWith(ids.unavailable)).map(item => item.args)).toEqual([
    undefined, { numItems: 2 }, { threadId: recent[0]!.id },
  ]);

  requests.length = 0;
  const cached = new Threads(discovery());
  expect(await cached.getThread(fileChat.id)).toEqual(fileChat);
  expect(await cached.getMessages(fileChat.id)).toHaveLength(2);
  expect(await cached.searchThreads('Beat', 4)).toMatchObject({ isDone: true, cursor: null });
  expect(requests).toEqual([
    { path: '/_serverFn/' + ids.thread, args: { threadId: fileChat.id } },
    { path: '/_serverFn/' + ids.messages, args: { threadId: fileChat.id } },
    { path: '/_serverFn/' + ids.threadSearch, args: { query: 'Beat', numItems: 4 } },
  ]);
});

test('one list candidate leaves search unavailable and warns once', async () => {
  const { discovery, requests, warn } = await fakeSite({ single: true });
  const threads = new Threads(discovery());
  await threads.listThreads({ numItems: 3 });
  await threads.listThreads({ numItems: 3 });
  await expect(threads.searchThreads('Beat', 3)).rejects.toMatchObject({ code: 'API_ERROR',
    message: 'Chat search is unavailable on this site version.' });
  expect(warn).toHaveBeenCalledExactlyOnceWith('Chat search is unavailable on this site version.');
  const calls = requests.length;
  await expect(new Threads(discovery()).searchThreads('Beat', 3)).rejects.toMatchObject({ code: 'API_ERROR' });
  expect(requests).toHaveLength(calls);
});

test('an empty account reports no chats without guessing ambiguous endpoint IDs', async () => {
  const { discovery, requests, fileChat } = await fakeSite({ empty: true });
  const threads = new Threads(discovery());
  expect(await threads.listThreads({ numItems: 20 })).toEqual({ page: [], isDone: true, cursor: null });
  for (const fn of [threads.getThread.bind(threads), threads.getMessages.bind(threads)]) {
    await expect(fn(fileChat.id)).rejects.toMatchObject({ exitCode: 1, message: 'No chats yet; start one first.' });
  }
  expect(requests.some(({ args }) => args?.threadId)).toBe(false);
});

test.each([404, 'malformed'] as const)('repairs cached thread functions after a %s result', async failure => {
  const { discovery, requests, fileChat, redeploy } = await fakeSite();
  await new Threads(discovery()).getMessages(fileChat.id);
  requests.length = 0;
  redeploy(failure);
  const instance = discovery();
  expect(await new Threads(instance).getMessages(fileChat.id)).toHaveLength(2);
  expect(requests[0]?.path).toBe('/_serverFn/' + ids.messages);
  expect(requests.filter(({ path }) => path === '/chat')).toHaveLength(1);
  expect((await instance.endpoints()).fns.messages).toBe(id('8'));
});

test('a legacy endpoints cache is still usable for quota and upgrades on the first thread lookup', async () => {
  const { discovery, requests, storage, fileChat } = await fakeSite();
  await writeFile(storage.endpoints, JSON.stringify({ bundle: 'index-one.js', discoveredAt: Date.now(), checkedAt: Date.now(),
    fns: { quota: ids.quota, estimates: ids.estimates } }));
  const instance = discovery();
  await instance.call('quota');
  expect(requests.map(({ path }) => path)).toEqual(['/_serverFn/' + ids.quota]);
  await new Threads(instance).getThread(fileChat.id);
  expect(requests.filter(({ path }) => path === '/chat')).toHaveLength(1);
  expect((await getCachedEndpoints(storage.endpoints))?.fns.thread).toBe(ids.thread);
});

test('chat references verify IDs, follow saved recent and search cursors, and replace a stale list', async () => {
  const { storage, discovery, requests, recent, search } = await fakeSite();
  const refs = new ChatReferences(new Threads(discovery()), storage.listCache);
  const cache = (mode: 'recent' | 'search', thread: Thread, age = 0) => writeFile(storage.listCache, JSON.stringify({
    savedAt: new Date(Date.now() - age).toISOString(), mode, query: mode === 'search' ? 'Beat' : null, cursor: '1',
    isDone: false, items: [{ n: 1, id: thread.id, title: thread.title, updatedAt: thread.updatedAt }],
  }));
  await cache('recent', recent[0]!);
  expect(await refs.resolveChat('0001')).toEqual(recent[0]);
  expect(await refs.resolveChat('2')).toEqual(recent[1]);
  expect(requests.some(({ args }) => args?.cursor === '1' && args.numItems === 20)).toBe(true);
  expect((await readListCache(storage.listCache))?.items.map(({ n }) => n)).toEqual([1, 2, 3, 4]);
  await expect(refs.resolveChat('5')).rejects.toMatchObject({ code: 'USAGE',
    message: 'There is no chat #5 in the last list (it has 4).' });

  await cache('search', search[0]!);
  expect(await refs.resolveChat('2')).toEqual(search[1]);
  expect(requests.some(({ args }) => args?.cursor === '1' && args.query === 'Beat' && args.numItems === 20)).toBe(true);
  expect((await readListCache(storage.listCache))?.items.map(({ n, id }) => [n, id])).toEqual([[1, search[0]!.id], [2, search[1]!.id]]);

  await cache('search', search[0]!, 24 * 60 * 60 * 1000);
  expect(await refs.resolveChat('1')).toEqual(recent[0]);
  expect((await readListCache(storage.listCache))?.mode).toBe('recent');
  if (process.platform !== 'win32') expect((await stat(storage.listCache)).mode & 0o777).toBe(0o600);

  expect(await refs.resolveChat(search[1]!.id)).toEqual(search[1]);
  await expect(refs.resolveChat('invalid!')).rejects.toMatchObject({ code: 'USAGE', message: 'Not a chat id or list number: invalid!' });
  await expect(refs.resolveChat('1234567890')).rejects.toMatchObject({ code: 'USAGE' });
  await expect(refs.resolveChat('no-such-chat')).rejects.toMatchObject({ code: 'USAGE',
    message: "No such chat (or it isn't yours): no-such-chat" });
});

test('number resolution stops after ten pages and saves the next cursor', async () => {
  const { listCache } = await tmp();
  const listThreads = vi.fn(async ({ cursor }: { cursor?: string }) => ({
    page: [{ id: 'thread-' + (cursor ?? '0'), title: 'Chat', createdAt: 0, updatedAt: 0, isLive: false }],
    isDone: false, cursor: String(Number(cursor ?? 0) + 1),
  }));
  const refs = new ChatReferences({ listThreads, searchThreads: vi.fn(), getThread: vi.fn() }, listCache);
  await expect(refs.resolveChat('9999')).rejects.toMatchObject({ code: 'USAGE',
    message: 'There is no chat #9999 in the last list (it has 10).' });
  expect(listThreads).toHaveBeenCalledTimes(10);
  expect(listThreads).toHaveBeenLastCalledWith({ cursor: '9', numItems: 20 });
  expect((await readListCache(listCache))?.cursor).toBe('10');
});

test('search pagination rejects a repeated cursor and preserves the previous numbering', async () => {
  const { listCache } = await tmp();
  const [thread] = (await result<{ page: Thread[] }>('thread-search')).page;
  const previous = { mode: 'search', query: 'Beat', cursor: '1', isDone: false, savedAt: new Date().toISOString(), items: [
    { n: 1, id: thread!.id, title: thread!.title, updatedAt: thread!.updatedAt },
  ] } as const;
  await writeFile(listCache, JSON.stringify(previous));
  const searchThreads = vi.fn(async () => ({ page: [thread!], isDone: false, cursor: '1' }));
  const refs = new ChatReferences({ listThreads: vi.fn(), searchThreads, getThread: vi.fn() }, listCache);
  await expect(refs.resolveChat('2')).rejects.toMatchObject({ code: 'SITE_CHANGED', message: 'Chat pagination did not advance.' });
  expect(searchThreads).toHaveBeenCalledExactlyOnceWith('Beat', 20, '1');
  expect(await readListCache(listCache)).toEqual(previous);
});

test('history fixture renders tools, exact cost and only the requested messages', async () => {
  const messages = await result<Message[]>('thread-messages-tools');
  const { page } = await result<{ page: Thread[] }>('thread-list');
  const thread = page[2]!;
  const now = new Date(messages[0]!.createdAt + 300_000);
  const clock = new Date(messages[0]!.createdAt).toTimeString().slice(0, 5);
  expect(renderHistory(thread, messages, { now })).toEqual([
    `${thread.title} · ${thread.id} · 2 messages · updated 4 min ago`,
    `── you · ${clock} ──`, messages[0]!.parts[0]!.text,
    `── Gemini 3.1 Flash Lite · ${clock} · $0.0021 · 8085 tok ──`,
    '· write_file notes/hello.txt', '· write_file calc.py', '· present_files notes/hello.txt, calc.py', 'Done.',
  ]);
  const last = renderHistory(thread, messages, { now, limit: 1 });
  expect(last[1]).toBe('… 1 earlier messages hidden (use --history or --all)');
  expect(last.join('\n')).not.toMatch(/you ·|turn_context/);
  expect(historyJson(thread, messages)).toMatchObject({ thread, total: 2, shown: 2, messages: [
    { id: messages[0]!.id, role: 'user', createdAt: new Date(messages[0]!.createdAt).toISOString(), model: null, usd: null,
      tokens: { prompt: null, completion: null, reasoning: null, total: null }, incomplete: false, tools: [] },
    { id: messages[1]!.id, role: 'assistant', model: 'Gemini 3.1 Flash Lite', usd: 0.002134, text: 'Done.',
      tokens: { prompt: 7995, completion: 90, reasoning: 0, total: 8085 }, incomplete: false, tools: [
        { name: 'write_file', input: { path: 'notes/hello.txt', content: 'hello from kai' }, state: 'output-available' },
        { name: 'write_file', input: { path: 'calc.py' }, state: 'output-available' },
        { name: 'present_files', input: { paths: ['notes/hello.txt', 'calc.py'] }, state: 'output-available' },
      ] },
  ] });
  expect(JSON.stringify(historyJson(thread, messages))).not.toMatch(/turnContext|turn_context|rawUsage|output":/);
});

test('history truncation, reasoning and incomplete output respect options and preserve JSON text', async () => {
  const [thread] = (await result<{ page: Thread[] }>('thread-list')).page;
  const [, fixtureAssistant] = await result<Message[]>('thread-messages-tools');
  const textPart = (text: string) => ({ type: 'text', text });
  const render = (text: string, full?: boolean) => renderMessages([{ ...fixtureAssistant!, parts: [textPart(text)] }], { full });
  const text = (lines: number) => Array.from({ length: lines }, () => 'x').join('\n');
  expect(render(text(40)).slice(1)).toEqual([text(40)]);
  expect(render(text(41)).slice(1)).toEqual([text(20), '[… 21 more lines, 42 more characters: use --full]']);
  expect(render('x'.repeat(4000)).slice(1)).toEqual(['x'.repeat(4000)]);
  expect(render('x'.repeat(4001)).slice(1)).toEqual(['x'.repeat(1000), '[… 0 more lines, 3001 more characters: use --full]']);
  expect(render(text(41), true).slice(1)).toEqual([text(41)]);

  const assistant: Message = { ...fixtureAssistant!, metadata: { modelId: 'opus', usdMicros: 693064, incomplete: true }, parts: [
    { type: 'reasoning', text: '' }, { type: 'reasoning', text: 'first\nsecond' }, { type: 'step-start' },
    { type: 'tool-read_file', state: 'input-available', input: { path: 'test.txt' } }, textPart(text(41)),
  ] };
  expect(renderMessages([assistant]).join('\n')).not.toContain('first');
  const shown = renderMessages([assistant], { reasoning: true, style: { bold: text => '*' + text, dim: text => '_' + text } });
  expect(shown[0]).toMatch(/^\*── opus · .+ · \$0.6931 ──$/u);
  expect(shown.slice(1, 3)).toEqual(['_  first\n  second', '_· read_file test.txt (input-available)']);
  expect(shown.at(-1)).toBe('_(cut off at the output limit)');
  expect(historyJson(thread!, [assistant]).messages[0]).not.toHaveProperty('reasoning');
  expect(historyJson(thread!, [assistant], 1, true).messages[0]).toMatchObject({ text: text(41), reasoning: 'first\nsecond' });
});

test('exact usage prefers stream and proposed IDs, then the last assistant at or after the start', async () => {
  const [, assistant] = await result<Message[]>('thread-messages-tools');
  const messages: Message[] = ['sse', 'proposed', 'older', 'newest'].map((messageId, index) => ({
    ...assistant!, messageId, createdAt: 1000 + index, metadata: { usdMicros: index },
  }));
  expect(exactUsage(messages, ['sse', 'proposed'], 1)).toMatchObject({ usdMicros: 0 });
  expect(exactUsage(messages, [null, 'proposed'], 1009)).toMatchObject({ usdMicros: 1 });
  expect(exactUsage(messages, ['missing'], 1003)).toMatchObject({ usdMicros: 3 });
  expect(exactUsage(messages, ['missing'], 1004)).toBeNull();
});

async function capture(fn: () => Promise<number>) {
  let stdout = '';
  let stderr = '';
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(value => { stdout += String(value); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(value => { stderr += String(value); return true; });
  try { return { exit: await fn(), stdout, stderr }; }
  finally { out.mockRestore(); err.mockRestore(); }
}

test('list and show commands share the numbered search cache and write no request history', async () => {
  const { storage, fetcher, search, recent } = await fakeSite();
  vi.stubGlobal('fetch', fetcher);
  const opts = { limit: 1, json: true };
  await expect(listCommand({ ...opts, more: true }, signal())).rejects.toMatchObject({ code: 'USAGE', message: 'Run kai list first.' });
  expect(fetcher).not.toHaveBeenCalled();
  const first = await capture(() => listCommand(opts, signal()));
  expect(JSON.parse(first.stdout)).toEqual({ mode: 'recent', query: null, more: true, items: [{
    n: 1, id: recent[0]!.id, title: recent[0]!.title, updatedAt: new Date(recent[0]!.updatedAt).toISOString(),
    createdAt: new Date(recent[0]!.createdAt).toISOString(), pinned: null, isLive: false,
  }] });
  const searched = await capture(() => listCommand({ ...opts, search: 'Beat' }, signal()));
  expect(JSON.parse(searched.stdout)).toMatchObject({ mode: 'search', query: 'Beat', items: [{ n: 1, id: search[0]!.id }], more: true });
  const continued = await capture(() => listCommand({ ...opts, more: true }, signal()));
  expect(JSON.parse(continued.stdout)).toMatchObject({ mode: 'search', query: 'Beat', items: [{ n: 2, id: search[1]!.id }], more: false });
  expect((await capture(() => listCommand({ limit: 1, more: true }, signal()))).stdout).toBe('No more chats.\n');
  const shown = await capture(() => showCommand('2', { history: 1, json: true }, signal()));
  expect(shown.exit).toBe(0);
  expect(JSON.parse(shown.stdout)).toMatchObject({ thread: { id: search[1]!.id }, total: 2, shown: 1,
    messages: [{ role: 'assistant', text: 'Done.' }] });
  await expect(stat(storage.history)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('list fills a large limit without skipping rows, then continues numbering on --more', async () => {
  const { storage, fetcher, requests } = await fakeSite({ extraChats: 80 });
  vi.stubGlobal('fetch', fetcher);
  const first = await capture(() => listCommand({ limit: 75, json: true }, signal()));
  expect(JSON.parse(first.stdout)).toMatchObject({ more: true });
  expect(JSON.parse(first.stdout).items).toHaveLength(75);
  expect(requests.filter(({ args }) => (args?.numItems ?? 0) > 2).map(({ args }) => args)).toEqual([
    { numItems: 50 }, { numItems: 25, cursor: '50' },
  ]);
  const following = await capture(() => listCommand({ limit: 20, more: true, json: true }, signal()));
  expect(JSON.parse(following.stdout)).toMatchObject({ more: false, items: [
    ...Array.from({ length: 9 }, (_, index) => expect.objectContaining({ n: index + 76, id: 'fixture-chat-' + (index + 71) })),
  ] });
  expect((await readListCache(storage.listCache))?.items).toHaveLength(84);
});

test('human list fits the title to the terminal width and keeps the full ID and plain NO_COLOR output', async () => {
  const { fetcher, recent } = await fakeSite();
  vi.stubGlobal('fetch', fetcher);
  vi.stubEnv('NO_COLOR', '');
  recent[0] = { ...recent[0]!, title: 'Longest title in the entire chat list', pinned: true, isLive: true };
  const stdout = process.stdout;
  const tty = Object.getOwnPropertyDescriptor(stdout, 'isTTY');
  const columns = Object.getOwnPropertyDescriptor(stdout, 'columns');
  Object.defineProperties(stdout, { isTTY: { configurable: true, value: true }, columns: { configurable: true, value: 53 } });
  try {
    const list = await capture(() => listCommand({ limit: 1 }, signal()));
    const [header, row] = list.stdout.trimEnd().split('\n');
    expect(header).toMatch(/^  #  updated +title +id$/u);
    expect(row).toContain('● ★ ');
    expect(row).toContain('…  ' + recent[0].id);
    expect(row).toHaveLength(53);
    expect(list.stderr).toBe('More: kai list --more\n');
    const history = await capture(() => showCommand('1', { history: 1 }, signal()));
    expect(history.stdout).toContain('1 earlier messages hidden');
    expect(history.stdout).not.toContain('\x1b');
  } finally {
    if (tty) Object.defineProperty(stdout, 'isTTY', tty);
    else Reflect.deleteProperty(stdout, 'isTTY');
    if (columns) Object.defineProperty(stdout, 'columns', columns);
    else Reflect.deleteProperty(stdout, 'columns');
  }
});

test('relative times use the specified buckets', () => {
  const now = new Date(2026, 10, 23, 21, 7);
  const earlier = (minutes: number) => now.getTime() - minutes * 60_000;
  expect([0, 5, 180, 1440, 4320, 10080].map(minutes => relativeTime(earlier(minutes), now)))
    .toEqual(['just now', '5 min ago', '3 h ago', 'yesterday', 'Fri 21:07', '2026-11-16']);
});
