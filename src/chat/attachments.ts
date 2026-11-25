import { readdirSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { maxFilesPerMessage } from '../api/files.js';
import { KaiError } from '../errors.js';
import { isMissing } from '../paths.js';
import { expandAttachment, looksSecret, readAttachment, uniqueAttachments, workspacePath, type Attachment,
  type LocalAttachment } from '../util/attachments.js';
import { formatSize } from '../util/workspace.js';
import type { ChatInput } from './input.js';
import type { ChatRenderer } from './render.js';

export function pathArgs(input: string) {
  const args: string[] = [];
  const pattern = /(?:"([^"]+)"|([^"\s]+))(?:\s+|$)/gy;
  const text = input.trim();
  while (pattern.lastIndex < text.length) {
    const match = pattern.exec(text);
    const arg = match?.[1] ?? match?.[2];
    if (!arg) throw new KaiError('USAGE', 'Quote paths with spaces using double quotes.');
    args.push(arg);
  }
  return args;
}

export function stagedCount(count: number) {
  return count + (count === 1 ? ' file' : ' files');
}

export async function stagePaths(
  base: string, paths: string[], staged: LocalAttachment[], render: ChatRenderer, signal: AbortSignal,
) {
  if (!paths.length) {
    if (!staged.length) render.out('No files staged.');
    for (const file of staged) render.out(render.safeLine(file.name + ' (' + formatSize(file.size) + ')'));
    return;
  }
  const added: LocalAttachment[] = [];
  for (const path of paths) {
    const files = await expandAttachment(base, resolve(base, path), message => render.note(message), signal);
    if (!files) throw new KaiError('USAGE', 'Could not read attachment: ' + path);
    added.push(...files.map(({ local }) => local));
  }
  uniqueAttachments([...staged, ...added]);
  const total = staged.length + added.length;
  if (total > maxFilesPerMessage) {
    throw new KaiError('USAGE', 'That would stage ' + total + ' files; the site accepts at most ' +
      maxFilesPerMessage + ' per message. Nothing was added.');
  }
  staged.push(...added);
  const size = added.reduce((total, file) => total + file.size, 0);
  if (added.length) render.out(render.safeLine('Attached: ' + added.map(file => file.name).join(', ') + ' (' + formatSize(size) + ')'));
  render.out('Staged: ' + stagedCount(staged.length));
}

