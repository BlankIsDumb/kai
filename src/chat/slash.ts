import type { Completer } from 'node:readline';
import type { Economy, Estimates } from '../api/data.js';
import type { Message } from '../api/threads.js';
import { economySwapMessage } from '../commands/request.js';
import { printRows } from '../commands/threads.js';
import { efforts, type Effort } from '../config.js';
import { allSettledOrThrow, KaiError } from '../errors.js';
import { renderHistory } from '../render/history.js';
import { quotaLines } from '../render/quota.js';
import { newChatList, parseChatRef, readListSnapshot } from '../util/chatref.js';
import { formatUsd } from '../util/history.js';
import { resolvePendingUsage, type ChatServices, type ChatState } from './turn.js';

const descriptions = {
  help: 'Show commands and keys.',
  model: 'Show or change the model.',
  effort: 'Show or set low, medium or high reasoning effort.',
  web: 'Toggle web search or set it on or off.',
  quota: 'Refresh and show quota and Economy Mode.',
  cost: 'Show session costs and refresh the remaining budget.',
  history: 'Show the last 10 messages, or specify a count.',
  list: 'List recent chats, show more, or search titles.',
  select: 'Switch to a chat by id or list number.',
  new: 'Start a new chat with the current settings.',
  exit: 'Exit the session.',
  quit: 'Exit the session.',
};

type SlashCommand = { kind: 'command'; name: string; args: string[] };
type SlashInput = SlashCommand | { kind: 'message'; text: string };

export function parseSlash(line: string): SlashInput {
  const start = line.trimStart();
  if (!start.startsWith('/')) return { kind: 'message', text: line };
  if (start.startsWith('//')) return { kind: 'message', text: start.slice(1) };
  const [name = '', ...args] = start.slice(1).trimEnd().split(/\s+/);
  return { kind: 'command', name: name.toLowerCase(), args };
}

const safeModelId = (id: string, redact: (text: string) => string) =>
  /^[A-Za-z0-9][A-Za-z0-9._\/:-]{0,127}$/.test(id) && redact(id) === id;

export function chatEstimates(estimates: Estimates, redact: (text: string) => string): Estimates {
  return Object.fromEntries(Object.entries(estimates).filter(([id]) => safeModelId(id, redact)));
}

export function slashCompleter(models: () => string[], redact = (text: string) => text): Completer {
  return line => {
    const query = /^\/model[ \t]+(\S*)$/i.exec(line);
    if (query) {
      const partial = query[1]!;
      const prefix = line.slice(0, line.length - partial.length);
      return [models().filter(id => id.toLowerCase().startsWith(partial.toLowerCase()) && safeModelId(id, redact)).sort()
        .map(id => prefix + id), line];
    }
    return [line.startsWith('/') ? Object.keys(descriptions).map(name => '/' + name)
      .filter(name => name.startsWith(line.toLowerCase())) : [], line];
  };
}

export function matchModel(text: string, estimates: Estimates, redact: (text: string) => string, starting = false) {
  if (Object.hasOwn(estimates, text) && safeModelId(text, redact)) return text;
  const ids = Object.keys(estimates).filter(id => safeModelId(id, redact)).sort();
  const matches = ids.filter(id => id.toLowerCase().includes(text.toLowerCase()));
  if (matches.length === 1) return matches[0]!;
  if (matches.length) throw new KaiError('USAGE', '"' + text + '" matches several models: ' + matches.join(', ') + '.');
  if (starting) throw new KaiError('USAGE', 'Unknown model. Valid ids: ' + ids.join(', '));
  throw new KaiError('USAGE', 'No model matches "' + text + '". Type /model to list them.');
}

export function mapHistoryModel(model: string, estimates: Estimates) {
  const unprefixed = model.slice(model.lastIndexOf('/') + 1);
  return [model, unprefixed, unprefixed.replaceAll('.', '-')].find(id => Object.hasOwn(estimates, id));
}

export function newestAssistant(messages: Message[]) {
  let metadata: Message['metadata'];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'assistant') continue;
    metadata = message.metadata;
    break;
  }
  return {
    model: metadata?.modelId ?? null,
    contextTokens: (metadata?.promptTokens ?? 0) + (metadata?.completionTokens ?? 0),
  };
}

export function showHistory(
  thread: Parameters<typeof renderHistory>[0], messages: Message[], render: ChatServices['render'],
  limit: number | undefined, full?: boolean,
) {
  render.out(renderHistory(thread, messages, { limit, full, style: render.style, redact: render.redact }).join('\n'));
}

export function sessionTotals(state: ChatState) {
  return state.count + (state.count === 1 ? ' message' : ' messages') + ' · ' + formatUsd(state.usdMicros / 1e6);
}

export function withoutCost(state: ChatState) {
  return state.unknownCost ? ' · ' + state.unknownCost + ' without exact cost' : '';
}

function usage(syntax: string): never {
  throw new KaiError('USAGE', 'Usage: ' + syntax);
}

function modelList(estimates: Estimates, economy: Economy | undefined, model: string) {
  const entries = Object.entries(estimates).sort(([a, left], [b, right]) =>
    left.weeklyPercentPer100kTokens - right.weeklyPercentPer100kTokens || a.localeCompare(b));
  const width = Math.max(5, ...entries.map(([id]) => id.length)) + 2;
  return ['  ' + 'Model'.padEnd(width) + '%week/100k', ...entries.map(([id, estimate]) =>
    (id === model ? '* ' : '  ') + id.padEnd(width) + estimate.weeklyPercentPer100kTokens +
    (economySwapMessage(economy, id) ? ' (economy blocked)' : ''))].join('\n');
}

