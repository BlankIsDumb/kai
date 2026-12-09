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
import { emptyResult, Output, type BaseResult, type OutputOptions } from '../output.js';
import { paths } from '../paths.js';
import type { Theme } from '../render/theme.js';
import { localTime } from '../render/quota.js';
import { renderEnabled } from '../render/width.js';
import { attachmentSize, looksSecret, readAttachment, uniqueAttachments, uploadAttachments,
  type Attachment } from '../util/attachments.js';
import { ChatReferences, parseChatRef } from '../util/chatref.js';
import { inlineFiles, inputGuard, readStdin } from '../util/files.js';
import { addImageHint, historyHasImage, newestAssistant, preSendContext, unknownContext, type ImageStatus } from '../util/conversation.js';
import { budgetTolerance, estimate, tuning, type Command, type PotSizes, type Tuning } from '../util/estimate.js';
import { appendHistory, exactUsage, formatPercent, formatUsd, historyTurn, readHistory, round,
  type PreSend } from '../util/history.js';
import { takeLock } from '../util/lock.js';
import { hasSavedCharge, readUsageSnapshot } from '../util/usage-reread.js';

export type SharedOptions = OutputOptions & {
  maxInput: number; lockWait: number; lock: boolean; force?: boolean; theme?: Theme;
};
export type AskOptions = {
  model?: string; effort?: string; profile?: string; maxCost?: number; timeout: number; allowSwap?: boolean;
  thread?: string; web?: boolean; file?: string[]; pull?: string; inline?: boolean;
  raw?: boolean; reasoning?: boolean;
};

const usableStatus = /^(?:available|low|ok|unlimited)$/i;
const blockedStatus = /exhaust|deplet|block|exceed|limit|disabled|suspend|unavailable/i;

export function bucketBlocked(bucket: Quota['daily']) {
  return bucket.remainingPercent <= 0 || (!usableStatus.test(bucket.status) && blockedStatus.test(bucket.status));
}

type Check = 'G4' | 'G1' | 'G2' | 'G3' | 'G5';
export function budgetGuard({ quota, pots, likely, maxCost, weeklyCap, chat, confirmCost, table = tuning }: {
  quota: Quota; pots: PotSizes; likely: number; maxCost: number | null; weeklyCap: number | null;
  chat: boolean; confirmCost: boolean; table?: Tuning;
}) {
  const unknownStatus = (['daily', 'weekly', 'combined'] as const).filter(name =>
    !usableStatus.test(quota[name].status) && !blockedStatus.test(quota[name].status));
  const dailyBlocked = bucketBlocked(quota.daily);
  const weeklyBlocked = bucketBlocked(quota.weekly);
  const dailyLeft = dailyBlocked ? 0 : pots.dailyUsd * quota.daily.remainingPercent / 100;
  const weeklyLeft = weeklyBlocked ? 0 : pots.weeklyUsd * quota.weekly.remainingPercent / 100;
  const totalLeft = dailyLeft + weeklyLeft;
  const dayPct = likely / pots.dailyUsd * 100;
  const draw = likely - dailyLeft;
  const weeklyDraw = draw < budgetTolerance ? 0 : draw;
  const weeklyDrawPct = weeklyDraw / pots.weeklyUsd * 100;
  const fired: Check[] = [];
  if (maxCost !== null && dayPct - maxCost > budgetTolerance) fired.push('G4');
  if (bucketBlocked(quota.combined) || (dailyBlocked && weeklyBlocked)) fired.push('G1');
  if (likely - totalLeft > budgetTolerance) fired.push('G2');
  const bigWeeklyDraw = chat ? table.chatWeeklyConfirmPct - weeklyDrawPct <= budgetTolerance
    : weeklyCap !== null && weeklyDrawPct - weeklyCap > budgetTolerance;
  if (bigWeeklyDraw) fired.push('G3');
  if (chat && confirmCost && table.chatConfirmDayPct - dayPct <= budgetTolerance) fired.push('G5');
  return { fired, unknownStatus, dailyLeft, weeklyLeft, totalLeft, dayPct, weeklyDraw, weeklyDrawPct };
}
export function economySwapMessage(economy: Economy | undefined, model: string) {
  if (economy?.enabled && !economy.allowedModelIds.includes(model)) {
    return 'Economy Mode may swap ' + model + (economy.fallbackModelId ? ' to ' + economy.fallbackModelId : '') + '.';
  }
}

