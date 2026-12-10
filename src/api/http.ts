import { readFileSync } from 'node:fs';
import { allowedUrl, SessionStore, SITE, SSO } from '../auth/cookies.js';
import { authRequired, KaiError, readObject } from '../errors.js';
import { chatRefusal, refusalCode } from './refusal.js';

// beforeFetch runs immediately before each transport attempt (after the cookie lookup), so a caller can tell
// whether a request was ever attempted. It may throw to stop the attempt.
type RawOptions = RequestInit & { beforeFetch?: () => void };
type RequestOptions = RawOptions & { bearer?: boolean; chat?: boolean; recover?: false; beforeSend?: () => void };
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
const storageHost = /^[a-z0-9-]+\.s3\.kmitl\.ac\.th$/i;
const httpsUrl = /https:\/\/[^\s<>"'`]+/gi;
const storageSignature = /[?&](?:X-Amz-Signature|X-Goog-Signature)=/i;
const escapedStorageSignature = /(?:&(?:amp|#0*38|#x0*26);|%26)(?:X-Amz-Signature|X-Goog-Signature)=/i;
// A numeric HTML ampersand contains a # that doesn't start a URL fragment.
const urlFragment = /(?<!&)#|#(?!(?:0*38|x0*26);)/i;
// A rejected upload may mention a storage key before the client has received it.
const uploadKey = /attachments\/[^/\s<>"'\u0060]+\/\d+-[a-f0-9-]{36}-[^\s<>"'\u0060]+/gi;
const userAgent = `kai-cli/${version} (node ${process.version}; ${process.platform})`;

export class Http {
  private secrets = new Set<string>();
  private redactionState?: { secrets: (string | undefined)[]; key: symbol };
  private responseSignals = new WeakMap<Response, AbortSignal>();
  recover?: (signal: AbortSignal, refreshToken: boolean, allowPassword: boolean) => Promise<void>;
  private recovery?: { pending: Promise<void>; allowPassword: boolean };
  private generation = 0;

  constructor(
    readonly session: SessionStore,
    private readonly runSignal: AbortSignal,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.hide(process.env.KAI_PASSWORD);
  }

  hide(secret: string | undefined) {
    if (secret) this.secrets.add(secret);
  }

  private redactionSecrets() {
    return [...this.secrets, this.session.jwt?.token,
      ...(this.session.jar.serializeSync()?.cookies ?? []).map(cookie => cookie.value)];
  }

  /** An in-memory identity for the current redaction inputs, including live session changes. */
  redactionKey(): symbol {
    const secrets = this.redactionSecrets();
    const previous = this.redactionState;
    if (previous?.secrets.length === secrets.length && secrets.every((secret, i) => secret === previous.secrets[i])) {
      return previous.key;
    }
    const key = Symbol();
    this.redactionState = { secrets, key };
    return key;
  }

  redactionNeedsLines() {
    return this.redactionSecrets().some(secret => secret !== undefined && /[ \t]/.test(secret));
  }

  redactionHasLineBreak() {
    return this.redactionSecrets().some(secret => secret !== undefined && /[\r\n]/u.test(secret));
  }

  /** Check the same secret spellings as redact(), including matches across an editor splice. */
  redactionOverlaps(text: string, from: number, to: number) {
    if (to <= from) return false;
    for (const secret of this.redactionSecrets()) {
      if (!secret) continue;
      for (const spelling of this.secretSpellings(secret)) {
        const hit = text.indexOf(spelling, Math.max(0, from - spelling.length + 1));
        if (hit !== -1 && hit < to) return true;
      }
    }
    return false;
  }

  private secretSpellings(secret: string) {
    // Raw answer text can contain a fenced JSON string that escaped the secret.
    return [...new Set([JSON.stringify(secret).slice(1, -1), secret, encodeURIComponent(secret),
      new URLSearchParams({ v: secret }).toString().slice(2)])];
  }

  redact(message: string) {
    message = message.replace(httpsUrl, url => {
      if (storageSignature.test(url)) return '[redacted]';
      const [beforeFragment = ''] = url.split(urlFragment, 1);
      const query = beforeFragment.indexOf('?');
      return query !== -1 && escapedStorageSignature.test(beforeFragment.slice(query + 1)) ? '[redacted]' : url;
    });
    const secrets = this.redactionSecrets();
    for (const secret of secrets.sort((a, b) => (b?.length ?? 0) - (a?.length ?? 0))) {
      if (secret) {
        // Raw answer text can include a fenced JSON string that escaped the secret.
        const escaped = JSON.stringify(secret).slice(1, -1);
        if (escaped !== secret) message = message.replaceAll(escaped, '[redacted]');
        message = message.replaceAll(secret, '[redacted]');
        for (const encoded of [encodeURIComponent(secret), new URLSearchParams({ v: secret }).toString().slice(2)]) {
          if (encoded !== secret) message = message.replaceAll(encoded, '[redacted]');
        }
      }
    }
    return message.replace(uploadKey, '[redacted]');
  }

  signal(signal?: AbortSignal) {
    return AbortSignal.any([this.runSignal, signal ?? AbortSignal.timeout(30_000)]);
  }

  shortSignal(signal?: AbortSignal) {
    return AbortSignal.any([this.runSignal, ...(signal ? [signal] : []), AbortSignal.timeout(30_000)]);
  }

  network(signal: AbortSignal) {
    if (this.runSignal.aborted) return new KaiError('INTERRUPTED', 'Interrupted.');
    return new KaiError('NETWORK', signal.aborted ? 'The request timed out.' : 'The connection failed.');
  }

  async raw(url: URL, { beforeFetch, ...init }: RawOptions = {}): Promise<Response> {
    if (!allowedUrl(url)) throw new KaiError('SITE_CHANGED', 'The site returned an unexpected destination.');
    const signal = this.signal(init.signal ?? undefined);
    const headers = new Headers(init.headers);
    const method = (init.method ?? 'GET').toUpperCase();
    headers.set('user-agent', userAgent);
    if (url.origin === SITE) {
      // Server functions reject requests with no Origin/Referer/Sec-Fetch-Site (403, a CSRF check),
      // even for GET. Verified live 2026-11-23. Send a same-origin Referer on every site request.
      if (!headers.has('referer')) headers.set('referer', SITE + '/chat');
      if (method !== 'GET' && !headers.has('origin')) headers.set('origin', SITE);
    } else if (method === 'POST' && url.origin === SSO && !headers.has('origin')) {
      headers.set('origin', SSO);
    }
    const cookies = await this.session.jar.getCookies(url.href);
    for (const cookie of cookies) this.hide(cookie.value);
    if (cookies.length) headers.set('cookie', cookies.map(cookie => cookie.cookieString()).join('; '));
    if (beforeFetch) {
      signal.throwIfAborted();
      beforeFetch();
    }
    let response: Response;
    try {
      response = await this.fetcher(url, { ...init, headers, signal, redirect: 'manual' });
    } catch {
      throw this.network(signal);
    }
    this.responseSignals.set(response, signal);
    const setCookies = response.headers.getSetCookie();
    if (setCookies.length) {
      for (const cookie of setCookies) {
        await this.session.jar.setCookie(cookie, url.href, { ignoreError: true });
      }
      await this.session.save();
    }
    return response;
  }

  /**
   * Fetch a pre-signed object-storage URL that the site redirected to (workspace downloads 302 to
   * https://<bucket-host>.s3.kmitl.ac.th/...?X-Amz-Signature=..., verified live 2026-11-23).
   * Only https hosts under .s3.kmitl.ac.th are allowed. No cookies, bearer or referer are sent, and
   * further redirects are refused. The signed URL itself is treated as a secret for error redaction.
   */
  async storage(location: string, base: URL, signal?: AbortSignal): Promise<Response> {
    let url: URL;
    try { url = new URL(location, base); } catch { throw new KaiError('SITE_CHANGED', 'The site returned an invalid download link.'); }
    if (url.protocol !== 'https:' || url.username || url.password || !storageHost.test(url.hostname)) {
      throw new KaiError('SITE_CHANGED', 'The site redirected a download to an unexpected host.');
    }
    this.hide(url.href);
    this.hide(url.search);
    const requestSignal = this.signal(signal);
    let response: Response;
    try {
      response = await this.fetcher(url, { headers: { 'user-agent': userAgent }, signal: requestSignal, redirect: 'manual' });
    } catch {
      throw this.network(requestSignal);
    }
    this.responseSignals.set(response, requestSignal);
    return response;
  }

  async body<T>(response: Response, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof SyntaxError) throw new KaiError('SITE_CHANGED', 'The site returned invalid JSON.');
      throw this.network(this.responseSignals.get(response) ?? this.runSignal);
    }
  }

  json(response: Response): Promise<unknown> {
    return this.body(response, () => response.json());
  }

  text(response: Response): Promise<string> {
    return this.body(response, () => response.text());
  }

  private async describe(response: Response) {
    try {
      const data = readObject(await this.json(response));
      const nested = readObject(data?.error);
      const codes = [data?.code, nested?.code, data?.error].filter(value => typeof value === 'string');
      const code = codes.find(value => value.startsWith('unauthorized:')) ?? codes.find(value => refusalCode.test(value));
      const message = [data?.message, nested?.message, data?.error].find(value => typeof value === 'string');
      return { code: typeof code === 'string' ? code : undefined,
        message: typeof message === 'string' ? this.redact(message) : undefined };
    } catch (error) {
      if (!(error instanceof KaiError) || error.code !== 'SITE_CHANGED') throw error;
      return {};
    }
  }

  async recoverSession(signal = this.runSignal, refreshToken = true, allowPassword = true): Promise<void> {
    const recover = this.recover;
    if (!recover) throw authRequired();
    if (signal.aborted || this.runSignal.aborted) throw this.network(signal);
    // The shortest request deadline only limits that caller's wait. Recovery belongs to the command.
    if (!this.recovery) {
      const recoverySignal = AbortSignal.any([this.runSignal, AbortSignal.timeout(60_000)]);
      const pending = Promise.resolve().then(() => recover(recoverySignal, refreshToken, allowPassword)).then(() => {
        this.generation++;
      }).finally(() => {
        this.recovery = undefined;
      });
      this.recovery = { pending, allowPassword };
    }
    const recovery = this.recovery;
    let abort!: () => void;
    const canceled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(this.network(signal));
      signal.addEventListener('abort', abort, { once: true });
    });
    try { await Promise.race([recovery.pending, canceled]); }
    catch (error) {
      // A normal request may still recover if a cookie-only probe couldn't sign in.
      if (allowPassword && !recovery.allowPassword && !signal.aborted && !this.runSignal.aborted) {
        return this.recoverSession(signal, refreshToken, allowPassword);
      }
      throw error;
    }
    finally { signal.removeEventListener('abort', abort); }
  }

  async whenIdle(): Promise<void> {
    await this.recovery?.pending.catch(() => {});
  }

  async request(path: string, options: RequestOptions = {}): Promise<Response> {
    const { bearer, chat, recover, beforeSend, beforeFetch, ...init } = options;
    const url = new URL(path, SITE);
    if (url.origin !== SITE) throw new KaiError('INTERNAL', 'Invalid API destination.');
    const signal = this.signal(init.signal ?? undefined);

    const send = () => {
      // A caller can bind a request body to the session that prepared it, including after auth recovery.
      beforeSend?.();
      const headers = new Headers(init.headers);
      if (bearer && this.session.jwt) headers.set('authorization', 'Bearer ' + this.session.jwt.token);
      return this.raw(url, { ...init, headers, signal, beforeFetch });
    };
    const check = async (response: Response) => {
      if (response.status === 401) {
        await response.body?.cancel();
        return { unauthorized: true };
      }
      const error = chat && !response.ok ? await this.describe(response) : undefined;
      return { unauthorized: error?.code?.startsWith('unauthorized:') ?? false, error };
    };

    const generation = this.generation;
    let response = await send();
    if (recover === false && response.status === 401) return response;
    let result = await check(response);
    if (result.unauthorized) {
      if (recover === false) throw authRequired();
      // Concurrent quota/estimates/economy 401s share one login. Late 401s reuse the refreshed session.
      if (generation === this.generation) {
        await this.recoverSession(signal, url.pathname !== '/api/auth/token');
      }
      response = await send();
      result = await check(response);
    }
    if (result.unauthorized) throw authRequired();
    if (!response.ok && chat) {
      const message = result.error?.message;
      const description = message ? 'The site rejected the message (HTTP ' + response.status + '): ' + message
        : 'The chat request failed (HTTP ' + response.status + ').';
      throw chatRefusal(result.error?.code, description) ?? new KaiError('API_ERROR', description);
    }
    return response;
  }
}
