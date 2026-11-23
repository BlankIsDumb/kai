import { readFile } from 'node:fs/promises';
import { authRequired, KaiError, readObject } from '../errors.js';
import { isMissing, writeAtomic } from '../paths.js';
import { SITE } from '../auth/cookies.js';
import { Http } from './http.js';
import { decodeServerFn, encodePayload } from './seroval.js';

const kinds = ['quota', 'estimates', 'economy', 'settings'] as const;
const threadKinds = ['threadList', 'threadSearch', 'thread', 'messages', 'workspaceFiles'] as const;
export type Kind = typeof kinds[number];
type ThreadKind = typeof threadKinds[number];
type Fns = Partial<Record<Kind | ThreadKind, string>>;
type Cache = {
  bundle: string; discoveredAt: number; checkedAt: number; fns: Fns; candidates?: string[]; threadProbed?: true;
};
type ThreadProbe = { empty: boolean; exhausted: boolean; singleList: boolean };
const hash = /^[0-9a-f]{64}$/;
const maxCrawlDepth = 4;
const asset = /^\/assets\/(?:[\w.-]+\/)*[\w.-]+\.js$/;
const searchUnavailable = 'Chat search is unavailable on this site version.';

function probePage(value: unknown) {
  const result = readObject(value);
  if (!Array.isArray(result?.page) || typeof result.isDone !== 'boolean' ||
      typeof result.continueCursor !== 'string') return;
  const page = result.page.map(readObject);
  if (page.every(item => typeof item?.id === 'string' && typeof item.title === 'string' &&
      typeof item.updatedAt === 'number')) return { page, isDone: result.isDone };
}

export function classify(value: unknown): Kind | undefined {
  const obj = readObject(value);
  if (!obj) return;
  if (['daily', 'weekly', 'combined'].every(key => {
    const part = readObject(obj[key]);
    return part && Object.hasOwn(part, 'remainingPercent');
  })) return 'quota';
  if (readObject(obj.estimates)) return 'estimates';
  if (Array.isArray(obj.allowedModelIds) && Object.hasOwn(obj, 'fallbackModelId')) return 'economy';
  if (Object.hasOwn(obj, 'defaultModelId') && Object.hasOwn(obj, 'coreAIProviders')) return 'settings';
}

export function getCandidates(js: string) {
  return Array.from(js.matchAll(/\(\s*\{\s*method\s*:\s*`GET`\s*\}\s*\)\s*\.handler\(\s*[$\w]+\(\s*`([a-f0-9]{64})`\s*\)\s*\)/g),
    match => match[1]!);
}

