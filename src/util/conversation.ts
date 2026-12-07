import { isTimestamp, type Message } from '../api/threads.js';
import { EarlyChatError } from '../api/sse.js';
import { sameModel } from './estimate.js';
import type { PreSend } from './history.js';

export type AnswerContext = {
  contextTokens: number | null; lastPromptTokens: number | null; lastAnswerAt: number | null; lastModel: string | null;
};

export const unknownContext: AnswerContext = {
  contextTokens: null, lastPromptTokens: null, lastAnswerAt: null, lastModel: null,
};

export function answerContext(usage: {
  promptTokens?: number | null; completionTokens?: number | null; modelId?: string | null;
} | null | undefined, answeredAt: number | null): AnswerContext {
  const { promptTokens, completionTokens } = usage ?? {};
  if (promptTokens == null || completionTokens == null || promptTokens < 0 || completionTokens < 0 ||
      !Number.isFinite(promptTokens + completionTokens)) return unknownContext;
  return { contextTokens: promptTokens + completionTokens, lastPromptTokens: promptTokens,
    lastAnswerAt: answeredAt, lastModel: usage?.modelId ?? null };
}

export function newestAssistant(messages: Message[]) {
  let message: Message | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== 'assistant') continue;
    message = messages[i];
    break;
  }
  const model = message?.metadata?.modelId ?? message?.modelId ?? null;
  const time = isTimestamp(message?.updatedAt) ? message.updatedAt : message?.createdAt ?? null;
  const context = answerContext(message?.metadata, time);
  return { model, ...context, lastModel: context.contextTokens === null ? null : model };
}

export function preSendContext(newChat: boolean, model: string, context = unknownContext):
  Pick<PreSend, 'contextTokens' | 'priorPromptTokens' | 'secondsSinceLastAnswer' | 'sameModel' | 'newChat'> {
  const { contextTokens, lastPromptTokens, lastAnswerAt, lastModel } = newChat ? unknownContext : context;
  return { newChat, contextTokens, priorPromptTokens: lastPromptTokens,
    secondsSinceLastAnswer: lastAnswerAt === null ? null : (Date.now() - lastAnswerAt) / 1000,
    sameModel: newChat ? null : lastModel !== null && sameModel(lastModel, model) };
}

export type ImageStatus = 'no' | 'maybe' | 'yes';

export function historyHasImage(messages: Message[]) {
  return messages.some(message => message.role === 'user' && message.parts.some(part =>
    part.type === 'file' && [part.mimeType, part.mediaType].some(mime =>
      typeof mime === 'string' && mime.startsWith('image/'))));
}

export function addImageHint(error: unknown, attachedImage: boolean, sentToChat: boolean, status: ImageStatus) {
  if (!(error instanceof EarlyChatError)) return;
  let hint: string | undefined;
  if (attachedImage) {
    hint = sentToChat
      ? "This message had an image attached. Some models on the site fail on images, and keep failing for the rest of a chat that holds one. Switch model and ask again. The image may already be in this chat; attach it again only if the new model can't see it."
      : 'This message had an image attached. Some models on the site fail on images. Try another model.';
  } else if (status === 'yes') {
    hint = 'This chat has an image in it. Some models on the site fail on images, and keep failing for the rest of that chat. Switch model and ask again.';
  } else if (status === 'maybe') {
    hint = 'An image was sent to this chat earlier and may still be in it. Some models on the site fail on images, and keep failing for the rest of a chat that holds one. Switch model and ask again.';
  }
  if (hint) error.message += ' ' + hint;
}
