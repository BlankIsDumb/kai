import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { appearsSwapped, sendChat } from '../api/chat.js';
import { Discovery } from '../api/discovery.js';
import { SiteData, type Economy, type Estimates, type Quota } from '../api/data.js';
import { ChatStream } from '../api/sse.js';
import { Threads } from '../api/threads.js';
import { pullFiles } from '../api/workspace.js';
import { keychain } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { loadConfig, preferences, validateEffort } from '../config.js';
import { allSettledOrThrow, failure, KaiError } from '../errors.js';
import { emptyResult, Output, type OutputOptions, type RequestResult } from '../output.js';
import { paths } from '../paths.js';
import { ChatReferences, parseChatRef } from '../util/chatref.js';
import { inlineFiles, inputGuard } from '../util/files.js';
import { appendHistory, estimateCost, exactUsage, readHistory, round } from '../util/history.js';
import { takeLock } from '../util/lock.js';
import { assembleReview, verdict } from '../util/review.js';

export type SharedOptions = OutputOptions & {
  maxInput: number; lockWait: number; lock: boolean; force?: boolean;
};
export type AskOptions = {
  model?: string; effort?: string; profile?: string; maxCost?: number; timeout: number; allowSwap?: boolean;
  thread?: string; web?: boolean; file?: string[]; pull?: string;
};
export type ReviewOptions = AskOptions & {
  brief: string; base: string; diff?: string; include?: string[]; diffOnly?: boolean; out?: string;
  failOn: 'fail' | 'issues' | 'never';
};

// Bucket statuses seen live: "available", and "low" (the daily bucket at ~10% remaining, 2026-11-23).
// "low" is a warning, not a block. Anything that reads like a hard stop, or no remaining budget, blocks.
const usableStatus = /^(?:available|low)$/i;
const blockedStatus = /exhaust|deplet|block|exceed|limit|disabled|suspend|unavailable/i;

export function bucketBlocked(bucket: Quota['daily']) {
  return bucket.remainingPercent <= 0 || (!usableStatus.test(bucket.status) && blockedStatus.test(bucket.status));
}

export function budgetGuard(
  quota: Quota, estimate: { dailyPct: number }, maxCost: number | null, warn: (message: string) => void = () => {},
) {
  for (const [name, bucket] of [['daily', quota.daily], ['combined', quota.combined]] as const) {
    if (!usableStatus.test(bucket.status) && !blockedStatus.test(bucket.status)) {
      warn('Unrecognised ' + name + ' quota status "' + bucket.status + '"; continuing.');
    }
  }
  const dailyBlocked = bucketBlocked(quota.daily) || estimate.dailyPct > quota.daily.remainingPercent;
  const combinedBlocked = bucketBlocked(quota.combined);
  if (dailyBlocked || combinedBlocked) {
    const resets = [dailyBlocked ? quota.daily : undefined, combinedBlocked ? quota.combined : undefined]
      .filter(bucket => bucket !== undefined).map(bucket => new Date(bucket.resetAt).toLocaleString());
    const reason = estimate.dailyPct > quota.daily.remainingPercent && !bucketBlocked(quota.daily) && !combinedBlocked
      ? 'The estimated ' + round(estimate.dailyPct) + '% of the daily budget exceeds the ' +
        round(quota.daily.remainingPercent) + '% remaining.'
      : 'The quota is used up (daily ' + quota.daily.status + ', ' + round(quota.daily.remainingPercent) +
        '% left; site bar ' + quota.combined.status + ', ' + round(quota.combined.remainingPercent) + '% left).';
    throw new KaiError('BUDGET', reason + ' Resets ' + [...new Set(resets)].join(' / ') + '.');
  }
  if (maxCost !== null && estimate.dailyPct > maxCost) {
    throw new KaiError('BUDGET', 'Estimated daily cost ' + round(estimate.dailyPct) + '% exceeds the ' + maxCost + '% limit.');
  }
}

