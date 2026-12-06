import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { input, password } from '@inquirer/prompts';
import { chromium, type BrowserContext, type Response as BrowserResponse } from 'playwright-core';
import { SITE, SSO, SessionStore } from '../src/auth/cookies.js';
import { keychain, markCredentialsRejected } from '../src/auth/creds.js';
import { manageCommand } from '../src/commands/manage.js';
import { loadConfig, updateConfig } from '../src/config.js';
import { paths } from '../src/paths.js';
import { takeLock } from '../src/util/lock.js';

vi.mock('@inquirer/prompts', () => ({ input: vi.fn(), password: vi.fn() }));
vi.mock('../src/auth/creds.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/auth/creds.js')>(),
  keychain: { get: vi.fn(async () => null), save: vi.fn(), forget: vi.fn() },
}));

const signal = new AbortController().signal;
let home: string;

beforeEach(async () => {
  await mkdir('.tmp-test', { recursive: true });
  home = await mkdtemp(resolve('.tmp-test', 'manage-'));
  vi.stubEnv('KAI_HOME', home);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unstubbed request'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function capture(run: () => Promise<number>) {
  const chunks: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { chunks.push(String(chunk)); return true; });
  const log = vi.spyOn(console, 'log').mockImplementation(line => { chunks.push(String(line) + '\n'); });
  try { return { exit: await run(), text: chunks.join('') }; }
  finally { out.mockRestore(); log.mockRestore(); }
}

function mockTerminal(isTTY: boolean) {
  const streams = [process.stdin, process.stderr];
  const descriptors = streams.map(stream => Object.getOwnPropertyDescriptor(stream, 'isTTY'));
  streams.forEach(stream => Object.defineProperty(stream, 'isTTY', { configurable: true, value: isTTY }));
  return () => streams.forEach((stream, index) => {
    const descriptor = descriptors[index];
    if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
    else Reflect.deleteProperty(stream, 'isTTY');
  });
}

test.each(['verified', 'no form', 'rejected'] as const)('login --save requires a fresh password flow (%s)', async scenario => {
  const storage = paths();
  const form = await readFile('docs/fixtures/keycloak-login-excerpt.html', 'utf8');
  const old = new SessionStore(storage.session);
  old.jar.setCookieSync('sso=fixture; Secure; Path=/', SSO);
  old.jar.setCookieSync('session=fixture; Secure; Path=/', SITE);
  // Use the pre-epoch format to verify even legacy sessions stay untouched on failure.
  const before = JSON.stringify({ jar: old.jar.serializeSync(), jwt: null });
  await writeFile(storage.session, before);
  await writeFile(storage.configFile, JSON.stringify({ auth: { username: 'saved-user' } }));
  await markCredentialsRejected(storage.credsRejected, 'saved-user');
  vi.stubEnv('KAI_USERNAME', 'env-user');
  vi.stubEnv('KAI_PASSWORD', 'env-password');
  vi.mocked(input).mockResolvedValue('prompted-user');
  vi.mocked(password).mockResolvedValue('fixture-password');
  let posts = 0;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input));
    const cookie = new Headers(init?.headers).get('cookie');
    // Redirect cookies should live only in memory until the password is verified.
    expect(await readFile(storage.session, 'utf8')).toBe(before);
    if (pathname.endsWith('/sign-in/sso')) {
      expect(cookie).toBeNull();
      return Response.json({ url: SSO + '/login' }, { headers: { 'set-cookie': 'state=fixture; Secure; Path=/' } });
    }
    if (pathname === '/login') {
      expect(cookie).toBeNull();
      return scenario === 'no form'
        ? new Response(null, { status: 302, headers: { location: SITE + '/chat' } })
        : new Response(form);
    }
    if (pathname.startsWith('/realms/kmitl/login-actions/')) {
      posts++;
      expect(new URLSearchParams(String(init?.body)).get('username')).toBe('prompted-user');
      if (scenario === 'rejected') return new Response(form.replace('"pageId"', '"message":{},"pageId"'));
      return new Response(null, { status: 302, headers: { location: SITE + '/chat' } });
    }
    if (pathname === '/chat') return new Response(null, { headers: { 'set-cookie': 'session=new; Secure; Path=/' } });
    if (pathname.endsWith('/get-session')) return Response.json({ user: { name: 'Fixture' } });
    throw new Error('Unstubbed request');
  });

  const restore = mockTerminal(true);
  try {
    const login = () => manageCommand('login', { save: true, json: true }, signal);
    if (scenario === 'verified') {
      expect((await capture(login)).exit).toBe(0);
      expect(keychain.save).toHaveBeenCalledExactlyOnceWith('prompted-user', 'fixture-password');
      await expect(readFile(storage.credsRejected)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(JSON.parse(await readFile(storage.session, 'utf8')).epoch).toEqual(expect.any(String));
    } else {
      await expect(login()).rejects.toMatchObject({ code: scenario === 'rejected' ? 'AUTH_BAD_CREDENTIALS' : 'AUTH_FAILED' });
      expect(keychain.save).not.toHaveBeenCalled();
      expect(await readFile(storage.session, 'utf8')).toBe(before);
      const marker = JSON.parse(await readFile(storage.credsRejected, 'utf8'));
      expect(marker.username).toBe(scenario === 'rejected' ? 'prompted-user' : 'saved-user');
    }
  } finally { restore(); }
  if (scenario === 'verified') expect(keychain.get).toHaveBeenCalledExactlyOnceWith('saved-user');
  else expect(keychain.get).not.toHaveBeenCalled();
  expect(posts).toBe(scenario === 'no form' ? 0 : 1);
  expect(password).toHaveBeenCalledWith(expect.objectContaining({ mask: true, toggleMask: false }), expect.anything());
});

