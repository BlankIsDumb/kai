import { EventEmitter } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { Http } from '../src/api/http.js';
import { codeBlocks } from '../src/chat/code-blocks.js';
import { clipboardText, copyClipboard } from '../src/chat/clipboard.js';
import { prosePreview } from '../src/chat/preview.js';
import { ScreenUI } from '../src/chat/screen-ui.js';
import { MarkdownParser } from '../src/render/markdown.js';
import { rowText } from '../src/render/width.js';
import * as history from '../src/util/history.js';
import { cleanup, deferred, fakeSite, fns, openFull, serverFn, sse, threadId } from './chat-site.js';
import { frameText } from './tui-harness.js';

vi.setConfig({ testTimeout: 30_000 });

const { spawn, reads, readCalls } = vi.hoisted(() => ({
  spawn: vi.fn(), reads: new Map<string, Promise<void>>(), readCalls: [] as string[],
}));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn }));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, readdir: async (...args: Parameters<typeof fs.readdir>) => {
    readCalls.push(String(args[0]));
    const gate = reads.get(String(args[0]));
    if (gate) await gate;
    return fs.readdir(...args);
  } };
});
vi.mock('node:timers/promises', async original => {
  const timers = await original<typeof import('node:timers/promises')>();
  return { ...timers, setTimeout: (ms: number, value?: unknown, options?: Parameters<typeof timers.setTimeout>[2]) =>
    ms === 73 ? Promise.resolve(value) : timers.setTimeout(ms, value, options) };
});

afterEach(async () => {
  await cleanup();
  reads.clear();
  readCalls.length = 0;
  spawn.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const answer = (id: string, delta: string) => ({ type: 'text-delta', id, delta });
const reason = (id: string, delta: string) => ({ type: 'reasoning-delta', id, delta });
const endReason = (id: string) => ({ type: 'reasoning-end', id });

function afterDispatchedTurn(site: Awaited<ReturnType<typeof fakeSite>>) {
  const settled = deferred();
  const takeQueued = ScreenUI.prototype.takeQueued;
  vi.spyOn(ScreenUI.prototype, 'takeQueued').mockImplementation(function (this: ScreenUI) {
    const queued = takeQueued.call(this);
    // The dispatcher takes the queue after clearing the pending turn. The
    // answer footer can already be visible while that turn writes history.
    if (site.chats.length === 1) settled.resolve();
    return queued;
  });
  return settled.promise;
}

function child(result: number | 'ENOENT' | 'hold') {
  const chunks: Buffer[] = [];
  const proc = Object.assign(new EventEmitter(), {
    stdin: new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(chunk); done(); } }),
    kill: vi.fn(),
  });
  proc.stdin.once('finish', () => {
    if (result === 'ENOENT') proc.emit('error', Object.assign(new Error('fixture'), { code: 'ENOENT' }));
    else if (result !== 'hold') proc.emit('close', result);
  });
  return { proc, bytes: () => Buffer.concat(chunks) };
}

async function held(site: Awaited<ReturnType<typeof fakeSite>>, flags?: Parameters<typeof openFull>[1],
  terminal?: Parameters<typeof openFull>[2]) {
  const started = deferred<ReadableStreamDefaultController<Uint8Array>>();
  site.options.hook = (url, init) => url.pathname === '/api/chat' ? new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      init.signal?.addEventListener('abort', () => { try { controller.error(init.signal?.reason); } catch {} }, { once: true });
      started.resolve(controller);
    },
  }), { headers: { 'content-type': 'text/event-stream' } }) : undefined;
  const chat = await openFull(site, flags, terminal);
  await chat.ready();
  chat.type('fixture prompt\r');
  const controller = await chat.within(started.promise, 'the held stream');
  const send = (...events: unknown[]) => controller.enqueue(new TextEncoder().encode(sse(...events)));
  return { chat, send, end() { send('[DONE]'); controller.close(); } };
}

test('pending prose shows root, list and quote text without changing committed rows', () => {
  const make = () => new MarkdownParser({ width: () => 50, reasoning: false, hint: '/thinking on' });
  const parser = make();
  const control = make();
  for (const [delta, example, hang, quote] of [
    ['root prose ', 'root prose ', 0, 0], ['\n\n- list item\n  continuing item ', 'continuing item ', 2, 0],
    ['\n\n> quoted words ', 'quoted words ', 0, 1], ['\n> continuation ', 'continuation ', 0, 1],
    ['\n\n```txt\na sample ', undefined, 0, 0], ['\n```\n', undefined, 0, 0],
  ] as const) {
    expect(parser.push(delta)).toEqual(control.push(delta));
    if (example) expect(parser.pendingProse()).toMatchObject({ text: example, indent: { hang, quote } });
    else expect(parser.pendingProse()).toBeUndefined();
    expect(parser.boundary()).toEqual(control.boundary());
  }
  expect(parser.end()).toEqual(control.end());
  for (const excluded of ['| heading ', '| a | b |\n| --- | --- |\n| content ', '$$\nx + y ', '\\[\nformula ',
    '```\nfence ', '    indented code ', '<think>hidden ', '<think', '<!-- held\ncomment ', '<div>html ',
    '> ```\n> code ', '>', '##', '~']) {
    const block = make();
    block.push(excluded);
    expect(block.pendingProse(), excluded).toBeUndefined();
  }
});

test.each([
  ['control-prefixed fence', '', '\x1b[31m~~~python ', [], []],
  ['inline comment', '', 'ordinary <!-- private --> visible ', ['ordinary  visible'], ['ordinary  visible']],
  ['unclosed inline comment', '', 'ordinary <!-- private ', [], ['ordinary <!-- private']],
  ['quote in a list', '- item\n', '  > nested words ', ['  │ nested words'], ['  │ nested words']],
  ['list in a quote in a list', '- item\n  > - inner\n', '  >   nested words ', ['  │   nested words'], ['  │   nested words']],
] as const)('preview matches committed layout for %s', (_name, setup, pending, expectedPreview, expectedCommit) => {
  const parser = new MarkdownParser({ width: () => 50, reasoning: false, hint: '' });
  parser.push(setup);
  expect(parser.push(pending)).toEqual([]);
  expect(prosePreview(parser.pendingProse(), 50, text => text, false).map(rowText)).toEqual(expectedPreview);
  expect(parser.push('\n').map(rowText)).toEqual(expectedCommit);
});

