import { expect, test } from 'vitest';
import { Editor, layoutUnits, submissionOf, type Submission } from '../src/tui/editor.js';
import { rowText } from '../src/render/width.js';
import { rowSpans } from '../src/tui/editor.js';

const shown = (editor: Editor, width: number) => editor.layout(width).rows.map(row => rowText(rowSpans(row)));

test('Thai tone marks and a ZWJ emoji typed in separate chunks join the grapheme before them', () => {
  const editor = new Editor();
  editor.insertText('ก');
  editor.insertText('ี');
  editor.insertText('่');
  editor.insertText('x');
  expect(editor.text).toBe('กี่x');
  editor.left();
  editor.left();
  expect(editor.position).toBe(0);
  editor.right();
  editor.backspace();
  expect(editor.text).toBe('x');

  const emoji = new Editor();
  emoji.insertText('👨');
  emoji.insertText('‍');
  emoji.insertText('👩');
  emoji.insertText('‍👧');
  expect(emoji.size).toBe(1);
  expect(emoji.layout(10).cursor).toEqual({ row: 0, col: 2 });
  emoji.backspace();
  expect(emoji.empty).toBe(true);
});

test('a placeholder is one unit for movement and deletion and survives the queue and a pull back', () => {
  const editor = new Editor();
  editor.insertText('see ');
  editor.insertPaste('line one\nline two\nline three');
  editor.insertText(' ok');
  expect(editor.display).toBe('see [Pasted text #1 +3 lines] ok');
  for (let i = 0; i < 3; i++) editor.left();
  editor.left();
  expect(editor.position).toBe(4);
  editor.deleteForward();
  expect(editor.display).toBe('see  ok');
  editor.insertPaste('a\tb');
  // Queued (the box empties) and pulled back over a newer draft.
  const queued = editor.enter() as Submission;
  expect(queued.text).toBe('see a\tb ok');
  expect(queued.display).toBe('see [Pasted text #2 +1 lines] ok');
  editor.insertText('newer');
  editor.restore([queued]);
  expect(editor.display).toBe('see [Pasted text #2 +1 lines] ok\nnewer');
  expect(editor.text).toBe('see a\tb ok\nnewer');
  expect(editor.position).toBe(editor.size);
  // A one-line paste is plain text with its control characters removed.
  const plain = new Editor();
  plain.insertPaste('one line');
  expect(plain.segments).toEqual([{ kind: 'text', text: 'one line' }]);
});

test('backslash Enter continues; a doubled backslash submits', () => {
  const editor = new Editor();
  editor.insertText('first\\');
  expect(editor.enter()).toBe('continued');
  expect(editor.text).toBe('first\n');
  editor.insertText('second');
  expect(editor.enter()).toMatchObject({ text: 'first\nsecond', display: 'first\nsecond' });
  editor.insertText('literal\\\\');
  expect(editor.enter()).toMatchObject({ text: 'literal\\\\' });
  editor.insertText('   ');
  expect(editor.enter()).toBeUndefined();
  expect(editor.empty).toBe(true);
});

test('history recalls entries with the current draft kept as the newest', () => {
  const editor = new Editor();
  for (const entry of ['one', 'two']) {
    editor.insertText(entry);
    editor.enter();
  }
  editor.insertText('draft');
  editor.up(40);
  expect(editor.text).toBe('two');
  editor.up(40);
  expect(editor.text).toBe('one');
  editor.up(40);
  expect(editor.text).toBe('one');
  editor.down(40);
  expect(editor.text).toBe('two');
  editor.down(40);
  expect(editor.text).toBe('draft');
  editor.down(40);
  expect(editor.text).toBe('draft');
});

