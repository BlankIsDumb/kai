import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { assembleReview, parseReview, runGit } from '../src/util/review.js';

const scratch: string[] = [];
const commit = (repo: string, message: string) => runGit(repo, [
  '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
  '-c', 'core.hooksPath=.git/no-hooks', 'commit', '-qm', message,
]);
const marker = '```';

afterEach(async () => {
  await Promise.all(scratch.splice(0).map(path => rm(path, { force: true, recursive: true })));
});

async function scopeFixture() {
  await mkdir('.tmp-test', { recursive: true });
  const cwd = await mkdtemp(resolve('.tmp-test', 'review-scope-'));
  scratch.push(cwd);
  const repo = join(cwd, 'repo');
  const src = join(repo, 'src');
  await mkdir(src, { recursive: true });
  await runGit(repo, ['init', '-q']);
  await writeFile(join(cwd, 'brief.md'), 'requirements');
  const file = join(src, 'main.txt');
  const other = join(repo, 'other.txt');
  await writeFile(file, 'root version\n');
  await writeFile(other, 'first other\n');
  await runGit(repo, ['add', '--', '.']);
  await commit(repo, 'root');
  const a = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();
  const committed = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  await writeFile(file, committed);
  await writeFile(other, 'second other\n');
  await runGit(repo, ['add', '--', '.']);
  await commit(repo, 'target');
  const b = (await runGit(repo, ['rev-parse', 'HEAD'])).trim();
  await writeFile(file, 'staged version\n');
  await runGit(repo, ['add', '--', 'src/main.txt']);
  await writeFile(file, 'working version\n');
  await writeFile(join(src, 'new.txt'), 'untracked in src\n');
  await writeFile(join(repo, 'new.txt'), 'untracked at root\n');
  return { cwd, repo, src, a, b, committed };
}

test('commit and range scopes use the target blobs, including a root commit and original bytes', async () => {
  const { cwd, a, b, committed } = await scopeFixture();
  const options = { brief: 'brief.md', base: 'HEAD', repo: 'repo' };
  const root = await assembleReview({ ...options, commit: a }, cwd);
  expect(root.diff).toContain('+root version');
  expect(root.files.find(file => file.label === 'src/main.txt')?.bytes.toString()).toBe('root version\n');
  for (const selection of [{ commit: b }, { range: 'HEAD^..HEAD' }]) {
    const result = await assembleReview({ ...options, ...selection }, cwd);
    expect(result.diff).toContain('-root version');
    expect(result.diff).toContain('+caf');
    expect(result.diff).not.toMatch(/staged|working|untracked/);
    expect(result.files.find(file => file.label === 'src/main.txt')?.bytes).toEqual(committed);
  }
  const warnings: string[] = [];
  const included = await assembleReview({ ...options, range: 'HEAD^..HEAD', include: ['src/main.txt'] }, cwd,
    undefined, message => warnings.push(message));
  expect(included.files.find(file => file.label === 'src/main.txt')?.bytes.toString()).toBe('working version\n');
  expect(warnings).toEqual(['--include reads the working tree, not HEAD: src/main.txt']);
});

test('staged reads the index, while base still includes tracked and untracked working-tree changes', async () => {
  const { cwd } = await scopeFixture();
  const options = { brief: 'brief.md', base: 'HEAD', repo: 'repo' };
  const staged = await assembleReview({ ...options, staged: true, path: ['src/'] }, cwd);
  expect(staged.diff).toContain('+staged version');
  expect(staged.diff).not.toMatch(/working|untracked/);
  expect(staged.files.map(file => [file.label, file.bytes.toString()])).toEqual([['src/main.txt', 'staged version\n']]);
  const working = await assembleReview(options, cwd);
  expect(working.diff).toContain('+working version');
  expect(working.diff).toContain('+untracked at root');
  expect(working.diff).toContain('+untracked in src');
  expect(working.files.map(file => file.label).sort()).toEqual(['new.txt', 'src/main.txt', 'src/new.txt']);
});

