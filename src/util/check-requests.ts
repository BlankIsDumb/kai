import { posix } from 'node:path';
import { readObject } from '../errors.js';
import { afterMore, capacity, cost, countTokens, fits, type CheckPrice, type CheckState } from './check-budget.js';
import { fileLines, fileSize, folderRow, gitPart, kilo, positiveInteger, readRepoFile, tokenNumber,
  type Delivered, type FileIndex } from './check-files.js';
import { offeredTokens, roundCount } from './check-prompt.js';
import type { CheckRequest } from './check-result.js';
import { budgetTolerance, tuning } from './estimate.js';
import { escapeAttribute, fileBlock, pullPath } from './files.js';
import { looksSecret } from './attachments.js';

export function normalizeCheckPath(path: string) {
  const clean = path.replaceAll('\\', '/').replace(/^(?:\.\/)+|\/+$/g, '');
  return clean === '.' ? '' : clean;
}

type FileRequest = { kind: 'file'; target: string } | { kind: 'lines'; target: string; from: number; to: number };
type SearchRequest = { kind: 'search'; target: string; in: string | null; ignoreCase: boolean };
type Request = FileRequest | SearchRequest | { kind: 'list'; target: string };

function requestShape(value: unknown): Request | undefined {
  const item = readObject(value);
  if (!item || ['file', 'search', 'list'].filter(key => Object.hasOwn(item, key)).length !== 1) return;
  if (Object.hasOwn(item, 'file') && typeof item.file === 'string') {
    const { file, from, to } = item;
    if (!Object.hasOwn(item, 'from') && !Object.hasOwn(item, 'to')) return { kind: 'file', target: file };
    if (positiveInteger(from) && positiveInteger(to)) return { kind: 'lines', target: file, from, to };
  }
  if (Object.hasOwn(item, 'search') && typeof item.search === 'string' &&
      (!Object.hasOwn(item, 'in') || typeof item.in === 'string') &&
      (!Object.hasOwn(item, 'ignoreCase') || typeof item.ignoreCase === 'boolean')) {
    return { kind: 'search', target: item.search, in: typeof item.in === 'string' ? item.in : null,
      ignoreCase: item.ignoreCase === true };
  }
  if (Object.hasOwn(item, 'list') && typeof item.list === 'string') return { kind: 'list', target: item.list };
}

type Block = { text: string; delivered: Delivered[]; lines: number; whole?: string };
type Candidate = { full: Block; cut?: (size: number) => Block; size: number };
export type Item = { shape?: Request; record: CheckRequest; label: string; candidate?: Candidate };
const display = (text: string) => text.slice(0, 120).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

export function requestLabel(record: CheckRequest, fallback = 'request') {
  const target = display(record.target ?? '');
  switch (record.kind) {
    case 'invalid': return fallback;
    case 'file': return target || '(root)';
    case 'lines': return (target || '(root)') + ' lines ' + record.from + '-' + record.to;
    case 'search': return 'search ' + JSON.stringify(target) + (record.in === null ? '' : ' in ' + (display(record.in) || '(root)'));
    case 'list': return 'list ' + (target || '(root)');
  }
}

export function checkRequests(requests: unknown[], round: number, root: string, redact: (text: string) => string): Item[] {
  const pathForRecord = (raw: string) => {
    const path = normalizeCheckPath(redact(raw));
    return redact(!gitPart(raw.replaceAll('\\', '/')) ? pullPath(root, path)?.path ?? path : path);
  };
  return requests.map((raw, index) => {
    const shape = requestShape(raw);
    const record: CheckRequest = {
      round, kind: shape?.kind ?? 'invalid',
      target: !shape ? null : shape.kind === 'search' ? redact(shape.target) : pathForRecord(shape.target),
      from: shape?.kind === 'lines' ? shape.from : null, to: shape?.kind === 'lines' ? shape.to : null,
      in: shape?.kind === 'search' && shape.in !== null ? pathForRecord(shape.in) : null,
      ignoreCase: shape?.kind === 'search' ? shape.ignoreCase : null, sent: false, reason: 'run stopped', tokens: null,
    };
    return { shape, record, label: requestLabel(record, 'request ' + (index + 1)) };
  });
}

const searchClosing = 'More matches were not shown; narrow the search.';
const listClosing = 'More entries were not shown.';

function excerptBlock(open: string, close: string, rows: { text: string; delivered?: Delivered }[], closing: string,
  truncated: boolean, empty?: string) {
  const render = (size: number): Block => {
    const visible = rows.slice(0, size);
    const body = visible.map(row => row.text);
    if (!body.length && empty) body.push(empty);
    if (truncated || size < rows.length) body.push(closing);
    return { text: [open, ...body, close].join('\n'), delivered: visible.flatMap(row => row.delivered ?? []), lines: size };
  };
  return { full: render(rows.length), cut: render, size: rows.length };
}

