import { expect, test } from 'vitest';
import { estimate, modelOverhead, modelPrice, potSizes, spend, tuning, validateTuning } from '../src/util/estimate.js';
import { normaliseHistory, type PreSend } from '../src/util/history.js';

const table = { ...tuning, seeds: { 'demo-model': { inUsdPerMTok: 2 } }, overhead: 0,
  charsPerToken: { ask: 4, chat: 4, review: 4 }, output: { ask: 0, chat: 0, review: 0 } };
const pre: PreSend = { v: 1, textChars: 400_000, attachments: 0, binaryAttachments: 0, newChat: true,
  contextTokens: null, priorPromptTokens: null, secondsSinceLastAnswer: null, sameModel: null,
  autoFiles: null, siteRate: 0, historyRows: 0 };
const quote = (record = pre, command = 'ask' as 'ask' | 'chat' | 'review', history: unknown[] = [], custom = table) =>
  estimate(record, { command, model: 'demo-model', history, tuning: custom });

test('validates the built-in tuning and names invalid keys', () => {
  expect(() => validateTuning(tuning)).not.toThrow();
  for (const [key, change] of [
    ['cachedFactor', { cachedFactor: 2 }], ['charsPerToken.ask', { charsPerToken: { ...table.charsPerToken, ask: 1e-320 } }],
    ['output.ask', { output: { ...table.output, ask: 1e308 } }], ['longMargin', { longMargin: 0 }],
    ['longCachedFactor', { longCachedFactor: 3 }], ['rateWindow', { rateWindow: 1.5 }],
    ['fileRoundOutShare', { fileRoundOutShare: -1 }], ['coldFactor', { coldFactor: Infinity }],
    ['defaultTotalUsd', { defaultTotalUsd: 0 }], ['fallbackInUsdPerMTok', { fallbackInUsdPerMTok: 0 }],
    ['cacheWindowSec', { cacheWindowSec: -1 }], ['weeklyCap', { weeklyCap: 10_001 }],
    ['highInputFactor', { highInputFactor: 0 }], ['longThreshold', { longThreshold: 0 }],
    ['longOutputFactor', { longOutputFactor: 101 }], ['fileRoundShare', { fileRoundShare: 1.1 }],
    ['seeds.demo-model.cachedFactor', { seeds: { 'demo-model': { inUsdPerMTok: 2, cachedFactor: 2 } } }],
    ['seeds.demo-model.outFactor', { seeds: { 'demo-model': { inUsdPerMTok: 2, outFactor: -1 } } }],
    ['seeds.demo-model.inUsdPerMTok', { seeds: { 'demo-model': { inUsdPerMTok: 10_001 } } }],
  ] as const) expect(() => validateTuning({ ...table, ...change })).toThrow(key);
});

test.each([['usageRereads', -1], ['usageRereads', 1.5], ['usageRereadMs', -1], ['usageRereadMs', Infinity]] as const)(
  'rejects invalid accounting tuning %s=%s', (key, value) => {
    expect(() => validateTuning({ ...tuning, [key]: value })).toThrow(key);
  },
);

test('prices 100k fresh tokens at USD per million and uses a fallback for a zero site rate', () => {
  expect(quote().usd.likely).toBeCloseTo(0.2);
  expect(quote().basis).toBe('seed');
  expect(quote(pre, 'ask', [], { ...table, seeds: {} as typeof table.seeds }).basis).toBe('default');
});

test.each([0, 1, 2, 3])('uses enough valid billed turns and overhead samples (%i)', n => {
  const row = { cmd: 'ask', model: 'demo-model', sends: 1,
    pre: { ...pre, textChars: 40 }, turns: [{ modelId: 'provider/demo.model', matched: true,
      usdMicros: 70, promptTokens: 20, completionTokens: 10, noCacheTokens: 20, cacheReadTokens: 0 }] };
  const history = [...Array(n).fill(row), { ...row, swapped: true }, { ...row, turns: null },
    { ...row, pre: { ...row.pre, newChat: false }, turns: [{ ...row.turns[0], noCacheTokens: 1 }] },
    { ...row, turns: [{ ...row.turns[0], promptTokens: '20' }] },
    // This would lower the overhead to 5. A free turn leaves the price sample count alone.
    { ...row, pre: { ...row.pre, attachments: 1 }, turns: [{ ...row.turns[0], promptTokens: 15, noCacheTokens: 15, usdMicros: 0 }] }];
  expect(modelPrice(history, row.model, table).basis).toBe(n >= 3 ? 'learned' : 'seed');
  expect(modelOverhead(history, row.model, table).overhead).toBe(n >= 3 ? 10 : 0);
});

