import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import lockfile from 'proper-lockfile';
import { toJSON } from 'seroval';
import { afterEach, expect, test, vi } from 'vitest';
import type { Quota } from '../src/api/data.js';
import { Http } from '../src/api/http.js';
import type { Message, MessageMetadata } from '../src/api/threads.js';
import { SITE, SessionStore } from '../src/auth/cookies.js';
import { runCheck, type CheckOptions } from '../src/commands/check.js';
import type { CheckResult } from '../src/output.js';
import { paths } from '../src/paths.js';
import * as checkFiles from '../src/util/check-files.js';
import { tuning } from '../src/util/estimate.js';
import { fileBlock } from '../src/util/files.js';
import { runGit } from '../src/util/review.js';

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(), setTimeout: vi.fn(async () => undefined),
}));
vi.mock('node:perf_hooks', async importOriginal => ({
  ...await importOriginal<typeof import('node:perf_hooks')>(), performance: { now: () => 1000 },
}));

const scratch: string[] = [];
const model = 'gpt-6-1-sol';
const thread = 'fixture-check-thread';
const baseTime = 46_000;
const [quotaId, estimateId, economyId, messageId] = ['a', 'b', 'c', 'd'].map(letter => letter.repeat(64));
const bucket = (usedPercent: number, resetAt: number) => ({
  usedPercent, remainingPercent: 100 - usedPercent, status: 'available', resetAt,
});
const quotas = (daily: number, weekly = 0): Quota => ({
  daily: bucket(daily, 100), weekly: bucket(weekly, 200), combined: bucket((daily + 5 * weekly) / 6, 200),
});
const server = (result: unknown) => Response.json(toJSON({ result }).t);
const part = (id: string, role: Message['role'], time: number, metadata?: MessageMetadata): Message =>
  ({ id, messageId: id, role, createdAt: time, updatedAt: time + 500, parts: [], metadata });
const summary = (time: number) => part('fixture-summary', 'system', time, { compactionSourceMessageIds: ['fixture-answer-2'] });
const finding = (summary = 'The binding already exists.') => ({
  severity: 'high', kind: 'CODE', section: 'plan.md A', file: 'src/core.ts', line: 2, quote: 'return sampleValue',
  summary, scenario: 'An extra binding would handle the same event.', fix: 'Reuse the binding.',
});
const more = (requests: unknown[] = [{ file: 'src/core.ts', from: 1, to: 1 }], findings = [finding()]) =>
  ({ status: 'more', requests, findings });
const final = (verdict = 'READY', findings = [finding()]) => ({ status: 'final', verdict, findings, unchecked: [] });

type Reply = {
  answer?: unknown; raw?: string; thread?: string | null; modelName?: string; finish?: string;
  metadata?: MessageMetadata | null; time?: number; error?: string; refused?: number;
  threadEvents?: string[]; reportedId?: string | null | ((posts: readonly Post[]) => string);
  tools?: string[]; disconnect?: boolean;
};
type Post = { id?: string; model: string; enabledTools: string[]; proposedNewAssistantId: string;
  message: { messageId: string; parts: [{ text: string }] } };
