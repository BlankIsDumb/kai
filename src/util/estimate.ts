import { median, normaliseHistory, type PreSend } from './history.js';

export const tuning = {
  // Sol and Gemini rates measured 2026-12-07. Refit from billed turns with a known fresh/cache split.
  seeds: {
    'gpt-6-1-sol': { inUsdPerMTok: 2, cachedFactor: 0.05, outFactor: 5 },
    'gpt-6-luna': { inUsdPerMTok: 0.10 },
    'claude-haiku-5-5': { inUsdPerMTok: 0.12 },
    'deepseek-v4-1-flash': { inUsdPerMTok: 0.25 },
    'google/gemini-3.1-flash-lite': { inUsdPerMTok: 0.27 },
    'gemini-3.5-flash-lite': { inUsdPerMTok: 0.40 },
  } as Record<string, { inUsdPerMTok: number; cachedFactor?: number; outFactor?: number }>,
  // Dec 2026 cold-start assumptions. Compare fitted fresh, cached and output costs with site estimates.
  cachedFactor: 0.1, outFactor: 5, coldFactor: 1.8, fallbackInUsdPerMTok: 1,
  // Only Sol was measured (2026-12-07): normal at 181k, stepped at 285k.
  // Compare identical sends across prompt sizes. The margin covers undercounted input.
  longThreshold: 272_000, longMargin: 0.9, longInputFactor: 2, longCachedFactor: 2, longOutputFactor: 1.5,
  // Dec 2026 prompt measurements. Fit the intercept on short new chats and the slope on long ones.
  overhead: 2500, charsPerToken: { ask: 4, chat: 4, review: 3.7 },
  // Existing image/PDF allowance and Dec 2026 input uncertainty. Compare matched prompts with and without files.
  binaryAttachmentChars: 4000, highInputFactor: 1.15,
  // Dec 2026 output and file-round assumptions. Replay fully measured sends and compare tail coverage.
  output: { ask: 800, chat: 800, review: 8000 }, highOutputFactor: 3,
  fileRoundTokens: 8000, fileRoundOutShare: 0.25, fileRoundShare: 0.5,
  // Dec 2026 cache hypothesis. Compare cached share across the age groups in the replay.
  cacheWindowSec: 300,
  // Two-pot measurements on 2026-12-07. Refit from exact USD and settled quota changes.
  defaultDailyUsd: 1, defaultTotalUsd: 6,
  potWindow: 20, potMinSamples: 5, dailySamplePct: 0.5, totalSamplePct: 0.1,
  minPotUsd: 0.1, maxPotUsd: 100,
  // Dec 2026 learner cutoffs. Replay to check sample coverage and sensitivity to outliers.
  rateWindow: 15, rateMinSamples: 3, splitTolerance: 0.01,
  overheadWindow: 20, overheadMinSamples: 3, overheadMaxChars: 2000, overheadMaxTokens: 20_000,
  ratioWindow: 10, ratioMinSamples: 3, ratioMinChars: 40_000, minLearnedRatio: 2, maxLearnedRatio: 6,
  outputWindow: 10, outputMinSamples: 3, fileRoundWindow: 10, fileRoundMinSamples: 3,
  // Dec 2026 policy points. Tune by comparing warning frequency with actual spend and input sizes.
  chatWeeklyConfirmPct: 5, chatConfirmDayPct: 5, dailyLowPct: 10, weeklyLowPct: 20, weeklyCap: 20,
  bigReviewTokens: 150_000,
  usageRereads: 4, usageRereadMs: 2000,
  // kai chat's full interface: a lone Esc waits this long for the rest of a key sequence; notices stay this
  // long (key prompts such as 'Press Esc again to stop' use keyNoticeMs, also their double-press window).
  escMs: 50, noticeMs: 5000, keyNoticeMs: 2000,
  previewRows: 12, thinkingRows: 6,
  check: {
    allowanceMaxUsd: 0.70, // Full daily share; change only with the check spending policy.
    allowanceMinUsd: 0.40, // Floor for days with little daily quota left.
    requestShare: 0.6, // Likely share of the allowance used; compare completed runs.
    finalOutputTokens: 8000, // Reserve for findings and thinking; compare billed completions.
    requestOutputTokens: 2500, // Expected completion for a request round.
    maxRounds: 6, // Default follow-up count; each follow-up re-reads the chat.
    maxRequestsPerRound: 30, // Bound the local work and results list per answer.
    minRequestTokens: 2000, // Finish when the next offer is too small to be useful.
    followUpTokens: 400, // Reserve for an empty follow-up; keep above the fallback text.
    mapTokens: 15_000, // Pick a coarser map above this size.
    namedFileTokens: 20_000, // Leave large named files for explicit requests.
    tailTokens: 2000, // Fixed room for the name lists and allowance in named-file selection.
    contextCapTokens: 350_000, // Estimated site context ceiling; revisit with measured prompts.
    untrustedPriceTokens: 100_000, // Limit each follow-up when rates are uncertain.
    requestFileBytes: 4_194_304, // Bound whole-file and range reads.
    searchFileBytes: 1_048_576, // Skip large files during literal search.
    searchScanBytes: 268_435_456, // Bound total bytes read for one search.
    searchPerFile: 20, // Keep one file from crowding out other matches.
    searchMaxLines: 200, // Bound the collected matches across all files.
    searchLineChars: 300, // Limit the excerpt taken from a matching line.
    listMaxLines: 500, // Bound entries collected for a folder listing.
    quoteMinChars: 8, // Reject trivial quotes with too little evidence.
    cacheMarginSec: 30, // Price check follow-ups as cold shortly before the cache window ends.
  },
};

