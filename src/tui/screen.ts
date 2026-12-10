import { redactRow } from '../render/markdown.js';
import { graphemeWidth, rowText, segments, type Row, type Span } from '../render/width.js';
import type { Timers } from './keys.js';

// The full interface's writer. Finished rows go to the terminal's normal scrollback; only a live region at the
// bottom of the viewport is redrawn. Every drawn row is positioned absolutely and cleared first. Line feeds
// scroll at the last viewport row or reset soft-wrap metadata during a resize.

export type Tier = 'normal' | 'minimal' | 'none';
export type Geometry = { rows: number; columns: number; width: number; tier: Tier };
export type LiveFrame = {
  rows: Row[]; cursor?: { row: number; col: number }; title?: string;
  overlay?: Row[];
  onDraw?: (generation: number) => void;
  onOverlayDraw?: (generation: number, rows: readonly Row[]) => void;
};
type Physical = { id: number; start: number; row: Row; logical: Row };
type WriteCallback = (error?: Error | null) => void;
type Output = { write(data: string, callback?: WriteCallback): unknown };

export const SYNC_ON = '\x1b[?2026h';
export const SYNC_OFF = '\x1b[?2026l';
export const HIDE_CURSOR = '\x1b[?25l';
export const SHOW_CURSOR = '\x1b[?25h';
export const PUSH_TITLE = '\x1b[22;0t';
export const POP_TITLE = '\x1b[23;0t';
export const PASTE_ON = '\x1b[?2004h';
export const PASTE_OFF = '\x1b[?2004l';
const CLEAR_ROW = '\x1b[2K';
const controls = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const maxModelRows = 500;
const clearViewport = Symbol('clear viewport');
const rowRange = (first: number, last: number) => Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => first + i);

const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Layout tiers by viewport size: the box and status bar; one input row and the status bar; nothing. */
export function geometry(columns: number, rows: number): Geometry {
  columns = Math.max(1, Math.floor(columns || 0));
  rows = Math.max(1, Math.floor(rows || 0));
  const tier: Tier = rows <= 2 || columns < 20 ? 'none' : rows < 8 ? 'minimal' : 'normal';
  return { rows, columns, width: Math.max(1, columns - 1), tier };
}

/**
 * Splits a logical row into physical rows of at most `width` cells at grapheme boundaries, keeping all content.
 * A grapheme wider than the whole row (or a control character) is drawn as ·. `start` is the code-unit offset of
 * each physical row in the logical row's text.
 */
export function splitRow(row: Row, width: number): { start: number; row: Row }[] {
  width = Math.max(1, width);
  const out: { start: number; row: Row }[] = [];
  let current: Span[] = [];
  let used = 0;
  let start = 0;
  let pieceIndex = 0;
  let pieceOffset = 0;
  let lastPiece = -1;
  for (const { segment, index } of segments(rowText(row))) {
    const cells = graphemeWidth(segment);
    const replace = controls.test(segment) || cells > width;
    const shownWidth = replace ? 1 : cells;
    if (used + shownWidth > width && used > 0) {
      out.push({ start, row: current });
      current = [];
      lastPiece = -1;
      used = 0;
      start = index;
    }
    // Decide the physical row for the whole grapheme, then copy its styled pieces.
    for (let remaining = segment.length; remaining > 0;) {
      const piece = row[pieceIndex]!;
      const take = Math.min(remaining, piece.text.length - pieceOffset);
      const text = replace ? (remaining === segment.length && take > 0 ? '·' : '')
        : piece.text.slice(pieceOffset, pieceOffset + take);
      if (text) {
        if (lastPiece === pieceIndex) current.at(-1)!.text += text;
        else current.push(piece.styles?.length ? { text, styles: piece.styles } : { text });
        lastPiece = pieceIndex;
      }
      remaining -= take;
      pieceOffset += take;
      if (pieceOffset === piece.text.length) {
        pieceIndex++;
        pieceOffset = 0;
      }
    }
    used += shownWidth;
  }
  out.push({ start, row: current });
  return out;
}

