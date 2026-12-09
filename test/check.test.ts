import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { parseCheck, quoteCheck } from '../src/util/check-answer.js';
import { afterMore, capacity, checkAllowance, cost, estimateCheck, fits, ledgerSpend, ledgerState, priceEntry,
  updateEntry, type CheckPrice, type CheckState, type LedgerEntry } from '../src/util/check-budget.js';
import { checkFileSet, checkGitPaths, findMentions, indexFiles, prepareCheck, previousCheckRound, readRepoFile, repositoryMap } from '../src/util/check-files.js';
import { firstFinal, firstMessage, firstOffer } from '../src/util/check-prompt.js';
import { buildFollowUp, checkRequests, decideRequest } from '../src/util/check-requests.js';
import type { Finding } from '../src/util/check-result.js';
import { estimate, modelPrice, tuning, validateTuning } from '../src/util/estimate.js';
import { normaliseHistory } from '../src/util/history.js';
import { runGit } from '../src/util/review.js';

const dirs: string[] = [];
const signal = new AbortController().signal;
const unchanged = (text: string) => text;
const fixtureFinding = {
  severity: 'high', kind: 'CODE', section: null, file: 'src/a.ts', line: null, quote: 'return someValue',
  summary: 'The handler already exists.', scenario: 'A second handler would receive the event.', fix: null,
} as const;
const fence = (value: unknown, language = 'json') => '~~~' + language + '\n' + JSON.stringify(value) + '\n~~~';
const bucket = (remainingPercent: number, status = 'available') => ({
  remainingPercent, usedPercent: 100 - remainingPercent, status, resetAt: 123,
});
const cleanQuota = { daily: bucket(100), weekly: bucket(100), combined: bucket(100) };

async function repo(files: Record<string, string | Uint8Array> = {}) {
  await mkdir('.tmp-test', { recursive: true });
  const folder = await mkdtemp(resolve('.tmp-test', 'check-files-'));
  dirs.push(folder);
  await runGit(folder, ['init']);
  await put(folder, files);
  return folder;
}

