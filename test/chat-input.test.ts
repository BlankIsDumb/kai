import { PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';
import { ChatInput, InputFilter } from '../src/chat/input.js';
import { ChatRenderer } from '../src/chat/render.js';
import { parseSlash, slashCompleter } from '../src/chat/slash.js';

const start = '\x1b[200~';
const end = '\x1b[201~';

function filterHarness() {
  const interrupt = vi.fn();
  const filter = new InputFilter(interrupt);
  const chunks: string[] = [];
  filter.on('data', (chunk: Buffer) => chunks.push(chunk.toString()));
  return { filter, chunks, interrupt };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

test('forwards a one-line bracketed paste as typed text', () => {
  const { filter, chunks } = filterHarness();
  filter.write(start + 'hello' + end);
  expect(chunks.join('')).toBe('hello');
  filter.destroy();
});

test('expands exact multiline placeholders, including CR normalization, and clears used text', () => {
  const { filter, chunks } = filterHarness();
  filter.write(start + 'a\r\nb\rc' + end);
  const placeholder = '[Pasted text #1 +3 lines]';
  expect(chunks.join('')).toBe(placeholder);
  expect(filter.expandPastes('prefix ' + placeholder + ' suffix')).toBe('prefix a\nb\nc suffix');
  expect(filter.expandPastes(placeholder.replace('+3', '+2'))).toBe('[Pasted text #1 +2 lines]');
  filter.clearPastes();
  expect(filter.expandPastes(placeholder)).toBe(placeholder);
  filter.write(start + 'x\ny' + end);
  expect(chunks.at(-1)).toBe('[Pasted text #2 +2 lines]');
  filter.destroy();
});

test('drops a pasted trailing newline and forwards the separate Enter key', () => {
  const { filter, chunks } = filterHarness();
  filter.write(start + 'hello\r\n' + end);
  expect(chunks.join('')).toBe('hello');
  filter.write('\r');
  expect(chunks.join('')).toBe('hello\r');
  filter.destroy();
});

test('recognizes split bracket markers and UTF-8 split across byte chunks', () => {
  const { filter, chunks } = filterHarness();
  const unicode = Buffer.from('ก');
  filter.write('prefix \x1b[20');
  filter.write('0~');
  filter.write(unicode.subarray(0, 1));
  filter.write(unicode.subarray(1));
  filter.write('\nsecond\x1b');
  filter.write('[201');
  filter.write('~ suffix');
  expect(chunks.join('')).toBe('prefix [Pasted text #1 +2 lines] suffix');
  expect(filter.expandPastes(chunks.join(''))).toBe('prefix ก\nsecond suffix');
  filter.destroy();
});

test('fallback joins bursts for 30 ms and forwards a later Enter', () => {
  vi.useFakeTimers();
  const { filter, chunks } = filterHarness();
  filter.write('a\nb');
  vi.advanceTimersByTime(20);
  filter.write('c\r');
  vi.advanceTimersByTime(29);
  expect(chunks).toEqual([]);
  vi.advanceTimersByTime(11);
  filter.write('\r');
  expect(chunks).toEqual(['[Pasted text #1 +2 lines]', '\r']);
  expect(filter.expandPastes(chunks[0]!)).toBe('a\nbc');
  filter.write('hello\r\n');
  filter.write('\x1b[A');
  expect(chunks.slice(2)).toEqual(['hello\r\n', '\x1b[A']);
  filter.destroy();
});

test.each(['\x1b', '\x1b[2'])('flushes a partial paste marker %j after 30 ms', prefix => {
  vi.useFakeTimers();
  const { filter, chunks } = filterHarness();
  filter.write(prefix);
  vi.advanceTimersByTime(29);
  expect(chunks).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(chunks).toEqual([prefix]);
  vi.advanceTimersByTime(520);
  filter.write('b');
  expect(chunks).toEqual([prefix, 'b']);
  filter.destroy();
});

test('assigns split UTF-8 characters to the mode where their first byte arrived', () => {
  const { filter, chunks } = filterHarness();
  const glyph = Buffer.from('ก');
  filter.setBusy(true);
  filter.write(glyph.subarray(0, 1));
  filter.setBusy(false);
  filter.write(glyph.subarray(1, 2));
  filter.write(Buffer.concat([glyph.subarray(2), Buffer.from('next')]));
  expect(chunks.join('')).toBe('next');
  filter.write(glyph.subarray(0, 1));
  filter.setBusy(true);
  filter.write(Buffer.concat([glyph.subarray(1), Buffer.from('ignored')]));
  expect(chunks.join('')).toBe('nextก');
  filter.destroy();
});

test('keeps pasted tabs behind a placeholder and passes through a typed Tab', () => {
  vi.useFakeTimers();
  const { filter, chunks } = filterHarness();
  filter.write(start + '\tkey\tvalue\t' + end);
  filter.write('\tvalue\t');
  vi.advanceTimersByTime(30);
  filter.write('\t');
  expect(chunks).toEqual(['[Pasted text #1 +1 lines]', '[Pasted text #2 +1 lines]', '\t']);
  expect(filter.expandPastes(chunks[0]!)).toBe('\tkey\tvalue\t');
  expect(filter.expandPastes(chunks[1]!)).toBe('\tvalue\t');
  filter.destroy();
});

test('busy mode discards input, incomplete pastes and fallback timers, and intercepts Ctrl-C', () => {
  vi.useFakeTimers();
  const { filter, chunks, interrupt } = filterHarness();
  filter.write('a\nb');
  filter.setBusy(true);
  filter.write('ignored\x03more');
  filter.write(start + 'first\n');
  filter.setBusy(false);
  filter.write('second' + end);
  vi.advanceTimersByTime(40);
  expect(chunks).toEqual([]);
  expect(interrupt).toHaveBeenCalledTimes(1);
  filter.setBusy(true);
  filter.write('\x1b[20');
  filter.setBusy(false);
  filter.write('0~discard\nthis' + end);
  filter.setBusy(true);
  filter.write('\x1b');
  filter.setBusy(false);
  filter.write('next');
  expect(chunks).toEqual(['next']);
  filter.destroy();
});

test('continuation joins lines, handles doubled backslashes, and clears on Ctrl-C', () => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
  const stderr = new PassThrough();
  let output = '';
  stdout.on('data', value => { output += String(value); });
  const submit = vi.fn();
  const input = new ChatInput({ stdin, stdout, stderr }, {
    prompt: () => '› ', dim: text => text, completer: () => [[], ''], submit, close: vi.fn(),
  });
  input.start();
  try {
    stdin.write('  first\\\r');
    expect(output).toContain('… ');
    stdin.write('second  \r');
    expect(submit).toHaveBeenLastCalledWith('first\nsecond');
    stdin.write('literal\\\\\r');
    expect(submit).toHaveBeenLastCalledWith('literal\\\\');
    stdin.write('discard\\\r');
    stdin.write('this too\x03');
    stdin.write('next\r');
    expect(submit.mock.calls).toEqual([['first\nsecond'], ['literal\\\\'], ['next']]);
    stdin.write('   \r');
    expect(submit).toHaveBeenCalledTimes(3);
  } finally {
    input.close();
  }
});

test('parses every slash command, preserves non-command input, and completes commands and models', () => {
  for (const name of ['help', 'model', 'effort', 'web', 'quota', 'cost', 'history', 'list', 'select', 'new', 'exit', 'quit']) {
    expect(parseSlash(' /' + name.toUpperCase())).toEqual({ kind: 'command', name, args: [] });
  }
  expect(parseSlash('//x')).toEqual({ kind: 'message', text: '/x' });
  expect(parseSlash('hello /x')).toEqual({ kind: 'message', text: 'hello /x' });
  expect(parseSlash('/unknown')).toEqual({ kind: 'command', name: 'unknown', args: [] });
  expect(parseSlash('/list --search two words')).toEqual({ kind: 'command', name: 'list', args: ['--search', 'two', 'words'] });
  const complete = slashCompleter(() => ['gpt-6-1-sol', 'claude-opus-5-5']);
  expect(complete('/h')).toEqual([['/help', '/history'], '/h']);
  expect(complete('/model gp')).toEqual([['/model gpt-6-1-sol'], '/model gp']);
  expect(complete('text')).toEqual([[], 'text']);
});

test('readline forwards resize during confirmation and closes the gate on answer, abort and teardown', async () => {
  vi.stubEnv('TERM', 'xterm-256color');
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  const stderr = new PassThrough();
  let output = '';
  stdout.on('data', value => { output += String(value); });
  const input = new ChatInput({ stdin, stdout, stderr }, {
    prompt: () => '▌ ', status: () => 'status', dim: text => text, completer: () => [[], ''],
    submit: () => {
      const before = output;
      stdout.emit('resize');
      expect(output).toBe(before);
    },
    close: vi.fn(),
  });
  input.start();
  try {
    stdin.write('message\r');
    const controller = new AbortController();
    const confirm = input.confirm('Continue? [y/N] ', controller.signal);
    const before = output.length;
    stdout.columns = 40;
    stdout.emit('resize');
    expect(output.slice(before)).toContain('Continue? [y/N] ');
    expect(output.match(/status/g)).toHaveLength(1);
    stdin.write('y\r');
    const answered = output;
    stdout.emit('resize');
    expect(output).toBe(answered);
    await expect(confirm).resolves.toBe(true);

    const cancelled = input.confirm('Cancel? [y/N] ', controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    const aborted = output;
    stdout.emit('resize');
    expect(output).toBe(aborted);
  } finally {
    input.close();
  }
  expect(stdout.listenerCount('resize')).toBe(0);
});

test('completes /thinking and omits the old command names', () => {
  const complete = slashCompleter(() => []);
  expect(complete('/thi')).toEqual([['/thinking'], '/thi']);
  expect(complete('/rea')).toEqual([[], '/rea']);
  expect(complete('/quo')).toEqual([[], '/quo']);
  expect(complete('/qui')).toEqual([['/quit'], '/qui']);
});

test('spinner advances every 100 ms and erases immediately at the first tool event', () => {
  vi.useFakeTimers();
  vi.stubEnv('NO_COLOR', undefined);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = Object.assign(new PassThrough(), { isTTY: true });
  const log: string[] = [];
  stderr.on('data', chunk => log.push(String(chunk)));
  const render = new ChatRenderer({ stdin, stdout, stderr }, text => text, false, false, 'basic');
  render.startSpinner();
  vi.advanceTimersByTime(100);
  expect(log).toEqual(['\r⠋ thinking 0s', '\r⠙ thinking 0s']);
  render.event({ type: 'tool', name: 'write_file', input: { path: 'probe.txt' } });
  expect(log[2]).toBe('\r\x1b[K');
  expect(log[3]).toContain('· write_file probe.txt');
  expect(vi.getTimerCount()).toBe(0);
});

test('formatted chat spins while holding a table and clears before the header and tool line', () => {
  vi.useFakeTimers();
  vi.stubEnv('NO_COLOR', undefined);
  const stdin = new PassThrough();
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  const stderr = Object.assign(new PassThrough(), { isTTY: true });
  const writes: [string, string][] = [];
  stdout.on('data', chunk => writes.push(['out', String(chunk)]));
  stderr.on('data', chunk => writes.push(['err', String(chunk)]));
  const render = new ChatRenderer({ stdin, stdout, stderr }, text => text, false, true, 'basic');
  render.startSpinner();
  render.beginAnswer('model', false);
  try {
    render.event({ type: 'text', delta: '| Header |\n| --- |\n| body |' });
    expect(writes.at(-1)?.[1]).toContain('drawing a table');
    expect(writes.every(([channel]) => channel === 'err')).toBe(true);
    const from = writes.length;
    render.event({ type: 'tool', name: 'web_search', input: {} });
    expect(writes[from]).toEqual(['err', '\r\x1b[K']);
    expect(writes[from + 1]?.[0]).toBe('out');
    expect(writes[from + 1]?.[1]).toContain('── model');
    expect(writes[from + 2]?.[0]).toBe('err');
    expect(writes[from + 2]?.[1]).toContain('· web_search');
    expect(writes[from + 3]?.[1]).toContain('drawing a table');
    render.endAnswer();
    expect(writes.at(-2)).toEqual(['err', '\r\x1b[K']);
    expect(writes.at(-1)?.[1]).toContain('│ body');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    render.stopSpinner();
  }
});
