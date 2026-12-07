import { readFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chatBody, sendChat } from '../src/api/chat.js';
import { classify, Discovery, getCandidates } from '../src/api/discovery.js';
import { Http } from '../src/api/http.js';
import { ChatStream } from '../src/api/sse.js';
import { decodeServerFn, encodePayload } from '../src/api/seroval.js';
import { SITE, SSO, SessionStore } from '../src/auth/cookies.js';
import { loginHttp, parseKcContext } from '../src/auth/login-http.js';
import { Auth } from '../src/auth/session.js';
import { loadConfig } from '../src/config.js';
import { paths } from '../src/paths.js';

const fixture = (name: string) => readFile(join('docs', 'fixtures', name), 'utf8');
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const userAgent = `kai-cli/${version} (node ${process.version}; ${process.platform})`;
const responseFixtures = {
  quota: {
    daily: { usedPercent: 83.17219999999999, remainingPercent: 16.82780000000001, resetAt: 1795485600000, status: 'available' },
    weekly: { usedPercent: 0, remainingPercent: 100, resetAt: 1795971600000, status: 'available' },
    combined: { usedPercent: 13.862033333333335, remainingPercent: 86.13796666666667, resetAt: 1795485600000, status: 'available' },
  },
  estimates: {
    estimates: {
      'claude-fable-5-2': { weeklyPercent: 6.7, weeklyPercentPer100kTokens: 33 },
      'claude-opus-5-5': { weeklyPercent: 2.8, weeklyPercentPer100kTokens: 8.4 },
      'gpt-6-1-sol': { weeklyPercent: 0.36, weeklyPercentPer100kTokens: 2 },
    },
  },
  economy: {
    enabled: false, allowedModelIds: ['gemini-3.8-flash', 'deepseek-v4-1-flash'], fallbackModelId: 'gemini-3.8-flash',
    modelAliases: { 'gemini-3.8-flash': 'Gemini Flash', 'deepseek-v4-1-flash': 'DeepSeek Flash' },
    title: 'Economy Mode is Activated', message: 'Premium models are paused until full service returns.', enabledAt: null,
  },
  'workspace-list': [{
    id: 'mFIbKCT_D5NDjy5qydFZy', path: 'probe.txt', versionId: 'AV1g8pjIHCcIrmz52HS0R', version: 1, size: 16,
    contentType: 'text/plain', kind: 'text', editable: true, source: 'model', createdAt: 1795432183743, updatedAt: 1795432183743,
  }],
};

describe('Seroval', () => {
  test.each(Object.entries(responseFixtures))('decodes %s', async (name, result) => {
    const decoded = decodeServerFn(JSON.parse(await fixture('serverfn-' + name + '.json')));
    expect(decoded).toStrictEqual({ result, error: undefined, context: Object.create(null) });
    expect(classify(result)).toBe(name === 'workspace-list' ? undefined : name);
  });
  test('encodes threadId exactly, and decodes the fixture node', async () => {
    const data = { data: { threadId: 'THREAD_ID_PLACEHOLDER' } };
    const expected = JSON.parse(await fixture('serverfn-payload-threadId.json'));
    expect(encodePayload(data)).toEqual(expected);
    expect(decodeServerFn(expected.t)).toEqual(data);
    expect(() => decodeServerFn({ t: 9999 })).toThrow(expect.objectContaining({ code: 'SITE_CHANGED' }));
  });
});

async function* splitBytes(value: string, seed?: number) {
  const bytes = Buffer.from(value);
  for (let offset = 0; offset < bytes.length;) {
    if (seed !== undefined) seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const size = seed === undefined ? bytes.length : (seed % 7) + 1;
    yield bytes.subarray(offset, offset + size);
    offset += size;
  }
}

