import { afterEach, expect, test, vi } from 'vitest';
import { geometry, Screen, sliceRow, splitRow, SYNC_ON, HIDE_CURSOR, type Geometry } from '../src/tui/screen.js';
import { rowText, type Row } from '../src/render/width.js';
import { emulator, manualTimers, numbered, plainRows } from './tui-harness.js';

afterEach(() => {
  vi.useRealTimers();
});

// A synthetic live region: a framed box with n text rows and a status row, sized to the geometry.
function box(textRows: number) {
  return (g: Geometry) => {
    if (g.tier === 'none') return { rows: [] as Row[] };
    if (g.tier === 'minimal') return { rows: plainRows(['> input', 'status']), cursor: { row: 0, col: 7 } };
    const inner = Math.max(1, g.width - 2);
    const count = Math.max(1, Math.min(textRows, g.rows - 3 - 3));
    const rows = ['╭' + '─'.repeat(inner) + '╮'];
    for (let i = 1; i <= count; i++) rows.push(('│ > text ' + i).padEnd(g.width - 1) + '│');
    rows.push('╰' + '─'.repeat(inner) + '╯', 'status');
    return { rows: plainRows(rows), cursor: { row: count, col: 4 } };
  };
}

function setup(columns: number, rows: number, textRows = 1, options: Partial<ConstructorParameters<typeof Screen>[0]> = {}) {
  const term = emulator(columns, rows);
  const live = { textRows };
  const timers = manualTimers();
  const screen = new Screen({
    output: term.output, size: () => term.size, paint: row => rowText(row),
    live: g => box(live.textRows)(g), timers, now: timers.now,
    ...options,
  });
  return { term, screen, live, timers };
}

const liveRows = (g: Geometry, textRows: number) => box(textRows)(g).rows.map(rowText);
const resizePrefix = (rows: number) => SYNC_ON + HIDE_CURSOR + '\x1b[1;1H' + '\x1b[2K\r\n'.repeat(rows);

test('geometry tiers follow the viewport rows and columns', () => {
  expect(geometry(80, 24)).toEqual({ rows: 24, columns: 80, width: 79, tier: 'normal' });
  expect(geometry(80, 8).tier).toBe('normal');
  expect(geometry(80, 7).tier).toBe('minimal');
  expect(geometry(80, 3).tier).toBe('minimal');
  expect(geometry(80, 2).tier).toBe('none');
  expect(geometry(19, 24).tier).toBe('none');
  expect(geometry(20, 24)).toMatchObject({ width: 19, tier: 'normal' });
});

test('splitRow keeps every grapheme and never splits one; an oversized grapheme becomes ·', () => {
  const code: Row = [{ text: 'x'.repeat(200), styles: ['code'] }];
  const parts = splitRow(code, 79);
  expect(parts.map(part => rowText(part.row).length)).toEqual([79, 79, 42]);
  expect(parts.map(part => part.start)).toEqual([0, 79, 158]);
  expect(parts.every(part => part.row.every(piece => piece.styles?.[0] === 'code'))).toBe(true);
  const thai = splitRow([{ text: 'กี่ข้อ' }, { text: '👨‍👩‍👧', styles: ['bold'] }], 3);
  expect(thai.map(part => rowText(part.row))).toEqual(['กี่ข้อ', '👨‍👩‍👧']);
  expect(splitRow([{ text: 'a界b' }], 1).map(part => rowText(part.row))).toEqual(['a', '·', 'b']);
  expect(rowText(sliceRow([{ text: 'abc' }, { text: 'def', styles: ['bold'] }], 4))).toBe('ef');
});

test('splitRow wraps the joined grapheme intact across style boundaries', () => {
  const woman = { text: '👩', styles: ['bold'] as const };
  const joinerAndLaptop = { text: '\u200d💻' };
  expect(splitRow([woman, joinerAndLaptop, { text: 'a' }], 2)).toEqual([
    { start: 0, row: [woman, joinerAndLaptop] }, { start: 5, row: [{ text: 'a' }] },
  ]);
  expect(splitRow([woman, joinerAndLaptop, { text: 'a' }], 1)).toEqual([
    { start: 0, row: [{ text: '·', styles: ['bold'] }] }, { start: 5, row: [{ text: 'a' }] },
  ]);
});

