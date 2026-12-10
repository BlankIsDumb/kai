import type { Message, MessagePart, Thread } from '../api/threads.js';
import { readObject } from '../errors.js';
import { formatUsd } from '../util/history.js';
import { cleanLine, MarkdownParser, redactRow, safeMetadata, sourceLines, stripControls, unquote } from './markdown.js';
import { answerHeader, ellipsize, paint, plainStyle, rowText, segments, span, wrap,
  type LongWords, type Row, type Style as TerminalStyle } from './width.js';

type Style = { bold(text: string): string; dim(text: string): string };
type RenderOptions = { full?: boolean; reasoning?: boolean; now?: Date; style?: Style; redact?: (text: string) => string };
const plain: Style = { bold: text => text, dim: text => text };
const pad = (value: number) => String(value).padStart(2, '0');
const localDate = (date: Date) => date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
const localClock = (date: Date) => pad(date.getHours()) + ':' + pad(date.getMinutes());
const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');
const usd = (message: Message) => message.metadata?.usdMicros == null ? null : message.metadata.usdMicros / 1e6;
const model = (message: Message) => message.metadata?.modelName ?? message.metadata?.modelId ?? message.modelId ?? null;

function cleanContent(text: string, redact: RenderOptions['redact']) {
  const safe = redact?.(text) ?? text;
  // Strip complete CSI and OSC sequences before removing individual control characters.
  const plain = stripControls(safe);
  return plain === safe ? plain : redact?.(plain) ?? plain;
}

function messageCount(count: number) {
  return count === 1 ? 'message' : 'messages';
}

function summaryInfo(message: Message) {
  const metadata = readObject(message.metadata);
  const count = metadata?.compactionSourceMessageCount;
  const ids = metadata?.compactionSourceMessageIds;
  const summary = typeof metadata?.compactedThroughMessageId === 'string' ||
    typeof count === 'number' || Array.isArray(ids);
  const summarizes = typeof count === 'number' && Number.isInteger(count) && count > 0 ? count
    : Array.isArray(ids) && ids.every(id => typeof id === 'string') ? ids.length : null;
  return { summary, summarizes };
}

function historyWindow(messages: Message[], limit: number | undefined) {
  let total = 0;
  let first = messages.length;
  // Compaction messages can have later timestamps than the answers after them in the list.
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === 'system') continue;
    total++;
    if (limit !== undefined && total <= limit) first = i;
  }
  return limit === undefined ? { total, shown: total, visible: messages }
    : { total, shown: Math.min(total, limit), visible: messages.slice(first) };
}

