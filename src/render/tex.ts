import { displayWidth, segments } from './width.js';

export type MathLine = { text: string; wrap: boolean };
export type Layout = { width: number; tail?: string; redact?: (text: string) => string };
type Redact = (text: string) => string;

// Every converted piece has a role, and the spacing rules work on roles rather than on characters.
type Role = 'ord' | 'op' | 'bin' | 'rel' | 'open' | 'close' | 'punct' | 'fn' | 'space';
type Script = { mark: '^' | '_'; text: string };
type Item = {
  role: Role;
  // The inline text of the base, without scripts. Empty for structures.
  text: string;
  // Explicit spacing width for a space item; ordinary source whitespace has none.
  gap?: number;
  // Ordinary whitespace directly after it is dropped (\partial, \nabla, \neg, \lnot).
  tight?: boolean;
  // A dropped control-word terminator still counts for operator spacing.
  terminatorSpace?: boolean;
  // Joins the next atom in the fraction and radical rules (∂, ∇).
  prefix?: boolean;
  // A flat a/b from \frac.
  frac?: boolean;
  // Wrapped in parentheses before a script (radicals).
  wrap?: boolean;
  // Literal text from a text command.
  textual?: boolean;
  scripts?: Script[];
  node?: Node;
  tag?: string;
  break?: boolean;
};
type GridRow = { cells: Item[][]; tag?: string } | { rule: true };
type Spec = { align: string[]; bars: boolean[] };
type EnvNode = { kind: 'env'; env: string; rows: GridRow[]; spec?: Spec };
// Structures keep their pieces until layout, which draws them as boxes (display) or as the inline form.
type Node =
  | EnvNode
  | { kind: 'delim'; open: string; close: string; inner: Item }
  | { kind: 'inlineDelim'; open: string; close: string; content: Item[] }
  | { kind: 'boxed'; content: Item[]; compound: boolean }
  | { kind: 'brace'; over: boolean; content: Item[]; compound: boolean; label?: Item[] };
type Stop = 'eof' | '}' | ']' | 'right' | 'cell' | 'end' | '$' | ')';
// Keep visible row widths separate from the box's alignment width. A row
// builds its text only after the whole display line fits.
type BoxRow = { width: number; draw: () => string };
type Box = { width: number; baseline: number; rows: (BoxRow | undefined)[] };

class Unconvertible extends Error {}
// A display line that can't be drawn as boxes uses its inline form instead.
class InlineOnly extends Error {}
const fail = (): never => { throw new Unconvertible('unconvertible TeX'); };

// Name tables are Maps, so inherited object properties such as toString never match.
const lookup = <T>(entries: Record<string, T>) => new Map(Object.entries(entries));
const roles = (role: Role, entries: Record<string, string>) =>
  Object.entries(entries).map(([name, text]) => [name, { role, text }] as const);
const symbols = new Map<string, { role: Role; text: string }>([
  ...roles('rel', {
    to: '→', rightarrow: '→', leftarrow: '←', gets: '←', Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔',
    leftrightarrow: '↔', implies: '⇒', iff: '⇔', mapsto: '↦', uparrow: '↑', downarrow: '↓', longrightarrow: '⟶',
    longleftarrow: '⟵', Longrightarrow: '⟹', hookrightarrow: '↪', hookleftarrow: '↩', updownarrow: '↕',
    Updownarrow: '⇕', Uparrow: '⇑', Downarrow: '⇓', nearrow: '↗', searrow: '↘', swarrow: '↙', nwarrow: '↖',
    rightleftharpoons: '⇌', leftrightharpoons: '⇋', rightharpoonup: '⇀', leftharpoonup: '↼', impliedby: '⟸',
    longmapsto: '⟼', Longleftarrow: '⟸', longleftrightarrow: '⟷', Longleftrightarrow: '⟺', twoheadrightarrow: '↠',
    leadsto: '⇝', rightsquigarrow: '⇝', circlearrowleft: '↺', circlearrowright: '↻', curvearrowleft: '↶',
    curvearrowright: '↷', mapsfrom: '↤',
    le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅',
    propto: '∝', ll: '≪', gg: '≫', in: '∈', notin: '∉', ni: '∋', owns: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃',
    supseteq: '⊇', subsetneq: '⊊', supsetneq: '⊋', nsubseteq: '⊈', nsupseteq: '⊉', sqsubseteq: '⊑', sqsupseteq: '⊒',
    mid: '|', parallel: '∥', perp: '⊥', vdash: '⊢', models: '⊨', dashv: '⊣', Vdash: '⊩', vDash: '⊨',
    therefore: '∴', because: '∵', nmid: '∤', nparallel: '∦', lhd: '◁', rhd: '▷', triangleleft: '◁',
    triangleright: '▷', succ: '≻', prec: '≺', succeq: '⪰', preceq: '⪯', succcurlyeq: '≽', preccurlyeq: '≼',
    lesssim: '≲', gtrsim: '≳', leqslant: '⩽', geqslant: '⩾', nleq: '≰', ngeq: '≱', nless: '≮', ngtr: '≯',
    ncong: '≇', nsim: '≁', napprox: '≉', triangleq: '≜', doteq: '≐', asymp: '≍', approxeq: '≊', bowtie: '⋈',
    coloneqq: '≔', eqqcolon: '≕', ggg: '⋙', lll: '⋘', smile: '⌣', frown: '⌢',
  }),
  ...roles('bin', {
    cup: '∪', cap: '∩', land: '∧', lor: '∨', wedge: '∧', vee: '∨', times: '×', cdot: '·', pm: '±', mp: '∓', div: '÷',
    circ: '∘', ast: '∗', star: '⋆', oplus: '⊕', otimes: '⊗', odot: '⊙', ominus: '⊖', oslash: '⊘', setminus: '∖',
    smallsetminus: '∖', sqcup: '⊔', sqcap: '⊓', bullet: '•', centerdot: '·', dagger: '†', dag: '†', ddagger: '‡',
    ddag: '‡', amalg: '⨿', wr: '≀', intercal: '⊺', ltimes: '⋉', rtimes: '⋊', boxplus: '⊞', boxtimes: '⊠',
    circledast: '⊛',
  }),
  ...roles('op', {
    sum: 'Σ', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮', oiint: '∯', bigcup: '⋃',
    bigcap: '⋂', bigsqcup: '⨆', bigwedge: '⋀', bigvee: '⋁', bigoplus: '⨁', bigotimes: '⨂', bigodot: '⨀',
  }),
  ...roles('ord', {
    forall: '∀', exists: '∃', nexists: '∄', neg: '¬', lnot: '¬', nabla: '∇', partial: '∂', infty: '∞', emptyset: '∅',
    varnothing: '∅', ldots: '…', dots: '…', dotsc: '…', dotso: '…', hdots: '…', cdots: '⋯', dotsb: '⋯', dotsm: '⋯',
    dotsi: '⋯', vdots: '⋮', ddots: '⋱', prime: '′', angle: '∠', measuredangle: '∡', triangle: '△', top: '⊤',
    bot: '⊥', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', beth: 'ℶ', gimel: 'ℷ', checkmark: '✓',
    complement: '∁', wp: '℘', mho: '℧', eth: 'ð', square: '□', Box: '□', blacksquare: '■', qed: '∎',
    Diamond: '◇', lozenge: '◊', clubsuit: '♣', heartsuit: '♥', spadesuit: '♠', diamondsuit: '♦', flat: '♭',
    natural: '♮', sharp: '♯', degree: '°', digamma: 'ϝ', imath: 'ı', jmath: 'ȷ', S: '§', P: '¶', copyright: '©',
    pounds: '£', euro: '€', backslash: '\\', textbackslash: '\\', vert: '|', Vert: '‖', '|': '‖',
    '%': '%', $: '$', '&': '&', '#': '#', _: '_',
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι',
    kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ',
    upsilon: 'υ', phi: 'ϕ', chi: 'χ', psi: 'ψ', omega: 'ω', varepsilon: 'ε', vartheta: 'ϑ', varphi: 'φ', varrho: 'ϱ',
    varsigma: 'ς', varpi: 'ϖ', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ',
    Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  }),
  ...roles('open', { langle: '⟨', lfloor: '⌊', lceil: '⌈', lvert: '|', lVert: '‖', '{': '{', lbrace: '{' }),
  ...roles('close', { rangle: '⟩', rfloor: '⌋', rceil: '⌉', rvert: '|', rVert: '‖', '}': '}', rbrace: '}' }),
  ...roles('punct', { colon: ':' }),
]);
const tight = new Set(['partial', 'nabla', 'neg', 'lnot']);
const prefixes = new Set(['partial', 'nabla']);
const functions = new Set(['log', 'ln', 'lg', 'exp', 'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos',
  'arctan', 'sinh', 'cosh', 'tanh', 'min', 'max', 'lim', 'limsup', 'liminf', 'sup', 'inf', 'arg', 'det', 'dim', 'ker',
  'deg', 'gcd', 'Pr', 'lcm', 'hom', 'sgn', 'tr', 'Tr', 'rank', 'diag', 'erf', 'Var', 'Cov', 'argmax', 'argmin']);
