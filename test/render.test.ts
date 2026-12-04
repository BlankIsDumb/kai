import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createColors } from 'picocolors';
import { expect, test } from 'vitest';
import { Http } from '../src/api/http.js';
import { ChatStream, type ChatEvent } from '../src/api/sse.js';
import { SessionStore } from '../src/auth/cookies.js';
import { renderMarkdown, stripControls } from '../src/render/markdown.js';
import { StreamRenderer } from '../src/render/stream.js';
import { answerHeader, breakTokens, displayWidth, graphemeWidth, plainStyle, renderEnabled, usableWidth } from '../src/render/width.js';

const hint = '--reasoning';
const options = { width: 64, style: plainStyle, reasoning: false, hint };
const colors = createColors(true);
const styled = { ...colors, code: colors.yellow, user: colors.cyan };
const renderer = (width = 64, reasoning = false, redact?: (text: string) => string) =>
  new StreamRenderer({ ...options, width: () => width, reasoning, redact });
const render = (text: string, width = 64) => renderMarkdown(text, { ...options, width });
const fixtures = ['claude-haiku-5-5', 'deepseek-v4-1-flash', 'gemini-3.5-flash-lite', 'gpt-6-luna', 'long-url']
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

test('hangs wrapped indented prose under the list item text and caps indentation', () => {
  expect(render('1. Install it:\n   Run this in a shell, then check the version.', 24)).toEqual([
    '1. Install it:', '   Run this in a shell,', '   then check the', '   version.',
  ]);
  expect(render('          one two three', 12)).toEqual(['    one two', '    three']);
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
    .toEqual(['$0.40 and x → y; →; x² × y_3; η_t → η_min']);
  expect(render(String.raw`$0.40 and $1.20; \(\frac{x_1}{y_2}\); $$\unknown$$; \(\text{hi}\,\mathrm{ok}\)`))
    .toEqual([String.raw`$0.40 and $1.20; \(\frac{x_1}{y_2}\); $$\unknown$$; hi ok`]);
  expect(render('$$\nx\n$$')).toEqual(['$$', 'x', '$$']);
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

function allowsOverflow(row: string, painted: string, width: number, code: Set<string>) {
  if (code.has(row) && painted === colors.yellow(row)) return true;
  const tokens = breakTokens(row);
  return tokens.length === 1 && tokens[0]!.width > width;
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
    expect(rows.filter(row => /^[┌└├│]/u.test(row)).every(row => displayWidth(row) <= width)).toBe(true);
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

test('streams large prose, tables, Thai repetitions and unmatched brackets one character at a time within ten seconds', () => {
  const text = 'word '.repeat(40_000) + '\n| ID | Text |\n| ---: | --- |\n' +
    Array.from({ length: 300 }, (_, i) => '| ' + i + ' | a row for the benchmark |\n').join('') +
    'คำ ๆ '.repeat(4_000) + '\n' + '['.repeat(20_000);
  const stream = renderer();
  const start = performance.now();
  for (const character of text) stream.push(character);
  stream.end();
  expect(performance.now() - start).toBeLessThan(10_000);
}, 12_000);