/** The part of a row from a code-unit offset of its text. */
export function sliceRow(row: Row, from: number): Row {
  if (from <= 0) return row;
  const out: Row = [];
  let offset = 0;
  for (const piece of row) {
    const end = offset + piece.text.length;
    if (end > from) out.push({ ...piece, text: piece.text.slice(Math.max(0, from - offset)) });
    offset = end;
  }
  return out;
}

export type ScreenOptions = {
  output: Output;
  size: () => { columns?: number; rows?: number };
  paint: (row: Row) => string;
  redact?: (text: string) => string;
  live: (geometry: Geometry) => LiveFrame;
  timers?: Timers;
  now?: () => number;
  frameMs?: number;
  resizeMs?: number;
  onError?: (error: unknown) => void;
};

export class Screen {
  private readonly timers: Timers;
  private readonly now: () => number;
  private readonly frameMs: number;
  private readonly resizeMs: number;
  private geometry: Geometry;
  // Keep the latest 500 logical rows and any older rows still in the viewport.
  private model = new Map<number, Row>();
  private nextId = 0;
  // The physical conversation rows in the viewport, top-aligned from row 1.
  private viewport: Physical[] = [];
  private padding = 0;
  private liveHeight = 0;
  private pending: (Row | typeof clearViewport)[] = [];
  private painted?: ReturnType<Screen['footprint']>;
  private submitted?: ReturnType<Screen['footprint']> & { failed: boolean };
  private submittedGeneration?: number;
  private overlay: Row[] | undefined;
  private overlayDrawn = 0;
  private overlayChanged = false;
  private title: string | undefined;
  private titleShown: string | undefined;
  private frameTimer: unknown;
  private resizeTimer: unknown;
  private lastFrame = -Infinity;
  private resizeGeneration = 0;
  private resizing = false;
  private composing = false;
  private invalid = false;
  private started = false;
  private closed = false;
  private restored = false;

  constructor(private readonly options: ScreenOptions) {
    this.timers = options.timers ?? realTimers;
    this.now = options.now ?? (() => Date.now());
    this.frameMs = options.frameMs ?? 16;
    this.resizeMs = options.resizeMs ?? 100;
    this.geometry = this.measure();
  }

  get isClosed() { return this.closed; }
  get size() { return this.geometry; }
  hasCurrentFrame(generation?: number) {
    return generation === this.resizeGeneration && generation === this.painted?.generation &&
      !this.resizing && !this.invalid && this.geometryMatches();
  }

  private measure() {
    const size = this.options.size();
    return geometry(size.columns ?? 80, size.rows ?? 24);
  }

  private geometryMatches() {
    const { rows, columns } = this.measure();
    return rows === this.geometry.rows && columns === this.geometry.columns;
  }

  /** Takes the screen: the current viewport is pushed into the scrollback untouched (nothing is erased). */
  start() {
    if (this.started || this.closed) return;
    this.started = true;
    this.viewport = [];
    this.liveHeight = 0;
    let out: string;
    do {
      this.geometry = this.measure();
      const { rows } = this.geometry;
      this.padding = rows;
      out = PUSH_TITLE + PASTE_ON + SYNC_ON + HIDE_CURSOR + this.at(rows, 1) + '\n'.repeat(rows) + SYNC_OFF;
    } while (!this.geometryMatches());
    this.submit(out, this.resizeGeneration);
  }

  append(rows: readonly Row[]) {
    if (this.closed) return;
    for (const row of rows) this.pending.push(row);
    this.schedule();
  }

  /** The live region's content changed. */
  invalidate() {
    if (this.closed) return;
    this.schedule();
  }

  sendClipboard(bytes: Buffer) {
    if (this.started && !this.closed) this.write('\x1b]52;c;' + bytes.toString('base64') + '\x07');
  }

