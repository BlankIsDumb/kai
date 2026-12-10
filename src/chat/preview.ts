import { cleanLine, redactRow, stripPendingControls, withoutPendingComments, type PendingProse } from '../render/markdown.js';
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
  let safe = redact(stripPendingControls(prefix + prose.text));
  if (prefix && safe.startsWith(prefix)) safe = safe.slice(prefix.length);
  const visible = withoutPendingComments(safe);
  if (visible === undefined) return [];
  if (visible !== safe) safe = redact(visible);
  safe = capPreview(safe, needsLines);
  const end = lastRelease(safe, needsLines);
  if (end < 0) return [];
  const pad = prose.padding ?? '│ '.repeat(indent.quote) + ' '.repeat(indent.hang);
  return wrap([span(cleanLine(safe.slice(0, end), redact), ...(dim ? ['dim'] as const : []))],
    Math.max(1, width - pad.length), 'break').map(row => redactRow([span(pad, ...(dim ? ['dim'] as const : [])), ...row], redact));
}

// The caller must redact the whole source before calling this. A secret can
// straddle the cut, including the delimiter used to discard a partial word.
function capPreview(safe: string, needsLines: boolean) {
  if (safe.length <= 4000) return safe;
  const tail = safe.slice(-4000);
  const start = (needsLines ? /\n/u : /[ \t\n]/u).exec(tail);
  return start ? tail.slice(start.index + 1) : '';
}

export function thinkingPreview(source: string, options: ConstructorParameters<typeof StreamRenderer>[0],
  needsLines: boolean): Row[] {
  const redact = options.redact ?? ((text: string) => text);
  // Treat CR and CRLF as source breaks, as the streaming parser does before
  // stripping controls from each line.
  const safe = capPreview(redact(stripPendingControls(source.replace(/\r\n?/gu, '\n'))), needsLines);
  const parser = new StreamRenderer(options);
  return [...dimRows(parser.pushRows(safe)), ...prosePreview(parser.pendingProse(), options.width(), redact, needsLines, true)];
}
