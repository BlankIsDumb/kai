const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter(undefined, { granularity: 'word' });
const dictionaryScript = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const cjk = /[\p{Unified_Ideograph}\p{Script=Hiragana}\p{Script=Katakana}々〇ー\uf900-\ufaff\u{2f800}-\u{2fa1f}]/u;
const opening = /[「『（《〈【]$/u;
const closing = /^[、。，．！？：；」』）》〉】]/u;
const zero = /[\p{M}\p{Cf}]/u;
const textPictograph = /\p{Extended_Pictographic}/u;
// Pinned approximation of East Asian W/F: the list title ranges, including Jamo and
// supplementary CJK extensions, with narrow gaps around ambiguous characters removed.
const wide = /[\u1100-\u115f\u231a-\u231b\u2329-\u232a\u2e80-\u2e99\u2e9b-\u2ef3\u2f00-\u2fd5\u2ff0-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{16fe4}\u{17000}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{20000}-\u{3fffd}]/u;
const joinedEmoji = /\p{Extended_Pictographic}[\p{M}\p{Emoji_Modifier}]*\u200d\p{Extended_Pictographic}/u;
const flag = /^\p{Regional_Indicator}{2}$/u;
const emoji = /^\p{Emoji_Presentation}$/u;

export const segments = (text: string) => graphemes.segment(text);

export function graphemeWidth(segment: string) {
  if (segment.includes('\ufe0e')) return 1;
  if (segment.includes('\ufe0f') || joinedEmoji.test(segment) || flag.test(segment) || emoji.test(segment)) return 2;
  // Text-presentation pictographs always occupy one cell under this policy.
  if (textPictograph.test(segment) && !/\p{Emoji_Presentation}/u.test(segment)) return 1;
  let width = 0;
  for (const point of segment) if (!zero.test(point)) width += wide.test(point) ? 2 : 1;
  return width;
}

export function displayWidth(text: string) {
  if (/^[\x20-\x7e]*$/.test(text)) return text.length;
  let width = 0;
  for (const { segment } of segments(text)) width += graphemeWidth(segment);
  return width;
}

export function ellipsize(text: string, width: number) {
  if (displayWidth(text) <= width) return text;
  if (width <= 0) return '';
  let used = 0;
  for (const { segment, index } of segments(text)) {
    used += graphemeWidth(segment);
    if (used >= width) return text.slice(0, index) + '…';
  }
  return text;
}

export type BreakToken = { start: number; end: number; width: number };

export function breakTokens(text: string): BreakToken[] {
  const tokens: BreakToken[] = [];
  const add = (start: number, end: number) =>
    tokens.push({ start, end, width: displayWidth(text.slice(start, end)) });
  for (const match of text.matchAll(/\S+/gu)) {
    const source = match[0];
    const offset = match.index;
    if (source.startsWith('ๆ') && tokens.length && tokens.at(-1)!.end < offset) {
      // Mai yamok travels with the preceding word, including the intervening spaces.
      const previous = tokens.at(-1)!;
      previous.width += displayWidth(text.slice(previous.end, offset)) + displayWidth(source);
      previous.end = offset + source.length;
      continue;
    }
    const thai = dictionaryScript.test(source);
    const ideographs = cjk.test(source);
    if (!thai && !ideographs) {
      add(offset, offset + source.length);
      continue;
    }
    const breaks = new Set<number>();
    if (thai) {
      let previous = false;
      for (const { index, segment, isWordLike } of words.segment(source)) {
        const current = !!isWordLike && dictionaryScript.test(segment);
        if (previous && current && !segment.startsWith('ๆ')) breaks.add(index);
        previous = current;
      }
    }
    if (ideographs) {
      let previous = '';
      for (const { index, segment } of segments(source)) {
        if (index && (cjk.test(previous) || cjk.test(segment)) && !opening.test(previous) && !closing.test(segment)) {
          breaks.add(index);
        }
        previous = segment;
      }
    }
    let start = offset;
    for (const index of [...breaks].sort((a, b) => a - b)) {
      add(start, offset + index);
      start = offset + index;
    }
    add(start, offset + source.length);
  }
  return tokens;
}

type Terminal = { isTTY?: boolean; columns?: number };

export function renderEnabled(terminal: Terminal, markdown: boolean, options: {
  raw?: boolean; json?: boolean; streamJson?: boolean;
}) {
  return terminal.isTTY === true && (terminal.columns ?? 80) >= 21 &&
    markdown && !options.raw && !options.json && !options.streamJson;
}

export const usableWidth = (terminal: Terminal) => Math.max((terminal.columns ?? 80) - 1, 20);

export function answerHeader(width: number, name: string, time?: string, usd?: string, tokens?: string) {
  const fields = [name, ...[time, usd, tokens].filter((field): field is string => field !== undefined)];
  const label = () => '── ' + fields.join(' · ') + ' ';
  while (fields.length > 1 && displayWidth(label()) > width) fields.pop();
  fields[0] = ellipsize(name, width - 4);
  const header = label();
  return header + '─'.repeat(Math.max(0, width - displayWidth(header)));
}

export type StyleName = 'heading' | 'bold' | 'dim' | 'italic' | 'strikethrough' | 'code' | 'user' | 'math' |
  'rule' | 'frame' | 'bullet' | 'link' | 'error' | 'warning' | 'notice';
export type Style = Record<StyleName, (text: string) => string>;
export type Span = { text: string; styles?: readonly StyleName[] };
export type Row = Span[];

