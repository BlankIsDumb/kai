import { codeRanges, drawTable, escaped, splitCells, tableAlignment, type Alignment } from './table.js';
import { texToLines } from './tex.js';
import { displayWidth, ellipsize, paint, rowText, span, wrap, type Row, type Style, type StyleName } from './width.js';

export type Redact = (text: string) => string;
const identity: Redact = text => text;
export const stripControls = (text: string) => text.replace(
  /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '',
);
export const cleanLine = (text: string, redact: Redact = identity) =>
  redact(stripControls(redact(text)).replaceAll('\t', '    '));
export const sourceLines = (text: string) => text.replace(/\r\n?/g, '\n').split('\n');
export const safeMetadata = (text: string, redact: Redact = identity) =>
  redact(stripControls(redact(text).replace(/\r\n?/g, '\n')).replace(/[\n\t\u2028\u2029]/g, ' '));
export const unquote = (title: string) => title.replace(/^(?:"([\s\S]*)"|“([\s\S]*)”)$/, (_match, straight, curly) => straight ?? curly);

type Inline = { start: number; end: number; row: Row };
type Emphasis = Inline & { styles: StyleName[]; close?: boolean };
type Delimiter = { start: number; token: string; codeIndex: number; close?: number };
const wordCharacter = /[\p{L}\p{N}\p{M}]/u;

