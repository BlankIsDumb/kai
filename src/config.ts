import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import lockfile from 'proper-lockfile';
import { KaiError, readObject } from './errors.js';
import { isMissing, writeAtomic } from './paths.js';
import { themes, type Theme } from './render/theme.js';
import type { LongWords } from './render/width.js';
import { tuning } from './util/estimate.js';

export const efforts = ['low', 'medium', 'high'] as const;
export type Effort = typeof efforts[number];
type Preferences = { model: string; effort: Effort; maxCost: number | null; weeklyCap: number | null; web: boolean };
export const chatInterfaces = ['full', 'line'] as const;
export type ChatInterface = typeof chatInterfaces[number];
// The answer width in kai chat's full interface: a step that fits, the whole window, or a number of cells.
export type DisplayWidth = 'auto' | 'full' | number;
export const displayWidthRange = { min: 40, max: 400 } as const;
export type Config = {
  defaults: Preferences;
  profiles: Record<string, Partial<Preferences>>;
  auth: { username: string | null };
  chat: { autopull: boolean; confirmCost: boolean; ui: ChatInterface };
  display: { markdown: boolean; theme: Theme; longWords: LongWords; width: DisplayWidth };
};

export type ConfigSection = keyof Config;
type ConfigKeyFields = { key: string; default: string | number | boolean | null; description: string; example: string };
type KeyType = 'model' | 'effort' | 'boolean' | 'percent-or-none' | 'string-or-none' | 'width';
export type ConfigKey = ConfigKeyFields & ({ type: KeyType } | { type: 'enum'; choices: readonly string[] });

export const configKeys: readonly ConfigKey[] = [
  { key: 'defaults.model', type: 'model', default: 'gpt-6-1-sol', description: 'Model for chat and ask.', example: 'gpt-6-1-sol' },
  { key: 'defaults.effort', type: 'effort', default: 'medium', description: 'Reasoning effort: low, medium or high.', example: 'high' },
  { key: 'defaults.maxCost', type: 'percent-or-none', default: null,
    description: "Refuse a request whose estimate is above this % of a day's allowance.", example: '20' },
  { key: 'defaults.weeklyCap', type: 'percent-or-none', default: tuning.weeklyCap,
    description: 'Refuse ask, review or check above this estimated % draw on the weekly reserve.', example: '20' },
  { key: 'defaults.web', type: 'boolean', default: false, description: 'Let the model use web search.', example: 'on' },
  { key: 'profiles.<name>.model', type: 'model', default: 'inherit', description: 'Model for this profile.', example: 'gpt-6-1-sol' },
  { key: 'profiles.<name>.effort', type: 'effort', default: 'inherit', description: 'Effort for this profile.', example: 'high' },
  { key: 'profiles.<name>.maxCost', type: 'percent-or-none', default: 'inherit', description: 'Cost cap for this profile.', example: '20' },
  { key: 'profiles.<name>.weeklyCap', type: 'percent-or-none', default: 'inherit',
    description: 'Weekly reserve draw cap for this profile.', example: 'none' },
  { key: 'profiles.<name>.web', type: 'boolean', default: 'inherit', description: 'Web search for this profile.', example: 'on' },
  { key: 'chat.autopull', type: 'boolean', default: false,
    description: 'Download the files of each new answer in kai chat automatically.', example: 'on' },
  { key: 'chat.confirmCost', type: 'boolean', default: true,
    description: 'Confirm chat messages estimated at ' + tuning.chatConfirmDayPct + "% of a day's allowance or more.", example: 'off' },
  { key: 'chat.ui', type: 'enum', choices: chatInterfaces, default: 'full',
    description: 'The kai chat interface: full (an input box at the bottom of the terminal) or line (the plain prompt).', example: 'line' },
  { key: 'display.markdown', type: 'boolean', default: true,
    description: 'Format answers in the terminal: wrap words, draw tables and style markdown. Off prints the raw text.', example: 'off' },
  { key: 'display.theme', type: 'enum', choices: themes, default: 'default',
    description: 'Colour theme for terminal output.', example: 'light' },
  { key: 'display.longWords', type: 'enum', choices: ['keep', 'break'], default: 'keep',
    description: 'A word wider than the window, such as a long URL: keep it whole or break it at the edge.', example: 'break' },
  { key: 'display.width', type: 'width', default: 'auto',
    description: 'Answer width in the full kai chat interface: auto (60, 80, 100 or 120 columns), full, or a number.', example: '100' },
  { key: 'auth.username', type: 'string-or-none', default: null,
    description: 'Saved sign-in username. kai login --save sets it.', example: 'student@example.edu' },
];

