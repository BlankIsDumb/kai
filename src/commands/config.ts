import { confirm, input, select } from '@inquirer/prompts';
import { resolve } from 'node:path';
import { SiteData } from '../api/data.js';
import { Discovery } from '../api/discovery.js';
import { keychain, savedCredentialNote } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { checkProfileName, configFields, configKeyField, configKeys, configPath, configValues, defaults, efforts, findConfigKey, getConfig,
  loadConfig, parseConfigValue, setConfig, unsetConfig, updateConfig, type Config, type ConfigKey, type ConfigSection } from '../config.js';
import { KaiError, readObject } from '../errors.js';
import { diagnostic, json } from '../output.js';
import { paths, type Paths } from '../paths.js';
import { themeStyle } from '../render/theme.js';

const fallback = defaults();
const footnote = '* changed from the default';
const write = (line: string) => process.stdout.write(line + '\n');
const oneLine = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');

function display(value: unknown, entry?: ConfigKey) {
  if (value === undefined) return entry?.default === 'inherit' ? 'inherit' : 'none';
  if (value === null) return 'none';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (typeof value === 'number' && entry?.type === 'percent-or-none') return value + '%';
  return typeof value === 'string' ? oneLine(value) : JSON.stringify(value);
}

function table(rows: string[][], minimumWidth = 0) {
  const widths = rows[0]?.slice(0, -1).map((_, column) =>
    rows.reduce((width, row) => Math.max(width, row[column]!.length), minimumWidth)) ?? [];
  return rows.map(row => row.map((value, column) =>
    column < widths.length ? value.padEnd(widths[column]!) : value).join('  ')).join('\n');
}

const label = (entry: ConfigKey) => configKeyField(entry).replace(/[A-Z]/g, letter => ' ' + letter.toLowerCase());
const keyFor = (entry: ConfigKey, name?: string) => name === undefined ? entry.key : entry.key.replace('<name>', () => name);
const sections = [
  { name: 'defaults', title: 'Defaults' }, { name: 'profiles', title: 'Profiles' },
  { name: 'chat', title: 'Chat' }, { name: 'display', title: 'Display' }, { name: 'auth', title: 'Sign-in' },
] as const;

function fields(config: Config, section: ConfigSection, name?: string) {
  const source = readObject(name === undefined ? config[section] : config.profiles[name]);
  const base = readObject(name === undefined ? fallback[section] :
    Object.hasOwn(fallback.profiles, name) ? fallback.profiles[name] : undefined);
  return configFields(section).map(entry => {
    const field = configKeyField(entry);
    const value = source?.[field];
    return { entry, value, changed: value !== base?.[field], key: keyFor(entry, name) };
  });
}

const mark = (changed = false) => changed ? ' *' : '';

function overview(config: Config, path: string) {
  let changed = false;
  const groups = sections.map(({ name, title }) => {
    const rows = name === 'profiles' ? Object.keys(config.profiles).map(profile => {
      const entries = fields(config, name, profile);
      const summary = entries.flatMap(({ entry, value }) => {
        if (value === undefined) return [];
        const prefix = entry.type === 'model' || entry.type === 'effort' ? '' : label(entry) + ' ';
        return [prefix + display(value, entry)];
      }).join(' · ') || 'inherits the defaults';
      const modified = entries.some(field => field.changed);
      changed ||= modified;
      return [oneLine(profile), summary + mark(modified)];
    }) : fields(config, name).map(({ entry, value, changed: modified }) => {
      changed ||= modified;
      return [label(entry), (name === 'auth' && value === null ? 'not saved' : display(value, entry)) + mark(modified)];
    });
    return [(name === 'profiles' ? title + ' (use with --profile <name>)' : title),
      ...table(rows, 10).split('\n').map(line => '  ' + line)].join('\n');
  });
  return ['Config: ' + oneLine(path), ...groups, (changed ? footnote + '\n' : '') +
    'Change a setting: kai config set <key> <value> · all keys: kai config keys · step by step: kai config edit'].join('\n\n');
}

type ConfigRow = { key: string; value: unknown; entry?: ConfigKey; changed?: boolean };

function listRows(rows: ConfigRow[]) {
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return table(rows.map(({ key, value, entry, changed }) => [oneLine(key), display(value, entry) + mark(changed)])) +
    (rows.some(row => row.changed) ? '\n\n' + footnote : '');
}

function list(config: Config) {
  const entries = sections.flatMap(({ name }) => name === 'profiles'
    ? Object.keys(config.profiles).flatMap(profile => fields(config, name, profile)) : fields(config, name));
  return listRows(entries.filter(field => field.value !== undefined));
}