test('login --save needs a TTY even when env credentials exist', async () => {
  vi.stubEnv('KAI_USERNAME', 'fixture-user');
  vi.stubEnv('KAI_PASSWORD', 'fixture-password');
  const restore = mockTerminal(false);
  try {
    await expect(manageCommand('login', { save: true, json: true }, signal)).rejects.toMatchObject({
      code: 'USAGE', message: '--save needs an interactive terminal',
    });
  } finally { restore(); }
  expect(input).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test.each([false, true])('login --save keeps concurrent config changes and warns about the replaced credential (JSON: %s)', async json => {
  const storage = paths();
  const form = await readFile('docs/fixtures/keycloak-login-excerpt.html', 'utf8');
  await writeFile(storage.configFile, '{"auth":{"username":"initial-user"},"chat":{"autopull":false},"display":{"theme":"basic"}}');
  vi.mocked(input).mockResolvedValue('fixture-user');
  vi.mocked(password).mockResolvedValue('fixture-password');
  const oldPassword = 'synthetic-keychain-fixture';
  vi.mocked(keychain.get).mockResolvedValueOnce(oldPassword);
  vi.mocked(fetch).mockImplementation(async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/auth/sign-in/sso') {
      await updateConfig(storage.configFile, config => {
        config.chat.autopull = true;
        config.auth.username = 'concurrent-user';
      });
      return Response.json({ url: SSO + '/login' });
    }
    if (pathname === '/login') return new Response(form);
    if (pathname.startsWith('/realms/kmitl/login-actions/')) {
      return new Response(null, { status: 302, headers: { location: SITE + '/chat' } });
    }
    if (pathname === '/chat') return new Response(null, { headers: { 'set-cookie': 'session=new; Secure; Path=/' } });
    if (pathname === '/api/auth/get-session') return Response.json({ user: { name: 'Fixture' } });
    throw new Error('Unexpected request during fixture login');
  });
  const restore = mockTerminal(true);
  let stderr = '';
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true; });
  try {
    const result = await capture(() => manageCommand('login', { save: true, json }, signal));
    const note = 'The saved password stays in the keychain. Run kai logout --forget first to remove it.';
    expect(result.exit).toBe(0);
    expect(stderr).toBe(note + '\n');
    expect(result.text + stderr).not.toContain(oldPassword);
    if (json) expect(JSON.parse(result.text)).toMatchObject({ signedIn: true, warnings: [note] });
    else expect(result.text).toContain('Signed in as Fixture\n');
  } finally { err.mockRestore(); restore(); }
  expect(keychain.get).toHaveBeenCalledExactlyOnceWith('concurrent-user');
  expect(await loadConfig(storage.configFile)).toMatchObject({ auth: { username: 'fixture-user' }, chat: { autopull: true } });
});

