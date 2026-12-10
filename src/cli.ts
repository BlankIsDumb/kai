#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { Http } from './api/http.js';
import { SessionStore } from './auth/cookies.js';
import { createHelpProgram, loadCliTheme } from './cli-help.js';
import { chatCommand } from './commands/chat.js';
import { runCheck, type CheckOptions } from './commands/check.js';
import { configCommand, configHelp } from './commands/config.js';
import { manageCommand } from './commands/manage.js';
import { runRequest, type AskOptions, type SharedOptions } from './commands/request.js';
import { runReview, type ReviewOptions } from './commands/review.js';
import { listCommand, showCommand } from './commands/threads.js';
import { filesCommand, pullCommand } from './commands/workspace.js';
import { failure, KaiError } from './errors.js';
import { diagnostic, emptyCheckResult, emptyResult, Output } from './output.js';
import { paths } from './paths.js';
import { themeStyle, type Theme } from './render/theme.js';
import { tuning } from './util/estimate.js';

function numeric(label: string, min: number, max = Number.MAX_SAFE_INTEGER, integer = false) {
  return (input: string) => {
    const value = Number(input);
    if (!input.trim() || !Number.isFinite(value) || value < min || value > max ||
        (integer && !Number.isInteger(value))) {
      throw new InvalidArgumentError(label + ' must be ' + (integer ? 'an integer' : 'a number') +
        ' between ' + min + ' and ' + max + '.');
    }
    return value;
  };
}

const collect = (value: string, previous: string[] = []) => [...previous, value];
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const run = new AbortController();
const interrupt = () => {
  if (run.signal.aborted) process.exit(130);
  run.abort();
};
process.on('SIGINT', interrupt);

const theme: { value: Theme } = { value: 'default' };
const program = createHelpProgram(theme)
  .name('kai')
  .version(version)
  .description('Unofficial command-line client for KMITL AI chat')
  .showHelpAfterError(false)
  .exitOverride()
  .enablePositionalOptions();

const outputFlags = [
  ['--json', 'print JSON'], ['--stream-json', 'stream NDJSON events for ask'], ['--quiet', 'suppress stderr diagnostics'],
] as const;
for (const [flags, description] of outputFlags) program.option(flags, description);

const lockWaitOption = (description = 'seconds to wait for the request lock') => new Option('--lock-wait <sec>', description)
  .argParser(numeric('Lock wait', 0));

function requestCompatibilityOptions(command: Command, hidden = false, review = false) {
  const maxInput = new Option('--max-input <chars>', 'maximum assembled prompt size')
    .argParser(numeric('Maximum input', 1, undefined, true));
  const lockWait = lockWaitOption();
  if (!hidden) {
    if (!review) maxInput.default(600_000);
    lockWait.default(600);
  }
  for (const option of [maxInput, lockWait, new Option('--no-lock', 'skip the request lock'),
    new Option('--force', 'override the estimated-cost and quota guards')]) {
    command.addOption(hidden ? option.hideHelp() : option);
  }
  return command;
}
requestCompatibilityOptions(program, true);

function sharedOptions(command: Command) {
  const options = command.optsWithGlobals<SharedOptions>();
  // Commander gives globals priority. An explicit command option should take precedence here.
  for (const key of ['maxInput', 'lockWait', 'lock', 'force'] as const) {
    if (command.getOptionValueSource(key) === 'cli') Object.assign(options, { [key]: command.getOptionValue(key) });
  }
  return { ...options, theme: theme.value };
}

function requestOptions(command: Command, mode: 'ask' | 'review' | 'check' = 'ask') {
  return requestCompatibilityOptions(command, false, mode !== 'ask')
    .option('-m, --model <id>', 'requested model')
    .addOption(new Option('-e, --effort <level>', 'reasoning effort').choices(['low', 'medium', 'high']))
    .option('-p, --profile <name>', 'use a config profile')
    .option('--max-cost <pct>', mode !== 'ask' ? "cap the whole " + mode + "'s estimated cost as a percent of a day's allowance"
      : "cap the estimated cost as a percent of a day's allowance", numeric('Max cost', 0))
    .option('--allow-swap', 'permit an Economy Mode swap')
    .option('--timeout <sec>', 'chat stream timeout', numeric('Timeout', 1, 2_147_483, true), 900);
}

