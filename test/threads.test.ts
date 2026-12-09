import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createColors } from 'picocolors';
import { basicTestStyle } from './render-style.js';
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
import { ChatReferences, newChatList, readListCache } from '../src/util/chatref.js';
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

type StaleReply = 404 | 'malformed' | 'unknown-id' | 'ordinary-500';

async function fakeSite({ single = false, empty = false, extraChats = 0, requireQuery = false, workspaceHints = false } = {}) {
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
  let stale: StaleReply | undefined;
  let workspaceStale = false;
  let workspaceAvailable = workspaceHints;
  const emptyCandidates = ['50', '51', '52'].map(prefix => prefix.padEnd(64, '0'));
  let blockedProbe: 401 | 403 | 'network' | undefined;
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const payload = url.searchParams.get('payload');
    const args = payload ? (fromJSON(JSON.parse(payload)) as { data: (typeof requests)[number]['args'] }).data : undefined;
    requests.push({ path, args });
    const messagesId = stale ? id('8') : ids.messages;
    const workspaceId = workspaceStale ? id('0') : ids.workspaceFiles;
    if (path === '/chat') return new Response(`<script type="module" src="/assets/index-${stale || workspaceStale ? 'two' : 'one'}.js"></script>`);
    if (path.startsWith('/assets/index-')) {
      const all = [ids.quota, ids.estimates, ids.economy, ids.settings, ids.threadList, ids.threadSearch,
        ids.thread, messagesId, workspaceId, ...(workspaceHints ? emptyCandidates : [ids.unavailable])]
        .filter(hash => !single || hash !== ids.threadSearch);
      return new Response(all.map(hash => 'X=pe({method:`GET`}).handler(de(`' + hash + '`))').join(';'));
    }
    expect(new Headers(init?.headers).get('referer')).toBe(SITE + '/chat');
    expect(new Headers(init?.headers).get('x-tsr-serverfn')).toBe('true');
    const hash = path.split('/').at(-1);
    if (hash === ids.quota) return new Response(quota);
    if (hash === ids.estimates) return new Response(estimates);
    if (hash === ids.economy) return new Response(economy);
    if (hash === ids.settings) return response({ defaultModelId: 'm', coreAIProviders: {} });
    if (stale && hash === ids.messages) {
      if (stale === 404) return new Response(null, { status: 404 });
      if (stale === 'malformed') return response({ messages });
      return Response.json({ status: 500, unhandled: stale === 'unknown-id', message: 'HTTPError' }, { status: 500 });
    }
    if (args?.numItems !== undefined && (hash === ids.threadList || hash === ids.threadSearch)) {
      if (hash === ids.threadSearch && requireQuery && args.query === undefined) {
        return Response.json(toJSON({ result: undefined, error: new Error('query is required') }).t);
      }
      const source = empty ? [] : hash === ids.threadList || args.query === undefined ? recent.page
        : args.query.toLowerCase() === 'beat' ? search.page
          : recent.page.map(thread => ({ ...thread, title: thread.title.toLowerCase() }))
            .filter(thread => thread.title.includes(args.query!.toLowerCase()));
      const offset = Number(args.cursor ?? 0);
      const end = offset + args.numItems;
      return response({ page: source.slice(offset, end), isDone: end >= source.length,
        continueCursor: end >= source.length ? '' : String(end) });
    }
    if (args?.threadId !== undefined) {
      if (hash === ids.thread && blockedProbe) {
        if (blockedProbe === 'network') throw new TypeError('Connection failed');
        return new Response(null, { status: blockedProbe });
      }
      if (hash === ids.thread) return response([...recent.page, ...search.page].find(thread => thread.id === args.threadId) ?? null);
      if (hash === messagesId) return response(messages.map(message => ({ ...message, threadId: args.threadId })));
      if (workspaceStale && hash === ids.workspaceFiles) return new Response(null, { status: 404 });
      if (hash === workspaceId) {
        return response(!workspaceHints || (workspaceAvailable && args.threadId === fileChat.id) ? workspace : []);
      }
      if (workspaceHints && emptyCandidates.includes(hash)) return response([]);
    }
    return new Response(null, { status: 500 });
  });
  const warn = vi.fn();
  const http = () => new Http(session, signal(), fetcher);
  const discovery = () => new Discovery(storage.endpoints, http(), warn);
  return { discovery, http, storage, requests, warn, fileChat, fetcher, recent: recent.page, search: search.page,
    redeploy: (failure: StaleReply) => { stale = failure; },
    blockProbe: (failure: typeof blockedProbe) => { blockedProbe = failure; },
    redeployWorkspace: () => { workspaceStale = true; },
    setWorkspaceAvailable: (available: boolean) => { workspaceAvailable = available; } };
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

test('finds search that requires a query using the longest Unicode word from the first usable title', async () => {
  const { discovery, requests, recent, warn } = await fakeSite({ requireQuery: true });
  recent[0] = { ...recent[0]!, title: '42 AI' };
  recent[1] = { ...recent[1]!, title: 'déjà PÂTISSERIE' };
  const instance = discovery();
  const threads = new Threads(instance);
  await threads.listThreads({ numItems: 3 });
  expect((await instance.endpoints()).fns.threadSearch).toBe(ids.threadSearch);
  expect(requests.filter(({ path }) => path.endsWith(ids.threadSearch)).map(({ args }) => args)).toEqual([
    undefined, { numItems: 2 }, { threadId: recent[0]!.id }, { query: 'PÂTISSERIE', numItems: 2 },
  ]);
  expect(warn).not.toHaveBeenCalled();
});