test('logout --forget preserves an autopull update made while removing the saved credential', async () => {
  const storage = paths();
  await writeFile(storage.configFile, '{"auth":{"username":"fixture-user"},"chat":{"autopull":false}}');
  vi.mocked(keychain.forget).mockImplementation(async () => {
    await updateConfig(storage.configFile, config => { config.chat.autopull = true; });
  });
  expect((await capture(() => manageCommand('logout', { forget: true, json: true }, signal))).exit).toBe(0);
  expect(keychain.forget).toHaveBeenCalledExactlyOnceWith('fixture-user');
  expect(await loadConfig(storage.configFile)).toMatchObject({ auth: { username: null }, chat: { autopull: true } });
});

test('a browser form rejection records the marker and clears pre-existing browser SSO cookies on explicit login', async () => {
  const { credsRejected } = paths();
  const form = await readFile('docs/fixtures/keycloak-login-excerpt.html', 'utf8');
  const action = SSO + '/realms/kmitl/login-actions/authenticate';
  let location = '';
  const submitted = {
    url: () => action,
    request: () => ({ method: () => 'POST' }),
    ok: () => true,
    text: async () => form.replace('"pageId"', '"message":{},"pageId"'),
  } as unknown as BrowserResponse;
  const field = { waitFor: vi.fn(), evaluate: vi.fn(async () => true), fill: vi.fn(), press: vi.fn() };
  const page = {
    setDefaultTimeout: vi.fn(),
    goto: vi.fn(async (url: string) => { location = url; }),
    url: () => location,
    evaluate: vi.fn(async () => ({ url: SSO + '/login' })),
    locator: () => ({ first: () => field }),
    waitForResponse: async (match: (response: BrowserResponse) => boolean) => {
      expect(match(submitted)).toBe(true);
      return submitted;
    },
  };
  const context = { pages: () => [page], clearCookies: vi.fn(), close: vi.fn(async () => {}) };
  vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(context as unknown as BrowserContext);
  vi.stubEnv('KAI_USERNAME', 'fixture-user');
  vi.stubEnv('KAI_PASSWORD', 'fixture-password');
  await expect(manageCommand('login', { browser: true, json: true }, signal)).rejects.toMatchObject({
    code: 'AUTH_BAD_CREDENTIALS', exitCode: 2,
  });
  expect(context.clearCookies).toHaveBeenCalledOnce();
  expect(field.press).toHaveBeenCalledExactlyOnceWith('Enter');
  expect(JSON.parse(await readFile(credsRejected, 'utf8'))).toMatchObject({ username: 'fixture-user' });
});

