import type { ChatEvent } from '../api/sse.js';
import type { Message, Thread } from '../api/threads.js';
import { renderHistory } from '../render/history.js';
import type { LongWords, Style } from '../render/width.js';
import type { PotSizes, spend } from '../util/estimate.js';
import type { Usage } from '../util/history.js';
import type { ChatInput } from './input.js';
import type { ChatRenderer } from './render.js';

export type Phase = 'idle' | 'preparing' | 'confirming' | 'streaming' | 'accounting' | 'command' | 'closing';
export type Charge = ReturnType<typeof spend>;

/**
 * Every chat write goes through this surface. Line mode adapts ChatRenderer and ChatInput with today's output;
 * the full interface (screen-ui.ts) draws rows into the scrollback above a live region.
 */
export interface ChatUI {
  readonly mode: 'line' | 'full';
  readonly rendered: boolean;
  readonly quiet: boolean;
  readonly longWords: LongWords;
  readonly terminalStyle: Style;
  readonly redact: (text: string) => string;
  readonly warn: (text: string) => void;
  readonly event: (event: ChatEvent) => void;
  safeLine(text: string): string;
  /** The answer width. */
  width(): number;
  /** The window width for column layouts such as /list. */
  columns(): number;
  out(text: string): void;
  /** Raw text from a column printer (/list); full mode splits it into rows. */
  write(text: string): void;
  note(text: string): void;
  diagnostic(text: string, role?: 'error' | 'warning'): void;
  /** A setting changed or was shown; `saved` settings also leave a scrollback row in full mode. */
  setting(text: string, saved?: boolean): void;
  /** A budget question was answered no. */
  notSent(): void;
  activity(label?: string, elapsed?: boolean): void;
  endActivity(): void;
  /** A wait (the request lock, the previous answer). The returned function ends it. */
  waiting(label: string, note: string): () => void;
  /** Callers pass the question without a [y/N] suffix. */
  confirm(question: string, signal: AbortSignal): Promise<boolean>;
  beginAnswer(model: string, reasoning: boolean, needsLines?: () => boolean): void;
  endAnswer(): void;
  thinkingLast(intervals: string[]): void;
  terminalClipboard(text: string): string;
  footer(model: string, usage: Usage | null, durationSec: number, charge: Charge, pots: PotSizes, effort: string): void;
  stopped(usage: Usage | null): void;
  /** The blank row that ends a turn's output. */
  turnEnd(): void;
  history(thread: Thread, messages: Message[], limit: number | undefined, reasoning: boolean, full?: boolean): void;
  /** The send boundary: the user's row (full mode) with the uploaded file names. */
  userMessage(files: string[]): void;
  setBusy(busy: boolean, interrupt?: () => void, canExitWhileBusy?: () => boolean): void;
  setPhase(phase: Phase): void;
  /** Called before every chat transport attempt; throws once the session is closing (full mode). */
  beforeSend(): void;
  /** /clear */
  clearScreen(): void;
  /** The closing session line. */
  session(text: string): void;
}

export class LineUI implements ChatUI {
  readonly mode = 'line';
  input?: ChatInput;
  readonly redact: (text: string) => string;
  readonly warn: (text: string) => void;
  readonly event: (event: ChatEvent) => void;

  constructor(readonly render: ChatRenderer) {
    this.redact = render.redact;
    this.warn = render.warn;
    this.event = render.event;
  }

  get rendered() { return this.render.rendered; }
  get quiet() { return this.render.quiet; }
  get longWords() { return this.render.longWords; }
  get terminalStyle() { return this.render.terminalStyle; }
  safeLine(text: string) { return this.render.safeLine(text); }
  width() { return this.render.width(); }
  columns() { return this.render.io.stdout.columns ?? 100; }
  out(text: string) { this.render.out(text); }
  write(text: string) { this.render.io.stdout.write(text); }
  note(text: string) { this.render.note(text); }
  diagnostic(text: string, role?: 'error' | 'warning') { this.render.diagnostic(text, role); }
  setting(text: string) { this.render.out(this.render.safeLine(text)); }
  notSent() { this.render.out('Not sent.'); }
  activity(label?: string, elapsed?: boolean) { this.render.startSpinner(label, elapsed); }
  endActivity() { this.render.stopSpinner(); }

  waiting(_label: string, note: string) {
    this.render.note(note);
    return () => {};
  }

  confirm(question: string, signal: AbortSignal) {
    return this.input!.confirm(this.render.safeLine(question + ' [y/N] '), signal);
  }

  beginAnswer(model: string, reasoning: boolean, needsLines?: () => boolean) {
    this.render.beginAnswer(model, reasoning, needsLines);
  }

  endAnswer() { this.render.endAnswer(); }
  thinkingLast(intervals: string[]) { this.render.thinkingLast(intervals); }
  terminalClipboard() { return 'Could not copy: no terminal clipboard'; }

  footer(model: string, usage: Usage | null, durationSec: number, charge: Charge, pots: PotSizes) {
    this.render.footer(model, usage, durationSec, charge, pots);
  }

  stopped() { this.render.stopped(); }
  turnEnd() { this.render.io.stderr.write('\n'); }

  history(thread: Thread, messages: Message[], limit: number | undefined, reasoning: boolean, full?: boolean) {
    const render = this.render;
    render.out(renderHistory(thread, messages, { limit, full, reasoning, style: render.terminalStyle, redact: render.redact,
      longWords: render.longWords,
      terminal: render.rendered ? { width: render.width(), style: render.terminalStyle, hint: '/thinking on' } : undefined,
    }).join('\n'));
  }

  userMessage() {}
  setBusy(busy: boolean, interrupt?: () => void, canExitWhileBusy?: () => boolean) {
    this.input?.setBusy(busy, interrupt, canExitWhileBusy);
  }

  setPhase() {}
  beforeSend() {}
  clearScreen() {}
  session(text: string) { this.render.diagnostic(text); }
}