describe('SSE', () => {
  test.each([
    ['sse-text.txt', 'pong', 'stop', 'tmJblrZubc147fQ0uYmEN', 0],
    ['sse-tools-truncated.txt', 'done.', 'length', 'fwEqQ2H4N31rOVxEC8rTB', 2],
  ] as const)('parses %s at arbitrary byte boundaries', async (name, text, finish, streamId, tools) => {
    const input = await fixture(name);
    const reference = new ChatStream();
    await reference.consume(splitBytes(input));
    expect(reference.text).toBe(text);
    expect(reference.finishReason).toBe(finish);
    expect(reference.threadId).toBe('wF0qVq7q7D8Lc-kmrVJal');
    expect(reference.streamId).toBe(streamId);
    expect(reference.modelUsed).toBe('Gemini 3.1 Flash Lite');
    expect(reference.toolCalls).toHaveLength(tools);
    if (tools) {
      expect(reference.toolCalls).toEqual([
        { toolCallId: 'call_1490616805765503161', name: 'write_file',
          input: { path: 'probe.txt', content: 'hello from probe' },
          output: { path: 'probe.txt', fileId: 'mFIbKCT_D5NDjy5qydFZy', versionId: 'AV1g8pjIHCcIrmz52HS0R',
            version: 1, size: 16, created: true } },
        { toolCallId: 'call_10376814223685828831', name: 'present_files', input: { paths: ['probe.txt'] } },
      ]);
    }
    for (const seed of [0, 19, 101, 4294967295]) {
      const actual = new ChatStream();
      await actual.consume(splitBytes(input, seed));
      expect(actual).toStrictEqual(expect.objectContaining({
        threadId: reference.threadId, streamId, modelUsed: reference.modelUsed, text, finishReason: finish,
        toolCalls: reference.toolCalls,
      }));
    }
  });

  test('collects interleaved text ids, preserves UTF-8 and keeps partial text on disconnect', async () => {
    const stream = new ChatStream();
    await expect(stream.consume(splitBytes(
      'data: {"type":"text-start","id":"a"}\r\n\r\n' +
      'data: {"type":"text-delta","id":"b","delta":"ปลา"}\r\n\r\n' +
      'data: {"type":"text-delta","id":"a","delta":"😺"}\r\n\r\n', 3,
    ))).rejects.toMatchObject({ code: 'NETWORK' });
    expect(stream.text).toBe('😺ปลา');
  });

  test('maps stream errors and keeps completed deltas', async () => {
    const stream = new ChatStream(undefined, message => message.replace('quota', '[redacted]'));
    await expect(stream.consume(splitBytes(
      'data: {"type":"text-delta","id":"a","delta":"partial"}\n\n' +
      'data: {"type":"error","errorText":"Weekly quota exceeded"}\n\n',
    ))).rejects.toMatchObject({ code: 'QUOTA', message: 'The site reported an error: Weekly [redacted] exceeded' });
    expect(stream.text).toBe('partial');
  });
});

const scratch: string[] = [];
async function tmp() {
  await mkdir('.tmp-test', { recursive: true });
  const path = await mkdtemp(join('.tmp-test', 'protocol-'));
  scratch.push(path);
  vi.stubEnv('KAI_HOME', path);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  return paths();
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(path => rm(path, { force: true, recursive: true })));
});

const id = (digit: string) => digit.repeat(64);
const handler = (method: string, hash: string) => 'X=pe({method:`' + method + '`}).handler(de(`' + hash + '`))';

test('discovers GET functions across bundle assets, caches them and repairs a stale id once', async () => {
  const storage = await tmp();
  let bundle = 'one';
  const requestPaths: string[] = [];
  const bodies = Object.fromEntries(await Promise.all(['quota', 'estimates', 'economy'].map(async name =>
    [name, await fixture('serverfn-' + name + '.json')])));
  const http = new Http(new SessionStore(storage.session), new AbortController().signal, async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    requestPaths.push(pathname);
    const quotaId = id(bundle === 'one' ? '1' : '5');
    if (pathname === '/chat') return new Response('<script src="/assets/index-' + bundle + '.js" type="module"></script>');
    if (pathname.endsWith('index-' + bundle + '.js')) {
      return new Response('import "./nested.js";' + handler('GET', quotaId) + ';' + handler('POST', id('4')));
    }
    if (pathname.endsWith('nested.js')) return new Response(handler('GET', id('2')) + ';' + handler('GET', id('3')));
    if (pathname.startsWith('/_serverFn/')) {
      expect(new Headers(init?.headers).get('x-tsr-serverfn')).toBe('true');
      const body = { [quotaId]: bodies.quota, [id('2')]: bodies.estimates, [id('3')]: bodies.economy }[pathname.split('/').at(-1)!];
      if (body) return new Response(body, { headers: { 'x-tss-serialized': 'true' } });
    }
    return new Response(null, { status: 404 });
  });

  const warnings: string[] = [];
  const discovery = new Discovery(storage.endpoints, http, message => warnings.push(message));
  expect(getCandidates(handler('POST', id('4')) + ';' + handler('GET', id('1')))).toEqual([id('1')]);
  expect((await discovery.endpoints()).fns).toEqual({ quota: id('1'), estimates: id('2'), economy: id('3') });
  expect(warnings).toEqual(['Server function not found: settings.']);
  expect(classify({ defaultModelId: 'example', coreAIProviders: {} })).toBe('settings');
  const cached = new Discovery(storage.endpoints, http);
  expect(await cached.call('quota')).toEqual(responseFixtures.quota);
  expect(requestPaths.filter(path => path === '/chat')).toHaveLength(1);
  bundle = 'two';
  expect(await cached.call('quota')).toEqual(responseFixtures.quota);
  expect(requestPaths.filter(path => path === '/chat')).toHaveLength(2);
  expect(requestPaths).not.toContain('/_serverFn/' + id('4'));
  expect((await cached.endpoints()).bundle).toBe('index-two.js');
});