test.each([undefined, 1])('upgrades a completed v1 probe exactly once (version %s)', async threadProbeVersion => {
  const { storage, discovery, recent, requests } = await fakeSite({ requireQuery: true });
  const base = await discovery().endpoints();
  const fns = { ...base.fns, threadList: ids.threadList, messages: ids.messages, thread: ids.thread };
  await writeFile(storage.endpoints, JSON.stringify({ ...base, fns, threadProbed: true, threadProbeVersion }));
  requests.length = 0;
  await new Threads(discovery()).getThread(recent[0]!.id);
  expect((await getCachedEndpoints(storage.endpoints))).toMatchObject({
    fns: { ...fns, threadSearch: ids.threadSearch }, threadProbeVersion: 2, threadProbed: true,
  });
  expect(requests.filter(({ path, args }) => path.endsWith(ids.threadSearch) && args?.query === 'Confirmation')).toHaveLength(1);
  expect(requests.filter(({ args }) => !args)).toEqual([]);
  requests.length = 0;
  await new Threads(discovery()).getThread(recent[0]!.id);
  expect(requests).toEqual([{ path: '/_serverFn/' + ids.thread, args: { threadId: recent[0]!.id } }]);
});

test.each([401, 403, 'network'] as const)('retries unresolved kinds after a failed probe (%s)', async failed => {
  const { storage, discovery, fileChat, blockProbe, requests } = await fakeSite({ requireQuery: true });
  blockProbe(failed);
  await new Threads(discovery()).listThreads({ numItems: 3 });
  const incomplete = await getCachedEndpoints(storage.endpoints);
  expect(incomplete).toMatchObject({ threadProbeVersion: 2, fns: { threadList: ids.threadList, threadSearch: ids.threadSearch } });
  expect(incomplete?.threadProbed).toBeUndefined();
  expect(incomplete?.fns.thread).toBeUndefined();

  blockProbe(undefined);
  requests.length = 0;
  expect(await new Threads(discovery()).getThread(fileChat.id)).toEqual(fileChat);
  expect(requests.some(({ path, args }) => path.endsWith(ids.thread) && args?.numItems === 2)).toBe(true);
  expect(requests.some(({ path }) => path.endsWith(ids.threadSearch) || path.endsWith(ids.messages))).toBe(false);
  expect(await getCachedEndpoints(storage.endpoints)).toMatchObject({ threadProbed: true, fns: { thread: ids.thread } });
});

test.each([false, true])('an empty account reports no chats or search matches (requires query: %s)', async requireQuery => {
  const { discovery, requests, fileChat, fetcher, storage } = await fakeSite({ empty: true, requireQuery });
  const threads = new Threads(discovery());
  expect(await threads.listThreads({ numItems: 20 })).toEqual({ page: [], isDone: true, cursor: null });
  for (const fn of [threads.getThread.bind(threads), threads.getMessages.bind(threads)]) {
    await expect(fn(fileChat.id)).rejects.toMatchObject({ exitCode: 1, message: 'No chats yet; start one first.' });
  }
  vi.stubGlobal('fetch', fetcher);
  expect(await capture(() => listCommand({ limit: 20, search: 'Beat' }, signal()))).toEqual({
    exit: 0, stdout: 'No chats match "Beat".\n', stderr: '',
  });
  expect((await getCachedEndpoints(storage.endpoints))?.fns.threadSearch).toBeUndefined();
  expect(requests.some(({ args }) => args?.threadId)).toBe(false);
});

