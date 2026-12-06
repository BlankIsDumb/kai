import { basename, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline/promises';
import { appearsSwapped, sendChat } from '../api/chat.js';
import { maxFilesPerMessage, maxUploadBytes } from '../api/files.js';
import { Discovery } from '../api/discovery.js';
import { SiteData, type Economy, type Estimates, type Quota } from '../api/data.js';
import { ChatStream } from '../api/sse.js';
import { Threads, type Message } from '../api/threads.js';
import { pullFiles } from '../api/workspace.js';
import { keychain } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { ChatRenderer } from '../chat/render.js';
import { loadConfig, preferences, validateEffort } from '../config.js';
import { allSettledOrThrow, failure, KaiError } from '../errors.js';
import { emptyResult, Output, type OutputOptions, type RequestResult } from '../output.js';
import { paths } from '../paths.js';
import type { Theme } from '../render/theme.js';
import { renderEnabled } from '../render/width.js';
import { looksSecret, readAttachment, uniqueAttachments, uploadAttachments,
  type Attachment } from '../util/attachments.js';
import { ChatReferences, parseChatRef } from '../util/chatref.js';
import { inlineFiles, inputGuard, readStdin } from '../util/files.js';
import { appendHistory, estimateCost, exactUsage, historyTurn, readHistory, round, type Usage } from '../util/history.js';
import { takeLock } from '../util/lock.js';

export type SharedOptions = OutputOptions & {
  maxInput: number; lockWait: number; lock: boolean; force?: boolean; theme?: Theme;
};
export type AskOptions = {
  model?: string; effort?: string; profile?: string; maxCost?: number; timeout: number; allowSwap?: boolean;
  thread?: string; web?: boolean; file?: string[]; pull?: string; inline?: boolean;
  raw?: boolean; reasoning?: boolean;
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

export class PreflightBudgetError extends KaiError {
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

export async function measure(data: SiteData, before: Quota, result: RequestResult, signal: AbortSignal) {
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
  return (await readStdin(signal)).toString('utf8');
}

async function confirmSecret(path: string, signal: AbortSignal, redact: (text: string) => string) {
  const name = redact(path).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
  const question = name + ' looks like it may contain secrets. Attach it anyway? [y/N] ';
  if (!process.stdin.isTTY) {
    process.stderr.write(question + 'n\n');
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const questionSignal = new AbortController();
  rl.once('close', () => questionSignal.abort());
  try {
    const answer = await rl.question(question, { signal: AbortSignal.any([signal, questionSignal.signal]) });
    return /^(?:y|yes)$/i.test(answer.trim());
  } catch (error) {
    if (!signal.aborted && questionSignal.signal.aborted) return false;
    throw error;
  } finally {
    rl.close();
  }
}

export async function runRequest(shared: SharedOptions, options: AskOptions, words: string[], runSignal: AbortSignal) {
  let auth: Auth | undefined;
  const redact = (text: string) => auth?.http.redact(text) ?? text;
  let output = new Output(shared, redact);
  const result = emptyResult();
  const start = performance.now();
  const storage = paths();
  const cwd = process.cwd();
  const lockLost = new AbortController();
  const signal = AbortSignal.any([runSignal, lockLost.signal]);
  let release: (() => Promise<void>) | undefined;
  let sent = false;
  let messages: Message[] = [];
  let swapped = false;
  let chars = 0;
  let raw: number | null = null;
  let estimatedTokens = 0;
  let requestError: KaiError | undefined;
  const warn = (message: string) => {
    message = redact(message);
    result.warnings.push(message);
    output.event({ type: 'warning', message });
  };
  const stream = new ChatStream(event => output.event(event), redact);
  const copyStream = () => {
    result.text = redact(stream.text);
    if (stream.threadId !== null) result.threadId = redact(stream.threadId);
    result.modelUsed = stream.modelUsed === null ? null : redact(stream.modelUsed);
    swapped ||= !!result.model && !!result.modelUsed && appearsSwapped(result.model, result.modelUsed);
    result.finishReason = stream.finishReason === null ? null : redact(stream.finishReason);
    result.toolCalls = stream.toolCalls;
    result.truncated = stream.finishReason === 'length';
  };

  try {
    if (shared.json && shared.streamJson) throw new KaiError('USAGE', 'Choose either --json or --stream-json.');
    const config = await loadConfig(storage.configFile);
    const render = renderEnabled(process.stdout, config.display.markdown, { ...shared, raw: options.raw });
    output = new Output({ ...shared, theme: config.display.theme,
      render: render ? { reasoning: !!options.reasoning } : undefined }, redact);
    const selected = preferences(config, options.profile, {
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.effort !== undefined ? { effort: validateEffort(options.effort) } : {}),
      ...(options.maxCost !== undefined ? { maxCost: options.maxCost } : {}),
      ...(options.web !== undefined ? { web: options.web } : {}),
    });
    result.model = selected.model;
    result.effort = selected.effort;
    if (!selected.model.trim()) throw new KaiError('USAGE', 'Model must be a nonempty string.');
    auth = new Auth(storage, config, keychain, signal, warn);
    const http = auth.http;
    if (shared.streamJson) {
      // Loading without stamping legacy sessions gives the first event access to stored secrets.
      await auth.store.load(false).catch(() => {});
    }
    output.event({ type: 'start', model: redact(selected.model), effort: selected.effort });

    let prompt = await promptFromArgs(words, signal);
    if (!prompt.trim()) throw new KaiError('USAGE', 'A prompt is required.');
    if (options.inline) prompt = await inlineFiles(prompt, options.file ?? [], cwd);
    inputGuard(prompt, shared.maxInput, false);

    const attachments: Attachment[] = [];
    const discovery = new Discovery(storage.endpoints, http, warn);
    const threads = new Threads(discovery);
    const refs = new ChatReferences(threads, storage.listCache, text => http.redact(text));
    if (!options.inline) {
      for (const path of options.file ?? []) {
        const absolute = resolve(cwd, path);
        const file = await readAttachment(cwd, absolute, signal);
        if (!looksSecret(absolute) || await confirmSecret(basename(absolute), signal, redact)) attachments.push(file);
      }
    }
    uniqueAttachments(attachments);
    if (!options.inline) {
      if (attachments.length > maxFilesPerMessage) {
        throw new KaiError('USAGE', 'The site accepts at most ' + maxFilesPerMessage + ' files per message; this request has ' +
          attachments.length + '.');
      }
      if (attachments.length) prompt += '\nAttached files (their contents are in this message): ' +
        attachments.map(file => file.name).join(', ');
      inputGuard(prompt, shared.maxInput, false);
    }
    let verifiedEpoch: typeof auth.store.loadedEpoch;
    const thread = options.thread;
    if (thread !== undefined) {
      await auth.load();
      parseChatRef(thread, text => http.redact(text));
      await auth.ensure();
      result.threadId = (await refs.resolveChat(thread, signal)).id;
      verifiedEpoch = auth.store.loadedEpoch;
    }

    const attachmentChars = attachments.reduce((total, file) => total + file.chars, 0);
    const holdLock = async () => {
      if (!shared.lock) return;
      release = await takeLock(storage.lock, shared.lockWait, signal, error => lockLost.abort(error));
      // Reload under the lock in case another command changed the session, keeping this
      // command's password budget and known secrets in the same Auth and Http instances.
      if (result.threadId !== null || attachments.length) await auth!.reload();
    };
    const data = new SiteData(discovery);
    let checked: ReturnType<typeof estimateCost> | undefined;
    const check = async (costChars: number, fresh = false) => {
      const [quota, estimates, economy, history] = await allSettledOrThrow([
        data.quota(fresh), data.estimates(), data.economy(), readHistory(storage.history),
      ] as const);
      result.quota.before = quota;
      const { estimated, swapped: maySwap } = preflight({
        quota, estimates, economy, history, model: selected.model, chars: costChars,
        maxCost: selected.maxCost, force: !!shared.force, allowSwap: !!options.allowSwap,
        warn: message => { if (!fresh || !result.warnings.includes(redact(message))) warn(message); },
      });
      swapped ||= maySwap;
      checked = estimated;
      result.estimate = { dailyPct: estimated.dailyPct, combinedPct: estimated.combinedPct };
      return quota;
    };
    const upload = async (batch: Attachment[]) => {
      const progress = !shared.quiet && !shared.json && !shared.streamJson
        ? new ChatRenderer(process, redact, false, false, config.display.theme) : undefined;
      try {
        return await uploadAttachments(http, batch, signal,
          (n, name) => progress?.startSpinner('uploading ' + n + '/' + batch.length + ' ' + name),
          ({ path, name, bytes }) => {
            result.attachments.push({ path: redact(path), uploadedAs: redact(name), bytes: bytes.byteLength });
          });
      } finally {
        progress?.stopSpinner();
      }
    };
    let files;
    let beforeUpload: Quota | undefined;
    let uploadEpoch: typeof auth.store.loadedEpoch;
    const costChars = prompt.length + attachmentChars;
    if (attachments.length) {
      if (result.threadId === null) await auth.ensure(signal);
      beforeUpload = await check(costChars);
      files = await upload(attachments);
      uploadEpoch = auth.store.loadedEpoch;
    }
    await holdLock();
    if (shared.lock || (result.threadId === null && !attachments.length)) await auth.ensure();
    if (files && uploadEpoch !== auth.store.loadedEpoch) {
      throw new KaiError('AUTH_REQUIRED', 'The sign-in changed after upload. Run the request again.');
    }
    if (result.threadId !== null && verifiedEpoch !== auth.store.loadedEpoch) await refs.verifyThread(result.threadId);
    const quota = beforeUpload && !shared.lock ? beforeUpload : await check(costChars, !!files);
    const settleQuota = async () => {
      try {
        await measure(data, quota, result, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        warn('Could not measure the settled quota: ' + failure(error).message);
      }
    };

    signal.throwIfAborted();
    chars = prompt.length;
    raw = checked?.raw ?? null;
    estimatedTokens = checked?.tokens ?? 0;
    const startedAt = Date.now();
    sent = true;
    let proposedId;
    try {
      proposedId = await sendChat(http, stream, {
        model: selected.model, effort: selected.effort, prompt, thread: result.threadId ?? undefined,
        web: selected.web, files, signal,
      }, options.timeout);
    } finally {
      if (render) output.endAnswer();
    }
    copyStream();
    if (result.truncated) warn('The response was truncated (finish reason: length).');
    if (result.modelUsed && appearsSwapped(selected.model, result.modelUsed)) {
      warn('The site used ' + result.modelUsed + ' for a request to ' + selected.model + '.');
    }
    if (options.pull) {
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
        messages = await threads.getMessages(result.threadId, signal);
      } catch (error) {
        warn('Could not read the exact cost: ' + failure(error).message);
      }
    }
    const usage: Usage | null = exactUsage(messages, [stream.messageId, proposedId], startedAt);
    if (usage?.modelId) usage.modelId = redact(usage.modelId);
    result.usage = usage;
    await settleQuota();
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
    result.durationSec = round((performance.now() - start) / 1000);
    try {
      if (sent && result.model && result.effort) {
        await appendHistory(storage.history, {
          ts: new Date().toISOString(), cmd: 'ask', model: redact(result.model), effort: result.effort,
          modelUsed: result.modelUsed, threadId: result.threadId, promptChars: chars, estimatedCombinedPctRaw: raw,
          estimatedTokens: Math.round(estimatedTokens),
          estimatedCombinedPct: result.estimate.combinedPct, cost: result.cost, usage: result.usage, durationSec: result.durationSec,
          finishReason: result.finishReason, swapped, ok: !requestError,
          sends: 1, turns: [historyTurn(messages, [stream.messageId, stream.proposedId], redact)],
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
  result.error = requestError ? { code: requestError.code, message: redact(requestError.message) } : null;
  output.finish(result);
  return requestError?.exitCode ?? 0;
}