type ReadHook = (nth: number, messages: Message[]) => Response | Message[] | void | Promise<Response | Message[] | void>;
type FixtureOptions = {
  post?: (nth: number, send: number, body: Post) => Response | void | Promise<Response | void>;
  read?: ReadHook; quota?: (nth: number) => Response | Quota | void | Promise<Response | Quota | void>;
  economy?: unknown; funds?: Quota;
};

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture(replies: Reply[], options: FixtureOptions = {}) {
  await mkdir('.tmp-test', { recursive: true });
  const dir = await mkdtemp(resolve('.tmp-test', 'check-run-'));
  scratch.push(dir);
  vi.stubEnv('KAI_HOME', dir);
  vi.stubEnv('KAI_USERNAME', '');
  vi.stubEnv('KAI_PASSWORD', '');
  const storage = paths();
  const session = new SessionStore(storage.session);
  session.jar.setCookieSync('session=check-fixture-secret; Secure; Path=/', SITE);
  const exp = Math.floor(Date.now() / 1000) + 10_000;
  session.setToken('header.' + Buffer.from(JSON.stringify({ exp })).toString('base64url') + '.signature');
  await session.save();
  await writeFile(storage.endpoints, JSON.stringify({ bundle: 'index-fixture.js', discoveredAt: Date.now(), checkedAt: Date.now(),
    candidates: [], fns: { quota: quotaId, estimates: estimateId, economy: economyId, messages: messageId } }));
  const repo = join(dir, 'repo');
  await mkdir(join(repo, 'src'), { recursive: true });
  await runGit(repo, ['init']);
  await writeFile(join(repo, 'src/core.ts'), 'return sampleValue;\nreturn anotherValue;\n');
  await writeFile(join(repo, 'src/side.ts'), 'let sideValue = true;\n');
  const document = join(dir, 'plan.md');
  await writeFile(document, 'Check the handler phase and its event.');
  const attempts: Post[] = [];
  const posted: Post[] = [];
  const messages: Message[] = [];
  const reads: number[] = [];
  const quotaReads: number[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/chat') {
      const body = JSON.parse(String(init?.body)) as Post;
      attempts.push(body);
      const scripted = await options.post?.(attempts.length, posted.length + 1, body);
      if (scripted) return scripted;
      const reply = replies[posted.length];
      if (!reply) throw new Error('Unexpected logical check send ' + (posted.length + 1));
      posted.push(body);
      if (reply.refused) return new Response(null, { status: reply.refused });
      const turn = posted.length;
      const id = 'fixture-answer-' + turn;
      const time = reply.time ?? baseTime + turn * 1000;
      messages.push(part(body.message.messageId, 'user', time - 100), part(id, 'assistant', time,
        reply.metadata === null ? undefined : {
          modelId: model, usdMicros: 1000 * turn, promptTokens: 9000 + (turn - 1) * 2510, completionTokens: 2500,
          totalTokens: 11_500 + (turn - 1) * 2510, ...reply.metadata,
        }));
      const raw = reply.raw ?? '~~~json\n' + JSON.stringify(reply.answer) + '\n~~~';
      const threadEvents = reply.threadEvents ?? (reply.thread === null ? [] : [reply.thread ?? thread]);
      const reportedId = typeof reply.reportedId === 'function' ? reply.reportedId(posted) : reply.reportedId;
      const events = [
        ...(reportedId === null ? [] : [{ type: 'start', messageId: reportedId ?? id }]),
        ...threadEvents.map(data => ({ type: 'data-threadid', data })),
        { type: 'data-modelname', data: reply.modelName ?? 'Fixture Sol' },
        ...(raw ? [{ type: 'text-delta', id: 'text', delta: raw }] : []),
        ...(reply.tools ?? []).map((toolName, i) => ({
          type: 'tool-input-available', toolName, toolCallId: 'fixture-tool-' + i, input: null,
        })),
        ...(reply.disconnect ? [] : reply.error ? [{ type: 'error', errorText: reply.error }] :
          [{ type: 'finish', finishReason: reply.finish ?? 'stop' }]),
      ];
      return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') +
        (reply.disconnect ? '' : 'data: [DONE]\n\n'),
        { headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.pathname === '/_serverFn/' + quotaId) {
      quotaReads.push(quotaReads.length + 1);
      const scripted = await options.quota?.(quotaReads.length);
      if (scripted instanceof Response) return scripted;
      return server(scripted ?? (quotaReads.length === 1 ? options.funds ?? quotas(0) : quotas(1)));
    }
    if (url.pathname === '/_serverFn/' + estimateId) {
      return server({ estimates: { [model]: { weeklyPercent: 5, weeklyPercentPer100kTokens: 5 } } });
    }
    if (url.pathname === '/_serverFn/' + economyId) {
      return server(options.economy ?? { enabled: false, allowedModelIds: [model], fallbackModelId: null });
    }
    if (url.pathname === '/_serverFn/' + messageId) {
      reads.push(reads.length + 1);
      const scripted = await options.read?.(reads.length, [...messages]);
      return scripted instanceof Response ? scripted : server(scripted ?? messages);
    }
    throw new Error('Unstubbed offline request: ' + url.pathname);
  });
  const run = async (extra: Partial<CheckOptions> = {}, flags: Partial<Parameters<typeof runCheck>[0]> = {},
    signal = new AbortController().signal, table = tuning) => {
    let stdout = '';
    let stderr = '';
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { stdout += String(chunk); return true; });
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr += String(chunk); return true; });
    try {
      const exit = await runCheck({ lock: true, lockWait: 0, json: true, ...flags }, { repo, timeout: 30, ...extra }, [document], signal, table);
      return { exit, result: flags.json === false ? undefined as unknown as CheckResult : JSON.parse(stdout) as CheckResult, stdout, stderr };
    } finally {
      out.mockRestore(); err.mockRestore();
    }
  };
  return { attempts, posted, reads, quotaReads, storage, run, dir, repo, document,
    prompt: (n: number) => posted[n]?.message.parts[0].text ?? '',
    history: async () => (await readFile(storage.history, 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
  };
}

function loseLock() {
  const lock = lockfile.lock;
  let lose: (() => void) | undefined;
  vi.spyOn(lockfile, 'lock').mockImplementation((path, options) => {
    if (path === paths().lock) lose = () => options?.onCompromised?.(new Error('Fixture lock loss'));
    return lock(path, options);
  });
  return () => lose!();
}

test.each([['READY', 0, thread], ['NOT READY', 10, thread], ['READY', 0, null],
  ['NOT READY', 10, null]] as const)('a first final answer (%s, %i, %s)', async (verdict, exit, chat) => {
  const api = await fixture([{ answer: final(verdict), thread: chat }]);
  const run = await api.run({ include: ['src/core.ts'] });
  expect(run.exit).toBe(exit);
  expect(run.result).toMatchObject({ verdict, threadId: chat, files: ['src/core.ts'], check: { complete: true, sends: 1,
    findings: [{ quoteCheck: 'moved', claimedLine: 2, line: 1 }], allowance: { leftTokens: expect.any(Number) } } });
  expect(api.posted[0]?.enabledTools).toEqual([]);
  expect(run.stderr).toContain('check: 1 documents');
  expect(run.result.warnings.some(warning => warning.startsWith('check:'))).toBe(false);
  expect(await api.history()).toMatchObject([{ cmd: 'check', complete: true, pre: { autoFiles: null }, allowanceUsd: .7, sends: 1 }]);
});

test('two request rounds verify independently and the final findings replace provisional ones', async () => {
  const api = await fixture([
    { answer: more() }, { answer: more([{ search: 'sideValue', in: 'src/' }], [finding('More detail')]), thread: null },
    { answer: final('READY', [{ ...finding('Final statement'), file: 'src/side.ts', quote: 'let sideValue = true;', line: 1 }]) },
  ]);
  const { exit, result, stderr } = await api.run({ rounds: 3 });
  expect(exit).toBe(0);
  expect(api.reads).toEqual([1, 2, 3]);
  expect(api.posted.map(post => post.id ?? null)).toEqual([null, thread, thread]);
  expect(api.prompt(1)).toContain('<file path="src/core.ts" lines="1-1">');
  expect(api.prompt(2)).toContain('src/side.ts:1: let sideValue = true;');
  expect(result.check.findings).toMatchObject([{ summary: 'Final statement', quoteCheck: 'verified' }]);
  expect(result.usage?.usdMicros).toBe(6000);
  expect(result.check.allowance).toMatchObject({ spentUsd: .005, estimated: false });
  expect(result.files).toEqual(['src/core.ts', 'src/side.ts']);
  expect(stderr).toMatch(/round 2: 1 file[\s\S]*round 3: 1 search/);
});

test('check uses the reread snapshot before committing an answer ID and charge', async () => {
  const api = await fixture([{ answer: final() }], {
    read: (n, messages) => n === 1 ? messages.map(message => message.role === 'assistant'
      ? { ...message, messageId: api.posted[0]!.proposedNewAssistantId, metadata: undefined } : message) : messages,
  });
  const { result } = await api.run();
  expect(api.reads).toEqual([1, 2]);
  expect(result.usage).toMatchObject({ usd: .001 });
  expect((await api.history())[0].turns).toMatchObject([{ messageId: 'fixture-answer-1', usdMicros: 1000 }]);
});

test('check keeps rereading when an unmatched earlier send can claim the reported ID', async () => {
  const api = await fixture([{ answer: more() }, { answer: final(), reportedId: 'fixture-answer-1' }], {
    read: (_n, messages) => {
      if (api.posted.length === 1) return messages.filter(message => message.role === 'user');
      const firstFollowUpRead = api.reads.length === 2 + tuning.usageRereads;
      return messages.map(message => message.messageId === 'fixture-answer-2' ? {
        ...message, messageId: api.posted[1]!.proposedNewAssistantId,
        metadata: { ...message.metadata, usdMicros: firstFollowUpRead ? null : 2000 },
      } : message);
    },
  });
  const run = await api.run();
  expect(api.reads).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(run.exit).toBe(0);
  expect(run.result.usage?.usdMicros).toBe(3000);
  expect((await api.history())[0].turns).toMatchObject([
    { messageId: 'fixture-answer-1', usdMicros: 1000 }, { messageId: api.posted[1]!.proposedNewAssistantId, usdMicros: 2000 },
  ]);
});

test.each([-1, 0.5, 0])('check stops rereading only on a valid charge (%s on the first read)', async initialCharge => {
  const api = await fixture([{ answer: final() }], {
    read: (n, messages) => messages.map(message => message.role === 'assistant' ? {
      ...message, metadata: { ...message.metadata, usdMicros: n === 1 ? initialCharge : 100 },
    } : message),
  });
  const { result } = await api.run();
  const charge = initialCharge === 0 ? 0 : 100;
  expect(api.reads).toEqual(initialCharge === 0 ? [1] : [1, 2]);
  expect(result.usage?.usdMicros).toBe(charge);
  expect((await api.history())[0].turns).toMatchObject([{ usdMicros: charge }]);
});

test.each([0, 1, 3])('enforces exactly %i follow-ups when the checker never gives a final', async rounds => {
  const api = await fixture(Array.from({ length: rounds + 1 }, () => ({ answer: more([false], []) })));
  const { exit, result } = await api.run({ rounds });
  expect(exit).toBe(1);
  expect(result.verdict).toBe('INCOMPLETE');
  expect(result.check.sends).toBe(rounds + 1);
  expect(result.check.requests.at(-1)).toMatchObject({ kind: 'invalid', reason: 'no more rounds' });
  expect(api.prompt(rounds)).toContain(rounds ? 'No more requests can be served.' : 'No requests can be served in this run.');
});

test('records overflow requests and prints just one overflow line', async () => {
  const api = await fixture([{ answer: more(Array.from({ length: 34 }, () => null), []) }, { answer: final() }]);
  const { exit, result } = await api.run();
  expect(exit).toBe(0);
  expect(result.check.requests.slice(0, 30).every(request => request.reason === 'invalid request')).toBe(true);
  expect(result.check.requests.slice(30).map(request => request.reason)).toEqual(Array(4).fill('too many requests in one answer'));
  expect(api.prompt(1)).toContain('- and 4 more requests: not sent (too many requests in one answer)');
});

test.each([
  [{ answer: final(), refused: 503 }, 1, 'ok', false],
  [{ answer: final(), finish: 'length' }, 6, 'ok', true],
  [{ raw: '~~~json\n{}\n~~~' }, 1, 'invalid', true],
  [{ answer: final(), metadata: { modelId: 'other-model' } }, 5, 'ok', true],
  [{ answer: { ...final(), findings: 'invalid' } }, 1, 'invalid', true],
  [{ answer: final(), thread: 'another-fixture-thread' }, 7, 'ok', true],
] as [Reply, number, string, boolean][])('keeps provisional findings when a follow-up fails (%j)', async (reply, exit, json, sent) => {
  const api = await fixture([{ answer: more() }, reply]);
  const run = await api.run();
  expect(run.exit).toBe(exit);
  expect(run.result).toMatchObject({ verdict: 'INCOMPLETE', check: { json, complete: false, sends: 2,
    findings: [{ summary: finding().summary }], requests: [{ sent, reason: sent ? null : 'send failed' }] } });
});

test('both prompts tell the checker to answer without site tools', async () => {
  const api = await fixture([{ answer: more() }, { answer: more([]) }, { answer: final() }]);
  expect((await api.run()).exit).toBe(0);
  expect(api.prompt(0)).toContain('Do not call any tool in this chat (list_files, read_file, write_file, ask_user, web search or any other).');
  expect(api.prompt(0)).toContain('Ask for material only through "requests"\nin your answer.');
  expect(api.prompt(1)).toContain('Reply with the json block as before, without calling any tool.');
});

test('the instructions keep file and quote to the repository', async () => {
  const api = await fixture([{ answer: final() }]);
  expect((await api.run()).exit).toBe(0);
  expect(api.prompt(0)).toContain('- "file" and "quote" always come from the repository, never from the documents. A finding about the documents\n' +
    '  alone has "file": null and "quote": null.');
  expect(api.prompt(0)).toContain('"file": "<repository path or null>"');
});

test('sizes the next round from the posted text when tools tripled the saved prompt count', async () => {
  let counted = 0;
  const completionTokens = 2500;
  const table = { ...tuning, check: { ...tuning.check, contextCapTokens: 20_000 } };
  const api = await fixture([{ answer: more(), tools: ['read_file'] }, { raw: 'No check JSON', tools: ['list_files'] }], {
    post: (n, _send, body) => {
      if (n === 1) counted = table.overhead + Math.ceil(body.message.parts[0].text.length / table.charsPerToken.review);
    },
    read: (_n, messages) => messages.map(message => message.messageId === 'fixture-answer-1' ?
      { ...message, metadata: { ...message.metadata, promptTokens: counted * 3, completionTokens } } : message),
  });
  const { result } = await api.run({}, {}, undefined, table);
  expect(result.check.sends).toBe(2);
  expect(result.check.allowance?.leftTokens).toBe(table.check.contextCapTokens - counted - completionTokens - table.check.followUpTokens);
  expect(result.warnings.filter(message => message ===
    "The checker used the site's own tools; that round's token counts aren't used for sizing.")).toHaveLength(1);
  expect((await api.history())[0].turns[0].promptTokens).toBe(counted * 3);
});

test('a much larger saved prompt does not change the size of a later file', async () => {
  const api = await fixture([{ answer: more([{ file: 'src/side.ts' }]), metadata: { promptTokens: 90_000 } }, { answer: final() }]);
  const text = 'const sample = true;\n'.repeat(24);
  await writeFile(join(api.repo, 'src/side.ts'), text);
  expect((await api.run()).exit).toBe(0);
  const tokens = Math.ceil(fileBlock('src/side.ts', text).length / tuning.charsPerToken.review);
  expect(api.prompt(1)).toContain('- src/side.ts: sent (' + tokens + ' tokens)');
});

test.each([{ raw: 'No check JSON' }, { raw: 'Partial answer', finish: 'length' }])(
  'reads exact charges before rejecting a follow-up (%j)', async reply => {
    const api = await fixture([{ answer: more() }, reply]);
    const { result } = await api.run();
    expect(result).toMatchObject({ verdict: 'INCOMPLETE', usage: { usd: .003 }, check: { allowance: { estimated: false } } });
    expect(api.reads).toHaveLength(2);
    expect((await api.history())[0].turns).toMatchObject([
      { messageId: 'fixture-answer-1', matched: true }, { messageId: 'fixture-answer-2', matched: true },
    ]);
  });

test.each([thread, null])('reads the charge for an invalid first answer only with a chat ID (%s)', async chat => {
  const api = await fixture([{ raw: 'No check JSON', thread: chat }]);
  const { result } = await api.run();
  expect(result.usage?.usd ?? null).toBe(chat ? .001 : null);
  expect(api.reads).toHaveLength(chat ? 1 : 0);
});

test.each([{ tools: ['ask_user'] }, { tools: ['ask_user', 'read_file', 'ask_user'] }])(
  'shows a tool-only follow-up in the result (%j)', async ({ tools }) => {
    const api = await fixture([{ answer: more() }, { raw: '', tools }]);
    const { result } = await api.run();
    expect(result).toMatchObject({
      text: '', toolCalls: tools.map(name => ({ name })),
      error: { code: 'API_ERROR', message: 'The answer had no valid check JSON. The checker called a site tool instead of answering: ' +
        [...new Set(tools)].join(', ') + '.' },
      check: { findings: [{ summary: finding().summary }] },
    });
  });

test('a tool call before start survives a follow-up network error', async () => {
  const api = await fixture([{ answer: more() },
    { raw: '', reportedId: null, modelName: 'Fixture Sol Follow-up', tools: ['ask_user'], disconnect: true }]);
  const { result } = await api.run();
  expect(result).toMatchObject({
    text: '', modelUsed: 'Fixture Sol Follow-up', finishReason: null, toolCalls: [{ name: 'ask_user' }], error: { code: 'NETWORK' },
  });
  expect(result.warnings.filter(message => message === 'The checker called a site tool: ask_user.')).toHaveLength(1);
});

test('holds back a named file when site overhead puts it over the first-message ceiling', async () => {
  const api = await fixture([{ answer: final() }, { answer: final() }]);
  await writeFile(api.document, 'Check src/core.ts.');
  await writeFile(join(api.repo, 'src/core.ts'), 'x'.repeat(6000));
  const table = { ...tuning, longThreshold: 4500, longMargin: 1, check: { ...tuning.check, tailTokens: 100 } };
  const without = await api.run({ rounds: 0 }, {}, undefined, { ...table, overhead: 0 });
  const withOverhead = await api.run({ rounds: 0 }, {}, undefined, { ...table, overhead: 2500 });
  expect(without.result.check.first?.files).toContain('src/core.ts');
  expect(withOverhead.result.check.first?.heldBack).toContain('src/core.ts');
});

test.each([true, false])('an earlier match keeps its answer ID even if a later stream reports it (still saved=%s)', async stillSaved => {
  const staleId = 'fixture-stream-answer';
  const firstProposed = (posts: readonly Post[]) => posts[0]!.proposedNewAssistantId;
  const api = await fixture([{ answer: more(), reportedId: staleId }, { answer: final(), reportedId: firstProposed }], {
    read: (n, messages) => {
      const original = messages.find(message => message.messageId === 'fixture-answer-1')!;
      const firstMatch = part(firstProposed(api.posted), 'assistant', original.createdAt, original.metadata!);
      if (n === 1) return [firstMatch];
      return [part(staleId, 'assistant', original.createdAt, { ...original.metadata, usdMicros: null }),
        ...(stillSaved ? [firstMatch] : [])];
    },
  });
  const { result } = await api.run();
  expect(result.error).toMatchObject({ code: 'SITE_CHANGED', message: expect.stringContaining("an answer couldn't be matched") });
  expect(result.usage?.usd).toBeNull();
  const [row] = await api.history();
  expect(row.turns).toMatchObject([
    { messageId: api.posted[0]!.proposedNewAssistantId, usdMicros: 1000 }, { matched: false, usdMicros: null },
  ]);
});

test('retains the first nonempty chat ID even when the stream later clears it', async () => {
  const api = await fixture([{ answer: more(), threadEvents: [thread, ''] }, { answer: final() }]);
  const { result } = await api.run();
  expect(result).toMatchObject({ threadId: thread, check: { complete: true, sends: 2 } });
  expect(api.posted[1]?.id).toBe(thread);
});

test('rejects a follow-up that reported a different chat ID before the correct one', async () => {
  const api = await fixture([{ answer: more() }, { answer: final(), threadEvents: ['other-fixture-thread', thread] }]);
  const { result } = await api.run();
  expect(result.error).toMatchObject({ code: 'SITE_CHANGED', message: expect.stringContaining('the site reported a different chat ID') });
});

test.each([47_999, 48_000, 48_001])('orders a summary by its creation time (%i)', async time => {
  const api = await fixture([{ answer: more() }, { answer: more() }],
    { read: (n, messages) => n === 2 ? [...messages, summary(time)] : messages });
  const { exit, result } = await api.run();
  expect(exit).toBe(time < 48_000 ? 7 : 1);
  expect(result.check.requests).toHaveLength(time < 48_000 ? 1 : 2);
  if (time >= 48_000) expect(result.check.requests.at(-1)?.reason).toBe('the chat was summarised');
});

test.each(['first read fails', 'later read fails', 'earlier match disappears'])('looks up the current transcript afresh (%s)', async mode => {
  const api = await fixture([{ answer: more() }, { answer: final() }], { read: (n, messages) => {
    if ((n === 1 && mode === 'first read fails') || (n === 2 && mode === 'later read fails')) return new Response(null, { status: 503 });
    if (n === 2 && mode === 'earlier match disappears') return messages.slice(2);
    return messages;
  } });
  const { exit, result } = await api.run();
  expect(exit).toBe(mode === 'first read fails' ? 0 : 7);
  expect(result.check.requests[0]?.sent).toBe(true);
  const [row] = await api.history();
  expect(row.turns[0]).toMatchObject({ messageId: 'fixture-answer-1', usdMicros: 1000 });
  if (mode === 'earlier match disappears') expect(result.usage?.usdMicros).toBe(3000);
});

test.each([true, false])('a valid first answer survives an error after its text (final=%s)', async isFinal => {
  const api = await fixture([{ answer: isFinal ? final() : more(), error: 'fixture stream failure' }]);
  const { exit, result } = await api.run();
  expect(exit).toBe(isFinal ? 0 : 1);
  expect(result.check.complete).toBe(isFinal);
  if (!isFinal) expect(result.check.requests[0]?.reason).toBe('send failed');
  expect(api.attempts).toHaveLength(1);
});

test('a first more answer with no thread still records the unsent requests and remaining offer', async () => {
  const api = await fixture([{ answer: more(), thread: null }]);
  const { exit, result } = await api.run();
  expect(exit).toBe(1);
  expect(result.check.requests[0]).toMatchObject({ reason: 'no chat ID', sent: false, tokens: null });
  expect(result.check.allowance?.leftTokens).toBeGreaterThan(0);
});

test.each(['epoch', 'lock'] as const)('stops before the first POST if %s changes in the first reads', async mode => {
  let lose: (() => void) | undefined;
  const api = await fixture([], { quota: n => {
    if (n !== 1) return;
    if (mode === 'epoch') return new Response(null, { status: 401 });
    lose!();
  } });
  let recovered = false;
  if (mode === 'lock') lose = loseLock();
  else vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) {
    await this.session.saveAfterRelogin();
    recovered = true;
  });
  const { exit, result } = await api.run();
  expect(exit).toBe(mode === 'epoch' ? 2 : 1);
  expect(result.check).toMatchObject({ sends: 0, first: null, allowance: null });
  if (mode === 'epoch') expect(recovered).toBe(true);
  expect(api.attempts).toHaveLength(0);
});

