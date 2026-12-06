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

  private styled(rows: Row[]) {
    return rows.map(row => paint(row, this.options.style));
  }

  push(delta: string) { return this.styled(this.parser.push(delta)); }
  textEnd() { return this.styled(this.parser.textEnd()); }

  // A display interruption may print a diagnostic ahead of a pending row, but
  // cannot establish a source break. In particular it cannot split a secret or tag.
  boundary() { return this.styled(this.parser.boundary()); }

  end() { return this.styled(this.parser.end()); }
}