async function listChats(args: string[], line: string, deps: ChatServices) {
  const { auth, refs, storage, render } = deps;
  const more = args.length === 1 && args[0] === '--more';
  const search = args[0] === '--search' ? /^\s*\/list\s+--search\s+([\s\S]+)$/i.exec(line)?.[1]?.trim() : undefined;
  if (args.length && !more && !search) usage('/list [--more | --search <text>]');
  const previous = more ? await readListSnapshot(storage.listCache) : undefined;
  if (more && !previous?.cache) throw new KaiError('USAGE', 'Run kai list first.');
  const state = previous?.cache ?? newChatList(search);
  if (state.isDone) {
    render.out('No more chats.');
    return;
  }
  await auth.ensure();
  const page = await refs.pageList(state, 10, previous);
  if (page.rows.length) printRows(page.rows, text => render.safeLine(text), text => render.io.stdout.write(text),
    render.io.stdout.columns ?? 100);
  else render.out(more ? 'No more chats.' : search
    ? 'No chats match ' + JSON.stringify(render.redact(search)) + '.' : 'No chats yet.');
  if (page.more && page.cacheUpdated && !render.quiet) render.note('More: kai list --more');
  if (!page.cacheUpdated) render.warn('The chat list changed while loading more. The cache was not updated.');
}

export async function dispatchSlash(
  command: SlashCommand, line: string, state: ChatState, deps: ChatServices, allowSwap: boolean, signal: AbortSignal,
) {
  const { name, args } = command;
  const { auth, data, threads, refs, render } = deps;
  const arg = args[0];
  const noArgs = () => { if (args.length) usage('/' + name); };
  const say = (text: string) => render.out(render.safeLine(text));
  switch (name) {
    case 'help': {
      noArgs();
      const commands = Object.entries(descriptions);
      const width = Math.max(...commands.map(([verb]) => verb.length + 1)) + 2;
      render.out(commands.map(([verb, description]) => ('/' + verb).padEnd(width) + description).join('\n') +
        '\nEnter sends · \\ at line end continues · Ctrl-C stops an answer or clears the line · Ctrl-D or /exit quits' +
        '\nUse // for a literal slash.');
      return;
    }
    case 'model': {
      if (args.length > 1) usage('/model [<id>]');
      if (arg === undefined) {
        say('Model: ' + state.model);
        const estimates = chatEstimates(state.estimates, render.redact);
        render.out(modelList(estimates, state.economy, state.model).split('\n').map(text => render.safeLine(text)).join('\n'));
        return;
      }
      const id = matchModel(arg, state.estimates, render.redact);
      const swap = economySwapMessage(state.economy, id);
      if (swap && !allowSwap) throw new KaiError('MODEL_SWAP', swap);
      state.model = id;
      say('Model: ' + id + ' (≈' + state.estimates[id]!.weeklyPercentPer100kTokens + '% of the week per 100k tokens)');
      return;
    }
    case 'effort':
      if (args.length > 1 || (arg !== undefined && !efforts.includes(arg as Effort))) usage('/effort [low|medium|high]');
      if (arg !== undefined) state.effort = arg as Effort;
      say('Effort: ' + state.effort);
      return;
    case 'web':
      if (args.length > 1 || (arg !== undefined && arg !== 'on' && arg !== 'off')) usage('/web [on|off]');
      state.web = arg === undefined ? !state.web : arg === 'on';
      say('Web search: ' + (state.web ? 'on' : 'off'));
      return;
    case 'quota': {
      noArgs();
      await auth.ensure();
      const [quota, economy] = await allSettledOrThrow([data.quota(true), data.economy()] as const);
      state.economy = economy;
      state.dailyRemaining = quota.daily.remainingPercent;
      for (const row of quotaLines(quota, economy)) say(row);
      return;
    }
    case 'cost': {
      noArgs();
      await resolvePendingUsage(state, threads, signal);
      await auth.ensure();
      state.dailyRemaining = (await data.quota(true)).daily.remainingPercent;
      say('This session: ' + sessionTotals(state) + ' (≈' + (state.usdMicros / 10_000).toFixed(2) +
        '% of today) · today ' + state.dailyRemaining.toFixed(1) + '% left (was ' + state.dailyAtStart.toFixed(1) +
        '%)' + withoutCost(state));
      return;
    }
    case 'history': {
      const limit = arg === undefined ? 10 : /^\d+$/.test(arg) ? Number(arg) : 0;
      if (args.length > 1 || limit < 1 || limit > 500) usage('/history [1–500]');
      if (!state.threadId) {
        say('Nothing to show yet; this chat has no messages.');
        return;
      }
      await auth.ensure();
      const thread = await refs.verifyThread(state.threadId);
      showHistory(thread, await threads.getMessages(thread.id), render, limit);
      return;
    }
    case 'list':
      await listChats(args, line, deps);
      return;
    case 'select': {
      if (args.length !== 1) usage('/select <chat>');
      parseChatRef(arg!, render.redact);
      await auth.ensure();
      const thread = await refs.resolveChat(arg!);
      const messages = await threads.getMessages(thread.id);
      showHistory(thread, messages, render, 10);
      const last = newestAssistant(messages);
      state.threadId = thread.id;
      state.contextTokens = last.contextTokens;
      if (last.model) {
        const model = mapHistoryModel(last.model, state.estimates) ?? last.model;
        if (model !== state.model) render.note('(this chat last used ' + model + '; still using ' +
          state.model + ', /model to switch)');
      }
      return;
    }
    case 'new':
      noArgs();
      state.threadId = null;
      state.contextTokens = 0;
      say('New chat.');
      return;
    case 'exit': case 'quit':
      noArgs();
      return 'exit';
    default:
      throw new KaiError('USAGE', 'Unknown command /' + name + '. Type /help.');
  }
}
