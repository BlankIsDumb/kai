import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';

const scratch: string[] = [];
const offline = 'data:text/javascript,' + encodeURIComponent(`
  globalThis.fetch = async () => { throw new Error('Unexpected network request in a check CLI test'); };
  if (process.env.KAI_TEST_STDIN_TTY) Object.defineProperty(process.stdin, 'isTTY', { value: true });
`);

async function kai(args: string[], input = '', tty = false) {
  await mkdir('.tmp-test', { recursive: true });
  const home = await mkdtemp(resolve('.tmp-test', 'check-cli-'));
  scratch.push(home);
  const run = spawnSync(process.execPath, ['--import', offline, 'dist/cli.js', ...args], {
    input, encoding: 'utf8', timeout: 15_000, windowsHide: true,
    env: { ...process.env, KAI_HOME: home, KAI_USERNAME: '', KAI_PASSWORD: '', KAI_TEST_STDIN_TTY: tty ? '1' : '' },
  });
  if (run.error) throw run.error;
  return run;
}

afterEach(async () => {
  await Promise.all(scratch.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

test.each([['--json', 'check'], ['check', 'plan.md', '--rounds', '21', '--json'],
  ['--max-input', 'bad', '--json', 'check', 'plan.md']])('returns an empty check shape for parse errors %j', async (...args) => {
  const run = await kai(args);
  expect(run.status).toBe(1);
  expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, verdict: 'UNKNOWN', files: [], out: null, outFiles: [],
    error: { code: 'USAGE' }, check: { json: 'missing', round: 1, complete: false, findings: [], previous: [], unchecked: [],
      requests: [], sends: 0, first: null, allowance: null } });
}, 20_000);

test('lists check and its options in the built help', async () => {
  const root = await kai(['help']);
  expect(root.status).toBe(0);
  expect(root.stdout).toContain('check [options] <document...>');
  const run = await kai(['check', '--help']);
  expect(run.status).toBe(0);
  for (const flag of ['--guide', '--repo', '--include', '--no-named-files', '--rounds', '--previous', '--max-findings', '--out',
    '--fail-on', '--max-cost', '--allow-swap', '--timeout', '--max-input', '--lock-wait', '--no-lock', '--force']) {
    expect(run.stdout).toContain(flag);
  }
}, 35_000);

test('rejects stream JSON before processing a document', async () => {
  const run = await kai(['check', 'plan.md', '--stream-json']);
  expect(run.status).toBe(1);
  expect(JSON.parse(run.stdout)).toMatchObject({ type: 'result', verdict: 'UNKNOWN',
    error: { code: 'USAGE', message: '--stream-json is only available for ask.' } });
}, 20_000);

test('accepts piped stdin with the negated named-file option and refuses stdin on a terminal', async () => {
  const args = ['check', '-', '--repo', 'missing-check-cli-fixture', '--no-named-files', '--json'];
  const piped = await kai(args, 'A sample plan');
  expect(JSON.parse(piped.stdout).error.message).toBe("missing-check-cli-fixture isn't inside a git repository.");
  const terminal = await kai(args, '', true);
  expect(JSON.parse(terminal.stdout).error.message).toBe('Pipe the document into kai check -.');
}, 35_000);
