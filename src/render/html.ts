import { codeRanges, escaped } from './table.js';
import type { StyleName } from './width.js';

export type Range = { start: number; end: number };
export type Tag = Range & { kind: 'tag'; name: string; closing: boolean; attributes: string };
export type Angle = Tag | (Range & { kind: 'comment' | 'autolink' });

export const tagStyles = new Map<string, StyleName>([
  ['b', 'bold'], ['strong', 'bold'], ['i', 'italic'], ['em', 'italic'],
  ['code', 'code'], ['kbd', 'code'], ['samp', 'code'], ['tt', 'code'],
  ['s', 'strikethrough'], ['del', 'strikethrough'], ['strike', 'strikethrough'],
]);
export const inlineTags = new Set([...tagStyles.keys(), 'u', 'ins', 'mark', 'small', 'big',
  'span', 'font', 'p', 'div', 'center', 'sup', 'sub', 'a', 'br']);

export function pairTags(tokens: Angle[]) {
  const pairs = new Map<number, Tag>();
  if (!tokens.some(token => token.kind === 'tag' && token.closing)) return pairs;
  const stack: Tag[] = [];
  const byName = new Map<string, Tag[]>();
  for (const token of tokens) {
    if (token.kind !== 'tag' || token.name === 'br') continue;
    if (!token.closing) {
      let opens = byName.get(token.name);
      if (!opens) byName.set(token.name, opens = []);
      opens.push(token);
      stack.push(token);
      continue;
    }
    const opening = byName.get(token.name)?.at(-1);
    if (!opening) continue;
    // A crossing close makes intervening openers literal. Each opener is
    // popped once; a closer with no match never searches the stack.
    while (stack.length) {
      const top = stack.pop()!;
      byName.get(top.name)!.pop();
      if (top === opening) break;
    }
    pairs.set(opening.start, opening);
    pairs.set(token.start, opening);
  }
  return pairs;
}

export function tagHref(attributes: string) {
  const attr = /([^\s="']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'][^\s]*)))?/yu;
  const space = /\s+/yu;
  let start = 0;
  while (start < attributes.length) {
    attr.lastIndex = start;
    const match = attr.exec(attributes);
    if (!match) {
      // Skip stray syntax in attribute text. A name inside a quoted value
      // is never a candidate for href.
      const char = attributes[start]!;
      space.lastIndex = start;
      if (space.test(attributes)) start = space.lastIndex;
      else if (char === '"' || char === "'") {
        const end = attributes.indexOf(char, start + 1);
        if (end < 0) return '';
        start = end + 1;
      } else start++;
      continue;
    }
    if (match[1]!.toLowerCase() === 'href') return (match[2] ?? match[3] ?? match[4] ?? '').trim();
    start = attr.lastIndex;
  }
  return '';
}

const tagPattern = /<(\/?)([A-Za-z][A-Za-z0-9]*)(\s[^<>]*|\/)?>/yu;
export function tagAt(text: string, start: number): Tag | undefined {
  tagPattern.lastIndex = start;
  const match = tagPattern.exec(text);
  if (!match) return;
  const closing = !!match[1];
  const name = match[2]!.toLowerCase();
  const tail = match[3] ?? '';
  const voidTag = name === 'br' || name === 'hr';
  if (closing ? voidTag || !!tail.trim() : tail.endsWith('/') && !voidTag) return;
  return { kind: 'tag', start, end: tagPattern.lastIndex, name, closing, attributes: tail };
}

const autolink = /<(?:https?:\/\/|mailto:)[^\s<>]+>/iyu;

export function angleTokens(text: string, code: Range[] | undefined, start: number,
  allowedTags?: ReadonlySet<string>): Angle[] {
  if (!text.includes('<', start) || !text.includes('>', start)) return [];
  code ??= codeRanges(text);
  const tokens: Angle[] = [];
  let codeIndex = 0;
  let closerCode = 0;
  let closer = -1;
  for (let at = text.indexOf('<', start); at !== -1; at = text.indexOf('<', at + 1)) {
    while (code[codeIndex] && code[codeIndex]!.end <= at) codeIndex++;
    const nextCode = code[codeIndex];
    if (nextCode && nextCode.start <= at) {
      at = nextCode.end - 1;
      continue;
    }
    if (escaped(text, at)) continue;
    let token: Angle | undefined;
    if (text.startsWith('<!--', at)) {
      // Cache the next closer, including a failed search, for later openers.
      if (closer < at + 4) {
        closer = text.indexOf('-->', at + 4);
        while (closer !== -1) {
          while (code[closerCode] && code[closerCode]!.end <= closer) closerCode++;
          const range = code[closerCode];
          if (!range || range.start >= closer + 3) break;
          closer = text.indexOf('-->', Math.max(closer + 1, range.end));
        }
        if (closer === -1) closer = Infinity;
      }
      if (closer !== Infinity) token = { kind: 'comment', start: at, end: closer + 3 };
    } else {
      autolink.lastIndex = at;
      if (autolink.test(text)) token = { kind: 'autolink', start: at, end: autolink.lastIndex };
      else {
        const tag = allowedTags && tagAt(text, at);
        if (tag && allowedTags.has(tag.name)) token = tag;
      }
      if (token && nextCode && nextCode.start < token.end) token = undefined;
    }
    if (token) {
      tokens.push(token);
      at = token.end - 1;
    }
  }
  return tokens;
}

export function onlyAngles(text: string, tokens: Angle[], allowComments: boolean) {
  let end = 0;
  for (const token of tokens) {
    if (token.kind === 'autolink' || token.kind === 'comment' && !allowComments ||
      token.kind === 'tag' && token.name === 'center' && token.attributes.trim() ||
      text.slice(end, token.start).trim()) return false;
    end = token.end;
  }
  return end > 0 && !text.slice(end).trim();
}

const entities = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™',
  mdash: '—', ndash: '–', hellip: '…', rarr: '→', larr: '←', times: '×', divide: '÷',
  plusmn: '±', le: '≤', ge: '≥', ne: '≠', deg: '°',
}));

export function decodeEntities(text: string) {
  return text.replace(/&([A-Za-z]{2,6}|#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});/g, (source, name: string) => {
    if (name[0] !== '#') return entities.get(name) ?? source;
    const hex = name[1]?.toLowerCase() === 'x';
    const point = parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (point < 0x20 || point >= 0x7f && point <= 0x9f || point === 0x2028 || point === 0x2029 ||
      point >= 0xd800 && point <= 0xdfff || point > 0x10ffff) return source;
    return point === 0xa0 ? ' ' : String.fromCodePoint(point);
  });
}
