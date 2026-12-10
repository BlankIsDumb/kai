import { createColors } from 'picocolors';
import { plainStyle, type Style, type StyleName } from './width.js';

export const themes = ['default', 'light', 'basic'] as const;
export type Theme = typeof themes[number];
export type ColorStream = { isTTY?: boolean; getColorDepth?(): number };

export const hasColor = (stream: ColorStream) => stream.isTTY === true && process.env.NO_COLOR === undefined;

// The ANSI effects under basic are the original renderer's exact bytes. Help and
// progress use the accent palette only, since they were plain under the old look.
const ansi = createColors(true);
const basic: Style = {
  ...plainStyle, bold: ansi.bold, heading: ansi.bold, dim: ansi.dim, rule: ansi.dim,
  italic: ansi.italic, strikethrough: ansi.strikethrough, code: ansi.yellow, user: ansi.cyan, notice: ansi.yellow,
};

const palette = {
  heading: [0xffc658, 0xa47128], strikethrough: [0xb8a1c9, 0x6e6185], code: [0xc4efd9, 0x3b8b68],
  math: [0x93b4dd, 0x5c6eb1], rule: [0x746bae, 0xb8a1c9], frame: [0x746bae, 0xb8a1c9],
  bullet: [0xa788d9, 0x7959ad], link: [0x7289da, 0x5c6eb1], user: [0xc4efd9, 0x3b8b68],
  dim: [0x8f969e, 0x5f6670], notice: [0xffc658, 0xa47128], error: [0xe86f6e, 0xd25050], warning: [0xf29067, 0xb85c2e],
} satisfies Partial<Record<StyleName, [number, number]>>;

type RGB = [number, number, number];
const rgb = (hex: number): RGB => [hex >> 16, (hex >> 8) & 255, hex & 255];
const cube = [0, 95, 135, 175, 215, 255];
const greys = Array.from({ length: 24 }, (_, index): RGB => {
  const grey = 8 + 10 * index;
  return [grey, grey, grey];
});
const xterm = [...cube.flatMap(r => cube.flatMap(g => cube.map((b): RGB => [r, g, b]))), ...greys];

export function nearestXterm([r, g, b]: RGB) {
  let best = 0;
  let distance = Infinity;
  xterm.forEach(([red, green, blue], index) => {
    const next = (r - red) ** 2 + (g - green) ** 2 + (b - blue) ** 2;
    if (next < distance) {
      distance = next;
      best = index;
    }
  });
  return 16 + best;
}

type TerminalStyle = Style & { accented: boolean };
const plainTerminal: TerminalStyle = { ...plainStyle, accented: false };
const basicTerminal: TerminalStyle = { ...basic, accented: false };
const styles = new Map<string, TerminalStyle>();

export function themeStyle(theme: Theme, stream: ColorStream): TerminalStyle {
  if (!hasColor(stream)) return plainTerminal;
  const depth = stream.getColorDepth?.() ?? 24;
  if (theme === 'basic' || depth <= 4) return basicTerminal;
  const key = theme + ':' + depth;
  const cached = styles.get(key);
  if (cached) return cached;
  const style: TerminalStyle = { ...plainStyle, accented: true, bold: ansi.bold, italic: ansi.italic };
  for (const name of Object.keys(palette) as (keyof typeof palette)[]) {
    const color = rgb(palette[name][theme === 'light' ? 1 : 0]);
    const open = '\x1b[38;' + (depth === 8 ? '5;' + nearestXterm(color) : '2;' + color.join(';')) + 'm';
    const close = '\x1b[39m';
    const foreground = (text: string) => open + text.replaceAll(close, open) + close;
    style[name] = name === 'heading' ? text => ansi.bold(foreground(text))
      : name === 'strikethrough' ? text => ansi.strikethrough(foreground(text))
      : name === 'link' ? text => ansi.underline(foreground(text)) : foreground;
  }
  styles.set(key, style);
  return style;
}