async function searchFiles(root: string, index: FileIndex, path: string, shape: SearchRequest, signal: AbortSignal, t: typeof tuning,
  redact: (text: string) => string) {
  const rows: { text: string; delivered: Delivered }[] = [];
  const q = shape.ignoreCase ? shape.target.toLowerCase() : shape.target;
  const one = index.files.get(path);
  const scope = one ? [one] : index.ordered;
  const prefix = path ? path + '/' : '';
  // A folder occupies a contiguous range in the sorted file set.
  let first = 0;
  let end = scope.length;
  while (!one && prefix && first < end) {
    const mid = Math.floor((first + end) / 2);
    if (scope[mid]!.path < prefix) first = mid + 1;
    else end = mid;
  }
  let bytes = 0;
  let cut = false;
  let scanStopped = false;
  scan: for (let i = first; i < scope.length; i++) {
    const file = scope[i]!;
    if (!one && !file.path.startsWith(prefix)) break;
    if (file.mark) continue;
    signal.throwIfAborted();
    if (bytes >= t.check.searchScanBytes) {
      scanStopped = cut = true;
      break;
    }
    const read = await readRepoFile(root, file, t.check.searchFileBytes, signal);
    bytes += read.bytes;
    if ('reason' in read) continue;
    let matches = 0;
    for (const [line, text] of fileLines(read.text).entries()) {
      if (!(shape.ignoreCase ? text.toLowerCase() : text).includes(q)) continue;
      if (rows.length >= t.check.searchMaxLines) {
        cut = true;
        break scan;
      }
      if (matches >= t.check.searchPerFile) {
        cut = true;
        break;
      }
      matches++;
      const shown = text.slice(0, t.check.searchLineChars);
      const label = redact(file.path);
      rows.push({ text: label + ':' + (line + 1) + ': ' + shown,
        delivered: { path: label, first: line + 1, lines: [shown] } });
    }
  }
  const attr = ' query="' + escapeAttribute(shape.target) + '"' +
    (shape.in !== null ? ' in="' + escapeAttribute(path) + '"' : '');
  return excerptBlock('<search' + attr + '>', '</search>', rows, searchClosing, cut,
    scanStopped ? 'No matches in the part searched.' : 'No matches.');
}

export async function decideRequest(item: Item, root: string, index: FileIndex, wholeSent: ReadonlySet<string>, ratio: number,
  redact: (text: string) => string, signal: AbortSignal, t = tuning): Promise<Candidate | string> {
  const shape = item.shape;
  if (!shape) return 'invalid request';
  const raw = shape.kind === 'search' ? shape.in : shape.target;
  const clean = normalizeCheckPath(raw ?? '');
  if (shape.kind === 'search' && (shape.target.length < 3 || shape.target.length > 200 ||
      /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029]/.test(shape.target))) {
    return 'bad search';
  }
  if ((raw !== null && (redact(raw) !== raw || looksSecret(posix.basename(clean)))) ||
      (shape.kind === 'search' && redact(shape.target) !== shape.target)) return 'looks like a secret';
  const pulled = pullPath(root, clean);
  if (gitPart((raw ?? '').replaceAll('\\', '/')) || (!pulled && clean)) return 'outside the repo';
  const path = pulled?.path ?? '';
  const folder = index.folders.get(path);
  const file = index.files.get(path);
  if (shape.kind === 'search') {
    if (!folder && !file) return 'not found';
    return searchFiles(root, index, path, shape, signal, t, redact);
  }
  if (shape.kind === 'list') {
    if (!folder) return 'not found';
    const limit = t.check.listMaxLines;
    const rows = [
      ...folder.files.slice(0, limit).map(child => ({ text: redact(posix.basename(child.path)) + ' ' + fileSize(child, ratio) })),
      ...folder.children.slice(0, Math.max(0, limit - folder.files.length)).map(child => ({ text: redact(folderRow(child, ratio)) })),
    ];
    return excerptBlock('<list path="' + escapeAttribute(path) + '">', '</list>', rows,
      listClosing, folder.files.length + folder.children.length > limit);
  }
  if (folder) return 'a folder; use list';
  if (!file || /[\\/]$/.test(shape.target)) return 'not found';
  if (file.mark) return file.mark === 'link' ? 'a link' : 'binary';
  if (shape.kind === 'file' && wholeSent.has(path)) return 'already sent';
  const read = await readRepoFile(root, file, t.check.requestFileBytes, signal);
  if ('reason' in read) return read.reason === 'too large' ? 'too large; use search' : read.reason;
  const lines = fileLines(read.text);
  if (shape.kind === 'file') {
    return { full: { text: fileBlock(path, read.text), lines: lines.length, whole: path,
      delivered: [{ path, first: 1, lines }] }, size: lines.length };
  }
  const { from, to } = shape;
  if (to < from || from > lines.length) return 'bad line range (the file has ' + lines.length + ' lines)';
  const end = Math.min(to, lines.length);
  const shown = lines.slice(from - 1, end);
  return { full: { text: '<file path="' + escapeAttribute(path) + '" lines="' + from + '-' + end + '">\n' +
    shown.join('\n') + '\n</file>', lines: shown.length, delivered: [{ path, first: from, lines: shown }] }, size: shown.length };
}

