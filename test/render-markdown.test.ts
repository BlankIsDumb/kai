
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { ChatRenderer } from '../src/chat/render.js';
import { MarkdownParser, renderMarkdown } from '../src/render/markdown.js';
import { StreamRenderer } from '../src/render/stream.js';
import { basicTestStyle } from './render-style.js';
import { displayWidth, plainStyle } from '../src/render/width.js';

const options = { width: 90, style: plainStyle, reasoning: false, hint: '--reasoning' };
const render = (text: string, width = 90) => renderMarkdown(text, { ...options, width });
const fixture = (name: string) => readFileSync(new URL('../docs/fixtures/render-' + name + '.md', import.meta.url), 'utf8');
const tick = String.fromCharCode(96);
const fence = tick.repeat(3);
const code = (content: string) => tick + content + tick;

function expectAtEverySplit(source: string, expected: string[], settings = options) {
  expect(renderMarkdown(source, settings)).toEqual(expected);
  for (let split = 0; split <= source.length; split++) {
    const stream = new StreamRenderer({ ...settings, width: () => settings.width });
    expect([...stream.push(source.slice(0, split)), ...stream.push(source.slice(split)), ...stream.end()]).toEqual(expected);
  }
}

test.each([
  ['luna-markdown', [
    'Setext heading', '══════════════', 'Another setext heading', '──────────────────────',
    'ATX heading with closing hashes', 'Heading with inline code',
    'A paragraph with a hard break', 'and another hard break', 'plus an HTML break<br>right here.',
    'Code spans: `x`, a|b, and  padded .',
    '7. seventh', '8. eighth', '   1) first nested', '   2) second nested', '      ▪ third level',
    '1) Parent with a second paragraph.', '   This is that second paragraph.',
    '   Lazy continuation from the paragraph above', '   ☑ Nested task', '   ☐ Another task',
    '     1. ☑ Deeper task', '     2. ☐ Still deeper', '        ☐ Third level task',
    '• Bullet with a lazy continuation', '  that keeps flowing.', '• Another bullet',
    '  This is an indented code block.', '  It keeps its indentation.',
    'Autolink: <https://example.com>', 'Reference link: [text][1]', 'Image: [alt] (https://example.com/a.png)',
    'Footnote reference[^1]', '[1]: https://example.com "Reference title"', '[^1]: A footnote definition.',
    '│ A blockquote with a list:', '│ • quoted bullet', '│ • another bullet', '│   quoted code',
    '│ │ A nested blockquote', '│ │ │ A deeper nested quote', '│ that stays in the quote.',
    '<details>', '<summary>Expandable details</summary>', 'Hidden content with formatting, a list, and code.',
    '</details>', '<kbd>Ctrl</kbd> + C; superscript: x<sup>2</sup>',
  ]],
  ['flash-lite-markdown', [
    'Torture Test with inline code', '    ◦ Back to level 2 with a paragraph.',
    '      This is a second paragraph for the list item, keeping the indentation consistent.',
    '      And a lazy continuation line.', '7. List starting at 7', '1) 1) style list',
    '☑ Task', '    ☐ Nested task', '        ☑ Deep nested task', '│ 1. List item', '│ 2. Another item',
    '│       Code in blockquote', '│ │ Nested blockquote', '│ Lazy line here.',
    '  Indented code block with 4 spaces', '  Still indented.', 'backslash line break', '<br>',
    'Press <kbd>Ctrl</kbd>+C to copy.', 'E = mc<sup>2</sup>',
    '<details><summary>Click to expand</summary>', 'Hidden content', '</details>',
    'Link (https://example.com) and <https://example.com>', '[Reference][1]', '[alt] (https://example.com/a.png)',
    '[^1]', '[^1]: Footnote content.', '[1]: https://example.com',
  ]],
  ['haiku-markdown', [
    'Setext H1', '═════════', 'Setext H2', '─────────', 'ATX with closing hashes', 'Heading with inline code',
    '     Second paragraph inside the level 2 item.', '   lazy continuation line', '   continued lazily without indent',
    'Code spans: `x` and a | b and  padded .', '  four space indented', '  code block', 'line one', 'line two', 'line three',
    '<br> HTML break. <kbd>Ctrl</kbd>+<kbd>C</kbd>, E = mc<sup>2</sup>',
    '<details>', '<summary>Click to expand</summary>', 'Hidden markdown content.', '</details>',
    'Links: <https://example.com>, [text][1], [alt] (https://example.com/a.png), footnote[^1].',
    '[1]: https://example.com/ref "Ref title"', '[^1]: Footnote body.',
    '│ • item A', '│ • item B', '│   print("quoted")', '│ Outer', '│ │ Nested quote', '│ │ │ Deeper',
    '│ Start of quote', '│ lazy continuation line',
  ]],
  ['argon-lists', [
    "   ◦ If you use a standard terminal Markdown renderer (like Python's rich or Go's",
    '   ◦ Prompt-level fix: Have your CLI wrapper silently append a tiny system note to your',
    '   ◦ Parser-level fix: Add a quick regex pass in your wrapper to convert common LaTeX',
  ]],
  ['argon-codespans', [
    '1. State toggle for fenced code blocks (```):',
    '   ◦ Whenever a line starts with ```, flip the flag. While in_code_block is True, skip all',
    "     your markdown/inline-quote/LaTeX regexes so it doesn't accidentally parse *pointers*,",
    '     `backticks`, or $variables inside code, and just wrap each line in a single dim',
  ]],
  ['haiku-maths', [
    'The total is S = a + b + c + d + e + f which is then simplified.',
    '│ Fundamental theorem of calculus:', "│   ∫ₐᵇ F'(x) dx = F(b)-F(a)",
  ]],
  ['deepseek-maths', [
    'The identity e^(iθ) = cos θ + i sin θ holds for all real θ, hence |e^(iθ)|=1 for every', 'such θ.',
    '│ The Basel problem asks for', '│   Σₙ₌₁^∞ 1/n²=π²/6,', '│ equivalently ζ(2)=π²/6.',
  ]],
] as const)('%s has the exact probe rows at 90 columns', (name, expected) => {
  expect(render(fixture(name))).toEqual(expect.arrayContaining([...expected]));
});