// Named functions whose scripts are limits: a space follows them and their scripts, like a big operator.
const limitFunctions = new Set(['lim', 'sup', 'inf', 'max', 'min', 'limsup', 'liminf', 'argmax', 'argmin']);
const spacing = lookup({ ',': 1, ':': 1, ';': 1, quad: 2, qquad: 4, '!': 0, hfill: 1 });
// Commands that print nothing.
const quiet = new Set(['displaystyle', 'textstyle', 'scriptstyle', 'scriptscriptstyle', 'limits', 'nolimits', 'nonumber',
  'notag', 'mathstrut', 'strut', 'allowbreak', 'nobreak']);
// Text commands take a literal argument. The Markdown scanner uses the same list to skip their inner dollars.
export const textCommands = new Set(['text', 'textrm', 'textbf', 'textit', 'textsf', 'texttt', 'textnormal', 'textup',
  'textsc', 'emph', 'mbox']);
// Commands that print their maths argument as it is.
const fonts = new Set(['mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'boldsymbol', 'bm', 'mathcal', 'mathscr',
  'mathfrak', 'mathop', 'mathbin', 'mathrel', 'mathord', 'smash']);
const accents = lookup<[string, string]>({
  hat: ['̂', 'hat'], widehat: ['̂', 'hat'], vec: ['⃗', 'vec'], dot: ['̇', 'dot'], ddot: ['̈', 'ddot'],
  tilde: ['̃', 'tilde'], widetilde: ['̃', 'tilde'], mathring: ['̊', 'ring'],
});
const doubleStruck = lookup({ N: 'ℕ', Z: 'ℤ', Q: 'ℚ', R: 'ℝ', C: 'ℂ', P: 'ℙ', H: 'ℍ', E: '𝔼' });
// What \left, \right and the manual sizes accept: a delimiter character or a delimiter command.
const delimiters = lookup({ '(': '(', ')': ')', '[': '[', ']': ']', '|': '|', '<': '⟨', '>': '⟩' });
const delimiterCommands = lookup({
  '{': '{', '}': '}', '|': '‖', langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  lvert: '|', rvert: '|', lVert: '‖', rVert: '‖', vert: '|', Vert: '‖', lbrace: '{', rbrace: '}', uparrow: '↑',
  downarrow: '↓',
});
const opening = new Set(['(', '[', '{', '⟨', '⌊', '⌈']);
const closing = new Set([')', ']', '}', '⟩', '⌋', '⌉']);
const sizes = new Map<string, Role | 'auto'>([['middle', 'rel']]);
for (const size of ['big', 'Big', 'bigg', 'Bigg']) {
  sizes.set(size, 'auto').set(size + 'l', 'open').set(size + 'r', 'close').set(size + 'm', 'rel');
}
const negations = lookup({ '=': '≠', '∈': '∉', '⊂': '⊄', '⊆': '⊈', '≡': '≢', '<': '≮', '>': '≯', '∼': '≁', '≈': '≉', '≅': '≇' });
const arrows = lookup({ xrightarrow: '→', xleftarrow: '←', xRightarrow: '⇒' });

// Environments drawn as boxes, with their own brackets.
const brackets = lookup<[string, string]>({
  matrix: ['', ''], smallmatrix: ['', ''], pmatrix: ['(', ')'], bmatrix: ['[', ']'], Bmatrix: ['{', '}'],
  vmatrix: ['|', '|'], Vmatrix: ['‖', '‖'], cases: ['{', ''], dcases: ['{', ''], rcases: ['', '}'], array: ['', ''],
  aligned: ['', ''], align: ['', ''], 'align*': ['', ''], split: ['', ''], gathered: ['', ''], gather: ['', ''],
  'gather*': ['', ''],
});
const aligned = new Set(['aligned', 'align', 'align*', 'split']);
const gathered = new Set(['gathered', 'gather', 'gather*']);
const cases = new Set(['cases', 'dcases', 'rcases']);
const tagged = new Set(['align', 'align*', 'gather', 'gather*']);
// Inside a grid cell only these may appear, in their inline forms.
const cellEnvironments = new Set(['matrix', 'smallmatrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix',
  'cases', 'dcases', 'rcases']);
const tallGlyphs = lookup<string[]>({
  '(': ['(', '⎛', '⎜', '⎝'], ')': [')', '⎞', '⎟', '⎠'], '[': ['[', '⎡', '⎢', '⎣'], ']': [']', '⎤', '⎥', '⎦'],
  '{': ['{', '⎧', '⎪', '⎩', '⎨'], '}': ['}', '⎫', '⎪', '⎭', '⎬'], '|': ['│', '│', '│', '│'], '‖': ['‖', '‖', '‖', '‖'],
});

const table = (from: string, to: string) => {
  const targets = [...to];
  return new Map([...from].map((char, index) => [char, targets[index]!]));
};
const superscripts = table("0123456789+-=()abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUVW'′",
  '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂ′′');
const subscripts = table('0123456789+-=()aehijklmnoprstuvx', '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ');
const commandName = /[A-Za-z]+|[\s\S]/y;
const numberRun = /[0-9]+(?:\.[0-9]+)*/y;
const environmentName = /\s*\{([A-Za-z*]+)\}/y;
const identity: Redact = text => text;
const whitespace = (): Item => ({ role: 'space', text: ' ' });
const explicit = (gap: number): Item => ({ role: 'space', text: '', gap });

function graphemes(text: string) {
  let count = 0;
  for (const _ of segments(text)) count++;
  return count;
}

function scripted(text: string, map: Map<string, string>) {
  let result = '';
  for (const char of text) {
    // A comma stays a plain comma when everything else in the script has a script form.
    const mapped = char === ',' ? ',' : map.get(char);
    if (mapped === undefined) return undefined;
    result += mapped;
  }
  return result;
}

export function scriptText(text: string, mark: '^' | '_') {
  if (mark === '^' && text === '∘') return '°';
  return scripted(text.replace(/\s/gu, ''), mark === '^' ? superscripts : subscripts) ??
    mark + (graphemes(text) > 1 ? '(' + text + ')' : text);
}