test.each([404, 'malformed', 'unknown-id'] as const)('repairs cached thread functions after a %s result', async failure => {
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

test('an ordinary HTTP 500 does not rediscover cached thread functions', async () => {
  const { discovery, requests, fileChat, redeploy } = await fakeSite();
  await new Threads(discovery()).getMessages(fileChat.id);
  requests.length = 0;
  redeploy('ordinary-500');
  await expect(new Threads(discovery()).getMessages(fileChat.id)).rejects.toMatchObject({
    code: 'API_ERROR', message: 'Server function failed (HTTP 500).',
  });
  expect(requests).toEqual([{ path: '/_serverFn/' + ids.messages, args: { threadId: fileChat.id } }]);
});

test('thread-triggered rediscovery reports an unauthorized quota probe without session recovery', async () => {
  const { storage, http, fileChat, fetcher, requests, discovery } = await fakeSite();
  const { candidates: _candidates, ...legacy } = await discovery().endpoints();
  await writeFile(storage.endpoints, JSON.stringify(legacy));
  requests.length = 0;
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation((input, init) => new URL(String(input)).pathname.endsWith(ids.quota)
    ? Promise.resolve(new Response(null, { status: 401 })) : transport(input, init));
  const client = http();
  const recover = vi.spyOn(client, 'recoverSession');
  await expect(new Threads(new Discovery(storage.endpoints, client)).getThread(fileChat.id))
    .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(recover).not.toHaveBeenCalled();
  expect(requests.filter(({ path }) => path === '/chat')).toHaveLength(1);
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

test.each(['recent', 'missing', 'stale'] as const)('number resolution refuses a replacement during a fetch (%s)', async initial => {
  const { storage, recent, search } = await fakeSite();
  const getThread = vi.fn();
  const searchThreads = vi.fn(async () => ({ page: [search[0]!], isDone: true, cursor: null }));
  const listThreads = vi.fn();
  const refs = new ChatReferences({ listThreads, searchThreads, getThread }, storage.listCache);
  const replacement = new ChatReferences({ listThreads, searchThreads, getThread }, storage.listCache);
  if (initial !== 'missing') await writeFile(storage.listCache, JSON.stringify({
    mode: 'recent', query: null, generation: 'A', cursor: '1', isDone: false,
    savedAt: new Date(Date.now() - (initial === 'stale' ? 25 * 60 * 60 * 1000 : 0)).toISOString(),
    items: [{ n: 1, ...recent[0] }],
  }));
  let replacementContents: string | undefined;
  listThreads.mockImplementation(async () => {
    await replacement.pageList(newChatList('Beat'), 1);
    replacementContents = await readFile(storage.listCache, 'utf8');
    return { page: [recent[1]!], isDone: true, cursor: null };
  });
  const n = initial === 'recent' ? '2' : '1';
  await expect(refs.resolveChat(n)).rejects.toMatchObject({
    code: 'USAGE', message: `The chat list changed while resolving #${n}. Run kai list again.`,
  });
  expect(getThread).not.toHaveBeenCalled();
  expect(await readFile(storage.listCache, 'utf8')).toBe(replacementContents);
  expect(await readListCache(storage.listCache)).toMatchObject({ mode: 'search', generation: expect.any(String) });
  expect((await readListCache(storage.listCache))?.generation).not.toBe('A');
});

test('list --more prints fetched rows and a warning when a replacement wins the cache race', async () => {
  const { storage, fetcher, recent, search } = await fakeSite();
  vi.stubGlobal('fetch', fetcher);
  await capture(() => listCommand({ limit: 1, json: true }, signal()));
  const first = await readListCache(storage.listCache);
  const replacement = new ChatReferences({ listThreads: vi.fn(), getThread: vi.fn(),
    searchThreads: async () => ({ page: [search[0]!], isDone: true, cursor: null }),
  }, storage.listCache);
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname.endsWith(ids.threadList)) await replacement.pageList(newChatList('Beat'), 1);
    return transport(input, init);
  });

  const more = await capture(() => listCommand({ limit: 1, more: true, json: true }, signal()));
  expect(more.exit).toBe(0);
  expect(JSON.parse(more.stdout)).toMatchObject({ mode: 'recent', items: [{ n: 2, id: recent[1]!.id }] });
  expect(more.stderr).toContain('The cache was not updated.');
  const saved = await readListCache(storage.listCache);
  expect(saved).toMatchObject({ mode: 'search', items: [{ n: 1, id: search[0]!.id }] });
  expect(saved?.generation).not.toBe(first?.generation);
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
  expect(last[1]).toBe('… 1 earlier message hidden (use --history or --all)');
  expect(renderHistory(thread, messages.slice(0, 1), { now })[0]).toContain(' · 1 message · ');
  expect(renderHistory(thread, [...messages, messages[0]!], { now, limit: 1 })[1]).toContain('2 earlier messages hidden');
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

test('show distinguishes saved site errors, empty answers and output limits in all views', async () => {
  const { fileChat, fetcher } = await fakeSite();
  const secret = 'fake-show-token';
  vi.stubEnv('KAI_PASSWORD', secret);
  vi.stubEnv('NO_COLOR', '1');
  const http = new Http(new SessionStore('unused'), signal());
  const redact = http.redact.bind(http);
  const error = (detail: unknown) => ({ type: 'error', error: detail });
  const cases = [
    { parts: [error({ code: 'fixture-error', message: 'Stream broke' })], metadata: { incomplete: true },
      note: '(stopped by a site error: Stream broke)', error: { code: 'fixture-error', message: 'Stream broke' } },
    { parts: [error({ message: 'Ignore me' }), error({ code: 12, message: '  ' })],
      note: '(stopped by a site error)', error: { code: null, message: '  ' } },
    { parts: [error({ message: 'Connection dropped' })], metadata: { incomplete: false },
      note: '(stopped by a site error: Connection dropped)', error: { code: null, message: 'Connection dropped' } },
    { parts: [error({ message: 'First line\n' + secret })], note: '(stopped by a site error: First line [redacted])',
      error: { code: null, message: 'First line\n[redacted]' } },
    { parts: [], note: '(no answer was saved)', error: null },
    { parts: [], metadata: {}, note: '(no answer was saved)', error: null },
    { parts: [], metadata: null, note: '(no answer was saved)', error: null },
    { parts: [{ type: 'text', text: 'Partial' }], metadata: { incomplete: true },
      note: '(cut off at the output limit)', error: null },
  ];
  const messages: Message[] = cases.map(({ parts, metadata }, index) => ({
    id: 'fake-record-' + index, messageId: 'fake-message-' + index, role: 'assistant',
    createdAt: fileChat.updatedAt, updatedAt: fileChat.updatedAt, parts,
    ...(metadata === undefined ? {} : { metadata }),
  }));
  const transport = fetcher.getMockImplementation()!;
  const otherRoles: Message[] = (['user', 'system'] as const).map(role => ({
    ...structuredClone(messages[0]!), id: 'fake-' + role, messageId: 'fake-msg-' + role, role,
  }));
  fetcher.mockImplementation(async (url, init) => new URL(String(url)).pathname.endsWith(ids.messages)
    ? response([...messages, ...otherRoles]) : transport(url, init));
  vi.stubGlobal('fetch', fetcher);
  const run = await capture(() => showCommand(fileChat.id, { all: true, json: true }, signal()));
  expect(run.exit).toBe(0);
  expect(JSON.parse(run.stdout).messages.map((message: { error: unknown; incomplete: boolean }) =>
    [message.error, message.incomplete])).toEqual([
    ...cases.map(item => [item.error, item.metadata?.incomplete === true]), [null, true], [null, false],
  ]);
  for (const [index, message] of messages.entries()) {
    const expected = cases[index]!.note;
    expect(renderMessages([message], { redact }).at(-1)).toBe(expected);
    expect(renderHistory(fileChat, [message], { redact, terminal: { width: 100, hint: '--reasoning' } }).at(-1)).toBe(expected);
  }
});

test.each(['plain', 'terminal'])('show %s redacts a secret completed by the error note', view => {
  const http = new Http(new SessionStore('unused'), signal());
  http.hide('fake-token)');
  const time = Date.UTC(2026, 0, 1);
  const thread: Thread = { id: 'fake-thread', title: 'Fixture', createdAt: time, updatedAt: time, isLive: false };
  const message: Message = { id: 'fake-answer', messageId: 'fake-answer', role: 'assistant', createdAt: time,
    parts: [{ type: 'error', error: { message: 'fake-token' } }] };
  const terminal = view === 'terminal' ? { width: 100, hint: '--reasoning' } : undefined;
  expect(renderHistory(thread, [message], { redact: http.redact.bind(http), terminal }).at(-1))
    .toBe('(stopped by a site error: [redacted]');
});

test('terminal history redacts secrets completed by the body bar and both headers', async () => {
  const { fileChat } = await fakeSite();
  const createdAt = new Date(2026, 0, 2, 10, 30).getTime();
  const user: Message = { role: 'user', id: 'fake-user', messageId: 'fake-user', createdAt, updatedAt: createdAt,
    parts: [{ type: 'text', text: 'fake-body' }] };
  const assistant: Message = { ...user, role: 'assistant', id: 'fake-answer', messageId: 'fake-answer',
    modelId: 'fake-model', parts: [{ type: 'text', text: 'Visible' }] };
  const http = new Http(new SessionStore('unused'), signal());
  for (const secret of ['▌ fake-body', '▌ you · 10:30', 'fake-model · 10:30']) http.hide(secret);
  const rows = renderHistory(fileChat, [user, assistant], { now: new Date(createdAt),
    redact: http.redact.bind(http), terminal: { width: 100, hint: '--reasoning' } });
  expect(rows.slice(1)).toEqual(['[redacted]', '[redacted]', '', expect.stringContaining('[redacted]'), 'Visible']);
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

test('getMessages accepts arbitrary system metadata and updatedAt but still validates conversational metadata', async () => {
  const { discovery, fileChat, fetcher } = await fakeSite();
  const saved = (role: string, id: string, createdAt: number) => ({
    id, role, messageId: id, threadId: fileChat.id, type: 'chat', createdAt, updatedAt: createdAt + 100,
    parts: [{ type: 'text', text: 'Placeholder' }],
  });
  const badMetadata = { promptTokens: 'bad' };
  const compacted = [saved('user', 'u1', 1_000), saved('assistant', 'a1', 2_000), {
    ...saved('system', 's1', 6_000), metadata: {
      ...badMetadata, compactionModelId: 'fixture-model', compactedThroughMessageId: 'a1',
      compactedThroughCreatedAt: 2_000.5, compactionSourceMessageIds: ['u1', 'a1'], compactionSourceMessageCount: 2,
    },
  }, saved('user', 'u2', 4_000), { ...saved('assistant', 'a2', 5_000), updatedAt: 'invalid time' }];
  let messages: unknown[] = compacted;
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname.endsWith(ids.messages)
    ? response(messages) : transport(input, init));
  const threads = new Threads(discovery());
  await expect(threads.getMessages(fileChat.id)).resolves.toEqual(compacted);
  messages = [{ ...saved('system', 's2', 7_000), metadata: 'opaque site metadata' }];
  await expect(threads.getMessages(fileChat.id)).resolves.toEqual(messages);
  for (const role of ['user', 'assistant']) {
    messages = [{ ...saved(role, 'bad', 1_000), metadata: badMetadata }];
    await expect(threads.getMessages(fileChat.id)).rejects.toMatchObject({ code: 'SITE_CHANGED' });
  }
});

test.each([
  [{ compactedThroughMessageId: 'a1', compactionSourceMessageCount: 7, compactionSourceMessageIds: ['u1', 'a1'] },
    '(summary of 7 earlier messages)'],
  [{ compactionSourceMessageCount: 1.5, compactionSourceMessageIds: ['u1', 'a1'] }, '(summary of 2 earlier messages)'],
  [{ compactionSourceMessageIds: ['u1', 1] }, '(summary of earlier messages)'],
  [{ compactionModelId: 'model-without-compaction-marker' }, '(site message)'],
] as const)('show uses list order and one system line with metadata %j', async (metadata, line) => {
  const { fetcher, fileChat } = await fakeSite();
  const message = (role: Message['role'], id: string, createdAt: number, text: string): Message => ({
    id, role, messageId: id, threadId: fileChat.id, type: 'chat', createdAt, updatedAt: createdAt + 100,
    parts: [{ type: 'text', text }],
  });
  const messages = [message('user', 'u1', 1_000, 'First prompt'), message('assistant', 'a1', 2_000, 'First answer'), {
    ...message('system', 's1', 6_000, 'Summary placeholder\nSecond summary line'),
    metadata: { ...metadata, compactedThroughCreatedAt: 2_000.5 },
  }, message('user', 'u2', 4_000, 'Second prompt'), message('assistant', 'a2', 5_000, 'Second answer')];
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname.endsWith(ids.messages)
    ? response(messages) : transport(input, init));
  vi.stubGlobal('fetch', fetcher);
  vi.stubEnv('NO_COLOR', '1');

  const full = await capture(() => showCommand(fileChat.id, { history: 3, full: true }, signal()));
  expect(full.exit).toBe(0);
  const lines = full.stdout.trimEnd().split('\n');
  expect(lines[0]).toContain(' · 4 messages · ');
  expect(lines[1]).toBe('… 1 earlier message hidden (use --history or --all)');
  expect(lines.slice(3)).toEqual(['First answer', line, expect.stringMatching(/^── you · /),
    'Second prompt', expect.stringMatching(/^── assistant · /), 'Second answer']);
  const recent = await capture(() => showCommand(fileChat.id, { history: 2 }, signal()));
  expect(recent.stdout).toContain('2 earlier messages hidden');
  expect(recent.stdout).not.toContain(line);
  const all = await capture(() => showCommand(fileChat.id, { history: 2, all: true }, signal()));
  expect(all.stdout.split('\n')).toContain(line);
  expect(all.stdout).toContain('First prompt');
  expect(all.stdout).not.toMatch(/hidden|Summary placeholder/);
  expect(renderMessages([messages[2]!], { style: { bold: text => text, dim: text => '_' + text } })).toEqual(['_' + line]);
});

test('show JSON includes system text and summary fields with conversational counts', async () => {
  const { fetcher, fileChat } = await fakeSite();
  const message = (role: Message['role'], id: string, createdAt: number, text: string): Message => ({
    id, role, messageId: id, threadId: fileChat.id, type: 'chat', createdAt, updatedAt: createdAt + 1,
    parts: [{ type: 'text', text }],
  });
  const summary = message('system', 's1', 6_000, 'Placeholder summary');
  summary.modelId = 'top-level-model';
  summary.metadata = { compactionModelId: 'fixture-model', compactedThroughMessageId: 'a1', compactedThroughCreatedAt: 2_000.5,
    compactionSourceMessageIds: ['u1', 'a1'], modelId: 'metadata-model', usdMicros: 123,
    promptTokens: 4, completionTokens: 2, reasoningTokens: 1, totalTokens: 6, incomplete: true };
  summary.parts.push({ type: 'tool-test' }, { type: 'reasoning', text: 'Internal placeholder' });
  const messages = [message('system', 'leading', 0, 'Leading site note'), message('user', 'u1', 1_000, 'Prompt one'),
    message('assistant', 'a1', 2_000, 'Answer one'), summary, message('user', 'u2', 4_000, 'Prompt two'),
    message('system', 's2', 7_000, 'Site note'), message('assistant', 'a2', 5_000, 'Answer two')];
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname.endsWith(ids.messages)
    ? response(messages) : transport(input, init));
  vi.stubGlobal('fetch', fetcher);
  const show = async (history: number, all?: boolean) => {
    const result = await capture(() => showCommand(fileChat.id, { history, all, json: true }, signal()));
    expect(result.exit).toBe(0);
    return JSON.parse(result.stdout);
  };
  const entry = (id: string, role: Message['role'], createdAt: number, text: string) => ({
    id, role, createdAt: new Date(createdAt).toISOString(), text, model: null, usd: null,
    tokens: { prompt: null, completion: null, reasoning: null, total: null }, incomplete: false, error: null, attachments: [], tools: [],
  });
  expect(await show(3)).toEqual({ thread: fileChat, total: 4, shown: 3, messages: [
    entry('a1', 'assistant', 2_000, 'Answer one'),
    { ...entry('s1', 'system', 6_000, 'Placeholder summary'), summary: true, summarizes: 2 },
    entry('u2', 'user', 4_000, 'Prompt two'),
    { ...entry('s2', 'system', 7_000, 'Site note'), summary: false, summarizes: null },
    entry('a2', 'assistant', 5_000, 'Answer two'),
  ] });
  expect((await show(10)).messages.map(({ id }: { id: string }) => id)).toEqual(['u1', 'a1', 's1', 'u2', 's2', 'a2']);
  expect((await show(10, true)).messages.map(({ id }: { id: string }) => id)).toEqual(['leading', 'u1', 'a1', 's1', 'u2', 's2', 'a2']);
  expect(historyJson(fileChat, [summary], 10)).toEqual({ thread: fileChat, total: 0, shown: 0, messages: [] });
  expect(historyJson(fileChat, [summary], undefined, true).messages[0]).toMatchObject({ reasoning: '', summarizes: 2 });
});

test('show attachments preserve part order, hide upload keys and count toward the terminal preview', async () => {
  const { fetcher, fileChat } = await fakeSite();
  const data = 'attachments/user_fake/1700000000000-00000000-0000-4000-8000-000000000000-paper.pdf';
  const first = { type: 'file', data, filename: 'paper.pdf', mimeType: 'application/pdf' };
  const second = { type: 'file', data, mediaType: 'text/plain' };
  const user: Message = { id: 'u1', messageId: 'u1', role: 'user', createdAt: 1_000,
    parts: [first, second, { type: 'text', text: 'Prompt' }] };
  const assistant: Message = { ...user, id: 'a1', messageId: 'a1', role: 'assistant', parts: [{ ...first }] };
  const system: Message = { ...user, id: 's1', messageId: 's1', role: 'system', parts: [{ ...first }] };
  const messages = [user, assistant, system];
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname.endsWith(ids.messages)
    ? response(messages) : transport(input, init));
  vi.stubGlobal('fetch', fetcher);
  const terminal = { width: 80, hint: '--reasoning' };
  const formatted = renderHistory(fileChat, messages, { terminal });
  expect(formatted.slice(2, 5)).toEqual(['▌ · attached paper.pdf', '▌ · attached file', '▌ Prompt']);
  expect(formatted.filter(line => line.includes('attached'))).toHaveLength(2);
  const raw = await capture(() => showCommand(fileChat.id, { history: 10, all: true, raw: true }, signal()));
  expect(raw.stdout).toContain('· attached paper.pdf\n· attached file\nPrompt\n');
  expect(raw.stdout.match(/attached/g)).toHaveLength(2);
  const json = await capture(() => showCommand(fileChat.id, { history: 10, all: true, json: true }, signal()));
  expect(JSON.parse(json.stdout).messages.map((message: { attachments: unknown }) => message.attachments)).toEqual([
    [{ filename: 'paper.pdf', mimeType: 'application/pdf' }, { filename: null, mimeType: 'text/plain' }],
    [{ filename: 'paper.pdf', mimeType: 'application/pdf' }], [],
  ]);
  for (const output of [formatted.join('\n'), raw.stdout, json.stdout]) expect(output).not.toContain(data);
  const many = { ...user, parts: [first, ...Array(39).fill({ type: 'text', text: 'row' }), second] };
  const preview = renderHistory(fileChat, [many], { terminal });
  expect(preview.slice(2)).toEqual(['▌ · attached paper.pdf', ...Array(19).fill('▌ row'), '[… 21 more lines: use --full]']);
  expect(renderHistory(fileChat, [many], { terminal, full: true }).at(-1)).toBe('▌ · attached file');
  const basic = basicTestStyle();
  expect(renderHistory(fileChat, [user], { terminal: { ...terminal, style: basic } })[2])
    .toBe(basic.user('▌') + ' ' + basic.dim('· attached paper.pdf'));
});

test('attachment metadata is cleaned and redacted as an assembled line', () => {
  const http = new Http(new SessionStore('unused'), signal());
  http.hide('private token');
  http.hide('attached x');
  const redact = (text: string) => http.redact(text);
  const user: Message = { id: 'u1', messageId: 'u1', role: 'user', createdAt: 0,
    parts: ['a\u0007\nb', '', '\u0007', 'private token', 'private\ntoken', 'x'].map(filename => ({ type: 'file', filename })) };
  const thread: Thread = { id: 'fake-thread', title: 'Files', createdAt: 0, updatedAt: 0, isLive: false };
  const expected = ['· attached a b', '· attached file', '· attached file',
    '· attached [redacted]', '· attached [redacted]', '· [redacted]'];
  expect(renderMessages([user], { redact }).slice(1)).toEqual(expected);
  expect(renderHistory(thread, [user], { redact, terminal: { width: 80, hint: '--reasoning' } }).slice(2))
    .toEqual(expected.map(line => '▌ ' + line));
});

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
  const generation = (await readListCache(storage.listCache))?.generation;
  expect(generation).toEqual(expect.any(String));
  const continued = await capture(() => listCommand({ ...opts, more: true }, signal()));
  expect(JSON.parse(continued.stdout)).toMatchObject({ mode: 'search', query: 'Beat', items: [{ n: 2, id: search[1]!.id }], more: false });
  expect((await readListCache(storage.listCache))?.generation).toBe(generation);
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

test.each([40, 120])('human list fits terminal width %s and keeps the full ID and plain NO_COLOR output', async width => {
  const { fetcher, recent } = await fakeSite();
  vi.stubGlobal('fetch', fetcher);
  vi.stubEnv('NO_COLOR', '');
  recent[0] = { ...recent[0]!, title: 'Longest title in the entire chat list '.repeat(4), pinned: true, isLive: true };
  const stdout = process.stdout;
  const tty = Object.getOwnPropertyDescriptor(stdout, 'isTTY');
  const columns = Object.getOwnPropertyDescriptor(stdout, 'columns');
  Object.defineProperties(stdout, { isTTY: { configurable: true, value: true }, columns: { configurable: true, value: width } });
  try {
    const list = await capture(() => listCommand({ limit: 1 }, signal()));
    const [header, row, second] = list.stdout.trimEnd().split('\n');
    expect(row).toContain('● ★ ');
    expect(row).toHaveLength(width);
    if (width < 70) {
      expect(header).toMatch(/^  #  updated +title$/u);
      expect(row).toMatch(/…$/u);
      expect(second).toBe('     ' + recent[0].id);
    } else {
      expect(header).toMatch(/^  #  updated +title +id$/u);
      expect(row).toContain('…  ' + recent[0].id);
      expect(second).toBeUndefined();
    }
    expect(list.stderr).toBe('More: kai list --more\n');
    const history = await capture(() => showCommand('1', { history: 1, raw: true }, signal()));
    expect(history.stdout).toContain('1 earlier message hidden');
    expect(history.stdout).not.toContain('\x1b');
  } finally {
    if (tty) Object.defineProperty(stdout, 'isTTY', tty);
    else Reflect.deleteProperty(stdout, 'isTTY');
    if (columns) Object.defineProperty(stdout, 'columns', columns);
    else Reflect.deleteProperty(stdout, 'columns');
  }
});

test.each([true, false])('show strips controls and redacts before clipping, with raw controls in JSON (TTY: %s)', async tty => {
  const { fetcher, fileChat, recent } = await fakeSite();
  const password = 'fixture:secret-across-the-clip';
  vi.stubEnv('KAI_PASSWORD', password);
  vi.stubEnv('NO_COLOR', undefined);
  vi.stubGlobal('fetch', fetcher);
  recent[2] = { ...fileChat, title: 'Chat\x1b[31mTitle\x1b[0m\x00' };
  const text = 'Visible\x1b]0;OSC-window-title\x07\x1b[2J\b\ttext\n' + 'x'.repeat(990) + password + 'x'.repeat(3100);
  const reasoning = 'First\x1b]8;;https://example.test/OSC-link\x1b\\ second\x1b[?25l\nthird\x1d';
  const [, assistant] = await result<Message[]>('thread-messages-tools');
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname.endsWith(ids.messages)
    ? response([{ ...assistant!, parts: [{ type: 'reasoning', text: reasoning }, { type: 'text', text }] }])
    : transport(input, init));
  const previous = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: tty });
  try {
    const human = await capture(() => showCommand(fileChat.id, { history: 1, reasoning: true, raw: true }, signal()));
    const plain = human.stdout;
    expect(plain).not.toContain('\x1b[');
    expect(plain).toContain('ChatTitle');
    expect(plain).toContain('Visible\ttext\n');
    expect(plain).toContain('  First second\n  third');
    expect(plain).toContain('[redacted]');
    expect(plain).not.toMatch(/\x1b|\x00|\x07|\x08|\x1d|OSC-|fixture:se/);
    const machine = await capture(() => showCommand(fileChat.id, { history: 1, reasoning: true, json: true }, signal()));
    expect(JSON.parse(machine.stdout)).toMatchObject({ thread: { title: recent[2]!.title },
      messages: [{ text: text.replace(password, '[redacted]'), reasoning }],
    });
  } finally {
    if (previous) Object.defineProperty(process.stdout, 'isTTY', previous);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
});

test('formatted show preserves message parser state through tool and reasoning parts and keeps raw and JSON title quotes', async () => {
  const { fetcher, recent, fileChat } = await fakeSite();
  vi.stubEnv('NO_COLOR', '1');
  vi.stubGlobal('fetch', fetcher);
  const title = '“Title”';
  recent[2] = { ...fileChat, title };
  const [, assistant] = await result<Message[]>('thread-messages-tools');
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname.endsWith(ids.messages)
    ? response([{ ...assistant!, role: 'user', parts: [{ type: 'text', text: '**user**\twords' }] },
      { ...assistant!, parts: [
        { type: 'text', text: '<think>\nprivate one' },
        { type: 'tool-read_file', input: { path: 'example\x1b[32m\nfile' }, state: 'output-available' },
        { type: 'text', text: 'private two</think>**answer**\n```\na' },
        { type: 'reasoning', text: 'structured reasoning' },
        { type: 'text', text: '**still code**\n```\n<thinking>closed</thinking>' },
      ] }]) : transport(input, init));
  const properties = { isTTY: true, columns: 90, rows: 24 };
  const previous = Object.keys(properties).map(key => [key, Object.getOwnPropertyDescriptor(process.stdout, key)] as const);
  for (const [key, value] of Object.entries(properties)) {
    Object.defineProperty(process.stdout, key, { configurable: true, value });
  }
  try {
    const show = (reasoning = false, raw = false, json = false) => capture(() =>
      showCommand(fileChat.id, { history: 2, reasoning, raw, json }, signal()));
    const hidden = (await show()).stdout;
    expect(hidden).toMatch(/^Title · /u);
    expect(hidden).toContain('▌ **user**    words\n\n── ');
    expect(hidden).toContain('· thinking hidden (use --reasoning to show it)\n· read_file example file\nanswer\n');
    expect(hidden.match(/thinking hidden/g)).toHaveLength(1);
    expect(hidden).toContain('  a\n  **still code**\n');
    expect(hidden).not.toMatch(/private|structured reasoning/u);
    const shown = (await show(true)).stdout;
    expect(shown).toContain('  private one\n· read_file example file\n  private two\nanswer\n');
    expect(shown).toContain('  a\n  structured reasoning\n  **still code**\n');
    expect((await show(false, true)).stdout.startsWith(title)).toBe(true);
    expect(JSON.parse((await show(false, false, true)).stdout).thread.title).toBe(title);
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
    expect((await show()).stdout).toBe((await show(false, true)).stdout);
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(process.stdout, key, descriptor);
      else Reflect.deleteProperty(process.stdout, key);
    }
  }
});

