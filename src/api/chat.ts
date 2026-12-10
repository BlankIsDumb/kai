import { randomBytes } from 'node:crypto';
import type { Effort } from '../config.js';
import { KaiError } from '../errors.js';
import type { Http } from './http.js';
import type { ChatStream } from './sse.js';

const id = () => randomBytes(16).toString('base64url').slice(0, 21);

export function chatBody(request: {
  model: string; effort: Effort; prompt: string; thread?: string; web: boolean;
  files?: { key: string; mimeType: string; filename: string }[];
}) {
  const files = (request.files ?? []).map(({ key, mimeType, filename }) => ({ type: 'file', data: key, mimeType, filename }));
  return {
    ...(request.thread === undefined ? {} : { id: request.thread }),
    proposedNewAssistantId: id(),
    model: request.model,
    message: { role: 'user', messageId: id(), parts: [...files, { type: 'text', text: request.prompt }] },
    enabledTools: request.web ? ['web_search'] : [],
    tutorMode: false, imageSize: '1:1', reasoningEffort: request.effort,
    mcpOverrides: {}, trigger: 'submit-message',
  };
}

export async function sendChat(
  http: Http, stream: ChatStream,
  request: Parameters<typeof chatBody>[0] & {
    signal?: AbortSignal; requireAccepted?: boolean; acceptedLabel?: string; beforeSend?: () => void;
    beforeFetch?: () => void;
  }, timeout: number,
) {
  const signal = http.signal(AbortSignal.any([AbortSignal.timeout(timeout * 1000), ...(request.signal ? [request.signal] : [])]));
  const stopped = () => request.signal?.aborted && signal.reason === request.signal.reason;
  const body = chatBody(request);
  stream.proposedId = body.proposedNewAssistantId;
  try {
    const response = await http.request('/api/chat', {
      method: 'POST', bearer: true, chat: true, signal, beforeSend: request.beforeSend, beforeFetch: request.beforeFetch,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (request.requireAccepted && response.status !== 200) {
      await response.body?.cancel();
      throw new KaiError('API_ERROR', 'The chat request failed (HTTP ' + response.status + ').');
    }
    if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') || !response.body) {
      await response.body?.cancel();
      throw new KaiError('SITE_CHANGED', 'The chat response was not an event stream.');
    }
    await stream.consume(response.body);
    if (stopped()) signal.throwIfAborted();
    if (request.requireAccepted && !stream.accepted) {
      throw new KaiError('NETWORK', 'The event stream ended before the ' + (request.acceptedLabel ?? 'review') + ' was accepted.');
    }
    return body.proposedNewAssistantId;
  } catch (error) {
    if (stopped()) throw new KaiError('INTERRUPTED', 'Stopped.');
    if (signal.aborted) throw http.network(signal);
    throw error;
  }
}

const families = ['fable', 'opus', 'sonnet', 'haiku', 'sol', 'astra', 'luna', 'terra', 'gemini', 'deepseek', 'grok', 'kimi'];
const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

export function appearsSwapped(model: string, modelUsed: string) {
  const requested = normalize(model);
  const family = families.find(token => requested.includes(token));
  return family !== undefined && !normalize(modelUsed).includes(family);
}