test('code spans keep one-sided padding and all-space content, and drop one space per wrap', () => {
  expect(render([code('  padded  '), code(' x'), code('x '), code('    ')].join('\n')))
    .toEqual([' padded ', ' x', 'x ', '    ']);
  expect(render(code('x   y'), 4)).toEqual(['x', '  y']);
  expect(render(code(' ' + tick.repeat(3) + ' '))).toEqual([tick.repeat(3)]);
  expect(render(tick.repeat(2) + ' ' + tick + 'x' + tick + ' ' + tick.repeat(2))).toEqual([tick + 'x' + tick]);
});

test('setext uses the widest row of the previous source line in its container', () => {
  expect(render('one two three four\n=', 10)).toEqual(['one two', 'three four', '══════════']);
  expect(render('paragraph\n---\n\n---')).toEqual(['paragraph', '─────────', '', '─'.repeat(40)]);
  expect(render('Paragraph\n    ---')).toEqual(['Paragraph', '    ---']);
  expect(render('  title\n=')).toEqual(['  title', '═══════']);
  expect(render('- title\n  =\n> title\n> -')).toEqual(['• title', '  ═════', '│ title', '│ ─────']);
  expect(render('> quote\n---')).toEqual(['│ quote', '─'.repeat(40)]);
});

test('ATX strips only an unescaped final hash run after whitespace', () => {
  expect(render('## x ##')).toEqual(['x']);
  expect(render('## x\t## \t')).toEqual(['x']);
  expect(render('# x###')).toEqual(['x###']);
  expect(render('# x \\###')).toEqual(['x ###']);
  expect(render('# x ### y')).toEqual(['x ### y']);
});

test('ATX and bare URL suffix checks are linear on 200,000-character runs', () => {
  const url = 'https://example.invalid/' + '.'.repeat(200_000) + 'z';
  for (const { source, expected } of [
    { source: '## x' + ' '.repeat(200_000) + 'y', expected: ['x', 'y'] },
    { source: url, expected: [url] },
  ]) {
    const start = performance.now();
    const rows = render(source);
    const elapsed = performance.now() - start;
    expect(rows).toEqual(expected);
    expect(elapsed).toBeLessThan(200);
  }
});

