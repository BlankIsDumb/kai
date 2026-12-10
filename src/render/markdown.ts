import { codeRanges, drawTable, escaped, splitCells, tableAlignment, type Alignment } from './table.js';
import { angleTokens, decodeEntities, inlineTags, onlyAngles, pairTags, tagHref, tagStyles, type Angle, type Range } from './html.js';
import { scriptText, texToLines, textCommands } from './tex.js';
import { displayWidth, ellipsize, inlineRows, paint, rowText, span, wrap,
  type LongWords, type Row, type Style, type StyleName } from './width.js';

export type Redact = (text: string) => string;
const identity: Redact = text => text;
export const stripControls = (text: string) => text.replace(
  /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '',
);
// A preview can end between bytes of an escape. Keep the entire unfinished
// suffix out of both block classification and the search for release points.
export const stripPendingControls = (text: string) => stripControls(text.replace(
  /(?:(?:\x1b\[|\x9b)[0-?]*[ -/]*|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*\x1b?|\x1b[ -/]*)$/u, '',
));
// Tabs use a fixed four-space expansion before any container columns are measured.
export const cleanLine = (text: string, redact: Redact = identity) =>
  redact(stripControls(redact(text)).replaceAll('\t', '    '));
export const sourceLines = (text: string) => text.replace(/\r\n?/g, '\n').split('\n');
export const safeMetadata = (text: string, redact: Redact = identity) =>
  redact(stripControls(redact(text).replace(/\r\n?/g, '\n')).replace(/[\n\t\u2028\u2029]/g, ' '));
export const unquote = (title: string) => title.replace(/^(?:"([\s\S]*)"|“([\s\S]*)”)$/, (_match, straight, curly) => straight ?? curly);

type Inline = { start: number; end: number; row: Row; label?: { text: string; start: number; sameAsDestination: boolean } };
type InlineResult = { row: Row; hasAngles: boolean };
type Emphasis = Range & { styles: StyleName[]; pair: number; close?: boolean; matched?: boolean };
type Delimiter = { start: number; token: string; codeIndex: number; close?: number; group?: number; chained?: boolean };
const wordCharacter = /[\p{L}\p{N}\p{M}]/u;
const textCommand = /\\([A-Za-z]+)\s*\{/y;
const bareUrl = /(?<![\w<])https?:\/\/[^\s<>()]+/gu;

function* ordered<A extends Range, B extends Range>(first: A[], second: B[]): Generator<A | B> {
  let i = 0;
  let j = 0;
  while (i < first.length || j < second.length) {
    if (j === second.length || i < first.length && first[i]!.start <= second[j]!.start) yield first[i++]!;
    else yield second[j++]!;
  }
}

class InlineStyles {
  private readonly markdown = new Map<number, StyleName[]>();
  private readonly markdownCounts = new Map<StyleName, number>();
  private readonly html = new Map<StyleName, Set<number>>();
  private cached?: StyleName[];

  changeMarkdown({ pair, styles, close }: Emphasis, origin: number) {
    if (close) this.markdown.delete(origin + pair);
    else this.markdown.set(origin + pair, styles);
    for (const style of styles) this.markdownCounts.set(style, (this.markdownCounts.get(style) ?? 0) + (close ? -1 : 1));
    this.cached = undefined;
  }

  changeHtml(pair: number, style: StyleName, close: boolean) {
    let opens = this.html.get(style);
    if (!opens) this.html.set(style, opens = new Set());
    const first = opens.values().next().value;
    if (close) opens.delete(pair);
    else opens.add(pair);
    if (first !== opens.values().next().value) this.cached = undefined;
  }

  get current(): StyleName[] {
    if (this.cached) return this.cached;
    // Only one HTML entry per style can contribute. Markdown entries keep
    // their order and duplicates, even when a crossing HTML pair closes.
    const html: { pair: number; style: StyleName }[] = [];
    for (const [style, opens] of this.html) {
      const pair = opens.values().next().value;
      if (pair !== undefined && !this.markdownCounts.get(style)) html.push({ pair, style });
    }
    html.sort((a, b) => a.pair - b.pair);
    const styles: StyleName[] = [];
    let next = 0;
    for (const [pair, markdown] of this.markdown) {
      while (html[next] && html[next]!.pair < pair) styles.push(html[next++]!.style);
      styles.push(...markdown);
    }
    while (html[next]) styles.push(html[next++]!.style);
    return this.cached = styles;
  }
}

// The brace groups of text commands (\text{…}, \mbox{…}, …) outside code, as nested ranges
// in order of their opening brace. Maths delimiters inside them belong to the text, so an
// outer span never takes one as its closer.
function textGroups(text: string, code: Range[], includeOpen: boolean, start: number) {
  const groups: { start: number; end: number }[] = [];
  const open: number[] = [];
  let codeIndex = 0;
  for (let index = start; index < text.length; index++) {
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

function inlineSpans(text: string, links = true, probe?: InlineProbe, paragraph = false,
  inherited?: InlineStyles, origin = 0): InlineResult {
  // Ordinary text and lone comment openers need no delimiter state. This
  // also keeps replay of a released comment cheap when every line is plain.
  if (!/[`\\$[*_~&]/u.test(text) && !text.includes('://') && !(text.includes('<') && text.includes('>'))) {
    return { row: [span(text, ...(inherited?.current ?? []))], hasAngles: false };
  }
  const definition = paragraph ? /^ *(\[[^\]]+\]:)/.exec(text) : undefined;
  const first = definition?.[0].length ?? 0;
  const code = codeRanges(text.slice(first)).map(range => ({
    ...range, start: range.start + first, end: range.end + first,
  }));
  const angles = angleTokens(text, code, first, inlineTags);
  const hasAngles = angles.length > 0;
  // A line made entirely of adjacent tag tokens has no other delimiters
  // to scan. Keep a run of literal tags together for wrapping and painting.
  const angleOnly = !first && angles.at(-1)?.end === text.length && angles.every((token, index) =>
    token.kind === 'tag' && token.name !== 'br' && token.start === (angles[index - 1]?.end ?? 0));
  const anglePairs = angleOnly ? pairTags(angles) : undefined;
  if (anglePairs?.size === 0) return { row: [span(text, ...(inherited?.current ?? []))], hasAngles };
  const delimiters: Delimiter[] = [];
  const opaque: Range[] = [];
  let offset = first;
  let codeIndex = 0;
  const scan = (end: number) => {
    for (const match of text.slice(offset, end).matchAll(/\\[()]|\$\$?|\[|\]|\\[!-\/:-@[-`{-~]/g)) {
      delimiters.push({ start: offset + match.index, token: match[0], codeIndex });
    }
  };
  // Comments can contain code spans. Skip those spans without losing the
  // original code indices used when an enclosing maths span stays literal.
  for (const range of ordered(angles, code)) {
    if (range.start >= offset) {
      scan(range.start);
      opaque.push(range);
      offset = range.end;
      if ('length' in range) delimiters.push({ start: range.start, token: '`', codeIndex });
    }
    if ('length' in range) codeIndex++;
  }
  scan(text.length);
  // Each delimiter belongs to its innermost text group, or to none (-1).
  if (text.includes('\\')) {
    const groups = textGroups(text, opaque, probe !== undefined, first);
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
  let urlRange = 0;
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
      // Destinations advance with the delimiter scan, so the opaque range
      // cursor never has to revisit the source of an earlier link.
      while (opaque[urlRange] && opaque[urlRange]!.end <= label) urlRange++;
      let level = 1;
      let end = label + 2;
      for (; end < text.length && level; end++) {
        if (end === opaque[urlRange]?.start) end = opaque[urlRange++]!.end - 1;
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
      const sameAsDestination = name === url;
      if (!image && sameAsDestination && !/[&<]/.test(name)) atoms.push({ start, end, row: destination });
      else {
        const title = image ? literal(start, label + 1, codeIndex) : [];
        atoms.push({ start: image ? start - 1 : start, end,
          label: image ? undefined : { text: name, start: after, sameAsDestination },
          row: [...title, span(' ('), ...destination, span(')')],
        });
      }
    } else if (token.startsWith('\\')) {
      atoms.push({ start, end: after, row: [span(token.slice(1))] });
    }
  }

  // An enclosing link or maths span owns its source. A link label will be
  // scanned again in its own inline scope when emitted.
  const freeAngles: Angle[] = [];
  let taken = 0;
  for (const angle of angles) {
    while (atoms[taken] && atoms[taken]!.end <= angle.start) taken++;
    if (atoms[taken] && atoms[taken]!.start < angle.end) continue;
    freeAngles.push(angle);
  }
  const constructs = [...ordered(atoms, freeAngles)];
  const urls: Range[] = [];
  const findUrls = (start: number, end: number) => {
    const source = text.slice(start, end);
    if (!source.includes('://')) return;
    for (const match of source.matchAll(bareUrl)) {
      let length = match[0].length;
      while (length && !/[A-Za-z0-9/]/.test(match[0][length - 1]!)) length--;
      if (length) urls.push({ start: start + match.index, end: start + match.index + length });
    }
  };
  offset = first;
  for (const item of constructs) {
    findUrls(offset, item.start);
    offset = item.end;
  }
  findUrls(offset, text.length);

  const markers: Emphasis[] = [];
  const open: { token: string; marker: Emphasis }[] = [];
  const protectedRanges = [...ordered(constructs, urls)];
  let atom = 0;
  for (const match of text.matchAll(/\*+|_+|~+/g)) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;
    if (start < first) continue;
    while (protectedRanges[atom] && protectedRanges[atom]!.end <= start) atom++;
    // A run may start at an escaped marker and still have a valid delimiter after it.
    const claimed = protectedRanges[atom];
    const from = claimed && claimed.start <= start ? claimed.end : start;
    const marker = text.slice(from, end);
    if (!marker || escaped(text, from) || !/^(?:\*{1,3}|_{1,3}|~~)$/.test(marker)) continue;
    const before = text[from - 1] ?? ' ';
    const after = text[end] ?? ' ';
    if (marker[0] === '_' && wordCharacter.test(before) && wordCharacter.test(after)) continue;
    const styles: StyleName[] = marker === '~~' ? ['strikethrough']
      : marker.length === 3 ? ['bold', 'italic'] : marker.length === 2 ? ['bold'] : ['italic'];
    const previous = open.at(-1);
    if (previous?.token === marker && previous.marker.end < from && !/\s/u.test(before)) {
      open.pop();
      previous.marker.matched = true;
      markers.push({ start: from, end, styles, pair: previous.marker.pair, close: true, matched: true });
    } else if (!/\s/u.test(after)) {
      const item = { start: from, end, styles, pair: from };
      markers.push(item);
      open.push({ token: marker, marker: item });
    }
  }
  const row: Row = [];
  const active = inherited ?? new InlineStyles();
  const pairs = anglePairs ?? pairTags(freeAngles);
  let length = 0;
  let linksPrinted = 0;
  let continuesText = false;
  // Track the edges of visible text while an anchor is open. Nested anchors
  // can check their trimmed length without rescanning each other's content.
  const visible: { index: number; offset: number; start: number; end: number }[] = [];
  type Capture = { at: number; length: number; links: number; visible: number };
  const capture = (): Capture => ({ at: row.length, length, links: linksPrinted, visible: visible.length });
  const rewind = (saved: Capture) => {
    row.length = saved.at;
    length = saved.length;
    linksPrinted = saved.links;
    visible.length = saved.visible;
    continuesText = false;
  };
  const anchors = new Map<number, Capture & { url: string }>();
  let script: (Capture & { pair: number; mark: '^' | '_'; styles: StyleName[] }) | undefined;
  const measure = (value: string) => {
    if (anchors.size) {
      const leading = value.length - value.trimStart().length;
      if (leading < value.length) {
        const index = row.length - 1;
        const offset = length + value.length - row[index]!.text.length;
        visible.push({ index, offset, start: length + leading, end: length + value.trimEnd().length });
      }
    }
    length += value.length;
  };
  const append = (value: string, styles: readonly StyleName[] = active.current) => {
    if (!value) return;
    continuesText = false;
    row.push(span(value, ...styles));
    measure(value);
    if (styles.includes('link')) linksPrinted++;
  };
  const appendText = (value: string) => {
    if (!value) return;
    // An opaque literal or a removed comment does not create a style
    // boundary in the surrounding text. Keep the existing ANSI span intact.
    if (continuesText) {
      row.at(-1)!.text += value;
      measure(value);
    } else append(value);
    continuesText = true;
  };
  const handleAngle = (angle: Angle) => {
    if (angle.kind !== 'tag') {
      if (angle.kind === 'autolink') append(text.slice(angle.start + 1, angle.end - 1), [...active.current, 'link']);
      return;
    }
    if (angle.name === 'br') {
      append('\n');
      return;
    }
    const opening = pairs.get(angle.start);
    if (!opening) {
      appendText(text.slice(angle.start, angle.end));
      return;
    }
    const { name, start } = opening;
    const style = tagStyles.get(name);
    if (style) {
      continuesText = false;
      active.changeHtml(origin + start, style, angle.closing);
    } else if (name === 'sup' || name === 'sub') {
      continuesText = false;
      if (!angle.closing && !script) {
        script = { ...capture(), pair: start, mark: name === 'sup' ? '^' : '_', styles: active.current };
      } else if (angle.closing && script?.pair === start) {
        if (script.links === linksPrinted) {
          const value = inlineRows(row.slice(script.at)).map(rowText).join('');
          rewind(script);
          if (value) append(scriptText(value, script.mark), script.styles);
        }
        script = undefined;
      }
    } else if (name === 'a') {
      if (!angle.closing) {
        const url = tagHref(opening.attributes);
        if (url) {
          continuesText = false;
          anchors.set(start, { ...capture(), url });
        }
      } else {
        const anchor = anchors.get(start);
        if (!anchor) return;
        continuesText = false;
        anchors.delete(start);
        const first = visible[anchor.visible];
        const last = visible.at(-1);
        let label: Row | undefined;
        if (first && last && last.end - first.start === anchor.url.length) {
          const trimmed = row.slice(first.index, last.index + 1).map((piece, index) => {
            const at = first.index + index;
            const from = at === first.index ? first.start - first.offset : 0;
            const to = at === last.index ? last.end - last.offset : piece.text.length;
            return { ...piece, text: piece.text.slice(from, to) };
          });
          if (rowText(trimmed) === anchor.url) label = trimmed;
        }
        if (!first || label) {
          rewind(anchor);
          if (!label) append(anchor.url, [...active.current, 'link']);
          else for (const piece of label) {
            const styles = piece.styles ?? [];
            append(piece.text, styles.includes('link') ? styles : [...styles, 'link']);
          }
        } else {
          append(' (');
          append(anchor.url, [...active.current, 'link']);
          append(')');
        }
        if (!anchors.size) visible.length = 0;
      }
    }
  };
  const addText = (start: number, end: number) => {
    const source = text.slice(start, end);
    if (source.includes('://')) {
      let from = 0;
      for (const match of source.matchAll(bareUrl)) {
        const sourceUrl = match[0];
        let end = sourceUrl.length;
        while (end > 0 && /[.,;:!?]/u.test(sourceUrl[end - 1]!)) end--;
        const url = sourceUrl.slice(0, end);
        appendText(decodeEntities(source.slice(from, match.index)));
        append(url, [...active.current, 'link']);
        from = match.index + url.length;
      }
      if (from < source.length) appendText(decodeEntities(source.slice(from)));
    } else appendText(decodeEntities(source));
  };
  if (definition) {
    const marker = definition[1]!;
    row.push(span(text.slice(0, first - marker.length)), span(marker, 'dim'));
  }
  offset = first;
  for (const item of ordered(constructs, markers.filter(marker => marker.matched))) {
    if (item.start > offset) addText(offset, item.start);
    if ('styles' in item) {
      continuesText = false;
      active.changeMarkdown(item, origin);
    } else if ('kind' in item) handleAngle(item);
    else {
      continuesText = false;
      let pieces = item.row;
      if (item.label) {
        // Pairing stops at the label boundary, but the label's styles still
        // combine with the pairs already open around the whole link.
        const { row: label } = inlineSpans(item.label.text, false, undefined, false, active, origin + item.label.start);
        if (item.label.sameAsDestination && rowText(label) === item.label.text) {
          // Omit the parentheses when the scanned label is still the URL.
          pieces = pieces.slice(1, -1);
        } else for (const piece of label) {
          append(piece.text, piece.styles ?? []);
        }
      }
      for (const piece of pieces) append(piece.text, [...active.current, ...(piece.styles ?? [])]);
    }
    offset = item.end;
  }
  if (offset < text.length || !row.length && !text) addText(offset, text.length);
  return { row, hasAngles };
}

export function inline(text: string, redact: Redact = identity): Row {
  return inlineRows(inlineSpans(text).row).flatMap((part, index) =>
    index ? [span('\n'), ...redactRow(part, redact)] : redactRow(part, redact));
}

export function redactRow(row: Row, redact: Redact = identity): Row {
  const visible = rowText(row);
  const safe = redact(visible);
  return safe === visible ? row : [span(safe)];
}

export type MarkdownOptions = {
  width: number; style: Style; reasoning: boolean; hint: string; redact?: Redact; longWords?: LongWords;
};
export type FenceEvent = { kind: 'open'; info: string } | { kind: 'line'; text: string } | { kind: 'close' };
type ParserOptions = Omit<MarkdownOptions, 'width' | 'style'> & {
  width: () => number; fenceEvent?: (event: FenceEvent) => void;
  onRestart?: (offset: number) => void;
};
type Table = { header: Row[]; align: Alignment[]; body: Row[][]; chars: number; headingChars: number; drawn: boolean; owner?: ListLevel };
const tableStart = /^ {0,3}\|/;
const fenceStart = /^( *)(`{3,}|~{3,})(.*)$/u;
const thinkingStart = /^ {0,3}<(thinking|think)>/u;
const rootLine = /^(?: {0,3})(?![ >])/u;
const listStart = /^( *)([-*+]|\d+[.)])\s+(.*)$/u;
const atxStart = /^ {0,3}#{1,6}\s+(.*)$/u;
const quoteStart = /^ *> ?/u;
const innerQuoteStart = /^ {0,3}> ?/u;
const ruleLine = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/u;
const setextLine = /^ {0,3}(=+|-+)\s*$/u;
const breakTags = new Set(['br']);
const invisibleTags = new Set(['details', 'div', 'p', 'center']);
const invisibleStart = /^(?:<!--|<\/?(?:details|div|p|center)[\s>])/iu;
const lineTags = new Set(['summary', 'details', 'hr']);
const leadingSpaces = (text: string) => /^ */u.exec(text)![0].length;

function quotedInner(text: string) {
  let prefix = quoteStart.exec(text)?.[0];
  if (!prefix) return text;
  for (let depth = 1; prefix && depth <= 8; depth++) {
    text = text.slice(prefix.length);
    prefix = innerQuoteStart.exec(text)?.[0];
  }
  const indent = leadingSpaces(text);
  return indent < 4 ? text.slice(indent) : '';
}

function wholeTag(text: string): { summary: string } | { rule: true } | undefined {
  if (!/^<(?:details|summary|hr)[\s/>]/iu.test(text)) return;
  const source = text.trimEnd();
  const tokens = angleTokens(source, undefined, 0, lineTags);
  const first = tokens[0];
  if (first?.kind !== 'tag' || first.start || first.closing) return;
  if (first.name === 'hr' && first.end === source.length) return { rule: true };
  const summary = first.name === 'details' ? tokens[1] : first;
  if (summary?.kind !== 'tag' || summary.name !== 'summary' || summary.closing ||
    source.slice(first.end, summary.start).trim()) return;
  const close = tokens.find(token => token.start >= summary.end && token.kind === 'tag' &&
    token.name === 'summary' && token.closing);
  if (close?.end === source.length) {
    return { summary: source.slice(summary.end, close.start) };
  }
}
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
type SourceLine = { text: string; chars: number; sourceBreak: boolean };
export type PendingProse = { text: string; indent: { hang: number; quote: number }; prefix: string; padding?: string };

export function withoutPendingComments(text: string) {
  if (!text.includes('<!--')) return text;
  let visible = '';
  let end = 0;
  for (const token of angleTokens(text, undefined, 0, inlineTags)) {
    if (token.kind !== 'comment') continue;
    visible += text.slice(end, token.start);
    end = token.end;
  }
  visible += text.slice(end);
  return visible.includes('<!--') ? undefined : visible;
}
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
  private sourceLength = 0;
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
  private comment?: { lines: SourceLine[]; chars: number };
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

  private finishedRows() {
    const rows = this.takeRows();
    const { redact } = this.options;
    // The outer parser sees the row after the last list indent or quote bar is in place.
    return redact && !this.depth ? rows.map(row => redactRow(row, redact)) : rows;
  }

  private emit(row: Row) {
    this.hasRows = true;
    this.lastBlank = row.length === 0;
    // The restart tracker discards root output. Quote children still pass
    // rows to their parent so its blank-row bookkeeping sees them.
    if (this.depth || !this.options.onRestart) this.rows.push(row);
  }

  private beginThinking(tag: string) {
    this.releaseComment();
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
        this.options.width(), this.options.longWords)) this.emit(row);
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

  /** Read the current source line without advancing a block, inline hold, or pending CR. */
  pendingProse(): PendingProse | undefined {
    const redact = this.options.redact ?? identity;
    return this.pendingLine(redact(stripPendingControls(redact(this.chunks.join('')))));
  }

  private pendingLine(source: string): PendingProse | undefined {
    if (!source || this.ended || this.thinking || this.hiddenOnLine || this.fence || this.display || this.comment ||
        this.hold || this.candidate || this.table) return;
    const rendered = source.replaceAll('\t', '    ');
    const indent = leadingSpaces(rendered);
    const bare = rendered.slice(indent);
    if (!bare.trim()) return;
    // Container columns are measured after expanding tabs, but keep source
    // tabs for the whole-text redaction and release checks.
    const sourceOffset = (column: number) => {
      let offset = 0;
      while (column > 0) column -= source[offset++] === '\t' ? 4 : 1;
      return column === 0 ? offset : undefined;
    };
    const quote = this.quotePrefix(rendered);
    const quoted = this.quoteLine(rendered, indent, false, quote);
    const list = listStart.exec(rendered);
    const owner = this.paragraph?.owner ?? this.listAt(indent);
    // As in classify(), a continuation can stay in an existing quote, but
    // indented code takes ownership before a new quote can open.
    if (!quoted && (this.code && indent >= this.code.column ||
        !list && !this.paragraph && indent >= (owner?.contentColumn ?? 0) + 4)) return;
    if (quoted || quote) {
      const owner = quoted ? this.quote?.owner : this.listAt(indent);
      const child = quoted ? this.quote!.child : this.quoteChild(owner);
      const offset = sourceOffset(quoted ? rendered.length - quoted.text.length : quote!.length);
      if (offset === undefined) return;
      const inner = child.pendingLine(source.slice(offset));
      if (!inner) return;
      const hang = owner?.hang ?? 0;
      return { text: inner.text, prefix: source.slice(0, offset) + inner.prefix,
        indent: { hang: hang + inner.indent.hang, quote: 1 + inner.indent.quote },
        padding: ' '.repeat(hang) + '│ ' + (inner.padding ?? '') };
    }
    const content = list ? list[3]! : bare;
    if (fenceStart.test(rendered) || atxStart.test(content) || ruleLine.test(content) || setextLine.test(content) ||
        tableStart.test(content) || this.displayBoundary(content) || wholeTag(content.trimEnd())) return;
    // Block prefixes may still become an opener. Decline a preview until the suffix disambiguates it.
    if (!content.trim() || /^(?:[<>|`~\\]|\$\$|\$\s*$|#{1,6}(?:\s|$)|[-*+=_]+\s*$|\d+[.)]?$)/u.test(content)) return;
    const column = rendered.length - content.length;
    const offset = sourceOffset(column);
    if (offset === undefined) return;
    const hang = list ? column : owner?.hang ?? Math.min(indent, 8, Math.floor(this.options.width() / 3));
    return { text: source.slice(offset), indent: { hang, quote: 0 }, prefix: source.slice(0, offset), padding: ' '.repeat(hang) };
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

  private restartAt(offset: number) {
    const { onRestart } = this.options;
    if (onRestart && !this.thinking && !this.fence && !this.candidate && !this.table && !this.display &&
        !this.lateClosers.size && !this.lateBareClosers.size && !this.quote && !this.lists.length &&
        !this.paragraph && !this.code && !this.hold && !this.comment) onRestart(offset);
  }

  push(delta: string) {
    if (this.ended || !delta) return [];
    const offset = this.sourceLength;
    const tracking = !this.depth && this.options.onRestart !== undefined;
    if (tracking) this.sourceLength += delta.length;
    let start = 0;
    if (this.pendingCR) {
      this.pendingCR = false;
      this.complete(true);
      if (delta[0] === '\n') start = 1;
      if (tracking) this.restartAt(offset + start);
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
      if (tracking) this.restartAt(offset + start);
      breaks.lastIndex = start;
    }
    this.append(delta.slice(start));
    return this.finishedRows();
  }

  boundary(): Row[] {
    return this.quote?.child.boundary() ?? [];
  }

  textEnd() {
    if (this.pendingCR || this.chunks.length || this.hiddenOnLine) this.complete(this.pendingCR);
    this.pendingCR = false;
    this.releaseComment();
    if (this.quote) this.quoteRows(this.quote.child.textEnd());
    this.releaseHold();
    this.flushTable();
    return this.finishedRows();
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
      for (const row of wrap([span(note, 'dim')], this.options.width(), this.options.longWords)) this.emit(row);
    }
    return rows.concat(this.finishedRows());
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
        for (const row of wrap([span(value, 'dim')], this.options.width() - 2, this.options.longWords)) {
          this.emit([span('  '), ...row]);
        }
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
    if (!trimmed.startsWith('\\') && !trimmed.startsWith('$')) return false;
    const opener = bareOpen.exec(text)?.[2];
    return trimmed === '\\]' || trimmed.startsWith('\\[') || displayOpen.test(text) ||
      trimmed.startsWith('$$') && displayLine.test(text) ||
      !!opener && bareOpeners.has(opener) || !!bareLine.exec(text) || bareCloser.test(trimmed);
  }

  private lazyQuoteLine(text: string): boolean {
    if (quoteStart.test(text) || listStart.test(text) || fenceStart.test(text) || atxStart.test(text) ||
      setextLine.test(text) || ruleLine.test(text) || tableStart.test(text) || this.displayBoundary(text) ||
      /^ {0,3}</u.test(text) && wholeTag(text.trimStart())) return false;
    return this.quote?.child.lazyQuoteLine(text) ?? !!this.paragraph;
  }

  private quotePrefix(text: string) {
    return this.depth < 8 && this.options.width() >= 12 ? quoteStart.exec(text)?.[0] : undefined;
  }

  private quoteChild(owner: ListLevel | undefined) {
    const hang = owner?.hang ?? 0;
    return new MarkdownParser({ ...this.options,
      width: () => Math.max(owner ? 1 : 10, this.options.width() - hang - 2),
    }, this.depth + 1);
  }

  private quoteLine(text: string, indent: number, blank: boolean, quote: string | undefined) {
    const active = this.quote;
    if (!active) return;
    // A blank can end quote prose and let an indented code block take ownership.
    if (active.blank && !blank && indent >= 4 && indent >= (this.listAt(indent)?.contentColumn ?? 0) + 4) return;
    const column = active.owner?.contentColumn ?? 0;
    if (quote && indent >= column) return { text: text.slice(quote.length), unmarkedBlank: false };
    const relative = text.slice(Math.min(indent, column));
    if (blank || active.child.lazyQuoteLine(relative)) return { text: relative, unmarkedBlank: blank };
  }

  private hasQuotedBlock() {
    let child = this.quote?.child;
    while (child?.quote) child = child.quote.child;
    return !!(child?.fence || child?.display);
  }

  private feedQuote(text: string, chars: number, sourceBreak: boolean, unmarkedBlank = false) {
    const quote = this.quote!;
    const { child } = quote;
    quote.blank = !text.trim();
    if (child.classify(text, chars, sourceBreak)) quote.blank = true;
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
      else for (const row of wrap([span(text, 'math')], available, this.options.longWords)) emit([span(pad), ...row]);
    }
  }

  private tableBatch() {
    const table = this.table!;
    if (table.drawn && !table.body.length) return;
    for (const row of drawTable(table.header, table.align, table.body, this.options.width(), this.options.longWords)) {
      this.emit(row);
    }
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

  private releaseComment() {
    const held = this.comment;
    if (!held) return;
    this.comment = undefined;
    // Replay source lines through quote routing with their original markers
    // and source breaks. Only opening another held comment is suppressed.
    for (const { text, chars, sourceBreak } of held.lines) this.classify(text, chars, sourceBreak, false);
  }

  private holdComment(line: SourceLine) {
    const held = this.comment ??= { lines: [], chars: 0 };
    const closer = held.lines.length ? line.text.indexOf('-->') : -1;
    held.lines.push(line);
    held.chars += line.chars;
    if (closer >= 0 && held.lines.length <= 50 && held.chars <= 4000) {
      this.comment = undefined;
      const rest = line.text.slice(closer + 3).trimStart();
      if (rest) {
        const prefix = /^[ >]*/u.exec(line.text)![0];
        this.classify(cleanLine(prefix + rest, this.options.redact), line.chars, line.sourceBreak);
      }
    } else if (held.lines.length >= 50 || held.chars >= 4000) this.releaseComment();
  }

  private classify(text: string, chars: number, sourceBreak: boolean, allowComment = true): boolean | void {
    if (this.fence) {
      const closing = fenceStart.exec(text);
      const { marker, indent } = this.fence;
      if (closing && closing[2]![0] === marker[0] && closing[2]!.length >= marker.length && !closing[3]!.trim()) {
        this.fence = undefined;
        this.options.fenceEvent?.({ kind: 'close' });
      } else {
        const leading = leadingSpaces(text);
        const content = text.slice(Math.min(leading, indent));
        this.options.fenceEvent?.({ kind: 'line', text: content });
        this.emit([span(' '.repeat(2 + Math.min(indent, 8)) + content, 'code')]);
      }
      return;
    }

    const indent = leadingSpaces(text);
    let bare = text.slice(indent).trimEnd();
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

    if (this.comment) {
      if (/^[ >]*(?:`{3}|~{3})/u.test(text)) {
        this.releaseComment();
        return this.classify(text, chars, sourceBreak);
      }
      this.holdComment({ text, chars, sourceBreak });
      return;
    }

    const inner = !this.depth && bare.startsWith('>') ? quotedInner(bare) : bare;
    const maybeBreak = /^<br[\s/>]/iu.test(bare);
    const maybeInvisible = !this.depth && invisibleStart.test(inner) && (allowComment || inner.includes('>'));
    let breakBlank = false;
    if ((maybeBreak || maybeInvisible) && !this.hasQuotedBlock() &&
      indent < (this.listAt(indent)?.contentColumn ?? 0) + 4) {
      if (maybeBreak && onlyAngles(bare, angleTokens(bare, undefined, 0, breakTags), false)) {
        breakBlank = true;
        text = bare = '';
      } else if (maybeInvisible) {
        const tokens = angleTokens(inner, undefined, 0, invisibleTags);
        if (onlyAngles(inner, tokens, true)) return;
        if (allowComment && inner.startsWith('<!--') && tokens[0]?.start !== 0) {
          this.holdComment({ text, chars, sourceBreak });
          return;
        }
      }
    }
    const blank = !bare;
    const quote = bare.startsWith('>') ? this.quotePrefix(text) : undefined;
    if (this.quote) {
      const quoted = this.quoteLine(text, indent, blank, quote);
      if (quoted) {
        this.feedQuote(quoted.text, chars, sourceBreak, quoted.unmarkedBlank);
        return breakBlank;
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

    if (this.indentedCode(text, indent)) return breakBlank;
    if (blank) {
      this.endParagraph();
      if (!this.lastBlank) this.emit([]);
      return breakBlank;
    }

    const fence = fenceStart.exec(text);
    // A fence can open at any indent. Once an indented code block owns a
    // line, its text (including any marker that looks like a fence) is literal.
    if (fence) {
      this.endParagraph();
      this.dedent(indent);
      this.fence = { marker: fence[2]!, indent: fence[1]!.length };
      this.options.fenceEvent?.({ kind: 'open', info: fence[3]!.trim() });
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

    const mathStart = bare.startsWith('\\') || bare.startsWith('$');
    const late = mathStart ? bareCloser.exec(bare) : null;
    const begin = mathStart ? bareOpen.exec(text) : null;
    const oneLine = mathStart ? bareLine.exec(text) : null;
    const owner = late || begin || oneLine ? this.listAt(indent) : undefined;
    const pendingBare = owner ? owner.lateClosers : this.lateBareClosers;
    if (late ? pendingBare?.delete(late[1]!) : mathStart && this.lateClosers.delete(bare)) {
      this.endParagraph();
      if (late) this.dedent(indent);
      return;
    }
    if (quote) {
      this.endParagraph();
      const owner = this.dedent(indent);
      const child = this.quoteChild(owner);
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

    if (!mathStart) {
      this.prose(text, indent, sourceBreak);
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

  private drawParagraph(line: ParagraphLine, parsed?: InlineResult) {
    const { hang, prefix, owner, text, sourceBreak } = line;
    const content = sourceHardBreak(text, sourceBreak) && text.endsWith('\\') ? text.slice(0, -1) : text;
    const { row, hasAngles } = parsed ?? inlineSpans(content, true, undefined, true);
    const wrapped = inlineRows(row).flatMap(part =>
      wrap(redactRow(part, this.options.redact), this.options.width() - hang, this.options.longWords));
    if (hasAngles && !wrapped.some(part => part.length) && !prefix.some(piece => piece.styles?.includes('bullet'))) return;
    let widest = 0;
    wrapped.forEach((part, index) => {
      widest = Math.max(widest, displayWidth(rowText(part)));
      const assembled = !index ? [...prefix, ...part] : part.length && hang ? [span(' '.repeat(hang)), ...part] : part;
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
        const parsed = inlineSpans(joined, true, probe, true);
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
      const parsed = inlineSpans(text, true, probe, true);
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
    const html = wholeTag(unindented);
    const rule = ruleLine.test(unindented) || !!html && 'rule' in html;
    // Only a possible block start needs a column lookup. Ordinary lazy lines
    // already have their owner, even if they carry no indentation at all.
    const owner = underline || heading || rule || html ? this.listAt(indent) : undefined;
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
    if (blockIndent && (rule || heading || html)) {
      this.endParagraph();
      this.dedent(indent);
      if (heading) {
        if (this.hasRows && !this.lastBlank) this.emit([]);
        const title = headingTitle(heading[1]!);
        for (const row of wrap(inline(title, this.options.redact), width, this.options.longWords)) {
          this.emit(row.map(piece => span(piece.text, 'heading', ...(piece.styles ?? []))));
        }
      } else if (html && 'summary' in html) {
        const title = inline(html.summary, this.options.redact);
        const styled = title.map(piece => span(piece.text, 'bold', ...(piece.styles ?? [])));
        const wrapped = wrap(styled, width - 2, this.options.longWords);
        if (!wrapped.some(row => row.length)) return;
        wrapped.forEach((row, index) => {
          const assembled = !index ? [span('▸ '), ...row] : row.length ? [span('  '), ...row] : row;
          this.emit(redactRow(assembled, this.options.redact));
        });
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
