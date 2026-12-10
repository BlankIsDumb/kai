import { setTimeout as delay } from 'node:timers/promises';
import { Discovery } from '../api/discovery.js';
import { SiteData } from '../api/data.js';
import { Http } from '../api/http.js';
import type { Message, Thread } from '../api/threads.js';
import { Threads } from '../api/threads.js';
import { SessionStore } from '../auth/cookies.js';
import { keychain } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { ChatInput, type ChatIO } from '../chat/input.js';
import { stagedCount } from '../chat/attachments.js';
import { ChatRenderer } from '../chat/render.js';
import { ScreenUI } from '../chat/screen-ui.js';
import {
  cancellableCommands, chatEstimates, dispatchSlash, mapHistoryModel, matchModel, newestAssistant, parseSlash, sessionTotals,
  retryRecord, showHistory, slashCompleter, withoutCost,
} from '../chat/slash.js';
import { resolvePendingUsage, runTurn, type ChatServices, type ChatState, type RetryRecord } from '../chat/turn.js';
import { LineUI, type ChatUI } from '../chat/ui.js';
import { loadConfig, preferences, validateEffort, type Config } from '../config.js';
import { allSettledOrThrow, failure, KaiError } from '../errors.js';
import { paths } from '../paths.js';
import { unquote } from '../render/markdown.js';
import { renderEnabled, type Row } from '../render/width.js';
import { submissionOf, type Submission } from '../tui/editor.js';
import { abortable } from '../util/abortable.js';
import { ChatReferences, parseChatRef } from '../util/chatref.js';
import { lastWrittenFiles } from '../util/workspace.js';
import { lastAnswerFrom } from '../chat/last-answer.js';
import { historyHasImage } from '../util/conversation.js';
import { potSizes, tuning } from '../util/estimate.js';
import { formatPercent, readHistory } from '../util/history.js';
import type { AskOptions, SharedOptions } from './request.js';

type ChatOptions = Pick<AskOptions, 'model' | 'effort' | 'profile' | 'maxCost' | 'timeout' | 'allowSwap' | 'web' | 'raw' | 'reasoning'> &
  Partial<Pick<SharedOptions, 'json' | 'streamJson' | 'quiet' | 'force' | 'lockWait'>> &
  { select?: string; history?: number; all?: boolean; full?: boolean; positionals?: string[]; line?: boolean } &
  // Internal (not a CLI flag): tests choose the interface explicitly; it wins over everything else.
  { ui?: 'line' | 'full' };

function validate(options: ChatOptions, io: ChatIO) {
  if (options.json || options.streamJson) {
    throw new KaiError('USAGE', 'kai chat is interactive; use kai ask --json for scripts.');
  }
  if (options.select === undefined && (options.history !== undefined || options.all || options.full)) {
    throw new KaiError('USAGE', '--history, --all and --full need --select.');
  }
  if (options.history !== undefined && options.all) throw new KaiError('USAGE', 'Choose either --history or --all.');
  if (options.positionals?.length) {
    throw new KaiError('USAGE', 'kai chat takes no arguments. Use kai ask "…" for a one-shot question, or --select <chat> to open a chat.');
  }
  if (!io.stdin.isTTY || !io.stdout.isTTY) {
    throw new KaiError('USAGE', 'kai chat needs an interactive terminal; use kai ask for scripts and agents.');
  }
}

/**
 * Line mode with --line, --raw, display.markdown off, TERM=dumb, or a viewport under 40 columns or 8 rows;
 * otherwise chat.ui. NO_COLOR doesn't change the mode.
 */
export function chatMode(options: Pick<ChatOptions, 'line' | 'raw' | 'ui'>, config: Pick<Config, 'chat' | 'display'>,
  terminal: { columns?: number; rows?: number }, env: NodeJS.ProcessEnv = process.env): 'line' | 'full' {
  if (options.ui) return options.ui;
  if (options.line || options.raw || !config.display.markdown || env.TERM === 'dumb') return 'line';
  if ((terminal.columns ?? 80) < 40 || (terminal.rows ?? 24) < 8) return 'line';
  return config.chat.ui;
}