async function realPathIfPresent(path: string) {
  try { return await realpath(path); } catch (error) {
    if (!isMissing(error) && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
  }
}

export async function detachPaths(base: string, paths: string[], staged: LocalAttachment[], render: ChatRenderer) {
  if (paths.includes('--all') && paths.length !== 1) throw new KaiError('USAGE', 'Usage: /detach <path> | --all');
  const names = new Set(paths);
  const insensitive = process.platform === 'win32' || process.platform === 'darwin';
  const localKey = async (path: string) => {
    const canonical = await realPathIfPresent(path) ?? path;
    return insensitive ? canonical.toLowerCase() : canonical;
  };
  const absolute = new Set(names.has('--all') ? [] : await Promise.all(paths.map(path => localKey(resolve(base, path)))));
  const removed: LocalAttachment[] = [];
  for (const file of staged) {
    if (names.has('--all') || names.has(file.name) || absolute.has(await localKey(file.absolute)) ||
        (file.folder && absolute.has(await localKey(file.folder.absolute)))) removed.push(file);
  }
  const remove = new Set(removed);
  const remaining = staged.filter(file => !remove.has(file));
  staged.splice(0, staged.length, ...remaining);
  render.out(removed.length ? render.safeLine('Detached: ' + removed.map(file => file.name).join(', ')) : 'No staged files matched.');
}

type Resolved = { local: LocalAttachment; file: Attachment };
type Mention = { start: number; end: number; files: Resolved[] };

export async function resolveMessageAttachments(
  base: string, text: string, staged: LocalAttachment[], input: ChatInput, render: ChatRenderer, signal: AbortSignal,
) {
  const files: Resolved[] = [];
  for (const local of staged) {
    signal.throwIfAborted();
    let source = local.absolute;
    if (local.folder) {
      const current = await realPathIfPresent(local.absolute);
      const rel = current && relative(local.folder.source, current);
      if (!current || !rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
        render.note('· skipped ' + local.path + ' (it moved outside ' + workspacePath(base, local.folder.absolute) + ')');
        continue;
      }
      // Read through the checked path so the original parent cannot redirect the read.
      source = current;
    }
    files.push({ local, file: await readAttachment(base, local.absolute, signal, source) });
  }

  const recovered = new Set(staged.filter(file => file.recovered).map(file => file.absolute));
  const mentions: Mention[] = [];
  for (const match of text.matchAll(/(^|\s)@(?:"([^"\r\n]+)"|([^"\s]+))/g)) {
    signal.throwIfAborted();
    const path = match[2] ?? match[3]!;
    const found = await expandAttachment(base, resolve(base, path), message => render.note(message), signal);
    if (!found) continue;
    mentions.push({ start: match.index + match[1]!.length, end: match.index + match[0].length, files: found });
    // The first reference to a recovered mention reuses its existing staging entry on a retry.
    for (const entry of found) if (!recovered.delete(entry.local.absolute)) files.push(entry);
  }

  const groups = new Map<string, LocalAttachment[]>();
  for (const { local } of files) {
    if (!looksSecret(local.path)) continue;
    const group = local.folder?.absolute ?? local.absolute;
    const names = groups.get(group) ?? [];
    names.push(local);
    groups.set(group, names);
  }
  const declined = new Set<string>();
  if (groups.size) {
    render.stopSpinner();
    for (const entries of groups.values()) {
      const names = [...new Set(entries.map(({ path, folder }) => folder ? path : basename(path)))];
      const question = names.length === 1 ? names[0] + ' looks like it may contain secrets. Attach it anyway? [y/N] '
        : names.join(', ') + ' look like they may contain secrets. Attach them anyway? [y/N] ';
      if (!await input.confirm(render.safeLine(question), signal)) {
        for (const { absolute } of entries) declined.add(absolute);
        const remaining = staged.filter(local => !declined.has(local.absolute));
        staged.splice(0, staged.length, ...remaining);
      }
    }
    render.startSpinner();
  }

  const kept = files.filter(({ local }) => !declined.has(local.absolute));
  uniqueAttachments(kept.map(({ file }) => file));
  if (kept.length > maxFilesPerMessage) {
    throw new KaiError('USAGE', 'This message would attach ' + kept.length + ' files; the site accepts at most ' +
      maxFilesPerMessage + ' per message. Nothing was sent. Use /detach, or send the files over several messages.');
  }
  let prompt = '';
  let offset = 0;
  for (const { start, end, files } of mentions) {
    const names = files.filter(({ local }) => !declined.has(local.absolute)).map(({ file }) => file.name);
    if (!names.length) continue;
    prompt += text.slice(offset, start) + names.map(name => {
      // A backtick in a local filename needs a longer Markdown code delimiter.
      const fence = '\u0060'.repeat(1 + Math.max(0, ...(name.match(/\u0060+/g) ?? []).map(run => run.length)));
      return fence + (fence.length === 1 ? name : ' ' + name + ' ') + fence;
    }).join(', ');
    offset = end;
  }
  return { prompt: prompt + text.slice(offset), files: kept };
}

export function completeAttachment(line: string, base: string, staged: LocalAttachment[], safe: (text: string) => string) {
  const command = /^\s*\/(attach|detach)\s+/i.exec(line);
  const prefix = command?.[0] ?? '';
  const tail = line.slice(prefix.length);
  const match = command ? /(?:^|\s)("[^"]*|[^"\s]*)$/.exec(tail) : /(?:^|\s)@("[^"]*|[^"\s]*)$/.exec(tail);
  if (!match) return;
  const token = match[1]!;
  const quoted = token.startsWith('"');
  const partial = quoted ? token.slice(1) : token;
  const before = line.slice(0, line.length - token.length);
  const detach = command?.[1]?.toLowerCase() === 'detach';
  const matches = (name: string, value: string) => process.platform === 'win32'
    ? name.toLowerCase().startsWith(value.toLowerCase()) : name.startsWith(value);
  let choices: { name: string; dir: boolean }[];
  if (detach) {
    choices = [...new Set(staged.flatMap(file => [file.path, file.name]).concat('--all'))]
      .filter(name => matches(name, partial)).map(name => ({ name, dir: false }));
  } else {
    const separator = process.platform === 'win32' ? Math.max(partial.lastIndexOf('/'), partial.lastIndexOf('\\')) : partial.lastIndexOf('/');
    const folder = partial.slice(0, separator + 1);
    const leaf = partial.slice(separator + 1);
    try {
      choices = readdirSync(resolve(base, folder || '.'), { withFileTypes: true })
        .filter(entry => (entry.isFile() || entry.isDirectory()) && matches(entry.name, leaf))
        .map(entry => ({ name: folder + entry.name, dir: entry.isDirectory() }));
    } catch { return []; }
  }
  return choices.filter(({ name }) => !name.includes('"') && safe(name) === name && !/[\x00-\x1f\x7f-\x9f]/.test(name))
    .map(({ name, dir }) => {
      const quote = quoted || /\s/.test(name);
      return before + (quote ? '"' : '') + name + (dir ? (name.includes('\\') ? sep : '/') : quote ? '"' : '');
    }).sort();
}