test('Up and Down move across soft-wrapped rows before reaching history', () => {
  const editor = new Editor();
  editor.insertText('older');
  editor.enter();
  editor.insertText('abcdefghij' + 'klmnopqrst' + 'uvw');
  expect(shown(editor, 10)).toEqual(['abcdefghij', 'klmnopqrst', 'uvw']);
  expect(editor.layout(10).cursor).toEqual({ row: 2, col: 3 });
  editor.up(10);
  expect(editor.layout(10).cursor).toEqual({ row: 1, col: 3 });
  editor.up(10);
  expect(editor.layout(10).cursor).toEqual({ row: 0, col: 3 });
  editor.down(10);
  editor.down(10);
  expect(editor.layout(10).cursor).toEqual({ row: 2, col: 3 });
  editor.rowHome(10);
  editor.up(10);
  editor.up(10);
  editor.up(10);
  expect(editor.text).toBe('older');
});

test('exact fill puts the cursor on an empty continuation row; a wide grapheme at the edge wraps', () => {
  const editor = new Editor();
  editor.insertText('abcdefghij');
  expect(editor.layout(10)).toMatchObject({ cursor: { row: 1, col: 0 } });
  expect(shown(editor, 10)).toEqual(['abcdefghij', '']);
  editor.left();
  expect(shown(editor, 10)).toEqual(['abcdefghij']);
  expect(editor.layout(10).cursor).toEqual({ row: 0, col: 9 });

  const wide = new Editor();
  wide.insertText('abcdefghi界');
  expect(shown(wide, 10)).toEqual(['abcdefghi', '界']);
  expect(wide.layout(10).cursor).toEqual({ row: 1, col: 2 });
  expect(rowText(rowSpans(layoutUnits(['界'], 1)[0]!))).toBe('·');
});

test.each(['text', 'paste'] as const)('a 200,000-character line of %s can be inserted, edited and restored', input => {
  const editor = new Editor();
  const long = 'x'.repeat(200_000);
  if (input === 'paste') editor.insertPaste(long);
  else editor.insertText(long);
  expect(editor.position).toBe(200_000);
  editor.left();
  editor.insertText('y');
  expect(editor.text).toBe(long.slice(1) + 'yx');
  const submitted = editor.enter() as Submission;
  editor.restore([submitted]);
  expect(editor.position).toBe(200_001);
  editor.backspace();
  expect(editor.text).toBe(long.slice(1) + 'y');
});

test('Up and Down skip continuation rows that have no cursor stop', () => {
  const editor = new Editor();
  editor.insertPaste('x\ny');
  editor.left();
  expect(editor.layout(8).cursor).toEqual({ row: 0, col: 0 });
  expect(editor.layout(8).rows[1]!.stops).toEqual([]);
  editor.down(8);
  expect(editor.position).toBe(1);
  editor.up(8);
  expect(editor.position).toBe(0);
});

test('End stays on the current wrapped row and inserts after its last grapheme', () => {
  const editor = new Editor();
  editor.insertText('abcdefgh');
  editor.lineHome();
  editor.rowEnd(4);
  expect(editor.layout(4).cursor).toEqual({ row: 0, col: 4 });
  expect(editor.position).toBe(4);
  editor.insertText('X');
  expect(editor.text).toBe('abcdXefgh');
});

test('the restore rule puts submissions before a non-empty buffer, separated by newlines, cursor at the end', () => {
  const editor = new Editor();
  editor.insertText('C');
  editor.left();
  editor.restore([submissionOf([{ kind: 'text', text: 'A' }]), submissionOf([{ kind: 'text', text: 'B' }])]);
  expect(editor.text).toBe('A\nB\nC');
  expect(editor.position).toBe(editor.size);
  const empty = new Editor();
  empty.restore([submissionOf([{ kind: 'text', text: 'only' }])]);
  expect(empty.text).toBe('only');
});

test('word and line editing keys', () => {
  const editor = new Editor();
  editor.insertText('alpha beta gamma');
  editor.deleteWordBack();
  expect(editor.text).toBe('alpha beta ');
  editor.wordLeft();
  expect(editor.position).toBe(6);
  editor.killToEnd();
  expect(editor.text).toBe('alpha ');
  editor.lineHome();
  editor.wordRight();
  expect(editor.position).toBe(5);
  editor.killToStart();
  expect(editor.text).toBe(' ');
  editor.lineEndKey();
  editor.insertNewline();
  editor.insertText('next');
  editor.lineHome();
  expect(editor.position).toBe(2);
});