  setTitle(title: string) {
    if (this.closed) return;
    this.title = title;
    if (!this.composing && title !== this.titleShown) this.schedule();
  }

  openOverlay(rows: readonly Row[]) {
    if (this.closed) return;
    this.overlay = rows.slice();
    this.overlayChanged = true;
    this.schedule();
  }

  closeOverlay() {
    if (!this.overlay) return;
    this.overlay = undefined;
    this.schedule();
  }

  /** /clear: the viewport (after the frame is cleared) goes to the scrollback; the model is kept. */
  clear() {
    if (this.closed || !this.started) return;
    // During a resize, the clear waits in the same stream as the appends.
    this.pending.push(clearViewport);
    this.overlay = undefined;
    this.flushNow();
  }

  private pushViewport() {
    let out = this.restoreOverlay() + this.clearLive();
    const { rows } = this.geometry;
    out += this.at(rows, 1) + '\n'.repeat(rows);
    this.viewport = [];
    this.padding = rows - this.liveHeight;
    return out;
  }

  /** Ctrl+L: repaint the viewport from the model and redraw the live region. */
  redraw() {
    if (this.closed || !this.started) return;
    this.invalid = true;
    this.flushNow();
  }

  resized() {
    if (this.closed || !this.started) return;
    this.resizeGeneration++;
    this.invalid = true;
    this.resizing = true;
    this.cancelFrame();
    if (this.resizeTimer !== undefined) this.timers.clearTimeout(this.resizeTimer);
    this.resizeTimer = this.timers.setTimeout(() => {
      this.resizeTimer = undefined;
      this.resizing = false;
      this.overlay = undefined;
      this.flushScheduled();
    }, this.resizeMs);
  }

  /** Draws now (not coalesced). */
  flushNow() {
    if (this.closed || !this.started || this.resizing) return;
    this.cancelFrame();
    if (this.submittedGeneration === this.resizeGeneration && !this.geometryMatches()) {
      this.resized();
      return;
    }
    const composed = this.composeAtCurrentSize(() => this.frame());
    if (!composed) {
      if (!this.resizing) this.resized();
      return;
    }
    const { generation, frame: { out, live, title, drawnOverlay } } = composed;
    this.trimModel();
    this.submit(SYNC_ON + HIDE_CURSOR + out, generation, () => {
      if (this.closed || generation !== this.resizeGeneration) return;
      live.onDraw?.(generation);
      if (drawnOverlay?.length === live.overlay?.length && drawnOverlay?.length) live.onOverlayDraw?.(generation, drawnOverlay);
    });
    this.titleShown = title;
  }

  private composeAtCurrentSize<T>(compose: () => T) {
    const generation = this.resizeGeneration;
    const { geometry, viewport, padding, liveHeight, pending, nextId, overlay, overlayDrawn, overlayChanged } = this;
    const viewLength = viewport.length;
    // A resize can redact model rows outside the saved viewport.
    const model = this.invalid ? new Map(this.model) : undefined;
    const frame = compose();
    if (generation === this.resizeGeneration && this.geometryMatches()) return { frame, generation };

    // No bytes were submitted. Keep the pre-frame viewport and pending
    // appends (including /clear) so the resize can compose them again.
    if (model) this.model = model;
    viewport.length = viewLength;
    if (!model) {
      for (let id = nextId; id < this.nextId; id++) this.model.delete(id);
      if (overlayDrawn) for (const part of viewport) this.model.set(part.id, part.logical);
    }
    this.geometry = geometry;
    this.viewport = viewport;
    this.padding = padding;
    this.liveHeight = liveHeight;
    this.pending = pending;
    this.nextId = nextId;
    this.overlay = overlay;
    this.overlayDrawn = overlayDrawn;
    this.overlayChanged = overlayChanged;
    this.invalid = true;
  }

