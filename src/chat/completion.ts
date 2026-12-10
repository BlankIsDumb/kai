import { readdir, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { economySwapMessage } from '../commands/request.js';
import { efforts } from '../config.js';
import { safeMetadata } from '../render/markdown.js';
import { displayWidth, ellipsize, rowText, segments, span, type Row } from '../render/width.js';
import { complete, completionWindow, type Match } from '../tui/complete.js';
import type { Editor } from '../tui/editor.js';
import { parseChatRef, readListSnapshot } from '../util/chatref.js';
import { formatUsd } from '../util/history.js';
import { formatSize } from '../util/workspace.js';
import { chatEstimates, descriptions } from './slash.js';
import { answerBlocks } from './last-answer.js';
import type { ChatState } from './turn.js';

type Source = 'command' | 'model' | 'effort' | 'thinking' | 'web' | 'autopull' | 'select' | 'copy' | 'help' |
  'attach' | 'detach' | 'pull' | 'destination' | 'mention';
type Target = {
  source: Source; from: number; to: number; query: string; quoted: boolean; suffix: string;
};
type Entry = {
  name: string; insert: string; action: 'run' | 'insert' | 'folder'; description?: string; current?: boolean;
  blocked?: boolean; external?: string; local?: string; block?: number;
};
type Redact = (text: string) => string;
type Pick = { kind: 'pick'; target: Target; entry: Entry } | { kind: 'refuse' } | { kind: 'none' };
const argumentSources = new Set<string>(['model', 'effort', 'thinking', 'web', 'autopull', 'select', 'copy', 'help',
  'attach', 'detach', 'pull']);
const pathSources = new Set<Source>(['attach', 'detach', 'pull', 'destination', 'mention']);
const noArguments = new Set(['clear', 'new', 'exit', 'files', 'cost', 'retry']);
const controls = /["\x00-\x1f\x7f-\x9f\u2028\u2029]/u;
const args = /"[^"\r\n]*"|[^\s"]+/gu;