test.each([[80, 24], [40, 10]])('start at %ix%i pushes the shell rows into the scrollback intact', async (columns, rows) => {
  const { term, screen } = setup(columns, rows);
  await term.seed(rows);
  screen.start();
  screen.flushNow();
  const g = geometry(columns, rows);
  const shell = numbered('shell', rows);
  expect(await term.all()).toEqual([...shell, ...Array(rows - 4).fill(''), ...liveRows(g, 1)]);
  expect(await term.scrollback()).toEqual(shell);
});

test.each([
  [80, 24, 1], [80, 24, 8], [40, 10, 1], [40, 10, 8],
] as const)('appending 1, 5 and 30 rows at %ix%i with %i text rows keeps every row in order', async (columns, rows, textRows) => {
  const { term, screen } = setup(columns, rows, textRows);
  await term.seed(rows);
  screen.start();
  screen.flushNow();
  const g = geometry(columns, rows);
  const live = liveRows(g, textRows);
  const shell = numbered('shell', rows);
  let written: string[] = [];
  for (const [count, from] of [[1, 1], [5, 2], [30, 7]] as const) {
    const added = numbered('row', count, from);
    screen.append(plainRows(added));
    screen.flushNow();
    written = [...written, ...added];
    const above = rows - live.length;
    const padding = Math.max(0, above - written.length);
    expect(await term.all()).toEqual([...shell, ...written, ...Array(padding).fill(''), ...live]);
  }
  // The cursor is in the box after each frame.
  expect((await term.cursor()).row).toBeGreaterThan(rows - live.length);
});

test('growth into a full screen, more output and a shrink keep every conversation row', async () => {
  const { term, screen, live } = setup(80, 24, 1);
  await term.seed(24);
  screen.start();
  screen.append(plainRows(numbered('row', 30)));
  screen.flushNow();
  live.textRows = 8;
  screen.flushNow();
  screen.append(plainRows(numbered('row', 5, 31)));
  screen.flushNow();
  live.textRows = 1;
  screen.flushNow();
  const g = geometry(80, 24);
  const transcript = [...numbered('shell', 24), ...numbered('row', 35)];
  // The shrink leaves seven blank rows between the conversation and the box.
  expect(await term.all()).toEqual([...transcript, ...Array(7).fill(''), ...liveRows(g, 1)]);
  screen.append(plainRows(numbered('row', 3, 36)));
  screen.flushNow();
  expect(await term.all()).toEqual([...transcript, ...numbered('row', 3, 36), ...Array(4).fill(''), ...liveRows(g, 1)]);
});

test('a 200-cell code row is split into physical rows with nothing lost', async () => {
  const { term, screen } = setup(80, 24);
  await term.seed(24);
  screen.start();
  const code = '0123456789'.repeat(20);
  screen.append([[{ text: code, styles: ['code'] }]]);
  screen.flushNow();
  const all = await term.all();
  expect(all.slice(24, 27)).toEqual([code.slice(0, 79), code.slice(79, 158), code.slice(158)]);
  expect(all.slice(24, 27).join('')).toBe(code);
});

