import { appendFile, mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isTimestamp, type Message } from '../api/threads.js';
import type { Effort } from '../config.js';
import { readObject, type ErrorCode } from '../errors.js';
import { isMissing } from '../paths.js';

export type Cost = { dailyPct: number; combinedPct: number; weeklyPct: number; split: 'daily' | 'weekly' | 'both' };
export type PreSend = {
  v: 1; textChars: number; attachments: number; binaryAttachments: number; newChat: boolean;
  contextTokens: number | null; priorPromptTokens: number | null; secondsSinceLastAnswer: number | null;
  sameModel: boolean | null; autoFiles: boolean | null; siteRate: number; historyRows: number;
};
export type RecordedEstimate = { lowUsd: number; likelyUsd: number; highUsd: number;
  basis: import('./estimate.js').PriceBasis };
export type Usage = {
  usdMicros: number | null; usd: number | null; promptTokens: number | null; completionTokens: number | null;
  reasoningTokens: number | null; totalTokens: number | null; incomplete: boolean | null;
  quotaCharged: boolean | null; modelId: string | null;
};
export type Turn = {
  matched: boolean; messageId: string | null; modelId: string | null; usdMicros: number | null;
  promptTokens: number | null; completionTokens: number | null; reasoningTokens: number | null;
  noCacheTokens: number | null; cacheReadTokens: number | null; secondsSincePreviousAnswer: number | null;
  chars: number;
};
export type HistoryRow = {
  ts: string; model: string; effort: Effort; modelUsed: string | null; threadId: string | null;
  promptChars: number; estimatedTokens: number; estimatedCombinedPctRaw: null;
  estimatedCombinedPct: number | null; cost: Cost | null;
  usage: Usage | null; durationSec: number; finishReason: string | null; swapped: boolean; ok: boolean; errorCode?: ErrorCode;
  sends: number; turns: Turn[];
  pre: PreSend; estimate: RecordedEstimate;
} & ({ cmd: 'ask' | 'chat' } | { cmd: 'review'; fileRound: import('./review.js').FileRound } |
  { cmd: 'check'; complete: boolean; allowanceUsd: number | null });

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

export function historyTurn(messages: Message[], ids: (string | null)[], redact: (text: string) => string): Omit<Turn, 'chars'> {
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

export function formatPercent(value: number) {
  if (value === 0) return '0%';
  if (value > 0 && value < 0.005) return '<0.01%';
  return value.toFixed(value < 1 ? 2 : value < 99.95 ? 1 : 0) + '%';
}

export function formatCost(cost: Cost | null, usd?: number | null) {
  const money = usd == null ? undefined : formatUsd(usd);
  if (!cost) return money ?? 'cost n/a';
  const charged = (value: number) => value === 0 ? '<0.01%' : formatPercent(value);
  const day = charged(cost.dailyPct) + ' of today';
  const week = charged(cost.weeklyPct) + ' of the week';
  const measured = cost.split === 'both' ? day + ' + ' + week :
    cost.split === 'weekly' ? week + ' (today is used up)' : day;
  return money ? money + ' · ' + measured : measured;
}

export async function appendHistory(path: string, row: HistoryRow) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, 'r').catch(error => {
    if (!isMissing(error)) throw error;
  });
  let separator = '';
  if (file) {
    try {
      const { size } = await file.stat();
      if (size > 0) {
        const last = Buffer.alloc(1);
        const { bytesRead } = await file.read(last, 0, 1, size - 1);
        if (bytesRead && last[0] !== 0x0a) separator = '\n';
      }
    } finally {
      await file.close();
    }
  }
  // Separate an interrupted row from this one in the same append.
  await appendFile(path, separator + JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600 });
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

const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;
const nonnegative = (value: unknown, max = Infinity) => {
  const number = finite(value);
  return number !== null && number >= 0 && number <= max ? number : null;
};
const string = (value: unknown) => typeof value === 'string' ? value : null;
const maxHistoryUsd = 1_000_000;
const maxHistorySiteRate = 1_000_000;

function historyCount(value: unknown) {
  const count = nonnegative(value, 1_000_000_000);
  return count !== null && Number.isInteger(count) ? count : null;
}

function normalisePre(value: unknown): PreSend | null {
  const pre = readObject(value);
  if (!pre || pre.v !== 1 || typeof pre.newChat !== 'boolean') return null;
  const textChars = historyCount(pre.textChars);
  const attachments = historyCount(pre.attachments);
  const binaryAttachments = historyCount(pre.binaryAttachments);
  const siteRate = nonnegative(pre.siteRate, maxHistorySiteRate);
  const historyRows = nonnegative(pre.historyRows);
  if (textChars === null || attachments === null || binaryAttachments === null || binaryAttachments > attachments ||
      siteRate === null || historyRows === null || !Number.isSafeInteger(historyRows)) return null;
  return { v: 1, textChars, attachments, binaryAttachments, siteRate, historyRows, newChat: pre.newChat,
    contextTokens: historyCount(pre.contextTokens), priorPromptTokens: historyCount(pre.priorPromptTokens),
    secondsSinceLastAnswer: finite(pre.secondsSinceLastAnswer),
    sameModel: typeof pre.sameModel === 'boolean' ? pre.sameModel : null,
    autoFiles: typeof pre.autoFiles === 'boolean' ? pre.autoFiles : null };
}

// The log predates several fields and may include interrupted or manually edited rows.
// Preserve array slots so a malformed turn cannot make a partly measured request look complete.
export function normaliseHistory(history: readonly unknown[]) {
  return history.map(value => {
    const row = readObject(value);
    const cost = readObject(row?.cost);
    const cmd = row?.cmd === 'ask' || row?.cmd === 'chat' || row?.cmd === 'review' ? row.cmd : null;
    return {
      cmd, model: string(row?.model), date: string(row?.ts), swapped: row?.swapped === true,
      sends: finite(row?.sends), errorCode: row?.errorCode == null ? null : string(row.errorCode) ?? '',
      realUsd: nonnegative(readObject(row?.usage)?.usd, maxHistoryUsd), pre: normalisePre(row?.pre), hasPre: row?.pre !== undefined,
      promptChars: historyCount(row?.promptChars), recordedPct: nonnegative(row?.estimatedCombinedPct),
      recordedUsd: nonnegative(readObject(row?.estimate)?.likelyUsd, maxHistoryUsd),
      cost: cost ? { dailyPct: nonnegative(cost.dailyPct), combinedPct: nonnegative(cost.combinedPct), split: cost.split } : null,
      turns: Array.isArray(row?.turns) ? row.turns.map(value => {
        const turn = readObject(value);
        return {
          modelId: turn?.modelId == null ? null : string(turn.modelId) ?? undefined, matched: turn?.matched === true,
          usdMicros: nonnegative(turn?.usdMicros, maxHistoryUsd * 1_000_000), promptTokens: historyCount(turn?.promptTokens),
          completionTokens: historyCount(turn?.completionTokens), noCacheTokens: historyCount(turn?.noCacheTokens),
          cacheReadTokens: historyCount(turn?.cacheReadTokens),
          secondsSincePreviousAnswer: nonnegative(turn?.secondsSincePreviousAnswer),
        };
      }) : null,
    };
  });
}

export function median(values: number[]) {
  if (!values.length) return undefined;
  values = [...values].sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

export const round = (value: number) => Number(value.toFixed(3));
