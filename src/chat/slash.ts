import type { Completer } from 'node:readline';
import type { Economy, Estimates } from '../api/data.js';
import type { Message } from '../api/threads.js';
import { economySwapMessage } from '../commands/request.js';
import { printRows } from '../commands/threads.js';
import { efforts, updateConfig, type Effort } from '../config.js';
import { allSettledOrThrow, KaiError } from '../errors.js';
import { renderHistory } from '../render/history.js';
import { quotaLines } from '../render/quota.js';
import { span, type Row } from '../render/width.js';
import { abortable } from '../util/abortable.js';
import { newChatList, parseChatRef, readListSnapshot } from '../util/chatref.js';
import { historyHasImage, newestAssistant, unknownContext } from '../util/conversation.js';
import { modelAliases } from '../util/estimate.js';
import { formatPercent, formatUsd } from '../util/history.js';
import { emptyAnswer, lastWrittenFiles, namedVersions, savedLine, saveWorkspace, titleForPull, workspaceLines } from '../util/workspace.js';
import { completeAttachment, detachPaths, pathArgs, stagePaths } from './attachments.js';
import { clipboardText, copyClipboard } from './clipboard.js';
import { answerBlocks, copySource, lastAnswerFrom } from './last-answer.js';
import { resolvePendingUsage, type ChatServices, type ChatState } from './turn.js';
import type { ChatUI } from './ui.js';

// The key line of /help in the full interface (line mode keeps its own).
const fullKeys = [
  ['Enter', 'Send a message or queue one during an answer.'],
  ['New line', 'Ctrl+J, Shift+Enter where supported, or \\ then Enter.'],
  ['Esc', 'Close suggestions or press twice to stop an answer.'],
  ['Ctrl+C', 'Clear the box or press twice on an empty box to stop or exit.'],
  ['Ctrl+D', 'Exit when the box is empty and nothing is running.'],
  ['Tab', 'Open or move through suggestions.'],
  ['@', 'Complete a local path to attach.'],
  ['//', 'Start a message with a literal slash.'],
];

export const descriptions = {
  help: 'Show commands and keys.',
  model: 'Show or change the model.',
  effort: 'Show or set low, medium or high reasoning effort.',
  thinking: "Show or hide the model's thinking, or show its last reasoning.",
  web: 'Toggle web search or set it on or off.',
  cost: 'Show session costs and refresh both quota pots.',
  copy: 'Copy the last answer or one of its code blocks.',
  retry: 'Send the last submitted message again.',
  history: 'Show the last 10 messages, or specify a count.',
  attach: 'Stage local files or folders for the next message.',
  detach: 'Remove staged attachments.',
  pull: 'Save files from the last answer or workspace.',
  files: "List this chat's workspace files.",
  autopull: 'Show or save the automatic download setting.',
  list: 'List recent chats, show more, or search titles.',
  select: 'Switch to a chat by id or list number.',
  new: 'Start a new chat with the current settings.',
  clear: 'Clear the screen. The chat itself is kept.',
  exit: 'Exit the session.',
};

const details: Record<keyof typeof descriptions | 'reasoning' | 'quit', [string, string]> = {
  help: ['/help [command] shows commands and keys or details for one command.', 'Example: /help pull'],
  model: ['/model [id or substring] lists estimates and selects a model when given an id or unique match.', 'Example: /model luna'],
  effort: ['/effort [low|medium|high] shows or sets reasoning effort for this session.', 'Example: /effort high'],
  thinking: ['/thinking [on|off|last] shows or sets thinking display, or prints the last answer’s reasoning.', 'Example: /thinking last'],
  reasoning: ['/reasoning [on|off] is an alias for /thinking.', 'Example: /thinking on'],
  web: ['/web [on|off] toggles web search without an argument or sets it explicitly.', 'Example: /web off'],
  cost: ['/cost shows this session’s spending and refreshes both quota pots. It takes no arguments.', 'Example: /cost'],
  copy: ['/copy [n] copies the last answer or code block n (numbered from 1).', 'Example: /copy 1'],
  retry: ['/retry sends the last submitted message again with its accepted attachments.', 'Example: /retry'],
  history: ['/history [n] shows the last n messages (1–500, default 10).', 'Example: /history 25'],
  attach: ['/attach [paths…] stages files or tracked folders. With no paths it lists staged files and sizes.', 'Example: /attach "project notes.md" src'],
  detach: ['/detach <path> | --all removes a staged path (including its folder expansion) or clears the list.', 'Example: /detach --all'],
  pull: ['/pull [--to <dir>] [paths…] saves last-answer files or the latest versions of named workspace files.', 'Example: /pull --to output report.md'],
  files: ['/files lists workspace versions, sizes, kinds, sources and update times. It takes no arguments.', 'Example: /files'],
  autopull: ['/autopull [on|off] shows or saves whether chat automatically downloads files after each answer.', 'Example: /autopull on'],
  list: ['/list [--more | --search <text>] lists recent chats, loads the next page or searches titles.', 'Example: /list --search project notes'],
  select: ['/select <chat> switches to the specified chat id or list number and shows its recent history.', 'Example: /select 2'],
  new: ['/new opens a fresh chat with the current settings. It takes no arguments.', 'Example: /new'],
  clear: ["/clear moves the screen into the terminal's scrollback and keeps the chat. It needs the full interface.",
    'Example: /clear'],
  exit: ['/exit leaves chat and prints session costs. It takes no arguments.', 'Example: /exit'],
  quit: ['/quit leaves chat and prints session costs. It takes no arguments.', 'Example: /quit'],
};

