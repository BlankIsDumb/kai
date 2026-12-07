import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { allowsBinaryUpload, binaryUploadMessage, maxFilesPerMessage, maxUploadBytes, mimeFor, uploadFile, uploadName } from '../api/files.js';
import type { Http } from '../api/http.js';
import { KaiError } from '../errors.js';
import { isMissing } from '../paths.js';
import { binaryFile, checkPullPath, portablePath, pullPath, utf8Text } from './files.js';
import { gitBytes, gitRoot, outside, runGit } from './review.js';

export type Attachment = { path: string; name: string; bytes: Uint8Array; chars: number; mime: string };
export type LocalAttachment = {
  absolute: string; path: string; name: string; size: number;
  folder?: { absolute: string; source: string }; recovered?: true;
};
const secretName = /^\.env(\..*)?$|\.pem$|\.key$|^id_(rsa|ed25519|ecdsa|dsa)$|^credentials.*\.json$|\.p12$|\.pfx$|^\.npmrc$|^\.netrc$/i;
export const looksSecret = (path: string) => secretName.test(basename(path));

export function workspacePath(base: string, absolute: string) {
  const rel = relative(base, absolute);
  const path = portablePath(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) ? basename(absolute) : rel || basename(absolute));
  if (pullPath(base, path)?.path !== path) throw new KaiError('USAGE', 'Unsafe attachment path: ' + path);
  return path;
}

const megaBytes = (size: number) => (size / (1024 * 1024)).toFixed(1) + ' MB';

class AttachmentRuleError extends KaiError {
  constructor(message: string, readonly reason: string) { super('USAGE', message); }
}

function checkSize(path: string, size: number) {
  if (size > maxUploadBytes) {
    const amount = megaBytes(size);
    throw new AttachmentRuleError(path + ' is ' + amount + "; the site's limit is 5 MB per file.", amount);
  }
}

export function prepareAttachment(path: string, bytes: Uint8Array, base: string, textChars?: number): Attachment {
  checkSize(path, bytes.byteLength);
  const text = !binaryFile(path, bytes);
  if (!text && !allowsBinaryUpload(path)) throw new AttachmentRuleError(binaryUploadMessage(path), 'binary');
  const name = uploadName(path, text);
  if (pullPath(base, name)?.path !== name) throw new KaiError('USAGE', 'Unsafe attachment path: ' + name);
  const mime = mimeFor(name);
  const chars = text ? textChars ?? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8').length : 0;
  return { path, name, bytes, chars, mime };
}

export function attachmentSize(prompt: string, files: readonly Attachment[]) {
  return {
    textChars: prompt.length + files.reduce((total, file) => total + file.chars, 0),
    attachments: files.length,
    binaryAttachments: files.filter(file => file.mime.startsWith('image/') || file.mime === 'application/pdf').length,
  };
}

export function uniqueAttachments(files: { name: string }[]) {
  const names = new Set<string>();
  for (const { name } of files) {
    if (names.has(name)) throw new KaiError('USAGE', 'Two attachments would both be named ' + name + '.');
    names.add(name);
  }
}

export async function readAttachment(base: string, absolute: string, signal?: AbortSignal, source = absolute): Promise<Attachment> {
  const path = workspacePath(base, absolute);
  let bytes: Buffer;
  try {
    const stat = await lstat(absolute);
    if (!stat.isFile()) throw new Error();
    checkSize(path, stat.size);
    bytes = await readFile(source, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof AttachmentRuleError) throw error;
    throw new KaiError('USAGE', 'Could not read attachment: ' + path);
  }
  return prepareAttachment(path, bytes, base);
}