test.each(['more', 'final', 'verification', 'measurement', 'retry'] as const)('binds every %s operation to its sign-in', async phase => {
  let challenged = false;
  const challenge = () => {
    if (challenged) return;
    challenged = true;
    return new Response(null, { status: 401 });
  };
  const api = await fixture([{ answer: phase === 'final' || phase === 'measurement' ? final() : more() },
    { answer: final() }], {
    read: n => ((phase === 'final' || phase === 'more') && n === 1) || (phase === 'verification' && n === 2) ? challenge() : undefined,
    quota: n => phase === 'measurement' && n === 2 ? challenge() : undefined,
    post: n => phase === 'retry' && n === 2 ? challenge() : undefined,
  });
  vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async function (this: Http) { await this.session.saveAfterRelogin(); });
  const { exit, result } = await api.run();
  expect(challenged).toBe(true);
  expect(exit).toBe(phase === 'final' || phase === 'measurement' ? 0 : 2);
  expect(result.cost).toBeNull();
  expect(api.attempts).toHaveLength(phase === 'retry' || phase === 'verification' ? 2 : 1);
  if (phase === 'final') expect(result.warnings).toContain('The sign-in changed during the check. Run the request again.');
  if (phase === 'more') expect(result.check.requests[0]?.reason).toBe('run stopped');
  if (phase === 'verification') expect(result.check.requests[0]?.sent).toBe(true);
});

