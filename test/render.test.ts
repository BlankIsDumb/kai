import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createColors } from 'picocolors';
import { basicTestStyle } from './render-style.js';
import { expect, test } from 'vitest';
import { Http } from '../src/api/http.js';
import { ChatStream, type ChatEvent } from '../src/api/sse.js';
import { SessionStore } from '../src/auth/cookies.js';
import { renderMarkdown, stripControls } from '../src/render/markdown.js';
import { StreamRenderer } from '../src/render/stream.js';
import { texToLines } from '../src/render/tex.js';
import { answerHeader, breakTokens, displayWidth, graphemeWidth, plainStyle, renderEnabled, rowText, span, usableWidth,
  wrap } from '../src/render/width.js';

const hint = '--reasoning';
const options = { width: 64, style: plainStyle, reasoning: false, hint };
const colors = createColors(true);
const styled = basicTestStyle();
const renderer = (width = 64, reasoning = false, redact?: (text: string) => string) =>
  new StreamRenderer({ ...options, width: () => width, reasoning, redact });
const render = (text: string, width = 64) => renderMarkdown(text, { ...options, width });
const fixtures = ['claude-haiku-5-5', 'deepseek-v4-1-flash', 'gemini-3.5-flash-lite', 'gpt-6-luna', 'long-url', 'gemini-4-argon',
  'gemini-4-argon-latex', 'luna-maths', 'haiku-maths', 'deepseek-maths', 'flash-lite-maths',
  'luna-markdown', 'flash-lite-markdown', 'haiku-markdown', 'argon-lists', 'argon-codespans', 'html']
  .map(name => [name, readFileSync(new URL('../docs/fixtures/render-' + name + '.md', import.meta.url), 'utf8')] as const);

test.each([
  ['กำ', 2], ['ก้', 1], ['\u0301', 0], ['\u200d', 0], ['©', 1], ['™', 1], ['❤︎', 1], ['❤️', 2], ['1️⃣', 2],
  ['🇹🇭', 2], ['👩‍💻', 2], ['😀', 2], ['中', 2], ['𫠝', 2], ['ᄀ', 2], ['•', 1], ['▌', 1], ['─', 1],
] as const)('measures the display width of %s as %i', (text, width) => {
  expect(graphemeWidth(text)).toBe(width);
  expect(displayWidth(text)).toBe(width);
});

test('word wrapping respects Thai words, mai yamok, CJK punctuation and long tokens', () => {
  expect(render('เป็นค่าเริ่มต้น', 6)).toEqual(['เป็นค่า', 'เริ่มต้น']);
  expect(render('เป็นค่าเริ่มต้น', 4)).toEqual(['เป็น', 'ค่า', 'เริ่ม', 'ต้น']);
  expect(render('ลอง สั้น ๆ อีก', 6)).toEqual(['ลอง', 'สั้น ๆ', 'อีก']);
  expect(render('一二「三四」、五六', 6)).toEqual(['一二', '「三', '四」、', '五六']);
  const url = 'https://example.test/an_indivisible_url';
  expect(render('before ' + url + ' after', 20)).toEqual(['before', url, 'after']);
  expect(render('one\tword')).toEqual(['one    word']);
});

test('breaking oversized tokens preserves graphemes, styles, and the open last piece', () => {
  const lines = (text: string, width: number, mode: 'keep' | 'break') => wrap([span(text)], width, mode).map(rowText);
  expect(lines('aaaaaaaaaa', 4, 'break')).toEqual(['aaaa', 'aaaa', 'aa']);
  expect(lines('ab cdefgh ij', 5, 'break')).toEqual(['ab', 'cdefg', 'h ij']);
  expect(lines('ab cdefgh ij', 5, 'keep')).toEqual(['ab', 'cdefgh', 'ij']);
  expect(lines('a中b', 1, 'break')).toEqual(['a', '中', 'b']);
  expect(lines('a👩‍💻b', 1, 'break')).toEqual(['a', '👩‍💻', 'b']);
  expect(wrap([span('a👩', 'bold'), span('‍💻b', 'link')], 2, 'break')).toEqual([
    [span('a', 'bold')], [span('👩', 'bold'), span('‍💻', 'link')], [span('b', 'link')],
  ]);
});

test('detects terminal formatting once and computes the usable width independently', () => {
  expect(renderEnabled({ isTTY: true }, true, {})).toBe(true);
  expect(renderEnabled({ isTTY: true, columns: 20 }, true, {})).toBe(false);
  expect(renderEnabled({ isTTY: true, columns: 21 }, true, {})).toBe(true);
  expect(renderEnabled({}, true, {})).toBe(false);
  expect(renderEnabled({ isTTY: true }, false, {})).toBe(false);
  for (const key of ['raw', 'json', 'streamJson'] as const) {
    expect(renderEnabled({ isTTY: true }, true, { [key]: true })).toBe(false);
  }
  expect(usableWidth({})).toBe(79);
  expect(usableWidth({ columns: 12 })).toBe(20);
  expect(usableWidth({ columns: 41 })).toBe(40);
  const header = (width: number, name = 'model') => answerHeader(width, name, '12:34', '$0.01', '30 tok');
  expect(header(40)).toContain(' · 12:34 · $0.01 · 30 tok ');
  expect(header(29)).toContain(' · 12:34 · $0.01 ');
  expect(header(21)).toContain(' · 12:34 ');
  expect(header(20, 'an unusually long model name')).toBe('── an unusually lo… ');
});

test('draws block Markdown, indentation, rules and fences', () => {
  const text = [
    '# Heading', '###### Sixth', '- first', '  + next', '    * deeper', '    2) ordered input that wraps',
    '>> double quote', '---', '***', '___', '', '', '````sh', '<think>literal</think>', '```', '````info',
    'printf a command longer than twenty columns', '`````', '~~~', '**unclosed fence**',
  ].join('\n');
  expect(render(text, 20)).toEqual([
    'Heading', '', 'Sixth', '• first', '  ◦ next', '    ▪ deeper', '    2) ordered input',
    '       that wraps', '│ │ double quote', ...Array(3).fill('─'.repeat(20)),
    '', '  <think>literal</think>', '  ```', '  ````info', '  printf a command longer than twenty columns', '  **unclosed fence**',
  ]);
  expect(render('---', 120)).toEqual(['─'.repeat(40)]);
});

test('keeps indented fences under list items and leaves code unwrapped', () => {
  const command = 'npm install -g kai';
  const text = ['1. Install it:', '    ```sh', '    ' + command, '        ```', 'After'].join('\n');
  expect(renderMarkdown(text, { ...options, width: 20, style: styled })).toEqual([
    '1. Install it:', colors.yellow('      ' + command), 'After',
  ]);
  expect(render('          ~~~~sh\n  code\n    ~~~\n          ~~~~info\n            deeper\n ~~~~~\nAfter'))
    .toEqual(['          code', '          ~~~', '          ~~~~info', '            deeper', 'After']);
});

test('hangs wrapped prose under the list item and preserves initial indented code', () => {
  expect(render('1. Install it:\n   Run this in a shell, then check the version.', 24)).toEqual([
    '1. Install it:', '   Run this in a shell,', '   then check the', '   version.',
  ]);
  expect(render('          one two three', 12)).toEqual(['        one two three']);
  expect(render('          one two three')).toEqual(['        one two three']);
});

