import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, expect, test } from 'vitest';

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  await mkdir('.tmp-test', { recursive: true });
  const temp = await mkdtemp(resolve('.tmp-test', 'backtest-'));
  folders.push(temp);
  const history = join(temp, 'example-history.jsonl');
  const override = join(temp, 'example-tuning.json');
  const pre = { v: 1, textChars: 0, attachments: 0, binaryAttachments: 0, newChat: true,
    contextTokens: null, priorPromptTokens: null, secondsSinceLastAnswer: null, sameModel: null, autoFiles: null, siteRate: 0 };
  const turn = (secondsSincePreviousAnswer: number, cacheReadTokens: number) => ({
    secondsSincePreviousAnswer, cacheReadTokens, promptTokens: 100, noCacheTokens: 100 - cacheReadTokens,
    completionTokens: 0, usdMicros: 600, matched: false,
  });
  const row = { ts: '2026-01-01T00:00:00Z', cmd: 'ask', model: 'example-model', promptChars: 0 };
  // Default $1/M in, 2,500 input tokens with no text, likely output 800 at 5×, high output 2,400.
  // The third row would make the price learner reach its minimum if it could train its own estimate.
  const rows = [
    { ...row, pre: { ...pre, historyRows: 0 }, usage: { usd: .0025 }, estimate: { likelyUsd: .005 }, turns: [turn(59, 0)] },
    { ...row, pre: { ...pre, historyRows: 1 }, usage: { usd: .014875 }, estimate: { likelyUsd: .014875 }, turns: [turn(60, 50)] },
    { ...row, pre: { ...pre, historyRows: 3 }, usage: { usd: .00325 }, estimate: { likelyUsd: 0 }, turns: [turn(300, 50)] },
    { ...row, model: 'gpt-6-luna', usage: { usd: .001 }, estimatedCombinedPct: 0, turns: [turn(900, 25)] },
    { ...row, cmd: 'review' },
  ];
  await writeFile(history, rows.map(value => JSON.stringify(value)).join('\n') + '\n{broken');
  const launch = (...flags: string[]) => spawnSync(process.execPath, ['scripts/estimate-backtest.mjs', history, ...flags],
    { encoding: 'utf8', windowsHide: true });
  return { launch, override };
}

test('replays each row before training on it and includes both ends of the range', async () => {
  const { launch, override } = await fixture();
  const result = launch();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('ask / pre / default · rows 3 · median 2.2885x · worst 2.6000x · recorded median 1.5000x · inside 3/3 · omitted errors 0 new, 1 recorded');
  expect(result.stdout).toContain('ask / legacy / seed · rows 1');
  expect(result.stdout).toContain('real $0.0025 · low $0.0025 · likely $0.0065 · high $0.0149 · error 2.6000x');
  expect(result.stdout).toContain('recorded $0.0000 · recorded error —');
  expect(result.stdout).toMatch(/example-model · inRate .* USD\/token/);
  expect(result.stdout).toContain('Cache <60 s · 0.00% (1 turns)');
  expect(result.stdout).toContain('Cache 60–<300 s · 50.00% (1 turns)');
  expect(result.stdout).toContain('Cache 300–<900 s · 50.00% (1 turns)');
  expect(result.stdout).toContain('Cache ≥900 s · 25.00% (1 turns)');
  expect(result.stdout).toContain('Legacy 1 · skipped 1 · unreadable 1');

  await writeFile(override, JSON.stringify({ seeds: { 'gpt-6-1-sol': { cachedFactor: .2 }, 'example-model': { inUsdPerMTok: 2 } } }));
  const compared = launch('--tuning', override);
  expect(compared.status).toBe(0);
  const changed = compared.stdout.split('With tuning overrides')[1];
  expect(changed).toContain('ask / legacy / seed · rows 1');
  expect(changed).toContain('ask / pre / seed · rows 3');
  expect(changed).toContain('likely $0.0130');
});

test.each([
  [{ charsPerToken: { ask: 0 } }, 'charsPerToken.ask'],
  [{ charsPerToken: { ask: '4' } }, 'charsPerToken.ask'],
  [{ charsPerToken: { missing: 4 } }, 'charsPerToken.missing'],
  [{ seeds: { 'example-model': { outFactor: 2 } } }, 'seeds.example-model.inUsdPerMTok'],
])('rejects an invalid tuning override before replaying', async (data, key) => {
  const { launch, override } = await fixture();
  await writeFile(override, JSON.stringify(data));
  const result = launch('--tuning', override);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(key);
});
