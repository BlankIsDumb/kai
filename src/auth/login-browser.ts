import { access, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type BrowserContext, type Locator } from 'playwright-core';
import { Http } from '../api/http.js';
import { KaiError } from '../errors.js';
import { SITE, SSO } from './cookies.js';
import { readSiteSession, rejectedLoginPage, signInBody, signInUrl, type SiteSession } from './login-http.js';
import type { Credentials } from './creds.js';

export const browserChannels = ['chrome', 'msedge', 'chromium'] as const;
const siteDomains = /^\.?(?:ai\.|sso\.)?kmitl\.ac\.th$/i;

export async function availableBrowserChannels() {
  const locations: Record<typeof browserChannels[number], string[]> = {
    chrome: [], msedge: [], chromium: [chromium.executablePath()],
  };
  if (process.platform === 'win32') {
    for (const dir of [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']]) {
      if (!dir) continue;
      locations.chrome.push(join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      locations.msedge.push(join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    locations.chrome.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    locations.msedge.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    locations.chrome.push('/opt/google/chrome/chrome');
    locations.msedge.push('/opt/microsoft/msedge/msedge');
  }
  const found = await Promise.all(browserChannels.map(async channel => {
    for (const file of locations[channel]) {
      try { await access(file, constants.X_OK); return channel; } catch { /* Try the next standard location. */ }
    }
  }));
  return found.filter(channel => channel !== undefined);
}

async function launch(profile: string, headed: boolean, signal: AbortSignal) {
  for (const channel of browserChannels) {
    signal.throwIfAborted();
    try {
      return await chromium.launchPersistentContext(profile, { channel, headless: !headed, timeout: 15_000 });
    } catch {
      // The browser may be absent or the persistent profile may be busy.
    }
  }
  throw new KaiError('AUTH_FAILED', 'Could not open the browser profile. Tried chrome, msedge and chromium.');
}

async function withContext<T>(
  profile: string, headed: boolean, signal: AbortSignal, use: (context: BrowserContext) => Promise<T>,
) {
  const context = await launch(profile, headed, signal);
  const close = () => { void context.close().catch(() => {}); };
  signal.addEventListener('abort', close, { once: true });
  try {
    signal.throwIfAborted();
    return await use(context);
  } finally {
    signal.removeEventListener('abort', close);
    await context.close().catch(() => {});
  }
}

async function validAction(field: Locator) {
  return field.evaluate(element => {
    const form = (element as HTMLInputElement).form;
    if (!form) return false;
    const url = new URL(form.action);
    return url.origin === 'https://sso.kmitl.ac.th' && !url.username && !url.password &&
      url.pathname.startsWith('/realms/kmitl/login-actions/') && form.method.toLowerCase() === 'post';
  });
}

export async function loginBrowser(
  http: Http, profile: string, credentials: () => Credentials | Promise<Credentials>, headed: boolean, signal: AbortSignal,
  fresh = false,
): Promise<SiteSession> {
  try {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    const signedIn = await withContext(profile, headed, signal, async context => {
      if (fresh) await context.clearCookies({ domain: siteDomains });
      const page = context.pages()[0] ?? await context.newPage();
      page.setDefaultTimeout(15_000);
      await page.goto(SITE + '/auth/sign-in', { waitUntil: 'domcontentloaded' });
      if (new URL(page.url()).origin !== SITE) throw new KaiError('AUTH_UNEXPECTED_PAGE', 'Unexpected browser sign-in page.');
      const checkSession = async () => {
        if (new URL(page.url()).origin !== SITE) return null;
        try {
          return readSiteSession(await page.evaluate(async () => {
            const response = await fetch('/api/auth/get-session', { signal: AbortSignal.timeout(4_000) });
            return response.ok ? response.json() : null;
          }));
        } catch { return null; } // A redirect can destroy the page context during the check.
      };
      if (new URL(page.url()).pathname === '/auth/sign-in') {
        const url = signInUrl(await page.evaluate(async body => {
          const response = await fetch('/api/auth/sign-in/sso', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
            signal: AbortSignal.timeout(15_000),
          });
          return response.ok ? response.json() : null;
        }, signInBody));
        await page.goto(url.href, { waitUntil: 'domcontentloaded' });
      }

      if (new URL(page.url()).origin === SSO) {
        let username = page.locator('input[name="username"]').first();
        let password = page.locator('input[name="password"]').first();
        try {
          await Promise.all([username.waitFor({ state: 'visible' }), password.waitFor({ state: 'visible' })]);
        } catch {
          username = page.locator('input:is([type="text"],[type="email"]):visible').first();
          password = page.locator('input[type="password"]:visible').first();
        }
        if (new URL(page.url()).origin !== SSO || !await validAction(username) || !await validAction(password)) {
          throw new KaiError('AUTH_UNEXPECTED_PAGE', 'Unexpected browser login form.');
        }
        const secret = await credentials();
        http.hide(secret.password);
        await username.fill(secret.username);
        await password.fill(secret.password);
        // Inspect the form POST's response. The original page may carry a message from an older attempt.
        const [submitted] = await Promise.all([
          page.waitForResponse(response => {
            const url = new URL(response.url());
            return response.request().method() === 'POST' && url.origin === SSO &&
              url.pathname.startsWith('/realms/kmitl/login-actions/');
          }),
          password.press('Enter'),
        ]);
        if (submitted.ok()) {
          const rejected = rejectedLoginPage(http, await submitted.text());
          if (rejected) throw rejected;
        }
      }

      const deadline = Date.now() + (headed ? 120_000 : 45_000);
      let session: SiteSession | null = null;
      do {
        signal.throwIfAborted();
        session = await checkSession();
        if (session) break;
        await delay(500, undefined, { signal });
      } while (Date.now() < deadline);
      if (!session) throw new KaiError('AUTH_FAILED', 'Browser sign-in did not establish a session.');

      // Replace previous site cookies with the authenticated browser's snapshot.
      const cookies = await context.cookies();
      await http.session.jar.removeAllCookies();
      for (const cookie of cookies) {
        const domain = cookie.domain.replace(/^\./, '');
        if (!['ai.kmitl.ac.th', 'sso.kmitl.ac.th', 'kmitl.ac.th'].includes(domain)) continue;
        const base = domain === 'sso.kmitl.ac.th' ? SSO : SITE;
        const parts = [cookie.name + '=' + cookie.value, 'Path=' + cookie.path];
        if (cookie.domain.startsWith('.')) parts.push('Domain=' + domain);
        if (cookie.expires > 0) parts.push('Expires=' + new Date(cookie.expires * 1000).toUTCString());
        if (cookie.httpOnly) parts.push('HttpOnly');
        if (cookie.secure) parts.push('Secure');
        parts.push('SameSite=' + cookie.sameSite);
        await http.session.jar.setCookie(parts.join('; '), base, { ignoreError: true });
      }
      http.session.jwt = null;
      return session;
    });
    await http.session.save();
    return signedIn;
  } catch (error) {
    if (signal.aborted || error instanceof KaiError) throw error;
    throw new KaiError('AUTH_FAILED', 'Browser sign-in failed. Try kai login --browser --headed to inspect the page.');
  }
}

export async function clearBrowserCookies(profile: string, signal: AbortSignal) {
  await withContext(profile, false, signal, async context => {
    await context.clearCookies({ domain: siteDomains });
  });
}