requestOptions(program.command('ask [prompt...]').description('Send a prompt and stream the answer'))
  .option('--raw', 'print answer text without terminal formatting')
  .option('--reasoning', 'show model thinking in formatted answers')
  .option('-f, --file <path>', 'upload a file to the workspace (repeatable)', collect)
  .option('--inline', 'paste text attachments into the prompt')
  .option('--thread <chat>', 'continue a chat by id or list number')
  .option('--web', 'enable the web_search tool')
  .option('--no-web', 'disable web search from the selected config')
  .option('--pull <dir>', 'download files written by workspace tools')
  .action(async (words: string[], options: AskOptions, command: Command) => {
    process.exitCode = await runRequest(sharedOptions(command), options, words, run.signal);
  });

requestOptions(program.command('review').description('Check a patch against a brief using the reviewer profile'), 'review')
  .requiredOption('--brief <file>', 'requirements for the review (repeatable: later briefs amend earlier ones; use - for stdin)', collect)
  .option('--guide <file>', 'reviewer guide (use - for stdin)')
  .option('--repo <dir>', 'review the Git repository containing this folder')
  .option('--base <git-ref>', 'review the working tree and untracked files against this ref', 'HEAD')
  .option('--commit <sha>', 'review one commit')
  .option('--range <a>..<b>', 'review changes between two commits')
  .option('--staged', 'review only the staged changes')
  .option('--diff <patch-file>', 'use a supplied patch')
  .option('--path <pathspec>', 'limit the Git scope (repeatable, relative to --repo or the current folder)', collect)
  .option('--include <path>', 'include another working-tree file (repeatable, relative to --repo or the current folder)', collect)
  .option('--diff-only', 'omit full copies of changed files (--include files are still sent)')
  .option('--max-findings <n>', 'maximum number of findings', numeric('Maximum findings', 1, 50, true), 10)
  .option('--previous <file>', 'an earlier review report (kai JSON or Markdown) to check in this round')
  .option('--no-auto-files', 'skip the reviewer’s file round')
  .option('--out <file>', 'save Markdown and a JSON sidecar, or only JSON for a .json path')
  .addOption(new Option('--fail-on <level>', 'which verdicts set exit code 10').choices(['fail', 'issues', 'never']).default('fail'))
  .addHelpText('after', '\n--brief, --guide, --diff, --previous and --out paths are relative to the current folder.')
  .action(async (options: ReviewOptions & { autoFiles?: boolean }, command: Command) => {
    const shared = sharedOptions(command);
    if (shared.streamJson) throw new KaiError('USAGE', '--stream-json is only available for ask.');
    options.baseExplicit = command.getOptionValueSource('base') === 'cli';
    options.noAutoFiles = options.autoFiles === false;
    process.exitCode = await runReview(shared, options, run.signal);
  });

requestOptions(program.command('check').description('Check plans or briefs against the Git working tree'), 'check')
  .argument('<document...>', 'documents in reading order (use - for stdin)')
  .option('--guide <file>', 'settled decisions and focus areas (use - for stdin)')
  .option('--repo <dir>', 'check the Git repository containing this folder')
  .option('--include <path>', 'include another working-tree file (repeatable, relative to --repo or the current folder)', collect)
  .option('--no-named-files', 'skip files named in the documents and guide')
  .option('--rounds <n>', 'maximum number of follow-up messages', numeric('Rounds', 0, 20, true), tuning.check.maxRounds)
  .option('--previous <file>', 'an earlier check report (kai JSON or Markdown) to follow up')
  .option('--max-findings <n>', 'maximum number of findings', numeric('Maximum findings', 1, 50, true), 20)
  .option('--out <file>', 'save Markdown and a JSON sidecar, or only JSON for a .json path')
  .addOption(new Option('--fail-on <level>', 'which verdicts set exit code 10').choices(['not-ready', 'notes', 'never']).default('not-ready'))
  .addHelpText('after', '\nDocument, --guide, --previous and --out paths are relative to the current folder.\nDefault profile: reviewer.')
  .action(async (documents: string[], options: CheckOptions, command: Command) => {
    const shared = sharedOptions(command);
    if (shared.streamJson) throw new KaiError('USAGE', '--stream-json is only available for ask.');
    process.exitCode = await runCheck(shared, options, documents, run.signal);
  });