test('formatted history limits rendered rows and clips oversized rows before styling', async () => {
  const { fileChat } = await fakeSite();
  const [, assistant] = await result<Message[]>('thread-messages-tools');
  const text = 'a'.repeat(3997) + '👩‍💻' + 'tail';
  const colors = createColors(true);
  const style = basicTestStyle();
  const opts = { terminal: { width: 90, hint: '--reasoning', style } };
  const history = (body: string, full = false) =>
    renderHistory(fileChat, [{ ...assistant!, parts: [{ type: 'text', text: body }] }], { ...opts, full });
  const clipped = history('```\n' + text + '\n```');
  expect(clipped.at(-2)).toBe(colors.yellow('  ' + 'a'.repeat(3997) + '👩‍💻'));
  expect(clipped.at(-1)).toBe(colors.dim('[… 1 more lines, 4 more characters: use --full]'));
  expect(history('```\n' + text + '\n```', true).at(-1)).toBe(colors.yellow('  ' + text));
  const rows = history(Array.from({ length: 43 }, (_, i) => 'row ' + i).join('\n'));
  expect(rows.slice(-2)).toEqual(['row 19', colors.dim('[… 23 more lines: use --full]')]);
});

test('show reads display.longWords and wraps user rows only in formatted output', async () => {
  const { fetcher, fileChat } = await fakeSite();
  vi.stubEnv('NO_COLOR', '1');
  const url = 'https://example.com/' + 'x'.repeat(60);
  const filename = 'f'.repeat(45) + '.pdf';
  const user: Message = { id: 'fake-user', messageId: 'fake-user', role: 'user', createdAt: 0,
    parts: [{ type: 'file', filename }, { type: 'text', text: url }] };
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname.endsWith(ids.messages)
    ? response([user]) : transport(input, init));
  vi.stubGlobal('fetch', fetcher);
  await writeFile(paths().configFile, '{"display":{"longWords":"break"}}');
  const previous = ['isTTY', 'columns'].map(key => [key, Object.getOwnPropertyDescriptor(process.stdout, key)] as const);
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 41 });
  const show = (raw: boolean) => capture(() => showCommand(fileChat.id, { history: 1, raw }, signal()));
  try {
    const attachment = ['▌ · attached', '▌ ' + filename.slice(0, 38), '▌ ' + filename.slice(38)];
    const text = ['▌ ' + url.slice(0, 38), '▌ ' + url.slice(38, 76), '▌ ' + url.slice(76)];
    expect((await show(false)).stdout.trimEnd().split('\n').slice(-6)).toEqual([...attachment, ...text]);
    const raw = (await show(true)).stdout;
    expect(raw).toContain('· attached ' + filename + '\n' + url + '\n');
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
    expect((await show(false)).stdout).toBe(raw);
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(process.stdout, key, descriptor);
      else Reflect.deleteProperty(process.stdout, key);
    }
  }
});