type SlashCommand = { kind: 'command'; name: string; args: string[] };
type SlashInput = SlashCommand | { kind: 'message'; text: string };

export const cancellableCommands = new Set(['files', 'pull', 'list', 'select', 'history', 'cost', 'copy']);

export function parseSlash(line: string): SlashInput {
  const start = line.trimStart();
  if (!start.startsWith('/')) return { kind: 'message', text: line };
  if (start.startsWith('//')) return { kind: 'message', text: start.slice(1) };
  const [verb = '', ...words] = start.slice(1).trimEnd().split(/\s+/);
  const name = verb.toLowerCase();
  const args = name === 'attach' || name === 'detach' || name === 'pull' ? pathArgs(start.slice(verb.length + 1)) : words;
  return { kind: 'command', name, args };
}

const safeModelId = (id: string, redact: (text: string) => string) =>
  /^[A-Za-z0-9][A-Za-z0-9._\/:-]{0,127}$/.test(id) && redact(id) === id;

export function chatEstimates(estimates: Estimates, redact: (text: string) => string): Estimates {
  return Object.fromEntries(Object.entries(estimates).filter(([id]) => safeModelId(id, redact)));
}

export function slashCompleter(
  models: () => string[], redact = (text: string) => text, state?: Pick<ChatState, 'base' | 'staged'>,
): Completer {
  return line => {
    const query = /^\/model[ \t]+(\S*)$/i.exec(line);
    if (query) {
      const partial = query[1]!;
      const prefix = line.slice(0, line.length - partial.length);
      return [models().filter(id => id.toLowerCase().startsWith(partial.toLowerCase()) && safeModelId(id, redact)).sort()
        .map(id => prefix + id), line];
    }
    if (state) {
      const hits = completeAttachment(line, state.base, state.staged, redact);
      if (hits) return [hits, line];
    }
    return [line.startsWith('/') ? [...Object.keys(descriptions), 'quit'].map(name => '/' + name)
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
  return modelAliases(model).find(id => Object.hasOwn(estimates, id));
}

export { newestAssistant } from '../util/conversation.js';

export function showHistory(
  thread: Parameters<typeof renderHistory>[0], messages: Message[], ui: ChatUI,
  limit: number | undefined, reasoning: boolean, full?: boolean,
) {
  ui.history(thread, messages, limit, reasoning, full);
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

export function retryRefusal(state: ChatState) {
  if (state.staged.length) return 'Send or /detach the staged files first.';
  if (!state.lastSent) return 'Nothing to retry yet.';
}

export function retryRecord(command: SlashCommand, state: ChatState) {
  if (command.args.length) usage('/retry');
  const refusal = retryRefusal(state);
  if (refusal) throw new KaiError('USAGE', refusal);
  return state.lastSent!;
}

function modelList(estimates: Estimates, economy: Economy | undefined, model: string) {
  const entries = Object.entries(estimates).sort(([a, left], [b, right]) =>
    left.weeklyPercentPer100kTokens - right.weeklyPercentPer100kTokens || a.localeCompare(b));
  const width = Math.max(5, ...entries.map(([id]) => id.length)) + 2;
  return ['  ' + 'Model'.padEnd(width) + '%week/100k', ...entries.map(([id, estimate]) =>
    (id === model ? '* ' : '  ') + id.padEnd(width) + estimate.weeklyPercentPer100kTokens +
    (economySwapMessage(economy, id) ? ' (economy blocked)' : ''))].join('\n');
}

async function listChats(args: string[], line: string, deps: ChatServices, signal: AbortSignal) {
  const { auth, refs, storage, ui: render } = deps;
  const more = args.length === 1 && args[0] === '--more';
  const search = args[0] === '--search' ? /^\s*\/list\s+--search\s+([\s\S]+)$/i.exec(line)?.[1]?.trim() : undefined;
  if (args.length && !more && !search) usage('/list [--more | --search <text>]');
  const previous = more ? await abortable(readListSnapshot(storage.listCache), signal) : undefined;
  if (more && !previous?.cache) throw new KaiError('USAGE', 'Run kai list first.');
  const state = previous?.cache ?? newChatList(search);
  if (state.isDone) {
    render.out('No more chats.');
    return;
  }
  await abortable(auth.ensure(signal), signal);
  const page = await abortable(refs.pageList(state, 10, previous, false, signal), signal);
  if (page.rows.length) printRows(page.rows, text => render.safeLine(text), text => render.write(text), render.columns());
  else render.out(more ? 'No more chats.' : search
    ? 'No chats match ' + JSON.stringify(render.redact(search)) + '.' : 'No chats yet.');
  if (page.more && page.cacheUpdated && !render.quiet) render.note('More: kai list --more');
  if (!page.cacheUpdated) render.warn('The chat list changed while loading more. The cache was not updated.');
}

export async function dispatchSlash(
  command: SlashCommand, line: string, state: ChatState, deps: ChatServices, allowSwap: boolean, signal: AbortSignal,
): Promise<'exit' | Row[] | undefined | void> {
  const { name, args } = command;
  const { auth, data, threads, refs, ui: render } = deps;
  const arg = args[0];
  const noArgs = () => { if (args.length) usage('/' + name); };
  const say = (text: string) => render.out(render.safeLine(text));
  // A setting that changed or was shown: the same line in line mode, a notice in the full interface.
  const setting = (text: string, saved = false) => render.setting(text, saved);
  const wait = <T>(promise: Promise<T>) => abortable(promise, signal);
  switch (name) {
    case 'help': {
      if (args.length > 1) usage('/help [command]');
      if (arg !== undefined) {
        const command = arg.replace(/^\//, '').toLowerCase();
        if (!Object.hasOwn(details, command)) say('No help for /' + command + '. Type /help.');
        else {
          const rows = details[command as keyof typeof details];
          if (render.mode === 'full') return rows.map(text => [span(text)]);
          render.out(rows.join('\n'));
        }
        return;
      }
      const commands = Object.entries(descriptions);
      const fileCommands = new Set(['attach', 'detach', 'pull', 'files', 'autopull']);
      const row = ([verb, description]: [string, string]) => ('/' + verb).padEnd(Math.max(10, verb.length + 2)) + description;
      if (render.mode === 'full') return [
        ...commands.sort(([a], [b]) => a.localeCompare(b)).map(item => [span(row(item))]), [],
        ...fullKeys.map(([key, detail]) => [span(key!.padEnd(10), 'user'), span(detail!)]),
      ];
      commands.push(['quit', descriptions.exit]);
      const keys = 'Enter sends · \\ at line end continues · Ctrl-C stops an answer or clears the line · Ctrl-D or /exit quits';
      render.out(commands.filter(([verb]) => !fileCommands.has(verb)).map(row).join('\n') +
        '\n' + keys +
        '\nUse // for a literal slash.\n\n' + commands.filter(([verb]) => fileCommands.has(verb)).map(row).join('\n') +
        '\n/help <command> for details.');
      return;
    }
    case 'attach':
      await stagePaths(state.base, args, state.staged, render, signal);
      return;
    case 'detach':
      if (!args.length) usage('/detach <path> | --all');
      await detachPaths(state.base, args, state.staged, render);
      return;
    case 'autopull': {
      if (args.length > 1 || (arg !== undefined && arg !== 'on' && arg !== 'off')) usage('/autopull [on|off]');
      if (arg === undefined) {
        setting('Autopull: ' + (state.autopull ? 'on' : 'off'));
      } else {
        const autopull = arg === 'on';
        await updateConfig(deps.storage.configFile, config => { config.chat.autopull = autopull; });
        state.autopull = autopull;
        setting('Autopull: ' + arg + ' (saved; applies to future kai chat sessions)', true);
      }
      return;
    }
    case 'files':
      noArgs();
      if (!state.threadId) say('No chat yet; nothing in the workspace.');
      else {
        await wait(auth.ensure(signal));
        const files = await wait(threads.listWorkspace(state.threadId, signal));
        state.workspaceSeen ??= new Map();
        for (const file of files) state.workspaceSeen.set(file.path, file);
        render.out(workspaceLines(files, text => render.safeLine(text)).join('\n'));
      }
      return;
    case 'pull': {
      const to = arg === '--to' ? args[1] : undefined;
      const paths = arg === '--to' ? args.slice(2) : args;
      if ((arg === '--to' && (!to || to.startsWith('--'))) || paths.includes('--to')) usage('/pull [--to <dir>] [paths…]');
      const id = state.threadId;
      if (!id) {
        if (paths.length) throw new KaiError('USAGE', 'No workspace file named ' + paths[0] + '. Use /files.');
        say(emptyAnswer);
        return;
      }
      await wait(auth.ensure(signal));
      const files = paths.length ? namedVersions(await wait(threads.listWorkspace(id, signal)), paths)
        : state.lastWritten ?? lastWrittenFiles(await wait(threads.getMessages(id, signal)));
      if (!files.length) {
        say(emptyAnswer);
        return;
      }
      if (to === undefined && !state.title) state.title = await wait(titleForPull(threads, id, signal));
      await wait(saveWorkspace(threads, files, { base: state.base, id, title: state.title, to },
        message => { if (!signal.aborted) render.warn(message); },
        file => { if (!signal.aborted) render.note(savedLine(file)); }, signal));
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
      setting('Model: ' + id + ' (≈' + state.estimates[id]!.weeklyPercentPer100kTokens + '% of the week per 100k tokens)');
      return;
    }
    case 'effort':
      if (args.length > 1 || (arg !== undefined && !efforts.includes(arg as Effort))) usage('/effort [low|medium|high]');
      if (arg !== undefined) state.effort = arg as Effort;
      setting('Effort: ' + state.effort);
      return;
    case 'thinking': case 'reasoning':
      if (name === 'thinking' && args.length === 1 && arg === 'last') {
        const reasoning = state.lastAnswer?.reasoning;
        if (reasoning?.length) render.thinkingLast(reasoning);
        else say('No thinking in the last answer.');
        return;
      }
      if (args.length > 1 || (arg !== undefined && arg !== 'on' && arg !== 'off')) {
        usage(name === 'thinking' ? '/thinking [on|off|last]' : '/reasoning [on|off]');
      }
      if (arg !== undefined) state.reasoning = arg === 'on';
      setting('Thinking: ' + (state.reasoning ? 'on' : 'off'));
      return;
    case 'copy': {
      const answer = state.lastAnswer;
      if (!answer?.text) { setting('Nothing to copy yet.'); return; }
      const width = render.width();
      const key = auth.http.redactionKey();
      let text: string;
      let success = 'Copied the last answer';
      if (arg === undefined) text = copySource(answer, render.redact, width, key).source;
      else {
        const blocks = answerBlocks(answer, render.redact, width, key);
        if (args.length !== 1 || !/^\d+$/u.test(arg) || Number(arg) < 1) usage('/copy [1–' + blocks.length + ']');
        const block = blocks[Number(arg) - 1];
        if (!block) { setting('No code block ' + arg + ' in the last answer.'); return; }
        text = clipboardText(block.text, render.redact);
        success = 'Copied code block ' + Number(arg) + ' (' + (block.language ? block.language + ', ' : '') +
          block.lines + (block.lines === 1 ? ' line)' : ' lines)');
      }
      if (!text) { setting('Nothing to copy yet.'); return; }
      const unavailable = await copyClipboard(text, signal);
      if (!unavailable) setting(success);
      else if (render.mode === 'full') setting(render.terminalClipboard(text));
      else setting('Could not copy: ' + unavailable);
      return;
    }
    case 'web': {
      if (args.length > 1 || (arg !== undefined && arg !== 'on' && arg !== 'off')) usage('/web [on|off]');
      const enabled = arg === undefined ? !state.web : arg === 'on';
      if (state.web !== enabled) state.lastAnswerAt = null;
      state.web = enabled;
      setting('Web search: ' + (state.web ? 'on' : 'off'));
      return;
    }
    case 'quota':
      throw new KaiError('USAGE', 'Unknown command /quota. Did you mean /cost?');
    case 'cost': {
      noArgs();
      if (render.mode === 'full') render.activity('reading quota');
      await wait(resolvePendingUsage(state, threads, signal));
      await wait(auth.ensure(signal));
      const [quota, economy] = await wait(allSettledOrThrow([data.quota(true, signal), data.economy(signal, true)] as const));
      state.economy = economy;
      state.dailyRemaining = quota.daily.remainingPercent;
      state.weeklyRemaining = quota.weekly.remainingPercent;
      const dayShare = formatPercent(state.usdMicros / 1e6 / state.pots.dailyUsd * 100);
      const quotaText = quotaLines(quota, economy);
      if (render.mode === 'full') {
        const limits = [
          ['Today', quota.daily, state.dailyAtStart], ['Week', quota.weekly, state.weeklyAtStart],
          ['Total', quota.combined, state.totalAtStart],
        ] as const;
        const bars = limits.map(([name, bucket, start], index): Row => {
          const bars = Math.max(0, Math.min(20, Math.round(bucket.remainingPercent / 5)));
          const reset = quotaText[index]!.split(' · resets ')[1];
          return [span(name.padEnd(14), 'heading'), span('█'.repeat(bars), 'user'), span('░'.repeat(20 - bars), 'frame'),
            span('  ' + formatPercent(bucket.remainingPercent) + ' left'),
            span(' · was ' + formatPercent(start) + ' at the start · refills ' + reset, 'dim')];
        });
        return [[span('This session  ', 'heading'), span(sessionTotals(state).replace(/\$([\d.]+)/u, '$1 USD')),
          span(' · ≈' + dayShare + ' of a day · ' + state.tokens + ' tokens' + withoutCost(state), 'dim')], [], ...bars,
          [], [span('Economy Mode  ', 'heading'), span(render.safeLine(quotaText[4]!.slice('Economy Mode: '.length)))],
          [span(quotaText[3]!, 'dim')]];
      }
      say('This session: ' + sessionTotals(state) + ' (≈' + dayShare +
        ' of a day) · today ' + formatPercent(state.dailyRemaining) + ' left (was ' + formatPercent(state.dailyAtStart) +
        ') · week ' + formatPercent(state.weeklyRemaining) + ' left (was ' + formatPercent(state.weeklyAtStart) +
        ')' + withoutCost(state));
      for (const row of quotaText) say(row);
      return;
    }
    case 'history': {
      const limit = arg === undefined ? 10 : /^\d+$/.test(arg) ? Number(arg) : 0;
      if (args.length > 1 || limit < 1 || limit > 500) usage('/history [1–500]');
      if (!state.threadId) {
        say('Nothing to show yet; this chat has no messages.');
        return;
      }
      await wait(auth.ensure(signal));
      const thread = await wait(refs.verifyThread(state.threadId, signal));
      showHistory(thread, await wait(threads.getMessages(thread.id, signal)), render, limit, state.reasoning);
      return;
    }
    case 'list':
      await listChats(args, line, deps, signal);
      return;
    case 'select': {
      if (args.length !== 1) usage('/select <chat>');
      parseChatRef(arg!, render.redact);
      await wait(auth.ensure(signal));
      const thread = await wait(refs.resolveChat(arg!, signal));
      const messages = await wait(threads.getMessages(thread.id, signal));
      showHistory(thread, messages, render, 10, state.reasoning);
      const last = newestAssistant(messages);
      state.threadId = thread.id;
      state.title = thread.title;
      state.lastWritten = lastWrittenFiles(messages);
      state.lastAnswer = lastAnswerFrom(messages);
      state.workspaceSeen?.clear();
      const { model: lastModelUsed, ...context } = last;
      Object.assign(state, context, { imageStatus: historyHasImage(messages) ? 'yes' : 'no' });
      if (lastModelUsed) {
        const model = mapHistoryModel(lastModelUsed, state.estimates) ?? lastModelUsed;
        if (model !== state.model) render.note('(this chat last used ' + model + '; still using ' +
          state.model + ', /model to switch)');
      }
      return;
    }
    case 'new':
      noArgs();
      state.threadId = null;
      state.title = '';
      state.lastWritten = null;
      state.lastAnswer = undefined;
      state.workspaceSeen?.clear();
      Object.assign(state, unknownContext, { imageStatus: 'no' });
      setting('New chat.');
      return;
    case 'clear':
      noArgs();
      if (render.mode === 'full') {
        render.clearScreen();
        setting('Cleared');
      } else say('/clear needs the full interface');
      return;
    case 'exit': case 'quit':
      noArgs();
      return 'exit';
    default:
      throw new KaiError('USAGE', 'Unknown command /' + name + '. Type /help.');
  }
}