test('a tab-indented code continuation keeps its literal quote marker', () => {
  const parser = new MarkdownParser({ width: () => 50, reasoning: false, hint: '' });
  expect(parser.push('    code here\n').map(rowText)).toEqual(['  code here']);
  expect(parser.push('\t> still code ')).toEqual([]);
  expect.soft(parser.pendingProse()).toBeUndefined();
  expect(parser.push('\n').map(rowText)).toEqual(['  > still code ']);
});

test('preview redacts before the cap, keeps ASCII release boundaries and honors late registrations', () => {
  const suffix = ' ordinary phrase ';
  const insideSecret = 'START fixtureLEAK ';
  // At exactly 4,000 characters from the end, a premature cap would keep
  // the space inside the secret as a release boundary and show fixtureLEAK.
  const prose = { text: 'discard fixture' + insideSecret + 'x'.repeat(4000 - insideSecret.length - suffix.length) + suffix,
    indent: { hang: 0, quote: 0 }, prefix: '' };
  const capped = prosePreview(prose, 55, text => text.replaceAll('fixtureSTART fixtureLEAK', '[redacted]'), false)
    .map(rowText).join(' ');
  expect(capped).not.toMatch(/fixture|START|LEAK/u);
  expect(capped).toContain('ordinary phrase');
  const fragment = { ...prose, text: 'ordinary phrase alpha\u00a0' };
  expect(prosePreview(fragment, 50, text => text, false).map(rowText)).toEqual(['ordinary phrase']);
  expect(prosePreview(fragment, 50, text => text, true)).toEqual([]);
  const crossing = { ...fragment, text: 'show me fixtureTOKEN with words ' };
  expect(prosePreview(crossing, 60, text => text, false).map(rowText)).toEqual(['show me fixtureTOKEN with words']);
  expect(prosePreview(crossing, 60, text => text.replaceAll('fixtureTOKEN', '[redacted]'), false).map(rowText))
    .toEqual(['show me [redacted] with words']);
});

test('preview marks frames dirty after the answer spinner stops and removes the preview on commit', async () => {
  const site = await fakeSite();
  const { chat, send, end } = await held(site);
  send(answer('text', 'first line\n'));
  await chat.waitFor(screen => screen.includes('first line'));
  send(answer('text', 'second ordinary phrase '));
  await chat.waitFor(screen => screen.includes('second ordinary phrase'));
  const preview = (await chat.term.viewport()).findIndex(row => row.includes('second ordinary phrase'));
  send(answer('text', '\n'));
  await chat.waitFor(screen => screen.split('\n').findIndex(row => row.includes('second ordinary phrase')) < preview &&
    screen.includes('second ordinary phrase'));
  expect((await chat.view()).match(/second ordinary phrase/gu)).toHaveLength(1);
  end();
  await chat.turns(1);
  expect(await chat.quit()).toBe(0);
});

test('preview releases after stripping a complete CSI and withholds an unfinished escape', () => {
  const redact = (text: string) => text.replaceAll('fixtureTOKEN', '[redacted]');
  const render = (text: string) => prosePreview({ text, indent: { hang: 0, quote: 0 }, prefix: '' },
    60, redact, false).map(rowText);
  expect.soft(render('ordinary fixture\x1b[1 qTOKEN')).toEqual(['ordinary']);
  expect.soft(render('ordinary fixture\x1b[')).toEqual(['ordinary']);
  expect.soft(render('ordinary fixture\x1b[1 ')).toEqual(['ordinary']);
  expect(render('ordinary fixture\x1b[1 qTOKEN text ')).toEqual(['ordinary [redacted] text']);
});

function captureHttp(onRedact?: (text: string) => void) {
  let http: Http;
  const redact = Http.prototype.redact;
  vi.spyOn(Http.prototype, 'redact').mockImplementation(function (this: Http, text) {
    http = this;
    onRedact?.(text);
    return redact.call(this, text);
  });
  return (value: string) => http.hide(value);
}

test('answer and thinking redact a registered secret containing a control before preview and commit', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const hide = captureHttp();
  const { chat, send, end } = await held(site, { reasoning: true });
  hide('fixture\x07TOKEN');
  for (const [event, id, label] of [[reason, 'thinking', 'thought'], [answer, 'text', 'answer']] as const) {
    const from = chat.term.frames.length;
    send(event(id, `${label} ordinary fixture`));
    await chat.waitFor(screen => screen.includes(`${label} ordinary`));
    send(event(id, '\x07TOKEN words '));
    await chat.waitFor(screen => screen.includes(`${label} ordinary`) && screen.includes('words'));
    expect.soft(await chat.view()).toContain(`${label} ordinary [redacted] words`);
    send(event(id, '\n' + `${label} next line\n`));
    await chat.waitFor(screen => screen.includes(`${label} next line`));
    expect.soft(chat.term.frames.slice(from).map(frameText).join('\n')).not.toMatch(/ordinary fixture|TOKEN/u);
  }
  end();
  await chat.within(settled, 'the redaction fixture turn to settle');
  expect(await chat.quit()).toBe(0);
});

test('a spinner repaint redacts a late secret spanning wrapped thinking rows', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const hide = captureHttp();
  const { chat, send, end } = await held(site, { reasoning: true }, { columns: 20 });
  send(reason('thinking', 'fixtureSTART fixtureEND\n'));
  await chat.waitFor(screen => screen.includes('fixtureSTART') && screen.includes('fixtureEND'));
  hide('fixtureSTART fixtureEND');
  const from = chat.term.frames.length;
  await chat.waitFor(() => chat.term.frames.length > from);
  const painted = chat.term.frames.slice(from).map(frameText).join('\n');
  expect(painted).toContain('[redacted]');
  expect(painted).not.toMatch(/fixtureSTART|fixtureEND/u);
  end();
  await chat.waitFor((_screen, all) => all.includes('· thought for') && all.includes('cost unkn'));
  await chat.within(settled, 'the reasoning turn to settle');
  expect(await chat.quit()).toBe(0);
});

