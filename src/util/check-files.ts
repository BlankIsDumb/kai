import { lstat, open, readFile, realpath, stat } from 'node:fs/promises';
import { basename, relative, resolve } from 'node:path';
import { KaiError, readObject } from '../errors.js';
import { looksSecret } from './attachments.js';
import { countTokens } from './check-budget.js';
import { tuning } from './estimate.js';
import { binaryFile, portablePath, readStdin, utf8Text } from './files.js';
import { gitBytes, gitRoot, outside, readInput } from './review.js';

export type CheckInput = { guide?: string; previous?: string; repo?: string; include?: string[]; namedFiles?: boolean };
export type RepoFile = { path: string; size: number; mark?: 'link' | 'binary' };
export type Attached = { path: string; source: string; text: string; repoPath?: string };
type Document = { name: string; text: string; source?: string };
export type Delivered = { path: string; first: number; lines: string[] };
type Folder = { path: string; count: number; bytes: number; files: RepoFile[]; children: Folder[] };

const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const pathOrder = (a: { path: string }, b: { path: string }) => order(a.path, b.path);
export const gitPart = (path: string) => path.split('/').some(part => part.toLowerCase() === '.git');
export const folderLabel = (path: string) => path ? path + '/' : '(root)';
export const kilo = (tokens: number) => (tokens / 1000).toFixed(tokens < 100_000 ? 1 : 0) + 'k';
export const tokenNumber = (tokens: number) => tokens.toLocaleString('en-US');
export const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

async function inspectPath(root: string, path: string) {
  let current = root;
  const parts = path.split('/');
  for (const [i, part] of parts.entries()) {
    current = resolve(current, part);
    const info = await lstat(current).catch(() => undefined);
    if (!info) return;
    // Stop at the link itself. Looking below it would examine a different tree.
    if (info.isSymbolicLink()) return { link: true as const };
    if (i === parts.length - 1) return info.isFile() ? { link: false as const, size: info.size } : undefined;
    if (!info.isDirectory()) return;
  }
}

export function indexFiles(files: readonly RepoFile[]) {
  const ordered = [...files].sort(pathOrder);
  const folders = new Map<string, Folder>();
  const folder = (path: string) => {
    let entry = folders.get(path);
    if (!entry) {
      entry = { path, count: 0, bytes: 0, files: [], children: [] };
      folders.set(path, entry);
    }
    return entry;
  };
  const root = folder('');
  for (const file of ordered) {
    let entry = root;
    for (const slash of [...file.path.matchAll(/\//g)]) {
      entry.count++;
      if (!file.mark) entry.bytes += file.size;
      const path = file.path.slice(0, slash.index);
      if (!folders.has(path)) entry.children.push(folder(path));
      entry = folder(path);
    }
    entry.count++;
    if (!file.mark) entry.bytes += file.size;
    entry.files.push(file);
  }
  for (const entry of folders.values()) entry.children.sort(pathOrder);
  return { ordered, files: new Map(ordered.map(file => [file.path, file])), folders };
}
export type FileIndex = ReturnType<typeof indexFiles>;

export function* checkGitPaths(bytes: Buffer) {
  // A leading BOM can be a literal part of a Git filename.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const seen = new Set<string>();
  for (let start = 0, end: number; (end = bytes.indexOf(0, start)) !== -1; start = end + 1) {
    let path: string;
    try { path = decoder.decode(bytes.subarray(start, end)); } catch { continue; }
    if (!path || seen.has(path) || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(path) || gitPart(path) || looksSecret(path)) continue;
    seen.add(path);
    yield path;
  }
}

export async function checkFileSet(root: string, signal?: AbortSignal) {
  const bytes = await gitBytes(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal);
  const files: RepoFile[] = [];
  for (const path of checkGitPaths(bytes)) {
    signal?.throwIfAborted();
    const info = await inspectPath(root, path);
    if (!info) continue;
    files.push(info.link ? { path, size: 0, mark: 'link' } :
      { path, size: info.size, ...(binaryFile(path) ? { mark: 'binary' } : {}) });
  }
  return indexFiles(files);
}

export async function readRepoFile(root: string, file: RepoFile, limit?: number, signal?: AbortSignal): Promise<
  { text: string; source: string; bytes: number } | { reason: string; bytes: number }
> {
  let bytes = 0;
  const refuse = (reason: string) => ({ reason, bytes });
  if (file.mark) return refuse(file.mark === 'link' ? 'a link' : 'binary');
  try {
    signal?.throwIfAborted();
    const info = await inspectPath(root, file.path);
    if (!info) return refuse('not found');
    if (info.link) return refuse('a link');
    const source = await realpath(resolve(root, file.path));
    if (outside(root, source)) return refuse('outside the repo');
    // Windows can resolve an absent snapshot name as a different file's 8.3 alias.
    const canonicalPath = portablePath(relative(root, source));
    if (canonicalPath.normalize('NFC').toLowerCase() !== file.path.normalize('NFC').toLowerCase() ||
        gitPart(canonicalPath) || looksSecret(canonicalPath)) return refuse('a link');
    let content: Buffer;
    if (limit === undefined) {
      content = await readFile(source, { signal });
      bytes = content.length;
    } else {
      // Count actual bytes even for a refused read. Bounded chunks avoid allocating
      // the whole limit for small files and cover growth since the snapshot.
      const handle = await open(source, 'r');
      try {
        const chunks: Buffer[] = [];
        while (bytes <= limit) {
          signal?.throwIfAborted();
          const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - bytes));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          bytes += bytesRead;
          if (bytes > limit) return refuse('too large');
          chunks.push(buffer.subarray(0, bytesRead));
        }
        content = Buffer.concat(chunks, bytes);
      } finally {
        await handle.close();
      }
    }
    if (content.includes(0) || binaryFile(file.path, content)) return refuse('binary');
    const text = utf8Text(content);
    return text === undefined ? refuse('not UTF-8 text') : { text, source, bytes };
  } catch {
    signal?.throwIfAborted();
    return refuse('not found');
  }
}