test('logout waits for the request lock, then stale writes cannot restore the deleted session', async () => {
  const storage = paths();
  const warn = vi.fn();
  const current = new SessionStore(storage.session, warn);
  current.jar.setCookieSync('session=fixture; Secure; Path=/', SITE);
  // A session written by the previous release is stamped at load.
  await writeFile(storage.session, JSON.stringify({ jar: current.jar.serializeSync(), jwt: null }));
  await current.load();
  expect(JSON.parse(await readFile(storage.session, 'utf8')).epoch).toEqual(expect.any(String));
  const logout = () => manageCommand('logout', { lockWait: 0, json: true }, signal);
  const release = await takeLock(storage.lock, 0, signal, error => { throw error; });
  try {
    await expect(logout()).rejects.toMatchObject({ code: 'USAGE' });
    await expect(readFile(storage.session)).resolves.toBeDefined();
  } finally { await release(); }

  expect((await capture(logout)).exit).toBe(0);
  await current.save();
  await expect(readFile(storage.session)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(warn).toHaveBeenCalledOnce();

  const replacement = new SessionStore(storage.session);
  await replacement.save();
  const contents = await readFile(storage.session, 'utf8');
  await current.save();
  expect(await readFile(storage.session, 'utf8')).toBe(contents);
  expect(warn).toHaveBeenCalledTimes(2);
});

test('logout fences a command that loaded before any session file existed', async () => {
  const storage = paths();
  const warn = vi.fn();
  const current = new SessionStore(storage.session, warn, storage.lock);
  await current.load();
  expect((await capture(() => manageCommand('logout', { lockWait: 0, json: true }, signal))).exit).toBe(0);
  current.jar.setCookieSync('session=fixture; Secure; Path=/', SITE);
  await current.save();
  await expect(readFile(storage.session)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(warn).toHaveBeenCalledOnce();

  const later = new SessionStore(storage.session, warn, storage.lock);
  await later.load();
  later.jar.setCookieSync('session=later; Secure; Path=/', SITE);
  await later.save();
  await expect(readFile(storage.session)).resolves.toBeDefined();
});

test('status and doctor show the rejection time and doctor keeps checking a broken config', async () => {
  const storage = paths();
  await markCredentialsRejected(storage.credsRejected, 'fixture-user');
  const marker = JSON.parse(await readFile(storage.credsRejected, 'utf8'));
  const label = 'Saved password rejected: ' + new Date(marker.at).toLocaleString();
  expect((await capture(() => manageCommand('status', {}, signal))).text).toContain(label);
  await writeFile(storage.configFile, '{');
  const result = await capture(() => manageCommand('doctor', { json: true, quiet: true }, signal));
  expect(result.exit).toBe(1);
  expect(JSON.parse(result.text)).toMatchObject({
    ok: false, credentialsRejectedAt: marker.at,
    checks: expect.arrayContaining([
      { name: 'Config readable', ok: false, required: true, detail: 'config.json contains invalid JSON.' },
      expect.objectContaining({ name: 'Node version ≥ 22.13', ok: true }),
      expect.objectContaining({ name: 'Config directory writable', ok: true }),
      expect.objectContaining({ name: 'Browser channel available' }),
    ]),
  });
  expect((await capture(() => manageCommand('doctor', { quiet: true }, signal))).text).toContain(label);
});

test('the public config commands emit JSON and reject streaming mode', async () => {
  const argv = process.argv;
  const previousExit = process.exitCode;
  async function cli(...args: string[]) {
    vi.resetModules();
    process.argv = [process.execPath, join('src', 'cli.ts'), ...args];
    return capture(async () => {
      await import('../src/cli.js');
      return Number(process.exitCode);
    });
  }
  try {
    expect(await cli('--json', 'config', 'set', 'defaults.model', 'fixture-model')).toEqual({ exit: 0,
      text: '{"ok":true,"key":"defaults.model","old":"gpt-6-1-sol","new":"fixture-model"}\n' });
    expect(await cli('config', 'get', 'defaults.model', '--json')).toEqual({ exit: 0, text: '"fixture-model"\n' });
    const list = await cli('config', 'list', '--json');
    expect(list.exit).toBe(0);
    expect(JSON.parse(list.text)).toMatchObject({ defaults: { model: 'fixture-model' }, profiles: { reviewer: {} } });
    const stream = await cli('config', 'list', '--stream-json', '--quiet');
    expect(stream.exit).toBe(1);
    expect(JSON.parse(stream.text)).toEqual({
      type: 'result', ok: false, error: { code: 'USAGE', message: '--stream-json is only available for ask.' },
    });
  } finally {
    process.argv = argv;
    process.exitCode = previousExit;
  }
});

test('the CLI aborts on the first SIGINT and force-exits on the second', async () => {
  const argv = process.argv;
  const previousExit = process.exitCode;
  const restore = mockTerminal(true);
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('fixture exit'); });
  let firstAborted = false;
  vi.mocked(input).mockImplementation(async (_config, context) => {
    process.emit('SIGINT');
    firstAborted = context?.signal?.aborted === true;
    expect(exit).not.toHaveBeenCalled();
    process.emit('SIGINT');
    throw new Error('force exit was expected');
  });
  try {
    vi.resetModules();
    process.argv = [process.execPath, join('src', 'cli.ts'), 'login', '--save', '--json', '--quiet'];
    const result = await capture(async () => {
      await import('../src/cli.js');
      return Number(process.exitCode);
    });
    expect(firstAborted).toBe(true);
    expect(exit).toHaveBeenCalledExactlyOnceWith(130);
    expect(result.exit).toBe(130);
    expect(JSON.parse(result.text)).toMatchObject({ error: { code: 'INTERRUPTED' } });
  } finally {
    restore();
    process.argv = argv;
    process.exitCode = previousExit;
  }
});
