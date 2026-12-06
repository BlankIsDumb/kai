import { themeStyle } from '../src/render/theme.js';

// Byte assertions exercise ANSI even when the test runner inherits NO_COLOR.
export function basicTestStyle() {
  const saved = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  try { return themeStyle('basic', { isTTY: true }); }
  finally { if (saved !== undefined) process.env.NO_COLOR = saved; }
}
