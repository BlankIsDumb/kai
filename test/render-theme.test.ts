
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ChatRenderer } from '../src/chat/render.js';
import { createHelpProgram } from '../src/cli-help.js';
import { KaiError } from '../src/errors.js';
import { emptyResult, Output } from '../src/output.js';
import { renderHistory } from '../src/render/history.js';
import { renderMarkdown, stripControls } from '../src/render/markdown.js';
import { nearestXterm, themes, themeStyle } from '../src/render/theme.js';
import { displayWidth, plainStyle } from '../src/render/width.js';

const tty = { isTTY: true };
const sgr = /\x1b\[[0-9;]*m/g;
const fg = (rgb: string, text: string) => '\x1b[38;2;' + rgb + 'm' + text + '\x1b[39m';
const fixture = (name: string) => readFileSync(new URL('../docs/fixtures/render-' + name + '.md', import.meta.url), 'utf8');
const options = { width: 90, reasoning: false, hint: '--reasoning' };

beforeEach(() => vi.stubEnv('NO_COLOR', undefined));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('basic preserves the Argon heading, rule, boxed table, fenced code and quote bytes', () => {
  const style = themeStyle('basic', tty);
  const rows = renderMarkdown(fixture('gemini-4-argon'), { ...options, style });
  expect(rows).toContain('\x1b[1mHeading 1: CLI Renderer Stress Test\x1b[22m');
  expect(rows).toContain('\x1b[2m' + '─'.repeat(40) + '\x1b[22m');
  expect(rows).toContain('┌────────┬────────────────┬─────────────────────┐');
  expect(rows).toContain('\x1b[33m  import asyncio\x1b[39m');
  expect(rows).toContain('\x1b[2m│ │ \x1b[22m\x1b[33minline_code\x1b[39m inside a quote block.');
  const latex = renderMarkdown(fixture('gemini-4-argon-latex'), { ...options, style });
  expect(latex).toContain('\x1b[1m1. The Currency vs. Math Ambiguity Test (False Positive Traps)\x1b[22m');
});

test('default depth 24 paints Markdown roles and preserves wrapping and widths', () => {
  const text = fixture('gemini-4-argon');
  const painted = renderMarkdown(text, { ...options, style: themeStyle('default', tty) });
  const plain = renderMarkdown(text, { ...options, style: plainStyle });
  expect(painted.map(stripControls)).toEqual(plain);
  expect(painted.map(row => displayWidth(stripControls(row)))).toEqual(plain.map(displayWidth));
  const output = painted.join('\n');
  for (const sample of [
    '\x1b[1m' + fg('255;198;88', 'Heading 1: CLI Renderer Stress Test') + '\x1b[22m',
    '\x1b[1mbold text\x1b[22m', '\x1b[3mitalic text\x1b[23m',
    '\x1b[9m' + fg('184;161;201', 'strikethrough') + '\x1b[29m',
    fg('196;239;217', '  import asyncio'), fg('116;107;174', '│ │ '),
    fg('116;107;174', '│'), fg('167;136;217', '1.'),
    '\x1b[4m' + fg('114;137;218', 'https://ai.kmitl.ac.th') + '\x1b[24m',
  ]) expect(output).toContain(sample);
  const math = renderMarkdown('$$x^2$$\nBare https://example.test.', {
    ...options, style: themeStyle('default', tty),
  });
  expect(math).toEqual(['  ' + fg('147;180;221', 'x²'),
    'Bare \x1b[4m' + fg('114;137;218', 'https://example.test') + '\x1b[24m.']);
});

test('light palette, xterm cube and greys, lower-index ties and depth fallback', () => {
  expect(themeStyle('light', tty).heading('x')).toBe('\x1b[1m' + fg('164;113;40', 'x') + '\x1b[22m');
  expect(themeStyle('default', { ...tty, getColorDepth: () => 8 }).heading('x')).toBe('\x1b[1m\x1b[38;5;221mx\x1b[39m\x1b[22m');
  expect(nearestXterm([8, 8, 8])).toBe(232);
  expect(nearestXterm([0, 0, 115])).toBe(17);
  for (const theme of themes) for (const depth of [1, 4]) {
    expect(themeStyle(theme, { ...tty, getColorDepth: () => depth }).code('x')).toBe('\x1b[33mx\x1b[39m');
  }
});

test('palette C applies mint user text, neutral dim text and non-bold gold notices', () => {
  const dark = themeStyle('default', tty);
  expect(dark.user('x')).toBe(fg('196;239;217', 'x'));
  expect(dark.dim('x')).toBe(fg('143;150;158', 'x'));
  expect(dark.notice('x')).toBe(fg('255;198;88', 'x'));
  const light = themeStyle('light', tty);
  expect(light.user('x')).toBe(fg('59;139;104', 'x'));
  expect(light.dim('x')).toBe(fg('95;102;112', 'x'));
  expect(light.notice('x')).toBe(fg('164;113;40', 'x'));
  expect(themeStyle('basic', tty).notice('x')).toBe('\x1b[33mx\x1b[39m');
  vi.stubEnv('NO_COLOR', '');
  expect(themeStyle('default', tty).notice('x')).toBe('x');
});

function chat(outTTY: boolean, errTTY: boolean) {
  const stdin = new PassThrough();
  const stdout = Object.assign(new PassThrough(), { isTTY: outTTY, columns: 40 });
  const stderr = Object.assign(new PassThrough(), { isTTY: errTTY });
  const log = { out: '', err: '' };
  stdout.on('data', data => { log.out += data; });
  stderr.on('data', data => { log.err += data; });
  return { render: new ChatRenderer({ stdin, stdout, stderr }, text => text, false, true), log };
}

test.each([[true, true], [true, false], [false, true], [false, false]])(
  'default chat and history use their respective gates (stdout %s, stderr %s)', (outTTY, errTTY) => {
    const { render, log } = chat(outTTY, errTTY);
    const thread = { id: 'fixture-thread', title: 'Fixture', updatedAt: 0, createdAt: 0, isLive: false };
    const user = { id: 'fixture-user', role: 'user', createdAt: 0, parts: [{ type: 'text', text: 'prompt' }] } as const;
    render.out(renderHistory(thread, [{ ...user, parts: [...user.parts] }], {
      now: new Date(0), terminal: { width: 39, hint: '--reasoning', style: render.terminalStyle },
    }).join('\n'));
    expect(log.out).toContain(outTTY ? fg('196;239;217', '▌') : '▌');
    expect(render.status('status')).toBe(outTTY ? fg('143;150;158', 'status') : 'status');
    render.beginAnswer('model', false);
    render.event({ type: 'text', delta: 'answer\n' });
    render.endAnswer();
    render.note('note');
    expect(log.out).toContain(outTTY ? fg('143;150;158', '── model ' + '─'.repeat(30)) : '── model');
    expect(log.err).toContain(errTTY ? fg('143;150;158', 'note') : 'note');
    expect(log.out.includes('\x1b[38;')).toBe(outTTY);
    expect(log.err.includes('\x1b[38;')).toBe(errTTY);
  },
);

test('diagnostics distinguish explicit roles and keep the Output footer and machine output plain', () => {
  const { render, log } = chat(false, true);
  render.diagnostic('kai: failure', 'error');
  render.warn('warning');
  render.diagnostic('kai: plain');
  expect(log.err).toBe(fg('232;111;110', 'kai: failure') + '\n' + fg('242;144;103', 'kai: warning') + '\nkai: plain\n');
  const original = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    const output = new Output({ theme: 'light', json: true });
    output.fail(new KaiError('USAGE', 'test\x1b'));
    expect(err.mock.calls[0]?.[0]).toBe(fg('210;80;80', 'kai: test ') + '\n');
    expect(String(out.mock.calls[0]?.[0])).not.toContain('\x1b');
    new Output({ theme: 'light' }).finish({ ...emptyResult(), text: 'answer' });
    expect(err.mock.calls[1]?.[0]).toMatch(/^— [^\x1b]+\n$/u);
  } finally {
    if (original) Object.defineProperty(process.stderr, 'isTTY', original);
    else Reflect.deleteProperty(process.stderr, 'isTTY');
  }
});