test('an overlay covers rows above the box, rows append under it, and closing restores them with nothing in the scrollback', async () => {
  const { term, screen, live } = setup(80, 24);
  await term.seed(24);
  screen.start();
  screen.append(plainRows(numbered('row', 15)));
  screen.flushNow();
  screen.openOverlay(plainRows(['overlay A', 'overlay B', 'overlay C', 'overlay D', 'overlay E', 'overlay F', 'overlay G']));
  screen.flushNow();
  const g = geometry(80, 24);
  let view = await term.viewport();
  expect(view.slice(13, 20)).toEqual(['overlay A', 'overlay B', 'overlay C', 'overlay D', 'overlay E', 'overlay F', 'overlay G']);
  // Rows arriving under the overlay scroll the conversation, never the overlay.
  screen.append(plainRows(numbered('row', 10, 16)));
  screen.flushNow();
  view = await term.viewport();
  expect(view.slice(13, 20)).toEqual(['overlay A', 'overlay B', 'overlay C', 'overlay D', 'overlay E', 'overlay F', 'overlay G']);
  // The live region shrinks and grows under the overlay.
  live.textRows = 4;
  screen.flushNow();
  live.textRows = 1;
  screen.flushNow();
  screen.closeOverlay();
  screen.flushNow();
  screen.append(plainRows(numbered('row', 30, 26)));
  screen.flushNow();
  const all = await term.all();
  expect(all.join('\n')).not.toContain('overlay');
  expect(all).toEqual([...numbered('shell', 24), ...numbered('row', 55), ...liveRows(g, 1)]);
});

test('overlay open, then the live region shrinks, closes and scrolls: no overlay text anywhere', async () => {
  const { term, screen, live } = setup(80, 24, 6);
  await term.seed(24);
  screen.start();
  screen.append(plainRows(numbered('row', 20)));
  screen.flushNow();
  screen.openOverlay(plainRows(['overlay 1', 'overlay 2', 'overlay 3']));
  screen.flushNow();
  live.textRows = 1;
  screen.flushNow();
  expect((await term.viewport()).filter(text => text.startsWith('overlay'))).toHaveLength(3);
  screen.closeOverlay();
  screen.flushNow();
  screen.append(plainRows(numbered('row', 40, 21)));
  screen.flushNow();
  expect((await term.all()).join('\n')).not.toContain('overlay');
});

test('resize repaints only the viewport rows: 80→50→100 columns and 24→12→3 rows, then 80→16', async () => {
  const { term, screen, timers } = setup(80, 24);
  await term.seed(24);
  screen.start();
  const wide = numbered('row', 12).map(text => text + ' ' + 'w'.repeat(60));
  screen.append(plainRows(wide));
  screen.flushNow();
  const resize = async (columns: number, rows: number) => {
    await term.resize(columns, rows);
    screen.resized();
    // Nothing is drawn while the resize settles; appends are buffered.
    const before = term.frames.length;
    timers.advance(99);
    expect(term.frames.length).toBe(before);
    timers.advance(1);
    return term.viewport();
  };
  let view = await resize(50, 24);
  // Each 72-cell row now takes two physical rows: 24 rows top-aligned, the oldest overflow scrolled away.
  const split = wide.flatMap(text => [text.slice(0, 49), text.slice(49)]);
  expect(view.slice(0, 20)).toEqual(split.slice(-20));
  expect(view.slice(20)).toEqual(liveRows(geometry(50, 24), 1));
  view = await resize(100, 24);
  expect(view.slice(0, 20).filter(Boolean)).toEqual(split.slice(-20).reduce<string[]>((rows, text, index) =>
    index % 2 ? [...rows.slice(0, -1), rows.at(-1)! + text] : [...rows, text], []));
  view = await resize(100, 12);
  expect(view.slice(8)).toEqual(liveRows(geometry(100, 12), 1));
  expect(view.slice(0, 8)).toEqual(wide.slice(-8));
  view = await resize(100, 3);
  expect(view).toEqual([wide.at(-1), '> input', 'status']);
  screen.append(plainRows(['after']));
  screen.flushNow();
  expect(await term.viewport()).toEqual(['after', '> input', 'status']);
  view = await resize(16, 3);
  // Under 20 columns there is no live region; appends still work.
  expect(view.filter(Boolean).at(-1)).toBe('after');
  screen.append(plainRows(['tiny']));
  screen.flushNow();
  expect(await term.viewport()).toEqual(['after', 'tiny', '']);
});