function literal(text: string): Item {
  if (text === '+' || text === '-' || text === '*') return { role: 'bin', text };
  if (text === '=' || text === '<' || text === '>') return { role: 'rel', text };
  if (text === '(' || text === '[') return { role: 'open', text };
  if (text === ')' || text === ']') return { role: 'close', text };
  if (/^[,;:.?]$/.test(text)) return { role: 'punct', text };
  return { role: 'ord', text };
}

function add(out: Item[], item: Item) {
  // Source whitespace directly after a prefix symbol is dropped. Explicit spacing stays.
  if (item.role === 'space' && item.gap === undefined && out.at(-1)?.tight) return;
  out.push(item);
}

function hasContent(items: Item[]) {
  return items.some(item => item.role !== 'space' && !item.break && item.tag === undefined &&
    (item.node !== undefined || item.text !== '' || !!item.scripts?.some(script => script.text)));
}

function splitLines(items: Item[]) {
  const lines: Item[][] = [[]];
  for (const item of items) {
    if (item.break) lines.push([]);
    else lines.at(-1)!.push(item);
  }
  return lines;
}

const isFlat = (item: Item) => !!item.frac && !item.scripts?.length;
const isSign = (item: Item) => item.role === 'bin' && (item.text === '+' || item.text === '-' || item.text === '±') &&
  !item.scripts?.length;
const bigOperator = (item: Item) => item.role === 'op' ||
  item.role === 'fn' && limitFunctions.has(item.text) && !!item.scripts?.length;
// What D5 and D6 call an atom: a letter, digit, symbol, opening delimiter, function name or fraction.
const atomic = (item: Item) => item.role === 'ord' || item.role === 'open' || item.role === 'fn' || item.role === 'op' ||
  item.node !== undefined;
// A sign stays tight after the start, an opening delimiter, a relation, an operator or a comma.
const startsOperand = (item: Item) => item.role === 'open' || item.role === 'rel' || item.role === 'bin' ||
  item.role === 'op' || item.role === 'fn' || item.role === 'punct' && item.text === ',';
// Postfix marks and plain bars separate atoms in the fraction rules without being atoms.
const separator = (item: Item) => item.role === 'ord' && ['!', "'", '"', '|', '‖'].includes(item.text);
const scriptsText = (item: Item) => item.scripts?.map(script => script.text).join('') ?? '';
function fullText(item: Item): string {
  const scripts = scriptsText(item);
  return item.node ? inlineNode(item.node, scripts) : item.text + scripts;
}

type Resolved = { atoms: Item[]; gaps: string[]; trailing: string };

// Decides the separator before each piece: explicit spacing exactly, then the delimiter,
// operator, fraction, sign and relation rules, then ordinary source whitespace as one space.
function resolve(items: Item[], display: boolean, keepEdgeGaps = false): Resolved {
  const atoms: Item[] = [];
  const space: { ws: boolean; gap?: number }[] = [];
  let pending: { ws: boolean; gap?: number } = { ws: false };
  for (const item of items) {
    if (item.role === 'space') {
      if (item.gap === undefined) pending.ws = true;
      else pending.gap = (pending.gap ?? 0) + item.gap;
      continue;
    }
    if (item.break || item.tag !== undefined) fail();
    space.push(pending);
    atoms.push(item);
    pending = { ws: false };
  }
  // Two adjacent flat fractions are both parenthesised: (a/b)(c/d). Explicit spacing separates them.
  const flat = atoms.map(isFlat);
  const adjacent = (index: number) => !!flat[index - 1] && !!flat[index] && space[index]!.gap === undefined;
  for (let index = 0; index < atoms.length; index++) {
    if (adjacent(index) || adjacent(index + 1)) {
      atoms[index] = { ...atoms[index]!, text: '(' + atoms[index]!.text + ')', frac: false };
    }
  }
  const signs = atoms.map((item, index) => isSign(item) && (index === 0 || startsOperand(atoms[index - 1]!)));
  // D3(b) uses source whitespace, even when D3(a) removed a terminator.
  // A box also counts as whitespace on both sides in display layout.
  const spaced = (index: number) => index > 0 && index < atoms.length && (space[index]!.ws ||
    atoms[index - 1]!.terminatorSpace || space[index]!.gap !== undefined ||
    display && (!!atoms[index - 1]!.node || !!atoms[index]!.node));
  const operator = (index: number) => (atoms[index]!.role === 'rel' || atoms[index]!.role === 'bin') && !signs[index];
  // Explicit gaps inside a wrapper belong to its content width. Source whitespace still trims.
  const gaps = [keepEdgeGaps ? ' '.repeat(space[0]?.gap ?? 0) : ''];
  for (let index = 1; index < atoms.length; index++) {
    const left = atoms[index - 1]!;
    const right = atoms[index]!;
    const { ws, gap } = space[index]!;
    let text: string;
    if (gap !== undefined) text = ' '.repeat(gap);
    else if (left.role === 'open' || right.role === 'close') text = '';
    else if (bigOperator(left) && (atomic(right) || signs[index])) text = ' ';
    else if (isFlat(left) && atomic(right)) text = ' ';
    else if (signs[index - 1]) text = '';
    else if (operator(index - 1) || operator(index)) {
      text = operator(index - 1) && (spaced(index - 1) || spaced(index)) ||
        operator(index) && (spaced(index) || spaced(index + 1)) ? ' ' : '';
    } else if (left.role === 'fn' && /^[\p{L}\p{N}]/u.test(right.text)) text = ' ';
    // A named function directly after an ordinary symbol is set apart, as TeX does: 2x sin x.
    else if (right.role === 'fn' && (left.role === 'ord' || left.role === 'close') && !separator(left)) text = ' ';
    else text = ws ? ' ' : '';
    gaps.push(text);
  }
  return { atoms, gaps, trailing: keepEdgeGaps ? ' '.repeat(pending.gap ?? 0) : '' };
}

const concat = ({ atoms, gaps, trailing }: Resolved) => atoms.map((item, index) => gaps[index] + fullText(item)).join('') + trailing;
const renderSegment = (items: Item[], keepEdgeGaps = false) => concat(resolve(items, false, keepEdgeGaps));
// The inline text of a piece list, with line breaks as '; '.
const renderInline = (items: Item[], keepEdgeGaps = false) =>
  splitLines(items).map(line => renderSegment(line, keepEdgeGaps)).filter(Boolean).join('; ');

// A fraction side or radical argument needs parentheses for top-level whitespace or a top-level
// operator. A denominator or radical argument also needs them for more than one atom.
function operand(items: Item[], denominator: boolean, differential: boolean) {
  if (items.some(item => item.break)) return '(' + renderInline(items) + ')';
  const resolved = resolve(items, false);
  const text = concat(resolved);
  const { operator, count } = operandParts(resolved, differential);
  return operator || denominator && count > 1 ? '(' + text + ')' : text;
}

function operandParts({ atoms, gaps }: Resolved, differential: boolean) {
  let depth = 0;
  let operator = false;
  let count = 0;
  let joined = false;
  for (let index = 0; index < atoms.length; index++) {
    const item = atoms[index]!;
    if (depth) {
      depth += item.role === 'open' ? 1 : item.role === 'close' ? -1 : 0;
      continue;
    }
    if (index && gaps[index]) operator = true;
    if (item.role === 'rel' || item.role === 'bin' && !(index === 0 && item.text === '-') || isFlat(item) ||
      item.role === 'ord' && item.text === '/' || item.textual && /[\s+\-=<>±×·⋅/≤≥≠]/u.test(item.text) ||
      (item.node?.kind === 'boxed' || item.node?.kind === 'brace') && item.node.compound ||
      item.node?.kind === 'env' && !brackets.get(item.node.env)?.some(Boolean) && !matrixLike(item.node.env)) operator = true;
    if (item.role === 'rel' || item.role === 'bin' || item.role === 'punct' || item.role === 'close' || separator(item)) {
      joined = false;
      continue;
    }
    if (!joined) count++;
    const next = atoms[index + 1];
    // ∂ or ∇, a named function, a Leibniz d, or a letter applied to a parenthesised group joins what follows.
    joined = !!item.prefix || item.role === 'fn' || differential && item.text === 'd' ||
      item.role === 'ord' && /^\p{L}$/u.test(item.text) && next?.role === 'open' && next.text === '(' && !gaps[index + 1];
    if (item.role === 'open') depth = 1;
  }
  return { operator, count };
}

