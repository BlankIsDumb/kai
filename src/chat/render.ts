import { createColors } from 'picocolors';
import type { ChatEvent } from '../api/sse.js';
import { readObject } from '../errors.js';
import { formatUsd, type Usage } from '../util/history.js';
import type { ChatIO } from './input.js';

const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const noControls = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');

export class ChatRenderer {
  readonly style;
  private readonly stderrStyle;
  private spinner: ReturnType<typeof setInterval> | undefined;
  private needsNewline = false;

  constructor(readonly io: ChatIO, readonly redact: (text: string) => string, readonly quiet = false) {
    const color = process.env.NO_COLOR === undefined;
    this.style = createColors(io.stdout.isTTY === true && color);
    this.stderrStyle = createColors(io.stderr.isTTY === true && color);
  }

  safeLine(text: string) {
    return this.redact(noControls(this.redact(text)));
  }

  startSpinner(status?: string, elapsed = false) {
    this.stopSpinner();
    if (elapsed ? this.io.stderr.isTTY !== true : !this.stderrStyle.isColorSupported) return;
    const start = Date.now();
    const label = status === undefined ? 'thinking' : this.safeLine(status);
    let frame = 0;
    const draw = () => {
      const seconds = Math.floor((Date.now() - start) / 1000);
      this.io.stderr.write('\r' + frames[frame++ % frames.length] + ' ' + label +
        (elapsed || status === undefined ? ' ' + seconds + 's' : ''));
    };
    draw();
    this.spinner = setInterval(draw, 100);
  }

  stopSpinner() {
    if (this.spinner === undefined) return;
    clearInterval(this.spinner);
    this.spinner = undefined;
    this.io.stderr.write('\r\x1b[K');
  }

  private endOutput() {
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
    this.io.stderr.write(this.stderrStyle.dim(this.safeLine(text)) + '\n');
  }

  diagnostic(text: string) {
    this.endOutput();
    this.io.stderr.write(this.safeLine(text) + '\n');
  }

  warn = (text: string) => {
    if (!this.quiet) this.diagnostic('kai: ' + text);
  };

  event = (event: ChatEvent) => {
    if (event.type === 'text') {
      const stripped = this.redact(event.delta).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
      const delta = this.redact(stripped);
      if (!delta) return;
      this.stopSpinner();
      this.io.stdout.write(delta);
      this.needsNewline = !delta.endsWith('\n');
    } else if (event.type === 'tool') {
      const path = readObject(event.input)?.path ?? readObject(event.output)?.path;
      this.note('· ' + event.name + (typeof path === 'string' ? ' ' + path : ''));
    }
  };

  footer(model: string, usage: Usage | null, durationSec: number) {
    const usd = usage?.usd;
    const cost = usd == null ? 'cost unknown' : formatUsd(usd) + ' (≈' + (usd * 100).toFixed(2) + '% of today)';
    const tokens = usage?.totalTokens == null ? '' : ' · ' + usage.totalTokens + ' tok';
    this.note('— ' + model + ' · ' + cost + tokens + ' · ' + durationSec.toFixed(1) + 's');
  }

  stopped() {
    this.note('(stopped — the site may still finish and bill this answer)');
  }
}
