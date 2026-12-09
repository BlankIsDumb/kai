import type { Quota } from '../api/data.js';
import { bucketBlocked, budgetGuard } from '../commands/request.js';
import { budgetTolerance, modelPrice, potSizes, priceSend, tuning, type Tuning } from './estimate.js';
import type { Turn, Usage } from './history.js';

export type CheckPrice = ReturnType<typeof modelPrice>;
export type CheckState = { context: number; hit: number; untrusted: boolean };
export type LedgerEntry = {
  tokens: number; contextBefore: number; hit: number; exactUsd: number | null; estimatedUsd: number;
  promptTokens: number | null; completionTokens: number | null; cacheReadTokens: number | null;
  answerChars: number; more: boolean; endedAt: number; usedTools: boolean;
};

export const countTokens = (chars: number, ratio: number) => Math.ceil(chars / ratio);
export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
export const knownCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
const aboveStep = (prompt: number, t: Tuning) => prompt > t.longThreshold * t.longMargin;

export function checkAllowance(daily: Quota['daily'], forced: boolean, t = tuning) {
  const share = bucketBlocked(daily) ? 0 : daily.remainingPercent / 100;
  const nominal = clamp(t.check.allowanceMaxUsd * share, t.check.allowanceMinUsd, t.check.allowanceMaxUsd);
  return { nominal, allowanceUsd: forced ? null : nominal };
}

export function cost(state: CheckState, m: number, out: number, price: CheckPrice, t = tuning) {
  const prompt = state.context + m;
  const cached = state.context * state.hit;
  return priceSend({ fresh: prompt - cached, cached, output: out }, price, aboveStep(prompt, t), t);
}

export function fits(state: CheckState, money: number, m: number, price: CheckPrice, t = tuning) {
  return state.context + m <= t.check.contextCapTokens &&
    (!state.untrusted || m <= t.check.followUpTokens + t.check.untrustedPriceTokens) &&
    cost(state, m, t.check.finalOutputTokens, price, t) <= money + budgetTolerance;
}

export function capacity(state: CheckState, money: number, price: CheckPrice, t = tuning) {
  const base = t.check.followUpTokens;
  if (!fits(state, money, base, price, t)) return { ok: false, max: 0, offer: 0 };
  let low = base;
  let high = Math.floor(t.check.contextCapTokens - state.context);
  // The price can jump at the step or be zero. Search the integer domain directly.
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(state, money, middle, price, t)) low = middle;
    else high = middle - 1;
  }
  return { ok: true, max: low, offer: low - base };
}

export function afterMore(state: CheckState, left: number, m: number, price: CheckPrice, t = tuning) {
  return {
    state: { ...state, context: state.context + m + t.check.requestOutputTokens },
    left: left - cost(state, m, t.check.requestOutputTokens, price, t),
  };
}

const promptSize = (entry: LedgerEntry) => entry.promptTokens ?? entry.contextBefore + entry.tokens;
const outputSize = (entry: LedgerEntry, ratio: number, t: Tuning) => entry.completionTokens ??
  Math.max(entry.answerChars / ratio, entry.more ? t.check.requestOutputTokens : t.check.finalOutputTokens);

function knownSplit(entry: LedgerEntry) {
  return entry.promptTokens !== null && entry.cacheReadTokens !== null && entry.cacheReadTokens <= entry.promptTokens;
}

export function priceEntry(entry: LedgerEntry, ratio: number, price: CheckPrice, t = tuning) {
  const prompt = promptSize(entry);
  const cached = knownSplit(entry) ? entry.cacheReadTokens! : Math.min(prompt, entry.contextBefore * entry.hit);
  entry.estimatedUsd = priceSend({ fresh: prompt - cached, cached, output: outputSize(entry, ratio, t) },
    price, aboveStep(prompt, t), t);
}

