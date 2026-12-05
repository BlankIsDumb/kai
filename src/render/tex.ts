import { displayWidth, segments } from './width.js';

export type MathLine = { text: string; wrap: boolean };
type Kind = 'atom' | 'num' | 'op' | 'other' | 'space' | 'open' | 'close' | 'fn' | 'prefix' | 'frac' | 'root' | 'matrix' | 'break';
type Piece = {
  text: string; kind: Kind; tight?: boolean; explicit?: boolean; scripts?: string; rows?: string[][]; env?: string; empty?: boolean;
};
export type Layout = { width: number; tail?: string; redact?: (text: string) => string };
type Stop = 'eof' | '}' | ']' | 'right' | 'cell';

// Name tables are Maps, so inherited object properties such as toString never match.
const lookup = <T>(entries: Record<string, T>) => new Map(Object.entries(entries));
const symbols = lookup({
  to: '→', rightarrow: '→', leftarrow: '←', gets: '←', Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔',
  leftrightarrow: '↔', implies: '⇒', iff: '⇔', mapsto: '↦', uparrow: '↑', downarrow: '↓', longrightarrow: '⟶',
  longleftarrow: '⟵', Longrightarrow: '⟹',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅',
  propto: '∝', ll: '≪', gg: '≫', in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', forall: '∀', exists: '∃', nexists: '∄', neg: '¬', lnot: '¬', land: '∧', lor: '∨', wedge: '∧',
  vee: '∨', mid: '|', parallel: '∥', perp: '⊥', vdash: '⊢', models: '⊨',
  times: '×', cdot: '·', pm: '±', mp: '∓', div: '÷', circ: '∘', ast: '∗', star: '⋆', oplus: '⊕', otimes: '⊗',
  nabla: '∇', partial: '∂', sum: 'Σ', prod: '∏', coprod: '∐', int: '∫', iint: '∬', oint: '∮', infty: '∞',
  emptyset: '∅', varnothing: '∅', ldots: '…', dots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱', prime: '′', angle: '∠',
  triangle: '△', top: '⊤', bot: '⊥', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', checkmark: '✓',
  langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉', lvert: '|', rvert: '|', lVert: '‖',
  rVert: '‖', '|': '‖', '{': '{', '}': '}', '%': '%', $: '$', '&': '&', '#': '#', _: '_',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι',
  kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ',
  upsilon: 'υ', phi: 'ϕ', chi: 'χ', psi: 'ψ', omega: 'ω', varepsilon: 'ε', vartheta: 'ϑ', varphi: 'φ', varrho: 'ϱ',
  varsigma: 'ς', varpi: 'ϖ', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ',
  Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
});
const functions = new Set(['log', 'ln', 'lg', 'exp', 'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos',
  'arctan', 'sinh', 'cosh', 'tanh', 'min', 'max', 'lim', 'limsup', 'liminf', 'sup', 'inf', 'arg', 'det', 'dim', 'ker',
  'deg', 'gcd', 'Pr', 'mod', 'bmod']);