test('formatted history draws a completed text-part table before later tools and reasoning', async () => {
  const { fileChat } = await fakeSite();
  const [, assistant] = await result<Message[]>('thread-messages-tools');
  const parts = [
    { type: 'text', text: '| A |\n| -- |\n| first |' },
    { type: 'tool-read_file', input: { path: 'sample.txt' }, state: 'output-available' },
    { type: 'reasoning', text: 'Reasoning' },
    { type: 'text', text: 'After' },
  ];
  const rows = renderHistory(fileChat, [{ ...assistant!, parts }], {
    reasoning: true, terminal: { width: 90, hint: '--reasoning' },
  });
  expect(rows.slice(2)).toEqual([
    '┌───────┐', '│ A     │', '├───────┤', '│ first │', '└───────┘',
    '· read_file sample.txt', '  Reasoning', 'After',
  ]);
});

test('formatted history draws an open display block at the end of its text part before a later tool', async () => {
  const { fileChat } = await fakeSite();
  const [, assistant] = await result<Message[]>('thread-messages-tools');
  const parts = [
    { type: 'text', text: 'Before\n\\[\nx^2 + y^2' },
    { type: 'tool-read_file', input: { path: 'sample.txt' }, state: 'output-available' },
    { type: 'text', text: '\\]\nAfter' },
  ];
  const rows = renderHistory(fileChat, [{ ...assistant!, parts }], { terminal: { width: 90, hint: '--reasoning' } });
  expect(rows.slice(2)).toEqual(['Before', '  x² + y²', '· read_file sample.txt', ']', 'After']);
});

