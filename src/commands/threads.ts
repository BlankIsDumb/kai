import { Discovery } from '../api/discovery.js';
import { Threads, type Thread } from '../api/threads.js';
import { keychain } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { loadConfig } from '../config.js';
import { KaiError } from '../errors.js';
import { json, Output, type OutputOptions } from '../output.js';
import { paths } from '../paths.js';
import { historyJson, relativeTime, renderHistory } from '../render/history.js';
import { themeStyle } from '../render/theme.js';
import { plainStyle, renderEnabled, usableWidth } from '../render/width.js';
import { ChatReferences, newChatList, parseChatRef, readListSnapshot } from '../util/chatref.js';

type ListOptions = OutputOptions & { limit: number; more?: boolean; search?: string };
type ShowOptions = OutputOptions & { history: number; all?: boolean; full?: boolean; reasoning?: boolean; raw?: boolean };

export async function threadClient(options: OutputOptions, signal: AbortSignal, storage = paths(), allowPassword = true) {
  const config = await loadConfig(storage.configFile);
  const output = new Output({ ...options, theme: config.display.theme });
  const warn = (message: string) => output.event({ type: 'warning', message: redact(message) });
  const auth = new Auth(storage, config, keychain, signal, warn, undefined, allowPassword);
  const redact = (text: string) => auth.http.redact(text);
  const threads = new Threads(new Discovery(storage.endpoints, auth.http, warn));
  return { auth, threads, refs: new ChatReferences(threads, storage.listCache, redact), redact, warn, config };
}

export function redactError(error: unknown, redact: (text: string) => string): never {
  if (error instanceof KaiError) throw new KaiError(error.code, redact(error.message));
  throw error;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const wide = /\p{Emoji_Presentation}|\uFE0F|^[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3ffff}]/u;

function titleColumn(title: string, width: number) {
  // Keep combining marks and emoji sequences together. Wide graphemes occupy two columns
  // in the common terminal width convention.
  const pieces: { segment: string; columns: number }[] = [];
  let used = 0;
  for (const { segment } of graphemes.segment(title)) {
    const columns = wide.test(segment) ? 2 : 1;
    if (used + columns > width) {
      if (used === width) used -= pieces.pop()?.columns ?? 0;
      return pieces.map(piece => piece.segment).join('') + '…' + ' '.repeat(width - used - 1);
    }
    pieces.push({ segment, columns });
    used += columns;
  }
  return title + ' '.repeat(width - used);
}

export function printRows(
  rows: { n: number; thread: Thread }[], redact: (text: string) => string,
  out: (text: string) => void = text => process.stdout.write(text), columns = process.stdout.columns ?? 100,
) {
  const numberWidth = Math.max(3, String(rows.at(-1)!.n).length);
  const idWidth = Math.max(2, ...rows.map(({ thread }) => thread.id.length));
  const width = columns;
  const narrow = width < 70;
  const titleWidth = Math.max(1, width - numberWidth - 13 - 4 - (narrow ? 0 : idWidth + 2));
  const now = new Date();
  const row = (n: string, updated: string, title: string, id?: string) => {
    const first = n.padStart(numberWidth) + '  ' + updated.padEnd(13) + '  ' + titleColumn(title, titleWidth);
    if (!narrow) return first + '  ' + id;
    return first.trimEnd() + (id ? '\n' + ' '.repeat(numberWidth + 2) + id : '');
  };
  const lines = [row('#', 'updated', 'title', narrow ? undefined : 'id')];
  for (const { n, thread } of rows) {
    const title = (thread.isLive ? '● ' : '') + (thread.pinned ? '★ ' : '') +
      redact(thread.title).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');
    lines.push(row(String(n), relativeTime(thread.updatedAt, now), title, redact(thread.id)));
  }
  out(lines.join('\n') + '\n');
}

export async function listCommand(options: ListOptions, signal: AbortSignal) {
  if (options.more && options.search !== undefined) throw new KaiError('USAGE', 'Choose either --more or --search.');
  if (options.search !== undefined && !options.search.trim()) throw new KaiError('USAGE', '--search requires text.');
  const storage = paths();
  const previous = options.more ? await readListSnapshot(storage.listCache) : undefined;
  if (options.more && !previous?.cache) throw new KaiError('USAGE', 'Run kai list first.');
  const state = previous?.cache ?? newChatList(options.search);
  if (state.isDone) {
    if (options.json) json({ mode: state.mode, query: state.query, items: [], more: false });
    else process.stdout.write('No more chats.\n');
    return 0;
  }

  const { auth, refs, redact, warn, config } = await threadClient(options, signal, storage);
  try {
    await auth.ensure();
    const { rows, more, cacheUpdated } = await refs.pageList(state, options.limit, previous);
    if (options.json) {
      json({ mode: state.mode, query: state.query, items: rows.map(({ n, thread }) => ({
        n, id: thread.id, title: thread.title, updatedAt: new Date(thread.updatedAt).toISOString(),
        createdAt: new Date(thread.createdAt).toISOString(), pinned: thread.pinned ?? null, isLive: thread.isLive,
      })), more }, redact);
    } else {
      if (rows.length) printRows(rows, redact);
      else process.stdout.write(options.more ? 'No more chats.\n'
        : state.mode === 'search' ? 'No chats match ' + JSON.stringify(redact(state.query)) + '.\n' : 'No chats yet.\n');
      if (more && cacheUpdated && !options.quiet) {
        process.stderr.write(themeStyle(config.display.theme, process.stderr).dim('More: kai list --more') + '\n');
      }
    }
    if (!cacheUpdated) warn('The chat list changed while loading more. The cache was not updated.');
    return 0;
  } catch (error) {
    redactError(error, redact);
  }
}

export async function showCommand(ref: string, options: ShowOptions, signal: AbortSignal) {
  const { auth, threads, refs, redact, config } = await threadClient(options, signal);
  const render = renderEnabled(process.stdout, config.display.markdown, options);
  try {
    await auth.load();
    parseChatRef(ref, redact);
    await auth.ensure();
    const thread = await refs.resolveChat(ref);
    const messages = await threads.getMessages(thread.id);
    const limit = options.all ? undefined : options.history;
    if (options.json) json(historyJson(thread, messages, limit, options.reasoning), redact);
    else {
      const style = options.raw ? plainStyle : themeStyle(config.display.theme, process.stdout);
      const terminal = render ? { width: usableWidth(process.stdout), hint: '--reasoning',
        style } : undefined;
      process.stdout.write(renderHistory(thread, messages, {
        ...options, limit, style, redact, terminal, longWords: config.display.longWords,
      }).join('\n') + '\n');
    }
    return 0;
  } catch (error) {
    redactError(error, redact);
  }
}
