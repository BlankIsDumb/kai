import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { Message } from '../src/api/threads.js';
import { getConfig, loadConfig, preferences, saveConfig, setConfig } from '../src/config.js';
import { KaiError, type ErrorCode } from '../src/errors.js';
import { paths, writeAtomic } from '../src/paths.js';
import { inlineFiles, portablePath, pullPath } from '../src/util/files.js';
import { estimateCost, historyTurn, modelMultiplier } from '../src/util/history.js';
import { assembleReview, diffPaths, inlineReview, runGit, verdict } from '../src/util/review.js';
import { takeLock } from '../src/util/lock.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const scratch: string[] = [];
async function tmp() {
  await mkdir('.tmp-test', { recursive: true });
  const path = await mkdtemp(resolve('.tmp-test', 'local-'));
  scratch.push(path);
  vi.stubEnv('KAI_HOME', path);
  return path;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(path => rm(path, { force: true, recursive: true })));
});

test('config get/set/list, built-in profiles, precedence and effort validation', async () => {
  const home = await tmp();
  const { configFile } = paths();
  expect(configFile).toBe(join(home, 'config.json'));
  const config = await loadConfig(configFile);
  expect(getConfig(config, 'defaults.model')).toBe('gpt-6-1-sol');
  expect(getConfig(config, 'profiles.reviewer.effort')).toBe('high');
  setConfig(config, 'defaults.web', 'true');
  setConfig(config, 'defaults.maxCost', '2');
  setConfig(config, 'profiles.cheap.effort', '"medium"');
  setConfig(config, 'profiles.reviewer.model', 'another');
  await saveConfig(configFile, config);
  expect(JSON.parse(await readFile(configFile, 'utf8'))).toEqual(config);
  expect(preferences(await loadConfig(configFile), 'reviewer', { effort: 'low', web: false })).toEqual({
    model: 'another', effort: 'low', maxCost: 2, web: false,
  });
  expect(() => setConfig(config, 'profiles.reviewer.effort', 'max')).toThrow(KaiError);
  expect(() => setConfig(config, 'auth.password', 'fake')).toThrow(KaiError);
});

test('text files are inlined in order and binary files are rejected', async () => {
  const root = await tmp();
  await mkdir(join(root, 'nested'));
  await writeFile(join(root, 'nested', 'a.txt'), 'test\n');
  await writeFile(join(root, 'b.txt'), 'hi');
  expect(await inlineFiles('prompt', [join('nested', 'a.txt'), 'b.txt'], root)).toBe(
    'prompt\n\n<file path="nested/a.txt">\ntest\n\n</file>\n\n<file path="b.txt">\nhi\n</file>',
  );
  await writeFile(join(root, 'looks.txt'), Buffer.from([0, 1]));
  await writeFile(join(root, 'looks.PDF'), 'text');
  for (const path of ['looks.txt', 'looks.PDF']) {
    await expect(inlineFiles('prompt', [path], root)).rejects.toMatchObject({ code: 'USAGE' });
  }
});

test('atomic writes retry transient rename errors and give up immediately on other errors', async () => {
  const dir = await tmp();
  const target = join(dir, 'atomic.txt');
  const mockRename = vi.mocked(rename);
  mockRename.mockClear();
  for (const code of ['EPERM', 'EBUSY', 'EACCES', 'EPERM', 'EBUSY']) {
    mockRename.mockRejectedValueOnce(Object.assign(new Error('fixture busy'), { code }));
  }
  await writeAtomic(target, 'new');
  expect(mockRename).toHaveBeenCalledTimes(6);
  expect(await readFile(target, 'utf8')).toBe('new');

  mockRename.mockClear();
  mockRename.mockRejectedValueOnce(Object.assign(new Error('fixture invalid'), { code: 'EINVAL' }));
  await expect(writeAtomic(target, 'broken')).rejects.toMatchObject({ code: 'EINVAL' });
  expect(mockRename).toHaveBeenCalledOnce();
  expect(await readFile(target, 'utf8')).toBe('new');
  expect(await readdir(dir)).toEqual(['atomic.txt']);
});

