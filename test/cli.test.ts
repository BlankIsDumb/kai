import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { toJSON } from 'seroval';
import { afterEach, expect, test } from 'vitest';
import { SessionStore, SITE, SSO } from '../src/auth/cookies.js';
import { runGit } from '../src/util/review.js';
import { takeLock } from '../src/util/lock.js';

const scratch: string[] = [];
const spawnTimeout = 15_000;
const offline = 'data:text/javascript,' + encodeURIComponent(`globalThis.fetch = async () => {
  throw new Error('Unexpected network request in a CLI parsing test');
};
// Captured streams are pipes. These test-only variables stub just TTY
// capability and colour depth for the real offline CLI entry point.
for (const [stream, name] of [[process.stdout, 'KAI_TEST_OUT_DEPTH'], [process.stderr, 'KAI_TEST_ERR_DEPTH']]) {
  const depth = Number(process.env[name]);
  if (depth) Object.defineProperties(stream, {
    isTTY: { value: true },
    getColorDepth: { value: () => depth },
  });
}
`);

async function tmp() {
  await mkdir('.tmp-test', { recursive: true });
  const home = await mkdtemp(resolve('.tmp-test', 'cli-'));
  scratch.push(home);
  return home;
}

function kai(home: string, args: string[], password = '', tty?: { stdout?: number; stderr?: number }) {
  const env: NodeJS.ProcessEnv = { ...process.env, KAI_HOME: home, KAI_USERNAME: '', KAI_PASSWORD: password,
    KAI_TEST_OUT_DEPTH: String(tty?.stdout ?? ''), KAI_TEST_ERR_DEPTH: String(tty?.stderr ?? '') };
  if (tty) delete env.NO_COLOR;
  const result = spawnSync(process.execPath, ['--import', offline, 'dist/cli.js', ...args], {
    env,
    encoding: 'utf8', timeout: spawnTimeout, windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

afterEach(async () => {
  await Promise.all(scratch.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

test('a leading --force parses and request flags stay off the other help pages', async () => {
  const home = await tmp();
  const ask = kai(home, ['--force', 'ask', '--help']);
  expect(ask.status).toBe(0);
  expect(ask.stdout).toMatch(/--force\s+override the estimated-cost and quota guards/);
  for (const command of [[], ['list'], ['show']]) {
    const help = kai(home, [...command, '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).not.toMatch(/--(?:force|lock-wait|no-lock|max-input)\b/);
  }
}, 65_000);

test.each([
  [['--base', 'HEAD', '--diff', 'patch'], 'Choose one of --base, --commit, --range, --staged or --diff.'],
  [['--commit', 'HEAD', '--staged'], 'Choose one of --base, --commit, --range, --staged or --diff.'],
  [['--path', 'src/', '--diff', 'patch'], '--path needs a git mode (--base, --commit, --range or --staged).'],
  [['--guide', '-', '--brief', '-'], 'Only one --brief or --guide can read stdin.'],
  [['--range', 'HEAD'], 'Invalid --range; use <a>..<b>.'],
  [['--range', 'HEAD...HEAD'], 'Invalid --range; use <a>..<b>.'],
  [['--range', 'missing-review-test-ref..HEAD'], 'Invalid --range; use <a>..<b>.'],
  [['--range', 'HEAD..missing-review-test-ref'], 'Invalid --range; use <a>..<b>.'],
  [['--repo', 'does-not-exist'], "does-not-exist isn't inside a git repository."],
] as const)('review rejects incompatible or invalid flags (%j)', async (flags, message) => {
  const home = await tmp();
  const brief = join(home, 'brief.md');
  await writeFile(brief, 'Fixture brief');
  const run = kai(home, ['review', '--brief', brief, ...flags, '--json']);
  expect(run.status).toBe(1);
  expect(JSON.parse(run.stdout)).toMatchObject({ error: { code: 'USAGE', message } });
}, 20_000);

test.each([
  [['--max-findings', '0'], 'Maximum findings must be an integer between 1 and 50.'],
  [['--max-findings', '1.5'], 'Maximum findings must be an integer between 1 and 50.'],
] as const)('review bounds its numeric options (%j)', async (flags, message) => {
  const home = await tmp();
  const run = kai(home, ['review', '--brief', 'brief.md', ...flags, '--json']);
  expect(run.status).toBe(1);
  expect(JSON.parse(run.stdout).error).toEqual({ code: 'USAGE', message: expect.stringContaining(message) });
}, 20_000);

const fixturePatch = '--- a/changed.txt\n+++ b/changed.txt\n@@ -1 +1 @@\n-before\n+after\n';

test.each(['--inline', '--thread', '--fresh', '--max-tokens'])('review gives a Commander error for removed flag %s', async flag => {
  const home = await tmp();
  const run = kai(home, ['review', '--brief', 'brief.md', flag, '--json']);
  expect(run.status).toBe(1);
  expect(JSON.parse(run.stdout).error).toEqual({ code: 'USAGE', message: expect.stringContaining("unknown option '" + flag + "'") });
}, 20_000);

test('built kai review help shows an optional --max-input and ask still parses --inline and --thread', async () => {
  const home = await tmp();
  const help = kai(home, ['review', '--help']);
  expect(help.status).toBe(0);
  expect(help.stdout).not.toMatch(/--(?:inline|thread|fresh|max-tokens)\b/);
  expect(help.stdout.split('\n').find(line => line.includes('--max-input'))).toMatch(/maximum assembled prompt size\s*$/);
  const inline = kai(home, ['ask', '--inline', '--max-input', '1', 'prompt', '--json']);
  expect(JSON.parse(inline.stdout).error).toEqual({ code: 'USAGE', message: 'Input has 6 characters (limit 1).' });
  const thread = kai(home, ['ask', '--thread', 'bad chat', 'prompt', '--json']);
  expect(JSON.parse(thread.stdout).error).toEqual({ code: 'USAGE', message: 'Not a chat id or list number: bad chat' });
}, 50_000);

test.each([
  ['global zero', ['--lock-wait', '0', 'review']],
  ['local zero overrides global wait', ['--lock-wait', '600', 'review', '--lock-wait', '0']],
] as const)('review reaches the held lock with a zero wait (%s)', async (_case, args) => {
  const home = await tmp();
  const brief = join(home, 'brief.md');
  const diff = join(home, 'diff.patch');
  await writeFile(brief, 'Fixture brief\n');
  await writeFile(diff, fixturePatch);
  const release = await takeLock(join(home, 'kai.lock'), 0, new AbortController().signal, error => { throw error; });
  try {
    const run = kai(home, [...args, '--brief', brief, '--diff', diff, '--diff-only', '--json']);
    expect(run.status).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({ error: {
      code: 'USAGE', message: 'Another kai request holds the lock. Increase --lock-wait to queue.',
    } });
  } finally {
    await release();
  }
}, 20_000);

test('logout parses its visible --lock-wait option and list rejects --stream-json with structured usage', async () => {
  const home = await tmp();
  const logout = kai(home, ['logout', '--lock-wait', '0', '--json']);
  expect(logout.status).toBe(0);
  expect(JSON.parse(logout.stdout)).toEqual({ signedIn: false });
  expect(kai(home, ['logout', '--help']).stdout).toContain('--lock-wait <sec>');
  const list = kai(home, ['list', '--stream-json']);
  expect(list.status).toBe(1);
  expect(JSON.parse(list.stdout)).toEqual({ type: 'result', ok: false, error: {
    code: 'USAGE', message: '--stream-json is only available for ask.',
  } });
}, 50_000);

test.each([true, false])('show and ask redact a secret reference in CLI errors (JSON: %s)', async json => {
  const home = await tmp();
  const password = 'synthetic:reference-secret';
  for (const command of [['show', password], ['ask', '--thread', password, 'prompt']]) {
    const run = kai(home, [...command, ...(json ? ['--json'] : [])], password);
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain(password);
    expect(run.stderr).toContain('Not a chat id or list number: [redacted]');
    if (json) expect(JSON.parse(run.stdout)).toMatchObject({ error: {
      code: 'USAGE', message: 'Not a chat id or list number: [redacted]',
    } });
  }
}, 35_000);

test('list and show redact option errors raised before the command action', async () => {
  const home = await tmp();
  const password = '--synthetic-unknown-flag';
  for (const command of ['list', 'show']) {
    const run = kai(home, [command, password, '--json'], password);
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain(password);
    expect(JSON.parse(run.stdout)).toMatchObject({ error: { code: 'USAGE', message: "unknown option '[redacted]'" } });
  }
}, 35_000);

const fileThread = 'TMtYWB_eUvllGCXcOwtl9';
const fixtureTitle = 'File Création Task';
const workspaceId = '5'.repeat(64);
const workspaceThreadId = '6'.repeat(64);
const workspaceMessagesId = '7'.repeat(64);
const wire = (result: unknown) => JSON.stringify(toJSON({ result }).t);

function workspaceKai(home: string, args: string[], script: string) {
  const importScript = 'data:text/javascript,' + encodeURIComponent(script);
  const result = spawnSync(process.execPath, ['--import', importScript, resolve('dist/cli.js'), ...args], {
    cwd: home, env: { ...process.env, KAI_HOME: home, KAI_USERNAME: 'fixture', KAI_PASSWORD: 'fixture-password' },
    encoding: 'utf8', timeout: spawnTimeout, windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

test.each(['none', 'updated', 'kept-first'] as const)('built review records its sends and persists a %s fileRound', async fileRound => {
  const disabled = fileRound === 'none';
  const home = await tmp();
  const stamp = Date.now();
  const session = new SessionStore(join(home, 'session.json'));
  await session.jar.setCookie('session=synthetic; Secure; Path=/', SITE);
  session.setToken('header.' + Buffer.from(JSON.stringify({ exp: stamp / 1000 + 10_000 })).toString('base64url') + '.signature');
  await session.save();
  await writeFile(join(home, 'brief.md'), 'Fixture brief');
  await writeFile(join(home, 'change.patch'), fixturePatch);
  await runGit(home, ['init', '-q']);
  await writeFile(join(home, 'context.txt'), 'Tracked context');
  await runGit(home, ['add', 'context.txt']);

  const fns = { quota: '1'.repeat(64), estimates: '2'.repeat(64), economy: '3'.repeat(64), messages: '4'.repeat(64) };
  await writeFile(join(home, 'endpoints.json'), JSON.stringify({
    bundle: 'index-fixture.js', discoveredAt: stamp, checkedAt: stamp, candidates: [], fns,
  }));
  const quota = (used: number) => {
    const bucket = (usedPercent: number) => ({ usedPercent, remainingPercent: 100 - usedPercent, resetAt: stamp, status: 'available' });
    return wire({ daily: bucket(used), weekly: bucket(0), combined: bucket(used / 6) });
  };
  const events = ['first', 'round'].map((id, index) => [
    { type: 'start', messageId: id }, { type: 'data-threadid', data: fileThread },
    { type: 'text-delta', id: 'text', delta: index === 0
      ? '~~~json\n{"verdict":"PASS","needFiles":["context.txt"]}\n~~~' : '~~~json\n{"verdict":"PASS","nits":["updated"]}\n~~~' },
    { type: 'finish', finishReason: 'stop' },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n');
  const message = (id: string, role: 'user' | 'assistant', createdAt: number, modelId = 'gpt-6-1-sol') => ({
    id, messageId: id, role, createdAt, parts: [], metadata: { modelId, usdMicros: 5 },
  });
  const firstMessages = [message('user', 'user', stamp), message('first', 'assistant', stamp + 1)];
  const round = message('round', 'assistant', stamp + 2, fileRound === 'kept-first' ? 'different-model' : undefined);
  const messages = [wire(firstMessages), wire([...firstMessages, round])];
  const responses = {
    ['/_serverFn/' + fns.estimates]: wire({ estimates: { 'gpt-6-1-sol': { weeklyPercent: 1, weeklyPercentPer100kTokens: 2 } } }),
    ['/_serverFn/' + fns.economy]: await readFile(join('docs', 'fixtures', 'serverfn-economy.json'), 'utf8'),
  };
  const script = `
    const responses = ${JSON.stringify(responses)};
    const streams = ${JSON.stringify(events)};
    const messages = ${JSON.stringify(messages)};
    let chats = 0;
    globalThis.fetch = async (request, init) => {
      const { pathname } = new URL(request);
      if (pathname === '/api/chat') {
        if (++chats > ${disabled ? 1 : 2}) throw new Error('Unexpected follow-up request');
        const body = JSON.parse(init.body);
        if (chats === 1 && body.id !== undefined) throw new Error('Expected a new chat');
        if (chats === 2 && (body.id !== '${fileThread}' || !body.message.parts[0].text.includes('Tracked context'))) {
          throw new Error('Expected the file round in the same chat');
        }
        return new Response(streams[chats - 1], { headers: { 'content-type': 'text/event-stream' } });
      }
      if (pathname === '/_serverFn/${fns.quota}') return new Response(chats ? ${JSON.stringify(quota(6))} : ${JSON.stringify(quota(0))});
      if (pathname === '/_serverFn/${fns.messages}') return new Response(messages[chats - 1]);
      if (Object.hasOwn(responses, pathname)) return new Response(responses[pathname]);
      throw new Error('Unexpected request');
    };
  `;
  const review = workspaceKai(home, ['review', '--brief', 'brief.md', '--diff', 'change.patch', '--diff-only',
    ...(disabled ? ['--no-auto-files'] : []), '--json', '--out', 'review.md'], script);
  expect(review.status, review.stdout + review.stderr).toBe(0);
  const nits = fileRound === 'updated' ? ['updated'] : [];
  expect(JSON.parse(review.stdout)).toMatchObject({ verdict: 'PASS', outFiles: ['review.json', 'review.md'], review: {
    fileRound, nits,
    requestedFiles: [{ path: 'context.txt', sent: !disabled, reason: disabled ? 'automatic file requests disabled' : null }],
  } });
  expect(JSON.parse(await readFile(join(home, 'review.json'), 'utf8'))).toMatchObject({ fileRound, verdict: 'PASS', nits });
  expect(JSON.parse(await readFile(join(home, 'history.jsonl'), 'utf8'))).toMatchObject({ sends: disabled ? 1 : 2,
    turns: (disabled ? ['first'] : ['first', 'round']).map(messageId => ({ matched: true, messageId })),
  });
}, 20_000);

test('files and pull parse real CLI arguments, resolve list numbers, and share download behavior in human and JSON modes', async () => {
  const home = await tmp();
  const stamp = Date.now();
  const session = new SessionStore(join(home, 'session.json'));
  await session.jar.setCookie('session=synthetic; Secure; Path=/', SITE);
  await session.save();
  await writeFile(join(home, 'endpoints.json'), JSON.stringify({
    bundle: 'index-fixture.js', discoveredAt: stamp, checkedAt: stamp, candidates: [], fns: {
      quota: '1'.repeat(64), estimates: '2'.repeat(64), economy: '3'.repeat(64), settings: '4'.repeat(64),
      workspaceFiles: workspaceId, thread: workspaceThreadId, messages: workspaceMessagesId,
    },
  }));
  await writeFile(join(home, 'list-cache.json'), JSON.stringify({
    savedAt: new Date(stamp).toISOString(), mode: 'recent', query: null, isDone: true, cursor: null,
    items: [{ n: 1, id: fileThread, title: fixtureTitle, updatedAt: stamp }],
  }));
  const workspace = (path: string, versionId: string) => ({
    id: versionId, path, versionId, version: 2, size: 3, contentType: 'text/plain', kind: 'text', source: 'upload',
    editable: true, createdAt: stamp, updatedAt: stamp, extra: 'allowed',
  });
  const entries = [workspace('z.txt', 'zzz'), workspace('src/a.txt', 'aaa'), workspace('../unsafe.txt', 'unsafe')];
  const responsePaths = {
    ['/_serverFn/' + workspaceThreadId]: wire({
      id: fileThread, title: fixtureTitle, isLive: false, createdAt: stamp, updatedAt: stamp,
    }),
    ['/_serverFn/' + workspaceId]: wire(entries),
    ['/_serverFn/' + workspaceMessagesId]: wire([
      { id: 'assistant', messageId: 'assistant', role: 'assistant', createdAt: stamp, parts: [
        { type: 'tool-edit_file', state: 'output-available', output: { path: 'z.txt', versionId: 'old', size: 3 } },
      ] },
      { id: 'user', messageId: 'user', role: 'user', createdAt: stamp, parts: [{ type: 'text', text: 'later' }] },
    ]),
  };
  const script = String.raw`
    const responsePaths = ${JSON.stringify(responsePaths)};
    globalThis.fetch = async (request, init) => {
      const url = new URL(request);
      if (new Headers(init.headers).has('authorization')) return new Response(null, { status: 403 });
      if (url.pathname === '/api/workspace/file') {
        const version = url.searchParams.get('v');
        if (version === 'unsafe') return new Response(null, { status: 500 });
        return new Response(version);
      }
      if (Object.hasOwn(responsePaths, url.pathname)) return new Response(responsePaths[url.pathname]);
      throw new Error('Unexpected request');
    };
  `;
  const run = (args: string[]) => workspaceKai(home, args, script);
  const text = run(['files', '1']);
  expect(text.status).toBe(0);
  expect(text.stdout).toMatch(/src\/a\.txt · v2 · 3 B · text · upload · .+\nz\.txt/);
  const json = run(['files', fileThread, '--json']);
  expect(json.status).toBe(0);
  expect(JSON.parse(json.stdout).map((item: { path: string; updatedAt: string; extra: string }) =>
    [item.path, item.updatedAt, item.extra])).toEqual(['../unsafe.txt', 'src/a.txt', 'z.txt'].map(path =>
    [path, new Date(stamp).toISOString(), 'allowed']));
  const last = run(['pull', fileThread]);
  expect(last.status).toBe(0);
  expect(last.stdout).toContain('· saved z.txt (3 B)');
  expect(await readFile(join(home, 'kai-files', 'file-création-task-TMtYWB', 'z.txt'), 'utf8')).toBe('old');
  const all = run(['pull', '1', '--all', '--to', 'my output', '--json']);
  expect(all.status).toBe(0);
  expect(JSON.parse(all.stdout)).toEqual({
    saved: [{ path: 'z.txt', savedAs: 'z.txt', bytes: 3 }, { path: 'src/a.txt', savedAs: 'src/a.txt', bytes: 3 }],
    skipped: ['../unsafe.txt'],
  });
  expect(await readFile(join(home, 'my output', 'src', 'a.txt'), 'utf8')).toBe('aaa');
  const named = run(['pull', '1', 'z.txt', '--to', 'my output']);
  expect(named.status).toBe(0);
  expect(named.stdout).toContain('· saved z.txt as z (2).txt (z.txt already exists)');
  expect(run(['files', '1', '--stream-json']).stderr).toContain('--stream-json is only available for ask.');
}, 95_000);

test.each(['files', 'pull'])('%s never submits a password even when credentials are configured', async cmd => {
  const home = await tmp();
  const script = `
    globalThis.fetch = async (request, init) => {
      const url = new URL(request);
      if (url.pathname === '/api/auth/sign-in/sso') return Response.json({ url: '${SSO}/login' });
      if (url.pathname === '/login') {
        return new Response('const kcContext = {"pageId":"login","url":{"loginAction":"/realms/kmitl/login-actions/authenticate"}}');
      }
      if (init.method === 'POST') process.stderr.write('Unexpected password form POST');
      return new Response(null, { status: 401 });
    };
  `;
  const result = workspaceKai(home, [cmd, fileThread, '--json'], script);
  expect(result.status).toBe(2);
  expect(result.stderr).not.toContain('Unexpected password form POST');
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'AUTH_REQUIRED' } });
}, 20_000);

test.each([false, true])('built config redacts secrets in action and parse errors (JSON: %s)', async json => {
  const home = await tmp();
  const password = 'synthetic-config-secret';
  const cookie = 'synthetic-session-secret';
  const session = new SessionStore(join(home, 'session.json'));
  await session.jar.setCookie('session=' + cookie + '; Secure; Path=/', SITE);
  await session.save();
  for (const [args, secret, message] of [
    [['config', 'get', password], password, 'Unknown config key: [redacted]. Run kai config keys for the list.'],
    [['config', 'set', '--' + cookie], cookie, "unknown option '--[redacted]'"],
    [['--lock-wait', password, 'config', 'list'], password, "option '--lock-wait <sec>' argument '[redacted]' is invalid. " +
      'Lock wait must be a number between 0 and 9007199254740991.'],
    [['--lock-wait', 'review', 'config', 'list'], 'review', "option '--lock-wait <sec>' argument '[redacted]' is invalid. " +
      'Lock wait must be a number between 0 and 9007199254740991.'],
  ] as const) {
    const run = kai(home, [...args, ...(json ? ['--json'] : [])], secret === cookie ? password : secret);
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain(secret);
    expect(run.stderr).toBe('kai: ' + message + '\n');
    if (json) expect(JSON.parse(run.stdout)).toEqual({ ok: false, error: { code: 'USAGE', message } });
  }
}, 65_000);

test.each([false, true])('any command redacts a secret option value, also before -- (JSON: %s)', async json => {
  const home = await tmp();
  const password = 'synthetic-config-secret';
  const message = "option '--lock-wait <sec>' argument '[redacted]' is invalid. " +
    'Lock wait must be a number between 0 and 9007199254740991.';
  for (const rest of [['--', 'config', 'list'], ['ask', 'hi'], ['--', 'ask', 'hi']]) {
    const run = kai(home, [...(json ? ['--json'] : []), '--lock-wait', password, ...rest], password);
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain(password);
    expect(run.stdout + run.stderr).toContain(message);
  }
}, 50_000);

test('config get and set support the validated chat.autopull preference', async () => {
  const home = await tmp();
  expect(kai(home, ['config', 'get', 'chat.autopull']).stdout).toBe('off\n');
  const change = kai(home, ['config', 'set', 'chat.autopull', 'true']);
  expect(change.status).toBe(0);
  expect(change.stdout).toBe('chat.autopull: off → on\n');
  expect(kai(home, ['config', 'get', 'chat.autopull', '--json']).stdout.trim()).toBe('true');
  expect(kai(home, ['config', 'set', 'chat.autopull', '1']).stderr).toBe('kai: chat.autopull must be on or off.\n');
}, 65_000);

test.each(['--version', '-V'])('built kai %s reads the package version from outside the checkout cwd', async flag => {
  const home = await tmp();
  const { version } = JSON.parse(await readFile('package.json', 'utf8'));
  const result = workspaceKai(home, [flag], 'globalThis.fetch = async () => { throw new Error("Unexpected request"); };');
  expect(result.status).toBe(0);
  expect(result.stdout).toBe(version + '\n');
  expect(result.stderr).toBe('');
}, 20_000);


test('CLI help falls back to default on invalid config and error styling follows stderr', async () => {
  const home = await tmp();
  await writeFile(join(home, 'config.json'), '{invalid');
  const help = kai(home, ['list', '--help'], '', { stdout: 24 });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('\x1b[1m\x1b[38;2;255;198;88mUsage:\x1b[39m\x1b[22m');
  expect(help.stdout).toContain('\x1b[38;2;196;239;217m--more\x1b[39m');

  await writeFile(join(home, 'config.json'), '{"display":{"theme":"light"}}');
  const error = kai(home, ['list', '--unknown'], '', { stderr: 24 });
  expect(error.status).toBe(1);
  expect(error.stdout).toBe('');
  expect(error.stderr).toBe("\x1b[38;2;210;80;80mkai: unknown option '--unknown'\x1b[39m\n");

  const earlyAsk = kai(home, ['ask', '--json', '--stream-json', 'fixture'], '', { stderr: 24 });
  expect(earlyAsk.status).toBe(1);
  expect(earlyAsk.stderr).toBe('\x1b[38;2;210;80;80mkai: Choose either --json or --stream-json.\x1b[39m\n');
}, 30_000);