test('an empty NO_COLOR disables every theme while chat can still emit cursor control', () => {
  vi.stubEnv('NO_COLOR', '');
  for (const theme of themes) expect(renderMarkdown('# heading\n- **bullet**', {
    ...options, style: themeStyle(theme, tty),
  })).toEqual(['heading', '• bullet']);
  const { render, log } = chat(true, true);
  render.startSpinner('progress', true);
  render.stopSpinner();
  render.warn('warning');
  expect(log.err).toContain('\x1b[K');
  expect(log.err).not.toMatch(sgr);
});

test('Commander children inherit the help hooks before the theme is loaded', () => {
  let help = '';
  const theme = { value: 'basic' } as { value: 'basic' | 'default' };
  const root = createHelpProgram(theme, { stdout: tty, stderr: {}, writeOut: text => { help = text; } }).name('kai');
  const child = root.command('fixture <name>').description('plain description').option('--flag', 'plain flag');
  child.outputHelp();
  const basic = help;
  expect(basic).toContain('Usage: kai fixture [options] <name>');
  expect(basic).not.toMatch(sgr);
  theme.value = 'default';
  child.outputHelp();
  expect(stripControls(help)).toBe(basic);
  expect(help).toContain('\x1b[1m' + fg('255;198;88', 'Usage:') + '\x1b[22m');
  expect(help).toContain(fg('196;239;217', '--flag'));
  expect(help).toContain(fg('196;239;217', 'fixture'));
  expect(help).toContain('plain flag\n');
  expect(root.configureOutput().getOutHasColors?.()).toBe(true);
  expect(root.configureOutput().getErrHasColors?.()).toBe(false);
});
