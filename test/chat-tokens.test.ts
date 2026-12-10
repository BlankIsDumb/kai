import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, test, vi } from 'vitest';
import type { Message, Threads } from '../src/api/threads.js';
import { resolvePendingUsage, type ChatState } from '../src/chat/turn.js';
import { tuning } from '../src/util/estimate.js';
import { accountingDelay, cleanup, fakeSite, fns, openFull, serverFn, threadId, unfinishedAnswer } from './chat-site.js';

vi.mock('node:timers/promises', async original => {
  const timers = await original<typeof import('node:timers/promises')>();
  return { ...timers, setTimeout: vi.fn<typeof timers.setTimeout>((ms, value, options) =>
    ms === accountingDelay ? Promise.resolve(value) : timers.setTimeout(ms, value, options)) };
});

vi.setConfig({ testTimeout: 30_000 });
const originalDelay = tuning.usageRereadMs;
afterEach(async () => {
  await cleanup();
  tuning.usageRereadMs = originalDelay;
  vi.mocked(delay).mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const assistant = (id: string, metadata: Message['metadata']): Message => ({
  id, messageId: id, threadId: 'fixture-thread', type: 'chat', role: 'assistant', parts: [], createdAt: 1, updatedAt: 1,
  metadata,
});

function usageState(entries: ChatState['pendingUsage'], unknownCost: number) {
  return { pendingUsage: entries, usdMicros: 0, unknownCost, tokens: 0 } as unknown as ChatState;
}

function snapshots(...reads: Message[][]) {
  return { getMessages: async () => reads.shift() ?? [] } as unknown as Threads;
}

const signal = new AbortController().signal;

test('reconciliation applies a price, then tokens, each once', async () => {
  const state = usageState([{ threadId: 'fixture-thread', ids: ['a1'], price: true, tokens: true }], 1);
  const threads = snapshots([assistant('a1', { usdMicros: 1200 })], [assistant('a1', { usdMicros: 1200, totalTokens: 500 })],
    [assistant('a1', { usdMicros: 1200, totalTokens: 500 })]);
  await resolvePendingUsage(state, threads, signal);
  expect(state).toMatchObject({ usdMicros: 1200, unknownCost: 0, tokens: 0 });
  expect(state.pendingUsage).toEqual([{ threadId: 'fixture-thread', ids: ['a1'], price: false, tokens: true }]);
  await resolvePendingUsage(state, threads, signal);
  expect(state).toMatchObject({ usdMicros: 1200, unknownCost: 0, tokens: 500, pendingUsage: [] });
  await resolvePendingUsage(state, threads, signal);
  expect(state).toMatchObject({ usdMicros: 1200, unknownCost: 0, tokens: 500 });
});

test('reconciliation with neither known, then tokens, then the price', async () => {
  const state = usageState([{ threadId: 'fixture-thread', ids: ['a1'], price: true, tokens: true }], 1);
  const threads = snapshots([assistant('a1', {})], [assistant('a1', { totalTokens: 700 })],
    [assistant('a1', { totalTokens: 700, usdMicros: 3000 })]);
  await resolvePendingUsage(state, threads, signal);
  expect(state).toMatchObject({ usdMicros: 0, unknownCost: 1, tokens: 0 });
  await resolvePendingUsage(state, threads, signal);
  expect(state).toMatchObject({ usdMicros: 0, unknownCost: 1, tokens: 700 });
  expect(state.pendingUsage).toHaveLength(1);
  await resolvePendingUsage(state, threads, signal);
  expect(state).toMatchObject({ usdMicros: 3000, unknownCost: 0, tokens: 700, pendingUsage: [] });
});

test('a zero price resolves an unknown price; tokens already known stay counted once', async () => {
  const state = usageState([{ threadId: 'fixture-thread', ids: ['a1'], price: true, tokens: false },
    { threadId: 'fixture-thread', ids: ['a2'], price: false, tokens: true }], 1);
  const threads = snapshots([assistant('a1', { usdMicros: 0, totalTokens: 900 }), assistant('a2', { usdMicros: 50, totalTokens: 40 })]);
  await resolvePendingUsage(state, threads, signal);
  expect(state).toMatchObject({ usdMicros: 0, unknownCost: 0, tokens: 40, pendingUsage: [] });
});

test('a price-only entry goes once the price is known', async () => {
  const state = usageState([{ threadId: 'fixture-thread', ids: ['a1'] }], 1);
  await resolvePendingUsage(state, snapshots([assistant('a1', { usdMicros: 900 })]), signal);
  expect(state).toMatchObject({ usdMicros: 900, unknownCost: 0, tokens: 0, pendingUsage: [] });
});

const status = async (chat: Awaited<ReturnType<typeof openFull>>) => (await chat.term.viewport()).at(-1)!;

test('two turns with distinct answer IDs count their own tokens and charges', async () => {
  const site = await fakeSite();
  const first = structuredClone(site.messages[1]!);
  const secondId = 'synthetic-second-assistant';
  site.messages.push({ ...first, id: secondId, messageId: secondId, createdAt: Date.now() + 60_000,
    metadata: { ...first.metadata, usdMicros: 8700, totalTokens: 1000 } });
  const chat = await openFull(site, {}, { columns: 140 });
  await chat.ready();
  chat.type('first\r');
  await chat.turns(1);
  await chat.waitFor(screen => screen.includes('8.1k tok'));
  expect(await status(chat)).toMatch(/0\.0021 USD this session · 8\.1k tok$/u);
  site.options.events = site.textEvents.replace(site.messageId, secondId);
  chat.type('second\r');
  await chat.turns(2);
  await chat.waitFor(screen => screen.includes('9.1k tok'));
  expect(await status(chat)).toMatch(/0\.0108 USD this session · 9\.1k tok$/u);
  expect(await chat.quit()).toBe(0);
});

test('tokens known before the price count at the turn end; the price arrives later and tokens are not counted again', async () => {
  const site = await fakeSite();
  const noPrice = site.messages.map(message => ({ ...message,
    metadata: message.metadata && { ...message.metadata, usdMicros: undefined } }));
  let priced = false;
  site.options.hook = url => {
    if (url.pathname === '/_serverFn/' + fns.messages) return serverFn(priced ? site.messages : noPrice);
  };
  const chat = await openFull(site, {}, { columns: 140 });
  await chat.ready();
  chat.type('first\r');
  await chat.turns(1);
  await chat.waitFor(screen => screen.includes('8.1k tok'));
  expect((await chat.term.all()).join('\n')).toMatch(/ · 0 s · cost unknown · 8085 tok/u);
  expect(await status(chat)).toMatch(/0\.0000 USD this session · 8\.1k tok$/u);
  priced = true;
  chat.type('/cost\r');
  // The panel shows the exact total while its keys occupy the status bar.
  await chat.waitFor(screen => screen.includes('This session  1 message · 0.0021 USD · ≈0.21% of a day · 8085 tokens'));
  chat.type('\r');
  await chat.waitFor(screen => screen.includes('0.0021 USD this session · 8.1k tok'));
  expect(await status(chat)).toMatch(/0\.0021 USD this session · 8\.1k tok$/u);
  expect(await chat.quit()).toBe(0);
  expect((await chat.term.all()).join('\n')).toContain('Session: 1 message · $0.0021');
});

test('price and tokens first appearing on a reread are counted once', async () => {
  const site = await fakeSite();
  let reads = 0;
  site.options.hook = url => {
    if (url.pathname !== '/_serverFn/' + fns.messages) return;
    return serverFn(++reads === 1 ? site.messages.map(message => ({ ...message, metadata: undefined })) : site.messages);
  };
  const chat = await openFull(site, {}, { columns: 140 });
  await chat.ready();
  chat.type('first\r');
  await chat.turns(1);
  await chat.waitFor(screen => screen.includes('8.1k tok'));
  expect(reads).toBe(2);
  expect((await chat.term.all()).join('\n')).toMatch(/ · 0\.0021 USD · ≈0\.21% of today · 8085 tok/u);
  expect(await status(chat)).toMatch(/0\.0021 USD this session · 8\.1k tok$/u);
  expect(await chat.quit()).toBe(0);
});

test('a price-only reread preserves the first known token count', async () => {
  const site = await fakeSite();
  const snapshots = [{ totalTokens: 500 }, { totalTokens: 800 }, { usdMicros: 2134 }];
  let reads = 0;
  site.options.hook = url => {
    if (url.pathname !== '/_serverFn/' + fns.messages) return;
    const metadata = snapshots[reads++];
    return serverFn(site.messages.map(message => message.messageId === site.messageId ? { ...message, metadata } : message));
  };
  const chat = await openFull(site, {}, { columns: 140 });
  await chat.ready();
  chat.type('first\r');
  await chat.turns(1);
  await chat.waitFor(screen => screen.split('\n').at(-1)!.endsWith(' · 500 tok'));
  expect(await status(chat)).toMatch(/0\.0021 USD this session · 500 tok$/u);
  expect((await chat.term.all()).join('\n')).toMatch(/ · 0\.0021 USD · ≈0\.21% of today · 500 tok/u);
  expect(reads).toBe(3);
  expect(await chat.quit()).toBe(0);
  expect(reads).toBe(3);
});

test('a stopped turn whose usage was unknown is reconciled later, once', async () => {
  const site = await fakeSite();
  let reads = 0;
  site.options.hook = (url, init) => {
    if (url.pathname === '/api/chat') return unfinishedAnswer(site.textEvents, init.signal!);
    if (url.pathname === '/_serverFn/' + fns.messages) return serverFn(++reads === 1 ? [] : site.messages);
  };
  const chat = await openFull(site, {}, { columns: 140 });
  await chat.ready();
  chat.type('stop me\r');
  await chat.waitFor(screen => screen.includes('▌ stop me'));
  await delay(50);
  chat.type('\x1b');
  await chat.waitFor(screen => screen.includes('Press Esc again to stop'));
  chat.type('\x1b');
  await chat.turns(1);
  expect((await chat.term.all()).join('\n')).toContain('(stopped — the site may still finish and bill this answer)');
  expect(await status(chat)).toMatch(/0\.0000 USD this session$/u);
  const costRows = (all: string) => all.match(/This session  1 message · 0\.0021 USD · ≈0\.21% of a day · 8085 tokens/gu)?.length ?? 0;
  chat.type('/cost\r');
  await chat.waitFor((_screen, all) => costRows(all) === 1);
  chat.type('\r');
  await chat.waitFor((screen, all) => costRows(all) === 0 && screen.includes('0.0021 USD this session · 8.1k tok'));
  expect(await status(chat)).toMatch(/0\.0021 USD this session · 8\.1k tok$/u);
  expect(reads).toBe(2);
  // The entry is gone: a second /cost reads nothing more and counts nothing again.
  chat.type('/cost\r');
  await chat.waitFor((_screen, all) => costRows(all) === 1);
  chat.type('\r');
  await chat.waitFor((screen, all) => costRows(all) === 0 && screen.includes('0.0021 USD this session · 8.1k tok'));
  expect(reads).toBe(2);
  expect(await status(chat)).toMatch(/0\.0021 USD this session · 8\.1k tok$/u);
  expect(await chat.quit()).toBe(0);
  expect((await chat.term.all()).join('\n')).toContain('Session: 1 message · $0.0021 · continue with: kai chat --select ' + threadId);
});