export type Tuning = typeof tuning;
export type Command = keyof Tuning['charsPerToken'];
export type PriceBasis = 'learned' | 'seed' | 'site' | 'default';

// Ignore arithmetic noise in USD and percentage-point budget comparisons.
export const budgetTolerance = 1e-9;

export function validateTuning(table: Tuning) {
  const range = (key: string, value: unknown, min: number, max: number, exclusive = false, integer = false) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || (exclusive ? value <= min : value < min) || value > max ||
        (integer && !Number.isInteger(value))) throw new Error('Invalid tuning value: ' + key);
  };
  const fields = (keys: (keyof Tuning)[], min: number, max: number, exclusive = false, integer = false) => {
    for (const key of keys) range(key, table[key], min, max, exclusive, integer);
  };
  for (const cmd of ['ask', 'chat', 'review'] as const) {
    range('charsPerToken.' + cmd, table.charsPerToken?.[cmd], 1, 20);
    range('output.' + cmd, table.output?.[cmd], 0, 10_000_000);
  }
  const check = (keys: (keyof Tuning['check'])[], min: number, max: number, integer = true) => {
    for (const key of keys) range('check.' + key, table.check?.[key], min, max, false, integer);
  };
  check(['allowanceMinUsd', 'allowanceMaxUsd'], 0, 1000, false);
  if (table.check.allowanceMinUsd > table.check.allowanceMaxUsd) throw new Error('Invalid tuning value: check.allowanceMinUsd');
  check(['requestShare'], 0, 1, false);
  check(['maxRounds'], 0, 20);
  fields(['usageRereads'], 0, 20, false, true);
  fields(['usageRereadMs'], 0, 60_000, false, true);
  fields(['escMs', 'noticeMs', 'keyNoticeMs'], 1, 60_000, false, true);
  check(['maxRequestsPerRound', 'searchPerFile', 'searchMaxLines', 'listMaxLines', 'quoteMinChars'], 1, 100_000);
  check(['searchLineChars'], 10, 100_000);
  check(['requestFileBytes', 'searchFileBytes', 'searchScanBytes'], 1, 2 ** 40);
  check(['followUpTokens'], 200, 100_000);
  check(['contextCapTokens'], 1, 10_000_000);
  check(['finalOutputTokens', 'requestOutputTokens', 'minRequestTokens', 'mapTokens', 'namedFileTokens',
    'tailTokens', 'untrustedPriceTokens'], 0, 10_000_000);
  fields(['defaultDailyUsd', 'defaultTotalUsd', 'minPotUsd', 'maxPotUsd'], 0, 1e6, true);
  if (table.defaultTotalUsd - table.defaultDailyUsd < table.minPotUsd) throw new Error('Invalid tuning value: defaultTotalUsd');
  if (table.maxPotUsd < table.minPotUsd) throw new Error('Invalid tuning value: maxPotUsd');
  fields(['fallbackInUsdPerMTok'], 0, 10_000, true);
  fields(['cachedFactor', 'fileRoundOutShare', 'fileRoundShare', 'splitTolerance'], 0, 1);
  fields(['coldFactor', 'outFactor'], 0, 100);
  fields(['highInputFactor', 'longInputFactor', 'longCachedFactor', 'longOutputFactor', 'highOutputFactor'], 1, 100);
  if (table.longCachedFactor > table.longInputFactor) throw new Error('Invalid tuning value: longCachedFactor');
  fields(['longThreshold'], 0, Number.MAX_VALUE, true);
  fields(['longMargin'], 0, 1, true);
  fields(['overhead', 'binaryAttachmentChars', 'fileRoundTokens', 'cacheWindowSec', 'overheadMaxChars',
    'overheadMaxTokens', 'ratioMinChars', 'bigReviewTokens'], 0, 10_000_000);
  check(['cacheMarginSec'], 0, table.cacheWindowSec, false);
  fields(['minLearnedRatio', 'maxLearnedRatio'], 1, 20);
  if (table.maxLearnedRatio < table.minLearnedRatio) throw new Error('Invalid tuning value: maxLearnedRatio');
  fields(['potWindow', 'potMinSamples', 'rateWindow', 'rateMinSamples', 'overheadWindow', 'overheadMinSamples',
    'ratioWindow', 'ratioMinSamples', 'outputWindow', 'outputMinSamples', 'fileRoundWindow', 'fileRoundMinSamples'],
    1, 1000, false, true);
  fields(['dailySamplePct', 'totalSamplePct', 'chatWeeklyConfirmPct', 'chatConfirmDayPct',
    'dailyLowPct', 'weeklyLowPct', 'weeklyCap'], 0, 10_000);
  if (!table.seeds || typeof table.seeds !== 'object' || Array.isArray(table.seeds)) throw new Error('Invalid tuning value: seeds');
  for (const [model, seed] of Object.entries(table.seeds)) {
    const key = 'seeds.' + model + '.';
    range(key + 'inUsdPerMTok', seed?.inUsdPerMTok, 0, 10_000, true);
    if (seed.cachedFactor !== undefined) range(key + 'cachedFactor', seed.cachedFactor, 0, 1);
    if (seed.outFactor !== undefined) range(key + 'outFactor', seed.outFactor, 0, 100);
  }
}

