// Regression tests for the problems found in the first live test against ai.kmitl.ac.th (2026-11-23):
// discovery crawl depth and missing library assets, the same-origin Referer the server functions require,
// the workspace download's pre-signed S3 redirect, and human output line breaks.
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Discovery } from '../src/api/discovery.js';
import { Http } from '../src/api/http.js';
import { pullFiles } from '../src/api/workspace.js';
import { SITE, SSO, SessionStore } from '../src/auth/cookies.js';
import { Output } from '../src/output.js';
import { paths } from '../src/paths.js';

const fixture = (name: string) => readFile(join('docs', 'fixtures', name), 'utf8');
const id = (digit: string) => digit.repeat(64);
const handler = (hash: string) => 'X=pe({method:`GET`}).handler(de(`' + hash + '`))';

const scratch: string[] = [];
async function tmp() {
  await mkdir('.tmp-test', { recursive: true });
  const path = await mkdtemp(join('.tmp-test', 'live-'));
  scratch.push(path);
  vi.stubEnv('KAI_HOME', path);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  return { ...paths(), root: path };
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(path => rm(path, { force: true, recursive: true })));
});

describe('discovery crawl', () => {
  async function site(layout: Record<string, string | 404>) {
    const storage = await tmp();
    const fetched: string[] = [];
    const bodies = { [id('1')]: await fixture('serverfn-quota.json'), [id('2')]: await fixture('serverfn-estimates.json') };
    const http = new Http(new SessionStore(storage.session), new AbortController().signal, async input => {
      const { pathname } = new URL(String(input));
      fetched.push(pathname);
      if (pathname === '/chat') return new Response('<script type="module" src="/assets/index-main.js"></script>');
      if (pathname.startsWith('/_serverFn/')) {
        const body = bodies[pathname.split('/').at(-1)!];
        return body ? new Response(body) : new Response(null, { status: 500 });
      }
      const asset = layout[pathname];
      if (asset === undefined || asset === 404) return new Response(null, { status: 404 });
      return new Response(asset);
    });
    return { discovery: new Discovery(storage.endpoints, http), fetched };
  }

  test('skips a missing library asset and stops at depth 1 once quota and estimates are found', async () => {
    const { discovery, fetched } = await site({
      '/assets/index-main.js': 'import("./route.js");import("./elk-worker.min.js");',
      '/assets/route.js': handler(id('1')) + ';' + handler(id('2')) + ';import("./deep.js");',
      '/assets/elk-worker.min.js': 404,
      '/assets/deep.js': handler(id('3')),
    });
    expect((await discovery.endpoints()).fns).toEqual({ quota: id('1'), estimates: id('2') });
    expect(fetched).toContain('/assets/elk-worker.min.js');
    expect(fetched).not.toContain('/assets/deep.js');
  });

  test('crawls deeper only while a required function is still missing', async () => {
    const { discovery, fetched } = await site({
      '/assets/index-main.js': 'import("./route.js");',
      '/assets/route.js': handler(id('1')) + ';import("./deep.js");',
      '/assets/deep.js': handler(id('2')),
    });
    expect((await discovery.endpoints()).fns).toEqual({ quota: id('1'), estimates: id('2') });
    expect(fetched).toContain('/assets/deep.js');
    // Each candidate is probed once even though the crawl continued.
    expect(fetched.filter(path => path === '/_serverFn/' + id('1'))).toHaveLength(1);
  });

  test('a missing main bundle is still fatal', async () => {
    const { discovery } = await site({ '/assets/index-main.js': 404 });
    await expect(discovery.endpoints()).rejects.toMatchObject({ code: 'SITE_CHANGED', exitCode: 7 });
  });
});

describe('request headers', () => {
  test('site GETs carry a same-origin Referer (server functions 403 without it); SSO GETs do not', async () => {
    const storage = await tmp();
    const seen: { url: string; method: string; referer: string | null; origin: string | null }[] = [];
    const http = new Http(new SessionStore(storage.session), new AbortController().signal, async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), method: init?.method ?? 'GET', referer: headers.get('referer'), origin: headers.get('origin') });
      return new Response('{}');
    });
    await http.raw(new URL('/_serverFn/' + id('1'), SITE));
    await http.raw(new URL('/api/chat', SITE), { method: 'POST', body: '{}' });
    await http.raw(new URL('/realms/kmitl/protocol/openid-connect/auth', SSO));
    expect(seen).toEqual([
      { url: SITE + '/_serverFn/' + id('1'), method: 'GET', referer: SITE + '/chat', origin: null },
      { url: SITE + '/api/chat', method: 'POST', referer: SITE + '/chat', origin: SITE },
      { url: SSO + '/realms/kmitl/protocol/openid-connect/auth', method: 'GET', referer: null, origin: null },
    ]);
  });
});

