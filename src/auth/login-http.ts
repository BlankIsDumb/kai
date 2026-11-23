import { Http } from '../api/http.js';
import { KaiError, readObject } from '../errors.js';
import { allowedUrl, SITE, SSO } from './cookies.js';
import type { Credentials } from './creds.js';

export const signInBody = { providerId: 'kmitl', callbackURL: '/chat' };

function objectContents(source: string, start: RegExp) {
  const match = start.exec(source);
  if (!match) return;
  const literal = source.slice(match.index + match[0].length);
  // Keycloakify emits a JS literal, not necessarily valid JSON. Track braces outside strings
  // to avoid reading similarly named fields from scripts that follow the context.
  let quote = '';
  let depth = 1;
  let end = 0;
  for (; end < literal.length; end++) {
    const char = literal[end]!;
    if (quote) {
      if (char === '\\') end++;
      else if (char === quote) quote = '';
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (char === '{') {
      depth++;
    } else if (char === '}' && --depth === 0) {
      break;
    }
  }
  if (depth === 0) return literal.slice(0, end);
}

export function parseKcContext(html: string) {
  const literal = objectContents(html, /\bconst\s+kcContext\s*=\s*\{/);
  if (literal === undefined) return {};
  const url = objectContents(literal, /"url"\s*:\s*\{/);
  function decoded(match: RegExpExecArray | null): string | undefined {
    if (!match) return;
    try { return JSON.parse('"' + match[1] + '"') as string; } catch { return; }
  }
  return {
    pageId: decoded(/"pageId"\s*:\s*"([^"]+)"/.exec(literal)),
    loginAction: decoded(/"loginAction"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(url ?? '')),
    hasMessage: /"message"\s*:/.test(literal),
    summary: decoded(/"message"\s*:\s*\{[^}]*?"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/s.exec(literal)),
  };
}

export function rejectedLoginPage(http: Http, html: string) {
  const rejected = parseKcContext(html);
  if (rejected.pageId === 'login' && rejected.hasMessage) {
    const summary = rejected.summary?.replace(/<[^>]*>/g, '').trim();
    return new KaiError('AUTH_BAD_CREDENTIALS', http.redact(summary || 'Keycloak rejected the credentials.'));
  }
}

export type SiteSession = { name: string | null; expiresAt: string | number | null };

export function readSiteSession(value: unknown): SiteSession | null {
  const data = readObject(value);
  const user = readObject(data?.user);
  if (!user) return null;
  const expires = readObject(data?.session)?.expiresAt;
  return {
    name: typeof user.name === 'string' && user.name !== user.email ? user.name : null,
    expiresAt: typeof expires === 'string' || typeof expires === 'number' ? expires : null,
  };
}

export async function getSession(http: Http, signal?: AbortSignal, retry = false) {
  const path = '/api/auth/get-session';
  const options = { signal: http.shortSignal(signal) };
  const response = retry ? await http.request(path, options) : await http.raw(new URL(path, SITE), options);
  if (response.status === 401) { await response.body?.cancel(); return null; }
  if (!response.ok) {
    await response.body?.cancel();
    throw new KaiError('API_ERROR', 'Could not check the site session (HTTP ' + response.status + ').');
  }
  return readSiteSession(await http.json(response));
}

export function signInUrl(value: unknown): URL {
  try {
    const raw = readObject(value)?.url;
    if (typeof raw !== 'string') throw new Error();
    const url = new URL(raw);
    if (!allowedUrl(url) || url.origin !== SSO) throw new Error();
    return url;
  } catch {
    throw new KaiError('SITE_CHANGED', 'The site did not return a valid SSO URL.');
  }
}

async function follow(http: Http, initial: URL, init: RequestInit) {
  let url = initial;
  let options = init;
  for (let hops = 0; hops < 15; hops++) {
    const response = await http.raw(url, { ...options, signal: http.shortSignal(options.signal ?? undefined) });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { url, response };
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) break;
    let next: URL;
    try { next = new URL(location, url); } catch { break; }
    if (!allowedUrl(next)) break;
    const post = options.method === 'POST';
    if (response.status === 303 || (post && [301, 302].includes(response.status))) {
      options = { signal: init.signal };
    } else if (post) {
      // Do not replay a credential-bearing form, even on a same-origin redirect.
      throw new KaiError('AUTH_FAILED', 'The sign-in form redirected without accepting the request.');
    }
    url = next;
  }
  throw new KaiError('SITE_CHANGED', 'The site returned an unexpected sign-in redirect.');
}

export async function loginHttp(
  http: Http,
  credentials: (() => Credentials | Promise<Credentials>) | undefined,
  signal?: AbortSignal,
): Promise<SiteSession | null> {
  const start = await http.raw(new URL('/api/auth/sign-in/sso', SITE), {
    method: 'POST', body: JSON.stringify(signInBody),
    headers: { 'content-type': 'application/json' }, signal: http.shortSignal(signal),
  });
  if (!start.ok) {
    await start.body?.cancel();
    throw new KaiError('AUTH_FAILED', 'Could not start SSO (HTTP ' + start.status + ').');
  }

  const landing = await follow(http, signInUrl(await http.json(start)), { signal });
  if (landing.url.origin === SITE) {
    await landing.response.body?.cancel();
    return getSession(http, signal);
  }
  if (!credentials) {
    await landing.response.body?.cancel();
    return null;
  }

  const context = parseKcContext(await http.text(landing.response));
  let action: URL | undefined;
  try { if (context.loginAction) action = new URL(context.loginAction, landing.url); } catch { /* Invalid action. */ }
  if (context.pageId !== 'login' || !action || !allowedUrl(action) || action.origin !== SSO ||
      !action.pathname.startsWith('/realms/kmitl/login-actions/')) {
    const page = /^[\w-]{1,64}$/.test(context.pageId ?? '') ? context.pageId : 'unknown';
    throw new KaiError('AUTH_UNEXPECTED_PAGE', 'Unexpected Keycloak page (pageId: ' + page + ').');
  }

  const { username, password } = await credentials();
  http.hide(password);
  const submitted = await follow(http, action, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password, credentialId: '' }),
    signal,
  });
  if (submitted.url.origin === SSO) {
    const rejected = rejectedLoginPage(http, await http.text(submitted.response));
    if (rejected) throw rejected;
  } else {
    await submitted.response.body?.cancel();
  }
  const session = await getSession(http, signal);
  if (session) return session;
  throw new KaiError('AUTH_FAILED', 'The site did not establish a session.');
}