test.each([
  { kind: 'multiline', secret: 'dummy-alpha\ndummy-omega', source: 'dummy-alpha\ndummy-omega' },
  { kind: 'tab-expanded', secret: 'dummy-alpha    dummy-omega', source: 'dummy-alpha\tdummy-omega' },
])('formatted show redacts $kind secrets in text, reasoning and user parts', async ({ kind, secret, source }) => {
  const { fetcher, fileChat } = await fakeSite();
  vi.stubEnv('KAI_PASSWORD', secret);
  vi.stubEnv('NO_COLOR', '1');
  vi.stubGlobal('fetch', fetcher);
  const [, assistant] = await result<Message[]>('thread-messages-tools');
  const transport = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname.endsWith(ids.messages)
    ? response([
      { ...assistant!, role: 'user', parts: [{ type: 'text', text: 'User ' + source }] },
      { ...assistant!, parts: [
        { type: 'reasoning', text: 'Reasoning ' + source },
        { type: 'text', text: 'Answer ' + source },
      ] },
    ]) : transport(input, init));
  const geometry = { isTTY: true, columns: 90 };
  const previous = Object.keys(geometry).map(key => [key, Object.getOwnPropertyDescriptor(process.stdout, key)] as const);
  for (const [key, value] of Object.entries(geometry)) {
    Object.defineProperty(process.stdout, key, { configurable: true, value });
  }
  try {
    const show = (raw: boolean) => capture(() => showCommand(fileChat.id, { all: true, reasoning: true, raw }, signal()));
    const formatted = await show(false);
    expect(formatted.exit).toBe(0);
    expect(formatted.stdout).toContain('▌ User [redacted]\n');
    expect(formatted.stdout).toContain('  Reasoning [redacted]\nAnswer [redacted]\n');
    expect(formatted.stdout).not.toMatch(/dummy-alpha|dummy-omega/u);
    if (kind === 'multiline') {
      const raw = await show(true);
      expect(raw.exit).toBe(0);
      expect(raw.stdout.match(/\[redacted\]/g)).toHaveLength(3);
      expect(raw.stdout).not.toMatch(/dummy-alpha|dummy-omega/u);
    }
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(process.stdout, key, descriptor);
      else Reflect.deleteProperty(process.stdout, key);
    }
  }
});

