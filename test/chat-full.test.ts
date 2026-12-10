import { appendFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { Http } from '../src/api/http.js';
import { ChatStream, type ChatEvent } from '../src/api/sse.js';
import { SSO } from '../src/auth/cookies.js';
import type { ChatIO } from '../src/chat/input.js';
import { ScreenUI } from '../src/chat/screen-ui.js';
import type { ChatState } from '../src/chat/turn.js';
import { chatMode } from '../src/commands/chat.js';
import { defaults } from '../src/config.js';
import { tuning } from '../src/util/estimate.js';
import { runGit } from '../src/util/review.js';
import {
  accountingDelay, cleanup, deferred, fakeSite, fns, openFull, serverFn, sse, stream, threadId, token, unfinishedAnswer,
} from './chat-site.js';
import { emulator, frameText, manualTimers, numbered, plainRows } from './tui-harness.js';

const gate = vi.hoisted(() => ({ name: '', started: () => {}, release: Promise.resolve() }));

vi.mock('node:timers/promises', async original => {
  const timers = await original<typeof import('node:timers/promises')>();
  return { ...timers, setTimeout: vi.fn<typeof timers.setTimeout>((ms, value, options) =>
    ms === accountingDelay ? Promise.resolve(value) : timers.setTimeout(ms, value, options)) };
});

// /attach reads files; a gated name holds its lstat so the command stays busy.
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, lstat: (async (...args: Parameters<typeof fs.lstat>) => {
    if (gate.name && String(args[0]).includes(gate.name)) {
      gate.started();
      await gate.release;
    }
    return fs.lstat(...args);
  }) as typeof fs.lstat };
});

vi.setConfig({ testTimeout: 30_000 });

const dumpFile = process.env.KAI_DUMP;
export const dump = (text: string) => { if (dumpFile) appendFileSync(dumpFile, '\n----\n' + text); };

const originalDelay = tuning.usageRereadMs;
afterEach(async () => {
  gate.name = '';
  await cleanup();
  tuning.usageRereadMs = originalDelay;
  vi.mocked(delay).mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const textOf = (site: Awaited<ReturnType<typeof fakeSite>>) => site.chats.map(chat => chat.message.parts.at(-1)?.text);
const lines = async (chat: Awaited<ReturnType<typeof openFull>>) => (await chat.term.all()).map(line => line.trimEnd());

function withScreen(columns: number, rows: number, holdWrite?: (bytes: string, write: () => void) => void,
  redact = (text: string) => text) {
  const term = emulator(columns, rows);
  const timers = manualTimers();
  const stdin = new PassThrough();
  const stdout = holdWrite ? new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      const bytes = chunk.toString();
      holdWrite(bytes, () => { term.output.write(bytes, done); });
    },
  }) : Object.assign(new EventEmitter(), { write: term.output.write });
  Object.defineProperties(stdout, {
    columns: { get: () => term.size.columns }, rows: { get: () => term.size.rows },
  });
  const io = { stdin, stdout, stderr: new PassThrough() } as unknown as ChatIO;
  const ui = new ScreenUI(io, { timers, redact, theme: 'default', longWords: 'keep', widthSetting: 'auto' });
  ui.start();
  ui.ready();
  const resize = async (width: number) => {
    await term.resize(width, rows);
    stdout.emit('resize');
  };
  return { ui, stdin, term, timers, resize };
}

async function trainChatPrice(history: string, dollarsPerMillion: number, output: number) {
  const row = { cmd: 'chat', model: 'gpt-6-1-sol', sends: 1, turns: [{
    matched: true, promptTokens: 100, noCacheTokens: 100, cacheReadTokens: 0,
    completionTokens: output, usdMicros: (100 + 5 * output) * dollarsPerMillion,
  }] };
  await writeFile(history, (JSON.stringify(row) + '\n').repeat(3));
}

// A chat stream that sends everything before text-end, then waits for the gate.
function heldStream(events: string, release: Promise<void>, sent: () => void) {
  const cut = events.indexOf('data: {"type":"text-end"');
  return new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(events.slice(0, cut)));
      sent();
      await release;
      controller.enqueue(new TextEncoder().encode(events.slice(cut)));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

test('chat tool activity follows outstanding call IDs through text commits and stream end', async () => {
  const site = await fakeSite();
  const chat = await openFull(site);
  const start = (id: string, toolName: string) => ({ type: 'tool-input-start', toolCallId: id, toolName });
  const input = (id: string) => ({ type: 'tool-input-available', toolCallId: id, toolName: 'read_fixture', input: { path: id + '.txt' } });
  const end = (id: string) => ({ type: 'tool-output-available', toolCallId: id, output: 'ok' });
  const batches = [
    sse({ type: 'start', messageId: 'fixture-message' }, start('older', 'outer_fixture'), start('a', 'read_fixture'),
      input('a'), start('b', 'read_fixture'), input('b'), { type: 'text-delta', id: 'txt', delta: 'committed answer\n' }),
    sse(end('b')),
    sse(end('a')),
    sse(end('older'), start('start-only', 'temporary_fixture')),
    sse({ type: 'finish', finishReason: 'stop' }, '[DONE]'),
  ];
  const events: ChatEvent[] = [];
  const parser = new ChatStream(event => events.push(event), undefined, { chatEvents: true });
  const encoded = batches.map(batch => new TextEncoder().encode(batch));
  await parser.consume((async function* () { yield* encoded; })());
  expect(events.filter(event => event.type === 'tool-start' || event.type === 'tool-end')).toEqual([
    { type: 'tool-start', toolCallId: 'older', name: 'outer_fixture' },
    { type: 'tool-start', toolCallId: 'a', name: 'read_fixture' },
    { type: 'tool-start', toolCallId: 'b', name: 'read_fixture' },
    { type: 'tool-end', toolCallId: 'b' }, { type: 'tool-end', toolCallId: 'a' },
    { type: 'tool-end', toolCallId: 'older' }, { type: 'tool-start', toolCallId: 'start-only', name: 'temporary_fixture' },
    { type: 'tool-end', toolCallId: 'start-only' },
  ]);
  expect(parser.toolCalls.map(tool => tool.toolCallId)).toEqual(['a', 'b', 'older']);

  const body = deferred<ReadableStreamDefaultController<Uint8Array>>();
  site.options.hook = url => url.pathname === '/api/chat' ? new Response(new ReadableStream<Uint8Array>({
    start(controller) { body.resolve(controller); },
  }), { headers: { 'content-type': 'text/event-stream' } }) : undefined;
  await chat.ready();
  chat.type('test tools\r');
  const controller = await chat.within(body.promise, 'the tool stream');
  controller.enqueue(encoded[0]);
  await chat.waitFor(screen => screen.includes('using read_fixture') && screen.includes('committed answer'));
  controller.enqueue(encoded[1]);
  await chat.waitFor(screen => screen.includes('using read_fixture') && screen.includes('· read_fixture b.txt'));
  controller.enqueue(encoded[2]);
  await chat.waitFor(screen => screen.includes('using outer_fixture') && screen.includes('· read_fixture a.txt'));
  controller.enqueue(encoded[3]);
  await chat.waitFor(screen => screen.includes('using temporary_fixture'));
  controller.enqueue(encoded[4]);
  controller.close();
  await chat.turns(1);
  expect(await chat.view()).not.toContain('using ');
  expect(await chat.quit()).toBe(0);
});

test('popup filters commands, dismisses through movement, and preserves argument suffixes', async () => {
  const site = await fakeSite();
  const chat = await openFull(site);
  await chat.ready();
  chat.type('/');
  await chat.waitFor(screen => screen.includes('› /attach') && screen.includes('more'));
  const afterDraw = chat.term.frames.length;
  await delay(100);
  expect(chat.term.frames.length).toBe(afterDraw);
  chat.type('co extra\x01\x1b[C\x1b[C\x1b[C');
  await chat.waitFor(screen => screen.includes('› /copy') && screen.includes('/cost'));
  chat.type('\x1b');
  await chat.waitFor(screen => !screen.includes('› /copy'));
  chat.type('\x1b[D\x1b[C');
  await delay(80);
  expect(await chat.view()).not.toContain('› /copy');
  chat.type('\t');
  await chat.waitFor(screen => screen.includes('› /copy'));
  chat.type('\x1b[B');
  await chat.waitFor(screen => screen.includes('› /cost'));
  chat.type('\r');
  await chat.waitFor((_screen, all) => all.includes('Usage: /cost'));
  expect(site.chats).toHaveLength(0);
  expect(await chat.quit()).toBe(0);
});