export type PotSizes = { dailyUsd: number; weeklyUsd: number; totalUsd: number };
type History = ReturnType<typeof normaliseHistory>;
type Row = History[number];
type Tokens = { fresh: number; cached: number; output: number };
type Price = { inRate: number; cachedFactor: number; outFactor: number };
const million = 1_000_000;

export function modelAliases(id: string) {
  const short = id.split('/').at(-1)!;
  return [id, short, short.replaceAll('.', '-')];
}

export function sameModel(id: string, selectable: string) {
  return modelAliases(id).includes(selectable);
}

const belongs = (row: Row, model: string) => !row.swapped && row.model === model &&
  (row.turns?.every(turn => turn.modelId === null || (turn.modelId !== undefined && sameModel(turn.modelId, model))) ?? true);

function recent<T>(rows: History, max: number, sample: (row: Row) => T | undefined) {
  const samples: T[] = [];
  for (let i = rows.length - 1; i >= 0 && samples.length < max; i--) {
    const value = sample(rows[i]!);
    if (value !== undefined) samples.push(value);
  }
  return samples;
}

function potSizesFrom(rows: History, t: Tuning): PotSizes {
  const size = (which: 'dailyPct' | 'combinedPct', floor: number, fallback: number) => {
    const samples = recent(rows, t.potWindow, row => {
      const pct = row.cost?.[which];
      if (row.cmd === 'chat' || row.realUsd === null || row.realUsd <= 0 || pct == null || pct <= 0 || pct < floor ||
          (which === 'dailyPct' && row.cost?.split !== 'daily')) return;
      const sample = row.realUsd / (pct / 100);
      if (Number.isFinite(sample)) return sample;
    });
    const learned = samples.length >= t.potMinSamples ? median(samples)! : fallback;
    return learned >= t.minPotUsd && learned <= t.maxPotUsd ? learned : fallback;
  };
  const dailyUsd = size('dailyPct', t.dailySamplePct, t.defaultDailyUsd);
  const totalUsd = size('combinedPct', t.totalSamplePct, t.defaultTotalUsd);
  if (totalUsd - dailyUsd < t.minPotUsd) {
    return { dailyUsd: t.defaultDailyUsd, totalUsd: t.defaultTotalUsd, weeklyUsd: t.defaultTotalUsd - t.defaultDailyUsd };
  }
  return { dailyUsd, totalUsd, weeklyUsd: totalUsd - dailyUsd };
}