async function put(folder: string, files: Record<string, string | Uint8Array>) {
  for (const [name, content] of Object.entries(files)) {
    const target = join(folder, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

test.each(Object.keys(tuning.check) as (keyof typeof tuning.check)[])('validates check tuning %s', key => {
  validateTuning(tuning);
  expect(() => validateTuning({ ...tuning, check: { ...tuning.check, [key]: -1 } })).toThrow('check.' + key);
});

test('enforces the maximum round count and ordered allowance range', () => {
  expect(() => validateTuning({ ...tuning, check: { ...tuning.check, maxRounds: 21 } })).toThrow('check.maxRounds');
  expect(() => validateTuning({ ...tuning, check: { ...tuning.check, allowanceMinUsd: 1 } })).toThrow('check.allowanceMinUsd');
});

test('validates the cache margin against the cache window', () => {
  const withMargin = (cacheMarginSec: number) => ({ ...tuning, check: { ...tuning.check, cacheMarginSec } });
  expect(() => validateTuning(withMargin(tuning.cacheWindowSec + 1))).toThrow('check.cacheMarginSec');
  validateTuning(withMargin(0));
  validateTuning(withMargin(tuning.cacheWindowSec));
});

test.each([[100, 'available', .7], [80, 'available', .56], [57, 'available', .4], [10, 'available', .4],
  [80, 'exhausted', .4]] as const)('allowance at %i percent (%s)', (left, status, usd) => {
  expect(checkAllowance(bucket(left, status), false).allowanceUsd).toBeCloseTo(usd, 12);
  expect(checkAllowance(bucket(left, status), true)).toMatchObject({ allowanceUsd: null });
});

const price: CheckPrice = { inRate: .000002, cachedFactor: .05, outFactor: 5, basis: 'seed', samples: 0 };
const state: CheckState = { context: 20_000, hit: 1, untrusted: false };

test('finds the last affordable token at a stepped price and crosses when funded', () => {
  expect(capacity(state, .7, price)).toEqual({ ok: true, max: 224_800, offer: 224_400 });
  expect(fits(state, .7, 224_801, price)).toBe(false);
  expect(cost(state, 224_800, 8000, price)).toBeCloseTo(.5316);
  expect(cost(state, 224_801, 8000, price)).toBeCloseTo(1.023204);
  expect(capacity(state, 2, price).max).toBe(330_000);
});

test('checks context, per-message untrusted size, zero and negative money, and unaffordable reserves', () => {
  const free = { ...price, inRate: 0 };
  expect(capacity(state, 0, free).max).toBe(330_000);
  expect(capacity({ ...state, context: 349_600 }, 0, free)).toEqual({ ok: true, max: 400, offer: 0 });
  expect(capacity({ ...state, context: 350_001 }, 20, free).ok).toBe(false);
  expect(capacity(state, -.001, free).ok).toBe(false);
  expect(capacity(state, .01, price).ok).toBe(false);
  expect(capacity({ ...state, untrusted: true }, 0, free).max).toBe(100_400);
  expect(fits({ ...state, untrusted: true }, 20, 100_401, price)).toBe(false);
  expect(ledgerSpend([], .7, .1).left).toBe(.1);
});

test('a 22k follow-up can fit itself and leave too little for another final answer', () => {
  const before = { ...state, context: 200_000 };
  expect(fits(before, .15, 22_000, price)).toBe(true);
  const next = afterMore(before, .15, 22_000, price);
  expect(next.state.context).toBe(224_500);
  expect(capacity(next.state, next.left, price).ok).toBe(false);
});

test('a zero-price send fits after thirty cents in exact charges exhausts the pots', () => {
  const { left } = ledgerSpend([entry({ exactUsd: .10 }), entry({ exactUsd: .20 })], null, .30);
  expect(fits(state, left, 400, { ...price, inRate: 0 })).toBe(true);
  expect(left).toBeLessThan(0);
  expect(buildFollowUp([], 2, 1, state, left, left, 4, { ...price, inRate: 0 })).not.toHaveProperty('stop');
});

function entry(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
  return { tokens: 100, contextBefore: 20_000, hit: .5, exactUsd: null, estimatedUsd: 0,
    promptTokens: null, completionTokens: null, cacheReadTokens: null, answerChars: 500, more: true, endedAt: 1000,
    usedTools: false, ...overrides };
}

const turn = {
  matched: true, messageId: 'fixture-answer', modelId: 'fixture-model', usdMicros: null, promptTokens: 21_000,
  completionTokens: null, cacheReadTokens: 10_000, noCacheTokens: null, reasoningTokens: 7777, secondsSincePreviousAnswer: null,
};

test('grades ledger metadata independently, keeps known figures and replaces a fallback with exact zero', () => {
  const one = entry({ contextBefore: 0, tokens: 1400 });
  const two = entry();
  updateEntry(two, turn, null);
  priceEntry(two, 4, price);
  expect(two.estimatedUsd).toBeCloseTo((11_000 + 500 + 12_500) * price.inRate);
  expect(ledgerSpend([one, two], 1, 2)).toMatchObject({ spentLater: two.estimatedUsd, estimated: true });
  updateEntry(two, { ...turn, usdMicros: -1, promptTokens: 1.5, cacheReadTokens: 99_999, completionTokens: 0 }, null);
  expect(two).toMatchObject({ exactUsd: null, promptTokens: 21_000, cacheReadTokens: 10_000, completionTokens: 0 });
  expect(ledgerState([one, two], 4, false, 1000)).toEqual({ context: 21_000, hit: .5, untrusted: false });
  expect(ledgerState([one, two], 4, false, 301_001).hit).toBe(0);
  expect(ledgerState([one], 4, false, 1000).hit).toBe(1);
  updateEntry(two, { ...turn, usdMicros: 7400 }, null);
  expect(two.exactUsd).toBe(.0074);
  updateEntry(two, { ...turn, usdMicros: 0 }, null);
  updateEntry(two, { ...turn, usdMicros: null }, null);
  expect(ledgerSpend([one, two], 1, 2)).toMatchObject({ spentLater: 0, estimated: false });
});

test('a tool round leaves the last clean cache split in effect', () => {
  const two = entry({ promptTokens: 21_000, cacheReadTokens: 10_000 });
  const three = entry({ contextBefore: 23_500, completionTokens: 1000, promptTokens: 75_000, cacheReadTokens: 60_000, usedTools: true });
  expect(ledgerState([entry(), two, three], 4, false, 1000)).toEqual({ context: 24_600, hit: .5, untrusted: false });
});

test('fallback prices still use summed tool-round charges and token splits', () => {
  const toolRound = entry({ promptTokens: 75_000, cacheReadTokens: 60_000, completionTokens: 1000, usedTools: true });
  priceEntry(toolRound, 4, price);
  expect(ledgerSpend([entry({ exactUsd: 0 }), toolRound], 1, 2)).toMatchObject({ spentLater: .046, estimated: true });
});

test('treats the cache as cold during the final 30 seconds of the window', () => {
  const two = entry({ promptTokens: 21_000, cacheReadTokens: 10_000 });
  const sends = [entry(), two];
  const hit = (age: number) => ledgerState(sends, 4, false, two.endedAt + age * 1000).hit;
  expect(hit(tuning.cacheWindowSec - 31)).toBe(.5);
  expect(hit(tuning.cacheWindowSec - 29)).toBe(0);
});

test('the likely estimate steps strictly above the threshold and omits requests at zero rounds', () => {
  const args = { first: 244_800, ratio: 4, overhead: 0, history: [], model: 'gpt-6-1-sol', siteRate: 0,
    quota: cleanQuota, rounds: 0, forced: false, swapped: false };
  const at = estimateCheck(args);
  const above = estimateCheck({ ...args, first: args.first + 1 });
  expect(at.estimated.stepped).toBe(0);
  expect(above.estimated.stepped).toBe(args.first + 1);
  expect(at.estimated.usd.likely).toBeCloseTo(.5696);
  expect(estimateCheck({ ...args, first: 100, rounds: 3, swapped: true }).untrusted).toBe(true);
});

test('snapshots tracked and unignored paths and uses the root row at every map level', async () => {
  const root = await repo({ 'root.ts': 'root', 'src/real.ts': 'tracked', 'ignored.ts': 'ignored',
    'local.ts': 'new', '.env.demo': 'secret', 'disk.png': 'binary by extension', 'gone.ts': 'missing' });
  await runGit(root, ['add', 'src/real.ts', 'gone.ts']);
  await put(root, { '.gitignore': 'ignored.ts\nsrc/real.ts\n' });
  await rm(join(root, 'gone.ts'));
  const snapshot = await checkFileSet(root);
  expect([...snapshot.files.keys()]).toEqual(['.gitignore', 'disk.png', 'local.ts', 'root.ts', 'src/real.ts']);
  expect(repositoryMap(snapshot, 4, 1000)).toEqual({ level: 'files',
    text: 'Level: files. Sizes are approximate tokens.\n(root)\n  .gitignore 0.0k\n  disk.png (binary)\n  local.ts 0.0k\n  root.ts 0.0k\nsrc/\n  real.ts 0.0k' });
  const tree = indexFiles(Array.from({ length: 100 }, (_, i) => ({ path: 'src/sub/deep/file-' + i + '.ts', size: 400 })));
  expect(repositoryMap(tree, 1, 250)).toEqual({ level: 'folders',
    text: 'Level: folders. Files are not listed; use a "list" request to see a folder. Sizes are approximate tokens.\n' +
      '(root) 100 files 40.0k\nsrc/ 100 files 40.0k\nsrc/sub/ 100 files 40.0k\nsrc/sub/deep/ 100 files 40.0k' });
  expect(repositoryMap(tree, 1, 172).text).toContain('Level: top (folders to depth 2).');
  expect(repositoryMap(tree, 1, 1).text).toContain('Level: top (folders to depth 1).');
});

test('decodes Git path bytes strictly and retains a literal leading BOM', () => {
  const names = Buffer.concat([Buffer.from('src/x.ts\0src/x.ts\0a/.GIT/item.ts\0src/.env.local\0\uFEFFitem.ts\0'),
    Buffer.from([0xff, 0x2e, 0x74, 0x73, 0])]);
  expect([...checkGitPaths(names)]).toEqual(['src/x.ts', '\uFEFFitem.ts']);
});

test('omits Git paths containing control characters and Unicode line separators', () => {
  const paths = ['line\nbreak.ts', 'has\ttab.ts', 'bell\x07.ts', 'del\x7f.ts', 'next\x85.ts', 'line\u2028.ts', 'para\u2029.ts'];
  expect([...checkGitPaths(Buffer.from([...paths, 'ordinary.ts', ''].join('\0')))]).toEqual(['ordinary.ts']);
});

test('the files map omits folders without direct files', () => {
  const index = indexFiles([{ path: 'src/nested/item.ts', size: 80 }]);
  expect(repositoryMap(index, 4, 1000)).toEqual({
    level: 'files', text: 'Level: files. Sizes are approximate tokens.\nsrc/nested/\n  item.ts 0.0k',
  });
});

test.skipIf(process.platform !== 'win32')('refuses a snapshot name that resolves to another file through an NTFS alias', async ({ skip }) => {
  const name = 'fixture-long-name.txt';
  const root = await repo({ [name]: 'sample contents' });
  const result = spawnSync('cmd.exe', ['/d', '/c', 'for %I in (fixture-long-name.txt) do @echo %~sI'],
    { cwd: root, encoding: 'utf8', windowsHide: true });
  expect(result.status).toBe(0);
  const alias = basename(result.stdout.trim());
  if (alias.toLowerCase() === name) skip('8.3 names are disabled');
  await expect(readRepoFile(root, { path: alias, size: 15 })).resolves.toEqual({ reason: 'a link', bytes: 0 });
});

test.skipIf(process.platform !== 'win32')('reads a file whose resolved name differs only in case', async () => {
  const root = await repo({ 'case-fixture.ts': 'sample contents' });
  await expect(readRepoFile(root, { path: 'CASE-FIXTURE.ts', size: 15 })).resolves.toMatchObject({ text: 'sample contents' });
});

test('the read limit covers growth and invalid bytes count toward search work', async () => {
  const root = await repo({ 'normal.ts': 'ok', 'nul.ts': Buffer.from([0]), 'bad.ts': Buffer.from([255]),
    'dir.ts': 'gone', 'gone.ts': 'gone', 'bin.png': 'image' });
  const index = await checkFileSet(root);
  await put(root, { 'normal.ts': 'longer now' });
  await rm(join(root, 'dir.ts'));
  await mkdir(join(root, 'dir.ts'));
  await rm(join(root, 'gone.ts'));
  const read = (path: string, limit?: number) => readRepoFile(root, index.files.get(path)!, limit);
  await expect(read('normal.ts', 4)).resolves.toEqual({ reason: 'too large', bytes: 5 });
  await expect(read('nul.ts')).resolves.toEqual({ reason: 'binary', bytes: 1 });
  await expect(read('bad.ts')).resolves.toEqual({ reason: 'not UTF-8 text', bytes: 1 });
  await expect(read('dir.ts')).resolves.toMatchObject({ reason: 'not found' });
  await expect(read('gone.ts')).resolves.toMatchObject({ reason: 'not found' });
  await expect(read('bin.png')).resolves.toEqual({ reason: 'binary', bytes: 0 });
  await mkdir(join(root, 'nested'));
  await expect(readRepoFile(join(root, 'nested'), { path: '../normal.ts', size: 10 })).resolves
    .toEqual({ reason: 'outside the repo', bytes: 0 });
});

test('flags a tracked file under a junction and rechecks links after indexing', async ({ skip }) => {
  const root = await repo({ 'a/item.ts': 'before', 'b/item.ts': 'before', 'target/item.ts': 'other', 'leaf.png': 'before' });
  await runGit(root, ['add', 'a/item.ts', 'b/item.ts', 'leaf.png']);
  const index = await checkFileSet(root);
  const replace = async (name: string) => {
    await rm(join(root, name, 'item.ts'));
    await rm(join(root, name), { recursive: true });
    try { await symlink(join(root, 'target'), join(root, name), 'junction'); }
    catch (error) {
      if (['EPERM', 'ENOTSUP', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) skip('junction unavailable');
      throw error;
    }
  };
  await replace('a');
  await rm(join(root, 'leaf.png'));
  await symlink(join(root, 'target'), join(root, 'leaf.png'), 'junction');
  const after = await checkFileSet(root);
  expect(after.files.get('a/item.ts')).toMatchObject({ mark: 'link', size: 0 });
  expect(after.files.get('leaf.png')).toMatchObject({ mark: 'link', size: 0 });
  await expect(readRepoFile(root, index.files.get('leaf.png')!)).resolves.toMatchObject({ reason: 'binary' });
  await expect(readRepoFile(root, index.files.get('a/item.ts')!)).resolves.toMatchObject({ reason: 'a link' });
  await replace('b');
  await expect(readRepoFile(root, index.files.get('b/item.ts')!)).resolves.toMatchObject({ reason: 'a link' });
});

test('resolves mentions in reading order, using the longest full suffix and reporting ambiguity', () => {
  const index = indexFiles(['config.ts', 'src/config.ts', 'a/same.ts', 'b/same.ts', 'src/only.ts', 'src/markdown.tsx',
    'src/parts/name.ts', 'src/parts/other.ts', 'LICENSE'].map(path => ({ path, size: 1 })));
  const found = findMentions(['/foreign/src/config.ts and `only.ts`. same.ts markdown.ts LICENSE',
    'src\\parts\\name.ts:12 ./src/parts/other.ts... config.ts same.ts'], index);
  expect([...found.paths]).toEqual(['src/config.ts', 'src/only.ts', 'src/parts/name.ts', 'src/parts/other.ts', 'config.ts']);
  expect([...found.ambiguous]).toEqual([['same.ts', ['a/same.ts', 'b/same.ts']]]);
});

test('the first prompt keeps sections and includes, uses actual labels and holds back named text', async () => {
  const root = await repo({ 'a/plan.md': 'src/big.ts src/small.ts src/add.ts', 'b/plan.md': 'The follow-up input',
    'guide.md': 'Focus on src/big.ts', 'prior.json': '{"findings":[]}', 'src/big.ts': 'x'.repeat(250),
    'src/small.ts': 'let small = 1', 'src/add.ts': 'let add = 2', 'add.ts': 'different file' });
  const options = { repo: 'src', include: ['add.ts'], guide: 'guide.md', previous: 'prior.json' };
  const table = { ...tuning, check: { ...tuning.check, namedFileTokens: 60 } };
  const material = await prepareCheck(['a/plan.md', 'b/plan.md'], options, root, signal, false, table);
  const prompt = firstMessage(material, 4, 1, 20, 0, table);
  expect(prompt.files.map(file => file.path)).toEqual(['src/add.ts', 'src/small.ts']);
  expect(prompt.heldBack).toEqual(['src/big.ts']);
  expect(prompt.placeholder).toMatch(/# DOCUMENTS\n<document name="plan.md">[\s\S]*<document name="plan.md \(2\)">[\s\S]*# CHECK GUIDE[\s\S]*# PREVIOUS CHECK[\s\S]*# REPOSITORY MAP[\s\S]*# FILES[\s\S]*# ALLOWANCE/);
  expect(prompt.placeholder).toContain(firstOffer(table.check.contextCapTokens, 1));
  expect(prompt.body + firstFinal).toContain('No requests can be served in this run.');
  const off = await prepareCheck(['a/plan.md'], { namedFiles: false }, root, signal, false);
  expect(firstMessage(off, 4, 6, 20, 0).body).toContain('# FILES\nNo files were attached.');
});

test('ceiling keeps a later small file and never counts the changing name lists', async () => {
  const root = await repo({ 'plan.md': 'big.ts small.ts', 'big.ts': 'a'.repeat(240), 'small.ts': 'abc' });
  const material = await prepareCheck(['plan.md'], { include: ['plan.md'] }, root, signal, false);
  const empty = firstMessage({ ...material, named: new Map() }, 4, 1, 20, 0);
  const base = (empty.body.length - '\n\n# ALLOWANCE\n'.length) / 4;
  const table = { ...tuning, longThreshold: Math.ceil(base) + 20 + tuning.check.tailTokens, longMargin: 1 };
  expect(firstMessage(material, 4, 1, 20, 0, table).files.map(file => file.path)).toEqual(['plan.md', 'small.ts']);
  const noisy = {
    ...material,
    ambiguous: new Map(Array.from({ length: 51 }, (_, i) => ['fake' + i + '.ts', ['a', 'b']])),
    named: new Map([...material.named, ...Array.from({ length: 50 }, (_, i) =>
      [{ path: 'large-' + i + '.ts', size: 100_000 }, null] as const)]),
  };
  const many = firstMessage(noisy, 4, 1, 20, 0, table);
  expect(many.files).toEqual(firstMessage(material, 4, 1, 20, 0, table).files);
  expect(many.body.match(/and 1 more/g)).toHaveLength(2);
  expect(many.heldBack).toHaveLength(51);
  const mandatory = firstMessage(material, 4, 1, 20, 0, { ...table, longThreshold: 1 });
  expect(mandatory.files.map(file => file.path)).toEqual(['plan.md']);
  expect(mandatory.heldBack).toEqual(['big.ts', 'small.ts']);
});

test.each([
  [{ status: 'more' }, 'ok', 'more'], [{ requests: [1] }, 'ok', 'more'],
  [{ verdict: 'READY', findings: [] }, 'ok', 'final'], [{ status: 'final', findings: [] }, 'invalid', undefined],
  [{ verdict: 'READY', findings: {} }, 'invalid', undefined], [{ status: 'more', requests: {} }, 'invalid', undefined],
] as const)('parses answer shapes (%j)', (value, json, status) => {
  const parsed = parseCheck(fence(value, ''), false);
  expect(parsed.json).toBe(json);
  expect(parsed.answer?.status).toBe(status);
});

test('accepts standalone bare check JSON and gives a JSON fence priority', () => {
  const final = { status: 'final', verdict: 'READY', findings: [] };
  const more = { status: 'more', requests: [{ file: 'fixture.ts' }] };
  const bare = JSON.stringify(final);
  expect(parseCheck(bare, false)).toMatchObject({ json: 'ok', answer: final });
  expect(parseCheck(' \n' + JSON.stringify(more) + '\n ', false)).toMatchObject({ json: 'ok', answer: more });
  expect(parseCheck('Before ' + bare, false).json).toBe('missing');
  expect(parseCheck(bare + ' after', false).json).toBe('missing');
  expect(parseCheck(bare + '\n' + fence(more) + '\n{}', false)).toMatchObject({ json: 'ok', answer: more });
});

test('accepts one JSON object with a glued or unpaired fence line', () => {
  const final = { status: 'final', verdict: 'READY', findings: [] };
  const bare = JSON.stringify(final);
  for (const text of ['```json\n' + bare + '```', '\n~~~~json\n' + bare + '~~~~~\n', '```json\n' + bare,
    bare + '\n```', '````json\n' + bare + '```']) {
    expect(parseCheck(text, false)).toMatchObject({ json: 'ok', answer: final });
  }
  expect(parseCheck('Before\n```json\n' + bare + '```', false).json).toBe('missing');
  expect(parseCheck('```json\n' + bare + '``` after', false).json).toBe('missing');
  expect(parseCheck(bare + '\n```\nafter', false).json).toBe('missing');
  expect(parseCheck('```json\n{"status": oops}```', false).json).toBe('invalid');
});

test('drops malformed findings and unchecked entries in one warning and keeps CODE without a quote', () => {
  const parsed = parseCheck(fence({ status: 'more', findings: [{ ...fixtureFinding, quote: undefined }, 1,
    { ...fixtureFinding, summary: '  ' }], unchecked: [3, ' ', 'valid'] }), false);
  expect(parsed.warnings).toEqual(['Dropped 4 malformed entries.']);
  expect(parsed.answer).toMatchObject({ findings: [{ quote: null, kind: 'CODE' }], unchecked: ['valid'] });
  expect(parseCheck(fence({ status: 'more', findings: false, unchecked: false }), false).warnings)
    .toEqual(['Dropped 2 malformed entries.']);
});

test('previous results choose the nested fields before sidecar fields', () => {
  expect(previousCheckRound('a.json', '{"round":7,"findings":[]}')).toBe(8);
  expect(previousCheckRound('a.json', '{"round":7,"findings":[],"check":{"round":1,"findings":[]}}')).toBe(2);
  expect(previousCheckRound('a.json', '{"round":0,"findings":[]}')).toBe(2);
  expect(previousCheckRound('a.json', '{"round":9007199254740991,"findings":[]}')).toBe(2);
  expect(previousCheckRound('a.md', '# Sample report')).toBe(2);
  expect(() => previousCheckRound('a.json', 'null')).toThrow("isn't a JSON object");
  expect(() => previousCheckRound('a.json', '[]')).toThrow("isn't a JSON object");
  expect(() => previousCheckRound('a.json', '{')).toThrow("isn't valid JSON");
  expect(() => previousCheckRound('a.json', '{"findings":[],"check":{}}')).toThrow('has no check findings');
});

test('requests normalize paths, preserve CRLF and apply ordered refusals', async () => {
  const root = await repo({ 'src/a.ts': 'One\r\nreturn SomeValue\r\nlast', 'src/b.ts': '', 'src/c.png': 'image',
    'other/huge.ts': 'x'.repeat(200), 'src/raw.ts': Buffer.from([255]) });
  const index = await checkFileSet(root);
  const table = { ...tuning, check: { ...tuning.check, requestFileBytes: 50 } };
  const redact = (value: string) => value.replace('PRIVATE_FIXTURE', '[redacted]');
  const requests = [
    { file: 'src/a.ts', list: 'src' }, { search: '\nx' }, { file: 'PRIVATE_FIXTURE/.git/../a.ts' },
    { file: 'src/.git/../a.ts' }, { file: 'src/' }, { file: 'src/a.ts/' }, { file: 'src/A.ts' },
    { file: 'src/c.png' }, { file: 'src/a.ts' }, { file: 'other/huge.ts' }, { file: 'other/huge.ts', from: 1, to: 1 },
    { file: 'src/raw.ts' }, { file: 'src/b.ts', from: 1, to: 1 }, { file: './src\\a.ts', from: 2, to: 99, extra: true },
    { search: 'somevalue', in: 'src/', ignoreCase: true }, { search: 'return', in: 'src/a.ts' }, ...['', '.', '/', '//'].map(list => ({ list })),
  ];
  const items = checkRequests(requests, 1, root, redact);
  const decided = await Promise.all(items.map(item =>
    decideRequest(item, root, index, new Set(['src/a.ts']), 4, redact, signal, table)));
  expect(decided.slice(0, 13)).toEqual(['invalid request', 'bad search', 'looks like a secret', 'outside the repo',
    'a folder; use list', 'not found', 'not found', 'binary', 'already sent', 'too large; use search', 'too large; use search',
    'not UTF-8 text', 'bad line range (the file has 0 lines)']);
  expect(decided[13]).toMatchObject({ full: { text: '<file path="src/a.ts" lines="2-3">\nreturn SomeValue\r\nlast\n</file>' } });
  expect(decided[14]).toMatchObject({ full: { text: '<search query="somevalue" in="src">\nsrc/a.ts:2: return SomeValue\r\n</search>' } });
  expect(decided[15]).toMatchObject({ full: { lines: 1 } });
  for (const listed of decided.slice(16)) expect(listed).toMatchObject({ full: { text: expect.stringContaining('src/ 4 files') } });
});

test('search limits account for a refused read, cut lines and keep closing notes', async () => {
  const root = await repo({ 'a.ts': 'x'.repeat(80), 'b.ts': 'needle a very long line\nneedle extra', 'c.ts': 'needle final' });
  const index = await checkFileSet(root);
  const [item] = checkRequests([{ search: 'needle' }], 1, root, unchanged);
  const search = (overrides: Partial<typeof tuning.check>) => decideRequest(item!, root, index, new Set(), 4, unchanged, signal,
    { ...tuning, check: { ...tuning.check, searchFileBytes: 50, searchLineChars: 10, ...overrides } });
  expect(await search({ searchScanBytes: 50 })).toMatchObject({ full: { lines: 0,
    text: expect.stringContaining('No matches in the part searched.\nMore matches were not shown; narrow the search.') } });
  expect(await search({ searchScanBytes: 60, searchPerFile: 1 })).toMatchObject({ full: { lines: 1,
    text: expect.stringContaining('b.ts:1: needle a v\nMore matches') } });
  expect(await search({ searchMaxLines: 1 })).toMatchObject({ full: { lines: 1, text: expect.stringContaining('More matches') } });
});

test('file requests for the root use the folder refusal and label', async () => {
  const root = await repo();
  const index = indexFiles([]);
  const items = checkRequests(['', '.', '/', '//'].map(file => ({ file })), 1, root, unchanged);
  for (const item of items) {
    expect(item.label).toBe('(root)');
    await expect(decideRequest(item, root, index, new Set(), 4, unchanged, signal)).resolves.toBe('a folder; use list');
  }
});

test('rejects a search containing BEL but serves a search containing a tab', async () => {
  const root = await repo({ 'fixture.ts': 'needle\tvalue\n' });
  const index = await checkFileSet(root);
  const [bell, tab] = checkRequests([{ search: 'needle\x07value' }, { search: 'needle\tvalue' }], 1, root, unchanged);
  await expect(decideRequest(bell!, root, index, new Set(), 4, unchanged, signal)).resolves.toBe('bad search');
  await expect(decideRequest(tab!, root, index, new Set(), 4, unchanged, signal)).resolves.toMatchObject({ full: { lines: 1 } });
});

test('admission accounts for rendered results, can trim a list, and can skip a big file for a small one', async () => {
  const root = await repo(Object.fromEntries([['huge.ts', 'x'.repeat(5000)],
    ...Array.from({ length: 50 }, (_, i) => ['src/entry-' + i + '.ts', 'short'])]));
  const index = await checkFileSet(root);
  const items = checkRequests([{ file: 'huge.ts' }, { list: 'src' }, { file: 'src/entry-1.ts' }], 1, root, unchanged);
  for (const item of items) {
    const candidate = await decideRequest(item, root, index, new Set(), 1, unchanged, signal);
    if (typeof candidate !== 'string') item.candidate = candidate;
  }
  const table = { ...tuning, check: { ...tuning.check, listMaxLines: 2 } };
  expect(await decideRequest(items[1]!, root, index, new Set(), 1, unchanged, signal, table))
    .toMatchObject({ full: { lines: 2, text: expect.stringContaining('More entries were not shown.') } });
  const planned = buildFollowUp(items.slice(0, 2), 2, 0, { ...state, context: 349_350 }, 1, 1, 1, { ...price, inRate: 0 });
  expect(planned).toMatchObject({ finalOnly: true, text: expect.stringContaining('More entries were not shown.') });
  if ('admitted' in planned) {
    expect(planned.admitted.get(items[1]!)!.lines).toBeLessThan(50);
    expect(planned.rejected).toContain(items[0]);
  }
  const later = buildFollowUp([items[0]!, items[2]!], 2, 0, { ...state, context: 349_350 }, 1, 1, 1, { ...price, inRate: 0 });
  expect(later).toMatchObject({ text: expect.stringContaining('src/entry-1.ts: sent') });
  const withheld = buildFollowUp(items, 2, 0, { ...state, context: 349_350 }, 1, 1, 1, { ...price, inRate: 0 });
  // The last refusal grows after admission and forces the trimmed listing back out.
  expect(withheld).toMatchObject({ rejected: expect.arrayContaining([items[1]]) });
  const small = buildFollowUp(items, 2, 0, { ...state, context: 349_790 }, 1, 1, 1, { ...price, inRate: 0 });
  expect(small).toMatchObject({ text: expect.stringContaining('None of your 3 requests could be served.') });
});

test('prices the entire real follow-up when deciding if it can invite another round', async () => {
  const root = await repo({ 'payload.ts': 'x'.repeat(21_200) });
  const index = await checkFileSet(root);
  const items = checkRequests([{ file: 'payload.ts' }, { file: 'missing.ts' }, { list: 'not-a-folder' }], 1, root, unchanged);
  for (const item of items) {
    const decision = await decideRequest(item, root, index, new Set(), 1, unchanged, signal);
    if (typeof decision === 'string') item.record.reason = decision;
    else item.candidate = decision;
  }
  const before = { ...state, context: 200_000 };
  const left = .1948;
  const afterBody = afterMore(before, left, 21_200, price);
  const bodyOnly = capacity(afterBody.state, afterBody.left, price);
  expect(bodyOnly.ok).toBe(true);
  expect(bodyOnly.offer).toBeGreaterThanOrEqual(tuning.check.minRequestTokens);
  const next = buildFollowUp(items, 2, 2, before, left, 1, 1, price);
  expect(next).toMatchObject({ finalOnly: true, text: expect.stringContaining('missing.ts: not sent (not found)') });
  if ('admitted' in next) expect(next.admitted.size).toBe(1);
});

test('uses the exact delivered label before interpreting backslashes as separators', () => {
  const file = 'literal\\name.ts';
  const index = indexFiles([]);
  const blocks = [
    { path: 'literal/name.ts', first: 1, lines: ['return someValue'] },
    { path: file, first: 3, lines: ['return someValue'] },
  ];
  expect(quoteCheck({ ...fixtureFinding, file }, blocks, index, unchanged)).toMatchObject({ file, line: 3, quoteCheck: 'verified' });
});

test('verifies quotes inside one delivered block with boundaries, ties and literal ellipses', () => {
  const index = indexFiles([{ path: 'src/a.ts', size: 1 }, { path: 'src/b.ts', size: 1 }]);
  const blocks = [
    { path: 'src/a.ts', first: 2, lines: ['  return   someValue\r', '', 'finish\toutput here', 'const literal = "...";', 'discount = 1000'] },
    { path: 'src/a.ts', first: 10, lines: ['return someValue', 'cut before'] },
    { path: 'src/a.ts', first: 12, lines: ['separate block'] },
  ];
  const check = (overrides: Partial<Finding> = {}) =>
    quoteCheck({ ...fixtureFinding, ...overrides }, blocks, index, unchanged);
  expect(check({ line: 6 })).toMatchObject({ line: 2, claimedLine: 6, quoteCheck: 'moved' });
  expect(check({ line: 10 })).toMatchObject({ line: 10, quoteCheck: 'verified' });
  expect(check({ quote: 'return someValue\n\nfinish ... here' })).toMatchObject({ line: 2, quoteCheck: 'verified' });
  expect(check({ quote: 'cut before\nseparate block' }).quoteCheck).toBe('not found');
  expect(check({ quote: 'count = 100' }).quoteCheck).toBe('not found');
  expect(check({ quote: 'const literal = "...";' }).quoteCheck).toBe('verified');
  expect(check({ quote: 'return' }).quoteCheck).toBe('none');
  expect(check({ file: 'src/b.ts' }).quoteCheck).toBe('not sent');
  expect(check({ file: 'src/missing.ts' }).quoteCheck).toBe('no file');
  expect(check({ quote: 'cut before the end' }).quoteCheck).toBe('not found');
});

test('check history feeds prices without becoming per-command training data or replay comparisons', async () => {
  const model = 'gpt-6-1-sol';
  const pre = { v: 1 as const, textChars: 123_000, attachments: 0, binaryAttachments: 0, newChat: true, contextTokens: null,
    priorPromptTokens: null, secondsSinceLastAnswer: null, sameModel: null, autoFiles: null, siteRate: 0, historyRows: 0 };
  const row = { cmd: 'check', model, pre, sends: 1, turns: [{ ...turn, usdMicros: 100_000, modelId: model, promptTokens: 100_000,
    completionTokens: 1000, cacheReadTokens: 0, noCacheTokens: 100_000, chars: 123_000 }] };
  const history = [row, row, row];
  expect(normaliseHistory(history).map(row => row.cmd)).toEqual([null, null, null]);
  const learned = modelPrice(history, model);
  expect(learned.basis).toBe('learned');
  const control = { ...tuning, seeds: { ...tuning.seeds, [model]: { ...tuning.seeds[model],
    inUsdPerMTok: learned.inRate * 1e6 } } };
  for (const command of ['ask', 'chat', 'review'] as const) {
    const before = estimate(pre, { command, model, history: [], tuning: control });
    const withCheck = estimate(pre, { command, model, history });
    expect({ ...withCheck, basis: 'seed' }).toEqual(before);
  }
  const root = await repo({ 'history.jsonl': history.map(row => JSON.stringify(row)).join('\n'),
    'tuning.json': '{"check":{"maxRounds":3}}' });
  const run = spawnSync(process.execPath, ['scripts/estimate-backtest.mjs', join(root, 'history.jsonl'),
    '--tuning', join(root, 'tuning.json')], { encoding: 'utf8', timeout: 15_000 });
  expect(run.status).toBe(0);
  expect(run.stdout.match(/skipped 3/g)).toHaveLength(2);
  expect(run.stdout).toContain('(3 samples)');
});
