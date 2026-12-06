import { createInterface, type Completer, type Interface } from 'node:readline';
import { Transform, Writable, type TransformCallback, type Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { ColorStream } from '../render/theme.js';

export type ChatIO = {
  stdin: Readable & { isTTY?: boolean; isRaw?: boolean; setRawMode?(enabled: boolean): unknown };
  stdout: Writable & ColorStream & { columns?: number; rows?: number };
  stderr: Writable & ColorStream;
};

const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';
const idleMs = 30;

export class InputFilter extends Transform {
  // Node's StringDecoder exposes how many bytes its buffered character still needs.
  private readonly decoder = new StringDecoder('utf8') as StringDecoder & { readonly lastNeed: number };
  private pendingUtf8?: { busy: boolean; paste: boolean };
  private readonly pastes = new Map<string, string>();
  private pasteNumber = 0;
  private busy = false;
  private bracketed = false;
  private discardPaste = false;
  private pendingMarker = '';
  private pendingStartWasBusy = false;
  private pasted: string[] = [];
  private burst: string[] | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private markerTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly onInterrupt: () => void = () => {}, private readonly onEof: () => void = () => {}) {
    super();
  }

  setBusy(busy: boolean) {
    this.busy = busy;
    if (busy) {
      clearTimeout(this.timer);
      this.burst = undefined;
      this.pasted = [];
      if (this.pendingMarker && !this.bracketed) this.pendingStartWasBusy = true;
      // An open bracketed paste stays framed until its end marker, even across a turn boundary.
      if (this.bracketed) this.discardPaste = true;
    }
  }

  expandPastes(line: string) {
    return line.replace(/\[Pasted text #\d+ \+\d+ lines\]/g, marker => this.pastes.get(marker) ?? marker);
  }

  clearPastes() {
    this.pastes.clear();
  }

  private forwardPaste(text: string) {
    const normalized = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
    if (!/[\n\t]/.test(normalized)) {
      // A paste is text, so an embedded control key must not act on readline.
      this.push(normalized.replace(/[\x00-\x1f\x7f-\x9f]/g, ''));
      return;
    }
    const placeholder = '[Pasted text #' + ++this.pasteNumber + ' +' + normalized.split('\n').length + ' lines]';
    this.pastes.set(placeholder, normalized);
    this.push(placeholder);
  }

  private finishBurst() {
    clearTimeout(this.timer);
    const burst = this.burst;
    this.burst = undefined;
    if (burst && !this.busy) this.forwardPaste(burst.join(''));
  }

  private typed(text: string, fallback: boolean) {
    if (!text) return;
    if (this.busy) {
      for (const key of text) {
        if (key === '\x03') this.onInterrupt();
        else if (key === '\x04') this.onEof();
      }
      return;
    }
    const lineBreak = fallback && /\r\n?|\n/.exec(text);
    // A tab followed by printable text can start a paste burst. A lone or trailing Tab can complete a command.
    const pastedTab = fallback && /\t[^\x00-\x1f\x7f-\x9f]/.test(text);
    if (fallback && (this.burst || pastedTab || (lineBreak && lineBreak.index + lineBreak[0].length < text.length))) {
      (this.burst ??= []).push(text);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.finishBurst(), idleMs);
      return;
    }
    this.push(text);
  }

  private flushMarker() {
    clearTimeout(this.markerTimer);
    if (this.bracketed) return;
    const marker = this.pendingStartWasBusy ? '' : this.pendingMarker;
    this.pendingMarker = '';
    this.pendingStartWasBusy = false;
    this.typed(marker, false);
  }

  private scan(text: string) {
    if (!text) return;
    clearTimeout(this.markerTimer);
    this.scanMarkers(text);
    if (this.pendingMarker && !this.bracketed && !this.destroyed) {
      this.markerTimer = setTimeout(() => this.flushMarker(), idleMs);
    }
  }

  private scanMarkers(text: string) {
    if (this.pendingStartWasBusy) {
      // Keep recognizing split paste markers across a mode switch, but never forward
      // an escape-sequence prefix typed while busy into the next prompt.
      const combined = this.pendingMarker + text;
      if (combined.length < pasteStart.length && pasteStart.startsWith(combined)) {
        this.pendingMarker = combined;
        return;
      }
      if (combined.startsWith(pasteStart)) {
        this.bracketed = this.discardPaste = true;
        text = combined.slice(pasteStart.length);
      }
      this.pendingMarker = '';
      this.pendingStartWasBusy = false;
    }
    text = this.pendingMarker + text;
    this.pendingMarker = '';
    while (text) {
      const marker = this.bracketed ? pasteEnd : pasteStart;
      const index = text.indexOf(marker);
      let end = index;
      if (index < 0) {
        end = text.length;
        // Retain only the trailing portion that could be completed by the next chunk.
        for (let size = Math.min(marker.length - 1, end); size > 0; size--) {
          if (!text.endsWith(marker.slice(0, size))) continue;
          this.pendingMarker = text.slice(-size);
          this.pendingStartWasBusy = this.busy && !this.bracketed;
          end -= size;
          break;
        }
      }
      const prefix = text.slice(0, end);
      if (this.bracketed) {
        if (!this.discardPaste) this.pasted.push(prefix);
      } else {
        if (index >= 0) this.finishBurst();
        this.typed(prefix, index < 0);
      }
      if (index < 0) return;
      text = text.slice(index + marker.length);
      if (this.bracketed) {
        const paste = this.pasted.join('');
        this.pasted = [];
        this.bracketed = false;
        if (!this.busy && !this.discardPaste) this.forwardPaste(paste);
      } else {
        this.bracketed = true;
        this.discardPaste = this.busy;
      }
    }
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
    const busy = this.busy;
    const pending = this.pendingUtf8;
    let offset = 0;
    if (pending && pending.busy !== busy) {
      // Resolve the old character separately. A non-continuation byte starts fresh in the new mode.
      let previous = '';
      while (offset < chunk.length && this.decoder.lastNeed) {
        if ((chunk[offset]! & 0xc0) !== 0x80) {
          previous += this.decoder.end();
          break;
        }
        previous += this.decoder.write(chunk.subarray(offset, offset + 1));
        offset++;
      }
      if (previous && !pending.busy && !pending.paste) this.push(previous);
      if (this.decoder.lastNeed) return done();
    }
    this.scan(this.decoder.write(offset ? chunk.subarray(offset) : chunk));
    this.pendingUtf8 = this.decoder.lastNeed ? { busy, paste: this.bracketed || !!this.burst } : undefined;
    done();
  }

  override _flush(done: TransformCallback) {
    const pending = this.pendingUtf8;
    const last = this.decoder.end();
    if (!pending || pending.busy === this.busy) this.scan(last);
    else if (!pending.busy && !pending.paste) this.push(last);
    this.flushMarker();
    this.finishBurst();
    done();
  }

  override _destroy(error: Error | null, done: (error: Error | null) => void) {
    clearTimeout(this.timer);
    clearTimeout(this.markerTimer);
    this.clearPastes();
    done(error);
  }
}

type InputOptions = {
  prompt: () => string;
  status?: () => string;
  dim: (text: string) => string;
  stderrDim?: (text: string) => string;
  completer: Completer;
  submit: (text: string) => void;
  close: (error?: Error) => void;
};

export class ChatInput {
  private readonly rl: Interface;
  private readonly filter: InputFilter;
  private readonly output: Writable;
  private readonly raw: boolean;
  private readonly continued: string[] = [];
  private interrupt?: () => void;
  private canExitWhileBusy?: () => boolean;
  private asking = false;
  private ownsPrompt = false;
  private closing = false;
  private restored = false;
  private lastInterrupt: number | undefined;

  constructor(private readonly io: ChatIO, private readonly options: InputOptions) {
    this.raw = io.stdin.isRaw === true;
    this.filter = new InputFilter(() => this.interrupt?.(), () => {
      if (this.canExitWhileBusy?.()) this.close();
    });
    // Readline can refresh its idle prompt on resize. Give it live terminal geometry,
    // but keep its resize listener away from the real stream while a turn owns stdout.
    this.output = Object.defineProperties(new Writable(), {
      write: { value: io.stdout.write.bind(io.stdout) },
      isTTY: { get: () => io.stdout.isTTY },
      columns: { get: () => io.stdout.columns },
      rows: { get: () => io.stdout.rows },
    });
    io.stdout.on('resize', this.resize);
    this.rl = createInterface({ input: this.filter, output: this.output, terminal: true,
      historySize: 200, completer: options.completer, prompt: options.prompt() });
    this.rl.on('SIGINT', () => this.interruptLine());
    this.rl.on('line', line => this.accept(line));
    this.rl.on('error', this.close);
    this.rl.on('close', () => this.finish());
  }

  private readonly resize = () => {
    if (this.ownsPrompt) this.output.emit('resize');
  };

  start() {
    process.on('exit', this.restore);
    this.io.stdin.on('error', this.close);
    this.io.stdin.setRawMode?.(true);
    if (this.io.stdout.isTTY) this.io.stdout.write('\x1b[?2004h');
    this.prompt();
    this.io.stdin.pipe(this.filter);
  }

  private readonly restore = () => {
    if (this.restored) return;
    this.restored = true;
    this.ownsPrompt = false;
    this.io.stdout.off('resize', this.resize);
    process.off('exit', this.restore);
    this.io.stdin.off('error', this.close);
    this.io.stdin.unpipe(this.filter);
    this.io.stdin.pause();
    this.filter.destroy();
    try {
      if (this.io.stdout.isTTY) this.io.stdout.write('\x1b[?2004l');
    } finally {
      this.io.stdin.setRawMode?.(this.raw);
    }
  };

  private finish(error?: Error) {
    if (this.closing) return;
    this.closing = true;
    this.ownsPrompt = false;
    if (this.asking) this.interrupt?.();
    try {
      if (error) this.restore();
      this.options.close(error);
    } finally {
      this.restore();
    }
  }

  readonly close = (error?: Error) => {
    if (this.closing) return;
    try {
      this.finish(error);
    } finally {
      this.rl.close();
    }
  };

  setBusy(busy: boolean, interrupt?: () => void, canExitWhileBusy?: () => boolean) {
    this.interrupt = interrupt;
    this.canExitWhileBusy = canExitWhileBusy;
    this.filter.setBusy(busy);
  }

  prompt() {
    if (this.restored) return;
    if (!this.continued.length && this.options.status) this.io.stdout.write(this.options.status() + '\n');
    this.rl.setPrompt(this.continued.length && !this.options.status ? this.options.dim('… ') : this.options.prompt());
    this.ownsPrompt = true;
    this.rl.prompt();
  }

  async confirm(question: string, signal: AbortSignal) {
    this.asking = true;
    this.filter.setBusy(false);
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => {
          this.ownsPrompt = false;
          this.filter.setBusy(true);
          reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        this.ownsPrompt = true;
        this.rl.question(question, { signal }, value => {
          this.ownsPrompt = false;
          signal.removeEventListener('abort', abort);
          // Gate the input again before more characters in this chunk can reach readline.
          this.filter.setBusy(true);
          resolve(value);
        });
      });
      return /^(?:y|yes)$/i.test(answer.trim());
    } finally {
      this.ownsPrompt = false;
      this.asking = false;
      this.filter.clearPastes();
    }
  }

  private accept(line: string) {
    this.ownsPrompt = false;
    this.lastInterrupt = undefined;
    if (line.endsWith('\\') && !line.endsWith('\\\\')) {
      this.continued.push(line.slice(0, -1));
      this.prompt();
      return;
    }
    const text = this.filter.expandPastes([...this.continued, line].join('\n').trim());
    this.continued.length = 0;
    this.filter.clearPastes();
    if (text) this.options.submit(text);
    else this.prompt();
  }

  private interruptLine() {
    this.ownsPrompt = false;
    const hadText = !!this.rl.line || !!this.continued.length;
    if (this.rl.line) {
      if (process.env.TERM === 'dumb') {
        // Readline's dumb terminal mode ignores the normal line-editing keys.
        const buffer: { line: string; cursor: number } = this.rl;
        buffer.line = '';
        buffer.cursor = 0;
      } else {
        this.rl.write(null, { ctrl: true, name: 'e' });
        this.rl.write(null, { ctrl: true, name: 'u' });
      }
    }
    if (this.asking) {
      this.io.stdout.write('\n');
      this.filter.setBusy(true);
      this.interrupt?.();
      return;
    }
    this.continued.length = 0;
    this.filter.clearPastes();
    this.io.stdout.write('\n');
    const now = Date.now();
    if (!hadText && this.lastInterrupt !== undefined && now - this.lastInterrupt <= 2000) {
      this.close();
      return;
    }
    this.lastInterrupt = hadText ? undefined : now;
    if (!hadText) {
      const hint = '(press Ctrl-C again or Ctrl-D to exit)';
      this.io.stderr.write((this.options.stderrDim?.(hint) ?? hint) + '\n');
    }
    this.prompt();
  }
}
