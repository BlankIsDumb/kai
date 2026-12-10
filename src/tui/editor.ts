import { graphemeWidth, segments as graphemeSegments, span, type Row } from '../render/width.js';

// The full interface's input buffer. Pure: no terminal access. Text is held as grapheme units that are
// recomputed after every edit, so a combining mark or a ZWJ arriving later joins the grapheme before it.

export type Paste = { kind: 'paste'; n: number; text: string; lines: number };
export type Segment = { kind: 'text'; text: string } | Paste;
export type Submission = { display: string; text: string; segments: Segment[] };
type Unit = string | Paste;

export const historySize = 200;
const unsafe = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]/;

export const pasteLabel = (paste: Paste) => '[Pasted text #' + paste.n + ' +' + paste.lines + ' lines]';

const isPaste = (unit: Unit | undefined): unit is Paste => typeof unit === 'object';
const isSpace = (unit: Unit | undefined) => typeof unit === 'string' && /^\s+$/u.test(unit);

export function segmentsText(segments: readonly Segment[]) {
  return segments.map(segment => segment.kind === 'paste' ? segment.text : segment.text).join('');
}

export function segmentsDisplay(segments: readonly Segment[]) {
  return segments.map(segment => segment.kind === 'paste' ? pasteLabel(segment) : segment.text).join('');
}

function toSegments(units: readonly Unit[]): Segment[] {
  const out: Segment[] = [];
  for (const unit of units) {
    if (isPaste(unit)) out.push(unit);
    else if (out.at(-1)?.kind === 'text') (out.at(-1) as { text: string }).text += unit;
    else out.push({ kind: 'text', text: unit });
  }
  return out;
}

function toUnits(segments: readonly Segment[]): Unit[] {
  const units: Unit[] = [];
  for (const segment of segments) {
    if (segment.kind === 'paste') units.push(segment);
    else for (const { segment: grapheme } of graphemeSegments(segment.text)) units.push(grapheme);
  }
  return units;
}

export function submissionOf(segments: readonly Segment[]): Submission {
  const copy = segments.map(segment => ({ ...segment }));
  return { display: segmentsDisplay(copy), text: segmentsText(copy).trim(), segments: copy };
}

// How one visual cell run is shown: text, a dim placeholder, or · for something that can't be drawn.
export type Piece = { text: string; width: number; kind: 'text' | 'paste' | 'hidden'; unit?: number };
export type VisualRow = { pieces: Piece[]; width: number; stops: { pos: number; col: number }[] };

function unitDisplay(unit: Unit, width: number): { text: string; width: number; kind: Piece['kind'] } {
  if (isPaste(unit)) {
    const label = pasteLabel(unit);
    return { text: label, width: label.length, kind: 'paste' };
  }
  if (unsafe.test(unit)) return { text: '·', width: 1, kind: 'hidden' };
  const cells = graphemeWidth(unit);
  if (cells === 0 || cells > width) return { text: '·', width: 1, kind: 'hidden' };
  return { text: unit, width: cells, kind: 'text' };
}

/**
 * Wraps the units to `width` cells, never inside a grapheme. A placeholder wider than the row is broken
 * across rows for display only. With `cursor` at the end of a logical line that exactly fills its last row,
 * an empty continuation row carries the cursor.
 */