export function updateEntry(entry: LedgerEntry, turn: Omit<Turn, 'chars'> | null, usage: Usage | null) {
  const usd = knownCount(turn?.usdMicros ?? usage?.usdMicros);
  if (usd !== null) entry.exactUsd = usd / 1e6;
  entry.promptTokens = knownCount(turn?.promptTokens ?? usage?.promptTokens) ?? entry.promptTokens;
  entry.completionTokens = knownCount(turn?.completionTokens ?? usage?.completionTokens) ?? entry.completionTokens;
  const cached = knownCount(turn?.cacheReadTokens);
  if (cached !== null && (entry.promptTokens === null || cached <= entry.promptTokens)) entry.cacheReadTokens = cached;
  if (entry.promptTokens !== null && entry.cacheReadTokens !== null && entry.cacheReadTokens > entry.promptTokens) {
    entry.cacheReadTokens = null;
  }
}

export function ledgerState(entries: LedgerEntry[], ratio: number, untrusted: boolean, now: number, t = tuning): CheckState {
  const last = entries.at(-1)!;
  // The site sums prompt counts across tool steps for billing. For chat size,
  // use the posted message and the prior context, and skip those cache splits.
  const prompt = last.usedTools ? last.contextBefore + last.tokens : promptSize(last);
  const context = prompt + outputSize(last, ratio, t);
  if (now - last.endedAt > (t.cacheWindowSec - t.check.cacheMarginSec) * 1000) return { context, hit: 0, untrusted };
  const split = entries.slice(1).reverse().find(entry => !entry.usedTools && knownSplit(entry));
  const hit = split ? (split.contextBefore === 0 ? 0 : Math.min(1, split.cacheReadTokens! / split.contextBefore)) : 1;
  return { context, hit, untrusted };
}

export function ledgerSpend(entries: LedgerEntry[], allowanceUsd: number | null, potsLeft: number) {
  const charge = (entry: LedgerEntry) => entry.exactUsd ?? entry.estimatedUsd;
  const later = entries.slice(1);
  const spentLater = later.reduce((sum, entry) => sum + charge(entry), 0);
  const pots = potsLeft - spentLater - (entries[0] ? charge(entries[0]) : 0);
  return { spentLater, pots, left: allowanceUsd === null ? pots : Math.min(pots, allowanceUsd - spentLater),
    estimated: later.some(entry => entry.exactUsd === null) };
}

export function estimateCheck({ first, ratio, overhead, history, model, siteRate, quota, rounds, forced, swapped }: {
  first: number; ratio: number; overhead: number; history: readonly unknown[]; model: string; siteRate: number;
  quota: Quota; rounds: number; forced: boolean; swapped: boolean;
}, t = tuning) {
  const price = modelPrice(history, model, t, siteRate);
  const pots = potSizes(history, t);
  const potsLeft = budgetGuard({ quota, pots, likely: 0, maxCost: null, weeklyCap: null, chat: false,
    confirmCost: false, table: t }).totalLeft;
  const { nominal, allowanceUsd } = checkAllowance(quota.daily, forced, t);
  const charge = (fresh: number, output: number, stepped: boolean) => priceSend({ fresh, cached: 0, output }, price, stepped, t);
  const step = aboveStep(first, t);
  const untrusted = swapped || price.basis === 'site' || price.basis === 'default';
  const potBalance = potsLeft - charge(first, t.check.requestOutputTokens, step);
  const start = capacity({ context: first + t.check.requestOutputTokens, hit: 1, untrusted },
    allowanceUsd === null ? potBalance : Math.min(allowanceUsd, potBalance), price, t);
  const finalOnly = rounds === 0 || !start.ok || start.offer < t.check.minRequestTokens;
  const extra = finalOnly ? 0 : nominal;
  const output = t.check.finalOutputTokens;
  const low = charge(first, 0, first > t.longThreshold);
  const likely = charge(first, output, step) + extra * t.check.requestShare;
  const highInput = first * t.highInputFactor;
  const high = charge(highInput, output * t.highOutputFactor, aboveStep(highInput, t)) + extra;
  const estimated = {
    usd: { low, likely: Math.max(low, likely), high: Math.max(low, likely, high) },
    tokens: { fresh: Math.round(first), cached: 0, output }, basis: price.basis,
    stepped: step ? first : 0, pots, input: first, overhead, charsPerToken: ratio,
  };
  return { estimated, price, potsLeft, allowanceUsd, untrusted, finalOnly, offer: finalOnly ? 0 : start.offer };
}
