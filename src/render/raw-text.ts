export function lastRelease(text: string, linesOnly: boolean) {
  const newline = text.lastIndexOf('\n');
  return linesOnly ? newline : Math.max(newline, text.lastIndexOf(' '), text.lastIndexOf('\t'));
}

export class RawTextBuffer {
  private pending: string[] = [];
  private lineBoundaries?: boolean;

  constructor(private readonly needsLines = () => false) {}

  push(delta: string) {
    if (!delta) return '';
    this.lineBoundaries ??= this.needsLines();
    // A raw secret containing a newline can still span releases. Keep CR and other
    // stripped controls inside the pending text so they can't hide a joined secret.
    const end = lastRelease(delta, this.lineBoundaries);
    if (end === -1) {
      this.pending.push(delta);
      return '';
    }
    const ready = this.flush() + delta.slice(0, end + 1);
    if (end + 1 < delta.length) this.pending.push(delta.slice(end + 1));
    return ready;
  }

  // A tool or printed status breaks the text part, so secrets spanning it
  // are outside the scope of this buffer.
  flush() {
    const text = this.pending.join('');
    this.pending = [];
    return text;
  }
}
