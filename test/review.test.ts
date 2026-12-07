import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { assembleReview, bigReviewWarning, inlineReview, newFilesInDiff, parseReview, renderReview, runGit }
  from '../src/util/review.js';
import { reviewRequestedAttachment } from '../src/util/attachments.js';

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
  const committed = 'café\n';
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

test('commit and range scopes use UTF-8 target blobs, including a root commit', async () => {
  const { cwd, a, b, committed } = await scopeFixture();
  const options = { brief: 'brief.md', base: 'HEAD', repo: 'repo' };
  const root = await assembleReview({ ...options, commit: a }, cwd);
  expect(root.diff).toContain('+root version');
  // A root commit adds every file, so the diff holds them all and no full copies are sent.
  expect(root.files).toEqual([]);
  expect(root.inDiff.sort()).toEqual(['other.txt', 'src/main.txt']);
  for (const selection of [{ commit: b }, { range: 'HEAD^..HEAD' }]) {
    const result = await assembleReview({ ...options, ...selection }, cwd);
    expect(result.diff).toContain('-root version');
    expect(result.diff).toContain('+café');
    expect(result.diff).not.toMatch(/staged|working|untracked/);
    expect(result.files.find(file => file.label === 'src/main.txt')?.text).toBe(committed);
  }
  const warnings: string[] = [];
  const included = await assembleReview({ ...options, range: 'HEAD^..HEAD', include: ['src/main.txt'] }, cwd,
    undefined, message => warnings.push(message));
  expect(included.files.find(file => file.label === 'src/main.txt')?.text).toBe('working version\n');
  expect(warnings).toEqual(['--include reads the working tree, not HEAD: src/main.txt']);
}, 20_000);

test('staged reads the index, while base still includes tracked and untracked working-tree changes', async () => {
  const { cwd } = await scopeFixture();
  const options = { brief: 'brief.md', base: 'HEAD', repo: 'repo' };
  const staged = await assembleReview({ ...options, staged: true, path: ['src/'] }, cwd);
  expect(staged.diff).toContain('+staged version');
  expect(staged.diff).not.toMatch(/working|untracked/);
  expect(staged.files.map(file => [file.label, file.text])).toEqual([['src/main.txt', 'staged version\n']]);
  const working = await assembleReview(options, cwd);
  expect(working.diff).toContain('+working version');
  expect(working.diff).toContain('+untracked at root');
  expect(working.diff).toContain('+untracked in src');
  expect(working.files.map(file => file.label).sort()).toEqual(['src/main.txt']);
  expect(working.inDiff.sort()).toEqual(['new.txt', 'src/new.txt']);
}, 20_000);

test('finds new files whose whole text is in the diff', () => {
  const diff = [
    'diff --git a/added.txt b/added.txt', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/added.txt',
    '@@ -0,0 +1,2 @@', '+one', '+diff --git looks like a header but is content',
    'diff --git a/no-newline.txt b/no-newline.txt', 'new file mode 100644', '--- /dev/null', '+++ b/no-newline.txt',
    '@@ -0,0 +1 @@', '+last', '\\ No newline at end of file',
    'diff --git a/changed.txt b/changed.txt', 'index 1111111..2222222 100644', '--- a/changed.txt', '+++ b/changed.txt',
    '@@ -1 +1,2 @@', ' keep', '+more',
    'diff --git a/empty.txt b/empty.txt', 'new file mode 100644', 'index 0000000..e69de29',
    'diff --git a/image.png b/image.png', 'new file mode 100644', 'Binary files /dev/null and b/image.png differ',
    'diff --git a/gone.txt b/gone.txt', 'deleted file mode 100644', '--- a/gone.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-gone',
  ].join('\n') + '\n';
  expect([...newFilesInDiff(diff)]).toEqual([
    ['added.txt', { lines: ['one', 'diff --git looks like a header but is content'], endsWithNewline: true }],
    ['no-newline.txt', { lines: ['last'], endsWithNewline: false }],
  ]);
});

