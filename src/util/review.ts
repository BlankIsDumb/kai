import { spawn } from 'node:child_process';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { allowsBinaryUpload } from '../api/files.js';
import { KaiError, readObject } from '../errors.js';
import { binaryFile, fileBlock, portablePath, readStdin } from './files.js';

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

async function readInput(path: string, label: string) {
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

// New files whose diff section holds their whole text, mapped to the number of added lines. A new text file's section is
// one pure-addition hunk, so a full copy would repeat it.
export function newFilesInDiff(diff: string) {
  const files = new Map<string, number>();
  let path: string | undefined;
  let isNew = false;
  let pure = true;
  let hunks = false;
  let added = 0;
  let before = 0;
  let after = 0;
  const finish = () => {
    if (path && isNew && pure && hunks) files.set(path, added);
  };
  for (const line of diff.split(/\r?\n/)) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
      hunks = true;
      if (before) pure = false;
    } else if (before || after) {
      if (line.startsWith('+')) {
        after--;
        added++;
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
      hunks = false;
      added = 0;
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

// Git counts lines by \n. A final line without one still counts.
function lineCount(bytes: Buffer) {
  if (!bytes.byteLength) return 0;
  let count = 0;
  for (const byte of bytes) if (byte === 0x0a) count++;
  return bytes[bytes.byteLength - 1] === 0x0a ? count : count + 1;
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
type PreviousFinding = { ref: string; status: 'fixed' | 'not fixed' | 'partial'; note: string };
export type RequestedFile = { path: string; sent: boolean; reason: string | null };
export type ReviewDetails = {
  json: 'ok' | 'missing' | 'invalid'; round: number;
  requirements: Requirement[] | null; unrequested: string[] | null; findings: Finding[] | null;
  previous: PreviousFinding[] | null; nits: string[] | null; requestedFiles: RequestedFile[];
};

export function emptyReview(round = 1): ReviewDetails {
  return { json: 'missing', round, requirements: null, unrequested: null, findings: null, previous: null,
    nits: null, requestedFiles: [] };
}

function lastJsonFence(text: string) {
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

function previousFinding(value: unknown): PreviousFinding | undefined {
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

export const bigReviewTokens = 150_000;
export const bigReviewNeedFiles = 'Give the complete review now. List any missing repository paths in needFiles. If kai sends them, give an updated review.';

function instructions(maxFindings: number, big: boolean) {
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
${big ? bigReviewNeedFiles : 'If you need files that are not attached, do not write the review yet: reply with only {"needFiles": ["<repository path>", ...]} in the json block, and you will receive them.'}`;
}

export function followUpReview(round: number, hasPrevious: boolean) {
  const previousFile = hasPrevious ? ' and from the attached previous-review file' : '';
  return `This is round ${round} of the same review. Since the previous round, the author changed the code to address the
findings. The current diff and the current full files are attached again.
First, check every finding from the previous round${previousFile}: for each one, add {"ref": "<its number or
short summary>", "status": "fixed" | "not fixed" | "partial", "note": "<short>"} to the json "previous" list.
Then review the current change as usual, reporting only new or still-open issues in "findings".`;
}

export type ReviewInput = {
  brief: string | string[]; base: string; baseExplicit?: boolean; diff?: string; include?: string[]; diffOnly?: boolean;
  repo?: string; guide?: string; commit?: string; range?: string; staged?: boolean; path?: string[];
  previous?: string; fresh?: boolean; thread?: string; inline?: boolean;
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
  if (options.fresh && options.thread !== undefined) throw new KaiError('USAGE', 'Choose either --fresh or --thread.');
  if (options.range !== undefined) {
    const refs = options.range.split('..');
    if (refs.length !== 2 || !refs.every(Boolean) || options.range.includes('...')) {
      throw new KaiError('USAGE', invalidRange);
    }
  }
}

type Material = { bytes: Buffer; source?: string };

const briefPaths = (options: ReviewInput) => typeof options.brief === 'string' ? [options.brief] : options.brief;

// Several briefs become one brief.md. Later briefs (for example a fix brief) amend the earlier ones. The first brief's
// path stays the review's identity, so follow-up rounds with a new fix brief continue the same review.
async function reviewBriefs(cwd: string, paths: string[], signal?: AbortSignal, tty?: boolean) {
  const parts = [];
  for (const path of paths) parts.push(await reviewInput(cwd, path, 'brief', signal, tty));
  const [first] = parts;
  if (parts.length === 1) return { ...first!, sources: first!.source ? [first!.source] : [] };
  const text = parts.map(({ bytes }, index) => index === 0 ? bytes.toString('utf8') :
    '\n\n---\n\n# Brief ' + (index + 1) + ' of ' + parts.length + ': ' +
    (paths[index] === '-' ? 'stdin' : basename(paths[index]!)) + ' (it amends the briefs above)\n\n' + bytes.toString('utf8'));
  return {
    bytes: Buffer.from(text.join(''), 'utf8'), source: first!.source,
    sources: parts.flatMap(({ source }) => source ? [source] : []),
  };
}

async function reviewInput(
  cwd: string, path: string, label: 'brief' | 'guide' | 'diff' | 'previous review', signal?: AbortSignal, tty?: boolean,
): Promise<Material> {
  if (path === '-' && (label === 'brief' || label === 'guide')) {
    if (tty) throw new KaiError('USAGE', 'Pipe the ' + label + ' into kai review --' + label + ' -.');
    const bytes = await readStdin(signal);
    if (!bytes.toString('utf8').trim()) throw new KaiError('USAGE', 'The ' + label + ' from stdin is empty.');
    return { bytes };
  }
  const absolute = resolve(cwd, path);
  const bytes = await readInput(absolute, label);
  return { bytes, source: await realpath(absolute) };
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
  const git = async (args: string[]) => (await gitBytes(dir, args, signal, undefined, root)).toString('utf8');
  const args = [...revisions, '--', ...pathspecs];
  let diff = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-relative', ...args]);
  const changed = options.diffOnly ? [] :
    (await git(['diff', '--no-ext-diff', '--no-textconv', '--no-relative', '--name-only', '-z', '--diff-filter=ACMRT', ...args]))
      .split('\0').filter(Boolean);
  if (target === undefined) {
    const untracked = (await git(['ls-files', '--full-name', '-z', '--others', '--exclude-standard', '--', ...pathspecs]))
      .split('\0').filter(Boolean);
    for (const path of untracked) {
      changed.push(path);
      const patch = await runGit(root,
        ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', '/dev/null', path], signal, 1);
      diff += (diff && !diff.endsWith('\n') ? '\n' : '') + patch;
    }
  }
  if (pathspecs.length) description += ', limited to ' + pathspecs.join(', ');
  return { diff, changed, target, scope, description };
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
  const previous = options.previous === undefined ? undefined : {
    ...await reviewInput(cwd, options.previous, 'previous review', signal),
    name: /\.json$/i.test(options.previous) ? 'previous-review.json' : 'previous-review.md',
  };
  const supplied = options.diff === undefined ? undefined : await reviewInput(cwd, options.diff, 'diff', signal);
  const { diff, changed, target, scope, description } = supplied
    ? suppliedPatch(supplied, options.diff!, !!options.diffOnly)
    : await gitScope(options, fileRoot, await realpath(pathBase), signal);

  const files: { label: string; source?: string; repoPath?: string; bytes: Buffer }[] = [];
  // New files already complete in the diff. They aren't sent a second time as full files.
  const inDiff: string[] = [];
  if (!options.diffOnly) {
    const added = newFilesInDiff(diff);
    const explicit = new Set((options.include ?? []).map(path => resolve(pathBase, path)));
    const paths = new Set([...changed.map(path => resolve(fileRoot, path)), ...explicit]);
    for (const path of paths) {
      const included = explicit.has(path);
      // A patch can name local files or symlinks outside the review tree. Never inline those.
      const repoPath = outside(fileRoot, path) ? undefined : portablePath(relative(fileRoot, path));
      const allowBinary = included && !options.inline && allowsBinaryUpload(path);
      if ((!included && repoPath === undefined) || (!allowBinary && binaryFile(path))) continue;
      const label = portablePath(options.inline && included
        ? (outside(pathBase, path) ? path : relative(pathBase, path))
        : (repoPath ?? basename(path)));
      let bytes: Buffer;
      let source: string | undefined;
      if (!included && target !== undefined) {
        // A gitlink can be in the name list without a file blob in the selected tree.
        if (!repoPath) continue;
        try {
          bytes = await gitBytes(fileRoot, ['show', target + ':' + repoPath], signal);
        } catch {
          signal?.throwIfAborted();
          continue;
        }
      } else {
        if (included && target) {
          const to = options.commit ?? options.range?.split('..')[1];
          warn('--include reads the working tree, not ' + to + ': ' + label);
        }
        try {
          if (!(await (included ? stat(path) : lstat(path))).isFile()) continue;
          source = await realpath(path);
          if (!included && outside(fileRoot, source)) continue;
          bytes = await readFile(source, { signal });
        } catch (error) {
          signal?.throwIfAborted();
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !included) continue;
          throw new KaiError('USAGE', 'Could not read review file: ' + label);
        }
      }
      if (!allowBinary && binaryFile(path, bytes)) continue;
      // Skip only when the diff's added lines are the whole file, so a partial patch never loses content.
      if (!included && repoPath !== undefined && added.get(repoPath) === lineCount(bytes)) {
        inDiff.push(repoPath);
        continue;
      }
      files.push({ label, source, repoPath, bytes });
    }
  }

  const scopeLine = 'Scope: ' + description + '. Files outside this scope are not part of the change.';
  return { brief, guide, diff, diffSource: supplied?.source, previous, files, inDiff, root, fileRoot, target, scope, scopeLine };
}

function suppliedPatch(material: Material, path: string, diffOnly: boolean) {
  const diff = material.bytes.toString('utf8');
  return { diff, changed: diffOnly ? [] : diffPaths(diff), target: undefined, scope: '--diff ' + path,
    description: 'a supplied patch' };
}

type ReviewMaterial = Awaited<ReturnType<typeof assembleReview>>;

export function reviewChars({ brief, guide, diff, previous, files }: ReviewMaterial) {
  return brief.bytes.toString('utf8').length + (guide?.bytes.toString('utf8').length ?? 0) + diff.length +
    (previous?.bytes.toString('utf8').length ?? 0) + files.reduce((total, file) => total + file.bytes.toString('utf8').length, 0);
}

type ReviewParts = [string, number][];
const roundedTokens = (tokens: number) => tokens < 100 ? '<0.1k' : Number((tokens / 1000).toFixed(1)) + 'k';

export function reviewSizeBreakdown(parts: ReviewParts, priorTokens: number) {
  return [
    ...parts.filter(([, size]) => size > 0).map(([label, size]) => label + ' ' + roundedTokens(Math.ceil(size / 4))),
    ...(priorTokens ? ['chat so far ' + roundedTokens(priorTokens)] : []), 'fixed overhead 8k',
  ].join(', ');
}

export function bigReviewWarning(tokens: number, parts: ReviewParts, priorTokens: number) {
  return 'warning: big review: about ' + roundedTokens(tokens) + ' tokens (' + reviewSizeBreakdown(parts, priorTokens) + ').';
}

export class ReviewSizeError extends KaiError {
  constructor(message: string) { super('USAGE', message); }
}

// The same labelled character counts explain both an explicit cap refusal and the large-review warning.
export function guardReviewSize(chars: number, maxTokens?: number, priorTokens = 0, parts?: ReviewParts) {
  const estimate = Math.ceil(chars / 4) + 8000 + priorTokens;
  if (maxTokens !== undefined && estimate > maxTokens) {
    const thousands = (tokens: number) => Number((tokens / 1000).toFixed(3)) + 'k';
    const breakdown = parts ? ': ' + reviewSizeBreakdown(parts, priorTokens) : '';
    throw new ReviewSizeError('This review would send about ' + thousands(estimate) + ' tokens (limit ' +
      thousands(maxTokens) + ')' + breakdown + '. Raise or drop --max-tokens to send it.');
  }
  return estimate;
}

// The labelled sizes of the first review message, for guardReviewSize.
export function reviewParts(
  { brief, guide, diff, previous, files, inDiff }: ReviewMaterial,
  workspace?: { files: { chars: number }[]; fixedCount: number },
): ReviewParts {
  const text = (bytes?: Buffer) => bytes?.toString('utf8').length ?? 0;
  // Prepared workspace attachments have already excluded oversized files and counted supported binaries.
  // Files staged into earlier messages remain part of the reviewer's context.
  const fullFiles = workspace?.files.slice(workspace.fixedCount) ?? files.map(file => ({ chars: text(file.bytes) }));
  const diffIndex = guide ? 2 : 1;
  return [
    ['diff' + (inDiff.length ? ' (with ' + inDiff.length + ' new ' + (inDiff.length === 1 ? 'file' : 'files') + ')' : ''),
      workspace?.files[diffIndex]?.chars ?? diff.length],
    [fullFiles.length + (fullFiles.length === 1 ? ' full file' : ' full files'), fullFiles.reduce((sum, file) => sum + file.chars, 0)],
    [guide ? 'brief and guide' : 'brief', workspace ? workspace.files.slice(0, diffIndex).reduce((sum, file) => sum + file.chars, 0)
      : text(brief.bytes) + text(guide?.bytes)],
    ['previous review', previous ? workspace?.files[diffIndex + 1]?.chars ?? text(previous.bytes) : 0],
  ];
}

const newFilesLine = (inDiff: string[], where: string) => 'New files, complete in ' + where +
  ' and not repeated as full files: ' + inDiff.join(', ') + '. Read each from its diff section: line 1 is its first + line.';

function reviewInstructions(maxFindings: number, round: number, hasPrevious: boolean, big: boolean) {
  return instructions(maxFindings, big) + (round === 1 ? '' : '\n\n' + followUpReview(round, hasPrevious));
}

export function inlineReview(
  { brief, guide, diff, previous, files, inDiff = [], scopeLine }: Omit<ReviewMaterial, 'inDiff'> & { inDiff?: string[] },
  maxFindings = 10, round = 1, big = false,
) {
  const full = files.map(({ label, bytes }) => fileBlock(label, bytes.toString('utf8')));
  return reviewInstructions(maxFindings, round, !!previous, big) + '\n\n# BRIEF\n' + brief.bytes.toString('utf8') +
    (guide ? '\n\n# REVIEW GUIDE\n' + guide.bytes.toString('utf8') : '') + '\n\n# DIFF\n' + diff +
    (previous ? '\n\n# PREVIOUS REVIEW\n' + previous.bytes.toString('utf8') : '') +
    '\n\n' + scopeLine + '\n\n# FULL FILES\n' + (inDiff.length ? newFilesLine(inDiff, 'the diff above') + '\n\n' : '') +
    full.join('\n\n');
}

export function workspaceReview(
  paths: string[], scopeLine: string, maxFindings: number, round: number, guide: boolean, previous?: string, stagedCount = 0,
  inDiff: string[] = [], big = false,
) {
  return [reviewInstructions(maxFindings, round, !!previous, big), '', 'The review material is in your workspace:',
    '- brief.md: the requirements (read it first)', ...(guide ? ['- review-guide.md: the reviewer guide'] : []),
    '- changes.diff.txt: the patch under review', ...(previous ? ['- ' + previous + ': the previous review'] : []),
    scopeLine,
    ...paths.map((path, i) => '- ' + path + ': full file' + (i < stagedCount ? ' (attached to an earlier message)' : '')),
    ...(inDiff.length ? [newFilesLine(inDiff, 'changes.diff.txt')] : []),
    'These files are attached to this message' + (stagedCount ? ' or to an earlier message in this chat' : '') +
      ', so their contents are already in your context; they are also saved in your workspace. Do not call read_file for them. Do not edit any file.',
  ].join('\n');
}
