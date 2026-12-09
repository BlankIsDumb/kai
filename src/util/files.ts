import { constants } from 'node:fs';
import { copyFile, link, mkdir, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, extname, relative, resolve, sep, posix, win32 } from 'node:path';
import { KaiError } from '../errors.js';
import { isMissing } from '../paths.js';

const binaryExtensions = new Set(
  'avif bmp gif heic ico jpeg jpg png svgz tiff tif webp pdf doc docx xls xlsx ppt pptx zip gz 7z rar exe dll wasm bin mp3 mp4 wav mov'.split(' '),
);

export function binaryFile(path: string, data?: Uint8Array) {
  return binaryExtensions.has(extname(path).slice(1).toLowerCase()) || (data?.subarray(0, 8192).includes(0) ?? false);
}

export function utf8Text(bytes: Uint8Array) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return undefined; }
}

export function portablePath(path: string) {
  return path.split(sep).join('/');
}

export function escapeAttribute(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function fileBlock(path: string, content: string) {
  return '<file path="' + escapeAttribute(path) + '">\n' + content + '\n</file>';
}

export async function readStdin(signal?: AbortSignal) {
  const chunks: Buffer[] = [];
  const interrupt = () => process.stdin.destroy(new Error('Interrupted'));
  signal?.addEventListener('abort', interrupt, { once: true });
  try {
    signal?.throwIfAborted();
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  } finally {
    signal?.removeEventListener('abort', interrupt);
  }
}

export async function inlineFiles(prompt: string, files: string[], cwd = process.cwd()) {
  for (const file of files) {
    const path = resolve(cwd, file);
    const label = portablePath(relative(cwd, path));
    const reject = () => new KaiError('USAGE', 'Cannot attach ' + label + ': binary attachments arrive in phase 2.');
    if (binaryFile(path)) throw reject();
    let content: Buffer;
    try {
      if (!(await lstat(path)).isFile()) throw new Error();
      content = await readFile(path);
    } catch {
      throw new KaiError('USAGE', 'Could not read attachment: ' + label);
    }
    if (binaryFile(path, content)) throw reject();
    prompt += '\n\n' + fileBlock(label, content.toString('utf8'));
  }
  return prompt;
}

export function inputGuard(prompt: string, maximum: number, review: boolean) {
  if (prompt.length <= maximum) return;
  throw new KaiError('USAGE', 'Input has ' + prompt.length + ' characters (limit ' + maximum + ').' +
    (review ? ' Try --diff-only or fewer --include paths.' : ''));
}

export function pullPath(root: string, path: string) {
  if (!path || posix.isAbsolute(path) || win32.isAbsolute(path) || /^[a-z]:/i.test(path)) return;
  const normalized = posix.normalize(path.replaceAll('\\', '/'));
  if (normalized === '.' || normalized.endsWith('/') || normalized === '..' || normalized.startsWith('../')) return;
  const parts = normalized.split('/');
  // Reject Windows aliases, ADS and device names consistently on both target platforms.
  if (parts.some(part => /[<>:"|?*\x00-\x1f]|[ .]$/.test(part) ||
      /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) return;
  return { path: normalized, target: resolve(root, ...parts), parts };
}

export async function checkPullPath(root: string, path: NonNullable<ReturnType<typeof pullPath>>, allowDirectory = false) {
  let current = root;
  for (const [i, segment] of path.parts.entries()) {
    current = resolve(current, segment);
    try {
      const stat = await lstat(current);
      const last = i === path.parts.length - 1;
      // New pulls may safely pick a different filename when a directory occupies the leaf.
      if (stat.isSymbolicLink() || (last ? !(stat.isFile() || (allowDirectory && stat.isDirectory())) : !stat.isDirectory())) {
        return false;
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return true;
}

export async function writePulledFile(target: string, content: Uint8Array, overwrite = true) {
  await mkdir(dirname(target), { recursive: true });
  // Replace the directory entry atomically. Writing in place could modify a hard-linked file.
  const temporary = resolve(dirname(target), '.kai-' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, content, { flag: 'wx' });
    // A hard link publishes the completed file atomically and fails if another writer got there first.
    if (overwrite) await rename(temporary, target);
    else {
      try {
        await link(temporary, target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!code || !['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(code)) throw error;
        // Some volumes cannot create hard links. The exclusive copy still refuses an existing leaf.
        await copyFile(temporary, target, constants.COPYFILE_EXCL);
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
