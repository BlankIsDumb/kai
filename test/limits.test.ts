import { expect, test, vi } from 'vitest';
import type { Quota, SiteData } from '../src/api/data.js';
import { enforceBudget, measure, preflight, preflightWarnings, resultEstimate } from '../src/commands/request.js';
import { emptyResult } from '../src/output.js';
import { quotaLines } from '../src/render/quota.js';
import { formatCost, formatPercent } from '../src/util/history.js';

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(), setTimeout: async () => undefined,
}));

function quota(daily: number, weekly: number, combined: number): Quota {
  const bucket = (remainingPercent: number, resetAt: number) =>
    ({ remainingPercent, usedPercent: 100 - remainingPercent, resetAt, status: 'available' });
  return { daily: bucket(daily, 1000), weekly: bucket(weekly, 2000), combined: bucket(combined, 1000) };
}

test.each([
  [1.2, 0, .2, 'daily', '1.2% of today'],
  [0, .1, .2, 'weekly', '0.10% of the week (today is used up)'],
  [1.6, .0004, .3, 'both', '1.6% of today + <0.01% of the week'],
  [1.6, .0046, .3, 'both', '1.6% of today + <0.01% of the week'],
] as const)('measures settlement with d=%s, w=%s, c=%s', async (d, w, c, split, message) => {
  const before = quota(90, 90, 90);
  const after = quota(90 - d, 90 - w, 90 - c);
  const data = { quota: vi.fn().mockResolvedValue(after) } as unknown as SiteData;
  const result = emptyResult();
  await measure(data, before, result, new AbortController().signal);
  expect(data.quota).toHaveBeenCalledOnce();
  expect(result.cost).toEqual({ dailyPct: d, weeklyPct: w, combinedPct: c, split });
  expect(formatCost(result.cost, .0163)).toBe('$0.0163 · ' + message);
  expect(formatCost(result.cost)).toBe(message);
});

test.each(['combined only', 'nothing', 'negative', 'reset'])('handles %s quota movement', async kind => {
  const before = quota(90, 90, 90);
  const after = kind === 'negative' ? quota(90, 90, 91) : quota(90, 90, kind === 'combined only' ? 89 : 90);
  if (kind === 'reset') after.weekly.resetAt++;
  const data = { quota: vi.fn().mockResolvedValue(after) } as unknown as SiteData;
  const result = emptyResult();
  const warn = vi.fn();
  await measure(data, before, result, new AbortController().signal, warn);
  expect(result.cost).toBeNull();
  const invalid = kind === 'negative' || kind === 'reset';
  expect(data.quota).toHaveBeenCalledTimes(invalid ? 1 : 3);
  expect(warn).toHaveBeenCalledTimes(invalid ? 1 : 0);
  if (invalid) expect(warn).toHaveBeenCalledWith(expect.stringContaining('quota moved'));
});

test('formats charged pots, absent measurements and percentage boundaries', () => {
  expect(formatCost(null, .0163)).toBe('$0.0163');
  expect(formatCost(null)).toBe('cost n/a');
  expect(formatCost({ dailyPct: 100, weeklyPct: 12.3, combinedPct: 26.9, split: 'both' }, 1.6155))
    .toBe('$1.6155 · 100% of today + 12.3% of the week');
  expect(formatCost({ dailyPct: 100, weeklyPct: 0, combinedPct: 26.9, split: 'both' }))
    .toBe('100% of today + <0.01% of the week');
  expect([0, .00499, .005, .1, .27, 1.6, 12.3, 40, 99.95].map(formatPercent))
    .toEqual(['0%', '<0.01%', '0.01%', '0.10%', '0.27%', '1.6%', '12.3%', '40.0%', '100%']);
});

