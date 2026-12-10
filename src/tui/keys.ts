import { StringDecoder } from 'node:string_decoder';
import { tuning } from '../util/estimate.js';

// Raw terminal bytes → key events for kai chat's full interface. Line mode keeps InputFilter and readline.

export type KeyName =
  | 'enter' | 'newline' | 'tab' | 'shift-tab' | 'backspace' | 'delete' | 'up' | 'down' | 'left' | 'right'
  | 'home' | 'end' | 'pageup' | 'pagedown' | 'escape'
  | 'ctrl-a' | 'ctrl-e' | 'ctrl-u' | 'ctrl-k' | 'ctrl-w' | 'ctrl-c' | 'ctrl-d' | 'ctrl-l';

export type KeyEvent =
  | { type: 'text'; text: string }
  // Pasted text, CR/CRLF normalized and one trailing newline removed. A paste never acts as keys.
  | { type: 'paste'; text: string }
  | { type: 'key'; name: KeyName; ctrl?: boolean; alt?: boolean; shift?: boolean }
  | { type: 'eof' };

export type Timers = {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

// A held sequence can outlive delivery of the chunk that started it.
type Source = { discarded: boolean };
type HeldText = { text: string; source: Source };
type Batch = { source: Source; events: { event: KeyEvent; source: Source }[] };

const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const ESC = '\x1b';
const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';
// The unbracketed burst window and the partial paste-marker timer, as in InputFilter.
const burstMs = 30;
const maxSequence = 32;
const controls: Record<string, KeyName> = {
  '\r': 'enter', '\n': 'newline', '\t': 'tab', '\x7f': 'backspace', '\b': 'backspace',
  '\x01': 'ctrl-a', '\x05': 'ctrl-e', '\x15': 'ctrl-u', '\x0b': 'ctrl-k', '\x17': 'ctrl-w',
  '\x03': 'ctrl-c', '\x04': 'ctrl-d', '\x0c': 'ctrl-l',
};
const tilde: Record<string, KeyName> = { 1: 'home', 7: 'home', 4: 'end', 8: 'end', 3: 'delete', 5: 'pageup', 6: 'pagedown' };
const letters: Record<string, KeyName> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end' };
const unsafe = /[\x00-\x1f\x7f-\x9f]/g;

const isParam = (code: number) => code >= 0x30 && code <= 0x3f;
const isIntermediate = (code: number) => code >= 0x20 && code <= 0x2f;
const isFinal = (code: number) => code >= 0x40 && code <= 0x7e;

// The longest proper prefix of a marker that the text ends with.
function partialMarker(text: string, marker: string) {
  for (let size = Math.min(marker.length - 1, text.length); size > 0; size--) {
    if (text.endsWith(marker.slice(0, size))) return size;
  }
  return 0;
}

function modifiers(param: string | undefined) {
  const value = Number(param ?? '1') - 1;
  if (!Number.isInteger(value) || value <= 0) return {};
  return { ...(value & 1 ? { shift: true } : {}), ...(value & 2 ? { alt: true } : {}), ...(value & 4 ? { ctrl: true } : {}) };
}

export function normalizePaste(text: string) {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  // A one-line paste is text, so an embedded control key must not act; a multi-line one becomes a placeholder.
  return /[\n\t]/.test(normalized) ? normalized : normalized.replace(unsafe, '');
}

export class KeyDecoder {
  private readonly decoder = new StringDecoder('utf8') as StringDecoder & { readonly lastNeed: number };
  private utf8Source?: Source;
  private readonly timers: Timers;
  private readonly escMs: number;
  // An incomplete escape sequence waiting for its next byte.
  private pendingEscape?: HeldText;
  private escapeTimer: unknown;
  // An overlong CSI being dropped through its final byte.
  private discarding = false;
  private paste?: { parts: string[]; source: Source };
  private endHold = '';
  private burst?: { parts: string[]; source: Source };
  private burstTimer: unknown;
  private markerHold?: HeldText;
  private markerTimer: unknown;
  private batch?: Batch;
  private ended = false;
  private destroyed = false;

  constructor(private readonly deliver: (event: KeyEvent) => boolean | void,
    options: { escMs?: number; timers?: Timers } = {}) {
    this.timers = options.timers ?? realTimers;
    this.escMs = options.escMs ?? tuning.escMs;
  }

  /** Decodes one chunk. The handler may return true to drop the remaining events decoded from that chunk. */
  write(chunk: Buffer | string) {
    if (this.ended || this.destroyed) return;
    this.run(() => {
      if (typeof chunk === 'string') return this.scan(chunk);
      const previous = this.utf8Source;
      const decoded = this.decoder.write(chunk);
      this.utf8Source = this.decoder.lastNeed ? (decoded ? this.source : previous ?? this.source) : undefined;
      this.scanDecoded(decoded, previous);
    });
  }

  /** Input ended: a pending lone Esc is Esc, a pending burst is a paste, then EOF. */
  end() {
    if (this.ended || this.destroyed) return;
    this.run(() => {
      this.scanDecoded(this.decoder.end(), this.utf8Source);
      this.utf8Source = undefined;
      this.clearTimers();
      if (this.pendingEscape?.text === ESC) this.emit({ type: 'key', name: 'escape' }, this.pendingEscape.source);
      this.pendingEscape = undefined;
      this.discarding = false;
      this.finishBurst();
      this.paste = undefined;
      this.endHold = '';
      this.ended = true;
      this.emit({ type: 'eof' });
    });
  }

  destroy() {
    this.destroyed = true;
    this.clearTimers();
    this.burst = undefined;
    this.paste = undefined;
    this.pendingEscape = this.markerHold = undefined;
    this.utf8Source = undefined;
    this.endHold = '';
  }

  private clearTimers() {
    for (const timer of [this.escapeTimer, this.burstTimer, this.markerTimer]) {
      if (timer !== undefined) this.timers.clearTimeout(timer);
    }
    this.escapeTimer = this.burstTimer = this.markerTimer = undefined;
  }

  private run(work: () => void) {
    const outer = this.batch;
    const batch: Batch = { source: { discarded: false }, events: [] };
    this.batch = batch;
    try { work(); } finally { this.batch = outer; }
    for (const { event, source } of batch.events) {
      if (event.type === 'eof') this.deliver(event);
      else if (!this.destroyed && !source.discarded && this.deliver(event) === true) {
        // The chunk that completed decoding can also contain fresh input.
        source.discarded = true;
      }
    }
  }

  private get source() { return this.batch!.source; }

  private emit(event: KeyEvent, source = this.source) {
    this.batch!.events.push({ event, source });
  }

  private schedule(kind: 'escapeTimer' | 'burstTimer' | 'markerTimer', ms: number, callback: () => void) {
    if (this[kind] !== undefined) this.timers.clearTimeout(this[kind]);
    this[kind] = this.timers.setTimeout(() => {
      this[kind] = undefined;
      if (!this.destroyed) this.run(callback);
    }, ms);
  }

  private cancel(kind: 'escapeTimer' | 'burstTimer' | 'markerTimer') {
    if (this[kind] !== undefined) this.timers.clearTimeout(this[kind]);
    this[kind] = undefined;
  }

  private scanDecoded(text: string, previous?: Source) {
    // A buffered UTF-8 character can be the last typed event of a discarded chunk.
    // Inside a paste or an escape sequence its bytes still participate in framing.
    if (previous?.discarded && !this.paste && !this.burst && !this.pendingEscape && !this.discarding) {
      text = text.slice(text.codePointAt(0)! > 0xffff ? 2 : 1);
    }
    this.scan(text);
  }

  private scan(input: string) {
    let text = input;
    if (!text) return;
    while (text) {
      if (this.paste) {
        const paste = this.paste;
        const combined = this.endHold + text;
        this.endHold = '';
        const index = combined.indexOf(pasteEnd);
        if (index < 0) {
          const hold = partialMarker(combined, pasteEnd);
          const part = combined.slice(0, combined.length - hold);
          if (part) paste.parts.push(part);
          this.endHold = combined.slice(combined.length - hold);
          return;
        }
        paste.parts.push(combined.slice(0, index));
        const pasted = normalizePaste(paste.parts.join(''));
        this.paste = undefined;
        if (pasted) this.emit({ type: 'paste', text: pasted }, paste.source);
        text = combined.slice(index + pasteEnd.length);
        continue;
      }
      const pending = this.pendingEscape;
      const held = pending ?? this.markerHold;
      const combined = (held?.text ?? '') + text;
      this.pendingEscape = undefined;
      this.markerHold = undefined;
      this.cancel('escapeTimer');
      this.cancel('markerTimer');
      const index = combined.indexOf(pasteStart);
      if (index < 0) {
        this.keys(combined, false, pending?.source, held);
        return;
      }
      this.finishBurst();
      this.keys(combined.slice(0, index), true, pending?.source);
      if (this.discarding) {
        // The apparent marker's '[' is the final byte of the overlong CSI.
        // Its remaining bytes belong to normal input.
        this.discarding = false;
        this.cancel('escapeTimer');
        text = combined.slice(index + 2);
        continue;
      }
      // The marker's first byte owns the paste, even if the payload starts
      // in another chunk or begins with a held UTF-8 character.
      this.paste = { parts: [], source: held && index < held.text.length ? held.source : this.source };
      text = combined.slice(index + pasteStart.length);
    }
  }

  private captureBurst(text: string, start: number, held?: HeldText) {
    if (!this.burst) {
      const escape = text.indexOf(ESC, start);
      const ordinary = text.slice(start, escape < 0 ? text.length : escape);
      const lineBreak = /\r\n?|\n/.exec(ordinary);
      // A tab followed by printable text can start a burst. A lone or trailing Tab is a key.
      const pastedTab = /\t[^\x00-\x1f\x7f-\x9f]/.test(ordinary);
      if (!pastedTab && !(lineBreak && lineBreak.index + lineBreak[0].length < ordinary.length)) return false;
    }
    const end = text.length - partialMarker(text, pasteStart);
    (this.burst ??= { parts: [], source: this.source }).parts.push(text.slice(start, end));
    this.schedule('burstTimer', burstMs, () => this.finishBurst());
    if (end < text.length) {
      this.markerHold = { text: text.slice(end), source: held && end < held.text.length ? held.source : this.source };
      this.schedule('markerTimer', burstMs, () => this.flushMarker());
    }
    return true;
  }

  private flushMarker() {
    const marker = this.markerHold;
    this.markerHold = undefined;
    if (!marker) return;
    if (this.burst) {
      this.burst.parts.push(marker.text);
      this.schedule('burstTimer', burstMs, () => this.finishBurst());
    } else this.keys(marker.text, false, marker.source);
  }

  private finishBurst() {
    this.cancel('burstTimer');
    if (this.markerHold && this.burst) {
      this.burst.parts.push(this.markerHold.text);
      this.markerHold = undefined;
      this.cancel('markerTimer');
    }
    const burst = this.burst;
    this.burst = undefined;
    if (!burst) return;
    const pasted = normalizePaste(burst.parts.join(''));
    if (pasted) this.emit({ type: 'paste', text: pasted }, burst.source);
  }

  private holdEscape(text: string, source: Source) {
    this.pendingEscape = { text, source };
    this.schedule('escapeTimer', this.escMs, () => {
      const pending = this.pendingEscape;
      this.pendingEscape = undefined;
      // A lone Esc is the key; an ESC [ or ESC O that never completed is dropped.
      if (pending?.text === ESC) this.emit({ type: 'key', name: 'escape' }, pending.source);
    });
  }

  private holdDiscard() {
    this.discarding = true;
    this.schedule('escapeTimer', this.escMs, () => { this.discarding = false; });
  }

  // final: no more bytes can complete a trailing sequence (a paste marker or the end of input follows).
  private keys(text: string, final: boolean, escapeSource?: Source, held?: HeldText) {
    if (!text) return;
    // Once recognized, a burst owns its continuation bytes.
    if (!final && this.burst && this.captureBurst(text, 0, held)) return;
    let run = '';
    const flush = () => {
      if (run) this.emit({ type: 'text', text: run });
      run = '';
    };
    let i = 0;
    let checkBurst = !final;
    while (i < text.length) {
      if (this.discarding) {
        let j = i;
        while (j < text.length && !isFinal(text.charCodeAt(j))) j++;
        if (j >= text.length) {
          if (!final) this.holdDiscard();
          return flush();
        }
        this.discarding = false;
        this.cancel('escapeTimer');
        i = j + 1;
        checkBurst = !final;
        continue;
      }
      const char = text[i]!;
      if (char === ESC) {
        flush();
        i = this.escape(text, i, final, (i === 0 ? escapeSource : undefined) ?? this.source);
        if (i < 0) return;
        checkBurst = !final;
        continue;
      }
      // Start looking for paste conditions only in ordinary input, including
      // the suffix after a chord or the final byte of a discarded CSI.
      if (checkBurst) {
        checkBurst = false;
        if (this.captureBurst(text, i, held)) return;
      }
      if (char === '\r' && text[i + 1] === '\n') {
        flush();
        this.emit({ type: 'key', name: 'enter' });
        i += 2;
        continue;
      }
      const control = controls[char];
      if (control) {
        flush();
        this.emit({ type: 'key', name: control });
        i++;
        continue;
      }
      const code = char.charCodeAt(0);
      if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
        i++;
        continue;
      }
      run += char;
      i++;
    }
    flush();
  }

  // Returns the index after the sequence, or -1 when the rest of the text is held for the next chunk.
  private escape(text: string, start: number, final: boolean, source: Source): number {
    const next = text[start + 1];
    if (next === undefined) {
      if (final) {
        this.emit({ type: 'key', name: 'escape' }, source);
        return start + 1;
      }
      this.holdEscape(ESC, source);
      return -1;
    }
    if (next === '\r') {
      this.emit({ type: 'key', name: 'newline', alt: true }, source);
      return start + 2;
    }
    if (next !== '[' && next !== 'O') {
      if (next === ESC) {
        this.emit({ type: 'key', name: 'escape' }, source);
        return start + 1;
      }
      if (next === 'b' || next === 'f') {
        this.emit({ type: 'key', name: next === 'b' ? 'left' : 'right', alt: true }, source);
      } else if (next === '\x7f' || next === '\b') {
        this.emit({ type: 'key', name: 'ctrl-w' }, source);
      }
      return start + (text.codePointAt(start + 1)! > 0xffff ? 3 : 2);
    }
    const csi = next === '[';
    let j = start + 2;
    if (csi) {
      while (j < text.length && isParam(text.charCodeAt(j))) j++;
      while (j < text.length && isIntermediate(text.charCodeAt(j))) j++;
    } else {
      while (j < text.length && /[0-9;]/.test(text[j]!)) j++;
    }
    if (csi && j - start >= maxSequence && j < text.length && !isFinal(text.charCodeAt(j))) {
      // Even an invalid byte past the limit belongs to the discarded sequence.
      this.discarding = true;
      return j;
    }
    if (j >= text.length) {
      if (j - start > maxSequence || (csi && final && j - start === maxSequence)) {
        if (final) this.discarding = true;
        else this.holdDiscard();
        return -1;
      }
      // An ESC [ or ESC O that never completes is dropped after escMs; the bytes after it start fresh.
      if (!final) this.holdEscape(text.slice(start), source);
      return -1;
    }
    if (!isFinal(text.charCodeAt(j))) {
      // A malformed sequence: drop what was read and decode the offending byte normally.
      return j;
    }
    const sequence = text.slice(start, j + 1);
    if (sequence.length <= maxSequence) {
      const event = csi ? this.csi(sequence.slice(2, -1), text[j]!) : this.ss3(sequence.slice(2, -1), text[j]!);
      if (event) this.emit(event, source);
    }
    return j + 1;
  }

  private csi(params: string, finalByte: string): KeyEvent | undefined {
    const parts = params.split(';');
    if (finalByte === 'Z' && !params) return { type: 'key', name: 'shift-tab' };
    if (finalByte === 'u') return params === '13;2' ? { type: 'key', name: 'newline', shift: true } : undefined;
    if (finalByte === '~') {
      if (params === '27;2;13') return { type: 'key', name: 'newline', shift: true };
      const name = tilde[parts[0] ?? ''];
      return name && parts.length <= 2 ? { type: 'key', name, ...modifiers(parts[1]) } : undefined;
    }
    const name = letters[finalByte];
    if (!name || !/^(?:1?(?:;\d+)?)?$/.test(params)) return;
    return { type: 'key', name, ...modifiers(parts[1]) };
  }

  private ss3(params: string, finalByte: string): KeyEvent | undefined {
    const name = letters[finalByte];
    if (!name) return;
    const parts = params.split(';');
    return { type: 'key', name, ...modifiers(parts.at(-1) || undefined) };
  }
}