test('a same-sign-in 401 retry counts once and keeps the proposed answer ID', async () => {
  const api = await fixture([{ answer: more() }, { answer: final() }], {
    post: n => n === 2 ? new Response(null, { status: 401 }) : undefined,
  });
  vi.spyOn(Http.prototype, 'recoverSession').mockResolvedValue(undefined);
  const { exit, result } = await api.run();
  expect(exit).toBe(0);
  expect(result.check.sends).toBe(2);
  expect(api.attempts).toHaveLength(3);
  expect(api.attempts[1]?.proposedNewAssistantId).toBe(api.attempts[2]?.proposedNewAssistantId);
});

test.each(['more', 'verification', 'measurement', 'retry'] as const)('reports a lost lock during %s with the right precedence', async phase => {
  let lose: () => void;
  const api = await fixture([{ answer: phase === 'measurement' ? final() : more() }, { answer: final() }], {
    read: n => { if ((phase === 'more' && n === 1) || (phase === 'verification' && n === 2)) lose(); },
    quota: n => { if (phase === 'measurement' && n === 2) lose(); },
    post: n => n === 2 && phase === 'retry' ? new Response(null, { status: 401 }) : undefined,
  });
  lose = loseLock();
  vi.spyOn(Http.prototype, 'recoverSession').mockImplementation(async () => { lose(); });
  const { exit, result } = await api.run();
  expect(exit).toBe(phase === 'measurement' ? 0 : 1);
  expect(result.cost).toBeNull();
  expect(api.attempts).toHaveLength(phase === 'more' || phase === 'measurement' ? 1 : 2);
  if (phase === 'more') expect(result.check.requests[0]?.reason).toBe('run stopped');
});