function targetAt({ units, cursor }: Editor['completionInput'], forced: boolean): Target | undefined {
  let first = cursor;
  while (typeof units[first - 1] === 'string' && units[first - 1] !== '\n') first--;
  let last = cursor;
  while (typeof units[last] === 'string' && units[last] !== '\n') last++;
  const before = units.slice(first, cursor).join('');
  const after = units.slice(cursor, last).join('');
  // A placeholder can't be part of a token. A mention directly after one is still a new token.
  const slash = first === 0 ? /^(\s*)\/(?!\/)([^\s]*)/u.exec(before) : null;
  const from = (offset: number) => first + Array.from(segments(before.slice(0, offset))).length;
  const make = (source: Source, offset: number, value: string): Target => ({
    source, from: from(offset), to: cursor, query: value.startsWith('"') ? value.slice(1) : value,
    quoted: value.startsWith('"'), suffix: after,
  });
  if (slash?.[0] === before) return make('command', slash[1]!.length, '/' + slash[2]!);
  const command = slash?.[2]?.toLowerCase();
  if (command && argumentSources.has(command)) {
    const tail = before.slice(slash![0].length);
    const match = /(?:^|\s)("[^"]*|[^"\s]*)$/u.exec(tail);
    if (!match) return;
    const token = match[1]!;
    const offset = before.length - token.length;
    const earlier = before.slice(slash![0].length, offset).match(args) ?? [];
    let source = command as Source;
    if (!pathSources.has(source) && earlier.length) return;
    if (source === 'pull' && earlier.length === 1 && earlier[0] === '--to') source = 'destination';
    if (pathSources.has(source) && !token && !forced && !(source === 'detach' && earlier.length === 0)) return;
    return make(source, offset, token);
  }
  const mention = /(?:^|\s)@("[^"]*|[^"\s]*)$/u.exec(before);
  if (mention) return make('mention', before.length - mention[1]!.length, mention[1]!);
}

const admissible = (value: string, redact: Redact) => !!value && !controls.test(value) && redact(value) === value;
const allowedPath = (value: string, source: Source, redact: Redact) => admissible(value, redact) &&
  !((source === 'detach' || source === 'pull' || source === 'destination') && value.startsWith('--'));
const day = (time: number) => {
  const date = new Date(time);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
};

function values(names: readonly string[], current: string, runBare = false): Entry[] {
  return names.map(name => ({ name, insert: runBare && name === current ? '' : name, action: 'run', current: name === current }));
}

function sourceEntries(target: Target, state: ChatState, redact: Redact): Entry[] {
  const { source } = target;
  if (source === 'command' || source === 'help') {
    const commands: Entry[] = Object.entries(descriptions).sort(([a], [b]) => a.localeCompare(b)).map(([name, description]) =>
      ({ name: '/' + name, insert: source === 'command' ? '/' + name : name, description,
        action: source === 'help' || noArguments.has(name) ? 'run' : 'insert' }));
    return source === 'help' ? [{ name: 'all commands', insert: '', action: 'run' }, ...commands] : commands;
  }
  switch (source) {
    case 'model': return Object.entries(chatEstimates(state.estimates, redact)).sort(([a], [b]) => a.localeCompare(b))
      .map(([name, estimate]) => ({ name, insert: name, action: 'run', current: name === state.model, external: name,
        description: '≈' + formatUsd(estimate.weeklyPercentPer100kTokens * state.pots.weeklyUsd / 100).replace(/^\$/, '') +
          ' USD per 100k tokens', blocked: !!economySwapMessage(state.economy, name) }));
    case 'effort': return values(efforts, state.effort);
    case 'thinking': return values(['on', 'off', 'last'], state.reasoning ? 'on' : 'off');
    case 'web': return values(['on', 'off'], state.web ? 'on' : 'off', true);
    case 'autopull': return values(['on', 'off'], state.autopull ? 'on' : 'off');
    case 'detach': return [...new Set(state.staged.flatMap(file => [file.path, file.name]))]
      .filter(name => allowedPath(name, source, redact)).map<Entry>(name => ({ name, insert: name, external: name, action: 'insert' }))
      .concat({ name: '--all', insert: '--all', action: 'insert' });
    case 'pull': {
      const files = new Map([...(state.workspaceSeen ?? []), ...(state.lastWritten ?? []).map(file => [file.path, file] as const)]);
      const paths = new Set([...(state.lastWritten ?? []).map(file => file.path), ...files.keys()]);
      return Array.from(paths).filter(path => allowedPath(path, source, redact)).map(name => {
        const size = files.get(name)?.size;
        return { name, insert: name, external: name, action: 'insert', description: size === undefined ? undefined : formatSize(size) };
      });
    }
    default: return [];
  }
}

export class ChatCompletion {
  private target?: Target;
  private matches: Match<Entry>[] = [];
  private query = '';
  private selected?: Entry;
  private dismissed?: Editor['completionInput']['units'];
  private forced = false;
  private revision = 0;
  private drawn?: { revision: number; generation: number; entry: Entry };
  private directories = new Map<string, ReturnType<typeof readdirEntries>>();
  private sizes = new Map<string, string | undefined>();
  private snapshot?: ReturnType<typeof readListSnapshot>;

  constructor(private readonly state: ChatState, private readonly listCache: string, private readonly redact: Redact,
    private readonly width: () => number, private readonly dirty: () => void,
    private readonly redactionKey?: () => symbol | undefined) {}

  close() {
    this.target = undefined;
    this.matches = [];
    this.selected = undefined;
    this.forced = false;
    this.drawn = undefined;
    this.directories.clear();
    this.sizes = new Map();
    this.snapshot = undefined;
    this.revision++;
  }

  dismiss(input: Editor['completionInput']) {
    this.close();
    this.dismissed = input.units;
  }

  private safe(entry: Entry) { return entry.external === undefined || admissible(entry.external, this.redact); }

  private blocks() {
    return this.target?.source === 'copy' ? answerBlocks(this.state.lastAnswer, this.redact, this.width(), this.redactionKey?.()) : [];
  }

  private available(blocks = this.blocks()) {
    if (this.target?.source !== 'copy') return this.matches.filter(match => this.safe(match.entry));
    // Copy numbering follows the current geometry, even if the user leaves
    // the same popup open across a resize.
    const entries: Entry[] = [{ name: 'last answer', insert: '', action: 'run' }, ...blocks.map<Entry>((_block, index) =>
      ({ name: String(index + 1), insert: String(index + 1), action: 'run', block: index }))];
    return complete(entries, this.query, entry => this.name(entry));
  }

  private isSelected(entry: Entry) {
    return entry === this.selected || this.target?.source === 'copy' && entry.insert === this.selected?.insert;
  }

  private name(entry: Entry) { return safeMetadata(entry.name, this.redact); }

  get open() { return this.available().length > 0; }
  // Keep the copy target so a resize can change its matches, while only
  // letting it own keys when there is something to pick.
  get active() { return this.target?.source === 'copy' ? this.open : this.target !== undefined; }

  update(input: Editor['completionInput'], force = false) {
    if (!force && this.dismissed === input.units) return;
    this.dismissed = undefined;
    const target = targetAt(input, force || this.forced && this.target?.to === input.cursor);
    if (!target) { this.close(); return; }
    if (!force && this.target && (Object.keys(target) as (keyof Target)[]).every(key => target[key] === this.target?.[key])) return;
    this.target = target;
    this.forced = force;
    this.revision++;
    this.matches = [];
    this.selected = undefined;
    if (target.source === 'copy') {
      this.query = target.query;
      this.dirty();
      return;
    }
    const apply = (entries: Entry[], query = target.query) => {
      if (this.target !== target) return;
      this.query = query;
      this.matches = complete(entries.filter(entry => this.safe(entry)), query, entry => this.name(entry));
      this.selected = (!query && target.source === 'model' ? this.matches.find(({ entry }) => entry.current)?.entry : undefined)
        ?? this.matches[0]?.entry;
      if (!this.matches.length) this.close();
      this.dirty();
    };
    if (target.source === 'select') {
      this.snapshot ??= readListSnapshot(this.listCache);
      void this.snapshot.then(({ cache }) => apply((cache?.items ?? []).flatMap(item => {
        try { if (parseChatRef(item.id, this.redact) !== item.id) return []; } catch { return []; }
        const name = item.n + ' · ' + item.title;
        return [{ name, insert: item.id, external: item.id, action: 'run', description: day(item.updatedAt) }];
      })));
    } else if (target.source === 'attach' || target.source === 'mention' || target.source === 'destination') {
      const index = process.platform === 'win32' ? Math.max(target.query.lastIndexOf('/'), target.query.lastIndexOf('\\'))
        : target.query.lastIndexOf('/');
      const prefix = target.query.slice(0, index + 1);
      const leaf = target.query.slice(index + 1);
      const directory = resolve(this.state.base, prefix || '.');
      let entries = this.directories.get(directory);
      if (!entries) {
        entries = readdirEntries(directory);
        this.directories.set(directory, entries);
      }
      void entries.then(files => apply(files.filter(file => (target.source !== 'destination' || file.isDirectory()) &&
        (leaf.startsWith('.') || !file.name.startsWith('.')) && allowedPath(prefix + file.name, target.source, this.redact))
        .map(file => ({ name: file.name, insert: prefix + file.name, external: prefix + file.name,
          action: file.isDirectory() ? 'folder' : 'insert',
          ...(file.isDirectory() ? { description: 'folder' } : { local: resolve(directory, file.name) }) })), leaf));
    } else apply(sourceEntries(target, this.state, this.redact));
  }

  move(by: number) {
    const available = this.available();
    if (!available.length) return;
    const index = available.findIndex(({ entry }) => this.isSelected(entry));
    this.selected = available[(Math.max(index, 0) + by + available.length) % available.length]!.entry;
    this.revision++;
  }

  pick(current: (generation: number) => boolean): Pick {
    const drawn = this.drawn;
    if (!drawn || !this.target || this.revision !== drawn.revision || !current(drawn.generation)) return { kind: 'none' };
    if (!this.safe(drawn.entry)) return { kind: 'refuse' };
    return { kind: 'pick', target: this.target, entry: drawn.entry };
  }

  get single() { return this.available().length === 1; }

  frame(width: number, space: number) {
    if (space < 1) return;
    const blocks = this.blocks();
    const entries = this.available(blocks);
    if (!entries.length) return;
    const selected = Math.max(0, entries.findIndex(({ entry }) => this.isSelected(entry)));
    const selectedEntry = entries[selected]!.entry;
    const { count, start, rule, above, below } = completionWindow(entries.length, selected, Math.min(11, space));
    const visible = entries.slice(start, start + count).map(({ entry }) => ({ entry, name: this.name(entry) }));
    const column = Math.max(...visible.map(({ name }) => displayWidth(name))) + 5;
    const rows: Row[] = [];
    let selectedRow = 0;
    let selectedLabel = '';
    if (rule) rows.push([span('─'.repeat(width), 'frame')]);
    if (above) rows.push([span(' ↑ ' + start + ' more', 'dim')]);
    for (const { entry, name: safeName } of visible) {
      const row: Row = [entry === selectedEntry ? span(' › ', 'user') : span('   ')];
      const positions = complete([safeName], this.query, name => name)[0]?.positions ?? [];
      const name = ellipsize(safeName, width - 3);
      if (entry === selectedEntry) {
        selectedRow = rows.length;
        selectedLabel = ' › ' + name;
      }
      Array.from(segments(name)).forEach(({ segment }, index) => {
        row.push(positions.includes(index) && segment !== '…' ? span(segment, 'bold', 'user') : span(segment));
      });
      if (width >= 59 && column < width) {
        row.push(span(' '.repeat(column - 3 - displayWidth(name))));
        let left = width - column;
        const current = entry.current ? 'current' : '';
        const blocked = entry.blocked ? 'blocked in Economy Mode' : '';
        const block = entry.block === undefined ? undefined : blocks[entry.block];
        // Redact the de-indented block before shortening it to a label.
        const description = block
          ? (block.language ? block.language + ' · ' : '') + this.redact(block.text).split('\n', 1)[0]!
          : entry.description ?? (entry.local ? this.sizes.get(entry.local) : undefined) ?? '';
        const fields = [span(safeMetadata(description, this.redact), 'dim'), span(blocked, 'warning'), span(current, 'user')]
          .filter(field => field.text);
        // Keep the current marker visible even when the description has to be shortened.
        for (let i = 0; i < fields.length && left > 0; i++) {
          const field = fields[i]!;
          const reserve = fields.slice(i + 1).reduce((sum, next) => sum + displayWidth(next.text) + 2, 0);
          if (i > 0 && row.at(-1)?.styles?.length) { row.push(span('  ')); left -= 2; }
          const text = ellipsize(field.text, Math.max(0, left - Math.min(reserve, Math.max(0, left - 1))));
          if (text) row.push({ ...field, text });
          left -= displayWidth(text);
        }
      }
      rows.push(row);
    }
    if (below) rows.push([span(' ↓ ' + (entries.length - start - count) + ' more', 'dim')]);
    const revision = this.revision;
    return { rows, onDraw: (generation: number, drawn: readonly Row[]) => {
      if (this.revision !== revision) return;
      this.drawn = rowText(drawn[selectedRow] ?? []).startsWith(selectedLabel)
        ? { revision, generation, entry: selectedEntry } : undefined;
      const cache = this.sizes;
      for (const { entry } of visible) {
        if (width < 59 || !entry.local || cache.has(entry.local)) continue;
        const path = entry.local;
        cache.set(path, undefined);
        void stat(path).then(file => {
          if (this.sizes === cache) { cache.set(path, formatSize(file.size)); this.dirty(); }
        }, () => {});
      }
    } };
  }
}

async function readdirEntries(directory: string) {
  try {
    return (await readdir(directory, { withFileTypes: true })).filter(file => file.isDirectory() || file.isFile())
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  } catch { return []; }
}

export function insertion({ target, entry }: Extract<Pick, { kind: 'pick' }>) {
  let text = entry.insert;
  const suffix = target.suffix;
  if (pathSources.has(target.source) && text && !(target.source === 'detach' && text === '--all')) {
    if (entry.action === 'folder') text += text.includes('\\') ? sep : '/';
    if (target.quoted || /\s/u.test(text)) {
      if (target.quoted && suffix.includes('"')) {
        // The right side of an existing quoted token belongs to the user. Reuse it when it already completes the name.
        const right = suffix.slice(0, suffix.indexOf('"'));
        if (text.endsWith(right)) text = text.slice(0, text.length - right.length);
        return '"' + text;
      }
      text = '"' + text + (entry.action === 'folder' ? '' : '"');
    }
  }
  if (entry.action === 'insert' && !/^\s/u.test(suffix)) text += ' ';
  return text;
}