describe('workspace pull via pre-signed storage redirect', () => {
  const signed = 'https://hstd1.s3.kmitl.ac.th/aikmitl-media/workspace/abc?X-Amz-Signature=secret-signature';
  const calls = [{ toolCallId: 'c1', name: 'write_file', input: { path: 'notes/a.txt' }, output: { path: 'notes/a.txt', versionId: 'v1' } }];

  async function setup(storageAnswer: (url: URL, headers: Headers) => Response, location = signed) {
    const storage = await tmp();
    const session = new SessionStore(storage.session);
    session.jar.setCookieSync('__Secure-better-auth.session_token=site-secret; Path=/; Secure; HttpOnly', SITE);
    session.setToken('h.' + Buffer.from(JSON.stringify({ exp: 2_000_000_000 })).toString('base64url') + '.s');
    const requested: string[] = [];
    const http = new Http(session, new AbortController().signal, async (input, init) => {
      const url = new URL(String(input));
      requested.push(url.origin + url.pathname);
      const headers = new Headers(init?.headers);
      if (url.origin === SITE) {
        expect(url.pathname).toBe('/api/workspace/file');
        expect(url.searchParams.get('v')).toBe('v1');
        return new Response(null, { status: 302, headers: { location } });
      }
      return storageAnswer(url, headers);
    });
    return { http, requested, dir: join(storage.root, 'out') };
  }

  test('follows one redirect to *.s3.kmitl.ac.th without cookies, bearer or referer', async () => {
    const { http, dir } = await setup((url, headers) => {
      expect(url.hostname).toBe('hstd1.s3.kmitl.ac.th');
      expect(headers.get('cookie')).toBeNull();
      expect(headers.get('authorization')).toBeNull();
      expect(headers.get('referer')).toBeNull();
      return new Response('hello from kai');
    });
    const pulled: { path: string; bytes: number }[] = [];
    await pullFiles(http, dir, calls, () => {}, file => pulled.push(file));
    expect(pulled).toEqual([{ path: 'notes/a.txt', bytes: 14 }]);
    expect(await readFile(join(dir, 'notes', 'a.txt'), 'utf8')).toBe('hello from kai');
  });

  test('refuses a redirect to any other host, and never contacts it', async () => {
    const { http, dir, requested } = await setup(() => new Response('should not be fetched'),
      'https://evil.example.com/steal?X-Amz-Signature=x');
    await expect(pullFiles(http, dir, calls, () => {}, () => {})).rejects.toMatchObject({ code: 'SITE_CHANGED' });
    expect(requested.some(url => url.startsWith('https://evil.example.com'))).toBe(false);
  });

  test('refuses plain http and look-alike storage hosts', async () => {
    for (const location of ['http://hstd1.s3.kmitl.ac.th/x', 'https://hstd1.s3.kmitl.ac.th.evil.com/x', 'https://s3.kmitl.ac.th/x']) {
      const { http, dir } = await setup(() => new Response('nope'), location);
      await expect(pullFiles(http, dir, calls, () => {}, () => {})).rejects.toMatchObject({ code: 'SITE_CHANGED' });
    }
  });

  test('refuses a second redirect from storage', async () => {
    const { http, dir } = await setup(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/x' } }));
    await expect(pullFiles(http, dir, calls, () => {}, () => {})).rejects.toMatchObject({ code: 'SITE_CHANGED' });
  });

  test('redacts the signed storage URL from error messages', async () => {
    const { http } = await setup(() => new Response('x'));
    await http.storage(signed, new URL(SITE)).catch(() => {});
    expect(http.redact('failed at ' + signed)).not.toContain('secret-signature');
  });
});

describe('human output layout', () => {
  test('breaks the line after an unterminated answer before status lines, and only once', () => {
    const order: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { order.push('out:' + String(chunk)); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { order.push('err:' + String(chunk)); return true; });
    const output = new Output({});
    output.event({ type: 'text', delta: 'Done.' });
    output.event({ type: 'tool', name: 'write_file', input: { path: 'a.txt' } });
    output.event({ type: 'pulled', path: 'a.txt', bytes: 3 });
    expect(order).toEqual(['out:Done.', 'out:\n', 'err:· write_file a.txt\n', 'err:· pulled a.txt (3 bytes)\n']);
  });
});
