import { resolve } from 'node:path';
import { checkPullPath, pullPath, writePulledFile } from '../util/files.js';
import { KaiError, readObject } from '../errors.js';
import { SITE } from '../auth/cookies.js';
import type { Http } from './http.js';
import type { ToolCall } from './sse.js';

export type Pulled = { path: string; bytes: number };

export async function pullFiles(
  http: Http, dir: string, calls: ToolCall[], warn: (message: string) => void,
  onWrite: (file: Pulled) => void, signal?: AbortSignal,
) {
  const root = resolve(dir);
  type SafePath = NonNullable<ReturnType<typeof pullPath>>;
  const versions = new Map<string, { path: SafePath; version: string }>();
  for (const call of calls) {
    if (call.name !== 'write_file' && call.name !== 'edit_file') continue;
    const output = readObject(call.output);
    if (typeof output?.versionId !== 'string' || !output.versionId || typeof output.path !== 'string') continue;
    const path = pullPath(root, output.path);
    if (!path) {
      warn('Skipped unsafe workspace path: ' + JSON.stringify(output.path));
      continue;
    }
    // Keep each exact path's last version in stream order, including case aliases on disk.
    versions.delete(path.path);
    versions.set(path.path, { path, version: output.versionId });
  }
  for (const { path, version } of versions.values()) {
    if (!await checkPullPath(root, path)) {
      warn('Skipped unsafe workspace path: ' + JSON.stringify(path.path));
      continue;
    }
    const path0 = '/api/workspace/file?' + new URLSearchParams({ v: version });
    let response = await http.request(path0, { signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      // The site answers with a pre-signed object-storage link. Follow it once, without credentials.
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new KaiError('SITE_CHANGED', 'Workspace download redirected without a location.');
      response = await http.storage(location, new URL(path0, SITE), signal);
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new KaiError('SITE_CHANGED', 'Workspace storage redirected again; refusing to follow.');
      }
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new KaiError('API_ERROR', 'Workspace download failed (HTTP ' + response.status + ').');
    }
    const content = new Uint8Array(await http.body(response, () => response.arrayBuffer()));
    if (!await checkPullPath(root, path)) {
      warn('Skipped unsafe workspace path: ' + JSON.stringify(path.path));
      continue;
    }
    await writePulledFile(path.target, content);
    onWrite({ path: path.path, bytes: content.byteLength });
  }
}
