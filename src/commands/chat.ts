import { setTimeout as delay } from 'node:timers/promises';
import { Discovery } from '../api/discovery.js';
import { SiteData } from '../api/data.js';
import { Http } from '../api/http.js';
import { Threads } from '../api/threads.js';
import { SessionStore } from '../auth/cookies.js';
import { keychain } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { ChatInput, type ChatIO } from '../chat/input.js';
import { stagedCount } from '../chat/attachments.js';
import { ChatRenderer } from '../chat/render.js';
import {
  cancellableCommands, chatEstimates, dispatchSlash, mapHistoryModel, matchModel, newestAssistant, parseSlash, sessionTotals,
  showHistory, slashCompleter, withoutCost,
} from '../chat/slash.js';
import { resolvePendingUsage, runTurn, type ChatServices, type ChatState } from '../chat/turn.js';
import { loadConfig, preferences, validateEffort } from '../config.js';
import { allSettledOrThrow, failure, KaiError } from '../errors.js';
import { paths } from '../paths.js';
import { renderEnabled } from '../render/width.js';
import { abortable } from '../util/abortable.js';
import { ChatReferences, parseChatRef } from '../util/chatref.js';
import { historyHasImage } from '../util/conversation.js';
import { potSizes, tuning } from '../util/estimate.js';
import { formatPercent, readHistory } from '../util/history.js';
import type { AskOptions, SharedOptions } from './request.js';

type ChatOptions = Pick<AskOptions, 'model' | 'effort' | 'profile' | 'maxCost' | 'timeout' | 'allowSwap' | 'web' | 'raw' | 'reasoning'> &
  Partial<Pick<SharedOptions, 'json' | 'streamJson' | 'quiet' | 'force' | 'lockWait'>> &
  { select?: string; history?: number; all?: boolean; full?: boolean; positionals?: string[] };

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

async function chatLoop(state: ChatState, deps: ChatServices, options: ChatOptions, signal: AbortSignal) {
  const { render } = deps;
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
    render.diagnostic('Session: ' + sessionTotals(state) + withoutCost(state) +
      (state.threadId ? ' · continue with: kai chat --select ' + state.threadId : ''));
  };
  let finish!: (error?: Error) => void;
  const finished = new Promise<void>((resolve, reject) => {
    finish = error => { void complete(error).then(resolve, reject); };
  });

  const submit = async (line: string) => {
    let command: AbortController | undefined;
    try {
      const parsed = parseSlash(line);
      if (parsed.kind === 'command') {
        let commandSignal = turnSignal;
        if (cancellableCommands.has(parsed.name)) {
          const controller = new AbortController();
          command = controller;
          commandSignal = AbortSignal.any([turnSignal, controller.signal]);
          input.setBusy(true, () => controller.abort());
        } else input.setBusy(true);
        if ((await dispatchSlash(parsed, line, state, deps, !!options.allowSwap, commandSignal)) === 'exit') input.close();
      } else {
        if (render.rendered) render.out('');
        await runTurn(state, parsed.text, {
          ...deps, input, signal: turnSignal, maxInput: 600_000, lockWait: options.lockWait ?? 600,
          timeout: options.timeout, force: !!options.force, allowSwap: !!options.allowSwap,
        });
      }
    } catch (cause) {
      if (command?.signal.aborted && !turnSignal.aborted) render.note('(cancelled)');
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

export async function chatCommand(options: ChatOptions, signal: AbortSignal, io: ChatIO = process, base = process.cwd()) {
  const storage = paths();
  let auth: Auth | undefined;
  let earlyHttp: Http | undefined;
  const redact = (text: string) =>
    (auth?.http ?? (earlyHttp ??= new Http(new SessionStore(storage.session), signal))).redact(text);
  let render: ChatRenderer | undefined;
  const configLoad = loadConfig(storage.configFile);
  try {
    validate(options, io);
    const config = await configLoad;
    render = new ChatRenderer(io, redact, options.quiet, renderEnabled(io.stdout, config.display.markdown, options),
      config.display.theme, options.raw, config.display.longWords);
    const selected = preferences(config, options.profile, {
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.effort !== undefined ? { effort: validateEffort(options.effort) } : {}),
      ...(options.maxCost !== undefined ? { maxCost: options.maxCost } : {}),
      ...(options.web !== undefined ? { web: options.web } : {}),
    });
    if (!selected.model.trim()) throw new KaiError('USAGE', 'Model must be a nonempty string.');

    auth = new Auth(storage, config, keychain, signal, render.warn);
    const discovery = new Discovery(storage.endpoints, auth.http, render.warn);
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
    if (options.select !== undefined) {
      const thread = await refs.resolveChat(options.select);
      const messages = await threads.getMessages(thread.id);
      showHistory(thread, messages, render, options.all ? undefined : options.history ?? 10, !!options.reasoning, options.full);
      threadId = thread.id;
      title = thread.title;
      last = newestAssistant(messages);
      imageStatus = historyHasImage(messages) ? 'yes' : 'no';
    }
    const [quota, rawEstimates, economy, history] = await allSettledOrThrow([
      data.quota(true), data.estimates(), data.economy(), readHistory(storage.history),
    ] as const);
    signal.throwIfAborted();
    const estimates = chatEstimates(rawEstimates, redact);
    let model = selected.model;
    if (last.model && options.model === undefined && options.profile === undefined) {
      const mapped = mapHistoryModel(last.model, estimates);
      if (mapped) model = mapped;
      else render.note("(this chat last used " + last.model + "; that model isn't available now, using " + model + ')');
    }
    model = matchModel(model, estimates, redact, true);

    const { model: _lastUsed, ...context } = last;
    const dailyRemaining = quota.daily.remainingPercent;
    const weeklyRemaining = quota.weekly.remainingPercent;
    const state: ChatState = {
      ...selected, ...context, model, threadId, imageStatus, previousStopped: new Set(), reasoning: !!options.reasoning,
      dailyRemaining, dailyAtStart: dailyRemaining, estimates, economy, count: 0, usdMicros: 0,
      weeklyRemaining, weeklyAtStart: weeklyRemaining, pots: potSizes(history),
      confirmCost: config.chat.confirmCost, budgetNotices: new Set(),
      unknownCost: 0, reloadBeforeTurn: false, pendingUsage: [],
      base, title, staged: [], autopull: config.chat.autopull, lastWritten: null,
    };
    if (options.select !== undefined) render.out('');
    render.out('kai chat · ' + render.safeLine(model) + ' · effort ' + selected.effort + ' · web ' +
      (selected.web ? 'on' : 'off') + ' · today ' + formatPercent(dailyRemaining) + ' left · week ' + formatPercent(weeklyRemaining) + ' left' +
      '\n/help for commands · Enter sends · \\ + Enter for a new line · Ctrl-C stops an answer · Ctrl-D exits\n');
    return await chatLoop(state, { auth, data, discovery, threads, refs, storage, render }, options, signal);
  } catch (cause) {
    const error = failure(cause, signal);
    if (!render) {
      const config = await configLoad.catch(() => undefined);
      render = new ChatRenderer(io, redact, options.quiet, false, config?.display.theme);
    }
    render.diagnostic('kai: ' + error.message, 'error');
    return error.exitCode;
  }
}
