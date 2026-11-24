import { lstat, readdir } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import type { ToolCall } from '../api/sse.js';
import type { Message, Threads, WorkspaceFile } from '../api/threads.js';
import { KaiError, readObject } from '../errors.js';
import { isMissing } from '../paths.js';
import { relativeTime } from '../render/history.js';
import { checkPullPath, pullPath, writePulledFile } from './files.js';

type Version = Pick<WorkspaceFile, 'path' | 'versionId'>;
type WrittenFile = Version & { size?: number };
type Saved = { path: string; savedAs: string; bytes: number };

export const emptyWorkspace = "This chat's workspace is empty.";
export const emptyAnswer = "The last answer didn't write any files. Use /files to see the workspace.";

export function formatSize(bytes: number) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return bytes >= 1024 ? (bytes / 1024).toFixed(1) + ' KB' : bytes + ' B';
}

export function writtenFiles(calls: Pick<ToolCall, 'name' | 'output'>[]): WrittenFile[] {
  const latest = new Map<string, WrittenFile>();
  for (const call of calls) {
    if (call.name !== 'write_file' && call.name !== 'edit_file') continue;
    const output = readObject(call.output);
    if (typeof output?.path !== 'string' || !output.path || typeof output.versionId !== 'string' || !output.versionId) continue;
    const { path, versionId } = output;
    const size = typeof output.size === 'number' && Number.isFinite(output.size) && output.size >= 0 ? output.size : undefined;
    latest.delete(path);
    latest.set(path, { path, versionId, size });
  }
  return [...latest.values()];
}

export function lastWrittenFiles(messages: Message[]) {
  let last: Message | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') {
      last = messages[i];
      break;
    }
  }
  return writtenFiles((last?.parts ?? []).map(part => ({ name: part.type.startsWith('tool-') ? part.type.slice(5) : '',
    output: part.state === undefined || part.state === 'output-available' ? part.output : undefined })));
}

export function writtenLine(files: WrittenFile[]) {
  const names = files.slice(0, 5).map(({ path, size }) => path + (size === undefined ? '' : ' (' + formatSize(size) + ')'));
  return '· wrote ' + names.join(', ') + (files.length > 5 ? ' and ' + (files.length - 5) + ' more' : '') + ' — /pull to save';
}

export function sortedWorkspace(files: WorkspaceFile[]) {
  return files.slice().sort((a, b) => a.path.localeCompare(b.path));
}

export function workspaceLines(files: WorkspaceFile[], safe: (line: string) => string) {
  if (!files.length) return [emptyWorkspace];
  return sortedWorkspace(files).map(file => safe([
    file.path, 'v' + file.version, formatSize(file.size), file.kind, file.source, relativeTime(file.updatedAt),
  ].join(' · ')));
}

export function namedVersions(files: WorkspaceFile[], paths: string[]): Version[] {
  const latest = new Map<string, WorkspaceFile>();
  for (const file of files) {
    const current = latest.get(file.path);
    if (!current || file.version >= current.version) latest.set(file.path, file);
  }
  if (!paths.length) return [...latest.values()];
  return [...new Set(paths)].map(path => {
    const file = latest.get(path);
    if (!file) throw new KaiError('USAGE', 'No workspace file named ' + path + '. Use /files.');
    return file;
  });
}

async function existing(path: string) {
  try { return await lstat(path); } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function defaultTarget(base: string, id: string, title: string) {
  const parent = resolve(base, 'kai-files');
  const checked = pullPath(parent, id);
  if (!checked || checked.path !== id || checked.parts.length !== 1) {
    throw new KaiError('SITE_CHANGED', 'Invalid chat identifier for a pull folder.');
  }
  const info = await existing(parent);
  if (info && !info.isDirectory()) throw new KaiError('USAGE', 'Cannot use kai-files as a pull folder.');
  const suffix = '-' + id.slice(0, 6);
  if (info) {
    const dirs = (await readdir(parent, { withFileTypes: true })).filter(entry => entry.isDirectory())
      .map(entry => entry.name).sort();
    const reused = dirs.find(name => name === id) ?? dirs.find(name => name.endsWith(suffix));
    if (reused) return resolve(parent, reused);
  }
  const slug = [...title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')]
    .slice(0, 40).join('').replace(/-+$/, '');
  return resolve(parent, slug ? slug + suffix : id);
}

export async function titleForPull(threads: Pick<Threads, 'getThread'>, id: string, signal: AbortSignal) {
  // The title may have appeared since the first answer. A missing title can still use the id as the folder.
  try { return (await threads.getThread(id, signal))?.title ?? ''; }
  catch {
    signal.throwIfAborted();
    return '';
  }
}

export function savedLine({ path, savedAs, bytes }: Saved) {
  return '· saved ' + path + (path === savedAs ? ' (' + formatSize(bytes) + ')'
    : ' as ' + savedAs + ' (' + path + ' already exists)');
}

export async function saveWorkspace(
  threads: Pick<Threads, 'downloadVersion'>, files: Version[],
  destination: { base: string; id: string; title: string; to?: string },
  warn: (message: string) => void, onSave: (file: Saved) => void, signal?: AbortSignal,
) {
  const saved: Saved[] = [];
  const skipped: string[] = [];
  if (!files.length) return { saved, skipped };
  const { base, id, title, to } = destination;
  const root = to === undefined ? await defaultTarget(base, id, title) : resolve(base, to);
  const checkRoot = async () => {
    const info = await existing(root);
    if (info && !info.isDirectory()) throw new KaiError('USAGE', 'The pull destination is not a directory.');
  };
  const skip = (path: string) => {
    skipped.push(path);
    warn('Skipped unsafe workspace path: ' + JSON.stringify(path));
  };
  for (const file of files) {
    signal?.throwIfAborted();
    await checkRoot();
    const path = pullPath(root, file.path);
    if (!path || !await checkPullPath(root, path, true)) {
      skip(file.path);
      continue;
    }
    const bytes = await threads.downloadVersion(file.versionId, signal);
    const leaf = path.parts.at(-1)!;
    const ext = extname(leaf);
    const stem = leaf.slice(0, leaf.length - ext.length);
    for (let number = 1; ; number++) {
      signal?.throwIfAborted();
      await checkRoot();
      let target = path;
      if (number > 1) {
        const suffix = ' (' + number + ')' + ext;
        if (suffix.length > 255) throw new KaiError('USAGE', 'The file extension is too long to rename ' + path.path + '.');
        // The limit is per component. Drop a dangling high surrogate if the cut splits a character.
        const shortened = stem.slice(0, 255 - suffix.length).replace(/[\uD800-\uDBFF]$/, '');
        target = pullPath(root, [...path.parts.slice(0, -1), shortened + suffix].join('/'))!;
      }
      if (!await checkPullPath(root, path, true)) {
        skip(file.path);
        break;
      }
      if (await existing(target.target)) continue;
      if (!await checkPullPath(root, target)) {
        skip(file.path);
        break;
      }
      try {
        await writePulledFile(target.target, bytes, false);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      const row = { path: path.path, savedAs: target.path, bytes: bytes.byteLength };
      saved.push(row);
      onSave(row);
      break;
    }
  }
  return { saved, skipped };
}
