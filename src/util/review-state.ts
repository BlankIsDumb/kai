import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { readObject } from '../errors.js';
import type { RequestResult } from '../output.js';
import { isMissing, writeAtomic } from '../paths.js';

const lifetimeMs = 14 * 24 * 60 * 60 * 1000;

type ReviewEntry = {
  threadId: string; round: number; savedAt: string; model: string; promptTokens: number | null; resultFile: string;
};

export function reviewKey(root: string, brief: string) {
  return createHash('sha256').update(root + '\0' + brief).digest('hex');
}

async function readEntries(path: string) {
  let data: Record<string, unknown> | undefined;
  try { data = readObject(JSON.parse(await readFile(path, 'utf8'))); } catch { /* A broken cache is replaceable. */ }
  const now = Date.now();
  const entries: Record<string, ReviewEntry> = Object.create(null);
  for (const [key, value] of Object.entries(data ?? {})) {
    const entry = readObject(value);
    if (!/^[a-f0-9]{64}$/.test(key) || !entry || typeof entry.savedAt !== 'string' ||
        typeof entry.threadId !== 'string' || !/^[A-Za-z0-9_-]{10,64}$/.test(entry.threadId) ||
        typeof entry.round !== 'number' || !Number.isSafeInteger(entry.round) || entry.round < 1 ||
        typeof entry.model !== 'string' || typeof entry.resultFile !== 'string' ||
        !(entry.promptTokens === null || typeof entry.promptTokens === 'number' &&
          Number.isSafeInteger(entry.promptTokens) && entry.promptTokens >= 0)) continue;
    const age = now - Date.parse(entry.savedAt);
    if (age >= 0 && age <= lifetimeMs) entries[key] = entry as ReviewEntry;
  }
  return entries;
}

export async function readReviewEntry(data: string, key: string) {
  return (await readEntries(join(data, 'reviews.json')))[key];
}

export async function readReviewThreadTokens(data: string, threadId: string) {
  const entries = await readEntries(join(data, 'reviews.json'));
  let newest: ReviewEntry | undefined;
  for (const entry of Object.values(entries)) {
    if (entry.threadId === threadId && entry.promptTokens !== null &&
        (!newest || Date.parse(entry.savedAt) > Date.parse(newest.savedAt))) newest = entry;
  }
  return newest?.promptTokens ?? null;
}

export function reviewSidecar(result: RequestResult, redact: (text: string) => string, warnings: string[]) {
  const { review, verdict, model, threadId, usage } = result;
  return JSON.stringify({ ...review, verdict, model, threadId, usage, ...(warnings.length ? { warnings } : {}) },
    (_key, value: unknown) => typeof value === 'string' ? redact(value) : value, 2) + '\n';
}

export async function saveReviewEntry(
  data: string, key: string, entry: Omit<ReviewEntry, 'savedAt' | 'resultFile'>, sidecar: string,
) {
  const path = join(data, 'reviews.json');
  await mkdir(data, { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(path, {
    lockfilePath: join(data, 'reviews.lock'), realpath: false, stale: 10_000,
    retries: { retries: 50, minTimeout: 100, maxTimeout: 100, maxRetryTime: 5000 },
  });
  try {
    const entries = await readEntries(path);
    const directory = join(data, 'reviews');
    const stem = key + '.r' + entry.round;
    let name = stem + '.json';
    try {
      await lstat(join(directory, name));
      // A fresh review can reuse a round number. Keep the old result intact until the new pointer is published.
      name = stem + '.' + randomUUID() + '.json';
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const resultFile = join(directory, name);
    await writeAtomic(resultFile, sidecar);
    entries[key] = { ...entry, savedAt: new Date().toISOString(), resultFile };
    await writeAtomic(path, JSON.stringify(entries));
    const oldName = new RegExp('^' + key + '(?:\\.r\\d+(?:\\.[a-f0-9-]{36})?)?\\.json$');
    for (const file of await readdir(directory)) {
      if (file !== name && oldName.test(file)) await rm(join(directory, file), { force: true });
    }
  } finally {
    await release();
  }
}