test('draws inline styles, maths, balanced links and literal syntax', () => {
  const text = String.raw`**bold** __heavy__ *italic* _also_ ~~strike~~ @code@ snake_case **unmatched`;
  const [row] = renderMarkdown(text.replaceAll('@', '`'), { ...options, width: 120, style: styled });
  expect(row).toBe([
    colors.bold('bold'), colors.bold('heavy'), colors.italic('italic'), colors.italic('also'), colors.strikethrough('strike'),
    colors.yellow('code'), 'snake_case', '**unmatched',
  ].join(' '));
  expect(render(String.raw`$0.40 and $x \to y$; $\rightarrow$; \(x^{2} \times y_3\); $$\eta_t \to \eta_{\min}$$`))
    .toEqual(['$0.40 and x → y; →; x² × y₃; ηₜ → ηₘᵢₙ']);
  expect(render(String.raw`$0.40 and $1.20; \(\frac{x_1}{y_2}\); $$\unknown$$; \(\text{hi}\,\mathrm{ok}\)`))
    .toEqual([String.raw`$0.40 and $1.20; x₁/y₂; $$\unknown$$; hi ok`]);
  expect(render('$$\nx\n$$')).toEqual(['  x']);
  expect(render('[text](https://example.test/(x)) [https://x.test](https://x.test)', 120))
    .toEqual(['text (https://example.test/(x)) https://x.test']);
  expect(render('[text](https://example.test/(x)').join(' ')).toBe('[text](https://example.test/(x)');
  expect(render('![alt](https://x.test) [^note] <example>')).toEqual(['[alt] (https://x.test) [^note] <example>']);
  expect(render(String.raw`\*a* \\*b* \[name](url) \$x \to y$ \\\(a \to b\)`, 120))
    .toEqual([String.raw`*a* \b [name](url) $x \to y$ \a → b`]);
  expect(render('\\BTnoBT'.replaceAll('BT', '`'))).toEqual(['`no`']);
  expect(render('\\\\BTyesBT'.replaceAll('BT', '`'))).toEqual(['\\yes']);
});

test('reserves code spans before recognizing link labels, maths, escapes and emphasis', () => {
  const draw = (text: string) => renderMarkdown(text, { ...options, style: styled });
  expect(draw('[see `arr[0](x)`](url)')).toEqual(['see ' + colors.yellow('arr[0](x)') + ' (url)']);
  expect(draw('$x `\\to` y$')).toEqual(['$x `' + colors.yellow('\\to') + '` y$']);
  expect(draw('\\(a `\\)` \\to b\\)')).toEqual(['\\(a `' + colors.yellow('\\)') + '` \\to b\\)']);
  expect(draw('**see `a\\*b`**')).toEqual([
    colors.bold('see ') + colors.bold(colors.yellow('a\\*b')),
  ]);
});

test('applies and closes styles independently on each physical row', () => {
  const text = '**one two three four five six seven eight nine ten**';
  const rows = renderMarkdown(text, { ...options, width: 20, style: styled });
  expect(rows).toEqual(['one two three four', 'five six seven eight', 'nine ten'].map(colors.bold));
  expect(rows.map(stripControls)).toEqual(render(text, 20));
});

test('draws aligned, ragged tables with literal pipes, and treats non-tables as prose', () => {
  const text = '| LEFT | CENTER | RIGHT |\n| :--- | :---: | ---: |\n| `a|b` | x\\|y | 1 | excess |\n| z |';
  expect(render(text)).toEqual([
    '┌──────┬────────┬───────┐',
    '│ LEFT │ CENTER │ RIGHT │',
    '├──────┼────────┼───────┤',
    '│ a|b  │  x|y   │     1 │',
    '│ z    │        │       │',
    '└──────┴────────┴───────┘',
  ]);
  expect(render('| ordinary line\nfollowing')).toEqual(['| ordinary line', 'following']);
  expect(render('| title | label |\n| -- | -- |\n| many words fit with wrapping | value |', 25)).toEqual([
    '┌───────────────┬───────┐', '│ title         │ label │', '├───────────────┼───────┤',
    '│ many words    │ value │', '│ fit with      │       │', '│ wrapping      │       │', '└───────────────┴───────┘',
  ]);
});

test('records wrap titles and labels and preserve a 45-column URL', () => {
  const text = '| Title | a very long label with many words |\n| --- | --- |\n' +
    '| A long title with many words | https://example.test/123456789012345678901234 |';
  expect(render(text, 22)).toEqual([
    'A long title with many', 'words', '  a very long label', '  with many words',
    '    https://example.test/123456789012345678901234',
  ]);
  expect(render(text, 120)[0]).toMatch(/^┌/);
});

test('uses records for tall body rows but keeps short rows in a box', () => {
  const gemini = fixtures.find(([name]) => name === 'gemini-3.5-flash-lite')![1];
  const rows = render(gemini, 63);
  expect(rows).toContain('Python');
  expect(rows).toContain('Rust');
  expect(rows.some(row => row.startsWith('┌'))).toBe(false);
  const short = render('| Language | Paradigm | Primary Use Case | Ecosystem & Long-Term Outlook |\n' +
    '| --- | --- | --- | --- |\n| Python | Multi-paradigm | Data Science | Features an active ecosystem. |', 63);
  expect(short[0]).toMatch(/^┌/);
  expect(short.at(-1)).toMatch(/^└/);
});

function fencedRows(text: string) {
  const rows = new Set<string>();
  let opener: { indent: number; marker: string } | undefined;
  for (const line of text.split(/\r?\n/)) {
    const fence = /^( *)(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!opener) {
      if (fence) opener = { indent: fence[1]!.length, marker: fence[2]! };
    } else if (fence && fence[2]!.startsWith(opener.marker) && !fence[3]!.trim()) {
      opener = undefined;
    } else {
      const leading = /^ */.exec(line)![0].length;
      rows.add(' '.repeat(2 + Math.min(opener.indent, 8)) + line.slice(Math.min(leading, opener.indent)));
    }
  }
  return rows;
}

