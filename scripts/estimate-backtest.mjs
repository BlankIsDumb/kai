import { readFile } from 'node:fs/promises';
import { estimate, modelOverhead, modelPrice, potSizes, tuning, validateTuning } from '../dist/util/estimate.js';
import { formatUsd, median, normaliseHistory } from '../dist/util/history.js';
import { paths } from '../dist/paths.js';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const seedShape = { inUsdPerMTok: 1, cachedFactor: 0.1, outFactor: 5 };

function merge(base, override, prefix = '') {
  if (!object(override)) throw new Error('Wrong tuning type: ' + (prefix || 'root'));
  const entries = Object.entries(override).map(([key, value]) => {
    const path = prefix ? prefix + '.' + key : key;
    if (prefix === 'seeds') {
      const seed = merge(seedShape, value, path);
      // The shape allows optional keys; a missing factor still uses the table-wide default.
      const existing = Object.hasOwn(base, key) ? base[key] : {};
      const price = { ...existing, ...Object.fromEntries(Object.keys(value).map(field => [field, seed[field]])) };
      if (!Object.hasOwn(price, 'inUsdPerMTok')) throw new Error('Missing tuning value: ' + path + '.inUsdPerMTok');
      return [key, price];
    }
    if (!Object.hasOwn(base, key)) throw new Error('Unknown tuning key: ' + path);
    if (object(base[key])) return [key, merge(base[key], value, path)];
    if (typeof base[key] !== typeof value || Array.isArray(base[key]) !== Array.isArray(value)) {
      throw new Error('Wrong tuning type: ' + path);
    }
    return [key, value];
  });
  return { ...base, ...Object.fromEntries(entries) };
}

function args(argv) {
  let historyFile;
  let tuningFile;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tuning' && !tuningFile && argv[i + 1] && !argv[i + 1].startsWith('--')) tuningFile = argv[++i];
    else if (!arg.startsWith('--') && !historyFile) historyFile = arg;
    else throw new Error('Usage: npm run backtest -- [history.jsonl] [--tuning tuning.json]');
  }
  return { historyFile, tuningFile };
}

const factor = (estimate, real) => estimate > 0 ? Math.max(estimate / real, real / estimate) : undefined;
const errorText = value => value === undefined ? '—' : value.toFixed(4) + 'x';
const dollars = value => value === null ? '—' : formatUsd(value);
const validErrors = values => values.filter(value => value !== undefined);

function contextless(textChars, historyRows) {
  return { v: 1, textChars, historyRows, attachments: 0, binaryAttachments: 0,
    newChat: true, contextTokens: null, priorPromptTokens: null, secondsSinceLastAnswer: null,
    sameModel: null, autoFiles: null, siteRate: 0 };
}

function replay(rows, raw, table, label, unreadable) {
  const models = new Set();
  const groups = new Map();
  let legacy = 0;
  let skipped = 0;
  console.log('\n' + label);
  for (const [i, row] of rows.entries()) {
    if (row.model) models.add(row.model);
    const old = !row.hasPre && row.cmd === 'ask' && row.turns !== null && row.promptChars !== null;
    if (!row.cmd || !row.model || !(row.realUsd > 0) || (!row.pre && !old)) {
      skipped++;
      continue;
    }
    if (old) legacy++;
    const group = old ? 'legacy' : 'pre';
    const pre = row.pre ?? contextless(row.promptChars, i);
    const prior = raw.slice(0, Math.min(i, pre.historyRows));
    const { usd, basis, pots } = estimate(pre, { command: row.cmd, model: row.model, history: prior, tuning: table });
    const { low, likely, high } = usd;
    if (![low, likely, high].every(Number.isFinite) || low < 0 || low > likely || likely > high) {
      throw new Error('Invalid estimate at history row ' + (i + 1));
    }
    // Keep the historical comparator fixed across the two replays when a tuning override changes pot sizes.
    const recorded = old && row.recordedPct !== null
      ? row.recordedPct / 100 * (table === tuning ? pots : potSizes(prior)).totalUsd : row.recordedUsd;
    const error = factor(likely, row.realUsd);
    const recordedError = factor(recorded, row.realUsd);
    console.log([row.date ?? '—', row.cmd, row.model, group, basis, 'real ' + dollars(row.realUsd),
      'low ' + dollars(low), 'likely ' + dollars(likely), 'high ' + dollars(high), 'error ' + errorText(error),
      'recorded ' + dollars(recorded), 'recorded error ' + errorText(recordedError)].join(' · '));
    const key = [row.cmd, group, basis].join(' / ');
    const summary = groups.get(key) ?? { errors: [], recorded: [], inside: 0 };
    summary.errors.push(error);
    summary.recorded.push(recordedError);
    if (low <= row.realUsd && row.realUsd <= high) summary.inside++;
    groups.set(key, summary);
  }
  for (const [key, summary] of groups) {
    const errors = validErrors(summary.errors);
    const recorded = validErrors(summary.recorded);
    const count = summary.errors.length;
    console.log(key + ' · rows ' + count + ' · median ' + errorText(median(errors)) +
      ' · worst ' + errorText(errors.length ? errors.reduce((worst, value) => Math.max(worst, value), 0) : undefined) +
      ' · recorded median ' + errorText(median(recorded)) + ' · inside ' + summary.inside + '/' + count +
      ' · omitted errors ' + (count - errors.length) + ' new, ' + (count - recorded.length) + ' recorded');
  }
  for (const model of [...models].sort()) {
    const price = modelPrice(raw, model, table);
    const context = modelOverhead(raw, model, table);
    console.log(model + ' · inRate ' + (price.basis === 'learned' ? price.inRate.toPrecision(9) + ' USD/token' : '—') +
      ' (' + price.samples + ' samples) · overhead ' + context.overhead + ' tokens (' + context.samples + ' samples)');
  }
  const cache = ['<60 s', '60–<300 s', '300–<900 s', '≥900 s'].map(label => ({ label, prompt: 0, cached: 0, count: 0 }));
  for (const { turns } of rows) {
    for (const { secondsSincePreviousAnswer: age, promptTokens, cacheReadTokens } of turns ?? []) {
      if (age === null || promptTokens === null || cacheReadTokens === null) continue;
      const group = cache[age < 60 ? 0 : age < 300 ? 1 : age < 900 ? 2 : 3];
      group.prompt += promptTokens;
      group.cached += cacheReadTokens;
      group.count++;
    }
  }
  for (const { label, prompt, cached, count } of cache) {
    console.log('Cache ' + label + ' · ' + (prompt > 0 ? (100 * cached / prompt).toFixed(2) + '%' : '—') +
      ' (' + count + ' turns)');
  }
  console.log('Legacy ' + legacy + ' · skipped ' + skipped + ' · unreadable ' + unreadable);
}

try {
  const { historyFile, tuningFile } = args(process.argv.slice(2));
  validateTuning(tuning);
  const override = tuningFile ? merge(tuning, JSON.parse(await readFile(tuningFile, 'utf8'))) : undefined;
  if (override) validateTuning(override);
  const source = await readFile(historyFile ?? paths().history, 'utf8');
  const raw = [];
  let unreadable = 0;
  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (object(value)) raw.push(value);
      else unreadable++;
    } catch { unreadable++; }
  }
  const rows = normaliseHistory(raw);
  replay(rows, raw, tuning, 'Built-in tuning', unreadable);
  if (override) replay(rows, raw, override, 'With tuning overrides', unreadable);
} catch (error) {
  console.error('backtest: ' + error.message);
  process.exitCode = 1;
}