test('the thinking tail keeps fence context across the 4000-character cap', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const prefix = 'older ordinary paragraph';
  const phrase = 'latest ordinary thought';
  const replayed: string[] = [];
  captureHttp(text => { if (text.includes(phrase)) replayed.push(text); });
  const { chat, send, end } = await held(site, { reasoning: true });
  send(reason('thinking', `${prefix}\r\n\r`));
  send(reason('thinking', '\n~~~txt\n' + 'fenced fixture line\n'.repeat(240) + `~~~\n${phrase} `));
  await chat.waitFor(screen => screen.includes('fenced fixture line'));
  expect(await chat.view()).toContain(phrase);
  expect(replayed.some(text => text.startsWith('~~~txt\n'))).toBe(true);
  expect(replayed.some(text => text.startsWith(prefix))).toBe(false);
  end();
  await chat.within(settled, 'the capped thinking fixture to settle');
  expect(await chat.quit()).toBe(0);
});

test('the thinking tail only rebuilds for a new delta or secret across spinner frames', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const prefix = 'ordinary thought fixtureTHINKING words\n';
  let rebuilds = 0;
  const hide = captureHttp(text => { if (text.startsWith(prefix)) rebuilds++; });
  const { chat, send, end } = await held(site, { reasoning: true });
  send(reason('thinking', prefix));
  await chat.waitFor(screen => screen.includes('ordinary thought fixtureTHINKING words'));
  const initial = rebuilds;
  const from = chat.term.frames.length;
  await chat.waitFor(() => new Set(chat.term.frames.slice(from).map(frame =>
    /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?= thinking)/u.exec(frameText(frame))?.[0]).filter(Boolean)).size >= 3);
  expect(initial).toBeGreaterThan(0);
  expect.soft(rebuilds).toBe(initial);

  hide('fixtureTHINKING');
  const beforeHide = rebuilds;
  await chat.waitFor(screen => screen.includes('ordinary thought [redacted] words'));
  expect(rebuilds).toBeGreaterThan(beforeHide);
  const beforeDelta = rebuilds;
  send(reason('thinking', 'another ordinary thought '));
  await chat.waitFor(screen => screen.includes('another ordinary thought'));
  expect(rebuilds).toBeGreaterThan(beforeDelta);
  end();
  await chat.within(settled, 'the thinking cache fixture to settle');
  expect(await chat.quit()).toBe(0);
});

test('a resized select popup sanitizes a cached title before clipping it', async () => {
  const site = await fakeSite();
  const hide = captureHttp();
  await writeFile(site.storage.listCache, JSON.stringify({ mode: 'recent', query: null, cursor: null,
    isDone: true, savedAt: new Date().toISOString(), items: [
      { n: 1, id: threadId, title: 'xxxxxxxxxxxxfixtureSECRET', updatedAt: 1700000000000 },
    ] }));
  const chat = await openFull(site);
  await chat.ready();
  chat.type('/select ');
  await chat.waitFor(screen => screen.includes('› 1 · xxxxxxxxxxxxfixtureSECRET'));
  hide('fixtureSECRET');
  await chat.term.resize(25, 24);
  chat.stdout.emit('resize');
  await chat.waitFor(screen => /› 1 · x{12}\S*…/u.test(screen));
  expect(await chat.view()).toContain('› 1 · xxxxxxxxxxxx[red…');
  chat.type('\x03');
  expect(await chat.quit()).toBe(0);
});

test('a resized copy popup sanitizes the whole block before clipping its first line', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const hide = captureHttp();
  const prefix = 'u'.repeat(43);
  site.options.events = sse({ type: 'start', messageId: site.messageId },
    answer('one', '~~~\n' + prefix + 'fixtureFIRST\nfixtureLAST\n~~~\n'), '[DONE]');
  const chat = await openFull(site, {}, { columns: 100 });
  await chat.ready();
  chat.type('copy description\r');
  await chat.within(settled, 'the copy fixture turn to settle');
  chat.type('/copy ');
  const blockRow = (screen: string) => screen.split('\n').find(row => /^ +1 +u{43}/u.test(row));
  await chat.waitFor(screen => !!blockRow(screen)?.includes('fixtureFIRST'));
  hide('fixtureFIRST\nfixtureLAST');
  await chat.term.resize(65, 24);
  chat.stdout.emit('resize');
  await chat.waitFor(screen => !!blockRow(screen)?.endsWith('…'));
  expect(blockRow(await chat.view())).toContain(prefix + '[red…');
  chat.type('\x03');
  expect(await chat.quit()).toBe(0);
});

test('reasoning folds overlapping intervals once, keeps late deltas private, and ignores punctuation-only IDs', async () => {
  const site = await fakeSite();
  const chat = await openFull(site, { reasoning: true });
  site.options.events = sse(reason('empty', '.\n'), reason('earlier', 'initial reasoning '),
    reason('later', 'second reasoning '), endReason('later'), answer('text', 'ordinary answer\n'),
    reason('earlier', 'late addition '), endReason('earlier'), endReason('empty'), '[DONE]');
  await chat.ready();
  chat.type('fixture reasoning\r');
  await chat.turns(1);
  const before = (await chat.term.all()).join('\n');
  expect(before.match(/· thought for \d+ s/gu)).toHaveLength(2);
  expect(before).not.toContain('late addition');
  chat.type('/thinking last\r');
  await chat.waitFor((_screen, all) => all.includes('initial reasoning late addition') && all.includes('second reasoning'));
  expect((await chat.term.all()).filter(row => row === '.')).toHaveLength(0);
  expect(await chat.quit()).toBe(0);
});

