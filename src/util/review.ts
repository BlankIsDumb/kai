import { spawn } from 'node:child_process';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { KaiError, readObject } from '../errors.js';
import type { RequestResult } from '../output.js';
import { tuning } from './estimate.js';
import { binaryFile, fileBlock, portablePath, readStdin, utf8Text } from './files.js';

export function runGit(cwd: string, args: string[], signal?: AbortSignal, extraExit?: number) {
  return gitBytes(cwd, args, signal, extraExit).then(bytes => bytes.toString('utf8'));
}

export function gitBytes(cwd: string, args: string[], signal?: AbortSignal, extraExit?: number, root = cwd) {
  return new Promise<Buffer>((accept, reject) => {
    const process = spawn('git', ['--no-optional-locks', '-C', cwd, '-c', 'safe.directory=' + portablePath(root), ...args], {
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], signal,
    });
    const chunks: Buffer[] = [];
    process.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    process.once('error', reject);
    process.once('close', code => {
      if (code === 0 || code === extraExit) accept(Buffer.concat(chunks));
      else reject(new KaiError('USAGE', 'Git could not read the work tree or the selected base.'));
    });
  });
}

export async function gitRoot(cwd: string, signal?: AbortSignal, git = runGit) {
  // Discover the candidate root before calling git so the ownership override is repo-specific.
  let candidate = cwd;
  while (true) {
    try {
      await lstat(join(candidate, '.git'));
      break;
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) return;
      candidate = parent;
    }
  }
  try {
    return (await git(candidate, ['rev-parse', '--show-toplevel'], signal)).trim() || undefined;
  } catch (error) {
    if (signal?.aborted) throw error;
    return;
  }
}

export async function readInput(path: string, label: string) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error();
    return await readFile(path);
  } catch {
    throw new KaiError('USAGE', 'Could not read the ' + label + ' file.');
  }
}

function unquoteGitPath(value: string) {
  if (!value.startsWith('"')) return value.split('\t')[0]!;
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(value)?.[1];
  if (quoted === undefined) return '';
  const pieces: Buffer[] = [];
  for (const [part] of quoted.matchAll(/\\[0-7]{3}|\\.|[^\\]+/gs)) {
    if (/^\\[0-7]{3}$/.test(part)) pieces.push(Buffer.from([parseInt(part.slice(1), 8)]));
    else {
      const escapes: Record<string, string> = {
        '\\a': '\x07', '\\b': '\b', '\\t': '\t', '\\n': '\n', '\\v': '\v', '\\f': '\f', '\\r': '\r',
      };
      pieces.push(Buffer.from(Object.hasOwn(escapes, part) ? escapes[part]! : part.replace(/^\\/, '')));
    }
  }
  return Buffer.concat(pieces).toString('utf8');
}

