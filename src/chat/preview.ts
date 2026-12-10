import { cleanLine, MarkdownParser, redactRow, stripPendingControls, withoutPendingComments,
  type PendingProse } from '../render/markdown.js';
import { lastRelease } from '../render/raw-text.js';
import { StreamRenderer } from '../render/stream.js';
import { span, wrap, type Row } from '../render/width.js';
import { tuning } from '../util/estimate.js';

export const dimRows = (rows: Row[]) => rows.map(row => row.map(piece => span(piece.text, 'dim')));
type StreamOptions = ConstructorParameters<typeof StreamRenderer>[0];
const previewChars = 4000;

export function savedThinkingRows(intervals: string[], options: StreamOptions) {
  return intervals.flatMap((source, index) => {
    const parser = new StreamRenderer(options);
    return [...(index ? [[]] : []), ...dimRows([...parser.pushRows(options.redact?.(source) ?? source), ...parser.endRows()])];
  });
}

export function prosePreview(prose: PendingProse | undefined, width: number, redact: (text: string) => string,
  needsLines: boolean, dim = false): Row[] {
  if (!prose) return [];
  const { prefix, indent } = prose;
  let safe = redact(stripPendingControls(redact(prefix + prose.text)));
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
  if (safe.length <= previewChars) return safe;
  const tail = safe.slice(-previewChars);
  const start = (needsLines ? /\n/u : /[ \t\n]/u).exec(tail);
  return start ? tail.slice(start.index + 1) : '';
}

function thinkingPreview(source: string, options: StreamOptions, needsLines: boolean): Row[] {
  const redact = options.redact ?? ((text: string) => text);
  // Treat CR and CRLF as source breaks, as the streaming parser does before
  // stripping controls from each line.
  const safe = redact(stripPendingControls(redact(source).replace(/\r\n?/gu, '\n')));
  const parser = new StreamRenderer(options);
  return [...dimRows(parser.pushRows(safe)), ...prosePreview(parser.pendingProse(), options.width(), redact, needsLines, true)];
}

export class ThinkingTail {
  private readonly source: string[] = [];
  private length = 0;
  private readonly restarts: number[] = [];
  private readonly tracker: MarkdownParser;
  private cached?: { length: number; key: symbol; width: number; rows: Row[] };

  constructor(private readonly options: StreamOptions) {
    // Arrival-time Markdown state only supplies offsets. All displayed text
    // comes from a fresh replay with the current redactor.
    this.tracker = new MarkdownParser({ ...options, redact: undefined,
      onRestart: offset => this.restarts.push(offset) });
  }

  push(delta: string) {
    this.source.push(delta);
    this.length += delta.length;
    this.tracker.push(delta);
  }

  rows(width: number, key: symbol | undefined, needsLines: () => boolean) {
    const cached = this.cached;
    if (cached && cached.key === key && cached.width === width && cached.length === this.length) return cached.rows;
    // A line boundary inside an open block is not enough. If the cap lands
    // inside one, include its opener so the original closer keeps its meaning.
    const cut = this.length - previewChars;
    let index = this.restarts.length - 1;
    while (index >= 0 && this.restarts[index]! > cut) index--;
    const from = this.restarts[index] ?? 0;
    const rows = thinkingPreview(this.source.join('').slice(from), { ...this.options, width: () => width }, needsLines())
      .slice(-tuning.thinkingRows);
    if (key !== undefined) this.cached = { length: this.length, key, width, rows };
    return rows;
  }
}