test('clipboard scanner follows quote and list fences, ignores indented code and preserves tab bytes', () => {
  const source = '    starts indented\n    ``` fake\n    remains indented\n\n' +
    '> ````js\n> \tfirst\n> ```\n> ````\n\n- item\n  ~~~python\n  \tsecond\n  ~~~~\n\n```sh\nend';
  expect(codeBlocks(source, 100).map(block => [block.language, block.text, block.lines])).toEqual([
    ['js', '\tfirst\n```\n', 2], ['python', '\tsecond\n', 1], ['sh', 'end', 1],
  ]);
});

test.each([
  ['unfinished CSI', 'before\x1b[1', 'before'],
  ['C0 abort inside CSI', '\x1b[1\x07;31mhello', ';31mhello'],
  ['ESC and C1 forms', 'a\x1b(B\x9b1mb\x1b]0;title\x07\x9d0;title\x9cc\x1bPpayload\x1b\\\x98payload\x9cd', 'abcd'],
  ['unfinished strings and ESC', 'a\x9fpayload\x1b', 'a'],
  ['newline and tab', 'a\r\n\tb\r\x07\x7fc', 'a\n\tb\nc'],
] as const)('clipboard strips %s', (_name, source, expected) => {
  expect(clipboardText(source, text => text)).toBe(expected);
});

test('copy keeps LF and Tab after interrupted ESC and still finds the next fence', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const source = 'ordinary line\x1b\n```txt\n\tblock bytes\n```\nnext\x1b(\tline\n';
  site.options.events = sse(answer('one', source), '[DONE]');
  const copies: ReturnType<typeof child>[] = [];
  spawn.mockImplementation(() => {
    const copy = child(0);
    copies.push(copy);
    return copy.proc;
  });
  const chat = await openFull(site);
  await chat.ready();
  chat.type('clipboard fixture\r');
  await chat.within(settled, 'the clipboard fixture turn to settle');

  chat.type('/copy\r');
  await chat.waitFor(screen => screen.includes('Copied the last answer'));
  expect.soft(copies[0]?.bytes().toString('utf8')).toBe('ordinary line\n```txt\n\tblock bytes\n```\nnext\tline\n');
  chat.type('/copy 1\r');
  await chat.waitFor(screen => /Copied code block 1|No code block 1/u.test(screen));
  expect(copies[1]?.bytes().toString('utf8')).toBe('\tblock bytes\n');
  expect(await chat.quit()).toBe(0);
});

test('copy numbers change with the answer width while the popup stays open', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const quote = '> '.repeat(6);
  const source = quote + '~~~deep\n' + quote + 'deep text\n' + quote + '~~~\n\n~~~root\nroot text\n~~~\n';
  site.options.events = sse({ type: 'start', messageId: site.messageId }, answer('one', source), '[DONE]');
  spawn.mockImplementation(() => child('ENOENT').proc);
  const chat = await openFull(site);
  await chat.ready();
  chat.type('width fixture\r');
  await chat.within(settled, 'the width fixture turn to settle');
  chat.type('/copy ');
  await chat.waitFor(screen => /2 +root · root text/u.test(screen));
  await chat.term.resize(21, 24);
  chat.stdout.emit('resize');
  await chat.waitFor(screen => screen.includes('╭' + '─'.repeat(18) + '╮') && screen.includes('› last answer'));
  const popup = (await chat.view()).split('\n');
  expect(popup).toContain('   1');
  expect.soft(popup).not.toContain('   2');
  chat.type('\x03/copy 1\r');
  const payloads = () => chat.term.oscPayloads.filter(payload => payload.startsWith('c;'));
  await chat.waitFor(() => payloads().length === 1);
  expect(Buffer.from(payloads()[0]!.slice(2), 'base64').toString('utf8')).toBe('root text\n');
  expect(await chat.quit()).toBe(0);
});

test('copy popup reuses the sanitized answer on selection moves and rebuilds after secret registration', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const source = 'ordinary answer\n\n~~~txt\nfixtureCOPY text\n~~~\n\n~~~py\nsecond block\n~~~\n';
  let rebuilds = 0;
  const hide = captureHttp(text => { if (text === source) rebuilds++; });
  site.options.events = sse(answer('one', source), '[DONE]');
  const chat = await openFull(site);
  await chat.ready();
  chat.type('copy cache prompt\r');
  await chat.within(settled, 'the copy cache fixture to settle');
  const beforeOpen = rebuilds;
  chat.type('/copy ');
  await chat.waitFor(screen => screen.includes('› last answer') && screen.includes('txt · fixtureCOPY text'));
  const initial = rebuilds;
  expect(initial).toBeGreaterThan(beforeOpen);
  for (const selection of [/› 1 +txt/u, /› 2 +py/u, /› last answer/u]) {
    chat.type('\x1b[B');
    await chat.waitFor(screen => selection.test(screen));
  }
  expect.soft(rebuilds).toBe(initial);

  hide('fixtureCOPY');
  const beforeHide = rebuilds;
  chat.type('\x1b[B');
  await chat.waitFor(screen => /› 1 +txt · \[redacted\] text/u.test(screen));
  expect(rebuilds).toBeGreaterThan(beforeHide);
  chat.type('\x03');
  expect(await chat.quit()).toBe(0);
});