export function preflight(input: {
  quota: Quota; estimates: Estimates; economy: Economy | undefined; history: readonly unknown[];
  command: Command; model: string; pre: Omit<PreSend, 'siteRate' | 'historyRows'>;
  maxCost: number | null; weeklyCap: number | null; confirmCost?: boolean;
  onEstimate?: (estimated: ReturnType<typeof estimate>) => void; seenStatuses?: Set<keyof Quota>;
  estimateFor?: (pre: PreSend) => ReturnType<typeof estimate>;
  allowSwap: boolean; warn: (message: string) => void;
}) {
  const { quota, estimates, economy, history, model, command, maxCost, weeklyCap, allowSwap, warn } = input;
  const swap = economySwapMessage(economy, model);
  if (swap) {
    if (!allowSwap) throw new KaiError('MODEL_SWAP', swap);
    warn(swap);
  }
  const modelEstimate = Object.hasOwn(estimates, model) ? estimates[model] : undefined;
  if (!modelEstimate) throw new KaiError('USAGE', 'Unknown model. Valid ids: ' + Object.keys(estimates).sort().join(', '));
  const pre: PreSend = { ...input.pre, siteRate: modelEstimate.weeklyPercentPer100kTokens, historyRows: history.length };
  const estimated = input.estimateFor ? input.estimateFor(pre) : estimate(pre, { command, model, history });
  input.onEstimate?.(estimated);
  const guard = budgetGuard({ quota, pots: estimated.pots, likely: estimated.usd.likely, maxCost, weeklyCap,
    chat: command === 'chat', confirmCost: input.confirmCost ?? true });
  for (const name of guard.unknownStatus) {
    if (input.seenStatuses?.has(name)) continue;
    input.seenStatuses?.add(name);
    warn('Unrecognised ' + name + ' quota status "' + quota[name].status + '"; continuing.');
  }
  return { estimated, pre, guard, quota, model, maxCost, swapped: swap !== undefined };
}

type Preflight = ReturnType<typeof preflight>;
const sixPlaces = (value: number) => Number(value.toFixed(6));

export function resultEstimate({ estimated, guard }: Preflight) {
  const { usd, pots, tokens, basis } = estimated;
  return { dailyPct: guard.dayPct, combinedPct: usd.likely / pots.totalUsd * 100, weeklyDrawPct: guard.weeklyDrawPct,
    usd: { low: sixPlaces(usd.low), likely: sixPlaces(usd.likely), high: sixPlaces(usd.high) }, tokens, basis };
}

export function historyEstimate(checked: Preflight) {
  const { estimated, pre } = checked;
  return {
    pre, estimate: { lowUsd: estimated.usd.low, likelyUsd: estimated.usd.likely, highUsd: estimated.usd.high, basis: estimated.basis },
    estimatedCombinedPctRaw: null, estimatedCombinedPct: resultEstimate(checked).combinedPct,
    estimatedTokens: Math.round(estimated.input),
  };
}

export function budgetReason(checked: Preflight, check: Check) {
  const { guard, maxCost } = checked;
  switch (check) {
    case 'G4': return 'Estimated cost ' + formatPercent(guard.dayPct) + ' of a day exceeds the ' +
      formatPercent(maxCost!) + ' limit. Use --force to send anyway.';
    case 'G1': return 'The site reports no quota left.';
    case 'G2': return 'That is more than the ' + formatUsd(guard.totalLeft) + ' left in both pots.';
    case 'G3': return 'It would use about ' + formatPercent(guard.weeklyDrawPct) + ' of the weekly reserve.';
    case 'G5': return '';
  }
}

export function budgetEstimateText({ estimated: { usd }, guard }: Preflight) {
  return '≈' + formatUsd(usd.likely) + ' (' + formatPercent(guard.dayPct) + ' of a day, up to ' + formatUsd(usd.high) + ')';
}

