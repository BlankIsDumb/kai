import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { assembleReview, inlineReview, parseReview, renderReview, runGit, workspaceReview } from '../src/util/review.js';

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

test('repeated briefs become one brief.md, keyed by the first brief', async () => {
  const { cwd } = await scopeFixture();
  await writeFile(join(cwd, 'fixes.md'), 'fix R1');
  const one = await assembleReview({ brief: ['brief.md'], base: 'HEAD', repo: 'repo' }, cwd);
  expect(one.brief.bytes.toString()).toBe('requirements');
  expect(one.brief.sources).toEqual([one.brief.source]);
  const two = await assembleReview({ brief: ['brief.md', 'fixes.md'], base: 'HEAD', repo: 'repo' }, cwd);
  expect(two.brief.bytes.toString()).toBe('requirements\n\n---\n\n# Brief 2 of 2: fixes.md (it amends the briefs above)\n\nfix R1');
  expect(two.brief.source).toBe(one.brief.source);
  expect(two.brief.sources).toHaveLength(2);
  expect(two.brief.sources[1]).toMatch(/fixes\.md$/);
  await expect(assembleReview({ brief: ['-', '-'], base: 'HEAD', repo: 'repo' }, cwd, undefined, undefined, false))
    .rejects.toThrow('Only one --brief or --guide can read stdin.');
  await expect(assembleReview({ brief: ['brief.md', '-'], guide: '-', base: 'HEAD', repo: 'repo' }, cwd, undefined, undefined, false))
    .rejects.toThrow('Only one --brief or --guide can read stdin.');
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

test('renders structured JSON as Markdown, ignoring extra fields and defaulting missing arrays', () => {
  const requirements = [{ id: 'a', status: 'met', where: 'a.ts:4', note: 'matched' }];
  const previous = [{ ref: '1', status: 'fixed', note: 'verified' }];
  const result = parseReview(jsonFence({
    verdict: 'PASS', requirements: [{ ...requirements[0], extra: 'ignored' }], findings: [{ ...finding, extra: 42 }],
    previous, unrequested: ['new flag'], needFiles: ['a.ts'], nits: ['wording'], extra: 42,
  }).replaceAll('\n', '\r\n'), 10, 2);
  expect(result).toMatchObject({
    verdict: 'PASS', warnings: [], needFiles: ['a.ts'],
    review: { json: 'ok', round: 2, requirements, findings: [finding], previous, unrequested: ['new flag'],
      nits: ['wording'], requestedFiles: [] },
  });
  expect(result.review.findings).toEqual([finding]);
  expect(result.review.requirements).toEqual(requirements);
  expect(renderReview(result)).toBe([
    'VERDICT: PASS',
    '## REQUIREMENTS\n- a: met — a.ts:4 — matched',
    '## UNREQUESTED CHANGES\n- new flag',
    '## FINDINGS\n1. [high] [BUG] a.ts:7 — Wrong result\n   Scenario: With an empty list, the calculation returns 1.\n   Fix: null',
    '## PREVIOUS ROUND\n- 1: fixed — verified',
    '## NITS\n- wording',
  ].join('\n\n'));
  expect(parseReview(jsonFence({ verdict: 'FAIL' })).review).toMatchObject({
    json: 'ok', requirements: [], unrequested: [], findings: [], previous: [], nits: [],
  });
  expect(renderReview(parseReview(jsonFence({ verdict: 'FAIL' })))).not.toContain('## PREVIOUS ROUND');
});

test.each([
  ['missing', marker + 'ts\nconst result = 1;\n' + marker],
  ['invalid', marker + 'json\n{ invalid }\n' + marker],
  ['invalid', jsonFence(null)],
  ['invalid', jsonFence([])],
  ['invalid', jsonFence('')],
])('falls back to Markdown when structured JSON is %s (%s)', (json, tail) => {
  const parsed = parseReview('VERDICT: FAIL\n\n' + tail);
  expect(parsed).toMatchObject({
    verdict: 'FAIL', needFiles: [], review: { json, findings: null, previous: null, nits: null,
      requirements: null, unrequested: null },
    warnings: ["The review's JSON block was missing or invalid; structured findings are unavailable."],
  });
});

test('uses the last JSON-like fence, takes its verdict and limits valid findings', () => {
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
    'The reviewer returned 2 findings; kept the first 1.',
    'Dropped 6 malformed entries.',
  ]);
});

