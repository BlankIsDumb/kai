import { readFile } from 'node:fs/promises';
import { isTimestamp, type Thread, type Threads } from '../api/threads.js';
import { KaiError, readObject } from '../errors.js';
import { writeAtomic } from '../paths.js';

const lifetimeMs = 24 * 60 * 60 * 1000;
type ListItem = { n: number; id: string; title: string; updatedAt: number };
type ListState = { cursor: string | null; isDone: boolean; items: ListItem[] } &
  ({ mode: 'recent'; query: null } | { mode: 'search'; query: string });
export type ListCache = ListState & { savedAt: string };

export function newChatList(query?: string): ListState {
  const initial = { cursor: null, isDone: false, items: [] };
  return query === undefined ? { ...initial, mode: 'recent', query: null } : { ...initial, mode: 'search', query };
}

export async function readListCache(path: string, now = Date.now()): Promise<ListCache | undefined> {
  try {
    const data = readObject(JSON.parse(await readFile(path, 'utf8')));
    if (typeof data?.savedAt !== 'string') return;
    const age = now - Date.parse(data.savedAt);
    if (!(age >= 0 && age < lifetimeMs) || !Array.isArray(data.items) || typeof data.isDone !== 'boolean' ||
        (data.isDone ? data.cursor !== null : typeof data.cursor !== 'string' || !data.cursor) ||
        !(data.mode === 'recent' && data.query === null ||
          data.mode === 'search' && typeof data.query === 'string' && data.query.trim())) return;
    const valid = data.items.every((value, index) => {
      const item = readObject(value);
      return item?.n === index + 1 && typeof item.id === 'string' && typeof item.title === 'string' &&
        isTimestamp(item.updatedAt);
    });
    if (valid) return data as ListCache;
  } catch {
    // An unreadable cache is equivalent to a missing list. The next successful fetch replaces it.
  }
}

export function parseChatRef(ref: string): string | number {
  if (/^\d{1,4}$/.test(ref) && Number(ref) >= 1) return Number(ref);
  if (/^[A-Za-z0-9_-]{10,64}$/.test(ref) && !/^\d+$/.test(ref)) return ref;
  throw new KaiError('USAGE', 'Not a chat id or list number: ' + ref);
}

export class ChatReferences {
  constructor(
    private readonly threads: Pick<Threads, 'listThreads' | 'searchThreads' | 'getThread'>,
    private readonly path: string,
    private readonly redact: (text: string) => string = text => text,
  ) {}

  async pageList(state: ListState, count: number, resolution = false) {
    if (state.query !== null && this.redact(state.query) !== state.query) {
      throw new KaiError('USAGE', 'The chat search contains a secret.');
    }
    const rows: { n: number; thread: Thread }[] = [];
    const items = [...state.items];
    const seenIds = new Set(items.map(item => item.id));
    const seenCursors = new Set([state.cursor]);
    let { cursor, isDone } = state;
    let pagesWithoutRows = 0;
    // Number resolution always fetches full 20-row pages so the resulting cache works like kai list.
    const maxPages = resolution ? 10 : Infinity;
    for (let pages = 0; !isDone && rows.length < count && pages < maxPages; pages++) {
      const numItems = resolution ? 20 : Math.min(count - rows.length, 50);
      const page = state.mode === 'search' ? await this.threads.searchThreads(state.query, numItems, cursor ?? undefined)
        : await this.threads.listThreads({ numItems, ...(cursor === null ? {} : { cursor }) });
      const previousLength = rows.length;
      if (page.page.length > numItems) throw new KaiError('SITE_CHANGED', 'The chat page exceeded the requested size.');
      for (const thread of page.page) {
        if (seenIds.has(thread.id)) continue;
        if (this.redact(thread.id) !== thread.id) throw new KaiError('SITE_CHANGED', 'Invalid chat identifier.');
        seenIds.add(thread.id);
        const n = items.length + 1;
        items.push({ n, id: thread.id, title: this.redact(thread.title), updatedAt: thread.updatedAt });
        rows.push({ n, thread });
      }
      ({ cursor, isDone } = page);
      if (cursor !== null && this.redact(cursor) !== cursor) throw new KaiError('SITE_CHANGED', 'Invalid chat pagination cursor.');
      // A filtered or changed list can skip a page. Bound empty pages and refuse repeated cursors.
      pagesWithoutRows = rows.length === previousLength ? pagesWithoutRows + 1 : 0;
      if (!isDone && (seenCursors.has(cursor) || (!resolution && pagesWithoutRows >= 10))) {
        throw new KaiError('SITE_CHANGED', 'Chat pagination did not advance.');
      }
      seenCursors.add(cursor);
    }
    await writeAtomic(this.path, JSON.stringify({
      savedAt: new Date().toISOString(), mode: state.mode, query: state.query, cursor, isDone, items,
    }));
    return { rows, more: !isDone };
  }

  async resolveChat(ref: string): Promise<Thread> {
    const value = parseChatRef(ref);
    let id: string;
    if (typeof value === 'string') id = value;
    else {
      const state = await readListCache(this.path) ?? newChatList();
      const cached = state.items[value - 1];
      if (cached) id = cached.id;
      else {
        const { rows } = state.isDone ? { rows: [] } : await this.pageList(state, value - state.items.length, true);
        const match = rows[value - state.items.length - 1];
        if (!match) throw new KaiError('USAGE', 'There is no chat #' + value + ' in the last list (it has ' +
          (state.items.length + rows.length) + ').');
        id = match.thread.id;
      }
    }
    const thread = await this.threads.getThread(id);
    if (!thread) throw new KaiError('USAGE', "No such chat (or it isn't yours): " + id);
    return thread;
  }
}