export function relativeTime(timestamp: number, now = new Date()): string {
  const minutes = Math.floor((now.getTime() - timestamp) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + ' min ago';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' h ago';
  if (hours < 48) return 'yesterday';
  const date = new Date(timestamp);
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return hours < 7 * 24 ? weekdays[date.getDay()] + ' ' + localClock(date) : localDate(date);
}

function visibleText(text: string, full: boolean | undefined, dim: Style['dim']) {
  if (full) return [text];
  const lines = text.split('\n');
  if (lines.length <= 40 && text.length <= 4000) return [text];
  const shown = lines.slice(0, 20).map(line => line.slice(0, 1000).replace(/[\uD800-\uDBFF]$/u, ''));
  const preview = shown.join('\n');
  return [preview, dim('[… ' + (lines.length - shown.length) + ' more lines, ' + (text.length - preview.length) +
    ' more characters: use --full]')];
}

export function partText(parts: MessagePart[], type: 'text' | 'reasoning') {
  return parts.flatMap(part => part.type === type && typeof part.text === 'string' && part.text ? [part.text] : []).join('\n');
}

function toolLine(part: MessagePart, redact: RenderOptions['redact'], rendered = false) {
  const input = readObject(part.input);
  const paths = input?.paths;
  const arg = typeof input?.path === 'string' ? input.path
    : Array.isArray(paths) && paths.every(path => typeof path === 'string') ? paths.join(', ') : '';
  const state = typeof part.state === 'string' && part.state !== 'output-available' ? ' (' + part.state + ')' : '';
  const line = '· ' + part.type.slice('tool-'.length) + (arg ? ' ' + arg : '') + state;
  return rendered ? safeMetadata(line, redact) : oneLine(cleanContent(line, redact));
}

function attachmentLine(part: MessagePart, redact: RenderOptions['redact'], rendered = false) {
  const clean = rendered ? (text: string) => safeMetadata(text, redact) : (text: string) => {
    const line = oneLine(cleanContent(text, redact));
    return redact?.(line) ?? line;
  };
  const prefix = '· attached';
  const line = clean(prefix + ' ' + (typeof part.filename === 'string' ? part.filename : 'file'));
  return line.trimEnd() === clean(prefix).trimEnd() ? clean(prefix + ' file') : line;
}

function savedError(message: Message) {
  if (message.role !== 'assistant') return null;
  for (let i = message.parts.length - 1; i >= 0; i--) {
    const part = message.parts[i]!;
    if (part.type !== 'error') continue;
    const error = readObject(part.error);
    return { code: typeof error?.code === 'string' ? error.code : null,
      message: typeof error?.message === 'string' ? error.message : null };
  }
  return null;
}

function answerNote(message: Message, redact: RenderOptions['redact']) {
  if (message.role !== 'assistant') return;
  const error = savedError(message);
  if (error) {
    const text = error.message?.trim() ? safeMetadata(error.message, redact).trim() : '';
    const note = text ? '(stopped by a site error: ' + text + ')' : '(stopped by a site error)';
    return redact?.(note) ?? note;
  }
  if (message.metadata?.incomplete === true) return '(cut off at the output limit)';
  if (!message.parts.length && (message.metadata == null || !Object.keys(message.metadata).length)) {
    return '(no answer was saved)';
  }
}

export function renderMessages(messages: Message[], options: RenderOptions = {}): string[] {
  const now = options.now ?? new Date();
  const { bold, dim } = options.style ?? plain;
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      const { summary, summarizes } = summaryInfo(message);
      const count = summarizes === null ? '' : summarizes + ' ';
      lines.push(dim(summary ? '(summary of ' + count + 'earlier messages)' : '(site message)'));
      continue;
    }
    const date = new Date(message.createdAt);
    const time = (localDate(date) === localDate(now) ? '' : localDate(date) + ' ') + localClock(date);
    const user = message.role === 'user';
    const header = [user ? 'you' : oneLine(cleanContent(model(message) ?? 'assistant', options.redact)), time];
    if (!user) {
      const amount = usd(message);
      if (amount !== null) header.push(formatUsd(amount));
      if (message.metadata?.totalTokens != null) header.push(message.metadata.totalTokens + ' tok');
    }
    lines.push(bold('── ' + header.join(' · ') + ' ──'));
    for (const part of message.parts) {
      if (part.type === 'text' && typeof part.text === 'string' && part.text) {
        lines.push(...visibleText(cleanContent(part.text, options.redact), options.full, dim));
      } else if (user && part.type === 'file') {
        lines.push(dim(attachmentLine(part, options.redact)));
      } else if (!user && part.type.startsWith('tool-')) {
        lines.push(dim(toolLine(part, options.redact)));
      } else if (!user && options.reasoning && part.type === 'reasoning' && typeof part.text === 'string') {
        const reasoning = cleanContent(part.text, options.redact);
        if (reasoning.trim()) lines.push(dim('  ' + reasoning.replaceAll('\n', '\n  ')));
      }
    }
    const note = answerNote(message, options.redact);
    if (note) lines.push(dim(note));
  }
  return lines;
}

type HistoryOptions = RenderOptions & {
  limit?: number; longWords?: LongWords; terminal?: { width: number; style?: TerminalStyle; hint: string };
};

