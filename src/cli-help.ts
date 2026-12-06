import { Command, Help } from 'commander';
import { loadConfig } from './config.js';
import { hasColor, themeStyle, type ColorStream, type Theme } from './render/theme.js';

export async function loadCliTheme(configFile: string): Promise<Theme> {
  try { return (await loadConfig(configFile)).display.theme; }
  catch { return 'default'; }
}

export function createHelpProgram(theme: { value: Theme },
  streams: { stdout: ColorStream; stderr: ColorStream; writeOut?: (text: string) => void } = process) {
  // Commander snapshots these settings when each child is created. The closures
  // read the theme after config loads, including for help with no action hook.
  const accent = (text: string, role: 'heading' | 'code') => {
    const style = themeStyle(theme.value, streams.stdout);
    return style.accented ? style[role](text) : text;
  };
  const term = (text: string) => accent(text, 'code');
  return new Command()
    .configureHelp({
      showGlobalOptions: true,
      subcommandTerm(command) {
        const text = Help.prototype.subcommandTerm(command);
        return command.options.some(option => !option.hidden) ? text : text.replace(' [options]', '');
      },
      styleTitle: text => accent(text, 'heading'),
      styleUsage(text) { return Help.prototype.styleUsage.call(this, text); },
      styleCommandText: term,
      styleSubcommandTerm: term,
      styleOptionTerm: term,
      styleArgumentTerm: term,
    })
    .configureOutput({
      writeErr: () => {},
      ...(streams.writeOut ? { writeOut: streams.writeOut } : {}),
      getOutHasColors: () => hasColor(streams.stdout),
      getErrHasColors: () => hasColor(streams.stderr),
    });
}
