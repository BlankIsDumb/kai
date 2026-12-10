import type { ChatEvent } from '../api/sse.js';
import type { Message, Thread } from '../api/threads.js';
import { KaiError, readObject } from '../errors.js';
import { renderHistoryRows } from '../render/history.js';
import { cleanLine, redactRow, safeMetadata, stripControls, unquote } from '../render/markdown.js';
import { StreamRenderer } from '../render/stream.js';
import { themeStyle, type Theme } from '../render/theme.js';
import { answerWidth, displayWidth, ellipsize, paint, rowText, span, wrap,
  type LongWords, type Row, type Span, type WidthSetting } from '../render/width.js';
import { Editor, pasteLabel, rowSpans, type Submission } from '../tui/editor.js';
import { KeyDecoder, type KeyEvent, type Timers } from '../tui/keys.js';
import { geometry, Screen, splitRow, type Geometry, type LiveFrame } from '../tui/screen.js';
import { tuning, type PotSizes } from '../util/estimate.js';
import { formatPercent, type Usage } from '../util/history.js';
import { formatSize } from '../util/workspace.js';
import { ChatCompletion, insertion } from './completion.js';
import { clipboardText } from './clipboard.js';
import { dimRows, prosePreview, savedThinkingRows } from './preview.js';
import { parseSlash, retryRefusal } from './slash.js';
import type { ChatState } from './turn.js';
import type { Charge, ChatUI, Phase } from './ui.js';
import type { ChatIO } from './input.js';

const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const hint = 'ask anything · / for commands · @ to attach';
const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
const lineControls = /[\x00-\x1f\x7f-\x9f\p{Zl}\p{Zp}]/gu;

type Activity = { label: string; status: string | undefined; timer: boolean; start: number };
type Prompt = { question: string; drawnAt?: number; answer: (yes: boolean) => void };
type Panel = { rows: Row[]; offset: number; shown: number; max: number; drawnAt?: number };
type ThinkingPart = { prefix: string[]; opened?: number; folded: boolean; stream?: StreamRenderer; rows: Row[] };
type DoublePress = { key: 'escape' | 'ctrl-c'; at: number };
export type ScreenUIOptions = {
  redact: (text: string) => string; quiet?: boolean; theme: Theme; longWords: LongWords; widthSetting: WidthSetting;
  timers?: Timers;
  redactOverlap?: (text: string, from: number, to: number) => boolean;
  redactHasLineBreak?: () => boolean;
};

/** Fits spans into `width` cells, cutting the last span that doesn't fit with …. */
function clip(row: Row, width: number): Row {
  const out: Row = [];
  let used = 0;
  for (const piece of row) {
    const cells = displayWidth(piece.text);
    if (used + cells <= width) {
      out.push(piece);
      used += cells;
      continue;
    }
    const rest = width - used;
    if (rest > 0) out.push({ ...piece, text: ellipsize(piece.text, rest) });
    break;
  }
  return out;
}

const rowWidth = (row: Row) => displayWidth(rowText(row));

export class ScreenUI implements ChatUI {
  readonly mode = 'full';
  readonly rendered = true;
  readonly quiet: boolean;
  readonly longWords: LongWords;
  readonly terminalStyle;
  readonly redact: (text: string) => string;
  readonly editor = new Editor();
  private readonly screen: Screen;
  private readonly decoder: KeyDecoder;
  private readonly timers: Timers;
  private readonly widthSetting: WidthSetting;
  private state?: ChatState;
  private completion?: ChatCompletion;
  private panel?: Panel;
  private readonly redactOverlap?: ScreenUIOptions['redactOverlap'];
  private readonly redactHasLineBreak?: () => boolean;
  private phase: Phase = 'idle';
  private command?: { name: string; cancellable: boolean };
  private interrupt?: () => void;
  private canExitWhileBusy?: () => boolean;
  private queued?: Submission;
  private sending?: Submission;
  private prompt?: Prompt;
  private act?: Activity;
  private readonly runningTools = new Map<string, string>();
  private actTimer: unknown;
  private spin = 0;
  private notice?: { text: string; timer: unknown };
  private press?: DoublePress;
  private answer?: {
    stream: StreamRenderer; model: string; needsLines?: () => boolean; showThinking: boolean;
    thinking: Map<string, ThinkingPart>; opened: ThinkingPart[];
  };
  private answerOutput = false;
  private early: Row[] = [];
  private lastBlank = true;
  private boxScroll = 0;
  private sessionLine?: string;
  private started = false;
  private closing = false;
  private closed = false;
  private originalRaw = false;
  onSubmit?: (submission: Submission) => void;
  onExit?: () => void;
  onEof?: () => void;
  onError?: (error: Error) => void;

  constructor(private readonly io: ChatIO, options: ScreenUIOptions) {
    this.redact = options.redact;
    this.redactOverlap = options.redactOverlap;
    this.redactHasLineBreak = options.redactHasLineBreak;
    this.quiet = !!options.quiet;
    this.longWords = options.longWords;
    this.widthSetting = options.widthSetting;
    this.timers = options.timers ?? realTimers;
    this.terminalStyle = themeStyle(options.theme, io.stdout);
    this.screen = new Screen({
      output: io.stdout,
      size: () => ({ columns: io.stdout.columns, rows: io.stdout.rows }),
      paint: row => paint(row, this.terminalStyle),
      redact: this.redact,
      live: geometry => this.compose(geometry),
      timers: this.timers,
      onError: error => this.fail(error),
    });
    this.decoder = new KeyDecoder(event => this.key(event), { timers: this.timers });
  }