test('kept code-span padding wraps at the adjacent prose and drops just one space', () => {
  const source = code('abc ') + 'def';
  const rows = render(source, 4);
  expect(rows).toEqual(['abc', 'def']);
  expect(rows.every(row => displayWidth(row) <= 4)).toBe(true);
  expect(render(source, 7)).toEqual(['abc def']);
  expect(render(code('abc  ') + 'de', 4)).toEqual(['abc', ' de']);
  expect(render('abc' + code(' def'), 4)).toEqual(['abc', 'def']);
});

test('hard breaks require a real source newline, including in lists and quotes', () => {
  expect(render('a\\\nb\\\\\nc\\\\\\\nd')).toEqual(['a', 'b\\', 'c\\', 'd']);
  expect(render('> a\\\r\n> b\\')).toEqual(['│ a', '│ b\\']);
  expect(render('- a\\\n  b\\')).toEqual(['• a', '  b\\']);
  const stream = new StreamRenderer({ ...options, width: () => 90 });
  expect(stream.push('> a\\\r')).toEqual([]);
  expect(stream.textEnd()).toEqual(['│ a']);
  expect(stream.push('> b\\')).toEqual([]);
  expect(stream.textEnd()).toEqual(['│ b\\']);
});

test('a blank dedent continues the deepest remaining list paragraph', () => {
  expect(render('- parent\n  - child\n\n  returns\nMore\n  - sibling\n\nOutside')).toEqual([
    '• parent', '  ◦ child', '', '  returns', '  More', '  ◦ sibling', '', 'Outside',
  ]);
});

test('a child quote uses its list item’s hanging indent and leaves nested siblings nested', () => {
  expectAtEverySplit('- parent\n  - first\n    > quoted\n  - second', ['• parent', '  ◦ first', '    │ quoted', '  ◦ second']);
  expectAtEverySplit('- parent\n  - first\n    > quoted words\n  - second',
    ['• parent', '  ◦ first', '    │ quoted', '    │ words', '  ◦ second'], { ...options, width: 14 });
  expectAtEverySplit('- parent\n  - first\n    > child quote\n  > parent quote\n  - second\n> root quote\n- outside',
    ['• parent', '  ◦ first', '    │ child quote', '  │ parent quote', '  ◦ second', '│ root quote', '• outside']);
});

test('table candidates and confirmed tables preserve their list item', () => {
  expectAtEverySplit('- parent\n  - first\n    | candidate\n  - second',
    ['• parent', '  ◦ first', '    | candidate', '  ◦ second']);
  expectAtEverySplit('- parent\n  - first\n  | candidate\n  - second',
    ['• parent', '  ◦ first', '  | candidate', '  ◦ second']);
  expectAtEverySplit('- parent\n  - first\n    | A |\n    | --- |\n    | B |\n  - second',
    ['• parent', '  ◦ first', '┌───┐', '│ A │', '├───┤', '│ B │', '└───┘', '  ◦ second']);
  expectAtEverySplit('- item\n  | candidate\n<think>hidden</think>\nOutside',
    ['• item', '  | candidate', '· thinking hidden (use --reasoning to show it)', 'Outside']);
  expectAtEverySplit('| candidate\n<think>hidden</think>\n    > *quoted*',
    ['| candidate', '· thinking hidden (use --reasoning to show it)', '│ quoted']);
});

test('200 list levels and 40,000 lazy lines stream with no paragraph-owner lookups', () => {
  const nested = Array.from({ length: 200 }, (_, depth) => '  '.repeat(depth) + '- item\n').join('');
  const lazy = 'x\n'.repeat(40_000);
  const stream = new StreamRenderer({ ...options, width: () => options.width });
  const ownerLookup = vi.spyOn(MarkdownParser.prototype as unknown as { listAt(indent: number): unknown }, 'listAt');
  const rows: string[] = [];
  try {
    const start = performance.now();
    for (const char of nested) rows.push(...stream.push(char));
    ownerLookup.mockClear();
    for (const char of lazy) rows.push(...stream.push(char));
    rows.push(...stream.end());
    expect(performance.now() - start).toBeLessThan(10_000);
    expect(ownerLookup).not.toHaveBeenCalled();
  } finally {
    ownerLookup.mockRestore();
  }
  const continued = ' '.repeat(options.width - 2) + 'x';
  expect(rows.slice(-40_000)).toEqual(Array<string>(40_000).fill(continued));
  expect(rows).toEqual(render(nested + lazy));
}, 10_000);