test.each([
  ['darwin', 'pbcopy', []], ['linux', 'wl-copy', []], ['win32', 'powershell.exe', ['-NoProfile', '-NonInteractive',
    '-Command', '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())']],
] as const)('clipboard passes exact UTF-8 bytes on stdin on %s', async (platform, command, args) => {
  const copy = child(0);
  spawn.mockReturnValue(copy.proc);
  const signal = new AbortController().signal;
  const source = '\tไทย 👩‍💻\r\n\tfixture\x1b[31mTOKEN\x01\r';
  const safe = clipboardText(source, text => text.replaceAll('fixtureTOKEN', '[redacted]'));
  await expect(copyClipboard(safe, signal, platform)).resolves.toBeUndefined();
  expect(spawn).toHaveBeenCalledExactlyOnceWith(command, args, { shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  expect(copy.bytes()).toEqual(Buffer.from('\tไทย 👩‍💻\n\t[redacted]\n', 'utf8'));
});

test('Linux tries xclip after a failed start and aborting a child prevents another spawn', async () => {
  const fallback = child(0);
  spawn.mockReturnValueOnce(child('ENOENT').proc).mockReturnValueOnce(fallback.proc);
  await expect(copyClipboard('fixture', new AbortController().signal, 'linux')).resolves.toBeUndefined();
  expect(spawn.mock.calls.map(([command, args]) => [command, args])).toEqual([
    ['wl-copy', []], ['xclip', ['-selection', 'clipboard']],
  ]);
  spawn.mockClear();
  const running = child('hold');
  spawn.mockReturnValueOnce(running.proc);
  const controller = new AbortController();
  const copy = copyClipboard('fixture', controller.signal, 'linux');
  controller.abort();
  await expect(copy).rejects.toMatchObject({ name: 'AbortError' });
  expect(running.proc.kill).toHaveBeenCalledTimes(1);
  expect(spawn).toHaveBeenCalledTimes(1);
});

test('a timed-out clipboard tool is killed before Linux falls back to xclip', async () => {
  vi.useFakeTimers();
  try {
    const stuck = child('hold');
    spawn.mockReturnValueOnce(stuck.proc).mockReturnValueOnce(child(0).proc);
    const copy = copyClipboard('fixture', new AbortController().signal, 'linux');
    await vi.advanceTimersByTimeAsync(5000);
    await expect(copy).resolves.toBeUndefined();
    expect(stuck.proc.kill).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls.map(call => call[0])).toEqual(['wl-copy', 'xclip']);
  } finally { vi.useRealTimers(); }
});

test('OSC 52, numbered picks and saved multipart text share sanitized copy bytes', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const text = '<think>hidden</think>\n> ```txt\n> \tfixture\x1b[31mTOKEN\n> ```';
  const next = '- item\n  ~~~js\n  second block\n  ~~~';
  const assistant = site.messages[1]!;
  assistant.parts = [{ type: 'text', text }, { type: 'text', text: '' }, { type: 'text', text: next }];
  site.options.events = sse({ type: 'start', messageId: site.messageId }, answer('first', text),
    answer('empty', ''), answer('second', next), '[DONE]');
  const redact = Http.prototype.redact;
  vi.spyOn(Http.prototype, 'redact').mockImplementation(function (this: Http, value) {
    this.hide('fixtureTOKEN');
    return redact.call(this, value);
  });
  spawn.mockImplementation(() => child('ENOENT').proc);
  const chat = await openFull(site);
  const payloads = () => chat.term.oscPayloads.filter(payload => payload.startsWith('c;')).map(payload =>
    Buffer.from(payload.slice(2), 'base64').toString('utf8'));
  await chat.ready();
  chat.type('fixture copy\r');
  await chat.within(settled, 'the multipart fixture turn to settle');
  chat.type('/copy\r');
  await chat.waitFor(screen => screen.includes('Sent to the terminal'));
  expect(payloads()).toEqual(['\n> ```txt\n> \t[redacted]\n> ```\n' + next]);
  chat.type('/copy ');
  await chat.waitFor(screen => screen.includes('› last answer') && /\b2 +js/u.test(screen));
  chat.type('\x1b[B');
  await chat.waitFor(screen => screen.includes('› 1'));
  chat.type('\r');
  await chat.waitFor(() => payloads().length === 2);
  expect(payloads()[1]).toBe('\t[redacted]\n');
  chat.type('/copy ');
  await chat.waitFor(screen => screen.includes('› last answer'));
  chat.type('\x1b[B\x1b[B');
  await chat.waitFor(screen => screen.includes('› 2'));
  chat.type('\r');
  await chat.waitFor(() => payloads().length === 3);
  chat.type('/copy 2\r');
  await chat.waitFor(() => payloads().length === 4);
  expect(payloads().slice(2)).toEqual(['second block\n', 'second block\n']);
  expect(chat.term.frames.map(frameText).join('\n')).not.toContain('fixtureTOKEN');
  expect(await chat.quit()).toBe(0);

  const selected = await openFull(site, { select: threadId });
  await selected.ready();
  selected.type('/copy\r');
  await selected.waitFor(screen => screen.includes('Sent to the terminal'));
  expect(selected.term.oscPayloads).toContain('c;' + Buffer.from(payloads()[0]!, 'utf8').toString('base64'));
  expect(await selected.quit()).toBe(0);
});

test('dismissed or closed completion discards an outstanding directory read', async () => {
  const site = await fakeSite();
  const directory = join(site.home, 'gated');
  await mkdir(directory);
  await writeFile(join(directory, 'sample.txt'), 'fixture');
  const gate = deferred();
  reads.set(directory, gate.promise);
  const chat = await openFull(site);
  await chat.ready();
  chat.type('@gated/sa');
  await chat.waitFor(() => readCalls.includes(directory));
  chat.type('\x1b');
  // Let the decoder deliver lone Esc before completing readdir.
  await new Promise(done => setTimeout(done, 85));
  gate.resolve();
  chat.type('\x1b[D\x1b[C');
  await new Promise(done => setTimeout(done, 35));
  expect(await chat.view()).not.toContain('sample.txt');
  chat.type('\t');
  await chat.waitFor(screen => screen.includes('› sample.txt'));
  chat.type('\x03');
  const closing = deferred();
  reads.set(directory, closing.promise);
  chat.type('@gated/sa');
  await chat.waitFor(() => readCalls.filter(path => path === directory).length >= 3);
  chat.stdin.end();
  expect(await chat.exit).toBe(0);
  const frames = chat.term.frames.length;
  closing.resolve();
  await new Promise(done => setTimeout(done, 35));
  expect(chat.term.frames.length).toBe(frames);
});

test('an async path result from streaming never arrives in the idle popup after the phase changes', async () => {
  const site = await fakeSite();
  const directory = join(site.home, 'gated');
  await mkdir(directory);
  await writeFile(join(directory, 'sample.txt'), 'fixture');
  const gate = deferred();
  reads.set(directory, gate.promise);
  const { chat, send, end } = await held(site);
  send(answer('txt', 'ordinary output\n'));
  chat.type('@gated/sa');
  await chat.waitFor(() => readCalls.includes(directory));
  end();
  await chat.turns(1);
  gate.resolve();
  await new Promise(done => setTimeout(done, 45));
  expect(await chat.view()).not.toContain('sample.txt');
  chat.type('\x03');
  expect(await chat.quit()).toBe(0);
});