export function layoutUnits(units: readonly Unit[], width: number, cursor?: number, endOnRow = false): VisualRow[] {
  width = Math.max(1, width);
  const rows: VisualRow[] = [];
  let row: VisualRow = { pieces: [], width: 0, stops: [] };
  const push = () => { rows.push(row); row = { pieces: [], width: 0, stops: [] }; };
  const wrap = (pos: number) => {
    if (endOnRow && cursor === pos) row.stops.push({ pos, col: row.width });
    push();
  };
  for (let pos = 0; pos <= units.length; pos++) {
    const unit = units[pos];
    if (unit === undefined || unit === '\n') {
      if (row.width >= width && cursor === pos && !endOnRow) {
        push();
        row.stops.push({ pos, col: 0 });
      } else row.stops.push({ pos, col: row.width });
      if (unit === undefined) break;
      push();
      continue;
    }
    const shown = unitDisplay(unit, width);
    if (shown.width <= width) {
      if (row.width + shown.width > width) wrap(pos);
      row.stops.push({ pos, col: row.width });
      row.pieces.push({ ...shown, unit: pos });
      row.width += shown.width;
      continue;
    }
    // Only a placeholder can be wider than a whole row.
    if (row.width) wrap(pos);
    row.stops.push({ pos, col: 0 });
    for (let offset = 0; offset < shown.text.length; offset += width) {
      if (offset) push();
      const text = shown.text.slice(offset, offset + width);
      row.pieces.push({ text, width: text.length, kind: shown.kind, unit: pos });
      row.width += text.length;
    }
  }
  push();
  return rows;
}

export function cursorAt(rows: readonly VisualRow[], pos: number) {
  for (let index = 0; index < rows.length; index++) {
    const stop = rows[index]!.stops.find(stop => stop.pos === pos);
    if (stop) return { row: index, col: stop.col };
  }
  return { row: Math.max(0, rows.length - 1), col: rows.at(-1)?.width ?? 0 };
}

export function rowSpans(row: VisualRow): Row {
  return row.pieces.map(piece => piece.kind === 'text' ? span(piece.text) : span(piece.text, 'dim'));
}

export class Editor {
  private units: Unit[] = [];
  private cursor = 0;
  private history: Segment[][] = [];
  private historyIndex = 0;
  private draft: Unit[] | undefined;
  private goal: number | undefined;
  private endOnRow = false;
  private pasteNumber = 0;

  get empty() { return this.units.length === 0; }
  get position() { return this.cursor; }
  get size() { return this.units.length; }
  get segments(): Segment[] { return toSegments(this.units); }
  get display() { return segmentsDisplay(this.segments); }
  get text() { return segmentsText(this.segments); }

  /** Read-only view in editor units. A paste is an opaque object and breaks a completion token. */
  get completionInput() { return { units: this.units as readonly Unit[], cursor: this.cursor }; }

  replaceText(from: number, to: number, text: string) {
    this.replace(from, to, Array.from(text));
  }

  layout(width: number) {
    const rows = layoutUnits(this.units, width, this.cursor, this.endOnRow);
    return { rows, cursor: cursorAt(rows, this.cursor) };
  }

  private edited() {
    this.goal = undefined;
    this.endOnRow = false;
  }

  // Re-segments the text run around [from, to) after replacing it, and returns the new unit index for
  // `offset` code units into the replacement run.
  private replace(from: number, to: number, inserted: Unit[], cursorAfter: 'end' | 'start' = 'end') {
    let start = from;
    while (start > 0 && typeof this.units[start - 1] === 'string' && this.units[start - 1] !== '\n') start--;
    let end = to;
    while (end < this.units.length && typeof this.units[end] === 'string' && this.units[end] !== '\n') end++;
    const before = this.units.slice(start, from) as string[];
    const after = this.units.slice(to, end) as string[];
    // Rebuild the touched run: text runs are re-segmented, placeholders and newlines stay as units.
    const pieces: Unit[] = [...before, ...inserted, ...after];
    const target = before.join('').length + (cursorAfter === 'end' ? lengthOf(inserted) : 0);
    const rebuilt: Unit[] = [];
    let codeUnits = 0;
    let cursor: number | undefined;
    let text = '';
    const flushText = () => {
      for (const { segment } of graphemeSegments(text)) {
        rebuilt.push(segment);
        codeUnits += segment.length;
        if (cursor === undefined && codeUnits >= target) cursor = rebuilt.length;
      }
      text = '';
    };
    if (target === 0) cursor = 0;
    for (const piece of pieces) {
      if (typeof piece === 'string' && piece !== '\n') { text += piece; continue; }
      flushText();
      rebuilt.push(piece);
      codeUnits += lengthOf([piece]);
      if (cursor === undefined && codeUnits >= target) cursor = rebuilt.length;
    }
    flushText();
    // A large text run can exceed the engine's argument limit for splice().
    this.units = this.units.slice(0, start).concat(rebuilt, this.units.slice(end));
    this.cursor = start + (cursor ?? rebuilt.length);
    this.edited();
  }

