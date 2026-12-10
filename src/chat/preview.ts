import { cleanLine, redactRow, type PendingProse } from '../render/markdown.js';
import { lastRelease } from '../render/raw-text.js';
import { StreamRenderer } from '../render/stream.js';
import { span, wrap, type Row } from '../render/width.js';

export const dimRows = (rows: Row[]) => rows.map(row => row.map(piece => span(piece.text, 'dim')));

export function savedThinkingRows(intervals: string[], options: ConstructorParameters<typeof StreamRenderer>[0]) {
  return intervals.flatMap((source, index) => {
    const parser = new StreamRenderer(options);
    return [...(index ? [[]] : []), ...dimRows([...parser.pushRows(options.redact?.(source) ?? source), ...parser.endRows()])];
  });
}

export function prosePreview(prose: PendingProse | undefined, width: number, redact: (text: string) => string,
  needsLines: boolean, dim = false): Row[] {
  if (!prose) return [];
  const { prefix, indent } = prose;
  let safe = redact(prefix + prose.text);
  if (prefix && safe.startsWith(prefix)) safe = safe.slice(prefix.length);
  if (safe.length > 4000) {
    safe = safe.slice(-4000);
    const start = (needsLines ? /\n/u : /[ \t\n]/u).exec(safe);
    if (!start) return [];
    safe = safe.slice(start.index + 1);
  }
  const end = lastRelease(safe, needsLines);
  if (end < 0) return [];
  const pad = '│ '.repeat(indent.quote) + ' '.repeat(indent.hang);
  return wrap([span(cleanLine(safe.slice(0, end), redact), ...(dim ? ['dim'] as const : []))],
    Math.max(1, width - pad.length), 'break').map(row => redactRow([span(pad, ...(dim ? ['dim'] as const : [])), ...row], redact));
}