test.each(['selecting', 'measurement'] as const)('Ctrl-C during %s takes precedence after an answer', async phase => {
  const controller = new AbortController();
  const api = await fixture([{ answer: phase === 'measurement' ? final('NOT READY') : more([{ file: 'missing.ts' }, { file: 'src/core.ts' }]) }], {
    quota: n => { if (n === 2 && phase === 'measurement') controller.abort(); },
  });
  const read = checkFiles.readRepoFile;
  if (phase === 'selecting') vi.spyOn(checkFiles, 'readRepoFile').mockImplementation(async (...args) => {
    controller.abort();
    return read(...args);
  });
  const { exit, result } = await api.run({}, {}, controller.signal);
  expect(exit).toBe(130);
  expect(result.check.complete).toBe(phase === 'measurement');
  expect(api.attempts).toHaveLength(1);
  if (phase === 'selecting') expect(result.check.requests.map(request => request.reason)).toEqual(['not found', 'run stopped']);
});

test('a search that outlasts the cache can make even a final-only message unaffordable', async () => {
  const api = await fixture([{ answer: more([{ search: 'sampleValue' }]), metadata: { promptTokens: 200_000 } }], {
    quota: () => quotas(80, 100),
  });
  const realNow = Date.now;
  const read = checkFiles.readRepoFile;
  let elapsed = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsed);
  vi.spyOn(checkFiles, 'readRepoFile').mockImplementation(async (...args) => {
    const result = await read(...args);
    elapsed = (tuning.cacheWindowSec + 1) * 1000;
    return result;
  });
  const { exit, result } = await api.run({}, { force: true });
  expect(result.check.first?.finalOnly).toBe(false);
  expect(exit).toBe(1);
  expect(result.check.requests[0]?.reason).toBe('not enough quota');
  expect(api.attempts).toHaveLength(1);
});