export function enforceBudget(checked: Preflight, force: boolean, chat = false) {
  const first = checked.guard.fired[0];
  if (force || first === undefined || (chat && first !== 'G4')) return;
  const reason = budgetReason(checked, first);
  if (first === 'G4') throw new KaiError('BUDGET', reason);
  throw new KaiError('BUDGET', 'This request is estimated at ' + budgetEstimateText(checked) + '. ' +
    reason + ' Use --force to send anyway.');
}

export function preflightWarnings(checked: Preflight, warn: (message: string) => void, {
  goingAhead, question, seen,
}: { goingAhead: boolean; question?: Check; seen?: Set<string> }) {
  const { guard, quota, estimated, model, pre } = checked;
  const once = (key: string, message: string) => {
    if (seen?.has(key)) return;
    seen?.add(key);
    warn(message);
  };
  const draw = formatPercent(guard.weeklyDrawPct);
  let drawWarning = false;
  if (goingAhead && guard.fired.includes('G1')) {
    const weekly = guard.weeklyDraw > 0 && guard.weeklyLeft > 0
      ? guard.weeklyDraw > guard.weeklyLeft
        ? ' If it goes through, it would use all that is left of the weekly reserve.'
        : ' If it goes through, it would use about ' + draw + ' of the weekly reserve.'
      : '';
    warn('The site reports no quota left; it may refuse this.' + weekly);
    drawWarning = true;
  } else if (goingAhead && guard.fired.includes('G2')) {
    const left = 'This is estimated above what the site reports as left (' + formatUsd(guard.totalLeft) + ')';
    warn(left + (guard.weeklyLeft > 0
      ? ". It would use all that is left of today's allowance and of the weekly reserve; the site may refuse it or cut it off."
      : '; the site may refuse it or cut it off.'));
    drawWarning = true;
  } else if (goingAhead && guard.weeklyDraw > 0 && question !== 'G3') {
    const weekly = ' (' + formatPercent(quota.weekly.remainingPercent) + ' left, resets ' + localTime(quota.weekly.resetAt) + ').';
    warn(guard.dailyLeft === 0 ? "Today's allowance is used up; this will use about " + draw + ' of the weekly reserve' + weekly
      : "Today's allowance has " + formatPercent(quota.daily.remainingPercent) + ' left; about ' + draw +
        ' of the weekly reserve will be used too' + weekly);
    drawWarning = true;
  }
  if (!drawWarning) {
    if (quota.daily.remainingPercent < tuning.dailyLowPct || /^low$/i.test(quota.daily.status)) {
      once('daily', "Today's allowance is low: " + formatPercent(quota.daily.remainingPercent) +
        ' left (refills ' + localTime(quota.daily.resetAt) + ').');
    }
    if (quota.weekly.remainingPercent < tuning.weeklyLowPct) {
      once('weekly', 'The weekly reserve is low: ' + formatPercent(quota.weekly.remainingPercent) +
        ' left (resets ' + localTime(quota.weekly.resetAt) + ').');
    }
  }
  if (estimated.stepped > 0) {
    warn('This message is about ' + Math.round(estimated.stepped / 1000) + 'k tokens, close to or above the ' +
      Math.round(tuning.longThreshold / 1000) + 'k point where the price roughly doubles; the estimate assumes the higher price.');
  }
  if (estimated.basis === 'site' || estimated.basis === 'default') {
    once('model:' + model, 'Not enough cost history for ' + model + ' yet; this estimate is rough.');
  }
  if (!pre.newChat && pre.contextTokens === null) {
    warn("The size of this chat isn't known; the estimate ignores its earlier messages.");
  }
}