const spacing = new Set([',', ':', ';', 'quad', 'qquad']);
const sizes = new Set(['big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'middle']);
const fonts = new Set(['text', 'textrm', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt',
  'boldsymbol', 'bm', 'operatorname', 'mbox', 'mathcal', 'mathscr', 'mathfrak']);
const accents = lookup({ hat: '̂', vec: '⃗', dot: '̇', ddot: '̈', tilde: '̃' });
const doubleStruck = lookup({ N: 'ℕ', Z: 'ℤ', Q: 'ℚ', R: 'ℝ', C: 'ℂ', P: 'ℙ', H: 'ℍ', E: '𝔼' });
// What \left and \right accept: a delimiter character or a delimiter command.
const delimiters = lookup({ '(': '(', ')': ')', '[': '[', ']': ']', '|': '|', '<': '⟨', '>': '⟩' });
const delimiterCommands = new Set(['{', '}', '|', 'langle', 'rangle', 'lfloor', 'rfloor', 'lceil', 'rceil', 'lvert', 'rvert',
  'lVert', 'rVert', 'uparrow', 'downarrow']);
const tight = new Set(['partial', 'nabla', 'neg', 'lnot']);
const operators = new Set(['+', '-', '=', '<', '>', '±', '×', '·', '⋅', '/']);
const opens = new Set(['(', '[', '{', '⟨', '⌊', '⌈']);
const closes = new Set([')', ']', '}', '⟩', '⌋', '⌉']);
const matrices = new Set(['matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix']);
const grids = lookup<[string, string][]>({
  bmatrix: [['[', ']'], ['⎡', '⎤'], ['⎢', '⎥'], ['⎣', '⎦']],
  pmatrix: [['(', ')'], ['⎛', '⎞'], ['⎜', '⎟'], ['⎝', '⎠']],
  vmatrix: Array(4).fill(['│', '│']),
  matrix: Array(4).fill(['', '']),
});
const table = (from: string, to: string) => {
  const targets = [...to];
  return new Map([...from].map((char, index) => [char, targets[index]!]));
};
const superscripts = table("0123456789+-=()abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUVW'′",
  '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂ′′');
const subscripts = table('0123456789+-=()aehijklmnoprstuvx', '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ');
const space: Piece = { text: ' ', kind: 'space' };
const explicit: Piece = { text: ' ', kind: 'space', explicit: true };
const commandName = /[A-Za-z]+|[\s\S]/y;
const numberRun = /[0-9]+(?:\.[0-9]+)*/y;
const environmentName = /\s*\{([A-Za-z*]+)\}/y;

const fail = (): never => { throw new Error('unconvertible TeX'); };
// A matrix with an empty cell has no faithful inline form, so drawing it inline fails.
const join = (pieces: Piece[]) => pieces.map(piece => piece.empty ? fail() : piece.kind === 'break' ? '; ' : piece.text)
  .join('').replace(/\s+/gu, ' ');
const render = (pieces: Piece[]) => join(pieces).trim();

function graphemes(text: string) {
  let count = 0;
  for (const _ of segments(text)) count++;
  return count;
}

function scripted(text: string, map: Map<string, string>) {
  let result = '';
  for (const char of text) {
    const mapped = map.get(char);
    if (mapped === undefined) return undefined;
    result += mapped;
  }
  return result;
}

function kindOf(text: string): Kind {
  if (operators.has(text)) return 'op';
  if (/^[0-9]/.test(text)) return 'num';
  if (opens.has(text)) return 'open';
  if (closes.has(text)) return 'close';
  return /^[,;:.!?|'"‖]$/u.test(text) ? 'other' : 'atom';
}

function add(out: Piece[], piece: Piece) {
  const last = out.at(-1);
  if (piece.kind === 'space') {
    // Source whitespace directly after a prefix symbol is dropped. Explicit spacing stays.
    if (last && last.kind !== 'space' && (!last.tight || piece.explicit)) out.push(piece);
    return;
  }
  if (piece.kind === 'break' && last?.kind === 'space') out.pop();
  if (last?.kind === 'fn' && /^[\p{L}\p{N}]/u.test(piece.text)) out.push(space);
  out.push(piece);
}

// A fraction side needs parentheses for whitespace or a top-level operator. A
// denominator also needs them for more than one atom.
function operand(pieces: Piece[], denominator: boolean) {
  const text = render(pieces);
  let depth = 0;
  let operator = false;
  let atoms = 0;
  let joined = false;
  let first = true;
  for (const piece of pieces) {
    const { kind } = piece;
    if (kind === 'space') continue;
    if (depth) {
      depth += kind === 'open' ? 1 : kind === 'close' ? -1 : 0;
      continue;
    }
    if (kind === 'op' && !(first && piece.text === '-') || kind === 'frac' || kind === 'break') operator = true;
    first = false;
    if (kind === 'op' || kind === 'other' || kind === 'close' || kind === 'break') {
      joined = false;
      continue;
    }
    if (!joined) atoms++;
    joined = kind === 'prefix' || kind === 'fn';
    if (kind === 'open') depth = 1;
  }
  return operator || /\s/u.test(text) || denominator && atoms > 1 ? '(' + text + ')' : text;
}

class Parser {
  private index = 0;
  private depth = -1;

  constructor(private readonly source: string) {}

  private nest() {
    if (++this.depth > 50) fail();
  }

  private nameAt(position: number) {
    commandName.lastIndex = position;
    return commandName.exec(this.source)?.[0] ?? fail();
  }

  private skipSpace() {
    while (/\s/u.test(this.source[this.index] ?? '')) this.index++;
  }

  // The next character after any source whitespace, without consuming it.
  private peek() {
    let index = this.index;
    while (/\s/u.test(this.source[index] ?? '')) index++;
    return this.source[index];
  }

  sequence(stop: Stop): Piece[] {
    this.nest();
    const out: Piece[] = [];
    for (;;) {
      const char = this.source[this.index];
      if (char === undefined) {
        if (stop !== 'eof') fail();
        break;
      }
      if (char === '}' || char === ']' && stop === ']') {
        if (stop !== char) fail();
        this.index++;
        break;
      }
      if (char === '&') {
        if (stop !== 'cell') fail();
        break;
      }
      if (char === '\\') {
        const name = this.nameAt(this.index + 1);
        if (stop === 'cell' && (name === '\\' || name === 'end')) break;
        if (name === 'end' || name === 'right' && stop !== 'right') fail();
        if (name === 'right') {
          this.index += 1 + name.length;
          break;
        }
        if (name === '\\') {
          this.index += 2;
          add(out, { text: '', kind: 'break' });
          continue;
        }
      }
      this.item(out);
    }
    this.depth--;
    return out;
  }

  private item(out: Piece[]) {
    const source = this.source;
    const char = source[this.index]!;
    if (/\s/u.test(char) || char === '~') {
      this.index++;
      add(out, char === '~' ? explicit : space);
    } else if (char === '{') {
      this.index++;
      this.grouped(out, this.sequence('}'));
    } else if (char === '^' || char === '_') {
      this.index++;
      this.script(out, char);
    } else if (char === '\\') {
      this.index++;
      this.control(out);
    } else {
      numberRun.lastIndex = this.index;
      const text = numberRun.exec(source)?.[0] ?? String.fromCodePoint(source.codePointAt(this.index)!);
      this.index += text.length;
      add(out, { text, kind: kindOf(text) });
    }
  }

  // A script on a group, or on a font command's argument, applies to the whole group, also across source whitespace.
  private grouped(out: Piece[], group: Piece[]) {
    const next = this.peek();
    if (next === '^' || next === '_') {
      const text = render(group);
      if (text) add(out, { text: graphemes(text) > 1 ? '(' + text + ')' : text, kind: 'atom' });
    } else for (const piece of group) add(out, piece);
  }

  // A command's required argument must convert to something: \frac{1}{\quad}
  // and \sqrt{} have no faithful form. A script's argument may be empty.
  private argument(required = true): Piece[] {
    this.skipSpace();
    const char = this.source[this.index];
    if (char === undefined || '}&^_'.includes(char)) fail();
    let out: Piece[] = [];
    if (char === '{') {
      this.index++;
      out = this.sequence('}');
    } else {
      this.nest();
      if (char === '\\') {
        const name = this.nameAt(this.index + 1);
        if (name === '\\' || name === 'end' || name === 'right') fail();
        this.index++;
        this.control(out);
      } else {
        const text = String.fromCodePoint(this.source.codePointAt(this.index)!);
        this.index += text.length;
        add(out, { text, kind: kindOf(text) });
      }
      this.depth--;
    }
    if (required && !render(out)) fail();
    return out;
  }

  private script(out: Piece[], mark: '^' | '_') {
    const text = render(this.argument(false));
    const script = scripted(text.replace(/\s/gu, ''), mark === '^' ? superscripts : subscripts) ??
      mark + (graphemes(text) > 1 ? '(' + text + ')' : text);
    if (out.at(-1)?.kind === 'space') out.pop();
    const base = out.at(-1);
    if (!base || base.kind === 'break') {
      add(out, { text: script, kind: 'atom', scripts: mark });
      return;
    }
    // A second superscript or subscript on the same base has no faithful form.
    if (base.scripts?.includes(mark)) fail();
    const wrapped = base.kind === 'frac' || base.kind === 'root';
    // Whitespace after a prefix symbol's script stays, so the result isn't tight.
    out[out.length - 1] = { ...base, text: (wrapped ? '(' + base.text + ')' : base.text) + script,
      kind: wrapped || base.kind === 'matrix' ? 'atom' : base.kind, scripts: (base.scripts ?? '') + mark, tight: false };
  }

  private delimiter() {
    this.skipSpace();
    const char = this.source[this.index];
    const plain = delimiters.get(char ?? '');
    if (char === '.' || plain !== undefined) {
      this.index++;
      return plain ?? '';
    }
    if (char !== '\\') fail();
    const name = this.nameAt(this.index + 1);
    if (!delimiterCommands.has(name)) fail();
    this.index += 1 + name.length;
    return symbols.get(name)!;
  }

  private control(out: Piece[]) {
    const name = this.nameAt(this.index);
    this.index += name.length;
    const symbol = symbols.get(name);
    if (symbol !== undefined) {
      add(out, { text: symbol, kind: name === 'partial' || name === 'nabla' ? 'prefix' : kindOf(symbol),
        ...tight.has(name) ? { tight: true } : {} });
    } else if (/^\s$/u.test(name) || spacing.has(name)) {
      add(out, explicit);
    } else if (functions.has(name)) {
      add(out, { text: name === 'bmod' ? 'mod' : name, kind: 'fn' });
    } else if (name === 'left') {
      const open = this.delimiter();
      const inner = this.sequence('right');
      const close = this.delimiter();
      if (open) add(out, { text: open, kind: 'open' });
      for (const piece of inner) add(out, piece);
      if (close) add(out, { text: close, kind: 'close' });
    } else if (fonts.has(name)) {
      const argument = this.argument();
      if (name === 'operatorname') add(out, { text: render(argument), kind: 'fn' });
      else this.grouped(out, argument);
    } else if (name === 'mathbb') {
      add(out, { text: [...render(this.argument())].map(char => doubleStruck.get(char) ?? char).join(''), kind: 'atom' });
    } else if (accents.has(name)) {
      const text = render(this.argument());
      if (graphemes(text) !== 1) fail();
      add(out, { text: text + accents.get(name)!, kind: 'atom' });
    } else if (name === 'bar' || name === 'overline') {
      add(out, { text: Array.from(segments(render(this.argument())), ({ segment }) => segment + '̅').join(''), kind: 'atom' });
    } else if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
      const numerator = this.argument();
      const denominator = this.argument();
      add(out, { text: operand(numerator, false) + '/' + operand(denominator, true), kind: 'frac' });
    } else if (name === 'sqrt') {
      let index = '';
      this.skipSpace();
      if (this.source[this.index] === '[') {
        this.index++;
        index = scripted(render(this.sequence(']')).replace(/\s/gu, ''), superscripts) ?? fail();
      }
      const text = render(this.argument());
      add(out, { text: index + (graphemes(text) === 1 || /^[0-9]+$/.test(text) ? '√' + text : '√(' + text + ')'), kind: 'root' });
    } else if (name === 'binom') {
      const n = render(this.argument());
      add(out, { text: 'C(' + n + ', ' + render(this.argument()) + ')', kind: 'atom' });
    } else if (name === 'begin') {
      this.environment(out);
    } else if (!sizes.has(name) && name !== '!') fail();
  }

  private environmentName() {
    environmentName.lastIndex = this.index;
    const name = environmentName.exec(this.source)?.[1] ?? fail();
    this.index = environmentName.lastIndex;
    return name;
  }

  // An environment counts once against the nesting limit, through its cell sequences.
  private environment(out: Piece[]) {
    const env = this.environmentName();
    if (!matrices.has(env)) fail();
    const rows: string[][] = [[]];
    for (;;) {
      rows.at(-1)!.push(render(this.sequence('cell')));
      if (this.source[this.index] === '&') {
        this.index++;
        continue;
      }
      const name = this.nameAt(this.index + 1);
      this.index += 1 + name.length;
      if (name === '\\') rows.push([]);
      else if (this.environmentName() === env) break;
      else fail();
    }
    if (rows.length > 1 && rows.at(-1)!.length === 1 && !rows.at(-1)![0]) rows.pop();
    // Rows stay sparse. An empty cell's position can't be kept inline, so it marks the piece.
    const [open, close] = env === 'pmatrix' ? ['(', ')'] : env === 'vmatrix' ? ['|', '|'] : ['[', ']'];
    add(out, { text: open + rows.map(row => row.join(' ')).join('; ') + close, kind: 'matrix', rows, env,
      ...rows.some(row => row.includes('')) ? { empty: true } : {} });
  }
}

// Lays out the one top-level matrix as a grid, or returns undefined when a final
// row would be wider than the layout allows. Cells are redacted before columns
// are measured, and every row's width is known before anything is padded.
function grid(pieces: Piece[], at: number, layout?: Layout): MathLine[] | undefined {
  const redact = layout?.redact ?? ((text: string) => text);
  const tail = layout?.tail ?? '';
  const { rows: parsed, env } = pieces[at]! as Required<Piece>;
  const rows = parsed.map(row => row.map(cell => redact(cell)));
  const prefix = redact(join(pieces.slice(0, at)).trimStart());
  const suffix = redact(join(pieces.slice(at + 1)).trimEnd());
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, column) => { widths[column] = Math.max(widths[column] ?? 0, displayWidth(cell)); });
  const [one, top, middle, bottom] = grids.get(env)!;
  const brackets = (index: number) => rows.length === 1 ? one! : index === 0 ? top! : index === rows.length - 1 ? bottom! : middle!;
  const lead = one![0] ? displayWidth(one![0]) + 1 : 0;
  // starts[column] is where a column begins in the body; the last entry is past every column.
  const starts = [lead];
  for (const width of widths) starts.push(starts.at(-1)! + width + 2);
  const cellsEnd = starts.at(-1)! - 2;
  const centre = Math.floor((rows.length - 1) / 2);
  const indent = displayWidth(prefix);
  const lastCell = (row: string[]) => {
    let column = row.length - 1;
    while (column >= 0 && !row[column]!.trimEnd()) column--;
    return column;
  };
  // A row is padded to the full body when a right bracket or the suffix follows it; otherwise it's trimmed.
  const padded = (index: number) => !!brackets(index)[1] || index === centre && !!suffix;
  const limit = layout?.width ?? Infinity;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    const right = brackets(index)[1]!;
    let width: number;
    if (padded(index)) width = indent + cellsEnd + (right ? displayWidth(right) + 1 : 0) + (index === centre ? displayWidth(suffix) : 0);
    else {
      const column = lastCell(row);
      width = column >= 0 ? indent + starts[column]! + displayWidth(row[column]!.trimEnd())
        : index === centre ? displayWidth(prefix.trimEnd()) : 0;
    }
    if (width + (index === rows.length - 1 ? displayWidth(tail) : 0) > limit) return undefined;
  }
  const lines = rows.map((row, index) => {
    const [left, right] = brackets(index);
    const full = padded(index);
    const cells = row.slice(0, (full ? row.length - 1 : lastCell(row)) + 1)
      .map((cell, column) => cell + ' '.repeat(widths[column]! - displayWidth(cell))).join('  ');
    let body = (left ? left + ' ' : '') + cells;
    if (full) body += ' '.repeat(Math.max(0, cellsEnd - displayWidth(body))) + (right ? ' ' + right : '');
    const text = (index === centre ? prefix + body + suffix : ' '.repeat(indent) + body).trimEnd();
    return { text: text + (index === rows.length - 1 ? tail : ''), wrap: false };
  });
  // A secret that spans cells is only visible in the assembled row, and its redaction can widen it.
  for (const line of lines) {
    line.text = redact(line.text);
    if (displayWidth(line.text) > limit) return undefined;
  }
  return lines;
}