test('first context and max-input checks use the correct prompt forms', async () => {
  const api = await fixture([{ answer: final() }, { answer: final() }]);
  const refused = await api.run({}, {}, undefined, { ...tuning, check: { ...tuning.check, contextCapTokens: 100 } });
  expect(refused.result.error?.message).toContain('above the');
  expect(refused.result.error?.code).toBe('USAGE');
  const original = await api.run({ rounds: 0 });
  const length = api.prompt(0).length;
  expect(original.exit).toBe(0);
  const equal = await api.run({ rounds: 0 }, { maxInput: length });
  expect(equal.exit).toBe(0);
  const less = await api.run({ rounds: 0 }, { maxInput: length - 1 });
  expect(less.result.error?.message).toContain('Input has ' + length);
  expect(api.posted).toHaveLength(2);
  const [row] = await api.history();
  expect(row.pre.textChars).toBeGreaterThan(length);
});

test.each([false, true])('a zero cap is a dry run even at zero price (%s)', async free => {
  const api = await fixture([]);
  const table = free ? { ...tuning, seeds: { ...tuning.seeds, [model]: { inUsdPerMTok: 0 } } } : tuning;
  const { exit, result } = await api.run({ maxCost: 0, rounds: 0, out: join(api.dir, 'dry.json') }, {}, undefined, table);
  expect(exit).toBe(3);
  expect(result.error?.message).toContain('Dry run (--max-cost 0): nothing was sent.');
  expect(result.check.first?.finalOnly).toBe(true);
  expect(result.check.allowance?.tokens).toBe(0);
  expect(result.outFiles).toEqual([]);
  if (free) expect(result.estimate.usd.likely).toBe(0);
  expect(api.attempts).toHaveLength(0);
});

test('force bypasses the first guard and zero cap, while follow-ups remain limited by the pots', async () => {
  const api = await fixture([{ answer: final() }], { quota: () => quotas(100, 100) });
  expect((await api.run({ maxCost: 10 })).exit).toBe(3);
  const { exit, result } = await api.run({ maxCost: 0 }, { force: true });
  expect(exit).toBe(0);
  expect(result.check.allowance).toMatchObject({ usd: null, forced: true, tokens: 0 });
  expect(api.attempts).toHaveLength(1);
});

test('the final reserve can make the first message final-only even with enough quota', async () => {
  const api = await fixture([{ answer: final() }]);
  const table = { ...tuning, check: { ...tuning.check, finalOutputTokens: 100_000 } };
  const { exit, result } = await api.run({}, {}, undefined, table);
  expect(exit).toBe(0);
  expect(result.check.first?.finalOnly).toBe(true);
  expect(api.prompt(0)).toContain('No requests can be served in this run.');
});

test('force can serve material despite a nominal allowance that cannot fund a request', async () => {
  const api = await fixture([{ answer: more() }, { answer: final() }], { quota: () => quotas(1) });
  const table = { ...tuning, check: { ...tuning.check, allowanceMinUsd: .001, allowanceMaxUsd: .001 } };
  const dry = await api.run({ maxCost: 0 }, {}, undefined, table);
  expect(dry.result.check.first?.finalOnly).toBe(true);
  const paid = await api.run({}, { force: true }, undefined, table);
  expect(paid.exit).toBe(0);
  expect(paid.result.check.requests[0]?.sent).toBe(true);
  expect(paid.result.check.allowance).toMatchObject({ forced: true, usd: null });
});