function allowsOverflow(row: string, painted: string, width: number, code: Set<string>, longWords: 'keep' | 'break' = 'keep') {
  if (code.has(row) && painted === colors.yellow(row)) return true;
  // The raw maths fallback prints its source lines unwrapped, as one dim span.
  if (/^ *\x1b\[2m[^\x1b]*\x1b\[22m$/u.test(painted)) return true;
  if (longWords === 'break') return false;
  // One indivisible token, possibly behind quote bars.
  const quote = /^(?:│ )*/u.exec(row)![0];
  const tokens = breakTokens(row.slice(quote.length));
  return tokens.length === 1 && tokens[0]!.width > width - quote.length;
}

test.each(fixtures)('%s probe/fixture fits at 40, 64 and 120 except deliberate soft-wraps', (_name, text) => {
  const code = fencedRows(text);
  for (const width of [40, 64, 120]) {
    const rows = render(text, width);
    const painted = renderMarkdown(text, { ...options, width, style: styled });
    expect(painted.map(stripControls)).toEqual(rows);
    for (const [index, row] of rows.entries()) {
      if (displayWidth(row) <= width) continue;
      expect(allowsOverflow(row, painted[index]!, width, code), JSON.stringify(row)).toBe(true);
    }
    // Table rows; a quote row also starts with │ but has no right border.
    expect(rows.filter(row => /^[┌└├]|^│.*│$/u.test(row)).every(row => displayWidth(row) <= width)).toBe(true);
  }
});

test.each(fixtures)('%s fixture fits at 40, 64 and 120 with longWords break, whole and streamed', (_name, text) => {
  const code = fencedRows(text);
  for (const width of [40, 64, 120]) {
    const settings = { ...options, width, style: styled, longWords: 'break' as const };
    const painted = renderMarkdown(text, settings);
    const stream = new StreamRenderer({ ...settings, width: () => width });
    const streamedRows: string[] = [];
    for (let start = 0; start < text.length; start += 23) {
      for (const row of stream.push(text.slice(start, start + 23))) streamedRows.push(row);
    }
    expect(streamedRows.concat(stream.end())).toEqual(painted);
    for (const line of painted) {
      const row = stripControls(line);
      if (displayWidth(row) > width) expect(allowsOverflow(row, line, width, code, 'break'), JSON.stringify(row)).toBe(true);
    }
  }
});

test('fixture width exemptions reject overflow caused only by indentation', () => {
  const text = '  1. ' + 'x'.repeat(19);
  const [row] = render(text, 20);
  expect(displayWidth(row!)).toBeGreaterThan(20);
  expect(allowsOverflow(row!, row!, 20, fencedRows(text))).toBe(false);
});

test('streaming preserves partial lines, tables and thinking across display boundaries', () => {
  const stream = renderer(100);
  expect(stream.push('<thi')).toEqual([]);
  expect(stream.boundary()).toEqual([]);
  expect(stream.push('nking>\nfirst private line\nprivate before tool</thin')).toEqual([
    '· thinking hidden (use --reasoning to show it)',
  ]);
  expect(stream.boundary()).toEqual([]);
  expect(stream.push('king>answer\n| A | B |\n| --- | --- |\n| red')).toEqual(['answer']);
  expect(stream.holdingTable).toBe(true);
  expect(stream.boundary()).toEqual([]);
  expect(stream.push(' | green |\n')).toEqual([]);
  expect(stream.end()).toEqual(render('| A | B |\n| --- | --- |\n| red | green |', 100));
  expect(stream.end()).toEqual([]);
});

test('hidden thinking ignores a close tag inside an OSC payload and detects a split cleaned close', () => {
  const stream = renderer(100);
  expect(stream.push('\x1b[31m<thi')).toEqual([]);
  expect(stream.push('nk>\x1b]0;</think>')).toEqual(['· thinking hidden (use --reasoning to show it)']);
  expect(stream.boundary()).toEqual([]);
  expect(stream.push('\x07private text\n</thi\x1b[')).toEqual([]);
  expect(stream.push('0mnk>visible')).toEqual([]);
  expect(stream.end()).toEqual(['visible']);
});

test.each(['newline', 'text-end'])('keeps an OSC payload hidden across %s', boundary => {
  const stream = renderer(100);
  expect(stream.push('<think>\x1b]0;payload')).toEqual(['· thinking hidden (use --reasoning to show it)']);
  expect(boundary === 'newline' ? stream.push('\n') : stream.textEnd()).toEqual([]);
  expect(stream.push('</think>\x07private text\n')).toEqual([]);
  expect(stream.push('</think>Visible\n')).toEqual(['Visible']);
  expect(stream.end()).toEqual([]);
});

test('handles shown thinking, unclosed thinking and literal fenced thinking', () => {
  const input = '<thinking>\nfirst line\nsecond</thinking>Answer\n<think>last';
  expect(renderMarkdown(input, { ...options, width: 120, reasoning: true, style: styled }))
    .toEqual(['  ' + colors.dim('first line'), '  ' + colors.dim('second'), 'Answer',
      '  ' + colors.dim('last'), colors.dim("(the model's thinking wasn't closed)")]);
  expect(render(input, 120)).toEqual([
    '· thinking hidden (use --reasoning to show it)', 'Answer',
    "· the model's thinking wasn't closed; it stays hidden (--reasoning shows it)",
  ]);
  expect(render('```\n<think>literal</think>\n```')).toEqual(['  <think>literal</think>']);
  const pending = renderer(120, true);
  expect(pending.push('<think>\nsome text')).toEqual([]);
  expect(pending.boundary()).toEqual([]);
  expect(pending.end()).toEqual(['  some text', "(the model's thinking wasn't closed)"]);
});

test('normalizes CRLF and lone CR incrementally, and text-end completes partial lines without closing blocks', () => {
  const stream = renderer();
  expect(stream.push('first\r')).toEqual([]);
  expect(stream.push('\nsecond\rthird')).toEqual(['first', 'second']);
  expect(stream.textEnd()).toEqual(['third']);
  expect(stream.textEnd()).toEqual([]);
  expect(stream.push('```\r\ncode')).toEqual([]);
  expect(stream.textEnd()).toEqual(['  code']);
  expect(stream.push('still code\r')).toEqual([]);
  expect(stream.end()).toEqual(['  still code']);
  expect(render('a\r\r\nb\n\n\nc')).toEqual(['a', '', 'b', '', 'c']);
});

test('redacts source and visible text before wrapping, including signed URLs and split ANSI sequences', () => {
  const http = new Http(new SessionStore('unused'), new AbortController().signal);
  http.hide('sample-credential');
  http.hide('abcdef');
  const stream = renderer(100, false, text => http.redact(text));
  expect(stream.push('sample-')).toEqual([]);
  expect(stream.boundary()).toEqual([]);
  expect(stream.push('credential https://example.test/path?first=1&X-Amz-')).toEqual([]);
  expect(stream.push('Signature=fixture\nabc**def** \x1b[3')).toEqual(['[redacted] [redacted]']);
  expect(stream.push('1msample-\x1b]0;discard\x07credential\r')).toEqual([]);
  expect(stream.push('\nnext')).toEqual(['[redacted] [redacted]']);
  expect(stream.end()).toEqual(['next']);
});

test('redacts visible text assembled from list hanging indentation and paragraph content', () => {
  const http = new Http(new SessionStore('unused'), new AbortController().signal);
  http.hide('  fake-password');
  const stream = renderer(100, false, text => http.redact(text));
  expect([...stream.push('- item\nfake-password'), ...stream.end()]).toEqual(['• item', '[redacted]']);
});

test('redacts after expanding tabs in fences and shown thinking', () => {
  const http = new Http(new SessionStore('unused'), new AbortController().signal);
  http.hide('dummy    passphrase');
  const stream = renderer(100, true, text => http.redact(text));
  expect(stream.push('```\ndummy\tpassphrase\n```\n<think>dummy\tpassphrase</think>Visible\n'))
    .toEqual(['  [redacted]', '  [redacted]', 'Visible']);
  expect(stream.end()).toEqual([]);
});

test('text-end releases a table candidate as prose', () => {
  const stream = renderer();
  expect(stream.push('| candidate')).toEqual([]);
  expect(stream.textEnd()).toEqual(['| candidate']);
  expect(stream.holdingTable).toBe(false);
  expect(stream.push('| --- |\n')).toEqual([]);
  expect(stream.textEnd()).toEqual(['| --- |']);
});

test('SSE delivers internal text-end before changed text IDs and for explicit markers', async () => {
  const events: ChatEvent[] = [];
  const stream = new ChatStream(event => events.push(event));
  async function* source() {
    yield Buffer.from([
      { type: 'text-delta', id: 'one', delta: 'before' },
      { type: 'text-delta', id: 'two', delta: '<think>private</think>after' },
      { type: 'text-end', id: 'two' },
    ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n');
  }
  await stream.consume(source());
  expect(events).toEqual([
    { type: 'text', delta: 'before' }, { type: 'text-end' },
    { type: 'text', delta: '<think>private</think>after' }, { type: 'text-end' },
  ]);
  expect(stream.text).toBe('before<think>private</think>after');
});

function streamed(text: string, width: number, next: (offset: number) => number) {
  const stream = renderer(width);
  const rows: string[] = [];
  for (let start = 0; start < text.length;) {
    const end = next(start);
    for (const row of stream.push(text.slice(start, end))) rows.push(row);
    start = end;
  }
  return rows.concat(stream.end());
}

test('incremental and whole layout match for seeded splits of fixtures and synthetic conversations', () => {
  let seed = 49372;
  const samples = [...fixtures.map(([, text]) => text),
    'A search result follows.\n<thinking>\nSynthetic private text\n</thinking>\n# Results\n- **one**',
    'Quoted context\n> a **quote**\n\n| Term | Meaning |\n|---|---|\n| note | sample |\n\nNext question?',
    '<think>testing</think>one\r\n<think>two', '~~~js\nconst x = "👩‍💻";\n~~~~\n**Thai ภาษาไทย**',
    'plain\n| false start\nregular paragraph with $0.40 and $x \\to y$\n'];
  for (const text of samples) {
    for (const width of [20, 40, 64, 120]) {
      const expected = render(text, width);
      for (let run = 0; run < 5; run++) {
        expect(streamed(text, width, offset => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return offset + 1 + seed % 31;
        })).toEqual(expected);
      }
    }
  }
});

test.each(['**a**', 'ประเทศไทย', '👩‍💻', '| A |\n| --- |\n| B |', '<think>private</think>answer', '```\ncode\n```',
  'a\r\nb\rc', '\x1b[31mred\x1b[0m', ' <think>\nsecret\n</think> '])('matches whole layout at every split of %j', text => {
  const expected = render(text);
  for (let split = 0; split <= text.length; split++) {
    expect(streamed(text, 64, offset => offset < split ? split : text.length)).toEqual(expected);
  }
});

test('draws 100-row and 32,000-character table batches without dropping or duplicating body rows', () => {
  const header = '| ID | Text |\n| --- | --- |\n';
  const table = header + Array.from({ length: 205 }, (_, i) => '| #' + i + ' | ' + (i === 101 ? 'x '.repeat(16_001) : 'item') +
    ' |\n').join('');
  const rows = render(table, 64);
  const boxStarts = rows.flatMap((line, index) => line.startsWith('│ ID ') ? [rows[index + 2]?.match(/#\d+/u)?.[0]] : []);
  expect(boxStarts).toEqual(['#0', '#102', '#202']);
  const recordStart = rows.indexOf('#100');
  expect(rows.slice(recordStart, recordStart + 3)).toEqual(['#100', '  Text item', '#101']);
  expect(rows.flatMap(line => line.match(/#\d+/g) ?? [])).toEqual(Array.from({ length: 205 }, (_, i) => '#' + i));
  expect(streamed(table, 64, offset => offset + 1)).toEqual(rows);
});

const inlineMaths = (source: string) => texToLines(source, false)?.[0]?.text;

test.each([
  [String.raw`\frac{1}{N}`, '1/N'], [String.raw`\frac{QK^T}{\sqrt{d_k}}`, 'QKᵀ/√dₖ'],
  [String.raw`\frac{\partial f_1}{\partial x_1}`, '∂f₁/∂x₁'], [String.raw`\frac{a+b}{2}`, '(a+b)/2'],
  [String.raw`\frac{1}{2x}`, '1/(2x)'], [String.raw`\dfrac{-1}{\log N}`, '-1/(log N)'], [String.raw`\frac{1}{\log(n)}`, '1/log(n)'], [String.raw`\tfrac12`, '1/2'],
  [String.raw`\frac{\frac{a}{b}}{c}`, '(a/b)/c'], [String.raw`\sqrt{x}`, '√x'], [String.raw`\sqrt{12}`, '√12'],
  [String.raw`\sqrt{x+1}`, '√(x+1)'], [String.raw`\sqrt[3]{x}`, '³√x'], [String.raw`\sqrt{x}^2`, '(√x)²'],
  [String.raw`\frac{a}{b}^2`, '(a/b)²'], [String.raw`\sum_{i=1}^{N}`, 'Σᵢ₌₁ᴺ'], [String.raw`\|\theta\|_2^2`, '‖θ‖₂²'],
  ['K^T', 'Kᵀ'], [String.raw`e^{i\pi}`, 'e^(iπ)'], ['x_{max}', 'xₘₐₓ'], ['J_f', 'J_f'], ['x^{10}', 'x¹⁰'],
  [String.raw`f^\prime + g'`, "f′ + g'"], ['{a+b}^2', '(a+b)²'], [String.raw`\log N`, 'log N'], [String.raw`\sin x`, 'sin x'],
  [String.raw`\log{N}`, 'log N'], [String.raw`\max_{k}`, 'maxₖ'], [String.raw`\operatorname{softmax}x`, 'softmax x'],
  [String.raw`\binom{n}{k}`, 'C(n, k)'], [String.raw`\mathbb{R}^n \mathbb{X}`, 'ℝⁿ X'], [String.raw`\mathbb{NZQ}`, 'ℕℤℚ'],
  [String.raw`\hat{x} \vec{v} \dot{a} \ddot{b} \tilde{n}`, 'x\u0302 v\u20d7 a\u0307 b\u0308 n\u0303'],
  [String.raw`\bar{x} \overline{AB}`, 'x\u0305 A\u0305B\u0305'], [String.raw`\left. x \right|`, 'x|'],
  [String.raw`\left(\frac{a}{b}\right)`, '(a/b)'], [String.raw`\big( x \Big]`, '(x]'], [String.raw`a\,b\;c\quad d\!e`, 'a b c  de'],
  [String.raw`\text{hi}\,\mathrm{ok}`, 'hi ok'], [String.raw`\checkmark \mid \to \Rightarrow \iff`, '✓ | → ⇒ ⇔'],
  [String.raw`\{ \% \$ \& \# \_ \}`, '{% $ & # _}'], [String.raw`\partial f + \nabla g + \neg p`, '∂f + ∇g + ¬p'],
  [String.raw`\Gamma \varepsilon \varphi \omega \cdots \ddots`, 'Γ ε φ ω ⋯ ⋱'], [String.raw`a \\ b`, 'a; b'],
  [String.raw`\begin{pmatrix} a & b \\ c & d \end{pmatrix}`, '(a b; c d)'],
  [String.raw`\begin{bmatrix} 1 & 2 \\ 3 & 4 \\ \end{bmatrix}`, '[1 2; 3 4]'],
  [String.raw`\begin{vmatrix} a & b \\ c & d \end{vmatrix}`, '|a b; c d|'],
  [String.raw`\begin{Bmatrix} a \end{Bmatrix}`, '{a}'], [String.raw`\begin{cases} a \end{cases}`, '{a}'],
  [String.raw`\begin{aligned} a \end{aligned}`, 'a'], [String.raw`\hat{ab}`, 'hat(ab)'],
] as const)('converts TeX %s inline to %s', (source, expected) => {
  expect(texToLines(source, false)).toEqual([{ text: expected, wrap: true }]);
});

test.each([
  String.raw`\unknown`, '{a', 'a}', String.raw`\left( x`, String.raw`x \right)`, String.raw`\left( x \right`,
  String.raw`\begin{bmatrix} a \end{pmatrix}`, String.raw`\end{bmatrix}`, String.raw`\begin{bmatrix} a`, String.raw`\frac{a}`,
  'x^', String.raw`\sqrt`, String.raw`\sqrt[\alpha]{x}`, 'a & b', '{'.repeat(51) + 'x' + '}'.repeat(51),
])('leaves unconvertible TeX %j unconverted', source => {
  expect(texToLines(source, false)).toBeUndefined();
  expect(texToLines(source, true)).toBeUndefined();
});

test('display TeX splits rows, draws matrix grids and falls back to the inline form', () => {
  expect(texToLines('{'.repeat(50) + 'x' + '}'.repeat(50), true)).toEqual([{ text: 'x', wrap: true }]);
  expect(texToLines(String.raw`a = 1 \\ b = 2 \\`, true)).toEqual([{ text: 'a = 1', wrap: true }, { text: 'b = 2', wrap: true }]);
  const jacobian = String.raw`\mathbf{J}_f(\mathbf{x}) = \begin{bmatrix}
\frac{\partial f_1}{\partial x_1} & \cdots & \frac{\partial f_1}{\partial x_n} \\
\vdots & \ddots & \vdots \\
\frac{\partial f_m}{\partial x_1} & \cdots & \frac{\partial f_m}{\partial x_n}
\end{bmatrix}`;
  expect(texToLines(jacobian, true)).toEqual([
    '         ⎡ ∂f₁/∂x₁  ⋯  ∂f₁/∂xₙ ⎤',
    'J_f(x) = ⎢ ⋮        ⋱  ⋮       ⎥',
    '         ⎣ ∂fₘ/∂x₁  ⋯  ∂fₘ/∂xₙ ⎦',
  ].map(text => ({ text, wrap: false })));
  const rows = (source: string) => texToLines(source, true)?.map(line => line.text);
  expect(rows(String.raw`A = \begin{pmatrix} 1 & 22 \\ 333 & 4 \end{pmatrix}.`)).toEqual(['A = ⎛ 1    22 ⎞.', '    ⎝ 333  4  ⎠']);
  expect(rows(String.raw`\begin{pmatrix} 1 \\ 2 \\ 3 \\ 4 \end{pmatrix}`)).toEqual(['⎛ 1 ⎞', '⎜ 2 ⎟', '⎜ 3 ⎟', '⎝ 4 ⎠']);
  expect(rows(String.raw`v = \begin{bmatrix} 1 & 2 \end{bmatrix}`)).toEqual(['v = [ 1  2 ]']);
  expect(rows(String.raw`\begin{vmatrix} a & b \\ c \end{vmatrix}`)).toEqual(['│ a  b │', '│ c    │']);
  expect(rows(String.raw`\begin{matrix} a & b \\ cc & d \end{matrix} x`)).toEqual(['a   b x', 'cc  d']);
  expect(rows(String.raw`\begin{bmatrix} \begin{pmatrix} a \end{pmatrix} & b \end{bmatrix}`)).toEqual(['[ (a)  b ]']);
  expect(rows(String.raw`\begin{Bmatrix} a \\ b \end{Bmatrix}`)).toEqual(['⎧ a ⎫', '⎩ b ⎭']);
  expect(rows(String.raw`\begin{bmatrix} a \end{bmatrix} + \begin{bmatrix} b \end{bmatrix}`)).toEqual(['[ a ] + [ b ]']);
  expect(rows(String.raw`\frac{1}{2} \begin{bmatrix} a \\ b \end{bmatrix}^T`)).toEqual(['1/2 ⎡ a ⎤ᵀ', '    ⎣ b ⎦']);
  expect(rows(String.raw`x = 1 \\ \begin{bmatrix} a \\ b \end{bmatrix}`)).toEqual(['x = 1', '⎡ a ⎤', '⎣ b ⎦']);
});

test('TeX name tables match own entries only', () => {
  for (const source of [String.raw`\toString`, String.raw`\constructor`, String.raw`\hasOwnProperty`,
    String.raw`\mathbb{\__proto__}`, String.raw`\hat{\valueOf}`, String.raw`\left\toString x \right)`]) {
    expect(texToLines(source, false)).toBeUndefined();
  }
  expect(render(String.raw`\(\toString\) and $\constructor$`)).toEqual([String.raw`\(\toString\) and $\constructor$`]);
});

test.each([
  String.raw`\left x y \right z`, String.raw`\left( x \right y`, String.raw`\left\alpha x \right)`, String.raw`\frac{1}{\quad}`,
  String.raw`\sqrt{}`, String.raw`\sqrt[3]{}`, String.raw`\binom{}{k}`, 'x^2^3', 'x_1_2', 'x^2 ^3', 'x_1^2_3',
  '^2^3', String.raw`\xrightarrow{}`, String.raw`\not`, String.raw`\not a`, String.raw`\boxed{}`,
])('rejects TeX %j that has no faithful conversion', source => {
  expect(texToLines(source, false)).toBeUndefined();
  expect(texToLines(source, true)).toBeUndefined();
});

test('accepts delimiters after \\left and \\right, mixed scripts, and keeps empty matrix cells only in grids', () => {
  for (const [source, expected] of [['x_1^2', 'x₁²'], [String.raw`\left< x \right>`, '⟨x⟩'], [String.raw`\left\langle x \right\rvert`, '⟨x|'],
    [String.raw`\left\{ x \right.`, '{x'], [String.raw`\left\| x \right\|`, '‖x‖']]) {
    expect(inlineMaths(source)).toBe(expected);
  }
  // A Bmatrix is now a drawn box, so its empty cell keeps its column there; inline it still has no faithful form.
  const braces = String.raw`\begin{Bmatrix} & a \end{Bmatrix}`;
  expect(texToLines(braces, false)).toBeUndefined();
  expect(texToLines(braces, true)).toEqual([{ text: '{   a }', wrap: false }]);
  const sparse = String.raw`\begin{pmatrix} & a \\ b & \end{pmatrix}`;
  expect(texToLines(sparse, false)).toBeUndefined();
  expect(texToLines(sparse, true)?.map(line => line.text)).toEqual(['⎛    a ⎞', '⎝ b    ⎠']);
  expect(texToLines(sparse, true, { width: 5 })).toBeUndefined();
  expect(render('\\[\n' + sparse + '\n\\]', 8)).toEqual(['  ' + sparse]);
});

test('explicit superscripts and subscripts with empty operands stay raw', () => {
  for (const source of ['x^{}', 'x_{}', 'x^{  }']) {
    expect(texToLines(source, false)).toBeUndefined();
    expect(texToLines(source, true)).toBeUndefined();
    expect(render('\\(' + source + '\\)')).toEqual(['\\(' + source + '\\)']);
  }
});

test('nesting counts each environment or group once against the limit of 50', () => {
  const nested = (count: number) => String.raw`\begin{pmatrix}`.repeat(count) + 'a' + String.raw`\end{pmatrix}`.repeat(count);
  expect(inlineMaths(nested(26))).toBe('('.repeat(26) + 'a' + ')'.repeat(26));
  expect(texToLines(nested(26), true)).toEqual([{ text: '( ' + '('.repeat(25) + 'a' + ')'.repeat(25) + ' )', wrap: false }]);
  expect(inlineMaths(nested(50))).toBe('('.repeat(50) + 'a' + ')'.repeat(50));
  expect(texToLines(nested(51), false)).toBeUndefined();
  expect(inlineMaths(String.raw`\begin{bmatrix}` + '{'.repeat(49) + 'x' + '}'.repeat(49) + String.raw`\end{bmatrix}`)).toBe('[x]');
  expect(texToLines(String.raw`\begin{bmatrix}` + '{'.repeat(50) + 'x' + '}'.repeat(50) + String.raw`\end{bmatrix}`, false)).toBeUndefined();
});

test('scripts and radical indexes bind across source whitespace', () => {
  expect(inlineMaths('{a+b} ^2')).toBe('(a+b)²');
  expect(inlineMaths('{a+b}\n_1')).toBe('(a+b)₁');
  expect(inlineMaths(String.raw`\sqrt [3]{x}`)).toBe('³√x');
  expect(inlineMaths(String.raw`\sqrt [3] {x+1}`)).toBe('³√(x+1)');
});

test('prefix symbols drop only the whitespace directly after them', () => {
  expect(inlineMaths(String.raw`\partial^2 f`)).toBe('∂² f');
  expect(inlineMaths(String.raw`\partial\quad x`)).toBe('∂  x');
  expect(inlineMaths(String.raw`\partial \, x + \nabla~g + \neg\ p`)).toBe('∂ x + ∇ g + ¬ p');
  expect(inlineMaths(String.raw`\partial f + \nabla g + \neg p + \lnot q`)).toBe('∂f + ∇g + ¬p + ¬q');
  expect(inlineMaths(String.raw`\frac{\partial^2 f}{\partial x^2}`)).toBe('(∂² f)/∂x²');
});

test('Greek variants draw distinct glyphs', () => {
  expect(inlineMaths(String.raw`\phi \ne \varphi`)).toBe('ϕ ≠ φ');
  expect(inlineMaths(String.raw`\epsilon \ne \varepsilon`)).toBe('ϵ ≠ ε');
  expect(inlineMaths(String.raw`\theta \vartheta \rho \varrho \sigma \varsigma \pi \varpi`)).toBe('θ ϑ ρ ϱ σ ς π ϖ');
});

test('matrix grids measure final rows, redact cells first and fall back to the inline form', () => {
  expect(render('\\[\\begin{bmatrix}xxxxxxxxxxxxxx\\end{bmatrix}\\].', 20)).toEqual(['  [xxxxxxxxxxxxxx].']);
  expect(render('\\[\\begin{bmatrix}xxxxxxxxxxxxx\\end{bmatrix}\\].', 20)).toEqual(['  [ xxxxxxxxxxxxx ].']);
  expect(render('- item\n  \\[\n  \\begin{bmatrix}xxxxxxxxxxxx\\end{bmatrix}\n  \\]', 20)).toEqual(['• item', '    [ xxxxxxxxxxxx ]']);
  expect(render('- item\n  \\[\n  \\begin{bmatrix}xxxxxxxxxxxxx\\end{bmatrix}\n  \\]', 20)).toEqual(['• item', '    [xxxxxxxxxxxxx]']);
  expect(render('\\[\nA = \\begin{matrix} a & b \\\\ c \\end{matrix} + xxxxxxxxx\n\\]', 20)).toEqual(['  A = [a b; c] +', '  xxxxxxxxx']);
  const ragged = String.raw`\begin{bmatrix} a & b & c \\ d \end{bmatrix}`;
  expect(texToLines(ragged, true, { width: 11, tail: '.' })).toEqual([{ text: '[a b c; d].', wrap: true }]);
  expect(texToLines(ragged, true, { width: 12, tail: '.' })?.map(line => line.text)).toEqual(['⎡ a  b  c ⎤', '⎣ d       ⎦.']);
  expect(texToLines(String.raw`\begin{matrix} a & \\ b \end{matrix}`, true, { width: 1 })?.map(line => line.text)).toEqual(['a', 'b']);
  const redact = (text: string) => text.replaceAll('ab', '[redacted]');
  expect(renderMarkdown('\\[\n\\begin{matrix} a\\text{b} & 12345 \\\\ c & 6 \\end{matrix}\n\\]', { ...options, redact }))
    .toEqual(['  [redacted]  12345', '  c           6']);
});

test('kai review fixes: font scripts group, a trailing TeX line break closes, cross-cell redaction refits', () => {
  expect(texToLines(String.raw`\text{a+b}^2`, false)?.map(line => line.text)).toEqual(['(a+b)²']);
  expect(texToLines(String.raw`\text{x^2}^3`, false)?.map(line => line.text)).toEqual(['(x^2)³']);
  expect(texToLines(String.raw`\mathbf{J}_f`, false)?.map(line => line.text)).toEqual(['J_f']);
  expect(texToLines(String.raw`\mathcal{L}_{\text{total}}`, false)?.map(line => line.text)).toEqual(['Lₜₒₜₐₗ']);
  expect(render(String.raw`\[x^2\\\]`)).toEqual(['  x²']);
  expect(render(String.raw`\[x\\]`)).toEqual(['[x\\]']);
  const redact = (text: string) => text.replaceAll('abc  def', '[redacted]');
  const lines = texToLines(String.raw`123456\begin{bmatrix}abc&def\end{bmatrix}`, true, { width: 20, redact });
  expect(lines?.every(line => displayWidth(line.text) <= 20)).toBe(true);
  expect(lines?.map(line => line.text).join('\n')).not.toContain('abc  def');
});

test('an assembled display row is redacted again before styling', () => {
  const redact = (text: string) => text.replaceAll('  private-token', '[redacted]');
  expect(renderMarkdown('\\[private-\\text{token}\\]', { ...options, style: styled, redact })).toEqual(['[redacted]']);
  expect(renderMarkdown('\\[\nprivate-\\text{token}\n\\]', { ...options, style: styled, redact })).toEqual(['[redacted]']);
  expect(renderMarkdown('\\[\nprivate-token\\foo\n\\]', { ...options, style: styled, redact: (text: string) =>
    text.replaceAll('  private-token\\foo', '[redacted]') })).toEqual(['[redacted]']);
});

test('one-line displays need exact delimiter runs and yield to code spans', () => {
  expect(render('$$$x$$')[0]).not.toMatch(/^ {2}/u);
  expect(render('$$x$$$')).toEqual(['$$x$$$']);
  expect(render('$$`x^2`$$')).toEqual(['$$`x^2`$$']);
  expect(render('\\[`a` \\alpha\\]')).toEqual(['[a \\alpha]']);
  expect(render('\\[x\\\\]')).toEqual(['[x\\]']);
  expect(render('\\[\\foo\\].')).toEqual(['  \\foo.']);
  expect(render('  $$ \\foo $$;')).toEqual(['    \\foo;']);
  expect(render('$$x$$.')).toEqual(['  x.']);
});

test('late closers are tracked per delimiter kind and consumed once each', () => {
  const block = (opener: string) => opener + '\n' + 'x\n'.repeat(200);
  const text = block('$$') + block('\\[') + '$$\nAfter the first closer\n\\]\nAfter the second closer\n$$\ny^2\n$$';
  const rows = render(text);
  expect(rows.filter(row => !/^ {2}x( x)*$/u.test(row))).toEqual(['After the first closer', 'After the second closer', '  y²']);
  expect(streamed(text, 64, offset => offset + 5)).toEqual(rows);
});

test('recognizes inline maths by the dollar rules without taking prices or shell text', () => {
  const line = (text: string) => render(text, 120)[0];
  expect(line('$0.40 and $1.20')).toBe('$0.40 and $1.20');
  expect(line('$4 / $20')).toBe('$4 / $20');
  expect(line('$x$ and $n^2$')).toBe('x and n²');
  expect(line('$$L$$ and $$d_k$$')).toBe('L and dₖ');
  expect(line('$5_000/$10_000')).toBe('$5_000/$10_000');
  expect(line('$' + '{HOME}$PATH')).toBe('$' + '{HOME}$PATH');
  expect(line('$x+y$ and $f(x)$')).toBe('$x+y$ and $f(x)$');
  expect(line('$$123$$ $$1,000.5$$ $$1+2$$ $$1-2$$')).toBe('$$123$$ $$1,000.5$$ 1+2 1-2');
  expect(line('$$ x $$ and $ x$')).toBe('$$ x $$ and $ x$');
  expect(line('$0.40 and $x \\to y$')).toBe('$0.40 and x → y');
  expect(line('`$$x$$` and $$x$$')).toBe('$$x$$ and x');
  expect(line('\\(\\foo\\) and $$\\bar{ab$$')).toBe('\\(\\foo\\) and $$\\bar{ab$$');
  expect(line('$$x$$ is the answer')).toBe('x is the answer');
  expect(line('$$ is the shell PID')).toBe('$$ is the shell PID');
  expect(line('\\[x')).toBe('[x');
  expect(render('- $$ x $$\n> \\[')).toEqual(['• $$ x $$']);
});

test('shell variable chains stay literal while scripted maths still converts', () => {
  const line = (text: string) => render(text, 120)[0];
  expect(line('Use $HOME_DIR/$USER_ID/$PATH')).toBe('Use $HOME_DIR/$USER_ID/$PATH');
  expect(line('Set $MY_VAR$ and $AB1_C$')).toBe('Set $MY_VAR$ and $AB1_C$');
  expect(line('$x_1$, $T_1$ and $x_{max}$')).toBe('x₁, T₁ and xₘₐₓ');
  expect(line('$AB_{c}$ and $AB_c^2$')).toBe('AB_c and AB_c²');
});

test('draws display maths blocks with the fence indent, wrapping and a dim raw fallback', () => {
  expect(render('Before\n\\[\nx^2 + y^2\n\\]\nAfter')).toEqual(['Before', '  x² + y²', 'After']);
  expect(render('  $$ \\frac{a}{b} $$.  \n\\[x\\],')).toEqual(['    a/b.', '  x,']);
  expect(render('\\[\nx^2')).toEqual(['  x²']);
  expect(render('- item\n  \\[\n  x^2\n  \\]\n- next')).toEqual(['• item', '    x²', '• next']);
  expect(render('\\[\na + b + c + d\n\\]', 20)).toEqual(['  a + b + c + d']);
  expect(render('\\[\na + b + c + d + e + f + g\n\\]', 20)).toEqual(['  a + b + c + d + e', '  + f + g']);
  expect(render('\\[\nA = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}\n\\]', 20))
    .toEqual(['  A = ⎡ 1  2 ⎤', '      ⎣ 3  4 ⎦']);
  expect(render('\\[\nA = \\begin{bmatrix} 11111 & 22222 \\\\ 3 & 4 \\end{bmatrix}\n\\]', 20))
    .toEqual(['  A = [11111 22222;', '  3 4]']);
  expect(render('$$\n| a |\n```\n$$\nafter')).toEqual(['  | a | ```', 'after']);
  expect(render('```\n\\[\nx\n\\]\n```')).toEqual(['  \\[', '  x', '  \\]']);
  expect(render('| A |\n| -- |\n| b |\n\\[\nx\n\\]')).toEqual(['┌───┐', '│ A │', '├───┤', '│ b │', '└───┘', '  x']);
  expect(renderMarkdown('  \\[\n  \\foo{x}\n    y\n  \\]\n$$\\foo$$.', { ...options, style: styled }))
    .toEqual(['    ' + colors.dim('\\foo{x}'), '    ' + colors.dim('  y'), '  ' + colors.dim('\\foo.')]);
  expect(renderMarkdown('\\[x^2\\]', { ...options, style: plainStyle })).toEqual(['  x²']);
});

test('thinking interrupts an open display block and converted maths is redacted', () => {
  expect(render('\\[\nx^2\n<think>secret\n\\]\n</think>after')).toEqual([
    '  x²', '· thinking hidden (use --reasoning to show it)', 'after',
  ]);
  const stream = renderer(64, false, text => text.replaceAll('abcdef', '[redacted]'));
  expect(stream.push('\\[\nabc\\text{def}\n\\]\n$abc\\text{def}$\n')).toEqual(['  [redacted]', '[redacted]']);
  expect(stream.end()).toEqual([]);
});

test('text-end draws and closes an open display block, while a boundary keeps it held', () => {
  const stream = renderer();
  expect(stream.push('Intro\n\\[\nx^2')).toEqual(['Intro']);
  expect(stream.holding).toBe('maths');
  expect(stream.boundary()).toEqual([]);
  expect(stream.push('\n+ y')).toEqual([]);
  expect(stream.holding).toBe('maths');
  expect(stream.textEnd()).toEqual(['  x² + y']);
  expect(stream.holding).toBeUndefined();
  expect(stream.push('\\]\n| A |\n')).toEqual([']']);
  expect(stream.holding).toBe('table');
  expect(stream.end()).toEqual(['| A |']);
});

test('a display block at its limit is drawn and its late closer is consumed once', () => {
  const block = '$$\n' + Array.from({ length: 205 }, (_, i) => 'x_{' + i + '}').join('\n') + '\nprose\n$$\nnext\n$$\ny^2\n$$';
  const rows = render(block, 120);
  expect(rows.slice(-8)).toEqual(['x_{200}', 'x_{201}', 'x_{202}', 'x_{203}', 'x_{204}', 'prose', 'next', '  y²']);
  const head = rows.slice(0, -8);
  expect(head.every(row => row.startsWith('  x'))).toBe(true);
  expect(head.join(' ').split(/ +/u).filter(Boolean)).toHaveLength(200);
  expect(head.at(-1)).toMatch(/x₁₉₉$/u);
  expect(streamed(block, 120, offset => offset + 7)).toEqual(rows);
  const long = '\\[\n' + 'a'.repeat(32_000) + '\nb\n\\]\nafter';
  const drawn = render(long);
  expect(drawn).toEqual(['  ' + 'a'.repeat(32_000), 'b', 'after']);
});

function parts(texts: string[], width: number, next?: (offset: number) => number) {
  const stream = renderer(width);
  const rows: string[] = [];
  for (const text of texts) {
    for (let start = 0; start < text.length;) {
      const end = next ? next(start) : text.length;
      rows.push(...stream.push(text.slice(start, end)));
      start = end;
    }
    rows.push(...stream.textEnd());
  }
  return rows.concat(stream.end());
}

test('whole and split rendering match with text-end at the same part boundaries', () => {
  let seed = 8231;
  const argon = fixtures.find(([name]) => name === 'gemini-4-argon')![1];
  const samples = [
    ['Intro\n\\[\nx^2', '+ y\n\\]\nafter $$d_k$$', '| A |\n| -- |\n| $$\\alpha$$ |'],
    [argon.slice(0, 2_500), argon.slice(2_500)],
    ['- [x] done\n1. [ ] todo\n$$\n\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', '$$\n<think>x</think>\\[y\\]'],
  ];
  for (const texts of samples) {
    for (const width of [20, 64, 99]) {
      const expected = parts(texts, width);
      for (let run = 0; run < 5; run++) {
        expect(parts(texts, width, offset => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return offset + 1 + seed % 23;
        })).toEqual(expected);
      }
    }
  }
});

test('draws task list boxes in place of bullets and after ordered markers', () => {
  expect(render('- [x] done\n- [ ] todo\n  * [X] nested\n1. [X] first\n2) [ ] second\n- [x]\n- [y] other'))
    .toEqual(['☑ done', '☐ todo', '  ☑ nested', '1. ☑ first', '2) ☐ second', '• [x]', '• [y] other']);
  expect(render('- [ ] one two three four five', 12)).toEqual(['☐ one two', '  three four', '  five']);
  expect(render('12. [x] alpha beta gamma', 16)).toEqual(['12. ☑ alpha beta', '      gamma']);
  expect(render('123456789012345678. [X] text and more', 20)).toEqual(['12345678901234… ☑ text', '                  and', '                  more']);
});

test('the Argon probe converts its maths at width 99 and keeps code, prices and tables', () => {
  const argon = fixtures.find(([name]) => name === 'gemini-4-argon')![1];
  const rows = render(argon, 99);
  expect(rows.filter(row => /\\(?:frac|sqrt|mathcal|left|cdots)/u.test(row))).toEqual([]);
  expect(rows).toContain('   ◦ Unordered sub-item B with inline math: O(N log N)');
  expect(rows.slice(rows.indexOf('3. Checklist / Task list:') + 1).slice(0, 3)).toEqual([
    '   ☑ Connect CLI wrapper to portal API', '   ☑ Fix inline backtick and table rendering',
    '   ☐ Handle streaming LaTeX blocks gracefully',
  ]);
  expect(rows).toContain('│ →      │  \\rightarrow   │ Maps to / Redirects │');
  expect(rows).toContain('│ ≈      │    \\approx     │ Approximately equal │');
  expect(rows).toContain('│ Σᵢ₌₁ⁿ  │ \\sum_{i=1}^{n} │           Summation │');
  const wide = rows.filter(row => row.startsWith('│ g') || row.startsWith('│ c'));
  expect(wide.map(row => row.split('│')[3]!.trim())).toEqual(['$4 / $20', '$4 / $20', '$3 / $15', '$2 / $10']);
  expect(wide.map(row => row.split('│')[5]!.trim())).toEqual(['Θ(n²)', 'O(n log n)', 'Ω(n)', 'O(1)']);
  expect(rows.filter(row => /^[┌└]/u.test(row))).toHaveLength(4);
  const prose = rows.map(row => row.trim()).join(' ');
  for (const text of ['sequence length L,', 'Attention(Q, K, V) = softmax(QKᵀ/√dₖ)V', 'dₖ is the head',
    'α, β, γ, Δ, λ, π', 'A ⇒ B ↔ C', '$$math$$ inside it?', 'Inline Math ($$...$$):', 'Block Math (\\[ ... \\]):']) {
    expect(prose).toContain(text);
  }
  // The named-function exception keeps the space in \log P.
  expect(rows).toContain('  Lₜₒₜₐₗ(θ) = -1/N Σᵢ₌₁ᴺ log P(yᵢ | xᵢ; θ) + λ ‖θ‖₂²');
  const jacobian = rows.indexOf('  J_f(x) = ⎢ ⋮        ⋱  ⋮       ⎥');
  expect(rows.slice(jacobian - 1, jacobian + 2)).toEqual([
    '           ⎡ ∂f₁/∂x₁  ⋯  ∂f₁/∂xₙ ⎤', '  J_f(x) = ⎢ ⋮        ⋱  ⋮       ⎥', '           ⎣ ∂fₘ/∂x₁  ⋯  ∂fₘ/∂xₙ ⎦',
  ]);
  expect(rows).toContain('      """Test docstring with `backticks` and $$math$$ inside a code block."""');
  expect(rows).toContain('  +    text = re.sub(r"\\$\\$(.+?)\\$\\$", render_latex_inline, text)');
});

test('the other probes convert their maths and keep prices and fenced shell text', () => {
  const probe = (name: string) => render(fixtures.find(([fixture]) => fixture === name)![1], 120).map(row => row.trim()).join(' ');
  const haiku = probe('claude-haiku-5-5');
  expect(haiku).toContain('f(x) → 0');
  expect(haiku).toContain('x → ∞');
  expect(haiku).toContain('$0.40 and $1.20');
  expect(haiku).toContain('archive_$(date +%Y%m%d).tar.gz');
  const deepseek = probe('deepseek-v4-1-flash');
  expect(deepseek).toContain('ηₜ → ηₘᵢₙ');
  expect(deepseek).toContain('$0.40 per user per month, while the pro tier jumps to $1.20.');
  expect(deepseek).toContain('"rotation complete at $(date -u +%Y-%m-%dT%H:%M:%SZ)"');
  const flash = probe('gemini-3.5-flash-lite');
  expect(flash).toContain('α → β');
  expect(flash).toContain('$0.40 per call');
  expect(flash).toContain('$1.20 per call');
  const rows = (name: string) => render(fixtures.find(([fixture]) => fixture === name)![1], 120);
  expect(rows('gemini-3.5-flash-lite')).toContainEqual(
    expect.stringMatching(/^ {2}curl -X POST "https:\/\/api\.example\.com\/v1\/deployments\/production\/trigger" -H /u));
  expect(rows('gpt-6-luna')).toContainEqual(expect.stringMatching(/^ {2}find \.\/src -type f -name '\*\.py' -print0 \| xargs /u));
  expect(probe('gpt-6-luna')).toContain('The state transition is x → y.');
  expect(probe('gpt-6-luna')).toContain('$0.40 and $1.20');
});

test('streams large prose, tables, Thai repetitions and unmatched brackets one character at a time within ten seconds', () => {
  const text = 'word '.repeat(40_000) + '\n| ID | Text |\n| ---: | --- |\n' +
    Array.from({ length: 300 }, (_, i) => '| ' + i + ' | a row for the benchmark |\n').join('') +
    'คำ ๆ '.repeat(4_000) + '\n' + '$$x$$ '.repeat(5_000) + '\n' +
    Array.from({ length: 200 }, () => '\\[\n' + 'x_1 + \\frac{a}{b} \\\\\n'.repeat(10) + '\\]\n').join('') +
    // Render 1.2a: 200 ruled 10×10 arrays drawn as boxes, and 5,000 inline spans with operator spacing.
    Array.from({ length: 200 }, () => '\\[\n\\begin{array}{c|ccccccccc}\n\\hline\n' + 'a&b&c&d&e&f&g&h&i&j \\\\ \\hline\n'.repeat(10) +
      '\\end{array}\n\\]\n').join('') + '$\\Delta x \\le \\theta$ '.repeat(5_000) + '\n' +
    // Ragged matrices: 1,200 cells then 1,199 one-cell rows, and the 5,000 by 5,000 shape under the size limit.
    [1_200, 5_000].map(cells => 'matrix ' + cells + '\n\\[\n\\begin{bmatrix}' + 'x&'.repeat(cells - 1) + 'x' +
      '\\\\x'.repeat(cells - 1) + '\\end{bmatrix}\n\\]\nend ' + cells + '\n').join('') +
    '['.repeat(20_000);
  const stream = renderer();
  const rows: string[] = [];
  const start = performance.now();
  for (const character of text) rows.push(...stream.push(character));
  rows.push(...stream.end());
  expect(performance.now() - start).toBeLessThan(10_000);
  // The maths converted rather than falling back or vanishing.
  expect(rows.filter(row => /^x( x)*$/u.test(row)).join(' ').split(' ')).toHaveLength(5_000);
  expect(rows.filter(row => row === '  x₁ + a/b')).toHaveLength(2_000);
  expect(rows.filter(row => row === '  a │ b  c  d  e  f  g  h  i  j')).toHaveLength(2_000);
  expect(rows.filter(row => row === '  ──┼──────────────────────────')).toHaveLength(2_200);
  expect(rows.filter(row => row.includes('Δx')).join(' ').match(/Δx ≤ θ/gu)).toHaveLength(5_000);
  for (const cells of [1_200, 5_000]) {
    const matrix = rows.slice(rows.indexOf('matrix ' + cells) + 1, rows.indexOf('end ' + cells));
    expect(matrix.every(row => row.startsWith('  '))).toBe(true);
    expect(matrix.map(row => row.slice(2)).join(' ')).toBe('[' + Array(cells).fill('x').join(' ') + '; x'.repeat(cells - 1) + ']');
  }
}, 12_000);