test('learns pot sizes and uses older rows only for the combined pot', () => {
  const cost = { dailyPct: 10, combinedPct: 2, split: 'daily' };
  const row = { cmd: 'ask', usage: { usd: .2 }, cost };
  expect(potSizes(Array(4).fill(row), table)).toEqual({ dailyUsd: 1, weeklyUsd: 5, totalUsd: 6 });
  expect(potSizes(Array(5).fill(row), table)).toEqual({ dailyUsd: 2, weeklyUsd: 8, totalUsd: 10 });
  expect(potSizes(Array(5).fill({ ...row, cost: { ...cost, split: undefined } }), table).dailyUsd).toBe(1);
  expect(potSizes(Array(5).fill({ ...row, usage: { usd: 1000 } }), table).totalUsd).toBe(6);
  expect(spend(.10, .05, .40)).toEqual({ daily: .1, weekly: .05, over: expect.closeTo(.25) });
});

test('spend has no excess charge when the two pots cover it exactly', () => {
  expect(spend(.05, .15, .20)).toEqual({ daily: .05, weekly: .15, over: 0 });
  expect(spend(.05, .15, .201).over).toBeCloseTo(.001, 12);
});

test('prices cache hits only for matching, recently answered chats with known context', () => {
  const followUp = { ...pre, newChat: false, textChars: 40, contextTokens: 110, priorPromptTokens: 100,
    sameModel: true, secondsSinceLastAnswer: 300 };
  expect(quote(followUp, 'chat').tokens).toEqual({ fresh: 20, cached: 100, output: 0 });
  for (const change of [{ sameModel: false }, { secondsSinceLastAnswer: -1 }, { secondsSinceLastAnswer: 301 },
    { contextTokens: null }]) expect(quote({ ...followUp, ...change }, 'chat').tokens.cached).toBe(0);
});

test('applies the step per send and includes the written-out high file-round scenario', () => {
  const custom = { ...table, longThreshold: 100, longMargin: .9, highInputFactor: 1.2, fileRoundTokens: 20,
    output: { ...table.output, review: 20 } };
  const first = { ...pre, textChars: 320, autoFiles: true };
  const result = quote(first, 'review', [], custom);
  expect(result.tokens).toEqual({ fresh: 80, cached: 0, output: 20 });
  expect(result.stepped).toBe(115);
  expect(result.usd.high).toBeCloseTo(2e-6 * (96 * 2 + 45 * 7.5 + 165 * 2 + 15 * 7.5));
  const disabled = quote({ ...first, autoFiles: false }, 'review', [], custom);
  expect(disabled.stepped).toBe(0);
  expect(disabled.usd.high).toBeCloseTo(2e-6 * (96 * 2 + 60 * 7.5));
  for (const tokens of [89, 90, 91, 99, 100, 101]) {
    const { usd } = quote({ ...pre, textChars: tokens * 4 }, 'ask', [], custom);
    expect(usd.low).toBeCloseTo(2e-6 * tokens * (tokens > 100 ? 2 : 1), 10);
    expect(usd.likely).toBeCloseTo(2e-6 * tokens * (tokens > 90 ? 2 : 1), 10);
    expect(usd.high).toBeGreaterThanOrEqual(usd.likely);
  }
});