test('keeps a new file as a full file when it is included or the patch does not hold all of it', async () => {
  const { cwd, src } = await scopeFixture();
  const included = await assembleReview({ brief: 'brief.md', base: 'HEAD', repo: 'repo', include: ['src/new.txt'] }, cwd);
  expect(included.files.map(file => file.label)).toContain('src/new.txt');
  expect(included.inDiff).not.toContain('src/new.txt');
  // A supplied patch that adds only one line of a two-line file keeps the full file.
  await writeFile(join(src, 'partial.txt'), 'first\nsecond\n');
  await writeFile(join(cwd, 'partial.diff'), 'diff --git a/src/partial.txt b/src/partial.txt\nnew file mode 100644\n' +
    '--- /dev/null\n+++ b/src/partial.txt\n@@ -0,0 +1 @@\n+first\n');
  const partial = await assembleReview({ brief: 'brief.md', base: 'HEAD', repo: 'repo', diff: 'partial.diff' }, cwd);
  expect(partial.files.map(file => file.label)).toEqual(['src/partial.txt']);
  expect(partial.inDiff).toEqual([]);
  // A reviewer request for such a file is answered with where it already is.
  const request = await reviewRequestedAttachment(included.fileRoot, undefined, 'src/new.txt', new Set(),
    new AbortController().signal, new Set(['src/new.txt']));
  expect(request).toEqual({ reason: 'a new file; complete in the diff' });
}, 20_000);

test('lists the big-review breakdown at the estimated 150k threshold', () => {
  const model = { overhead: 2000, charsPerToken: 3 };
  expect(bigReviewWarning([['diff', 443_999]], 443_999, { ...model, input: 149_999.667 })).toBeUndefined();
  expect(bigReviewWarning([['diff (with 2 new files)', 300_000], ['5 full files', 120_000], ['brief and guide', 12_000]],
    444_000, { ...model, input: 150_000 }))
    .toBe('warning: big review: about 150.0k tokens (diff (with 2 new files) 100.0k, 5 full files 40.0k, brief and guide 4.0k, other prompt text 4.0k, site overhead 2.0k).');
});

test('big-review sizes round cumulatively and omit parts that display as zero', () => {
  const warning = bigReviewWarning([['diff (with 7 new files)', 184_047], ['17 full files', 192_747],
    ['brief and guide', 75_603], ['previous review', 0]], 455_007,
    { input: 154_150, overhead: 2481, charsPerToken: 3 });
  expect(warning).toBe('warning: big review: about 154.2k tokens (diff (with 7 new files) 61.3k, ' +
    '17 full files 64.3k, brief and guide 25.2k, other prompt text 0.9k, site overhead 2.5k).');
  const [headline, ...parts] = [...warning!.matchAll(/(\d+\.\d)k/g)].map(([, value]) => Math.round(Number(value) * 10));
  expect(parts.reduce((sum, part) => sum + part, 0)).toBe(headline);
});

test('repeated briefs combine in their original order', async () => {
  const { cwd } = await scopeFixture();
  await writeFile(join(cwd, 'fixes.md'), 'fix R1');
  const one = await assembleReview({ brief: ['brief.md'], base: 'HEAD', repo: 'repo' }, cwd);
  expect(one.brief.text).toBe('requirements');
  expect(one.brief.sources).toHaveLength(1);
  const two = await assembleReview({ brief: ['brief.md', 'fixes.md'], base: 'HEAD', repo: 'repo' }, cwd);
  expect(two.brief.text).toBe('requirements\n\n---\n\n# Brief 2 of 2: fixes.md (it amends the briefs above)\n\nfix R1');
  expect(two.brief.sources[0]).toBe(one.brief.sources[0]);
  expect(two.brief.sources).toHaveLength(2);
  expect(two.brief.sources[1]).toMatch(/fixes\.md$/);
  await expect(assembleReview({ brief: ['-', '-'], base: 'HEAD', repo: 'repo' }, cwd, undefined, undefined, false))
    .rejects.toThrow('Only one --brief or --guide can read stdin.');
  await expect(assembleReview({ brief: ['brief.md', '-'], guide: '-', base: 'HEAD', repo: 'repo' }, cwd, undefined, undefined, false))
    .rejects.toThrow('Only one --brief or --guide can read stdin.');
}, 20_000);

