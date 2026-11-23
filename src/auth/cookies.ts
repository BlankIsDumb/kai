import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import lockfile from 'proper-lockfile';
import { Cookie, CookieJar } from 'tough-cookie';
import { isMissing, writeAtomic } from '../paths.js';
import { KaiError, readObject } from '../errors.js';

export const SITE = 'https://ai.kmitl.ac.th';
export const SSO = 'https://sso.kmitl.ac.th';

export function allowedUrl(url: URL) {
  return !url.username && !url.password && (url.origin === SITE || url.origin === SSO);
}

async function readSession(path: string) {
  try {
    return readObject(JSON.parse(await readFile(path, 'utf8'))) ?? {};
  } catch (error) {
    if (isMissing(error)) return null;
    if (error instanceof SyntaxError) return {};
    throw error;
  }
}

function diskEpoch(data: Awaited<ReturnType<typeof readSession>>) {
  if (data === null) return null;
  return typeof data.epoch === 'string' ? data.epoch : undefined;
}

export class SessionStore {
  jar = new CookieJar();
  jwt: { token: string; exp: number } | null = null;
  private pending: Promise<void> = Promise.resolve();
  private expectedEpoch: string | null | undefined = null;
  private epoch: string = randomUUID();
  private logoutEpoch?: string;
  private savingPaused = false;
  private cleared = false;

  constructor(
    private readonly path: string, private readonly warn: (message: string) => void = () => {},
    private readonly requestLockPath?: string,
  ) {}

  get loadedEpoch() { return this.expectedEpoch; }

  private async readLogoutEpoch() {
    if (!this.requestLockPath) return '';
    try { return await readFile(this.requestLockPath, 'utf8'); }
    catch (error) {
      if (isMissing(error)) return '';
      throw error;
    }
  }

  async load(stampLegacy = true) {
    // Read this before the session. A logout can remove nothing when a login is still starting.
    this.logoutEpoch = await this.readLogoutEpoch();
    let data = await readSession(this.path);
    if (stampLegacy && diskEpoch(data) === undefined && readObject(data?.jar)) {
      // Stamp legacy sessions once so other commands can distinguish them from a replacement.
      data = await this.mutate(async () => {
        const current = await readSession(this.path);
        if (diskEpoch(current) !== undefined || !readObject(current?.jar)) return current;
        const upgraded = { ...current, epoch: this.epoch };
        await writeAtomic(this.path, JSON.stringify(upgraded));
        return upgraded;
      });
    }
    this.expectedEpoch = diskEpoch(data);
    if (typeof this.expectedEpoch === 'string') this.epoch = this.expectedEpoch;
    this.jwt = null;
    try {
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

  private async mutate<T>(operation: () => Promise<T>) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    // The request lock covers ask/review and logout. This short lock also covers writers
    // such as status and quota, so logout cannot fit between the epoch check and replacement.
    const release = await lockfile.lock(this.path, {
      realpath: false, retries: { retries: 50, minTimeout: 20, maxTimeout: 100 },
    });
    try { return await operation(); } finally { await release(); }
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
    if (this.savingPaused || this.cleared) return Promise.resolve();
    return this.saveSnapshot();
  }

  saveAfterRelogin() {
    // A verified sign-in can replace the account. Other commands use the epoch to
    // distinguish that from a routine cookie or token refresh.
    return this.saveSnapshot(randomUUID());
  }

  private saveSnapshot(newEpoch?: string) {
    // Discovery and preflight can refresh cookies concurrently. Serialize writes in jar update order.
    const jar = this.jar.serializeSync();
    const jwt = this.jwt;
    const next = this.pending.catch(() => {}).then(() => this.mutate(async () => {
      const current = diskEpoch(await readSession(this.path));
      const clearedSinceLoad = current === null && this.expectedEpoch === null && this.logoutEpoch !== undefined &&
        await this.readLogoutEpoch() !== this.logoutEpoch;
      if (current !== this.expectedEpoch || clearedSinceLoad) {
        this.warn('The local session was cleared or replaced by another command. Skipped saving it.');
        if (newEpoch) throw new KaiError('AUTH_FAILED', 'The local session changed during sign-in. Run: kai login');
        return;
      }
      const epoch = newEpoch ?? this.epoch;
      await writeAtomic(this.path, JSON.stringify({ epoch, jar, jwt }));
      this.epoch = this.expectedEpoch = epoch;
    }));
    this.pending = next;
    return next;
  }

  async freshLogin<T>(signIn: () => Promise<T>): Promise<T> {
    await this.pending.catch(() => {});
    const { jar, jwt } = this;
    this.jar = new CookieJar();
    this.jwt = null;
    this.savingPaused = true;
    try {
      const result = await signIn();
      await this.saveSnapshot(randomUUID());
      this.cleared = false;
      return result;
    } catch (error) {
      this.jar = jar;
      this.jwt = jwt;
      throw error;
    } finally {
      this.savingPaused = false;
    }
  }

  async clear() {
    this.cleared = true;
    await this.pending.catch(() => {});
    this.jar = new CookieJar();
    this.jwt = null;
    const epoch = randomUUID();
    await this.mutate(async () => {
      // The lock target stays on disk after logout. Record the epoch there even if there was
      // no session file to delete, so an older command cannot create one after logout.
      if (this.requestLockPath) await writeAtomic(this.requestLockPath, epoch);
      await rm(this.path, { force: true });
    });
    this.expectedEpoch = null;
    this.epoch = epoch;
    this.logoutEpoch = this.requestLockPath ? epoch : '';
  }
}