// Store this on a wrapper when parsing it so nested operands don't re-scan its content.
function compoundOperand(items: Item[]) {
  if (items.some(item => item.break)) return true;
  const { operator, count } = operandParts(resolve(items, false), false);
  return operator || count !== 1;
}

// A fraction is a Leibniz differential only when both sides start with d, \mathrm{d} or ∂.
function differentialSide(items: Item[]) {
  const first = items.find(item => item.role !== 'space');
  return first?.text === 'd' || first?.text === '∂';
}

const matrixLike = (env: string) => env === 'matrix' || env === 'smallmatrix' || env === 'array';
const contentRows = (rows: GridRow[]) => rows.filter((row): row is { cells: Item[][]; tag?: string } => !('rule' in row));

function inlineEnv(node: EnvNode, withBrackets: boolean): string {
  const { env, spec } = node;
  const rows = contentRows(node.rows);
  if (aligned.has(env) || gathered.has(env)) {
    return rows.map(row => {
      const cells = row.cells.map(cell => renderInline(cell));
      const pairs: string[] = [];
      if (gathered.has(env)) pairs.push(cells[0] ?? '');
      else for (let index = 0; index < cells.length; index += 2) {
        const pair = [cells[index], cells[index + 1]].filter(Boolean).join(' ');
        if (pair) pairs.push(pair);
      }
      return [pairs.join('  '), row.tag].filter(Boolean).join('  ');
    }).filter(Boolean).join('; ');
  }
  // An empty cell's position can't be kept inline, so it has no faithful inline form.
  const body = rows.map(row => row.cells.map((cell, column) => {
    if (!hasContent(cell)) fail();
    const text = renderInline(cell);
    return column === 0 ? text : (cases.has(env) ? ', ' : spec?.bars[column] ? ' | ' : ' ') + text;
  }).join('')).join('; ');
  if (!withBrackets) return body;
  const [open, close] = matrixLike(env) ? ['[', ']'] : cases.has(env) ? ['{', '}'] : brackets.get(env)!;
  return open + body + close;
}

function inlineNode(node: Node, scripts: string): string {
  if (node.kind === 'env') return inlineEnv(node, true) + scripts;
  if (node.kind === 'delim') {
    const env = node.inner.node as EnvNode;
    // A bracketless environment uses the outer delimiters as its brackets.
    return node.open + inlineEnv(env, !!brackets.get(env.env)!.some(Boolean)) + scriptsText(node.inner) + node.close + scripts;
  }
  if (node.kind === 'inlineDelim') {
    return renderInline([{ role: 'open', text: node.open }, ...node.content, { role: 'close', text: node.close }]) + scripts;
  }
  const content = renderInline(node.content, true);
  const base = node.kind === 'boxed' ? '[' + content + ']' : content;
  const label = node.kind === 'brace' && node.label ? renderInline(node.label) : '';
  // An attached script scopes over the base alone. The annotation follows it.
  return (scripts && node.compound ? '(' + base + ')' : base) + scripts + (label ? ' [' + label + ']' : '');
}

class Parser {
  private index = 0;
  private depth = -1;
  // Grid cells being parsed, for the nesting rule.
  private cells = 0;
  // Pending \big| style bars, per sequence: the first opens, the next closes.
  private readonly bars: Map<string, number>[] = [];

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

  // Whitespace after a control word only ended the command when a letter follows it.
  private terminator() {
    let index = this.index;
    while (/\s/u.test(this.source[index] ?? '')) index++;
    if (index === this.index || !/\p{L}/u.test(this.source[index] ?? '')) return false;
    this.index = index;
    return true;
  }

  // Skips a balanced brace group that holds no maths: a colour, a label, a length.
  private raw() {
    this.skipSpace();
    if (this.source[this.index] !== '{') fail();
    let level = 0;
    for (;;) {
      const char = this.source[this.index++];
      if (char === undefined) fail();
      if (char === '\\') this.index++;
      else if (char === '{') level++;
      else if (char === '}' && --level === 0) return;
    }
  }

  private optional() {
    this.skipSpace();
    if (this.source[this.index] !== '[') return;
    const end = this.source.indexOf(']', this.index);
    if (end < 0) fail();
    this.index = end + 1;
  }