test('resolves repeated pathspecs and includes relative to --repo or the current subdirectory', async () => {
  const { cwd, src, a, b } = await scopeFixture();
  await writeFile(join(src, 'context.txt'), 'working context');
  const options = { base: 'HEAD', path: ['main.txt', 'new.txt'], include: ['context.txt'] };
  const explicit = await assembleReview({ ...options, brief: 'brief.md', repo: 'repo/src' }, cwd);
  const implicit = await assembleReview({ ...options, brief: '../../brief.md' }, src);
  for (const result of [explicit, implicit]) {
    expect(result.brief.text).toBe('requirements');
    expect(result.diff).toContain('+++ b/src/main.txt');
    expect(result.diff).toContain('+++ b/src/new.txt');
    expect(result.diff).not.toMatch(/untracked at root|other\.txt|context\.txt/);
    expect(result.files.map(file => file.label)).toEqual(['src/main.txt', 'context.txt']);
    expect(result.inDiff).toEqual(['src/new.txt']);
  }
  const ranged = await assembleReview({ ...options, include: [], brief: 'brief.md', repo: 'repo/src', range: a + '..' + b }, cwd);
  expect(ranged.diff).not.toContain('other.txt');
  expect(ranged.files.map(file => file.label)).toEqual(['src/main.txt']);
}, 20_000);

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

test('includes the selected scope before the inline file list', async () => {
  const { cwd, b } = await scopeFixture();
  await writeFile(join(cwd, 'patch.diff'), '--- a/other.txt\n+++ b/other.txt\n@@ -1 +1 @@\n-old\n+new\n');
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
    }
  }
}, 20_000);

const patch = '--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1 @@\n-old\n+current\n';
const binaryPatch = 'diff --git a/a.png b/a.png\nBinary files a/a.png and b/a.png differ\n';

async function patchFixture() {
  await mkdir('.tmp-test', { recursive: true });
  const cwd = await mkdtemp(resolve('.tmp-test', 'review-patch-'));
  scratch.push(cwd);
  await runGit(cwd, ['init', '-q']);
  await writeFile(join(cwd, 'brief.md'), 'requirements');
  await writeFile(join(cwd, 'change.patch'), patch);
  const options = { brief: 'brief.md', base: 'HEAD', diff: 'change.patch' };
  return { cwd, assemble: (extra: Partial<Parameters<typeof assembleReview>[0]> = {}) => assembleReview({ ...options, ...extra }, cwd) };
}

const notUtf8 = (path: string) => path + " isn't valid UTF-8 text; kai review sends text only.";
const latin1 = Buffer.from([0xe9]);

