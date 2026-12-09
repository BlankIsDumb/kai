import type { ChatEvent } from '../api/sse.js';
import { readObject } from '../errors.js';
import { safeMetadata } from '../render/markdown.js';
import { RawTextBuffer } from '../render/raw-text.js';
import { StreamRenderer } from '../render/stream.js';
import { hasColor, themeStyle, type Theme } from '../render/theme.js';
import { answerHeader, ellipsize, plainStyle, usableWidth, type LongWords } from '../render/width.js';
import type { PotSizes, spend } from '../util/estimate.js';
import { formatPercent, formatUsd, type Usage } from '../util/history.js';
import type { ChatIO } from './input.js';

const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const noControls = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');

export class ChatRenderer {
  readonly terminalStyle;
  readonly stderrStyle;
  private spinner: ReturnType<typeof setInterval> | undefined;
  private spinnerStatus?: string;
  private needsNewline = false;
  private answer?: { stream: StreamRenderer; model: string };
  private answerOutput = false;
  private rawText?: RawTextBuffer;

  constructor(readonly io: ChatIO, readonly redact: (text: string) => string, readonly quiet = false,
    readonly rendered = false, theme: Theme = 'default', raw = false, readonly longWords: LongWords = 'keep') {
    this.terminalStyle = raw ? plainStyle : themeStyle(theme, io.stdout);
    this.stderrStyle = themeStyle(theme, io.stderr);
  }

  safeLine(text: string) {
    return this.redact(noControls(this.redact(text)));
  }

  private metadata(text: string) {
    return this.rendered ? safeMetadata(text, this.redact) : this.safeLine(text);
  }

  width = () => usableWidth(this.io.stdout);

  status(text: string) {
    return this.terminalStyle.dim(ellipsize(this.metadata(text), this.width()));
  }

  beginAnswer(model: string, reasoning: boolean, needsLines?: () => boolean) {
    if (!this.rendered) {
      this.rawText = new RawTextBuffer(needsLines);
      return;
    }
    this.answerOutput = false;
    this.answer = { model, stream: new StreamRenderer({
      width: this.width, style: this.terminalStyle, reasoning, hint: '/reasoning on', redact: this.redact,
      longWords: this.longWords,
    }) };
    if (this.spinner === undefined) this.startSpinner();
  }

  endAnswer() {
    this.flushRawText();
    this.rawText = undefined;
    if (!this.answer) return;
    try {
      this.rows(this.answer.stream.end());
    } finally {
      this.answer = undefined;
      // A released hold stops its spinner even when the final flush emits no rows.
      this.holdSpinner();
    }
  }

  private header() {
    if (!this.answer || this.answerOutput) return;
    this.stopSpinner();
    this.io.stdout.write(this.terminalStyle.dim(answerHeader(this.width(), this.metadata(this.answer.model))) + '\n');
    this.answerOutput = true;
  }

  private rows(rows: string[]) {
    if (!rows.length) return;
    this.stopSpinner();
    this.header();
    this.io.stdout.write(rows.join('\n') + '\n');
  }

  private boundary() {
    if (!this.answer) return;
    this.rows(this.answer.stream.boundary());
    this.header();
  }

  private holdSpinner() {
    const holding = this.answer?.stream.holding;
    const status = holding === 'maths' ? 'drawing maths' : holding ? 'drawing a table' : undefined;
    if (status && this.spinnerStatus !== status) this.startSpinner(status);
    else if (!status && (this.spinnerStatus === 'drawing a table' || this.spinnerStatus === 'drawing maths')) this.stopSpinner();
  }

  startSpinner(status?: string, elapsed = false) {
    this.stopSpinner();
    if (elapsed ? this.io.stderr.isTTY !== true : !hasColor(this.io.stderr)) return;
    const start = Date.now();
    const label = status === undefined ? 'thinking' : this.metadata(status);
    let frame = 0;
    const draw = () => {
      const seconds = Math.floor((Date.now() - start) / 1000);
      const line = frames[frame++ % frames.length] + ' ' + label + (elapsed || status === undefined ? ' ' + seconds + 's' : '');
      this.io.stderr.write('\r' + (this.stderrStyle.accented ? this.stderrStyle.dim(line) : line));
    };
    draw();
    this.spinnerStatus = status;
    this.spinner = setInterval(draw, 100);
  }

  stopSpinner() {
    if (this.spinner === undefined) return;
    clearInterval(this.spinner);
    this.spinner = undefined;
    this.spinnerStatus = undefined;
    this.io.stderr.write('\r\x1b[K');
  }

  private endOutput() {
    this.flushRawText();
    this.stopSpinner();
    if (this.needsNewline) this.io.stdout.write('\n');
    this.needsNewline = false;
  }

  out(text: string) {
    this.endOutput();
    this.io.stdout.write(text + '\n');
  }

  note(text: string) {
    this.endOutput();
    this.boundary();
    this.io.stderr.write(this.stderrStyle.dim(this.metadata(text)) + '\n');
    this.holdSpinner();
  }

  diagnostic(text: string, role?: 'error' | 'warning') {
    this.endOutput();
    this.boundary();
    const safe = this.metadata(text);
    this.io.stderr.write((role ? this.stderrStyle[role](safe) : safe) + '\n');
    this.holdSpinner();
  }

  warn = (text: string) => {
    if (!this.quiet) this.diagnostic('kai: ' + text, 'warning');
  };

  private flushRawText() {
    if (this.rawText) this.writeRawText(this.rawText.flush());
  }

  private writeRawText(text: string) {
    if (!text) return;
    const stripped = this.redact(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    const delta = this.redact(stripped);
    if (!delta) return;
    this.stopSpinner();
    this.io.stdout.write(delta);
    this.needsNewline = !delta.endsWith('\n');
  }

  event = (event: ChatEvent) => {
    if (this.answer) {
      if (event.type === 'model') this.answer.model = event.modelUsed;
      if (event.type === 'text' || event.type === 'text-end') {
        const stream = this.answer.stream;
        this.rows(event.type === 'text' ? stream.push(event.delta) : stream.textEnd());
        this.holdSpinner();
        return;
      }
    }
    if (event.type === 'text') {
      this.rawText ??= new RawTextBuffer();
      this.writeRawText(this.rawText.push(event.delta));
    } else if (event.type === 'text-end') {
      this.flushRawText();
    } else if (event.type === 'tool') {
      const path = readObject(event.input)?.path ?? readObject(event.output)?.path;
      this.note('· ' + event.name + (typeof path === 'string' ? ' ' + path : ''));
    }
  };

  footer(model: string, usage: Usage | null, durationSec: number, charge: ReturnType<typeof spend>, pots: PotSizes) {
    const usd = usage?.usd;
    const split = [];
    if (charge.over === 0) {
      if (charge.daily > 0) split.push(formatPercent(charge.daily / pots.dailyUsd * 100) + ' of today');
      if (charge.weekly > 0) split.push(formatPercent(charge.weekly / pots.weeklyUsd * 100) + ' of the week');
    }
    const cost = usd == null ? 'cost unknown' : formatUsd(usd) + (split.length ? ' (≈' + split.join(' + ') + ')' : '');
    const tokens = usage?.totalTokens == null ? '' : ' · ' + usage.totalTokens + ' tok';
    this.footerGap();
    this.note('— ' + model + ' · ' + cost + tokens + ' · ' + durationSec.toFixed(1) + 's');
  }

  stopped() {
    this.footerGap();
    this.note('(stopped — the site may still finish and bill this answer)');
  }

  private footerGap() {
    if (this.rendered && this.answerOutput) this.io.stderr.write('\n');
  }
}