function mainBundle(html: string) {
  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
    if (!/\stype\s*=\s*(['"])module\1/i.test(tag)) continue;
    const src = /\ssrc\s*=\s*(['"])(\/assets\/index-[\w.-]+\.js)\1/i.exec(tag)?.[2];
    if (src) return src;
  }
  throw new KaiError('SITE_CHANGED', 'Could not find the main JavaScript bundle.');
}

function references(source: string, from: string) {
  const urls = new Set<string>();
  for (const match of source.matchAll(/(["'`])((?:(?:\/|\.\.\/)?assets\/|\.\/|\.\.\/)[\w./-]+\.js)\1/g)) {
    const name = match[2]!;
    const url = new URL(name.startsWith('assets/') ? '/' + name : name, SITE + from);
    if (url.origin === SITE && asset.test(url.pathname)) urls.add(url.pathname);
  }
  return urls;
}

async function limited<T>(items: T[], fn: (item: T) => Promise<void>) {
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) await fn(items[cursor++]!);
  }
  // Wait for every worker to unwind if one fails, so none is still using the session on exit.
  const results = await Promise.allSettled(Array.from({ length: Math.min(6, items.length) }, worker));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

export async function getCachedEndpoints(path: string): Promise<Cache | undefined> {
  try {
    const data = readObject(JSON.parse(await readFile(path, 'utf8')));
    const fns = readObject(data?.fns);
    if (!data || !fns || typeof data.bundle !== 'string' || !/^index-[\w.-]+\.js$/.test(data.bundle) ||
        typeof data.discoveredAt !== 'number' || typeof data.checkedAt !== 'number') return;
    const valid: Fns = {};
    for (const kind of [...kinds, ...threadKinds]) {
      if (typeof fns[kind] === 'string' && hash.test(fns[kind])) valid[kind] = fns[kind];
    }
    const candidates = data.candidates;
    if (valid.quota && valid.estimates) return {
      bundle: data.bundle, discoveredAt: data.discoveredAt, checkedAt: data.checkedAt, fns: valid,
      ...(Array.isArray(candidates) && candidates.every(id => typeof id === 'string' && hash.test(id))
        ? { candidates: [...new Set<string>(candidates)], ...(data.threadProbed === true ? { threadProbed: true } : {}) }
        : {}),
    };
  } catch (error) {
    if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
  }
}

export class Discovery {
  private cache?: Promise<Cache>;
  private repairs = new WeakMap<Cache, Promise<Cache>>();
  private threadProbes = new WeakMap<Cache, Promise<ThreadProbe>>();
  private warned = new Set<Kind | ThreadKind>();

  constructor(private readonly path: string, private readonly http: Http,
    private readonly warn: (message: string) => void = () => {}) {}

  async endpoints(force = false) {
    if (force || !this.cache) this.cache = this.discover(force);
    const cache = await this.cache;
    for (const kind of ['economy', 'settings'] as const) {
      if (!cache.fns[kind] && !this.warned.has(kind)) {
        this.warned.add(kind);
        this.warn('Server function not found: ' + kind + '.');
      }
    }
    return cache;
  }

  private async read(path: string) {
    const response = await this.http.request(path);
    if (!response.ok) {
      await response.body?.cancel();
      throw new KaiError('SITE_CHANGED', 'Unable to load the site bundle (HTTP ' + response.status + ').');
    }
    return this.http.text(response);
  }

  /** Like read(), but a missing non-required asset returns undefined instead of failing discovery. */
  private async readAsset(path: string, required: boolean) {
    const response = await this.http.request(path);
    if (!response.ok) {
      await response.body?.cancel();
      if (!required && (response.status === 404 || response.status === 410)) return undefined;
      throw new KaiError('SITE_CHANGED', 'Unable to load the site bundle (HTTP ' + response.status + ').');
    }
    return this.http.text(response);
  }

  private serverFn(id: string, args?: unknown, signal?: AbortSignal, recover?: false) {
    if (!hash.test(id)) throw new KaiError('SITE_CHANGED', 'Invalid server-function identifier.');
    const suffix = args === undefined ? '' : '?' + new URLSearchParams({ payload: JSON.stringify(encodePayload({ data: args })) });
    return this.http.request('/_serverFn/' + id + suffix, {
      headers: { 'x-tsr-serverFn': 'true', accept: 'application/json' }, signal, recover,
    });
  }

  private async readResult(response: Response) {
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) throw new KaiError('SITE_CHANGED', 'Server function was not found.');
      throw new KaiError('API_ERROR', 'Server function failed (HTTP ' + response.status + ').');
    }
    const data = readObject(decodeServerFn(await this.http.json(response)));
    if (!data || (data.error !== undefined && data.error !== null) || !Object.hasOwn(data, 'result')) {
      throw new KaiError('SITE_CHANGED', 'Invalid server-function result.');
    }
    return data.result;
  }

  private async probeCandidates(ids: string[], fns: Fns, classified: Set<string>) {
    const unauthorized: string[] = [];
    await limited(ids, async id => {
      try {
        const response = await this.serverFn(id, undefined, AbortSignal.timeout(10_000), false);
        if (response.status === 401 || response.status === 403) {
          if (response.status === 401) unauthorized.push(id);
          await response.body?.cancel();
          return;
        }
        const kind = classify(await this.readResult(response));
        // Pick the same ID regardless of which parallel probe finishes first.
        if (kind) {
          classified.add(id);
          if (!fns[kind] || id < fns[kind]) fns[kind] = id;
        }
      } catch (error) {
        if (error instanceof KaiError && error.code === 'INTERRUPTED') throw error;
        // A GET candidate may require arguments or have a higher privilege requirement.
      }
    });
    return unauthorized;
  }

  private async discover(force: boolean): Promise<Cache> {
    const saved = await getCachedEndpoints(this.path);
    const now = Date.now();
    if (!force && saved && saved.checkedAt <= now && now - saved.checkedAt < 3_600_000) return saved;
    const main = mainBundle(await this.read('/chat'));
    const bundle = main.slice('/assets/'.length);
    if (!force && saved?.bundle === bundle) {
      const cache = { ...saved, checkedAt: now };
      await writeAtomic(this.path, JSON.stringify(cache));
      return cache;
    }

    // Crawl breadth-first, probing as we go. The server functions live in chunks the main bundle references
    // directly (depth 1). Deeper levels (diagram and editor libraries, hundreds of files) are only read if the
    // required functions are still missing. Missing non-main assets are skipped: some libraries reference
    // optional worker files that the site does not serve.
    const visited = new Set<string>();
    const probed = new Set<string>();
    const classified = new Set<string>();
    const fns: Fns = {};
    let unauthorized: string[] = [];
    let frontier = [main];
    for (let depth = 0; depth <= maxCrawlDepth && frontier.length; depth++) {
      const next = new Set<string>();
      const found = new Set<string>();
      for (const path of frontier) visited.add(path);
      await limited(frontier, async path => {
        const js = await this.readAsset(path, path === main);
        if (js === undefined) return;
        for (const id of getCandidates(js)) found.add(id);
        for (const ref of references(js, path)) if (!visited.has(ref)) next.add(ref);
      });
      const fresh = [...found].filter(id => !probed.has(id));
      for (const id of fresh) probed.add(id);
      unauthorized.push(...await this.probeCandidates(fresh, fns, classified));
      if (depth >= 1 && fns.quota && fns.estimates) break;
      frontier = [...next];
    }
    if ((!fns.quota || !fns.estimates) && unauthorized.length) {
      await this.http.recoverSession();
      unauthorized = await this.probeCandidates(unauthorized, fns, classified);
    }
    const missing = (['quota', 'estimates'] as const).filter(kind => !fns[kind]);
    if (missing.length && unauthorized.length) throw authRequired();
    if (missing.length) throw new KaiError('SITE_CHANGED', 'Missing server functions: ' + missing.join(', ') + '.');
    const candidates = [...probed].filter(id => !classified.has(id)).sort();
    const cache = { bundle, discoveredAt: Date.now(), checkedAt: now, fns, candidates };
    await writeAtomic(this.path, JSON.stringify(cache));
    return cache;
  }

  private repair(cache: Cache) {
    let repair = this.repairs.get(cache);
    if (!repair) {
      // Stale calls from the same bundle share a full pass, including a legacy-cache upgrade.
      repair = this.endpoints().then(current => current === cache ? this.endpoints(true) : current);
      this.repairs.set(cache, repair);
    }
    return repair;
  }

  private async argumentProbe(id: string, args: unknown) {
    try {
      return await this.readResult(await this.serverFn(id, args, AbortSignal.timeout(10_000), false));
    } catch (error) {
      if (error instanceof KaiError && error.code === 'INTERRUPTED') throw error;
      // A wrong argument, missing permission or failed probe cannot identify this candidate.
      return undefined;
    }
  }

  private async probeThreadKinds(cache: Cache): Promise<ThreadProbe> {
    const ids = cache.candidates ?? [];
    const pages = new Map<string, NonNullable<ReturnType<typeof probePage>>>();
    await limited(ids, async id => {
      const result = probePage(await this.argumentProbe(id, { numItems: 2 }));
      if (result) pages.set(id, result);
    });
    // Use candidate order, so timing differences do not decide which chat or function wins.
    const pageIds = ids.filter(id => pages.has(id));
    const threadId = pageIds.map(id => pages.get(id)?.page[0]?.id).find(id => typeof id === 'string');
    const fns = { ...cache.fns };
    if (threadId !== undefined) {
      const matches = new Map<string, ThreadKind>();
      const remaining = ids.filter(id => !pages.has(id));
      await limited(remaining, async id => {
        const value = await this.argumentProbe(id, { threadId });
        const obj = readObject(value);
        if (obj?.id === threadId && typeof obj.title === 'string') matches.set(id, 'thread');
        if (!Array.isArray(value) || !value.length) return;
        const items = value.map(readObject);
        if (items.every(item => item && 'role' in item && Array.isArray(item.parts))) matches.set(id, 'messages');
        else if (items.every(item => item && 'path' in item && 'versionId' in item)) matches.set(id, 'workspaceFiles');
      });
      for (const id of remaining) {
        const kind = matches.get(id);
        if (kind) fns[kind] ??= id;
      }
    }

    const singleList = pageIds.length === 1;
    if (singleList) fns.threadList ??= pageIds[0];
    else {
      const matches = new Map<string, ThreadKind>();
      await limited(pageIds, async id => {
        const result = probePage(await this.argumentProbe(id, { query: 'kai-no-such-chat-7f3a9c', numItems: 2 }));
        if (result) matches.set(id, result.page.length ? 'threadList' : 'threadSearch');
      });
      // A list and a search both return an empty page on an empty account. Cache search only
      // if a list endpoint could be distinguished by its nonempty result.
      fns.threadList ??= pageIds.find(id => matches.get(id) === 'threadList');
      if (fns.threadList) fns.threadSearch ??= pageIds.find(id => matches.get(id) === 'threadSearch' && id !== fns.threadList);
    }
    const empty = pageIds.length > 0 && threadId === undefined;
    const exhausted = empty && [...pages.values()].every(result => result.isDone);
    // An empty account supplies no thread ID for probing messages. A future invocation can try
    // again after the user starts a chat, while this invocation shares the probe result.
    const updated: Cache = { ...cache, fns, ...(empty ? {} : { threadProbed: true }) };
    if (await this.cache === cache) await writeAtomic(this.path, JSON.stringify(updated));
    Object.assign(cache, updated);
    return { empty, exhausted, singleList };
  }

  private async threadEndpoint(cache: Cache, kind: ThreadKind): Promise<string | null> {
    let probe: ThreadProbe | undefined;
    if (!cache.fns[kind] && !cache.threadProbed) {
      let pending = this.threadProbes.get(cache);
      if (!pending) {
        pending = this.probeThreadKinds(cache);
        this.threadProbes.set(cache, pending);
      }
      probe = await pending;
    }
    if (probe?.singleList && !cache.fns.threadSearch && kind !== 'threadSearch' && !this.warned.has('threadSearch')) {
      this.warned.add('threadSearch');
      this.warn(searchUnavailable);
    }
    const id = cache.fns[kind];
    if (id) return id;
    if (kind === 'threadSearch') throw new KaiError('API_ERROR', searchUnavailable);
    if (probe?.empty && (kind === 'thread' || kind === 'messages')) {
      throw new KaiError('API_ERROR', 'No chats yet; start one first.');
    }
    // Without a distinguishing endpoint, the initial probes are enough to report an empty list.
    if (probe?.exhausted && kind === 'threadList') return null;
    throw new KaiError('SITE_CHANGED', 'Server function not found: ' + kind + '.');
  }

  async callThread<T>(kind: ThreadKind, args: unknown, valid: (value: unknown) => value is T): Promise<T> {
    let initial = await this.endpoints();
    if (!initial.candidates) initial = await this.repair(initial);
    const id = await this.threadEndpoint(initial, kind);
    const call = async (id: string | null) => {
      const value = id === null ? { page: [], isDone: true, continueCursor: '' }
        : await this.readResult(await this.serverFn(id, args));
      if (!valid(value)) throw new KaiError('SITE_CHANGED', 'Unexpected result for ' + kind + '.');
      return value;
    };
    try {
      return await call(id);
    } catch (error) {
      if (!(error instanceof KaiError) || error.code !== 'SITE_CHANGED') throw error;
      return call(await this.threadEndpoint(await this.repair(initial), kind));
    }
  }

  async call(kind: Kind, args?: unknown): Promise<unknown> {
    const initial = await this.endpoints();
    const call = async (cache: Cache) => {
      const id = cache.fns[kind];
      if (!id) return undefined;
      const result = await this.readResult(await this.serverFn(id, args));
      if (classify(result) !== kind) throw new KaiError('SITE_CHANGED', 'Unexpected result for ' + kind + '.');
      return result;
    };
    try {
      return await call(initial);
    } catch (error) {
      if (!(error instanceof KaiError) || error.code !== 'SITE_CHANGED') throw error;
      return call(await this.repair(initial));
    }
  }
}
