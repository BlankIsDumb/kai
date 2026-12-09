import { extname, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { appearsSwapped, sendChat } from '../api/chat.js';
import { Discovery } from '../api/discovery.js';
import { SiteData, type Quota } from '../api/data.js';
import { ChatStream } from '../api/sse.js';
import { Threads, isTimestamp, type Message } from '../api/threads.js';
import { keychain } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { ChatRenderer } from '../chat/render.js';
import { loadConfig, preferences, validateEffort } from '../config.js';
import { allSettledOrThrow, failure, KaiError, readObject } from '../errors.js';
import { emptyResult, Output, type RequestResult, type ReviewFields } from '../output.js';
import { paths, writeAtomic } from '../paths.js';
import { reviewRequestedAttachment } from '../util/attachments.js';
import { fileBlock, inputGuard, portablePath } from '../util/files.js';
import { preSendContext } from '../util/conversation.js';
import { appendHistory, exactUsage, formatCost, historyTurn, readHistory, round, totalUsage, type Turn, type Usage } from '../util/history.js';
import { hasSavedCharge, readUsageSnapshot, reservedAnswerIds } from '../util/usage-reread.js';
import { takeLock } from '../util/lock.js';
import { assembleReview, bigReviewWarning, inlineReview, outside, parseReview, renderReview, reviewParts, reviewSidecar,
  type FileRound, type RequestedFile, type ReviewInput } from '../util/review.js';
import { enforceBudget, historyEstimate, isTerminal, measure, preflight, preflightWarnings, resultEstimate,
  type AskOptions, type SharedOptions } from './request.js';

export type ReviewOptions = Pick<AskOptions, 'model' | 'effort' | 'profile' | 'maxCost' | 'timeout' | 'allowSwap'> & ReviewInput & {
  out?: string; maxFindings?: number; noAutoFiles?: boolean;
  failOn: 'fail' | 'issues' | 'never';
};

type ReviewResult = RequestResult & ReviewFields;
type Material = Awaited<ReturnType<typeof assembleReview>>;
type Parsed = ReturnType<typeof parseReview>;
type Sent = { stream: ChatStream; startedAt: number; chars: number; match?: Omit<Turn, 'chars'>; usage?: Usage | null };
type ReviewStart = { user: Pick<Message, 'messageId' | 'createdAt'>; answerId: string | null };
type Answer = { sent: Sent; parsed: Parsed } & (
  { kind: 'review' | 'request' | 'invalid' | 'cut off' } | { kind: 'send error'; error: KaiError }
);

const invalidReview = () => new KaiError('API_ERROR', 'The answer had no valid review JSON.');
const noFilesReview = () => new KaiError('API_ERROR', 'The reviewer asked for files instead of reviewing, and none could be sent.');
const truncated = () => new KaiError('TRUNCATED', 'The response was truncated.');
const displayPath = (path: string) => path.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
const ids = ({ stream }: Sent) => [stream.messageId, stream.proposedId];

function classify(sent: Sent, parsed: Parsed, error?: KaiError): Answer {
  if (sent.stream.finishReason === 'length') return { sent, parsed, kind: 'cut off' };
  if (parsed.jsonVerdict) return { sent, parsed, kind: 'review' };
  if (error) return { sent, parsed, kind: 'send error', error };
  return { sent, parsed, kind: parsed.requestOnly ? 'request' : 'invalid' };
}

function compactionProblem(messages: Message[], answer: Message, start: ReviewStart | undefined) {
  for (const message of messages) {
    if (message.role !== 'system') continue;
    // The site inserts summaries next to the covered turns even if they were created later.
    if (isTimestamp(message.createdAt) && isTimestamp(answer.createdAt) && message.createdAt >= answer.createdAt) continue;
    const metadata = readObject(message.metadata);
    const sources = metadata?.compactionSourceMessageIds;
    const through = metadata?.compactedThroughCreatedAt;
    const hasSources = Array.isArray(sources);
    const hasThrough = isTimestamp(through);
    if (!hasSources && !hasThrough) continue;
    if (!start) return "the summary's order couldn't be verified";
    const { user, answerId } = start;
    if ((hasSources && (sources.includes(user.messageId) || (answerId !== null && sources.includes(answerId)))) ||
        (hasThrough && through >= user.createdAt)) {
      return isTimestamp(message.createdAt) && isTimestamp(answer.createdAt) ? 'the chat was summarized'
        : "the summary's order couldn't be verified";
    }
  }
}

function roundFailure(
  first: Answer, next: Answer, messages: Message[] | undefined, start: ReviewStart | undefined,
): { reason: string; error: KaiError } | undefined {
  const siteChanged = (reason: string) => ({ reason, error: new KaiError('SITE_CHANGED', "The file round couldn't be verified: " + reason + '.') });
  if (next.kind === 'cut off') return { reason: 'cut off', error: truncated() };
  if (next.kind === 'send error') return { reason: next.error.message, error: next.error };
  if (next.kind !== 'review') return { reason: 'no valid review JSON', error: invalidReview() };
  const { stream: earlier } = first.sent;
  const { stream: later } = next.sent;
  if (later.threadId !== null && earlier.threadId !== later.threadId) return siteChanged('the site reported a different chat ID');
  if (!messages) return siteChanged("the messages couldn't be read");

  const firstModelId = first.sent.match?.modelId;
  const nextModelId = next.sent.match?.modelId;
  const [firstModel, nextModel] = firstModelId && nextModelId ? [firstModelId, nextModelId] : [earlier.modelUsed, later.modelUsed];
  if (firstModel && nextModel && firstModel !== nextModel) {
    return { reason: 'the model changed', error: new KaiError('MODEL_SWAP', 'The model changed during the file round.') };
  }
  const matchedId = next.sent.match?.messageId;
  const answer = messages.filter(message => message.role === 'assistant' && message.messageId === matchedId).at(-1);
  if (!answer) return siteChanged("the answer couldn't be matched");
  if (!firstModel || !nextModel) return siteChanged("the model couldn't be verified");
  const compaction = compactionProblem(messages, answer, start);
  if (compaction) return siteChanged(compaction);
}

async function saveReview(
  path: string, options: ReviewOptions, result: ReviewResult, chars: number, scope: string, markdown: string,
  warn: (message: string) => void, redact: (text: string) => string, signal: AbortSignal,
) {
  const write = async (file: string, text: string) => {
    if (signal.aborted && result.verdict === 'UNKNOWN') return;
    try {
      await writeAtomic(resolve(file), text);
      result.outFiles.push(file);
      if (file === path) result.out = path;
    } catch {
      warn('Could not write the review output file: ' + file + '.');
    }
  };
  const extension = extname(path);
  const jsonOnly = extension.toLowerCase() === '.json';
  await write(jsonOnly ? path : path.slice(0, path.length - extension.length) + '.json', reviewSidecar(result, redact));
  if (jsonOnly) return;
  const cost = formatCost(result.cost, result.usage?.usd);
  const requested = result.review.requestedFiles.map(({ path, sent, reason }) => path + ' (' + (sent ? 'sent' : reason) + ')');
  const fields = {
    Date: new Date().toISOString(), Model: result.model, 'Model used': result.modelUsed, Effort: result.effort,
    ...(scope.startsWith('--base ') ? { Base: result.base } : {}),
    Files: result.files.length, 'Prompt size': chars, Cost: cost,
    Round: result.review.round, Guide: options.guide ?? 'none', Scope: scope,
    'Requested files': requested.join(', ') || 'none',
    Thread: result.threadId, Verdict: result.verdict, Truncated: result.truncated,
  };
  const line = (text: string) => redact(text).replace(/[\r\n]/g, ' ');
  const header = Object.entries(fields).map(([name, value]) => '- ' + name + ': ' + line(String(value ?? 'n/a'))).join('\n');
  const warnings = result.warnings.length ? '## Warnings\n\n' + result.warnings.map(message => '- ' + line(message)).join('\n') + '\n\n' : '';
  const body = result.verdict === 'UNKNOWN'
    ? 'No review: ' + (result.error?.message ?? 'The answer had no valid review JSON.') + (result.text ? '\n\n' + result.text : '')
    : markdown;
  await write(path, '# kai review\n\n' + header + '\n\n' + warnings + redact(body) + (body.endsWith('\n') ? '' : '\n'));
}

async function requestedBatch(
  requested: string[], material: Material, addRequest: (path: string, reason: string) => RequestedFile,
  redact: (text: string) => string, signal: AbortSignal,
) {
  const attached = new Set(material.files.flatMap(({ repoPath }) => repoPath === undefined ? [] : [repoPath]));
  for (const source of [...material.brief.sources, material.guide?.source, material.diffSource, material.previous?.source]) {
    if (source && !outside(material.fileRoot, source)) attached.add(portablePath(relative(material.fileRoot, source)));
  }
  const inDiff = new Set(material.inDiff);
  const batch = [];
  const skipped = [];
  let bytes = 0;
  // Record every request even if the lock or sign-in stops the round during file selection.
  const entries = requested.map(path => ({ path, request: addRequest(path, 'not sent') }));
  for (const { path, request } of entries) {
    signal.throwIfAborted();
    const choice = redact(path) !== path ? { reason: 'looks like a secret' } : material.root
      ? await reviewRequestedAttachment(material.fileRoot, material.target, path, attached, signal, inDiff)
      : { reason: 'not tracked' };
    if ('reason' in choice) request.reason = choice.reason;
    else {
      const { file } = choice;
      if (bytes + file.size > 160 * 1024) request.reason = 'run limit reached; add it with --include';
      else if (batch.length >= 20) request.reason = 'file limit reached';
      else {
        bytes += file.size;
        attached.add(file.path);
        batch.push({ file, request });
        continue;
      }
    }
    skipped.push(request);
  }
  return { batch, skipped };
}

export async function runReview(shared: Omit<SharedOptions, 'maxInput'> & { maxInput?: number }, options: ReviewOptions, runSignal: AbortSignal) {
  const start = performance.now();
  const storage = paths();
  const result = emptyResult(true) as ReviewResult;
  result.base = options.base;

  const lockLost = new AbortController();
  const signal = AbortSignal.any([runSignal, lockLost.signal]);
  let release: (() => Promise<void>) | undefined;
  let auth: Auth | undefined;
  const redact = (text: string) => auth?.http.redact(text) ?? text;
  let output = new Output(shared, redact);
  let progress: ChatRenderer | undefined;
  const warn = (message: string) => {
    message = redact(message);
    result.warnings.push(message);
    progress?.stopSpinner();
    output.event({ type: 'warning', message });
  };
  const requestFailure = (error: unknown) => failure(lockLost.signal.aborted ? lockLost.signal.reason : error, runSignal);
  const epochError = new KaiError('AUTH_REQUIRED', 'The sign-in changed during the review. Run the request again.');

  let data: SiteData | undefined;
  let quota: Quota | undefined;
  let estimate: ReturnType<typeof preflight> | undefined;
  let epoch: Auth['store']['loadedEpoch'];
  let material: Material | undefined;
  let chars = 0;
  let sentChars = 0;
  let swapped = false;
  let stop: KaiError | undefined;
  let accepted: Answer | undefined;
  let latest: Answer | undefined;
  let latestText = '';
  let fileRound: FileRound = 'none';
  const sentMessages: Sent[] = [];
  const requestedFiles: RequestedFile[] = [];

  function addRequest(path: string, reason: string) {
    const request: RequestedFile = { path: redact(path), sent: false, reason };
    requestedFiles.push(request);
    return request;
  }

  function failRound(reason: string, error: KaiError) {
    if (accepted) {
      fileRound = 'kept-first';
      warn("The file round wasn't completed (" + reason + '); this is the first answer.');
    } else {
      fileRound = 'failed';
      stop = error;
    }
  }

  function warnLockLost() {
    if (accepted && lockLost.signal.aborted) {
      const message = failure(lockLost.signal.reason).message;
      if (!result.warnings.includes(redact(message))) warn(message);
    }
  }

  try {
    if (shared.streamJson) throw new KaiError('USAGE', '--stream-json is only available for ask.');
    const config = await loadConfig(storage.configFile);
    output = new Output({ ...shared, theme: config.display.theme }, redact);
    if (!shared.quiet && !shared.json && !shared.streamJson) {
      progress = new ChatRenderer(process, redact, false, false, config.display.theme);
    }
    auth = new Auth(storage, config, keychain, signal, warn);
    const { http, store } = auth;
    // Even local diagnostics can echo a path or option containing a stored secret.
    await store.load(false).catch(() => {});
    const selected = preferences(config, options.profile ?? 'reviewer', {
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.effort === undefined ? {} : { effort: validateEffort(options.effort) }),
      ...(options.maxCost === undefined ? {} : { maxCost: options.maxCost }),
    });
    result.model = selected.model;
    result.effort = selected.effort;
    if (!selected.model.trim()) throw new KaiError('USAGE', 'Model must be a nonempty string.');
    material = await assembleReview(options, process.cwd(), signal, warn, isTerminal());
    result.review.round = material.round;
    const prompt = inlineReview(material, options.maxFindings);
    chars = prompt.length;
    if (shared.maxInput !== undefined) inputGuard(prompt, shared.maxInput, false);
    if (shared.lock) release = await takeLock(storage.lock, shared.lockWait, signal, error => lockLost.abort(error));
    await auth.reload();
    await auth.ensure();
    const discovery = new Discovery(storage.endpoints, http, warn);
    const threads = new Threads(discovery);
    data = new SiteData(discovery);
    const [before, estimates, economy, history] = await allSettledOrThrow([
      data.quota(), data.estimates(), data.economy(), readHistory(storage.history),
    ] as const);
    quota = result.quota.before = before;
    const checked = estimate = preflight({
      quota, estimates, economy, history, model: selected.model, command: 'review',
      pre: { v: 1, textChars: chars, attachments: 0, binaryAttachments: 0,
        ...preSendContext(true, selected.model), autoFiles: !options.noAutoFiles },
      maxCost: selected.maxCost, weeklyCap: selected.weeklyCap, allowSwap: !!options.allowSwap, warn,
      onEstimate: estimated => {
        const sizeWarning = bigReviewWarning(reviewParts(material!), chars, estimated);
        if (sizeWarning) warn(sizeWarning);
      },
    });
    epoch = store.loadedEpoch;
    swapped = checked.swapped;
    result.estimate = resultEstimate(checked);
    preflightWarnings(checked, warn, { goingAhead: !!shared.force || checked.guard.fired.length === 0 });
    enforceBudget(checked, !!shared.force);

    const beforeSend = () => {
      signal.throwIfAborted();
      if (store.loadedEpoch !== epoch) throw epochError;
    };
    const send = async (text: string, thread?: string) => {
      const stream = new ChatStream(event => {
        if (event.type === 'tool') progress?.stopSpinner();
        if (event.type !== 'text') output.event(event);
      }, redact);
      const sent = { stream, startedAt: Date.now(), chars: text.length };
      let error: KaiError | undefined;
      try {
        beforeSend();
        progress?.startSpinner(thread ? 'reviewing requested files' : 'reviewing', true);
        // As in Pass 1, count a failed send once, including all of its HTTP retries.
        sentMessages.push(sent);
        sentChars += text.length;
        await sendChat(http, stream, {
          model: selected.model, effort: selected.effort, prompt: text, thread, web: false, requireAccepted: true, signal,
          // Both sends belong to the review's original sign-in, including HTTP retries.
          beforeSend,
        }, options.timeout);
      } catch (cause) {
        error = requestFailure(cause);
      } finally {
        progress?.stopSpinner();
      }
      const raw = stream.text;
      const parsed = parseReview(raw, options.maxFindings, material!.round);
      const answer = classify(sent, parsed, error);
      latest = answer;
      if (raw) latestText = redact(raw);
      if (answer.kind !== 'send error') for (const message of parsed.warnings) warn(message);
      if (error && answer.kind === 'review' && !runSignal.aborted) warn(error.message);
      if (stream.modelUsed && appearsSwapped(selected.model, stream.modelUsed)) {
        swapped = true;
        warn('The site used ' + stream.modelUsed + ' for a request to ' + selected.model + '.');
      }
      return answer;
    };

    const readMessages = async (thread: string) => {
      try {
        const owned = reservedAnswerIds(sentMessages.slice(0, -1));
        const currentIds = ids(sentMessages.at(-1)!).filter(id => id !== null && !owned.has(id));
        const snapshot = await readUsageSnapshot(readSignal => threads.getMessages(thread, readSignal),
          messages => hasSavedCharge(messages, currentIds), signal);
        const { messages } = snapshot;
        const used = new Set<string>();
        for (const [index, sent] of sentMessages.entries()) {
          const candidates = ids(sent).filter(id => id !== null && !used.has(id));
          // An earlier answer may have disappeared since the first read. Its ID still belongs to that send.
          if (sent.match?.messageId != null) used.add(sent.match.messageId);
          const match = historyTurn(messages, candidates, text => text);
          if (match.messageId !== null) {
            used.add(match.messageId);
            sent.match = match;
            sent.usage = exactUsage(messages, [match.messageId], sent.startedAt, { fallback: false });
          } else if (index === 0 && sentMessages.length === 1) {
            // A timestamp can still find usage for the first send. Later reads must match by ID.
            sent.usage = exactUsage(messages, candidates, sent.startedAt);
          }
        }
        return snapshot;
      } catch (error) {
        warn('Could not read the exact cost: ' + requestFailure(error).message);
      }
    };

    const first = await send(prompt);
    const { stream } = first.sent;
    const thread = stream.threadId || undefined;
    if (stream.accepted) result.files = material.files.map(file => file.label);
    if (first.kind === 'review') accepted = first;
    if (first.kind === 'cut off') {
      warn('The response was truncated (finish reason: length).');
      stop = truncated();
    } else if (first.kind === 'invalid') stop = invalidReview();
    else if (first.kind === 'send error') stop = first.error;
    const firstRead = thread ? await readMessages(thread) : undefined;
    // The file round's read may no longer list the original prompt.
    const user = firstRead?.messages.find(message => message.role === 'user');
    const reviewStart = user ? {
      user: { messageId: user.messageId, createdAt: user.createdAt },
      answerId: first.sent.match?.messageId ?? null,
    } : undefined;

    if ((first.kind === 'review' || first.kind === 'request') && first.parsed.needFiles.length) {
      const requested = first.parsed.needFiles;
      if (options.noAutoFiles) {
        for (const path of requested) addRequest(path, 'automatic file requests disabled');
        if (!accepted) stop = noFilesReview();
      } else if (!thread) {
        fileRound = 'skipped';
        for (const path of requested) addRequest(path, 'no chat ID');
        warn("The site didn't report a chat ID, so the requested files weren't sent.");
        if (!accepted) stop = noFilesReview();
      } else {
        try {
          const { batch, skipped } = await requestedBatch(requested, material, addRequest, redact, signal);
          if (!batch.length) {
            fileRound = 'skipped';
            if (!accepted) stop = noFilesReview();
          } else {
            const names = batch.map(({ file }) => displayPath(file.path));
            const manifest = 'Here are the files you asked for: ' + names.join(', ') + '.' +
              (skipped.length ? ' Not sent: ' + skipped.map(({ path, reason }) => displayPath(path) + ' (' + reason + ')').join(', ') + '.' : '');
            const blocks = batch.map(({ file }) => fileBlock(file.path, file.text));
            const followUp = [manifest, ...blocks, 'Now give the complete updated review as the json block. Do not request more files.'].join('\n\n');
            warn('the reviewer asked for ' + requested.length + (requested.length === 1 ? ' file; sending ' : ' files; sending ') + batch.length);
            const next = await send(followUp, thread);
            if (next.sent.stream.accepted) result.files.push(...names);
            for (const { request } of batch) {
              request.sent = next.sent.stream.accepted;
              request.reason = request.sent ? null : 'send failed';
            }
            // The lookup belongs to the chat we sent to, even if the stream reports a conflicting ID.
            const read = sentMessages.length === 2 ? await readMessages(thread) : undefined;
            // A partial accounting lookup can still update charges, but cannot verify the round.
            const rejected = roundFailure(first, next, read?.cutShort ? undefined : read?.messages, reviewStart);
            if (next.kind === 'review' || next.kind === 'request') {
              for (const path of next.parsed.needFiles) addRequest(path, 'no more file rounds');
            }
            if (rejected) failRound(rejected.reason, rejected.error);
            else {
              fileRound = 'updated';
              accepted = next;
            }
          }
        } catch (cause) {
          const error = requestFailure(cause);
          failRound(error.message, error);
        }
      }
    }
  } catch (cause) {
    const error = requestFailure(cause);
    if (accepted) warn(error.message);
    else stop = error;
  }

  const exitError = () => {
    if (runSignal.aborted) return failure(undefined, runSignal);
    if (!accepted) return stop;
    if (options.failOn !== 'never' && (result.verdict === 'FAIL' ||
        (options.failOn === 'issues' && result.verdict === 'PASS WITH ISSUES'))) {
      return new KaiError('REVIEW_FAIL', 'Review verdict: ' + result.verdict + '.');
    }
  };
  const setError = (error: KaiError | undefined) => {
    result.ok = !error;
    result.error = error ? { code: error.code, message: redact(error.message) } : null;
  };
  const answer = accepted ?? latest;
  const stream = answer?.sent.stream;
  result.text = accepted ? redact(accepted.sent.stream.text) : latestText;
  const thread = sentMessages[0]?.stream.threadId;
  result.threadId = thread ? redact(thread) : null;
  const modelUsed = stream?.modelUsed || (fileRound === 'updated' ? sentMessages[0]?.stream.modelUsed : null);
  result.modelUsed = modelUsed ? redact(modelUsed) : null;
  result.finishReason = stream?.finishReason ? redact(stream.finishReason) : null;
  result.truncated = stream?.finishReason === 'length';
  result.toolCalls = stream?.toolCalls ?? [];
  if (accepted) {
    result.verdict = accepted.parsed.jsonVerdict!;
    result.review = accepted.parsed.review;
  } else if (latest?.kind === 'invalid') {
    // Keep the JSON diagnostic without presenting unaccepted findings as a review.
    result.review.json = latest.parsed.review.json;
  }
  result.review.fileRound = fileRound;
  result.review.requestedFiles = requestedFiles;
  const report = accepted ? redact(renderReview(accepted.parsed)) : result.text;

  try {
    if (sentMessages.length && data && quota) {
      if (!runSignal.aborted) {
        let measurementError: unknown;
        try { await measure(data, quota, result, signal, warn); }
        catch (error) { measurementError = error; }
        if (auth?.store.loadedEpoch !== epoch || lockLost.signal.aborted) {
          result.cost = null;
          warn("The cost couldn't be measured: the sign-in changed or the lock was lost.");
        } else if (measurementError && !runSignal.aborted) {
          warn('Could not measure the settled quota: ' + failure(measurementError).message);
        }
      }
      warnLockLost();
      if (accepted && auth?.store.loadedEpoch !== epoch) warn(epochError.message);

      // A timestamp-only charge cannot be attributed to a distinct send in a multi-send run.
      const usages = sentMessages.map(({ match, usage }) => sentMessages.length > 1 && !match ? null : usage ?? null);
      result.usage = totalUsage(usages);
      if (result.usage) {
        // A subtotal from one turn is insufficient to report a total charge.
        if (usages.some(usage => usage?.usdMicros == null)) {
          result.usage.usd = result.usage.usdMicros = null;
        }
        if (result.usage.modelId !== null) result.usage.modelId = redact(result.usage.modelId);
      }
      const turns = sentMessages.map(({ match, chars }) => ({
        ...(match ? {
          ...match, messageId: match.messageId === null ? null : redact(match.messageId),
          modelId: match.modelId === null ? null : redact(match.modelId),
        } : historyTurn([], [], redact)), chars,
      }));
      result.durationSec = round((performance.now() - start) / 1000);
      const error = exitError();
      try {
        await appendHistory(storage.history, {
          ts: new Date().toISOString(), cmd: 'review', model: redact(result.model!), effort: result.effort!,
          modelUsed: result.modelUsed, threadId: result.threadId, promptChars: sentChars,
          ...historyEstimate(estimate!), fileRound, cost: result.cost, usage: result.usage, durationSec: result.durationSec,
          finishReason: result.finishReason, swapped, ok: !error, sends: turns.length, turns,
          ...(error ? { errorCode: error.code } : {}),
        });
      } catch {
        warn('Could not append to request history.');
      }
      setError(exitError());
      if (options.out && material && (accepted || !runSignal.aborted)) {
        await saveReview(options.out, options, result, chars, material.scope, report, warn, redact, runSignal);
      }
    }
  } finally {
    try { await release?.(); } catch { warn('Could not release the request lock cleanly.'); }
    warnLockLost();
  }

  result.durationSec = round((performance.now() - start) / 1000);
  const error = exitError();
  setError(error);
  if (!shared.json && !shared.streamJson && report) output.event({ type: 'text', delta: report });
  output.finish(result);
  return error?.exitCode ?? 0;
}