test('rejects workspace path escapes on Windows and macOS', async () => {
  const root = await tmp();
  for (const path of ['../x', '/x', 'C:\\x', 'C:x', 'a\\..\\..\\x', '\\\\host\\share\\file', 'foo:stream', 'nul.txt']) {
    expect(pullPath(root, path)).toBeUndefined();
  }
  expect(pullPath(root, 'a\\b\\..\\c.txt')).toEqual({
    path: 'a/c.txt', target: join(root, 'a', 'c.txt'), parts: ['a', 'c.txt'],
  });
});

test('models and budgets use fallback values and historical medians', () => {
  expect(estimateCost(400000, 2, [], 'm')).toEqual({ raw: 2, tokens: 100000, combinedPct: 10, dailyPct: 60 });
  const row = (combinedPct: number, dailyPct: number, model = 'm', ok = true) => ({
    model, ok, estimatedCombinedPctRaw: 1, cost: { dailyPct, combinedPct },
  });
  const history = Array.from({ length: 10 }, (_, i) => row(i + 1, (i + 1) * 7));
  expect(estimateCost(400000, 2, [row(1, 7), ...history, row(99, 693, 'other'), row(9999, 1, 'm', false)], 'm'))
    .toEqual({ raw: 2, tokens: 100000, combinedPct: 11, dailyPct: 77 });
  expect(estimateCost(400000, 2, [row(0, 0)], 'm')).toEqual({ raw: 2, tokens: 100000, combinedPct: 10, dailyPct: 60 });
});

test('cheap swapped and failed runs cannot lower the next estimate', () => {
  const successful = { model: 'm', ok: true, estimatedCombinedPctRaw: 1, cost: { dailyPct: 40, combinedPct: 5 } };
  const cheap = { ...successful, cost: { dailyPct: 0.1, combinedPct: 0.1 } };
  const history = [successful, { ...cheap, swapped: true }, { ...cheap, swapped: false, ok: false }];
  expect(estimateCost(400000, 2, history, 'm')).toEqual({ raw: 2, tokens: 100000, combinedPct: 10, dailyPct: 80 });
});

test('chat rows do not displace measured costs or contribute to calibration', () => {
  const ask = { cmd: 'ask', model: 'm', ok: true, estimatedCombinedPctRaw: 1, cost: { combinedPct: 2, dailyPct: 14 } };
  const chat = { ...ask, cmd: 'chat', cost: null };
  const history = [ask, ...Array.from({ length: 10 }, () => chat)];
  expect(modelMultiplier(history, 'm', 2)).toBe(2);
  expect(estimateCost(400000, 2, [...history, { ...chat, cost: { combinedPct: 8, dailyPct: 8 } }], 'm'))
    .toEqual({ raw: 2, tokens: 100000, combinedPct: 4, dailyPct: 28 });
});

test('cost calibration ignores tiny asks and derives legacy token counts from each model rate', () => {
  const sol = 'gpt-6-1-sol';
  const luna = 'gpt-6-luna';
  const row = (model: string, raw: number, actual: number) => ({
    cmd: 'ask', model, ok: true, estimatedCombinedPctRaw: raw, cost: { combinedPct: actual },
  });
  const history = [row(luna, 0.0000095, 0.004), ...[
    [0.012, 13], [0.1, 6.6], [0.733, 2.0], [1.587, 2.5], [1.398, 3.38],
  ].map(([raw, multiplier]) => row(sol, raw!, raw! * multiplier!))];
  expect(modelMultiplier(history, sol, 1.9)).toBe(2.5);
  expect(modelMultiplier(history, luna, 0.2)).toBeUndefined();
  expect(modelMultiplier(history, sol)).toBeUndefined();
  expect(estimateCost(400000, 1.9, history, sol).combinedPct).toBe(4.75);
  expect(estimateCost(400000, 0.2, history, luna).combinedPct).toBe(1);
});

