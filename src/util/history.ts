import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isTimestamp, type Message } from '../api/threads.js';
import type { Effort } from '../config.js';
import { readObject, type ErrorCode } from '../errors.js';
import { isMissing } from '../paths.js';

export type Cost = { dailyPct: number; combinedPct: number };
export type Usage = {
  usdMicros: number | null; usd: number | null; promptTokens: number | null; completionTokens: number | null;
  reasoningTokens: number | null; totalTokens: number | null; incomplete: boolean | null;
  quotaCharged: boolean | null; modelId: string | null;
};
export type Turn = {
  matched: boolean; messageId: string | null; modelId: string | null; usdMicros: number | null;
  promptTokens: number | null; completionTokens: number | null; reasoningTokens: number | null;
  noCacheTokens: number | null; cacheReadTokens: number | null; secondsSincePreviousAnswer: number | null;
};
export type HistoryRow = {
  ts: string; cmd: 'ask' | 'review' | 'chat'; model: string; effort: Effort; modelUsed: string | null; threadId: string | null;
  promptChars: number; estimatedTokens?: number; estimatedCombinedPctRaw: number | null;
  estimatedCombinedPct: number | null; cost: Cost | null;
  usage: Usage | null; durationSec: number; finishReason: string | null; swapped: boolean; ok: boolean; errorCode?: ErrorCode;
  sends: number; turns: Turn[];
};

export function exactUsage(messages: Message[], ids: (string | null)[], startedAt: number, { fallback = true } = {}): Usage | null {
  const assistants = messages.filter(message => message.role === 'assistant').reverse();
  // Prefer the server's start event, then the proposed ID. Timestamps are a fallback for
  // streams that do not provide either ID in saved history.
  const match = ids.filter(id => id !== null).map(id => assistants.find(message => message.messageId === id))
    .find(message => message !== undefined) ?? (fallback ? assistants.find(message => message.createdAt >= startedAt) : undefined);
  const meta = match?.metadata;
  if (!meta) return null;
  return {
    usdMicros: meta.usdMicros ?? null, usd: meta.usdMicros == null ? null : meta.usdMicros / 1e6,
    promptTokens: meta.promptTokens ?? null, completionTokens: meta.completionTokens ?? null,
    reasoningTokens: meta.reasoningTokens ?? null, totalTokens: meta.totalTokens ?? null,
    incomplete: meta.incomplete ?? null, quotaCharged: meta.quotaCharged ?? null, modelId: meta.modelId ?? null,
  };
}

export function historyTurn(messages: Message[], ids: (string | null)[], redact: (text: string) => string): Turn {
  // Try IDs in stream/proposed order. A nearby timestamp may belong to an unrelated send.
  let index = -1;
  for (const id of ids) {
    if (id === null) continue;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role === 'assistant' && message.messageId === id) {
        index = i;
        break;
      }
    }
    if (index !== -1) break;
  }
  const match = messages[index];
  let secondsSincePreviousAnswer: number | null = null;
  if (match && isTimestamp(match.createdAt)) {
    // List order gives us the preceding answer even when the site inserted a newer summary between them.
    for (let i = index - 1; i >= 0; i--) {
      const previous = messages[i]!;
      if (previous.role !== 'assistant') continue;
      if (isTimestamp(previous.updatedAt) && match.createdAt >= previous.updatedAt) {
        secondsSincePreviousAnswer = Math.round((match.createdAt - previous.updatedAt) / 1000);
      }
      break;
    }
  }
  const meta = match?.metadata;
  const aiSdk = readObject(readObject(meta?.rawUsage)?.aiSdk);
  const input = readObject(aiSdk?.inputTokenDetails);
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;
  const text = (value: unknown) => typeof value === 'string' ? redact(value) : null;
  return {
    matched: match !== undefined, messageId: text(match?.messageId), modelId: text(meta?.modelId),
    usdMicros: number(meta?.usdMicros), promptTokens: number(meta?.promptTokens),
    completionTokens: number(meta?.completionTokens), reasoningTokens: number(meta?.reasoningTokens),
    noCacheTokens: number(input?.noCacheTokens), cacheReadTokens: number(input?.cacheReadTokens), secondsSincePreviousAnswer,
  };
}

