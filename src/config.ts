import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import lockfile from 'proper-lockfile';
import { KaiError, readObject } from './errors.js';
import { isMissing, writeAtomic } from './paths.js';

export const efforts = ['low', 'medium', 'high'] as const;
export type Effort = typeof efforts[number];
type Preferences = { model: string; effort: Effort; maxCost: number | null; web: boolean };
export type Config = {
  defaults: Preferences;
  profiles: Record<string, Partial<Preferences>>;
  auth: { username: string | null };
  chat: { autopull: boolean };
};

export function defaults(): Config {
  return {
    defaults: { model: 'gpt-6-1-sol', effort: 'medium', maxCost: null, web: false },
    profiles: {
      reviewer: { model: 'gpt-6-1-sol', effort: 'high' },
      cheap: { model: 'gpt-6-luna', effort: 'low' },
    },
    auth: { username: null },
    chat: { autopull: false },
  };
}

export function validateEffort(value: unknown): Effort {
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  throw new KaiError('USAGE', 'Effort must be low, medium or high.');
}

function validatePrefs(value: unknown, partial: boolean): void {
  const prefs = readObject(value);
  if (!prefs) throw new KaiError('USAGE', 'Preferences must be an object.');
  if (!partial || Object.hasOwn(prefs, 'effort')) validateEffort(prefs.effort);
  if (Object.hasOwn(prefs, 'model') && (typeof prefs.model !== 'string' || !prefs.model.trim())) {
    throw new KaiError('USAGE', 'Model must be a nonempty string.');
  }
  if (Object.hasOwn(prefs, 'web') && typeof prefs.web !== 'boolean') {
    throw new KaiError('USAGE', 'Web must be true or false.');
  }
  if (Object.hasOwn(prefs, 'maxCost') && prefs.maxCost !== null &&
      (typeof prefs.maxCost !== 'number' || !Number.isFinite(prefs.maxCost) || prefs.maxCost < 0)) {
    throw new KaiError('USAGE', 'Max cost must be null or a nonnegative number.');
  }
}

function validate(config: Config): void {
  checkKeys(config);
  validatePrefs(config.defaults, false);
  if (!readObject(config.profiles)) throw new KaiError('USAGE', 'Profiles must be an object.');
  for (const profile of Object.values(config.profiles)) validatePrefs(profile, true);
  if (!readObject(config.auth) || (config.auth.username !== null && typeof config.auth.username !== 'string')) {
    throw new KaiError('USAGE', 'Auth username must be null or a string.');
  }
  if (!readObject(config.chat) || typeof config.chat.autopull !== 'boolean') {
    throw new KaiError('USAGE', 'Chat autopull must be true or false.');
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
        (stored.chat !== undefined && !readObject(stored.chat))) {
      throw new KaiError('USAGE', 'Config sections must be objects.');
    }
    const merged = {
      ...stored,
      defaults: { ...config.defaults, ...stored.defaults },
      profiles: { ...config.profiles, ...stored.profiles },
      auth: { ...config.auth, ...stored.auth },
      chat: { ...config.chat, ...stored.chat },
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

export async function updateConfig(path: string, update: (config: Config) => void) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Both chat and config set hold this short lock across the read and atomic replacement.
  const release = await lockfile.lock(path, {
    realpath: false, retries: { retries: 30, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    const config = await loadConfig(path);
    update(config);
    await saveConfig(path, config);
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

export function getConfig(config: Config, key: string): unknown {
  let value: unknown = config;
  for (const part of segments(key)) {
    const obj = readObject(value);
    if (!obj || !Object.hasOwn(obj, part)) throw new KaiError('USAGE', 'Unknown config key.');
    value = obj[part];
  }
  return value;
}

export function setConfig(config: Config, key: string, input: string): void {
  const keys = segments(key);
  let value: unknown = input;
  try { value = JSON.parse(input); } catch { /* Bare strings are valid. */ }
  let parent = config as unknown as Record<string, unknown>;
  for (const part of keys.slice(0, -1)) {
    if (!Object.hasOwn(parent, part)) parent[part] = {};
    const child = readObject(parent[part]);
    if (!child) throw new KaiError('USAGE', 'Config path crosses a value.');
    parent = child;
  }
  parent[keys[keys.length - 1]!] = value;
  validate(config);
}

export function preferences(config: Config, profile: string | undefined, flags: Partial<Preferences>) {
  const selected = profile && Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
  if (profile && !selected) throw new KaiError('USAGE', 'Unknown profile: ' + profile);
  return { ...config.defaults, ...selected, ...flags };
}
