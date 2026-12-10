import xterm from '@xterm/headless';
import type { Row } from '../src/render/width.js';

const { Terminal } = xterm;

// A terminal emulator that receives every byte kai writes. Writes are serialized and awaited, so the
// buffer reflects every frame written before settle() resolves.
export function emulator(columns: number, rows: number) {
  const term = new Terminal({ cols: columns, rows, scrollback: 10_000, allowProposedApi: true });
  const size = { columns, rows };
  const frames: string[] = [];
  const titles: string[] = [];
  const oscPayloads: string[] = [];
  for (const id of [0, 1, 2, 52]) {
    term.parser.registerOscHandler(id, data => {
      oscPayloads.push(data);
      if (id !== 52) titles.push(data);
      return false;
    });
  }
  let chain = Promise.resolve();
  const feed = (data: string, callback?: () => void) => {
    chain = chain.then(() => new Promise<void>(done => term.write(data, () => {
      callback?.();
      done();
    })));
  };
  const output = {
    write(data: string | Uint8Array, callback?: (error?: Error | null) => void) {
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      frames.push(text);
      feed(text, callback);
      return true;
    },
  };
  const settle = async () => {
    // Drain writes queued while earlier ones were being parsed.
    for (;;) {
      const current = chain;
      await current;
      if (current === chain) return;
    }
  };
  const line = (y: number) => term.buffer.active.getLine(y)?.translateToString(true) ?? '';
  return {
    term, size, frames, titles, oscPayloads, output, settle, feed,
    /** Every row: the scrollback, then the viewport. */
    async all() {
      await settle();
      const buffer = term.buffer.active;
      return Array.from({ length: buffer.length }, (_, y) => line(y));
    },
    async viewport() {
      await settle();
      const buffer = term.buffer.active;
      return Array.from({ length: term.rows }, (_, y) => line(buffer.baseY + y));
    },
    async scrollback() {
      await settle();
      const buffer = term.buffer.active;
      return Array.from({ length: buffer.baseY }, (_, y) => line(y));
    },
    async cursor() {
      await settle();
      return { row: term.buffer.active.cursorY + 1, column: term.buffer.active.cursorX + 1 };
    },
    async resize(nextColumns: number, nextRows: number) {
      await settle();
      term.resize(nextColumns, nextRows);
      size.columns = nextColumns;
      size.rows = nextRows;
    },
    /** Shell rows typed before kai starts, ending with the cursor after the last one. */
    async seed(count: number, label = 'shell') {
      for (let n = 1; n <= count; n++) feed(label + ' ' + String(n).padStart(2, '0') + (n < count ? '\r\n' : ''));
      await settle();
    },
  };
}

export const numbered = (label: string, count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => label + ' ' + String(from + i).padStart(2, '0'));

export const plainRows = (lines: string[]): Row[] => lines.map(text => text ? [{ text }] : []);

/** Strips everything but printable text from a raw frame, for "never appears" checks across the byte stream. */
export function frameText(frame: string) {
  return frame.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

/** Timers driven by the test (the emulator keeps real timers for its own parsing). */
export function manualTimers() {
  let now = 0;
  let next = 0;
  const queue = new Map<number, { at: number; callback: () => void }>();
  return {
    now: () => now,
    pending: () => queue.size,
    setTimeout(callback: () => void, ms: number) {
      const id = ++next;
      queue.set(id, { at: now + Math.max(0, ms), callback });
      return id;
    },
    clearTimeout(handle: unknown) {
      queue.delete(handle as number);
    },
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        let due: [number, { at: number; callback: () => void }] | undefined;
        for (const entry of queue) if (entry[1].at <= until && (!due || entry[1].at < due[1].at)) due = entry;
        if (!due) break;
        queue.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = until;
    },
  };
}