async function chatLoop(state: ChatState, deps: ChatServices, options: ChatOptions, signal: AbortSignal, ui: LineUI) {
  const { render } = ui;
  const failed = new AbortController();
  const turnSignal = AbortSignal.any([signal, failed.signal]);
  let pending: Promise<void> | undefined;
  let closing = false;

  const status = (model = state.model) => model + ' · ' + state.effort +
    (state.web ? ' · web' : '') + (state.staged.length ? ' · +' + stagedCount(state.staged.length) : '') +
    (Number.isFinite(state.dailyRemaining) ? ' · ' + Math.round(state.dailyRemaining) + '%' : '') +
    (state.dailyRemaining < tuning.dailyLowPct ? ' · week ' + Math.round(state.weeklyRemaining) + '%' : '');
  const prompt = () => render.rendered ? render.terminalStyle.user('▌') + ' '
    : render.terminalStyle.dim(status(render.safeLine(state.model)) + ' ') + render.terminalStyle.bold('› ');
  const complete = async (error?: Error) => {
    closing = true;
    if (error) failed.abort(error);
    render.stopSpinner();
    const active = pending;
    if (active) {
      try {
        await abortable(active, signal);
      } catch (cause) {
        if (!signal.aborted) throw cause;
        // SIGINT has already cancelled the turn. Bound the remaining cleanup wait.
        const timer = new AbortController();
        try { await Promise.race([active, delay(2000, undefined, { signal: timer.signal })]); }
        finally { timer.abort(); }
      }
    }
    if (error) throw error;
    if (signal.aborted) return;
    await resolvePendingUsage(state, deps.threads, signal);
    if (signal.aborted) return;
    ui.session('Session: ' + sessionTotals(state) + withoutCost(state) +
      (state.threadId ? ' · continue with: kai chat --select ' + state.threadId : ''));
  };
  let finish!: (error?: Error) => void;
  const finished = new Promise<void>((resolve, reject) => {
    finish = error => { void complete(error).then(resolve, reject); };
  });

  const submit = async (line: string) => {
    let command: AbortController | undefined;
    let copying = false;
    try {
      const parsed = parseSlash(line);
      if (parsed.kind === 'command' && parsed.name !== 'retry') {
        copying = parsed.name === 'copy';
        let commandSignal = turnSignal;
        if (cancellableCommands.has(parsed.name)) {
          const controller = new AbortController();
          command = controller;
          commandSignal = AbortSignal.any([turnSignal, controller.signal]);
          input.setBusy(true, () => controller.abort());
        } else input.setBusy(true);
        if ((await dispatchSlash(parsed, line, state, deps, !!options.allowSwap, commandSignal)) === 'exit') input.close();
      } else {
        const replay = parsed.kind === 'command' ? retryRecord(parsed, state) : undefined;
        if (render.rendered) render.out('');
        await runTurn(state, parsed.kind === 'message' ? parsed.text : replay!.prompt, {
          ...deps, signal: turnSignal, maxInput: 600_000, lockWait: options.lockWait ?? 600,
          timeout: options.timeout, force: !!options.force, allowSwap: !!options.allowSwap,
          replay, submission: replay?.submission ?? submissionOf([{ kind: 'text', text: line }]),
        });
      }
    } catch (cause) {
      if (command?.signal.aborted && !turnSignal.aborted) {
        if (copying) ui.setting('(cancelled)');
        else render.note('(cancelled)');
      }
      else if (!turnSignal.aborted) {
        const error = failure(cause);
        render.diagnostic('kai: ' + error.message, 'error');
        if (error.code === 'AUTH_REQUIRED' || error.code === 'AUTH_BAD_CREDENTIALS') {
          state.reloadBeforeTurn = true;
          render.diagnostic('Sign in from another terminal (kai login), then send again.');
        }
      }
    } finally {
      input.setBusy(false);
    }
  };

  const input = new ChatInput(render.io, {
    prompt, status: render.rendered ? () => render.status(status()) : undefined,
    dim: render.terminalStyle.dim, stderrDim: render.stderrStyle.dim,
    completer: slashCompleter(() => Object.keys(state.estimates), render.redact, state),
    close: finish,
    submit: line => {
      if (closing || pending || turnSignal.aborted) return;
      pending = submit(line).then(() => {
        pending = undefined;
        if (!closing) input.prompt();
      }).catch(error => input.close(error instanceof Error ? error : new Error('Chat input failed.')));
    },
  });
  ui.input = input;
  const interrupt = () => input.close();
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    if (signal.aborted) interrupt();
    else {
      try { input.start(); } catch (error) {
        input.close(error instanceof Error ? error : new Error('Chat input failed.'));
      }
    }
    await finished;
    signal.throwIfAborted();
    return 0;
  } finally {
    signal.removeEventListener('abort', interrupt);
    input.close();
  }
}