test('takes the last ten qualifying samples and prefers stored token estimates', () => {
  const sample = (multiplier: number, estimatedTokens = 20_000) => ({
    cmd: 'review', model: 'm', ok: true, estimatedTokens, estimatedCombinedPctRaw: 1, cost: { combinedPct: multiplier },
  });
  const recent = Array.from({ length: 10 }, (_, i) => sample(i + 1));
  const tiny = Array.from({ length: 12 }, () => sample(900, 19_999));
  const history = [sample(100), ...recent, ...tiny, { ...sample(800), cost: null }];
  expect(modelMultiplier(history, 'm', 10)).toBe(5.5);
  expect(modelMultiplier([sample(2)], 'm', 0)).toBe(2);
  expect(modelMultiplier(tiny, 'm', 1)).toBeUndefined();
});

test('multiplier training skips multi-send rows but counts legacy rows inside the ten-sample window', () => {
  const row = (combinedPct: number) => ({
    cmd: 'review', model: 'm', ok: true, estimatedTokens: 20_000, estimatedCombinedPctRaw: 1,
    cost: { combinedPct, dailyPct: combinedPct * 7 },
  });
  const single = Array.from({ length: 9 }, (_, i) => ({ ...row(i + 2), sends: 1 }));
  const multi = { ...row(100), sends: 2, usage: null, cost: { combinedPct: 100, dailyPct: 800 } };
  const history = [row(50), row(1), ...single.flatMap(sample => [multi, sample]), multi];
  expect(modelMultiplier(history, 'm')).toBe(5.5);
  expect(modelMultiplier([multi], 'm')).toBeUndefined();
  expect(estimateCost(400_000, 2, [multi], 'm')).toEqual({ raw: 2, tokens: 100_000, combinedPct: 10, dailyPct: 80 });
});

test('recorded turns match the proposed ID and treat malformed or missing usage fields as null', () => {
  const malformed = { modelId: 5, usdMicros: '55', promptTokens: NaN, completionTokens: Infinity, reasoningTokens: 0 };
  const assistant: Message = {
    id: 'saved', messageId: 'proposed', role: 'assistant', parts: [], createdAt: 1,
    metadata: malformed as unknown as Message['metadata'],
  };
  const ids = ['unavailable-stream-id', 'proposed'];
  expect(historyTurn([assistant], ids, text => text)).toEqual({
    matched: true, messageId: 'proposed', modelId: null, usdMicros: null, promptTokens: null, completionTokens: null,
    reasoningTokens: 0, noCacheTokens: null, cacheReadTokens: null, secondsSincePreviousAnswer: null,
  });
  const metadata = { rawUsage: { aiSdk: { inputTokenDetails: { noCacheTokens: '7', cacheReadTokens: Infinity } } } };
  expect(historyTurn([{ ...assistant, metadata }], ids, text => text)).toMatchObject({ noCacheTokens: null, cacheReadTokens: null });
  expect(historyTurn([{ ...assistant, metadata: { rawUsage: { aiSdk: [] } } }], ids, text => text))
    .toMatchObject({ noCacheTokens: null, cacheReadTokens: null });
});

test('recorded turn gaps use the nearest prior assistant finish in list order', () => {
  const saved = (role: Message['role'], id: string, createdAt: number, updatedAt?: number): Message =>
    ({ id, messageId: id, role, parts: [], createdAt, updatedAt });
  const older = saved('assistant', 'older', 0, 1_000);
  const previous = saved('assistant', 'first', 2_000, 2_500.5);
  const user = saved('user', 'ask', 3_000, 3_010);
  const system = saved('system', 'summary', 10_000, 10_050);
  const answer = saved('assistant', 'answer', 5_001);
  const gap = (messages: Message[]) => historyTurn(messages, ['answer'], text => text).secondsSincePreviousAnswer;
  expect(gap([previous, answer])).toBe(3);
  expect(gap([older, previous, system, user, answer])).toBe(3);
  expect(gap([older, { ...previous, updatedAt: undefined }, answer])).toBeNull();
  expect(gap([older, { ...previous, updatedAt: Infinity }, answer])).toBeNull();
  expect(gap([{ ...previous, updatedAt: 5_002 }, answer])).toBeNull();
  expect(gap([previous, { ...answer, createdAt: NaN }])).toBeNull();
  expect(gap([user, system, answer])).toBeNull();
});

