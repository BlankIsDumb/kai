import { allowedUrl, SessionStore, SITE } from '../auth/cookies.js';
import { authRequired, KaiError, readObject } from '../errors.js';

type RequestOptions = RequestInit & { bearer?: boolean; chat?: boolean };

export class Http {
  private secrets = new Set<string>();
  private responseSignals = new WeakMap<Response, AbortSignal>();
  recover?: (signal: AbortSignal, refreshToken: boolean) => Promise<void>;
  private recovery?: Promise<void>;
  private generation = 0;

  constructor(
    readonly session: SessionStore,
    private readonly runSignal: AbortSignal,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  hide(secret: string | undefined) {
    if (secret) this.secrets.add(secret);
  }

  redact(message: string) {
    const secrets = [...this.secrets, this.session.jwt?.token,
      ...(this.session.jar.serializeSync()?.cookies ?? []).map(cookie => cookie.value)];
    for (const secret of secrets.sort((a, b) => (b?.length ?? 0) - (a?.length ?? 0))) {
      if (secret) {
        message = message.replaceAll(secret, '[redacted]');
        for (const encoded of [encodeURIComponent(secret), new URLSearchParams({ v: secret }).toString().slice(2)]) {
          if (encoded !== secret) message = message.replaceAll(encoded, '[redacted]');
        }
      }
    }
    return message;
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

  async raw(url: URL, init: RequestInit = {}): Promise<Response> {
    if (!allowedUrl(url)) throw new KaiError('SITE_CHANGED', 'The site returned an unexpected destination.');
    const signal = this.signal(init.signal ?? undefined);
    const headers = new Headers(init.headers);
    const cookies = await this.session.jar.getCookies(url.href);
    for (const cookie of cookies) this.hide(cookie.value);
    if (cookies.length) headers.set('cookie', cookies.map(cookie => cookie.cookieString()).join('; '));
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
      const code = [data?.code, nested?.code, data?.error]
        .find(value => typeof value === 'string' && /^(?:rate_limit|unauthorized):/.test(value));
      const message = [data?.message, nested?.message, data?.error].find(value => typeof value === 'string');
      return { code: typeof code === 'string' ? code : undefined,
        message: typeof message === 'string' ? this.redact(message) : undefined };
    } catch (error) {
      if (!(error instanceof KaiError) || error.code !== 'SITE_CHANGED') throw error;
      return {};
    }
  }

  async request(path: string, options: RequestOptions = {}): Promise<Response> {
    const { bearer, chat, ...init } = options;
    const url = new URL(path, SITE);
    if (url.origin !== SITE) throw new KaiError('INTERNAL', 'Invalid API destination.');
    const signal = this.signal(init.signal ?? undefined);

    const send = () => {
      const headers = new Headers(init.headers);
      if (bearer && this.session.jwt) headers.set('authorization', 'Bearer ' + this.session.jwt.token);
      return this.raw(url, { ...init, headers, signal });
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
    let result = await check(response);
    if (result.unauthorized) {
      if (!this.recover) throw authRequired();
      // Concurrent quota/estimates/economy 401s share one login. Late 401s reuse the refreshed session.
      if (generation === this.generation) {
        this.recovery ??= this.recover(signal, url.pathname !== '/api/auth/token').then(() => {
          this.generation++;
          this.recovery = undefined;
        });
        await this.recovery;
      }
      response = await send();
      result = await check(response);
    }
    if (result.unauthorized) throw authRequired();
    if (!response.ok && chat) {
      const code = result.error?.code?.startsWith('rate_limit:') ? 'QUOTA' : 'API_ERROR';
      throw new KaiError(code, result.error?.message ?? 'The chat request failed (HTTP ' + response.status + ').');
    }
    return response;
  }
}

