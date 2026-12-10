import { expect, test } from 'vitest';
import { KeyDecoder, type KeyEvent } from '../src/tui/keys.js';
import { manualTimers } from './tui-harness.js';

const start = '\x1b[200~';
const end = '\x1b[201~';

function decoder(stop?: (event: KeyEvent) => boolean) {
  const timers = manualTimers();
  const events: KeyEvent[] = [];
  const keys = new KeyDecoder(event => {
    events.push(event);
    return stop?.(event) ?? false;
  }, { timers, escMs: 50 });
  return { keys, events, timers };
}

const key = (name: string, extra: object = {}) => ({ type: 'key', name, ...extra });
const text = (value: string) => ({ type: 'text', text: value });
const paste = (value: string) => ({ type: 'paste', text: value });

test('a split Esc and arrow: within 50 ms it is Up, beyond it is Esc and then text', () => {
  const inside = decoder();
  inside.keys.write('\x1b');
  inside.timers.advance(40);
  inside.keys.write('[A');
  inside.keys.write('x');
  expect(inside.events).toEqual([key('up'), text('x')]);

  const beyond = decoder();
  beyond.keys.write('\x1b');
  beyond.timers.advance(49);
  expect(beyond.events).toEqual([]);
  beyond.timers.advance(1);
  expect(beyond.events).toEqual([key('escape')]);
  beyond.keys.write('[A');
  expect(beyond.events).toEqual([key('escape'), text('[A')]);
});

test('ESC ESC is Esc then a new sequence', () => {
  const { keys, events } = decoder();
  keys.write('\x1b');
  keys.write('\x1b');
  keys.write('[B');
  keys.write('x');
  expect(events).toEqual([key('escape'), key('down'), text('x')]);
});

test('consuming a held Esc leaves the Esc from the next chunk deliverable', () => {
  const { keys, events, timers } = decoder(event => event.type === 'key' && event.name === 'escape');
  keys.write('\x1b');
  timers.advance(20);
  keys.write('\x1b');
  expect(events).toEqual([key('escape')]);
  timers.advance(50);
  expect(events).toEqual([key('escape'), key('escape')]);
});

test.each([false, true])('supported Alt chords and unknown chords (split: %s)', split => {
  const { keys, events } = decoder();
  for (const chord of ['b', 'f', '\x7f', '\b', '\r', 'q', '\x03', '\n', '\t']) {
    if (split) keys.write('\x1b');
    keys.write((split ? '' : '\x1b') + chord);
  }
  keys.write('x');
  expect(events).toEqual([key('left', { alt: true }), key('right', { alt: true }), key('ctrl-w'), key('ctrl-w'),
    key('newline', { alt: true }), text('x')]);
});

test('Shift+Enter reports, modified arrows in CSI and SS3 form, and the named keys', () => {
  const { keys, events } = decoder();
  keys.write('\x1b[13;2u\x1b[27;2;13~\x1b[1;5D\x1bO5C\x1bOA\x1b[H\x1b[4~\x1b[3~\x1b[5~\x1b[6~\x1b[Z');
  expect(events).toEqual([
    key('newline', { shift: true }), key('newline', { shift: true }), key('left', { ctrl: true }), key('right', { ctrl: true }),
    key('up'), key('home'), key('end'), key('delete'), key('pageup'), key('pagedown'), key('shift-tab'),
  ]);
});

test('an abandoned ESC [ is dropped after 50 ms and the next bytes start fresh; unknown sequences are dropped', () => {
  const { keys, events, timers } = decoder();
  keys.write('\x1b[1;');
  timers.advance(50);
  keys.write('5Dz');
  keys.write('\x1b[999X\x1b[I');
  keys.write('k');
  expect(events).toEqual([text('5Dz'), text('k')]);
});

test('an overlong CSI is discarded through its final byte, never inserted', () => {
  const { keys, events } = decoder();
  keys.write('\x1b[' + '9'.repeat(20));
  keys.write('9'.repeat(20) + '~a');
  expect(events).toEqual([text('a')]);
  const idle = decoder();
  idle.keys.write('\x1b[' + '1;'.repeat(20));
  idle.timers.advance(50);
  idle.keys.write('b');
  expect(idle.events).toEqual([text('b')]);
});

