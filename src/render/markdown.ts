import { codeRanges, drawTable, escaped, splitCells, tableAlignment, type Alignment } from './table.js';
import { texToLines, textCommands } from './tex.js';
import { displayWidth, ellipsize, paint, rowText, span, wrap, type Row, type Style, type StyleName } from './width.js';

export type Redact = (text: string) => string;
const identity: Redact = text => text;
export const stripControls = (text: string) => text.replace(
  /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '',
);
// Tabs use a fixed four-space expansion before any container columns are measured.
export const cleanLine = (text: string, redact: Redact = identity) =>
  redact(stripControls(redact(text)).replaceAll('\t', '    '));
export const sourceLines = (text: string) => text.replace(/\r\n?/g, '\n').split('\n');
export const safeMetadata = (text: string, redact: Redact = identity) =>
  redact(stripControls(redact(text).replace(/\r\n?/g, '\n')).replace(/[\n\t\u2028\u2029]/g, ' '));
export const unquote = (title: string) => title.replace(/^(?:"([\s\S]*)"|“([\s\S]*)”)$/, (_match, straight, curly) => straight ?? curly);

type Inline = { start: number; end: number; row: Row };
type Emphasis = Inline & { styles: StyleName[]; close?: boolean };
type Delimiter = { start: number; token: string; codeIndex: number; close?: number; group?: number; chained?: boolean };
const wordCharacter = /[\p{L}\p{N}\p{M}]/u;
const textCommand = /\\([A-Za-z]+)\s*\{/y;

// The brace groups of text commands (\text{…}, \mbox{…}, …) outside code, as nested ranges
// in order of their opening brace. Maths delimiters inside them belong to the text, so an
// outer span never takes one as its closer.
function textGroups(text: string, code: { start: number; end: number }[], includeOpen: boolean) {
  const groups: { start: number; end: number }[] = [];
  const open: number[] = [];
  let codeIndex = 0;
  for (let index = 0; index < text.length; index++) {
    const range = code[codeIndex];
    if (range && index >= range.start) {
      index = range.end - 1;
      codeIndex++;
      continue;
    }
    const char = text[index];
    if (char === '\\') {
      textCommand.lastIndex = index;
      const match = textCommand.exec(text);
      if (match && textCommands.has(match[1]!) && !(code[codeIndex] && code[codeIndex]!.start < textCommand.lastIndex)) {
        index = textCommand.lastIndex - 1;
        open.push(groups.length);
        // A hold probe must ignore inner closers even before the closing brace arrives.
        groups.push({ start: index, end: includeOpen ? text.length : -1 });
      } else index++;
    } else if (char === '{') open.push(-1);
    else if (char === '}' && open.length) {
      const group = open.pop()!;
      if (group >= 0) groups[group]!.end = index;
    }
  }
  return includeOpen ? groups : groups.filter(group => group.end >= 0);
}

type InlineOpener = { start: number; token: string };
type InlineProbe = { opener?: InlineOpener; seek?: InlineOpener; seen?: boolean; closed?: boolean; matched?: boolean };

function inlineSpans(text: string, links = true, probe?: InlineProbe): Row {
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
  // Each delimiter belongs to its innermost text group, or to none (-1).
  if (text.includes('\\')) {
    const groups = textGroups(text, code, probe !== undefined);
    const stack: number[] = [];
    let next = 0;
    for (const item of delimiters) {
      while (next < groups.length && groups[next]!.start < item.start) {
        while (stack.length && groups[stack.at(-1)!]!.end < groups[next]!.start) stack.pop();
        stack.push(next++);
      }
      while (stack.length && groups[stack.at(-1)!]!.end < item.start) stack.pop();
      item.group = stack.at(-1) ?? -1;
    }
  }
  // Cache the nearest viable closer for each opener. Failed candidates can
  // leave the next opener available without searching the same suffix again.
  // A maths opener only takes a closer from its own text group.
  const closes = new Map<string, number>();
  for (let index = delimiters.length - 1; index >= 0; index--) {
    const item = delimiters[index]!;
    const { start, token } = item;
    const key = (closer: string) => closer + ' ' + (item.group ?? -1);
    if (token === '\\(') item.close = closes.get(key('\\)'));
    else if (token === '[') item.close = closes.get(']');
    else if (token === '$' || token === '$$') {
      // A run of exactly four $ closes the $$ span before it and opens the next one.
      const four = token === '$$' && text[start - 1] !== '$' && text.startsWith('$$$$', start) && text[start + 4] !== '$';
      const chained = token === '$$' && text[start - 1] === '$' && text[start - 2] === '$' && text[start - 3] !== '$' &&
        text[start + 2] !== '$';
      if (four) closes.set(key(token), start);
      else {
        item.close = closes.get(key(token));
        if (chained) item.chained = true;
        else if (text[start - 1] !== '$' && text[start + token.length] !== '$') closes.set(key(token), start);
      }
    } else if (token === ']') closes.set(token, start);
    else if (token === '\\)') closes.set(key(token), start);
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
  for (const { start, token, codeIndex, close, chained } of delimiters) {
    if (start < (atoms.at(-1)?.end ?? 0)) continue;
    // The second half of a four-dollar run opens only when the first half closed a span.
    if (chained && atoms.at(-1)?.end !== start) continue;
    const after = start + token.length;
    if (token === '`') {
      const range = code[codeIndex]!;
      const content = text.slice(start + range.length, range.end - range.length);
      const padded = content.startsWith(' ') && content.endsWith(' ') && /[^ ]/u.test(content);
      atoms.push({ start, end: range.end, row: [span(padded ? content.slice(1, -1) : content, 'code')] });
    } else if (token === '\\(' || token === '$' || token === '$$') {
      const sought = probe?.seek?.start === start && probe.seek.token === token;
      if (sought) {
        probe.seen = true;
        probe.closed = close !== undefined;
      }
      if (close === undefined) {
        // An incomplete span has no body to validate yet. The joined version uses
        // the full scanner, including exact dollar runs and the whitespace guard.
        if (probe && !probe.seek && (token === '\\(' || token === '$$' && text[after] &&
          !/[\s$]/u.test(text[after]!) && (chained || text[start - 1] !== '$'))) {
          probe.opener ??= { start, token };
        }
        continue;
      }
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
      if (sought) probe.matched = true;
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
      const destination = literal(label + 2, end - 1, codeIndex)
        .map(piece => span(piece.text, 'link', ...(piece.styles ?? [])));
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
  const row: Row = [];
  const active: StyleName[] = [];
  const definition = /^ *\[[^\]]+\]:/.test(text);
  const addText = (start: number, end: number) => {
    const source = text.slice(start, end);
    // Angle-bracket autolinks and reference definitions still use the old literal treatment.
    if (!definition && source.includes('://')) {
      let from = 0;
      for (const match of source.matchAll(/(?<![\w<])https?:\/\/[^\s<>()]+/gu)) {
        const sourceUrl = match[0];
        let end = sourceUrl.length;
        while (end > 0 && /[.,;:!?]/u.test(sourceUrl[end - 1]!)) end--;
        const url = sourceUrl.slice(0, end);
        row.push(span(source.slice(from, match.index), ...active), span(url, ...active, 'link'));
        from = match.index + url.length;
      }
      if (from < source.length) row.push(span(source.slice(from), ...active));
    } else row.push(span(source, ...active));
  };
  offset = 0;
  const inlineParts: (Inline | Emphasis)[] = [...atoms, ...markers];
  for (const item of inlineParts.sort((a, b) => a.start - b.start)) {
    if (item.start > offset) addText(offset, item.start);
    if ('styles' in item) {
      if (item.close) active.splice(-item.styles.length);
      else active.push(...item.styles);
    } else {
      for (const piece of item.row) row.push(span(piece.text, ...active, ...(piece.styles ?? [])));
    }
    offset = item.end;
  }
  if (offset < text.length || !row.length && !text) addText(offset, text.length);
  return row;
}

export function inline(text: string, redact: Redact = identity): Row {
  return redactRow(inlineSpans(text), redact);
}

function redactRow(row: Row, redact: Redact = identity): Row {
  const visible = rowText(row);
  const safe = redact(visible);
  return safe === visible ? row : [span(safe)];
}

export type MarkdownOptions = { width: number; style: Style; reasoning: boolean; hint: string; redact?: Redact };
type ParserOptions = Omit<MarkdownOptions, 'width' | 'style'> & { width: () => number };
type Table = { header: Row[]; align: Alignment[]; body: Row[][]; chars: number; headingChars: number; drawn: boolean; owner?: ListLevel };
const tableStart = /^ {0,3}\|/;
const fenceStart = /^( *)(`{3,}|~{3,})(.*)$/u;
const thinkingStart = /^ {0,3}<(thinking|think)>/u;
const rootLine = /^(?: {0,3})(?![ >])/u;
const listStart = /^( *)([-*+]|\d+[.)])\s+(.*)$/u;
const atxStart = /^ {0,3}#{1,6}\s+(.*)$/u;
const quoteStart = /^ *> ?/u;
const ruleLine = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/u;
const setextLine = /^ {0,3}(=+|-+)\s*$/u;
const leadingSpaces = (text: string) => /^ */u.exec(text)![0].length;
function headingTitle(text: string) {
  let end = text.length;
  while (end > 0 && /\s/u.test(text[end - 1]!)) end--;
  let start = end;
  while (text[start - 1] === '#') start--;
  if (start === end || start > 0 && text[start - 1] !== ' ') return text;
  while (text[start - 1] === ' ') start--;
  return text.slice(0, start);
}
const sourceHardBreak = (text: string, sourceBreak: boolean) =>
  sourceBreak && (text.endsWith('  ') || text.endsWith('\\') && !escaped(text, text.length - 1));
type ListLevel = {
  markerIndent: number; contentColumn: number; hang: number; block: 'paragraph' | 'code' | 'block';
  lateClosers?: Set<string>;
};
type ParagraphLine = { text: string; prefix: Row; hang: number; owner?: ListLevel; sourceBreak: boolean };
type InlineHold = { lines: ParagraphLine[]; text: string; opener: InlineOpener };
const displayOpen = /^( *)(\\\[|\$\$)\s*$/u;
const displayLine = /^( *)(\\\[|\$\$)(.*)(\\\]|\$\$)([.,;:]?)\s*$/u;
const closers: Record<string, string> = { '\\[': '\\]', $$: '$$' };
// Bare display environments, with no \[ around them. The converter draws equation, align and
// gather; the others are captured as display blocks and print raw.
const bareOpeners = new Set(['equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
  'flalign', 'flalign*', 'eqnarray', 'eqnarray*', 'alignat', 'alignat*']);
const bareOpen = /^( *)\\begin\{([A-Za-z]+\*?)\}\s*$/u;
const bareLine = /^( *)(\\begin\{([A-Za-z]+\*?)\}.*\\end\{([A-Za-z]+\*?)\})([.,;:]?)\s*$/u;
const bareCloser = /^(\\end\{[A-Za-z]+\*?\})[.,;:]?$/u;
const openTags = ['<thinking>', '<think>'];

export class MarkdownParser {
  private chunks: string[] = [];
  private probe = '';
  private probeOpen = true;
  private pendingCR = false;
  private hiddenOnLine = false;
  private closeMatch = 0;
  private hiddenIndent = 0;
  private hiddenPrefix = true;
  private hiddenRoot = true;
  private control?: 'escape' | 'csi' | 'csi-intermediate' | 'osc' | 'osc-escape';
  private thinking: string | undefined;
  private thinkingHint = false;
  private fence?: { marker: string; indent: number };
  private candidate?: { text: string; chars: number; sourceBreak: boolean; owner?: ListLevel };
  private table: Table | undefined;
  // A bare environment keeps its \begin line, which is part of the converter's input and of the raw output.
  private display?: { closer: string; indent: number; lines: string[]; chars: number; opener?: string; owner?: ListLevel };
  private readonly lateClosers = new Set<string>();
  // A bare closer is pending in the root or on its opening list item. Removing
  // or replacing that item also discards its pending closers.
  private readonly lateBareClosers = new Set<string>();
  private quote?: { child: MarkdownParser; owner?: ListLevel; blank: boolean };
  private readonly lists: ListLevel[] = [];
  private paragraph?: { owner?: ListLevel; width: number };
  private code?: { column: number; hang: number; blanks: number };
  private hold?: InlineHold;
  private hasRows = false;
  private lastBlank = false;
  private ended = false;
  private rows: Row[] = [];

  constructor(private readonly options: ParserOptions, private readonly depth = 0) {}

  get holdingTable(): boolean {
    return this.candidate !== undefined || !!this.table?.body.length || !!this.table && !this.table.drawn ||
      this.quote?.child.holdingTable === true;
  }

  get holding(): 'maths' | 'table' | undefined {
    return this.quote?.child.holding ?? (this.display ? 'maths' : this.holdingTable ? 'table' : undefined);
  }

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
    this.closeQuote();
    this.closeCode();
    this.endParagraph();
    this.lists.length = 0;
    this.flushTable();
    // A released table candidate can open a paragraph on the item just discarded.
    if (this.paragraph?.owner) this.endParagraph();
    this.hiddenPrefix = false; // The opening tag already established root ownership on this line.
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
      if (this.hiddenPrefix) {
        if (char === ' ' && ++this.hiddenIndent <= 3) continue;
        this.hiddenPrefix = false;
        this.hiddenRoot = char !== '>' && char !== '\t' && this.hiddenIndent <= 3;
      }
      if (!this.hiddenRoot) continue;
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
    if (!this.probeOpen || this.depth || this.fence || this.options.reasoning) return;
    // The line prefix decides ownership before a partial tag can hide the line.
    // Ignore controls as before, but allow only the root's three-space indent.
    for (let index = 0; index < text.length && this.probeOpen; index++) {
      const char = text[index]!;
      if (!this.tagCharacter(char)) continue;
      if (!this.probe && char === ' ' && ++this.hiddenIndent <= 3) continue;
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

  private complete(sourceBreak: boolean) {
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
    this.hiddenPrefix = true;
    this.hiddenRoot = true;
    this.hiddenIndent = 0;
    if (hidden && !text.trim()) return;
    if (hidden) this.classify(text, source.length, sourceBreak);
    else this.line(text, source.length, sourceBreak);
  }

  push(delta: string) {
    if (this.ended || !delta) return [];
    let start = 0;
    if (this.pendingCR) {
      this.pendingCR = false;
      this.complete(true);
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
      this.complete(true);
      breaks.lastIndex = start;
    }
    this.append(delta.slice(start));
    return this.takeRows();
  }

  boundary(): Row[] {
    return this.quote?.child.boundary() ?? [];
  }

  textEnd() {
    if (this.pendingCR || this.chunks.length || this.hiddenOnLine) this.complete(this.pendingCR);
    this.pendingCR = false;
    if (this.quote) this.quoteRows(this.quote.child.textEnd());
    this.releaseHold();
    this.flushTable();
    return this.takeRows();
  }

  end() {
    if (this.ended) return [];
    this.ended = true;
    const rows = this.textEnd();
    this.closeQuote();
    this.closeCode();
    if (this.thinking) {
      const note = this.options.reasoning ? "(the model's thinking wasn't closed)"
        : "· the model's thinking wasn't closed; it stays hidden (" + this.options.hint + ' shows it)';
      for (const row of wrap([span(note, 'dim')], this.options.width())) this.emit(row);
    }
    return rows.concat(this.takeRows());
  }

  private line(text: string, chars: number, sourceBreak: boolean) {
    const root = rootLine.test(text);
    if (!this.depth && !this.fence && !this.thinking) {
      const opener = thinkingStart.exec(text);
      if (opener) {
        this.beginThinking(opener[1]!);
        text = text.slice(opener[0].length);
      }
    }
    if (this.thinking) {
      const close = root ? text.indexOf(this.thinking) : -1;
      const value = close < 0 ? text : text.slice(0, close);
      if (this.options.reasoning && value.trim()) {
        for (const row of wrap([span(value, 'dim')], this.options.width() - 2)) this.emit([span('  '), ...row]);
      }
      if (close < 0) return;
      text = text.slice(close + this.thinking.length);
      this.thinking = undefined;
      if (!text.trim()) return;
    }
    this.classify(text, chars, sourceBreak);
  }

  private flushTable() {
    this.flushDisplay();
    if (this.candidate !== undefined) {
      const { text, sourceBreak, owner } = this.candidate;
      this.drawParagraph(owner ? this.continuationLine(text, leadingSpaces(text), owner, sourceBreak) : this.plainLine(text, sourceBreak));
      this.candidate = undefined;
    }
    if (this.table) {
      this.tableBatch();
      this.table = undefined;
    }
  }

  // A bare environment passes its closer line when it closes normally; the raw output keeps both delimiter lines.
  private flushDisplay(closer?: string, punctuation = '') {
    const display = this.display;
    if (!display) return;
    this.display = undefined;
    const bare = display.opener === undefined ? [] : [display.opener];
    const lines = [...bare, ...display.lines, ...closer === undefined ? [] : [closer]];
    const raw = lines.map(line => line.slice(Math.min(/^ */.exec(line)![0].length, display.indent)));
    const source = [...bare, ...display.lines, ...closer === undefined ? [] : [display.closer]].join('\n');
    this.maths(source, display.indent, punctuation, raw);
  }

  private listAt(indent: number): ListLevel | undefined {
    const current = this.lists.at(-1);
    if (!current || current.contentColumn <= indent) return current;
    // Marker indents increase by level even when marker widths vary. Bound a
    // column lookup by this line's indentation, including when it dedents.
    let owner: ListLevel | undefined;
    for (const level of this.lists) {
      if (level.markerIndent >= indent) break;
      if (level.contentColumn <= indent) owner = level;
    }
    return owner;
  }

  private dedent(indent: number) {
    while (this.lists.length && this.lists.at(-1)!.contentColumn > indent) this.lists.pop();
    return this.lists.at(-1);
  }

  private endParagraph() {
    this.releaseHold();
    if (this.paragraph?.owner) this.paragraph.owner.block = 'block';
    this.paragraph = undefined;
  }

  private closeCode() {
    if (this.code?.blanks && !this.lastBlank) this.emit([]);
    this.code = undefined;
  }

  private quoteRows(rows: Row[], unmarkedBlank = false) {
    const hang = this.quote?.owner?.hang ?? 0;
    const padding = hang ? [span(' '.repeat(hang))] : [];
    for (const row of rows) {
      if (unmarkedBlank && !row.length) {
        if (!this.lastBlank) this.emit([]);
        continue;
      }
      // Merge every adjacent quote bar before painting, preserving basic's
      // single dim span and checking the visible text after prefix assembly.
      const nested = row[0]?.styles?.[0] === 'rule' && /^(?:│ )*│ ?$/u.test(row[0].text);
      const quoted = nested ? [span('│ ' + row[0]!.text, 'rule'), ...row.slice(1)] : [span(row.length ? '│ ' : '│', 'rule'), ...row];
      const assembled = [...padding, ...quoted];
      this.emit(this.depth ? assembled : redactRow(assembled, this.options.redact));
    }
  }

  private closeQuote() {
    if (!this.quote) return;
    this.quoteRows(this.quote.child.end());
    this.quote = undefined;
  }

  private displayBoundary(text: string) {
    const trimmed = text.trim();
    const opener = bareOpen.exec(text)?.[2];
    return trimmed === '\\]' || trimmed.startsWith('\\[') || displayOpen.test(text) ||
      trimmed.startsWith('$$') && displayLine.test(text) ||
      !!opener && bareOpeners.has(opener) || !!bareLine.exec(text) || bareCloser.test(trimmed);
  }

  private lazyQuoteLine(text: string): boolean {
    if (quoteStart.test(text) || listStart.test(text) || fenceStart.test(text) || atxStart.test(text) ||
      setextLine.test(text) || ruleLine.test(text) || tableStart.test(text) || this.displayBoundary(text)) return false;
    return this.quote?.child.lazyQuoteLine(text) ?? !!this.paragraph;
  }

  private quotePrefix(text: string) {
    return this.depth < 8 && this.options.width() >= 12 ? quoteStart.exec(text)?.[0] : undefined;
  }

  private feedQuote(text: string, chars: number, sourceBreak: boolean, unmarkedBlank = false) {
    const quote = this.quote!;
    const { child } = quote;
    quote.blank = !text.trim();
    child.classify(text, chars, sourceBreak);
    this.quoteRows(child.takeRows(), unmarkedBlank);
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


  private indentedCode(text: string, indent: number) {
    if (this.code) {
      if (!text.trim()) {
        this.code.blanks++;
        return true;
      }
      if (indent >= this.code.column) {
        const padding = ' '.repeat(this.code.hang + 2);
        for (let blank = 0; blank < this.code.blanks; blank++) this.emit([span(padding, 'code')]);
        this.code.blanks = 0;
        this.emit([span(padding + text.slice(this.code.column), 'code')]);
        return true;
      }
      this.closeCode();
    }
    return false;
  }

  private classify(text: string, chars: number, sourceBreak: boolean) {
    if (this.fence) {
      const closing = fenceStart.exec(text);
      const { marker, indent } = this.fence;
      if (closing && closing[2]![0] === marker[0] && closing[2]!.length >= marker.length && !closing[3]!.trim()) {
        this.fence = undefined;
      } else {
        const leading = leadingSpaces(text);
        this.emit([span(' '.repeat(2 + Math.min(indent, 8)) + text.slice(Math.min(leading, indent)), 'code')]);
      }
      return;
    }

    const indent = leadingSpaces(text);
    const bare = text.slice(indent).trimEnd();
    if (this.display) {
      const display = this.display;
      if (display.opener === undefined ? bare === display.closer : bareCloser.exec(bare)?.[1] === display.closer) {
        if (display.opener === undefined) this.flushDisplay();
        else this.flushDisplay(text, bare.slice(display.closer.length));
        return;
      }
      display.lines.push(text);
      display.chars += chars;
      if (display.lines.length >= 200 || display.chars >= 32_000) {
        // Draw an oversized block as it stands and treat its late closer as a no-op.
        const late = display.opener === undefined ? this.lateClosers : display.owner
          ? display.owner.lateClosers ??= new Set<string>() : this.lateBareClosers;
        late.add(display.closer);
        this.flushDisplay();
      }
      return;
    }

    const blank = !bare;
    const quote = this.quotePrefix(text);
    const activeQuote = this.quote;
    if (activeQuote) {
      // Either kind of blank ends quote prose. Check code in this container
      // before the child can consume an indented marker as another quote line.
      const startsCode = activeQuote.blank && !blank && indent >= 4 &&
        indent >= (this.listAt(indent)?.contentColumn ?? 0) + 4;
      const column = activeQuote.owner?.contentColumn ?? 0;
      const marked = quote && indent >= column;
      const relative = text.slice(Math.min(indent, column));
      if (!startsCode && (marked || blank || activeQuote.child.lazyQuoteLine(relative))) {
        this.feedQuote(marked ? text.slice(quote.length) : relative, chars, sourceBreak, !marked && blank);
        return;
      }
      this.closeQuote();
    }

    // Cells are split on | before inline maths is recognized. Use \lvert,
    // \rvert or \mid for a vertical bar inside a table formula.
    const pipeMarker = bare.startsWith('|');
    const pipeOwner = pipeMarker ? this.listAt(indent) : undefined;
    const pipe = pipeMarker && indent < (pipeOwner?.contentColumn ?? 0) + 4;
    if (this.table && pipe && this.table.owner === pipeOwner) {
      this.table.body.push(splitCells(text).slice(0, this.table.header.length).map(cell => inline(cell, this.options.redact)));
      this.table.chars += chars;
      if (this.table.body.length >= 100 || this.table.chars >= 32_000) this.tableBatch();
      return;
    }
    if (this.candidate && pipe && this.candidate.owner === pipeOwner) {
      const header = splitCells(this.candidate.text);
      const align = tableAlignment(text);
      if (align?.length === header.length) {
        const headingChars = this.candidate.chars + chars;
        this.table = { header: header.map(cell => inline(cell, this.options.redact)), align,
          body: [], chars: headingChars, headingChars, drawn: false, owner: pipeOwner };
        this.candidate = undefined;
        return;
      }
    }
    this.flushTable();

    if (this.indentedCode(text, indent)) return;
    if (blank) {
      this.endParagraph();
      if (!this.lastBlank) this.emit([]);
      return;
    }

    const fence = fenceStart.exec(text);
    // A fence can open at any indent. Once an indented code block owns a
    // line, its text (including any marker that looks like a fence) is literal.
    if (fence) {
      this.endParagraph();
      this.dedent(indent);
      this.fence = { marker: fence[2]!, indent: fence[1]!.length };
      return;
    }
    if (!this.paragraph && indent >= 4) {
      const owner = this.listAt(indent);
      const column = (owner?.contentColumn ?? 0) + 4;
      if (indent >= column) {
        this.dedent(indent);
        if (owner) owner.block = 'code';
        this.code = { column, hang: owner?.hang ?? 0, blanks: 0 };
        this.indentedCode(text, indent);
        return;
      }
    }

    const late = bareCloser.exec(bare);
    const begin = bareOpen.exec(text);
    const oneLine = bareLine.exec(text);
    const owner = late || begin || oneLine ? this.listAt(indent) : undefined;
    const pendingBare = owner ? owner.lateClosers : this.lateBareClosers;
    if (late ? pendingBare?.delete(late[1]!) : this.lateClosers.delete(bare)) {
      this.endParagraph();
      if (late) this.dedent(indent);
      return;
    }
    if (quote) {
      this.endParagraph();
      const owner = this.dedent(indent);
      const hang = owner?.hang ?? 0;
      const child = new MarkdownParser({ ...this.options,
        width: () => Math.max(owner ? 1 : 10, this.options.width() - hang - 2),
      }, this.depth + 1);
      this.quote = { child, owner, blank: false };
      this.feedQuote(text.slice(quote.length), chars, sourceBreak);
      return;
    }
    if (pipe) {
      this.endParagraph();
      this.dedent(indent);
      this.candidate = { text, chars, sourceBreak, owner: pipeOwner };
      return;
    }

    const open = displayOpen.exec(text);
    const one = displayLine.exec(text);
    const content = one?.[3] ?? '';
    const bareEligible = indent < (owner?.contentColumn ?? 0) + 4;
    if (open || begin && bareOpeners.has(begin[2]!) && bareEligible) {
      this.endParagraph();
      this.dedent(indent);
      if (open) this.display = { closer: closers[open[2]!]!, indent, lines: [], chars: 0 };
      else {
        const closer = '\\end{' + begin![2] + '}';
        pendingBare?.delete(closer);
        this.display = { closer, indent, lines: [], chars: 0, opener: text, owner };
      }
      return;
    }
    if (oneLine && oneLine[3] === oneLine[4] && bareOpeners.has(oneLine[3]!) && bareEligible &&
      oneLine[2]!.slice(8 + oneLine[3]!.length, -6 - oneLine[3]!.length).trim() && !codeRanges(text).length) {
      this.endParagraph();
      this.dedent(indent);
      pendingBare?.delete('\\end{' + oneLine[3] + '}');
      this.maths(oneLine[2]!, indent, oneLine[5]!, [oneLine[2]! + oneLine[5]!]);
      return;
    }
    // A one-line display needs exact delimiter runs, and a code span on the line keeps it inline.
    if (one && closers[one[2]!] === one[4] && content.trim() && !content.includes(one[4]!) &&
      // An odd trailing backslash run escapes the \] closer; an even run is a complete TeX line break.
      !(one[2] === '$$' ? content.startsWith('$') || content.endsWith('$') : /\\*$/.exec(content)![0].length % 2 === 1) &&
      !codeRanges(text).length) {
      this.endParagraph();
      this.dedent(indent);
      this.maths(content, indent, one[5]!, [content.trim() + one[5]!]);
      return;
    }
    this.prose(text, indent, sourceBreak);
  }

  private plainLine(text: string, sourceBreak: boolean): ParagraphLine {
    const hang = Math.min(leadingSpaces(text), 8, Math.floor(this.options.width() / 3));
    return { text, prefix: hang ? [span(' '.repeat(hang))] : [], hang, sourceBreak };
  }

  private drawParagraph(line: ParagraphLine, parsed?: Row) {
    const { hang, prefix, owner, text, sourceBreak } = line;
    const content = sourceHardBreak(text, sourceBreak) && text.endsWith('\\') ? text.slice(0, -1) : text;
    const row = redactRow(parsed ?? inlineSpans(content), this.options.redact);
    const wrapped = wrap(row, this.options.width() - hang);
    let widest = 0;
    wrapped.forEach((part, index) => {
      widest = Math.max(widest, displayWidth(rowText(part)));
      const assembled = index && hang ? [span(' '.repeat(hang)), ...part] : [...prefix, ...part];
      // The hanging indent can complete a secret that was absent before wrapping.
      this.emit(this.options.redact ? redactRow(assembled, this.options.redact) : assembled);
    });
    this.paragraph = { owner, width: hang + widest };
    if (owner) owner.block = 'paragraph';
  }

  private releaseHold() {
    const hold = this.hold;
    if (!hold) return;
    this.hold = undefined;
    // These are already classified paragraph lines. Replay their original
    // prefixes and source breaks without giving them a second chance to hold.
    for (const line of hold.lines) this.drawParagraph(line);
  }

  private paragraphLine(line: ParagraphLine, interrupt = false) {
    const { text, owner, sourceBreak } = line;
    const hardBreak = sourceHardBreak(text, sourceBreak);
    const hold = this.hold;
    if (hold) {
      const joined = hold.text + ' ' + text;
      if (!interrupt && !hardBreak && owner === hold.lines[0]!.owner && joined.length <= 2000) {
        const probe: InlineProbe = { seek: hold.opener };
        const parsed = inlineSpans(joined, true, probe);
        hold.lines.push(line);
        if (probe.matched) {
          this.hold = undefined;
          this.drawParagraph({ ...hold.lines[0]!, text: joined, sourceBreak: false }, parsed);
        } else if (probe.closed || !probe.seen || hold.lines.length === 5 || joined.length === 2000) this.releaseHold();
        else hold.text = joined;
        return;
      }
      this.releaseHold();
    }
    if (sourceBreak && !hardBreak && !interrupt && text.length < 2000 && /(?:\$\$|\\\()/u.test(text)) {
      const probe: InlineProbe = {};
      const parsed = inlineSpans(text, true, probe);
      if (probe.opener) {
        this.hold = { lines: [line], text, opener: probe.opener };
        this.paragraph = { owner, width: 0 };
        if (owner) owner.block = 'paragraph';
      } else this.drawParagraph(line, parsed);
    } else this.drawParagraph(line);
  }

  private listItem(text: string, list: RegExpExecArray, sourceBreak: boolean) {
    this.endParagraph();
    const indent = list[1]!.length;
    const contentColumn = text.length - list[3]!.length;
    while (this.lists.length && indent < this.lists.at(-1)!.markerIndent) this.lists.pop();
    const current = this.lists.at(-1);
    const nested = !current || indent - current.markerIndent >= 2;
    const depth = nested ? this.lists.length : this.lists.length - 1;
    const task = /^\[([ xX])\] /.exec(list[3]!);
    const box = task ? task[1] === ' ' ? '☐' : '☑' : '';
    const ordered = /^\d/.test(list[2]!);
    const marker = ordered ? list[2]! : box || ['•', '◦', '▪'][Math.min(depth, 2)]!;
    const after = ordered && box ? ' ' + box + ' ' : ' ';
    const reserve = after.length - 1;
    const width = this.options.width();
    const padding = ' '.repeat(Math.min(indent, Math.max(0, width - marker.length - 3 - reserve)));
    const bullet = ellipsize(marker, width - 3 - reserve) + after.slice(0, -1);
    const hang = padding.length + displayWidth(bullet) + 1;
    const owner: ListLevel = { markerIndent: nested ? indent : current.markerIndent, contentColumn, hang, block: 'paragraph' };
    if (nested) this.lists.push(owner);
    else this.lists[this.lists.length - 1] = owner;
    this.paragraphLine({ text: list[3]!.slice(task?.[0].length ?? 0),
      prefix: [span(padding), span(bullet, 'bullet'), span(' ')], hang, sourceBreak, owner });
  }

  private continuationLine(text: string, indent: number, owner: ListLevel, sourceBreak: boolean): ParagraphLine {
    return { text: text.slice(Math.min(indent, owner.contentColumn)), prefix: [span(' '.repeat(owner.hang))],
      hang: owner.hang, owner, sourceBreak };
  }

  private prose(text: string, indent: number, sourceBreak: boolean) {
    const width = this.options.width();
    const unindented = text.slice(indent);
    const underline = setextLine.exec(unindented);
    const heading = atxStart.exec(unindented);
    const rule = ruleLine.test(unindented);
    // Only a possible block start needs a column lookup. Ordinary lazy lines
    // already have their owner, even if they carry no indentation at all.
    const owner = underline || heading || rule ? this.listAt(indent) : undefined;
    const blockIndent = indent - (owner?.contentColumn ?? 0) <= 3;
    if (blockIndent && underline && this.paragraph && this.paragraph.owner === owner) {
      this.releaseHold();
      const hang = owner?.hang ?? 0;
      const size = Math.max(0, Math.min(this.paragraph.width, width) - hang);
      this.endParagraph();
      const mark = underline[1]![0] === '=' ? '═' : '─';
      this.emit([span(' '.repeat(hang)), span(mark.repeat(size), 'heading')]);
      return;
    }

    // Block starts within a list are relative to its content column, including
    // when they interrupt an open inline maths span.
    if (blockIndent && (rule || heading)) {
      this.endParagraph();
      this.dedent(indent);
      if (heading) {
        if (this.hasRows && !this.lastBlank) this.emit([]);
        const title = headingTitle(heading[1]!);
        for (const row of wrap(inline(title, this.options.redact), width)) {
          this.emit(row.map(piece => span(piece.text, 'heading', ...(piece.styles ?? []))));
        }
      } else this.emit([span('─'.repeat(Math.min(width, 40)), 'rule')]);
      return;
    }
    const list = listStart.exec(text);
    if (list) {
      this.listItem(text, list, sourceBreak);
      return;
    }

    const lazy = this.paragraph?.owner;
    const continuation = lazy?.block === 'paragraph' ? lazy : this.dedent(indent);
    const line = continuation ? this.continuationLine(text, indent, continuation, sourceBreak) : this.plainLine(text, sourceBreak);
    const interrupt = !!continuation && indent < continuation.contentColumn ||
      this.displayBoundary(line.text) || unindented.trimStart().startsWith('|');
    this.paragraphLine(line, interrupt);
  }

}

export function renderMarkdown(text: string, options: MarkdownOptions): string[] {
  const parser = new MarkdownParser({ ...options, width: () => options.width });
  return [...parser.push(text), ...parser.end()].map(row => paint(row, options.style));
}
