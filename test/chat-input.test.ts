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

test('spinner advances every 100 ms and erases immediately at the first tool event', () => {
  vi.useFakeTimers();
  vi.stubEnv('NO_COLOR', undefined);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = Object.assign(new PassThrough(), { isTTY: true });
  const log: string[] = [];
  stderr.on('data', chunk => log.push(String(chunk)));
  const render = new ChatRenderer({ stdin, stdout, stderr }, text => text);
  render.startSpinner();
  vi.advanceTimersByTime(100);
  expect(log).toEqual(['\r⠋ thinking 0s', '\r⠙ thinking 0s']);
  render.event({ type: 'tool', name: 'write_file', input: { path: 'probe.txt' } });
  expect(log[2]).toBe('\r\x1b[K');
  expect(log[3]).toContain('· write_file probe.txt');
  expect(vi.getTimerCount()).toBe(0);
});
