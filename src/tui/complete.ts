import { segments } from '../render/width.js';

export type Match<T> = { entry: T; positions: number[] };

/** Positions are grapheme indices in the displayed name. Equal ranks retain the source order. */
export function complete<T>(entries: readonly T[], query: string, name: (entry: T) => string): Match<T>[] {
  const needle = Array.from(segments(query), ({ segment }) => segment.toLowerCase());
  const groups: Match<T>[][] = [[], [], []];
  for (const entry of entries) {
    const letters = Array.from(segments(name(entry)), ({ segment }) => segment.toLowerCase());
    let start = 0;
    while (start + needle.length <= letters.length && !needle.every((letter, i) => letters[start + i] === letter)) start++;
    if (start + needle.length <= letters.length) {
      groups[start === 0 ? 0 : 1]!.push({ entry, positions: needle.map((_letter, i) => start + i) });
      continue;
    }
    const positions: number[] = [];
    for (let i = 0; i < letters.length && positions.length < needle.length; i++) {
      if (letters[i] === needle[positions.length]) positions.push(i);
    }
    if (positions.length === needle.length) groups[2]!.push({ entry, positions });
  }
  return groups.flat();
}

/** Keep the selected item on screen even when the frame and both indicators have to go. */
export function completionWindow(length: number, selected: number, space: number) {
  const count = Math.max(0, Math.min(8, space, length));
  const startAt = (count: number) => Math.min(Math.max(0, selected - count + 1), length - count);
  const startFull = startAt(Math.min(8, length));
  const above = startFull > 0;
  const below = startFull + Math.min(8, length) < length;
  const spare = space - count;
  const rule = spare > 0;
  const showAbove = above && spare > 1;
  const showBelow = below && spare > 1 + Number(showAbove);
  return { start: startAt(count), count, rule, above: showAbove, below: showBelow };
}