const model = 'example-priced';
const history = Array(3).fill({ cmd: 'ask', model, sends: 1, turns: [{
  matched: true, promptTokens: 1000, noCacheTokens: 1000, cacheReadTokens: 0, completionTokens: 0, usdMicros: 100_000,
}] });
function check(snapshot: Quota, textChars = 0, overrides: Partial<Parameters<typeof preflight>[0]> = {}) {
  return preflight({ quota: snapshot, estimates: { [model]: { weeklyPercent: 0, weeklyPercentPer100kTokens: 0 } },
    economy: undefined, history, model, command: 'ask', maxCost: null, weeklyCap: 20, allowSwap: false, warn: () => {},
    pre: { v: 1, textChars, attachments: 0, binaryAttachments: 0, newChat: true,
      contextTokens: null, priorPromptTokens: null, secondsSinceLastAnswer: null, sameModel: null, autoFiles: null },
    ...overrides });
}

test('only a send going ahead gets a weekly draw or overspend warning', () => {
  const warn = vi.fn();
  const decision = check(quota(0, 90, 70));
  expect(resultEstimate(decision)).toMatchObject({ dailyPct: 25, weeklyDrawPct: 5, basis: 'learned',
    usd: { low: .25, likely: .25 }, tokens: { fresh: 2500, cached: 0, output: 0 } });
  preflightWarnings(decision, warn, { goingAhead: false });
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('this will use'));
  warn.mockClear();
  preflightWarnings(decision, warn, { goingAhead: true });
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Today's allowance is used up; this will use about 5.0%"));
  warn.mockClear();
  preflightWarnings(decision, warn, { goingAhead: true, question: 'G3' });
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('this will use'));
  warn.mockClear();
  preflightWarnings(check(quota(15, 90, 70)), warn, { goingAhead: true });
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Today's allowance has 15.0% left; about 2.0%"));
});

test.each([
  [0, 1, 0, 'no quota left; it may refuse this. If it goes through, it would use all that is left'],
  [0, 50, 0, 'no quota left; it may refuse this. If it goes through, it would use about 5.0%'],
  [0, 0, 0, 'no quota left; it may refuse this.'],
  [1, 1, 80, 'It would use all that is left of today'],
  [1, 0, 80, 'left ($0.0100); the site may refuse it or cut it off.'],
] as const)('warns about a forced send at %s, %s, %s', (daily, weekly, combined, message) => {
  const warn = vi.fn();
  const decision = check(quota(daily, weekly, combined));
  expect(() => enforceBudget(decision, false)).toThrow(/Use --force/);
  expect(() => enforceBudget(decision, true)).not.toThrow();
  preflightWarnings(decision, warn, { goingAhead: true });
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message));
});

test('G4 takes priority over quota and the weekly draw in ask, chat and review', () => {
  for (const command of ['ask', 'chat', 'review'] as const) {
    const decision = check(quota(0, 1, 0), 40_000, { command, maxCost: 1, weeklyCap: 0 });
    expect(decision.guard.fired.slice(0, 4)).toEqual(['G4', 'G1', 'G2', 'G3']);
    expect(() => enforceBudget(decision, false, command === 'chat')).toThrow(/exceeds the 1.0% limit/);
    expect(() => enforceBudget(decision, true, command === 'chat')).not.toThrow();
  }
});

test('low-pot and cold-model warnings are once per chat session', () => {
  const seen = new Set<string>();
  const warn = vi.fn();
  const snapshot = quota(9, 19, 22);
  const decision = check(snapshot, 0, { history: [], command: 'chat' });
  for (let i = 0; i < 2; i++) preflightWarnings(decision, warn, { goingAhead: true, seen });
  expect(warn.mock.calls.map(([message]) => message)).toEqual([
    expect.stringContaining("Today's allowance is low: 9.0%"), expect.stringContaining('weekly reserve is low: 19.0%'),
    expect.stringContaining('Not enough cost history for example-priced'),
  ]);
});

test('quota displays the two pots followed by the total and preserves the bars', () => {
  expect(quotaLines(quota(95, 99.9, 99.1), { enabled: false, allowedModelIds: [], fallbackModelId: null, title: '' }))
    .toEqual([
      expect.stringMatching(/^today +\[#{19}\.\] 95% remaining/),
      expect.stringMatching(/^weekly +\[#{20}\] 99\.9% remaining/),
      expect.stringMatching(/^total +\[#{20}\] 99\.1% remaining/),
      "Requests use today's allowance first, then the weekly reserve. The site's header shows the total.",
      'Economy Mode: off',
    ]);
});