const finalAllowance = 'No more requests can be served. Give your final answer now: "status": "final", a verdict, the complete list of\n' +
  'findings, and what you could not check.';

function resultLine(item: Item, ratio: number, block?: Block, over = false) {
  const label = '- ' + item.label + ': ';
  if (block) {
    const status = item.record.kind === 'search' ? block.lines + ' lines' :
      item.record.kind === 'list' ? block.lines + ' entries' : 'sent';
    return label + status + ' (' + tokenNumber(countTokens(block.text.length, ratio)) + ' tokens)';
  }
  if (over) return label + 'not sent (over the allowance: ' + kilo(countTokens(item.candidate!.full.text.length, ratio)) + ' tokens)';
  return label + 'not sent' + (item.candidate ? '' : ' (' + item.record.reason + ')');
}

export function itemTokens(item: Item, ratio: number, block: Block) {
  return countTokens(block.text.length + 2 + resultLine(item, ratio, block).length, ratio);
}

export function buildFollowUp(items: Item[], round: number, remaining: number, state: CheckState, left: number, pots: number,
  ratio: number, price: CheckPrice, t = tuning) {
  const base = items.length ? 'Results of your requests (round ' + round + '):' : 'You made no requests.';
  const allowance = (offer: number | null) => '\n\n# ALLOWANCE\n' + (offer === null ? finalAllowance :
    'You can request about ' + offeredTokens(offer) + ' more tokens, in up to ' + roundCount(remaining, ' more') +
    '.\nReply with the json block as before, without calling any tool.');
  const fallback = (items.length ? 'None of your ' + items.length + ' requests could be served.' : base) + allowance(null);
  const b = countTokens(fallback.length, ratio);
  if (state.context + b > t.check.contextCapTokens) return { stop: 'chat too long' as const };
  if (cost(state, b, t.check.finalOutputTokens, price, t) > pots + budgetTolerance) return { stop: 'not enough quota' as const };

  const decided = items.slice(0, t.check.maxRequestsPerRound);
  const overflow = items.length - decided.length;
  const admitted = new Map<Item, Block>();
  const rejected = new Set<Item>();
  const allowed = (text: string) => fits(state, left, countTokens(text.length, ratio), price, t);
  const render = (offer: number | null) => {
    const results = [base, ...decided.map(item => resultLine(item, ratio, admitted.get(item), rejected.has(item)))];
    if (overflow) results.push('- and ' + overflow + ' more requests: not sent (too many requests in one answer)');
    return [results.join('\n'), ...[...admitted.values()].map(block => block.text)].join('\n\n') + allowance(offer);
  };
  const candidates = decided.filter(item => item.candidate !== undefined);
  const useFallback = () => ({ text: fallback, offer: 0, finalOnly: true, admitted: new Map<Item, Block>(), rejected: candidates });
  if (!allowed(render(null))) return useFallback();
  for (const item of candidates) {
    const candidate = item.candidate!;
    admitted.set(item, candidate.full);
    if (allowed(render(null))) continue;
    // For an excerpt, find the longest fitting prefix with the closing note in place.
    let low = 0;
    let high = candidate.cut ? candidate.size - 1 : 0;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      admitted.set(item, candidate.cut!(mid));
      if (allowed(render(null))) low = mid;
      else high = mid - 1;
    }
    if (low > 0) admitted.set(item, candidate.cut!(low));
    else {
      admitted.delete(item);
      rejected.add(item);
    }
  }
  for (;;) {
    const m = countTokens(render(t.check.contextCapTokens).length, ratio);
    const after = afterMore(state, left, m, price, t);
    const next = capacity(after.state, after.left, price, t);
    const finalOnly = remaining === 0 || !next.ok || next.offer < t.check.minRequestTokens;
    const text = render(finalOnly ? null : next.offer);
    if (allowed(text)) return { text, finalOnly, offer: finalOnly ? 0 : next.offer, admitted, rejected: [...rejected] };
    const last = [...admitted.keys()].at(-1);
    if (!last) return useFallback();
    admitted.delete(last);
    rejected.add(last);
  }
}
