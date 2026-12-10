import { MarkdownParser, type MarkdownOptions } from './markdown.js';
import { paint, type Row } from './width.js';

type Options = Omit<MarkdownOptions, 'width'> & { width: () => number };

export class StreamRenderer {
  private readonly parser: MarkdownParser;

  constructor(private readonly options: Options) {
    this.parser = new MarkdownParser(options);
  }

  get holdingTable() { return this.parser.holdingTable; }
  get holding() { return this.parser.holding; }
  pendingProse() { return this.parser.pendingProse(); }

  private styled(rows: Row[]) {
    return rows.map(row => paint(row, this.options.style));
  }

  push(delta: string) { return this.styled(this.pushRows(delta)); }
  textEnd() { return this.styled(this.textEndRows()); }

  // A display interruption may print a diagnostic ahead of a pending row, but
  // cannot establish a source break. In particular it cannot split a secret or tag.
  boundary() { return this.styled(this.boundaryRows()); }

  end() { return this.styled(this.endRows()); }

  // The same rows before painting: spans with style names, already redacted by the parser.
  pushRows(delta: string): Row[] { return this.parser.push(delta); }
  textEndRows(): Row[] { return this.parser.textEnd(); }
  boundaryRows(): Row[] { return this.parser.boundary(); }
  endRows(): Row[] { return this.parser.end(); }
}
