import { basename, extname, join, relative, resolve } from 'node:path';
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
import { paths, writeAtomic } from '../paths.js';
import { looksSecret, prepareAttachment, readAttachment, reviewRequestedAttachment, uniqueAttachments, uploadAttachments,
  type Attachment } from '../util/attachments.js';
import { ChatReferences, parseChatRef } from '../util/chatref.js';
import { fileBlock, inlineFiles, inputGuard, portablePath, readStdin } from '../util/files.js';
import { appendHistory, estimateCost, exactUsage, historyTurn, readHistory, round, totalUsage, type Turn, type Usage } from '../util/history.js';
import { takeLock } from '../util/lock.js';
import { readReviewEntry, readReviewThreadTokens, reviewKey, reviewSidecar, saveReviewEntry } from '../util/review-state.js';
import { assembleReview, bigReviewTokens, bigReviewWarning, guardReviewSize, inlineReview, outside, parseReview, renderReview,
  reviewParts, ReviewSizeError, workspaceReview, type RequestedFile, type ReviewInput } from '../util/review.js';

export type SharedOptions = OutputOptions & {
  maxInput: number; lockWait: number; lock: boolean; force?: boolean;
};
export type AskOptions = {
  model?: string; effort?: string; profile?: string; maxCost?: number; timeout: number; allowSwap?: boolean;
  thread?: string; web?: boolean; file?: string[]; pull?: string; inline?: boolean;
};
export type ReviewOptions = AskOptions & ReviewInput & {
  out?: string; maxFindings?: number; maxTokens?: number; noAutoFiles?: boolean;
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

function reviewAttachments(
  review: Awaited<ReturnType<typeof assembleReview>>, warn: (message: string) => void,
) {
  const required = (name: string, bytes: Buffer) => {
    if (bytes.byteLength > maxUploadBytes) {
      throw new KaiError('USAGE', name + ' is ' + (bytes.byteLength / (1024 * 1024)).toFixed(1) +
        " MB; the site's limit is 5 MB per file. Try --inline.");
    }
    return prepareAttachment(name, bytes, review.fileRoot);
  };
  const files = [
    required('brief.md', review.brief.bytes),
    ...(review.guide ? [required('review-guide.md', review.guide.bytes)] : []),
    required('changes.diff.txt', Buffer.from(review.diff, 'utf8')),
    ...(review.previous ? [required(review.previous.name, review.previous.bytes)] : []),
  ];
  const fixedCount = files.length;
  const reserved = new Map([
    ['brief.md', review.brief.source], ['changes.diff.txt', review.diffSource],
    ...(review.guide ? [['review-guide.md', review.guide.source] as const] : []),
    ...(review.previous ? [[review.previous.name, review.previous.source] as const] : []),
  ]);
  const fullNames: string[] = [];
  const repoPaths: string[] = [];
  for (const { label, source, repoPath, bytes } of review.files) {
    if (bytes.byteLength > maxUploadBytes) {
      warn('Skipped ' + label + ' (' + (bytes.byteLength / (1024 * 1024)).toFixed(1) + " MB); the site's limit is 5 MB per file.");
      continue;
    }
    const file = prepareAttachment(label, bytes, review.fileRoot);
    if (reserved.has(file.name)) {
      if (source && source === reserved.get(file.name)) continue;
      file.name = 'files/' + file.name;
    }
    files.push(file);
    fullNames.push(file.name);
    if (repoPath) repoPaths.push(repoPath);
  }
  return { files, fixedCount, fullNames, repoPaths };
}

async function saveReview(
  options: ReviewOptions, result: RequestResult, chars: number, scope: string, markdown: string, redact: (text: string) => string,
) {
  if (!options.out) return;
  const path = resolve(options.out);
  const extension = extname(path);
  const jsonOnly = extension.toLowerCase() === '.json';
  if (jsonOnly) {
    await writeAtomic(path, reviewSidecar(result, redact));
    result.out = options.out;
    return;
  }
  const cost = result.cost ? result.cost.dailyPct + '% day / ' + result.cost.combinedPct + '% week' : 'n/a';
  const requested = result.review?.requestedFiles.map(({ path, sent, reason }) => path + ' (' + (sent ? 'sent' : reason) + ')');
  const fields = {
    Date: new Date().toISOString(), Model: result.model, 'Model used': result.modelUsed, Effort: result.effort,
    ...(scope.startsWith('--base ') ? { Base: result.base } : {}),
    Files: result.files?.length, 'Prompt size': chars, Cost: cost,
    Round: result.review?.round, Guide: options.guide ?? 'none', Scope: scope,
    'Requested files': requested?.join(', ') || 'none',
    Thread: result.threadId, Verdict: result.verdict, Truncated: result.truncated,
  };
  const header = Object.entries(fields).map(([name, value]) =>
    '- ' + name + ': ' + redact(String(value ?? 'n/a')).replace(/[\r\n]/g, ' ')).join('\n');
  const warningSection = result.warnings.length ? '## Warnings\n\n' +
    result.warnings.map(message => '- ' + message.replace(/[\r\n]/g, ' ')).join('\n') + '\n\n' : '';
  await writeAtomic(path, '# kai review\n\n' + warningSection + header + '\n\n' + markdown + (markdown.endsWith('\n') ? '' : '\n'));
  await writeAtomic(path.slice(0, path.length - extension.length) + '.json', reviewSidecar(result, redact));
  result.out = options.out;
}

function latestAssistantContext(messages: Message[]) {
  let latest: Message | undefined;
  for (const message of messages) {
    if (message.role === 'assistant' && (!latest || message.createdAt >= latest.createdAt)) latest = message;
  }
  const { promptTokens, completionTokens } = latest?.metadata ?? {};
  const tokens = (value: number | null | undefined) => value != null && value >= 0 && Number.isSafeInteger(value) ? value : 0;
  return tokens(promptTokens) + tokens(completionTokens);
}

export async function runRequest(
  shared: SharedOptions, options: AskOptions, words: string[], runSignal: AbortSignal, review?: ReviewOptions,
) {
  let auth: Auth | undefined;
  const redact = (text: string) => auth?.http.redact(text) ?? text;
  const output = new Output(shared, redact);
  const result = emptyResult(!!review);
  if (review) result.base = review.base;
  const start = performance.now();
  const duration = () => round((performance.now() - start) / 1000);
  const storage = paths();
  const cwd = process.cwd();
  const lockLost = new AbortController();
  const signal = AbortSignal.any([runSignal, lockLost.signal]);
  let release: (() => Promise<void>) | undefined;
  let releaseReview: (() => Promise<void>) | undefined;
  const sentMessages: { ids: [string | null, string | null]; match?: Turn }[] = [];
  let swapped = false;
  let chars = 0;
  let raw: number | null = null;
  let estimatedTokens = 0;
  let stateKey: string | undefined;
  let lastPromptTokens: number | null = null;
  let assembled: Awaited<ReturnType<typeof assembleReview>> | undefined;
  let stagedThreadId: string | null = null;
  const differentStagedChat = new KaiError('SITE_CHANGED', 'The site returned a different chat ID.');
  const isDifferentStagedThread = (id: string | null) => stagedThreadId !== null && id !== null && id !== stagedThreadId;
  type ReviewAnswer = { stream: ChatStream; parsed: ReturnType<typeof parseReview> };
  let answer: ReviewAnswer | undefined;
  let lastValidAnswer: ReviewAnswer | undefined;
  let lastCompleteAnswer: ReviewAnswer | undefined;
  let guardRefused = false;
  let firstTurnCompleted = false;
  let report = '';
  let settleReviewQuota: (() => Promise<void>) | undefined;
  const requestedFiles: RequestedFile[] = [];
  let requestError: KaiError | undefined;
  const reviewProgress = review && !shared.quiet && !shared.json && !shared.streamJson
    ? new ChatRenderer(process, redact) : undefined;
  const warn = (message: string, prefix = true) => {
    message = redact(message);
    result.warnings.push(message);
    reviewProgress?.stopSpinner();
    if (prefix) output.event({ type: 'warning', message });
    else output.note(message);
  };
  const newStream = () => new ChatStream(event => {
    if (event.type === 'thread' && isDifferentStagedThread(event.threadId)) throw differentStagedChat;
    if (review && event.type === 'text') return;
    if (event.type === 'tool') reviewProgress?.stopSpinner();
    output.event(event);
  }, redact);
  let stream = newStream();
  const copyStream = (from = stream) => {
    result.text = redact(from.text);
    result.threadId = from.threadId === null ? result.threadId : redact(from.threadId);
    result.modelUsed = from.modelUsed === null ? null : redact(from.modelUsed);
    swapped ||= !!result.model && !!result.modelUsed && appearsSwapped(result.model, result.modelUsed);
    result.finishReason = from.finishReason === null ? null : redact(from.finishReason);
    result.toolCalls = from.toolCalls;
    result.truncated = from.finishReason === 'length';
  };
  const recordAnswer = () => {
    const parsed = parseReview(stream.text, review?.maxFindings, result.review!.round);
    if (!parsed.requestOnly) {
      answer = { stream, parsed };
      if (parsed.jsonVerdict) {
        lastValidAnswer = answer;
        if (stream.finishReason !== 'length') lastCompleteAnswer = answer;
      }
    }
    for (const message of parsed.warnings) warn(message);
    return parsed;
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
    auth = new Auth(storage, config, keychain, signal, warn);
    const http = auth.http;

    let prompt = '';
    let attachments: Attachment[] = [];
    let breakdown: ReturnType<typeof reviewParts> = [];
    let fullNames: string[] = [];
    let fixedFileCount = 0;
    const attached = new Set<string>();
    const workspaceNames = new Set<string>();
    if (review) {
      assembled = await assembleReview(review, cwd, signal, warn, isTerminal());
      if (assembled.previous && assembled.previous.bytes.byteLength > maxUploadBytes) {
        throw new KaiError('USAGE', 'The previous review exceeds the 5 MB per-file limit.');
      }
      if (assembled.root && assembled.brief.source) stateKey = reviewKey(assembled.fileRoot, assembled.brief.source);
      const materials = [...assembled.brief.sources, assembled.guide?.source, assembled.diffSource, assembled.previous?.source];
      for (const source of materials) {
        if (source && !outside(assembled.fileRoot, source)) {
          attached.add(portablePath(relative(assembled.fileRoot, source)));
        }
      }
      if (review.inline) {
        result.files = assembled.files.map(file => file.label);
        for (const { repoPath } of assembled.files) if (repoPath) attached.add(repoPath);
        breakdown = reviewParts(assembled);
      } else {
        const workspace = reviewAttachments(assembled, warn);
        attachments = workspace.files;
        fixedFileCount = workspace.fixedCount;
        fullNames = workspace.fullNames;
        result.files = attachments.map(file => file.name);
        for (const name of result.files) workspaceNames.add(name);
        for (const path of workspace.repoPaths) attached.add(path);
        breakdown = reviewParts(assembled, workspace);
      }
    } else {
      prompt = await promptFromArgs(words, signal);
      if (!prompt.trim()) throw new KaiError('USAGE', 'A prompt is required.');
      if (options.inline) prompt = await inlineFiles(prompt, options.file ?? [], cwd);
    }
    if (!review) inputGuard(prompt, shared.maxInput, false);

    const discovery = new Discovery(storage.endpoints, http, warn);
    const threads = new Threads(discovery);
    const refs = new ChatReferences(threads, storage.listCache, text => http.redact(text));
    if (!review && !options.inline) {
      for (const path of options.file ?? []) {
        const absolute = resolve(cwd, path);
        const file = await readAttachment(cwd, absolute, signal);
        if (!looksSecret(absolute) || await confirmSecret(basename(absolute), signal, redact)) attachments.push(file);
      }
    }
    uniqueAttachments(attachments);
    if (!review && !options.inline) {
      if (attachments.length > maxFilesPerMessage) {
        throw new KaiError('USAGE', 'The site accepts at most ' + maxFilesPerMessage + ' files per message; this request has ' +
          attachments.length + '.');
      }
      if (attachments.length) prompt += '\nAttached files (their contents are in this message): ' +
        attachments.map(file => file.name).join(', ');
      inputGuard(prompt, shared.maxInput, false);
    }
    const stagedCount = review && !review.inline ? Math.max(0, attachments.length - maxFilesPerMessage) : 0;
    let verifiedEpoch: typeof auth.store.loadedEpoch;
    const thread = review ? review.thread : options.thread;
    if (stateKey && shared.lock) {
      // Serialize review session selection through publication without holding the account lock during initial uploads.
      releaseReview = await takeLock(join(storage.data, 'reviews', stateKey + '.json'), shared.lockWait, signal,
        error => lockLost.abort(error), undefined, { createFile: false });
    }
    const entry = stateKey && review && (!review.fresh && !review.previous || thread !== undefined)
      ? await readReviewEntry(storage.data, stateKey) : undefined;
    let autoContinued = false;
    if (thread !== undefined) {
      await auth.load();
      parseChatRef(thread, text => http.redact(text));
      await auth.ensure();
      result.threadId = (await refs.resolveChat(thread, signal)).id;
      verifiedEpoch = auth.store.loadedEpoch;
    } else if (entry && redact(entry.threadId) === entry.threadId) {
      await auth.ensure();
      if (await threads.getThread(entry.threadId, signal)) {
        result.threadId = entry.threadId;
        verifiedEpoch = auth.store.loadedEpoch;
        autoContinued = true;
      }
    }
    let contextTokens = 0;
    let initialEstimate = 0;
    if (review && assembled) {
      const sameThread = entry && entry.threadId === result.threadId;
      const roundNumber = sameThread ? entry.round + 1 : result.threadId || review.previous !== undefined ? 2 : 1;
      result.review!.round = roundNumber;
      lastPromptTokens = sameThread ? entry.promptTokens : null;
      contextTokens = lastPromptTokens ?? 0;
      if (thread !== undefined && result.threadId !== null) {
        lastPromptTokens = await readReviewThreadTokens(storage.data, result.threadId);
        contextTokens = lastPromptTokens ?? latestAssistantContext(await threads.getMessages(result.threadId, signal));
      } else if (autoContinued && result.threadId !== null && lastPromptTokens === null) {
        contextTokens = latestAssistantContext(await threads.getMessages(result.threadId, signal));
      }
      const materialChars = breakdown.reduce((total, [, size]) => total + size, 0);
      initialEstimate = guardReviewSize(materialChars, undefined, contextTokens);
      const big = initialEstimate >= bigReviewTokens;
      if (big) warn(bigReviewWarning(initialEstimate, breakdown, contextTokens));
      if (review.maxTokens !== undefined && initialEstimate > review.maxTokens) {
        guardReviewSize(materialChars, review.maxTokens, contextTokens, breakdown);
      }
      const maxFindings = review.maxFindings ?? 10;
      prompt = review.inline ? inlineReview(assembled, maxFindings, roundNumber, big) :
        workspaceReview(fullNames, assembled.scopeLine, maxFindings, roundNumber, !!assembled.guide, assembled.previous?.name, stagedCount,
          assembled.inDiff, big);
      inputGuard(prompt, shared.maxInput, true);
      if (autoContinued) warn('review round ' + roundNumber + ', continuing chat ' + result.threadId +
        ' (use --fresh for a new review)');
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
    let estimatedDaily = 0;
    let estimatedCombined = 0;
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
      result.estimate = { dailyPct: estimatedDaily + estimated.dailyPct, combinedPct: estimatedCombined + estimated.combinedPct };
      return quota;
    };
    const upload = async (batch: Attachment[]) => {
      const progress = !shared.quiet && !shared.json && !shared.streamJson ? new ChatRenderer(process, redact) : undefined;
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
    const send = async (
      text: string, files: Awaited<ReturnType<typeof upload>> | undefined, stageLabel?: string, beforeSend?: () => void,
    ) => {
      signal.throwIfAborted();
      beforeSend?.();
      chars += text.length;
      if (checked) {
        raw = (raw ?? 0) + checked.raw;
        estimatedTokens += checked.tokens;
        estimatedDaily += checked.dailyPct;
        estimatedCombined += checked.combinedPct;
        // A staged review has one initial estimate covering all its material sends and the review request.
        checked = undefined;
      }
      const startedAt = Date.now();
      const turnStream = newStream();
      // Only a review answer can be recovered as a partial report after a disconnect.
      if (!stageLabel) stream = turnStream;
      reviewProgress?.startSpinner(stageLabel ?? 'reviewing', true);
      let proposedId: string;
      try {
        proposedId = await sendChat(http, turnStream, {
          model: selected.model, effort: stageLabel ? 'low' : selected.effort, prompt: text, requireAccepted: !!review,
          thread: result.threadId ?? undefined, web: !review && selected.web, files, signal, beforeSend,
        }, options.timeout);
      } finally {
        // sendChat may set either ID before throwing. Keep one record for the whole send, including HTTP retries.
        sentMessages.push({ ids: [turnStream.messageId, turnStream.proposedId] });
        reviewProgress?.stopSpinner();
      }
      if (stageLabel) {
        const threadId = turnStream.threadId === null ? result.threadId : redact(turnStream.threadId);
        if (!threadId) throw new KaiError('SITE_CHANGED', 'The site did not return a chat ID.');
        if (result.threadId && result.threadId !== threadId) {
          throw new KaiError('SITE_CHANGED', 'The site returned a different chat ID.');
        }
        result.threadId = threadId;
        // Keep the exact ID for comparisons even though results redact it for output.
        stagedThreadId ??= turnStream.threadId ?? threadId;
      } else {
        copyStream();
        if (result.truncated) warn('The response was truncated (finish reason: length).');
      }
      const modelUsed = stageLabel && turnStream.modelUsed ? redact(turnStream.modelUsed) : result.modelUsed;
      if (modelUsed && appearsSwapped(selected.model, modelUsed)) {
        swapped = true;
        warn('The site used ' + modelUsed + ' for a request to ' + selected.model + '.');
      }
      return { proposedId, startedAt, messageId: turnStream.messageId };
    };
    const readUsageMessages = async () => {
      if (!result.threadId) return [];
      try {
        const messages = await threads.getMessages(result.threadId, signal);
        // Sends and reads are serial. Only an answer found in this read can replace an earlier match.
        for (const sent of sentMessages) {
          const turn = historyTurn(messages, sent.ids, text => text);
          if (turn.matched) sent.match = turn;
        }
        return messages;
      } catch (error) {
        warn('Could not read the exact cost: ' + failure(error).message);
        return [];
      }
    };
    const usageFrom = (
      messages: Message[], { proposedId, startedAt, messageId }: Awaited<ReturnType<typeof send>>, fallback: boolean,
    ) => {
      const usage = exactUsage(messages, [messageId, proposedId], startedAt, { fallback });
      if (usage?.modelId) usage.modelId = redact(usage.modelId);
      return usage;
    };

    let files;
    let beforeUpload: Quota | undefined;
    let uploadEpoch: typeof auth.store.loadedEpoch;
    const reviewEpochError = new KaiError('AUTH_REQUIRED', 'The sign-in changed during the review. Run the request again.');
    const checkUploadEpoch = stagedCount ? () => {
      if (uploadEpoch !== http.session.loadedEpoch) throw reviewEpochError;
    } : undefined;
    // The initial uploads are fixed material followed by full files. Only the earliest full files move to staging.
    const stagedFilesEnd = fixedFileCount + stagedCount;
    const stagedChars = attachments.slice(fixedFileCount, stagedFilesEnd).reduce((total, file) => total + file.chars, 0);
    const costChars = prompt.length + attachmentChars + contextTokens * 4 + Math.ceil(0.15 * stagedChars);
    if (attachments.length) {
      if (result.threadId === null) await auth.ensure(signal);
      beforeUpload = await check(costChars);
      files = await upload(attachments);
      uploadEpoch = auth.store.loadedEpoch;
    }
    await holdLock();
    if (shared.lock || (result.threadId === null && !attachments.length)) await auth.ensure();
    if (files && uploadEpoch !== auth.store.loadedEpoch) {
      throw checkUploadEpoch ? reviewEpochError : new KaiError('AUTH_REQUIRED', 'The sign-in changed after upload. Run the request again.');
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
    const usages: (Usage | null)[] = [];
    const stagingTurns: Awaited<ReturnType<typeof send>>[] = [];
    if (files && stagedCount) {
      const stagingMessageCount = Math.ceil(stagedCount / maxFilesPerMessage);
      const messageCount = stagingMessageCount + 1;
      warn('the site accepts ' + maxFilesPerMessage + ' files per message; sending the review material in ' + messageCount + ' messages');
      for (let i = 0; i < stagingMessageCount; i++) {
        const start = i * maxFilesPerMessage;
        const end = Math.min(start + maxFilesPerMessage, stagedCount);
        const names = fullNames.slice(start, end);
        const part = i + 1;
        const text = 'Review material, part ' + part + ' of ' + messageCount + ': full copies of ' + names.length +
          ' files (' + names.join(', ') + '). They are attached to this message, so their contents are already in your context. ' +
          'The review request follows in a later message. Do not review yet. Reply with just: OK';
        try {
          const turn = await send(text, files.slice(fixedFileCount + start, fixedFileCount + end),
            'sending review material ' + part + '/' + stagingMessageCount, checkUploadEpoch);
          settleReviewQuota = settleQuota;
          stagingTurns.push(turn);
          usages.push(usageFrom(await readUsageMessages(), turn, false));
          result.usage = totalUsage(usages);
        } catch (error) {
          if (error === reviewEpochError || error === differentStagedChat) throw error;
          const original = failure(error);
          throw new KaiError(original.code, 'Sending review material part ' + part + ' of ' + messageCount +
            ' failed: ' + original.message);
        }
      }
      files = [...files.slice(0, fixedFileCount), ...files.slice(stagedFilesEnd)];
    }
    const first = await send(prompt, files, undefined, checkUploadEpoch);
    const reviewEpoch = http.session.loadedEpoch;
    firstTurnCompleted = true;
    if (review) settleReviewQuota = settleQuota;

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
    // In a staged review, a timestamp fallback could mistake a staging answer for the review answer.
    const messages = await readUsageMessages();
    const firstUsage = usageFrom(messages, first, stagedCount === 0);
    // The final history snapshot can contain staging replies that were missing on their first lookup.
    for (const [index, turn] of stagingTurns.entries()) usages[index] ??= usageFrom(messages, turn, false);
    usages.push(firstUsage);
    result.usage = totalUsage(usages);
    if (review && assembled) {
      lastPromptTokens = firstUsage?.promptTokens ?? lastPromptTokens;
      let priorEstimate = firstUsage?.promptTokens ?? initialEstimate;
      let reply: ReturnType<typeof recordAnswer> | undefined = recordAnswer();
      const { root, fileRoot, target } = assembled;
      const inDiff = new Set(assembled.inDiff);
      const maxRequestedBytes = 160 * 1024;
      let sentFiles = 0;
      let sentBytes = 0;
      const addRequest = (path: string, reason: string) => {
        const request: RequestedFile = { path: redact(path), sent: false, reason };
        requestedFiles.push(request);
        return request;
      };
      const sendExtra = async (
        batch: { file: Attachment; request: RequestedFile }[], skipped: RequestedFile[], extra?: number,
      ) => {
        const displayPath = (path: string) => path.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
        const names = batch.map(({ file }) => displayPath(redact(review.inline ? file.path : file.name)));
        let followUp = 'Here are the files you asked for: ' + (names.join(', ') || 'none') + '.' +
          (skipped.length ? ' Not sent: ' + skipped.map(({ path, reason }) => displayPath(path) + ' (' + reason + ')').join(', ') : '');
        if (review.inline && batch.length) {
          for (const { file } of batch) followUp += '\n\n' + fileBlock(file.path, Buffer.from(file.bytes).toString('utf8'));
          followUp += '\n\n';
        } else followUp += ' ';
        followUp += 'Now give the complete review as the json block.';
        if (extra === undefined || extra === 2) followUp += ' Do not request more files.';
        const batchChars = batch.reduce((total, { file }) => total + file.chars, 0);
        const originalQuota = result.quota.before;
        const checkEpoch = () => {
          signal.throwIfAborted();
          if (reviewEpoch !== http.session.loadedEpoch) throw reviewEpochError;
        };
        let estimated: number;
        try {
          checkEpoch();
          estimated = guardReviewSize(batchChars, review.maxTokens, priorEstimate,
            [[batch.length + (batch.length === 1 ? ' requested file' : ' requested files'), batchChars]]);
          await check(priorEstimate * 4 + (review.inline ? 0 : batchChars) + followUp.length, true);
          checkEpoch();
        } catch (error) {
          // A guard refusal is recoverable only while the run still owns the same session and lock.
          checkEpoch();
          if (!(error instanceof ReviewSizeError || error instanceof PreflightBudgetError)) throw error;
          const reason = error instanceof ReviewSizeError ? '--max-tokens limit' : 'budget guard';
          for (const { request } of batch) request.reason = reason;
          guardRefused = true;
          answer = lastCompleteAnswer;
          if (!answer) {
            const cost = usages.every(usage => usage?.usdMicros != null) && result.usage?.usd != null
              ? String(result.usage.usd) + ' USD' : 'unknown';
            throw new KaiError(error.code, error.message + ' The review was already sent; cost so far ' + cost + '.');
          }
          copyStream(answer.stream);
          const count = batch.length;
          warn(count ? 'The reviewer asked for ' + count + (count === 1 ? ' file' : ' files') +
            '; not sent (' + reason + '). Add them with --include.' :
            (extra === undefined ? 'The final report request' : 'The follow-up review request') + ' was not sent (' + reason + ').');
          return;
        } finally {
          // Recheck the current budget before each message, but measure against the first baseline.
          result.quota.before = originalQuota;
        }
        if (extra !== undefined) {
          const count = batch.length + skipped.length;
          warn('the reviewer asked for ' + count + (count === 1 ? ' file; sending ' : ' files; sending ') +
            batch.length + ' (extra round ' + extra + ' of 2)');
        }
        let turn: Awaited<ReturnType<typeof send>>;
        try {
          const files = !review.inline && batch.length ? await upload(batch.map(({ file }) => file)) : undefined;
          turn = await send(followUp, files, undefined, checkEpoch);
        } catch (error) {
          for (const { request } of batch) request.reason = 'send failed';
          answer = lastValidAnswer;
          throw error;
        }
        // Posting the uploads alone does not establish that the thread received them.
        for (const { request } of batch) {
          request.sent = true;
          request.reason = null;
        }
        result.files!.push(...names);
        // An extra answer may not be in history yet. A timestamp fallback could count the preceding answer twice.
        const extraUsage = usageFrom(await readUsageMessages(), turn, false);
        usages.push(extraUsage);
        result.usage = totalUsage(usages);
        lastPromptTokens = extraUsage?.promptTokens ?? lastPromptTokens;
        priorEstimate = extraUsage?.promptTokens ?? estimated;
        return recordAnswer();
      };

      for (let extra = 1; extra <= 2 && reply?.needFiles.length && !review.noAutoFiles && result.threadId; extra++) {
        const batch: { file: Attachment; request: RequestedFile }[] = [];
        const skipped: RequestedFile[] = [];
        let batchBytes = 0;
        for (const path of reply.needFiles) {
          signal.throwIfAborted();
          const request = addRequest(path, 'not sent');
          const choice = redact(path) !== path ? { reason: 'looks like a secret' }
            : root ? await reviewRequestedAttachment(fileRoot, target, path, attached, signal, inDiff) : { reason: 'not tracked' };
          if ('file' in choice) {
            const { file } = choice;
            const limit = sentBytes + batchBytes + file.bytes.byteLength > maxRequestedBytes ? 'run limit reached; add it with --include'
              : batch.length >= maxFilesPerMessage ? 'message limit reached (' + maxFilesPerMessage + ' files per message)'
              : sentFiles + batch.length >= 20 ? 'file limit reached' : undefined;
            if (limit) {
              request.reason = limit;
              skipped.push(request);
              continue;
            }
            if (!review.inline) {
              // A workspace name can collide after .txt suffixing or with reserved review material.
              while (workspaceNames.has(file.name)) file.name = 'files/' + file.name;
              workspaceNames.add(file.name);
            }
            batch.push({ file, request });
            batchBytes += file.bytes.byteLength;
            attached.add(file.path);
          } else {
            request.reason = choice.reason;
            skipped.push(request);
          }
        }
        reply = await sendExtra(batch, skipped, extra);
        if (!reply) break;
        sentFiles += batch.length;
        sentBytes += batchBytes;
      }
      if (reply?.needFiles.length) {
        const reason = review.noAutoFiles ? 'automatic file requests disabled' :
          result.threadId ? 'extra round limit reached' : 'no review thread';
        const skipped = reply.needFiles.map(path => addRequest(path, reason));
        if (reply.requestOnly && result.threadId) {
          // The file rounds are over. Ask once for the report with the material already in the thread.
          reply = await sendExtra([], skipped);
          for (const path of reply?.needFiles ?? []) addRequest(path, reason);
        }
        if (reply && !review.noAutoFiles && result.threadId) {
          warn('The reviewer still wanted: ' + skipped.map(({ path }) => path).join(', ') + '. Add them with --include.', false);
        }
      }
    }
    settleReviewQuota = undefined;
    await settleQuota();
    if (result.truncated) requestError = new KaiError('TRUNCATED', 'The response was truncated.');
  } catch (error) {
    if (!review) copyStream();
    if (review && !firstTurnCompleted && stream.accepted && !isDifferentStagedThread(stream.threadId)) {
      // A stream can disconnect after delivering a complete fenced review.
      const parsed = parseReview(stream.text, review.maxFindings, result.review!.round);
      if (parsed.jsonVerdict) {
        answer = lastValidAnswer = { stream, parsed };
        for (const message of parsed.warnings) warn(message);
      }
    }
    if (error instanceof PreflightBudgetError) {
      const { dailyPct, combinedPct } = error.estimated;
      result.estimate = { dailyPct, combinedPct };
    }
    if (!signal.aborted) await settleReviewQuota?.().catch(() => {});
    requestError = failure(lockLost.signal.aborted && !runSignal.aborted ? lockLost.signal.reason : error, runSignal);
  } finally {
    if (runSignal.aborted) requestError = failure(undefined, runSignal);
    result.durationSec = duration();
    try {
      if (review && assembled) {
        result.review!.requestedFiles = requestedFiles;
        if (answer) {
          const { parsed } = answer;
          copyStream(answer.stream);
          result.review = { ...parsed.review, requestedFiles };
          result.verdict = parsed.verdict;
          report = parsed.review.json === 'ok' ? redact(renderReview(parsed)) : result.text;
          if (result.verdict === 'UNKNOWN') warn('The review did not contain a parseable verdict.');
          try {
            await saveReview(review, result, chars, assembled.scope, report, redact);
          } catch {
            const error = new KaiError('USAGE', 'Could not write the review output file.');
            if (requestError) warn(error.message);
            else requestError = error;
          }
          if (!requestError && review.failOn !== 'never' &&
              (result.verdict === 'FAIL' || (review.failOn === 'issues' && result.verdict === 'PASS WITH ISSUES'))) {
            requestError = new KaiError('REVIEW_FAIL', 'Review verdict: ' + result.verdict + '.');
          }
        } else {
          result.text = '';
          result.toolCalls = [];
          if (!requestError && stream.accepted) warn('The review did not contain a parseable verdict.');
        }
      }
      if (sentMessages.length && result.model && result.effort) {
        // Publish the same complete verdict kept by a local guard refusal.
        const stateAnswer = guardRefused ? lastCompleteAnswer : lastValidAnswer;
        if (stateKey && result.threadId && stateAnswer) {
          try {
            const { parsed } = stateAnswer;
            const saved = { ...result, verdict: parsed.verdict, review: { ...parsed.review, requestedFiles } };
            await saveReviewEntry(storage.data, stateKey, {
              threadId: result.threadId, round: parsed.review.round, model: redact(result.model), promptTokens: lastPromptTokens,
            }, reviewSidecar(saved, redact));
          } catch {
            warn('Could not save the review session.');
          }
        }
        // Later requests can discover new secrets, so redact the retained IDs just before writing.
        const turns = sentMessages.map(({ match }) => match ? {
          ...match, messageId: match.messageId === null ? null : redact(match.messageId),
          modelId: match.modelId === null ? null : redact(match.modelId),
        } : historyTurn([], [], redact));
        await appendHistory(storage.history, {
          ts: new Date().toISOString(), cmd: review ? 'review' : 'ask', model: redact(result.model), effort: result.effort,
          modelUsed: result.modelUsed, threadId: result.threadId, promptChars: chars, estimatedCombinedPctRaw: raw,
          estimatedTokens: Math.round(estimatedTokens),
          estimatedCombinedPct: result.estimate.combinedPct, cost: result.cost, usage: result.usage, durationSec: result.durationSec,
          finishReason: result.finishReason, swapped, ok: !requestError,
          sends: turns.length, turns,
          ...(requestError ? { errorCode: requestError.code } : {}),
        });
      }
    } catch {
      warn('Could not append to request history.');
    } finally {
      try { await release?.(); } catch { warn('Could not release the request lock cleanly.'); }
      try { await releaseReview?.(); } catch { warn('Could not release the review lock cleanly.'); }
    }
  }

  if (runSignal.aborted) requestError = failure(undefined, runSignal);
  result.ok = !requestError;
  result.error = requestError
    ? { code: requestError.code, message: auth?.http.redact(requestError.message) ?? requestError.message }
    : null;
  if (report && !shared.json && !shared.streamJson) output.event({ type: 'text', delta: report });
  output.finish(result);
  return requestError?.exitCode ?? 0;
}