export const configKeyField = ({ key }: ConfigKey) => key.slice(key.lastIndexOf('.') + 1);
export const configFields = (section: ConfigSection) => configKeys.filter(entry => entry.key.startsWith(section + '.'));
const sections = [...new Set(configKeys.map(entry => entry.key.split('.')[0] as ConfigSection))];
const sectionDefaults = <S extends Exclude<ConfigSection, 'profiles'>>(section: S) =>
  Object.fromEntries(configFields(section).map(entry => [configKeyField(entry), entry.default])) as Config[S];

export function defaults(): Config {
  const base = sectionDefaults('defaults');
  return {
    defaults: base,
    profiles: {
      reviewer: { model: base.model, effort: 'high' },
      cheap: { model: 'gpt-6-luna', effort: 'low' },
    },
    auth: sectionDefaults('auth'),
    chat: sectionDefaults('chat'),
    display: sectionDefaults('display'),
  };
}

export function validateEffort(value: unknown): Effort {
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  throw new KaiError('USAGE', 'Effort must be low, medium or high.');
}

const keyValues: Record<KeyType, string> = {
  model: 'a nonempty string', effort: 'low, medium or high', boolean: 'on or off',
  'percent-or-none': 'a number of 0 or more, or none', 'string-or-none': 'a string or none',
  width: 'auto, full or ' + displayWidthRange.min + '–' + displayWidthRange.max,
};
export const configValues = (entry: ConfigKey) => entry.type === 'enum' ? entry.choices.join(', ') : keyValues[entry.type];

function validateValue(entry: ConfigKey, key: string, value: unknown) {
  const valid = {
    model: typeof value === 'string' && !!value.trim(),
    effort: efforts.some(effort => effort === value),
    boolean: typeof value === 'boolean',
    'percent-or-none': value === null || typeof value === 'number' && Number.isFinite(value) && value >= 0,
    'string-or-none': value === null || typeof value === 'string',
    width: value === 'auto' || value === 'full' || typeof value === 'number' && Number.isInteger(value) &&
      value >= displayWidthRange.min && value <= displayWidthRange.max,
  };
  const accepted = entry.type === 'enum' ? entry.choices.some(choice => choice === value) : valid[entry.type];
  if (!accepted) throw new KaiError('USAGE', key + ' must be ' + configValues(entry) + '.');
}

function validate(config: Config): void {
  checkKeys(config);
  for (const section of sections) {
    const object = requireObject(section, config[section]);
    const objects = section === 'profiles' ? Object.entries(object) : [[undefined, object]] as const;
    for (const [name, item] of objects) {
      const values = requireObject(name === undefined ? section : section + '.' + name, item);
      for (const entry of configFields(section)) {
        const field = configKeyField(entry);
        if (Object.hasOwn(values, field)) validateValue(entry, entry.key.replace('<name>', () => name!), values[field]);
      }
    }
  }
}

export async function loadConfig(path: string): Promise<Config> {
  const config = defaults();
  try {
    const stored: Partial<Config> = JSON.parse(await readFile(path, 'utf8'));
    if (!readObject(stored)) throw new KaiError('USAGE', 'Config must be an object.');
    if ((stored.defaults !== undefined && !readObject(stored.defaults)) ||
        (stored.profiles !== undefined && !readObject(stored.profiles)) ||
        (stored.auth !== undefined && !readObject(stored.auth)) ||
        (stored.chat !== undefined && !readObject(stored.chat)) ||
        (stored.display !== undefined && !readObject(stored.display))) {
      throw new KaiError('USAGE', 'Config sections must be objects.');
    }
    const merged = {
      ...stored,
      defaults: { ...config.defaults, ...stored.defaults },
      profiles: { ...config.profiles, ...stored.profiles },
      auth: { ...config.auth, ...stored.auth },
      chat: { ...config.chat, ...stored.chat },
      display: { ...config.display, ...stored.display },
    };
    validate(merged);
    return merged;
  } catch (error) {
    if (isMissing(error)) return config;
    if (error instanceof SyntaxError) throw new KaiError('USAGE', 'config.json contains invalid JSON.');
    throw error;
  }
}

export async function saveConfig(path: string, config: Config) {
  validate(config);
  await writeAtomic(path, JSON.stringify(config, null, 2) + '\n');
}