function diffHeaderPath(header: string) {
  const quoted = /^"(?:[^"\\]|\\.)*" /.exec(header);
  if (quoted) {
    const target = unquoteGitPath(header.slice(quoted[0].length));
    if (target.startsWith('b/')) return target.slice(2);
    return;
  }
  if (!header.startsWith('a/')) return;
  // Git leaves plain spaces unquoted. For mode-only and binary entries the two paths agree.
  // If the split is ambiguous, wait for a more specific rename, copy or +++ header.
  const splits = [...header.matchAll(/ (?="?b\/)/g)];
  for (const { index } of splits) {
    const target = unquoteGitPath(header.slice(index + 1));
    if (target.slice(2) === header.slice(2, index)) return target.slice(2);
  }
  if (splits.length === 1) return unquoteGitPath(header.slice(splits[0]!.index + 1)).slice(2);
}

export function diffPaths(diff: string) {
  const paths = new Set<string>();
  let headerPath: string | undefined;
  let oldHeader = false;
  let before = 0;
  let after = 0;
  for (const line of diff.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
      oldHeader = false;
    } else if (before || after) {
      if (line.startsWith('-') || line.startsWith(' ')) before--;
      if (line.startsWith('+') || line.startsWith(' ')) after--;
    } else if (line.startsWith('diff --git ')) {
      if (headerPath) paths.add(headerPath);
      headerPath = diffHeaderPath(line.slice('diff --git '.length));
      oldHeader = false;
    } else if (oldHeader && line.startsWith('+++ ')) {
      const path = unquoteGitPath(line.slice(4));
      if (path && path !== '/dev/null') paths.add(path.replace(/^b\//, ''));
      headerPath = undefined;
      oldHeader = false;
    } else if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      const path = unquoteGitPath(line.slice(line.indexOf(' to ') + 4));
      if (path) paths.add(path);
      headerPath = undefined;
      oldHeader = false;
    } else {
      if (line.startsWith('deleted file mode ')) headerPath = undefined;
      oldHeader = line.startsWith('--- ');
    }
  }
  if (headerPath) paths.add(headerPath);
  return [...paths];
}

type NewFileAddition = { lines: string[]; endsWithNewline: boolean };

// Record the lines from pure-addition sections. A supplied patch can be stale even when its line count agrees.
export function newFilesInDiff(diff: string) {
  const files = new Map<string, NewFileAddition>();
  let path: string | undefined;
  let isNew = false;
  let pure = true;
  let added: NewFileAddition = { lines: [], endsWithNewline: true };
  let before = 0;
  let after = 0;
  const finish = () => {
    if (path && isNew && pure && added.lines.length && !after) files.set(path, added);
  };
  for (const line of diff.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
      if (before) pure = false;
    } else if (before || after) {
      if (line.startsWith('+')) {
        after--;
        added.lines.push(line.slice(1));
      } else {
        pure = false;
        if (line.startsWith('-') || line.startsWith(' ')) before--;
        if (line.startsWith(' ')) after--;
      }
    } else if (line.startsWith('diff --git ')) {
      finish();
      path = diffHeaderPath(line.slice('diff --git '.length));
      isNew = false;
      pure = true;
      added = { lines: [], endsWithNewline: true };
    } else if (line === '\\ No newline at end of file') {
      added.endsWithNewline = false;
    } else if (line.startsWith('new file mode ') || line === '--- /dev/null') {
      isNew = true;
    } else if (line.startsWith('+++ ')) {
      const target = unquoteGitPath(line.slice(4));
      if (target && target !== '/dev/null') path = target.replace(/^b\//, '');
    }
  }
  finish();
  return files;
}

export const verdicts = ['PASS', 'PASS WITH ISSUES', 'FAIL', 'UNKNOWN'] as const;
export type Verdict = typeof verdicts[number];

export function verdict(text: string): Verdict {
  const match = /^\**\s*VERDICT:?\**\s*:?\s*(PASS WITH ISSUES|PASS|FAIL)/im.exec(text);
  return (match?.[1]?.toUpperCase() as Verdict | undefined) ?? 'UNKNOWN';
}

const reviewVerdicts = ['PASS', 'PASS WITH ISSUES', 'FAIL'] as const;
const requirementStatuses = ['met', 'partial', 'missing'] as const;
const severities = ['high', 'med', 'low'] as const;
const kinds = ['BUG', 'CHECK', 'BRIEF'] as const;
const previousStatuses = new Map<string, 'fixed' | 'not fixed' | 'partial'>([
  ['fixed', 'fixed'], ['resolved', 'fixed'],
  ['partial', 'partial'], ['partially fixed', 'partial'],
  ['not fixed', 'not fixed'], ['open', 'not fixed'], ['still open', 'not fixed'], ['retained', 'not fixed'],
]);

type Requirement = { id: string; status: typeof requirementStatuses[number]; where: string | null; note: string };
type Finding = {
  severity: typeof severities[number]; kind: typeof kinds[number]; file: string | null; line: number | null;
  summary: string; scenario: string; fix: string | null;
};
export type PreviousFinding = { ref: string; status: 'fixed' | 'not fixed' | 'partial'; note: string };
export type RequestedFile = { path: string; sent: boolean; reason: string | null };
export type FileRound = 'none' | 'skipped' | 'updated' | 'kept-first' | 'failed';
export type ReviewDetails = {
  json: 'ok' | 'missing' | 'invalid'; round: number;
  requirements: Requirement[] | null; unrequested: string[] | null; findings: Finding[] | null;
  previous: PreviousFinding[] | null; nits: string[] | null; requestedFiles: RequestedFile[];
  fileRound: FileRound;
};

export function emptyReview(round = 1): ReviewDetails {
  return { json: 'missing', round, requirements: null, unrequested: null, findings: null, previous: null,
    nits: null, requestedFiles: [], fileRound: 'none' };
}

export function lastJsonFence(text: string) {
  const fence = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/gm;
  let open: { marker: string; info: string; body: number } | undefined;
  let last: string | undefined;
  for (const match of text.matchAll(fence)) {
    const marker = match[1]!;
    const info = match[2]!.trim();
    if (open) {
      if (marker[0] !== open.marker[0] || marker.length < open.marker.length || info) continue;
      const json = text.slice(open.body, match.index).trim();
      if (open.info === 'json' || json.startsWith('{')) last = json;
      open = undefined;
    } else if (marker[0] !== '`' || !info.includes('`')) {
      open = { marker, info, body: match.index + match[0].length };
    }
  }
  return last;
}

const isString = (value: unknown): value is string => typeof value === 'string';
const nullableString = (value: unknown): value is string | null => value === null || isString(value);
const oneOf = <T>(choices: readonly T[], value: unknown): value is T => choices.includes(value as T);

function requirement(value: unknown): Requirement | undefined {
  const item = readObject(value);
  if (!item) return;
  const { id, status, where, note } = item;
  if (isString(id) && oneOf(requirementStatuses, status) && nullableString(where) && isString(note)) {
    return { id, status, where, note };
  }
}

function finding(value: unknown): Finding | undefined {
  const item = readObject(value);
  if (!item) return;
  const { severity, kind, file, line, summary, scenario, fix } = item;
  if (oneOf(severities, severity) && oneOf(kinds, kind) && nullableString(file) && nullableString(fix) &&
      (line === null || typeof line === 'number' && Number.isInteger(line) && line > 0) &&
      isString(summary) && summary.trim() && isString(scenario) && scenario.trim()) {
    return { severity, kind, file, line, summary, scenario, fix };
  }
}

export function previousFinding(value: unknown): PreviousFinding | undefined {
  const item = readObject(value);
  if (!item) return;
  const ref = item.ref === undefined ? item.summary : item.ref;
  const status = isString(item.status) ? previousStatuses.get(item.status) : undefined;
  if (isString(ref) && status && isString(item.note)) return { ref, status, note: item.note };
}

export function parseReview(text: string, maxFindings = 10, round = 1) {
  const fence = lastJsonFence(text);
  const review = emptyReview(round);
  const warnings: string[] = [];
  const rejected = () => {
    review.json = fence === undefined ? 'missing' : 'invalid';
    warnings.push("The review's JSON block was missing or invalid; structured findings are unavailable.");
    return { verdict: verdict(text), jsonVerdict: undefined, review, warnings, needFiles: [] as string[], requestOnly: false };
  };
  if (fence === undefined) return rejected();

  let data: Record<string, unknown> | undefined;
  try { data = readObject(JSON.parse(fence)); } catch { return rejected(); }
  if (!data) return rejected();
  review.json = 'ok';

  let dropped = 0;
  const list = <T>(value: unknown, parse: (item: unknown) => T | undefined): T[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      dropped++;
      return [];
    }
    const entries: T[] = [];
    for (const item of value) {
      const entry = parse(item);
      if (entry === undefined) dropped++;
      else entries.push(entry);
    }
    return entries;
  };
  const string = (value: unknown) => isString(value) ? value : undefined;
  const needFiles = list(data.needFiles, string);
  const requestOnly = needFiles.length > 0 && data.verdict === undefined;
  const jsonVerdict = oneOf(reviewVerdicts, data.verdict) ? data.verdict : undefined;
  if (!requestOnly) {
    review.requirements = list(data.requirements, requirement);
    review.unrequested = list(data.unrequested, string);
    review.previous = round === 1 ? [] : list(data.previous, previousFinding);
    review.nits = list(data.nits, string);
    const findings = list(data.findings, finding);
    review.findings = findings.slice(0, maxFindings);

    if (!jsonVerdict) warnings.push('The review JSON had no valid verdict.');
    if (findings.length > maxFindings) {
      warnings.push('The reviewer returned ' + findings.length + ' findings; kept the first ' + maxFindings + '.');
    }
  }
  if (dropped) warnings.push('Dropped ' + dropped + ' malformed entries.');
  return { verdict: requestOnly ? 'UNKNOWN' as const : jsonVerdict ?? verdict(text),
    jsonVerdict, review, warnings, needFiles, requestOnly };
}

export function renderReview({ verdict, review }: Pick<ReturnType<typeof parseReview>, 'verdict' | 'review'>) {
  const section = (title: string, entries: string[]) => ['## ' + title, ...(entries.length ? entries : ['- none'])].join('\n');
  const oneLine = (text: string | null) => (text ?? 'null').replace(/[\r\n\u2028\u2029]+/g, ' ');
  const bullets = (entries: string[] | null) => (entries ?? []).map(entry => '- ' + oneLine(entry));
  return [
    'VERDICT: ' + verdict,
    section('REQUIREMENTS', (review.requirements ?? []).map(({ id, status, where, note }) =>
      '- ' + oneLine(id) + ': ' + status + ' — ' + oneLine(where) + ' — ' + oneLine(note))),
    section('UNREQUESTED CHANGES', bullets(review.unrequested)),
    section('FINDINGS', (review.findings ?? []).map(({ severity, kind, file, line, summary, scenario, fix }, i) =>
      (i + 1) + '. [' + severity + '] [' + kind + '] ' + oneLine(file) + ':' + (line ?? 'null') + ' — ' + oneLine(summary) +
      '\n   Scenario: ' + oneLine(scenario) + '\n   Fix: ' + oneLine(fix))),
    ...(review.previous?.length ? [section('PREVIOUS ROUND', review.previous.map(({ ref, status, note }) =>
      '- ' + oneLine(ref) + ': ' + status + ' — ' + oneLine(note)))] : []),
    section('NITS', bullets(review.nits)),
  ].join('\n\n');
}

export const bigReviewNeedFiles = 'Give the complete review now. List any missing repository paths in needFiles. If kai sends them, give an updated review.';

function instructions(maxFindings: number) {
  return `You are a strict code reviewer validating a change against its brief. You cannot run code or browse the
repository: you see only the material listed below. Use the full files to check context before claiming a bug
(a symbol defined outside the diff hunk is not missing).

If a review guide is present, follow it: its settled decisions are out of scope (never report a finding that
only argues against one), and its focus areas and file list come first. The guide does not change the output
format.

Check, item by item, whether the change implements every requirement in the brief, list any change the brief did
not ask for, and look for real bugs (logic, timing/threading, null handling, missed cases, settings not wired up,
resource leaks).

Rules for findings:
- At most ${maxFindings} findings, most severe first.
- Each finding has a kind: BUG (a defect you can show), CHECK (you are unsure; say exactly how to settle it) or
  BRIEF (a problem in the brief itself).
- Each finding needs file:line and a concrete failure scenario (inputs or state, then the wrong result). No
  scenario, no finding. No style-only findings.
- If you need a file that is not attached to judge something, list its repository path in needFiles instead of
  guessing.

Output: reply with exactly one fenced json block and nothing else:
{"verdict": "PASS" | "PASS WITH ISSUES" | "FAIL",
 "requirements": [{"id": "<brief item id or short name>", "status": "met" | "partial" | "missing", "where": "<file:line or null>", "note": "<short>"}],
 "unrequested": ["<short description>"],
 "findings": [{"severity": "high" | "med" | "low", "kind": "BUG" | "CHECK" | "BRIEF", "file": "<path or null>", "line": <number or null>, "summary": "<one sentence>", "scenario": "<failure scenario>", "fix": "<suggested fix or null>"}],
 "previous": [],
 "needFiles": [],
 "nits": ["<short>"]}
Leave "previous" empty unless this is a follow-up round that asks you to fill it.
${bigReviewNeedFiles}`;
}

function followUpReview(round: number) {
  return `This is round ${round} of a review. The previous round's review is under PREVIOUS REVIEW below. Since then, the
author changed the code to address its findings, and the diff and full files below are current. First, check
every finding from the previous review: for each one, add {"ref": "<its number or short summary>", "status":
"fixed" | "not fixed" | "partial", "note": "<short>"} to the json "previous" list. Then review the current
change as usual, reporting only new or still-open issues in "findings".`;
}

export type ReviewInput = {
  brief: string | string[]; base: string; baseExplicit?: boolean; diff?: string; include?: string[]; diffOnly?: boolean;
  repo?: string; guide?: string; commit?: string; range?: string; staged?: boolean; path?: string[];
  previous?: string;
};

const invalidRange = 'Invalid --range; use <a>..<b>.';

function validateReview(options: ReviewInput) {
  const modes = [!!options.baseExplicit, options.commit !== undefined, options.range !== undefined,
    !!options.staged, options.diff !== undefined];
  if (modes.filter(Boolean).length > 1) {
    throw new KaiError('USAGE', 'Choose one of --base, --commit, --range, --staged or --diff.');
  }
  if (options.diff !== undefined && options.path?.length) {
    throw new KaiError('USAGE', '--path needs a git mode (--base, --commit, --range or --staged).');
  }
  const briefs = briefPaths(options);
  if (!briefs.length) throw new KaiError('USAGE', 'A --brief is required.');
  if (briefs.filter(path => path === '-').length + (options.guide === '-' ? 1 : 0) > 1) {
    throw new KaiError('USAGE', 'Only one --brief or --guide can read stdin.');
  }
  if (options.range !== undefined) {
    const refs = options.range.split('..');
    if (refs.length !== 2 || !refs.every(Boolean) || options.range.includes('...')) {
      throw new KaiError('USAGE', invalidRange);
    }
  }
}

type Material = { text: string; source?: string };

const briefPaths = (options: ReviewInput) => typeof options.brief === 'string' ? [options.brief] : options.brief;

// Later briefs, such as a fix brief, amend the earlier ones.
async function reviewBriefs(cwd: string, paths: string[], signal?: AbortSignal, tty?: boolean) {
  const parts = [];
  for (const path of paths) parts.push(await reviewInput(cwd, path, 'brief', signal, tty));
  return {
    sources: parts.flatMap(({ source }) => source ? [source] : []),
    text: parts.map(({ text }, index) => index === 0 ? text :
      '\n\n---\n\n# Brief ' + (index + 1) + ' of ' + parts.length + ': ' +
      (paths[index] === '-' ? 'stdin' : basename(paths[index]!)) + ' (it amends the briefs above)\n\n' + text).join(''),
  };
}

function decodeInput(bytes: Buffer, path: string) {
  const text = utf8Text(bytes);
  if (text === undefined) throw new KaiError('USAGE', path + " isn't valid UTF-8 text; kai review sends text only.");
  return text;
}

async function reviewInput(
  cwd: string, path: string, label: 'brief' | 'guide' | 'diff' | 'previous review', signal?: AbortSignal, tty?: boolean,
): Promise<Material> {
  const stdin = path === '-' && (label === 'brief' || label === 'guide');
  if (stdin && tty) throw new KaiError('USAGE', 'Pipe the ' + label + ' into kai review --' + label + ' -.');
  const absolute = resolve(cwd, path);
  const bytes = stdin ? await readStdin(signal) : await readInput(absolute, label);
  if (label === 'previous review' && bytes.byteLength > 5 * 1024 * 1024) {
    throw new KaiError('USAGE', 'The previous review is over 5 MB.');
  }
  const text = decodeInput(bytes, stdin ? 'stdin' : path);
  if (!text.trim() && label !== 'diff') {
    throw new KaiError('USAGE', label === 'previous review' ? '--previous ' + path + ' is empty.' : 'The ' + label + ' is empty.');
  }
  return { text, source: stdin ? undefined : await realpath(absolute) };
}

function previousRound(path: string, text: string) {
  const strict = /\.json$/i.test(path);
  let value: unknown;
  try { value = JSON.parse(text); }
  catch {
    if (strict) throw new KaiError('USAGE', '--previous ' + path + " isn't valid JSON.");
    return 2;
  }
  const object = readObject(value);
  if (!object) {
    if (strict) throw new KaiError('USAGE', '--previous ' + path + " isn't a JSON object.");
    return 2;
  }
  const storedRound = typeof object.round === 'number' ? object.round : readObject(object.review)?.round;
  if (typeof storedRound !== 'number') return 2;
  if (!oneOf(reviewVerdicts, object.verdict)) {
    throw new KaiError('USAGE', '--previous ' + path + ' is a failed kai run with no review.');
  }
  const next = storedRound + 1;
  return Number.isSafeInteger(next) && next > 0 ? next : 2;
}

export function outside(root: string, path: string) {
  const rel = portablePath(relative(root, path));
  return isAbsolute(rel) || rel === '..' || rel.startsWith('../');
}

async function resolveGitRef(root: string, ref: string, type: 'tree' | 'commit', message: string, signal?: AbortSignal) {
  if (!ref.trim() || ref.startsWith('-')) throw new KaiError('USAGE', message);
  try {
    const hash = (await runGit(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{' + type + '}'], signal)).trim();
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) return hash;
  } catch {
    signal?.throwIfAborted();
  }
  throw new KaiError('USAGE', message);
}

async function gitScope(options: ReviewInput, root: string, pathBase: string, signal?: AbortSignal) {
  let target: string | undefined;
  let scope: string;
  let description: string;
  let revisions: string[];
  if (options.commit !== undefined) {
    target = await resolveGitRef(root, options.commit, 'commit', 'Invalid Git commit.', signal);
    // Read the true first parent, including in shallow clones. A root commit has no parent header.
    const header = (await runGit(root, ['cat-file', 'commit', target], signal)).split('\n\n', 1)[0]!;
    const parent = /^parent ([a-f0-9]+)$/m.exec(header)?.[1] ??
      (await runGit(root, ['hash-object', '-t', 'tree', '--stdin'], signal)).trim();
    revisions = [parent, target];
    scope = '--commit ' + options.commit;
    description = 'commit ' + options.commit;
  } else if (options.range !== undefined) {
    const [from, to] = options.range.split('..');
    const base = await resolveGitRef(root, from!, 'commit', invalidRange, signal);
    target = await resolveGitRef(root, to!, 'commit', invalidRange, signal);
    revisions = [base, target];
    scope = '--range ' + options.range;
    description = 'commits ' + options.range;
  } else if (options.staged) {
    revisions = ['--cached']; // Git uses HEAD, or the empty tree in an unborn repository.
    target = '';
    scope = '--staged';
    description = 'the staged change';
  } else {
    revisions = [await resolveGitRef(root, options.base, 'tree', 'Invalid Git base.', signal)];
    scope = '--base ' + options.base;
    description = 'the working tree against ' + options.base;
  }
  const pathspecs = options.path ?? [];
  // Git applies relative pathspecs from the chosen folder but returns root-relative names.
  const dir = pathspecs.length ? pathBase : root;
  const git = (args: string[]) => gitBytes(dir, args, signal, undefined, root);
  const names = async (args: string[]) => (await git(args)).toString('utf8').split('\0').filter(Boolean);
  const args = [...revisions, '--', ...pathspecs];
  let diff = decodeGitDiff(await git(['diff', '--no-ext-diff', '--no-textconv', '--no-relative', ...args]));
  const changed = options.diffOnly ? [] :
    await names(['diff', '--no-ext-diff', '--no-textconv', '--no-relative', '--name-only', '-z', '--diff-filter=ACMRT', ...args]);
  if (target === undefined) {
    const untracked = await names(['ls-files', '--full-name', '-z', '--others', '--exclude-standard', '--', ...pathspecs]);
    for (const path of untracked) {
      if (!options.diffOnly) changed.push(path);
      const patch = decodeGitDiff(await gitBytes(root,
        ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', '/dev/null', path], signal, 1));
      diff += (diff && !diff.endsWith('\n') ? '\n' : '') + patch;
    }
  }
  if (pathspecs.length) description += ', limited to ' + pathspecs.join(', ');
  return { diff, changed, target, scope, description };
}

function decodeGitDiff(bytes: Buffer) {
  const diff = utf8Text(bytes);
  if (diff === undefined) throw new KaiError('USAGE', "The diff isn't valid UTF-8 text.");
  return diff;
}

function validatePatch(diff: string, suppliedPath?: string) {
  if (!diff.trim()) throw new KaiError('USAGE', 'Nothing to review.');

  let sections = 0;
  let binarySections = 0;
  let binary = false;
  let structuralChange = false;
  let hasChange = false;
  let before = 0;
  let after = 0;
  const from = new Set<string>();
  const to = new Set<string>();
  const finishSection = () => {
    if (binary && !structuralChange) binarySections++;
  };
  for (const line of diff.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
    } else if (line.startsWith('diff --git ')) {
      finishSection();
      sections++;
      binary = false;
      structuralChange = false;
      before = after = 0;
      from.clear();
      to.clear();
    } else if (before || after) {
      if (before && line.startsWith('-')) {
        before--;
        hasChange = true;
      } else if (after && line.startsWith('+')) {
        after--;
        hasChange = true;
      } else if (line.startsWith(' ')) {
        if (before) before--;
        if (after) after--;
      }
    } else if (sections && /^(?:Binary files .+ differ|GIT binary patch)$/.test(line)) {
      binary = true;
    } else if (/^(?:new|deleted) file mode [0-7]{6}$/.test(line)) {
      hasChange = true;
      if (line.startsWith('deleted ')) structuralChange = true;
    } else {
      const metadata = /^(rename|copy) (from|to) .+$/.exec(line);
      if (metadata) (metadata[2] === 'from' ? from : to).add(metadata[1]!);
      if (/^old mode [0-7]{6}$/.test(line)) from.add('mode');
      if (/^new mode [0-7]{6}$/.test(line)) to.add('mode');
      if ([...from].some(kind => to.has(kind))) hasChange = structuralChange = true;
    }
  }
  finishSection();
  if (sections && sections === binarySections) {
    throw new KaiError('USAGE', 'The diff has only binary changes; kai review sends text only.');
  }
  if (suppliedPath !== undefined && !hasChange) {
    throw new KaiError('USAGE', '--diff ' + suppliedPath + " doesn't look like a patch with changes.");
  }
}

export async function assembleReview(
  options: ReviewInput, cwd = process.cwd(), signal?: AbortSignal, warn: (message: string) => void = () => {},
  tty = process.stdin.isTTY === true,
) {
  validateReview(options);
  const pathBase = resolve(cwd, options.repo ?? '.');
  const root = options.repo !== undefined && !(await stat(pathBase).catch(() => undefined))?.isDirectory()
    ? undefined : await gitRoot(await realpath(pathBase), signal);
  if (!root && options.repo !== undefined) throw new KaiError('USAGE', options.repo + " isn't inside a git repository.");
  if (!root && options.diff === undefined) throw new KaiError('USAGE', 'Run review inside a Git work tree or use --diff.');
  const fileRoot = await realpath(root ?? cwd);
  const brief = await reviewBriefs(cwd, briefPaths(options), signal, tty);
  const guide = options.guide === undefined ? undefined : await reviewInput(cwd, options.guide, 'guide', signal, tty);
  const previous = options.previous === undefined ? undefined : await reviewInput(cwd, options.previous, 'previous review', signal);
  const round = previous ? previousRound(options.previous!, previous.text) : 1;
  const supplied = options.diff === undefined ? undefined : await reviewInput(cwd, options.diff, 'diff', signal);
  const { diff, changed, target, scope, description } = supplied
    ? { diff: supplied.text, changed: options.diffOnly ? [] : diffPaths(supplied.text), target: undefined,
      scope: '--diff ' + options.diff, description: 'a supplied patch' }
    : await gitScope(options, fileRoot, await realpath(pathBase), signal);
  validatePatch(diff, options.diff);

  const files: { label: string; repoPath?: string; text: string }[] = [];
  const skipped: string[] = [];
  const inDiff: string[] = [];
  const added = newFilesInDiff(diff);
  const explicit = new Map((options.include ?? []).map(path => [resolve(pathBase, path), path]));
  // Even with --diff-only, inspect new-file candidates to distinguish complete files from partial patches.
  const copies = options.diffOnly ? added.keys() : changed;
  const paths = new Set([...Array.from(copies, path => resolve(fileRoot, path)), ...explicit.keys()]);
  for (const path of paths) {
    signal?.throwIfAborted();
    const include = explicit.get(path);
    // A patch can name local files or symlinks outside the review tree. Never follow them implicitly.
    const repoPath = outside(fileRoot, path) ? undefined : portablePath(relative(fileRoot, path));
    if (include === undefined && repoPath === undefined) continue;
    const label = include === undefined ? repoPath! : portablePath(outside(pathBase, path) ? path : relative(pathBase, path));
    const skip = (reason: string) => {
      if (!options.diffOnly) skipped.push(label + ' (' + reason + ')');
    };
    const unreadable = () => new KaiError('USAGE', 'Could not read --include ' + include + '.');
    let bytes: Buffer;
    if (include === undefined && target !== undefined) {
      // A gitlink can be in the name list without a file blob in the selected tree.
      if (!repoPath) continue;
      try {
        bytes = await gitBytes(fileRoot, ['show', target + ':' + repoPath], signal);
      } catch {
        signal?.throwIfAborted();
        continue;
      }
    } else {
      const info = await (include === undefined ? lstat(path) : stat(path)).catch(error => {
        signal?.throwIfAborted();
        if (include !== undefined) throw unreadable();
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new KaiError('USAGE', 'Could not read review file: ' + label);
        }
      });
      if (include !== undefined && info?.isDirectory()) throw new KaiError('USAGE', '--include ' + include + ' is a directory.');
      if (!info?.isFile()) {
        if (include !== undefined) throw unreadable();
        continue;
      }
      try {
        const source = await realpath(path);
        if (include === undefined && outside(fileRoot, source)) continue;
        bytes = await readFile(source, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        if (include !== undefined) throw unreadable();
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new KaiError('USAGE', 'Could not read review file: ' + label);
      }
    }
    if (binaryFile(path, bytes) || bytes.includes(0)) {
      if (include !== undefined) throw new KaiError('USAGE', '--include ' + include + ' is binary; kai review sends text only.');
      skip('binary');
      continue;
    }
    const text = include === undefined ? utf8Text(bytes) : decodeInput(bytes, include);
    if (text === undefined) {
      skip('not UTF-8');
      continue;
    }
    // Skip only when the diff's added lines are the whole file, so a partial patch never loses content.
    // The decoder drops a leading UTF-8 BOM from the file, but the diff's first added line keeps it.
    const addition = include === undefined && repoPath !== undefined ? added.get(repoPath) : undefined;
    if (repoPath !== undefined && addition && text.replaceAll('\r\n', '\n') ===
        (addition.lines.join('\n') + (addition.endsWithNewline ? '\n' : '')).replace(/^\uFEFF/, '')) {
      inDiff.push(repoPath);
      continue;
    }
    if (options.diffOnly && include === undefined) continue;
    if (include !== undefined && target) {
      const to = options.commit ?? options.range?.split('..')[1];
      warn('--include reads the working tree, not ' + to + ': ' + label);
    }
    files.push({ label, repoPath, text });
  }

  const scopeLine = 'Scope: ' + description + '. Files outside this scope are not part of the change.' +
    (skipped.length ? ' Not included: ' + skipped.join(', ') + '.' : '');
  return { brief, guide, diff, diffSource: supplied?.source, previous, round, files, inDiff, root, fileRoot, target, scope, scopeLine };
}

type ReviewMaterial = Awaited<ReturnType<typeof assembleReview>>;
type ReviewParts = [string, number][];
export function bigReviewWarning(parts: ReviewParts, promptChars: number,
  estimate: { input: number; overhead: number; charsPerToken: number }, table = tuning) {
  const { input, charsPerToken } = estimate;
  if (input < table.bigReviewTokens) return;
  const accounted = parts.reduce((total, [, chars]) => total + chars, 0);
  const entries: ReviewParts = [...parts, ['other prompt text', promptChars - accounted]];
  let cumulativeChars = 0;
  let accountedHundreds = 0;
  const breakdown: string[] = [];
  const thousands = (hundreds: number) => (hundreds / 10).toFixed(1) + 'k';
  // Round the running total to hundreds so the displayed parts add up to the headline.
  for (const [label, chars] of entries) {
    cumulativeChars += chars;
    const next = Math.round(cumulativeChars / charsPerToken / 100);
    const hundreds = next - accountedHundreds;
    if (hundreds !== 0) breakdown.push(label + ' ' + thousands(hundreds));
    accountedHundreds = next;
  }
  const totalHundreds = Math.round(input / 100);
  if (totalHundreds !== accountedHundreds) breakdown.push('site overhead ' + thousands(totalHundreds - accountedHundreds));
  return 'warning: big review: about ' + thousands(totalHundreds) + ' tokens (' + breakdown.join(', ') + ').';
}

export function reviewParts({ brief, guide, diff, previous, files, inDiff }: ReviewMaterial): ReviewParts {
  return [
    ['diff' + (inDiff.length ? ' (with ' + inDiff.length + ' new ' + (inDiff.length === 1 ? 'file' : 'files') + ')' : ''), diff.length],
    [files.length + (files.length === 1 ? ' full file' : ' full files'), files.reduce((sum, file) => sum + file.text.length, 0)],
    [guide ? 'brief and guide' : 'brief', brief.text.length + (guide?.text.length ?? 0)],
    ['previous review', previous?.text.length ?? 0],
  ];
}

export function inlineReview({ brief, guide, diff, previous, files, inDiff, scopeLine, round }: ReviewMaterial, maxFindings = 10) {
  const full = files.map(({ label, text }) => fileBlock(label, text));
  const newFiles = inDiff.length ? 'New files, complete in the diff above and not repeated as full files: ' + inDiff.join(', ') +
    '. Read each from its diff section: line 1 is its first + line.\n\n' : '';
  return instructions(maxFindings) + (round === 1 ? '' : '\n\n' + followUpReview(round)) + '\n\n# BRIEF\n' + brief.text +
    (guide ? '\n\n# REVIEW GUIDE\n' + guide.text : '') + '\n\n# DIFF\n' + diff +
    (previous ? '\n\n# PREVIOUS REVIEW\n' + previous.text : '') +
    '\n\n' + scopeLine + '\n\n# FULL FILES\n' + newFiles + full.join('\n\n');
}

export function reviewSidecar(result: RequestResult, redact: (text: string) => string) {
  const { review, verdict, model, threadId, usage, warnings, error, text } = result;
  return JSON.stringify({ ...review, verdict, model, threadId, usage, error,
    ...(verdict === 'UNKNOWN' ? { text } : {}), ...(warnings.length ? { warnings } : {}) },
  (_key, value: unknown) => typeof value === 'string' ? redact(value) : value, 2) + '\n';
}