  private schedule() {
    if (!this.started || this.closed || this.resizing || this.frameTimer !== undefined) return;
    const wait = Math.max(0, this.lastFrame + this.frameMs - this.now());
    this.frameTimer = this.timers.setTimeout(() => {
      this.frameTimer = undefined;
      this.flushScheduled();
    }, wait);
  }

  private flushScheduled() {
    try {
      this.flushNow();
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private footprint(generation: number) {
    // Scrolling, repainting and late redaction replace the viewport array.
    // Keep the frame's length so later appends stay out too.
    return { geometry: this.geometry, liveHeight: this.liveHeight, overlayHeight: this.overlayDrawn,
      viewport: this.viewport, conversationHeight: this.viewport.length, generation };
  }

  private cancelFrame() {
    if (this.frameTimer !== undefined) this.timers.clearTimeout(this.frameTimer);
    this.frameTimer = undefined;
  }

  private submit(data: string, generation: number, onDraw?: () => void) {
    const footprint = { ...this.footprint(generation), failed: false };
    this.submitted = footprint;
    try {
      this.write(data, error => {
        if (error) footprint.failed = true;
        else {
          this.painted = footprint;
          onDraw?.();
        }
      });
      this.submittedGeneration = generation;
    } catch (error) {
      footprint.failed = true;
      throw error;
    }
  }

  private write(data: string, callback?: WriteCallback) {
    this.lastFrame = this.now();
    try {
      this.options.output.write(data, callback);
    } catch (error) {
      // The terminal may not have what kai thinks it has: repaint everything on the next frame.
      this.invalid = true;
      throw error;
    }
  }

  private at(row: number, column: number) {
    return '\x1b[' + row + ';' + column + 'H';
  }

  private draw(y: number, row: Row | undefined) {
    return this.at(y, 1) + CLEAR_ROW + (row?.length ? this.options.paint(row) : '');
  }

  private physical(row: Row): Physical[] {
    // The registry may have changed while this logical row was buffered.
    row = redactRow(row, this.options.redact);
    const id = this.nextId++;
    this.model.set(id, row);
    return splitRow(row, this.geometry.width).map(part => ({ id, ...part, logical: row }));
  }

  private trimModel() {
    const first = this.viewport[0]?.id ?? Infinity;
    for (const id of this.model.keys()) {
      if (this.model.size <= maxModelRows || id >= first) break;
      this.model.delete(id);
    }
  }

  // Scroll by s: the top s viewport rows enter the terminal's scrollback.
  private scroll(s: number) {
    if (s <= 0) return '';
    const out = this.restoreOverlay() + this.clearLive() + this.at(this.geometry.rows, 1) + '\n'.repeat(s);
    this.viewport = this.viewport.slice(s);
    return out;
  }

  private clearLive() {
    let out = '';
    const { rows } = this.geometry;
    for (let y = rows - this.liveHeight + 1; y <= rows; y++) out += this.at(y, 1) + CLEAR_ROW;
    return out;
  }

  private restoreRows(ys: number[], viewport: Physical[], { rows: height, width }: Geometry, bestEffort = false) {
    let out = '';
    let updated = viewport;
    const draw = (y: number, row?: Row) => {
      try {
        out += this.draw(y, row);
      } catch (error) {
        if (!bestEffort) throw error;
        out += this.at(y, 1) + CLEAR_ROW;
      }
    };
    for (let i = 0; i < ys.length;) {
      const y = ys[i]!;
      const part = viewport[y - 1];
      if (!part) {
        draw(y);
        i++;
        continue;
      }
      const { id, logical } = part;
      let first = y;
      let last = y;
      while (viewport[first - 2]?.id === id) first--;
      while (last < height && viewport[last]?.id === id) last++;
      try {
        // The start may be in the middle of a logical row after scrolling.
        const safe = redactRow(logical, this.options.redact);
        const start = this.redactedOffset(logical, safe, viewport[first - 1]!.start);
        const split = splitRow(sliceRow(safe, start), width);
        if (safe !== logical) {
          // A shorter split can move the suffix above the overlay. Repaint
          // the whole footprint, leaving its unused screen rows blank.
          const end = rowText(safe).length;
          for (let line = first; line <= last; line++) {
            const next = split[line - first];
            draw(line, next?.row);
            if (!bestEffort) {
              // Confirmed and in-flight frames can still reference the old array.
              if (updated === viewport) updated = viewport.slice();
              updated[line - 1] = { id, logical: safe, start: next ? start + next.start : end, row: next?.row ?? [] };
            }
          }
          if (!bestEffort) this.model.set(id, safe);
          while (i < ys.length && ys[i]! <= last) i++;
          continue;
        }
        while (i < ys.length && ys[i]! <= last) {
          const line = ys[i++]!;
          draw(line, split[line - first]?.row);
        }
      } catch (error) {
        if (!bestEffort) throw error;
        while (i < ys.length && ys[i]! <= last) draw(ys[i++]!);
      }
    }
    if (!bestEffort) this.viewport = updated;
    return out;
  }

  private redactedOffset(original: Row, safe: Row, offset: number) {
    if (!offset || safe === original || !this.options.redact) return offset;
    // The viewport can start inside a newly registered match. Stop at the replacement.
    const prefix = this.options.redact(rowText(original).slice(0, offset));
    let from = 0;
    for (const { segment, index } of segments(rowText(safe))) {
      if (!prefix.startsWith(segment, index)) break;
      from = index + segment.length;
    }
    return from;
  }

  private restoreOverlay() {
    if (!this.overlayDrawn) return '';
    const bottom = this.geometry.rows - this.liveHeight;
    const out = this.restoreRows(rowRange(bottom - this.overlayDrawn + 1, bottom), this.viewport, this.geometry);
    this.overlayDrawn = 0;
    return out;
  }

  private drawOverlay(overlay: Row[]) {
    const bottom = this.geometry.rows - this.liveHeight;
    const height = Math.min(overlay.length, bottom);
    let out = '';
    const shown = overlay.slice(overlay.length - height)
      .map(row => splitRow(redactRow(row, this.options.redact), this.geometry.width)[0]!.row);
    shown.forEach((row, index) => {
      out += this.draw(bottom - height + 1 + index, row);
    });
    this.overlayDrawn = height;
    return { out, shown };
  }

  // Appends rows in batches of at most rows − L: into the padding when it has room, else scrolling first.
  private appendPhysical(rows: Physical[]) {
    let out = '';
    let index = 0;
    while (index < rows.length) {
      const room = Math.max(1, this.geometry.rows - this.liveHeight);
      const batch = rows.slice(index, index + room);
      index += batch.length;
      const b = batch.length;
      if (b <= this.padding) {
        const top = this.viewport.length + 1;
        batch.forEach((row, k) => { out += this.draw(top + k, row.row); });
        this.padding -= b;
      } else {
        out += this.scroll(b - this.padding);
        const top = this.geometry.rows - this.liveHeight - b + 1;
        batch.forEach((row, k) => { out += this.draw(top + k, row.row); });
        this.padding = 0;
      }
      this.viewport.push(...batch);
    }
    return out;
  }

  private flushPending() {
    const pending = this.pending;
    this.pending = [];
    let out = '';
    let batch: Physical[] = [];
    for (const row of pending) {
      if (row === clearViewport) {
        out += this.appendPhysical(batch) + this.pushViewport();
        batch = [];
      } else {
        for (const part of this.physical(row)) batch.push(part);
      }
    }
    return out + this.appendPhysical(batch);
  }

  // Moves the live region to a new height: growth takes padding first and scrolls for the rest; a shrink adds
  // padding (the released rows are cleared).
  private resizeLive(height: number) {
    const g = height - this.liveHeight;
    if (!g) return '';
    let out = this.restoreOverlay();
    if (g > 0) {
      const take = Math.min(this.padding, g);
      this.padding -= take;
      if (g > take) out += this.scroll(g - take);
    } else {
      const { rows } = this.geometry;
      for (let y = rows - this.liveHeight + 1; y <= rows - height; y++) out += this.at(y, 1) + CLEAR_ROW;
      this.padding -= g;
    }
    this.liveHeight = height;
    return out;
  }

  // Repaints the viewport's own rows top-aligned at the current geometry; rows that no longer fit are appended
  // so the oldest scroll into the scrollback.
  private repaint(live: LiveFrame) {
    const first = this.viewport[0];
    const ids = [...this.model.keys()];
    const rows: Physical[] = [];
    const redact = this.options.redact;
    if (first) {
      for (const id of ids) {
        if (id < first.id) continue;
        const original = this.model.get(id)!;
        const row = redactRow(original, redact);
        const from = this.redactedOffset(original, row, id === first.id ? first.start : 0);
        if (redact && row !== original) {
          this.model.set(id, row);
        }
        for (const part of splitRow(sliceRow(row, from), this.geometry.width)) {
          rows.push({ id, start: from + part.start, row: part.row, logical: row });
        }
      }
    }
    const { rows: height } = this.geometry;
    const area = Math.max(0, height - live.rows.length);
    let out = '';
    const shown = rows.slice(0, area);
    shown.forEach((row, index) => { out += this.draw(index + 1, row.row); });
    for (let y = shown.length + 1; y <= height; y++) out += this.at(y, 1) + CLEAR_ROW;
    this.viewport = shown;
    this.liveHeight = live.rows.length;
    this.padding = area - shown.length;
    this.overlayDrawn = 0;
    if (rows.length > shown.length) out += this.appendPhysical(rows.slice(shown.length));
    return out;
  }

  private repaintAtCurrentSize(live: LiveFrame) {
    // Windows Terminal's EL2 keeps the stored wrap flag. A hard CRLF clears
    // it, and the last one scrolls a blank row into the existing history.
    const reset = this.submittedGeneration !== this.resizeGeneration
      ? this.at(1, 1) + (CLEAR_ROW + '\r\n').repeat(this.geometry.rows) : '';
    return reset + this.repaint(live);
  }

  private frame() {
    let out = '';
    const repaint = this.invalid;
    if (repaint) this.geometry = this.measure();
    this.composing = true;
    let live: LiveFrame;
    try {
      live = this.options.live(this.geometry);
    } finally {
      this.composing = false;
    }
    if (repaint) {
      this.invalid = false;
      out += this.repaintAtCurrentSize(live);
    }
    const height = Math.min(live.rows.length, this.geometry.rows);
    const overlay = this.geometry.tier === 'normal' && height ? live.overlay ?? this.overlay : undefined;
    // A closed or changed overlay, or rows arriving under it: put the covered rows back first.
    if (this.overlayDrawn && (!overlay || live.overlay || this.overlayChanged || this.pending.length)) out += this.restoreOverlay();
    this.overlayChanged = false;
    out += this.resizeLive(height);
    out += this.flushPending();
    const top = this.geometry.rows - height + 1;
    live.rows.slice(0, height).forEach((row, index) => {
      out += this.draw(top + index, splitRow(row, this.geometry.width)[0]!.row);
    });
    let drawnOverlay: Row[] | undefined;
    if (overlay?.length && !this.overlayDrawn) {
      const drawn = this.drawOverlay(overlay);
      out += drawn.out;
      if (live.overlay === overlay) drawnOverlay = drawn.shown;
    }
    const title = live.title ?? this.title;
    if (title !== undefined && title !== this.titleShown) {
      out += '\x1b]0;' + title + '\x07';
    }
    const cursor = live.cursor && height ? this.at(top + live.cursor.row, live.cursor.col + 1) + SHOW_CURSOR : '';
    return { out: out + cursor + SYNC_OFF, live, title, drawnOverlay };
  }

  /**
   * The close sequence's screen part: flush committed rows, cancel frames, close any overlay and clear the live
   * region, write the final rows (the session line), put the cursor at column 1 of the row after the last written
   * row, end synchronized output, show the cursor, pop the title and disable bracketed paste. Idempotent.
   */
  close(finalRows: readonly Row[] = []) {
    if (this.closed) return;
    this.cancelFrame();
    if (this.resizeTimer !== undefined) this.timers.clearTimeout(this.resizeTimer);
    this.resizeTimer = undefined;
    if (!this.started) {
      this.closed = true;
      return;
    }
    try {
      this.resizing = false;
      if (!this.geometryMatches()) {
        this.resizeGeneration++;
        this.invalid = true;
      }
      let composed = this.composeAtCurrentSize(() => this.closeFrame(finalRows));
      while (!composed) {
        this.resizeGeneration++;
        composed = this.composeAtCurrentSize(() => this.closeFrame(finalRows));
      }
      this.closed = true;
      this.write(composed.frame, error => {
        if (error) this.restoreSync();
        else this.restored = true;
      });
    } catch (error) {
      this.closed = true;
      this.restoreSync();
      throw error;
    }
  }

  private closeFrame(finalRows: readonly Row[]) {
    let out = SYNC_ON + HIDE_CURSOR;
    if (this.invalid) {
      this.invalid = false;
      this.geometry = this.measure();
      out += this.repaintAtCurrentSize({ rows: [] });
    }
    out += this.flushPending();
    out += this.restoreOverlay();
    this.overlay = undefined;
    out += this.resizeLive(0);
    for (const row of finalRows) this.pending.push(row);
    out += this.flushPending();
    return out + this.cursorAfterLast() + SYNC_OFF + SHOW_CURSOR + POP_TITLE + PASTE_OFF;
  }

  private cursorAfterLast(rows = this.geometry.rows, conversationHeight = this.viewport.length) {
    const next = conversationHeight + 1;
    if (next <= rows) return this.at(next, 1);
    // The viewport is full: open a fresh row below the last one.
    return this.at(rows, 1) + '\n';
  }

  /**
   * Best-effort synchronous restore (the exit hook, a failed write): clear the live region's rows, put the cursor
   * below the last conversation row, end synchronized output, show the cursor, pop the title and disable
   * bracketed paste. Raw mode is the caller's.
   */
  restoreSync() {
    this.closed = true;
    this.cancelFrame();
    if (this.resizeTimer !== undefined) this.timers.clearTimeout(this.resizeTimer);
    this.resizeTimer = undefined;
    if (!this.started || this.restored) return;
    this.restored = true;
    // A submitted frame may be on screen before its callback. Repair the
    // rows used by either frame, but a failed write cannot supply conversation rows.
    const geometry = this.measure();
    const { rows } = geometry;
    const footprint = this.submitted?.failed ? this.painted : this.submitted ?? this.painted;
    let out = SYNC_OFF;
    if (this.submitted || this.painted) {
      const affected = new Set<number>();
      for (const frame of [this.painted, this.submitted]) {
        if (!frame) continue;
        const bottom = frame.geometry.rows;
        for (const y of rowRange(bottom - frame.liveHeight - frame.overlayHeight + 1, Math.min(rows, bottom))) {
          affected.add(y);
        }
      }
      out += this.restoreRows([...affected].sort((a, b) => a - b),
        footprint?.viewport.slice(0, footprint.conversationHeight) ?? [], geometry, true);
    }
    out += this.cursorAfterLast(rows, footprint?.conversationHeight ?? 0) + SHOW_CURSOR + POP_TITLE + PASTE_OFF;
    try {
      this.options.output.write(out);
    } catch { /* Nothing more can be done for the terminal. */ }
  }
}
