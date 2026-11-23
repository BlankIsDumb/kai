import envPaths from 'env-paths';
import { join, resolve, dirname } from 'node:path';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export function paths() {
  const override = process.env.KAI_HOME;
  const system = envPaths('kai', { suffix: '' });
  const config = override ? resolve(override) : system.config;
  const data = override ? resolve(override) : system.data;
  return {
    config, data,
    configFile: join(config, 'config.json'),
    session: join(data, 'session.json'),
    credsRejected: join(data, 'creds-rejected.json'),
    browserProfile: join(data, 'browser-profile'),
    endpoints: join(data, 'endpoints.json'),
    listCache: join(data, 'list-cache.json'),
    history: join(data, 'history.jsonl'),
    lock: join(data, 'kai.lock'),
  };
}

export type Paths = ReturnType<typeof paths>;

export async function writeAtomic(path: string, text: string, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, text, { encoding: 'utf8', mode, flag: 'wx' });
    for (let backoff = 50; ; backoff += 50) {
      try {
        await rename(temp, path);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (backoff > 250 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
        // Windows can briefly deny a rename while a reader or antivirus holds the file.
        await delay(backoff);
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}
