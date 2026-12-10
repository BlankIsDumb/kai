import type { Message } from '../api/threads.js';
import { partText } from '../render/history.js';
import { codeBlocks, type CodeBlock } from './code-blocks.js';
import { clipboardText } from './clipboard.js';

export type LastAnswer = { text: string; reasoning: string[] };
type CopySource = { original: string; source: string; key?: symbol; width: number; blocks?: CodeBlock[] };
const copyCache = new WeakMap<LastAnswer, CopySource>();

export function copySource(answer: LastAnswer, redact: (text: string) => string, width: number, key?: symbol): CopySource {
  const previous = copyCache.get(answer);
  if (key !== undefined && previous?.key === key && previous.original === answer.text && previous.width === width) return previous;
  // Redact before removing container prefixes or selecting a block.
  const copy = { original: answer.text, source: clipboardText(answer.text, redact), key, width };
  if (key !== undefined) copyCache.set(answer, copy);
  return copy;
}

export function answerBlocks(answer: LastAnswer | undefined, redact: (text: string) => string, width: number, key?: symbol) {
  if (!answer) return [];
  const copy = copySource(answer, redact, width, key);
  return copy.blocks ??= codeBlocks(copy.source, width);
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