test.each([
  [{ brief: 'missing' }, 'missing', undefined, 'Could not read the brief file.'],
  [{ brief: 'blank' }, 'blank', ' \t\n', 'The brief is empty.'],
  [{ brief: 'latin1' }, 'latin1', latin1, notUtf8('latin1')],
  [{ guide: 'missing' }, 'missing', undefined, 'Could not read the guide file.'],
  [{ guide: 'blank' }, 'blank', '', 'The guide is empty.'],
  [{ guide: 'latin1' }, 'latin1', latin1, notUtf8('latin1')],
  [{ previous: 'missing' }, 'missing', undefined, 'Could not read the previous review file.'],
  [{ previous: 'blank' }, 'blank', ' \r\n', '--previous blank is empty.'],
  [{ previous: 'too-big.md' }, 'too-big.md', Buffer.alloc(5 * 1024 * 1024 + 1, 32), 'The previous review is over 5 MB.'],
  [{ previous: 'latin1.md' }, 'latin1.md', latin1, notUtf8('latin1.md')],
  [{ previous: 'broken.json' }, 'broken.json', '{', "--previous broken.json isn't valid JSON."],
  [{ previous: 'array.json' }, 'array.json', '[]', "--previous array.json isn't a JSON object."],
  [{ previous: 'sidecar.json' }, 'sidecar.json', '{"round":1,"verdict":"UNKNOWN"}', '--previous sidecar.json is a failed kai run with no review.'],
  [{ previous: 'stdout.json' }, 'stdout.json', '{"review":{"round":1}}', '--previous stdout.json is a failed kai run with no review.'],
  [{ previous: 'prior.txt' }, 'prior.txt', '{"review":{"round":4},"verdict":"UNKNOWN"}', '--previous prior.txt is a failed kai run with no review.'],
  [{ diff: 'missing' }, 'missing', undefined, 'Could not read the diff file.'],
  [{ diff: 'empty' }, 'empty', ' \t\n', 'Nothing to review.'],
  [{ diff: 'latin1.diff' }, 'latin1.diff', latin1, notUtf8('latin1.diff')],
  [{ diff: 'headers' }, 'headers', 'diff --git a/a b/a\n--- a/a\n+++ b/a\n', "--diff headers doesn't look like a patch with changes."],
  [{ diff: 'literal' }, 'literal', 'Fixture patch', "--diff literal doesn't look like a patch with changes."],
  [{ diff: 'context-only' }, 'context-only', '--- a/a\n+++ b/a\n@@ -1 +1 @@\n context\n', "--diff context-only doesn't look like a patch with changes."],
  [{ diff: 'binary' }, 'binary', binaryPatch + 'diff --git a/b.bin b/b.bin\nGIT binary patch\n',
    'The diff has only binary changes; kai review sends text only.'],
  [{ diff: 'new-binary' }, 'new-binary', 'diff --git a/a.png b/a.png\nnew file mode 100644\nBinary files /dev/null and b/a.png differ\n',
    'The diff has only binary changes; kai review sends text only.'],
  [{ include: ['missing'] }, 'missing', undefined, 'Could not read --include missing.'],
  [{ include: ['folder'] }, 'folder', 'directory', '--include folder is a directory.'],
  [{ include: ['manual.pdf'] }, 'manual.pdf', '%PDF', '--include manual.pdf is binary; kai review sends text only.'],
  [{ include: ['nul.txt'] }, 'nul.txt', Buffer.from([0, 7]), '--include nul.txt is binary; kai review sends text only.'],
  [{ include: ['latin1.txt'] }, 'latin1.txt', latin1, notUtf8('latin1.txt')],
] as const)('refuses invalid review material before building a prompt (%s, %s)', async (flags, name, content, message) => {
  const { cwd, assemble } = await patchFixture();
  if (content === 'directory') await mkdir(join(cwd, name));
  else if (content !== undefined) await writeFile(join(cwd, name), content);
  const options = 'include' in flags ? { include: [...flags.include], diffOnly: true } : flags;
  await expect(assemble(options)).rejects.toMatchObject({ code: 'USAGE', message });
}, 20_000);

test.each([
  ['sidecar.json', '{"round":3,"verdict":"FAIL"}', 4],
  ['stdout.JSON', '{"review":{"round":4},"verdict":"PASS WITH ISSUES"}', 5],
  ['prior.txt', '{"review":{"round":5},"verdict":"PASS"}', 6],
  ['manual.md', '# Earlier findings', 2],
  ['array.txt', '[]', 2],
  ['other.json', '{"findings":[]}', 2],
  ['bad-round.json', '{"round":-1,"verdict":"PASS"}', 2],
  ['fractional.json', '{"round":1.5,"verdict":"PASS"}', 2],
] as const)('uses the round from the previous report %s when present', async (previous, content, round) => {
  const { cwd, assemble } = await patchFixture();
  await writeFile(join(cwd, previous), '\ufeff' + content);
  const result = await assemble({ previous });
  expect(result.round).toBe(round);
  expect(inlineReview(result)).toContain('# PREVIOUS REVIEW\n' + content);
});

