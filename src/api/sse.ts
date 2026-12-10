import { KaiError, readObject } from '../errors.js';
import { chatRefusal } from './refusal.js';

export class EarlyChatError extends KaiError {
  constructor(siteText: string) {
    super('API_ERROR', 'The site failed before the model started answering (it said: "' + siteText + '").');
  }
}

export type ToolCall = { toolCallId: string; name: string; input: unknown; output?: unknown };
export type ChatEvent =
  | { type: 'thread'; threadId: string }
  | { type: 'model'; modelUsed: string }
  | { type: 'text'; delta: string }
  | { type: 'text-end' }
  | { type: 'reasoning'; id: string; delta: string }
  | { type: 'reasoning-end'; id: string }
  | { type: 'tool-start'; toolCallId: string; name: string }
  | { type: 'tool-end'; toolCallId: string }
  | ({ type: 'tool' } & Omit<ToolCall, 'toolCallId'>);

export class ChatStream {
  // Retain the proposed ID even if the connection drops before the start event.
  proposedId: string | null = null;
  messageId: string | null = null;
  threadId: string | null = null;
  streamId: string | null = null;
  modelUsed: string | null = null;
  finishReason: string | null = null;
  accepted = false;
  started = false;
  private readonly texts = new Map<string, string>();
  private readonly tools = new Map<string, ToolCall>();
  private readonly emitted = new Set<string>();
  private readonly outputs = new Set<string>();
  // Starts may never get an input or output. Keep them out of the legacy tool list.
  private readonly runningTools = new Set<string>();
  private readonly reasoning = new Map<string, { parts: string[]; opened: boolean; ended: boolean }>();
  private readonly reasoningOrder: string[] = [];
  private lastTextId: string | undefined;

  constructor(
    private readonly emit: (event: ChatEvent) => void = () => {},
    private readonly redact: (message: string) => string = message => message,
    private readonly options: { chatEvents?: boolean } = {},
  ) {}

  get text() { return Array.from(this.texts.values()).join(''); }
  get answerText() { return Array.from(this.texts.values()).filter(Boolean).join('\n'); }
  get reasoningText() { return this.reasoningOrder.map(id => this.reasoning.get(id)!.parts.join('')); }
  get toolCalls() { return Array.from(this.tools.values()); }
  get toolOutputs() {
    return Array.from(this.outputs, id => this.tools.get(id)!);
  }

  private emitTool(tool: ToolCall) {
    const { toolCallId, ...details } = tool;
    if (this.emitted.has(toolCallId)) return;
    this.emitted.add(toolCallId);
    this.emit({ type: 'tool', ...details });
  }

