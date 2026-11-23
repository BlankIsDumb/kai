import { readFile, rm } from 'node:fs/promises';
import { Cookie, CookieJar } from 'tough-cookie';
import { isMissing, writeAtomic } from '../paths.js';
import { KaiError, readObject } from '../errors.js';

export const SITE = 'https://ai.kmitl.ac.th';
export const SSO = 'https://sso.kmitl.ac.th';

export function allowedUrl(url: URL) {
  return !url.username && !url.password && (url.origin === SITE || url.origin === SSO);
}

export class SessionStore {
  jar = new CookieJar();
  jwt: { token: string; exp: number } | null = null;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load() {
    let contents: string;
    try {
      contents = await readFile(this.path, 'utf8');
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    try {
      const data = readObject(JSON.parse(contents));
      if (!data || !readObject(data.jar)) throw new Error();
      this.jar = CookieJar.deserializeSync(JSON.stringify(data.jar));
      const jwt = readObject(data.jwt);
      if (typeof jwt?.token === 'string' && typeof jwt.exp === 'number' && Number.isFinite(jwt.exp)) {
        try { this.setToken(jwt.token); } catch { this.jwt = null; } // A bad cached JWT can be refreshed from cookies.
      }
    } catch {
      this.jar = new CookieJar();
      this.jwt = null;
    }
  }

  setToken(token: string) {
    try {
      const parts = token.split('.');
      if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error();
      const claims = readObject(JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')));
      if (typeof claims?.exp !== 'number' || !Number.isFinite(claims.exp) ||
          !Number.isFinite(new Date(claims.exp * 1000).getTime())) throw new Error();
      this.jwt = { token, exp: claims.exp };
    } catch {
      throw new KaiError('SITE_CHANGED', 'The site returned an invalid bearer token.');
    }
  }

  hasCookies() {
    return this.jar.serializeSync()?.cookies?.some(entry => {
      const cookie = Cookie.fromJSON(entry);
      return cookie !== undefined && (cookie.expiryTime() ?? Infinity) > Date.now();
    }) ?? false;
  }

  save() {
    // Discovery and preflight can refresh cookies concurrently. Serialize writes in jar update order.
    const contents = JSON.stringify({ jar: this.jar.serializeSync(), jwt: this.jwt });
    const next = this.pending.catch(() => {}).then(() => writeAtomic(this.path, contents));
    this.pending = next;
    return next;
  }

  async clear() {
    await this.pending.catch(() => {});
    this.jar = new CookieJar();
    this.jwt = null;
    await rm(this.path, { force: true });
  }
}