export async function reviewRequestedAttachment(
  root: string, target: string | undefined, requested: string, attached: ReadonlySet<string>, signal: AbortSignal,
  inDiff: ReadonlySet<string> = new Set(),
): Promise<{ file: { path: string; size: number; text: string } } | { reason: string }> {
  // A trailing slash can identify a folder, but must never turn into a request for a file.
  const folderHint = /[\\/]$/.test(requested);
  const path = pullPath(root, requested.replace(/[\\/]+$/, ''));
  if (!path || path.path.split('/').some(part => part.toLowerCase() === '.git')) return { reason: 'outside the repo' };
  if (looksSecret(path.path)) return { reason: 'looks like a secret' };
  if (attached.has(path.path)) return { reason: 'already attached' };
  if (inDiff.has(path.path)) return { reason: 'a new file; complete in the diff' };
  const folder = { reason: 'a folder; ask for files' };
  const binary = { reason: 'binary' };
  const tooLarge = (size: number) => ({
    reason: 'too large for an automatic request (' + Math.ceil(size / 1024) + ' KB); add it with --include',
  });
  const maxBytes = 64 * 1024;
  let local;
  if (target === undefined) {
    local = await lstat(path.target).catch(() => undefined);
    if (local?.isDirectory() && await checkPullPath(root, path, true).catch(() => false)) return folder;
  }
  try {
    // Match literal paths in the selected snapshot. Descendant matches identify a directory.
    const command = target ? ['ls-tree', '-r', '--name-only', '-z', target] : ['ls-files', '-z'];
    const tracked = (await runGit(root, ['--literal-pathspecs', ...command, '--', path.path], signal)).split('\0');
    if (tracked.some(entry => entry.startsWith(path.path + '/'))) return folder;
    if (!tracked.includes(path.path) || folderHint) return { reason: 'not tracked' };
  } catch {
    signal.throwIfAborted();
    return { reason: 'not tracked' };
  }
  try {
    if (binaryFile(path.path)) return binary;
    let bytes: Buffer;
    if (target !== undefined) {
      const blob = target + ':' + path.path;
      const size = Number((await runGit(root, ['cat-file', '-s', blob], signal)).trim());
      if (size > maxBytes) return tooLarge(size);
      bytes = await gitBytes(root, ['show', blob], signal);
    } else {
      const source = await realpath(path.target);
      if (outside(root, source)) return { reason: 'outside the repo' };
      if (looksSecret(source)) return { reason: 'looks like a secret' };
      if (!local?.isFile() || !(await checkPullPath(root, path))) return { reason: 'not found' };
      if (local.size > maxBytes) return tooLarge(local.size);
      bytes = await readFile(source, { signal });
    }
    // Recheck the bytes in case the working file or index changed between the size check and the read.
    if (bytes.byteLength > maxBytes) return tooLarge(bytes.byteLength);
    if (binaryFile(path.path, bytes) || bytes.includes(0)) return binary;
    const text = utf8Text(bytes);
    if (text === undefined) return { reason: 'not UTF-8 text' };
    return { file: { path: path.path, size: bytes.byteLength, text } };
  } catch (error) {
    signal.throwIfAborted();
    return { reason: 'not found' };
  }
}

export async function uploadAttachments(
  http: Http, attachments: Attachment[], signal?: AbortSignal, progress?: (index: number, name: string) => void,
  onUpload?: (attachment: Attachment) => void,
) {
  const files = [];
  let uploadEpoch: typeof http.session.loadedEpoch;
  for (const [index, attachment] of attachments.entries()) {
    signal?.throwIfAborted();
    progress?.(index + 1, attachment.name);
    const { key, mimeType, name } = await uploadFile(http, attachment, signal);
    onUpload?.(attachment);
    if (index > 0 && uploadEpoch !== http.session.loadedEpoch) {
      throw new KaiError('AUTH_REQUIRED', 'The sign-in changed during upload. Try again.');
    }
    uploadEpoch = http.session.loadedEpoch;
    files.push({ key, mimeType, filename: name });
  }
  signal?.throwIfAborted();
  return files;
}

export async function expandAttachment(
  base: string, absolute: string, warn: (message: string) => void, signal?: AbortSignal, git = runGit,
): Promise<{ local: LocalAttachment; file: Attachment }[] | undefined> {
  let stat;
  try { stat = await lstat(absolute); } catch (error) {
    if (isMissing(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return;
    throw new KaiError('USAGE', 'Could not read attachment: ' + absolute);
  }
  const read = async (path: string, folder?: LocalAttachment['folder'], source = path) => {
    const file = await readAttachment(base, path, signal, source);
    return { local: { absolute: path, path: file.path, name: file.name, size: file.bytes.byteLength, folder }, file };
  };
  if (stat.isFile()) return [await read(absolute)];
  if (!stat.isDirectory()) return;
  const dir = workspacePath(base, absolute);
  const canonical = await realpath(absolute);
  const root = await gitRoot(canonical, signal, git);
  if (!root) throw new KaiError('USAGE', dir + " isn't in a git repository; attach its files individually.");
  const pathspec = portablePath(relative(root, canonical)) || '.';
  // Use a literal pathspec so glob characters in a folder cannot expand into other folders.
  const tracked = [...new Set((await git(root, ['--literal-pathspecs', 'ls-files', '-z', '--', pathspec], signal))
    .split('\0').filter(Boolean))];
  if (tracked.length > maxFilesPerMessage) {
    throw new KaiError('USAGE', dir + ' has ' + tracked.length + ' tracked files; the site accepts at most ' +
      maxFilesPerMessage + ' files per message. Attach a smaller folder or individual files.');
  }
  const files = [];
  const skipped = [];
  for (const path of tracked) {
    signal?.throwIfAborted();
    const entry = resolve(root, path);
    const rel = relative(canonical, entry);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) continue;
    const local = resolve(absolute, rel);
    try {
      const source = await realpath(local);
      const physical = relative(canonical, source);
      if (isAbsolute(physical) || physical === '..' || physical.startsWith('..' + sep)) {
        throw new KaiError('USAGE', 'Unsafe tracked attachment path.');
      }
      files.push(await read(local, { absolute, source: canonical }, source));
    }
    catch (error) {
      if (!isMissing(error) && (!(error instanceof KaiError) || error.code !== 'USAGE')) throw error;
      skipped.push(portablePath(relative(base, local)) + ' (' +
        (error instanceof AttachmentRuleError ? error.reason : 'unreadable') + ')');
    }
  }
  if (skipped.length) warn('· skipped ' + skipped.length + (skipped.length === 1 ? ' file: ' : ' files: ') + skipped.join(', '));
  return files;
}