test('relative times use the specified buckets', () => {
  const now = new Date(2026, 10, 23, 21, 7);
  const earlier = (minutes: number) => now.getTime() - minutes * 60_000;
  expect([0, 5, 180, 1440, 4320, 10080].map(minutes => relativeTime(earlier(minutes), now)))
    .toEqual(['just now', '5 min ago', '3 h ago', 'yesterday', 'Fri 21:07', '2026-11-16']);
});

test('identifies workspace files only from nonempty hints and caches the correct candidate', async () => {
  const { discovery, storage, requests, recent, fileChat } = await fakeSite({ workspaceHints: true });
  const instance = discovery();
  const threads = new Threads(instance);
  await threads.listThreads({ numItems: 10 });
  expect((await getCachedEndpoints(storage.endpoints))?.fns.workspaceFiles).toBeUndefined();
  requests.length = 0;
  const files = await threads.listWorkspace(fileChat.id);
  expect(files).toMatchObject([{ path: 'probe.txt', version: 1, kind: 'text', source: 'model' }]);
  expect(requests[0]?.args).toEqual({ threadId: fileChat.id });
  expect(requests.every(({ args }) => args?.threadId === fileChat.id)).toBe(true);
  expect((await getCachedEndpoints(storage.endpoints))?.fns.workspaceFiles).toBe(ids.workspaceFiles);
  requests.length = 0;
  expect(await new Threads(discovery()).listWorkspace(recent[0]!.id)).toEqual([]);
  expect(requests).toEqual([{ path: '/_serverFn/' + ids.workspaceFiles, args: { threadId: recent[0]!.id } }]);
});