const plain = (text: string) => text;
export const plainStyle: Style = {
  heading: plain, bold: plain, dim: plain, italic: plain, strikethrough: plain, code: plain, user: plain, math: plain,
  rule: plain, frame: plain, bullet: plain, link: plain, error: plain, warning: plain, notice: plain,
};
export const span = (text: string, ...styles: StyleName[]): Span => ({ text, styles });
export const rowText = (row: Row) => row.map(piece => piece.text).join('');
export const paint = (row: Row, style: Style) => row.map(piece => piece.styles?.reduceRight(
  (text, name) => style[name](text), piece.text) ?? piece.text).join('');

export function rowBreakTokens(row: Row, text = rowText(row)) {
  if (!text.includes(' ') || !row.some(piece => piece.styles?.includes('code'))) return breakTokens(text);
  // A run between words can break even across a code span's edge. Protect
  // the rest of the run so a chosen break drops exactly one code space.
  let start = 0;
  const breakable = row.map(piece => {
    const pieceStart = start;
    start += piece.text.length;
    if (!piece.styles?.includes('code')) return piece.text;
    return piece.text.replace(/ +/g, (spaces, offset: number) => {
      const before = text[pieceStart + offset - 1] ?? ' ';
      const after = text[pieceStart + offset + spaces.length] ?? ' ';
      const protectedSpaces = '\ufffd'.repeat(spaces.length);
      return /\S/u.test(before) && /\S/u.test(after) ? ' ' + protectedSpaces.slice(1) : protectedSpaces;
    });
  }).join('');
  return breakTokens(breakable);
}

// A newline span is an inline break introduced by the scanner. Source
// newlines have already been consumed by the block parser.
export function inlineRows(row: Row): Row[] {
  if (!row.some(piece => piece.text === '\n')) return [row];
  const rows: Row[] = [[]];
  for (const piece of row) {
    if (piece.text === '\n') rows.push([]);
    else rows.at(-1)!.push(piece);
  }
  const trim = (pieces: Row, fromStart: boolean) => {
    let index = fromStart ? 0 : pieces.length - 1;
    while (pieces[index]) {
      const piece = pieces[index]!;
      const text = fromStart ? piece.text.trimStart() : piece.text.trimEnd();
      if (text) {
        if (text !== piece.text) pieces[index] = { ...piece, text };
        break;
      }
      index += fromStart ? 1 : -1;
    }
    return fromStart ? pieces.slice(index) : pieces.slice(0, index + 1);
  };
  for (let i = 0; i < rows.length; i++) {
    if (i) rows[i] = trim(rows[i]!, true);
    if (i < rows.length - 1) rows[i] = trim(rows[i]!, false);
  }
  let start = 0;
  let end = rows.length;
  while (start < end && !rows[start]!.length) start++;
  while (end > start && !rows[end - 1]!.length) end--;
  return start === end ? [[]] : rows.slice(start, end);
}

export type LongWords = 'keep' | 'break';

export function wrap(row: Row, width: number, longWords: LongWords = 'keep'): Row[] {
  // A single ASCII token has no dictionary breaks, and each byte occupies
  // one column. This is common for short prose and replayed literal lines.
  const piece = row[0];
  if (row.length === 1 && piece && /^[\x21-\x7e]+$/.test(piece.text) &&
    (longWords === 'keep' || piece.text.length <= width)) return [[{ ...piece }]];
  return inlineRows(row).flatMap(part => wrapLine(part, width, longWords));
}

function wrapLine(row: Row, width: number, longWords: LongWords): Row[] {
  const text = rowText(row);
  const tokens = rowBreakTokens(row, text);
  if (!tokens.length) return [[]];
  const rows: Row[] = [];
  let pieceIndex = 0;
  let pieceStart = 0;
  const emit = (start: number, end: number) => {
    const result: Row = [];
    while (pieceIndex < row.length) {
      const piece = row[pieceIndex]!;
      const pieceEnd = pieceStart + piece.text.length;
      const from = Math.max(start, pieceStart);
      const to = Math.min(end, pieceEnd);
      if (from < to) result.push({ ...piece, text: text.slice(from, to) });
      if (end < pieceEnd) break;
      pieceIndex++;
      pieceStart = pieceEnd;
    }
    rows.push(result);
  };
  let start = tokens[0]!.start;
  let end = start;
  let used = 0;
  for (const token of tokens) {
    const gap = displayWidth(text.slice(end, token.start));
    const next = used + gap + token.width;
    if (end > start && next > width) {
      emit(start, end);
      start = token.start;
      used = token.width;
    } else used = next;
    end = token.end;
    if (longWords !== 'break' || token.width <= width) continue;

    // Advance through the token once. The emit cursor preserves styles even
    // when a grapheme crosses a span boundary, and the last piece stays open.
    const word = text.slice(token.start, end);
    if (/^[\x20-\x7e]+$/.test(word)) {
      const size = Math.max(1, Math.floor(width));
      while (end - start > size) {
        emit(start, start + size);
        start += size;
      }
      used = end - start;
    } else {
      used = 0;
      for (const { index, segment } of segments(word)) {
        const at = token.start + index;
        const cells = graphemeWidth(segment);
        if (at > start && (used + cells > width || used > width)) {
          emit(start, at);
          start = at;
          used = 0;
        }
        used += cells;
      }
    }
  }
  emit(start, end);
  return rows;
}

export type WidthSetting = 'auto' | 'full' | number;

// kai chat's full interface: answers use the largest of 60, 80, 100 and 120 columns that fits (the usable width
// below 61), the whole usable width, or a fixed number capped at the usable width.
export function answerWidth(usable: number, setting: WidthSetting = 'auto') {
  usable = Math.max(1, usable);
  if (setting === 'full') return usable;
  if (typeof setting === 'number') return Math.max(1, Math.min(setting, usable));
  return [120, 100, 80, 60].find(step => step <= usable) ?? usable;
}