test.each([false, true])('overlong CSI discard includes a control byte before the final byte (split: %s)', split => {
  const { keys, events } = decoder();
  const prefix = '\x1b[' + '0'.repeat(32);
  if (split) keys.write(prefix);
  keys.write((split ? '' : prefix) + '\x03Aa');
  expect(events).toEqual([text('a')]);
});

test('the start of a paste marker can be consumed by an overlong CSI', () => {
  const { keys, events } = decoder();
  keys.write('\x1b[' + '0'.repeat(30) + start + 'a');
  expect(events).toEqual([text('200~a')]);
});

test.each([false, true])('burst detection resumes after a chord or overlong CSI (split: %s)', split => {
  const suffix = 'first\n\x04second';
  const chord = decoder();
  if (split) chord.keys.write('\x1b');
  chord.keys.write((split ? '' : '\x1b') + 'b' + suffix);
  expect(chord.events).toEqual([key('left', { alt: true })]);
  chord.timers.advance(30);
  expect(chord.events).toEqual([key('left', { alt: true }), paste(suffix)]);

  const discard = decoder();
  const prefix = '\x1b[' + '0'.repeat(32);
  if (split) discard.keys.write(prefix);
  discard.keys.write((split ? '' : prefix) + '\x03A' + suffix);
  discard.timers.advance(30);
  expect(discard.events).toEqual([paste(suffix)]);
});

test('escape bytes do not make a preceding Enter look like pasted text', () => {
  const { keys, events, timers } = decoder();
  keys.write('\r\x1bb');
  timers.advance(30);
  expect(events).toEqual([key('enter'), key('left', { alt: true })]);
});

test('typed CR is Enter, LF is a new line, CR LF together is one Enter; a pasted CRLF is text', () => {
  const { keys, events } = decoder();
  keys.write('\r');
  keys.write('\n');
  keys.write('a\r\n');
  keys.write(start + 'x\r\ny\r' + end);
  keys.write('b');
  expect(events).toEqual([key('enter'), key('newline'), text('a'), key('enter'), paste('x\ny'), text('b')]);
});

test('UTF-8 split across chunks decodes once', () => {
  const { keys, events } = decoder();
  const thai = Buffer.from('กี่');
  keys.write(thai.subarray(0, 1));
  keys.write(thai.subarray(1, 4));
  keys.write(thai.subarray(4));
  keys.write(Buffer.from('😀').subarray(0, 2));
  keys.write(Buffer.from('😀').subarray(2));
  expect(events.map(event => event.type === 'text' ? event.text : '').join('')).toBe('กี่😀');
});

test('a bracketed paste split across chunks and markers is one paste and never acts as keys', () => {
  const { keys, events } = decoder();
  keys.write('a\x1b[20');
  keys.write('0~first\x03\r\n');
  keys.write('second\t\x1b[2');
  keys.write('01~');
  keys.write('c');
  expect(events).toEqual([text('a'), paste('first\x03\nsecond\t'), text('c')]);
  const single = decoder();
  single.keys.write(start + 'one\x03line\r\n' + end);
  expect(single.events).toEqual([paste('oneline')]);
});

test('a burst joins chunks for 30 ms idle and a later Enter is a key', () => {
  const { keys, events, timers } = decoder();
  keys.write('a\nb');
  timers.advance(20);
  keys.write('c\r');
  timers.advance(29);
  expect(events).toEqual([]);
  timers.advance(1);
  keys.write('\r');
  expect(events).toEqual([paste('a\nbc'), key('enter')]);
  keys.write('\tvalue');
  timers.advance(30);
  keys.write('\t');
  expect(events.slice(2)).toEqual([paste('\tvalue'), key('tab')]);
});