  sequence(stop: Stop): Item[] {
    this.nest();
    this.bars.push(new Map());
    const out: Item[] = [];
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
      if (char === '$' && stop === '$') {
        this.index++;
        break;
      }
      if (char === '&') {
        if (stop !== 'cell') fail();
        break;
      }
      if (char === '\\') {
        const name = this.nameAt(this.index + 1);
        if (stop === ')' && name === ')') {
          this.index += 2;
          break;
        }
        if (stop === 'cell' && name === '\\' || (stop === 'cell' || stop === 'end') && name === 'end') break;
        if (name === 'end' || name === 'right' && stop !== 'right') fail();
        if (name === 'right') {
          this.index += 1 + name.length;
          break;
        }
        if (name === '\\') {
          this.index += 2;
          this.breakOption();
          out.push({ role: 'ord', text: '', break: true });
          continue;
        }
      }
      this.item(out);
    }
    this.bars.pop();
    this.depth--;
    return out;
  }

  // \\[4pt] drops its spacing argument.
  private breakOption() {
    if (this.source[this.index] === '*') this.index++;
    if (this.source[this.index] !== '[') return;
    const end = this.source.indexOf(']', this.index);
    if (end < 0) fail();
    this.index = end + 1;
  }

  private item(out: Item[]) {
    const source = this.source;
    const char = source[this.index]!;
    if (/\s/u.test(char)) {
      this.index++;
      add(out, whitespace());
    } else if (char === '~') {
      this.index++;
      add(out, explicit(1));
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
      add(out, literal(text));
    }
  }

  // A script on a group, or on a font command's argument, applies to the whole group, also across source whitespace.
  private grouped(out: Item[], group: Item[]) {
    const next = this.peek();
    if (next === '^' || next === '_') {
      const solid = group.filter(item => item.role !== 'space');
      if (solid.length === 1 && solid[0]!.node) {
        out.push(solid[0]!);
        return;
      }
      const text = renderInline(group);
      if (text) add(out, { role: 'ord', text: graphemes(text) > 1 ? '(' + text + ')' : text });
    } else for (const item of group) add(out, item);
  }

  // A command's required argument must convert to something: \frac{1}{\quad}
  // and \sqrt{} have no faithful form. Commands with empty-argument exceptions opt out.
  private argument(required = true): Item[] {
    this.skipSpace();
    const char = this.source[this.index];
    if (char === undefined || '}&^_'.includes(char)) fail();
    let out: Item[] = [];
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
        add(out, literal(text));
      }
      this.depth--;
    }
    if (required && !hasContent(out)) fail();
    return out;
  }

  // Text arguments are literal: whitespace collapses but stays, a few escapes give their
  // characters, $…$ and \(…\) switch back to maths, and any other command is unconvertible.
  private textArgument(required = true): Item[] {
    this.skipSpace();
    const first = this.source[this.index];
    if (first === undefined || '}&^_\\$'.includes(first)) fail();
    if (first !== '{') {
      const text = String.fromCodePoint(this.source.codePointAt(this.index)!);
      this.index += text.length;
      return [{ role: 'ord', text, textual: true }];
    }
    this.index++;
    this.nest();
    const items: Item[] = [];
    let word = '';
    let level = 0;
    const flush = () => {
      if (word) items.push({ role: 'ord', text: word, textual: true });
      word = '';
    };
    for (;;) {
      const char = this.source[this.index];
      if (char === undefined) fail();
      if (char === '}' && !level) {
        this.index++;
        break;
      }
      if (char === '{' || char === '}') {
        level += char === '{' ? 1 : -1;
        if (level > 50) fail();
        this.index++;
      } else if (/\s/u.test(char!) || char === '~') {
        flush();
        items.push(char === '~' ? explicit(1) : whitespace());
        this.index++;
      } else if (char === '$') {
        flush();
        this.index++;
        this.inner(items, '$');
      } else if (char === '\\') {
        const name = this.nameAt(this.index + 1);
        this.index += 1 + name.length;
        if (/^[$%&_#{}]$/.test(name)) word += name;
        else if (name === 'textbackslash') word += '\\';
        else if (/^\s$/u.test(name)) {
          flush();
          items.push(explicit(1));
        } else if (name === '(') {
          flush();
          this.inner(items, ')');
        } else fail();
      } else {
        const text = String.fromCodePoint(this.source.codePointAt(this.index)!);
        this.index += text.length;
        word += text;
      }
    }
    flush();
    this.depth--;
    // Only \text{} may be empty; elsewhere an empty operand has no faithful form.
    if (required && !hasContent(items)) fail();
    return items;
  }

  // Maths inside text converts inline and joins the text as one literal piece. An empty formula prints nothing.
  private inner(items: Item[], stop: '$' | ')') {
    const text = renderInline(this.sequence(stop));
    if (text) items.push({ role: 'ord', text, textual: true });
  }

  private attach(out: Item[], mark: '^' | '_', script: string) {
    while (out.at(-1)?.role === 'space') out.pop();
    const base = out.at(-1);
    if (!base || base.break || base.tag !== undefined) {
      add(out, { role: 'ord', text: '', scripts: [{ mark, text: script }] });
      return;
    }
    // A second superscript or subscript on the same base has no faithful form.
    if (base.scripts?.some(existing => existing.mark === mark)) fail();
    // A radical or fraction base is wrapped, so the script can't be read as part of it.
    const next: Item = isFlat(base) || base.wrap ? { role: 'ord', text: '(' + base.text + ')' } : base;
    // Whitespace after a prefix symbol's script stays, so the result isn't tight.
    out[out.length - 1] = { ...next, tight: false, scripts: [...next.scripts ?? [], { mark, text: script }] };
  }

  private script(out: Item[], mark: '^' | '_') {
    const text = renderInline(this.argument());
    if (!text) fail();
    this.attach(out, mark, scriptText(text, mark));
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
    const glyph = delimiterCommands.get(name) ?? fail();
    this.index += 1 + name.length;
    return glyph;
  }

  private control(out: Item[]) {
    const name = this.nameAt(this.index);
    this.index += name.length;
    const terminated = /^[A-Za-z]+$/.test(name) && !functions.has(name) && !spacing.has(name) && this.terminator();
    const symbol = symbols.get(name);
    if (symbol !== undefined) {
      const operator = symbol.role === 'bin' || symbol.role === 'rel';
      add(out, { ...symbol, ...tight.has(name) ? { tight: true } : {}, ...prefixes.has(name) ? { prefix: true } : {},
        ...terminated && operator ? { terminatorSpace: true } : {} });
      return;
    }
    const gap = spacing.get(name) ?? (/^\s$/u.test(name) ? 1 : undefined);
    if (gap !== undefined) {
      add(out, explicit(gap));
      return;
    }
    if (functions.has(name)) {
      add(out, { role: 'fn', text: name });
      return;
    }
    if (quiet.has(name)) return;
    const size = sizes.get(name);
    if (size !== undefined) {
      const glyph = this.delimiter();
      if (!glyph) return;
      let role = size;
      if (role === 'auto') {
        if (opening.has(glyph)) role = 'open';
        else if (closing.has(glyph)) role = 'close';
        else {
          // \big X opens when no matching bar is pending.
          const bars = this.bars.at(-1)!;
          const pending = bars.get(glyph) ?? 0;
          role = pending ? 'close' : 'open';
          bars.set(glyph, pending ? pending - 1 : 1);
        }
      }
      add(out, { role, text: glyph });
      return;
    }
    if (fonts.has(name)) {
      if (name === 'smash') this.optional();
      this.grouped(out, this.argument());
      return;
    }
    if (textCommands.has(name)) {
      this.grouped(out, this.textArgument(name !== 'text'));
      return;
    }
    const accent = accents.get(name);
    if (accent !== undefined) {
      const text = renderInline(this.argument());
      // A longer argument prints hat(abc) rather than making the source raw.
      add(out, { role: 'ord', text: graphemes(text) === 1 ? text + accent[0] : accent[1] + '(' + text + ')' });
      return;
    }
    const arrow = arrows.get(name);
    if (arrow !== undefined) {
      let below = '';
      this.skipSpace();
      if (this.source[this.index] === '[') {
        this.index++;
        below = renderInline(this.sequence(']'));
      }
      // The upper label may be empty only when there is a lower one.
      const above = renderInline(this.argument(!below));
      const scripts: Script[] = [];
      if (above) scripts.push({ mark: '^', text: scriptText(above, '^') });
      if (below) scripts.push({ mark: '_', text: scriptText(below, '_') });
      add(out, { role: 'rel', text: arrow, scripts });
      return;
    }
    switch (name) {
      case 'left': {
        const open = this.delimiter();
        const inner = this.sequence('right');
        const close = this.delimiter();
        const solid = inner.filter(item => item.role !== 'space' || item.gap !== undefined);
        if (solid.length === 1 && solid[0]!.node?.kind === 'env') {
          add(out, { role: 'ord', text: '', node: { kind: 'delim', open, close, inner: solid[0]! } });
        } else if (solid.some(item => item.node)) {
          // One pair of delimiters must enclose the whole expression. Drawing
          // a box here would leave some of its rows outside that pair.
          add(out, { role: 'ord', text: '', node: { kind: 'inlineDelim', open, close, content: inner } });
        } else {
          add(out, { role: 'open', text: open });
          for (const item of inner) out.push(item);
          add(out, { role: 'close', text: close });
        }
        return;
      }
      case 'operatorname': {
        if (this.source[this.index] === '*') this.index++;
        add(out, { role: 'fn', text: renderInline(this.argument()) });
        return;
      }
      case 'mathbb':
        add(out, { role: 'ord', text: [...renderInline(this.argument())].map(char => doubleStruck.get(char) ?? char).join('') });
        return;
      case 'bar': case 'overline': case 'widebar':
        add(out, { role: 'ord', text: Array.from(segments(renderInline(this.argument())), ({ segment }) => segment + '̅').join('') });
        return;
      case 'underline':
        add(out, { role: 'ord', text: Array.from(segments(renderInline(this.argument())), ({ segment }) => segment + '̲').join('') });
        return;
      case 'frac': case 'dfrac': case 'tfrac': case 'cfrac': {
        const numerator = this.argument();
        const denominator = this.argument();
        const differential = differentialSide(numerator) && differentialSide(denominator);
        add(out, { role: 'ord', text: operand(numerator, false, differential) + '/' + operand(denominator, true, differential), frac: true });
        return;
      }
      case 'sqrt': {
        let index = '';
        this.skipSpace();
        if (this.source[this.index] === '[') {
          this.index++;
          index = scripted(renderInline(this.sequence(']')).replace(/\s/gu, ''), superscripts) ?? fail();
        }
        add(out, { role: 'ord', text: index + '√' + operand(this.argument(), true, false), wrap: true });
        return;
      }
      case 'binom': {
        const n = renderInline(this.argument());
        add(out, { role: 'ord', text: 'C(' + n + ', ' + renderInline(this.argument()) + ')' });
        return;
      }
      case 'begin':
        this.environment(out);
        return;
      case 'not': {
        this.skipSpace();
        const char = this.source[this.index];
        if (char === undefined || '{}&^_~'.includes(char) || /\s/u.test(char)) fail();
        const next: Item[] = [];
        if (char === '\\') {
          const command = this.nameAt(this.index + 1);
          if (command === '\\' || command === 'end' || command === 'right') fail();
          this.index++;
          this.control(next);
        } else {
          const text = String.fromCodePoint(this.source.codePointAt(this.index)!);
          this.index += text.length;
          next.push(literal(text));
        }
        const relation = next.length === 1 && next[0]!.role === 'rel' && !next[0]!.scripts ? next[0]! : fail();
        add(out, { ...relation, text: negations.get(relation.text) ?? relation.text + '̸' });
        return;
      }
      case 'pmod': case 'pod': case 'mod': {
        const n = renderInline(this.argument());
        add(out, whitespace());
        add(out, { role: 'ord', text: name === 'pmod' ? '(mod ' + n + ')' : name === 'pod' ? '(' + n + ')' : 'mod ' + n });
        return;
      }
      case 'bmod':
        add(out, whitespace());
        add(out, { role: 'fn', text: 'mod' });
        add(out, whitespace());
        return;
      case 'tag': {
        const star = this.source[this.index] === '*';
        if (star) this.index++;
        const text = renderInline(this.textArgument());
        if (!text) fail();
        add(out, { role: 'ord', text: '', tag: star ? text : '(' + text + ')' });
        return;
      }
      case 'label': case 'color':
        this.raw();
        return;
      case 'textcolor':
        this.raw();
        this.grouped(out, this.argument());
        return;
      case 'colorbox':
        this.raw();
        this.grouped(out, this.textArgument());
        return;
      case 'fcolorbox':
        this.raw();
        this.raw();
        this.grouped(out, this.textArgument());
        return;
      case 'phantom': case 'hphantom':
        add(out, explicit(displayWidth(renderInline(this.argument(name === 'hphantom')))));
        return;
      case 'vphantom':
        this.argument();
        return;
      case 'hspace':
        if (this.source[this.index] === '*') this.index++;
        this.raw();
        add(out, explicit(1));
        return;
      case 'boxed': {
        const content = this.argument();
        add(out, { role: 'ord', text: '', node: { kind: 'boxed', content, compound: compoundOperand(content) } });
        return;
      }
      case 'overbrace': case 'underbrace': {
        const over = name === 'overbrace';
        const content = this.argument();
        let label: Item[] | undefined;
        if (this.peek() === (over ? '^' : '_')) {
          this.skipSpace();
          this.index++;
          label = this.argument();
        }
        add(out, { role: 'ord', text: '', node: { kind: 'brace', over, content, label, compound: compoundOperand(content) } });
        return;
      }
      case 'overset': case 'stackrel': case 'underset': {
        const mark = name === 'underset' ? '_' : '^';
        const script = renderInline(this.argument());
        const base = this.argument();
        const solid = base.filter(item => item.role !== 'space');
        if (solid.length === 1) out.push(solid[0]!);
        else {
          const text = renderInline(base);
          out.push({ role: 'ord', text: graphemes(text) > 1 ? '(' + text + ')' : text });
        }
        this.attach(out, mark, scriptText(script, mark));
        return;
      }
      case 'substack':
        add(out, { role: 'ord', text: splitLines(this.argument()).map(line => renderSegment(line)).filter(Boolean).join(', ') });
        return;
      default:
        fail();
    }
  }

  private environmentName() {
    environmentName.lastIndex = this.index;
    const name = environmentName.exec(this.source)?.[1] ?? fail();
    this.index = environmentName.lastIndex;
    return name;
  }

  // Consumes \end{env} for the environment being parsed.
  private closeEnvironment(env: string) {
    if (this.nameAt(this.index + 1) !== 'end') fail();
    this.index += 4;
    if (this.environmentName() !== env) fail();
  }

  private arraySpec(): Spec {
    this.skipSpace();
    if (this.source[this.index] !== '{') fail();
    this.index++;
    const align: string[] = [];
    // bars[k] is a bar before column k; the last entry is the right edge. A run of bars counts as one.
    const bars = [false];
    for (;;) {
      const char = this.source[this.index++];
      if (char === undefined) fail();
      if (char === '}') break;
      if (/\s/u.test(char!)) continue;
      if (char === '|') bars[align.length] = true;
      else if (char === 'l' || char === 'c' || char === 'r' || char === 'p') {
        if (char === 'p') this.raw();
        align.push(char === 'p' ? 'l' : char);
        bars.push(false);
      } else fail();
    }
    if (!align.length) fail();
    return { align, bars };
  }

  // An environment counts once against the nesting limit, through its cell sequences.
  private environment(out: Item[]) {
    const env = this.environmentName();
    if (env === 'equation' || env === 'equation*') {
      // Transparent: the content lays out as if the wrapper weren't there, with at most one tag.
      if (this.cells) fail();
      const body = this.sequence('end');
      this.closeEnvironment(env);
      if (body.filter(item => item.tag !== undefined).length > 1) fail();
      for (const item of body) out.push(item);
      return;
    }
    if (!brackets.has(env) || this.cells && !cellEnvironments.has(env)) fail();
    const spec = env === 'array' ? this.arraySpec() : undefined;
    const rows: GridRow[] = [];
    this.cells++;
    for (let done = false; !done;) {
      // \hline is a row-boundary instruction; \cline{…} is dropped.
      for (;;) {
        this.skipSpace();
        if (this.source[this.index] !== '\\') break;
        const name = this.nameAt(this.index + 1);
        if (name !== 'hline' && name !== 'cline') break;
        this.index += 1 + name.length;
        if (name === 'cline') this.raw();
        else if (!rows.length || !('rule' in rows.at(-1)!)) rows.push({ rule: true });
      }
      const cells: Item[][] = [];
      for (;;) {
        cells.push(this.sequence('cell'));
        if (this.source[this.index] === '&') {
          this.index++;
          continue;
        }
        if (this.nameAt(this.index + 1) === '\\') {
          this.index += 2;
          this.breakOption();
        } else {
          this.closeEnvironment(env);
          done = true;
        }
        break;
      }
      rows.push(this.gridRow(env, cells, spec));
    }
    this.cells--;
    // A trailing \\ leaves an empty last row, which is dropped.
    let last = rows.length - 1;
    while (last >= 0 && 'rule' in rows[last]!) last--;
    const final = rows[last];
    if (final && !('rule' in final) && contentRows(rows).length > 1 && final.cells.length === 1 &&
      !hasContent(final.cells[0]!) && final.tag === undefined) rows.splice(last, 1);
    add(out, { role: 'ord', text: '', node: { kind: 'env', env, rows, spec } });
  }

  private gridRow(env: string, cells: Item[][], spec?: Spec): GridRow {
    if (gathered.has(env) && cells.length > 1 || spec && cells.length > spec.align.length) fail();
    let tag: string | undefined;
    const clean = cells.map(cell => cell.filter(item => {
      if (item.tag === undefined) return true;
      // A tag belongs to its row in align and gather; two on a row, or one anywhere else, have no faithful form.
      if (!tagged.has(env) || tag !== undefined) fail();
      tag = item.tag;
      return false;
    }));
    return tag === undefined ? { cells: clean } : { cells: clean, tag };
  }
}

const textRow = (text: string): BoxRow | undefined => text ? { width: displayWidth(text), draw: () => text } : undefined;
const line = (text: string): Box => ({ width: displayWidth(text), baseline: 0, rows: [textRow(text.trimEnd())] });
const blank = (): Box => ({ width: 1, baseline: 0, rows: [undefined] });
const widestRow = (rows: Box['rows']) => rows.reduce((width, row) => Math.max(width, row?.width ?? 0), 0);
const padRow = (row: BoxRow | undefined, width: number) => (row?.draw() ?? '') + ' '.repeat(width - (row?.width ?? 0));
const taggedRow = (row: BoxRow | undefined, tag: string, column: number): BoxRow => ({
  width: column + 2 + displayWidth(tag), draw: () => padRow(row, column) + '  ' + tag,
});

// Aligns boxes on their baselines and joins them. A row is padded to a box's width only when
// something follows it on that row, so every row's width is its visible width.
function hcat(parts: Box[]): Box {
  let above = 0;
  let below = 0;
  let width = 0;
  const offsets: number[] = [];
  for (const part of parts) {
    above = Math.max(above, part.baseline);
    below = Math.max(below, part.rows.length - 1 - part.baseline);
    offsets.push(width);
    width += part.width;
  }
  const rows: Box['rows'] = [];
  for (let row = 0; row <= above + below; row++) {
    const cells = parts.map(part => part.rows[row - above + part.baseline]);
    let last = cells.length - 1;
    while (last >= 0 && cells[last] === undefined) last--;
    rows.push(last < 0 ? undefined : {
      width: offsets[last]! + cells[last]!.width,
      draw: () => {
        let text = '';
        for (let index = 0; index < last; index++) text += padRow(cells[index], parts[index]!.width);
        return text + cells[last]!.draw();
      },
    });
  }
  return { width, baseline: above, rows };
}

function envBaseline(rows: GridRow[]) {
  const content: number[] = [];
  rows.forEach((row, index) => { if (!('rule' in row)) content.push(index); });
  // Rule rows never count; an even height takes the upper middle.
  return content[Math.floor((content.length - 1) / 2)] ?? 0;
}

type WrapperNode = Extract<Node, { kind: 'boxed' | 'brace' }>;
const single = (node: WrapperNode) => !node.content.some(item => item.node || node.kind === 'boxed' && item.break);

function measure(node: Node): { height: number; baseline: number } {
  if (node.kind === 'env') return { height: node.rows.length, baseline: envBaseline(node.rows) };
  if (node.kind === 'delim') return measure(node.inner.node!);
  if (node.kind === 'inlineDelim' || !single(node)) return { height: 1, baseline: 0 };
  if (node.kind === 'boxed') return { height: 3, baseline: 1 };
  const height = node.label ? 3 : 2;
  return { height, baseline: node.over ? height - 1 : 0 };
}

function tall(glyph: string, box: Box): Box {
  const forms = tallGlyphs.get(glyph);
  if (!forms) throw new InlineOnly();
  const height = box.rows.length;
  const centre = Math.floor((height - 1) / 2);
  const rows = height === 1 ? [forms[0]!] : Array.from({ length: height }, (_, row) => row === 0 ? forms[1]! :
    row === height - 1 ? forms[3]! : forms[4] && row === centre ? forms[4] : forms[2]!);
  return { width: 1, baseline: box.baseline, rows: rows.map(textRow) };
}

function bracketed(box: Box, open: string, close: string): Box {
  const parts: Box[] = [];
  if (open) parts.push(tall(open, box), blank());
  parts.push(box);
  if (close) parts.push(blank(), tall(close, box));
  return parts.length === 1 ? box : hcat(parts);
}

function leading(cell: Item[]) {
  let gap = 0;
  for (const item of cell) {
    if (item.role !== 'space') break;
    gap += item.gap ?? 0;
  }
  return hasContent(cell) ? ' '.repeat(gap) : '';
}

function envBox(node: EnvNode, redact: Redact): Box {
  const { env, rows, spec } = node;
  // Cells are redacted before columns are measured. Explicit spacing at the start of a cell
  // stays, so a continuation such as &\quad+2ab keeps its indent.
  const texts = rows.map(row => 'rule' in row ? undefined : row.cells.map(cell => {
    const text = redact(leading(cell) + renderInline(cell));
    const trimmed = text.trimEnd();
    const width = displayWidth(text);
    return { text, width, visibleWidth: trimmed === text ? width : displayWidth(trimmed), visible: !!trimmed };
  }));
  let columns = spec?.align.length ?? 0;
  for (const cells of texts) if (cells && cells.length > columns) columns = cells.length;
  const widths = Array<number>(columns).fill(0);
  const occupied = Array<boolean>(columns).fill(false);
  for (const cells of texts) cells?.forEach((cell, column) => {
    widths[column] = Math.max(widths[column]!, cell.width);
    occupied[column] ||= !!cell.text;
  });
  let align: string[];
  let seps: string[];
  let left = '';
  let right = '';
  if (aligned.has(env)) {
    // Pairs: a right-aligned column, a fixed one-space join (none when the right column is empty), a left-aligned column.
    align = widths.map((_, column) => column % 2 ? 'l' : 'r');
    seps = widths.slice(1).map((_, column) => column % 2 ? '    ' : occupied[column] ? ' ' : '');
  } else if (gathered.has(env)) {
    align = ['c'];
    seps = [];
  } else if (spec) {
    align = spec.align;
    seps = align.slice(1).map((_, column) => spec.bars[column + 1] ? ' │ ' : '  ');
    if (spec.bars[0]) left = '│ ';
    if (spec.bars[columns]) right = ' │';
  } else {
    align = widths.map(() => 'l');
    seps = widths.slice(1).map(() => '  ');
  }
  // A row can end before the last column. Only separators with a visible bar
  // can extend it past the last visible cell, unless it has a right edge bar.
  let width = displayWidth(left);
  let edge = displayWidth(left.trimEnd());
  let edgeColumn = -1;
  const offsets = widths.map((column, index) => {
    const offset = width;
    width += column;
    const sep = seps[index] ?? '';
    if (sep.trimEnd()) {
      edge = width + displayWidth(sep.trimEnd());
      edgeColumn = index;
    }
    width += displayWidth(sep);
    return offset;
  });
  width += displayWidth(right);
  if (right) {
    edge = width;
    edgeColumn = columns - 1;
  }
  const beforeCell = (column: number, cellWidth: number) => {
    const free = widths[column]! - cellWidth;
    return align[column] === 'r' ? free : align[column] === 'c' ? Math.floor(free / 2) : 0;
  };
  const built = texts.map((cells): BoxRow | undefined => {
    if (!cells) {
      if (!width) return undefined;
      return { width, draw: () => {
        // A rule row: ─ across the body, ┼ where a separator crosses, ├ and ┤ at edge bars.
        let rule = left ? '├─' : '';
        widths.forEach((columnWidth, column) => {
          rule += '─'.repeat(columnWidth) + (seps[column] ?? '').replaceAll(' ', '─').replace('│', '┼');
        });
        return rule + (right ? '─┤' : '');
      } };
    }
    let last = cells.length - 1;
    while (last >= 0 && !cells[last]!.visible) last--;
    if (last < 0 && !edge) return undefined;
    const cell = cells[last];
    const end = cell ? offsets[last]! + beforeCell(last, cell.width) + cell.visibleWidth : 0;
    return { width: Math.max(edge, end), draw: () => {
      let text = left;
      const through = Math.max(last, edgeColumn);
      for (let column = 0; column <= through; column++) {
        const cell = cells[column];
        const before = beforeCell(column, cell?.width ?? 0);
        const after = widths[column]! - (cell?.width ?? 0) - before;
        text += ' '.repeat(before) + (cell?.text ?? '');
        if (right || column < through || column === edgeColumn) text += ' '.repeat(after) + (seps[column] ?? '');
      }
      return (text + right).trimEnd();
    } };
  });
  // Tags print two spaces after the widest row of their box.
  const tags = rows.map(row => 'rule' in row ? undefined : row.tag);
  if (tags.some(tag => tag !== undefined)) {
    const widest = widestRow(built);
    built.forEach((row, index) => {
      const tag = tags[index];
      if (tag !== undefined) built[index] = taggedRow(row, tag, widest);
    });
    width = Math.max(width, widestRow(built));
  }
  const box = { width, baseline: envBaseline(rows), rows: built };
  const [open, close] = brackets.get(env)!;
  return bracketed(box, open, close);
}

// Scripts attach at the box's right edge: the superscript on the top row, the subscript on the bottom row.
function attachScripts(box: Box, scripts: Script[]): Box {
  if (!scripts.length) return box;
  if (box.rows.length === 1) return hcat([box, line(scripts.map(script => script.text).join(''))]);
  const rows: Box['rows'] = Array(box.rows.length).fill(undefined);
  for (const script of scripts) rows[script.mark === '^' ? 0 : rows.length - 1] = textRow(script.text);
  return hcat([box, { width: widestRow(rows), baseline: box.baseline, rows }]);
}

function braceRow(width: number, over: boolean) {
  const centre = Math.floor((width - 1) / 2);
  let row = '';
  for (let index = 0; index < width; index++) {
    row += index === centre ? over ? '┴' : '┬' : index === 0 ? over ? '╭' : '╰' : index === width - 1 ? over ? '╮' : '╯' : '─';
  }
  return row;
}

function nodeBox(node: Node, redact: Redact): Box {
  if (node.kind === 'env') return envBox(node, redact);
  if (node.kind === 'inlineDelim') throw new InlineOnly();
  if (node.kind === 'delim') {
    const env = node.inner.node as EnvNode;
    // \langle and other delimiters without a tall form make the line use its inline form.
    if (node.open && !tallGlyphs.has(node.open) || node.close && !tallGlyphs.has(node.close)) throw new InlineOnly();
    return bracketed(attachScripts(envBox(env, redact), node.inner.scripts ?? []), node.open, node.close);
  }
  const content = redact(renderInline(node.content, true));
  const width = displayWidth(content);
  if (node.kind === 'boxed') {
    const full = width + 4;
    return { width: full, baseline: 1, rows: [
      { width: full, draw: () => '┌' + '─'.repeat(width + 2) + '┐' },
      { width: full, draw: () => '│ ' + content + ' │' },
      { width: full, draw: () => '└' + '─'.repeat(width + 2) + '┘' },
    ] };
  }
  const label = node.label ? redact(renderInline(node.label)) : undefined;
  // The brace row is as wide as the wider of the content and the label, and both are centred in it.
  const full = Math.max(width, label === undefined ? 0 : displayWidth(label), 1);
  const centred = (text: string): BoxRow | undefined => {
    const row = textRow(text.trimEnd());
    const left = Math.floor((full - displayWidth(text)) / 2);
    return row && { width: left + row.width, draw: () => ' '.repeat(left) + row.draw() };
  };
  const rows = [centred(content), { width: full, draw: () => braceRow(full, node.over) }];
  if (label !== undefined) rows.push(centred(label));
  if (node.over) rows.reverse();
  return { width: full, baseline: node.over ? rows.length - 1 : 0, rows };
}

function inlineLine(items: Item[], tag?: string) {
  return [renderSegment(items), tag].filter(Boolean).join('  ');
}

// Lays out one display line holding boxes, or uses its inline form when it is too wide or too tall.
function boxLine(items: Item[], tag: string | undefined, tail: string, layout?: Layout): MathLine[] {
  const redact = layout?.redact ?? identity;
  const limit = layout?.width ?? Infinity;
  const fallback = () => [{ text: inlineLine(items, tag) + tail, wrap: true }];
  // Height preflight, before any row is built.
  let above = 0;
  let below = 0;
  for (const item of items) {
    if (!item.node) continue;
    const { height, baseline } = measure(item.node);
    above = Math.max(above, baseline);
    below = Math.max(below, height - 1 - baseline);
  }
  if (above + below + 1 > 50) return fallback();
  let box: Box;
  try {
    const { atoms, gaps } = resolve(items, true);
    const parts: Box[] = [];
    let run = '';
    atoms.forEach((item, index) => {
      run += gaps[index];
      if (!item.node) {
        run += fullText(item);
        return;
      }
      if (run) parts.push(line(redact(run)));
      run = '';
      // A wrapper whose content won't fit on one row uses its inline form,
      // including the scope and placement of any attached script.
      const node = item.node;
      parts.push((node.kind === 'boxed' || node.kind === 'brace') && !single(node) ? line(redact(fullText(item))) :
        attachScripts(nodeBox(node, redact), item.scripts ?? []));
    });
    if (run) parts.push(line(redact(run)));
    box = hcat(parts);
  } catch (error) {
    if (error instanceof InlineOnly) return fallback();
    throw error;
  }
  const rows = box.rows;
  if (tag !== undefined) rows[box.baseline] = taggedRow(rows[box.baseline], tag, widestRow(rows));
  const last = rows.length - 1;
  const tailWidth = displayWidth(tail);
  // Check each row after composing its visible width. Nominal widths only
  // count when a bracket, tag, script or sibling needs the padding.
  if (rows.some((row, index) => (row?.width ?? 0) + (index === last ? tailWidth : 0) > limit)) return fallback();
  const lines: MathLine[] = [];
  // A secret that spans cells is only visible in the assembled row, and its redaction can widen it.
  for (const [index, row] of rows.entries()) {
    const text = redact((row?.draw() ?? '') + (index === last ? tail : ''));
    if (displayWidth(text) > limit) return fallback();
    lines.push({ text, wrap: false });
  }
  return lines;
}

// Converts TeX to plain text lines, or returns undefined when any part of it
// can't be converted. Box rows must not wrap. With a layout, the tail is
// appended to the last line, and a box line wider than layout.width (or taller
// than 50 rows) uses the one-line inline form instead.
export function texToLines(source: string, display: boolean, layout?: Layout): MathLine[] | undefined {
  try {
    const tail = layout?.tail ?? '';
    const lines = splitLines(new Parser(source).sequence('eof')).map(items => {
      const tags = items.filter(item => item.tag !== undefined);
      if (tags.length > 1) fail();
      return { items: items.filter(item => item.tag === undefined), tag: tags[0]?.tag };
    }).filter(line => hasContent(line.items) || line.tag !== undefined);
    if (!display) return [{ text: lines.map(line => inlineLine(line.items, line.tag)).filter(Boolean).join('; ') + tail, wrap: true }];
    const out: MathLine[] = [];
    lines.forEach((line, index) => {
      const end = index === lines.length - 1 ? tail : '';
      if (line.items.some(item => item.node)) out.push(...boxLine(line.items, line.tag, end, layout));
      else {
        const text = inlineLine(line.items, line.tag);
        if (text) out.push({ text: text + end, wrap: true });
      }
    });
    return out;
  } catch {
    return undefined;
  }
}