test('indented code keeps internal blanks and consumes no inline or block syntax', () => {
  const text = '- item\n\n      *literal*\n\n      <think>literal</think>\n      \\[\n      <br>\n\n  paragraph';
  const style = basicTestStyle();
  const rows = renderMarkdown(text, { ...options, style });
  expect(rows.map(row => row.replace(/\x1b\[[0-9;]*m/g, ''))).toEqual([
    '• item', '', '    *literal*', '    ', '    <think>literal</think>', '    \\[', '    <br>', '', '  paragraph',
  ]);
  expect(rows.slice(2, 7)).toEqual(['    *literal*', '    ', '    <think>literal</think>', '    \\[', '    <br>'].map(style.code));
  expect(render('question\n    *continuation*')).toEqual(['question', '    continuation']);
  expect(render('\t*literal*')).toEqual(['  *literal*']);
  expect(render(['# heading', '    *four*', fence, 'code', fence, '    <br>', '---', '    $$x$$'].join('\n')))
    .toEqual(['heading', '  *four*', '  code', '  <br>', '─'.repeat(40), '  $$x$$']);
  expect(render('| A |\n| --- |\n| B |\n    $$x$$').at(-1)).toBe('  $$x$$');
});

test('quote ownership handles display maths, depth, blank lines and final redaction', () => {
  expect(render('> Prelude\n> \\[\n> x^2\n> \\]\n> ending')).toEqual(['│ Prelude', '│   x²', '│ ending']);
  expect(render('> quote\n\n> next')).toEqual(['│ quote', '', '│ next']);
  expect(render('>>>> text', 12)).toEqual(['│ >>> text']);
  expect(render('>>>> text', 11)).toEqual(['>>>> text']);
  expect(render('>>>>>>>>>> x')).toEqual(['│ '.repeat(8) + '>> x']);
  const redact = (text: string) => text.replace('│ │ secret', '[redacted]');
  expect(renderMarkdown('>> secret', { ...options, redact })).toEqual(['[redacted]']);
});

test('indented code after a blank belongs to the parent of an open quote', () => {
  const style = basicTestStyle();
  const source = '    > *literal*';
  const codeRows = renderMarkdown(source, { ...options, style });
  expect(codeRows).toEqual([style.code('  > *literal*')]);
  expect(renderMarkdown('> quoted\n\n' + source, { ...options, style }))
    .toEqual([style.rule('│ ') + 'quoted', '', ...codeRows]);
});

test('a marker-only blank quote line also allows indented code in its parent', () => {
  const style = basicTestStyle();
  expectAtEverySplit('> quoted\n>\n    > *literal*',
    [style.rule('│ ') + 'quoted', style.rule('│'), style.code('  > *literal*')], { ...options, style });
  expectAtEverySplit('- item\n  > quoted\n  >\n      > *literal*\n- next',
    ['• item', '  │ quoted', '  │', '    > *literal*', '• next']);
});

test('thinking is root-owned in both modes and flushes prior quotes and maths first', () => {
  const source = '> <think>literal</think>\n> Formula $$x^2 +\n<think>secret\n> </think>quoted\n    </think>indented\n</think>visible';
  const visible = ['│ <think>literal</think>', '│ Formula $$x^2 +'];
  expect(render(source)).toEqual([...visible, '· thinking hidden (use --reasoning to show it)', 'visible']);
  expect(renderMarkdown(source, { ...options, reasoning: true })).toEqual([
    ...visible, '  secret', '  > </think>quoted', '  </think>indented', 'visible',
  ]);
  const stream = new StreamRenderer({ ...options, width: () => 90 });
  expect(stream.push('    <think>')).toEqual([]);
  expect(stream.push('literal</think>\n')).toEqual(['  <think>literal</think>']);
  expect(stream.push('   <think>')).toEqual(['· thinking hidden (use --reasoning to show it)']);
});

test.each([
  ['Before $$x^2 +\ny^2$$ after', ['Before x² + y² after']],
  ['Before \\(x^2 +\ny^2\\) after', ['Before x² + y² after']],
  ['Before \\(\\text{when \\(x^2\\)\nholds}\\) after', ['Before when x² holds after']],
  ['> Before $$x^2 +\ny^2$$ after', ['│ Before x² + y² after']],
  ['- Before $$x^2 +\n  y^2$$ after', ['• Before x² + y² after']],
  ['- Before $$x^2 +\ny^2$$ after', ['• Before $$x^2 +', '  y^2$$ after']],
  ['$$a$$$$x^2 +\ny^2$$ done', ['ax² + y² done']],
  ['Odd \\$$x^2 +\ny^2$$ after', ['Odd $$x^2 +', 'y^2$$ after']],
  ['Even \\\\$$x^2 +\ny^2$$ after', ['Even \\x² + y² after']],
  ['Rejected $$ x^2 +\ny^2$$ after', ['Rejected $$ x^2 +', 'y^2$$ after']],
  ['PID is $$bash', ['PID is $$bash']],
  ['PID is $$bash\nNext $$x^2$$ works', ['PID is $$bash', 'Next x² works']],
  ['Before $$x^2 +  \ny^2$$ after', ['Before $$x^2 +', 'y^2$$ after']],
  ['Before $$x^2 +\ny^2$$ after\\\nNext', ['Before $$x^2 +', 'y^2$$ after', 'Next']],
  ['Before $$x^2 +\n# heading\nEnd', ['Before $$x^2 +', '', 'heading', 'End']],
  ['100. Formula $$x^2 +\n     # Heading y^2$$', ['100. Formula $$x^2 +', '', 'Heading y^2$$']],
  ['Before $$x^2 +\n\nNext', ['Before $$x^2 +', '', 'Next']],
  ['Before $$x^2 +\n| table?', ['Before $$x^2 +', '| table?']],
  ['Before $$x^2 +\n\\[\nx^2\n\\]', ['Before $$x^2 +', '  x²']],
  ['Before $$x^2 +\n\\]', ['Before $$x^2 +', ']']],
  ['- Before $$x^2 +\n  - y^2$$ after', ['• Before $$x^2 +', '  ◦ y^2$$ after']],
  ['> Before $$x^2 +\n- y^2$$ after', ['│ Before $$x^2 +', '• y^2$$ after']],
] as const)('inline hold handles %j at every delta split', (source, expected) => {
  expect(render(source)).toEqual([...expected]);
  for (let split = 0; split <= source.length; split++) {
    const stream = new StreamRenderer({ ...options, width: () => 90 });
    expect([...stream.push(source.slice(0, split)), ...stream.push(source.slice(split)), ...stream.end()]).toEqual([...expected]);
  }
});

test('inline hold releases at five lines and at 2,000 characters', () => {
  expect(render('Before $$x +\na +\nb +\nc +\nd$$')).toEqual(['Before x + a + b + c + d']);
  expect(render('Before $$x +\na +\nb +\nc +\nd +\ne$$')).toEqual(['Before $$x +', 'a +', 'b +', 'c +', 'd +', 'e$$']);
  const start = 'Before $$x +';
  const fits = 'a'.repeat(2000 - start.length - 3) + '$$';
  const exceeds = 'a' + fits;
  expect(render(start + '\n' + fits, 2100)).toEqual(['Before x + ' + fits.slice(0, -2)]);
  expect(render(start + '\n' + exceeds, 2100)).toEqual([start, exceeds]);
});

test('a tool note can interrupt one text part without releasing the inline hold', () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', chunk => { out += chunk; });
  stderr.on('data', chunk => { err += chunk; });
  const chat = new ChatRenderer({ stdin: new PassThrough(), stdout, stderr }, text => text, false, true, 'basic');
  chat.beginAnswer('fixture-model', false);
  chat.event({ type: 'text', delta: '> Formula $$x^2 +\n' });
  expect(out).toBe('');
  chat.event({ type: 'tool', name: 'read_file', input: { path: 'fixture.txt' } });
  expect(err).toBe('· read_file fixture.txt\n');
  expect(out).not.toContain('Formula');
  chat.event({ type: 'text', delta: '> y^2$$ after\n' });
  chat.endAnswer();
  expect(out.split('\n').slice(1)).toEqual(['│ Formula x² + y² after', '']);
});

test('a real text-end releases the inline hold and adds no spinner status', () => {
  const stream = new StreamRenderer({ ...options, width: () => 90 });
  expect(stream.push('> Formula $$x^2 +\n')).toEqual([]);
  expect(stream.holding).toBeUndefined();
  expect(stream.boundary()).toEqual([]);
  expect(stream.textEnd()).toEqual(['│ Formula $$x^2 +']);
  expect(stream.push('> y^2$$ after\n')).toEqual(['│ y^2$$ after']);
  expect(stream.end()).toEqual([]);
});