program.command('chat').description('Open an interactive chat (new, or --select an existing one)')
  .option('--raw', 'use the plain chat prompt and print answers without terminal formatting')
  .option('--line', 'use the line interface (the plain prompt) instead of the full one')
  .option('--reasoning', 'show model reasoning')
  .allowExcessArguments(true) // The action supplies chat's own positional-argument diagnostic.
  .option('--select <chat>', 'open a chat by id or last-list number')
  .option('--history <n>', 'number of recent messages (default: 10)', numeric('History', 1, 500, true))
  .option('--all', 'show every message')
  .option('--full', 'disable text truncation')
  .option('-m, --model <id>', 'starting model id or unique substring')
  .addOption(new Option('-e, --effort <level>', 'reasoning effort').choices(['low', 'medium', 'high']))
  .option('-p, --profile <name>', 'use a config profile')
  .option('--web', 'enable the web_search tool')
  .option('--no-web', 'disable web search from the selected config')
  .option('--max-cost <pct>', "cap the estimated cost per message as a percent of a day's allowance", numeric('Max cost', 0))
  .option('--allow-swap', 'permit an Economy Mode swap')
  .option('--force', 'skip the budget guard and cost confirmation')
  .addOption(lockWaitOption().default(600))
  .option('--timeout <sec>', 'chat stream timeout per message', numeric('Timeout', 1, 2_147_483, true), 900)
  .action(async (options: Parameters<typeof chatCommand>[0], command: Command) => {
    process.exitCode = await chatCommand({ ...options, ...sharedOptions(command), positionals: command.args }, run.signal);
  });

function rejectStreamJson(command: Command) {
  return command.hook('preAction', (_command, action) => {
    if (action.optsWithGlobals().streamJson) throw new KaiError('USAGE', '--stream-json is only available for ask.');
  });
}

rejectStreamJson(program.command('list').description('List your recent chats'))
  .option('--limit <n>', 'maximum chats to show', numeric('Limit', 1, 100, true), 20)
  .option('--more', 'show the next page of the last list')
  .option('--search <text>', 'search chat titles')
  .action(async (_options: unknown, command: Command) => {
    process.exitCode = await listCommand(command.optsWithGlobals<Parameters<typeof listCommand>[0]>(), run.signal);
  });

rejectStreamJson(program.command('show <chat>').description("Print a chat's history"))
  .option('--raw', 'print history without terminal formatting')
  .addOption(new Option('--history <n>', 'number of recent messages').argParser(numeric('History', 1, 500, true))
    .default(10).conflicts('all'))
  .option('--all', 'show every message')
  .option('--full', 'disable text truncation')
  .option('--reasoning', 'include model reasoning')
  .action(async (ref: string, _options: unknown, command: Command) => {
    process.exitCode = await showCommand(ref, command.optsWithGlobals<Parameters<typeof showCommand>[1]>(), run.signal);
  });

rejectStreamJson(program.command('files <chat>').description("List a chat's workspace files"))
  .action(async (ref: string, _options: unknown, command: Command) => {
    process.exitCode = await filesCommand(ref, command.optsWithGlobals<Parameters<typeof filesCommand>[1]>(), run.signal);
  });

rejectStreamJson(program.command('pull <chat> [paths...]').description("Save files from a chat's workspace"))
  .option('--to <dir>', 'download directly into this directory')
  .option('--all', 'download every latest workspace file')
  .action(async (ref: string, names: string[], _options: unknown, command: Command) => {
    process.exitCode = await pullCommand(ref, names, command.optsWithGlobals<Parameters<typeof pullCommand>[2]>(), run.signal);
  });

function manage(command: Command) {
  return command.action(async (_options: unknown, cmd: Command) => {
    const options = cmd.optsWithGlobals<Parameters<typeof manageCommand>[1]>();
    if (cmd.getOptionValueSource('lockWait') === 'cli') options.lockWait = cmd.getOptionValue('lockWait');
    if (options.streamJson) throw new KaiError('USAGE', '--stream-json is only available for ask.');
    process.exitCode = await manageCommand(cmd.name(), options, run.signal);
  });
}

manage(program.command('login').description('Sign in to your university account')
  .option('--save', 'save credentials to the OS keychain')
  .option('--browser', 'use Playwright as a fallback')
  .option('--headed', 'show the browser'));
