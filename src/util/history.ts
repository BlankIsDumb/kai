import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Effort } from '../config.js';
import { readObject, type ErrorCode } from '../errors.js';
import { isMissing } from '../paths.js';

export type Cost = { dailyPct: number; combinedPct: number };
export type HistoryRow = {
  ts: string; cmd: 'ask' | 'review'; model: string; effort: Effort; modelUsed: string | null; threadId: string | null;
  promptChars: number; estimatedCombinedPctRaw: number | null; estimatedCombinedPct: number | null; cost: Cost | null;
  durationSec: number; finishReason: string | null; swapped: boolean; ok: boolean; errorCode?: ErrorCode;
};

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

export function modelMultiplier(history: History, model: string) {
  return median(history.filter(row => row.ok === true && row.swapped !== true && row.model === model).slice(-10).flatMap(row => {
    const actual = readObject(row.cost)?.combinedPct;
    const raw = row.estimatedCombinedPctRaw;
    return positive(actual) && positive(raw) && positive(actual / raw) ? [actual / raw] : [];
  }));
}

export function estimateCost(chars: number, weeklyPer100k: number, history: History, model: string) {
  const raw = chars / 4 / 100_000 * weeklyPer100k;
  const combinedPct = raw * (modelMultiplier(history, model) ?? 5);
  const dailyPerCombined = median(history.flatMap(row => {
    const cost = readObject(row.cost);
    return row.ok === true && row.swapped !== true && positive(cost?.dailyPct) && positive(cost.combinedPct) &&
        positive(cost.dailyPct / cost.combinedPct) ? [cost.dailyPct / cost.combinedPct] : [];
  })) ?? 6;
  return { raw, combinedPct, dailyPct: combinedPct * dailyPerCombined };
}

export const round = (value: number) => Number(value.toFixed(3));
