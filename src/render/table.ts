import { displayWidth, inlineRows, rowBreakTokens, rowText, span, wrap, type LongWords, type Row, type StyleName } from './width.js';

export type Alignment = 'left' | 'center' | 'right';

export function escaped(text: string, index: number) {
  let slashes = 0;
  while (text[--index] === '\\') slashes++;
  return slashes % 2 !== 0;
}

type CodeRange = { start: number; end: number; length: number };

export function codeRanges(text: string): CodeRange[] {
  const runs = Array.from(text.matchAll(/`+/g), match => ({ start: match.index, length: match[0].length }));
  const next = new Map<number, number>();
  const candidates: CodeRange[] = [];
  for (let index = runs.length - 1; index >= 0; index--) {
    const { start, length } = runs[index]!;
    // An escape takes the first backtick of an opener. Inside code, a closer
    // is the next complete run of the same length, even after a backslash.
    const skip = Number(escaped(text, start));
    const markerLength = length - skip;
    const close = next.get(markerLength);
    if (close !== undefined) candidates.push({ start: start + skip, end: close + markerLength, length: markerLength });
    next.set(length, start);
  }
  const ranges: CodeRange[] = [];
  for (const range of candidates.reverse()) {
    if (range.start >= (ranges.at(-1)?.end ?? 0)) ranges.push(range);
  }
  return ranges;
}

export function splitCells(line: string) {
  const text = line.trim();
  const cells: string[] = [];
  const code = codeRanges(text);
  let codeIndex = 0;
  let start = 1;
  for (let index = 1; index < text.length; index++) {
    const char = text[index];
    if (index === code[codeIndex]?.start) {
      index = code[codeIndex++]!.end - 1;
    } else if (char === '\\' && /[\\|`]/.test(text[index + 1] ?? '')) {
      index++;
    } else if (char === '|') {
      cells.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (start < text.length || !cells.length) cells.push(text.slice(start).trim());
  return cells;
}

export function tableAlignment(line: string): Alignment[] | undefined {
  const cells = splitCells(line);
  if (!cells.every(cell => /^:?-{2,}:?$/.test(cell))) return undefined;
  return cells.map(cell => cell.endsWith(':') ? cell.startsWith(':') ? 'center' : 'right' : 'left');
}

function columnWidths(natural: number[], minimum: number[], available: number) {
  const total = (values: number[]) => values.reduce((sum, width) => sum + width, 0);
  if (total(natural) <= available) return natural;
  if (total(minimum) > available) return undefined;
  // Find the highest common cap that fits. Columns with longer indivisible tokens
  // retain their minimum, and the remaining cells go to the widest capped columns.
  const cap = (index: number, maximum: number) => Math.max(minimum[index]!, Math.min(natural[index]!, maximum));
  let low = 0;
  let high = available;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (total(natural.map((_, i) => cap(i, middle))) <= available) low = middle;
    else high = middle - 1;
  }
  const widths = natural.map((_, i) => cap(i, low));
  let extra = available - total(widths);
  for (let i = 0; i < widths.length && extra > 0; i++) {
    if (cap(i, low + 1) > widths[i]!) {
      widths[i] = widths[i]! + 1;
      extra--;
    }
  }
  return widths;
}

const styled = (row: Row, style: StyleName): Row => row.map(piece => span(piece.text, style, ...(piece.styles ?? [])));

function records(header: Row[], body: Row[][], width: number, longWords: LongWords) {
  const rows: Row[] = [];
  if (!body.length) {
    for (const label of header) {
      for (const line of wrap(styled(label, 'bold'), width, longWords)) rows.push(line);
    }
    return rows;
  }
  const labels = header.slice(1).map(inlineRows);
  let labelWidth = 0;
  for (const label of labels) for (const part of label) labelWidth = Math.max(labelWidth, displayWidth(rowText(part)));
  for (const record of body) {
    for (const line of wrap(styled(record[0] ?? [], 'bold'), width, longWords)) rows.push(line);
    labels.forEach((label, index) => {
      const value = record[index + 1] ?? [];
      if (labelWidth > width / 2) {
        for (const part of label) {
          for (const line of wrap(styled(part, 'dim'), width - 2, longWords)) rows.push([span('  '), ...line]);
        }
        if (value.length) for (const line of wrap(value, width - 4, longWords)) rows.push([span('    '), ...line]);
      } else {
        const indent = ' '.repeat(labelWidth + 3);
        const available = width - indent.length;
        const wrapped = wrap(value, available, longWords);
        const labelRows = label.map(part => [span('  '), ...styled(part, 'dim')]);
        // Give an indivisible value its own row so its label does not soft-wrap with it.
        if (displayWidth(rowText(wrapped[0]!)) > available) {
          for (const line of labelRows) rows.push(line);
          for (const line of wrapped) rows.push([span(indent), ...line]);
        } else {
          const height = Math.max(label.length, wrapped.length);
          for (let line = 0; line < height; line++) {
            const part = label[line];
            const left = part ? [...labelRows[line]!, span(' '.repeat(labelWidth - displayWidth(rowText(part)) + 1))]
              : [span(indent)];
            rows.push([...left, ...(wrapped[line] ?? [])]);
          }
        }
      }
    });
  }
  return rows;
}

export function drawTable(header: Row[], align: Alignment[], body: Row[][], width: number, longWords: LongWords = 'keep') {
  const natural = header.map(() => 0);
  const minimum = header.map(() => 0);
  for (const row of [header, ...body]) {
    row.forEach((cell, index) => {
      for (const part of inlineRows(cell)) {
        const text = rowText(part);
        natural[index] = Math.max(natural[index]!, displayWidth(text));
        for (const token of rowBreakTokens(part, text)) minimum[index] = Math.max(minimum[index]!, token.width);
      }
    });
  }
  const widths = columnWidths(natural, minimum, width - 3 * header.length - 1);
  if (!widths) return records(header, body, width, longWords);
  const wrapCells = (cells: Row[]) => widths.map((column, index) => wrap(cells[index] ?? [], column, longWords));
  const wrappedBody: Row[][][] = [];
  for (const cells of body) {
    const wrapped = wrapCells(cells);
    if (wrapped.some(cell => cell.length > 6)) return records(header, body, width, longWords);
    wrappedBody.push(wrapped);
  }
  const border = (left: string, joint: string, right: string) =>
    [span(left + widths.map(column => '─'.repeat(column + 2)).join(joint) + right, 'frame')];
  const boxRow = (wrapped: Row[][], heading: boolean) => {
    const height = wrapped.reduce((max, cell) => Math.max(max, cell.length), 1);
    return Array.from({ length: height }, (_, line) => {
      const row: Row = [span('│', 'frame')];
      wrapped.forEach((cell, index) => {
        const content = cell[line] ?? [];
        const padding = widths[index]! - displayWidth(rowText(content));
        const left = align[index] === 'right' ? padding : align[index] === 'center' ? Math.floor(padding / 2) : 0;
        row.push(span(' '.repeat(left + 1)), ...(heading ? styled(content, 'bold') : content),
          span(' '.repeat(padding - left + 1)), span('│', 'frame'));
      });
      return row;
    });
  };
  const rows = [border('┌', '┬', '┐'), ...boxRow(wrapCells(header), true), border('├', '┼', '┤')];
  for (const row of wrappedBody) rows.push(...boxRow(row, false));
  rows.push(border('└', '┴', '┘'));
  return rows;
}
