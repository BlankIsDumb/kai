import { Discovery } from '../api/discovery.js';
import { SiteData } from '../api/data.js';
import { Http } from '../api/http.js';
import { Threads } from '../api/threads.js';
import { SessionStore } from '../auth/cookies.js';
import { keychain } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { ChatInput, type ChatIO } from '../chat/input.js';
import { ChatRenderer } from '../chat/render.js';
import {
  dispatchSlash, mapHistoryModel, matchModel, newestAssistant, parseSlash, sessionTotals,
  showHistory, slashCompleter, withoutCost,
} from '../chat/slash.js';
import { runTurn, type ChatServices, type ChatState } from '../chat/turn.js';
import { loadConfig, preferences, validateEffort } from '../config.js';
import { allSettledOrThrow, failure, KaiError } from '../errors.js';
import { paths } from '../paths.js';
import { ChatReferences, parseChatRef } from '../util/chatref.js';
import type { AskOptions, SharedOptions } from './request.js';

type ChatOptions = Pick<AskOptions, 'model' | 'effort' | 'profile' | 'maxCost' | 'timeout' | 'allowSwap' | 'web'> &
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
  const closed = new AbortController();
  const turnSignal = AbortSignal.any([signal, closed.signal]);
  let pending: Promise<void> | undefined;

  const prompt = () => render.style.dim(render.safeLine(state.model) + ' · ' + state.effort +
    (state.web ? ' · web' : '') + (Number.isFinite(state.dailyRemaining) ? ' · ' + Math.round(state.dailyRemaining) + '%' : '') +
    ' ') + render.style.bold('› ');
  let finish!: (error?: Error) => void;
  const finished = new Promise<void>((resolve, reject) => {
    finish = error => {
      if (closed.signal.aborted) return;
      closed.abort();
      render.stopSpinner();
      if (error) reject(error);
      else {
        if (!signal.aborted) {
          render.diagnostic('Session: ' + sessionTotals(state) + withoutCost(state) +
            (state.threadId ? ' · continue with: kai chat --select ' + state.threadId : ''));
        }
        resolve();
      }
    };
  });

  const submit = async (line: string) => {
    const parsed = parseSlash(line);
    try {
      if (parsed.kind === 'command') {
        input.setBusy(true);
        if ((await dispatchSlash(parsed, line, state, deps, !!options.allowSwap)) === 'exit') input.close();
      } else {
        await runTurn(state, parsed.text, {
          ...deps, input, signal: turnSignal, maxInput: 600_000, lockWait: options.lockWait ?? 600,
          timeout: options.timeout, force: !!options.force, allowSwap: !!options.allowSwap,
        });
      }
    } catch (cause) {
      if (!turnSignal.aborted) {
        const error = failure(cause);
        render.diagnostic('kai: ' + error.message);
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
    prompt, dim: render.style.dim, completer: slashCompleter(() => Object.keys(state.estimates)),
    close: finish,
    submit: line => {
      // Exact-usage reads continue after busy mode ends. Keep the next turn behind that accounting.
      if (pending || turnSignal.aborted) return;
      pending = submit(line).then(() => {
        pending = undefined;
        input.prompt();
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
    await pending;
    signal.throwIfAborted();
    return 0;
  } finally {
    signal.removeEventListener('abort', interrupt);
    input.close();
  }
}

export async function chatCommand(options: ChatOptions, signal: AbortSignal, io: ChatIO = process) {
  const storage = paths();
  let auth: Auth | undefined;
  let earlyHttp: Http | undefined;
  const redact = (text: string) =>
    (auth?.http ?? (earlyHttp ??= new Http(new SessionStore(storage.session), signal))).redact(text);
  const render = new ChatRenderer(io, redact, options.quiet);
  try {
    validate(options, io);
    const config = await loadConfig(storage.configFile);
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
    let last = { model: null as string | null, contextTokens: 0 };
    if (options.select !== undefined) {
      const thread = await refs.resolveChat(options.select);
      const messages = await threads.getMessages(thread.id);
      showHistory(thread, messages, render, options.all ? undefined : options.history ?? 10, options.full);
      threadId = thread.id;
      last = newestAssistant(messages);
    }
    const [quota, estimates, economy] = await allSettledOrThrow([data.quota(true), data.estimates(), data.economy()] as const);
    signal.throwIfAborted();
    let model = selected.model;
    if (last.model && options.model === undefined && options.profile === undefined) {
      const mapped = mapHistoryModel(last.model, estimates);
      if (mapped) model = mapped;
      else render.note("(this chat last used " + last.model + "; that model isn't available now, using " + model + ')');
    }
    model = matchModel(model, estimates, true);

    const dailyRemaining = quota.daily.remainingPercent;
    const state: ChatState = {
      ...selected, model, threadId, contextTokens: last.contextTokens, previousStopped: new Set(),
      dailyRemaining, dailyAtStart: dailyRemaining, estimates, economy, count: 0, usdMicros: 0,
      unknownCost: 0, reloadBeforeTurn: false,
    };
    render.out('kai chat · ' + render.safeLine(model) + ' · effort ' + selected.effort + ' · web ' +
      (selected.web ? 'on' : 'off') + ' · today ' + dailyRemaining.toFixed(1) + '% left' +
      '\n/help for commands · Enter sends · Ctrl-C stops an answer · Ctrl-D exits\n');
    return await chatLoop(state, { auth, data, threads, refs, storage, render }, options, signal);
  } catch (cause) {
    const error = failure(cause, signal);
    render.diagnostic('kai: ' + error.message);
    return error.exitCode;
  }
}