  private event(data: string) {
    if (data === '[DONE]') return true;
    let e: Record<string, unknown> | undefined;
    try { e = readObject(JSON.parse(data)); } catch {
      throw new KaiError('NETWORK', 'The stream contained an invalid event.');
    }
    if (!e) return false;
    if (e.type === 'start-step' || (typeof e.type === 'string' &&
        /^(?:text|reasoning|tool-input|tool-output)-/.test(e.type))) this.started = true;
    switch (e.type) {
      case 'start':
        this.accepted = true;
        if (typeof e.messageId === 'string') this.messageId = e.messageId;
        break;
      case 'data-threadid':
        if (typeof e.data === 'string') {
          this.threadId = e.data;
          this.emit({ type: 'thread', threadId: e.data });
        }
        break;
      case 'data-streamid':
        if (typeof e.data === 'string') this.streamId = e.data;
        break;
      case 'data-modelname':
        if (typeof e.data === 'string') {
          this.modelUsed = e.data;
          this.emit({ type: 'model', modelUsed: e.data });
        }
        break;
      case 'text-start':
        if (typeof e.id === 'string') {
          this.accepted = true;
          if (!this.texts.has(e.id)) this.texts.set(e.id, '');
        }
        break;
      case 'text-delta':
        if (typeof e.id === 'string' && typeof e.delta === 'string') {
          this.accepted = true;
          if (this.lastTextId !== undefined && e.id !== this.lastTextId) this.emit({ type: 'text-end' });
          this.lastTextId = e.id;
          this.texts.set(e.id, (this.texts.get(e.id) ?? '') + e.delta);
          this.emit({ type: 'text', delta: e.delta });
        }
        break;
      case 'text-end':
        this.emit({ type: 'text-end' });
        break;
      case 'reasoning-start': case 'reasoning-delta': case 'reasoning-end': {
        if (!this.options.chatEvents || typeof e.id !== 'string') break;
        let part = this.reasoning.get(e.id);
        if (!part) this.reasoning.set(e.id, part = { parts: [], opened: false, ended: false });
        if (part.ended) break;
        if (e.type === 'reasoning-end') {
          part.ended = true;
          this.emit({ type: 'reasoning-end', id: e.id });
        } else if (e.type === 'reasoning-delta' && typeof e.delta === 'string') {
          part.parts.push(e.delta);
          if (!part.opened && /[\p{L}\p{N}]/u.test(e.delta)) {
            part.opened = true;
            this.reasoningOrder.push(e.id);
          }
          this.emit({ type: 'reasoning', id: e.id, delta: e.delta });
        }
        break;
      }
      case 'tool-input-start':
        if (this.options.chatEvents && typeof e.toolCallId === 'string' && typeof e.toolName === 'string' &&
            !this.runningTools.has(e.toolCallId)) {
          this.emit({ type: 'tool-start', toolCallId: e.toolCallId, name: e.toolName });
          if (this.outputs.has(e.toolCallId)) this.emit({ type: 'tool-end', toolCallId: e.toolCallId });
          else this.runningTools.add(e.toolCallId);
        }
        break;
      case 'tool-input-available':
        if (typeof e.toolCallId === 'string' && typeof e.toolName === 'string') {
          const earlier = this.tools.get(e.toolCallId);
          const tool: ToolCall = { ...earlier, toolCallId: e.toolCallId, name: e.toolName, input: e.input ?? null };
          this.tools.set(e.toolCallId, tool);
          if (Object.hasOwn(tool, 'output')) this.emitTool(tool);
        }
        break;
      case 'tool-output-available':
        if (typeof e.toolCallId === 'string') {
          if (this.runningTools.delete(e.toolCallId)) this.emit({ type: 'tool-end', toolCallId: e.toolCallId });
          const tool = this.tools.get(e.toolCallId) ?? { toolCallId: e.toolCallId, name: '', input: null };
          tool.output = e.output;
          this.tools.set(e.toolCallId, tool);
          // Concurrent calls may finish in a different order than they started.
          this.outputs.delete(e.toolCallId);
          this.outputs.add(e.toolCallId);
          if (tool.name) this.emitTool(tool);
        }
        break;
      case 'finish':
        if (typeof e.finishReason === 'string') this.finishReason = e.finishReason;
        break;
      case 'error': {
        const errorText = typeof e.errorText === 'string' ? e.errorText : 'The chat stream reported an error.';
        const safe = this.redact(errorText);
        const message = 'The site reported an error: ' + safe;
        const refusal = chatRefusal(e.code, message);
        if (refusal) throw refusal;
        if (/\bquotas?\b|\brate[-_ ]?limit(?:ed|s)?\b/i.test(errorText)) throw new KaiError('QUOTA', message);
        if (/^Economy Mode is on, so this model/i.test(errorText)) throw chatRefusal('lite_mode:chat', message);
        if (!this.started) throw new EarlyChatError(safe);
        throw new KaiError('API_ERROR', message);
      }
    }
    return false;
  }

  async consume(chunks: AsyncIterable<Uint8Array>) {
    const decoder = new TextDecoder();
    let buffer = '';
    let data: string[] = [];

    function nextLine(final: boolean) {
      const match = /[\r\n]/.exec(buffer);
      if (!match) return undefined;
      const index = match.index;
      const marker = buffer[index];
      if (!final && marker === '\r' && index === buffer.length - 1) return;
      const line = buffer.slice(0, index);
      const length = marker === '\r' && buffer[index + 1] === '\n' ? 2 : 1;
      buffer = buffer.slice(index + length);
      return line;
    }
    const drain = (final: boolean) => {
      let line: string | undefined;
      while ((line = nextLine(final)) !== undefined) {
        if (!line && data.length) {
          const done = this.event(data.join('\n'));
          data = [];
          if (done) return true;
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
      return false;
    };

    try {
      for await (const chunk of chunks) {
        buffer += decoder.decode(chunk, { stream: true });
        if (drain(false)) return;
      }
      buffer += decoder.decode();
      if (!drain(true)) throw new KaiError('NETWORK', 'The connection closed before the stream finished.');
    } catch (error) {
      if (error instanceof KaiError) throw error;
      throw new KaiError('NETWORK', 'The connection failed while receiving the stream.');
    } finally {
      for (const toolCallId of this.runningTools) this.emit({ type: 'tool-end', toolCallId });
      this.runningTools.clear();
      for (const tool of this.tools.values()) if (tool.name) this.emitTool(tool);
    }
  }
}