export function economySwapMessage(economy: Economy | undefined, model: string) {
  if (economy?.enabled && !economy.allowedModelIds.includes(model)) {
    return 'Economy Mode may swap ' + model + (economy.fallbackModelId ? ' to ' + economy.fallbackModelId : '') + '.';
  }
}

class PreflightBudgetError extends KaiError {
  constructor(error: KaiError, readonly estimated: ReturnType<typeof estimateCost>) {
    super(error.code, error.message);
  }
}

export function preflight(input: {
  quota: Quota; estimates: Estimates; economy: Economy | undefined; history: Awaited<ReturnType<typeof readHistory>>;
  model: string; chars: number; maxCost: number | null; force: boolean; allowSwap: boolean; warn: (message: string) => void;
}) {
  const { quota, estimates, economy, history, model, chars, maxCost, force, allowSwap, warn } = input;
  const swap = economySwapMessage(economy, model);
  if (swap) {
    if (!allowSwap) throw new KaiError('MODEL_SWAP', swap);
    warn(swap);
  }
  const modelEstimate = Object.hasOwn(estimates, model) ? estimates[model] : undefined;
  if (!modelEstimate) throw new KaiError('USAGE', 'Unknown model. Valid ids: ' + Object.keys(estimates).sort().join(', '));
  const estimated = estimateCost(chars, modelEstimate.weeklyPercentPer100kTokens, history, model);
  try {
    if (!force) budgetGuard(quota, estimated, maxCost, warn);
  } catch (error) {
    // One-shot JSON includes the estimate even when the budget blocks the request.
    if (error instanceof KaiError && error.code === 'BUDGET') throw new PreflightBudgetError(error, estimated);
    throw error;
  }
  return { estimated, swapped: swap !== undefined };
}

async function measure(data: SiteData, before: Quota, result: RequestResult, signal: AbortSignal) {
  for (let i = 0; i < 3; i++) {
    await delay(3000, undefined, { signal });
    const after = await data.quota(true);
    result.quota.after = after;
    const combined = after.combined.usedPercent - before.combined.usedPercent;
    if (combined === 0) continue;
    result.cost = { dailyPct: round(after.daily.usedPercent - before.daily.usedPercent), combinedPct: round(combined) };
    return;
  }
}

/** Overridable in tests. */
export let isTerminal = () => process.stdin.isTTY === true;
export function setTerminalCheck(check: () => boolean) { isTerminal = check; }

async function promptFromArgs(words: string[], signal: AbortSignal) {
  if (words.length && !(words.length === 1 && words[0] === '-')) return words.join(' ');
  // With no prompt at all and nothing piped in, reading stdin would silently wait for typed input.
  // An explicit "-" still reads from a terminal (finish with Ctrl-D, or Ctrl-Z then Enter on Windows).
  if (!words.length && isTerminal()) {
    throw new KaiError('USAGE', 'A prompt is required: kai ask "your question", or pipe it in (… | kai ask).');
  }
  const chunks: Buffer[] = [];
  const interrupt = () => process.stdin.destroy(new Error('Interrupted'));
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    signal.throwIfAborted();
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    signal.removeEventListener('abort', interrupt);
  }
}

async function saveReview(options: ReviewOptions, result: RequestResult, chars: number) {
  if (!options.out) return;
  const path = resolve(options.out);
  const cost = result.cost ? result.cost.dailyPct + '% day / ' + result.cost.combinedPct + '% week' : 'n/a';
  const fields = {
    Date: new Date().toISOString(), Model: result.model, 'Model used': result.modelUsed, Effort: result.effort,
    Base: result.base, Files: result.files?.length, 'Prompt size': chars, Cost: cost,
    Thread: result.threadId, Verdict: result.verdict, Truncated: result.truncated,
  };
  const header = Object.entries(fields).map(([name, value]) =>
    '- ' + name + ': ' + String(value ?? 'n/a').replace(/[\r\n]/g, ' ')).join('\n');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '# kai review\n\n' + header + '\n\n' + result.text + '\n', 'utf8');
  result.out = options.out;
}

