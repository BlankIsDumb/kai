import { setTimeout as delay } from 'node:timers/promises';
import type { ChatStream } from '../api/sse.js';
import type { Message } from '../api/threads.js';
import { abortable } from './abortable.js';
import { tuning } from './estimate.js';

export function reservedAnswerIds(sends: readonly {
  stream: Pick<ChatStream, 'messageId' | 'proposedId'>; match?: { messageId: string | null };
}[]) {
  // Earlier unmatched sends get first claim on either of their stream IDs when the snapshot is matched.
  const ids = sends.flatMap(({ match, stream }) => match?.messageId != null
    ? [match.messageId] : [stream.messageId, stream.proposedId]);
  return new Set(ids.filter((id): id is string => id !== null));
}

export function hasSavedCharge(messages: Message[], ids: readonly (string | null)[]) {
  // Use the same ID priority and transcript order as the caller's exact lookup.
  for (const id of ids) {
    if (id === null) continue;
    for (let i = messages.length - 1; i >= 0; i--) {
      const answer = messages[i]!;
      if (answer.role === 'assistant' && answer.messageId === id) {
        // The check ledger's knownCount accepts nonnegative whole microdollars, including zero.
        const charge = answer.metadata?.usdMicros;
        return typeof charge === 'number' && Number.isInteger(charge) && charge >= 0;
      }
    }
  }
  return false;
}

export async function readUsageSnapshot(read: (signal: AbortSignal) => Promise<Message[]>,
  charged: (messages: Message[]) => boolean, signal: AbortSignal, initial?: Message[],
  onSnapshot?: (messages: Message[]) => void) {
  const readOnce = () => {
    signal.throwIfAborted();
    return abortable(read(signal), signal);
  };
  // An unsuccessful first read follows the caller's existing error path.
  let messages = initial ?? await readOnce();
  onSnapshot?.(messages);
  for (let n = 0; n < tuning.usageRereads && !signal.aborted && !charged(messages); n++) {
    try {
      await abortable(delay(tuning.usageRereadMs, undefined, { signal }), signal);
      messages = await readOnce();
    } catch {
      // A failed reread leaves the last successful snapshot available for accounting.
      break;
    }
    onSnapshot?.(messages);
  }
  return { messages, cutShort: signal.aborted };
}