test.each(['stream', 'saved ID', 'Economy Mode'])('caps material when the requested model is untrusted (%s)', async source => {
  const id = source === 'saved ID' ? 'fixture-luna' : model;
  const api = await fixture([
    { answer: more([{ file: 'src/big.ts' }, { file: 'src/side.ts' }]), modelName: source === 'stream' ? 'Fixture Luna' : undefined,
      metadata: { modelId: id } },
    { answer: final(), metadata: { modelId: id } },
  ], source === 'Economy Mode' ? { economy: { enabled: true, allowedModelIds: [], fallbackModelId: 'fixture-luna' } } : {});
  await writeFile(join(api.repo, 'src/big.ts'), 'x'.repeat(7000));
  const table = { ...tuning, check: { ...tuning.check, untrustedPriceTokens: 600, minRequestTokens: 100 } };
  const { exit, result } = await api.run({ allowSwap: true }, {}, undefined, table);
  expect(exit).toBe(0);
  expect(result.check.requests.map(request => request.reason)).toEqual(['over the allowance', null]);
  expect(api.prompt(1)).toContain('<file path="src/side.ts">');
});

test('the final answer applies its own finding limit and an empty final clears provisional findings', async () => {
  const api = await fixture([{ answer: more([], [finding('One'), finding('Two')]) },
    { answer: more([], [finding('Three')]) }, { answer: final('READY', []) }]);
  const { exit, result } = await api.run({ maxFindings: 1 });
  expect(exit).toBe(0);
  expect(result.check.findings).toEqual([]);
  expect(result.warnings.filter(message => message.startsWith('The checker returned'))).toHaveLength(2);
  const second = await fixture([{ answer: final('READY', [finding('Final One'), finding('Final Two')]) }]);
  const run = await second.run({ maxFindings: 1 });
  expect(run.result.check.findings.map(item => item.summary)).toEqual(['Final One']);
});

test.each(['allowance', 'pots', 'context'] as const)('treats a depleted %s independently', async limit => {
  const api = await fixture([{ answer: more(), metadata: {
    usdMicros: limit === 'pots' ? 6_000_000 : 1000, promptTokens: limit === 'context' ? 350_000 : 9000,
  } }, { answer: more([{ file: 'src/side.ts' }]), metadata: { usdMicros: 900_000 } }, { answer: final() }]);
  const { exit, result } = await api.run();
  if (limit === 'allowance') {
    expect(exit).toBe(0);
    expect(api.prompt(2)).toContain('None of your 1 requests could be served.');
    expect(result.check.requests.at(-1)?.reason).toBe('over the allowance');
  } else {
    expect(exit).toBe(1);
    expect(result.check.requests.at(-1)?.reason).toBe(limit === 'pots' ? 'not enough quota' : 'chat too long');
    expect(api.posted).toHaveLength(1);
  }
});

test('an oversized follow-up answer can exhaust context after the site accepted its material', async () => {
  const api = await fixture([{ answer: more() }, { answer: more([{ file: 'src/side.ts' }]), metadata: { completionTokens: 400_000 } }]);
  const { exit, result } = await api.run();
  expect(exit).toBe(1);
  expect(api.posted).toHaveLength(2);
  expect(result.check.requests).toMatchObject([{ sent: true }, { sent: false, reason: 'chat too long' }]);
  expect(result.check.allowance?.leftTokens).toBe(0);
});

test.each([['READY WITH NOTES', 'notes', 10], ['READY WITH NOTES', 'not-ready', 0], ['NOT READY', 'never', 0]] as const)(
  'applies the %s verdict at fail-on %s', async (verdict, failOn, expected) => {
    const api = await fixture([{ answer: final(verdict) }]);
    expect((await api.run({ failOn })).exit).toBe(expected);
  });

test('feeds back a real JSON sidecar and validates it as round two', async () => {
  const api = await fixture([{ answer: final() }, { answer: { ...final(),
    previous: [{ ref: '1', status: 'fixed', note: 'The document points at the binding.' }] } }]);
  const previous = join(api.dir, 'first.json');
  expect((await api.run({ out: previous })).exit).toBe(0);
  const { exit, result } = await api.run({ previous });
  expect(exit).toBe(0);
  expect(api.prompt(1)).toContain('This is round 2 of a check.');
  expect(result.check).toMatchObject({ round: 2, previous: [{ ref: '1', status: 'fixed' }] });
});

test.each(['markdown', 'json', 'invalid', 'incomplete'] as const)('saves and renders %s results with redaction', async shape => {
  const api = await fixture([{ answer: shape === 'incomplete' ? more() : final(), raw: shape === 'invalid' ? 'check-fixture-secret' : undefined }]);
  const out = join(api.dir, shape === 'json' ? 'check.json' : 'check.md');
  const { exit, stdout, stderr } = await api.run({ out, rounds: 0 }, { json: false });
  expect(exit).toBe(shape === 'incomplete' || shape === 'invalid' ? 1 : 0);
  expect(stderr).toContain('no requests in this run');
  const sidecar = JSON.parse(await readFile(join(api.dir, 'check.json'), 'utf8'));
  expect(sidecar).not.toHaveProperty('check');
  expect(sidecar.complete).toBe(exit === 0);
  if (shape === 'invalid') expect(await readFile(out, 'utf8')).toContain('No check: The answer had no valid check JSON.');
  if (shape === 'incomplete') expect(stdout).toContain('VERDICT: INCOMPLETE (the checker asked for more after being told to finish)');
  expect(stdout).not.toContain('check-fixture-secret');
});