type Settled = { restoreOwn: boolean; drain: boolean; submission?: Submission; panel?: Row[] };

// The full interface's dispatcher: one submission at a time, at most one queued behind it.
async function fullLoop(state: ChatState, deps: ChatServices, options: ChatOptions, signal: AbortSignal, ui: ScreenUI) {
  const failed = new AbortController();
  const turnSignal = AbortSignal.any([signal, failed.signal]);
  let pending: Promise<void> | undefined;
  let closing = false;

  const complete = async (error?: Error) => {
    closing = true;
    ui.beginClosing();
    if (error) failed.abort(error);
    ui.endActivity();
    const active = pending;
    if (active) {
      try {
        await abortable(active, signal);
      } catch (cause) {
        if (!signal.aborted) throw cause;
        // SIGINT has already cancelled the turn. Bound the remaining cleanup wait.
        const timer = new AbortController();
        try { await Promise.race([active, delay(2000, undefined, { signal: timer.signal })]); }
        finally { timer.abort(); }
      }
    }
    if (error) throw error;
    if (signal.aborted) return;
    await resolvePendingUsage(state, deps.threads, signal);
    if (signal.aborted) return;
    ui.session('Session: ' + sessionTotals(state) + withoutCost(state) +
      (state.threadId ? ' · continue with: kai chat --select ' + state.threadId : ''));
  };
  let finishing = false;
  let finish!: (error?: Error) => void;
  const finished = new Promise<void>((resolve, reject) => {
    finish = error => {
      if (finishing) return;
      finishing = true;
      void complete(error).then(resolve, reject);
    };
  });

  const report = (cause: unknown, command?: AbortController) => {
    if (command?.signal.aborted && !turnSignal.aborted) ui.note('(cancelled)');
    else if (!turnSignal.aborted) {
      const error = failure(cause);
      ui.diagnostic('kai: ' + error.message, 'error');
      if (error.code === 'AUTH_REQUIRED' || error.code === 'AUTH_BAD_CREDENTIALS') {
        state.reloadBeforeTurn = true;
        ui.diagnostic('Sign in from another terminal (kai login), then send again.');
      }
    }
  };

  const run = async (submission: Submission): Promise<Settled> => {
    const parsed = parseSlash(submission.text);
    if (parsed.kind === 'command' && parsed.name !== 'retry') {
      // Every slash command is phase `command` until it settles.
      let command: AbortController | undefined;
      const cancellable = cancellableCommands.has(parsed.name);
      try {
        let commandSignal = turnSignal;
        if (cancellable) {
          const controller = new AbortController();
          command = controller;
          commandSignal = AbortSignal.any([turnSignal, controller.signal]);
          ui.setBusy(true, () => controller.abort());
        } else ui.setBusy(true);
        ui.commandPhase(parsed.name, cancellable);
        const result = await dispatchSlash(parsed, submission.text, state, deps, !!options.allowSwap, commandSignal);
        if (result === 'exit') finish();
        return { restoreOwn: false, drain: !commandSignal.aborted, panel: Array.isArray(result) ? result : undefined };
      } catch (cause) {
        if (parsed.name === 'copy' && command?.signal.aborted && !turnSignal.aborted) ui.setting('(cancelled)');
        else report(cause, command);
        return { restoreOwn: false, drain: false };
      } finally {
        ui.endActivity();
        ui.setBusy(false);
      }
    }
    let replay: RetryRecord | undefined;
    if (parsed.kind === 'command') {
      try { replay = retryRecord(parsed, state); }
      catch (cause) { report(cause); return { restoreOwn: false, drain: false }; }
    }
    const message = replay?.submission ?? submission;
    const outcome = { sent: false };
    ui.setPhase('preparing');
    ui.pending(message);
    try {
      const result = await runTurn(state, parsed.kind === 'message' ? parsed.text : replay!.prompt, {
        ...deps, signal: turnSignal, outcome, maxInput: 600_000, lockWait: options.lockWait ?? 600,
        timeout: options.timeout, force: !!options.force, allowSwap: !!options.allowSwap,
        replay, submission: message,
      });
      if (!result.sent) return { restoreOwn: true, drain: false, submission: message };
      // A sent turn that returned normally and wasn't stopped lets the queue drain.
      return { restoreOwn: false, drain: !result.stopped };
    } catch (cause) {
      report(cause);
      // A turn that threw after its POST keeps its user row and accounting; only one that sent nothing goes back.
      return { restoreOwn: !outcome.sent, drain: false, submission: message };
    } finally {
      ui.pending(undefined);
      ui.setBusy(false);
    }
  };

  const dispatch = (submission: Submission) => {
    if (closing || pending || turnSignal.aborted) return;
    const settle = async () => {
      try {
        return await run(submission);
      } finally {
        ui.setPhase(closing ? 'closing' : 'idle');
      }
    };
    pending = settle().then(settled => {
      pending = undefined;
      if (closing || signal.aborted || turnSignal.aborted) return;
      const queued = ui.takeQueued();
      const restore: Submission[] = [];
      if (settled.restoreOwn) restore.push(settled.submission ?? submission);
      if (queued && !settled.drain) restore.push(queued);
      // One owner restores: A (not sent), then the queued B, before the current buffer C.
      ui.restore(restore, !!queued && !settled.drain);
      if (settled.panel) ui.showPanel(settled.panel, !!queued && settled.drain);
      if (queued && settled.drain) dispatch(queued);
    }).catch(error => finish(error instanceof Error ? error : new Error('Chat input failed.')));
  };

  ui.onSubmit = submission => dispatch(submission);
  ui.onExit = () => finish();
  ui.onError = error => finish(error);
  // Input ended: closing aborts what is running, in any phase; nothing is sent after it.
  ui.onEof = () => {
    ui.interruptCurrent();
    ui.beginClosing();
    finish();
  };
  const interrupt = () => {
    ui.beginClosing();
    finish();
  };
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    if (signal.aborted) interrupt();
    await finished;
    signal.throwIfAborted();
    return 0;
  } finally {
    signal.removeEventListener('abort', interrupt);
  }
}