test('held popup frame does not own Enter or Tab until its selected entry is delivered', async () => {
  let release: (() => void) | undefined;
  const held = deferred();
  const { ui, stdin, term, timers } = withScreen(80, 24, (bytes, write) => {
    if (frameText(bytes).includes('› /copy') && !release) { release = write; held.resolve(); }
    else write();
  });
  const submit = vi.fn();
  ui.onSubmit = submit;
  ui.attach({ title: '', model: 'fixture-model', effort: 'medium', usdMicros: 0, estimates: {}, pots: { weeklyUsd: 5 } } as ChatState,
    'fixture-list-cache.json');
  try {
    await term.settle();
    stdin.write('/co');
    timers.advance(32);
    await held.promise;
    stdin.write('\t');
    expect(ui.editor.text).toBe('/co');
    stdin.write('\r');
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: '/co' }));
    release!();
    await term.settle();
    stdin.write('/co');
    timers.advance(32);
    await term.settle();
    stdin.write('\r');
    // The delivered /copy command-name entry inserts a space and opens the argument list.
    expect(ui.editor.text).toBe('/copy ');
    expect(submit).toHaveBeenCalledTimes(1);
  } finally { ui.close(); }
});

test('PageDown survives delivery of an older panel frame', async () => {
  let hold = false;
  let release: (() => void) | undefined;
  const { ui, stdin, term, timers } = withScreen(80, 10, (bytes, write) => {
    if (hold && frameText(bytes).includes('panel 01')) {
      release = write;
      hold = false;
    } else write();
  });
  try {
    await term.settle();
    ui.showPanel(plainRows(numbered('panel', 15)), false);
    timers.advance(32);
    expect((await term.viewport()).filter(row => row.startsWith('panel '))).toEqual(numbered('panel', 5));
    hold = true;
    ui.out('conversation update under panel');
    timers.advance(32);
    expect(release).toBeTypeOf('function');
    stdin.write('\x1b[6~');
    release!();
    await term.settle();
    timers.advance(32);
    expect((await term.viewport()).filter(row => row.startsWith('panel '))).toEqual(numbered('panel', 5, 6));
  } finally { ui.close(); }
});

test('a delivered popup row with a redacted selection label leaves Enter to the editor', async () => {
  const { ui, stdin, term, timers } = withScreen(80, 8, undefined,
    text => text.replaceAll(' › /cost', '[redacted]'));
  const submit = vi.fn();
  ui.onSubmit = submit;
  ui.attach({ title: '', model: 'fixture-model', effort: 'medium', usdMicros: 0, estimates: {}, pots: { weeklyUsd: 5 } } as ChatState,
    'fixture-list-cache.json');
  try {
    await term.settle();
    stdin.write('/cos');
    timers.advance(32);
    expect((await term.viewport()).join('\n')).toContain('[redacted]');
    stdin.write('\r');
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '/cos' }));
  } finally { ui.close(); }
});

test('same-chunk partial effort and Enter submit as typed before high is delivered', async () => {
  const site = await fakeSite();
  const chat = await openFull(site);
  await chat.ready();
  chat.type('/effort hi\r');
  await chat.waitFor((_screen, all) => all.includes('Usage: /effort'));
  chat.type('/effort hi');
  await chat.waitFor(screen => screen.includes('› high'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('Effort: high'));
  expect(await chat.quit()).toBe(0);
});

test('Esc dismisses a popup across cursor movement and several streaming spinner frames', async () => {
  const { ui, stdin, term, timers } = withScreen(80, 24);
  ui.attach({ title: '', model: 'fixture-model', effort: 'medium', usdMicros: 0, estimates: {}, pots: { weeklyUsd: 5 } } as ChatState,
    'fixture-list-cache.json');
  try {
    ui.setPhase('streaming');
    ui.beginAnswer('fixture-model', false);
    stdin.write('/co');
    timers.advance(32);
    expect((await term.viewport()).join('\n')).toContain('› /copy');
    stdin.write('\x1b');
    timers.advance(80);
    expect((await term.viewport()).join('\n')).not.toContain('› /copy');
    const from = term.frames.length;
    stdin.write('\x1b[D\x1b[C');
    for (let i = 0; i < 3; i++) {
      timers.advance(110);
      await term.settle();
    }
    const frames = term.frames.slice(from).map(frameText);
    expect(new Set(frames.map(frame => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?= thinking)/u.exec(frame)?.[0]).filter(Boolean)).size)
      .toBeGreaterThanOrEqual(3);
    expect(frames.join('\n')).not.toMatch(/› \/copy|↑↓ tab move/u);
  } finally { ui.close(); }
});

test('a zero-match copy query lets Esc reach the streaming stop handler', async () => {
  const { ui, stdin, term, timers } = withScreen(80, 24);
  ui.attach({ title: '', model: 'fixture-model', effort: 'medium', usdMicros: 0, estimates: {}, pots: { weeklyUsd: 5 },
    lastAnswer: { text: '~~~txt\nfixture block\n~~~\n', reasoning: [] } } as ChatState, 'fixture-list-cache.json');
  try {
    ui.setPhase('streaming');
    ui.beginAnswer('fixture-model', false);
    stdin.write('/copy ');
    timers.advance(32);
    expect((await term.viewport()).join('\n')).toContain('› last answer');
    stdin.write('z');
    timers.advance(32);
    expect((await term.viewport()).join('\n')).not.toContain('↑↓ tab move');
    stdin.write('\x1b');
    timers.advance(80);
    expect((await term.viewport()).join('\n')).toContain('Press Esc again to stop');
  } finally { ui.close(); }
});

test('Enter refuses a newly registered secret in an already delivered entry before repaint', async () => {
  let secret = '';
  const { ui, stdin, term, timers } = withScreen(80, 24, undefined,
    text => secret ? text.replaceAll(secret, '[redacted]') : text);
  const submit = vi.fn();
  ui.onSubmit = submit;
  ui.attach({ title: '', model: 'fixture-model', effort: 'medium', usdMicros: 0,
    estimates: { 'fixture-candidate': { weeklyPercent: 1, weeklyPercentPer100kTokens: 1 } },
    pots: { weeklyUsd: 5 } } as ChatState, 'fixture-list-cache.json');
  try {
    stdin.write('/model fi');
    timers.advance(32);
    expect((await term.viewport()).join('\n')).toContain('› fixture-candidate');
    secret = 'fixture-candidate';
    const before = term.frames.length;
    stdin.write('\r');
    expect(term.frames).toHaveLength(before);
    expect(submit).not.toHaveBeenCalled();
    expect(ui.editor.text).toBe('/model fi');
    timers.advance(32);
    expect((await term.viewport()).join('\n')).toContain("Can't insert that here");
  } finally { ui.close(); }
});

