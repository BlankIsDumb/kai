import { Http } from '../api/http.js';
import type { Config } from '../config.js';
import { authRequired, KaiError, readObject } from '../errors.js';
import type { Paths } from '../paths.js';
import { SITE, SessionStore } from './cookies.js';
import { storedCredentials, type Credentials, type Keychain } from './creds.js';
import { loginBrowser } from './login-browser.js';
import { getSession, loginHttp, type SiteSession } from './login-http.js';

export class Auth {
  readonly store: SessionStore;
  readonly http: Http;
  private submittedPassword = false;
  private loaded?: Promise<void>;

  constructor(
    private readonly paths: Paths,
    private readonly config: Config,
    private readonly keychain: Keychain,
    private readonly signal: AbortSignal,
    private readonly warn: (message: string) => void,
    fetcher?: typeof fetch,
  ) {
    this.store = new SessionStore(paths.session);
    this.http = new Http(this.store, signal, fetcher);
    this.http.recover = async (requestSignal, refreshToken) => {
      await this.relogin(requestSignal);
      if (refreshToken) await this.refreshToken(requestSignal, false);
    };
  }

  load() {
    return this.loaded ??= this.store.load();
  }

  credentials() {
    return storedCredentials(this.config.auth.username, this.keychain, this.warn);
  }

  private usePassword(credentials: Credentials) {
    return () => {
      if (this.submittedPassword) throw authRequired();
      this.submittedPassword = true;
      return credentials;
    };
  }

  async login(credentials: Credentials, browser: boolean, headed: boolean): Promise<SiteSession> {
    await this.load();
    const use = this.usePassword(credentials);
    const session = browser
      ? await loginBrowser(this.http, this.paths.browserProfile, use, headed, this.signal)
      : await loginHttp(this.http, use, this.signal);
    if (!session) throw new KaiError('AUTH_FAILED', 'The site did not establish a session.');
    this.store.jwt = null;
    await this.store.save();
    return session;
  }

  async check() {
    await this.load();
    return getSession(this.http, this.signal, true);
  }

  private async relogin(signal: AbortSignal) {
    try {
      let session: SiteSession | null = null;
      try {
        session = await loginHttp(this.http, undefined, signal);
      } catch (error) {
        if (signal.aborted) throw error;
      }
      if (!session && !this.submittedPassword) {
        const credentials = await this.credentials();
        if (!credentials) throw authRequired();
        const use = this.usePassword(credentials);
        try {
          session = await loginHttp(this.http, use, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          if (!this.submittedPassword && error instanceof KaiError &&
              (error.code === 'AUTH_UNEXPECTED_PAGE' || error.code === 'SITE_CHANGED')) {
            session = await loginBrowser(this.http, this.paths.browserProfile, use, false, signal);
          } else {
            throw error;
          }
        }
      }
      if (!session) throw authRequired();
      this.store.jwt = null;
      await this.store.save();
    } catch (error) {
      if (signal.aborted) throw this.http.network(signal);
      throw authRequired();
    }
  }

  private async refreshToken(signal: AbortSignal, retry: boolean) {
    signal = this.http.shortSignal(signal);
    const response = retry
      ? await this.http.request('/api/auth/token', { signal })
      : await this.http.raw(new URL('/api/auth/token', SITE), { signal });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw authRequired();
      throw new KaiError('API_ERROR', 'Could not refresh the bearer token (HTTP ' + response.status + ').');
    }
    const token = readObject(await this.http.json(response))?.token;
    if (typeof token !== 'string') throw new KaiError('SITE_CHANGED', 'The site did not return a bearer token.');
    this.store.setToken(token);
    if (this.store.jwt!.exp <= Date.now() / 1000) {
      this.store.jwt = null;
      throw new KaiError('SITE_CHANGED', 'The site returned an expired bearer token.');
    }
    this.http.hide(token);
    await this.store.save();
  }

  async ensure() {
    await this.load();
    const hadCookies = this.store.hasCookies();
    if (!hadCookies) await this.relogin(this.signal);
    if (!this.store.jwt || this.store.jwt.exp - Date.now() / 1000 < 3600) {
      await this.refreshToken(this.signal, hadCookies);
    }
  }
}

