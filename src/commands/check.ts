import { extname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { appearsSwapped, sendChat } from '../api/chat.js';
import { SiteData, type Quota } from '../api/data.js';
import { Discovery } from '../api/discovery.js';
import { ChatStream } from '../api/sse.js';
import { Threads } from '../api/threads.js';
import { keychain } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { ChatRenderer } from '../chat/render.js';
import { loadConfig, preferences, validateEffort } from '../config.js';
import { allSettledOrThrow, failure, KaiError } from '../errors.js';
import { emptyCheckResult, Output, type CheckResult } from '../output.js';
import { paths, writeAtomic } from '../paths.js';
import { checkSidecar, parseCheck, quoteCheck, renderCheck } from '../util/check-answer.js';
import { capacity, countTokens, estimateCheck, ledgerSpend, ledgerState, priceEntry, type CheckState } from '../util/check-budget.js';
import { fileLines, kilo, prepareCheck, type CheckInput, type Delivered } from '../util/check-files.js';
import { firstFinal, firstMessage, firstOffer } from '../util/check-prompt.js';
import type { Finding } from '../util/check-result.js';
import { buildFollowUp, checkRequests, decideRequest, itemTokens } from '../util/check-requests.js';
import { checkAnswerIds, exactCheckTurn, exactCheckUsage, isSummary, matchTranscript, verifyFollowUp,
  type CheckSend } from '../util/check-transcript.js';
import { preSendContext } from '../util/conversation.js';
import { modelOverhead, reviewRatio, sameModel, tuning } from '../util/estimate.js';
import { inputGuard } from '../util/files.js';
import { appendHistory, formatCost, formatUsd, readHistory, round } from '../util/history.js';
import { takeLock } from '../util/lock.js';
import { hasSavedCharge, readUsageSnapshot, reservedAnswerIds } from '../util/usage-reread.js';
import { budgetEstimateText, economySwapMessage, enforceBudget, historyEstimate, isTerminal, measure, preflight,
  preflightWarnings, resultEstimate, type AskOptions, type SharedOptions } from './request.js';

export type CheckOptions = Pick<AskOptions, 'model' | 'effort' | 'profile' | 'maxCost' | 'timeout' | 'allowSwap'> & CheckInput & {
  out?: string; rounds?: number; maxFindings?: number; failOn?: 'not-ready' | 'notes' | 'never';
};
type CheckShared = Omit<SharedOptions, 'maxInput'> & { maxInput?: number };
type FollowUp = Exclude<ReturnType<typeof buildFollowUp>, { stop: string }>;

const incomplete = (reason: string) => new KaiError('API_ERROR', "The check didn't finish: " + reason + '.');
const invalidCheck = (tools = '') => new KaiError('API_ERROR', 'The answer had no valid check JSON.' +
  (tools ? ' The checker called a site tool instead of answering: ' + tools + '.' : ''));
const toolNames = (calls: ChatStream['toolCalls']) => [...new Set(calls.map(call => call.name).filter(Boolean))].join(', ');
const epochError = () => new KaiError('AUTH_REQUIRED', 'The sign-in changed during the check. Run the request again.');
const estimatedCostWarning = "The exact cost of a round couldn't be read; the allowance uses an estimate.";
const toolSizingWarning = "The checker used the site's own tools; that round's token counts aren't used for sizing.";

async function saveCheck(options: CheckOptions, documents: string[], result: CheckResult, chars: number, report: string,
  warn: (message: string) => void, redact: (text: string) => string, signal: AbortSignal) {
  const path = options.out!;
  const write = async (file: string, text: string) => {
    if (signal.aborted && result.verdict === 'UNKNOWN') return;
    try {
      await writeAtomic(resolve(file), text);
      result.outFiles.push(redact(file));
      if (file === path) result.out = redact(path);
    } catch {
      warn('Could not write the check output file: ' + file + '.');
    }
  };
  const extension = extname(path);
  const jsonOnly = extension.toLowerCase() === '.json';
  await write(jsonOnly ? path : path.slice(0, path.length - extension.length) + '.json', checkSidecar(result, redact));
  if (jsonOnly) return;
  const line = (value: unknown) => redact(String(value ?? 'n/a')).replace(/[\r\n]/g, ' ');
  const fields = {
    Date: new Date().toISOString(), Model: result.model, 'Model used': result.modelUsed, Effort: result.effort,
    Documents: documents.join(', '), 'Prompt size': chars, Cost: formatCost(result.cost, result.usage?.usd),
    Round: result.check.round, Guide: options.guide ?? 'none', Sends: result.check.sends, Thread: result.threadId, Verdict: result.verdict,
  };
  const header = Object.entries(fields).map(([name, value]) => '- ' + name + ': ' + line(value)).join('\n');
  const warnings = result.warnings.length ? '## Warnings\n\n' + result.warnings.map(message => '- ' + line(message)).join('\n') + '\n\n' : '';
  const body = result.verdict === 'UNKNOWN'
    ? 'No check: ' + (result.error?.message ?? invalidCheck().message) + (result.text ? '\n\n' + result.text : '')
    : report;
  await write(path, '# kai check\n\n' + header + '\n\n' + warnings + redact(body) + (body.endsWith('\n') ? '' : '\n'));
}

function followUpNote(roundNumber: number, follow: FollowUp, requests: number, ratio: number) {
  const counts = { files: 0, searches: 0, listings: 0 };
  const tokens = [...follow.admitted].reduce((total, [item, block]) => {
    if (item.record.kind === 'search') counts.searches++;
    else if (item.record.kind === 'list') counts.listings++;
    else counts.files++;
    return total + itemTokens(item, ratio, block);
  }, 0);
  const material = [
    counts.files ? counts.files + (counts.files === 1 ? ' file' : ' files') : '',
    counts.searches ? counts.searches + (counts.searches === 1 ? ' search' : ' searches') : '',
    counts.listings ? counts.listings + (counts.listings === 1 ? ' listing' : ' listings') : '',
  ].filter(Boolean).join(', ') || 'no material';
  return 'round ' + roundNumber + ': ' + material + ' (' + kilo(tokens) + ' tokens); ' +
    (requests - follow.admitted.size) + ' not sent; about ' + Math.floor(follow.offer / 1000) + 'k left';
}

export async function runCheck(shared: CheckShared, options: CheckOptions, documents: string[], runSignal: AbortSignal, t = tuning) {
  const start = performance.now();
  const result = emptyCheckResult();
  const details = result.check;
  const storage = paths();
  const rounds = options.rounds ?? t.check.maxRounds;
  const maxFindings = options.maxFindings ?? 20;
  const failOn = options.failOn ?? 'not-ready';
  const forced = !!shared.force;
  const lockLost = new AbortController();
  const signal = AbortSignal.any([runSignal, lockLost.signal]);
  let release: (() => Promise<void>) | undefined;
  let auth: Auth | undefined;
  let epoch: Auth['store']['loadedEpoch'];
  const redact = (text: string) => auth?.http.redact(text) ?? text;
  let output = new Output(shared, redact);
  let progress: ChatRenderer | undefined;
  const warn = (text: string) => {
    const message = redact(text);
    result.warnings.push(message);
    progress?.stopSpinner();
    output.event({ type: 'warning', message });
  };
  const warnOnce = (text: string) => { if (!result.warnings.includes(redact(text))) warn(text); };
  const safety = () => {
    if (runSignal.aborted) return failure(undefined, runSignal);
    if (lockLost.signal.aborted) return failure(lockLost.signal.reason);
    if (auth?.store.loadedEpoch !== epoch) return epochError();
  };
  const beforeSend = () => { const error = safety(); if (error) throw error; };
  const sends: CheckSend[] = [];
  const delivered: Delivered[] = [];
  const wholeSent = new Set<string>();
  const sentPaths = new Set<string>();
  const remember = (blocks: Delivered[]) => {
    for (const block of blocks) {
      delivered.push(block);
      if (block.lines.length) sentPaths.add(redact(block.path));
    }
  };
  let thread: string | undefined;
  let latest: ChatStream | undefined;
  let accepted: ChatStream | undefined;
  let checked: ReturnType<typeof preflight> | undefined;
  let budget: ReturnType<typeof estimateCheck> | undefined;
  let data: SiteData | undefined;
  let quota: Quota | undefined;
  let stop: KaiError | undefined;
  let invalidToolAnswer: KaiError | undefined;
  let stopReason: string | undefined;
  let swapped = false;
  let findings: Finding[] = [];
  let fileIndex: Awaited<ReturnType<typeof prepareCheck>>['index'] | undefined;
  const stopWith = (reason: string) => {
    stopReason = reason;
    stop = incomplete(reason);
  };

  try {
    if (shared.streamJson) throw new KaiError('USAGE', '--stream-json is only available for ask.');
    if (!Number.isInteger(rounds) || rounds < 0 || rounds > 20) throw new KaiError('USAGE', 'Rounds must be an integer between 0 and 20.');
    const config = await loadConfig(storage.configFile);
    output = new Output({ ...shared, theme: config.display.theme }, redact);
    if (!shared.quiet && !shared.json && !shared.streamJson) {
      progress = new ChatRenderer(process, redact, false, false, config.display.theme);
    }
    auth = new Auth(storage, config, keychain, signal, warn);
    const { http, store } = auth;
    await store.load(false).catch(() => {});
    const selected = preferences(config, options.profile ?? 'reviewer', {
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.effort === undefined ? {} : { effort: validateEffort(options.effort) }),
      ...(options.maxCost === undefined ? {} : { maxCost: options.maxCost }),
    });
    const model = selected.model;
    result.model = model;
    result.effort = selected.effort;
    if (!model.trim()) throw new KaiError('USAGE', 'Model must be a nonempty string.');
    const material = await prepareCheck(documents, options, process.cwd(), signal, isTerminal(), t);
    fileIndex = material.index;
    details.round = material.round;

    if (shared.lock) release = await takeLock(storage.lock, shared.lockWait, signal, error => lockLost.abort(error));
    await auth.reload();
    await auth.ensure();
    epoch = store.loadedEpoch;
    const discovery = new Discovery(storage.endpoints, http, warn);
    const threads = new Threads(discovery);
    data = new SiteData(discovery);
    const [before, estimates, economy, history] = await allSettledOrThrow([
      data.quota(), data.estimates(), data.economy(), readHistory(storage.history),
    ] as const);
    beforeSend();
    quota = result.quota.before = before;
    const ratio = reviewRatio(history, t);
    const { overhead } = modelOverhead(history, model, t);
    const first = firstMessage(material, ratio, rounds, maxFindings, overhead, t);
    const firstTokens = overhead + first.placeholder.length / ratio;
    if (firstTokens > t.check.contextCapTokens) {
      throw new KaiError('USAGE', 'The first message is about ' + Math.round(firstTokens / 1000) + 'k tokens, above the ' +
        Math.round(t.check.contextCapTokens / 1000) + 'k a chat can hold here. Send fewer --include files or shorter documents.');
    }
    let prepared!: ReturnType<typeof estimateCheck>;
    checked = preflight({
      quota, estimates, economy, history, model, command: 'review',
      pre: { v: 1, textChars: first.placeholder.length, attachments: 0, binaryAttachments: 0,
        ...preSendContext(true, model), autoFiles: null },
      maxCost: selected.maxCost, weeklyCap: selected.weeklyCap, allowSwap: !!options.allowSwap, warn,
      estimateFor: pre => {
        prepared = estimateCheck({ first: firstTokens, ratio, overhead, history, model, siteRate: pre.siteRate,
          quota: before, rounds, forced, swapped: economySwapMessage(economy, model) !== undefined }, t);
        return prepared.estimated;
      },
    });
    budget = prepared;
    const { price, allowanceUsd, potsLeft } = budget;
    let untrusted = budget.untrusted;
    swapped = checked.swapped;
    result.estimate = resultEstimate(checked);
    details.first = {
      tokens: Math.round(firstTokens), documents: material.docs.length, mapLevel: first.map.level, mapFiles: material.index.files.size,
      files: first.files.map(file => redact(file.path)), heldBack: first.heldBack.map(redact), ambiguous: first.ambiguous.map(redact),
      finalOnly: budget.finalOnly,
    };
    const allowance = details.allowance = { usd: allowanceUsd, forced, tokens: budget.offer, spentUsd: 0, estimated: false,
      leftTokens: null as number | null };
    if (!forced && options.maxCost === 0) {
      throw new KaiError('BUDGET', 'Dry run (--max-cost 0): nothing was sent. This check is estimated at ' + budgetEstimateText(checked) + '.');
    }
    if (forced) warn('--force lifts the request allowance; the estimate assumes the usual one.');
    preflightWarnings(checked, warn, { goingAhead: forced || checked.guard.fired.length === 0 });
    enforceBudget(checked, forced);

    const funds = () => ledgerSpend(sends, allowanceUsd, potsLeft);
    const state = () => ledgerState(sends, ratio, untrusted, Date.now(), t);
    const reprice = () => {
      for (const entry of sends) priceEntry(entry, ratio, price, t);
    };
    const readSaved = async (chat: string, current: CheckSend) => {
      try {
        const owned = reservedAnswerIds(sends.slice(0, -1));
        const ids = checkAnswerIds(current, owned);
        const { messages } = await readUsageSnapshot(readSignal => threads.getMessages(chat, readSignal),
          snapshot => hasSavedCharge(snapshot, ids), signal);
        if (store.loadedEpoch !== epoch) return { error: epochError() };
        const matches = matchTranscript(messages, sends);
        for (const match of matches) {
          const id = match?.metadata?.modelId;
          if (id && !sameModel(id, model)) {
            untrusted = swapped = true;
            warnOnce('The site used ' + id + ' for a request to ' + model + '.');
          }
        }
        reprice();
        return { messages, matches };
      } catch (cause) {
        const error = safety() ?? failure(cause);
        if (!signal.aborted) warnOnce('Could not read the exact cost: ' + error.message);
        return { error };
      }
    };
    let text = first.body + (budget.finalOnly ? firstFinal : firstOffer(budget.offer, rounds));
    let finalOnly = budget.finalOnly;
    let follow: FollowUp | undefined;
    let pricingState: CheckState = { context: 0, hit: 0, untrusted };
    let requestCount = 0;
    let summarySeen = false;
    const firstAllowance = budget.finalOnly ? 'no requests in this run' :
      (forced ? 'no request allowance (--force), about ' : 'request allowance ' + formatUsd(allowanceUsd!) + ' (about ') +
      Math.floor(budget.offer / 1000) + 'k tokens' + (forced ? '' : ')');
    const firstNote = 'check: ' + documents.length + ' documents ' +
      kilo(countTokens(material.docs.reduce((sum, doc) => sum + doc.text.length, 0), ratio)) +
      ', map ' + material.index.files.size + ' files ' + kilo(countTokens(first.map.text.length, ratio)) + ' (' + first.map.level + '), ' +
      (first.files.length - material.includes.length) + ' named files ' +
      kilo(countTokens(first.files.slice(material.includes.length).reduce((sum, file) => sum + file.text.length, 0), ratio)) +
      ', ' + firstAllowance;
    if (shared.maxInput !== undefined) inputGuard(text, shared.maxInput, false);

    for (;;) {
      const threadIds = new Set<string>();
      const stream = new ChatStream(event => {
        if (event.type === 'thread' && event.threadId) threadIds.add(event.threadId);
        if (event.type === 'tool') progress?.stopSpinner();
        if (event.type !== 'text') output.event(event);
      }, redact);
      const entry: CheckSend = {
        stream, chars: text.length, tokens: countTokens(text.length, ratio) + (follow ? 0 : overhead),
        contextBefore: pricingState.context, hit: pricingState.hit, startedAt: Date.now(), endedAt: Date.now(),
        exactUsd: null, estimatedUsd: 0, promptTokens: null, completionTokens: null, cacheReadTokens: null,
        answerChars: 0, more: false, usedTools: false,
      };
      let started = false;
      let sendError: KaiError | undefined;
      try {
        beforeSend();
        output.note(follow ? followUpNote(sends.length + 1, follow, requestCount, ratio) : firstNote);
        progress?.startSpinner(follow ? 'checking requested material' : 'checking', true);
        await sendChat(http, stream, {
          model, effort: selected.effort, prompt: text, thread, web: false, requireAccepted: true, acceptedLabel: 'check', signal,
          beforeSend: () => {
            beforeSend();
            // The HTTP layer calls this before every POST, including its 401 retry.
            if (!started) {
              started = true;
              sends.push(entry);
              details.sends = sends.length;
              if (follow) for (const item of follow.rejected) {
                item.record.reason = 'over the allowance';
                item.record.tokens = itemTokens(item, ratio, item.candidate!.full);
              }
            }
          },
        }, options.timeout);
      } catch (cause) {
        sendError = safety() ?? failure(cause);
      } finally {
        progress?.stopSpinner();
      }
      if (!started) {
        stop = sendError ?? invalidCheck();
        break;
      }
      entry.endedAt = Date.now();
      const raw = stream.text;
      const parsed = parseCheck(raw, !!material.previous);
      const answer = parsed.answer;
      entry.answerChars = raw.length;
      entry.more = answer?.status === 'more';
      const calls = stream.toolCalls;
      entry.usedTools = calls.length > 0;
      if (entry.usedTools) warnOnce(toolSizingWarning);
      reprice();
      if (stream.accepted || raw || stream.finishReason !== null || entry.usedTools) {
        latest = stream;
        details.json = parsed.json;
      }
      if (!follow) thread = threadIds.values().next().value;
      if (stream.modelUsed && appearsSwapped(model, stream.modelUsed)) {
        untrusted = swapped = true;
        warnOnce('The site used ' + stream.modelUsed + ' for a request to ' + model + '.');
      }
      if (follow) {
        for (const [item, block] of follow.admitted) {
          item.record.tokens = itemTokens(item, ratio, block);
          item.record.sent = stream.accepted;
          item.record.reason = stream.accepted ? null : 'send failed';
          if (stream.accepted) {
            remember(block.delivered);
            if (block.whole !== undefined) wholeSent.add(block.whole);
          }
        }
      } else if (stream.accepted) {
        remember(first.files.map(file => ({ path: file.path, first: 1, lines: fileLines(file.text) })));
        for (const file of first.files) if (file.repoPath !== undefined) wholeSent.add(file.repoPath);
      }
      if (runSignal.aborted) break;
      const read = thread === undefined ? undefined : await readSaved(thread, entry);
      if (read?.messages) summarySeen = read.messages.some(isSummary);
      if (runSignal.aborted) break;
      if (stream.finishReason === 'length' || !answer) {
        if (stream.finishReason === 'length') {
          warn('The response was truncated (finish reason: length).');
          stop = new KaiError('TRUNCATED', 'The response was truncated.');
        } else {
          for (const message of parsed.warnings) if (!sendError || latest === stream) warn(message);
          const names = toolNames(calls);
          stop = sendError ?? invalidCheck(names);
          if (!sendError && names) invalidToolAnswer = stop;
        }
        break;
      }

      if (follow) {
        const problem = verifyFollowUp({ threadIds, thread: thread!, read, safety: safety() });
        if (problem) {
          stop = problem;
          break;
        }
      }
      if (runSignal.aborted) break;
      accepted = stream;
      result.verdict = answer.status === 'final' ? answer.verdict : 'INCOMPLETE';
      const collected = answer.status === 'final' ? answer.findings : [...findings, ...answer.findings];
      if (collected.length > maxFindings) warn('The checker returned ' + collected.length + ' findings; kept the first ' + maxFindings + '.');
      findings = collected.slice(0, maxFindings);
      details.unchecked = answer.unchecked;
      const items = checkRequests(answer.requests, sends.length, material.root, redact);
      details.requests.push(...items.map(item => item.record));
      for (const message of parsed.warnings) warn(message);
      if (sends.some(sent => sent.exactUsd === null)) warnOnce(estimatedCostWarning);
      allowance.leftTokens = capacity(state(), funds().left, price, t).offer;

      const refuseAll = (reason: string) => { for (const item of items) item.record.reason = reason; };
      if (answer.status === 'final') {
        details.complete = true;
        details.previous = answer.previous;
        refuseAll('final answer given');
        if (sendError) warnOnce(sendError.message);
        const changed = safety();
        if (changed) warnOnce(changed.message);
        break;
      }
      const changed = safety();
      if (changed) { stop = changed; break; }
      if (sendError) { stop = sendError; refuseAll('send failed'); break; }
      if (finalOnly) {
        stopWith('the checker asked for more after being told to finish');
        refuseAll('no more rounds');
        break;
      }
      if (!thread) {
        stopWith("the site didn't report a chat ID");
        refuseAll('no chat ID');
        break;
      }
      if (summarySeen) {
        stopWith('the site summarised the chat');
        refuseAll('the chat was summarised');
        break;
      }

      for (const [i, item] of items.entries()) {
        beforeSend();
        const decided = i >= t.check.maxRequestsPerRound ? 'too many requests in one answer' :
          await decideRequest(item, material.root, material.index, wholeSent, ratio, redact, signal, t);
        if (typeof decided === 'string') item.record.reason = decided;
        else item.candidate = decided;
      }
      beforeSend();
      // Searches can outlast the cache. Price the actual text after local reads,
      // then repeat the choice if rendering crossed the cache window itself.
      pricingState = state();
      const { left, pots } = funds();
      const build = () => buildFollowUp(items, sends.length + 1, rounds - sends.length, pricingState, left, pots, ratio, price, t);
      let next = build();
      const current = state();
      if (pricingState.hit !== current.hit) {
        pricingState = current;
        next = build();
      }
      if ('stop' in next && next.stop) {
        stopWith(next.stop === 'chat too long' ? 'the chat is too long for another message' :
          'not enough quota is left for the final answer');
        for (const item of items) if (item.candidate) item.record.reason = next.stop;
        break;
      }
      follow = next;
      requestCount = items.length;
      text = follow.text;
      finalOnly = follow.finalOnly;
    }
  } catch (cause) {
    stop = failure(lockLost.signal.aborted ? lockLost.signal.reason : cause, runSignal);
  }

  const exitError = () => {
    if (runSignal.aborted) return failure(undefined, runSignal);
    if (!details.complete) return stop ?? invalidCheck();
    if (failOn !== 'never' && (result.verdict === 'NOT READY' || (failOn === 'notes' && result.verdict === 'READY WITH NOTES'))) {
      return new KaiError('CHECK_FAIL', 'Check verdict: ' + result.verdict + '.');
    }
  };
  const setError = () => {
    const error = exitError();
    result.ok = !error;
    result.error = error ? { code: error.code, message: redact(error.message) } : null;
    if (error && error !== invalidToolAnswer && error.code !== 'CHECK_FAIL') {
      const names = toolNames(result.toolCalls);
      if (names) warnOnce('The checker called a site tool: ' + names + '.');
    }
    return error;
  };
  const shown = details.complete ? accepted : latest;
  result.text = shown ? redact(shown.text) : '';
  result.threadId = thread ? redact(thread) : null;
  result.modelUsed = shown?.modelUsed ? redact(shown.modelUsed) : null;
  result.finishReason = shown?.finishReason ? redact(shown.finishReason) : null;
  result.truncated = shown?.finishReason === 'length';
  result.toolCalls = shown?.toolCalls ?? [];
  result.files = [...sentPaths];
  if (fileIndex) details.findings = findings.map(finding => quoteCheck(finding, delivered, fileIndex!, redact, t.check.quoteMinChars));
  if (budget && details.allowance) {
    const spend = ledgerSpend(sends, budget.allowanceUsd, budget.potsLeft);
    details.allowance.spentUsd = spend.spentLater;
    details.allowance.estimated = spend.estimated;
  }
  const report = result.verdict === 'UNKNOWN' ? result.text : renderCheck(result, redact(stopReason ?? stop?.message ??
    (runSignal.aborted ? 'Interrupted.' : '')));
  try {
    if (sends.length && data && quota && checked && budget) {
      if (!runSignal.aborted) {
        let measurementError: unknown;
        const beforeMeasure = safety();
        try { if (!beforeMeasure) await measure(data, quota, result, signal, warn); }
        catch (cause) { measurementError = cause; }
        if (auth?.store.loadedEpoch !== epoch || lockLost.signal.aborted) {
          result.cost = null;
          warnOnce("The cost couldn't be measured: the sign-in changed or the lock was lost.");
        } else if (measurementError && !runSignal.aborted) {
          result.cost = null;
          warn('Could not measure the settled quota: ' + failure(measurementError).message);
        }
      }
      if (runSignal.aborted) result.cost = null;
      result.usage = exactCheckUsage(sends, redact);
      result.durationSec = round((performance.now() - start) / 1000);
      const error = setError();
      try {
        await appendHistory(storage.history, {
          ts: new Date().toISOString(), cmd: 'check', model: redact(result.model!), effort: result.effort!,
          modelUsed: result.modelUsed, threadId: result.threadId, promptChars: sends.reduce((sum, sent) => sum + sent.chars, 0),
          ...historyEstimate(checked), complete: details.complete, allowanceUsd: budget.allowanceUsd,
          cost: result.cost, usage: result.usage, durationSec: result.durationSec, finishReason: result.finishReason,
          swapped, ok: !error, sends: sends.length, turns: sends.map(sent => exactCheckTurn(sent, redact)),
          ...(error ? { errorCode: error.code } : {}),
        });
      } catch {
        warn('Could not append to request history.');
      }
      setError();
      if (options.out && (accepted || !runSignal.aborted)) {
        await saveCheck(options, documents, result, checked.pre.textChars, report, warn, redact, runSignal);
      }
    }
  } finally {
    try { await release?.(); } catch { warn('Could not release the request lock cleanly.'); }
  }
  result.durationSec = round((performance.now() - start) / 1000);
  const error = setError();
  if (!shared.json && !shared.streamJson && report) output.event({ type: 'text', delta: report });
  output.finish(result);
  return error?.exitCode ?? 0;
}