test('popup picks only delivered selections in an 80 by 8 viewport', async () => {
  const site = await fakeSite();
  const models = numbered('fixture-model', 10).map(name => name.replace(' ', '-'));
  site.options.hook = url => url.pathname === '/_serverFn/' + fns.estimates
    ? serverFn({ estimates: Object.fromEntries(models.map(id => [id, { weeklyPercent: 1, weeklyPercentPer100kTokens: 1 }])) })
    : undefined;
  const chat = await openFull(site, { model: models[0] }, { rows: 8 });
  await chat.ready();
  chat.type('/model fixture-model-');
  await chat.waitFor(screen => screen.includes('› fixture-model-01'));
  expect(await chat.view()).not.toContain('fixture-model-06');
  chat.type('\x1b[B'.repeat(5));
  await chat.waitFor(screen => screen.includes('› fixture-model-06'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('Model: fixture-model-06'));
  expect(site.chats).toHaveLength(0);
  expect(await chat.quit()).toBe(0);
});

test('local completion keeps placeholder and grapheme units, quotes paths and hides dotfiles', async () => {
  const site = await fakeSite();
  await mkdir(join(site.home, 'fixture-dir'));
  await writeFile(join(site.home, 'fixture-dir', 'my notes.txt'), 'text');
  await writeFile(join(site.home, 'fixture-dir', '.hidden.txt'), 'hidden');
  const chat = await openFull(site);
  await chat.ready();
  chat.type('\x1b[200~line one\nline two\x1b[201~ 👩‍💻 @fixture-d');
  await chat.waitFor(screen => screen.includes('› fixture-dir'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('› my notes.txt'));
  expect(await chat.view()).not.toContain('.hidden.txt');
  chat.type('.');
  await chat.waitFor(screen => screen.includes('› .hidden.txt'));
  chat.type('\x7f');
  await chat.waitFor(screen => screen.includes('› my notes.txt'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('@"fixture-dir/my notes.txt"') && screen.includes('[Pasted text #1'));
  chat.type('\x03');
  expect(await chat.quit()).toBe(0);
});

test('mode selection: line for TERM=dumb, --raw, --line, markdown off, chat.ui line, under 40 columns or 8 rows', () => {
  const config = defaults();
  const env = { TERM: 'xterm-256color' };
  const size = { columns: 80, rows: 24 };
  expect(chatMode({}, config, size, env)).toBe('full');
  expect(chatMode({}, config, size, { TERM: 'dumb' })).toBe('line');
  expect(chatMode({ raw: true }, config, size, env)).toBe('line');
  expect(chatMode({ line: true }, config, size, env)).toBe('line');
  expect(chatMode({}, { ...config, display: { ...config.display, markdown: false } }, size, env)).toBe('line');
  expect(chatMode({}, { ...config, chat: { ...config.chat, ui: 'line' } }, size, env)).toBe('line');
  expect(chatMode({}, config, { columns: 39, rows: 24 }, env)).toBe('line');
  expect(chatMode({}, config, { columns: 80, rows: 7 }, env)).toBe('line');
  expect(chatMode({}, config, { columns: 40, rows: 8 }, { ...env, NO_COLOR: '1' })).toBe('full');
  expect(chatMode({ ui: 'full', raw: true }, config, { columns: 30, rows: 5 }, { TERM: 'dumb' })).toBe('full');
  expect(chatMode({ ui: 'line' }, config, size, env)).toBe('line');
});

test('chat picks the full interface by default and line mode under TERM=dumb', async () => {
  const site = await fakeSite();
  const full = await openFull(site, {}, { ui: 'auto' });
  await full.ready();
  expect(await full.quit()).toBe(0);
  const dumb = await fakeSite();
  vi.stubEnv('TERM', 'dumb');
  const line = await openFull(dumb, { raw: false }, { ui: 'auto' });
  await line.waitFor(screen => screen.includes('kai chat · gpt-6-1-sol · effort medium'));
  expect(await line.view()).not.toMatch(/╭/u);
  expect(await line.quit()).toBe(0);
});

test('one turn: the pending row, the user row at the send boundary, answer rows, footer and status figures', async () => {
  const site = await fakeSite();
  const quota = deferred();
  const asked = deferred();
  let held = false;
  site.options.hook = async url => {
    if (held && url.pathname === '/_serverFn/' + fns.quota) {
      asked.resolve();
      await quota.promise;
    }
  };
  const chat = await openFull(site, {}, { columns: 120, rows: 24 });
  await chat.ready();
  held = true;
  chat.type('hello\r');
  await asked.promise;
  await chat.waitFor(screen => screen.includes('sending: hello'));
  expect(chat.term.frames.at(-1)).toMatch(/\x1b\[38;2;196;239;217m[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\x1b\[39m\x1b\[38;2;143;150;158m thinking/u);
  expect(site.chats).toHaveLength(0);
  expect((await chat.term.all()).join('\n')).not.toContain('▌ hello');
  held = false;
  quota.resolve();
  await chat.waitFor(screen => screen.includes('8.1k tok') && chat.idle(screen));
  const all = await lines(chat);
  const at = all.indexOf('kai chat · new chat · gpt-6-1-sol · effort medium · web off');
  expect(all.slice(0, at)).toEqual(Array.from({ length: 24 }, (_, i) => 'shell ' + String(i + 1).padStart(2, '0')));
  expect(all.slice(at, at + 11).map(line => line.replace(/ \d+ s · /u, ' N s · '))).toEqual([
    'kai chat · new chat · gpt-6-1-sol · effort medium · web off',
    '/help for commands · Ctrl+J new line · Esc stops an answer · Ctrl+D exits',
    '',
    '▌ hello',
    '',
    'pong',
    'Chat: File Writing Test · ' + threadId,
    'kai: The site used Gemini 3.1 Flash Lite for a request to gpt-6-1-sol.',
    '',
    'Gemini 3.1 Flash Lite · medium · N s · 0.0021 USD · ≈0.21% of today · 8085 tok',
    '',
  ]);
  expect(all.at(-1)).toBe(' gpt-6-1-sol · medium · web off  │  today 16.6% · week 100%  │  0.0021 USD this session · 8.1k tok');
  expect(chat.term.frames.join('')).toContain('\x1b[38;2;196;239;217m▌\x1b[39m');
  expect(chat.term.frames.at(-1)).toContain('\x1b[38;2;196;239;217m gpt-6-1-sol\x1b[39m');
  expect(chat.term.frames.at(-1)).toContain('\x1b[38;2;196;239;217m> \x1b[39m');
  expect(all.join('\n')).not.toContain('sending:');
  expect(await chat.quit()).toBe(0);
  const closed = await lines(chat);
  expect(closed.filter(Boolean).at(-1)).toBe('Session: 1 message · $0.0021 · continue with: kai chat --select ' + threadId);
  expect(closed.join('\n')).not.toMatch(/[╭╰]|today 16/u);
  expect(chat.stderr).toBe('');
});

test.each([false, true])('exit restores the original raw state (%s) and shows the cursor', async raw => {
  const site = await fakeSite();
  const chat = await openFull(site, {}, { raw });
  await chat.ready();
  expect(chat.stdin.isRaw).toBe(true);
  expect(await chat.quit()).toBe(0);
  expect(chat.stdin.isRaw).toBe(raw);
  const last = chat.term.frames.at(-1)!;
  expect(last).toContain('\x1b[?25h');
  expect(last).toContain('\x1b[?2004l');
  expect(last).toContain('\x1b[23;0t');
  expect(chat.stderr).toBe('');
});

test('a message queued during streaming: one POST while accounting is held, then the second with the new thread', async () => {
  const site = await fakeSite();
  const finish = deferred();
  const streaming = deferred();
  const reading = deferred();
  const release = deferred();
  let held = true;
  site.options.hook = async url => {
    if (url.pathname === '/api/chat' && site.chats.length === 1) return heldStream(site.textEvents, finish.promise, streaming.resolve);
    if (held && url.pathname === '/_serverFn/' + fns.messages) {
      reading.resolve();
      await release.promise;
    }
  };
  const chat = await openFull(site);
  await chat.ready();
  chat.type('first\r');
  await streaming.promise;
  await chat.waitFor(screen => screen.includes('▌ first'));
  chat.type('second\r');
  await chat.waitFor(screen => screen.includes('queued: second'));
  finish.resolve();
  await reading.promise;
  await delay(50);
  expect(site.chats).toHaveLength(1);
  expect(await chat.view()).toContain('queued: second');
  held = false;
  release.resolve();
  await chat.waitFor(() => site.chats.length === 2);
  await chat.turns(2);
  expect(await chat.view()).not.toContain('queued:');
  expect(site.chats[0]).not.toHaveProperty('id');
  expect(site.chats[1]).toMatchObject({ id: threadId, model: 'gpt-6-1-sol', message: { parts: [{ type: 'text', text: 'second' }] } });
  expect(await chat.quit()).toBe(0);
  expect(chat.stderr).toBe('');
});

test('Ctrl+C during accounting pulls the queued message back into the empty box', async () => {
  const site = await fakeSite();
  const reading = deferred();
  const release = deferred();
  site.options.hook = async url => {
    if (url.pathname === '/_serverFn/' + fns.messages) {
      reading.resolve();
      await release.promise;
    }
  };
  const chat = await openFull(site, {}, { columns: 120 });
  await chat.ready();
  chat.type('first\r');
  await reading.promise;
  chat.type('second\r');
  await chat.waitFor(screen => screen.includes('queued: second'));
  try {
    chat.type('\x03');
    await chat.waitFor(screen => screen.includes('│ > second'));
    expect(textOf(site)).toEqual(['first']);
  } finally {
    release.resolve();
  }
  await chat.turns(1);
  await chat.waitFor(screen => screen.includes('8.1k tok') && screen.includes('│ > second'));
  expect(textOf(site)).toEqual(['first']);
  expect(await chat.quit('\x03\x04')).toBe(0);
});

test('a queued message after an upload failure is restored, not sent, and the files stay staged', async () => {
  const site = await fakeSite();
  await writeFile(join(site.home, 'notes.txt'), 'fixture notes');
  const uploading = deferred();
  const upload = deferred<Response>();
  site.options.hook = url => {
    if (url.pathname === '/api/files/upload') {
      uploading.resolve();
      return upload.promise;
    }
  };
  const chat = await openFull(site);
  await chat.ready();
  chat.type('/attach notes.txt\r');
  await chat.waitFor(screen => screen.includes('attached: notes.txt (13 B)'));
  chat.type('with file\r');
  await uploading.promise;
  chat.type('queued\r');
  await chat.waitFor(screen => screen.includes('queued: queued'));
  upload.resolve(Response.json({ message: 'synthetic upload failure' }, { status: 500 }));
  await chat.waitFor(screen => screen.includes('queued message kept'));
  const screen = await chat.view();
  expect(screen).toContain('│ > with file');
  expect(screen).toContain('│   queued');
  expect(screen).toContain('attached: notes.txt (13 B)');
  expect(screen).toContain('Nothing was sent; your attachments are still staged.');
  expect(site.chats).toHaveLength(0);
  expect(site.uploads).toEqual(['notes.txt']);
  expect(await chat.quit('\x03\x03\x03')).toBe(0);
});

test('a queued message during a cancelled /select is restored and not sent to the old chat', async () => {
  const site = await fakeSite();
  const reading = deferred();
  const hold = deferred<Response>();
  let held = false;
  site.options.hook = url => {
    if (held && url.pathname === '/_serverFn/' + fns.messages) {
      reading.resolve();
      return hold.promise;
    }
  };
  const chat = await openFull(site);
  await chat.ready();
  held = true;
  chat.type('/select ' + threadId + '\r');
  await reading.promise;
  chat.type('later\r');
  await chat.waitFor(screen => screen.includes('queued: later'));
  // The buffer is empty, so Ctrl+C cancels the command.
  chat.type('\x03');
  await chat.waitFor(screen => screen.includes('queued message kept') && screen.includes('│ > later'));
  expect(await chat.view()).toContain('(cancelled)');
  expect(site.chats).toHaveLength(0);
  hold.resolve(serverFn(site.messages));
  expect(await chat.quit('\x03\x03\x03')).toBe(0);
});

test('a queued message during a gated /attach is sent after it with the staged file', async () => {
  const site = await fakeSite();
  await writeFile(join(site.home, 'gated-notes.txt'), 'gated fixture');
  const started = deferred();
  const release = deferred();
  const chat = await openFull(site);
  await chat.ready();
  Object.assign(gate, { name: 'gated-notes', started: started.resolve, release: release.promise });
  chat.type('/attach gated-notes.txt\r');
  await started.promise;
  chat.type('after attach\r');
  await chat.waitFor(screen => screen.includes('queued: after attach'));
  chat.type('\x1b');
  await chat.waitFor(screen => screen.includes('│ > after attach'));
  // Esc pulled the message back; a second Esc can't cancel /attach.
  chat.type('\x1b');
  await chat.waitFor(screen => screen.includes('wait for /attach to finish'));
  // Queue it again and let /attach finish.
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('queued: after attach'));
  gate.name = '';
  release.resolve();
  await chat.waitFor(() => site.chats.length === 1);
  await chat.turns(1);
  expect(site.chats[0]!.message.parts.map(part => part.type)).toEqual(['file', 'text']);
  expect(site.chats[0]!.message.parts.at(-1)?.text).toBe('after attach');
  expect(site.uploads).toEqual(['gated-notes.txt']);
  expect((await lines(chat)).join('\n')).toContain('▌ · attached gated-notes.txt');
  expect(await chat.quit()).toBe(0);
});

test('an HTTP rejection after the POST keeps the user row and restores the queued message', async () => {
  const site = await fakeSite();
  const respond = deferred<Response>();
  site.options.hook = url => {
    if (url.pathname === '/api/chat') return respond.promise;
  };
  const chat = await openFull(site);
  await chat.ready();
  chat.type('first\r');
  await chat.waitFor(screen => screen.includes('▌ first'));
  chat.type('second\r');
  await chat.waitFor(screen => screen.includes('queued: second'));
  respond.resolve(Response.json({ message: 'synthetic rejection' }, { status: 400 }));
  await chat.waitFor(screen => screen.includes('queued message kept'));
  const screen = await chat.view();
  expect(screen).toContain('kai: The site rejected the message (HTTP 400): synthetic');
  expect(screen).toContain('│ > second');
  expect(screen).not.toContain('first\n│');
  expect(site.chats).toHaveLength(1);
  expect(await chat.quit('\x03\x03\x03')).toBe(0);
});

test('confirmation timing: y\\r before the prompt queues y, the prompt stays pending, a fresh y answers', async () => {
  const site = await fakeSite();
  await trainChatPrice(site.storage.history, 10, 1000);
  const asked = deferred();
  const quota = deferred();
  let held = false;
  site.options.hook = async url => {
    if (held && url.pathname === '/_serverFn/' + fns.quota) {
      asked.resolve();
      await quota.promise;
    }
  };
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  held = true;
  chat.type('x\r');
  await asked.promise;
  chat.type('y\r');
  await chat.waitFor(screen => screen.includes('queued: y'));
  held = false;
  quota.resolve();
  await chat.waitFor(screen => screen.includes('Send? [y/N]'));
  await delay(80);
  expect(await chat.view()).toContain('Send? [y/N]');
  expect(site.chats).toHaveLength(0);
  chat.type('y');
  await chat.waitFor(() => site.chats.length === 1);
  // The queued y drains after the turn and asks again.
  await chat.waitFor(screen => screen.includes('Send? [y/N]') && screen.includes('▌ x'));
  chat.type('y');
  await chat.waitFor(() => site.chats.length === 2);
  expect(textOf(site)).toEqual(['x', 'y']);
  await chat.turns(2);
  expect(await chat.quit()).toBe(0);
});

async function secretFiles(site: Awaited<ReturnType<typeof fakeSite>>) {
  await writeFile(join(site.home, '.env.local'), 'secret fixture');
  await writeFile(join(site.home, '.npmrc'), 'npm fixture');
}

test('an attachment prompt during resize ignores y until its frame is written at the new size', async () => {
  const { ui, stdin, term, timers, resize } = withScreen(80, 24);
  try {
    await resize(16);
    const frames = term.frames.length;
    const answer = ui.confirm('Attach the fixture anyway?', new AbortController().signal);
    const answered = vi.fn();
    void answer.then(answered);
    stdin.write('y');
    await Promise.resolve();
    expect(answered).not.toHaveBeenCalled();
    expect(term.frames).toHaveLength(frames);
    timers.advance(100);
    expect((await term.viewport()).join('\n')).not.toContain('[y/N]');
    stdin.write('y');
    await resize(60);
    stdin.write('y');
    await Promise.resolve();
    expect(answered).not.toHaveBeenCalled();
    timers.advance(100);
    expect((await term.viewport()).join('\n')).toContain('Attach the fixture anyway? [y/N]');
    stdin.write('y');
    expect(await answer).toBe(true);
  } finally {
    ui.beginClosing();
    ui.close();
  }
});

test.each([false, true])('a confirmation waits for delivery of its current frame (resize: %s)', async resizePrompt => {
  const oldWrite = deferred();
  const newWrite = deferred();
  const held: (() => void)[] = [];
  const { ui, stdin, term, timers, resize } = withScreen(80, 24, (bytes, write) => {
    if (bytes.includes('Attach the fixture anyway?')) {
      held.push(write);
      (held.length === 1 ? oldWrite : newWrite).resolve();
    } else write();
  });
  const answered = vi.fn();
  try {
    const answer = ui.confirm('Attach the fixture anyway?', new AbortController().signal);
    void answer.then(answered);
    await oldWrite.promise;
    expect((await term.viewport()).join('\n')).not.toContain('[y/N]');
    stdin.write('y');
    await delay(0);
    expect(answered).not.toHaveBeenCalled();
    if (resizePrompt) {
      await resize(40);
      await resize(80);
      timers.advance(100);
      held[0]!();
      await newWrite.promise;
      // The old frame's bytes have arrived at the original dimensions, but
      // the generation that repainted the viewport is still backpressured.
      expect((await term.viewport()).join('\n')).toContain('[y/N]');
      stdin.write('y');
      await delay(0);
      expect(answered).not.toHaveBeenCalled();
    }
    held.at(-1)!();
    await term.settle();
    stdin.write('n');
    expect(await answer).toBe(false);
  } finally {
    ui.beginClosing();
    ui.close();
  }
});

test.each([
  ['without a live region', '\x03', false, true],
  ['without a live region', '\x04', true, true],
  ['during resize debounce', '\x03', false, false],
  ['during resize debounce', '\x04', true, false],
] as const)('a prompt %s accepts %j as abort (exit: %s)', async (_layout, key, exits, settle) => {
  const { ui, stdin, timers, resize } = withScreen(80, 24);
  try {
    await resize(16);
    if (settle) timers.advance(100);
    const actions: string[] = [];
    ui.setBusy(true, () => actions.push('abort'));
    ui.onExit = () => actions.push('exit');
    const answer = ui.confirm('Attach the fixture anyway?', new AbortController().signal);
    for (const ignored of ['y', 'n', '\r', '\x1b']) stdin.write(ignored);
    timers.advance(50);
    expect(actions).toEqual([]);
    stdin.write(key);
    expect(actions).toEqual(exits ? ['abort', 'exit'] : ['abort']);
    expect(await answer).toBe(false);
  } finally {
    ui.beginClosing();
    ui.close();
  }
});

test.each(['\r', '\x1b'])('y followed by %j at the first of two prompts answers only the first', async tail => {
  const site = await fakeSite();
  await secretFiles(site);
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  chat.type('/attach .env.local .npmrc\r');
  await chat.waitFor(screen => screen.includes('attached: .env.local'));
  chat.type('check\r');
  await chat.waitFor(screen => screen.includes('.env.local looks like it may contain secrets. Attach it anyway? [y/N]'));
  chat.type('y' + tail);
  await chat.waitFor(screen => screen.includes('.npmrc looks like it may contain secrets. Attach it anyway? [y/N]'));
  await delay(80);
  expect(await chat.view()).toContain('.npmrc looks like');
  expect(site.chats).toHaveLength(0);
  chat.type('n');
  await chat.waitFor(() => site.chats.length === 1);
  expect(site.uploads).toEqual(['.env.local.txt']);
  await chat.turns(1);
  expect(await chat.quit()).toBe(0);
});

test('a paste never answers a prompt, even when its start marker shared a chunk with the answer', async () => {
  const site = await fakeSite();
  await secretFiles(site);
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  chat.type('/attach .env.local .npmrc\r');
  await chat.waitFor(screen => screen.includes('attached: .env.local'));
  chat.type('check\r');
  await chat.waitFor(screen => screen.includes('.env.local looks like'));
  chat.type('y\x1b[200~');
  await chat.waitFor(screen => screen.includes('.npmrc looks like'));
  chat.type('y\x1b[201~');
  await delay(80);
  expect(await chat.view()).toContain('.npmrc looks like');
  expect(site.chats).toHaveLength(0);
  chat.type('y');
  await chat.waitFor(() => site.chats.length === 1);
  expect(site.uploads).toEqual(['.env.local.txt', '.npmrc.txt']);
  await chat.turns(1);
  expect(await chat.quit()).toBe(0);
});

test('a budget no restores the message before a newer draft and shows Not sent', async () => {
  const site = await fakeSite();
  await trainChatPrice(site.storage.history, 10, 1000);
  const asked = deferred();
  const quota = deferred();
  let held = false;
  site.options.hook = async url => {
    if (held && url.pathname === '/_serverFn/' + fns.quota) {
      asked.resolve();
      await quota.promise;
    }
  };
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  held = true;
  chat.type('x\r');
  await asked.promise;
  chat.type('newer');
  held = false;
  quota.resolve();
  await chat.waitFor(screen => screen.includes('Send? [y/N]'));
  expect(await chat.view()).not.toContain('newer');
  chat.type('n');
  await chat.waitFor(screen => screen.includes('Not sent'));
  const screen = await chat.view();
  expect(screen).toContain('│ > x');
  expect(screen).toContain('│   newer');
  expect(site.chats).toHaveLength(0);
  expect(await chat.quit('\x03\x03\x03')).toBe(0);
});

test('an attachment no excludes that file and still sends', async () => {
  const site = await fakeSite();
  await writeFile(join(site.home, '.env.local'), 'secret fixture');
  await writeFile(join(site.home, 'notes.txt'), 'fixture notes');
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  chat.type('/attach .env.local notes.txt\r');
  await chat.waitFor(screen => screen.includes('attached: .env.local'));
  chat.type('check\r');
  await chat.waitFor(screen => screen.includes('.env.local looks like'));
  chat.type('n');
  await chat.waitFor(() => site.chats.length === 1);
  expect(site.uploads).toEqual(['notes.txt']);
  await chat.turns(1);
  expect(await chat.quit()).toBe(0);
});

test('a lone Esc followed immediately by EOF at a prompt closes chat without sending', async () => {
  const site = await fakeSite();
  await secretFiles(site);
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  chat.type('/attach .env.local .npmrc\r');
  await chat.waitFor(screen => screen.includes('attached: .env.local'));
  chat.type('check\r');
  await chat.waitFor(screen => screen.includes('.env.local looks like'));
  chat.type('\x1b');
  chat.stdin.end();
  expect(await chat.within(chat.exit, 'EOF to close chat')).toBe(0);
  expect(site.chats).toHaveLength(0);
  expect(site.uploads).toEqual([]);
  expect(chat.stdin.isRaw).toBe(false);
  expect(chat.stderr).toBe('');
});

test('Ctrl+C at a prompt aborts the message and keeps the draft', async () => {
  const site = await fakeSite();
  await trainChatPrice(site.storage.history, 10, 1000);
  const asked = deferred();
  const quota = deferred();
  let held = false;
  site.options.hook = async url => {
    if (held && url.pathname === '/_serverFn/' + fns.quota) {
      asked.resolve();
      await quota.promise;
    }
  };
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  held = true;
  chat.type('x\r');
  await asked.promise;
  chat.type('draft');
  held = false;
  quota.resolve();
  await chat.waitFor(screen => screen.includes('Send? [y/N]'));
  chat.type('\x03');
  await chat.waitFor(screen => screen.includes('(cancelled; not sent)') && screen.includes('│   draft'));
  expect(await chat.view()).toContain('│ > x');
  expect(site.chats).toHaveLength(0);
  expect(await chat.quit('\x03\x03\x03')).toBe(0);
});

test('Esc once shows a notice; twice stops the answer with its known charge', async () => {
  const site = await fakeSite();
  const consumed = deferred();
  site.options.hook = (url, init) => {
    if (url.pathname === '/api/chat') return unfinishedAnswer(site.textEvents, init.signal!, consumed.resolve);
  };
  const chat = await openFull(site, {}, { columns: 120 });
  await chat.ready();
  chat.type('stop me\r');
  await consumed.promise;
  chat.type('\x1b');
  await chat.waitFor(screen => screen.includes('Press Esc again to stop'));
  await delay(80);
  expect((await lines(chat)).join('\n')).not.toContain('(stopped');
  chat.type('\x1b');
  await chat.waitFor(screen =>
    screen.includes('(stopped · 0.0021 USD so far — the site may still finish and bill this answer)') && chat.idle(screen));
  expect(await chat.view()).toContain('pong');
  expect(await chat.quit()).toBe(0);
  expect(chat.stderr).toBe('');
});

test('two Alt+b chords edit the draft without interrupting a streaming answer', async () => {
  const site = await fakeSite();
  const finish = deferred();
  const streaming = deferred();
  let signal: AbortSignal | undefined;
  site.options.hook = (url, init) => {
    if (url.pathname !== '/api/chat') return;
    signal = init.signal!;
    return heldStream(site.textEvents, finish.promise, streaming.resolve);
  };
  const chat = await openFull(site);
  await chat.ready();
  chat.type('keep streaming\r');
  await streaming.promise;
  chat.type('one two');
  chat.type('\x1bb');
  chat.type('\x1b');
  chat.type('b');
  chat.type('X');
  await chat.waitFor(screen => screen.includes('│ > Xone two'));
  expect(await chat.view()).not.toContain('Press Esc again');
  expect(signal?.aborted).toBe(false);
  finish.resolve();
  await chat.turns(1);
  expect((await lines(chat)).join('\n')).not.toContain('(stopped');
  expect(await chat.quit('\x03\x04')).toBe(0);
});

test.each([[24, 13, 18], [6, 17, 19]])('End keeps the cursor at the end of a full row in a %i-row terminal',
  async (rows, width, column) => {
    const { ui, stdin, term, timers } = withScreen(20, rows);
    try {
      stdin.write('a'.repeat(width) + 'tail');
      stdin.write('\x01\x1b[F');
      timers.advance(16);
      const view = await term.viewport();
      const cursor = await term.cursor();
      expect(view[cursor.row - 1]).toContain('> ' + 'a'.repeat(width));
      expect(cursor.column).toBe(column);
      stdin.write('X');
      expect(ui.editor.text).toBe('a'.repeat(width) + 'Xtail');
    } finally {
      ui.close();
    }
  });

test('Ctrl+C on an empty idle box asks once, then exits', async () => {
  const site = await fakeSite();
  const chat = await openFull(site);
  await chat.ready();
  chat.type('\x03');
  await chat.waitFor(screen => screen.includes('Press Ctrl+C again to exit'));
  chat.type('typed');
  chat.type('\x03');
  await chat.waitFor(screen => screen.includes('│ > ask anything'));
  chat.type('\x03');
  await chat.waitFor(screen => screen.includes('Press Ctrl+C again to exit'));
  chat.type('\x03');
  expect(await chat.exit).toBe(0);
  expect((await lines(chat)).filter(Boolean).at(-1)).toBe('Session: 0 messages · $0.0000');
});

test('Ctrl+D during accounting exits after it with the session line', async () => {
  const site = await fakeSite();
  const reading = deferred();
  const release = deferred();
  let held = true;
  site.options.hook = async url => {
    if (held && url.pathname === '/_serverFn/' + fns.messages) {
      reading.resolve();
      await release.promise;
    }
  };
  const chat = await openFull(site);
  await chat.ready();
  chat.type('first\r');
  await reading.promise;
  chat.type('\x04');
  let exited = false;
  void chat.exit.then(() => { exited = true; });
  await delay(80);
  expect(exited).toBe(false);
  held = false;
  release.resolve();
  expect(await chat.exit).toBe(0);
  const all = (await lines(chat)).join('\n');
  // The session row wraps at a word boundary so the chat ID stays whole.
  expect(all).toContain('Session: 1 message · $0.0021 · continue with: kai chat --select\n' + threadId);
});

test('a global abort during a held accounting read restores the terminal and draws nothing after', async () => {
  const site = await fakeSite();
  const reading = deferred();
  const release = deferred();
  site.options.hook = async url => {
    if (url.pathname === '/_serverFn/' + fns.messages) {
      reading.resolve();
      await release.promise;
    }
  };
  const chat = await openFull(site, {}, { raw: true });
  await chat.ready();
  chat.type('first\r');
  await reading.promise;
  vi.mocked(delay).mockImplementationOnce(ms => {
    expect(ms).toBe(2000);
    return Promise.resolve(undefined);
  });
  chat.controller.abort();
  expect(await chat.exit).toBe(130);
  expect(chat.stdin.isRaw).toBe(true);
  expect(chat.term.frames.at(-1)).toContain('\x1b[?25h');
  const frames = chat.term.frames.length;
  release.resolve();
  await delay(150);
  expect(chat.term.frames.length).toBe(frames);
  expect((await lines(chat)).join('\n')).not.toContain('Session:');
  expect(chat.stderr).toBe('');
});

async function recoveryFixture(authenticate: () => Response | Promise<Response>) {
  const keycloak = await readFile(join('docs', 'fixtures', 'keycloak-login-excerpt.html'), 'utf8');
  vi.stubEnv('KAI_USERNAME', 'synthetic-user');
  vi.stubEnv('KAI_PASSWORD', 'synthetic-auth-password');
  return (url: URL, init: RequestInit) => {
    if (url.pathname === '/api/auth/sign-in/sso') return Response.json({ url: SSO + '/realms/kmitl/auth-fixture' });
    if (url.pathname === '/realms/kmitl/auth-fixture') return new Response(keycloak);
    if (url.pathname === '/realms/kmitl/login-actions/authenticate') {
      expect(init.method).toBe('POST');
      return authenticate();
    }
    if (url.pathname === '/api/auth/sso/callback/kmitl') return new Response(null, {
      headers: { 'set-cookie': 'session=synthetic-refreshed-session; Secure; Path=/' },
    });
    if (url.pathname === '/api/auth/get-session') return Response.json({ user: { id: 'synthetic-user' } });
    if (url.pathname === '/api/auth/token') return Response.json({ token: token() });
  };
}

const loginRedirect = () => new Response(null, {
  status: 302, headers: { location: 'https://ai.kmitl.ac.th/api/auth/sso/callback/kmitl' },
});

test('EOF during a held 401 recovery starts no second POST', async () => {
  const site = await fakeSite();
  const signingIn = deferred();
  const recovery = deferred<Response>();
  const auth = await recoveryFixture(() => {
    signingIn.resolve();
    return recovery.promise;
  });
  site.options.hook = (url, init) => url.pathname === '/api/chat' ? new Response(null, { status: 401 }) : auth(url, init);
  const chat = await openFull(site);
  await chat.ready();
  chat.type('recover\r');
  await signingIn.promise;
  chat.stdin.end();
  await delay(30);
  recovery.resolve(loginRedirect());
  expect(await chat.exit).toBe(0);
  expect(site.chats).toHaveLength(1);
  expect(chat.stdin.isRaw).toBe(false);
});

test('a successful 401 retry makes two POST attempts, writes one user row and clears staging once', async () => {
  const site = await fakeSite();
  const auth = await recoveryFixture(loginRedirect);
  site.options.hook = (url, init) => {
    if (url.pathname === '/api/chat' && site.chats.length === 1) return new Response(null, { status: 401 });
    return auth(url, init);
  };
  const attach = ScreenUI.prototype.attach;
  const clearStaging = vi.fn();
  vi.spyOn(ScreenUI.prototype, 'attach').mockImplementation(function (this: ScreenUI, state) {
    state.staged = new Proxy(state.staged, {
      set(target, key, value) {
        if (key === 'length' && value === 0) clearStaging();
        return Reflect.set(target, key, value);
      },
    });
    attach.call(this, state);
  });
  await writeFile(join(site.home, 'retry.txt'), 'retry fixture');
  const chat = await openFull(site);
  await chat.ready();
  chat.type('/attach retry.txt\r');
  await chat.waitFor(screen => screen.includes('attached: retry.txt'));
  chat.type('recover once\r');
  await chat.turns(1);
  expect(textOf(site)).toEqual(['recover once', 'recover once']);
  expect(site.uploads).toEqual(['retry.txt']);
  expect(clearStaging).toHaveBeenCalledTimes(1);
  expect((await lines(chat)).filter(line => line === '▌ recover once')).toHaveLength(1);
  expect(await chat.view()).not.toContain('attached: retry.txt');
  expect(await chat.quit()).toBe(0);
});

test('/retry preserves the sent prompt and accepted files, skips moved folder members and retries 401 once', async () => {
  const site = await fakeSite();
  const auth = await recoveryFixture(loginRedirect);
  const acceptedBytes: string[] = [];
  site.options.hook = async (url, init) => {
    if (url.pathname === '/api/chat' && site.chats.length === 2) return new Response(null, { status: 401 });
    if (url.pathname === '/api/files/upload') {
      const form = init.body as FormData;
      if (form.get('fileName') === 'accepted.txt') acceptedBytes.push(await (form.get('file') as File).text());
    }
    return auth(url, init);
  };
  await runGit(site.home, ['init', '-q']);
  const folder = join(site.home, 'folder');
  const moved = join(site.home, 'moved');
  await mkdir(folder);
  await writeFile(join(folder, 'member.txt'), 'folder content');
  await writeFile(join(site.home, 'accepted.txt'), 'original bytes');
  await writeFile(join(site.home, '.env'), 'fake-not-a-real-secret');
  await runGit(site.home, ['add', '-f', '--', 'folder']);
  const chat = await openFull(site, {}, { columns: 120 });
  await chat.ready();
  chat.type('/retry\r');
  await chat.waitFor(screen => screen.includes('Nothing to retry yet.') && screen.includes('> /retry'));
  chat.type('\x03/attach folder\r');
  await chat.waitFor(screen => screen.includes('attached: folder/member.txt'));
  chat.type('/retry\r');
  await chat.waitFor(screen => screen.includes('Send or /detach the staged files first.') && screen.includes('> /retry'));
  chat.type('\x03//help @accepted.txt @.env @created-later.txt\r');
  await chat.waitFor(screen => screen.includes('Attach it anyway?'));
  chat.type('n');
  await chat.turns(1);
  const before = site.chats[0]!.message.parts;
  expect(before.at(-1)?.text).toBe('/help `accepted.txt` @.env @created-later.txt');
  expect(site.uploads).toEqual(['folder/member.txt', 'accepted.txt']);
  await writeFile(join(site.home, 'created-later.txt'), 'new file');
  await writeFile(join(site.home, 'accepted.txt'), 'new bytes');
  await rename(folder, moved);
  await symlink(moved, folder, process.platform === 'win32' ? 'junction' : 'dir');
  chat.type('/retry\r');
  await chat.turns(2);
  expect(site.chats).toHaveLength(3);
  expect(site.chats.slice(1).map(body => body.message.parts.at(-1)?.text)).toEqual([before.at(-1)?.text, before.at(-1)?.text]);
  expect(site.uploads).toEqual(['folder/member.txt', 'accepted.txt', 'accepted.txt']);
  expect(acceptedBytes).toEqual(['original bytes', 'new bytes']);
  const all = (await chat.term.all()).join('\n');
  expect(all).toContain('it moved outside folder');
  expect(all.match(/▌ \/\/help @accepted\.txt @\.env @created-later\.txt/gu)).toHaveLength(2);
  expect(await chat.quit()).toBe(0);
});

test('a failing quota read for a selected chat happens before the screen is taken and prints to stderr', async () => {
  const site = await fakeSite();
  site.options.hook = url => {
    if (url.pathname === '/_serverFn/' + fns.quota) return Response.json({ message: 'synthetic failure' }, { status: 500 });
  };
  const chat = await openFull(site, { select: threadId }).catch(error => { throw error; });
  expect(await chat.exit).not.toBe(0);
  expect(chat.stderr.replace(/\x1b\[[0-9;]*m/gu, '')).toMatch(/^kai: /u);
  expect(chat.term.frames).toEqual([]);
  expect(chat.stdin.setRawMode).not.toHaveBeenCalled();
});

test('a write failure while presenting the selected history gives an error row and a full teardown', async () => {
  const site = await fakeSite();
  const chat = await openFull(site, { select: threadId }, { failWrite: data => data.includes('2 messages') });
  expect(await chat.exit).toBe(1);
  const all = await lines(chat);
  expect(all.join('\n')).toContain('kai: An unexpected local error occurred.');
  expect(all.join('\n')).not.toMatch(/[╭╰]|│ >/u);
  expect(chat.stdin.isRaw).toBe(false);
  expect(chat.term.frames.at(-1)).toContain('\x1b[?25h');
  expect(chat.stderr).toBe('');
});

test('a planted secret never reaches a frame or an OSC payload', async () => {
  const secret = 'synthetic-frame-secret';
  const lateRedraw = 'synthetic-redraw-secret';
  const lateResize = 'synthetic-resize-secret';
  const site = await fakeSite();
  const seenHttp = vi.spyOn(Http.prototype, 'hide');
  vi.stubEnv('KAI_PASSWORD', secret);
  site.thread.title = 'Title ' + secret;
  site.messages[0]!.parts = [{ type: 'text', text: 'history with ' + secret + ' ' + lateRedraw + ' ' + lateResize }];
  site.options.events = sse({ type: 'start', messageId: site.messageId }, { type: 'data-threadid', data: threadId },
    { type: 'data-modelname', data: 'Model ' + secret }, { type: 'text-start', id: 'p' },
    { type: 'text-delta', id: 'p', delta: 'answer ' + secret + ' end\n' }, { type: 'text-end', id: 'p' },
    { type: 'finish', finishReason: 'stop' }, '[DONE]');
  const base = site.home;
  await runGit(base, ['init', '-q']);
  await mkdir(join(base, 'folder'));
  await writeFile(join(base, 'folder', secret + '.txt'), 'fixture');
  await runGit(base, ['add', '-f', '--', 'folder']);
  const chat = await openFull(site, { select: threadId }, { columns: 120 });
  await chat.ready();
  expect(await chat.view()).toContain(lateRedraw);
  const redrawStart = chat.term.frames.length;
  for (const http of new Set(seenHttp.mock.contexts as Http[])) http.hide(lateRedraw);
  chat.type('\x0c');
  expect(await chat.view()).toContain('[redacted] [redacted] ' + lateResize);
  const resizeStart = chat.term.frames.length;
  for (const http of new Set(seenHttp.mock.contexts as Http[])) http.hide(lateResize);
  await chat.term.resize(110, 24);
  chat.stdout.emit('resize');
  await chat.waitFor(screen => screen.includes('╰' + '─'.repeat(107) + '╯'));
  expect(await chat.view()).toContain('[redacted] [redacted] [redacted]');
  expect(chat.term.frames.slice(redrawStart).map(frameText).join('\n')).not.toContain(lateRedraw);
  expect(chat.term.frames.slice(resizeStart).map(frameText).join('\n')).not.toContain(lateResize);
  chat.type('/attach folder\r');
  await chat.waitFor(screen => screen.includes('attached:'));
  chat.type('question\r');
  await chat.turns(1);
  expect(await chat.quit()).toBe(0);
  expect(site.chats).toHaveLength(1);
  const all = (await lines(chat)).join('\n');
  expect(all).toContain('[redacted]');
  expect(all).not.toContain(secret);
  for (const frame of chat.term.frames) expect(frameText(frame)).not.toContain(secret);
  expect(chat.term.oscPayloads.length).toBeGreaterThan(0);
  for (const payload of chat.term.oscPayloads) expect(payload).not.toContain(secret);
  // Styling was on.
  expect(chat.term.frames.join('')).toMatch(/\x1b\[38;2;/u);
});

test('pending, queued and sent rows redact a secret crossing submission lines before layout', async () => {
  const site = await fakeSite();
  const secret = 'synthetic-first-fragment\nsynthetic-second-fragment';
  vi.stubEnv('KAI_PASSWORD', secret);
  const reading = deferred();
  const release = deferred();
  let hold = false;
  site.options.hook = async url => {
    if (hold && url.pathname === '/_serverFn/' + fns.quota) {
      reading.resolve();
      await release.promise;
    }
  };
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  const submit = (label: string) => {
    chat.type(label + ' synthetic-first-fragment');
    chat.type('\n');
    chat.type('synthetic-second-fragment\r');
  };
  hold = true;
  submit('first');
  await reading.promise;
  await chat.waitFor(screen => screen.includes('sending: first [redacted]'));
  submit('second');
  await chat.waitFor(screen => screen.includes('queued: second [redacted]'));
  hold = false;
  release.resolve();
  await chat.turns(2);
  expect(textOf(site)).toEqual(['first ' + secret, 'second ' + secret]);
  expect((await lines(chat)).filter(line => line.startsWith('▌ '))).toEqual(['▌ first [redacted]', '▌ second [redacted]']);
  expect(await chat.quit()).toBe(0);
});

test('the window title follows the chat and is popped at exit', async () => {
  const site = await fakeSite();
  const chat = await openFull(site);
  await chat.ready();
  expect(chat.term.titles).toEqual(['kai · new chat']);
  chat.type('hello\r');
  await chat.turns(1);
  expect(chat.term.titles.at(-1)).toBe('kai · File Writing Test');
  expect(chat.term.frames[0]).toContain('\x1b[22;0t');
  expect(await chat.quit()).toBe(0);
  expect(chat.term.frames.at(-1)).toContain('\x1b[23;0t');
});

test('settings show as notices; /autopull leaves a row; /help displays a panel; /clear empties the viewport', async () => {
  const site = await fakeSite();
  const chat = await openFull(site, {}, { columns: 120 });
  await chat.ready();
  chat.type('/effort high\r');
  await chat.waitFor(screen => screen.includes('│  Effort: high'));
  expect(chat.term.frames.at(-1)).toContain('\x1b[38;2;255;198;88mEffort: high\x1b[39m');
  expect((await lines(chat)).slice(0, -1).join('\n')).not.toContain('Effort: high');
  chat.type('/autopull on\r');
  await chat.waitFor(screen => screen.includes('│  Autopull: on (saved'));
  expect((await lines(chat)).slice(0, -1).join('\n')).toContain('Autopull: on (saved; applies to future kai chat sessions)');
  chat.type('/help\r');
  await chat.waitFor(screen => screen.includes('/clear    Clear the screen.'));
  const help = (await lines(chat)).join('\n');
  expect(help).toContain('/clear    Clear the screen. The chat itself is kept.');
  chat.type('\x1b[6~');
  await chat.waitFor(screen => screen.includes('Start a message with a literal slash.'));
  expect(await chat.view()).toContain('Ctrl+J, Shift+Enter where supported');
  chat.type('discard this');
  await chat.waitFor(screen => !screen.includes('Start a message with a literal slash.'));
  expect(await chat.view()).not.toContain('discard this');
  await chat.term.resize(120, 40);
  chat.stdout.emit('resize');
  chat.type('/clear\r');
  await chat.waitFor(screen => screen.includes('Cleared'));
  const view = await chat.term.viewport();
  expect(view.slice(0, -4).every(line => line === '')).toBe(true);
  const scrollback = (await chat.term.scrollback()).join('\n');
  expect(scrollback).not.toContain('Start a message with a literal slash.');
  expect(scrollback).toContain('Autopull: on (saved');
  expect(await chat.quit()).toBe(0);
});

test('/clear in line mode says it needs the full interface', async () => {
  const site = await fakeSite();
  const chat = await openFull(site, { raw: false }, { ui: 'line' });
  await chat.waitFor(screen => screen.includes('kai chat · gpt-6-1-sol'));
  chat.type('/clear\r');
  await chat.waitFor(screen => screen.includes('/clear needs the full interface'));
  expect(await chat.quit()).toBe(0);
});

test.each([[40, 10, 4], [80, 24, 8]])('an 8-row buffer at %ix%i shows %i rows of the box', async (columns, rows, shown) => {
  const site = await fakeSite();
  const chat = await openFull(site, {}, { columns, rows });
  await chat.ready();
  for (let n = 1; n <= 8; n++) {
    chat.type('line ' + n);
    if (n < 8) chat.type('\n');
  }
  await chat.waitFor(screen => screen.includes('line 8'));
  const view = (await chat.term.viewport()).map(line => line.trimEnd());
  const box = view.filter(line => line.startsWith('│'));
  const expected = Array.from({ length: 8 }, (_, i) => (i ? '│   ' : '│ > ') + 'line ' + (i + 1));
  expect(box.map(line => line.replace(/ +│$/u, ''))).toEqual(expected.slice(8 - shown));
  expect(view.at(-1)).toMatch(/^ gpt-6-1-s/u);
  const cursor = await chat.term.cursor();
  expect(cursor.row).toBe(rows - 2);
  expect(cursor.column).toBe(5 + 'line 8'.length);
  expect(await chat.quit('\x03\x03\x03')).toBe(0);
});

test('a bracketed paste split across chunks and a phase change lands in the box as one placeholder and can be queued', async () => {
  const site = await fakeSite();
  const asked = deferred();
  const quota = deferred();
  let held = false;
  site.options.hook = async url => {
    if (held && url.pathname === '/_serverFn/' + fns.quota) {
      asked.resolve();
      await quota.promise;
    }
  };
  const chat = await openFull(site);
  await chat.ready();
  held = true;
  // Enter dispatches in the same chunk that starts the paste; the paste ends while the message is being prepared.
  chat.type('first\r\x1b[200~pasted\r\nline');
  await chat.within(asked.promise, 'the quota read');
  chat.type(' two\x1b[201~');
  await chat.waitFor(screen => screen.includes('│ > [Pasted text #1 +2 lines]'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('queued: [Pasted text #1 +2 lines]'));
  held = false;
  quota.resolve();
  await chat.turns(2);
  expect(textOf(site)).toEqual(['first', 'pasted\nline two']);
  expect((await lines(chat)).join('\n')).toContain('▌ [Pasted text #1 +2 lines]');
  expect(await chat.quit()).toBe(0);
});

test('the request-lock wait is an activity label, not a permanent note', async () => {
  const { takeLock } = await import('../src/util/lock.js');
  const site = await fakeSite();
  const answer = deferred<Response>();
  site.options.hook = url => {
    if (url.pathname === '/api/chat') return answer.promise;
  };
  const chat = await openFull(site, { lockWait: 600 });
  await chat.ready();
  const release = await takeLock(site.storage.lock, 0, chat.controller.signal, () => {});
  try {
    chat.type('wait\r');
    await chat.waitFor(screen => /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] waiting for another kai request \d+s$/mu.test(screen));
    expect(site.chats).toHaveLength(0);
  } finally {
    await release();
  }
  // Afterwards the row goes back to the thinking label and timer it had before.
  await chat.waitFor(screen => /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] thinking \d+s$/mu.test(screen) && screen.includes('▌ wait'));
  answer.resolve(stream(site.options.events));
  await chat.turns(1);
  expect(site.chats).toHaveLength(1);
  expect((await lines(chat)).join('\n')).not.toMatch(/waiting for another kai request|Waiting for another/u);
  expect(await chat.quit()).toBe(0);
});

test.each([['auto', 60], ['full', 79], [40, 40]] as const)('display.width %s wraps answers at %i cells in an 80-column window',
  async (setting, width) => {
    const site = await fakeSite();
    await writeFile(site.storage.configFile, JSON.stringify({ display: { width: setting } }));
    const words = Array.from({ length: 40 }, (_, i) => 'word' + String(i + 1).padStart(2, '0')).join(' ');
    site.options.events = sse({ type: 'start', messageId: site.messageId }, { type: 'data-threadid', data: threadId },
      { type: 'text-start', id: 'p' }, { type: 'text-delta', id: 'p', delta: words + '\n' }, { type: 'text-end', id: 'p' },
      { type: 'finish', finishReason: 'stop' }, '[DONE]');
    const chat = await openFull(site);
    await chat.ready();
    chat.type('wrap\r');
    await chat.turns(1);
    const answer = (await lines(chat)).filter(line => line.startsWith('word'));
    expect(answer.join(' ')).toBe(words);
    expect(Math.max(...answer.map(line => line.length))).toBeLessThanOrEqual(width);
    expect(Math.max(...answer.map(line => line.length))).toBeGreaterThan(width - 7);
    expect(await chat.quit()).toBe(0);
  });

test('a resize repaints the box at the new size, and a short window shows a confirmation as one input row', async () => {
  const site = await fakeSite();
  await trainChatPrice(site.storage.history, 10, 1000);
  const chat = await openFull(site);
  await chat.ready();
  chat.type('/effort low\r');
  await chat.waitFor(screen => screen.includes('Effort: low'));
  await chat.term.resize(60, 20);
  chat.stdout.emit('resize');
  await chat.waitFor(screen => screen.includes('╰' + '─'.repeat(57) + '╯'));
  let view = await chat.term.viewport();
  // The viewport's rows are re-split at the new width, top-aligned.
  expect(view.slice(0, 3)).toEqual(['kai chat · new chat · gpt-6-1-sol · effort medium · web off',
    '/help for commands · Ctrl+J new line · Esc stops an answer ', '· Ctrl+D exits']);
  // The notice still shows; web and effort drop first to make room for it.
  expect(view.at(-1)).toBe(' gpt-6-1-sol  │  today 16.8% · week 100%  │  Effort: low');
  await chat.term.resize(60, 6);
  chat.stdout.emit('resize');
  await chat.waitFor(screen => screen.split('\n').at(-2)!.startsWith('> ask anything'));
  chat.type('x\r');
  await chat.waitFor(screen => screen.split('\n').at(-2)!.startsWith('[y/N] This message is estimated at'));
  view = await chat.term.viewport();
  expect(view.at(-2)).toMatch(/^\[y\/N\] This message is estimated at .*…$/u);
  chat.type('n');
  await chat.waitFor(screen => screen.split('\n').at(-2)!.startsWith('> x'));
  await chat.term.resize(80, 24);
  chat.stdout.emit('resize');
  await chat.waitFor(screen => screen.includes('│ > x'));
  expect(site.chats).toHaveLength(0);
  expect(await chat.quit('\x03\x03\x03')).toBe(0);
});

test('a question taller than the room left is cut so its [y/N] stays visible', async () => {
  const site = await fakeSite();
  await trainChatPrice(site.storage.history, 10, 1000);
  const chat = await openFull(site, {}, { columns: 40, rows: 10 });
  await chat.ready();
  chat.type('x\r');
  await chat.waitFor(screen => screen.includes('[y/N]'));
  const view = (await chat.term.viewport()).map(line => line.trimEnd());
  const box = view.slice(view.findIndex(line => line.startsWith('╭')) + 1, view.findIndex(line => line.startsWith('╰')));
  expect(box.length).toBeLessThanOrEqual(3);
  expect(box.at(-1)).toMatch(/… \[y\/N\] +│$/u);
  expect(box[0]).toMatch(/^│ This message is estimated at/u);
  chat.type('n');
  await chat.waitFor(screen => screen.includes('│ > x'));
  expect(await chat.quit('\x03\x03\x03')).toBe(0);
});

test('a double press only counts within the key-notice window, and notices expire', async () => {
  const site = await fakeSite();
  tuning.keyNoticeMs = 150;
  const chat = await openFull(site);
  await chat.ready();
  chat.type('\x03');
  await chat.waitFor(screen => screen.includes('Press Ctrl+C again to exit'));
  await chat.waitFor(screen => !screen.includes('Press Ctrl+C again to exit'));
  await delay(50);
  chat.type('\x03');
  await chat.waitFor(screen => screen.includes('Press Ctrl+C again to exit'));
  let exited = false;
  void chat.exit.then(() => { exited = true; });
  await delay(30);
  expect(exited).toBe(false);
  chat.type('\x03');
  expect(await chat.within(chat.exit, 'the exit')).toBe(0);
});

test('Ctrl+D at a visible prompt answers no, aborts and exits, whatever the hidden draft holds', async () => {
  const site = await fakeSite();
  await trainChatPrice(site.storage.history, 10, 1000);
  const asked = deferred();
  const quota = deferred();
  let held = false;
  site.options.hook = async url => {
    if (held && url.pathname === '/_serverFn/' + fns.quota) {
      asked.resolve();
      await quota.promise;
    }
  };
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  held = true;
  chat.type('x\r');
  await chat.within(asked.promise, 'the quota read');
  chat.type('hidden draft');
  held = false;
  quota.resolve();
  await chat.waitFor(screen => screen.includes('Send? [y/N]'));
  chat.type('\x04');
  expect(await chat.within(chat.exit, 'the exit')).toBe(0);
  expect(site.chats).toHaveLength(0);
  const all = (await lines(chat)).join('\n');
  expect(all).toContain('(cancelled; not sent)');
  expect(all).toContain('Session: 0 messages · $0.0000');
});

test('with no live region a prompt is unarmed until the size recovers', async () => {
  const site = await fakeSite();
  await trainChatPrice(site.storage.history, 10, 1000);
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  chat.type('x\r');
  await chat.waitFor(screen => screen.includes('Send? [y/N]'));
  await chat.term.resize(16, 24);
  chat.stdout.emit('resize');
  await chat.waitFor(screen => !screen.includes('[y/N]'));
  chat.type('y');
  await delay(80);
  expect(site.chats).toHaveLength(0);
  await chat.term.resize(100, 24);
  chat.stdout.emit('resize');
  await chat.waitFor(screen => screen.includes('Send? [y/N]'));
  chat.type('y');
  await chat.waitFor(() => site.chats.length === 1);
  await chat.turns(1);
  expect(textOf(site)).toEqual(['x']);
  expect(await chat.quit()).toBe(0);
});

test('/list rows go to the scrollback with no extra blank row', async () => {
  const site = await fakeSite();
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  chat.type('/list\r');
  await chat.waitFor(screen => screen.includes(threadId));
  chat.type('/history\r');
  await chat.waitFor(screen => screen.includes('Nothing to show yet'));
  const all = await lines(chat);
  const header = all.findIndex(line => /^ +# +updated +title +id$/u.test(line));
  expect(header).toBeGreaterThan(0);
  expect(all[header + 1]).toMatch(new RegExp('^ +1 .*File Writing Test +' + threadId + '$', 'u'));
  expect(all[header + 2]).toBe('Nothing to show yet; this chat has no messages.');
  expect(await chat.quit()).toBe(0);
});