  attach(state: ChatState, listCache?: string) {
    this.state = state;
    if (listCache !== undefined) this.completion = new ChatCompletion(state, listCache, this.redact, () => this.screen.invalidate());
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────────────────────────────────

  private readonly restoreSync = () => {
    this.screen.restoreSync();
    try { this.io.stdin.setRawMode?.(this.originalRaw); } catch { /* best effort */ }
  };

  private readonly onData = (chunk: Buffer | string) => this.decoder.write(chunk);
  private readonly onEnd = () => this.decoder.end();
  private readonly onResize = () => {
    if (this.hostGeometry().tier !== 'normal') {
      this.completion?.close();
      this.panel = undefined;
    }
    this.screen.resized();
  };
  private readonly onStreamError = (error: unknown) => this.fail(error);

  private fail(error: unknown) {
    const failure = error instanceof Error ? error : new Error('The terminal failed.');
    if (this.onError) this.onError(failure);
  }

  /** Takes the screen: raw mode, bracketed paste, the window title and the viewport pushed into the scrollback. */
  start() {
    if (this.started) return;
    this.started = true;
    this.originalRaw = this.io.stdin.isRaw === true;
    process.on('exit', this.restoreSync);
    try {
      this.io.stdin.setRawMode?.(true);
      this.screen.start();
      this.io.stdin.on('data', this.onData);
      this.io.stdin.on('end', this.onEnd);
      this.io.stdin.on('error', this.onStreamError);
      this.io.stdout.on('resize', this.onResize);
      // An asynchronous write failure (a closed terminal) fails the session; its teardown falls back to the
      // best-effort restore.
      this.io.stdout.on('error', this.onStreamError);
      this.screen.setTitle(this.title());
    } catch (error) {
      // Give back whatever was taken; the caller reports the error on stderr.
      this.close();
      throw error;
    }
  }

  /** The start header and the hint row (written right after taking the screen; drawn with the first frame). */
  header(text: string) {
    this.append([[span(ellipsize(safeMetadata(text, this.redact), this.screen.size.width), 'dim')]]);
    this.append([[span(ellipsize('/help for commands · Ctrl+J new line · Esc stops an answer · Ctrl+D exits',
      this.screen.size.width), 'dim')]]);
  }

  /**
   * Startup is complete: rows held from before the screen was taken follow the header and history, then the first
   * live-region frame is drawn.
   */
  ready() {
    const early = this.early;
    this.early = [];
    if (early.length) this.append(early);
    this.screen.flushNow();
  }

  /** Startup failed before the screen was taken: early rows go to stderr as plain text. */
  abandon() {
    if (this.started) return;
    for (const row of this.early) this.io.stderr.write(rowText(row) + '\n');
    this.early = [];
  }

  /** The close sequence (idempotent). After it every write is a no-op. */
  close() {
    if (this.closed) return;
    this.closing = true;
    this.closed = true;
    this.phase = 'closing';
    this.completion?.close();
    this.panel = undefined;
    this.stopTimers();
    this.decoder.destroy();
    this.io.stdin.off('data', this.onData);
    this.io.stdin.off('end', this.onEnd);
    this.io.stdin.off('error', this.onStreamError);
    this.io.stdout.off('resize', this.onResize);
    this.io.stdout.off('error', this.onStreamError);
    if (!this.started) return;
    this.io.stdin.pause?.();
    try {
      // Wrapped at word boundaries, so the chat ID to continue with stays whole.
      const final: Row[] = this.sessionLine === undefined ? []
        : wrap([span(safeMetadata(this.sessionLine, this.redact))], this.screen.size.width, 'keep')
          .map(row => redactRow(row, this.redact));
      this.screen.close(final);
    } catch { /* The screen already ran its best-effort restore. */ } finally {
      try { this.io.stdin.setRawMode?.(this.originalRaw); } finally { process.off('exit', this.restoreSync); }
    }
  }

  private stopTimers() {
    if (this.actTimer !== undefined) this.timers.clearTimeout(this.actTimer);
    this.actTimer = undefined;
    if (this.notice) this.timers.clearTimeout(this.notice.timer);
    this.notice = undefined;
    this.act = undefined;
    this.runningTools.clear();
    this.press = undefined;
  }

  /** Stop accepting input and answer an open confirmation as no. */
  beginClosing() {
    this.closing = true;
    this.phase = 'closing';
    this.queued = undefined;
    this.prompt?.answer(false);
    this.screen.invalidate();
  }

  // ── Rows ─────────────────────────────────────────────────────────────────────────────────────────────────

  private append(rows: Row[]) {
    if (this.closed || !rows.length) return;
    const safe = rows.map(row => redactRow(row, this.redact));
    this.lastBlank = !rowText(safe.at(-1)!).trim();
    if (!this.started) {
      this.early.push(...safe);
      return;
    }
    this.screen.append(safe);
  }

  private lines(text: string, styles: Span['styles'] = []) {
    return text.split('\n').map(line => line ? [{ text: line, styles }] : [] as Row);
  }

  width() {
    return answerWidth(this.screen.size.width, this.widthSetting);
  }

  columns() {
    return this.screen.size.width;
  }

  safeLine(text: string) {
    return this.redact(stripControls(this.redact(text)).replace(lineControls, ' '));
  }

  private metadata(text: string) {
    return safeMetadata(text, this.redact);
  }

  out(text: string) {
    this.endActivity();
    // Column layouts (leading spaces) keep their shape; a long prose line wraps at word boundaries.
    const width = this.screen.size.width;
    this.append(this.lines(text).flatMap(row => {
      const line = rowText(row);
      return displayWidth(line) > width && !/^\s/u.test(line) ? wrap(row, width, 'keep') : [row];
    }));
  }

  write(text: string) {
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    this.endActivity();
    this.append(lines.map(line => line ? [span(line)] : []));
  }

  private boundary() {
    if (this.answer) this.answerRows(this.answer.stream.boundaryRows());
  }

  note(text: string) {
    this.endActivity();
    this.boundary();
    this.append(wrap([span(this.metadata(text), 'dim')], this.width(), this.longWords));
    this.hold();
  }

  diagnostic(text: string, role?: 'error' | 'warning') {
    this.endActivity();
    this.boundary();
    const row = role ? [span(this.metadata(text), role)] : [span(this.metadata(text))];
    this.append(wrap(row, this.width(), this.longWords));
    this.hold();
  }

  readonly warn = (text: string) => {
    if (!this.quiet) this.diagnostic('kai: ' + text, 'warning');
  };

  setting(text: string, saved = false) {
    this.showNotice(this.safeLine(text));
    if (saved) this.out(this.safeLine(text));
  }

  notSent() {
    this.showNotice('Not sent');
  }

  showNotice(text: string, ms = tuning.noticeMs) {
    if (this.closed) return;
    if (this.notice) this.timers.clearTimeout(this.notice.timer);
    const notice = { text, timer: undefined as unknown };
    notice.timer = this.timers.setTimeout(() => {
      if (this.notice === notice) this.notice = undefined;
      this.screen.invalidate();
    }, ms);
    this.notice = notice;
    this.screen.invalidate();
  }

  // ── Activity ─────────────────────────────────────────────────────────────────────────────────────────────

  private tick() {
    if (this.actTimer !== undefined) this.timers.clearTimeout(this.actTimer);
    this.actTimer = undefined;
    if ((!this.act && !this.runningTools.size && !this.visibleThinking()) || this.closed) return;
    this.actTimer = this.timers.setTimeout(() => {
      this.spin++;
      this.screen.invalidate();
      this.tick();
    }, 100);
  }

  activity(status?: string, elapsed = false) {
    this.endActivity();
    if (this.closed) return;
    this.act = { label: status === undefined ? 'thinking' : this.metadata(status), status, timer: elapsed || status === undefined,
      start: Date.now() };
    this.spin = 0;
    this.tick();
    this.screen.invalidate();
  }

  endActivity() {
    if (!this.act) return;
    this.act = undefined;
    this.tick();
    this.screen.invalidate();
  }

  waiting(label: string) {
    const before = this.act;
    const wait: Activity = { label, status: label, timer: true, start: Date.now() };
    this.act = wait;
    this.tick();
    this.screen.invalidate();
    return () => {
      if (this.act !== wait) return;
      this.act = before;
      this.tick();
      this.screen.invalidate();
    };
  }

  private hold() {
    const holding = this.answer?.stream.holding;
    const status = holding === 'maths' ? 'drawing maths' : holding ? 'drawing a table' : undefined;
    if (status && this.act?.status !== status) this.activity(status);
    else if (!status && (this.act?.status === 'drawing a table' || this.act?.status === 'drawing maths')) this.endActivity();
  }

  // ── Answers ──────────────────────────────────────────────────────────────────────────────────────────────

  beginAnswer(model: string, reasoning: boolean, needsLines?: () => boolean) {
    this.answerOutput = false;
    this.answer = { model, needsLines, showThinking: reasoning, thinking: new Map(), opened: [], stream: new StreamRenderer({
      width: () => this.width(), style: this.terminalStyle, reasoning, hint: '/thinking on', redact: this.redact,
      longWords: this.longWords,
    }) };
    if (!this.act) this.activity();
  }

  private answerRows(rows: Row[]) {
    if (!rows.length) return;
    this.endActivity();
    this.answerOutput = true;
    this.append(rows);
  }

  endAnswer() {
    if (!this.answer) return;
    try {
      this.foldThinking();
      this.answerRows(this.answer.stream.endRows());
    } finally {
      this.answer = undefined;
      this.screen.invalidate();
      if (this.runningTools.size) {
        this.runningTools.clear();
        this.tick();
        this.screen.invalidate();
      }
      this.hold();
    }
  }

  thinkingLast(intervals: string[]) {
    this.append(savedThinkingRows(intervals, { width: () => this.width(), style: this.terminalStyle,
      reasoning: true, hint: '/thinking on', redact: this.redact, longWords: this.longWords }));
  }

  terminalClipboard(text: string) {
    const bytes = Buffer.from(clipboardText(text, this.redact), 'utf8');
    if (bytes.length > 100_000) return "Too long for the terminal's clipboard";
    this.screen.sendClipboard(bytes);
    return "Sent to the terminal's clipboard (not confirmed)";
  }

  private visibleThinking() {
    const parts = this.answer?.opened;
    if (!parts) return;
    for (let i = parts.length - 1; i >= 0; i--) if (!parts[i]!.folded) return parts[i];
  }

  private thinkingDelta(id: string, delta: string) {
    const answer = this.answer!;
    let part = answer.thinking.get(id);
    if (!part) answer.thinking.set(id, part = { prefix: [], folded: false, rows: [] });
    if (part.folded) return;
    if (part.opened === undefined) {
      if (answer.showThinking) part.prefix.push(delta);
      if (!/[\p{L}\p{N}]/u.test(delta)) return;
      part.opened = Date.now();
      answer.opened.push(part);
      if (answer.showThinking) {
        part.stream = new StreamRenderer({ width: () => this.width(), style: this.terminalStyle,
          reasoning: true, hint: '/thinking on', redact: this.redact, longWords: this.longWords });
        delta = part.prefix.join('');
        part.prefix = [];
      }
      this.tick();
    }
    if (part.stream) part.rows = [...part.rows, ...dimRows(part.stream.pushRows(delta))].slice(-tuning.thinkingRows);
    this.screen.invalidate();
  }

  private foldThinking(id?: string) {
    const answer = this.answer;
    if (!answer) return;
    const parts = id === undefined ? answer.opened : [answer.thinking.get(id)];
    let changed = false;
    for (const part of parts) {
      if (!part || part.folded) continue;
      part.folded = true;
      part.stream = undefined;
      part.rows = [];
      part.prefix = [];
      if (part.opened === undefined) continue;
      changed = true;
      if (answer.showThinking) {
        const seconds = Math.max(0, Math.floor((Date.now() - part.opened) / 1000));
        this.append([[span('· thought for ' + seconds + ' s', 'dim')]]);
      }
    }
    if (changed) {
      this.tick();
      this.screen.invalidate();
    }
  }

  readonly event = (event: ChatEvent) => {
    if (this.closed) return;
    if (event.type === 'tool-start' || event.type === 'tool-end') {
      if (!this.answer) return;
      if (event.type === 'tool-start') {
        this.foldThinking();
        this.runningTools.set(event.toolCallId, event.name);
      }
      else this.runningTools.delete(event.toolCallId);
      this.tick();
      this.screen.invalidate();
      return;
    }
    if (this.answer) {
      if (event.type === 'reasoning') { this.thinkingDelta(event.id, event.delta); return; }
      if (event.type === 'reasoning-end') { this.foldThinking(event.id); return; }
      if (event.type === 'model') this.answer.model = event.modelUsed;
      if (event.type === 'text' || event.type === 'text-end') {
        if (event.type === 'text' && event.delta) this.foldThinking();
        const stream = this.answer.stream;
        this.answerRows(event.type === 'text' ? stream.pushRows(event.delta) : stream.textEndRows());
        this.hold();
        this.screen.invalidate();
        return;
      }
    }
    if (event.type === 'tool') {
      const path = readObject(event.input)?.path ?? readObject(event.output)?.path;
      this.note('· ' + event.name + (typeof path === 'string' ? ' ' + path : ''));
    }
  };

  private footerGap() {
    if (this.answerOutput) this.append([[]]);
  }

  footer(model: string, usage: Usage | null, durationSec: number, charge: Charge, pots: PotSizes, effort: string) {
    const usd = usage?.usd;
    const split: string[] = [];
    if (charge.over === 0) {
      if (charge.daily > 0) split.push(formatPercent(charge.daily / pots.dailyUsd * 100) + ' of today');
      if (charge.weekly > 0) split.push(formatPercent(charge.weekly / pots.weeklyUsd * 100) + ' of the week');
    }
    const base = this.metadata(model) + ' · ' + effort + ' · ' + Math.max(0, Math.round(durationSec)) + ' s · ' +
      (usd == null ? 'cost unknown' : usd.toFixed(4) + ' USD');
    const extras = [split.length && usd != null ? ' · ≈' + split.join(' + ') : '',
      usage?.totalTokens == null ? '' : ' · ' + usage.totalTokens + ' tok'].filter(Boolean);
    const width = this.width();
    while (extras.length && displayWidth(base + extras.join('')) > width) extras.pop();
    this.endActivity();
    this.boundary();
    this.footerGap();
    this.append([[span(base + extras.join(''), 'dim')]]);
  }

  stopped(usage: Usage | null) {
    this.endActivity();
    this.footerGap();
    const text = usage?.usd != null
      ? '(stopped · ' + usage.usd.toFixed(4) + ' USD so far — the site may still finish and bill this answer)'
      : '(stopped — the site may still finish and bill this answer)';
    this.append(wrap([span(text, 'dim')], this.width(), this.longWords));
  }

  turnEnd() {
    this.append([[]]);
  }

  history(thread: Thread, messages: Message[], limit: number | undefined, reasoning: boolean, full?: boolean) {
    this.endActivity();
    this.append(renderHistoryRows(thread, messages, { limit, full, reasoning, redact: this.redact, longWords: this.longWords,
      terminal: { width: this.width(), hint: '/thinking on' } }));
  }

  /** The user's rows at the send boundary; the pending row goes in the same frame. */
  userMessage(files: string[]) {
    const submission = this.sending;
    this.sending = undefined;
    if (!submission) return;
    const width = Math.max(1, this.width() - 2);
    const lines: Row[] = [[]];
    for (const piece of this.submissionRow(submission)) {
      piece.text.split('\n').forEach((line, index) => {
        if (index) lines.push([]);
        const clean = cleanLine(line, this.redact);
        if (clean) lines.at(-1)!.push({ ...piece, text: clean });
      });
    }
    while (lines.length > 1 && !rowText(lines[0]!).trim()) lines.shift();
    while (lines.length > 1 && !rowText(lines.at(-1)!).trim()) lines.pop();
    const rows: Row[] = this.lastBlank ? [] : [[]];
    for (const line of lines) {
      for (const row of wrap(line, width, this.longWords)) rows.push([span('▌', 'user'), span(' '), ...row]);
    }
    for (const name of files) {
      rows.push([span('▌', 'user'), span(' '), span('· attached ' + this.metadata(name), 'dim')]);
    }
    rows.push([]);
    this.append(rows);
  }

  // ── Dispatcher hooks ─────────────────────────────────────────────────────────────────────────────────────

  setBusy(busy: boolean, interrupt?: () => void, canExitWhileBusy?: () => boolean) {
    this.interrupt = busy ? interrupt : undefined;
    this.canExitWhileBusy = busy ? canExitWhileBusy : undefined;
  }

  setPhase(phase: Phase) {
    if (this.closing && phase !== 'closing') return;
    if (phase !== 'command') this.command = undefined;
    if (phase !== this.phase) {
      this.press = undefined;
      this.completion?.close();
      this.panel = undefined;
    }
    this.phase = phase;
    this.screen.invalidate();
  }

  commandPhase(name: string, cancellable: boolean) {
    this.setPhase('command');
    this.command = { name, cancellable };
  }

  /** The submission being prepared (a message, never a slash command). */
  pending(submission: Submission | undefined) {
    this.sending = submission;
    this.screen.invalidate();
  }

  private hostGeometry() {
    return geometry(this.io.stdout.columns ?? 80, this.io.stdout.rows ?? 24);
  }

  showPanel(rows: Row[], queueWillDrain: boolean) {
    if (this.closed) return;
    if (queueWillDrain || this.hostGeometry().tier !== 'normal' || this.phase !== 'idle') {
      this.append(rows);
      return;
    }
    this.completion?.close();
    this.panel = { rows, offset: 0, shown: 0, max: 0 };
    this.screen.invalidate();
  }

  private panelKey(event: KeyEvent) {
    const panel = this.panel;
    if (!panel || !this.screen.hasCurrentFrame(panel.drawnAt)) return false;
    if (event.type === 'key') {
      const delta = { up: -1, down: 1, pageup: -panel.shown, pagedown: panel.shown };
      if (event.name === 'up' || event.name === 'down' || event.name === 'pageup' || event.name === 'pagedown') {
        panel.offset = Math.min(panel.max, Math.max(0, panel.offset + delta[event.name]));
        return true;
      }
      if (event.name === 'ctrl-c' || event.name === 'ctrl-d') {
        this.panel = undefined;
        return false;
      }
    }
    this.panel = undefined;
    return true;
  }

  takeQueued() {
    const queued = this.queued;
    this.queued = undefined;
    this.screen.invalidate();
    return queued;
  }

  restore(submissions: Submission[], keptQueued: boolean) {
    if (this.closed || !submissions.length) return;
    this.editor.restore(submissions);
    if (keptQueued) this.showNotice('queued message kept');
    this.screen.invalidate();
  }

  beforeSend() {
    if (this.closing) throw new KaiError('INTERRUPTED', 'Stopped.');
  }

  clearScreen() {
    this.screen.clear();
  }

  session(text: string) {
    this.sessionLine = text;
  }

  /** Abort what is running (the turn, its rereads or a cancellable command). */
  interruptCurrent() {
    this.interrupt?.();
  }

  // ── Confirmations ────────────────────────────────────────────────────────────────────────────────────────

  async confirm(question: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (this.closing) return false;
    const previous = this.phase;
    try {
      return await new Promise<boolean>((resolve, reject) => {
        const abort = () => {
          this.prompt = undefined;
          reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        this.prompt = {
          question: this.metadata(question),
          answer: yes => {
            signal.removeEventListener('abort', abort);
            this.prompt = undefined;
            resolve(yes);
          },
        };
        this.setPhase('confirming');
        // Take ownership of the keys now, but arm normal answers only after a
        // frame containing this prompt has reached the stream at the current geometry.
        try {
          this.screen.flushNow();
        } catch (error) {
          signal.removeEventListener('abort', abort);
          reject(error);
        }
      });
    } finally {
      this.prompt = undefined;
      if (!this.closing) this.setPhase(previous);
      this.screen.invalidate();
    }
  }

  private confirmKey(event: KeyEvent) {
    const prompt = this.prompt!;
    // Abort first, so an attachment's "no" can't continue preparing the send.
    if (event.type === 'key' && (event.name === 'ctrl-c' || event.name === 'ctrl-d')) {
      this.interrupt?.();
      prompt.answer(false);
      if (event.name === 'ctrl-d') this.onExit?.();
      return true;
    }
    if (!this.screen.hasCurrentFrame(prompt.drawnAt)) return false;
    if (event.type === 'text') {
      const first = event.text[0]!;
      if (first === 'y' || first === 'Y') prompt.answer(true);
      else if (first === 'n' || first === 'N') prompt.answer(false);
      else return false;
      return true;
    }
    if (event.type !== 'key') return false;
    switch (event.name) {
      case 'enter': case 'escape':
        prompt.answer(false);
        return true;
      default:
        return false;
    }
  }

  // ── Keys ─────────────────────────────────────────────────────────────────────────────────────────────────

  private key(event: KeyEvent): boolean {
    if (this.closed) return true;
    if (event.type === 'eof') {
      this.onEof?.();
      return true;
    }
    if (this.closing) return false;
    if (this.prompt && this.phase === 'confirming') return this.confirmKey(event);
    if (this.panelKey(event) || this.popupKey(event)) {
      this.screen.invalidate();
      return false;
    }
    const width = this.textWidth();
    switch (event.type) {
      case 'text': this.editor.insertText(event.text); break;
      case 'paste': this.editor.insertPaste(event.text); break;
      case 'key':
        switch (event.name) {
          case 'enter': this.enter(); break;
          case 'newline': this.editor.insertNewline(); break;
          case 'backspace': this.editor.backspace(); break;
          case 'delete': this.editor.deleteForward(); break;
          case 'left': if (event.ctrl || event.alt) this.editor.wordLeft(); else this.editor.left(); break;
          case 'right': if (event.ctrl || event.alt) this.editor.wordRight(); else this.editor.right(); break;
          case 'home': this.editor.rowHome(width); break;
          case 'end': this.editor.rowEnd(width); break;
          case 'up': this.editor.up(width); break;
          case 'down': this.editor.down(width); break;
          case 'ctrl-a': this.editor.lineHome(); break;
          case 'ctrl-e': this.editor.lineEndKey(); break;
          case 'ctrl-u': this.editor.killToStart(); break;
          case 'ctrl-k': this.editor.killToEnd(); break;
          case 'ctrl-w': this.editor.deleteWordBack(); break;
          case 'ctrl-l': this.screen.redraw(); break;
          case 'escape': this.escape(); break;
          case 'ctrl-c': this.ctrlC(); break;
          case 'ctrl-d': this.ctrlD(); break;
          default: break;
        }
    }
    if (this.screen.size.tier === 'normal' && !this.closing && this.phase !== 'confirming') {
      this.completion?.update(this.editor.completionInput);
    }
    this.screen.invalidate();
    return false;
  }

  private popupKey(event: KeyEvent) {
    const popup = this.completion;
    if (!popup || event.type !== 'key' || this.screen.size.tier !== 'normal') return false;
    const input = this.editor.completionInput;
    if (event.name === 'escape' && popup.active) {
      popup.dismiss(input);
      return true;
    }
    if (!popup.active) {
      if (event.name === 'tab') { popup.update(input, true); return true; }
      return false;
    }
    if (event.name === 'up' || event.name === 'down' || event.name === 'shift-tab') {
      if (!popup.open) return false;
      popup.move(event.name === 'down' ? 1 : -1);
      return true;
    }
    if (event.name !== 'enter' && event.name !== 'tab') return false;
    const pick = popup.pick(generation => this.screen.hasCurrentFrame(generation));
    if (pick.kind === 'none') return event.name === 'tab';
    if (pick.kind === 'refuse') {
      this.showNotice("Can't insert that here");
      return true;
    }
    if (event.name === 'tab' && !popup.single) {
      popup.move(1);
      return true;
    }
    const text = insertion(pick);
    const { from, to } = pick.target;
    if (pick.entry.action === 'run' && this.busy) {
      this.busyCommandNotice();
      return true;
    }
    const expanded = input.units.map(unit => typeof unit === 'string' ? unit : unit.text);
    const before = expanded.slice(0, from).join('');
    const prospective = before + text + expanded.slice(to).join('');
    if (this.refuseRetry(prospective)) return true;
    if (this.redactOverlap?.(prospective, before.length, before.length + text.length)) {
      this.showNotice("Can't insert that here");
      return true;
    }
    this.editor.replaceText(from, to, text);
    if (pick.entry.action === 'run') {
      popup.close();
      this.enter();
    } else popup.update(this.editor.completionInput, pick.entry.action === 'folder');
    return true;
  }

  private textWidth() {
    const geometry = this.screen.size;
    return geometry.tier === 'minimal' ? Math.max(1, geometry.width - 2) : Math.max(1, geometry.width - 6);
  }

  private get busy() {
    return this.phase !== 'idle';
  }

  private enter() {
    if (!this.busy) {
      const result = this.editor.enter(submission => !this.refuseRetry(submission.text));
      if (typeof result === 'object') this.onSubmit?.(result);
      return;
    }
    const result = this.editor.enter(submission => {
      if (parseSlash(submission.text).kind === 'command') {
        this.busyCommandNotice();
        return false;
      }
      if (this.queued) {
        this.showNotice('one message is already queued');
        return false;
      }
      return true;
    });
    if (typeof result === 'object') this.queued = result;
  }

  private refuseRetry(text: string) {
    if (!this.state || !/^\s*\/retry\s*$/iu.test(text)) return false;
    const refusal = retryRefusal(this.state);
    if (!refusal) return false;
    this.showNotice(refusal);
    return true;
  }

  private busyCommandNotice() {
    this.showNotice(this.phase === 'command' && this.command ? 'wait for /' + this.command.name + ' to finish'
      : 'finish the answer first');
  }

  private doublePress(key: DoublePress['key'], prompt: string, action: () => void) {
    const now = Date.now();
    if (this.press?.key === key && now - this.press.at <= tuning.keyNoticeMs) {
      this.press = undefined;
      if (this.notice) {
        this.timers.clearTimeout(this.notice.timer);
        this.notice = undefined;
      }
      action();
      return;
    }
    this.press = { key, at: now };
    this.showNotice(prompt, tuning.keyNoticeMs);
  }

  private pullBack() {
    const queued = this.queued!;
    this.queued = undefined;
    this.editor.restore([queued]);
  }

  private commandBusy() {
    const command = this.command;
    if (command?.cancellable) this.interrupt?.();
    else this.showNotice('wait for /' + (command?.name ?? 'the command') + ' to finish');
  }

  private escape() {
    switch (this.phase) {
      case 'preparing': case 'streaming':
        if (this.queued) this.pullBack();
        else this.doublePress('escape', 'Press Esc again to stop', () => this.interrupt?.());
        return;
      case 'accounting':
        if (this.queued) this.pullBack();
        else this.interrupt?.();
        return;
      case 'command':
        if (this.queued && this.command?.name !== 'copy') this.pullBack();
        else this.commandBusy();
        return;
      default:
        return;
    }
  }

  private ctrlC() {
    if (!this.editor.empty) {
      this.editor.clear();
      this.press = undefined;
      return;
    }
    switch (this.phase) {
      case 'idle':
        this.doublePress('ctrl-c', 'Press Ctrl+C again to exit', () => this.onExit?.());
        return;
      case 'preparing': case 'streaming':
        this.doublePress('ctrl-c', 'Press Ctrl+C again to stop', () => this.interrupt?.());
        return;
      case 'accounting':
        this.escape();
        return;
      case 'command':
        this.commandBusy();
        return;
      default:
        return;
    }
  }

  private ctrlD() {
    if (!this.editor.empty) {
      this.editor.deleteForward();
      return;
    }
    switch (this.phase) {
      case 'idle':
        this.onExit?.();
        return;
      case 'preparing': case 'streaming':
        this.showNotice('Esc stops the answer first');
        return;
      case 'accounting':
        if (this.canExitWhileBusy?.()) this.onExit?.();
        else this.showNotice('Esc stops the answer first');
        return;
      case 'command':
        this.showNotice(this.command?.cancellable ? 'Esc cancels /' + this.command.name + ' first'
          : 'wait for /' + (this.command?.name ?? 'the command') + ' to finish');
        return;
      default:
        return;
    }
  }

  // ── The live region ──────────────────────────────────────────────────────────────────────────────────────

  private title() {
    const title = this.state?.title.trim() ? unquote(safeMetadata(this.state.title, this.redact)) : 'new chat';
    const text = this.redact(stripControls(ellipsize('kai · ' + title, 60)).replace(/[\x00-\x1f\x7f-\x9f]/g, ''));
    return text;
  }

  private submissionRow(submission: Submission): Row {
    // Match secrets against the entire display, including across text, placeholder and line boundaries.
    return redactRow(submission.segments.map(segment => segment.kind === 'paste'
      ? span(pasteLabel(segment), 'dim') : span(segment.text)), this.redact);
  }

  private previewRow(prefix: string, submission: Submission, width: number): Row {
    const lines = rowText(this.submissionRow(submission)).split('\n');
    while (lines.length > 1 && !lines[0]!.trim()) lines.shift();
    const extra = lines.length - 1;
    const suffix = extra > 0 ? ' +' + extra + (extra === 1 ? ' line' : ' lines') : '';
    const first = this.safeLine(lines[0]!.trim());
    const room = Math.max(1, width - displayWidth(prefix) - displayWidth(suffix));
    return clip([span(prefix + ellipsize(first, room) + suffix, 'dim')], width);
  }

  private activityRow(width: number): Row | undefined {
    const tool = Array.from(this.runningTools.values()).at(-1);
    if (tool !== undefined) {
      return clip([span(frames[this.spin % frames.length]!, 'user'), span(' using ' + this.metadata(tool), 'dim')], width);
    }
    const thinking = this.visibleThinking();
    if (thinking?.opened !== undefined && !this.answer?.showThinking) {
      const seconds = Math.floor((Date.now() - thinking.opened) / 1000);
      return clip([span(frames[this.spin % frames.length]!, 'user'), span(' thinking ' + seconds + 's', 'dim')], width);
    }
    const act = this.act;
    if (!act) return;
    const seconds = Math.floor((Date.now() - act.start) / 1000);
    const label = ' ' + act.label + (act.timer ? ' ' + seconds + 's' : '');
    return clip([span(frames[this.spin % frames.length]!, 'user'), span(label, 'dim')], width);
  }

  private stagedRow(width: number): Row | undefined {
    const staged = this.state?.staged;
    if (!staged?.length) return;
    const names = staged.map(file => this.safeLine(file.name + ' (' + formatSize(file.size) + ')')).join(' · ');
    return clip([span('attached: ' + names, 'dim')], width);
  }

  private statusRow(width: number, overlay?: Row): Row {
    const state = this.state;
    if (!state) return [];
    const sep = span('  │  ', 'frame');
    const percent = (value: number) => Number.isFinite(value) ? formatPercent(value) : '?';
    const model = this.safeLine(state.model);
    const effort = [span(' · ' + state.effort, 'dim')];
    const web = [span(' · web ' + (state.web ? 'on' : 'off'), 'dim')];
    let quota: Row = [sep, span('today ', 'dim'), span(percent(state.dailyRemaining)), span(' · week ', 'dim'),
      span(percent(state.weeklyRemaining))];
    const notice = this.notice?.text;
    let right: Row = notice ? [sep, span(notice, 'notice')]
      : overlay ? [sep, ...overlay] : [sep, span((state.usdMicros / 1e6).toFixed(4) + ' USD this session', 'dim')];
    const tokens = state.tokens > 0 ? [span(' · ' + (state.tokens < 1000 ? state.tokens + ' tok'
      : (state.tokens / 1000).toFixed(1) + 'k tok'), 'dim')] : [];
    let parts = { effort, web, tokens: notice || overlay ? [] : tokens };
    const assemble = (name: string): Row => [span(' ' + name, 'user'), ...parts.effort, ...parts.web, ...quota, ...right,
      ...parts.tokens];
    const fits = () => rowWidth(assemble(model)) <= width;
    const drops: (() => void)[] = notice || overlay
      ? [() => { parts = { ...parts, web: [] }; }, () => { parts = { ...parts, effort: [] }; }, () => { quota = []; }]
      : [() => { parts = { ...parts, tokens: [] }; }, () => { right = []; }, () => { parts = { ...parts, web: [] }; },
        () => { parts = { ...parts, effort: [] }; }];
    for (const drop of drops) {
      if (fits()) break;
      drop();
    }
    if (!fits() && notice) right = clip(right, Math.max(6, width - displayWidth(' ' + model) - 1));
    if (!fits() && !notice && overlay && rowWidth(right) + 2 > width) return clip(overlay, width);
    if (fits()) return assemble(model);
    const rest = rowWidth(assemble('')) - 1;
    const cut = ellipsize(model, Math.max(1, width - 1 - rest));
    return clip(assemble(cut), width);
  }

  private promptRows(question: string, width: number, max: number): Row[] {
    const build = (text: string) => wrap([span(text), span(' [y/N]', 'dim')], width, 'break');
    let text = question;
    let rows = build(text);
    while (rows.length > max && text) {
      const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(part => part.segment);
      text = graphemes.slice(0, Math.max(0, graphemes.length - Math.max(1, Math.ceil(graphemes.length / 8)))).join('');
      rows = build(text.trimEnd() + '…');
    }
    return rows.slice(0, max);
  }

  private panelFrame(width: number, space: number) {
    const panel = this.panel;
    if (!panel || space <= 0) return;
    const height = Math.min(20, space);
    const rule = height > 1;
    const physical = panel.rows.flatMap(row => wrap(redactRow(row, this.redact), width, 'break')
      .flatMap(row => splitRow(redactRow(row, this.redact), width).map(part => part.row)));
    const shown = height - Number(rule);
    const max = Math.max(0, physical.length - shown);
    const offset = Math.min(panel.offset, max);
    const rows = physical.slice(offset, offset + shown);
    if (rule) rows.unshift([span('─'.repeat(width), 'frame')]);
    return { rows, max, onDraw: (generation: number) => {
      if (this.panel !== panel) return;
      Object.assign(panel, { shown, max, offset, drawnAt: generation });
    } };
  }

  private compose(g: Geometry): LiveFrame {
    if (this.closed) return { rows: [] };
    const title = this.title();
    if (g.tier === 'none') return { rows: [], title };
    const prompt = this.prompt;
    const onDraw = prompt && ((generation: number) => {
      if (this.prompt === prompt) prompt.drawnAt = generation;
    });
    const width = g.width;
    if (g.tier === 'minimal') {
      const status = redactRow(this.statusRow(width), this.redact);
      if (this.prompt) {
        const row = redactRow(clip([span('[y/N] ', 'dim'), span(this.prompt.question)], width), this.redact);
        return { rows: [row, status], cursor: { row: 0, col: Math.min(width, rowWidth(row)) }, onDraw, title };
      }
      const { rows, cursor } = this.editor.layout(Math.max(1, width - 2));
      const row: Row = this.editor.empty ? [span('> ', 'user'), ...clip([span(hint, 'dim')], width - 2)]
        : [span('> ', 'user'), ...rowSpans(rows[cursor.row]!)];
      return { rows: [row, status], cursor: { row: 0, col: Math.min(width - 1, 2 + cursor.col) }, title };
    }

    const text = Math.max(1, width - 6);
    const optional: { kind: 'activity' | 'pending' | 'queued' | 'staged'; row: Row }[] = [];
    const activity = this.activityRow(width);
    if (activity) optional.push({ kind: 'activity', row: activity });
    if (this.sending) optional.push({ kind: 'pending', row: this.previewRow('sending: ', this.sending, width) });
    if (this.queued) optional.push({ kind: 'queued', row: this.previewRow('queued: ', this.queued, width) });
    const staged = this.stagedRow(width);
    if (staged) optional.push({ kind: 'staged', row: staged });

    let content: Row[];
    let cursorRow: number | undefined;
    let cursorCol = 0;
    let visible: number;
    const max = g.rows - 3;
    if (this.prompt) {
      content = this.promptRows(this.prompt.question, Math.max(1, width - 4), 8);
    } else {
      const layout = this.editor.layout(text);
      content = layout.rows.map(rowSpans);
      cursorRow = layout.cursor.row;
      cursorCol = layout.cursor.col;
    }
    visible = Math.min(8, content.length);
    const count = () => 3 + visible + optional.length;
    const drop = (kind: string) => {
      const index = optional.findIndex(item => item.kind === kind);
      if (index >= 0) optional.splice(index, 1);
    };
    if (count() > max) drop('staged');
    if (count() > max && optional.some(item => item.kind === 'pending') && optional.some(item => item.kind === 'queued')) {
      drop('queued');
    }
    if (count() > max) drop('activity');
    if (count() > max) visible = Math.max(1, max - 3 - optional.length);
    while (count() > max && optional.length) optional.pop();
    const previewRoom = Math.min(tuning.previewRows, Math.max(0, max - count()));
    const answer = this.answer;
    const thinking = answer?.showThinking ? this.visibleThinking() : undefined;
    let preview: Row[] = [];
    if (answer && previewRoom && !this.redactHasLineBreak?.()) {
      const available = answerWidth(width, this.widthSetting);
      if (thinking) {
        preview = [...thinking.rows.map(row => redactRow(row, this.redact)),
          ...prosePreview(thinking.stream?.pendingProse(), available, this.redact, !!answer.needsLines?.(), true)]
          .slice(-Math.min(previewRoom, tuning.thinkingRows));
      } else preview = prosePreview(answer.stream.pendingProse(), available, this.redact, !!answer.needsLines?.()).slice(-previewRoom);
    }

    // A question taller than the room left is cut with … so its [y/N] stays visible.
    if (this.prompt && content.length > visible) content = this.promptRows(this.prompt.question, Math.max(1, width - 4), visible);

    // Keep the cursor's row inside the window.
    let first = 0;
    if (cursorRow !== undefined) {
      let scroll = this.boxScroll;
      if (cursorRow < scroll) scroll = cursorRow;
      if (cursorRow >= scroll + visible) scroll = cursorRow - visible + 1;
      first = Math.max(0, Math.min(scroll, content.length - visible));
    } else first = 0;
    const shown = this.prompt ? content.slice(0, visible) : content.slice(first, first + visible);

    const frame = (text: string) => span(text, 'frame');
    const rows: Row[] = [...preview, ...optional.map(item => redactRow(item.row, this.redact))];
    rows.push([frame('╭' + '─'.repeat(Math.max(0, width - 2)) + '╮')]);
    shown.forEach((row, index) => {
      if (this.prompt) {
        const safe = redactRow(row, this.redact);
        rows.push([frame('│ '), ...safe, span(' '.repeat(Math.max(0, width - 4 - rowWidth(safe)))), frame(' │')]);
        return;
      }
      // The editor's own text is not redacted: it is the user's input, and the cursor maps onto it.
      const lead = first + index === 0 ? span('> ', 'user') : span('  ');
      const body = this.editor.empty ? clip([span(hint, 'dim')], text) : row;
      rows.push([frame('│ '), lead, ...body, span(' '.repeat(Math.max(0, text - rowWidth(body)))), frame(' │')]);
    });
    rows.push([frame('╰' + '─'.repeat(Math.max(0, width - 2)) + '╯')]);
    const space = g.rows - rows.length - 1;
    const panel = this.panelFrame(width, space);
    const popup = this.prompt || panel ? undefined : this.completion?.frame(width, space);
    const keys = panel ? [...(panel.max ? [span('↑↓'), span(' scroll · ', 'dim')] : []), span('any key'), span(' to close', 'dim')]
      : popup ? [span('↑↓ tab'), span(' move · ', 'dim'), span('enter'), span(' pick · ', 'dim'),
        span('esc'), span(' close', 'dim')] : undefined;
    rows.push(redactRow(this.statusRow(width, keys), this.redact));
    let cursor: LiveFrame['cursor'];
    if (this.prompt) {
      const last = shown.length - 1;
      cursor = { row: preview.length + optional.length + 1 + last, col: Math.min(width - 2, 2 + rowWidth(shown[last] ?? [])) };
    } else if (cursorRow !== undefined) {
      cursor = { row: preview.length + optional.length + 1 + (cursorRow - first), col: 4 + cursorCol };
    }
    return { rows, cursor, title, overlay: panel?.rows ?? popup?.rows, onOverlayDraw: panel?.onDraw ?? popup?.onDraw, onDraw: generation => {
      if (cursorRow !== undefined) this.boxScroll = first;
      onDraw?.(generation);
    } };
  }
}