test.each([0, 1, 2, 3])('learns characters per token using independently learned overhead (%i samples)', n => {
  const model = 'demo-model';
  const make = (textChars: number, promptTokens: number) => ({ cmd: 'ask', model, sends: 1,
    pre: { ...pre, textChars }, turns: [{ modelId: 'provider/demo.model', promptTokens }] });
  const short = [make(400, 3100), make(800, 2700), make(1000, 5250)];
  const long = make(45_000, 17_500);
  const history = [...short, ...Array(n).fill(long), { ...long, pre: { ...long.pre, newChat: false } },
    { ...long, pre: { ...long.pre, attachments: 1, binaryAttachments: 1 } }, make(60_000, 2600)];
  const result = quote({ ...pre, textChars: 12_000 }, 'ask', history);
  expect(result.overhead).toBe(2500);
  expect(result.charsPerToken).toBe(n === 3 ? 3 : 4);
  expect(result.input).toBe(n === 3 ? 6500 : 5500);
});

test.each([0, 1, 2, 3])('learns fully measured review output from both sends regardless of finish reason (%i rows)', n => {
  const first = { matched: true, modelId: 'demo-model', completionTokens: 10 };
  const second = { matched: true, modelId: 'provider/demo.model', completionTokens: 50 };
  const row = { cmd: 'review', model: 'demo-model', sends: 2, turns: [first, second], fileRound: 'kept-first' };
  const history = Array.from({ length: n }, (_, i) => i === 2 ? { ...row, errorCode: 'REVIEW_FAIL' } : row);
  history.push({ ...row, turns: [first, { ...second, completionTokens: null }] },
    { ...row, turns: [first, { ...second, modelId: 'other-model' }] }, { ...row, errorCode: 'TRUNCATED' });
  const result = quote({ ...pre, autoFiles: false }, 'review', history);
  expect(result.tokens.output).toBe(n === 3 ? 60 : 0);
  const cold = estimate({ ...pre, autoFiles: false }, { command: 'review', model: 'different-model', history, tuning: table });
  expect(cold.tokens.output).toBe(n === 3 ? 60 : 0);
});

test('a null billed ID still counts as the requested model when looking for mixed-model rows', () => {
  const first = { matched: true, modelId: null, completionTokens: 10 };
  const second = { matched: true, modelId: 'provider/model-b', completionTokens: 50 };
  const row = { cmd: 'review', model: 'model-a', sends: 2, turns: [first, second] };
  const custom = { ...table, output: { ...table.output, review: 20 } };
  const result = estimate({ ...pre, autoFiles: false }, {
    command: 'review', model: 'model-c', history: Array(3).fill(row), tuning: custom,
  });
  expect(result.tokens.output).toBe(20);
});

test('oversized completion counts leave the output at its default and the estimate finite', () => {
  const row = { cmd: 'ask', model: 'demo-model', sends: 1, turns: [{ matched: true, modelId: null,
    promptTokens: 100, completionTokens: 1e308, noCacheTokens: 100, cacheReadTokens: 0, usdMicros: 200 }] };
  const custom = { ...table, output: { ...table.output, ask: 800 } };
  const result = quote(pre, 'ask', Array(3).fill(row), custom);
  expect(result.tokens.output).toBe(800);
  expect(Object.values(result.usd).every(Number.isFinite)).toBe(true);
  expect(result.usd.low).toBeLessThanOrEqual(result.usd.likely);
  expect(result.usd.likely).toBeLessThanOrEqual(result.usd.high);
});

test('tiny fractional token counts cannot teach a price', () => {
  const row = { cmd: 'ask', model: 'demo-model', sends: 1, turns: [{ matched: true, modelId: null,
    promptTokens: 1e-307, completionTokens: 0, noCacheTokens: 1e-307, cacheReadTokens: 0, usdMicros: 1_000_000 }] };
  const history = Array(3).fill(row);
  expect(modelPrice(history, row.model, table).basis).toBe('seed');
  expect(Object.values(quote(pre, 'ask', history).usd).every(Number.isFinite)).toBe(true);
});