  insertText(text: string) {
    if (!text) return;
    const units: Unit[] = [];
    for (const char of text) units.push(char);
    this.replace(this.cursor, this.cursor, units);
  }

  insertNewline() {
    this.replace(this.cursor, this.cursor, ['\n']);
  }

  /** A paste with a newline or tab becomes one placeholder; any other paste is text. */
  insertPaste(text: string) {
    if (!text) return;
    if (!/[\n\t]/.test(text)) return this.insertText(text);
    const paste: Paste = { kind: 'paste', n: ++this.pasteNumber, text, lines: text.split('\n').length };
    this.replace(this.cursor, this.cursor, [paste]);
  }

  backspace() {
    if (this.cursor === 0) return;
    this.replace(this.cursor - 1, this.cursor, []);
  }

  deleteForward() {
    if (this.cursor >= this.units.length) return;
    this.replace(this.cursor, this.cursor + 1, [], 'start');
  }

  left() {
    if (this.cursor > 0) this.cursor--;
    this.edited();
  }

  right() {
    if (this.cursor < this.units.length) this.cursor++;
    this.edited();
  }

  private wordStart(from: number) {
    let pos = from;
    while (pos > 0 && (isSpace(this.units[pos - 1]) || this.units[pos - 1] === '\n')) pos--;
    while (pos > 0 && !isSpace(this.units[pos - 1]) && this.units[pos - 1] !== '\n') pos--;
    return pos;
  }

  private wordEnd(from: number) {
    let pos = from;
    while (pos < this.units.length && (isSpace(this.units[pos]) || this.units[pos] === '\n')) pos++;
    while (pos < this.units.length && !isSpace(this.units[pos]) && this.units[pos] !== '\n') pos++;
    return pos;
  }

  wordLeft() {
    this.cursor = this.wordStart(this.cursor);
    this.edited();
  }

  wordRight() {
    this.cursor = this.wordEnd(this.cursor);
    this.edited();
  }

  deleteWordBack() {
    const start = this.wordStart(this.cursor);
    if (start < this.cursor) this.replace(start, this.cursor, []);
  }

  private lineStart(pos = this.cursor) {
    while (pos > 0 && this.units[pos - 1] !== '\n') pos--;
    return pos;
  }

  private lineEnd(pos = this.cursor) {
    while (pos < this.units.length && this.units[pos] !== '\n') pos++;
    return pos;
  }

  /** Ctrl+A and Ctrl+E: the logical line. */
  lineHome() { this.cursor = this.lineStart(); this.edited(); }
  lineEndKey() { this.cursor = this.lineEnd(); this.edited(); }

  /** Home and End: the visual row. */
  rowHome(width: number) {
    const { rows, cursor } = this.layout(width);
    this.cursor = rows[cursor.row]!.stops[0]?.pos ?? this.cursor;
    this.edited();
  }

  // At a soft wrap, End and Home on the next row can share a logical position.
  // Keep End's cursor on the preceding row until the next edit or move.
  rowEnd(width: number) {
    const { rows, cursor } = this.layout(width);
    const row = rows[cursor.row]!;
    const lastUnit = row.pieces.at(-1)?.unit;
    this.cursor = row.stops.at(-1)?.pos ?? this.cursor;
    if (lastUnit !== undefined) this.cursor = Math.max(this.cursor, lastUnit + 1);
    this.edited();
    this.endOnRow = true;
  }

  killToStart() {
    const start = this.lineStart();
    if (start < this.cursor) this.replace(start, this.cursor, [], 'start');
  }