export function potSizes(history: readonly unknown[], table = tuning) {
  return potSizesFrom(normaliseHistory(history), table);
}

export function spend(dailyLeft: number, weeklyLeft: number, usd: number) {
  const daily = Math.min(usd, dailyLeft);
  const weekly = Math.min(usd - daily, weeklyLeft);
  const over = usd - daily - weekly;
  return { daily, weekly, over: over < budgetTolerance ? 0 : over };
}

function priceFrom(rows: History, model: string, siteRate: number | null, pots: PotSizes, t: Tuning) {
  const seed = Object.hasOwn(t.seeds, model) ? t.seeds[model] : undefined;
  const cachedFactor = seed?.cachedFactor ?? t.cachedFactor;
  const outFactor = seed?.outFactor ?? t.outFactor;
  const samples: number[] = [];
  for (let i = rows.length - 1; i >= 0 && samples.length < t.rateWindow; i--) {
    const row = rows[i]!;
    if (row.swapped || !row.turns) continue;
    for (let j = row.turns.length - 1; j >= 0 && samples.length < t.rateWindow; j--) {
      const { modelId, usdMicros, promptTokens, completionTokens, noCacheTokens, cacheReadTokens } = row.turns[j]!;
      if (!(modelId === null ? row.model === model : modelId !== undefined && sameModel(modelId, model)) ||
          usdMicros === null || usdMicros <= 0 || promptTokens === null || promptTokens > t.longThreshold * t.longMargin ||
          completionTokens === null || noCacheTokens === null || cacheReadTokens === null ||
          Math.abs(noCacheTokens + cacheReadTokens - promptTokens) > promptTokens * t.splitTolerance) continue;
      const denominator = noCacheTokens + cachedFactor * cacheReadTokens + outFactor * completionTokens;
      const sample = usdMicros / million / denominator;
      if (Number.isFinite(sample) && sample > 0) samples.push(sample);
    }
  }
  const make = (inRate: number, basis: PriceBasis) => ({ inRate, basis, cachedFactor, outFactor, samples: samples.length });
  if (samples.length >= t.rateMinSamples) return make(median(samples)!, 'learned');
  if (seed) return make(seed.inUsdPerMTok / million, 'seed');
  if (siteRate !== null && siteRate > 0) return make(siteRate / 100 / 100_000 * pots.weeklyUsd * t.coldFactor, 'site');
  return make(t.fallbackInUsdPerMTok / million, 'default');
}