function inlineSpans(text: string, links = true): Row {
  const code = codeRanges(text);
  const delimiters: Delimiter[] = [];
  let offset = 0;
  // Scan only the gaps between code spans. Brackets and math delimiters in
  // code never become candidates, even for openers earlier on the line.
  for (let codeIndex = 0; codeIndex <= code.length; codeIndex++) {
    const range = code[codeIndex];
    for (const match of text.slice(offset, range?.start).matchAll(/\\[()]|\$\$?|\[|\]|\\[!-\/:-@[-`{-~]/g)) {
      delimiters.push({ start: offset + match.index, token: match[0], codeIndex });
    }
    if (range) {
      delimiters.push({ start: range.start, token: '`', codeIndex });
      offset = range.end;
    }
  }
  // Cache the nearest viable closer for each opener. Failed candidates can
  // leave the next opener available without searching the same suffix again.
  const closes = new Map<string, number>();
  for (let index = delimiters.length - 1; index >= 0; index--) {
    const item = delimiters[index]!;
    const { start, token } = item;
    if (token === '\\(') item.close = closes.get('\\)');
    else if (token === '[') item.close = closes.get(']');
    else if (token === '$' || token === '$$') {
      item.close = closes.get(token);
      if (text[start - 1] !== '$' && text[start + token.length] !== '$') closes.set(token, start);
    } else if (token === ']' || token === '\\)') closes.set(token, start);
  }

  // Preserve literal syntax for rejected maths or an unbalanced link, while
  // still styling the content of any code spans those candidates surround.
  const literal = (start: number, end: number, codeIndex: number): Row => {
    const row: Row = [];
    for (let index = codeIndex; code[index] && code[index]!.start < end; index++) {
      const range = code[index]!;
      if (range.end <= start) continue;
      row.push(span(text.slice(start, range.start + range.length)),
        span(text.slice(range.start + range.length, range.end - range.length), 'code'));
      start = range.end - range.length;
    }
    row.push(span(text.slice(start, end)));
    return row;
  };

  const atoms: Inline[] = [];
  const special = /[\\^_]/g;
  let nextSpecial = -1;
  const shell = /[A-Z]{2}[A-Z0-9]*_/y;
  const command = /[\\^{]/g;
  let nextCommand = -1;
  for (const { start, token, codeIndex, close } of delimiters) {
    if (start < (atoms.at(-1)?.end ?? 0)) continue;
    const after = start + token.length;
    if (token === '`') {
      const range = code[codeIndex]!;
      atoms.push({ start, end: range.end, row: [span(text.slice(start + range.length, range.end - range.length), 'code')] });
    } else if (token === '\\(' || token === '$' || token === '$$') {
      if (close === undefined) continue;
      if (token === '$') {
        // Price candidates can share a distant closer. Move the search for
        // \ ^ _ forward only when the opener passes its last result.
        if (nextSpecial < after) {
          special.lastIndex = after;
          nextSpecial = special.exec(text)?.index ?? Infinity;
        }
        // The closer is the next $, with a non-space before it and no digit after it.
        const letter = close - after <= 2 && /^\p{L}$/u.test(text.slice(after, close));
        if (/\s/u.test(text[after] ?? '') || text[after] === '{' || /\s/u.test(text[close - 1] ?? '') ||
          /[0-9]/.test(text[close + 1] ?? '') || nextSpecial >= close && !letter) continue;
        // A shell variable chain such as $HOME_DIR/$USER_ID stays literal: content that
        // starts /^[A-Z]{2,}[A-Z0-9]*_/ and holds none of \ ^ {. Openers can share a
        // distant closer, so the search for \ ^ { moves forward like the one above.
        shell.lastIndex = after;
        if (shell.test(text)) {
          if (nextCommand < after) {
            command.lastIndex = after;
            nextCommand = command.exec(text)?.index ?? Infinity;
          }
          if (nextCommand >= close) continue;
        }
      } else if (token === '$$') {
        if (/\s/u.test(text[after] ?? '') || /\s/u.test(text[close - 1] ?? '') || /^[0-9.,]*$/.test(text.slice(after, close))) continue;
      }
      const end = close + token.length;
      const lines = (code[codeIndex]?.start ?? end) < close ? undefined : texToLines(text.slice(after, close), false);
      atoms.push({ start, end, row: lines ? [span(lines[0]!.text, 'math')]
        : literal(start, end, codeIndex).map(piece => span(piece.text, 'math', ...(piece.styles ?? []))) });
    } else if (token === '[' && links) {
      if (close === undefined || text[close + 1] !== '(') continue;
      const label = close;
      let urlCode = codeIndex;
      while (code[urlCode] && code[urlCode]!.end <= label) urlCode++;
      let level = 1;
      let end = label + 2;
      for (; end < text.length && level; end++) {
        if (end === code[urlCode]?.start) end = code[urlCode++]!.end - 1;
        else if (text[end] === '(') level++;
        else if (text[end] === ')') level--;
      }
      if (level) {
        atoms.push({ start, end, row: literal(start, end, codeIndex) });
        continue;
      }
      const url = text.slice(label + 2, end - 1);
      const name = text.slice(after, label);
      const image = text[start - 1] === '!' && !escaped(text, start - 1);
      const destination = literal(label + 2, end - 1, codeIndex);
      const title = image ? literal(start, label + 1, codeIndex) : inlineSpans(name, false);
      atoms.push({ start: image ? start - 1 : start, end, row: !image && name === url ? destination
        : [...title, span(' ('), ...destination, span(')')] });
    } else if (token.startsWith('\\')) {
      atoms.push({ start, end: after, row: [span(token.slice(1))] });
    }
  }

  // Pair emphasis only outside code, maths, links and escapes. Unmatched markers are left in the source.
  const markers: Emphasis[] = [];
  const open: { token: string; index: number }[] = [];
  let atom = 0;
  for (const match of text.matchAll(/\*+|_+|~+/g)) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;
    while (atoms[atom] && atoms[atom]!.end <= start) atom++;
    // A run may start at an escaped marker and still have a valid delimiter after it.
    const claimed = atoms[atom];
    const first = claimed && claimed.start <= start ? claimed.end : start;
    const marker = text.slice(first, end);
    if (!marker || escaped(text, first) || !/^(?:\*{1,3}|_{1,3}|~~)$/.test(marker)) continue;
    const before = text[first - 1] ?? ' ';
    const after = text[end] ?? ' ';
    if (marker[0] === '_' && wordCharacter.test(before) && wordCharacter.test(after)) continue;
    const styles: StyleName[] = marker === '~~' ? ['strikethrough']
      : marker.length === 3 ? ['bold', 'italic'] : marker.length === 2 ? ['bold'] : ['italic'];
    const previous = open.at(-1);
    if (previous?.token === marker && previous.index + marker.length < first && !/\s/u.test(before)) {
      open.pop();
      markers.push({ start: previous.index, end: previous.index + marker.length, row: [], styles },
        { start: first, end, row: [], styles, close: true });
    } else if (!/\s/u.test(after)) open.push({ token: marker, index: first });
  }
  if (!atoms.length && !markers.length) return [span(text)];
  const row: Row = [];
  const active: StyleName[] = [];
  offset = 0;
  const inlineParts: (Inline | Emphasis)[] = [...atoms, ...markers];
  for (const item of inlineParts.sort((a, b) => a.start - b.start)) {
    if (item.start > offset) row.push(span(text.slice(offset, item.start), ...active));
    if ('styles' in item) {
      if (item.close) active.splice(-item.styles.length);
      else active.push(...item.styles);
    } else {
      for (const piece of item.row) row.push(span(piece.text, ...active, ...(piece.styles ?? [])));
    }
    offset = item.end;
  }
  if (offset < text.length) row.push(span(text.slice(offset), ...active));
  return row;
}

export function inline(text: string, redact: Redact = identity): Row {
  const row = inlineSpans(text);
  const visible = rowText(row);
  const safe = redact(visible);
  return safe === visible ? row : [span(safe)];
}

export type MarkdownOptions = { width: number; style: Style; reasoning: boolean; hint: string; redact?: Redact };
type ParserOptions = Omit<MarkdownOptions, 'width' | 'style'> & { width: () => number };
type Table = { header: Row[]; align: Alignment[]; body: Row[][]; chars: number; headingChars: number; drawn: boolean };
const tableStart = /^ {0,3}\|/;
const fenceStart = /^( *)(`{3,}|~{3,})(.*)$/u;
const thinkingStart = /^\s*<(thinking|think)>/u;
const displayOpen = /^( *)(\\\[|\$\$)\s*$/u;
const displayLine = /^( *)(\\\[|\$\$)(.*)(\\\]|\$\$)([.,;:]?)\s*$/u;
const closers: Record<string, string> = { '\\[': '\\]', $$: '$$' };
const openTags = ['<thinking>', '<think>'];

export class MarkdownParser {
  private chunks: string[] = [];
  private probe = '';
  private probeOpen = true;
  private pendingCR = false;
  private hiddenOnLine = false;
  private closeMatch = 0;
  private control?: 'escape' | 'csi' | 'csi-intermediate' | 'osc' | 'osc-escape';
  private thinking: string | undefined;
  private thinkingHint = false;
  private fence?: { marker: string; indent: number };
  private candidate?: { text: string; chars: number };
  private table: Table | undefined;
  private display?: { closer: string; indent: number; lines: string[]; chars: number };
  // Closers of blocks drawn at the limit, each consumed once when it comes.
  private readonly lateClosers = new Set<string>();
  private readonly listIndents: number[] = [];
  private hasRows = false;
  private lastBlank = false;
  private ended = false;
  private rows: Row[] = [];

  constructor(private readonly options: ParserOptions) {}

  get holdingTable() { return this.candidate !== undefined || !!this.table?.body.length || !!this.table && !this.table.drawn; }
  get holding() { return this.display ? 'maths' as const : this.holdingTable ? 'table' as const : undefined; }

  private takeRows() {
    const rows = this.rows;
    this.rows = [];
    return rows;
  }

  private emit(row: Row) {
    this.hasRows = true;
    this.lastBlank = row.length === 0;
    this.rows.push(row);
  }

  private beginThinking(tag: string) {
    this.flushTable();
    this.thinking = '</' + tag + '>';
    if (!this.options.reasoning && !this.thinkingHint) {
      this.thinkingHint = true;
      for (const row of wrap([span('· thinking hidden (use ' + this.options.hint + ' to show it)', 'dim')],
        this.options.width())) this.emit(row);
    }
  }

  private tagCharacter(char: string) {
    // Ignore control payloads while looking for tags. A close tag in an OSC title is
    // not part of the answer. Keep the control state even when its bytes span deltas.
    if (this.control === 'osc' || this.control === 'osc-escape') {
      if (char === '\x07' || char === '\x9c' || (this.control === 'osc-escape' && char === '\\')) this.control = undefined;
      else this.control = char === '\x1b' ? 'osc-escape' : 'osc';
      return false;
    }
    if (this.control === 'csi' || this.control === 'csi-intermediate') {
      if (this.control === 'csi' && /[0-?]/.test(char)) return false;
      if (/[ -/]/.test(char)) {
        this.control = 'csi-intermediate';
        return false;
      }
      this.control = undefined;
      if (/[@-~]/.test(char)) return false;
      // An invalid sequence can leave visible punctuation after whole-line cleaning.
      // It cannot join the pieces of a thinking tag.
      this.closeMatch = 0;
      this.probeOpen = false;
    }
    if (this.control === 'escape') {
      this.control = undefined;
      if (char === '[' || char === ']') {
        this.control = char === '[' ? 'csi' : 'osc';
        return false;
      }
    }
    if (char === '\x1b' || char === '\x9b' || char === '\x9d') {
      this.control = char === '\x1b' ? 'escape' : char === '\x9b' ? 'csi' : 'osc';
      return false;
    }
    return !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(char);
  }

  private hidden(text: string) {
    this.hiddenOnLine = true;
    const tag = this.thinking!;
    for (let index = 0; index < text.length; index++) {
      const char = text[index]!;
      if (!this.tagCharacter(char)) continue;
      // A single index is enough to retain the possibility of a split close tag.
      this.closeMatch = char === tag[this.closeMatch] ? this.closeMatch + 1 : Number(char === '<');
      if (this.closeMatch === tag.length) {
        this.closeMatch = 0;
        this.thinking = undefined;
        this.probeOpen = false;
        const rest = text.slice(index + 1);
        if (rest) this.chunks.push(rest);
        return;
      }
    }
  }

  private append(text: string) {
    if (!text) return;
    if (this.thinking && !this.options.reasoning) {
      this.hidden(text);
      return;
    }
    this.chunks.push(text);
    if (!this.probeOpen || this.fence || this.options.reasoning) return;
    // Recognize an opener as soon as its last byte arrives, even after leading
    // whitespace or SGR. A non-tag line falls through to whole-line cleaning.
    for (let index = 0; index < text.length && this.probeOpen; index++) {
      const char = text[index]!;
      if (!this.tagCharacter(char) || !this.probe && /\s/u.test(char)) continue;
      this.probe += char;
      const opener = openTags.find(tag => tag === this.probe);
      this.probeOpen = !opener && openTags.some(tag => tag.startsWith(this.probe));
      if (opener) {
        this.chunks = [];
        this.beginThinking(opener.slice(1, -1));
        this.hidden(text.slice(index + 1));
      }
    }
  }

  private complete() {
    const source = this.chunks.join('');
    const text = cleanLine(source, this.options.redact);
    const hidden = this.hiddenOnLine || !!this.thinking && !this.options.reasoning;
    this.chunks = [];
    this.probe = '';
    this.closeMatch = 0;
    // Tag matching is line-local, but an OSC payload can continue across lines or parts.
    if (!this.thinking || this.options.reasoning) this.control = undefined;
    this.probeOpen = true;
    this.hiddenOnLine = false;
    if (hidden && !text.trim()) return;
    if (hidden) this.classify(text, source.length);
    else this.line(text, source.length);
  }

  push(delta: string) {
    if (this.ended || !delta) return [];
    let start = 0;
    if (this.pendingCR) {
      this.pendingCR = false;
      this.complete();
      if (delta[0] === '\n') start = 1;
    }
    const breaks = /[\r\n]/g;
    breaks.lastIndex = start;
    for (let match = breaks.exec(delta); match; match = breaks.exec(delta)) {
      this.append(delta.slice(start, match.index));
      start = match.index + 1;
      if (match[0] === '\r' && start === delta.length) {
        this.pendingCR = true;
        break;
      }
      if (match[0] === '\r' && delta[start] === '\n') start++;
      this.complete();
      breaks.lastIndex = start;
    }
    this.append(delta.slice(start));
    return this.takeRows();
  }

  textEnd() {
    if (this.pendingCR || this.chunks.length || this.hiddenOnLine) this.complete();
    this.pendingCR = false;
    this.flushTable();
    return this.takeRows();
  }

  end() {
    if (this.ended) return [];
    this.ended = true;
    const rows = this.textEnd();
    if (this.thinking) {
      const note = this.options.reasoning ? "(the model's thinking wasn't closed)"
        : "· the model's thinking wasn't closed; it stays hidden (" + this.options.hint + ' shows it)';
      for (const row of wrap([span(note, 'dim')], this.options.width())) this.emit(row);
    }
    return rows.concat(this.takeRows());
  }

  private line(text: string, chars: number) {
    if (!this.fence && !this.thinking) {
      const opener = thinkingStart.exec(text);
      if (opener) {
        this.beginThinking(opener[1]!);
        text = text.slice(opener[0].length);
      }
    }
    if (this.thinking) {
      const close = text.indexOf(this.thinking);
      const value = close < 0 ? text : text.slice(0, close);
      if (this.options.reasoning && value.trim()) {
        for (const row of wrap([span(value, 'dim')], this.options.width() - 2)) this.emit([span('  '), ...row]);
      }
      if (close < 0) return;
      text = text.slice(close + this.thinking.length);
      this.thinking = undefined;
      if (!text.trim()) return;
    }
    this.classify(text, chars);
  }

  private flushTable() {
    this.flushDisplay();
    if (this.candidate !== undefined) {
      this.prose(this.candidate.text);
      this.candidate = undefined;
    }
    if (this.table) {
      this.tableBatch();
      this.table = undefined;
    }
  }

  private flushDisplay() {
    const display = this.display;
    if (!display) return;
    this.display = undefined;
    const raw = display.lines.map(line => line.slice(Math.min(/^ */.exec(line)![0].length, display.indent)));
    this.maths(display.lines.join('\n'), display.indent, '', raw);
  }

  private maths(source: string, indent: number, punctuation: string, raw: string[]) {
    const pad = ' '.repeat(2 + Math.min(indent, 8));
    const available = this.options.width() - pad.length;
    const redact = this.options.redact ?? identity;
    // An assembled row is checked again: the indent can complete a registered secret.
    const emit = (row: Row) => {
      const visible = rowText(row);
      const safe = redact(visible);
      this.emit(safe === visible ? row : [span(safe)]);
    };
    // A grid whose final rows are wider than the terminal falls back to the one-line inline form.
    const lines = texToLines(source, true, { width: available, tail: punctuation, redact });
    if (!lines) {
      for (const line of raw) emit([span(pad), span(line, 'dim')]);
      return;
    }
    for (const line of lines) {
      const text = redact(line.text);
      if (!line.wrap) emit([span(pad), span(text, 'math')]);
      else for (const row of wrap([span(text, 'math')], available)) emit([span(pad), ...row]);
    }
  }

  private tableBatch() {
    const table = this.table!;
    if (table.drawn && !table.body.length) return;
    for (const row of drawTable(table.header, table.align, table.body, this.options.width())) this.emit(row);
    table.drawn = true;
    table.body = [];
    table.chars = table.headingChars;
  }

  private classify(text: string, chars: number) {
    if (this.fence) {
      const closing = fenceStart.exec(text);
      const { marker, indent } = this.fence;
      if (closing && closing[2]![0] === marker[0] && closing[2]!.length >= marker.length && !closing[3]!.trim()) {
        this.fence = undefined;
      } else {
        const leading = /^ */.exec(text)![0].length;
        this.emit([span(' '.repeat(2 + Math.min(indent, 8)) + text.slice(Math.min(leading, indent)), 'code')]);
      }
      return;
    }
    const bare = text.replace(/^ +/, '').trimEnd();
    if (this.display) {
      const display = this.display;
      if (bare === display.closer) {
        this.flushDisplay();
        return;
      }
      display.lines.push(text);
      display.chars += chars;
      if (display.lines.length >= 200 || display.chars >= 32_000) {
        // Draw an oversized block as it stands and treat its late closer as a no-op.
        this.lateClosers.add(display.closer);
        this.flushDisplay();
      }
      return;
    }
    // Maths in table cells needs \lvert, \rvert or \mid for a vertical bar:
    // cells are split on | before inline maths is recognized.
    const pipe = tableStart.test(text);
    if (this.table && pipe) {
      this.table.body.push(splitCells(text).slice(0, this.table.header.length).map(cell => inline(cell, this.options.redact)));
      this.table.chars += chars;
      if (this.table.body.length >= 100 || this.table.chars >= 32_000) this.tableBatch();
      return;
    }
    if (this.candidate !== undefined && pipe) {
      const header = splitCells(this.candidate.text);
      const align = tableAlignment(text);
      if (align?.length === header.length) {
        const headingChars = this.candidate.chars + chars;
        this.table = { header: header.map(cell => inline(cell, this.options.redact)), align,
          body: [], chars: headingChars, headingChars, drawn: false };
        this.candidate = undefined;
        return;
      }
    }
    this.flushTable();
    if (this.lateClosers.delete(bare)) return;
    if (pipe) {
      this.listIndents.length = 0;
      this.candidate = { text, chars };
      return;
    }
    const fence = fenceStart.exec(text);
    if (fence) {
      this.listIndents.length = 0;
      this.fence = { marker: fence[2]!, indent: fence[1]!.length };
      return;
    }
    const open = displayOpen.exec(text);
    if (open) {
      this.display = { closer: closers[open[2]!]!, indent: open[1]!.length, lines: [], chars: 0 };
      return;
    }
    // A one-line display needs exact delimiter runs, and a code span on the line keeps it inline.
    const one = displayLine.exec(text);
    const content = one?.[3] ?? '';
    if (one && closers[one[2]!] === one[4] && content.trim() && !content.includes(one[4]!) &&
      // An odd trailing backslash run escapes the \] closer; an even run is a complete TeX line break.
      !(one[2] === '$$' ? content.startsWith('$') || content.endsWith('$') : /\\*$/.exec(content)![0].length % 2 === 1) &&
      !codeRanges(text).length) {
      this.maths(content, one[1]!.length, one[5]!, [content.trim() + one[5]!]);
    } else this.prose(text);
  }

  private prose(text: string) {
    const width = this.options.width();
    if (!text.trim()) {
      if (!this.lastBlank) this.emit([]);
      return;
    }
    const list = /^( *)([-*+]|\d+[.)])\s+(.*)$/u.exec(text);
    const heading = /^ {0,3}#{1,6}\s+(.*)$/u.exec(text);
    const quote = /^ *(?:> *)+/u.exec(text);
    if (!list) this.listIndents.length = 0;
    if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(text)) {
      this.emit([span('─'.repeat(Math.min(width, 40)), 'dim')]);
    } else if (heading) {
      if (this.hasRows && !this.lastBlank) this.emit([]);
      for (const row of wrap(inline(heading[1]!, this.options.redact), width)) {
        this.emit(row.map(piece => span(piece.text, 'bold', ...(piece.styles ?? []))));
      }
    } else if (quote) {
      const count = Math.min(quote[0].split('>').length - 1, Math.floor((width - 2) / 2));
      const prefix = '│ '.repeat(count);
      for (const row of wrap(inline(text.slice(quote[0].length), this.options.redact), width - prefix.length)) {
        this.emit([span(prefix, 'dim'), ...row]);
      }
    } else if (list) {
      const indent = list[1]!.length;
      while (this.listIndents.length && indent < this.listIndents.at(-1)!) this.listIndents.pop();
      if (!this.listIndents.length || indent - this.listIndents.at(-1)! >= 2) this.listIndents.push(indent);
      const depth = this.listIndents.length - 1;
      const task = /^\[([ xX])\] /.exec(list[3]!);
      const box = task ? task[1] === ' ' ? '☐' : '☑' : '';
      const ordered = /^\d/.test(list[2]!);
      const marker = ordered ? list[2]! : box || ['•', '◦', '▪'][Math.min(depth, 2)]!;
      // An ordered task keeps its number and reserves the box before the number is shortened.
      const after = ordered && box ? ' ' + box + ' ' : ' ';
      const reserve = after.length - 1;
      const prefix = ' '.repeat(Math.min(indent, Math.max(0, width - marker.length - 3 - reserve))) +
        ellipsize(marker, width - 3 - reserve) + after;
      const hang = displayWidth(prefix);
      wrap(inline(list[3]!.slice(task?.[0].length ?? 0), this.options.redact), width - hang).forEach((row, index) => {
        this.emit([span(index ? ' '.repeat(hang) : prefix), ...row]);
      });
    } else {
      const indent = /^ */.exec(text)![0].length;
      const prefix = ' '.repeat(Math.min(indent, 8, Math.floor(width / 3)));
      for (const row of wrap(inline(text, this.options.redact), width - prefix.length)) {
        this.emit(prefix ? [span(prefix), ...row] : row);
      }
    }
  }
}

export function renderMarkdown(text: string, options: MarkdownOptions): string[] {
  const parser = new MarkdownParser({ ...options, width: () => options.width });
  return [...parser.push(text), ...parser.end()].map(row => paint(row, options.style));
}