test('resolves repeated pathspecs and includes relative to --repo or the current subdirectory', async () => {
  const { cwd, src, a, b } = await scopeFixture();
  await writeFile(join(src, 'context.txt'), 'working context');
  const options = { base: 'HEAD', path: ['main.txt', 'new.txt'], include: ['context.txt'] };
  const explicit = await assembleReview({ ...options, brief: 'brief.md', repo: 'repo/src' }, cwd);
  const implicit = await assembleReview({ ...options, brief: '../../brief.md' }, src);
  for (const result of [explicit, implicit]) {
    expect(result.brief.bytes.toString()).toBe('requirements');
    expect(result.diff).toContain('+++ b/src/main.txt');
    expect(result.diff).toContain('+++ b/src/new.txt');
    expect(result.diff).not.toMatch(/untracked at root|other\.txt|context\.txt/);
    expect(result.files.map(file => file.label)).toEqual(['src/main.txt', 'src/new.txt', 'src/context.txt']);
  }
  const ranged = await assembleReview({ ...options, include: [], brief: 'brief.md', repo: 'repo/src', range: a + '..' + b }, cwd);
  expect(ranged.diff).not.toContain('other.txt');
  expect(ranged.files.map(file => file.label)).toEqual(['src/main.txt']);
});

const finding = { severity: 'high', kind: 'BUG', file: 'a.ts', line: 7, summary: 'Wrong result',
  scenario: 'With an empty list, the calculation returns 1.', fix: null };
const jsonFence = (value: unknown) => [marker + 'json', JSON.stringify(value), marker].join('\n');

test('parses all structured lists, ignores extra fields and defaults missing arrays', () => {
  const requirements = [{ id: 'a', status: 'met', where: 'a.ts:4', note: 'matched' }];
  const previous = [{ ref: '1', status: 'fixed', note: 'verified' }];
  const result = parseReview('VERDICT: PASS\r\n\r\n' + jsonFence({
    verdict: 'PASS', requirements: [{ ...requirements[0], extra: 'ignored' }], findings: [{ ...finding, extra: 42 }],
    previous, unrequested: ['new flag'], needFiles: ['a.ts'], nits: ['wording'], extra: 42,
  }).replaceAll('\n', '\r\n'));
  expect(result).toEqual({
    verdict: 'PASS', warnings: [], needFiles: ['a.ts'], markdown: 'VERDICT: PASS',
    review: { json: 'ok', round: 1, requirements, findings: [finding], previous, unrequested: ['new flag'],
      nits: ['wording'], requestedFiles: [] },
  });
  expect(parseReview(jsonFence({ verdict: 'FAIL' })).review).toMatchObject({
    json: 'ok', requirements: [], unrequested: [], findings: [], previous: [], nits: [],
  });
});

test.each([
  ['missing', marker + 'ts\nconst result = 1;\n' + marker],
  ['invalid', marker + 'json\n{ invalid }\n' + marker],
  ['invalid', jsonFence({ verdict: 'UNKNOWN' })],
  ['invalid', jsonFence({ verdict: 'PASS', requirements: [{ id: 'a', status: 'almost' }] })],
  ['invalid', jsonFence({ verdict: 'PASS', needFiles: [false] })],
])('falls back to Markdown when structured JSON is %s (%s)', (json, tail) => {
  const parsed = parseReview('VERDICT: FAIL\n\n' + tail);
  expect(parsed).toMatchObject({
    verdict: 'FAIL', needFiles: [], review: { json, findings: null, previous: null, nits: null,
      requirements: null, unrequested: null },
    warnings: ["The review's JSON block was missing or invalid; structured findings are unavailable."],
  });
});

test('uses the last JSON-like fence, warns on mismatches and limits valid findings', () => {
  const malformed = [
    { ...finding, summary: ' ' }, { ...finding, severity: 'critical' },
    { ...finding, kind: 'STYLE' }, { ...finding, line: 0 }, { ...finding, scenario: null }, { ...finding, fix: 1 },
  ];
  const final = marker + '\n' + JSON.stringify({ verdict: 'PASS WITH ISSUES', findings: [
    malformed[0], finding, { ...finding, line: null }, ...malformed.slice(1),
  ] }) + '\n' + marker;
  const parsed = parseReview('VERDICT: FAIL\n\n' + jsonFence({ verdict: 'FAIL' }) + '\n\n' + final, 1);
  expect(parsed.verdict).toBe('PASS WITH ISSUES');
  expect(parsed.review.findings).toEqual([finding]);
  expect(parsed.warnings).toEqual([
    "The review's Markdown and JSON verdicts differ (FAIL vs PASS WITH ISSUES); using PASS WITH ISSUES.",
    'The reviewer returned 2 findings; kept the first 1.',
    'Dropped 6 malformed findings.',
  ]);
  expect(parsed.markdown).toContain(jsonFence({ verdict: 'FAIL' }));
});