export const fileSize = (file: RepoFile, ratio: number) => file.mark ? '(' + file.mark + ')' : kilo(file.size / ratio);
export const folderRow = (folder: Folder, ratio: number) =>
  folderLabel(folder.path) + ' ' + folder.count + ' files ' + kilo(folder.bytes / ratio);

export function repositoryMap(index: FileIndex, ratio: number, limit: number): {
  level: 'files' | 'folders' | 'top'; text: string;
} {
  const folders = [...index.folders.values()].sort(pathOrder);
  const files = ['Level: files. Sizes are approximate tokens.', ...folders.filter(folder => folder.files.length).flatMap(folder =>
    [folderLabel(folder.path), ...folder.files.map(file => '  ' + file.path.slice(folder.path.length + (folder.path ? 1 : 0)) +
      ' ' + fileSize(file, ratio))])].join('\n');
  if (countTokens(files.length, ratio) <= limit) return { level: 'files', text: files };
  const rows = folders.map(folder => ({ depth: folder.path ? folder.path.split('/').length : 0, text: folderRow(folder, ratio) }));
  const summary = ['Level: folders. Files are not listed; use a "list" request to see a folder. Sizes are approximate tokens.',
    ...rows.map(row => row.text)].join('\n');
  if (countTokens(summary.length, ratio) <= limit) return { level: 'folders', text: summary };
  const header = (depth: number) => 'Level: top (folders to depth ' + depth +
    '). Use a "list" request to see a folder. Sizes are approximate tokens.';
  const lengths: number[] = [];
  for (const row of rows) lengths[row.depth] = (lengths[row.depth] ?? 0) + row.text.length + 1;
  let depth = 1;
  let chars = (lengths[0] ?? 0) + (lengths[1] ?? 0);
  for (let next = 2; next < lengths.length; next++) {
    chars += lengths[next] ?? 0;
    if (countTokens(header(next).length + chars, ratio) > limit) break;
    depth = next;
  }
  return { level: 'top', text: [header(depth), ...rows.filter(row => row.depth <= depth).map(row => row.text)].join('\n') };
}

export function findMentions(texts: string[], index: FileIndex) {
  const mentions = new Set(texts.flatMap(text => (text.replaceAll('\\', '/').match(/[A-Za-z0-9_.\/-]+/g) ?? [])
    .filter(token => /\.[A-Za-z0-9]/.test(token)).map(token => token.replace(/^(?:\.\/)+|\.+$/g, ''))));
  const paths = new Set<string>();
  const ambiguous = new Map<string, string[]>();
  // Index only suffixes that the documents actually mention.
  const suffixes = new Map<string, string[]>();
  for (const { path } of index.ordered) {
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      const suffix = path.slice(slash + 1);
      if (!mentions.has(suffix)) continue;
      const candidates = suffixes.get(suffix);
      if (candidates) candidates.push(path);
      else suffixes.set(suffix, [path]);
    }
  }
  for (const mention of mentions) {
    let match = index.files.get(mention);
    for (let slash = mention.indexOf('/'); !match && slash !== -1; slash = mention.indexOf('/', slash + 1)) {
      match = index.files.get(mention.slice(slash + 1));
    }
    if (match) paths.add(match.path);
    else {
      const candidates = suffixes.get(mention);
      if (candidates?.length === 1) paths.add(candidates[0]!);
      else if (candidates) ambiguous.set(mention, candidates);
    }
  }
  return { paths, ambiguous };
}

export function previousCheckRound(path: string, text: string) {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch {
    if (/\.json$/i.test(path)) throw new KaiError('USAGE', '--previous ' + path + " isn't valid JSON.");
    return 2;
  }
  const object = readObject(value);
  if (!object) {
    if (/\.json$/i.test(path)) throw new KaiError('USAGE', '--previous ' + path + " isn't a JSON object.");
    return 2;
  }
  const stored = readObject(object.check) ?? object;
  if (!Array.isArray(stored.findings)) throw new KaiError('USAGE', '--previous ' + path + ' has no check findings.');
  return positiveInteger(stored.round) && positiveInteger(stored.round + 1) ? stored.round + 1 : 2;
}