function listObject(config: Config, key: string, object: Record<string, unknown>) {
  const parts = configPath(config, key);
  const section = sections.find(({ name }) => name === parts[0])?.name;
  const entries = (prefix: string, value: Record<string, unknown>, profile?: string): ConfigRow[] => {
    // Match by field within the resolved object. A dotted profile name can collide with another profile's field.
    const registered = section && (profile !== undefined || parts.length === 1) ? fields(config, section, profile) : [];
    const stored = Object.entries(value);
    if (profile !== undefined && stored.length === 0) return [{ key: prefix, value: 'inherits the defaults' }];
    return stored.map(([field, value]) => {
      const match = registered.find(({ entry }) => configKeyField(entry) === field);
      return { key: prefix + '.' + field, value, entry: match?.entry, changed: match?.changed };
    });
  };
  return listRows(key === 'profiles' ? Object.entries(config.profiles).flatMap(([name, profile]) =>
    entries('profiles.' + name, profile, name)) : entries(key, object, section === 'profiles' && parts.length === 2 ? parts[1] : undefined));
}

export function configHelp() {
  const examples = [configFields('defaults').find(entry => entry.type === 'effort')!,
    configFields('profiles').find(entry => entry.type === 'model')!,
    configFields('defaults').find(entry => entry.type === 'percent-or-none')!];
  return table([['Key', 'Values', 'Default', 'Description'], ...configKeys.map(entry =>
    [entry.key, configValues(entry), display(entry.default, entry), entry.description])]) + '\n\n' +
    examples.map(entry => 'kai config set ' + keyFor(entry, 'coder') + ' ' + entry.example).join('\n');
}

type Change = ReturnType<typeof setConfig> & { removed?: boolean };

async function save(
  storage: Paths, change: (config: Config) => Change, asJson: boolean, signal: AbortSignal, reset = false,
) {
  const { result, oldUsername, username, theme } = await updateConfig(storage.configFile, config => {
    // Cancellation while waiting for the lock skips this write. Once the callback returns, finish the rename.
    signal.throwIfAborted();
    const oldUsername = config.auth.username;
    const result = change(config);
    return { result, oldUsername, username: config.auth.username ?? null, theme: config.display.theme };
  });
  const { key, entry, old, value, removed } = result;
  const note = await savedCredentialNote(oldUsername, username, keychain);
  if (note) diagnostic(note, themeStyle(theme, process.stderr).warning);
  if (asJson) json({ ok: true, key, old: old ?? null, new: value ?? null, ...(note ? { warnings: [note] } : {}) });
  else write(oneLine(key) + (removed ? ': removed' : ': ' + display(old, entry) + ' → ' + display(value, entry) +
    (reset && entry?.default !== 'inherit' ? ' (default)' : '')));
  signal.throwIfAborted();
}

const needsTty = 'kai config edit needs a terminal; use kai config set <key> <value>.';
const modelFallback = "Couldn't load the model list; type a model id.";
const inherit = Symbol('inherit');
const typeValue = Symbol('type value');
const back = Symbol('back');
const addProfile = Symbol('new profile');
const removeProfile = Symbol('remove profile');