test('does not cache an empty probe and retries uploaded hints before the current and recent chats', async () => {
  const { discovery, storage, requests, recent, fileChat, setWorkspaceAvailable } = await fakeSite({ workspaceHints: true });
  setWorkspaceAvailable(false);
  const threads = new Threads(discovery());
  await threads.listThreads({ numItems: 10 });
  requests.length = 0;
  const current = recent[0]!.id;
  expect(await threads.listWorkspace(current)).toEqual([]);
  expect((await getCachedEndpoints(storage.endpoints))?.fns.workspaceFiles).toBeUndefined();
  const emptyProbes = requests.filter(({ args }) => args?.threadId === fileChat.id);
  expect(emptyProbes).toHaveLength(4);
  expect(requests.some(({ args }) => args?.numItems === 10)).toBe(true);
  setWorkspaceAvailable(true);
  requests.length = 0;
  threads.hintWorkspace(fileChat.id);
  expect(await threads.listWorkspace(current)).toEqual([]);
  expect(requests[0]?.args).toEqual({ threadId: fileChat.id });
  expect(requests.at(-1)?.args).toEqual({ threadId: current });
  expect((await getCachedEndpoints(storage.endpoints))?.fns.workspaceFiles).toBe(ids.workspaceFiles);
});

test('uses up to ten recent threads as fallback hints and repairs stale workspace endpoints', async () => {
  const { discovery, storage, requests, recent, fileChat, redeployWorkspace } = await fakeSite({ workspaceHints: true });
  const threads = new Threads(discovery());
  const current = recent[0]!.id;
  expect(await threads.listWorkspace(current)).toEqual([]);
  expect((await getCachedEndpoints(storage.endpoints))?.fns.workspaceFiles).toBe(ids.workspaceFiles);
  expect(requests.some(({ args }) => args?.numItems === 10)).toBe(true);
  redeployWorkspace();
  requests.length = 0;
  expect(await threads.listWorkspace(fileChat.id)).toMatchObject([{ path: 'probe.txt' }]);
  expect(requests[0]?.path).toBe('/_serverFn/' + ids.workspaceFiles);
  expect((await getCachedEndpoints(storage.endpoints))?.fns.workspaceFiles).toBe(id('0'));
});
