import { MarkdownParser, sourceLines, stripControls } from '../render/markdown.js';

export type CodeBlock = { language: string; text: string; lines: number };

/** Use the renderer's fence ownership, including the depths of its quote/list containers. */
export function codeBlocks(source: string, width: number): CodeBlock[] {
  const lines = sourceLines(stripControls(source.replace(/\r\n?/gu, '\n')));
  const blocks: CodeBlock[] = [];
  let current: CodeBlock | undefined;
  let original = '';
  let hasNewline = false;
  const parser = new MarkdownParser({ width: () => width, reasoning: true, hint: '', fenceEvent: event => {
    if (event.kind === 'open') {
      current = { language: event.info.split(/\s/u, 1)[0] ?? '', text: '', lines: 0 };
      blocks.push(current);
    } else if (event.kind === 'close') current = undefined;
    else if (current) {
      // The renderer expands tabs to four spaces before removing container prefixes.
      // Map its content column back to the original line so that literal tabs survive copying.
      let indent = original.replaceAll('\t', '    ').length - event.text.length;
      let offset = 0;
      while (indent > 0 && offset < original.length) indent -= original[offset++] === '\t' ? 4 : 1;
      const text = ' '.repeat(Math.max(0, -indent)) + original.slice(offset);
      current.lines++;
      current.text += text + (hasNewline ? '\n' : '');
    }
  } });
  for (let i = 0; i < lines.length; i++) {
    original = lines[i]!;
    hasNewline = i < lines.length - 1;
    if (hasNewline) parser.push(original + '\n');
    else if (original) {
      parser.push(original);
      parser.end();
    }
  }
  return blocks;
}
