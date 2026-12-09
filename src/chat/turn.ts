import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { appearsSwapped, sendChat } from '../api/chat.js';
import type { Economy, Estimates, Quota, SiteData } from '../api/data.js';
import type { Discovery } from '../api/discovery.js';
import { ChatStream } from '../api/sse.js';
import type { Message, Threads } from '../api/threads.js';
import type { Auth } from '../auth/session.js';
import { budgetEstimateText, budgetReason, enforceBudget, historyEstimate, preflight, preflightWarnings } from '../commands/request.js';
import type { Effort } from '../config.js';
import { allSettledOrThrow, failure, KaiError } from '../errors.js';
import type { Paths } from '../paths.js';
import { unquote } from '../render/markdown.js';
import { abortable } from '../util/abortable.js';
import type { ChatReferences } from '../util/chatref.js';
import { inputGuard } from '../util/files.js';
import { attachmentSize, uploadAttachments, type LocalAttachment } from '../util/attachments.js';
import { addImageHint, answerContext, historyHasImage, preSendContext, unknownContext,
  type AnswerContext, type ImageStatus } from '../util/conversation.js';
import { spend, type PotSizes } from '../util/estimate.js';
import { appendHistory, exactUsage, historyTurn, readHistory, round, type Usage } from '../util/history.js';
import { takeLock } from '../util/lock.js';
import { hasSavedCharge, readUsageSnapshot } from '../util/usage-reread.js';
import { savedLine, saveWorkspace, titleForPull, writtenFiles, writtenLine } from '../util/workspace.js';
import { resolveMessageAttachments } from './attachments.js';
import type { ChatInput } from './input.js';
import type { ChatRenderer } from './render.js';
import { chatEstimates } from './slash.js';

export type ChatState = AnswerContext & {
  model: string; effort: Effort; web: boolean; reasoning: boolean; maxCost: number | null;
  threadId: string | null; previousStopped: Set<string>; imageStatus: ImageStatus; confirmCost: boolean; budgetNotices: Set<string>;
  dailyRemaining: number; dailyAtStart: number; estimates: Estimates; economy: Economy | undefined;
  weeklyRemaining: number; weeklyAtStart: number; pots: PotSizes;
  count: number; usdMicros: number; unknownCost: number; reloadBeforeTurn: boolean;
  pendingUsage: { threadId: string; ids: string[] }[];
  title: string; base: string; staged: LocalAttachment[]; autopull: boolean;
  lastWritten: ReturnType<typeof writtenFiles> | null;
};

export type ChatServices = {
  auth: Auth; data: SiteData; discovery: Discovery; threads: Threads; refs: ChatReferences; storage: Paths; render: ChatRenderer;
};

type TurnDeps = ChatServices & {
  input: ChatInput; signal: AbortSignal; maxInput: number; lockWait: number; timeout: number;
  force: boolean; allowSwap: boolean;
};

export type TurnResult = { sent: false } | { sent: true; before: Quota; usage: Usage | null; stopped: boolean };

function applyPendingUsage(state: ChatState, threadId: string, messages: Message[]) {
  state.pendingUsage = state.pendingUsage.filter(entry => {
    if (entry.threadId !== threadId) return true;
    const usage = exactUsage(messages, entry.ids, 0, { fallback: false });
    if (usage?.usd == null) return true;
    state.usdMicros += usage.usdMicros ?? 0;
    state.unknownCost--;
    // Leave the remainders alone: the site billed this answer before the next quota read, so a fresh quota
    // (the next turn's preflight, or /cost) already includes it.
    return false;
  });
}

export async function resolvePendingUsage(state: ChatState, threads: Threads, signal: AbortSignal) {
  if (!state.pendingUsage.length || signal.aborted) return;
  const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const threadIds = new Set(state.pendingUsage.map(entry => entry.threadId));
  await Promise.all([...threadIds].map(async threadId => {
    try {
      const messages = await abortable(threads.getMessages(threadId, lookupSignal), lookupSignal);
      if (!lookupSignal.aborted) applyPendingUsage(state, threadId, messages);
    } catch { /* Keep the entries for another lookup. */ }
  }));
}

