
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { Http } from '../src/api/http.js';
import { SessionStore } from '../src/auth/cookies.js';
import { ChatRenderer } from '../src/chat/render.js';
import { inline, MarkdownParser, renderMarkdown } from '../src/render/markdown.js';
import { StreamRenderer } from '../src/render/stream.js';
import { basicTestStyle } from './render-style.js';
import { displayWidth, plainStyle, span } from '../src/render/width.js';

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
  ['fence from push', fence + '\nfake-token\n' + fence, '  fake-token'],
  ['fence from textEnd', fence + '\nfake-token', '  fake-token'],
  ['table padding and border', '| Name | Notes |\n|---|---|\n| fake-token | value |', 'fake-token │'],
  ['list quote bar', '- parent\n  - first\n    > quoted', '    │ quoted'],
])('redacts a secret assembled by %s', (_name, source, secret) => {
  const http = new Http(new SessionStore('unused'), new AbortController().signal);
  http.hide(secret);
  const settings = { ...options, redact: http.redact.bind(http) };
  const parser = new MarkdownParser({ ...settings, width: () => settings.width });
  const rows = [...parser.push(source), ...parser.textEnd(), ...parser.end()];
  expect(rows.map(row => row.map(piece => piece.text).join('')).join('\n')).toContain('[redacted]');
});

test('a secret-free document keeps its painted output at every split with a redactor', () => {
  const source = '# Fixture\n\n- parent\n  > quote\n\n| A | B |\n|---|---|\n| x | y |\n\n' +
    fence + '\nvisible code\n' + fence;
  const http = new Http(new SessionStore('unused'), new AbortController().signal);
  http.hide('fake-token');
  const settings = { ...options, style: basicTestStyle() };
  // Painted output from 2affab2, including the ANSI sequences and layout spaces.
  const expected = [
    '\x1b[1mFixture\x1b[22m',
    '',
    '• parent',
    '  \x1b[2m│ \x1b[22mquote',
    '',
    '┌───┬───┐',
    '│ \x1b[1mA\x1b[22m │ \x1b[1mB\x1b[22m │',
    '├───┼───┤',
    '│ x │ y │',
    '└───┴───┘',
    '',
    '\x1b[33m  visible code\x1b[39m',
  ];
  expect(renderMarkdown(source, settings)).toEqual(expected);
  expectAtEverySplit(source, expected, { ...settings, redact: http.redact.bind(http) });
});

test('redacts a completed hint emitted only when the Markdown parser ends', () => {
  const http = new Http(new SessionStore('unused'), new AbortController().signal);
  http.hide('· the model');
  const parser = new MarkdownParser({ ...options, width: () => options.width, redact: http.redact.bind(http) });
  parser.push('<think>hidden');
  expect(parser.end().flat().map(piece => piece.text).join('')).toContain('[redacted]');
});