test.each(['admin-only', 'expired', 'still unauthorized'] as const)(
  'separates discovery probes from session recovery (%s)', async scenario => {
    const storage = await tmp();
    const probeCounts = [0, 0, 0, 0];
    let recoveries = 0;
    const bodies = await Promise.all(['quota', 'estimates'].map(kind => fixture('serverfn-' + kind + '.json')));
    const http = new Http(new SessionStore(storage.session), new AbortController().signal, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/chat') return new Response('<script type="module" src="/assets/index-review.js"></script>');
      if (pathname.endsWith('.js')) return new Response(['1', '2', '3', '4'].map(digit => handler('GET', id(digit))).join(';'));
      const index = Number(pathname.at(-1)) - 1;
      probeCounts[index]++;
      if (scenario === 'still unauthorized' || index === 2 || (scenario === 'expired' && index === 1 && !recoveries)) {
        return new Response(null, { status: 401 });
      }
      if (index === 3) return new Response(null, { status: 403 });
      return new Response(bodies[index]);
    });
    http.recover = async () => { recoveries++; };
    const discovery = new Discovery(storage.endpoints, http);
    if (scenario === 'still unauthorized') {
      await expect(discovery.endpoints()).rejects.toMatchObject({ code: 'AUTH_REQUIRED', exitCode: 2 });
      expect(probeCounts).toEqual([2, 2, 2, 2]);
    } else {
      expect((await discovery.endpoints()).fns).toEqual({ quota: id('1'), estimates: id('2') });
      expect(probeCounts).toEqual(scenario === 'expired' ? [1, 2, 2, 1] : [1, 1, 1, 1]);
    }
    expect(recoveries).toBe(scenario === 'admin-only' ? 0 : 1);
  },
);

test('parses the Keycloak literal, including an error summary and ignoring adjacent script text', async () => {
  const input = await fixture('keycloak-login-excerpt.html');
  expect(parseKcContext(input)).toMatchObject({
    pageId: 'login',
    loginAction: SSO + '/realms/kmitl/login-actions/authenticate?session_code=SESSION&execution=EXEC&client_id=CLIENT&tab_id=TAB',
    hasMessage: false,
  });
  const message = input.replace('"pageId"', '"message":{"type":"error","summary":"Invalid username or password."},"pageId"');
  expect(parseKcContext(message)).toMatchObject({ hasMessage: true, summary: 'Invalid username or password.' });
  expect(parseKcContext(input + '"message": true').hasMessage).toBe(false);
});