export function totalUsage(turns: (Usage | null)[]): Usage | null {
  if (turns.length <= 1) return turns[0] ?? null;
  const known = turns.filter(turn => turn !== null);
  if (!known.length) return null;
  const sum = (field: 'usdMicros' | 'promptTokens' | 'completionTokens' | 'reasoningTokens' | 'totalTokens') => {
    const values = known.flatMap(turn => turn[field] ?? []);
    return values.length ? values.reduce((total, value) => total + value, 0) : null;
  };
  const usdMicros = sum('usdMicros');
  return {
    usdMicros, usd: usdMicros === null ? null : usdMicros / 1e6,
    promptTokens: sum('promptTokens'), completionTokens: sum('completionTokens'),
    reasoningTokens: sum('reasoningTokens'), totalTokens: sum('totalTokens'),
    incomplete: known.length < turns.length || known.some(turn => turn.incomplete === true) ? true :
      known.every(turn => turn.incomplete === false) ? false : null,
    quotaCharged: known.some(turn => turn.quotaCharged === true) ? true :
      known.length === turns.length && known.every(turn => turn.quotaCharged === false) ? false : null,
    modelId: known.filter(turn => turn.modelId !== null).at(-1)?.modelId ?? null,
  };
}

export const formatUsd = (value: number) => '$' + value.toFixed(4);

export async function appendHistory(path: string, row: HistoryRow) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600 });
}

export async function readHistory(path: string) {
  let log: string;
  try {
    log = await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  return log.split('\n').flatMap(line => {
    try {
      const row = readObject(JSON.parse(line));
      return row ? [row] : [];
    } catch { return []; } // An interrupted append can leave an incomplete line.
  });
}

export function median(values: number[]) {
  if (!values.length) return undefined;
  values = [...values].sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

type History = Awaited<ReturnType<typeof readHistory>>;

export function modelMultiplier(history: History, model: string, weeklyPer100k?: number) {
  const samples: number[] = [];
  for (let i = history.length - 1; i >= 0 && samples.length < 10; i--) {
    const row = history[i]!;
    if (row.cmd === 'chat' || row.ok !== true || row.swapped === true || row.model !== model) continue;
    if (typeof row.sends === 'number' && row.sends > 1) continue;
    const actual = readObject(row.cost)?.combinedPct;
    const raw = row.estimatedCombinedPctRaw;
    if (!positive(actual) || !positive(raw) || !positive(actual / raw)) continue;
    // Small inputs mostly measure per-message overhead, which doesn't scale with input size.
    const tokens = Object.hasOwn(row, 'estimatedTokens') ? row.estimatedTokens
      : positive(weeklyPer100k) ? raw / weeklyPer100k * 100_000 : undefined;
    if (positive(tokens) && tokens >= 20_000) samples.push(actual / raw);
  }
  return median(samples);
}

export function estimateCost(chars: number, weeklyPer100k: number, history: History, model: string) {
  const tokens = chars / 4;
  const raw = tokens / 100_000 * weeklyPer100k;
  const combinedPct = raw * (modelMultiplier(history, model, weeklyPer100k) ?? 5);
  const dailyPerCombined = median(history.flatMap(row => {
    const cost = readObject(row.cost);
    return row.cmd !== 'chat' && row.ok === true && row.swapped !== true && positive(cost?.dailyPct) &&
        positive(cost.combinedPct) && cost.combinedPct >= 0.05 && positive(cost.dailyPct / cost.combinedPct)
      ? [cost.dailyPct / cost.combinedPct] : [];
  })) ?? 6;
  return { raw, tokens, combinedPct, dailyPct: combinedPct * dailyPerCombined };
}

export const round = (value: number) => Number(value.toFixed(3));