export async function updateConfig<T>(path: string, update: (config: Config) => T) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // All config writers hold this short lock across the read and atomic replacement.
  const release = await lockfile.lock(path, {
    realpath: false, retries: { retries: 30, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    const config = await loadConfig(path);
    const result = update(config);
    await saveConfig(path, config);
    return result;
  } finally {
    await release();
  }
}

function segments(key: string): string[] {
  const keys = key.split('.');
  const unsafe = ['__proto__', 'constructor', 'prototype', 'password', 'cookie', 'cookies', 'jwt', 'token'];
  if (keys.some(part => !part || unsafe.includes(part.toLowerCase()))) {
    throw new KaiError('USAGE', 'Invalid config key.');
  }
  return keys;
}

function checkKeys(item: unknown): void {
  // Blocks reserved paths even when a whole section is assigned a JSON object or read from disk.
  if (Array.isArray(item)) item.forEach(checkKeys);
  const object = readObject(item);
  if (object) for (const [name, nested] of Object.entries(object)) {
    segments(name);
    checkKeys(nested);
  }
}

function ownValue(value: unknown, parts: string[]) {
  for (const part of parts) {
    const obj = readObject(value);
    if (!obj || !Object.hasOwn(obj, part)) return undefined;
    value = obj[part];
  }
  return value;
}

function editDistance(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 2) return Infinity;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) {
      next.push(Math.min(row[j + 1]! + 1, next[j]! + 1, row[j]! + Number(a[i] !== b[j])));
    }
    row = next;
  }
  return row[b.length]!;
}

function unknownKey(key: string, name?: string) {
  const parts = key.split('.');
  name ??= parts.length >= 3 && editDistance(parts[0]!, 'profiles') <= 2 ? parts.slice(1, -1).join('.') : undefined;
  let closest: string | undefined;
  let distance = 3;
  for (const entry of configKeys) {
    if (name === undefined && entry.key.includes('<name>')) continue;
    const candidate = entry.key.replace('<name>', () => name!);
    const next = editDistance(key, candidate);
    if (next > 0 && next < distance) { closest = candidate; distance = next; }
  }
  return new KaiError('USAGE', 'Unknown config key: ' + key + '.' +
    (closest ? ' Did you mean ' + closest + '?' : '') + ' Run kai config keys for the list.');
}

// Reads use the longest existing name. Editor mutations already have the literal name.
export function configPath(config: Config, key: string, { literalName, mutation = false }: {
  literalName?: string; mutation?: boolean;
} = {}): string[] {
  const parts = segments(key);
  if (parts[0] !== 'profiles' || parts.length < 2) return parts;
  if (literalName !== undefined) {
    const prefix = 'profiles.' + literalName;
    return key === prefix ? ['profiles', literalName] : ['profiles', literalName, key.slice(prefix.length + 1)];
  }
  let match: string[] | undefined;
  for (let end = parts.length; end >= 2; end--) {
    const name = parts.slice(1, end).join('.');
    if (!Object.hasOwn(config.profiles, name)) continue;
    if (match) throw new KaiError('USAGE', 'Ambiguous config key: ' + key + ' matches more than one profile. Use kai config edit.');
    match = ['profiles', name, ...parts.slice(end)];
    if (!mutation) return match;
  }
  return match ?? parts;
}

export function getConfig(config: Config, key: string): unknown {
  const parts = configPath(config, key);
  const value = ownValue(config, parts);
  if (value === undefined) throw unknownKey(key, parts[0] === 'profiles' ? parts[1] : undefined);
  return value;
}

export function findConfigKey(config: Config, key: string) {
  const parts = configPath(config, key);
  const registryPath = parts[0] === 'profiles' && parts.length === 3
    ? ['profiles', '<name>', parts[2]].join('.') : parts.join('.');
  return configKeys.find(entry => entry.key === registryPath);
}

function requireObject(key: string, value: unknown) {
  const object = readObject(value);
  if (!object) throw new KaiError('USAGE', key + ' must be an object.');
  return object;
}

export function checkProfileName(config: Config, name: string, mustBeNew = false) {
  if (Object.hasOwn(config.profiles, name)) {
    if (mustBeNew) throw new KaiError('USAGE', 'Profile already exists: ' + name + '.');
    return;
  }
  segments(name);
  if (!/^[a-z0-9-]{1,24}$/.test(name)) {
    throw new KaiError('USAGE', 'Profile names must be 1–24 lowercase letters, digits or hyphens.');
  }
}

function normalizeValue(entry: ConfigKey, key: string, value: unknown, bare = false) {
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (entry.type === 'effort') value = lower;
    else if (entry.type === 'boolean') {
      if (['on', 'true', 'yes'].includes(lower)) value = true;
      else if (['off', 'false', 'no'].includes(lower)) value = false;
    } else if (entry.type === 'percent-or-none') {
      if (lower === 'none' || lower === 'null') value = null;
      else if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) value = Number(value);
    } else if (entry.type === 'string-or-none' && bare && (lower === 'none' || lower === 'null')) value = null;
    else if (entry.type === 'width' && (lower === 'auto' || lower === 'full')) value = lower;
  }
  validateValue(entry, key, value);
  return value;
}