test.each([
  ['luna-markdown', [
    'Setext heading', '══════════════', 'Another setext heading', '──────────────────────',
    'ATX heading with closing hashes', 'Heading with inline code',
    'A paragraph with a hard break', 'and another hard break', 'plus an HTML break', 'right here.',
    'Code spans: `x`, a|b, and  padded .',
    '7. seventh', '8. eighth', '   1) first nested', '   2) second nested', '      ▪ third level',
    '1) Parent with a second paragraph.', '   This is that second paragraph.',
    '   Lazy continuation from the paragraph above', '   ☑ Nested task', '   ☐ Another task',
    '     1. ☑ Deeper task', '     2. ☐ Still deeper', '        ☐ Third level task',
    '• Bullet with a lazy continuation', '  that keeps flowing.', '• Another bullet',
    '  This is an indented code block.', '  It keeps its indentation.',
    'Autolink: https://example.com', 'Reference link: [text][1]', 'Image: [alt] (https://example.com/a.png)',
    'Footnote reference[^1]', '[1]: https://example.com "Reference title"', '[^1]: A footnote definition.',
    '│ A blockquote with a list:', '│ • quoted bullet', '│ • another bullet', '│   quoted code',
    '│ │ A nested blockquote', '│ │ │ A deeper nested quote', '│ that stays in the quote.',
    '▸ Expandable details', 'Hidden content with formatting, a list, and code.', 'Ctrl + C; superscript: x²',
  ]],
  ['flash-lite-markdown', [
    'Torture Test with inline code', '    ◦ Back to level 2 with a paragraph.',
    '      This is a second paragraph for the list item, keeping the indentation consistent.',
    '      And a lazy continuation line.', '7. List starting at 7', '1) 1) style list',
    '☑ Task', '    ☐ Nested task', '        ☑ Deep nested task', '│ 1. List item', '│ 2. Another item',
    '│       Code in blockquote', '│ │ Nested blockquote', '│ Lazy line here.',
    '  Indented code block with 4 spaces', '  Still indented.', 'backslash line break',
    'Press Ctrl+C to copy.', 'E = mc²',
    '▸ Click to expand', 'Hidden content',
    'Link (https://example.com) and https://example.com', '[Reference][1]', '[alt] (https://example.com/a.png)',
    '[^1]', '[^1]: Footnote content.', '[1]: https://example.com',
  ]],
  ['haiku-markdown', [
    'Setext H1', '═════════', 'Setext H2', '─────────', 'ATX with closing hashes', 'Heading with inline code',
    '     Second paragraph inside the level 2 item.', '   lazy continuation line', '   continued lazily without indent',
    'Code spans: `x` and a | b and  padded .', '  four space indented', '  code block', 'line one', 'line two', 'line three',
    'HTML break. Ctrl+C, E = mc²',
    '▸ Click to expand', 'Hidden markdown content.',
    'Links: https://example.com, [text][1], [alt] (https://example.com/a.png), footnote[^1].',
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
  const rows = render(fixture(name));
  expect(rows).toEqual(expect.arrayContaining([...expected]));
  if (name === 'flash-lite-markdown') {
    const at = rows.indexOf('backslash line break');
    expect(rows.slice(at, at + 3)).toEqual(['backslash line break', '', 'Press Ctrl+C to copy.']);
  }
});

test.each([
  ['https://github.com/u/r/blob/main/__init__.py', 'https://github.com/u/r/blob/main/__init__.py'],
  ['https://x.test/a*b*c and https://example.com/_foo_/bar', 'https://x.test/a*b*c and https://example.com/_foo_/bar'],
  ['**https://example.com**', 'https://example.com'],
  ['See “**https://example.com**” for details.', 'See “https://example.com” for details.'],
  ['See "**https://example.com**" for details.', 'See "https://example.com" for details.'],
  ['*see https://example.com/a_b*', 'see https://example.com/a_b'],
  ['https://example.com/?a=1&amp;b=2', 'https://example.com/?a=1&amp;b=2'],
  ['https://x.test/?a=1&amp; next', 'https://x.test/?a=1&amp; next'],
  ['https://x.test/foo_ bar', 'https://x.test/foo_ bar'],
  ['https://x.test/a.* next', 'https://x.test/a.* next'],
  ['https://example.com/my\\_file', 'https://example.com/my_file'],
  ['https://x.test/a$x$b', 'https://x.test/axb'],
  ['https://x.test/[x](123)', 'https://x.test/x (123)'],
  ['Autolink: <https://example.com> and <mailto:a@example.com>', 'Autolink: https://example.com and mailto:a@example.com'],
  ['<HTTP://x.test/_x_?a=1&amp;b=2>', 'HTTP://x.test/_x_?a=1&amp;b=2'],
  ['<ftp://x> <a@example.com> <https://x.test/a b>', '<ftp://x> <a@example.com> <https://x.test/a b>'],
  ['<https://x.test/' + code('x') + '>', '<https://x.test/x>'],
  ['<https://x.test/$x$[x]_q_\\b>', 'https://x.test/$x$[x]_q_\\b'],
  ['Tom &amp; Jerry &lt;3 &mdash; 5 &times; 3 &copy; &#169; &#x1F408; A&nbsp;B', 'Tom & Jerry <3 — 5 × 3 © © 🐈 A B'],
  ['&amp; &lt; &gt; &quot; &apos; &nbsp;x &copy; &reg; &trade; &mdash; &ndash; &hellip;', '& < > " \'  x © ® ™ — – …'],
  ['&rarr; &larr; &times; &divide; &plusmn; &le; &ge; &ne; &deg;', '→ ← × ÷ ± ≤ ≥ ≠ °'],
  ['x&#0000160;y &#X0000A9; &#x10FFFF;', 'x y © \u{10ffff}'],
  ['&#0; &#27; &#x9b; &#xD800; &#x110000; &#12345678;', '&#0; &#27; &#x9b; &#xD800; &#x110000; &#12345678;'],
  ['&#31; &#127; &#159; &#8232; &#x2029; &#x0000020;', '&#31; &#127; &#159; &#8232; &#x2029; &#x0000020;'],
  ['&lt;br&gt; &amp;lt; &#42;x&#42; &#36;z&#36;', '<br> &lt; *x* $z$'],
  ['&bogus; &AMP; &amp', '&bogus; &AMP; &amp'],
  [code('&amp;'), '&amp;'],
  ['[a &amp; b](https://example.com/?x=1&amp;y=2)', 'a & b (https://example.com/?x=1&amp;y=2)'],
  ['[1]: https://example.com "Reference title"', '[1]: https://example.com "Reference title"'],
  ['[^1]: A footnote *definition*.', '[^1]: A footnote definition.'],
  ['[id]: <https://example.com>', '[id]: https://example.com'],
  ['- [id]: <https://example.com>', '• [id]: https://example.com'],
  ['> [id]: <https://example.com>', '│ [id]: https://example.com'],
  ['[text][1] [text][] [^1]', '[text][1] [text][] [^1]'],
] as const)('renders inline URLs, entities and definitions at every split (%s)', (source, expected) => {
  expectAtEverySplit(source, [expected]);
});

test('inline scanner styles URLs without treating their contents as delimiters', () => {
  expect(inline('**https://example.com**').filter(piece => piece.text)).toEqual([span('https://example.com', 'bold', 'link')]);
  for (const url of ['https://github.com/u/r/blob/main/__init__.py', 'https://x.test/foo_', 'https://x.test/a.*']) {
    expect(inline(url + ' next').filter(piece => piece.styles?.includes('link'))).toEqual([span(url, 'link')]);
  }
  expect(inline('https://x.test/?a=1&amp; next').filter(piece => piece.styles?.includes('link')))
    .toEqual([span('https://x.test/?a=1&amp', 'link')]);
  expect(inline('<mailto:a@example.com>')).toEqual([span('mailto:a@example.com', 'link')]);
  expect(inline(code('&amp;'))).toEqual([span('&amp;', 'code')]);
  expect(inline('&#42;x&#42;')).toEqual([span('*x*')]);
  const paint = { ...plainStyle, dim: (text: string) => '{dim:' + text + '}', link: (text: string) => '{url:' + text + '}' };
  const style = { ...options, style: paint };
  const url = 'https://example.com';
  expectAtEverySplit('[1]: ' + url, ['{dim:[1]:} {url:' + url + '}'], style);
  expectAtEverySplit('# [1]: ' + url, ['[1]: {url:' + url + '}'], style);
  expectAtEverySplit('| [1]: ' + url + ' |\n|---|', ['┌' + '─'.repeat(26) + '┐',
    '│ [1]: {url:' + url + '} │', '├' + '─'.repeat(26) + '┤', '└' + '─'.repeat(26) + '┘'], style);
  expectAtEverySplit('private&#32;token', ['[redacted]'],
    { ...options, redact: text => text.replaceAll('private token', '[redacted]') });
});

test.each([
  ['b', 'bold'], ['strong', 'bold'], ['i', 'italic'], ['em', 'italic'], ['code', 'code'], ['kbd', 'code'],
  ['samp', 'code'], ['tt', 'code'], ['s', 'strikethrough'], ['del', 'strikethrough'], ['strike', 'strikethrough'],
  ['u', undefined], ['ins', undefined], ['mark', undefined], ['small', undefined], ['big', undefined],
  ['span', undefined], ['font', undefined], ['p', undefined], ['div', undefined], ['center', undefined], ['a', undefined],
] as const)('pairs %s tags case-insensitively with opaque attributes', (source, style) => {
  const mixed = source[0]!.toUpperCase() + source.slice(1);
  const text = '<' + source.toUpperCase() + ' title="*opaque* &amp;">x</' + mixed + ' >';
  expectAtEverySplit(text, ['x']);
  expect(inline(text)).toEqual([style ? span('x', style) : span('x')]);
});

test.each([
  ['<b>a <i>b</i> c</b>', ['a b c']],
  ['<b>a <i>b</b> c</i>', ['a <i>b c</i>']],
  ['text</b>', ['text</b>']],
  ['<blink>x</blink> <img src="a.png">', ['<blink>x</blink> <img src="a.png">']],
  ['<img alt="*a* &amp;">', ['<img alt="a &">']],
  ['<b/>x and <b />x', ['<b/>x and <b />x']],
  ['\\<b>x\\</b>', ['<b>x</b>']],
  [code('<b>x</b>'), ['<b>x</b>']],
  ['<b>bold', ['<b>bold']],
  ['<b title="*x*">y', ['<b title="*x*">y']],
  ['<b>one\ntwo</b>', ['<b>one', 'two</b>']],
  ['**<i>x</i>**', ['x']],
  ['<b>[x](https://example.com)</b>', ['x (https://example.com)']],
  ['[<b>x</b>](https://example.com)', ['x (https://example.com)']],
  ['**[<b>x</b>](123)**', ['x (123)']],
  ['<b>[**x**](123)</b>', ['x (123)']],
  ['[<span title="]">x</span>](https://example.com)', ['x (https://example.com)']],
  ['<span title="a_b_c">x</span> _y_', ['x y']],
  ['[<b>x](123)</b>', ['<b>x (123)</b>']],
  ['# <kbd>Ctrl</kbd> &amp; <i>C</i>', ['Ctrl & C']],
  ['| X | Y |\n|---|---|\n| <b>x</b> | a<sup>2</sup> |',
    ['┌───┬────┐', '│ X │ Y  │', '├───┼────┤', '│ x │ a² │', '└───┴────┘']],
  ['| X |\n|---|\n| x<!-- c\\|d -->y |', ['┌────┐', '│ X  │', '├────┤', '│ xy │', '└────┘']],
  ['*a <b>b* c</b>', ['a b c']],
  ['<b>a *b</b> c*', ['a b c']],
  ['**a <b>b** c</b>', ['a b c']],
  ['x<SUP class="v">2</Sup>, H<SUB class="v">2</Sub>O, 10<sup>-3</sup>, a<sup>n+1</sup>', ['x², H₂O, 10⁻³, aⁿ⁺¹']],
  ['E<sup>q</sup>, y<sup>q r</sup>', ['E^q, y^(q r)']],
  ['x<sup>a<sub>b</sub></sup>', ['xᵃᵇ']],
  ['<sup>[x](123)</sup> and <sup><a href="123">x</a></sup>', ['x (123) and x (123)']],
  ['<sup></sup>x', ['x']],
  ['<a href="https://example.com">site</a>', ['site (https://example.com)']],
  ["<a href='https://example.com'>https://example.com</a>", ['https://example.com']],
  ['<a>plain</a>', ['plain']],
  ['<a title="href=x" HrEf="  y  " href=z>link</a>', ['link (y)']],
  ['<a href href=y>text</a> <a href=z></a>', ['text z']],
  ['<a href="x"><b>x</b></a>', ['x']],
  ['<a href="https://x.test/_y_?a=1&amp;b=2">go</a>', ['go (https://x.test/_y_?a=1&amp;b=2)']],
  ['[x](https://x.test/<b title="(">&amp;</b>)', ['x (https://x.test/<b title="(">&amp;</b>)']],
  ['Title\n<a name="top"></a>\n=', ['Title', '═════']],
  ['Title\n<a name="top">&nbsp;</a>\n=', ['Title', '═════']],
  ['- <a name="top"></a>', ['• ']],
] as const)('renders paired tags and their literal exceptions at every split (%s)', (source, expected) => {
  expectAtEverySplit(source, [...expected]);
});

test.each([
  ['one\n\\\ntwo', ['one', '', 'two']],
  ['> one\n> \\\n> two', ['│ one', '│', '│ two']],
  ['Title\n\\\n===', ['Title', '', '']],
  ['one\n\\(\\)\ntwo', ['one', '', 'two']],
  ['one\n[]()\ntwo', ['one', '', 'two']],
  ['# H\n\\\n    *.', ['H', '', '    *.']],
  ['one\n&nbsp;\ntwo', ['one', '', 'two']],
  ['one\n<a name="top"></a>\ntwo', ['one', 'two']],
  ['para\n<a name="top"></a>\n===', ['para', '════']],
  ['para\n<a name="top">\\(\\)</a>\n===', ['para', '════']],
] as const)('preserves empty paragraph rows unless the angle scan found a token (%s)', (source, expected) => {
  expectAtEverySplit(source, [...expected]);
});

test.each([
  ['# x\\(\\)y', [span('x', 'heading'), span('y', 'heading')], ['{heading:x}{heading:y}']],
  ['x\\(\\)y', [span('x'), span('y')], ['xy']],
  ['# a \\(\\) b', [span('a ', 'heading'), span(' b', 'heading')], ['{heading:a }{heading: b}']],
] as const)('keeps the span boundary across empty inline maths (%s)', (source, expected, painted) => {
  const parser = new MarkdownParser({ ...options, width: () => options.width });
  expect([...parser.push(source), ...parser.end()]).toEqual([expected]);
  const heading = (text: string) => '{heading:' + text + '}';
  expectAtEverySplit(source, [...painted], { ...options, style: { ...plainStyle, heading } });
});

const linkStyle = {
  ...plainStyle,
  link: (text: string) => '{link:' + text + '}',
  bold: (text: string) => '{bold:' + text + '}',
};

test.each([
  ['<a href=x> </a>', ['{link:x}']],
  ['<a href=x> <br> </a>', ['{link:x}']],
  ['<a href="https://x.test/a">https://x.test/a <br></a>', ['{link:https://x.test/a}']],
  ['<a href="https://x.test/a"> https://x.test/a </a>', ['{link:https://x.test/a}']],
  ['<sup>q <br> r</sup>', ['^(qr)']],
  ['x<sup> 2 </sup>', ['x²']],
  ['<a href="https://example.com">site</a>', ['site ({link:https://example.com})']],
  ['y<sup>q r</sup>', ['y^(q r)']],
  ['<a href=x> <br><b> x </b><br> </a>', ['{bold:{link:x}}']],
  ['<a href=x> <a href=x> x </a> </a>', ['{link:x}']],
  ['<a href=xy>x <br> y</a>', ['x', 'y ({link:xy})']],
  ['y<sup><a href=2> <br> </a></sup>', ['y{link:2}']],
  ['<sub>q <br><br> r</sub>', ['_(qr)']],
] as const)('handles whitespace and forced breaks for anchors and scripts (%s)', (source, expected) => {
  expectAtEverySplit(source, [...expected], { ...options, style: linkStyle });
});

test.each([
  ['[https://x.test/a](https://x.test/a)', ['{link:https://x.test/a}']],
  ['[*a*](*a*)', ['{link:*a*}']],
  ['[https://x.test/?a=1&amp;b=2](https://x.test/?a=1&amp;b=2)', ['{link:https://x.test/?a=1&amp;b=2}']],
  ['[&amp;](&amp;)', ['& ({link:&amp;})']],
  ['[<b>x</b>](<b>x</b>)', ['{bold:x} ({link:<b>x</b>})']],
] as const)('checks the visible label of a Markdown link with identical source and destination (%s)', (source, expected) => {
  expectAtEverySplit(source, [...expected], { ...options, style: linkStyle });
});

test('styles code inside tag-shaped text without treating it as a tag', () => {
  const style = { ...plainStyle, code: (text: string) => '{code:' + text + '}' };
  expectAtEverySplit('<b title="' + code('code') + '">x</b>', ['<b title="{code:code}">x</b>'], { ...options, style });
});

test('HTML and Markdown styles combine by opening order and scripts use their surrounding styles', () => {
  expect(inline('*a <b>b* c</b>')).toEqual([
    span('a ', 'italic'), span('b', 'italic', 'bold'), span(' c', 'bold'),
  ]);
  expect(inline('<b>a *b</b> c*')).toEqual([
    span('a ', 'bold'), span('b', 'bold', 'italic'), span(' c', 'italic'),
  ]);
  expect(inline('**a <b>b** c</b>')).toEqual([span('a ', 'bold'), span('b', 'bold'), span(' c', 'bold')]);
  expect(inline('**a **b** c**')).toEqual([span('a ', 'bold'), span('b', 'bold', 'bold'), span(' c', 'bold')]);
  expect(inline('<b>a<strong>b</strong>c</b>')).toEqual([span('a', 'bold'), span('b', 'bold'), span('c', 'bold')]);
  expect(inline('<b>a <i>b</b> c</i>')).toEqual([span('a <i>b', 'bold'), span(' c</i>')]);
  expect(inline('<img alt="*a* &amp;">')).toEqual([span('<img alt="'), span('a', 'italic'), span(' &">')]);
  expect(inline('<span title="a_b_c">x</span> _y_')).toEqual([span('x '), span('y', 'italic')]);
  expect(inline('<b>x<sup><i>2</i></sup></b>')).toEqual([span('x', 'bold'), span('²', 'bold')]);
  expect(inline('<sup><a href="123">x</a></sup>')).toEqual([span('x'), span(' ('), span('123', 'link'), span(')')]);
  expect(inline('<a href="x"><b>x</b></a>')).toEqual([span('x', 'bold', 'link')]);
  for (const source of ['**[<b>x</b>](123)**', '<b>[**x**](123)</b>', '<b>[<strong>x</strong>](123)</b>']) {
    expect(inline(source)).toEqual([span('x', 'bold'), span(' (', 'bold'), span('123', 'bold', 'link'), span(')', 'bold')]);
  }
});

test.each([
  ['a<br/>b<BR />c<br clear="all">d', ['a', 'b', 'c', 'd']],
  ['a <br> b', ['a', 'b']],
  ['- one<br>two', ['• one', '  two']],
  ['> one<br>two', ['│ one', '│ two']],
  ['# one<br>two', ['one', 'two']],
  ['<br>x', ['x']],
  ['<br><br>x', ['x']],
  ['x<br>', ['x']],
  ['[a<br>](https://example.com)', ['a', '(https://example.com)']],
  ['a<br><br>b', ['a', '', 'b']],
  ['- a<br><br>b', ['• a', '', '  b']],
  ['> a<br><br>b', ['│ a', '│', '│ b']],
  ['<b>a<br>b</b>', ['a', 'b']],
  ['<sup>a<br>b</sup>', ['ᵃᵇ']],
  ['<sup>[x<br>](123)</sup>', ['x', '(123)']],
  ['one\n<br>\ntwo', ['one', '', 'two']],
  ['one\n\n<br><br />\n\ntwo', ['one', '', 'two']],
] as const)('renders forced breaks at every split (%s)', (source, expected) => {
  expectAtEverySplit(source, [...expected]);
});

test('breaks carry inline styles and redact each segment before wrapping', () => {
  const bold = { ...plainStyle, bold: (text: string) => '{b:' + text + '}' };
  expectAtEverySplit('<b>a<br>b</b>', ['{b:a}', '{b:b}'], { ...options, style: bold });
  const redact = (text: string) => text.replaceAll('private token', '[redacted]').replaceAll('redact me', '[redacted]');
  expectAtEverySplit('private<br>token<br>redact me', ['private', 'token', '[redacted]'], { ...options, redact });
});

test('table breaks measure segments and top-align values with multiline labels', () => {
  expectAtEverySplit('| Name | Notes |\n|---|---|\n| One<br>Two | first<br>second line |', [
    '┌──────┬─────────────┐', '│ Name │ Notes       │', '├──────┼─────────────┤',
    '│ One  │ first       │', '│ Two  │ second line │', '└──────┴─────────────┘',
  ]);
  const record = '| Item | Steps<br>(in order) |\n|---|---|\n| Build | a<br>b<br>c<br>d<br>e<br>f<br>g |';
  expectAtEverySplit(record, ['Build', '  Steps      a', '  (in order) b', '             c',
    '             d', '             e', '             f', '             g'], { ...options, width: 40 });
  expectAtEverySplit(record, ['Build', '  Steps', '  (in order)', ...[...'abcdefg'].map(char => '    ' + char)],
    { ...options, width: 16 });
  expectAtEverySplit('| A | 1<br>2<br>3<br>4<br>5<br>6<br>7 |\n|---|---|\n| x | <br>a<br><br>b<br> |', [
    '┌───┬───┐', '│ A │ 1 │', ...[...'234567'].map(char => '│   │ ' + char + ' │'),
    '├───┼───┤', '│ x │ a │', '│   │   │', '│   │ b │', '└───┴───┘',
  ]);
  expectAtEverySplit('| A | X<br>Y |\n|---|---|\n| One<br>Two | a<br><br>b<br>c<br>d<br>e<br>f |', [
    'One', 'Two', '  X a', '  Y ', '    b', '    c', '    d', '    e', '    f',
  ], { ...options, width: 40 });
});

test('renders a table record title with 130,000 forced breaks without overflowing the stack', () => {
  const source = '| A | B |\n|---|---|\n| ' + 'a<br>'.repeat(130_000) + 'a | x |';
  // The short table fixtures check every split. Re-rendering this one at
  // each of its 650,000 split points would dominate the test suite.
  const rows = render(source, 40);
  expect(rows).toHaveLength(130_002);
  expect(rows.at(-1)).toBe('  B x');
  expect(rows.slice(0, -1).every(row => row === 'a')).toBe(true);
  // This checks the stack, not the speed: the render takes a few seconds when the suite runs in parallel.
}, 20_000);

test('skips a quoted invisible line even at a width where quotes stay literal', () => {
  expectAtEverySplit('> q\n> <!-- c -->\n> r', ['> q', '> r'], { ...options, width: 11 });
});

test.each([
  ['<details>\n<summary>Expandable details</summary>\n\nHidden **content**.\n\n</details>\n\nAfter',
    ['▸ Expandable details', '', 'Hidden content.', '', 'After']],
  ['<details><summary>Click to expand</summary>\nHidden content\n</details>', ['▸ Click to expand', 'Hidden content']],
  ['text\n<div>\nmore', ['text', 'more']],
  ['Title\n<!-- c -->\n===', ['Title', '═════']],
  ['- a\n<!-- c -->\n- b', ['• a', '• b']],
  ['> <details>\n> <summary>S</summary>\n> body\n> </details>', ['│ ▸ S', '│ body']],
  ['> q\n</div>\nlazy', ['│ q', '│ lazy']],
  ['> q\n> <!-- c -->\n> r', ['│ q', '│ r']],
  ['Title\n> <!-- c -->\n===', ['Title', '═════']],
  ['- a\n  > q\n  > <!-- c -->\n  > r', ['• a', '  │ q', '  │ r']],
  ['> ' + fence + '\n> <!-- c -->\n> ' + fence, ['│   <!-- c -->']],
  ['> ' + fence + '\n<!--\n> code\n> -->\n> ' + fence, ['<!--', '│ code', '│ -->']],
  ['- a\n  > ' + fence + '\n  > value\n> <br>\n    > *next*', ['• a', '  │   value', '│', '  > *next*']],
  ['> q\n    > <!--\n> hidden\n> -->\n> after', ['│ q', '│ <!--', '│ hidden', '│ -->', '│ after']],
  ['> q\n> <br>\n    > *x*', ['│ q', '│', '  > *x*']],
  ['| A |\n<!-- c -->\n|---|\n| x |', ['┌───┐', '│ A │', '├───┤', '│ x │', '└───┘']],
  ['| A |\n|---|\n| x |\n<!-- c -->\n| y |', ['┌───┐', '│ A │', '├───┤', '│ x │', '│ y │', '└───┘']],
  ['text\n<hr>\nmore', ['text', '─'.repeat(40), 'more']],
  ['> q\n<hr>', ['│ q', '─'.repeat(40)]],
  ['> Quote\n    <hr>', ['│ Quote', '│     <hr>']],
  ['- item\n\n      <!-- c -->', ['• item', '', '    <!-- c -->']],
  ['- item\n\n     <!-- c -->', ['• item', '']],
  ['> q\n\n    <br>', ['│ q', '', '  <br>']],
  ['> q\n\n   <br>', ['│ q', '']],
  ['\\<details>\n<details> and more words\n<p>text</p>', ['<details>', '<details> and more words', 'text']],
  ['<center title="marker">\n<center title="paired">x</center>', ['<center title="marker">', 'x']],
  ['A\n<details open> <DIV> <!-- c --> <p> </p> </div> <center></center> </details>\n=', ['A', '═']],
  ['> q\n<summary>Outside</summary>', ['│ q', '▸ Outside']],
  ['> q\n    <summary>Lazy</summary>', ['│ q', '│     <summary>Lazy</summary>']],
  ['<summary>\n</summary>\n<summary><!-- c --></summary>', ['<summary>', '</summary>']],
  ['<summary>a</summary> and <summary>b</summary>', ['<summary>a</summary> and <summary>b</summary>']],
  ['<summary>a</summary> tail', ['<summary>a</summary> tail']],
  ['<summary>a</summary>', ['▸ a']],
  ['<details><summary>a</summary>', ['▸ a']],
  ['text\n<summary></summary>\n=', ['text', '=']],
  ['<hr/>\n<HR />\n<hr title="one">', Array<string>(3).fill('─'.repeat(40))],
  ['<summary>A<br>B</summary>', ['▸ A', '  B']],
  ['<summary>[id]: <https://example.com></summary>', ['▸ [id]: https://example.com']],
] as const)('classifies whole-line tags at every split (%s)', (source, expected) => {
  expectAtEverySplit(source, [...expected]);
});

test.each([
  ['a <!-- x --> b', ['a  b']],
  ['a <!-- ' + code('-->') + ' still hidden --> b', ['a  b']],
  ['before\n<!-- hidden -->\nafter', ['before', 'after']],
  ['one\n<!--\nhidden *text*\n- list\n-->\ntwo', ['one', 'two']],
  ['<!-- start\nmiddle\nstill hidden --> shown **b**', ['shown b']],
  ['<!--\nx\n--> <think>private</think>after', ['<think>private</think>after']],
  ['<!--\nnever closed\n- item', ['<!--', 'never closed', '• item']],
  ['<!--\ntext\n' + fence + '\ncode\n' + fence + '\n-->', ['<!--', 'text', '  code', '-->']],
  ['<!--\n    ' + fence + '\n    code\n    ' + fence + '\n-->', ['<!--', '      code', '-->']],
  ['> <!--\n> hidden\n> -->\n> shown', ['│ shown']],
  ['> <!--\n> hidden\n> --> shown', ['│ shown']],
  ['> <!--\n> hidden\nplain', ['│ <!--', '│ hidden', '│ plain']],
  ['> <!--\n\n> x', ['│ <!--', '', '│ x']],
  ['> <!--\n>\n> x', ['│ <!--', '│', '│ x']],
  ['> quote\n<!--\n> hidden quote line\n-->\n> more', ['│ quote', '│ more']],
  ['> <!--\n> x\n' + fence + '\ncode\n' + fence, ['│ <!--', '│ x', '  code']],
  ['>     code\n> <!--\n>     ' + fence + '\n> -->', ['│   code', '│ <!--', '│       -->']],
  ['- a\n  >     code\n<!--\n>     ' + fence + '\n> private\n>     ' + fence + '\n-->',
    ['• a', '  │   code', '<!--', '│       private', '-->']],
  ['<!--\n\\[\n~~~\nx^2\n\\]\n-->', ['<!--', '  x²', '-->']],
  ['text $$a\n<!-- c -->\n+b$$ more', ['text a + b more']],
  ['<!--\n' + code('-->') + ' shown', [tick + ' shown']],
  ['a <!-- never closed', ['a <!-- never closed']],
  ['\\<!-- x -->', ['<!-- x -->']],
] as const)('handles inline and held comments at every split (%s)', (source, expected) => {
  expectAtEverySplit(source, [...expected]);
});

test('thinking releases an open comment, while text after its closer stays inline', () => {
  for (const reasoning of [false, true]) {
    const thinking = reasoning ? '  t' : '· thinking hidden (use --reasoning to show it)';
    expectAtEverySplit('<!--\n<think>t</think>\nafter\n-->', ['<!--', thinking, 'after', '-->'], { ...options, reasoning });
    expectAtEverySplit('<!--\nx\n--> <think>private</think>after', ['<think>private</think>after'], { ...options, reasoning });
    expectAtEverySplit('<!--\n<thinking>t</thinking>after\n-->', ['<!--', thinking, 'after', '-->'], { ...options, reasoning });
  }
});

test('summary and rule styles use the existing basic theme and redact after prefixes', () => {
  const style = basicTestStyle();
  expectAtEverySplit('**<b>literal <!-- hidden --> <span>text</span>**', [style.bold('<b>literal  text')],
    { ...options, style });
  expectAtEverySplit('<hr>\n<summary><i>A</i></summary>', [style.rule('─'.repeat(40)), '▸ ' + style.bold(style.italic('A'))],
    { ...options, style });
  const http = new Http(new SessionStore('unused'), new AbortController().signal);
  for (const secret of ['▸ private-token', '    fake-token', 'private token']) http.hide(secret);
  const settings = { ...options, redact: (text: string) => http.redact(text) };
  expectAtEverySplit('<summary>private-token</summary>', ['[redacted]'], settings);
  expectAtEverySplit('<!--\n      --> fake-token', ['  [redacted]'], settings);
  expectAtEverySplit('private&#32;token\nprivate<br>token', ['[redacted]', 'private', 'token'], settings);
});

test('code and display maths leave tags, entities, autolinks and comments literal', () => {
  const literal = '<b>x</b> &amp; <https://x.test> <!-- c -->';
  expectAtEverySplit(fence + '\n' + literal + '\n' + fence, ['  ' + literal]);
  expectAtEverySplit('    ' + literal, ['  ' + literal]);
  expectAtEverySplit(code(literal), [literal]);
  expectAtEverySplit('\\[\n\\unknown ' + literal + '\n\\]', ['  \\unknown ' + literal]);
  expectAtEverySplit('\\(\\unknown ' + literal + '\\)', ['\\(\\unknown ' + literal + '\\)']);
});

test('comment limits count source lines and characters equally across line endings', () => {
  const last = '--> shown';
  const lineLimit = ['<!--', ...Array<string>(48).fill('hidden'), last];
  const charLimit = ['<!--', 'x'.repeat(4000 - 4 - last.length), last];
  for (const [lines, expected] of [
    [lineLimit, ['shown']],
    [['<!--', 'extra', ...lineLimit.slice(1)], ['<!--', 'extra', ...lineLimit.slice(1)]],
    [charLimit, ['shown']],
    [[charLimit[0]!, charLimit[1]! + 'x', last], ['<!--', charLimit[1]! + 'x', last]],
    [['<!--', 'never closed'], ['<!--', 'never closed']],
  ] as const) {
    for (const eol of ['\n', '\r\n']) {
      expect(render(lines.join(eol))).toEqual(expected);
      const stream = new StreamRenderer({ ...options, width: () => options.width });
      const rows = lines.flatMap((line, index) => index === lines.length - 1 ? stream.push(line)
        : eol === '\r\n' ? [...stream.push(line + '\r'), ...stream.push('\n')] : stream.push(line + eol));
      expect([...rows, ...stream.end()]).toEqual(expected);
    }
  }
});

test('boundary leaves comments held, while textEnd replays before nested holds and table flushes', () => {
  const stream = new StreamRenderer({ ...options, width: () => options.width });
  expect(stream.push('<!--\nsecret\n')).toEqual([]);
  expect(stream.holding).toBeUndefined();
  expect(stream.boundary()).toEqual([]);
  expect(stream.push('--> visible\n')).toEqual(['visible']);
  for (const [source, expected] of [
    ['> <!--\n> q', ['│ <!--', '│ q']],
    ['<!--\ntext $$a\n+b$$ more', ['<!--', 'text a + b more']],
    ['<!--\n| A |\n|---|\n| x |', ['<!--', '┌───┐', '│ A │', '├───┤', '│ x │', '└───┘']],
  ] as const) {
    const held = new StreamRenderer({ ...options, width: () => options.width });
    expect(held.push(source)).toEqual([]);
    expect(held.textEnd()).toEqual(expected);
  }
});

test('long words keep their link style and container prefixes across rows', () => {
  const url = 'https://example.com/' + 'x'.repeat(60);
  const source = '- see ' + url;
  expectAtEverySplit(source, ['• see', '  ' + url], { ...options, width: 40 });
  const style = { ...plainStyle, link: (text: string) => '[' + text + ']' };
  const pieces = [url.slice(0, 38), url.slice(38, 76), url.slice(76)];
  expectAtEverySplit(source, ['• see', ...pieces.map(part => '  [' + part + ']')],
    { ...options, width: 40, style, longWords: 'break' });
  expectAtEverySplit(source, ['• see', ...pieces.map(part => '  ' + part)], { ...options, width: 40, longWords: 'break' });
  expectAtEverySplit('> ' + source, ['│ • see', ...[url.slice(0, 36), url.slice(36, 72), url.slice(72)]
    .map(part => '│   ' + part)], { ...options, width: 40, longWords: 'break' });
});

test('compact table records put a broken token beside its label', () => {
  const value = 'x'.repeat(45);
  const source = '| Key | Note |\n|---|---|\n| One | ' + value + ' |';
  expectAtEverySplit(source, ['One', '  Note', '       ' + value], { ...options, width: 40 });
  expectAtEverySplit(source, ['One', '  Note ' + value.slice(0, 33), '       ' + value.slice(33)],
    { ...options, width: 40, longWords: 'break' });
});

test.each([
  ['unclosed open tags', '<b>'.repeat(20_000), options],
  ['mismatched closes', '<b>'.repeat(10_000) + '</i>'.repeat(10_000), options],
  ['nested styles', '<b><i>'.repeat(5_000) + 'x' + '</i></b>'.repeat(5_000), options],
  ['nested scripts with a fallback', '<sup>'.repeat(5_000) + 'q' + '</sup>'.repeat(5_000), options],
  ['entities', '&amp;'.repeat(10_000), options],
  ['unclosed comments', '<!--\n'.repeat(5_000), options],
  ['quote markers before a comment', '>'.repeat(20_000) + '<!-- c -->', options],
  ['one oversized word', 'x'.repeat(100_000), { ...options, width: 80, longWords: 'break' as const }],
] as const)('renders %s within 200 ms', (_name, source, settings) => {
  // Other test workers can deschedule this worker during an otherwise short
  // render. Measure another complete render if a wall-clock sample spikes.
  let fastest = Infinity;
  for (let run = 0; run < 3 && fastest >= 200; run++) {
    const start = performance.now();
    const rows = renderMarkdown(source, settings);
    fastest = Math.min(fastest, performance.now() - start);
    expect(rows.length).toBeGreaterThan(0);
  }
  expect(fastest).toBeLessThan(200);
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