test('follows HTTP login manually, keeps redirect cookies and posts the exact form once', async () => {
  const storage = await tmp();
  const form = await fixture('keycloak-login-excerpt.html');
  let passwordPosts = 0;
  const session = new SessionStore(storage.session);
  const http = new Http(session, new AbortController().signal, async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    expect(init?.redirect).toBe('manual');
    expect(headers.get('user-agent')).toBe(userAgent);
    if (url.pathname.endsWith('/sign-in/sso')) {
      expect(init?.method).toBe('POST');
      expect(headers.get('origin')).toBe(SITE);
      expect(headers.get('referer')).toBe(SITE + '/chat');
      expect(JSON.parse(String(init?.body))).toEqual({ providerId: 'kmitl', callbackURL: '/chat' });
      return Response.json({ url: SSO + '/step-one' }, { headers: { 'set-cookie': 'state=st; Secure; Path=/' } });
    }
    if (url.pathname === '/step-one') return new Response(form, { headers: { 'set-cookie': 'idp=one; Secure; Path=/' } });
    if (url.pathname.startsWith('/realms/kmitl/login-actions/')) {
      passwordPosts++;
      expect(headers.get('origin')).toBe(SSO);
      expect(headers.has('referer')).toBe(false);
      expect(headers.get('cookie')).toBe('idp=one');
      expect(String(init?.body)).toBe('username=test&password=mock%2Bpw&credentialId=');
      return new Response(null, { status: 302, headers: {
        location: SITE + '/api/auth/sso/callback/kmitl', 'set-cookie': 'idp=two; Secure; Path=/',
      } });
    }
    if (url.pathname === '/api/auth/sso/callback/kmitl') {
      expect(headers.get('cookie')).toBe('state=st');
      expect(init?.method).toBeUndefined();
      return new Response(null, { status: 302, headers: { location: '/chat', 'set-cookie': 'session=ok; Secure; Path=/' } });
    }
    if (url.pathname === '/chat') return new Response('');
    if (url.pathname === '/api/auth/get-session') {
      expect(headers.get('cookie')).toContain('session=ok');
      return Response.json({ user: { name: 'Fixture Person' }, session: { expiresAt: '2026-11-30' } });
    }
    throw new Error('Unstubbed request');
  });
  expect(await loginHttp(http, () => ({ username: 'test', password: 'mock+pw' }))).toEqual({
    name: 'Fixture Person', expiresAt: '2026-11-30',
  });
  expect(passwordPosts).toBe(1);
  const loaded = new SessionStore(storage.session);
  await loaded.load();
  expect(await loaded.jar.getCookieString(SSO)).toBe('idp=two');
});

test('records a rejected password and a new command submits no credentials, including from env', async () => {
  const storage = await tmp();
  const config = await loadConfig(storage.configFile);
  config.auth.username = 'test';
  const form = await fixture('keycloak-login-excerpt.html');
  const bad = form.replace('"pageId"', '"message":{"summary":"Bad password"},"pageId"');
  let posts = 0;
  const store = { get: vi.fn(async () => 'fake-password'), save: vi.fn(), forget: vi.fn() };
  const fetcher: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith('/sign-in/sso')) return Response.json({ url: SSO + '/login' });
    if (pathname === '/login') return new Response(form);
    if (pathname.startsWith('/realms/kmitl/login-actions/')) { posts++; return new Response(bad); }
    if (pathname.endsWith('/get-session')) return Response.json(null);
    throw new Error('Unstubbed request: ' + init?.method);
  };
  const command = () => new Auth(storage, config, store, new AbortController().signal, vi.fn(), fetcher);
  await expect(command().ensure()).rejects.toMatchObject({ code: 'AUTH_BAD_CREDENTIALS', exitCode: 2 });
  const marker = JSON.parse(await readFile(storage.credsRejected, 'utf8'));
  expect(marker).toEqual({ username: 'test', at: new Date(marker.at).toISOString() });
  vi.stubEnv('KAI_USERNAME', 'env-user');
  vi.stubEnv('KAI_PASSWORD', 'env-password');
  await expect(command().ensure()).rejects.toMatchObject({ code: 'AUTH_BAD_CREDENTIALS', exitCode: 2,
    message: 'The saved password was rejected at ' + new Date(marker.at).toLocaleString() + '. Run: kai login --save',
  });
  expect(posts).toBe(1);
  expect(store.get).toHaveBeenCalledOnce();
});

test('automatic login preserves network and interruption errors', async () => {
  const storage = await tmp();
  const config = await loadConfig(storage.configFile);
  const keychain = { get: vi.fn(), save: vi.fn(), forget: vi.fn() };
  const run = new AbortController();
  const off = new Auth(storage, config, keychain, run.signal, vi.fn(), async () => { throw new TypeError('offline'); });
  await expect(off.ensure()).rejects.toMatchObject({ code: 'NETWORK', exitCode: 8 });
  run.abort();
  await expect(off.ensure()).rejects.toMatchObject({ code: 'INTERRUPTED', exitCode: 130 });
  expect(keychain.get).not.toHaveBeenCalled();
});