test.each([
  'similarity index 100%\nrename from old.txt\nrename to notes.txt\n',
  'similarity index 100%\ncopy from old.txt\ncopy to notes.txt\n',
  'new file mode 100644\n',
  'deleted file mode 100644\n',
  'old mode 100644\nnew mode 100755\n',
])('accepts Git change metadata alongside a binary diff (%s)', async metadata => {
  const { cwd, assemble } = await patchFixture();
  const change = binaryPatch + 'diff --git a/notes.txt b/notes.txt\n' + metadata;
  await writeFile(join(cwd, 'change.patch'), change);
  expect((await assemble()).diff).toBe(change);
});

test.each([
  'rename from a.png\nrename to b.png\n',
  'copy from a.png\ncopy to b.png\n',
  'old mode 100644\nnew mode 100755\n',
])('accepts a binary-marked section with structural metadata (%s)', async metadata => {
  const { cwd, assemble } = await patchFixture();
  const change = 'diff --git a/a.png b/b.png\n' + metadata + 'Binary files a/a.png and b/b.png differ\n';
  await writeFile(join(cwd, 'change.patch'), change);
  expect((await assemble()).diff).toBe(change);
});

test('skips binary and non-UTF-8 full copies and keeps valid BOM-marked text', async () => {
  const { cwd, assemble } = await patchFixture();
  await writeFile(join(cwd, 'brief.md'), '\ufeffbrief');
  const mixed = binaryPatch + 'diff --git a/notes.txt b/notes.txt\n' + patch;
  await writeFile(join(cwd, 'change.patch'), '\ufeff' + mixed);
  await writeFile(join(cwd, 'a.png'), Buffer.from([0]));
  await writeFile(join(cwd, 'notes.txt'), latin1);
  await writeFile(join(cwd, 'guide.txt'), '\ufeffguide');
  await writeFile(join(cwd, 'include.txt'), '\ufeffinclude');
  const result = await assemble({ guide: 'guide.txt', include: ['include.txt'] });
  expect(result.scopeLine).toBe('Scope: a supplied patch. Files outside this scope are not part of the change.' +
    ' Not included: a.png (binary), notes.txt (not UTF-8).');
  expect(result.diff).toBe(mixed);
  expect(result.files.map(file => file.label)).toEqual(['include.txt']);
  expect(inlineReview(result)).toContain('# BRIEF\nbrief\n\n# REVIEW GUIDE\nguide');
  expect(inlineReview(result)).toContain('<file path="include.txt">\ninclude\n</file>');
});

test('refuses empty Git scopes and lossy Git diff decoding for tracked and untracked text', async () => {
  const { cwd, assemble } = await patchFixture();
  await writeFile(join(cwd, 'text.txt'), 'before\n');
  await runGit(cwd, ['add', '--', 'text.txt']);
  await commit(cwd, 'base');
  await expect(assemble({ staged: true, diff: undefined })).rejects.toMatchObject({ code: 'USAGE', message: 'Nothing to review.' });
  await writeFile(join(cwd, 'text.txt'), latin1);
  await runGit(cwd, ['add', '--', 'text.txt']);
  await expect(assemble({ diff: undefined, staged: true })).rejects.toMatchObject({
    code: 'USAGE', message: "The diff isn't valid UTF-8 text.",
  });
  await writeFile(join(cwd, 'untracked.txt'), latin1);
  await expect(assemble({ diff: undefined, path: ['untracked.txt'], diffOnly: true })).rejects.toMatchObject({
    code: 'USAGE', message: "The diff isn't valid UTF-8 text.",
  });
}, 20_000);
