import { readFile, rm } from 'node:fs/promises';
import { readObject } from '../errors.js';
import { isMissing, writeAtomic } from '../paths.js';

export type Credentials = { username: string; password: string };
export type Keychain = {
  get(username: string): Promise<string | null>;
  save(username: string, password: string): Promise<void>;
  forget(username: string): Promise<void>;
};

async function entry(username: string) {
  const { Entry } = await import('@napi-rs/keyring');
  return new Entry('kai-cli', username);
}

export const keychain: Keychain = {
  async get(username) { return (await entry(username)).getPassword(); },
  async save(username, password) { (await entry(username)).setPassword(password); },
  async forget(username) { (await entry(username)).deletePassword(); },
};

export async function savedCredentialNote(oldUsername: string | null, username: string | null, store: Keychain) {
  if (oldUsername && oldUsername !== username && (await store.get(oldUsername).catch(() => null)) != null) {
    return 'The saved password stays in the keychain. Run kai logout --forget first to remove it.';
  }
}

export async function storedCredentials(
  username: string | null,
  store: Keychain,
  warn: (message: string) => void,
): Promise<Credentials | undefined> {
  const { KAI_USERNAME, KAI_PASSWORD } = process.env;
  if (KAI_USERNAME && KAI_PASSWORD) return { username: KAI_USERNAME, password: KAI_PASSWORD };
  if (!username) return;
  try {
    const password = await store.get(username);
    if (password) return { username, password };
  } catch {
    warn('The OS keychain is unavailable.');
  }
}

export async function rejectedCredentials(path: string): Promise<{ at: string | null } | undefined> {
  try {
    const marker = readObject(JSON.parse(await readFile(path, 'utf8')));
    const at = marker?.at;
    if (typeof at === 'string' && Number.isFinite(Date.parse(at))) return { at: new Date(at).toISOString() };
  } catch (error) {
    if (isMissing(error)) return;
  }
  // The marker's presence blocks automatic submissions even if it can't be read or parsed.
  return { at: null };
}

export function rejectionTime(marker: { at: string | null }) {
  return marker.at === null ? 'unknown time' : new Date(marker.at).toLocaleString();
}

export function markCredentialsRejected(path: string, username: string) {
  return writeAtomic(path, JSON.stringify({ at: new Date().toISOString(), username }));
}

export function clearRejectedCredentials(path: string) {
  return rm(path, { force: true });
}