export async function runRequest(
  shared: SharedOptions, options: AskOptions, words: string[], runSignal: AbortSignal, review?: ReviewOptions,
) {
  const output = new Output(shared);
  const result = emptyResult(!!review);
  if (review) result.base = review.base;
  const start = performance.now();
  const duration = () => round((performance.now() - start) / 1000);
  const storage = paths();
  const lockLost = new AbortController();
  const signal = AbortSignal.any([runSignal, lockLost.signal]);
  let release: (() => Promise<void>) | undefined;
  let sent = false;
  let swapped = false;
  let chars = 0;
  let raw: number | null = null;
  let requestError: KaiError | undefined;
  let auth: Auth | undefined;
  const warn = (message: string) => {
    message = auth?.http.redact(message) ?? message;
    result.warnings.push(message);
    output.event({ type: 'warning', message });
  };
  const stream = new ChatStream(event => output.event(event), message => auth?.http.redact(message) ?? message);
  const copyStream = () => {
    result.text = stream.text;
    result.threadId = stream.threadId ?? result.threadId;
    result.modelUsed = stream.modelUsed;
    swapped ||= !!result.model && !!result.modelUsed && appearsSwapped(result.model, result.modelUsed);
    result.finishReason = stream.finishReason;
    result.toolCalls = stream.toolCalls;
    result.truncated = stream.finishReason === 'length';
  };

  try {
    if (shared.json && shared.streamJson) throw new KaiError('USAGE', 'Choose either --json or --stream-json.');
    const config = await loadConfig(storage.configFile);
    const selected = preferences(config, options.profile ?? (review ? 'reviewer' : undefined), {
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.effort !== undefined ? { effort: validateEffort(options.effort) } : {}),
      ...(options.maxCost !== undefined ? { maxCost: options.maxCost } : {}),
      ...(options.web !== undefined ? { web: options.web } : {}),
    });
    result.model = selected.model;
    result.effort = selected.effort;
    if (!selected.model.trim()) throw new KaiError('USAGE', 'Model must be a nonempty string.');
    output.event({ type: 'start', model: selected.model, effort: selected.effort });

    let prompt: string;
    if (review) {
      const assembled = await assembleReview(review, process.cwd(), signal);
      prompt = assembled.prompt;
      result.files = assembled.files;
    } else {
      prompt = await promptFromArgs(words, signal);
      if (!prompt.trim()) throw new KaiError('USAGE', 'A prompt is required.');
      prompt = await inlineFiles(prompt, options.file ?? []);
    }
    chars = prompt.length;
    inputGuard(prompt, shared.maxInput, !!review);

    auth = new Auth(storage, config, keychain, signal, warn);
    const http = auth.http;
    const discovery = new Discovery(storage.endpoints, http, warn);
    const threads = new Threads(discovery);
    const refs = new ChatReferences(threads, storage.listCache, text => http.redact(text));
    let verifiedEpoch: typeof auth.store.loadedEpoch;
    if (!review && options.thread !== undefined) {
      await auth.load();
      parseChatRef(options.thread, text => http.redact(text));
      await auth.ensure();
      result.threadId = (await refs.resolveChat(options.thread)).id;
      verifiedEpoch = auth.store.loadedEpoch;
    }
    if (shared.lock) {
      release = await takeLock(storage.lock, shared.lockWait, signal, error => lockLost.abort(error));
      // Reload under the lock in case another command changed the session, keeping this
      // command's password budget and known secrets in the same Auth and Http instances.
      if (result.threadId !== null) await auth.reload();
    }
    if (shared.lock || result.threadId === null) await auth.ensure();
    if (result.threadId !== null && verifiedEpoch !== auth.store.loadedEpoch) await refs.verifyThread(result.threadId);
    const data = new SiteData(discovery);
    const [quota, estimates, economy, history] = await allSettledOrThrow([
      data.quota(), data.estimates(), data.economy(), readHistory(storage.history),
    ] as const);
    result.quota.before = quota;
    const checked = preflight({ quota, estimates, economy, history, model: selected.model, chars,
      maxCost: selected.maxCost, force: !!shared.force, allowSwap: !!options.allowSwap, warn });
    const { estimated } = checked;
    swapped = checked.swapped;
    raw = estimated.raw;
    result.estimate = { dailyPct: estimated.dailyPct, combinedPct: estimated.combinedPct };

    sent = true;
    const startedAt = Date.now();
    const proposedId = await sendChat(auth.http, stream, {
      model: selected.model, effort: selected.effort, prompt,
      thread: result.threadId ?? undefined, web: !review && selected.web,
    }, options.timeout);
    copyStream();

    if (result.truncated) warn('The response was truncated (finish reason: length).');
    if (result.modelUsed && appearsSwapped(selected.model, result.modelUsed)) {
      warn('The site used ' + result.modelUsed + ' for a request to ' + selected.model + '.');
    }

    if (options.pull && !review) {
      try {
        await pullFiles(auth.http, options.pull, stream.toolOutputs, warn, file => {
          result.pulled.push(file);
          output.event({ type: 'pulled', ...file });
        });
      } catch (error) {
        if (signal.aborted) throw error;
        requestError = failure(error);
        if (result.truncated) warn(requestError.message);
      }
    }
    if (result.threadId) {
      try {
        result.usage = exactUsage(await threads.getMessages(result.threadId), [stream.messageId, proposedId], startedAt);
        if (result.usage?.modelId) result.usage.modelId = auth.http.redact(result.usage.modelId);
      } catch (error) {
        warn('Could not read the exact cost: ' + failure(error).message);
      }
    }
    try {
      await measure(data, quota, result, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      warn('Could not measure the settled quota: ' + failure(error).message);
    }
    if (review) {
      result.verdict = verdict(result.text);
      if (result.verdict === 'UNKNOWN') warn('The review did not contain a parseable verdict.');
      try {
        await saveReview(review, result, chars);
      } catch {
        requestError = new KaiError('USAGE', 'Could not write the review output file.');
        if (result.truncated) warn(requestError.message);
      }
      if (!requestError && review.failOn !== 'never' &&
          (result.verdict === 'FAIL' || (review.failOn === 'issues' && result.verdict === 'PASS WITH ISSUES'))) {
        requestError = new KaiError('REVIEW_FAIL', 'Review verdict: ' + result.verdict + '.');
      }
    }

    if (result.truncated) requestError = new KaiError('TRUNCATED', 'The response was truncated.');
  } catch (error) {
    copyStream();
    if (error instanceof PreflightBudgetError) {
      const { dailyPct, combinedPct } = error.estimated;
      result.estimate = { dailyPct, combinedPct };
    }
    requestError = failure(lockLost.signal.aborted && !runSignal.aborted ? lockLost.signal.reason : error, runSignal);
  } finally {
    if (runSignal.aborted) requestError = failure(undefined, runSignal);
    result.durationSec = duration();
    try {
      if (sent && result.model && result.effort) {
        await appendHistory(storage.history, {
          ts: new Date().toISOString(), cmd: review ? 'review' : 'ask', model: result.model, effort: result.effort,
          modelUsed: result.modelUsed, threadId: result.threadId, promptChars: chars, estimatedCombinedPctRaw: raw,
          estimatedCombinedPct: result.estimate.combinedPct, cost: result.cost, usage: result.usage, durationSec: result.durationSec,
          finishReason: result.finishReason, swapped, ok: !requestError,
          ...(requestError ? { errorCode: requestError.code } : {}),
        });
      }
    } catch {
      warn('Could not append to request history.');
    } finally {
      try { await release?.(); } catch { warn('Could not release the request lock cleanly.'); }
    }
  }

  if (runSignal.aborted) requestError = failure(undefined, runSignal);
  result.ok = !requestError;
  result.error = requestError
    ? { code: requestError.code, message: auth?.http.redact(requestError.message) ?? requestError.message }
    : null;
  output.finish(result);
  return requestError?.exitCode ?? 0;
}
