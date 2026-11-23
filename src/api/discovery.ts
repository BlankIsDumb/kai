import { readFile } from 'node:fs/promises';
import { authRequired, KaiError, readObject } from '../errors.js';
import { isMissing, writeAtomic } from '../paths.js';
import { SITE } from '../auth/cookies.js';
import { Http } from './http.js';
import { decodeServerFn, encodePayload } from './seroval.js';

const kinds = ['quota', 'estimates', 'economy', 'settings'] as const;
export type Kind = typeof kinds[number];
type Fns = Partial<Record<Kind, string>>;
type Cache = { bundle: string; discoveredAt: number; checkedAt: number; fns: Fns };
const hash = /^[0-9a-f]{64}$/;
const maxCrawlDepth = 4;
const asset = /^\/assets\/(?:[\w.-]+\/)*[\w.-]+\.js$/;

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
    for (const kind of kinds) if (typeof fns[kind] === 'string' && hash.test(fns[kind])) valid[kind] = fns[kind];
    if (valid.quota && valid.estimates) return {
      bundle: data.bundle, discoveredAt: data.discoveredAt, checkedAt: data.checkedAt, fns: valid,
    };
  } catch (error) {
    if (!isMissing(error) && !(error instanceof SyntaxError)) throw error;
  }
}

export class Discovery {
  private cache?: Promise<Cache>;
  private repair?: Promise<Cache>;
  private warned = new Set<Kind>();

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

  private async probeCandidates(ids: string[], fns: Fns) {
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
        if (kind && (!fns[kind] || id < fns[kind])) fns[kind] = id;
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
      unauthorized.push(...await this.probeCandidates(fresh, fns));
      if (depth >= 1 && fns.quota && fns.estimates) break;
      frontier = [...next];
    }
    if ((!fns.quota || !fns.estimates) && unauthorized.length) {
      await this.http.recoverSession();
      unauthorized = await this.probeCandidates(unauthorized, fns);
    }
    const missing = (['quota', 'estimates'] as const).filter(kind => !fns[kind]);
    if (missing.length && unauthorized.length) throw authRequired();
    if (missing.length) throw new KaiError('SITE_CHANGED', 'Missing server functions: ' + missing.join(', ') + '.');
    const cache = { bundle, discoveredAt: Date.now(), checkedAt: now, fns };
    await writeAtomic(this.path, JSON.stringify(cache));
    return cache;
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
      // A burst of stale functions from the same bundle triggers one rediscovery.
      this.repair ??= this.endpoints(true);
      return call(await this.repair);
    }
  }
}