function overheadFrom(rows: History, model: string, t: Tuning) {
  const samples = recent(rows, t.overheadWindow, row => {
    const prompt = row.turns?.[0]?.promptTokens;
    if (row.cmd !== 'ask' || !belongs(row, model) || (row.sends ?? row.turns?.length) !== 1 ||
        !row.pre?.newChat || row.pre.attachments !== 0 || row.pre.textChars > t.overheadMaxChars || prompt == null) return;
    const value = prompt - row.pre.textChars / t.charsPerToken.ask;
    if (value >= 0 && value <= t.overheadMaxTokens) return value;
  });
  return { overhead: samples.length >= t.overheadMinSamples ? Math.min(...samples) : t.overhead, samples: samples.length };
}

function ratioFrom(rows: History, cmd: Command, overhead: (model: string) => number, t: Tuning) {
  const samples = recent(rows, t.ratioWindow, row => {
    const prompt = row.turns?.[0]?.promptTokens;
    if (row.cmd !== cmd || row.model === null || !belongs(row, row.model) || !row.pre?.newChat ||
        row.pre.binaryAttachments !== 0 || row.pre.textChars < t.ratioMinChars || prompt == null) return;
    const measured = prompt - overhead(row.model);
    if (measured <= 0) return;
    const ratio = row.pre.textChars / measured;
    if (ratio >= t.minLearnedRatio && ratio <= t.maxLearnedRatio) return ratio;
  });
  return samples.length >= t.ratioMinSamples ? median(samples)! : t.charsPerToken[cmd];
}

function outputFrom(rows: History, cmd: Command, model: string, t: Tuning) {
  const sample = (row: Row) => {
    if (row.cmd !== cmd || row.swapped || !row.turns?.length ||
        (row.sends !== null && row.turns.length !== row.sends) ||
        (row.errorCode !== null && row.errorCode !== 'REVIEW_FAIL')) return;
    const models = new Set<string>();
    let total = 0;
    for (const turn of row.turns) {
      if (!turn.matched || turn.modelId === undefined || turn.completionTokens === null) return;
      const modelId = turn.modelId ?? row.model;
      if (modelId !== null) {
        models.add(row.model !== null && sameModel(modelId, row.model) ? row.model : modelAliases(modelId).at(-1)!);
        if (models.size > 1) return;
      }
      total += turn.completionTokens;
    }
    if (Number.isFinite(total)) return total;
  };
  let samples = recent(rows, t.outputWindow, row => belongs(row, model) ? sample(row) : undefined);
  if (samples.length < t.outputMinSamples) samples = recent(rows, t.outputWindow, sample);
  if (samples.length < t.outputMinSamples) samples = [];
  const likely = median(samples) ?? t.output[cmd];
  return { likely, high: Math.max(likely * t.highOutputFactor, t.output[cmd] * t.highOutputFactor, ...samples) };
}

export function modelPrice(history: readonly unknown[], model: string, table = tuning, siteRate: number | null = null) {
  const rows = normaliseHistory(history);
  return priceFrom(rows, model, siteRate, potSizesFrom(rows, table), table);
}

export function modelOverhead(history: readonly unknown[], model: string, table = tuning) {
  return overheadFrom(normaliseHistory(history), model, table);
}

export function reviewRatio(history: readonly unknown[], table = tuning) {
  const rows = normaliseHistory(history);
  const overheads = new Map<string, number>();
  return ratioFrom(rows, 'review', model => {
    if (!overheads.has(model)) overheads.set(model, overheadFrom(rows, model, table).overhead);
    return overheads.get(model)!;
  }, table);
}