function preview(rows: Row[], full: boolean | undefined, width: number, longWords?: LongWords): Row[] {
  if (full) return rows;
  const counts = rows.map(row => {
    const text = rowText(row);
    if (/^[\x20-\x7e]*$/.test(text)) return text.length;
    let count = 0;
    for (const _ of segments(text)) count++;
    return count;
  });
  if (rows.length <= 40 && counts.reduce((a, b) => a + b, 0) <= 4000) return rows;
  const shown: Row[] = [];
  let remaining = 4000;
  let partial = 0;
  let index = 0;
  for (; index < rows.length && index < 20 && remaining > 0; index++) {
    const row = rows[index]!;
    const count = counts[index]!;
    if (count <= remaining) {
      shown.push(row);
      remaining -= count;
      continue;
    }
    partial = count - remaining;
    let end = 0;
    for (const { index: offset, segment } of segments(rowText(row))) {
      end = offset + segment.length;
      if (--remaining === 0) break;
    }
    const clipped: Row = [];
    for (const piece of row) {
      if (end <= 0) break;
      clipped.push({ ...piece, text: piece.text.slice(0, end) });
      end -= piece.text.length;
    }
    shown.push(clipped);
  }
  const moreRows = rows.length - index + Number(partial > 0);
  const moreChars = partial + counts.slice(index).reduce((a, b) => a + b, 0);
  const note = '[… ' + moreRows + ' more lines' + (partial ? ', ' + moreChars + ' more characters' : '') + ': use --full]';
  return shown.concat(wrap([span(note, 'dim')], width, longWords));
}

function terminalHistoryRows(thread: Thread, total: number, shown: number, messages: Message[], options: HistoryOptions) {
  const { width, hint } = options.terminal!;
  const { redact, reasoning, full, longWords } = options;
  const now = options.now ?? new Date();
  const title = unquote(safeMetadata(thread.title, redact));
  const id = safeMetadata(thread.id, redact);
  const lines: Row[] = [];
  const append = (rows: Row[]) => {
    for (const row of rows) lines.push(redact ? redactRow(row, redact) : row);
  };
  append(wrap([span(title + ' · ' + id + ' · ' + total + ' ' + messageCount(total) +
    ' · updated ' + relativeTime(thread.updatedAt, now), 'bold')], width, longWords));
  if (total > shown) append(wrap([span('… ' + (total - shown) + ' earlier ' + messageCount(total - shown) +
    ' hidden (use --history or --all)', 'dim')], width, longWords));
  messages.forEach((message, index) => {
    if (index) lines.push([]);
    if (message.role === 'system') {
      append(renderMessages([message]).flatMap(line => wrap([span(line, 'dim')], width, longWords)));
      return;
    }
    const date = new Date(message.createdAt);
    const time = (localDate(date) === localDate(now) ? '' : localDate(date) + ' ') + localClock(date);
    const user = message.role === 'user';
    const rows: Row[] = [];
    const add = (more: Row[]) => { for (const row of more) rows.push(row); };
    if (user) {
      append([[span('▌', 'user'), span(' ' + ellipsize('you · ' + time, width - 2), 'dim')]]);
      for (const part of message.parts) {
        if (part.type === 'file') {
          for (const row of wrap([span(attachmentLine(part, redact, true), 'dim')], width - 2, longWords)) {
            rows.push([span('▌', 'user'), span(' '), ...row]);
          }
          continue;
        }
        if (part.type !== 'text' || typeof part.text !== 'string' || !part.text) continue;
        for (const line of sourceLines(redact?.(part.text) ?? part.text)) {
          for (const row of wrap([span(cleanLine(line, redact))], width - 2, longWords)) {
            rows.push([span('▌', 'user'), span(' '), ...row]);
          }
        }
      }
    } else {
      const amount = usd(message);
      const tokens = message.metadata?.totalTokens;
      append([[span(answerHeader(width, safeMetadata(model(message) ?? 'assistant', redact), time,
        amount === null ? undefined : formatUsd(amount), tokens == null ? undefined : tokens + ' tok'), 'dim')]]);
      const parser = new MarkdownParser({ width: () => width, reasoning: !!reasoning, hint, redact, longWords });
      for (const part of message.parts) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text) {
          add(parser.push(redact?.(part.text) ?? part.text));
          add(parser.textEnd());
        } else if (part.type.startsWith('tool-')) {
          add(wrap([span(toolLine(part, redact, true), 'dim')], width, longWords));
        } else if (reasoning && part.type === 'reasoning' && typeof part.text === 'string') {
          for (const line of sourceLines(redact?.(part.text) ?? part.text)) {
            const text = cleanLine(line, redact);
            if (!text.trim()) continue;
            for (const row of wrap([span(text, 'dim')], width - 2, longWords)) rows.push([span('  '), ...row]);
          }
        }
      }
      add(parser.end());
    }
    append(preview(rows, full, width, longWords));
    const note = answerNote(message, redact);
    if (note) append(wrap([span(note, 'dim')], width, longWords));
  });
  return lines;
}