manage(program.command('logout').description('Clear local session cookies')
  // The default stays out of Commander so a global --lock-wait still applies; manage() falls back to 600.
  .addOption(lockWaitOption('seconds to wait for the request lock (default: 600)'))
  .option('--forget', 'also remove saved credentials'));
manage(program.command('status').description('Check your session and show local paths'));
manage(program.command('quota').description("Show today's allowance, weekly reserve and combined quota"));
manage(program.command('models').description('List model costs')
  .addOption(new Option('--sort <order>', 'sort rows').choices(['cost', 'name']).default('name')));
manage(program.command('doctor').description('Check local setup and site compatibility')
  .option('--rediscover', 'force rediscovery of server functions'));

const config = program.command('config').description('View or change user preferences')
  .enablePositionalOptions(false)
  .hook('preAction', (_config, command) => {
    if (command.optsWithGlobals().streamJson) throw new KaiError('USAGE', '--stream-json is only available for ask.');
  });
const configJson = () => config.optsWithGlobals<{ json?: boolean }>().json === true;
const runConfig = async (options: Parameters<typeof configCommand>[0]) => {
  process.exitCode = await configCommand(options, configJson(), run.signal);
};
config.action(() => runConfig({ action: 'overview' }));
config.command('get <key>').description('Read a dot-path value')
  .action((key: string) => runConfig({ action: 'get', key }));
config.command('set <key> <value>').description('Set a dot-path value, accepting JSON or a string')
  .addHelpText('after', () => '\n' + configHelp())
  .action((key: string, value: string) => runConfig({ action: 'set', key, value }));
config.command('list').description('Print the effective config')
  .action(() => runConfig({ action: 'list' }));
config.command('keys').description('Show supported keys, values and defaults')
  .action(() => runConfig({ action: 'keys' }));
config.command('unset <key>').description('Reset a setting or remove a profile')
  .action((key: string) => runConfig({ action: 'unset', key }));
config.command('edit').description('Change preferences in an interactive menu')
  .action(() => runConfig({ action: 'edit' }));

// Positional parsing leaves options after the verb to that command. Keep output flags
// available there too, with their help coming from the global options only.
for (const command of program.commands) {
  for (const [flags, description] of outputFlags) command.addOption(new Option(flags, description).hideHelp());
}

const args = process.argv.slice(2);

function commandBeforeParseError(flags: string[]) {
  // Invalid global options can throw before Commander populates program.args.
  for (let index = 0; index < flags.length; index++) {
    const arg = flags[index]!;
    if (!arg.startsWith('-')) return arg;
    if (program.options.some(option => option.required && (option.long === arg || option.short === arg))) index++;
  }
}

try {
  theme.value = await loadCliTheme(paths().configFile);
  if (args.length === 0) program.outputHelp();
  else await program.parseAsync(process.argv);
} catch (cause) {
  if (!(cause instanceof CommanderError && cause.exitCode === 0)) {
    // Commander can reject before an action runs. Preserve machine output even for parse-time errors.
    const flags = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined);
    const output = new Output({
      json: flags.includes('--json'), streamJson: flags.includes('--stream-json'), quiet: flags.includes('--quiet'),
      theme: theme.value,
    });
    let error = cause instanceof CommanderError ? new KaiError('USAGE', cause.message.replace(/^error: /, ''))
      : failure(cause, run.signal);
    const command = program.args[0] ?? commandBeforeParseError(flags);
    // Any error can echo user input (an option value, a key, an operand), sometimes before a command creates its
    // HTTP client. Redact every one against the known secrets, whichever command was meant.
    {
      const session = new SessionStore(paths().session);
      await session.load(false).catch(() => {});
      error = new KaiError(error.code, new Http(session, run.signal).redact(error.message));
    }
    if (command === 'chat') {
      // Chat usage errors are human-readable even if the rejected flags request JSON.
      diagnostic('kai: ' + error.message, themeStyle(theme.value, process.stderr).error);
    } else if (command === 'ask' || command === 'review' || command === 'check') {
      const result = command === 'check' ? emptyCheckResult() : emptyResult(command === 'review');
      result.error = { code: error.code, message: error.message };
      output.finish(result);
    } else {
      output.fail(error);
    }
    process.exitCode = error.exitCode;
  }
} finally {
  process.off('SIGINT', interrupt);
}
