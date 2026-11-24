import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { KaiError } from '../errors.js';

export async function takeLock(
  path: string, wait: number, signal: AbortSignal, compromised: (error: KaiError) => void, onWait?: () => void,
  { createFile = true } = {},
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (createFile) await (await open(path, 'a', 0o600)).close();
  const deadline = performance.now() + wait * 1000;
  while (true) {
    signal.throwIfAborted();
    try {
      return await lockfile.lock(path, {
        stale: 900_000, retries: 0, realpath: createFile,
        onCompromised: () => compromised(new KaiError('INTERNAL', 'The request lock was lost.')),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
      onWait?.();
      onWait = undefined;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new KaiError('USAGE', 'Another kai request holds the lock. Increase --lock-wait to queue.');
      await delay(Math.min(1000, remaining), undefined, { signal });
    }
  }
}