test('uses fallback charges only for the allowance and warns once', async () => {
  const api = await fixture([{ answer: more(), metadata: null }, { answer: final(), metadata: { usdMicros: null } }], {
    read: (n, messages) => n === 1 ? [] : messages.map(message =>
      message.role === 'assistant' ? { ...message, metadata: { ...message.metadata, modelId: model, usdMicros: null } } : message),
  });
  const { exit, result, stderr } = await api.run({}, { quiet: true });
  expect(exit).toBe(0);
  expect(stderr).toBe('');
  expect(result.warnings.filter(message => message.includes('allowance uses an estimate'))).toHaveLength(1);
  expect(result.check.allowance?.estimated).toBe(true);
  expect(result.check.allowance?.spentUsd).toBeGreaterThan(0);
  expect(result.usage?.usdMicros).toBeNull();
  expect((await api.history())[0].turns.map((turn: { usdMicros: number }) => turn.usdMicros)).toEqual([null, null]);
});

test('pins the entire JSON result when a site-accepted second follow-up fails verification', async () => {
  const api = await fixture([
    { answer: more() }, { answer: more([{ file: 'src/side.ts' }], [finding('The second finding.')]) },
    { answer: { ...final(), requests: [{ file: 'never-recorded.ts' }] } },
  ], { read: (n, messages) => n === 3 ? messages.slice(2) : messages });
  const { exit, result } = await api.run({ rounds: 2 });
  expect(exit).toBe(7);
  expect(result).toMatchInlineSnapshot(`
    {
      "attachments": [],
      "check": {
        "allowance": {
          "estimated": false,
          "forced": false,
          "leftTokens": 230390,
          "spentUsd": 0.005,
          "tokens": 238218,
          "usd": 0.7,
        },
        "complete": false,
        "findings": [
          {
            "claimedLine": 2,
            "file": "src/core.ts",
            "fix": "Reuse the binding.",
            "kind": "CODE",
            "line": 1,
            "quote": "return sampleValue",
            "quoteCheck": "moved",
            "scenario": "An extra binding would handle the same event.",
            "section": "plan.md A",
            "severity": "high",
            "summary": "The binding already exists.",
          },
          {
            "claimedLine": 2,
            "file": "src/core.ts",
            "fix": "Reuse the binding.",
            "kind": "CODE",
            "line": 1,
            "quote": "return sampleValue",
            "quoteCheck": "moved",
            "scenario": "An extra binding would handle the same event.",
            "section": "plan.md A",
            "severity": "high",
            "summary": "The second finding.",
          },
        ],
        "first": {
          "ambiguous": [],
          "documents": 1,
          "files": [],
          "finalOnly": false,
          "heldBack": [],
          "mapFiles": 2,
          "mapLevel": "files",
          "tokens": 3682,
        },
        "json": "ok",
        "previous": [],
        "requests": [
          {
            "from": 1,
            "ignoreCase": null,
            "in": null,
            "kind": "lines",
            "reason": null,
            "round": 1,
            "sent": true,
            "target": "src/core.ts",
            "to": 1,
            "tokens": 30,
          },
          {
            "from": null,
            "ignoreCase": null,
            "in": null,
            "kind": "file",
            "reason": null,
            "round": 2,
            "sent": true,
            "target": "src/side.ts",
            "to": null,
            "tokens": 25,
          },
        ],
        "round": 1,
        "sends": 3,
        "unchecked": [],
      },
      "cost": {
        "combinedPct": 0.166667,
        "dailyPct": 1,
        "split": "daily",
        "weeklyPct": 0,
      },
      "durationSec": 0,
      "effort": "high",
      "error": {
        "code": "SITE_CHANGED",
        "message": "A round couldn't be verified: an answer couldn't be matched.",
      },
      "estimate": {
        "basis": "seed",
        "combinedPct": 8.456054054054054,
        "dailyPct": 50.73632432432432,
        "tokens": {
          "cached": 0,
          "fresh": 3682,
          "output": 8000,
        },
        "usd": {
          "high": 0.948468,
          "likely": 0.507363,
          "low": 0.007363,
        },
        "weeklyDrawPct": 0,
      },
      "files": [
        "src/core.ts",
        "src/side.ts",
      ],
      "finishReason": "stop",
      "model": "gpt-6-1-sol",
      "modelUsed": "Fixture Sol",
      "ok": false,
      "out": null,
      "outFiles": [],
      "pulled": [],
      "quota": {
        "after": {
          "combined": {
            "remainingPercent": 99.83333333333333,
            "resetAt": 200,
            "status": "available",
            "usedPercent": 0.16666666666666666,
          },
          "daily": {
            "remainingPercent": 99,
            "resetAt": 100,
            "status": "available",
            "usedPercent": 1,
          },
          "weekly": {
            "remainingPercent": 100,
            "resetAt": 200,
            "status": "available",
            "usedPercent": 0,
          },
        },
        "before": {
          "combined": {
            "remainingPercent": 100,
            "resetAt": 200,
            "status": "available",
            "usedPercent": 0,
          },
          "daily": {
            "remainingPercent": 100,
            "resetAt": 100,
            "status": "available",
            "usedPercent": 0,
          },
          "weekly": {
            "remainingPercent": 100,
            "resetAt": 200,
            "status": "available",
            "usedPercent": 0,
          },
        },
      },
      "text": "~~~json
    {"status":"final","verdict":"READY","findings":[{"severity":"high","kind":"CODE","section":"plan.md A","file":"src/core.ts","line":2,"quote":"return sampleValue","summary":"The binding already exists.","scenario":"An extra binding would handle the same event.","fix":"Reuse the binding."}],"unchecked":[],"requests":[{"file":"never-recorded.ts"}]}
    ~~~",
      "threadId": "fixture-check-thread",
      "toolCalls": [],
      "truncated": false,
      "usage": {
        "completionTokens": 7500,
        "incomplete": null,
        "modelId": "gpt-6-1-sol",
        "promptTokens": 34530,
        "quotaCharged": null,
        "reasoningTokens": null,
        "totalTokens": 42030,
        "usd": 0.006,
        "usdMicros": 6000,
      },
      "verdict": "INCOMPLETE",
      "warnings": [
        "Server function not found: settings.",
      ],
    }
  `);
});
