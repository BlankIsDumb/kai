import type { Message } from '../api/threads.js';
import { partText } from '../render/history.js';
import { codeBlocks, type CodeBlock } from './code-blocks.js';
import { clipboardText } from './clipboard.js';

export type LastAnswer = { text: string; reasoning: string[] };
const blockCache = new WeakMap<LastAnswer, { source: string; width: number; blocks: CodeBlock[] }>();

export function answerBlocks(answer: LastAnswer | undefined, redact: (text: string) => string, width: number) {
  if (!answer) return [];
  // Redact the entire source before removing container prefixes or selecting a block.
  const source = clipboardText(answer.text, redact);
  const previous = blockCache.get(answer);
  if (previous?.source === source && previous.width === width) return previous.blocks;
  const blocks = codeBlocks(source, width);
  blockCache.set(answer, { source, width, blocks });
  return blocks;
}

export const withoutLeadingThinking = (text: string) => text.replace(/^\s*<(think|thinking)>[\s\S]*?<\/\1>/u, '');

export function lastAnswerFrom(messages: Message[]): LastAnswer | undefined {
  let last: Message | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') { last = messages[i]; break; }
  }
  if (!last) return;
  return { text: withoutLeadingThinking(partText(last.parts, 'text')), reasoning: last.parts.flatMap(part =>
    part.type === 'reasoning' && typeof part.text === 'string' && /[\p{L}\p{N}]/u.test(part.text) ? [part.text] : []) };
}
