import { Http } from '../api/http.js';
import type { Config } from '../config.js';
import { authRequired, KaiError, readObject } from '../errors.js';
import type { Paths } from '../paths.js';
import { SITE, SessionStore } from './cookies.js';
import { clearRejectedCredentials, markCredentialsRejected, rejectedCredentials, rejectionTime,
  storedCredentials, type Credentials, type Keychain } from './creds.js';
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
    private readonly allowPassword = true,
  ) {
    this.store = new SessionStore(paths.session, warn, paths.lock);
    this.http = new Http(this.store, signal, fetcher);
    this.http.recover = async (requestSignal, refreshToken, allowPassword) => {
      await this.relogin(requestSignal, this.allowPassword && allowPassword);
      if (refreshToken && this.allowPassword) await this.refreshToken(requestSignal, false);
    };
  }

  load() {
    return this.loaded ??= this.store.load();
  }

  reload() {
    this.loaded = this.store.load();
    return this.loaded;
  }

  credentials() {
    return storedCredentials(this.config.auth.username, this.keychain, this.warn);
  }

  private async passwordSignIn(
    credentials: Credentials, signIn: (use: () => Promise<Credentials>) => Promise<SiteSession | null>,
    automatic = false,
  ) {
    let used = false;
    const use = async () => {
      // SSO navigation and keychain access can take time. Check again at the form.
      if (automatic) await this.checkRejectedCredentials();
      if (this.submittedPassword) throw authRequired();
      this.submittedPassword = true;
      used = true;
      return credentials;
    };
    try {
      const session = await signIn(use);
      return { session, used };
    } catch (error) {
      if (used && error instanceof KaiError && error.code === 'AUTH_BAD_CREDENTIALS') {
        try { await markCredentialsRejected(this.paths.credsRejected, credentials.username); }
        catch { this.warn('Could not record that the saved password was rejected.'); }
      }
      throw error;
    }
  }

  private async checkRejectedCredentials() {
    const rejected = await rejectedCredentials(this.paths.credsRejected);
    if (rejected) throw new KaiError('AUTH_BAD_CREDENTIALS',
      'The saved password was rejected at ' + rejectionTime(rejected) + '. Run: kai login --save');
  }

  async login(credentials: Credentials, browser: boolean, headed: boolean): Promise<SiteSession> {
    // An explicit login leaves even an older, epochless session file untouched on failure.
    await (this.loaded ??= this.store.load(false));
    const session = await this.store.freshLogin(async () => {
      const { session, used } = await this.passwordSignIn(credentials, use => browser
        ? loginBrowser(this.http, this.paths.browserProfile, use, headed, this.signal, true)
        : loginHttp(this.http, use, this.signal));
      if (!session) throw new KaiError('AUTH_FAILED', 'The site did not establish a session.');
      // Callers may save the credential only after a verified password sign-in.
      if (!used) throw new KaiError('AUTH_FAILED', 'The site signed in without verifying the password.');
      return session;
    });
    await clearRejectedCredentials(this.paths.credsRejected);
    return session;
  }

  async check() {
    await this.load();
    return getSession(this.http, this.signal, true);
  }

  private async relogin(signal: AbortSignal, allowPassword = this.allowPassword) {
    try {
      let session: SiteSession | null = null;
      let cookieError: KaiError | undefined;
      try {
        session = await loginHttp(this.http, undefined, signal);
      } catch (error) {
        if (!(error instanceof KaiError) || signal.aborted || error.code === 'NETWORK' || error.code === 'INTERRUPTED') {
          throw error;
        }
        cookieError = error;
      }
      let used = false;
      if (!session) {
        if (!allowPassword) throw cookieError ?? authRequired();
        await this.checkRejectedCredentials();
        if (this.submittedPassword) throw authRequired();
        const credentials = await this.credentials();
        if (!credentials) throw cookieError ?? authRequired();
        ({ session, used } = await this.passwordSignIn(credentials, async use => {
          try {
            return await loginHttp(this.http, use, signal);
          } catch (error) {
            if (!signal.aborted && !this.submittedPassword && error instanceof KaiError &&
                (error.code === 'AUTH_UNEXPECTED_PAGE' || error.code === 'SITE_CHANGED')) {
              return loginBrowser(this.http, this.paths.browserProfile, use, false, signal);
            }
            throw error;
          }
        }, true));
      }
      if (!session) throw new KaiError('AUTH_FAILED', 'The site did not establish a session.');
      this.store.jwt = null;
      await this.store.saveAfterRelogin();
      if (used) await clearRejectedCredentials(this.paths.credsRejected);
    } catch (error) {
      if (signal.aborted && !(error instanceof KaiError)) throw this.http.network(signal);
      throw error;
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

  async ensure(signal = this.signal) {
    await this.load();
    const hadCookies = this.store.hasCookies();
    if (!hadCookies) await this.relogin(signal);
    if (!this.store.jwt || this.store.jwt.exp - Date.now() / 1000 < 3600) {
      await this.refreshToken(signal, hadCookies);
    }
  }

  async ensureCookies(signal = this.signal) {
    await this.load();
    if (!this.store.hasCookies()) await this.http.recoverSession(signal, false);
  }
}