  killToEnd() {
    const end = this.lineEnd();
    if (end > this.cursor) this.replace(this.cursor, end, [], 'start');
  }

  clear() {
    this.units = [];
    this.cursor = 0;
    this.edited();
  }

  /** Up: the previous visual row, or on the first row the previous history entry. */
  up(width: number) {
    const { rows, cursor } = this.layout(width);
    if (cursor.row > 0) return this.vertical(rows, cursor, cursor.row - 1);
    if (this.historyIndex === 0) return;
    if (this.historyIndex === this.history.length) this.draft = this.units;
    this.historyIndex--;
    this.load(toUnits(this.history[this.historyIndex]!));
  }

  /** Down: the next visual row, or on the last row the next history entry and finally the draft. */
  down(width: number) {
    const { rows, cursor } = this.layout(width);
    if (cursor.row < rows.length - 1) return this.vertical(rows, cursor, cursor.row + 1);
    if (this.historyIndex >= this.history.length) return;
    this.historyIndex++;
    if (this.historyIndex === this.history.length) {
      this.load(this.draft ?? []);
      this.draft = undefined;
    } else this.load(toUnits(this.history[this.historyIndex]!));
  }

  private vertical(rows: VisualRow[], cursor: { row: number; col: number }, target: number) {
    const goal = this.goal ?? cursor.col;
    const step = Math.sign(target - cursor.row);
    // Continuation rows of a paste placeholder have no legal cursor position.
    while (rows[target] && !rows[target]!.stops.length) target += step;
    const stops = rows[target]?.stops;
    if (!stops) return;
    let best = stops[0]!;
    for (const stop of stops) if (stop.col <= goal) best = stop;
    this.cursor = best.pos;
    this.endOnRow = rows[target + 1]?.stops[0]?.pos === best.pos;
    this.goal = goal;
  }

  private load(units: Unit[]) {
    this.units = units.slice();
    this.cursor = this.units.length;
    this.edited();
  }

  /**
   * Enter: a logical line ending in exactly one backslash before the cursor continues on a new line;
   * otherwise a non-empty buffer becomes a submission and the box empties.
   */
  enter(accept?: (submission: Submission) => boolean): Submission | 'continued' | 'refused' | undefined {
    const start = this.lineStart();
    const last = this.units[this.cursor - 1];
    if (this.cursor > start && last === '\\' && this.units[this.cursor - 2] !== '\\') {
      this.replace(this.cursor - 1, this.cursor, ['\n']);
      return 'continued';
    }
    if (!this.units.length) return;
    const submission = submissionOf(toSegments(this.units));
    if (!submission.text) {
      // Like the line prompt, a blank line is dropped.
      this.clear();
      return;
    }
    if (accept && !accept(submission)) return 'refused';
    this.clear();
    this.remember(submission.segments);
    return submission;
  }

  private remember(segments: Segment[]) {
    const last = this.history.at(-1);
    if (!last || segmentsDisplay(last) !== segmentsDisplay(segments) || segmentsText(last) !== segmentsText(segments)) {
      this.history.push(segments.map(segment => ({ ...segment })));
      if (this.history.length > historySize) this.history.shift();
    }
    this.historyIndex = this.history.length;
    this.draft = undefined;
  }

  /**
   * Puts submissions back before the current buffer, in order, separated by newlines (and one newline before a
   * non-empty buffer). The cursor goes to the end of the whole buffer.
   */
  restore(submissions: readonly Submission[]) {
    const units: Unit[] = [];
    for (const submission of submissions) {
      if (units.length) units.push('\n');
      for (const unit of toUnits(submission.segments)) units.push(unit);
    }
    if (!units.length) return;
    this.units = this.units.length ? units.concat('\n', this.units) : units;
    this.cursor = this.units.length;
    this.historyIndex = this.history.length;
    this.draft = undefined;
    this.edited();
  }

}

function lengthOf(units: readonly Unit[]) {
  let length = 0;
  for (const unit of units) length += isPaste(unit) ? 1 : unit.length;
  return length;
}