test('reauthenticates parallel 401s once and maps unauthorized, rate-limit and ordinary chat errors', async () => {
  const storage = await tmp();
  let recoveries = 0;
  let requests = 0;
  const session = new SessionStore(storage.session);
  const http = new Http(session, new AbortController().signal, async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/denied') return new Response(null, { status: 401 });
    if (pathname === '/limited') return Response.json({ code: 'rate_limit:chat', message: 'Out of quota' }, { status: 429 });
    if (pathname === '/error') return Response.json({ error: 'This request failed' }, { status: 400 });
    requests++;
    if (!recoveries) return Response.json({ code: 'unauthorized:auth' }, { status: 403 });
    return Response.json({ ok: true });
  });
  http.recover = async () => { await Promise.resolve(); recoveries++; };
  await Promise.all([http.request('/chat', { chat: true }), http.request('/chat', { chat: true })]);
  expect(recoveries).toBe(1);
  expect(requests).toBe(4);
  await expect(http.request('/limited', { chat: true })).rejects.toMatchObject({
    code: 'QUOTA', message: 'The site rejected the message (HTTP 429): Out of quota',
  });
  await expect(http.request('/error', { chat: true })).rejects.toMatchObject({
    code: 'API_ERROR', message: 'The site rejected the message (HTTP 400): This request failed',
  });
  await expect(http.request('/denied')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(recoveries).toBe(2);
});

test('a 10 ms deadline stops only that caller and shared recovery survives a failed attempt', async () => {
  const storage = await tmp();
  let signedIn = false;
  const http = new Http(new SessionStore(storage.session), new AbortController().signal, async () =>
    new Response(null, { status: signedIn ? 204 : 401 }));
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const recover = vi.fn(async (signal: AbortSignal) => {
    started.resolve(signal);
    await finish.promise;
    signal.throwIfAborted();
    signedIn = true;
  });
  http.recover = recover;
  const short = expect(http.request('/short', { signal: AbortSignal.timeout(10) })).rejects.toMatchObject({ code: 'NETWORK' });
  const recoverySignal = await started.promise;
  const long = http.request('/long');
  await short;
  expect(recoverySignal.aborted).toBe(false);
  finish.resolve();
  expect((await long).status).toBe(204);
  expect(recover).toHaveBeenCalledOnce();

  signedIn = false;
  recover.mockRejectedValueOnce(new Error('fixture failure'));
  await expect(http.request('/fails')).rejects.toThrow('fixture failure');
  expect((await http.request('/recovers')).status).toBe(204);
  expect(recover).toHaveBeenCalledTimes(3);
});

test.each([
  [{ code: 'rate_limit:chat', message: 'Synthetic quota' }, 'QUOTA', 'Synthetic quota'],
  [{ error: { code: 'bad_model:api', message: 'Synthetic' } }, 'QUOTA', 'remaining quota'],
  [{ error: 'lite_mode:chat' }, 'MODEL_SWAP', 'Economy Mode is on'],
  [{ code: 'unknown:api', message: 'Synthetic fallback' }, 'API_ERROR', 'HTTP 400): Synthetic fallback'],
  ['plain text quota exhausted', 'API_ERROR', 'The chat request failed (HTTP 400).'],
  ['{ malformed', 'API_ERROR', 'The chat request failed (HTTP 400).'],
] as const)('maps a chat refusal %# using the allowed HTTP codes', async (body, code, message) => {
  const storage = await tmp();
  const http = new Http(new SessionStore(storage.session), new AbortController().signal, async () =>
    typeof body === 'string' ? new Response(body, { status: 400 }) : Response.json(body, { status: 400 }));
  await expect(http.request('/api/chat', { chat: true })).rejects.toMatchObject({ code,
    message: expect.stringContaining(message) });
});

