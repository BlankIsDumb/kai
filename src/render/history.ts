import type { Message, MessagePart, Thread } from '../api/threads.js';
import { readObject } from '../errors.js';
import { formatUsd } from '../util/history.js';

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
  const plain = safe.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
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

function partText(parts: MessagePart[], type: 'text' | 'reasoning') {
  return parts.flatMap(part => part.type === type && typeof part.text === 'string' && part.text ? [part.text] : []).join('\n');
}

function toolLine(part: MessagePart, redact: RenderOptions['redact']) {
  const input = readObject(part.input);
  const paths = input?.paths;
  const arg = typeof input?.path === 'string' ? input.path
    : Array.isArray(paths) && paths.every(path => typeof path === 'string') ? paths.join(', ') : '';
  const state = typeof part.state === 'string' && part.state !== 'output-available' ? ' (' + part.state + ')' : '';
  return oneLine(cleanContent('· ' + part.type.slice('tool-'.length) + (arg ? ' ' + arg : '') + state, redact));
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
      } else if (!user && part.type.startsWith('tool-')) {
        lines.push(dim(toolLine(part, options.redact)));
      } else if (!user && options.reasoning && part.type === 'reasoning' && typeof part.text === 'string') {
        const reasoning = cleanContent(part.text, options.redact);
        if (reasoning.trim()) lines.push(dim('  ' + reasoning.replaceAll('\n', '\n  ')));
      }
    }
    if (!user && message.metadata?.incomplete === true) lines.push(dim('(cut off at the output limit)'));
  }
  return lines;
}

export function renderHistory(thread: Thread, messages: Message[], options: RenderOptions & { limit?: number } = {}) {
  const { bold, dim } = options.style ?? plain;
  const { total, shown, visible } = historyWindow(messages, options.limit);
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
        incomplete: metadata?.incomplete === true, text: partText(message.parts, 'text'),
        tools: system ? [] : message.parts.filter(part => part.type.startsWith('tool-')).map(part => ({
          name: part.type.slice('tool-'.length), input: part.input ?? null, state: part.state ?? null,
        })),
        ...(reasoning ? { reasoning: system ? '' : partText(message.parts, 'reasoning') } : {}),
        ...(system ? summaryInfo(message) : {}),
      };
    }),
  };
}