async function runFull(ui: ScreenUI, state: ChatState, deps: ChatServices, options: ChatOptions, signal: AbortSignal,
  selected: { thread: Thread; messages: Message[] } | undefined) {
  ui.attach(state, deps.storage.listCache);
  // Everything after taking the screen runs inside this try/finally, which always runs the close sequence.
  ui.start();
  try {
    const title = state.title.trim() ? unquote(state.title) : 'new chat';
    ui.header('kai chat · ' + title + ' · ' + state.model + ' · effort ' + state.effort + ' · web ' + (state.web ? 'on' : 'off'));
    if (selected) {
      ui.out('');
      showHistory(selected.thread, selected.messages, ui, options.all ? undefined : options.history ?? 10,
        !!options.reasoning, options.full);
    }
    ui.ready();
    return await fullLoop(state, deps, options, signal, ui);
  } catch (cause) {
    const error = failure(cause, signal);
    try { ui.diagnostic('kai: ' + error.message, 'error'); } catch { /* The close sequence still runs. */ }
    return error.exitCode;
  } finally {
    ui.close();
  }
}

export async function chatCommand(options: ChatOptions, signal: AbortSignal, io: ChatIO = process, base = process.cwd()) {
  const storage = paths();
  let auth: Auth | undefined;
  let earlyHttp: Http | undefined;
  const redact = (text: string) =>
    (auth?.http ?? (earlyHttp ??= new Http(new SessionStore(storage.session), signal))).redact(text);
  let render: ChatRenderer | undefined;
  let screen: ScreenUI | undefined;
  const configLoad = loadConfig(storage.configFile);
  try {
    validate(options, io);
    const config = await configLoad;
    render = new ChatRenderer(io, redact, options.quiet, renderEnabled(io.stdout, config.display.markdown, options),
      config.display.theme, options.raw, config.display.longWords);
    if (chatMode(options, config, io.stdout) === 'full') {
      screen = new ScreenUI(io, { redact, quiet: options.quiet, theme: config.display.theme,
        longWords: config.display.longWords, widthSetting: config.display.width,
        redactOverlap: (text, from, to) => auth?.http.redactionOverlaps(text, from, to) ?? false,
        redactHasLineBreak: () => auth?.http.redactionHasLineBreak() ?? false,
        redactionKey: () => auth?.http.redactionKey() });
    }
    const ui: ChatUI = screen ?? new LineUI(render);
    const selected = preferences(config, options.profile, {
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.effort !== undefined ? { effort: validateEffort(options.effort) } : {}),
      ...(options.maxCost !== undefined ? { maxCost: options.maxCost } : {}),
      ...(options.web !== undefined ? { web: options.web } : {}),
    });
    if (!selected.model.trim()) throw new KaiError('USAGE', 'Model must be a nonempty string.');

    auth = new Auth(storage, config, keychain, signal, ui.warn);
    const discovery = new Discovery(storage.endpoints, auth.http, ui.warn);
    const data = new SiteData(discovery);
    const threads = new Threads(discovery);
    const refs = new ChatReferences(threads, storage.listCache, redact);
    await auth.load();
    if (options.select !== undefined) parseChatRef(options.select, redact);
    await auth.ensure();

    let threadId: string | null = null;
    let title = '';
    let last = newestAssistant([]);
    let imageStatus: ChatState['imageStatus'] = 'no';
    let history: { thread: Thread; messages: Message[] } | undefined;
    let lastWritten: ChatState['lastWritten'] = null;
    let lastAnswer: ChatState['lastAnswer'];
    if (options.select !== undefined) {
      const thread = await refs.resolveChat(options.select);
      const messages = await threads.getMessages(thread.id);
      lastWritten = lastWrittenFiles(messages);
      lastAnswer = lastAnswerFrom(messages);
      // The full interface shows the history after taking the screen; line mode shows it now.
      if (screen) history = { thread, messages };
      else showHistory(thread, messages, ui, options.all ? undefined : options.history ?? 10, !!options.reasoning, options.full);
      threadId = thread.id;
      title = thread.title;
      last = newestAssistant(messages);
      imageStatus = historyHasImage(messages) ? 'yes' : 'no';
    }
    const [quota, rawEstimates, economy, requestHistory] = await allSettledOrThrow([
      data.quota(true), data.estimates(), data.economy(), readHistory(storage.history),
    ] as const);
    signal.throwIfAborted();
    const estimates = chatEstimates(rawEstimates, redact);
    let model = selected.model;
    if (last.model && options.model === undefined && options.profile === undefined) {
      const mapped = mapHistoryModel(last.model, estimates);
      if (mapped) model = mapped;
      else ui.note("(this chat last used " + last.model + "; that model isn't available now, using " + model + ')');
    }
    model = matchModel(model, estimates, redact, true);

    const { model: _lastUsed, ...context } = last;
    const dailyRemaining = quota.daily.remainingPercent;
    const weeklyRemaining = quota.weekly.remainingPercent;
    const state: ChatState = {
      ...selected, ...context, model, threadId, imageStatus, previousStopped: new Set(), reasoning: !!options.reasoning,
      dailyRemaining, dailyAtStart: dailyRemaining, estimates, economy, count: 0, usdMicros: 0,
      weeklyRemaining, weeklyAtStart: weeklyRemaining, totalAtStart: quota.combined.remainingPercent, pots: potSizes(requestHistory),
      confirmCost: config.chat.confirmCost, budgetNotices: new Set(),
      unknownCost: 0, tokens: 0, reloadBeforeTurn: false, pendingUsage: [],
      base, title, staged: [], autopull: config.chat.autopull, lastWritten, lastAnswer,
    };
    const deps: ChatServices = { auth, data, discovery, threads, refs, storage, ui };
    if (screen) return await runFull(screen, state, deps, options, signal, history);
    if (options.select !== undefined) render.out('');
    render.out('kai chat · ' + render.safeLine(model) + ' · effort ' + selected.effort + ' · web ' +
      (selected.web ? 'on' : 'off') + ' · today ' + formatPercent(dailyRemaining) + ' left · week ' + formatPercent(weeklyRemaining) + ' left' +
      '\n/help for commands · Enter sends · \\ + Enter for a new line · Ctrl-C stops an answer · Ctrl-D exits\n');
    return await chatLoop(state, deps, options, signal, ui as LineUI);
  } catch (cause) {
    const error = failure(cause, signal);
    // Errors before the full interface is up go to stderr as today, after any rows it was holding.
    screen?.abandon();
    if (!render) {
      const config = await configLoad.catch(() => undefined);
      render = new ChatRenderer(io, redact, options.quiet, false, config?.display.theme);
    }
    render.diagnostic('kai: ' + error.message, 'error');
    return error.exitCode;
  }
}