test('streaming accepts path insertion but refuses a popup pick that runs a command', async () => {
  const site = await fakeSite();
  await writeFile(join(site.home, 'sample.txt'), 'fixture');
  const { chat, send, end } = await held(site);
  send(answer('txt', 'ordinary answer\n'));
  chat.type('/cos');
  await chat.waitFor(screen => screen.includes('› /cost'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('finish the answer first') && screen.includes('> /cos '));
  chat.type('\x03follow up @sam');
  await chat.waitFor(screen => screen.includes('› sample.txt'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('follow up @sample.txt '));
  expect(site.chats).toHaveLength(1);
  chat.type('\x03');
  end();
  await chat.turns(1);
  expect(await chat.quit()).toBe(0);
});

test('a pick inside a quoted path preserves its closing quote and following argument', async () => {
  const site = await fakeSite();
  await writeFile(join(site.home, 'my notes.txt'), 'fixture');
  const chat = await openFull(site);
  await chat.ready();
  chat.type('/attach "my noes.txt" later.txt');
  chat.type('\x01' + '\x1b[C'.repeat('/attach "my no'.length));
  await chat.waitFor(screen => screen.includes('› my notes.txt'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('/attach "my notes.txt" later.txt'));
  expect(site.chats).toHaveLength(0);
  chat.type('\x03');
  expect(await chat.quit()).toBe(0);
});

test('a late secret removes a path entry and a matching editor splice is refused', async () => {
  const site = await fakeSite();
  await writeFile(join(site.home, 'sample.txt'), 'fixture');
  let secret = 'ask @sample.txt';
  const redact = Http.prototype.redact;
  vi.spyOn(Http.prototype, 'redact').mockImplementation(function (this: Http, value) {
    this.hide(secret);
    return redact.call(this, value);
  });
  const chat = await openFull(site);
  await chat.ready();
  chat.type('ask @s');
  await chat.waitFor(screen => screen.includes('› sample.txt'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes("Can't insert that here"));
  expect(await chat.view()).toMatch(/│ > ask @s +│/u);
  secret = 'sample.txt';
  chat.type('\x0c');
  await chat.waitFor(screen => !screen.includes('› sample.txt'));
  chat.type('\t');
  await new Promise(done => setTimeout(done, 45));
  expect(await chat.view()).toMatch(/│ > ask @s +│/u);
  chat.type('\x03');
  expect(await chat.quit()).toBe(0);
});

test('select omits individual invalid IDs and detach completes vanished, non-option staged files', async () => {
  const site = await fakeSite();
  await writeFile(site.storage.listCache, JSON.stringify({ mode: 'recent', query: null, cursor: null,
    isDone: true, savedAt: new Date().toISOString(), items: [
      { n: 1, id: threadId, title: 'valid fixture', updatedAt: 1700000000000 },
      { n: 2, id: '2', title: 'bad numeric fixture', updatedAt: 1700000000000 },
      { n: 3, id: 'second-chat-fixture', title: 'another valid title', updatedAt: 1700000000000 },
    ] }));
  await writeFile(join(site.home, 'ghost.txt'), 'fixture');
  await writeFile(join(site.home, '--all'), 'fixture');
  const chat = await openFull(site);
  await chat.ready();
  chat.type('/select ');
  await chat.waitFor(screen => screen.includes('1 · valid fixture') && screen.includes('3 · another valid title'));
  expect(await chat.view()).not.toContain('bad numeric fixture');
  chat.type('\x03/attach ghost.txt --all\r');
  await chat.waitFor(screen => screen.includes('Staged: 2 files'));
  await rm(join(site.home, 'ghost.txt'));
  chat.type('/detach ');
  await chat.waitFor(screen => screen.includes('› ghost.txt'));
  expect((await chat.view()).split('\n').filter(row => row.trim() === '--all')).toHaveLength(1);
  chat.type('--a');
  await chat.waitFor(screen => screen.includes('› --all'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('/detach --all '));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('Detached: ghost.txt, --all.txt'));
  expect(await chat.quit()).toBe(0);
});

test('pull after --select has a cached last write and preserves a completed local destination', async () => {
  const site = await fakeSite();
  site.messages[1]!.parts.push({ type: 'tool-write_file', state: 'output-available',
    output: { path: 'fixture-report.txt', versionId: 'fixture-version', size: 123 } });
  await mkdir(join(site.home, 'fixture-output'));
  const chat = await openFull(site, { select: threadId });
  await chat.ready();
  const requests = site.fetcher.mock.calls.length;
  chat.type('/pull fi');
  await chat.waitFor(screen => screen.includes('› fixture-report.txt'));
  chat.type('\x03/pull --to fixture-ou');
  await chat.waitFor(screen => screen.includes('› fixture-output'));
  chat.type('\r');
  chat.type(' fi');
  await chat.waitFor(screen => screen.includes('› fixture-report.txt'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('/pull --to fixture-output/ fixture-report.txt '));
  expect(site.fetcher.mock.calls).toHaveLength(requests);
  chat.type('\x03');
  expect(await chat.quit()).toBe(0);
});

test('help scrolls physical rows, closes in minimal mode and falls back once when a queue is draining', async () => {
  const site = await fakeSite();
  const settled = afterDispatchedTurn(site);
  const historyStarted = deferred();
  const finishHistory = deferred();
  const appendHistory = history.appendHistory;
  vi.spyOn(history, 'appendHistory').mockImplementation(async (...args) => {
    historyStarted.resolve();
    await finishHistory.promise;
    return appendHistory(...args);
  });
  const chat = await openFull(site, {}, { columns: 45, rows: 12 });
  await chat.ready();
  chat.type('/help\r');
  await chat.waitFor(screen => screen.includes('/attach'));
  chat.type('\x1b[6~'.repeat(8));
  await chat.waitFor(screen => screen.includes('a literal\nslash.'));
  await chat.term.resize(45, 6);
  const past = (await chat.term.scrollback()).filter(line => line.includes('Start a message with a literal') || line === 'slash.').length;
  chat.stdout.emit('resize');
  await chat.waitFor(screen => !screen.includes('Start a message with a literal') && !screen.includes('slash.'));
  expect((await chat.term.scrollback()).filter(line => line.includes('Start a message with a literal') || line === 'slash.')).toHaveLength(past);
  await chat.term.resize(100, 26);
  chat.stdout.emit('resize');
  await chat.ready();
  chat.type('/help\r');
  chat.type('queued after help\r');
  try {
    await chat.within(historyStarted.promise, 'the queued turn to enter history accounting');
    await chat.turns(1);
    expect(site.chats[0]?.message.parts.at(-1)?.text).toBe('queued after help');
    expect((await chat.term.all()).filter(line => line.includes('Start a message with a literal slash.'))).toHaveLength(1);
  } finally {
    finishHistory.resolve();
  }
  await chat.within(settled, 'the queued turn to settle');
  chat.type('/help\r');
  await chat.waitFor(screen => screen.includes('any key to close'));
  chat.type('\x03');
  await chat.waitFor(screen => screen.includes('Press Ctrl+C again to exit') && !screen.includes('any key to close'));
  expect(await chat.quit()).toBe(0);
});

test('full /cost bypasses the Economy Mode cache and keeps the starting totals', async () => {
  const site = await fakeSite();
  const chat = await openFull(site, {}, { columns: 120, rows: 25 });
  await chat.ready();
  let enabled = false;
  site.options.hook = url => url.pathname === '/_serverFn/' + fns.economy ? serverFn({
    enabled, allowedModelIds: [], fallbackModelId: null, title: 'Fixture economy',
  }) : undefined;
  chat.type('/cost\r');
  await chat.waitFor(screen => screen.includes('Economy Mode') && screen.includes('off') && screen.includes('at the start'));
  chat.type('x');
  await chat.waitFor(screen => !screen.includes('at the start'));
  enabled = true;
  chat.type('/cost\r');
  await chat.waitFor(screen => screen.includes('on — Fixture economy'));
  chat.type('\x1b[200~paste ignored\x1b[201~');
  await chat.waitFor(screen => !screen.includes('Fixture economy'));
  expect(await chat.view()).not.toContain('paste ignored');
  expect(await chat.quit()).toBe(0);
});

test('a no-break space cannot release a partial secret into any preview frame', async () => {
  const site = await fakeSite();
  const original = Http.prototype.redact;
  vi.spyOn(Http.prototype, 'redact').mockImplementation(function (this: Http, text) {
    this.hide('alpha\u00a0omega');
    return original.call(this, text);
  });
  const { chat, send, end } = await held(site);
  const start = chat.term.frames.length;
  send(answer('text', 'ordinary phrase alpha\u00a0'));
  await chat.waitFor(screen => screen.includes('ordinary phrase'));
  expect(chat.term.frames.slice(start).map(frameText).join('\n')).not.toContain('alpha');
  send(answer('text', 'omega '));
  await chat.waitFor(screen => screen.includes('ordinary phrase [redacted]'));
  end();
  await chat.turns(1);
  expect(await chat.quit()).toBe(0);
});

test('a live reasoning tail survives a held stream and folds out before answer prose', async () => {
  const site = await fakeSite();
  const { chat, send, end } = await held(site);
  send(reason('thinking', 'waiting with thinking disabled '));
  await chat.waitFor(screen => /thinking \d+s/u.test(screen));
  expect(await chat.view()).not.toContain('waiting with thinking disabled');
  end();
  await chat.turns(1);
  expect(await chat.quit()).toBe(0);

  const enabledSite = await fakeSite();
  const opened = deferred<ReadableStreamDefaultController<Uint8Array>>();
  enabledSite.options.hook = url => url.pathname === '/api/chat' ? new Response(new ReadableStream<Uint8Array>({
    start: controller => { opened.resolve(controller); },
  }), { headers: { 'content-type': 'text/event-stream' } }) : undefined;
  const enabled = await openFull(enabledSite, { reasoning: true });
  await enabled.ready();
  enabled.type('fixture enabled reasoning\r');
  const controller = await enabled.within(opened.promise, 'enabled reasoning');
  const emit = (...events: unknown[]) => controller.enqueue(new TextEncoder().encode(sse(...events)));
  emit(reason('thought', 'live thought visible '));
  await enabled.waitFor(screen => screen.includes('live thought visible'));
  emit(answer('text', 'ordinary answer text '));
  await enabled.waitFor(screen => screen.includes('ordinary answer text') && screen.includes('thought for'));
  expect(await enabled.view()).not.toContain('live thought visible');
  emit(endReason('thought'), '[DONE]');
  controller.close();
  await enabled.turns(1);
  expect(await enabled.quit()).toBe(0);
});

test('split and whole reasoning redact alike in /thinking last, through --select and empty text parts', async () => {
  const site = await fakeSite();
  const original = Http.prototype.redact;
  vi.spyOn(Http.prototype, 'redact').mockImplementation(function (this: Http, text) {
    this.hide('!!fixtureTOKEN');
    return original.call(this, text);
  });
  site.messages[1]!.parts = [{ type: 'text', text: 'retained text' },
    { type: 'reasoning', text: '!!fixtureTOKEN ' }, { type: 'reasoning', text: '!!fixtureTOKEN ' }];
  site.options.events = sse(reason('split', '!!'), reason('split', 'fixtureTOKEN '), endReason('split'),
    reason('whole', '!!fixtureTOKEN '), endReason('whole'), answer('text', 'retained text'), '[DONE]');
  const chat = await openFull(site);
  await chat.ready();
  chat.type('fixture question\r');
  await chat.turns(1);
  expect((await chat.term.all()).join('\n')).not.toContain('thought for');
  site.options.events = sse(answer('empty1', ''), answer('empty2', ''), '[DONE]');
  chat.type('empty parts\r');
  await chat.turns(2);
  chat.type('/thinking last\r');
  await chat.waitFor((_screen, all) => all.split('\n').filter(row => row === '[redacted]').length === 2);
  const copied = child(0);
  spawn.mockReturnValueOnce(copied.proc);
  chat.type('/copy\r');
  await chat.waitFor(screen => screen.includes('Copied the last answer'));
  expect(copied.bytes()).toEqual(Buffer.from('retained text'));
  chat.type('/new\r');
  await chat.waitFor(screen => screen.includes('New chat.'));
  chat.type('/copy\r');
  await chat.waitFor(screen => screen.includes('Nothing to copy yet.'));
  chat.type('/thinking last\r');
  await chat.waitFor((_screen, all) => all.includes('No thinking in the last answer.'));
  expect(await chat.quit()).toBe(0);

  const selected = await openFull(site, { select: threadId });
  await selected.ready();
  selected.type('/thinking last\r');
  await selected.waitFor((_screen, all) => all.split('\n').filter(row => row === '[redacted]').length === 2);
  expect(selected.term.frames.map(frameText).join('\n')).not.toContain('fixtureTOKEN');
  site.options.messages = site.messages.filter(message => message.role === 'user');
  selected.type('/select ' + threadId + '\r');
  await selected.waitFor((_screen, all) => all.split('\n').filter(row => row.includes('File Writing Test')).length >= 3);
  selected.type('/copy\r');
  await selected.waitFor(screen => screen.includes('Nothing to copy yet.'));
  selected.type('/thinking last\r');
  await selected.waitFor((_screen, all) => all.includes('No thinking in the last answer.'));
  expect(await selected.quit()).toBe(0);
});

test('Esc kills a full-mode clipboard child without sending OSC or trying another tool', async () => {
  const site = await fakeSite();
  const running = child('hold');
  spawn.mockReturnValueOnce(running.proc);
  const chat = await openFull(site, { select: threadId });
  await chat.ready();
  chat.type('/copy\r');
  await chat.waitFor(() => spawn.mock.calls.length === 1);
  chat.type('\x1b');
  await chat.waitFor((_screen, all) => all.includes('(cancelled)'));
  expect(running.proc.kill).toHaveBeenCalledTimes(1);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(chat.term.oscPayloads.filter(payload => payload.startsWith('c;'))).toEqual([]);
  expect(await chat.quit()).toBe(0);
});

test('OSC 52 rejects 100,001 UTF-8 bytes after sanitizing, even when the string has fewer characters', async () => {
  const site = await fakeSite();
  site.messages[1]!.parts = [{ type: 'text', text: '😀'.repeat(25_000) + 'x\x1b[31m' }];
  spawn.mockImplementation(() => child('ENOENT').proc);
  const chat = await openFull(site, { select: threadId });
  await chat.ready();
  chat.type('/copy\r');
  await chat.waitFor(screen => screen.includes("Too long for the terminal's clipboard"));
  expect(chat.term.oscPayloads.filter(payload => payload.startsWith('c;'))).toEqual([]);
  expect(await chat.quit()).toBe(0);
});

test('every popup, panel, thinking, preview and clipboard frame redacts space and tab secrets', async () => {
  const site = await fakeSite();
  const space = 'spaceFIXTURE hidden part';
  const tab = 'tabFIXTURE\tprivate part';
  const original = Http.prototype.redact;
  vi.spyOn(Http.prototype, 'redact').mockImplementation(function (this: Http, text) {
    this.hide(space);
    this.hide(tab);
    return original.call(this, text);
  });
  await writeFile(site.storage.listCache, JSON.stringify({ mode: 'recent', query: null, cursor: null,
    isDone: true, savedAt: new Date().toISOString(), items: [
      { n: 1, id: threadId, title: space + ' and ' + tab, updatedAt: 1700000000000 },
    ] }));
  const started = deferred<ReadableStreamDefaultController<Uint8Array>>();
  site.options.hook = url => {
    if (url.pathname === '/_serverFn/' + fns.economy) return serverFn({
      enabled: true, allowedModelIds: ['gpt-6-1-sol'], fallbackModelId: null, title: space + ' and ' + tab,
    });
    if (url.pathname === '/api/chat') return new Response(new ReadableStream<Uint8Array>({
      start: controller => { started.resolve(controller); },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const chat = await openFull(site, { reasoning: true }, { columns: 120 });
  await chat.ready();
  chat.type('/select ');
  await chat.waitFor(screen => screen.includes('1 · [redacted] and [redacted]'));
  chat.type('\x03/cost\r');
  await chat.waitFor(screen => screen.includes('on — [redacted] and [redacted]'));
  chat.type('x');
  await chat.waitFor(screen => !screen.includes('on — [redacted] and [redacted]'));
  chat.type('fixture safe text\r');
  const controller = await chat.within(started.promise, 'the redaction stream');
  const emit = (...events: unknown[]) => controller.enqueue(new TextEncoder().encode(sse(...events)));
  emit(reason('thought', 'ordinary thought\n' + space.slice(0, -4)));
  await chat.waitFor(screen => screen.includes('ordinary thought'));
  emit(reason('thought', space.slice(-4) + '\n'), endReason('thought'),
    answer('txt', 'ordinary answer\n' + tab.slice(0, -4)));
  await chat.waitFor(screen => screen.includes('ordinary answer'));
  emit(answer('txt', tab.slice(-4) + '\n'), '[DONE]');
  controller.close();
  await chat.turns(1);
  chat.type('/thinking last\r');
  await chat.waitFor((_screen, all) => all.includes('ordinary thought\n[redacted]'));
  spawn.mockImplementation(() => child('ENOENT').proc);
  chat.type('/copy\r');
  await chat.waitFor(screen => screen.includes('Sent to the terminal'));
  const captured = chat.term.frames.map(frameText).join('\n');
  expect(captured).not.toMatch(/spaceFIXTURE|tabFIXTURE/u);
  const payload = chat.term.oscPayloads.find(payload => payload.startsWith('c;'))!;
  expect(Buffer.from(payload.slice(2), 'base64').toString()).toBe('ordinary answer\n[redacted]\n');
  expect(await chat.quit()).toBe(0);
});
