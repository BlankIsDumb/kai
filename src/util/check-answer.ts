import { posix } from 'node:path';
import { readObject } from '../errors.js';
import type { CheckResult } from '../output.js';
import { gitPart, positiveInteger, type Delivered, type FileIndex } from './check-files.js';
import { normalizeCheckPath, requestLabel } from './check-requests.js';
import { checkVerdicts, type CheckedFinding, type CheckDetails, type FinalVerdict, type Finding } from './check-result.js';
import { tuning } from './estimate.js';
import { lastJsonFence, previousFinding } from './review.js';

type AnswerFields = {
  requests: unknown[]; findings: Finding[]; unchecked: string[]; previous: CheckDetails['previous'];
};
type AcceptedAnswer = AnswerFields & ({ status: 'more' } | { status: 'final'; verdict: FinalVerdict });
const severities = ['high', 'med', 'low'] as const;
const kinds = ['CODE', 'GAP', 'CONFLICT', 'AMBIGUOUS', 'CHECK'] as const;
const oneOf = <T>(choices: readonly T[], value: unknown): value is T => choices.includes(value as T);
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const nullableText = (value: unknown): value is string | null | undefined => value == null || typeof value === 'string';

function finding(value: unknown): Finding | undefined {
  const item = readObject(value);
  if (!item) return;
  const { severity, kind, section, file, line, quote, summary, scenario, fix } = item;
  if (oneOf(severities, severity) && oneOf(kinds, kind) && nonempty(summary) && nonempty(scenario) &&
      nullableText(section) && nullableText(file) && nullableText(quote) && nullableText(fix) &&
      (line == null || positiveInteger(line))) {
    return { severity, kind, section: section ?? null, file: file ?? null, line: line ?? null,
      quote: quote ?? null, summary, scenario, fix: fix ?? null };
  }
}

// Some models glue the closing fence to the last line ("}```") or add only one of the
// two fence lines; lastJsonFence sees no block then. Strip a leading fence line and a
// trailing fence run, so an answer that is one JSON object and nothing else still parses.
function unfenced(text: string) {
  const trimmed = text.trim();
  const open = /^(?:`{3,}|~{3,})[^\r\n]*\r?\n/.exec(trimmed);
  return (open ? trimmed.slice(open[0].length) : trimmed).trimEnd().replace(/(?:`{3,}|~{3,})$/, '').trim();
}

export function parseCheck(text: string, hasPrevious: boolean): {
  json: CheckDetails['json']; answer?: AcceptedAnswer; warnings: string[];
} {
  const fence = lastJsonFence(text);
  const invalid = (json: 'missing' | 'invalid') => ({
    json, warnings: ["The check's JSON block was missing or invalid; structured findings are unavailable."],
  });
  const candidate = fence ?? unfenced(text);
  if (fence === undefined && !(candidate.startsWith('{') && candidate.endsWith('}'))) return invalid('missing');
  let object: Record<string, unknown> | undefined;
  try { object = readObject(JSON.parse(candidate)); } catch { return invalid('invalid'); }
  if (!object || (Object.hasOwn(object, 'requests') && !Array.isArray(object.requests))) return invalid('invalid');
  const requests: unknown[] = Array.isArray(object.requests) ? object.requests : [];
  const verdict = oneOf(checkVerdicts, object.verdict) ? object.verdict : undefined;
  const status = object.status === 'more' || object.status === 'final' ? object.status :
    verdict ? 'final' : requests.length > 0 ? 'more' : undefined;
  if (!status || (status === 'final' && (!verdict || !Array.isArray(object.findings)))) return invalid('invalid');
  let dropped = 0;
  const list = <T>(value: unknown, parse: (entry: unknown) => T | undefined): T[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      dropped++;
      return [];
    }
    const result: T[] = [];
    for (const raw of value) {
      const item = parse(raw);
      if (item === undefined) dropped++;
      else result.push(item);
    }
    return result;
  };
  const fields = {
    requests, findings: list(object.findings, finding), unchecked: list(object.unchecked, item => nonempty(item) ? item : undefined),
    previous: hasPrevious ? list(object.previous, previousFinding) : [],
  };
  return { json: 'ok', answer: status === 'final' ? { ...fields, status, verdict: verdict! } : { ...fields, status },
    warnings: dropped ? ['Dropped ' + dropped + ' malformed entries.'] : [] };
}

const whitespace = (line: string) => line.trim().replace(/\s+/gu, ' ');
const pieces = (line: string) => line.split(/\.\.\.|…/u).map(whitespace).filter(Boolean);
const startsWord = /^[\p{L}\p{N}_]/u;
const endsWord = /[\p{L}\p{N}_]$/u;
function matchPart(line: string, part: string, start: number) {
  for (let at = line.indexOf(part, start); at !== -1; at = line.indexOf(part, at + 1)) {
    const end = at + part.length;
    if (startsWord.test(part) && endsWord.test(line.slice(0, at))) continue;
    if (endsWord.test(part) && startsWord.test(line.slice(end))) continue;
    return end;
  }
  return -1;
}