test('normalises history counts only at whole numbers within bounds', () => {
  for (const count of [0, 1_000_000_000, -1, Infinity, .5, 1_000_000_001]) {
    const expected = count === 0 || count === 1_000_000_000 ? count : null;
    const [row] = normaliseHistory([{ promptChars: count, pre: { ...pre, contextTokens: count, priorPromptTokens: count },
      turns: [{ promptTokens: count, completionTokens: count, noCacheTokens: count, cacheReadTokens: count }] }]);
    expect(row).toMatchObject({ promptChars: expected, pre: { contextTokens: expected, priorPromptTokens: expected },
      turns: [{ promptTokens: expected, completionTokens: expected, noCacheTokens: expected, cacheReadTokens: expected }] });
    for (const field of ['textChars', 'attachments', 'binaryAttachments']) {
      const [withRequired] = normaliseHistory([{ pre: { ...pre, attachments: 1_000_000_000, [field]: count } }]);
      if (expected === null) expect(withRequired!.pre).toBeNull();
      else expect(withRequired!.pre).toMatchObject({ [field]: expected });
    }
  }
});

test('keeps fractional money and site rates within bounds and discards amounts above them', () => {
  for (const usd of [.125, 1_000_000, 1_000_001, -1, Infinity]) {
    const valid = usd >= 0 && usd <= 1_000_000;
    const [row] = normaliseHistory([{ usage: { usd }, estimate: { likelyUsd: usd }, pre: { ...pre, siteRate: usd },
      turns: [{ usdMicros: usd * 1e6 }] }]);
    expect(row).toMatchObject({ realUsd: valid ? usd : null, recordedUsd: valid ? usd : null,
      pre: valid ? { siteRate: usd } : null, turns: [{ usdMicros: valid ? usd * 1e6 : null }] });
  }
});

test('weights both review scenarios with the price step applied to each send separately', () => {
  const custom = { ...table, longThreshold: 100, longMargin: .9, fileRoundTokens: 20, fileRoundShare: .4,
    cachedFactor: .1, outFactor: 5, fileRoundOutShare: .25, output: { ...table.output, review: 20 } };
  const record = { ...pre, autoFiles: true };
  // File rounds use 15 output tokens on the first send, then cache that output and the first prompt.
  expect(quote({ ...record, textChars: 50 * 4 }, 'review', [], custom).usd.likely).toBeCloseTo(
    2e-6 * (.6 * (50 + 20 * 5) + .4 * (50 + 15 * 5 + 20 + 65 * .1 + 5 * 5)), 12);
  expect(quote({ ...record, textChars: 80 * 4 }, 'review', [], custom).usd.likely).toBeCloseTo(
    2e-6 * (.6 * (80 + 20 * 5) + .4 * (80 + 15 * 5 + 20 * 2 + 95 * .1 * 2 + 5 * 5 * 1.5)), 12);
  expect(quote({ ...record, textChars: 100 * 4 }, 'review', [], custom).usd.likely).toBeCloseTo(
    2e-6 * (.6 * (100 * 2 + 20 * 5 * 1.5) + .4 * (100 * 2 + 15 * 5 * 1.5 + 20 * 2 + 115 * .1 * 2 + 5 * 5 * 1.5)), 12);
});

test('likely review step uses only sends in the weighted scenarios', () => {
  const custom = { ...table, longThreshold: 100, longMargin: .9, fileRoundTokens: 30,
    output: { ...table.output, review: 20 } };
  const record = { ...pre, textChars: 320, autoFiles: true };
  expect(quote(record, 'review', [], custom).stepped).toBe(125);
  expect(quote({ ...record, textChars: 400 }, 'review', [], custom).stepped).toBe(145);
  expect(quote(record, 'review', Array(3).fill({ cmd: 'review', sends: 1 }), custom).stepped).toBe(0);
  for (const sparse of [1, 2]) {
    expect(quote(record, 'review', Array(sparse).fill({ cmd: 'review', sends: 1 }), custom).stepped).toBe(125);
  }
  expect(quote(record, 'review', Array(3).fill({ cmd: 'review', sends: 2, pre: { ...pre, autoFiles: false } }),
    custom).stepped).toBe(125);
});