async function waitForPrevious(state: ChatState, deps: TurnDeps, signal: AbortSignal) {
  const id = state.threadId;
  if (id === null || !state.previousStopped.has(id)) return;
  const deadline = AbortSignal.timeout(60_000);
  const pollSignal = AbortSignal.any([signal, deadline]);
  async function poll(id: string) {
    let announced = false;
    while (true) {
      pollSignal.throwIfAborted();
      const thread = await deps.threads.getThread(id, pollSignal);
      // Shared discovery can finish after the poll has been cancelled or timed out.
      pollSignal.throwIfAborted();
      if (!thread?.isLive) {
        state.previousStopped.delete(id);
        return;
      }
      if (!announced) {
        deps.render.note('The site is still finishing the previous answer; waiting… (Ctrl-C to cancel)');
        announced = true;
      }
      await delay(2000, undefined, { signal: pollSignal });
    }
  }
  try {
    await abortable(poll(id), pollSignal);
  } catch (error) {
    if (deadline.aborted && !signal.aborted) {
      throw new KaiError('API_ERROR', 'The site is still finishing the previous answer. Try again in a moment.');
    }
    throw error;
  }
}

export async function runTurn(state: ChatState, text: string, deps: TurnDeps): Promise<TurnResult> {
  const { auth, data, threads, storage, render, input } = deps;
  inputGuard(text, deps.maxInput, false);
  const turn = new AbortController();
  const accounting = new AbortController();
  const lockLost = new AbortController();
  const signal = AbortSignal.any([deps.signal, turn.signal, lockLost.signal]);
  let sendComplete = false;
  const interrupt = () => {
    if (sendComplete) accounting.abort();
    else turn.abort();
  };
  const stream = new ChatStream(render.event, render.redact);
  const originalThread = state.threadId;
  let release: (() => Promise<void>) | undefined;
  let sent: { before: Quota; checked: ReturnType<typeof preflight>; startedAt: number; timerStart: number } | undefined;
  let durationSec = 0;
  let caught: { error: unknown } | undefined;
  let attached = false;
  let attachedImage = false;
  let endedAt: number | null = null;

  input.setBusy(true, interrupt, () => sendComplete);
  try {
    render.startSpinner();
    await abortable(waitForPrevious(state, deps, signal), signal);
    signal.throwIfAborted();
    // If auth failed before we reached the lock last time, pick up an external login here too.
    if (state.reloadBeforeTurn) {
      await auth.reload();
      signal.throwIfAborted();
    }
    await abortable(auth.ensure(signal), signal);
    state.reloadBeforeTurn = false;
    signal.throwIfAborted();
    const resolved = await resolveMessageAttachments(state.base, text, state.staged, input, render, signal);
    text = resolved.prompt;
    const attachments = resolved.files.map(({ file }) => file);
    const [quota, rawEstimates, economy, history] = await abortable(allSettledOrThrow([
      data.quota(true), data.estimates(), data.economy(), readHistory(storage.history),
    ] as const), signal);
    signal.throwIfAborted();
    const estimates = chatEstimates(rawEstimates, render.redact);
    Object.assign(state, { estimates, economy, dailyRemaining: quota.daily.remainingPercent,
      weeklyRemaining: quota.weekly.remainingPercent });
    const checked = preflight({ quota, estimates, economy, history, model: state.model, command: 'chat',
      pre: { v: 1, ...attachmentSize(text, attachments), ...preSendContext(originalThread === null, state.model, state),
        autoFiles: null },
      maxCost: state.maxCost, weeklyCap: null, confirmCost: state.confirmCost,
      allowSwap: deps.allowSwap, warn: render.warn });
    const checkedEpoch = auth.store.loadedEpoch;
    state.pots = checked.estimated.pots;

    const question = deps.force ? undefined : checked.guard.fired[0];
    if (question === 'G4') {
      preflightWarnings(checked, render.warn, { goingAhead: false, seen: state.budgetNotices });
      enforceBudget(checked, false, true);
    }
    if (question) {
      const reason = question === 'G5'
        ? ' (chat context ≈' + Math.round((state.contextTokens ?? 0) / 1000) + 'k tokens).'
        : '. ' + budgetReason(checked, question);
      render.stopSpinner();
      const yes = await input.confirm('This message is estimated at ' + budgetEstimateText(checked) + reason + ' Send? [y/N] ', signal);
      if (!yes) {
        preflightWarnings(checked, render.warn, { goingAhead: false, seen: state.budgetNotices });
        render.out('Not sent.');
        return { sent: false };
      }
      render.startSpinner();
    }
    preflightWarnings(checked, render.warn, { goingAhead: true, question, seen: state.budgetNotices });

    // Keep resolved mentions available for a retry, including when upload or lock acquisition fails.
    const previouslyStaged = new Set(state.staged);
    state.staged.splice(0, state.staged.length, ...resolved.files.map<LocalAttachment>(({ local }) =>
      previouslyStaged.has(local) ? local : { ...local, recovered: true }));
    let files;
    try {
      files = await uploadAttachments(auth.http, attachments, signal, (n, name) =>
        render.startSpinner('uploading ' + n + '/' + attachments.length + ' ' + name));
    } catch (error) {
      if (!signal.aborted) {
        const problem = failure(error);
        render.diagnostic('kai: ' + problem.message, 'error');
        render.note('Nothing was sent; your attachments are still staged.');
        if (problem.code === 'AUTH_REQUIRED' || problem.code === 'AUTH_BAD_CREDENTIALS') {
          state.reloadBeforeTurn = true;
          render.diagnostic('Sign in from another terminal (kai login), then send again.');
        }
        return { sent: false };
      }
      throw error;
    }
    if (files.length) render.startSpinner();
    const uploadEpoch = auth.store.loadedEpoch;

    release = await takeLock(storage.lock, deps.lockWait, signal, error => lockLost.abort(error),
      () => render.note('Waiting for another kai request… (Ctrl-C to cancel)'));
    signal.throwIfAborted();
    await auth.reload();
    signal.throwIfAborted();
    await abortable(auth.ensure(signal), signal);
    signal.throwIfAborted();
    if (checkedEpoch !== auth.store.loadedEpoch || (files.length && uploadEpoch !== auth.store.loadedEpoch)) {
      throw new KaiError('AUTH_REQUIRED', files.length ? 'The sign-in changed after upload. Send the message again.'
        : 'The sign-in changed while this message was being prepared. Send the message again.');
    }
    sent = { before: quota, checked, startedAt: Date.now(), timerStart: performance.now() };
    attached = files.length > 0;
    attachedImage = files.some(file => file.mimeType.startsWith('image/'));
    render.beginAnswer(state.model, state.reasoning, () => auth.http.redactionNeedsLines());
    const sending = sendChat(auth.http, stream, {
      model: state.model, effort: state.effort, prompt: text, thread: originalThread ?? undefined,
      web: state.web, signal, files,
    }, deps.timeout);
    state.staged.length = 0;
    await sending;
    endedAt = Date.now();
  } catch (error) {
    caught = { error: lockLost.signal.aborted ? lockLost.signal.reason : error };
  } finally {
    sendComplete = true;
    if (sent) durationSec = round((performance.now() - sent.timerStart) / 1000);
    if (sent) {
      // Display errors still take the normal accounting path and release the request lock.
      try { render.endAnswer(); } catch (error) { caught ??= { error }; }
    }
    render.stopSpinner();
    if (release) {
      // The turn can stop waiting for a 401 retry while command-scoped login still owns the session.
      await auth.http.whenIdle();
      try { await release(); } catch { render.warn('Could not release the request lock cleanly.'); }
    }
  }

  const cancelled = turn.signal.aborted && !lockLost.signal.aborted && !deps.signal.aborted;
  if (!sent) {
    if (cancelled) {
      render.note('(cancelled; not sent)');
      return { sent: false };
    }
    throw caught?.error;
  }

  const { before, checked, startedAt } = sent;
  const threadId = stream.threadId ?? originalThread;
  if (attached && threadId) threads.hintWorkspace(threadId);
  const createdThread = originalThread === null && threadId !== null;
  const modelUsed = stream.modelUsed;
  const actualSwap = modelUsed !== null && appearsSwapped(state.model, modelUsed);
  const truncated = stream.finishReason === 'length';
  const requestError = caught ? failure(caught.error, deps.signal)
    : truncated ? new KaiError('TRUNCATED', 'The response was truncated.') : undefined;
  const failed = requestError && requestError.code !== 'TRUNCATED' && requestError.code !== 'INTERRUPTED';
  const stopped = cancelled && requestError?.code === 'INTERRUPTED';
  const ids = [stream.messageId, stream.proposedId].filter(id => id !== null);
  let messages: Message[] | undefined;
  let usage: Usage | null = null;
  if (createdThread && !deps.signal.aborted) await deps.discovery.forgetEmptyThreadProbe();
  if (threadId && !deps.signal.aborted) {
    try {
      messages = await threads.getMessages(threadId);
      if (!stopped) {
        // The first read still settles on its own. Ctrl-C only cuts short the extra accounting reads.
        const readSignal = AbortSignal.any([deps.signal, accounting.signal]);
        ({ messages } = await readUsageSnapshot(signal => threads.getMessages(threadId, signal),
          snapshot => hasSavedCharge(snapshot, ids), readSignal, messages));
      }
      usage = exactUsage(messages, ids, startedAt, { fallback: false });
    } catch (error) {
      if (!failed && !deps.signal.aborted) render.warn('Could not read the exact cost: ' + failure(error).message);
    }
  }
  const previousImages = threadId === originalThread ? state.imageStatus : 'no';
  if (threadId) {
    state.imageStatus = messages ? historyHasImage(messages) ? 'yes' : previousImages
      : attachedImage && previousImages !== 'yes' ? 'maybe' : previousImages;
  }
  addImageHint(requestError, attachedImage, threadId !== null, state.imageStatus);
  const charged = spend(checked.guard.dailyLeft, checked.guard.weeklyLeft, usage?.usd ?? 0);
  const showAccounting = !failed || usage?.usd != null;
  const writes = writtenFiles(stream.toolOutputs);
  if (showAccounting && !deps.signal.aborted && createdThread) {
    try {
      const thread = await threads.getThread(threadId);
      state.title = thread?.title ?? '';
      if (thread?.title.trim() && !deps.signal.aborted) {
        render.note('Chat: ' + (render.rendered ? unquote(thread.title) : thread.title) + ' · ' + threadId);
      }
    } catch { /* The server can fill the title in later. */ }
  }
  if (showAccounting && !deps.signal.aborted) {
    if (actualSwap) render.warn('The site used ' + modelUsed + ' for a request to ' + state.model + '.');
    if (truncated) render.note('(cut off at the output limit)');
    if (stopped) render.stopped();
    else render.footer(modelUsed ?? state.model, usage, durationSec, charged, checked.estimated.pots);
    if (writes.length) {
      if (state.autopull && threadId) {
        try {
          if (!createdThread && !state.title) state.title = await titleForPull(threads, threadId, deps.signal);
          await saveWorkspace(threads, writes, { base: state.base, id: threadId, title: state.title },
            render.warn, file => render.note(savedLine(file)), deps.signal);
        } catch (error) {
          if (!deps.signal.aborted) render.warn(failure(error).message);
        }
      } else render.note(writtenLine(writes));
    }
    render.io.stderr.write('\n');
  }

  const safe = (value: string | null) => value === null ? null : render.redact(value);
  try {
    await appendHistory(storage.history, {
      ts: new Date().toISOString(), cmd: 'chat', model: render.redact(state.model), effort: state.effort,
      modelUsed: safe(modelUsed), threadId: safe(threadId), promptChars: text.length,
      ...historyEstimate(checked),
      cost: null, usage: usage && { ...usage, modelId: safe(usage.modelId) }, durationSec,
      finishReason: safe(stream.finishReason), swapped: checked.swapped || actualSwap, ok: !requestError,
      sends: 1, turns: [{ ...historyTurn(messages ?? [], ids, render.redact), chars: checked.pre.textChars }],
      ...(requestError ? { errorCode: requestError.code } : {}),
    });
  } catch {
    if (!deps.signal.aborted) render.warn('Could not append to request history.');
  }

  state.threadId = threadId;
  if (stream.text || stream.toolOutputs.some(({ name }) => name === 'write_file' || name === 'edit_file')) {
    state.lastWritten = writes;
  }
  if (stopped && threadId) state.previousStopped.add(threadId);
  const measuredContext = answerContext(usage, endedAt);
  const contextTokens = measuredContext.contextTokens ??
    ((state.contextTokens ?? 0) + Math.ceil((text.length + stream.text.length) / 4));
  Object.assign(state, requestError ? unknownContext : measuredContext, { contextTokens });
  state.count++;
  state.usdMicros += usage?.usdMicros ?? 0;
  if (usage?.usd == null) state.unknownCost++;
  state.dailyRemaining = Math.max(0, before.daily.remainingPercent - charged.daily / state.pots.dailyUsd * 100);
  state.weeklyRemaining = Math.max(0, before.weekly.remainingPercent - charged.weekly / state.pots.weeklyUsd * 100);
  if (threadId && messages && state.pendingUsage.some(entry => entry.threadId === threadId)) {
    // Apply older charges after setting this turn's remaining budget.
    applyPendingUsage(state, threadId, messages);
  }
  // A stopped answer can have token metadata before its price arrives; retry until the USD is known.
  if (stopped && threadId && usage?.usd == null) state.pendingUsage.push({ threadId, ids });

  if (caught && !stopped) throw caught.error;
  return { sent: true, before, usage, stopped };
}