function matchLine(sent: string, quote: string) {
  const line = whitespace(sent);
  if (!quote) return !line;
  if (matchPart(line, quote, 0) !== -1) return true;
  const parts = pieces(quote);
  let end = 0;
  for (const part of parts) {
    end = matchPart(line, part, end);
    if (end === -1) return false;
  }
  return parts.length > 0;
}

export function quoteCheck(finding: Finding, delivered: readonly Delivered[], index: FileIndex,
  redact: (text: string) => string, minChars = tuning.check.quoteMinChars): CheckedFinding {
  const file = finding.file;
  const path = normalizeCheckPath(file ?? '');
  const lines = (finding.quote ?? '').trim().split(/\r\n|[\n\r\u2028\u2029]/).map(whitespace);
  const size = lines.flatMap(pieces).join('').replace(/\s/gu, '').length;
  if (!file || !path || size < minChars) return { ...finding, quoteCheck: 'none' };
  const normalized = !gitPart(path) && !/^(?:\/|[a-z]:)/i.test(path) ? posix.normalize(path) : path;
  const exact = delivered.filter(block => block.path === file);
  const matches = exact.length ? exact : delivered.filter(block => block.path === normalized || block.path === path);
  let nearest: number | undefined;
  let distance = Infinity;
  for (const block of matches) {
    for (let i = 0; i + lines.length <= block.lines.length; i++) {
      const line = block.first + i;
      const gap = finding.line === null ? 0 : Math.abs(line - finding.line);
      if (gap >= distance || !lines.every((quote, j) => matchLine(block.lines[i + j]!, quote))) continue;
      nearest = line;
      distance = gap;
      if (gap === 0) break;
    }
    if (distance === 0) break;
  }
  const redacted = redact(file);
  const visiblePath = redacted === file && !exact.length ? redact(normalized) : redacted;
  if (nearest !== undefined) {
    return finding.line !== null && finding.line !== nearest
      ? { ...finding, file: visiblePath, line: nearest, claimedLine: finding.line, quoteCheck: 'moved' }
      : { ...finding, file: visiblePath, line: nearest, quoteCheck: 'verified' };
  }
  return { ...finding, file: visiblePath, quoteCheck: matches.length ? 'not found' : index.files.has(normalized) ? 'not sent' : 'no file' };
}

export function renderCheck(result: CheckResult, incompleteReason?: string) {
  const { check, verdict } = result;
  const line = (text: string) => text.replace(/[\r\n\u2028\u2029]+/g, ' ');
  const entries = (title: string, rows: string[]) => ['## ' + title, ...(rows.length ? rows : ['- none'])].join('\n');
  const tags = {
    verified: 'quote verified', moved: 'quote verified, line corrected', 'not found': 'quote not found',
    'not sent': 'file not sent', 'no file': 'no such file', none: '',
  };
  const findings = check.findings.map(({ severity, kind, section, file, line: number, quoteCheck, summary, quote, scenario, fix }, i) =>
    (i + 1) + '. [' + severity + '] [' + kind + ']' + (section ? ' ' + line(section) : '') +
    (file ? ' — ' + line(file) + (number === null ? '' : ':' + number) : '') +
    (tags[quoteCheck] ? ' (' + tags[quoteCheck] + ')' : '') + ' — ' + line(summary) +
    (quote ? '\n   Quote: ' + line(quote) : '') + '\n   Scenario: ' + line(scenario) + '\n   Fix: ' + line(fix ?? 'null'));
  const rounds = new Map<number, string[]>();
  for (const [i, request] of check.requests.entries()) {
    const group = rounds.get(request.round) ?? [];
    group.push(requestLabel(request, 'request ' + (i + 1)) + ' (' + (request.sent ? 'sent' : request.reason) + ')');
    rounds.set(request.round, group);
  }
  return [
    'VERDICT: ' + verdict + (verdict === 'INCOMPLETE' && incompleteReason ? ' (' + line(incompleteReason) + ')' : ''),
    entries('FINDINGS', findings),
    ...(check.previous.length ? [entries('PREVIOUS ROUND', check.previous.map(({ ref, status, note }) =>
      '- ' + line(ref) + ': ' + status + ' — ' + line(note)))] : []),
    entries('NOT CHECKED', check.unchecked.map(value => '- ' + line(value))),
    ...(rounds.size ? [entries('REQUESTS', [...rounds].map(([round, requests]) => '- round ' + round + ': ' + requests.join(', ')))] : []),
  ].join('\n\n');
}

export function checkSidecar(result: CheckResult, redact: (text: string) => string) {
  const { check, verdict, model, threadId, usage, error, text, warnings } = result;
  return JSON.stringify({ ...check, verdict, model, threadId, usage, error,
    ...(!check.complete ? { text } : {}), ...(warnings.length ? { warnings } : {}) },
  (_key, value: unknown) => typeof value === 'string' ? redact(value) : value, 2) + '\n';
}