test('daily to combined ratio ignores rounded costs below 0.05 percent', () => {
  const row = (combinedPct: number, dailyPct: number) => ({ cmd: 'ask', model: 'm', ok: true, cost: { combinedPct, dailyPct } });
  const tiny = [row(0.04, 2), row(0.001, 0.5)];
  expect(estimateCost(400000, 2, tiny, 'm').dailyPct).toBe(60);
  expect(estimateCost(400000, 2, [...tiny, row(0.05, 0.4)], 'm').dailyPct).toBe(80);
});

test.each([
  ['VERDICT: PASS', 'PASS'], ['preamble\n**Verdict:** pass with issues\nVERDICT: FAIL', 'PASS WITH ISSUES'],
  ['**VERDICT**: FAIL', 'FAIL'], ['No verdict here.', 'UNKNOWN'],
])('parses the first verdict in %s', (value, expected) => expect(verdict(value)).toBe(expected));

test('assembles review context and names a skipped binary file in a temp Git repository', async context => {
  try { await runGit(process.cwd(), ['--version']); } catch { return context.skip('Git is unavailable on PATH.'); }
  const dir = await tmp();
  await runGit(dir, ['init', '-q']);
  await writeFile(join(dir, 'brief.md'), 'Requirement');
  await writeFile(join(dir, 'tracked.txt'), 'old\nkeep\n');
  await writeFile(join(dir, 'ignored.txt'), 'ignored');
  await writeFile(join(dir, '.gitignore'), 'brief.md\nignored.txt\n');
  await runGit(dir, ['add', '.gitignore', 'tracked.txt']);
  await runGit(dir, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/no-hooks', 'commit', '-qm', 'base']);
  await writeFile(join(dir, 'tracked.txt'), 'new\nkeep\n');
  await runGit(dir, ['add', 'tracked.txt']);
  await writeFile(join(dir, 'tracked.txt'), 'new again\nkeep\n');
  await writeFile(join(dir, 'untracked.txt'), 'extra\n');
  await writeFile(join(dir, 'binary.png'), Buffer.from([0, 1]));
  const result = await assembleReview({ brief: 'brief.md', base: 'HEAD' }, dir);
  // The untracked file is complete in the diff, so it isn't repeated as a full file.
  expect(result.files.map(file => file.label)).toEqual(['tracked.txt']);
  expect(result.inDiff).toEqual(['untracked.txt']);
  expect(result.scopeLine).toContain(' Not included: binary.png (binary).');
  expect(inlineReview(result)).toContain('# BRIEF\nRequirement\n\n# DIFF');
  expect(inlineReview(result)).toContain('-old');
  expect(inlineReview(result)).toContain('+new again');
  expect(inlineReview(result)).toContain('+++ b/untracked.txt');
  expect(inlineReview(result)).toContain('+extra');
  expect(inlineReview(result)).toContain('<file path="tracked.txt">\nnew again\nkeep\n\n</file>');
  expect(inlineReview(result)).not.toContain('<file path="untracked.txt">');
  expect(inlineReview(result)).toContain('# FULL FILES\nNew files, complete in the diff above and not repeated as full files: ' +
    'untracked.txt. Read each from its diff section: line 1 is its first + line.\n\n<file path="tracked.txt">');
  expect(inlineReview(result)).not.toContain('ignored.txt');
});

test('uses an explicit patch verbatim outside Git and includes its changed text files', async () => {
  const dir = await tmp();
  // The sandbox puts scratch directories under the checkout. A Git discovery boundary
  // keeps this fixture independent of the real work tree.
  await writeFile(join(dir, '.git'), 'gitdir: nonexistent\n');
  const patch = '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';
  await writeFile(join(dir, 'patch'), patch);
  await writeFile(join(dir, 'a.txt'), 'new\n');
  await writeFile(join(dir, 'brief'), 'Requirement');
  const result = await assembleReview({ brief: 'brief', base: 'HEAD', diff: 'patch' }, dir);
  expect(diffPaths(patch)).toEqual(['a.txt']);
  expect(result.files.map(file => file.label)).toEqual(['a.txt']);
  expect(inlineReview(result)).toContain('# DIFF\n' + patch +
    '\n\nScope: a supplied patch. Files outside this scope are not part of the change.\n\n# FULL FILES');
});

test('includes mode-only patch context and inlines an explicit include outside the review tree', async () => {
  const home = await tmp();
  const dir = join(home, 'work');
  await mkdir(dir);
  await writeFile(join(dir, '.git'), 'gitdir: nonexistent\n');
  await writeFile(join(dir, 'brief'), 'Requirement');
  await writeFile(join(dir, 'run script.sh'), 'echo fixture\n');
  const outside = join(home, 'extra.txt');
  await writeFile(outside, 'Explicit context');
  const patch = [
    'diff --git a/run script.sh b/run script.sh', 'old mode 100644', 'new mode 100755',
    'diff --git a/../extra.txt b/../extra.txt', 'old mode 100644', 'new mode 100755', '',
  ].join('\n');
  await writeFile(join(dir, 'patch'), patch);
  const options = { brief: 'brief', base: 'HEAD', diff: 'patch' };
  const implicit = await assembleReview(options, dir);
  expect(implicit.files.map(file => file.label)).toEqual(['run script.sh']);
  expect(inlineReview(implicit)).toContain('<file path="run script.sh">\necho fixture\n\n</file>');
  expect(inlineReview(implicit)).not.toContain('Explicit context');
  const label = portablePath(outside);
  const explicit = await assembleReview({ ...options, include: ['../extra.txt'] }, dir);
  expect(explicit.files.map(file => file.label)).toEqual(['run script.sh', label]);
  expect(inlineReview(explicit)).toContain('<file path="' + label + '">\nExplicit context\n</file>');
});

test('deduplicates Git headers, decodes quoted paths and skips deletions', () => {
  const patch = [
    'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"', 'old mode 100644', 'new mode 100755',
    'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"', '--- "a/caf\\303\\251.txt"', '+++ "b/caf\\303\\251.txt"',
    'diff --git a/more b/space b/more b/space', 'old mode 100644', 'new mode 100755',
    'diff --git a/binary b/binary', 'Binary files a/binary and b/binary differ',
    'diff --git a/deleted b/deleted', 'deleted file mode 100644', 'Binary files a/deleted and /dev/null differ',
    'diff --git a/old b/new', 'similarity index 100%', 'rename from old', 'rename to new',
  ].join('\n');
  expect(diffPaths(patch)).toEqual(['café.txt', 'more b/space', 'binary', 'new']);
});

test('maps all documented error codes', () => {
  const expected: Record<ErrorCode, number> = {
    USAGE: 1, API_ERROR: 1, INTERNAL: 1, AUTH_REQUIRED: 2, AUTH_BAD_CREDENTIALS: 2, AUTH_FAILED: 2,
    AUTH_UNEXPECTED_PAGE: 2, BUDGET: 3, QUOTA: 4, MODEL_SWAP: 5, TRUNCATED: 6, SITE_CHANGED: 7, NETWORK: 8,
    REVIEW_FAIL: 10, INTERRUPTED: 130,
  };
  for (const [code, exitCode] of Object.entries(expected)) {
    expect(new KaiError(code as ErrorCode, 'fixture').exitCode).toBe(exitCode);
  }
});

test('a second request can acquire the lock only after release', async () => {
  await tmp();
  const { lock } = paths();
  const { signal } = new AbortController();
  const compromised = (error: KaiError) => { throw error; };
  const release = await takeLock(lock, 0, signal, compromised);
  try {
    await expect(takeLock(lock, 0, signal, compromised)).rejects.toMatchObject({ code: 'USAGE' });
  } finally {
    await release();
  }
  await (await takeLock(lock, 0, signal, compromised))();
});