async function edit(storage: Paths, signal: AbortSignal) {
  const context = { input: process.stdin, output: process.stdout, signal };
  const menu = <T>(message: string, choices: { name: string; value: T }[]) => {
    signal.throwIfAborted();
    return select({ message, choices }, context);
  };
  const inputError = (fn: () => unknown) => {
    try { fn(); return true; }
    catch (error) { if (error instanceof KaiError) return error.message; throw error; }
  };

  async function pickValue(config: Config, entry: ConfigKey, key: string, current: unknown, profile: boolean) {
    const inheritance: { name: string; value: typeof inherit }[] =
      profile ? [{ name: 'Inherit', value: inherit }] : [];
    let message = label(entry);
    if (entry.type === 'effort' || entry.type === 'boolean' || entry.type === 'enum') {
      const values = entry.type === 'enum' ? entry.choices : entry.type === 'effort' ? efforts : ['on', 'off'];
      return menu<string | typeof inherit>(message, [...inheritance, ...values.map(value => ({ name: value, value }))]);
    }
    const choices: { name: string; value: string | typeof inherit | typeof typeValue }[] = [...inheritance];
    if (entry.type === 'model') {
      try {
        const auth = new Auth(storage, config, keychain, signal, () => {}, undefined, false);
        await auth.load();
        if (!auth.store.hasCookies()) throw new KaiError('AUTH_REQUIRED', 'Not signed in.');
        const data = new SiteData(new Discovery(storage.endpoints, auth.http, () => {}));
        const estimates = await data.estimates(signal);
        for (const id of Object.keys(estimates).sort((a, b) => a.localeCompare(b))) {
          if (oneLine(id) !== id || auth.http.redact(id) !== id) continue;
          choices.push({ name: id + ' · ' + estimates[id]!.weeklyPercentPer100kTokens + '%week/100k', value: JSON.stringify(id) });
        }
        choices.push({ name: 'Type another id…', value: typeValue });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof KaiError && error.code === 'INTERRUPTED') throw error;
        diagnostic(modelFallback, themeStyle(config.display.theme, process.stderr).warning);
        if (profile) choices.push({ name: 'Type another id…', value: typeValue });
      }
    } else if (profile) choices.push({ name: 'Enter a value…', value: typeValue });

    if (choices.length) {
      const chosen = await menu(message, choices);
      if (chosen !== typeValue) return chosen;
    }
    // A width has no "none": empty input keeps the current value.
    if (entry.type === 'width') message += ' (' + configValues(entry) + ')';
    else if (entry.type !== 'model') message += ' (empty for none)';
    const encode = (text: string) => entry.type === 'model' || entry.type === 'string-or-none' && text !== ''
      ? JSON.stringify(text) : entry.type === 'width' ? text.trim() || String(current ?? entry.default) : text.trim() || 'none';
    signal.throwIfAborted();
    const typed = await input({ message, default: entry.type === 'model' && typeof current === 'string' ? current : undefined,
      validate: value => inputError(() => parseConfigValue(entry, key, encode(value))) }, context);
    return encode(typed);
  }

  async function editFields(section: ConfigSection, title: string, name?: string) {
    for (;;) {
      const config = await loadConfig(storage.configFile);
      if (name !== undefined && !Object.hasOwn(config.profiles, name)) return;
      const choices = fields(config, section, name);
      const selected = await menu<typeof choices[number] | typeof back>(title, [
        ...choices.map(field => ({ name: label(field.entry) + '  ' + display(field.value, field.entry), value: field })),
        { name: 'Back', value: back },
      ]);
      if (selected === back) return;
      const { key, entry, value } = selected;
      const picked = await pickValue(config, entry, key, value, name !== undefined);
      await save(storage, current => picked === inherit ? unsetConfig(current, key, name) : setConfig(current, key, picked, name),
        false, signal, picked === inherit);
    }
  }

  async function editProfiles() {
    for (;;) {
      const config = await loadConfig(storage.configFile);
      const profiles = Object.keys(config.profiles).map(name => ({ name: oneLine(name), value: name }));
      const selected = await menu<string | typeof addProfile | typeof removeProfile | typeof back>('Profiles', [
        ...profiles, { name: 'New profile…', value: addProfile }, { name: 'Remove a profile…', value: removeProfile },
        { name: 'Back', value: back },
      ]);
      if (selected === back) return;
      if (selected === addProfile) {
        signal.throwIfAborted();
        const name = await input({ message: 'New profile name', validate: value =>
          inputError(() => checkProfileName(config, value, true)) }, context);
        await save(storage, current => {
          checkProfileName(current, name, true);
          return setConfig(current, 'profiles.' + name, '{}', name);
        }, false, signal);
        await editFields('profiles', oneLine(name), name);
      } else if (selected === removeProfile) {
        const name = await menu<string | typeof back>('Remove a profile', [...profiles, { name: 'Back', value: back }]);
        if (name === back) continue;
        const builtIn = Object.hasOwn(fallback.profiles, name);
        signal.throwIfAborted();
        if (await confirm({ message: (builtIn ? 'Restore ' : 'Remove ') + oneLine(name) + '?', default: false }, context)) {
          await save(storage, current => unsetConfig(current, 'profiles.' + name, name), false, signal, true);
        }
      } else await editFields('profiles', oneLine(selected), selected);
    }
  }

  try {
    for (;;) {
      const section = await menu<typeof sections[number] | typeof back>('Config', [
        ...sections.map(section => ({ name: section.title, value: section })), { name: 'Done', value: back },
      ]);
      signal.throwIfAborted();
      if (section === back) return 0;
      if (section.name === 'profiles') await editProfiles();
      else await editFields(section.name, section.title);
    }
  } catch (error) {
    if (signal.aborted || error instanceof Error && ['ExitPromptError', 'AbortPromptError'].includes(error.name)) {
      throw new KaiError('INTERRUPTED', 'Interrupted.');
    }
    throw error;
  }
}

type ConfigAction = { action: 'overview' | 'list' | 'keys' | 'edit' } |
  { action: 'get' | 'unset'; key: string } | { action: 'set'; key: string; value: string };

export async function configCommand(options: ConfigAction, asJson: boolean, signal: AbortSignal) {
  const storage = paths();
  if (options.action === 'keys') {
    if (asJson) json(configKeys);
    else write(configHelp());
    return 0;
  }
  if (options.action === 'edit') {
    if (asJson || !process.stdin.isTTY || !process.stdout.isTTY) throw new KaiError('USAGE', needsTty);
    return edit(storage, signal);
  }
  if (options.action === 'set') await save(storage, config => setConfig(config, options.key, options.value), asJson, signal);
  else if (options.action === 'unset') await save(storage, config => unsetConfig(config, options.key), asJson, signal, true);
  else {
    const config = await loadConfig(storage.configFile);
    if (options.action === 'get') {
      const value = getConfig(config, options.key);
      const object = readObject(value);
      if (asJson) json(value);
      else if (object) write(listObject(config, options.key, object));
      else write(display(value, findConfigKey(config, options.key)));
    } else if (asJson) json(config);
    else write(options.action === 'list' ? list(config) : overview(config, resolve(storage.configFile)));
  }
  return 0;
}