test('a streaming 100→40→100 drag ending at the original size resets each viewport row before replay', async () => {
  const { term, screen, timers } = setup(100, 24);
  await term.seed(24);
  const header = 'kai chat | new chat';
  const before = [header, 'first ' + 'a'.repeat(64), 'second ' + 'b'.repeat(64)];
  const during = ['third ' + 'c'.repeat(64), 'fourth ' + 'd'.repeat(64)];
  screen.start();
  screen.append(plainRows(before));
  screen.flushNow();
  await term.resize(40, 24);
  screen.resized();
  const frames = term.frames.length;
  screen.append(plainRows(during.slice(0, 1)));
  timers.advance(60);
  await term.resize(100, 24);
  screen.resized();
  screen.append(plainRows(during.slice(1)));
  timers.advance(99);
  expect(term.frames).toHaveLength(frames);
  timers.advance(1);
  const view = await term.viewport();
  expect(view).toEqual([...before, ...during, ...Array(15).fill(''), ...liveRows(geometry(100, 24), 1)]);
  expect(view.filter(line => line.includes(header))).toEqual([header]);
  expect(term.frames.at(-1)).not.toMatch(/\x1b\[[23]J/);
  expect((await term.scrollback()).slice(0, 24)).toEqual(numbered('shell', 24));
  expect(term.frames.at(-1)?.startsWith(resizePrefix(24))).toBe(true);
});

test('resize breaks soft-wrap joins even when erasing cells retains the wrap flag', async () => {
  const { term, screen, timers } = setup(100, 24, 1, {
    live: () => ({ rows: plainRows(['status']), cursor: { row: 0, col: 0 } }),
  });
  // xterm 6 normally resets its continuation flag on EL2. Keep it to model
  // the retained reflow metadata, using xterm's own reflow and line feeds.
  type BufferLine = { isWrapped: boolean };
  const { _core: { _inputHandler: handler } } = term.term as unknown as {
    _core: { _inputHandler: {
      _activeBuffer: { ybase: number; y: number; lines: { get(index: number): BufferLine } };
      eraseInLine(params: { params: number[] }): boolean;
    } };
  };
  const keepWrap = term.term.parser.registerCsiHandler({ final: 'K' }, params => {
    if (params[0] !== 2) return false;
    const buffer = handler._activeBuffer;
    const line = buffer.lines.get(buffer.ybase + buffer.y);
    const wrapped = line.isWrapped;
    const handled = handler.eraseInLine({ params: [2] });
    line.isWrapped = wrapped;
    return handled;
  });
  try {
    const rows = ['LEFT ' + 'a'.repeat(35), 'RIGHT ' + 'b'.repeat(64), 'kai chat | new chat'];
    const hasWrapped = () => {
      const buffer = term.term.buffer.active;
      return Array.from({ length: 24 }, (_, y) => buffer.getLine(buffer.baseY + y)?.isWrapped).some(Boolean);
    };
    screen.start();
    screen.append(plainRows(rows));
    screen.flushNow();
    await term.resize(40, 24);
    expect(hasWrapped()).toBe(true);
    screen.resized();
    screen.append(plainRows(['streamed']));
    timers.advance(100);
    const narrow = await term.viewport();
    expect(hasWrapped()).toBe(false);
    await term.resize(100, 24);
    // Check reflow before kai's next repaint can cover a join.
    expect((await term.viewport()).filter(Boolean)).toEqual(narrow.filter(Boolean));
    screen.resized();
    timers.advance(100);
    expect(await term.viewport()).toEqual([...rows, 'streamed', ...Array(19).fill(''), 'status']);
  } finally {
    keepWrap.dispose();
  }
});

test('close during resize runs the row reset and drains appends and clear in order', async () => {
  const { term, screen, timers } = setup(100, 24, 1, {
    live: () => ({ rows: plainRows(['status']), cursor: { row: 0, col: 0 } }),
  });
  await term.seed(24);
  screen.start();
  screen.append(plainRows(['first']));
  screen.flushNow();
  await term.resize(40, 24);
  screen.resized();
  screen.append(plainRows(['before clear']));
  screen.clear();
  screen.append(plainRows(['after clear']));
  screen.close(plainRows(['Session']));
  expect((await term.scrollback()).filter(Boolean)).toEqual([...numbered('shell', 24), 'first', 'before clear']);
  expect((await term.viewport()).filter(Boolean)).toEqual(['after clear', 'Session']);
  expect(timers.pending()).toBe(0);
  expect(term.frames.at(-1)?.startsWith(resizePrefix(24))).toBe(true);
});

test('a resize overtaking frame composition skips the stale write and replays the pending operations', async () => {
  const size = { columns: 100, rows: 24 };
  let overtake = false;
  const { term, screen, timers } = setup(100, 24, 1, {
    size: () => size,
    live: () => ({ rows: plainRows(['status']), cursor: { row: 0, col: 0 } }),
    paint: row => {
      if (overtake) size.columns = 40;
      return rowText(row);
    },
  });
  screen.start();
  screen.append(plainRows(['first']));
  screen.flushNow();
  const frames = term.frames.length;
  overtake = true;
  screen.append(plainRows(['before clear']));
  screen.clear();
  expect(term.frames).toHaveLength(frames);
  overtake = false;
  screen.append(plainRows(['after clear']));
  await term.resize(40, 24);
  timers.advance(100);
  expect((await term.scrollback()).filter(Boolean)).toEqual(['first', 'before clear']);
  expect((await term.viewport()).slice(0, 2)).toEqual(['after clear', '']);
  expect(term.frames.at(-1)?.startsWith(resizePrefix(24))).toBe(true);
});

test('a value registered during resize is redacted before a buffered row first paints', async () => {
  const secret = 'synthetic-late-secret';
  let registered = false;
  const { term, screen, timers } = setup(80, 24, 1, {
    redact: text => registered ? text.replaceAll(secret, '[redacted]') : text,
  });
  screen.start();
  await term.resize(40, 24);
  screen.resized();
  screen.append([[{ text: 'row synthetic-late-', styles: ['bold'] }, { text: 'secret' }]]);
  registered = true;
  timers.advance(100);
  expect(term.frames.join('')).not.toContain(secret);
  expect((await term.viewport())[0]).toBe('row [redacted]');
});

test('/clear pushes a full viewport into the scrollback without the frame and starts again at the top', async () => {
  const { term, screen } = setup(80, 24);
  await term.seed(24);
  screen.start();
  screen.append(plainRows(numbered('row', 40)));
  screen.flushNow();
  screen.clear();
  const g = geometry(80, 24);
  expect(await term.viewport()).toEqual([...Array(20).fill(''), ...liveRows(g, 1)]);
  expect(await term.scrollback()).toEqual([...numbered('shell', 24), ...numbered('row', 40), ...Array(4).fill('')]);
  screen.append(plainRows(['after clear']));
  screen.flushNow();
  expect((await term.viewport())[0]).toBe('after clear');
});

test.each([false, true])('/clear during resize preserves ordering across the clear (append after: %s)', async appendAfter => {
  const { term, screen, timers } = setup(80, 24);
  screen.start();
  screen.append(plainRows(numbered('row', 18)));
  screen.flushNow();
  await term.resize(80, 40);
  screen.resized();
  const before = term.frames.length;
  screen.append(plainRows(numbered('row', 4, 19)));
  screen.clear();
  if (appendAfter) screen.append(plainRows(['after clear']));
  timers.advance(99);
  expect(term.frames).toHaveLength(before);
  timers.advance(1);
  expect((await term.scrollback()).filter(Boolean)).toEqual(numbered('row', 22));
  const aboveBox = (await term.viewport()).slice(0, 36);
  expect(aboveBox).toEqual(appendAfter ? ['after clear', ...Array(35).fill('')] : Array(36).fill(''));
});

test('redrawing retains every logical row the viewport references past 500', async () => {
  const { term, screen } = setup(40, 530);
  screen.start();
  const rows = numbered('row', 540);
  screen.append(plainRows(rows));
  screen.flushNow();
  screen.redraw();
  expect((await term.viewport()).slice(0, 526)).toEqual(rows.slice(-526));
  expect((await term.all()).filter(line => line.startsWith('row '))).toEqual(rows);
});

test('close clears the frame, writes the session row, leaves the cursor below it and draws nothing more', async () => {
  const { term, screen, timers } = setup(80, 24);
  await term.seed(24);
  screen.start();
  screen.append(plainRows(numbered('row', 3)));
  screen.flushNow();
  screen.append(plainRows(['row 04']));
  screen.close(plainRows(['Session: 1 message']));
  const frames = term.frames.length;
  timers.advance(1000);
  screen.append(plainRows(['late']));
  screen.invalidate();
  screen.resized();
  timers.advance(1000);
  expect(term.frames.length).toBe(frames);
  expect(timers.pending()).toBe(0);
  term.feed('PS>');
  const view = await term.viewport();
  expect(view.slice(0, 6)).toEqual([...numbered('row', 4), 'Session: 1 message', 'PS>']);
  expect(view.slice(6).every(text => text === '')).toBe(true);
  expect(term.frames.at(-1)).toContain('\x1b[?25h');
  expect(term.frames.at(-1)).toContain('\x1b[23;0t');
  expect(term.frames.at(-1)).toContain('\x1b[?2004l');
});

test('close on a full viewport opens a fresh row for the prompt', async () => {
  const { term, screen } = setup(40, 10);
  await term.seed(10);
  screen.start();
  screen.append(plainRows(numbered('row', 30)));
  screen.flushNow();
  screen.close(plainRows(['Session']));
  term.feed('$');
  const all = await term.all();
  while (all.at(-1) === '') all.pop();
  expect(all).toEqual([...numbered('shell', 10), ...numbered('row', 30), 'Session', '$']);
  expect(all.join('\n')).not.toMatch(/[╭╰│]|status/u);
});

test('every frame is synchronized, hides the cursor while drawing and positions rows absolutely', async () => {
  const { term, screen } = setup(80, 24);
  await term.seed(24);
  screen.start();
  screen.append(plainRows(numbered('row', 30)));
  screen.flushNow();
  screen.close();
  for (const frame of term.frames) {
    expect(frame.startsWith('\x1b[22;0t\x1b[?2004h\x1b[?2026h') || frame.startsWith('\x1b[?2026h\x1b[?25l')).toBe(true);
    expect(frame).toContain('\x1b[?2026l');
    // A \n is only ever written right after moving to the last row.
    for (const match of frame.matchAll(/\n+/g)) expect(frame.slice(0, match.index)).toMatch(/\x1b\[24;1H$/);
  }
});

test('the best-effort restore clears the live region, parks the cursor below the conversation and runs once', async () => {
  const { term, screen } = setup(80, 24);
  await term.seed(24);
  screen.start();
  screen.append(plainRows(numbered('row', 3)));
  screen.flushNow();
  screen.restoreSync();
  screen.restoreSync();
  const restores = term.frames.filter(frame => frame.includes('\x1b[23;0t'));
  expect(restores).toHaveLength(1);
  term.feed('$');
  expect((await term.viewport()).filter(Boolean)).toEqual([...numbered('row', 3), '$']);
});

test('a failed close restores the painted footprint and parks the cursor after the last painted row', async () => {
  const { term, screen } = setup(80, 8);
  const write = vi.spyOn(term.output, 'write');
  screen.start();
  screen.append(plainRows(numbered('row', 3)));
  screen.openOverlay(plainRows(['overlay 1', 'overlay 2', 'overlay 3']));
  screen.flushNow();
  expect((await term.viewport()).slice(1, 4)).toEqual(['overlay 1', 'overlay 2', 'overlay 3']);
  write.mockImplementationOnce(() => { throw new Error('fixture write failure'); });
  screen.append(plainRows(['pending']));
  expect(() => screen.close(plainRows(['Session']))).toThrow('fixture write failure');
  term.feed('$');
  const view = await term.viewport();
  expect(view.slice(0, 4)).toEqual([...numbered('row', 3), '$']);
  expect(view.slice(4).every(line => line === '')).toBe(true);
});

test('best-effort restore on a full viewport scrolls once to leave room for the shell prompt', async () => {
  const { term, screen } = setup(40, 2);
  screen.start();
  screen.append(plainRows(['first', 'last']));
  screen.flushNow();
  screen.restoreSync();
  term.feed('$');
  expect((await term.all()).filter(Boolean)).toEqual(['first', 'last', '$']);
});

test('live frame overlay restores late-redacted rows on ordinary close, scroll, height change and clear', async () => {
  let overlay: Row[] | undefined;
  let redact = false;
  let height = 1;
  const { term, screen } = setup(80, 12, 1, {
    live: g => ({ ...box(height)(g), overlay }),
    redact: text => redact ? text.replaceAll('fixtureTOKEN', '[redacted]') : text,
  });
  screen.start();
  screen.append(plainRows([...numbered('row', 7), 'safe fixtureTOKEN']));
  overlay = plainRows(['fixture popup']);
  screen.flushNow();
  expect((await term.viewport())[7]).toBe('fixture popup');
  redact = true;
  overlay = undefined;
  screen.flushNow();
  expect((await term.viewport())[7]).toBe('safe [redacted]');
  overlay = plainRows(['fixture popup']);
  screen.flushNow();
  height++;
  screen.append(plainRows(['later']));
  screen.flushNow();
  screen.clear();
  expect((await term.scrollback()).join('\n')).not.toContain('fixture popup');
  expect((await term.viewport()).join('\n')).toContain('fixture popup');
});

test.each([false, true])('overlay restores a wrapped logical row once after late redaction (emergency=%s)', async emergency => {
  let overlay: Row[] | undefined = plainRows(numbered('popup', 3));
  let redact = false;
  const secret = 'x'.repeat(40);
  const { term, screen } = setup(20, 10, 1, {
    live: g => ({ ...box(1)(g), overlay }),
    redact: text => redact ? text.replaceAll(secret, '[redacted]') : text,
  });
  screen.start();
  screen.append(plainRows([...numbered('row', 3), 'before-' + secret + '--after']));
  screen.flushNow();
  expect((await term.viewport()).slice(3, 6)).toEqual(numbered('popup', 3));
  redact = true;
  if (emergency) screen.restoreSync();
  else {
    overlay = undefined;
    screen.flushNow();
  }
  expect((await term.viewport()).slice(0, 6)).toEqual([...numbered('row', 3), 'before-[redacted]--', 'after', '']);
});

test.each([false, true])('a suffix-only overlay restores the full wrapped row (emergency=%s)', async emergency => {
  let overlay: Row[] | undefined = plainRows(['popup']);
  let redact = false;
  const secret = 'X'.repeat(19);
  const middle = 'B'.repeat(19);
  const { term, screen } = setup(20, 10, 1, {
    live: g => ({ ...box(1)(g), overlay }),
    redact: text => redact ? text.replaceAll(secret, '[redacted]') : text,
  });
  screen.start();
  screen.append(plainRows([...numbered('row', 3), secret + middle + 'suffix']));
  screen.flushNow();
  expect((await term.viewport()).slice(3, 6)).toEqual([secret, middle, 'popup']);

  redact = true;
  if (emergency) screen.restoreSync();
  else {
    overlay = undefined;
    screen.flushNow();
  }
  const restored = ['[redacted]' + middle.slice(0, 9), middle.slice(9) + 'suffix', ''];
  expect((await term.viewport()).slice(3, 6)).toEqual(restored);
  if (!emergency) {
    // Scroll the first physical part away, then redraw from the updated offset.
    screen.append(plainRows(numbered('later', 4)));
    screen.flushNow();
    screen.redraw();
    expect((await term.viewport()).slice(0, 5)).toEqual([restored[1], ...numbered('later', 4)]);
  }
});

test('emergency restore clears a submitted overlay already on screen before its write callback', async () => {
  let overlay: Row[] | undefined;
  const { term, screen } = setup(80, 10, 1, { live: g => ({ ...box(1)(g), overlay }) });
  const conversation = numbered('row', 6);
  screen.start();
  screen.append(plainRows(conversation));
  screen.flushNow();
  expect((await term.viewport()).slice(0, 6)).toEqual(conversation);
  const write = term.output.write;
  let release: (() => void) | undefined;
  vi.spyOn(term.output, 'write').mockImplementationOnce((data, callback) => write(data, () => {
    release = callback;
  }));
  overlay = plainRows(numbered('popup', 3));
  screen.flushNow();
  expect((await term.viewport()).slice(3, 6)).toEqual(numbered('popup', 3));
  expect(release).toBeTypeOf('function');
  screen.restoreSync();
  expect(await term.viewport()).toEqual([...conversation, '', '', '', '']);
  release?.();
});

test('emergency restore uses confirmed conversation when a scrolling frame write fails', async () => {
  let overlay = plainRows(numbered('popup', 3));
  const { term, screen } = setup(80, 10, 1, { live: g => ({ ...box(1)(g), overlay }) });
  const conversation = numbered('row', 6);
  screen.start();
  screen.append(plainRows(conversation));
  screen.flushNow();
  expect((await term.viewport()).slice(0, 6)).toEqual([...conversation.slice(0, 3), ...numbered('popup', 3)]);

  // The next frame would scroll by one row and cover an extra row. The
  // write callback reports an error before the emulator gets those bytes.
  vi.spyOn(term.output, 'write').mockImplementationOnce((_data, callback) => {
    callback?.(new Error('fixture write failure'));
  });
  overlay = plainRows(numbered('new popup', 4));
  screen.append(plainRows(['row 7']));
  screen.flushNow();
  screen.restoreSync();
  expect(await term.viewport()).toEqual([...conversation, '', '', '', '']);
});

test('a host height shrink can move covered rows before the settled reset, which adds none', async () => {
  const overlay = plainRows(numbered('fixture popup', 10));
  const { term, screen, timers } = setup(80, 18, 1, { live: g => ({ ...box(1)(g), overlay: overlay.slice(-g.rows + 4) }) });
  screen.start();
  screen.append(plainRows(numbered('row', 14)));
  screen.flushNow();
  await term.resize(80, 8);
  const host = (await term.scrollback()).filter(row => row.startsWith('fixture popup'));
  screen.resized();
  timers.advance(100);
  const after = (await term.scrollback()).filter(row => row.startsWith('fixture popup'));
  expect(after).toEqual(host);
  expect((await term.viewport()).slice(0, 4)).toEqual(numbered('fixture popup', 4, 7));
});

test('a resize timer reports a write error through the scheduled frame error handler', async () => {
  const onError = vi.fn();
  const { term, screen, timers } = setup(80, 24, 1, { onError });
  screen.start();
  screen.flushNow();
  await term.resize(100, 24);
  const failure = new Error('fixture resize write failure');
  vi.spyOn(term.output, 'write').mockImplementationOnce(() => { throw failure; });
  screen.resized();
  timers.advance(100);
  expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
});

test('a title set by compose is written in that frame without scheduling another', async () => {
  let title = 'first';
  let screen: Screen;
  const setupScreen = setup(80, 24, 1, { live: g => {
    screen.setTitle(title);
    return box(1)(g);
  } });
  const { term, timers } = setupScreen;
  screen = setupScreen.screen;
  screen.start();
  screen.flushNow();
  expect(term.frames.at(-1)).toContain('\x1b]0;first\x07');
  expect(timers.pending()).toBe(0);
  title = 'second';
  screen.invalidate();
  timers.advance(16);
  expect(term.frames.at(-1)).toContain('\x1b]0;second\x07');
  expect(timers.pending()).toBe(0);
  timers.advance(50);
  expect(term.frames).toHaveLength(3);
});
