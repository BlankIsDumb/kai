import { fromJSON, toJSON } from 'seroval';
import { KaiError, readObject } from '../errors.js';

export function decodeServerFn(value: unknown): unknown {
  try {
    const node = readObject(value);
    if (!node || typeof node.t !== 'number') throw new Error();
    // TanStack sends the bare node. The library expects the same envelope it produces for payloads.
    const envelope = { t: value as ReturnType<typeof toJSON>['t'], f: 127, m: [] };
    return fromJSON(envelope) as unknown;
  } catch {
    throw new KaiError('SITE_CHANGED', 'Could not decode a server-function response.');
  }
}

export function encodePayload(value: { data: unknown }) {
  const { t } = toJSON(value);
  return { t, f: 127, m: [] };
}