export async function measure(data: SiteData, before: Quota, result: BaseResult, signal: AbortSignal,
  warn: (message: string) => void = () => {}) {
  for (let i = 0; i < 3; i++) {
    await delay(3000, undefined, { signal });
    const after = await data.quota(true);
    result.quota.after = after;
    const d = after.daily.usedPercent - before.daily.usedPercent;
    const w = after.weekly.usedPercent - before.weekly.usedPercent;
    const c = after.combined.usedPercent - before.combined.usedPercent;
    if (d < 0 || w < 0 || c < 0 ||
        (['daily', 'weekly', 'combined'] as const).some(name => before[name].resetAt !== after[name].resetAt)) {
      warn("The quota moved in a way this request doesn't explain (a refill, or another request running), so its share wasn't measured.");
      return;
    }
    if (d === 0 && w === 0) continue;
    result.cost = { dailyPct: sixPlaces(d), weeklyPct: sixPlaces(w), combinedPct: sixPlaces(c),
      split: w === 0 ? 'daily' : d === 0 ? 'weekly' : 'both' };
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
  let checked: Preflight | undefined;
  let imageStatus: ImageStatus = 'no';
  let attachedImage = false;
  let continued = false;
  let requestError: KaiError | undefined;
  let sendError: KaiError | undefined;
  const requestFailure = (error: unknown) => failure(lockLost.signal.aborted ? lockLost.signal.reason : error, runSignal);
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
    output = new Output({ ...shared, theme: config.display.theme, longWords: config.display.longWords,
      render: render ? { reasoning: !!options.reasoning } : undefined }, redact, () => auth?.http.redactionNeedsLines() ?? false);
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
    let contextEpoch: typeof auth.store.loadedEpoch;
    let context = unknownContext;
    let savedImage = false;
    const thread = options.thread;
    if (thread !== undefined) {
      await auth.load();
      parseChatRef(thread, text => http.redact(text));
      await auth.ensure();
      result.threadId = (await refs.resolveChat(thread, signal)).id;
      continued = true;
      verifiedEpoch = auth.store.loadedEpoch;
      try {
        const saved = await threads.getMessages(result.threadId, signal);
        context = newestAssistant(saved);
        savedImage = historyHasImage(saved);
        contextEpoch = auth.store.loadedEpoch;
      } catch (error) {
        signal.throwIfAborted();
        const problem = failure(error);
        if (problem.code === 'INTERRUPTED' || problem.code.startsWith('AUTH_')) throw error;
      }
    }

    const size = attachmentSize(prompt, attachments);
    const holdLock = async () => {
      if (!shared.lock) return;
      release = await takeLock(storage.lock, shared.lockWait, signal, error => lockLost.abort(error));
      // Reload under the lock in case another command changed the session, keeping this
      // command's password budget and known secrets in the same Auth and Http instances.
      if (result.threadId !== null || attachments.length) await auth!.reload();
    };
    const data = new SiteData(discovery);
    const seenStatuses = new Set<keyof Quota>();
    let checkedEpoch: typeof auth.store.loadedEpoch;
    const check = async (deciding: boolean, fresh = false) => {
      const [quota, estimates, economy, history] = await allSettledOrThrow([
        data.quota(fresh), data.estimates(), data.economy(), readHistory(storage.history),
      ] as const);
      if (result.threadId !== null && verifiedEpoch !== auth!.store.loadedEpoch) {
        await refs.verifyThread(result.threadId);
        verifiedEpoch = auth!.store.loadedEpoch;
      }
      result.quota.before = quota;
      const currentContext = contextEpoch === auth!.store.loadedEpoch;
      checked = preflight({
        quota, estimates, economy, history, model: selected.model, command: 'ask',
        pre: { v: 1, ...size, ...preSendContext(!continued, selected.model, currentContext ? context : unknownContext), autoFiles: null },
        maxCost: selected.maxCost, weeklyCap: selected.weeklyCap, allowSwap: !!options.allowSwap,
        seenStatuses,
        warn: message => { if (!result.warnings.includes(redact(message))) warn(message); },
      });
      swapped ||= checked.swapped;
      if (deciding || (!shared.force && checked.guard.fired.length)) result.estimate = resultEstimate(checked);
      if (deciding) {
        checkedEpoch = auth!.store.loadedEpoch;
        imageStatus = currentContext && savedImage ? 'yes' : 'no';
        preflightWarnings(checked, warn, { goingAhead: !!shared.force || checked.guard.fired.length === 0 });
      }
      enforceBudget(checked, !!shared.force);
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
    if (attachments.length) {
      if (result.threadId === null) await auth.ensure(signal);
      beforeUpload = await check(!shared.lock);
      files = await upload(attachments);
      uploadEpoch = auth.store.loadedEpoch;
    }
    await holdLock();
    if (shared.lock || (result.threadId === null && !attachments.length)) await auth.ensure();
    if (files && uploadEpoch !== auth.store.loadedEpoch) {
      throw new KaiError('AUTH_REQUIRED', 'The sign-in changed after upload. Run the request again.');
    }
    const quota = beforeUpload && !shared.lock ? beforeUpload : await check(true, !!files);
    const settleQuota = async () => {
      let measurementError: unknown;
      try {
        if (auth!.store.loadedEpoch === checkedEpoch) await measure(data, quota, result, signal, warn);
      } catch (error) {
        measurementError = error;
      }
      if (auth!.store.loadedEpoch !== checkedEpoch || lockLost.signal.aborted) {
        result.cost = null;
        warn("The cost couldn't be measured: the sign-in changed or the lock was lost.");
      }
      if (measurementError && signal.aborted) throw measurementError;
      if (measurementError && auth!.store.loadedEpoch === checkedEpoch) {
        warn('Could not measure the settled quota: ' + failure(measurementError).message);
      }
    };

    signal.throwIfAborted();
    const sendEpoch = auth.store.loadedEpoch;
    // The deciding quota read can recover the session after the files were uploaded.
    if (sendEpoch !== checkedEpoch || (files && uploadEpoch !== sendEpoch)) {
      throw new KaiError('AUTH_REQUIRED', files ? 'The sign-in changed after upload. Run the request again.'
        : 'The sign-in changed while this request was being prepared. Run the request again.');
    }
    chars = prompt.length;
    attachedImage = files?.some(file => file.mimeType.startsWith('image/')) ?? false;
    const startedAt = Date.now();
    const readCharge = async (thread: string | null, fallback: boolean) => {
      const ids = [stream.messageId, stream.proposedId];
      if (thread) {
        try {
          ({ messages } = await readUsageSnapshot(readSignal => threads.getMessages(thread, readSignal),
            snapshot => hasSavedCharge(snapshot, ids), signal));
        } catch (error) {
          // On a failed send, settleQuota reports the lock loss once for both accounting reads.
          if (!sendError || !lockLost.signal.aborted) warn('Could not read the exact cost: ' + failure(error).message);
        }
      }
      const usage = exactUsage(messages, ids, startedAt, { fallback });
      if (usage?.modelId) usage.modelId = redact(usage.modelId);
      result.usage = usage;
    };
    sent = true;
    try {
      await sendChat(http, stream, {
        model: selected.model, effort: selected.effort, prompt, thread: result.threadId ?? undefined,
        web: selected.web, files, signal,
      }, options.timeout);
    } catch (error) {
      // Capture the send result before accounting can lose the lock.
      sendError = requestFailure(error);
    } finally {
      output.endAnswer();
    }
    if (sendError) {
      if (stream.accepted) {
        // A continued chat ID alone does not prove acceptance. Once accepted, only
        // this send's IDs can tie a saved charge to the failed answer.
        await readCharge(stream.threadId ?? result.threadId, false);
        await settleQuota().catch(() => {}); // Keep the send error when accounting is interrupted.
      }
      throw sendError;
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
    await readCharge(result.threadId, true);
    await settleQuota();
    if (result.truncated) requestError = new KaiError('TRUNCATED', 'The response was truncated.');
  } catch (error) {
    copyStream();
    requestError = sendError ? failure(sendError, runSignal) : requestFailure(error);
    addImageHint(requestError, attachedImage, continued || stream.threadId !== null, imageStatus);
  } finally {
    if (runSignal.aborted) requestError = failure(undefined, runSignal);
    result.durationSec = round((performance.now() - start) / 1000);
    try {
      if (sent && checked && result.model && result.effort) {
        await appendHistory(storage.history, {
          ts: new Date().toISOString(), cmd: 'ask', model: redact(result.model), effort: result.effort,
          modelUsed: result.modelUsed, threadId: result.threadId, promptChars: chars, ...historyEstimate(checked),
          cost: result.cost, usage: result.usage, durationSec: result.durationSec,
          finishReason: result.finishReason, swapped, ok: !requestError,
          sends: 1, turns: [{ ...historyTurn(messages, [stream.messageId, stream.proposedId], redact), chars: checked.pre.textChars }],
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