async function checkInput(cwd: string, path: string, label: 'document' | 'guide' | 'previous check',
  signal: AbortSignal, tty: boolean) {
  const stdin = path === '-' && label !== 'previous check';
  if (stdin && tty) throw new KaiError('USAGE', 'Pipe the ' + label + ' into kai check ' + (label === 'guide' ? '--guide ' : '') + '-.');
  const absolute = resolve(cwd, path);
  const bytes = stdin ? await readStdin(signal) : await readInput(absolute, label);
  const text = utf8Text(bytes);
  if (text === undefined) throw new KaiError('USAGE', (stdin ? 'stdin' : path) + " isn't valid UTF-8 text; kai check sends text only.");
  if (!text.trim()) throw new KaiError('USAGE', label === 'previous check' ? '--previous ' + path + ' is empty.' : 'The ' + label + ' is empty.');
  return { text, source: stdin ? undefined : await realpath(absolute) };
}

export async function prepareCheck(documents: string[], options: CheckInput, cwd: string, signal: AbortSignal, tty: boolean,
  t = tuning) {
  if (!documents.length) throw new KaiError('USAGE', 'At least one document is required.');
  if ([...documents, options.guide].filter(path => path === '-').length > 1) {
    throw new KaiError('USAGE', 'Only one document or --guide can read stdin.');
  }
  const docs: Document[] = [];
  const names = new Set<string>();
  for (const path of documents) {
    const doc = await checkInput(cwd, path, 'document', signal, tty);
    const base = path === '-' ? 'stdin' : basename(path);
    let name = base;
    for (let n = 2; names.has(name); n++) name = base + ' (' + n + ')';
    names.add(name);
    docs.push({ name, ...doc });
  }
  const guide = options.guide === undefined ? undefined : await checkInput(cwd, options.guide, 'guide', signal, tty);
  const previous = options.previous === undefined ? undefined : await checkInput(cwd, options.previous, 'previous check', signal, tty);
  const round = previous ? previousCheckRound(options.previous!, previous.text) : 1;
  const base = resolve(cwd, options.repo ?? '.');
  const baseDir = await stat(base).catch(() => undefined);
  const found = baseDir?.isDirectory() ? await gitRoot(await realpath(base), signal) : undefined;
  if (!found) throw new KaiError('USAGE', options.repo === undefined ? 'Run check inside a Git work tree.' :
    options.repo + " isn't inside a git repository.");
  const root = await realpath(found);
  const includes: Attached[] = [];
  const included = new Set<string>();
  for (const [absolute, path] of new Map((options.include ?? []).map(path => [resolve(base, path), path]))) {
    let source: string;
    let bytes: Buffer;
    try {
      const info = await stat(absolute);
      if (info.isDirectory()) throw new KaiError('USAGE', '--include ' + path + ' is a directory.');
      if (!info.isFile()) throw new Error();
      source = await realpath(absolute);
      bytes = await readFile(source, { signal });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof KaiError) throw error;
      throw new KaiError('USAGE', 'Could not read --include ' + path + '.');
    }
    if (bytes.includes(0) || binaryFile(absolute, bytes)) {
      throw new KaiError('USAGE', '--include ' + path + ' is binary; kai check sends text only.');
    }
    const text = utf8Text(bytes);
    if (text === undefined) throw new KaiError('USAGE', path + " isn't valid UTF-8 text; kai check sends text only.");
    const repoPath = outside(root, source) ? undefined : portablePath(relative(root, source));
    if (!included.has(source)) includes.push({ path: repoPath ?? portablePath(source), repoPath, source, text });
    included.add(source);
  }
  const index = await checkFileSet(root, signal);
  if (process.platform === 'win32') {
    // Explicit includes use physical identity. A case-only rename can leave Git
    // spelling the tracked path differently from the canonical working-tree path.
    for (const include of includes) {
      if (include.repoPath === undefined || index.files.has(include.repoPath)) continue;
      const matching = index.ordered.filter(file => file.path.toLowerCase() === include.repoPath!.toLowerCase());
      if (matching.length !== 1) continue;
      const label = matching[0]!.path;
      if (await realpath(resolve(root, label)).catch(() => undefined) === include.source) {
        include.path = include.repoPath = label;
      }
    }
  }
  const { paths, ambiguous } = findMentions(options.namedFiles === false ? [] :
    [...docs.map(doc => doc.text), ...(guide ? [guide.text] : [])], index);
  const named = new Map<RepoFile, Attached | null>();
  const excluded = new Set([...included, ...docs.map(doc => doc.source)]);
  for (const path of paths) {
    const file = index.files.get(path)!;
    const read = await readRepoFile(root, file, t.check.namedFileTokens * t.maxLearnedRatio * 4, signal);
    if ('reason' in read) {
      if (read.reason === 'too large' && !excluded.has(resolve(root, path))) named.set(file, null);
    } else if (!excluded.has(read.source)) {
      named.set(file, { path, repoPath: path, source: read.source, text: read.text });
    }
  }
  return { root, index, docs, guide, previous, round, includes, named, ambiguous };
}

export type CheckMaterial = Awaited<ReturnType<typeof prepareCheck>>;

export function fileLines(text: string) {
  if (!text) return [];
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines;
}