test('the controls and editing keys', () => {
  const { keys, events } = decoder();
  keys.write('\x01\x05\x15\x0b\x17\x03\x04\x0c\x7f\b\x02');
  expect(events).toEqual(['ctrl-a', 'ctrl-e', 'ctrl-u', 'ctrl-k', 'ctrl-w', 'ctrl-c', 'ctrl-d', 'ctrl-l', 'backspace',
    'backspace'].map(name => key(name)));
});

test('EOF delivers a pending Esc and a pending burst, then EOF; teardown clears every timer', () => {
  const lone = decoder(event => event.type === 'key' && event.name === 'escape');
  lone.keys.write('\x1b');
  lone.keys.end();
  expect(lone.events).toEqual([key('escape'), { type: 'eof' }]);
  expect(lone.timers.pending()).toBe(0);
  lone.keys.write('ignored');
  expect(lone.events).toHaveLength(2);

  const burst = decoder();
  burst.keys.write('x\ny');
  burst.keys.end();
  expect(burst.events).toEqual([paste('x\ny'), { type: 'eof' }]);
  expect(burst.timers.pending()).toBe(0);

  const torn = decoder();
  torn.keys.write('\x1b');
  torn.keys.write(start + 'open');
  torn.keys.write('m\nn');
  torn.keys.destroy();
  expect(torn.timers.pending()).toBe(0);
  torn.timers.advance(1000);
  torn.keys.write('after');
  expect(torn.events).toEqual([key('escape')]);
});

test('the handler can drop the rest of a chunk while paste framing is still tracked', () => {
  // The paste starts in the answering chunk even though both markers span chunks.
  const { keys, events } = decoder(event => event.type === 'text' && event.text.startsWith('y'));
  keys.write('y' + start.slice(0, 4));
  keys.write(start.slice(4) + 'y' + end.slice(0, 5));
  keys.write(end.slice(5));
  keys.write('y\r');
  expect(events).toEqual([text('y'), text('y')]);
});

test('discarding a chunk also drops its deferred Esc and completed escape prefix', () => {
  const { keys, events, timers } = decoder(event => event.type === 'text' && event.text === 'y');
  keys.write('y\x1b');
  timers.advance(50);
  keys.write('y\x1b[1;');
  keys.write('3Da');
  keys.write('y\x1b');
  keys.write('b');
  keys.write('z');
  expect(events).toEqual([text('y'), text('y'), text('a'), text('y'), text('z')]);
});

test('discarding a batch still tracks a paste, but drops its deferred payload', () => {
  const { keys, events } = decoder(event => event.type === 'text' && event.text === 'y');
  keys.write('y' + start + 'ignored');
  keys.write(' paste' + end + 'a');
  expect(events).toEqual([text('y'), text('a')]);
});

test('a paste belongs to its start marker even when its first UTF-8 character and end marker are split', () => {
  const { keys, events } = decoder(event => event.type === 'text' && event.text === 'y');
  const emoji = Buffer.from('😀');
  keys.write(Buffer.concat([Buffer.from('y' + start), emoji.subarray(0, 2)]));
  keys.write(Buffer.concat([emoji.subarray(2), Buffer.from(end.slice(0, 5))]));
  keys.write(end.slice(5) + '\x04');
  expect(events).toEqual([text('y'), key('ctrl-d')]);
});

test('a deferred burst keeps the discard decision of the chunk that started it', () => {
  const { keys, events, timers } = decoder(event => event.type === 'paste' && event.text === 'first\nburst');
  keys.write('first\nburst');
  keys.write(start + end + 'second\nburst');
  timers.advance(30);
  keys.write('a');
  expect(events).toEqual([paste('first\nburst'), paste('second\nburst'), text('a')]);
});

test('a deferred UTF-8 character retains its chunk discard without dropping the following text', () => {
  const { keys, events } = decoder(event => event.type === 'text' && event.text === 'y');
  const emoji = Buffer.from('😀');
  keys.write(Buffer.concat([Buffer.from('y'), emoji.subarray(0, 1)]));
  keys.write(emoji.subarray(1, 2));
  keys.write(Buffer.concat([emoji.subarray(2), Buffer.from('a')]));
  expect(events).toEqual([text('y'), text('a')]);
});
