import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { confirm, input, select } from '@inquirer/prompts';
import lockfile from 'proper-lockfile';
import { toJSON } from 'seroval';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SiteData } from '../src/api/data.js';
import { SITE, SSO, SessionStore } from '../src/auth/cookies.js';
import { keychain } from '../src/auth/creds.js';
import { Auth } from '../src/auth/session.js';
import { configCommand, configHelp } from '../src/commands/config.js';
import { configKeys, defaults, getConfig, loadConfig, preferences, setConfig } from '../src/config.js';
import * as localPaths from '../src/paths.js';

vi.mock('@inquirer/prompts', () => ({ confirm: vi.fn(), input: vi.fn(), select: vi.fn() }));

let home: string;
const { paths } = localPaths;
const controller = () => new AbortController();
const read = () => loadConfig(paths().configFile);
const offline = 'data:text/javascript,' + encodeURIComponent('globalThis.fetch = () => { throw new Error("Unexpected network request"); };');

beforeEach(async () => {
  await mkdir('.tmp-test', { recursive: true });
  home = await mkdtemp(resolve('.tmp-test', 'config-'));
  vi.stubEnv('KAI_HOME', home);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
  vi.spyOn(keychain, 'get').mockResolvedValue(null);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function run(command: Parameters<typeof configCommand>[0], json = false, signal = controller().signal) {
  let stdout = '';
  let stderr = '';
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true; });
  try {
    const exit = await configCommand(command, json, signal);
    return { exit, stdout, stderr };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

const set = (key: string, value: string, json = false) => run({ action: 'set', key, value }, json);
const unset = (key: string, json = false) => run({ action: 'unset', key }, json);
const get = (key: string, json = false) => run({ action: 'get', key }, json);
const payload = ({ stdout }: { stdout: string }) => JSON.parse(stdout);
const terminalError = 'kai config edit needs a terminal; use kai config set <key> <value>.';
const credentialNote = 'The saved password stays in the keychain. Run kai logout --forget first to remove it.';

function withTty(stdin: boolean, stdout: boolean) {
  for (const [stream, isTTY] of [[process.stdin, stdin], [process.stdout, stdout]] as const) {
    // Restore the original descriptor, including when the property was absent.
    const descriptor = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    Object.defineProperty(stream, 'isTTY', { configurable: true, value: isTTY });
    ttyCleanup.push(() => {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
      else Reflect.deleteProperty(stream, 'isTTY');
    });
  }
}

const ttyCleanup: (() => void)[] = [];
afterEach(() => ttyCleanup.splice(0).reverse().forEach(restore => restore()));

function menus(...selections: (string | RegExp)[]) {
  for (const expected of selections) {
    vi.mocked(select).mockImplementationOnce(async ({ choices }, context) => {
      expect(context?.signal).toBeInstanceOf(AbortSignal);
      const names = choices.map(choice => 'name' in choice ? choice.name : undefined);
      const choice = choices.find(choice => 'name' in choice && choice.name &&
        (typeof expected === 'string' ? choice.name === expected : expected.test(choice.name)));
      expect(names, 'Expected menu option ' + expected).toContainEqual(typeof expected === 'string' ? expected
        : expect.stringMatching(expected));
      return (choice as { value: never }).value;
    });
  }
}

async function savedSession() {
  const storage = paths();
  const session = new SessionStore(storage.session);
  session.jar.setCookieSync('session=fixture; Secure; Path=/', SITE);
  await session.save();
  await writeFile(storage.endpoints, JSON.stringify({
    bundle: 'index-fixture.js', discoveredAt: Date.now(), checkedAt: Date.now(), candidates: [],
    fns: { quota: '1'.repeat(64), estimates: '2'.repeat(64), economy: '3'.repeat(64), settings: '4'.repeat(64) },
  }));
}

test('the registry covers defaults and every field of built-in and new profiles', () => {
  const config = defaults();
  expect(Object.keys(config.profiles)).toEqual(['reviewer', 'cheap']);
  for (const entry of configKeys) {
    if (entry.key.includes('<name>')) {
      expect(entry.default).toBe('inherit');
      for (const name of ['reviewer', 'coder']) {
        const key = entry.key.replace('<name>', name);
        setConfig(config, key, entry.example);
        expect(getConfig(config, key)).toEqual({ model: 'gpt-6-1-sol', effort: 'high', 'percent-or-none': entry.example === 'none' ? null : 20, boolean: true }[entry.type]);
      }
    } else expect(getConfig(config, entry.key)).toEqual(entry.default);
  }
  expect(preferences(defaults(), 'reviewer', {})).toEqual({ model: 'gpt-6-1-sol', effort: 'high', maxCost: null, weeklyCap: 20, web: false });
  const inherited = defaults();
  setConfig(inherited, 'defaults.maxCost', '20');
  setConfig(inherited, 'profiles.coder', '{}');
  expect(preferences(inherited, 'coder', {}).maxCost).toBe(20);
  setConfig(inherited, 'profiles.coder.maxCost', 'none');
  expect(preferences(inherited, 'coder', {}).maxCost).toBeNull();
  expect(preferences(inherited, 'coder', {}).weeklyCap).toBe(20);
  setConfig(inherited, 'profiles.coder.weeklyCap', '0');
  expect(preferences(inherited, 'coder', {}).weeklyCap).toBe(0);
  setConfig(inherited, 'profiles.coder.weeklyCap', 'none');
  expect(preferences(inherited, 'coder', {}).weeklyCap).toBeNull();
  setConfig(inherited, 'chat.confirmCost', 'off');
  expect(inherited.chat.confirmCost).toBe(false);
});

test.each([['ON', true], ['off', false], ['True', true], ['FALSE', false], ['yes', true], ['No', false]])(
  'set stores boolean word %s as a boolean', async (word, value) => {
    expect(payload(await set('defaults.web', word as string, true))).toMatchObject({ new: value });
  },
);

test('set prints exact change lines, retains quoted JSON strings and accepts none and mixed-case effort', async () => {
  expect((await set('defaults.effort', 'HiGH')).stdout).toBe('defaults.effort: medium → high\n');
  expect(payload(await set('defaults.maxCost', '20', true))).toEqual({ ok: true, key: 'defaults.maxCost', old: null, new: 20 });
  expect((await set('defaults.maxCost', 'none')).stdout).toBe('defaults.maxCost: 20% → none\n');
  expect((await set('defaults.model', '"gpt-6-luna"')).stdout).toBe('defaults.model: gpt-6-1-sol → gpt-6-luna\n');
  for (const word of ['none', 'null']) {
    expect(payload(await set('auth.username', JSON.stringify(word), true)).new).toBe(word);
    expect(payload(await set('auth.username', word, true)).new).toBeNull();
  }
  expect(payload(await set('auth.username', '12345', true)).new).toBe('12345');
});

test.each([
  ['defaults.effor', 'high', 'Unknown config key: defaults.effor. Did you mean defaults.effort? Run kai config keys for the list.'],
  ['profiles.coder.modl', 'm', 'Unknown config key: profiles.coder.modl. Did you mean profiles.coder.model? Run kai config keys for the list.'],
  ['random.value', '1', 'Unknown config key: random.value. Run kai config keys for the list.'],
  ['defaults.effort', 'fast', 'defaults.effort must be low, medium or high.'],
  ['chat.autopull', '1', 'chat.autopull must be on or off.'],
  ['defaults.maxCost', '1e999', 'defaults.maxCost must be a number of 0 or more, or none.'],
  ['defaults.maxCost', '-2', 'defaults.maxCost must be a number of 0 or more, or none.'],
  ['defaults.model', '""', 'defaults.model must be a nonempty string.'],
  ['auth', '[]', 'auth must be an object.'],
  ['profiles.coder', 'false', 'profiles.coder must be an object.'],
  ['profiles.CODER.model', 'm', 'Profile names must be 1–24 lowercase letters, digits or hyphens.'],
  ['auth.toKen', 'x', 'Invalid config key.'],
  ['defaults', '{"__proto__":{}}', 'Invalid config key.'],
  ['defaults', '{"effor":"high"}', 'Unknown config key: defaults.effor. Did you mean defaults.effort? Run kai config keys for the list.'],
  ['profiles.coder', '{"web":"maybe"}', 'profiles.coder.web must be on or off.'],
])('set rejects %s = %s with the exact usage error', async (key, value, message) => {
  await expect(set(key, value)).rejects.toMatchObject({ code: 'USAGE', message });
  await expect(readFile(paths().configFile)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('whole-object writes replace registered fields and keep legacy names and extra fields', async () => {
  const { configFile } = paths();
  await writeFile(configFile, JSON.stringify({
    defaults: { model: 'old-model', effort: 'high', legacy: [1, 2] },
    profiles: { 'Old.team': { model: 'old-model', effort: 'high', oldFlag: true }, 'Other.Team': { effort: 'low' } },
    auth: { extra: 'retained' }, extra: { custom: 'retained' },
  }));
  expect(getConfig(await read(), 'profiles.Old.team.model')).toBe('old-model');
  const change = payload(await set('profiles.Old.team', '{"model":"new-model","web":"ON"}', true));
  expect(change).toEqual({ ok: true, key: 'profiles.Old.team',
    old: { model: 'old-model', effort: 'high', oldFlag: true }, new: { model: 'new-model', web: true, oldFlag: true } });
  expect(payload(await set('defaults', '{"effort":"LOW"}', true)).new).toEqual({ effort: 'low', legacy: [1, 2] });
  expect(await read()).toMatchObject({
    defaults: { model: 'gpt-6-1-sol', effort: 'low', legacy: [1, 2] },
    profiles: { 'Old.team': { model: 'new-model', oldFlag: true }, 'Other.Team': { effort: 'low' } },
    auth: { extra: 'retained' }, extra: { custom: 'retained' },
  });
  await expect(set('profiles.Old.team', '{"oldFlag":false}')).rejects.toMatchObject({ code: 'USAGE',
    message: 'Unknown config key: profiles.Old.team.oldFlag. Run kai config keys for the list.' });
});

test('dotted reads choose the longest legacy profile and ambiguous mutations leave both profiles intact', async () => {
  const profiles = { 'Team.Legacy': { model: 'short-profile-model' }, 'Team.Legacy.model': { effort: 'low' } };
  const original = JSON.stringify({ profiles });
  const { configFile } = paths();
  await writeFile(configFile, original);
  const key = 'profiles.Team.Legacy.model';
  expect(payload(await get(key, true))).toEqual(profiles['Team.Legacy.model']);
  expect((await get(key)).stdout).toBe(key + '.effort  low *\n\n* changed from the default\n');
  for (const mutation of [() => set(key, '{}'), () => unset(key)]) {
    await expect(mutation()).rejects.toMatchObject({ code: 'USAGE',
      message: 'Ambiguous config key: ' + key + ' matches more than one profile. Use kai config edit.' });
    expect(await readFile(configFile, 'utf8')).toBe(original);
  }
  expect(payload(await get('profiles.Team.Legacy', true))).toEqual(profiles['Team.Legacy']);
});

test('the default config overview matches the displayed text and effective JSON', async () => {
  expect((await run({ action: 'overview' })).stdout).toBe([
    'Config: ' + paths().configFile, '', 'Defaults', '  model       gpt-6-1-sol', '  effort      medium',
    '  max cost    none', '  weekly cap  20%', '  web         off', '', 'Profiles (use with --profile <name>)',
    '  reviewer    gpt-6-1-sol · high', '  cheap       gpt-6-luna · low', '', 'Chat', '  autopull      off', '  confirm cost  on',
    '  ui            full', '',
    'Display', '  markdown    on', '  theme       default', '  long words  keep', '  width       auto', '', 'Sign-in',
    '  username    not saved', '',
    'Change a setting: kai config set <key> <value> · all keys: kai config keys · step by step: kai config edit', '',
  ].join('\n'));
  expect(payload(await run({ action: 'overview' }, true))).toEqual(defaults());
});

test('the overview marks changes, removed built-in fields and custom overrides', async () => {
  await set('defaults.effort', 'low');
  await set('chat.autopull', 'yes');
  await set('auth.username', 'fixture-user');
  await unset('profiles.reviewer.effort');
  await set('profiles.coder', '{"model":"fixture-model","maxCost":20,"web":true}');
  await set('profiles.empty', '{}');
  const { stdout } = await run({ action: 'overview' });
  expect(stdout).toContain('  effort      low *');
  expect(stdout).toContain('  autopull      on *');
  expect(stdout).toContain('  username    fixture-user *');
  expect(stdout).toContain('  reviewer    gpt-6-1-sol *');
  expect(stdout).toContain('  coder       fixture-model · max cost 20% · web on *');
  expect(stdout).toContain('  empty       inherits the defaults\n');
  expect(stdout).toContain('\n\n* changed from the default\nChange a setting:');
});

test('list, get and keys render aligned human rows or raw JSON, and get names missing keys', async () => {
  await set('profiles.coder', '{"maxCost":20,"web":true}');
  expect(payload(await run({ action: 'list' }, true))).toEqual(await read());
  const { stdout } = await run({ action: 'list' });
  expect(stdout).toMatch(/^auth\.username +none\nchat\.autopull +off\nchat\.confirmCost +on\nchat\.ui +full\ndefaults\.effort +medium\n/);
  expect(stdout).toMatch(/profiles\.coder\.maxCost +20% \*\nprofiles\.coder\.web +on \*\n/);
  expect(stdout).toMatch(/\n\n\* changed from the default\n$/);
  expect(stdout).not.toContain('profiles.reviewer.maxCost');
  expect((await get('profiles.coder.web')).stdout).toBe('on\n');
  expect((await get('profiles.coder.maxCost')).stdout).toBe('20%\n');
  expect((await get('profiles.coder')).stdout).toBe('profiles.coder.maxCost  20% *\nprofiles.coder.web      on *\n\n* changed from the default\n');
  expect(payload(await get('profiles.coder', true))).toEqual({ maxCost: 20, web: true });
  expect(payload(await get('profiles.coder.maxCost', true))).toBe(20);
  await expect(get('defaults.effor')).rejects.toMatchObject({ code: 'USAGE',
    message: 'Unknown config key: defaults.effor. Did you mean defaults.effort? Run kai config keys for the list.' });
  expect(payload(await run({ action: 'keys' }, true))).toEqual(configKeys);
  expect((await run({ action: 'keys' })).stdout).toBe(configHelp() + '\n');
  const help = spawnSync(process.execPath, ['--import', offline, 'dist/cli.js', 'config', 'set', '--help'], { encoding: 'utf8' });
  expect(help.stdout).toContain(configHelp());
});

test('display.markdown merges into older config and is visible, validated and resettable', async () => {
  const { configFile } = paths();
  await writeFile(configFile, '{"chat":{"autopull":true}}');
  expect((await read()).display).toEqual({ markdown: true, theme: 'default', longWords: 'keep', width: 'auto' });
  expect((await run({ action: 'list' })).stdout).toMatch(/^display\.markdown +on$/mu);
  expect((await get('display.markdown')).stdout).toBe('on\n');
  expect(payload(await run({ action: 'keys' }, true))).toContainEqual(expect.objectContaining({
    key: 'display.markdown', type: 'boolean', default: true,
  }));
  await set('display.markdown', 'off');
  expect((await read()).display.markdown).toBe(false);
  expect((await unset('display.markdown')).stdout).toBe('display.markdown: off → on (default)\n');
  await writeFile(configFile, '{"display":{"markdown":"off"}}');
  await expect(read()).rejects.toMatchObject({ message: 'display.markdown must be on or off.' });
  await writeFile(configFile, '{"display":false}');
  await expect(read()).rejects.toMatchObject({ message: 'Config sections must be objects.' });
});

test('object gets show all stored fields and empty profiles in human output', async () => {
  await writeFile(paths().configFile, JSON.stringify({
    profiles: { reviewer: { maxCost: 20, legacy: true }, 'Team.Legacy': { extras: { maxCost: 25 } },
      'Team.Legacy.extras': {}, empty: {} },
    defaults: { maxCost: 30, extra: ['kept'] }, extra: { maxCost: 40 },
  }));
  const profiles = await get('profiles');
  expect(profiles.stdout).toMatch(/^profiles\.empty +inherits the defaults$/m);
  expect(profiles.stdout).toMatch(/^profiles\.Team\.Legacy\.extras +\{"maxCost":25\}$/m);
  expect(profiles.stdout).toMatch(/^profiles\.Team\.Legacy\.extras +inherits the defaults$/m);
  expect(profiles.stdout).toMatch(/^profiles\.reviewer\.legacy +on$/m);
  expect(profiles.stdout).toMatch(/^profiles\.reviewer\.maxCost +20% \*$/m);
  expect(profiles.stdout).toMatch(/\n\n\* changed from the default\n$/);
  expect((await get('profiles.empty')).stdout).toBe('profiles.empty  inherits the defaults\n');
  expect((await get('defaults')).stdout).toMatch(/^defaults\.extra +\["kept"\]$/m);
  expect((await get('extra')).stdout).toBe('extra.maxCost  40\n');
  expect(payload(await get('profiles', true))).toEqual((await read()).profiles);
});

test('unset restores defaults and built-ins, inherits profile fields and removes custom profiles', async () => {
  await set('defaults.effort', 'high');
  await set('chat.autopull', 'on');
  await set('auth.username', 'fixture-user');
  await set('profiles.reviewer', '{"web":true}');
  await set('profiles.coder', '{"maxCost":null}');
  expect((await unset('defaults.effort')).stdout).toBe('defaults.effort: high → medium (default)\n');
  expect(payload(await unset('chat.autopull', true))).toEqual({ ok: true, key: 'chat.autopull', old: true, new: false });
  expect((await unset('auth.username')).stdout).toBe('auth.username: fixture-user → none (default)\n');
  expect((await unset('profiles.coder.maxCost')).stdout).toBe('profiles.coder.maxCost: none → inherit\n');
  expect((await unset('profiles.cheap.effort')).stdout).toBe('profiles.cheap.effort: low → inherit\n');
  expect((await unset('profiles.cheap')).stdout).toMatch(/profiles\.cheap: .+ \(default\)\n$/);
  expect(payload(await unset('profiles.reviewer', true))).toEqual({
    ok: true, key: 'profiles.reviewer', old: { web: true }, new: defaults().profiles.reviewer,
  });
  expect((await unset('profiles.coder')).stdout).toBe('profiles.coder: removed\n');
  await set('profiles.coder', '{}');
  expect(payload(await unset('profiles.coder', true))).toEqual({ ok: true, key: 'profiles.coder', old: {}, new: null });
  await expect(unset('chat.autpul')).rejects.toMatchObject({ code: 'USAGE', message: expect.stringContaining('Did you mean chat.autopull?') });
  expect(await read()).toEqual(defaults());
});

test.each(['set', 'unset', 'section', 'edit'])('a saved credential triggers the username-change note for %s', async mode => {
  await writeFile(paths().configFile, '{"auth":{"username":"saved-user"}}');
  const credential = vi.mocked(keychain.get).mockResolvedValue('synthetic-keychain-fixture');
  let result;
  if (mode === 'edit') {
    withTty(true, true);
    menus('Sign-in', /^username /, 'Back', 'Done');
    vi.mocked(input).mockResolvedValue('new-user');
    result = await run({ action: 'edit' });
  } else if (mode === 'set') result = await set('auth.username', 'new-user', true);
  else if (mode === 'unset') result = await unset('auth.username', true);
  else result = await set('auth', '{}', true);
  expect(result.stderr).toBe(credentialNote + '\n');
  if (mode !== 'edit') expect(payload(result).warnings).toEqual([credentialNote]);
  expect(result.stdout).not.toContain('synthetic-keychain-fixture');
  expect(credential).toHaveBeenCalledExactlyOnceWith('saved-user');
  expect((await read()).auth.username).toBe(mode === 'edit' || mode === 'set' ? 'new-user' : null);
});

test.each([[false, true, false], [true, false, false], [true, true, true]])(
  'edit requires both TTYs and rejects JSON (stdin=%s, stdout=%s, json=%s)', async (stdin, stdout, json) => {
    withTty(stdin, stdout);
    await expect(run({ action: 'edit' }, json)).rejects.toMatchObject({ code: 'USAGE', message: terminalError });
    expect(select).not.toHaveBeenCalled();
  },
);

test('edit saves effort, validates a new profile name and restores a built-in', async () => {
  withTty(true, true);
  await set('profiles.reviewer', '{"effort":"low"}');
  menus('Defaults', /^effort /, 'high', 'Back', 'Profiles', 'New profile…', 'Back',
    'Remove a profile…', 'reviewer', 'Back', 'Done');
  vi.mocked(input).mockImplementationOnce(async ({ validate }, context) => {
    expect(context?.signal).toBeInstanceOf(AbortSignal);
    expect(await validate?.('reviewer')).toBe('Profile already exists: reviewer.');
    expect(await validate?.('Invalid.Name')).toBe('Profile names must be 1–24 lowercase letters, digits or hyphens.');
    expect(await validate?.('coder')).toBe(true);
    return 'coder';
  });
  vi.mocked(confirm).mockResolvedValueOnce(true);
  const result = await run({ action: 'edit' });
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain('defaults.effort: medium → high\nprofiles.coder: none → {}\n');
  expect(result.stdout).toMatch(/profiles\.reviewer: .+ \(default\)\n$/);
  expect(await read()).toMatchObject({ defaults: { effort: 'high' }, profiles: { reviewer: defaults().profiles.reviewer, coder: {} } });
  expect(fetch).not.toHaveBeenCalled();
});

test('edit addresses legacy profile names literally and distinguishes none from inherit', async () => {
  withTty(true, true);
  await writeFile(paths().configFile, '{"profiles":{"Old.Team":{"maxCost":20},"Old.Team.maxCost":{"model":"another"}}}');
  menus('Profiles', 'Old.Team', /^max cost /, 'Enter a value…', /^max cost /, 'Inherit', 'Back', 'Back', 'Done');
  vi.mocked(input).mockResolvedValueOnce('');
  const result = await run({ action: 'edit' });
  expect(result.stdout).toBe('profiles.Old.Team.maxCost: 20% → none\nprofiles.Old.Team.maxCost: none → inherit\n');
  expect((await read()).profiles['Old.Team']).toEqual({});
  expect((await read()).profiles['Old.Team.maxCost']).toEqual({ model: 'another' });
});

test('edit falls back after cookie-only model lookup and never uses a saved password', async () => {
  withTty(true, true);
  await savedSession();
  vi.stubEnv('KAI_USERNAME', 'fixture-user');
  vi.stubEnv('KAI_PASSWORD', 'synthetic-environment-fixture');
  const credentials = vi.spyOn(Auth.prototype, 'credentials');
  const stored = vi.mocked(keychain.get);
  const requests: string[] = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    requests.push(pathname);
    if (pathname === '/_serverFn/' + '2'.repeat(64)) return new Response(null, { status: 401 });
    if (pathname === '/api/auth/sign-in/sso') return Response.json({ url: SSO + '/login' });
    if (pathname === '/login') return new Response(await readFile('docs/fixtures/keycloak-login-excerpt.html', 'utf8'));
    throw new Error('Unexpected request ' + init?.method);
  });
  menus('Defaults', /^model /, 'Back', 'Done');
  vi.mocked(input).mockResolvedValueOnce('fixture-model');
  const result = await run({ action: 'edit' });
  expect(result.stderr).toBe("Couldn't load the model list; type a model id.\n");
  expect(result.stdout).toBe('defaults.model: gpt-6-1-sol → fixture-model\n');
  expect(requests).toEqual(['/_serverFn/' + '2'.repeat(64), '/api/auth/sign-in/sso', '/login']);
  expect(credentials).not.toHaveBeenCalled();
  expect(stored).not.toHaveBeenCalled();
});

test('edit lists live model IDs by name with rates, then accepts a manual ID', async () => {
  withTty(true, true);
  await savedSession();
  const model = (rate: number) => ({ weeklyPercent: rate / 10, weeklyPercentPer100kTokens: rate });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json(toJSON({ result: {
    estimates: { 'z-model': model(3), 'a-model': model(1.2) },
  } }).t));
  menus('Defaults', /^model /);
  vi.mocked(select).mockImplementationOnce(async ({ choices }, context) => {
    expect(context?.signal).toBeInstanceOf(AbortSignal);
    expect(choices.map(choice => 'name' in choice ? choice.name : undefined)).toEqual([
      'a-model · 1.2%week/100k', 'z-model · 3%week/100k', 'Type another id…',
    ]);
    return (choices[2] as { value: never }).value;
  });
  menus('Back', 'Done');
  vi.mocked(input).mockResolvedValueOnce('different-model');
  expect((await run({ action: 'edit' })).stdout).toBe('defaults.model: gpt-6-1-sol → different-model\n');
  expect(fetch).toHaveBeenCalledOnce();
});

test('cancelling the model lookup prevents the fallback prompt', async () => {
  withTty(true, true);
  await savedSession();
  const abort = controller();
  menus('Defaults', /^model /);
  const lookup = vi.spyOn(SiteData.prototype, 'estimates').mockImplementationOnce(async signal => {
    expect(signal).toBe(abort.signal);
    abort.abort();
    throw new Error('Lookup cancelled');
  });
  await expect(run({ action: 'edit' }, false, abort.signal)).rejects.toMatchObject({ exitCode: 130 });
  expect(lookup).toHaveBeenCalledOnce();
  expect(input).not.toHaveBeenCalled();
});

test.each(['ExitPromptError', 'AbortPromptError', 'CLI SIGINT'])('edit exits 130 and keeps earlier saves on %s', async name => {
  withTty(true, true);
  const abort = controller();
  menus('Defaults', /^effort /, 'high');
  vi.mocked(select).mockImplementationOnce(async () => {
    if (name === 'CLI SIGINT') abort.abort();
    throw Object.assign(new Error('Prompt cancelled'), { name });
  });
  await expect(run({ action: 'edit' }, false, abort.signal)).rejects.toMatchObject({ code: 'INTERRUPTED', exitCode: 130 });
  expect((await read()).defaults.effort).toBe('high');
});

test.each(['after locking', 'during the write'])('edit cancellation %s preserves atomic save semantics', async timing => {
  withTty(true, true);
  const abort = controller();
  menus('Defaults', /^effort /, 'high');
  const messages: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { messages.push(String(chunk)); return true; });
  if (timing === 'after locking') {
    const lock = lockfile.lock;
    vi.spyOn(lockfile, 'lock').mockImplementationOnce(async (...args) => {
      const release = await lock(...args);
      abort.abort();
      return release;
    });
  } else {
    const write = localPaths.writeAtomic;
    vi.spyOn(localPaths, 'writeAtomic').mockImplementationOnce(async (...args) => {
      abort.abort();
      await write(...args);
    });
  }
  await expect(configCommand({ action: 'edit' }, false, abort.signal)).rejects.toMatchObject({ exitCode: 130 });
  expect((await read()).defaults.effort).toBe(timing === 'after locking' ? 'medium' : 'high');
  expect(messages.join('')).toBe(timing === 'after locking' ? '' : 'defaults.effort: medium → high\n');
});

test('the public docs name every registry key and every top-level CLI command', async () => {
  const [config, commands] = await Promise.all([
    readFile('docs/config.md', 'utf8'), readFile('docs/commands.md', 'utf8'),
  ]);
  for (const entry of configKeys) expect(config).toContain('`' + entry.key + '`');
  const help = spawnSync(process.execPath, ['--import', offline, 'dist/cli.js', '--help'], { encoding: 'utf8' });
  expect(help.status).toBe(0);
  const names = [...help.stdout.split('Commands:\n')[1]!.matchAll(/^ {2}([a-z][\w-]+)(?:\s|$)/gm)].map(match => match[1]);
  expect(names.length).toBeGreaterThan(0);
  const headings = [...commands.matchAll(/^#+ `([^`]+)`$/gm)].map(match => match[1]);
  for (const name of names) expect(headings).toContain(name);
});

test('display.theme shares the registry choices across validation, keys and the editor', async () => {
  await writeFile(paths().configFile, '{"display":{"markdown":false}}');
  expect((await get('display.theme')).stdout).toBe('default\n');
  expect((await run({ action: 'keys' })).stdout).toMatch(/display\.theme +default, light, basic +default/u);
  await expect(set('display.theme', 'neon')).rejects.toMatchObject({
    message: 'display.theme must be default, light, basic.',
  });
  await set('display.theme', 'basic');
  expect((await read()).display.theme).toBe('basic');
  withTty(true, true);
  menus('Display', /^theme /);
  vi.mocked(select).mockImplementationOnce(async ({ choices }) => {
    expect(choices.map(choice => 'name' in choice && choice.name)).toEqual(['default', 'light', 'basic']);
    return 'light';
  });
  menus('Back', 'Done');
  await run({ action: 'edit' });
  expect((await read()).display.theme).toBe('light');
  expect((await unset('display.theme')).stdout).toBe('display.theme: light → default (default)\n');
});

test('display.longWords shares its choices across validation, keys and the editor', async () => {
  expect((await get('display.longWords')).stdout).toBe('keep\n');
  expect((await run({ action: 'keys' })).stdout).toMatch(/display\.longWords +keep, break +keep/u);
  await expect(set('display.longWords', 'wrap')).rejects.toMatchObject({ message: 'display.longWords must be keep, break.' });
  await set('display.longWords', 'break');
  expect((await read()).display.longWords).toBe('break');
  expect((await get('display.longWords')).stdout).toBe('break\n');
  expect((await unset('display.longWords')).stdout).toBe('display.longWords: break → keep (default)\n');
  withTty(true, true);
  menus('Display', /^long words /);
  vi.mocked(select).mockImplementationOnce(async ({ choices }) => {
    expect(choices.map(choice => 'name' in choice && choice.name)).toEqual(['keep', 'break']);
    return 'break';
  });
  menus('Back', 'Done');
  await run({ action: 'edit' });
  expect((await read()).display.longWords).toBe('break');
});

test('chat.ui loads, sets and rejects other values, and the editor offers its choices', async () => {
  const { configFile } = paths();
  expect((await get('chat.ui')).stdout).toBe('full\n');
  expect((await run({ action: 'keys' })).stdout).toMatch(/chat\.ui +full, line +full/u);
  await writeFile(configFile, '{"chat":{"ui":"line"}}');
  expect((await read()).chat.ui).toBe('line');
  await writeFile(configFile, '{"chat":{"ui":"fancy"}}');
  await expect(read()).rejects.toMatchObject({ message: 'chat.ui must be full, line.' });
  await writeFile(configFile, '{}');
  for (const bad of ['', 'Full ', 'box']) {
    await expect(set('chat.ui', bad)).rejects.toMatchObject({ message: 'chat.ui must be full, line.' });
  }
  expect((await set('chat.ui', 'line')).stdout).toBe('chat.ui: full → line\n');
  expect((await read()).chat.ui).toBe('line');
  withTty(true, true);
  menus('Chat', /^ui /);
  vi.mocked(select).mockImplementationOnce(async ({ choices }) => {
    expect(choices.map(choice => 'name' in choice && choice.name)).toEqual(['full', 'line']);
    return 'full';
  });
  menus('Back', 'Done');
  await run({ action: 'edit' });
  expect((await read()).chat.ui).toBe('full');
});

test('display.width accepts auto, full or 40–400 on load and set, and rejects blank, fractional, 39 and 401', async () => {
  const { configFile } = paths();
  expect((await get('display.width')).stdout).toBe('auto\n');
  expect((await run({ action: 'keys' })).stdout).toMatch(/display\.width +auto, full or 40–400 +auto/u);
  for (const [stored, value] of [['"full"', 'full'], ['100', 100], ['40', 40], ['400', 400]] as const) {
    await writeFile(configFile, '{"display":{"width":' + stored + '}}');
    expect((await read()).display.width).toBe(value);
  }
  for (const stored of ['""', '99.5', '39', '401', '"wide"', 'null']) {
    await writeFile(configFile, '{"display":{"width":' + stored + '}}');
    await expect(read()).rejects.toMatchObject({ message: 'display.width must be auto, full or 40–400.' });
  }
  await writeFile(configFile, '{}');
  for (const bad of ['', '  ', '99.5', '39', '401', 'none', '"100"']) {
    await expect(set('display.width', bad)).rejects.toMatchObject({ message: 'display.width must be auto, full or 40–400.' });
  }
  expect((await set('display.width', '100')).stdout).toBe('display.width: auto → 100\n');
  expect((await read()).display.width).toBe(100);
  expect((await set('display.width', 'FULL')).stdout).toBe('display.width: 100 → full\n');
  expect((await set('display.width', 'auto')).stdout).toBe('display.width: full → auto\n');
  expect((await unset('display.width')).stdout).toBe('display.width: auto → auto (default)\n');
});

test('display.width round-trips auto, full and 100 through the editor; empty input keeps the current value', async () => {
  withTty(true, true);
  const typed: string[] = [];
  for (const value of ['100', 'full', '', 'auto']) {
    menus('Display', /^width /);
    vi.mocked(input).mockImplementationOnce(async ({ message, validate }) => {
      expect(message).toBe('width (auto, full or 40–400)');
      expect(await validate?.('39')).toBe('display.width must be auto, full or 40–400.');
      expect(await validate?.('')).toBe(true);
      typed.push(value);
      return value;
    });
    menus('Back', 'Done');
    const { stdout } = await run({ action: 'edit' });
    const expected = { '100': 'display.width: auto → 100\n', full: 'display.width: 100 → full\n',
      '': 'display.width: full → full\n', auto: 'display.width: full → auto\n' }[value];
    expect(stdout).toBe(expected);
  }
  expect(typed).toEqual(['100', 'full', '', 'auto']);
  expect((await read()).display.width).toBe('auto');
});