test('unauthorized anywhere in a chat refusal has priority and the second refusal stops', async () => {
  const storage = await tmp();
  const fetcher = vi.fn(async () => Response.json({ code: 'bad_model:api', error: { code: 'unauthorized:synthetic' } },
    { status: 403 }));
  const http = new Http(new SessionStore(storage.session), new AbortController().signal, fetcher);
  http.recover = vi.fn(async () => {});
  await expect(http.request('/api/chat', { chat: true })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(http.recover).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test.each([
  ['start-step', { type: 'start-step' }], ['text', { type: 'text-start', id: 'synthetic' }],
  ['reasoning', { type: 'reasoning-delta', delta: 'fixture' }],
  ['tool input start', { type: 'tool-input-start', toolCallId: 'synthetic' }],
  ['tool only', { type: 'tool-output-available', toolCallId: 'synthetic', output: 'fixture' }],
] as const)('a %s event makes a following error late', async (_label, event) => {
  const stream = new ChatStream();
  const wire = [event, { type: 'error', errorText: 'Synthetic failure' }]
    .map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('');
  await expect(stream.consume(splitBytes(wire))).rejects.toMatchObject({
    code: 'API_ERROR', message: 'The site reported an error: Synthetic failure',
  });
  expect(stream.started).toBe(true);
});

test.each([
  [[], 'attachment size limit exceeded', undefined, 'API_ERROR', 'failed before the model started answering'],
  [[{ type: 'data-threadid', data: 'synthetic-thread' }], 'Synthetic failure', undefined, 'API_ERROR', 'failed before the model started answering'],
  [[{ type: 'start' }], 'Economy Mode is on, but file processing failed', undefined, 'API_ERROR', 'failed before the model started answering'],
  [[], 'Out of quota', undefined, 'QUOTA', 'Out of quota'],
  [[], 'Economy Mode is on, so this model is unavailable', undefined, 'MODEL_SWAP', 'Economy Mode is on'],
  [[], 'Economy Mode is on, so this model has no quota', undefined, 'QUOTA', 'has no quota'],
  [[], 'economy hint', 'rate_limit:chat', 'QUOTA', 'economy hint'],
  [[], 'Synthetic refusal', 'bad_model:api', 'QUOTA', 'remaining quota'],
  [[], 'Out of quota', 'lite_mode:chat', 'MODEL_SWAP', 'Economy Mode is on'],
] as const)('maps an early stream event %# in precedence order', async (events, errorText, refusal, code, message) => {
  const stream = new ChatStream();
  const wire = [...events, { type: 'error', errorText, code: refusal }]
    .map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('');
  await expect(stream.consume(splitBytes(wire))).rejects.toMatchObject({ code, message: expect.stringContaining(message) });
  expect(stream.started).toBe(false);
  expect(stream.accepted).toBe(events.some(event => event.type === 'start'));
});

test('chat omits a new thread id and sends bearer, cookies and a matching body when continuing', async () => {
  const storage = await tmp();
  const session = new SessionStore(storage.session);
  const token = 'header.' + Buffer.from(JSON.stringify({ exp: 2_000_000_000 })).toString('base64url') + '.signature';
  session.setToken(token);
  session.jar.setCookieSync('session=mock; Path=/; Secure', SITE);
  const input = { model: 'gpt-6-1-sol', effort: 'high', prompt: 'hello', web: true } as const;
  expect(chatBody(input)).not.toHaveProperty('id');
  const http = new Http(session, new AbortController().signal, async (_url, init) => {
    const headers = new Headers(init?.headers);
    expect(headers.get('origin')).toBe(SITE);
    expect(headers.get('referer')).toBe(SITE + '/chat');
    expect(headers.get('user-agent')).toBe(userAgent);
    expect(headers.get('authorization')).toBe('Bearer ' + token);
    expect(headers.get('cookie')).toBe('session=mock');
    expect(JSON.parse(String(init?.body))).toEqual({
      id: 'thread', proposedNewAssistantId: expect.stringMatching(/^[\w-]{21}$/),
      message: { role: 'user', messageId: expect.stringMatching(/^[\w-]{21}$/), parts: [{ type: 'text', text: 'hello' }] },
      model: 'gpt-6-1-sol', enabledTools: ['web_search'], tutorMode: false, imageSize: '1:1',
      reasoningEffort: 'high', mcpOverrides: {}, trigger: 'submit-message',
    });
    return new Response(await fixture('sse-text.txt'), { headers: { 'content-type': 'text/event-stream' } });
  });
  const stream = new ChatStream();
  await sendChat(http, stream, { ...input, thread: 'thread' }, 30);
  expect(stream.text).toBe('pong');
});