// Converts TeX to plain text lines, or returns undefined when any part of it
// can't be converted. Grid rows must not wrap. With a layout, the tail is
// appended to the last line, and a grid wider than layout.width uses the
// one-line inline form instead.
export function texToLines(source: string, display: boolean, layout?: Layout): MathLine[] | undefined {
  try {
    const pieces = new Parser(source).sequence('eof');
    const tail = layout?.tail ?? '';
    if (!display) return [{ text: render(pieces) + tail, wrap: true }];
    const matrix = pieces.filter(piece => piece.kind === 'matrix');
    if (matrix.length === 1 && grids.has(matrix[0]!.env!) && !pieces.some(piece => piece.kind === 'break')) {
      return grid(pieces, pieces.indexOf(matrix[0]!), layout) ?? [{ text: render(pieces) + tail, wrap: true }];
    }
    const lines: MathLine[] = [];
    let start = 0;
    for (let index = 0; index <= pieces.length; index++) {
      if (index < pieces.length && pieces[index]!.kind !== 'break') continue;
      const text = render(pieces.slice(start, index));
      if (text) lines.push({ text, wrap: true });
      start = index + 1;
    }
    if (lines.length) lines.at(-1)!.text += tail;
    return lines;
  } catch {
    return undefined;
  }
}