export function priceSend({ fresh, cached, output }: Tokens, price: Price, stepped: boolean, t = tuning) {
  return price.inRate * (fresh * (stepped ? t.longInputFactor : 1) +
    cached * price.cachedFactor * (stepped ? t.longCachedFactor : 1) +
    output * price.outFactor * (stepped ? t.longOutputFactor : 1));
}

export function estimate(pre: PreSend, options: {
  command: Command; model: string; history: readonly unknown[]; tuning?: Tuning;
}) {
  const { command, model } = options;
  const t = options.tuning ?? tuning;
  const rows = normaliseHistory(options.history);
  const pots = potSizesFrom(rows, t);
  const price = priceFrom(rows, model, pre.siteRate, pots, t);
  const overheads = new Map<string, number>();
  const getOverhead = (id: string) => {
    if (!overheads.has(id)) overheads.set(id, overheadFrom(rows, id, t).overhead);
    return overheads.get(id)!;
  };
  const charsPerToken = ratioFrom(rows, command, getOverhead, t);
  const overhead = getOverhead(model);
  const out = outputFrom(rows, command, model, t);
  const chars = pre.textChars + pre.binaryAttachments * t.binaryAttachmentChars;
  const useContext = command !== 'review' && !pre.newChat && pre.contextTokens !== null;
  const context = useContext ? pre.contextTokens! : overhead;
  const age = pre.secondsSinceLastAnswer;
  const cached = useContext && pre.sameModel && age !== null && age >= 0 && age <= t.cacheWindowSec
    ? Math.min(pre.priorPromptTokens ?? 0, context) : 0;
  const input = context + chars / charsPerToken;
  const fresh = input - cached;
  const tokens = { fresh: Math.round(fresh), cached: Math.round(cached), output: Math.round(out.likely) };

  let stepped = 0;
  const charge = (fresh: number, cached: number, output: number, confidence: 'low' | 'likely' | 'high') => {
    const size = fresh + cached;
    const step = size > t.longThreshold * (confidence === 'low' ? 1 : t.longMargin);
    if (step && confidence === 'likely') stepped = Math.max(stepped, size);
    return priceSend({ fresh, cached, output }, price, step, t);
  };
  const low = charge(fresh, cached, 0, 'low');
  const highInput = input * t.highInputFactor;
  let high: number;
  let likely: number;
  if (command === 'review' && pre.autoFiles) {
    const samples = recent(rows, t.fileRoundWindow, row =>
      row.cmd === 'review' && row.sends !== null && row.sends >= 0 &&
        (!row.hasPre || row.pre?.autoFiles === true) ? row.sends : undefined);
    const share = samples.length >= t.fileRoundMinSamples
      ? samples.filter(sends => sends >= 2).length / samples.length : t.fileRoundShare;
    const firstOutput = out.likely * (1 - t.fileRoundOutShare);
    const single = share < 1 ? charge(input, 0, out.likely, 'likely') : 0;
    const double = share > 0 ? charge(input, 0, firstOutput, 'likely') +
      charge(t.fileRoundTokens, input + firstOutput, out.likely * t.fileRoundOutShare, 'likely') : 0;
    likely = (1 - share) * single + share * double;
    const highFirstOutput = out.high * (1 - t.fileRoundOutShare);
    high = charge(highInput, 0, highFirstOutput, 'high') +
      charge(t.fileRoundTokens * t.highInputFactor + highInput + highFirstOutput, 0, out.high * t.fileRoundOutShare, 'high');
  } else {
    likely = charge(fresh, cached, out.likely, 'likely');
    high = charge(highInput, 0, out.high, 'high');
  }
  // Keep exact ties ordered even when arithmetic takes different paths through a weighted mix.
  return { usd: { low, likely: Math.max(low, likely), high: Math.max(low, likely, high) },
    tokens, basis: price.basis, stepped, pots, input, overhead, charsPerToken };
}