export function parseConfigValue(entry: ConfigKey, key: string, input: string) {
  // Model ids and usernames are strings even when their bare spelling happens to be valid JSON.
  if ((entry.type === 'model' || entry.type === 'string-or-none') && !input.trimStart().startsWith('"')) {
    return normalizeValue(entry, key, input, true);
  }
  let value: unknown = input;
  try { value = JSON.parse(input); } catch { /* Bare words are also accepted. */ }
  return normalizeValue(entry, key, value);
}

function replaceFields(section: ConfigSection, key: string, old: unknown, value: unknown, name?: string) {
  const fields = configFields(section);
  const replacement = Object.fromEntries(Object.entries(readObject(old) ?? {}).filter(([field]) =>
    !fields.some(entry => configKeyField(entry) === field)));
  for (const [field, input] of Object.entries(requireObject(key, value))) {
    segments(field);
    const full = key + '.' + field;
    const entry = fields.find(entry => configKeyField(entry) === field);
    if (!entry) throw unknownKey(full, name);
    replacement[field] = normalizeValue(entry, full, input);
  }
  return replacement;
}

function setTarget(config: Config, key: string, literalName?: string) {
  const parts = configPath(config, key, { literalName, mutation: true });
  const section = parts[0] as ConfigSection;
  const name = section === 'profiles' ? parts[1] : undefined;
  const objectLength = name === undefined ? 1 : 2;
  const entry = parts.length === objectLength + 1
    ? configFields(section).find(entry => configKeyField(entry) === parts.at(-1)) : undefined;
  if (!sections.includes(section) || (parts.length !== objectLength && !entry)) throw unknownKey(key, name);
  return { parts, section, name, entry };
}

export function setConfig(config: Config, key: string, input: string, literalName?: string) {
  const { parts, section, name, entry } = setTarget(config, key, literalName);
  if (name !== undefined) checkProfileName(config, name);
  const old = ownValue(config, parts);
  let value: unknown;
  if (entry) {
    value = parseConfigValue(entry, key, input);
    const parent = name === undefined ? config[section] : (config.profiles[name] ??= {});
    Object.assign(parent, { [configKeyField(entry)]: value });
  } else {
    let object: unknown;
    try { object = JSON.parse(input); } catch { /* The same object error covers invalid JSON and scalars. */ }
    checkKeys(object);
    if (section === 'profiles' && name === undefined) {
      const incoming = requireObject(key, object);
      const replacement: Config['profiles'] = {};
      for (const [profile, stored] of Object.entries(config.profiles)) {
        if (Object.hasOwn(incoming, profile)) continue;
        // An omitted profile loses its registered fields. Keep any older, unregistered data.
        const extras = replaceFields(section, key + '.' + profile, stored, {}, profile);
        if (Object.keys(extras).length) replacement[profile] = extras;
        else if (Object.hasOwn(defaults().profiles, profile)) replacement[profile] = {};
      }
      for (const [profile, fields] of Object.entries(incoming)) {
        checkProfileName(config, profile);
        replacement[profile] = replaceFields(section, key + '.' + profile, config.profiles[profile], fields, profile);
      }
      config.profiles = replacement;
      value = replacement;
    } else {
      value = replaceFields(section, key, old, object, name);
      Object.assign(name === undefined ? config : config.profiles, { [name ?? section]: value });
    }
  }
  return { key, entry, old, value };
}

export function unsetConfig(config: Config, key: string, literalName?: string) {
  const { parts, name, entry } = setTarget(config, key, literalName);
  const old = ownValue(config, parts);
  if (name !== undefined) {
    if (!Object.hasOwn(config.profiles, name)) throw unknownKey(key, name);
    if (entry) {
      delete (config.profiles[name] as Record<string, unknown>)[configKeyField(entry)];
      return { key, entry, old, value: undefined };
    }
    const builtIn = ownValue(defaults().profiles, [name]);
    if (builtIn === undefined) delete config.profiles[name];
    else config.profiles[name] = { ...replaceFields('profiles', key, old, builtIn, name) };
    return { key, entry, old, value: ownValue(config.profiles, [name]), removed: builtIn === undefined };
  }
  if (!entry) throw unknownKey(key);
  const parent = ownValue(config, parts.slice(0, -1)) as Record<string, unknown>;
  parent[configKeyField(entry)] = entry.default;
  return { key, entry, old, value: entry.default };
}

export function preferences(config: Config, profile: string | undefined, flags: Partial<Preferences>) {
  const selected = profile && Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
  if (profile && !selected) throw new KaiError('USAGE', 'Unknown profile: ' + profile);
  return { ...config.defaults, ...selected, ...flags };
}