// The formatted history as rows (spans with style names, each redacted), before painting.
export function renderHistoryRows(thread: Thread, messages: Message[],
  options: HistoryOptions & { terminal: NonNullable<HistoryOptions['terminal']> }): Row[] {
  const { total, shown, visible } = historyWindow(messages, options.limit);
  return terminalHistoryRows(thread, total, shown, visible, options);
}

export function renderHistory(thread: Thread, messages: Message[], options: HistoryOptions = {}) {
  const { bold, dim } = options.style ?? plain;
  const { total, shown, visible } = historyWindow(messages, options.limit);
  if (options.terminal) {
    const style = options.terminal.style ?? plainStyle;
    return terminalHistoryRows(thread, total, shown, visible, options).map(row => paint(row, style));
  }
  const title = oneLine(cleanContent(thread.title, options.redact));
  const id = oneLine(cleanContent(thread.id, options.redact));
  const lines = [bold(title + ' · ' + id + ' · ' + total + ' ' + messageCount(total) +
    ' · updated ' + relativeTime(thread.updatedAt, options.now))];
  const hidden = total - shown;
  if (hidden) lines.push(dim('… ' + hidden + ' earlier ' + messageCount(hidden) + ' hidden (use --history or --all)'));
  return lines.concat(renderMessages(visible, options));
}

export function historyJson(thread: Thread, messages: Message[], limit?: number, reasoning = false) {
  const { total, shown, visible } = historyWindow(messages, limit);
  return {
    thread, total, shown,
    messages: visible.map(message => {
      const system = message.role === 'system';
      const metadata = system ? undefined : message.metadata;
      return {
        id: message.id, role: message.role, createdAt: new Date(message.createdAt).toISOString(),
        model: system ? null : model(message), usd: system ? null : usd(message),
        tokens: {
          prompt: metadata?.promptTokens ?? null, completion: metadata?.completionTokens ?? null,
          reasoning: metadata?.reasoningTokens ?? null, total: metadata?.totalTokens ?? null,
        },
        incomplete: metadata?.incomplete === true, error: savedError(message), text: partText(message.parts, 'text'),
        attachments: system ? [] : message.parts.filter(part => part.type === 'file').map(part => ({
          filename: typeof part.filename === 'string' ? part.filename : null,
          mimeType: typeof part.mimeType === 'string' ? part.mimeType
            : typeof part.mediaType === 'string' ? part.mediaType : null,
        })),
        tools: system ? [] : message.parts.filter(part => part.type.startsWith('tool-')).map(part => ({
          name: part.type.slice('tool-'.length), input: part.input ?? null, state: part.state ?? null,
        })),
        ...(reasoning ? { reasoning: system ? '' : partText(message.parts, 'reasoning') } : {}),
        ...(system ? summaryInfo(message) : {}),
      };
    }),
  };
}
