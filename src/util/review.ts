import { spawn } from 'node:child_process';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { KaiError } from '../errors.js';
import { binaryFile, fileBlock, portablePath } from './files.js';

export function runGit(cwd: string, args: string[], signal?: AbortSignal, extraExit?: number) {
  return new Promise<string>((accept, reject) => {
    const process = spawn('git', ['--no-optional-locks', '-C', cwd, '-c', 'safe.directory=' + portablePath(cwd), ...args], {
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], signal,
    });
    const chunks: Buffer[] = [];
    process.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    process.once('error', reject);
    process.once('close', code => {
      if (code === 0 || code === extraExit) accept(Buffer.concat(chunks).toString('utf8'));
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

export const verdicts = ['PASS', 'PASS WITH ISSUES', 'FAIL', 'UNKNOWN'] as const;
export type Verdict = typeof verdicts[number];

export function verdict(text: string): Verdict {
  const match = /^\**\s*VERDICT:?\**\s*:?\s*(PASS WITH ISSUES|PASS|FAIL)/im.exec(text);
  return (match?.[1]?.toUpperCase() as Verdict | undefined) ?? 'UNKNOWN';
}

const instructions = `You are a strict code reviewer validating a change against its brief. You cannot run code. You are given
the BRIEF, the DIFF, and the FULL CURRENT CONTENT of the changed files (use the full files to check context
before claiming a bug: a symbol defined outside the diff hunk is not missing).

Check, item by item, whether the change implements every requirement in the brief, and look for real bugs
(logic, timing/threading, null handling, missed cases, settings not wired up, resource leaks).

Output format (Markdown):
VERDICT: PASS | PASS WITH ISSUES | FAIL
## REQUIREMENTS
one line per brief requirement: met / partial / missing, with file:line evidence
## BUGS
numbered; severity high/med/low; file:line; a concrete failure scenario
## NITS
short list
Be specific. Do not pad. If you are unsure whether something is a bug, say what to check instead of asserting.`;

type ReviewInput = { brief: string; base: string; diff?: string; include?: string[]; diffOnly?: boolean };

function outside(root: string, path: string) {
  const rel = portablePath(relative(root, path));
  return isAbsolute(relative(root, path)) || rel === '..' || rel.startsWith('../');
}

export async function assembleReview(options: ReviewInput & { inline?: boolean }, cwd = process.cwd(), signal?: AbortSignal) {
  const briefPath = resolve(cwd, options.brief);
  const brief = await readInput(briefPath, 'brief');
  const briefSource = options.inline ? briefPath : await realpath(briefPath);
  const root = await gitRoot(cwd, signal);
  if (!root && !options.diff) throw new KaiError('USAGE', 'Run review inside a Git work tree or use --diff.');
  const fileRoot = await realpath(root ?? cwd);
  let diff: string;
  let changed: string[] = [];

  if (options.diff) {
    diff = (await readInput(resolve(cwd, options.diff), 'diff')).toString('utf8');
    if (!options.diffOnly) changed = diffPaths(diff);
  } else {
    if (!options.base.trim() || options.base.startsWith('-')) throw new KaiError('USAGE', 'Invalid Git base.');
    const base = (await runGit(fileRoot, ['rev-parse', '--verify', '--end-of-options', options.base + '^{tree}'], signal)).trim();
    if (!/^[a-f0-9]{40,64}$/.test(base)) throw new KaiError('USAGE', 'Invalid Git base.');
    diff = await runGit(fileRoot, ['diff', '--no-ext-diff', '--no-textconv', base, '--'], signal);
    if (!options.diffOnly) {
      changed = (await runGit(fileRoot, ['diff', '--name-only', '-z', '--diff-filter=ACMRT', base, '--'], signal))
        .split('\0').filter(Boolean);
    }
    const untracked = (await runGit(fileRoot, ['ls-files', '-z', '--others', '--exclude-standard'], signal))
      .split('\0').filter(Boolean);
    for (const path of untracked) {
      changed.push(path);
      const patch = await runGit(fileRoot,
        ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', '/dev/null', path], signal, 1);
      diff += (diff && !diff.endsWith('\n') ? '\n' : '') + patch;
    }
  }

  const files: { label: string; source: string; bytes: Buffer }[] = [];
  if (!options.diffOnly) {
    const explicit = new Set((options.include ?? []).map(path => resolve(cwd, path)));
    const paths = new Set([...changed.map(path => resolve(fileRoot, path)), ...explicit]);
    for (const path of paths) {
      const included = explicit.has(path);
      // A patch can name local files or symlinks outside the review tree. Never inline those.
      if (!included && outside(fileRoot, path)) continue;
      if (binaryFile(path)) continue;
      const label = portablePath(options.inline && included
        ? (outside(cwd, path) ? path : relative(cwd, path))
        : (outside(fileRoot, path) ? basename(path) : relative(fileRoot, path)));
      let bytes: Buffer;
      let source: string;
      try {
        if (!(await (included ? stat(path) : lstat(path))).isFile()) continue;
        source = await realpath(path);
        if (!included && outside(fileRoot, source)) continue;
        bytes = await readFile(source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !included) continue;
        throw new KaiError('USAGE', 'Could not read review file: ' + label);
      }
      if (binaryFile(path, bytes)) continue;
      files.push({ label, source, bytes });
    }
  }

  return { brief, briefSource, diff, files };
}

export function inlineReview({ brief, diff, files }: Awaited<ReturnType<typeof assembleReview>>) {
  const full = files.map(({ label, bytes }) => fileBlock(label, bytes.toString('utf8')));
  return instructions + '\n\n# BRIEF\n' + brief.toString('utf8') + '\n\n# DIFF\n' + diff + '\n\n# FULL FILES\n' + full.join('\n\n');
}

export function workspaceReview(paths: string[]) {
  return [instructions, '', 'The review material is in your workspace:',
    '- brief.md: the requirements (read it first)', '- changes.diff.txt: the patch under review',
    ...paths.map(path => '- ' + path + ': full file'),
    'These files are attached to this message, so their contents are already in your context; they are also saved in your workspace. Do not call read_file for them. Do not edit any file.',
  ].join('\n');
}
