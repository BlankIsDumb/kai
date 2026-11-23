import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { takeLock } from '../src/util/lock.js';

const scratch: string[] = [];
const offline = 'data:text/javascript,' + encodeURIComponent(`globalThis.fetch = async () => {
  throw new Error('Unexpected network request in a CLI parsing test');
};`);

async function tmp() {
  await mkdir('.tmp-test', { recursive: true });
  const home = await mkdtemp(resolve('.tmp-test', 'cli-'));
  scratch.push(home);
  return home;
}

function kai(home: string, args: string[], password = '') {
  const result = spawnSync(process.execPath, ['--import', offline, 'dist/cli.js', ...args], {
    env: { ...process.env, KAI_HOME: home, KAI_USERNAME: '', KAI_PASSWORD: password },
    encoding: 'utf8', timeout: 4000, windowsHide: true,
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
  expect(ask.stdout).toMatch(/--force\s+skip the cost and quota guards/);
  for (const command of [[], ['list'], ['show']]) {
    const help = kai(home, [...command, '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).not.toMatch(/--(?:force|lock-wait|no-lock|max-input)\b/);
  }
}, 15_000);

test.each([
  ['global zero', ['--lock-wait', '0', 'review']],
  ['local zero overrides global wait', ['--lock-wait', '600', 'review', '--lock-wait', '0']],
] as const)('review reaches the held lock with a zero wait (%s)', async (_case, args) => {
  const home = await tmp();
  const brief = join(home, 'brief.md');
  const diff = join(home, 'diff.patch');
  await writeFile(brief, 'Fixture brief\n');
  await writeFile(diff, 'Fixture diff\n');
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
});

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
}, 15_000);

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
}, 15_000);

test('list and show redact option errors raised before the command action', async () => {
  const home = await tmp();
  const password = '--synthetic-unknown-flag';
  for (const command of ['list', 'show']) {
    const run = kai(home, [command, password, '--json'], password);
    expect(run.status).toBe(1);
    expect(run.stdout + run.stderr).not.toContain(password);
    expect(JSON.parse(run.stdout)).toMatchObject({ error: { code: 'USAGE', message: "unknown option '[redacted]'" } });
  }
}, 15_000);
