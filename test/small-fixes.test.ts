import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { Http } from '../src/api/http.js';
import { SessionStore, SITE } from '../src/auth/cookies.js';
import { ChatRenderer } from '../src/chat/render.js';
import { emptyCheckResult, emptyResult, Output } from '../src/output.js';
import { checkSidecar } from '../src/util/check-answer.js';
import { appendHistory, readHistory, type HistoryRow } from '../src/util/history.js';
import { reviewSidecar } from '../src/util/review.js';

const makeHttp = () => new Http(new SessionStore('unused'), new AbortController().signal);

test.each([['fragment', '{"broken":'], ['terminated', '{"earlier":true}\n'], ['empty', ''], ['missing', null]])(
  'history appends a complete row after a %s file', async (_name, before) => {
    const dir = await mkdtemp(join(tmpdir(), 'kai-history-fixture-'));
    try {
      const path = join(dir, 'history.jsonl');
      const row = { cmd: 'ask', model: 'fake-model' } as HistoryRow;
      if (before !== null) await writeFile(path, before);
      await appendHistory(path, row);
      const prefix = before === '{"broken":' ? before + '\n' : before ?? '';
      expect(await readFile(path, 'utf8')).toBe(prefix + JSON.stringify(row) + '\n');
      expect((await readHistory(path)).at(-1)).toEqual(row);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.each(['stdout result', 'NDJSON text', 'review sidecar', 'check sidecar'] as const)(
  '%s escapes DEL and C1 without changing parsed text', path => {
    const text = 'fake\x7f\x85\x9btext';
    let printed = '';
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { printed += String(chunk); return true; });
    try {
      if (path === 'stdout result') new Output({ json: true, quiet: true }).finish({ ...emptyResult(), text });
      if (path === 'NDJSON text') {
        const output = new Output({ streamJson: true, quiet: true });
        output.event({ type: 'text', delta: text });
        output.event({ type: 'text-end' });
      }
      if (path === 'review sidecar') printed = reviewSidecar({ ...emptyResult(true), text }, value => value);
      if (path === 'check sidecar') printed = checkSidecar({ ...emptyCheckResult(), text }, value => value);
    } finally {
      out.mockRestore();
    }
    expect(printed).not.toMatch(/[\x7f-\x9f]/);
    expect(printed).toContain('fake\\u007f\\u0085\\u009btext');
    expect(JSON.parse(printed)[path === 'NDJSON text' ? 'delta' : 'text']).toBe(text);
  },
);

test.each(['&aMp;', '&#38;', '&#00038;', '&#x26;', '&#X00026;', '%26'])(
  'redacts a whole signed URL with a %s separator', separator => {
    const url = 'https://storage.test/fake?algo=fake' + separator + 'x-GoOg-SiGnAtUrE=fake';
    expect(makeHttp().redact('before ' + url + ' after')).toBe('before [redacted] after');
  },
);

test('leaves a normal URL containing &amp; visible', () => {
  const url = 'https://storage.test/fake?one=1&amp;two=2';
  expect(makeHttp().redact(url)).toBe(url);
});

test.each([
  'https://docs.test/manual/%26X-Amz-Signature=example',
  'https://docs.test/manual/&amp;X-Amz-Signature=example?view=full',
  'https://docs.test/manual?view=full#example%26X-Amz-Signature=fake',
  'https://docs.test/manual#example?view=full%26X-Amz-Signature=fake',
])('leaves an escaped signature outside the query visible (%s)', url => {
  expect(makeHttp().redact(url)).toBe(url);
});

test('redacts an escaped signature after a numeric HTML separator in the query', () => {
  const url = 'https://storage.test/fake?one=1&#00038;two=2%26X-Amz-Signature=fake';
  expect(makeHttp().redact(url)).toBe('[redacted]');
});

const cases: [string, string, string[], string?][] = [
  ['whole secret', 'fake-token', ['fake-token']],
  ['secret inside a word', 'prefake-tokenpost and done', ['fake-token']],
  ['self overlap', 'ababab done', ['abab']],
  ['same-word overlap', 'abcdef done', ['abc', 'bcdef']],
  ['overlap across punctuation', 'fake-token-next done', ['fake-token', 'token-next']],
  ['signed URL', 'https://storage.test/fake?X-Amz-Signature=fake next', []],
  ['upload key', 'attachments/fake-user/123-00000000-0000-0000-0000-000000000000-fake.txt next', []],
  ['secret joined after stripping NUL', 'fake-\x00token next', ['fake-token']],
  ['secret with a literal NUL', 'fake-\x00token next', ['fake-\x00token']],
  ['secret joined after stripping CR', 'fake-\rtoken next', ['fake-token']],
  ['secret with a space', 'before fake token\tother\nfake token end', ['fake token']],
  ['secret with a tab', 'before fake\ttoken tail', ['fake\ttoken']],
  ['jar-only cookie with a space', 'before "fake token" after', [], 'fixture="fake token"; Secure; Path=/'],
  ['no secrets', 'plain text\tand a line\nwith a tail', []],
];

test.each(['ask raw', 'chat raw', 'NDJSON'] as const)('%s matches whole-text redaction at every delta split', path => {
  const redirects = vi.spyOn(process.stdout, 'write');
  try {
    for (const [name, text, secrets, cookie] of cases) {
      const http = makeHttp();
      for (const secret of secrets) http.hide(secret);
      if (cookie) http.session.jar.setCookieSync(cookie, SITE);
      const redact = http.redact.bind(http);
      const expected = path === 'NDJSON' ? redact(text) :
        redact(redact(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''));
      if (cookie) expect(expected).toBe('before [redacted] after');
      const stream = (deltas: string[]) => {
        let stdout = '';
        redirects.mockImplementation(chunk => { stdout += String(chunk); return true; });
        const io = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
        io.stdout.on('data', chunk => { stdout += String(chunk); });
        const output = path === 'chat raw' ? new ChatRenderer(io, redact, true) :
          new Output({ streamJson: path === 'NDJSON', quiet: true }, redact, () => http.redactionNeedsLines());
        if (output instanceof ChatRenderer) output.beginAnswer('fake-model', false, () => http.redactionNeedsLines());
        for (const delta of deltas) output.event({ type: 'text', delta });
        output.event({ type: 'text-end' });
        output.endAnswer();
        return path === 'NDJSON' ? stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line).delta).join('') : stdout;
      };
      for (let split = 0; split <= text.length; split++) {
        expect(stream([text.slice(0, split), text.slice(split)]), name + ' split ' + split).toBe(expected);
      }
      for (const [first, second] of [[1, 3], [2, 5], [4, 8]]) {
        expect(stream([text.slice(0, first), text.slice(first, second), text.slice(second)]), name).toBe(expected);
      }
    }
  } finally {
    redirects.mockRestore();
  }
});

test('held raw text prints once before tool and warning lines', () => {
  const writes: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { writes.push(String(chunk)); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { writes.push(String(chunk)); return true; });
  const tool = { type: 'tool', name: 'fake-tool', input: null, output: null } as const;
  try {
    const output = new Output({});
    output.event({ type: 'text', delta: 'held' });
    expect(writes).toEqual([]);
    output.event(tool);
    output.event({ type: 'text', delta: 'tail' });
    output.event({ type: 'warning', message: 'fake warning' });
    output.endAnswer();
    expect(writes).toEqual(['held', '\n', '· fake-tool\n', 'tail', '\n', 'kai: fake warning\n']);
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
});
