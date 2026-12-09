import type { ChatStream } from '../api/sse.js';
import { isTimestamp, type Message } from '../api/threads.js';
import { KaiError, readObject } from '../errors.js';
import { knownCount, updateEntry, type LedgerEntry } from './check-budget.js';
import { exactUsage, historyTurn, totalUsage, type Turn, type Usage } from './history.js';

type Match = Omit<Turn, 'chars'>;
export type CheckSend = LedgerEntry & {
  stream: ChatStream; chars: number; startedAt: number; match?: Match; usage?: Usage | null;
};

export function isSummary(message: Message) {
  const metadata = readObject(message.metadata);
  return message.role === 'system' && metadata !== undefined &&
    (Object.hasOwn(metadata, 'compactionSourceMessageIds') || Object.hasOwn(metadata, 'compactedThroughCreatedAt'));
}

function retainUsage(fresh: Usage | null, previous: Usage | null | undefined) {
  if (!fresh) return previous;
  const usdMicros = knownCount(fresh.usdMicros) ?? previous?.usdMicros ?? null;
  return { ...fresh, usdMicros, usd: usdMicros === null ? null : usdMicros / 1e6,
    promptTokens: knownCount(fresh.promptTokens) ?? previous?.promptTokens ?? null,
    completionTokens: knownCount(fresh.completionTokens) ?? previous?.completionTokens ?? null,
    reasoningTokens: knownCount(fresh.reasoningTokens) ?? previous?.reasoningTokens ?? null,
    totalTokens: knownCount(fresh.totalTokens) ?? previous?.totalTokens ?? null,
    incomplete: fresh.incomplete ?? previous?.incomplete ?? null,
    quotaCharged: fresh.quotaCharged ?? previous?.quotaCharged ?? null,
    modelId: fresh.modelId || previous?.modelId || null };
}

export function checkAnswerIds(sent: CheckSend, used: ReadonlySet<string>) {
  const matchedId = sent.match?.messageId;
  return matchedId != null ? [matchedId] :
    [sent.stream.messageId, sent.stream.proposedId].filter((id): id is string => id !== null && !used.has(id));
}

export function matchTranscript(messages: Message[], sends: CheckSend[]) {
  const assistants = new Map(messages.filter(message => message.role === 'assistant').map(message => [message.messageId, message]));
  // Reserve earlier matches even when the current transcript omits the answer.
  const used = new Set(sends.flatMap(sent => sent.match?.messageId == null ? [] : [sent.match.messageId]));
  return sends.map(sent => {
    const ids = checkAnswerIds(sent, used);
    const answer = ids.map(id => assistants.get(id)).find(message => message !== undefined);
    if (!answer) {
      if (sends.length === 1 && !sent.match) {
        sent.usage = retainUsage(exactUsage(messages, ids, sent.startedAt), sent.usage);
      }
      return undefined;
    }
    used.add(answer.messageId);
    const seen = historyTurn(messages, [answer.messageId], value => value);
    const usage = exactUsage(messages, [answer.messageId], sent.startedAt, { fallback: false });
    const previous = sent.match;
    // Date-only usage was never attributable to this answer. Once the ID matches,
    // retain only the figures observed for the identified turn.
    sent.usage = retainUsage(usage, previous ? sent.usage : null);
    updateEntry(sent, seen, usage);
    const noCache = knownCount(seen.noCacheTokens) ?? previous?.noCacheTokens ?? null;
    sent.match = {
      ...seen, modelId: seen.modelId || previous?.modelId || null,
      usdMicros: knownCount(seen.usdMicros) ?? previous?.usdMicros ?? null,
      promptTokens: sent.promptTokens, completionTokens: sent.completionTokens, cacheReadTokens: sent.cacheReadTokens,
      noCacheTokens: noCache !== null && sent.promptTokens !== null && noCache > sent.promptTokens ? null : noCache,
      reasoningTokens: knownCount(seen.reasoningTokens) ?? previous?.reasoningTokens ?? null,
      secondsSincePreviousAnswer: seen.secondsSincePreviousAnswer ?? previous?.secondsSincePreviousAnswer ?? null,
    };
    return answer;
  });
}

export function verifyFollowUp({ threadIds, thread, read, safety }: {
  threadIds: ReadonlySet<string>; thread: string;
  read: { messages: Message[]; matches: (Message | undefined)[] } | { error: KaiError } | undefined;
  safety?: KaiError;
}) {
  if (safety) return safety;
  if (read && 'error' in read && read.error.code.startsWith('AUTH_')) return read.error;
  const changed = (reason: string) => new KaiError('SITE_CHANGED', "A round couldn't be verified: " + reason + '.');
  if ([...threadIds].some(id => id !== thread)) return changed('the site reported a different chat ID');
  if (!read || 'error' in read) return changed("the messages couldn't be read");
  const answer = read.matches.at(-1);
  if (!answer || read.matches.some(message => message === undefined)) return changed("an answer couldn't be matched");
  const models = read.matches.map(message => message?.metadata?.modelId);
  if (models.some(model => !model)) return changed("the model couldn't be verified");
  if (read.messages.some(message => isSummary(message) &&
      !(isTimestamp(message.createdAt) && isTimestamp(answer.createdAt) && message.createdAt >= answer.createdAt))) {
    return changed('the chat may have been summarised');
  }
  if (new Set(models).size > 1) return new KaiError('MODEL_SWAP', 'The model changed during the check.');
}

export function exactCheckUsage(sends: CheckSend[], redact: (text: string) => string) {
  const usages = sends.map(sent => sends.length === 1 || sent.match ? sent.usage ?? null : null);
  const usage = totalUsage(usages);
  if (!usage) return null;
  return { ...usage, ...(usages.some(turn => turn?.usdMicros == null) ? { usd: null, usdMicros: null } : {}),
    modelId: usage.modelId === null ? null : redact(usage.modelId) };
}

export function exactCheckTurn(sent: CheckSend, redact: (text: string) => string): Turn {
  const match = sent.match ?? historyTurn([], [], redact);
  return { ...match, messageId: match.messageId === null ? null : redact(match.messageId),
    modelId: match.modelId === null ? null : redact(match.modelId), chars: sent.chars };
}
