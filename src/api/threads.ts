import { readObject } from '../errors.js';
import type { Discovery } from './discovery.js';
import { downloadVersion } from './workspace.js';

export type Thread = {
  id: string; title: string; createdAt: number; updatedAt: number; pinned?: boolean | null; isLive: boolean;
  [key: string]: unknown;
};
export type MessagePart = { type: string; [key: string]: unknown };
export type MessageMetadata = {
  modelId?: string | null; modelName?: string | null; usdMicros?: number | null;
  promptTokens?: number | null; completionTokens?: number | null; reasoningTokens?: number | null;
  totalTokens?: number | null; incomplete?: boolean | null; quotaCharged?: boolean | null;
  [key: string]: unknown;
};
export type Message = {
  id: string; messageId: string; role: 'user' | 'assistant' | 'system'; parts: MessagePart[]; createdAt: number;
  updatedAt?: number;
  modelId?: string | null; metadata?: MessageMetadata | null;
  [key: string]: unknown;
};
export type ThreadPage = { page: Thread[]; isDone: boolean; cursor: string | null };
export type WorkspaceFile = {
  id: string; path: string; versionId: string; version: number; size: number; kind: string; contentType: string;
  source: string; editable: boolean; createdAt: number; updatedAt: number; [key: string]: unknown;
};
type ServerPage = { page: Thread[]; isDone: boolean; continueCursor: string };

export function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Math.abs(value) <= 8.64e15;
}

function optional(value: unknown, type: 'string' | 'boolean' | 'number') {
  return value == null || (typeof value === type && (typeof value !== 'number' || Number.isFinite(value)));
}

function isThread(value: unknown): value is Thread {
  const data = readObject(value);
  return typeof data?.id === 'string' && typeof data.title === 'string' && isTimestamp(data.createdAt) &&
    isTimestamp(data.updatedAt) && typeof data.isLive === 'boolean' && optional(data.pinned, 'boolean');
}

function isServerPage(value: unknown): value is ServerPage {
  const data = readObject(value);
  return Array.isArray(data?.page) && data.page.every(isThread) && typeof data.isDone === 'boolean' &&
    typeof data.continueCursor === 'string' && (data.isDone || data.continueCursor.length > 0);
}

function isMetadata(value: unknown) {
  if (value == null) return true;
  const data = readObject(value);
  return !!data && ['modelId', 'modelName'].every(key => optional(data[key], 'string')) &&
    ['usdMicros', 'promptTokens', 'completionTokens', 'reasoningTokens', 'totalTokens']
      .every(key => optional(data[key], 'number')) &&
    optional(data.incomplete, 'boolean') && optional(data.quotaCharged, 'boolean');
}

function isMessage(value: unknown): value is Message {
  const data = readObject(value);
  return typeof data?.id === 'string' && typeof data.messageId === 'string' &&
    (data.role === 'user' || data.role === 'assistant' || data.role === 'system') && isTimestamp(data.createdAt) &&
    optional(data.modelId, 'string') && (data.role === 'system' || isMetadata(data.metadata)) && Array.isArray(data.parts) &&
    data.parts.every(value => {
      const part = readObject(value);
      if (typeof part?.type !== 'string') return false;
      if (part.type === 'text') return typeof part.text === 'string';
      if (part.type === 'reasoning') return optional(part.text, 'string');
      return !part.type.startsWith('tool-') || optional(part.state, 'string');
    });
}

function normalizePage({ page, isDone, continueCursor }: ServerPage): ThreadPage {
  return { page, isDone, cursor: isDone ? null : continueCursor };
}

function isWorkspaceFile(value: unknown): value is WorkspaceFile {
  const file = readObject(value);
  return !!file && ['id', 'path', 'versionId', 'kind', 'contentType', 'source'].every(key => typeof file[key] === 'string') &&
    ['version', 'size'].every(key => typeof file[key] === 'number' && Number.isFinite(file[key])) &&
    typeof file.editable === 'boolean' && isTimestamp(file.createdAt) && isTimestamp(file.updatedAt);
}

export class Threads {
  private uploadedThread?: string;

  constructor(private readonly discovery: Discovery) {}

  async listThreads(opts: { numItems: number; cursor?: string }, signal?: AbortSignal): Promise<ThreadPage> {
    return normalizePage(await this.discovery.callThread('threadList', opts, isServerPage, signal));
  }

  async searchThreads(query: string, numItems: number, cursor?: string, signal?: AbortSignal): Promise<ThreadPage> {
    return normalizePage(await this.discovery.callThread('threadSearch', {
      query, numItems, ...(cursor === undefined ? {} : { cursor }),
    }, isServerPage, signal));
  }

  getThread(threadId: string, signal?: AbortSignal): Promise<Thread | null> {
    return this.discovery.callThread('thread', { threadId },
      (value): value is Thread | null => value === null || (isThread(value) && value.id === threadId), signal);
  }

  getMessages(threadId: string, signal?: AbortSignal): Promise<Message[]> {
    return this.discovery.callThread('messages', { threadId }, (value): value is Message[] =>
      Array.isArray(value) && value.every(message => isMessage(message) &&
        (message.threadId === undefined || message.threadId === threadId)), signal);
  }

  hintWorkspace(threadId: string) {
    this.uploadedThread = threadId;
  }

  listWorkspace(threadId: string, signal?: AbortSignal): Promise<WorkspaceFile[]> {
    const find = async () => {
      const hints = this.uploadedThread ? [this.uploadedThread, threadId] : [threadId];
      return this.discovery.findWorkspaceFn(hints, signal, async probeSignal => {
        const recent = await this.listThreads({ numItems: 10 }, probeSignal);
        return recent.page.slice(0, 10).map(thread => thread.id);
      });
    };
    return this.discovery.callThread('workspaceFiles', { threadId }, (value): value is WorkspaceFile[] =>
      Array.isArray(value) && value.every(isWorkspaceFile), signal, find);
  }

  downloadVersion(versionId: string, signal?: AbortSignal): Promise<Uint8Array> {
    return downloadVersion(this.discovery.http, versionId, signal);
  }
}