test('drops malformed entries across all review lists and counts a malformed list once', () => {
  const requirement = { id: 'a', status: 'met', where: null, note: 'checked' };
  const parsed = parseReview(jsonFence({
    verdict: 'PASS', requirements: [null, requirement], findings: [finding, false], unrequested: ['change', 2],
    previous: null, needFiles: ['a.ts', false], nits: 'note',
  }), 10, 2);
  expect(parsed).toMatchObject({
    verdict: 'PASS', warnings: ['Dropped 6 malformed entries.'], needFiles: ['a.ts'],
    review: { json: 'ok', requirements: [requirement], findings: [finding], unrequested: ['change'], previous: [], nits: [] },
  });
});

test.each([undefined, 'UNKNOWN'])('uses the raw Markdown verdict if the object has no valid verdict (%s)', value => {
  const parsed = parseReview('VERDICT: FAIL\n\n' + jsonFence({ verdict: value, nits: ['wording'] }));
  expect(parsed).toMatchObject({
    verdict: 'FAIL', warnings: ['The review JSON had no valid verdict.'], review: { json: 'ok', nits: ['wording'] },
  });
});

test('normalises previous findings in follow-ups and ignores the entire list in round one', () => {
  const statuses = ['fixed', 'resolved', 'partial', 'partially fixed', 'not fixed', 'open', 'still open', 'retained', 'withdrawn'];
  const input = jsonFence({ verdict: 'PASS', previous: statuses.map((status, i) => ({
    status, note: 'checked', ...(i % 2 ? { summary: String(i) } : { ref: String(i), summary: 'unused' }),
  })) });
  expect(parseReview(input)).toMatchObject({ warnings: [], review: { previous: [] } });
  const parsed = parseReview(input, 10, 2);
  expect(parsed.warnings).toEqual(['Dropped 1 malformed entries.']);
  expect(parsed.review.previous).toEqual([
    'fixed', 'fixed', 'partial', 'partial', 'not fixed', 'not fixed', 'not fixed', 'not fixed',
  ].map((status, i) => ({ ref: String(i), status, note: 'checked' })));
});

test('extracts valid file requests without parsing findings or treating the answer as a review', () => {
  const parsed = parseReview('VERDICT: FAIL\n\n' + jsonFence({ needFiles: [false, 'a.ts'], findings: [null] }));
  expect(parsed).toMatchObject({ requestOnly: true, verdict: 'UNKNOWN', needFiles: ['a.ts'],
    warnings: ['Dropped 1 malformed entries.'], review: { json: 'ok', findings: null } });
});

test('includes the selected scope before file lists in workspace and inline prompts', async () => {
  const { cwd, b } = await scopeFixture();
  await writeFile(join(cwd, 'patch.diff'), 'supplied change');
  const options = { brief: 'brief.md', base: 'HEAD', repo: 'repo' };
  for (const [selection, description] of [
    [{}, 'the working tree against HEAD'],
    [{ commit: b }, 'commit ' + b],
    [{ range: 'HEAD^..HEAD' }, 'commits HEAD^..HEAD'],
    [{ staged: true }, 'the staged change'],
    [{ diff: 'patch.diff' }, 'a supplied patch'],
  ] as const) {
    for (const path of ('diff' in selection ? [undefined] : [undefined, ['src/', 'other.txt']])) {
      const review = await assembleReview({ ...options, ...selection, path, diffOnly: true }, cwd);
      const scope = 'Scope: ' + description + (path ? ', limited to src/, other.txt' : '') +
        '. Files outside this scope are not part of the change.';
      expect(inlineReview(review)).toContain('\n' + scope + '\n\n# FULL FILES\n');
      expect(workspaceReview(['example.txt'], review.scopeLine, 10, 1, false)).toContain('\n' + scope + '\n- example.txt: full file');
    }
  }
}, 15_000);
