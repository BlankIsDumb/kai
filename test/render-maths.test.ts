import { readFileSync } from 'node:fs';
import { createColors } from 'picocolors';
import { basicTestStyle } from './render-style.js';
import { expect, test, vi } from 'vitest';
import { renderMarkdown } from '../src/render/markdown.js';
import { StreamRenderer } from '../src/render/stream.js';
import { texToLines } from '../src/render/tex.js';
import { displayWidth, plainStyle } from '../src/render/width.js';

// Render 1.2a: maths boxes, symbols, spacing refinements, bare environments and dollar detection.
const hint = '--reasoning';
const options = { width: 64, style: plainStyle, reasoning: false, hint };
const colors = createColors(true);
const styled = basicTestStyle();
const render = (text: string, width = 64) => renderMarkdown(text, { ...options, width });
const inline = (source: string) => texToLines(source, false)?.[0]?.text;
const display = (source: string, width?: number) =>
  texToLines(source, true, width === undefined ? undefined : { width })?.map(line => line.text);
const fixture = (name: string) => readFileSync(new URL('../docs/fixtures/render-' + name + '.md', import.meta.url), 'utf8');
const names = ['gemini-4-argon-latex', 'luna-maths', 'haiku-maths', 'deepseek-maths', 'flash-lite-maths'] as const;

function streamed(text: string, width: number, next: (offset: number) => number) {
  const stream = new StreamRenderer({ ...options, width: () => width });
  const rows: string[] = [];
  for (let start = 0; start < text.length;) {
    const end = next(start);
    rows.push(...stream.push(text.slice(start, end)));
    start = end;
  }
  return rows.concat(stream.end());
}

const contains = (rows: string[], slice: string[]) =>
  rows.some((_, index) => slice.every((row, offset) => rows[index + offset]?.normalize('NFC') === row.normalize('NFC')));

// Every display block in the five maths fixtures at width 100, except the quoted ones (1.2b) and
// Flash-Lite's nested gathered, which stays raw on purpose (tested below).
const blocks: [typeof names[number], string[]][] = [
  ['gemini-4-argon-latex', ['  ŷ = arg max_(y ∈ Y) ∏ᵢ₌₁ᵐ P(xᵢ | y) P(y)']],
  ['gemini-4-argon-latex', ['  ∇ · E = ρ/ε₀', '  ∇ · B = 0', '  ∇ × E = -∂B/∂t']],
  ['gemini-4-argon-latex', ['  ReLU(x) = ⎧ x  if x > 0', '            ⎩ 0  if x ≤ 0']],
  ['luna-maths', ['  f(x) = ⎧ x²,  x ≥ 0,', '         ⎩ -x,  x<0.']],
  ['luna-maths', ['         ⎧ 0,           n=0,', '  g(n) = ⎨ 1,           n=1,', '         ⎪ n!,          2 ≤ n ≤ 5,', '         ⎩ 2ⁿ (mod 7),  n>5.']],
  ['luna-maths', ['  (a+b)² = (a+b)(a+b)     expand the product', '         = a²+ab+ba+b²    distribute', '         = a²+2ab+b²      if ab=ba.']],
  ['luna-maths', ['  x+y = 7     2x-y = 2', '   3x = 9        x = 3', '    y = 4    (x,y) = (3,4)']],
  ['luna-maths', ['  sin² θ+cos² θ=1,', '  1+tan² θ=sec² θ.']],
  ['luna-maths', ['  (a+b+c)² = a²+b²+c²', '             +2ab+2ac+2bc.']],
  ['luna-maths', ['  E=mc².  (1)']],
  ['luna-maths', ['  a  b', '  c  d']],
  ['luna-maths', ['  ⎛ 1  0 ⎞', '  ⎝ 0  1 ⎠']],
  ['luna-maths', ['  ⎡ x₁ ⎤', '  ⎢ x₂ ⎥', '  ⎣ x₃ ⎦']],
  ['luna-maths', ['  ⎧ 1  2 ⎫', '  ⎩ 3  4 ⎭']],
  ['luna-maths', ['  │ a  b │ = ad-bc', '  │ c  d │']],
  ['luna-maths', ['  ‖ x₁ ‖', '  ‖ x₂ ‖', '  ‖ x₃ ‖']],
  ['luna-maths', ['smallmatrix:', '  ⎛ 1  2 ⎞', '  ⎝ 3  4 ⎠']],
  ['luna-maths', ['  ───┼─────', '  i  │ 1  2', '  ───┼─────', '  xᵢ │ 3  5', '  ───┼─────']],
  ['luna-maths', ['  ((a+b)/(c+d)),    F(x)|ₓ₌₀ˣ⁼¹,    (a) [b] {c} |d|.']],
  ['luna-maths', ['  {x∈ℝ:|x|<1},    ⟨u,v⟩,    ⌊x/2⌋,  ⌈x/2⌉.']],
  ['luna-maths', ['  C(n, k),    1/(1+x),    1/2,    1/(1+1/(1+x)).']],
  ['luna-maths', ['  x^(1/(1+1/n)),    ³√(a³+b³).']],
  ['luna-maths', ['  sum of terms', '  ╭────┴─────╮', '    x₁+⋯+xₙ   ,    (x-a)(x-b) .', '                   ╰────┬────╯', '                   two factors']],
  ['luna-maths', ['            ┌──────────┐', '  A̅B̅,  x̲y̲,  │ a²+b²=c² │,  x̂, x̅, v⃗, ẋ, ỹ, hat(ABC).', '            └──────────┘']],
  ['luna-maths', ['  Σₖ₌₁ⁿ k,  ∏ⱼ₌₁ᵐ j,  ∫₀¹ x² dx,  ∬_D f(x,y) dA,  ∮_C F · dr.']],
  ['luna-maths', ['  lim_(n→∞) aₙ,    sup_(x ∈ S) f(x),    max_(1 ≤ i ≤ n) xᵢ,    rank(A).']],
  ['luna-maths', ['  dx,    ℝ, F, g, A, α.']],
  ['luna-maths', ['                                    1   1', '  a b c  d    ef,    x₁,x₂,⋯,xₙ  …  ⋮,     ⋱   .', '                                    n         n']],
  ['luna-maths', ["  f'(x)+f''(x)+f⁽³⁾(x),    n!,    a ≡ b (mod m),    x ∉ A."]],
  ['luna-maths', ['  x ↦ x²,    aₙ→_(n→∞)0.']],
  ['luna-maths', ['  If x>0, then √x²=x; otherwise, √x²=|x|.    blue x².']],
  ['luna-maths', ['• Second item:', '    ∏ₖ₌₁ⁿ k=n!.']],
  ['haiku-maths', ['  f(x) = ⎧ x²  x ≥ 0', '         ⎩ -x  x<0']],
  ['haiku-maths', ['         ⎧ 0              n=0', '  g(n) = ⎨ 1              n=1', '         ⎪ g(n-1)+g(n-2)  n ≥ 2', '         ⎩ undefined      n<0']],
  ['haiku-maths', ['           ⎧ 1   x>0', '  sgn(x) = ⎨ 0   x=0', '           ⎩ -1  x<0']],
  ['haiku-maths', ['  (a+b)³ = a³ + 3a²b + 3ab² + b³', '         = Σₖ₌₀³ C(3, k)a³⁻ᵏbᵏ']],
  ['haiku-maths', ['    x = 1      y = 2      z = 3', '  x+y = 3    y+z = 5    x+z = 4']],
  ['haiku-maths', ['    a = b+c', '    d = e f', '  ∇ · E = ρ/ε₀']],
  ['haiku-maths', ['  d/dx (x² sin x) = 2x sin x + x² cos x   (2.1)', '                  = x(2 sin x + x cos x)']],
  ['haiku-maths', ['Plain matrix with no delimiters.', '', '  a  b', '  c  d']],
  ['haiku-maths', ['  ⎛ 1  0  0 ⎞', '  ⎜ 0  1  0 ⎟', '  ⎝ 0  0  1 ⎠']],
  ['haiku-maths', ['  ⎡ 2   -1 ⎤', '  ⎣ -1  2  ⎦']],
  ['haiku-maths', ['  ⎧ x ⎫', '  ⎨ y ⎬', '  ⎩ z ⎭']],
  ['haiku-maths', ['  │ a  b │ = ad-bc', '  │ c  d │']],
  ['haiku-maths', ['  ‖ 1  2 ‖', '  ‖ 3  4 ‖']],
  ['haiku-maths', ['Compact matrix for inline-sized display.', '', '  ⎛ 1  2 ⎞', '  ⎝ 3  4 ⎠']],
  ['haiku-maths', ['  ⎡ 1  2 │ 5 ⎤', '  ⎢ ─────┼── ⎥', '  ⎣ 3  4 │ 6 ⎦']],
  ['haiku-maths', ['  (a/b + c/d)²']],
  ['haiku-maths', ['  ∂f/∂x|ₓ₌₀']],
  ['haiku-maths', ['  ((((x))))']],
  ['haiku-maths', ['  {x ∈ ℝ | x > 0}']],
  ['haiku-maths', ['  ⟨u, v⟩ = ⟨Σᵢ uᵢ eᵢ, v⟩']],
  ['haiku-maths', ['  ⌊x⌋ + ⌈x⌉ = ⌊n/2⌋ + ⌈n/2⌉']],
  ['haiku-maths', ['  C(n, k) = n!/(k!(n-k)!)']],
  ['haiku-maths', ['  1/(1+1/x)  versus inline  1/2']],
  ['haiku-maths', ['  ϕ = 1+1/(1+1/(1+1/(1+⋯)))']],
  ['haiku-maths', ['  e^(1/(1+1/x)) = exp(x/(x+1))']],
  ['haiku-maths', ['  ³√(x²+1) ≈ 1.26']],
  ['haiku-maths', ['  three terms', '  ╭────┴────╮', '     a+b+c        x+⋯+x', '                 ╰──┬──╯', '                 n times']],
  ['haiku-maths', ['          ┌───────┐', '  A̅B̅  o̲k̲  │ E=mc² │', '          └───────┘']],
  ['haiku-maths', ['  x̂  x̅  v⃗  ẋ  ẍ  x̃  hat(abc)  tilde(xyz)']],
  ['haiku-maths', ['  Σᵢ₌₁ⁿ i = ∏ₖ₌₁ⁿ k^(1/n)    ∫₀¹ x dx = 1/2']],
  ['haiku-maths', ['  ∬_D f dA    ∮_C F · dr    lim_(x → 0) (sin x)/x = 1']],
  ['haiku-maths', ['  sup_(x ∈ A) f(x)    max_(1 ≤ i ≤ n) aᵢ']],
  ['haiku-maths', ['  Re(z)  dx  ℝⁿ  L{f}  g  v  α']],
  ['haiku-maths', ['  a b c  d    ef']],
  ['haiku-maths', ['  a₁, a₂, …, aₙ    1+2+⋯+n    ⋮  ⋱']],
  ['haiku-maths', ["  f'(x),  f''(x),  f'''(x),  5! = 120,  (n+1)!/n! = n+1"]],
  ['haiku-maths', ['  a ≡ b (mod n)    x ∉ S    f:x ↦ x²    A →ᶠ B']],
  ['haiku-maths', ['  the inequality x>0 holds when x² > 0 for all x ≠ 0']],
  ['haiku-maths', ['  x + y = z']],
  ['deepseek-maths', ['  |x| = ⎧ x   x ≥ 0', '        ⎩ -x  x<0']],
  ['deepseek-maths', ['         ⎧ 0    t<0', '  u(t) = ⎨ t²   0 ≤ t<1', '         ⎪ 2-t  1 ≤ t<2', '         ⎩ 3    t ≥ 2']],
  ['deepseek-maths', ['  g(n) = ⎧ 1/n!  n even', '         ⎩ 1/n²  n odd']],
  ['deepseek-maths', ['  (a+b)² = a² + 2ab + b²        expand', '         = a² + ab + ab + b²    collect', '         = a² + 2ab + b²        ✓']],
  ['deepseek-maths', ['       Sₙ = Σₖ₌₁ⁿ k', '          = n(n+1)/2', '  ⇒  S₁₀₀ = 5050']],
  ['deepseek-maths', ['  a = b + c', '  d = e + f', '  g = h + i']],
  ['deepseek-maths', ['  cos 2x = cos² x - sin² x', '         = 1 - 2 sin² x']],
  ['deepseek-maths', ['  e^(iπ) + 1 = 0  (Euler)']],
  ['deepseek-maths', ['  1  2', '  3  4']],
  ['deepseek-maths', ['  ⎛ a  b ⎞', '  ⎝ c  d ⎠']],
  ['deepseek-maths', ['  ⎡ 1  0 ⎤', '  ⎣ 0  1 ⎦']],
  ['deepseek-maths', ['  ⎧ x₁ ⎫', '  ⎨ x₂ ⎬', '  ⎩ x₃ ⎭']],
  ['deepseek-maths', ['  det A = │ a  b │ = ad-bc', '          │ c  d │']],
  ['deepseek-maths', ['  ‖v‖ = ‖ v₁ ‖', '        ‖ v₂ ‖']],
  ['deepseek-maths', ['  x │ y │ z', '  ──┼───┼──', '  1 │ 2 │ 3', '  4 │ 5 │ 6']],
  ['deepseek-maths', ['  ((a+b)/c)ⁿ    df/dx|ₓ₌₀']],
  ['deepseek-maths', ['  {p/q∈ℚ}    ⟨u,v⟩    ⌊x⌋    ⌈y⌉']],
  ['deepseek-maths', ['  (x) (x) (x) (x)']],
  ['deepseek-maths', ['  C(n, k)=n!/(k!(n-k)!)    1/2    1/(1+1/(1+1/(1+x)))']],
  ['deepseek-maths', ['  2^(a/b) · 3^(1/2^(1/2)) · ³√(x³+y³) · √√z']],
  ['deepseek-maths', ['    26', '  ╭──┴──╮', '  a+b+⋯+z     x · x⋯x', '             ╰───┬───╯', '             n factors']],
  ['deepseek-maths', ['        ┌───────┐', '  z̅  u̲  │ E=mc² │  â  b̅  v⃗  q̇  f̃  hat(ABC)', '        └───────┘']],
  ['deepseek-maths', ['  Σₙ₌₁^∞ 1/n²  ∏ₖ₌₁ⁿ k  ∫₀¹ x dx  ∬_D f dA  ∮_C F⃗ · dr⃗  lim_(x → 0) (sin x)/x  supₙ aₙ', '  max_(x∈[0,1]) f(x)']],
  ['deepseek-maths', ['  Res(f,z₀)  dx  ℝ  F  g  v  θ']],
  ['deepseek-maths', ['  a b c  d    ef  a₁,…,aₙ  a₁+⋯+aₙ  ⋮  ⋱']],
  ['deepseek-maths', ["  f'(x), f''(x), n!,  a ≡ b (mod p),  5∉{1,2,3},  x ↦ x²,  A →ᶠ B"]],
  ['deepseek-maths', ['  P(A | B)=P(A ∩ B)/P(B)    provided P(B)>0, i.e. B≠∅']],
  ['deepseek-maths', ['  a + b = c']],
  ['flash-lite-maths', ['  f(x) = ⎧ x²   x < 0', '         ⎩ x+1  x ≥ 0']],
  ['flash-lite-maths', ['         ⎧ 1             n = 0', '  P(n) = ⎨ 1             n = 1', '         ⎪ 2             n = 2', '         ⎩ Σᵢ₌₀ⁿ⁻¹ P(i)  n > 2']],
  ['flash-lite-maths', ['  a = b + c        first', '    = d + e + f    second', '    = g            result']],
  ['flash-lite-maths', ['  A = B + C', '    = D + E']],
  ['flash-lite-maths', ['  1  2, ⎛ 1  2 ⎞, ⎡ 1  2 ⎤, ⎧ 1  2 ⎫, │ 1  2 │, ‖ 1  2 ‖', '  3  4  ⎝ 3  4 ⎠  ⎣ 3  4 ⎦  ⎩ 3  4 ⎭  │ 3  4 │  ‖ 3  4 ‖']],
  ['flash-lite-maths', ['  ⎛ 1 │ 2 ⎞', '  ⎜ ──┼── ⎟', '  ⎝ 3 │ 4 ⎠']],
  ['flash-lite-maths', ['  (a/b), ∫ f|ₐᵇ, (((()))), {x}, ⟨ϕ, ψ⟩, ⌊x⌋, ⌈x⌉']],
  ['flash-lite-maths', ['  C(n, k), 1/2, 1/2, 1/(1+1/2), e^(a/b), ³√(x²+1)']],
  ['flash-lite-maths', ['              m times', '             ╭───┴───╮        ┌───────┐', '  x + ⋯ + x, y + ⋯ + y, A̅, B̲, │ E=mc² │, x̂, x̅, v⃗, ẋ, f̃, hat(XYZ)', '  ╰───┬───╯                   └───────┘', '   n times']],
  ['flash-lite-maths', ['  Σᵢ₌₁ⁿ i, ∏ⱼ₌₁ᵐ j, ∫₀^∞ f(x) dx, ∬_D dA, ∮_C F · dr, lim_(x → ∞) f(x), sup_(x ∈ S) f(x), maxᵢ xᵢ']],
  ['flash-lite-maths', ['  a b c  d    ef,  …, …, ⋮, ⋱,  a\', a\'\',  n!,  x ≡ y (mod p),  x ∉ S,  x ↦ y,  A →ᶠ B']],
];

test.each(blocks)('the %s fixture draws exact display rows at width 100: %j', (name, rows) => {
  expect(contains(render(fixture(name), 100), rows)).toBe(true);
});

test('fixture prose keeps the inline maths, prices and code the positive assertions name', () => {
  const rows = (name: typeof names[number]) => render(fixture(name), 100);
  const flash = rows('flash-lite-maths');
  // The escaped dollars are in maths mode after \color, so the script converts.
  expect(flash).toContain('• This is math with $x²$ inside.');
  expect(flash).toContain('Inline: [1 2; 3 4] inside text.');
  const deepseek = rows('deepseek-maths');
  expect(deepseek).toContain('│ Mean     │ x̅=1/n Σᵢ₌₁ⁿ xᵢ       │ $$3.5$$ │');
  expect(deepseek).toContain('The inverse is M⁻¹=[d -b; -c a]/(ad-bc) here.');
  const argon = rows('gemini-4-argon-latex').join(' ');
  for (const text of ['f(x)g(x) or separated only by a comma: α, β, γ, δ, ϵ.', 'C = $4 × N.', 'S = {x ∈ ℝⁿ | ‖x‖₂ ≤ 1, xᵢ ≠ 0}',
    'lim_(n → ∞) (1 + 1/n)ⁿ = e = ∫₀^∞ e⁻ᵗ dt', '$4.00 per 1M input tokens', 'echo $$_TEMP_$$', 'α² + β² = γ² and f: A → B']) {
    expect(argon).toContain(text);
  }
  expect(rows('haiku-maths')).toContain('The rotation is (0 -1; 1 0) in the plane.');
});

test('no display block in the five maths fixtures prints raw at width 100, except the nested gathered', () => {
  const raw: string[] = [];
  for (const name of names) {
    for (const row of renderMarkdown(fixture(name), { ...options, width: 100, style: styled })) {
      // The raw fallback is the display indent and one dim span; rules start at column 0.
      if (/^ +\x1b\[2m/u.test(row)) raw.push(row.replace(/\x1b\[[0-9;]*m/gu, ''));
    }
  }
  // Flash-Lite nests gathered inside an align* cell, which has no faithful layout.
  expect(raw).toEqual([
    '  \\begin{align*}', '  x &= \\begin{gathered} y + z \\\\ + w \\end{gathered} \\\\', '  &= \\alpha \\tag{1.1}', '  \\end{align*}',
  ]);
});

test('focused oracles: back-to-back spans and the radical atom rule', () => {
  expect(render('$$f(x)$$$$g(x)$$')).toEqual(['f(x)g(x)']);
  expect(inline(String.raw`\sqrt{d_k}`)).toBe('√dₖ');
  expect(inline(String.raw`\sqrt{2x}`)).toBe('√(2x)');
});

test('six matrices on one line draw side by side, or use the inline form when too narrow', () => {
  const source = fixture('flash-lite-maths').split('\n').slice(27, 30).join('\n');
  expect(render(source, 100)).toEqual([
    '  1  2, ⎛ 1  2 ⎞, ⎡ 1  2 ⎤, ⎧ 1  2 ⎫, │ 1  2 │, ‖ 1  2 ‖',
    '  3  4  ⎝ 3  4 ⎠  ⎣ 3  4 ⎦  ⎩ 3  4 ⎭  │ 3  4 │  ‖ 3  4 ‖',
  ]);
  expect(render(source, 40)).toEqual([
    '  [1 2; 3 4], (1 2; 3 4), [1 2; 3 4], {1', '  2; 3 4}, |1 2; 3 4|, ‖1 2; 3 4‖',
  ]);
});

test("Luna's sparse diagonal matrix draws at width 100 and makes its block raw when too narrow", () => {
  const sparse = String.raw`\begin{matrix}1& &\\&\ddots&\\&&n\end{matrix}`;
  expect(display(sparse)).toEqual(['1', '   ⋱', '      n']);
  expect(texToLines(sparse, false)).toBeUndefined();
  expect(texToLines(sparse, true, { width: 6 })).toBeUndefined();
  const block = fixture('luna-maths').split('\n').slice(170, 176).join('\n');
  expect(block.startsWith('\\[')).toBe(true);
  expect(render(block, 40)[0]).toBe('  a\\,b\\;c\\quad d\\qquad e\\!f,\\qquad');
});

test.each([
  // Arrows.
  ['hookrightarrow', '↪'], ['hookleftarrow', '↩'], ['updownarrow', '↕'], ['Updownarrow', '⇕'], ['Uparrow', '⇑'],
  ['Downarrow', '⇓'], ['nearrow', '↗'], ['searrow', '↘'], ['swarrow', '↙'], ['nwarrow', '↖'], ['rightleftharpoons', '⇌'],
  ['leftrightharpoons', '⇋'], ['rightharpoonup', '⇀'], ['leftharpoonup', '↼'], ['impliedby', '⟸'], ['longmapsto', '⟼'],
  ['Longleftarrow', '⟸'], ['longleftrightarrow', '⟷'], ['Longleftrightarrow', '⟺'], ['twoheadrightarrow', '↠'],
  ['leadsto', '⇝'], ['rightsquigarrow', '⇝'], ['circlearrowleft', '↺'], ['circlearrowright', '↻'],
  ['curvearrowleft', '↶'], ['curvearrowright', '↷'], ['mapsfrom', '↤'],
  // Sets and logic.
  ['setminus', '∖'], ['smallsetminus', '∖'], ['subsetneq', '⊊'], ['supsetneq', '⊋'], ['nsubseteq', '⊈'],
  ['nsupseteq', '⊉'], ['sqsubseteq', '⊑'], ['sqsupseteq', '⊒'], ['sqcup', '⊔'], ['sqcap', '⊓'], ['bigcup', '⋃'],
  ['bigcap', '⋂'], ['bigsqcup', '⨆'], ['bigwedge', '⋀'], ['bigvee', '⋁'], ['complement', '∁'], ['therefore', '∴'],
  ['because', '∵'], ['dashv', '⊣'], ['Vdash', '⊩'], ['vDash', '⊨'], ['owns', '∋'],
  // Operators.
  ['odot', '⊙'], ['ominus', '⊖'], ['oslash', '⊘'], ['bigoplus', '⨁'], ['bigotimes', '⨂'], ['bigodot', '⨀'],
  ['bullet', '•'], ['centerdot', '·'], ['dagger', '†'], ['dag', '†'], ['ddagger', '‡'], ['ddag', '‡'], ['amalg', '⨿'],
  ['wr', '≀'], ['intercal', '⊺'], ['ltimes', '⋉'], ['rtimes', '⋊'], ['boxplus', '⊞'], ['boxtimes', '⊠'],
  ['circledast', '⊛'], ['iiint', '∭'], ['oiint', '∯'],
  // Relations.
  ['nmid', '∤'], ['nparallel', '∦'], ['lhd', '◁'], ['rhd', '▷'], ['triangleleft', '◁'], ['triangleright', '▷'],
  ['succ', '≻'], ['prec', '≺'], ['succeq', '⪰'], ['preceq', '⪯'], ['succcurlyeq', '≽'], ['preccurlyeq', '≼'],
  ['lesssim', '≲'], ['gtrsim', '≳'], ['leqslant', '⩽'], ['geqslant', '⩾'], ['nleq', '≰'], ['ngeq', '≱'], ['nless', '≮'],
  ['ngtr', '≯'], ['ncong', '≇'], ['nsim', '≁'], ['napprox', '≉'], ['triangleq', '≜'], ['doteq', '≐'], ['asymp', '≍'],
  ['approxeq', '≊'], ['bowtie', '⋈'], ['coloneqq', '≔'], ['eqqcolon', '≕'], ['ggg', '⋙'], ['lll', '⋘'], ['smile', '⌣'],
  ['frown', '⌢'],
  // Symbols.
  ['wp', '℘'], ['mho', '℧'], ['eth', 'ð'], ['square', '□'], ['Box', '□'], ['blacksquare', '■'], ['qed', '∎'],
  ['Diamond', '◇'], ['lozenge', '◊'], ['clubsuit', '♣'], ['heartsuit', '♥'], ['spadesuit', '♠'], ['diamondsuit', '♦'],
  ['flat', '♭'], ['natural', '♮'], ['sharp', '♯'], ['degree', '°'], ['measuredangle', '∡'], ['digamma', 'ϝ'],
  ['imath', 'ı'], ['jmath', 'ȷ'], ['beth', 'ℶ'], ['gimel', 'ℷ'], ['S', '§'], ['P', '¶'], ['copyright', '©'],
  ['pounds', '£'], ['euro', '€'], ['backslash', '\\'], ['textbackslash', '\\'], ['lbrace', '{'], ['rbrace', '}'],
  ['vert', '|'], ['Vert', '‖'], ['colon', ':'], ['dotsc', '…'], ['dotso', '…'], ['hdots', '…'], ['dotsb', '⋯'],
  ['dotsm', '⋯'], ['dotsi', '⋯'],
  // Named functions.
  ...['lcm', 'hom', 'sgn', 'tr', 'Tr', 'rank', 'diag', 'erf', 'Var', 'Cov', 'argmax', 'argmin'].map(name => [name, name]),
])('converts the new symbol \\%s to %s', (name, expected) => {
  expect(inline('\\' + name)).toBe(expected);
});

test.each([
  // Commands that print nothing.
  [String.raw`a \displaystyle b \textstyle\scriptstyle c\scriptscriptstyle d`, 'a b cd'],
  [String.raw`\sum\limits_i x \prod\nolimits_j y`, 'Σᵢ x ∏ⱼ y'], [String.raw`a = b \nonumber \notag \label{eq:one}`, 'a = b'],
  [String.raw`x\mathstrut\strut\allowbreak\nobreak y`, 'xy'], [String.raw`a\vphantom{\frac{1}{2}}b`, 'ab'],
  // Spacing: explicit gaps are exact, absorb source whitespace and never collapse.
  [String.raw`a\,b\:c\;d\ e~f`, 'a b c d e f'], [String.raw`a\quad b\qquad c`, 'a  b    c'], [String.raw`a\!b`, 'ab'],
  [String.raw`a \, b`, 'a b'], [String.raw`a \quad b`, 'a  b'], [String.raw`a,\qquad b`, 'a,    b'], [String.raw`a\,\,b`, 'a  b'],
  [String.raw`a\hfill b`, 'a b'], [String.raw`a\hspace{1em}b`, 'a b'], [String.raw`a\hspace*{}b`, 'a b'],
  [String.raw`a\phantom{xy}b`, 'a  b'], [String.raw`a\hphantom{x}b`, 'a b'], [String.raw`a\phantom{}b`, 'ab'],
  // Single-token arguments.
  [String.raw`a \pmod 7`, 'a (mod 7)'], [String.raw`\frac12`, '1/2'], [String.raw`\sqrt2`, '√2'], [String.raw`\mathbb R`, 'ℝ'],
  [String.raw`\vec v`, 'v⃗'], [String.raw`\text x`, 'x'],
  // Wrappers and colour.
  [String.raw`\mathop{x}\mathbin{+}\mathrel{=}\mathord{y}\smash{z}`, 'x+=yz'], [String.raw`\mathring{a}`, 'å'],
  [String.raw`\textsf{a}\texttt{b}\textnormal{c}\textup{d}\textsc{e}\emph{f}`, 'abcdef'],
  [String.raw`\color{red}x + \textcolor{blue}{y} = \colorbox{yellow}{z} \fcolorbox{red}{white}{w}`, 'x + y = z w'],
  [String.raw`{\color{green!50!black} c}`, 'c'],
  // Stacking.
  [String.raw`\underset{a}{b}`, 'bₐ'], [String.raw`\overset{def}{=}`, '=ᵈᵉᶠ'], [String.raw`\stackrel{?}{=}`, '=^?'],
  [String.raw`\overset{a}{x+y}`, '(x+y)ᵃ'], [String.raw`\sum_{\substack{i<n \\ j<m}} a`, 'Σ_(i<n, j<m) a'],
  [String.raw`a \xrightarrow{n\to\infty} b`, 'a →^(n→∞) b'], [String.raw`\xleftarrow{f}`, '←ᶠ'], [String.raw`\xRightarrow{f}`, '⇒ᶠ'],
  [String.raw`\xrightarrow[n]{f}`, '→ᶠₙ'], [String.raw`a_n\xrightarrow[n\to\infty]{}0`, 'aₙ→_(n→∞)0'],
  // Negation.
  [String.raw`a \not= b`, 'a ≠ b'], [String.raw`\not\in`, '∉'], [String.raw`\not\subset`, '⊄'], [String.raw`\not\subseteq`, '⊈'],
  [String.raw`\not\equiv`, '≢'], ['\\not<', '≮'], ['\\not>', '≯'], [String.raw`\not\sim`, '≁'], [String.raw`\not\approx`, '≉'],
  [String.raw`\not\cong`, '≇'], [String.raw`\not\le`, '≰'], [String.raw`\not\parallel`, '∦'],
  // Modular arithmetic.
  [String.raw`a \pmod{n}`, 'a (mod n)'], [String.raw`a \bmod b`, 'a mod b'], [String.raw`a\bmod b`, 'a mod b'],
  [String.raw`a \mod{n}`, 'a mod n'], [String.raw`a \pod{n}`, 'a (n)'],
  // \operatorname*, \cfrac, wide accents and degrees.
  [String.raw`\operatorname*{lim}_n x`, 'limₙ x'], [String.raw`\cfrac{1}{1+\cfrac{1}{x}}`, '1/(1+1/x)'],
  [String.raw`\widehat{x}\widetilde{y}\widebar{z}`, 'x̂ỹz̅'], [String.raw`\widehat{abc} \vec{AB} \dot{xy} \ddot{xy} \tilde{ab}`, 'hat(abc) vec(AB) dot(xy) ddot(xy) tilde(ab)'],
  [String.raw`\underline{ab}`, 'a̲b̲'], [String.raw`45^\circ + 90^{\circ}`, '45° + 90°'],
  // Text arguments: literal, with maths switched back on.
  [String.raw`\text{a_b^c'}`, "a_b^c'"], [String.raw`\text{50\% \$ \& \_ \# \{ \}}`, '50% $ & _ # { }'],
  [String.raw`\text{\textbackslash n}`, '\\ n'], [String.raw`\text{a\ b~c}`, 'a b c'], [String.raw`\text{a   b}`, 'a b'],
  [String.raw`\text{a $x^2$ b}`, 'a x² b'], [String.raw`\text{a \(x_1\) b}`, 'a x₁ b'], [String.raw`\mbox{$\alpha$}`, 'α'],
  [String.raw`\text{if } x`, 'if x'], [String.raw`\text{}x`, 'x'], [String.raw`\operatorname{rank}(A)`, 'rank(A)'],
  // \lbrace, \rbrace, \vert and \Vert also work after \left and \right.
  [String.raw`\left\lbrace x \right\rbrace \left\vert y \right\vert \left\Vert z \right\Vert`, '{x} |y| ‖z‖'],
] as const)('converts %s inline to %s', (source, expected) => {
  expect(inline(source)).toBe(expected);
});

test.each([
  // D1: one atom rule for fractions and radicals, and narrow Leibniz differentials.
  [String.raw`\sqrt{d_k}`, '√dₖ'], [String.raw`\sqrt{2x}`, '√(2x)'], [String.raw`\frac{df}{dx}`, 'df/dx'],
  [String.raw`\frac{d}{dx}`, 'd/dx'], [String.raw`\frac{d^2y}{dx^2}`, 'd²y/dx²'], [String.raw`\frac{\mathrm{d}y}{\mathrm{d}t}`, 'dy/dt'],
  [String.raw`\frac{1}{dx}`, '1/(dx)'], [String.raw`\frac{1}{2x}`, '1/(2x)'], [String.raw`\frac{a+b}{c}`, '(a+b)/c'],
  // D2: no space just inside delimiters; plain bars stay.
  [String.raw`\big( x \big)`, '(x)'], [String.raw`\left\{ x \mid x > 0 \right\}`, '{x | x > 0}'], [String.raw`\langle u, v \rangle`, '⟨u, v⟩'],
  [String.raw`\left. F(x)\right|_{x=0}`, 'F(x)|ₓ₌₀'], [String.raw`| x |`, '| x |'], [String.raw`\Bigg|d\Bigg|`, '|d|'],
  [String.raw`a \bigm| b`, 'a | b'], [String.raw`\bigl[ x \bigr]`, '[x]'], [String.raw`( a ) [ b ]`, '(a) [b]'],
  // D3: symmetric relations and operators use source spaces, including terminators. Signs stay tight.
  [String.raw`\mathbf F\cdot d\mathbf r`, 'F · dr'], [String.raw`\lim_{x\to 0}`, 'lim_(x → 0)'], [String.raw`\max_{1\le i\le n}`, 'max_(1 ≤ i ≤ n)'],
  [String.raw`\Delta x`, 'Δx'], [String.raw`x \in A`, 'x ∈ A'], [String.raw`\pi r^2`, 'πr²'], [String.raw`\theta \in \Theta`, 'θ ∈ Θ'],
  [String.raw`\lambda \neq 0`, 'λ ≠ 0'], [String.raw`A \Rightarrow B \leftrightarrow C`, 'A ⇒ B ↔ C'], [String.raw`O(N \log N)`, 'O(N log N)'],
  ['a +b', 'a + b'], ['a+b', 'a+b'], ['a = -b', 'a = -b'], ['(- x)', '(-x)'], ['a, - b', 'a, -b'], [String.raw`\sin -x`, 'sin -x'],
  [String.raw`x \longrightarrow y`, 'x ⟶ y'], [String.raw`a \rightleftharpoons b`, 'a ⇌ b'], [String.raw`x \nleq y`, 'x ≰ y'],
  [String.raw`2x\sin x`, '2x sin x'],
  // D4: comma scripts.
  ['x_{i,j}', 'xᵢ,ⱼ'], ['x_{i, j}', 'xᵢ,ⱼ'], ['x^{a,b}', 'xᵃ,ᵇ'],
  // D5: one space after big operators and limits with their scripts, also before a sign.
  [String.raw`\sum_{k=1}^{n}k`, 'Σₖ₌₁ⁿ k'], [String.raw`\int_0^\infty e^{-x}`, '∫₀^∞ e⁻ˣ'],
  [String.raw`\lim_{x\to 0}\frac{\sin x}{x}`, 'lim_(x → 0) (sin x)/x'], [String.raw`\int_0^1 -x\,dx`, '∫₀¹ -x dx'],
  [String.raw`\sum_{i}x`, 'Σᵢ x'], [String.raw`\Sigma_{i}x`, 'Σᵢx'], [String.raw`\max_k x`, 'maxₖ x'], [String.raw`\log_2n`, 'log₂ n'],
  // D6: a space after a flat fraction before an atom; adjacent fractions are parenthesised.
  [String.raw`\frac{1}{2}x`, '1/2 x'], [String.raw`\frac{1}{n}\sum_i x_i`, '1/n Σᵢ xᵢ'], [String.raw`\frac{a}{b}\frac{c}{d}`, '(a/b)(c/d)'],
  [String.raw`(\frac{a}{b})`, '(a/b)'], [String.raw`\frac{a}{b}=c`, 'a/b=c'], [String.raw`\frac{a}{b},c`, 'a/b,c'],
  [String.raw`\frac{a}{b}+c`, 'a/b+c'], [String.raw`\bar{x}=\frac{1}{n}\sum_{i=1}^{n}x_i`, 'x̅=1/n Σᵢ₌₁ⁿ xᵢ'],
  // D7: function application is one atom; inner whitespace follows D3.
  [String.raw`\frac{P(A \cap B)}{P(B)}`, 'P(A ∩ B)/P(B)'], [String.raw`\frac{P(A\cap B)}{P(B)}`, 'P(A ∩ B)/P(B)'], [String.raw`\frac{1}{f(x)}`, '1/f(x)'],
] as const)('applies the D rules to %s inline as %s', (source, expected) => {
  expect(inline(source)).toBe(expected);
});

test('environments have inline forms with their delimiters', () => {
  expect(inline(String.raw`\begin{matrix} a & b \\ c & d \end{matrix}`)).toBe('[a b; c d]');
  expect(inline(String.raw`\begin{smallmatrix} a \end{smallmatrix}`)).toBe('[a]');
  expect(inline(String.raw`\begin{Vmatrix} a \\ b \end{Vmatrix}`)).toBe('‖a; b‖');
  expect(inline(String.raw`\begin{cases} x & \text{if } x > 0 \\ 0 & \text{if } x \le 0 \end{cases}`)).toBe('{x, if x > 0; 0, if x ≤ 0}');
  expect(inline(String.raw`\begin{aligned} a &= b & c &= d \\ &= e \end{aligned}`)).toBe('a = b  c = d; = e');
  expect(inline(String.raw`\begin{gathered} a \\ b \end{gathered}`)).toBe('a; b');
  expect(inline(String.raw`\begin{equation} E = mc^2 \end{equation}`)).toBe('E = mc²');
  expect(inline(String.raw`\left(\begin{smallmatrix}1&2\\3&4\end{smallmatrix}\right)`)).toBe('(1 2; 3 4)');
  expect(inline(String.raw`\left[\begin{pmatrix}1\end{pmatrix}\right]`)).toBe('[(1)]');
  expect(inline(String.raw`\begin{array}{cc|c} 1 & 2 & 5 \\ \hline 3 & 4 & 6 \end{array}`)).toBe('[1 2 | 5; 3 4 | 6]');
  expect(inline(String.raw`\boxed{x}`)).toBe('[x]');
  expect(inline(String.raw`\underbrace{a+b}_{L} \overbrace{c}^{M} \underbrace{d}`)).toBe('a+b [L] c [M] d');
  expect(inline(String.raw`\begin{align} a &= b \tag{1} \\ c &= d \tag*{x} \end{align}`)).toBe('a = b  (1); c = d  x');
  expect(inline(String.raw`E = mc^2 \tag{1}`)).toBe('E = mc²  (1)');
});

test('D3 counts control-word terminators for relations and binary operators', () => {
  for (const [source, expected] of [
    [String.raw`2\le n\le 5`, '2 ≤ n ≤ 5'],
    [String.raw`\mathbf F\cdot d\mathbf r`, 'F · dr'],
    [String.raw`\lim_{x\to 0}`, 'lim_(x → 0)'],
    [String.raw`\max_{1\le i\le n}`, 'max_(1 ≤ i ≤ n)'],
    [String.raw`x\in A`, 'x ∈ A'],
    ['a<b', 'a<b'],
    [String.raw`\Delta x`, 'Δx'],
    [String.raw`\pi r^2`, 'πr²'],
  ] as const) expect(inline(source)).toBe(expected);
});

test('wrapper operands are grouped when their inline content is compound', () => {
  expect(inline(String.raw`\frac{1}{\underbrace{x+y}_{L}}`)).toBe('1/(x+y [L])');
  expect(inline(String.raw`\sqrt{\underbrace{x+y}_{L}}`)).toBe('√(x+y [L])');
  expect(inline(String.raw`\frac{\overbrace{x+y}^{L}}{z}`)).toBe('(x+y [L])/z');
  expect(inline(String.raw`\sqrt{\boxed{xy}}`)).toBe('√([xy])');
  expect(inline(String.raw`\sqrt{\boxed{x_i}}`)).toBe('√[xᵢ]');
});

test.each([
  // Nesting, tags and arrays outside the rules.
  String.raw`\begin{matrix} \begin{aligned} a \end{aligned} \end{matrix}`, String.raw`\begin{aligned} a &= \begin{gathered} b \end{gathered} \end{aligned}`,
  String.raw`\begin{cases} \begin{array}{c} a \end{array} \end{cases}`, String.raw`\begin{matrix} \begin{split} a \end{split} \end{matrix}`,
  String.raw`a \tag{1} \tag{2}`, String.raw`\begin{equation} a \tag{1} \\ b \tag{2} \end{equation}`,
  String.raw`\begin{align} a \tag{1} \tag{2} \end{align}`, String.raw`\begin{matrix} a \tag{1} \end{matrix}`,
  String.raw`\begin{cases} a \tag{1} \end{cases}`, String.raw`\begin{aligned} a \tag{1} \end{aligned}`,
  String.raw`\begin{array}{c@{}c} a & b \end{array}`, String.raw`\begin{array}{>{x}c} a \end{array}`, String.raw`\begin{array}{*{2}{c}} a \end{array}`,
  String.raw`\begin{array}{c} a & b \end{array}`, String.raw`\begin{gathered} a & b \end{gathered}`, String.raw`\begin{alignat}{2} a \end{alignat}`,
  String.raw`\begin{multline} a \end{multline}`, String.raw`\begin{eqnarray} a \end{eqnarray}`, String.raw`\begin{flalign} a \end{flalign}`,
  String.raw`\text{\alpha}`, String.raw`\text{a`, String.raw`x \hline y`, String.raw`\frac{1}{\tag{1}}`,
  // Empty operands: only \text, \phantom, \hspace and a labelled arrow's upper label may be empty.
  String.raw`\textbf{}`, String.raw`\mbox{}`, String.raw`\colorbox{red}{}`, String.raw`\hphantom{}`, String.raw`\vphantom{}`,
  String.raw`\tag{}`, String.raw`\overbrace{}^{a}`, String.raw`\operatorname{}`, String.raw`\underset{}{b}`,
])('leaves %j unconvertible', source => {
  expect(texToLines(source, false)).toBeUndefined();
  expect(texToLines(source, true)).toBeUndefined();
});

test('aligned pairs keep a fixed join column, && columns and four-space pair gaps', () => {
  expect(display(String.raw`\begin{aligned} f(x) &= (x+1)^2 \\ &= x^2+2x+1 \end{aligned}`)).toEqual(['f(x) = (x+1)²', '     = x²+2x+1']);
  expect(display(String.raw`\begin{align*} a &= 1 && \text{one} \\ bb &= 22 && \text{two} \end{align*}`))
    .toEqual([' a = 1     one', 'bb = 22    two']);
  // A pair whose right cells are all empty has no join space.
  expect(display(String.raw`\begin{aligned} &= a \\ &= bb \end{aligned}`)).toEqual(['= a', '= bb']);
  expect(display(String.raw`\begin{aligned} a &= b \\[4pt] c &= d \end{aligned}`)).toEqual(['a = b', 'c = d']);
  expect(display(String.raw`\begin{gathered} a = b \\ c = dddd \end{gathered}`)).toEqual([' a = b', 'c = dddd']);
});

test('tags: per row in align and gather, once per equation or direct line, starred without parentheses', () => {
  expect(display(String.raw`\begin{align} a &= b \tag{1} \\ cc &= d \end{align}`)).toEqual([' a = b  (1)', 'cc = d']);
  expect(display(String.raw`\begin{gather*} a \tag*{x} \\ bbb \end{gather*}`)).toEqual([' a   x', 'bbb']);
  expect(display(String.raw`\begin{equation} \begin{split} a &= b \\ &= c \end{split} \tag{2.1} \end{equation}`))
    .toEqual(['a = b  (2.1)', '  = c']);
  expect(display(String.raw`E=mc^2. \tag{1}`)).toEqual(['E=mc².  (1)']);
  expect(display(String.raw`x = 1 \tag*{A}`)).toEqual(['x = 1  A']);
  expect(display(String.raw`\begin{pmatrix} a \\ b \end{pmatrix} \tag*{v}`)).toEqual(['⎛ a ⎞  v', '⎝ b ⎠']);
  expect(texToLines(String.raw`\begin{align} a &= b \tag*{x} \end{align}`, true, { width: 6 })).toEqual([{ text: 'a = b  x', wrap: true }]);
});

test('arrays draw separators, edge bars and rule rows outside the baseline choice', () => {
  expect(display(String.raw`\begin{array}{|l||r|} \hline\hline a & bb \\ \hline ccc & d \\ \hline \end{array}`)).toEqual([
    '├─────┼────┤', '│ a   │ bb │', '├─────┼────┤', '│ ccc │  d │', '├─────┼────┤',
  ]);
  expect(display(String.raw`x = \begin{array}{c} \hline a \\ b \\ c \end{array}`)).toEqual(['    ─', '    a', 'x = b', '    c']);
  expect(display(String.raw`\begin{array}{cp{2cm}} a & b \end{array}`)).toEqual(['a  b']);
  expect(display(String.raw`\begin{matrix} a \\ \hline b \cline{1-1} \end{matrix}`)).toBeUndefined();
  expect(display(String.raw`\begin{matrix} a \\ \cline{1-1} b \end{matrix}`)).toEqual(['a', 'b']);
});

test('\\left and \\right draw tall brackets around one environment, or the line uses its inline form', () => {
  expect(display(String.raw`\left(\begin{matrix} a & b \\ c & d \end{matrix}\right)`)).toEqual(['⎛ a  b ⎞', '⎝ c  d ⎠']);
  expect(display(String.raw`\left[\begin{array}{cc|c} 1 & 2 & 5 \\ \hline 3 & 4 & 6 \end{array}\right]`))
    .toEqual(['⎡ 1  2 │ 5 ⎤', '⎢ ─────┼── ⎥', '⎣ 3  4 │ 6 ⎦']);
  expect(display(String.raw`\left\{\begin{matrix} a \\ b \\ c \end{matrix}\right.`)).toEqual(['⎧ a', '⎨ b', '⎩ c']);
  expect(display(String.raw`\left|\begin{matrix} a \\ b \end{matrix}\right\|`)).toEqual(['│ a ‖', '│ b ‖']);
  expect(display(String.raw`\left\lvert\begin{matrix} a \end{matrix}\right\rVert`)).toEqual(['│ a ‖']);
  expect(display(String.raw`\left[\begin{pmatrix} 1 \\ 2 \end{pmatrix}\right]`)).toEqual(['⎡ ⎛ 1 ⎞ ⎤', '⎣ ⎝ 2 ⎠ ⎦']);
  expect(display(String.raw`\left\langle\begin{matrix} a \\ b \end{matrix}\right\rangle = c`)).toEqual(['⟨a; b⟩ = c']);
  expect(display(String.raw`\left\{\begin{aligned} x &= 1 \\ y &= 2 \end{aligned}\right.`)).toEqual(['⎧ x = 1', '⎩ y = 2']);
});

test('boxes and braces draw their rows, with braces as wide as the wider of content and label', () => {
  expect(display(String.raw`\boxed{x}`)).toEqual(['┌───┐', '│ x │', '└───┘']);
  expect(display(String.raw`\underbrace{abc}_{L}`)).toEqual(['abc', '╰┬╯', ' L']);
  expect(display(String.raw`\overbrace{abc}^{label}`)).toEqual(['label', '╭─┴─╮', ' abc']);
  expect(display(String.raw`\underbrace{a}`)).toEqual(['a', '┬']);
  expect(display(String.raw`\underbrace{ab}`)).toEqual(['ab', '┬╯']);
  expect(display(String.raw`\overbrace{a}^{}`)).toBeUndefined();
  expect(display(String.raw`\boxed{\begin{pmatrix} a \end{pmatrix}}`)).toEqual(['[(a)]']);
});

test('compound wrapper scripts scope over the inline base before its label', () => {
  const source = String.raw`\underbrace{x+y}^2`;
  expect(inline(source)).toBe('(x+y)²');
  expect(texToLines(source, true, { width: 3 })).toEqual([{ text: '(x+y)²', wrap: true }]);
  expect(inline(String.raw`\underbrace{x+y}_{L}^2`)).toBe('(x+y)² [L]');
  expect(inline(String.raw`\overbrace{x+y}^{L}_2`)).toBe('(x+y)₂ [L]');
  expect(inline(String.raw`\underbrace{x}^2`)).toBe('x²');
  expect(inline(String.raw`\boxed{x+y}^2`)).toBe('([x+y])²');
  expect(inline(String.raw`\boxed{x}^2`)).toBe('[x]²');
  expect(display(String.raw`\underbrace{\boxed{x}+y}_{L}^2`)).toEqual(['([x]+y)² [L]']);
});

test('box and brace content keeps explicit edge gaps and trims source whitespace', () => {
  expect(display(String.raw`\boxed{\quad x}`)).toEqual(['┌─────┐', '│   x │', '└─────┘']);
  expect(display(String.raw`\boxed{x\quad}`)).toEqual(['┌─────┐', '│ x   │', '└─────┘']);
  expect(display(String.raw`\boxed{  x  }`)).toEqual(['┌───┐', '│ x │', '└───┘']);
  expect(inline(String.raw`\boxed{ \,x\qquad }`)).toBe('[ x    ]');
  expect(display(String.raw`\underbrace{\phantom{xx}x\quad}_{L}`)).toEqual(['  x', '╰─┬─╯', '  L']);
  expect(inline(String.raw`\underbrace{x\quad}_{L}`)).toBe('x   [L]');
});

test('an empty brace-label operand keeps the original maths raw', () => {
  for (const source of [String.raw`\overbrace{a}^{}`, String.raw`\underbrace{a}_{}`]) {
    expect(inline(source)).toBeUndefined();
    expect(display(source)).toBeUndefined();
    expect(render(`Before $${source}$ after\n$$${source}$$`)).toEqual([`Before $${source}$ after`, '  ' + source]);
  }
});

test('a delimited box with another term makes the whole display line inline', () => {
  const source = String.raw`\left(\begin{pmatrix}1\\2\end{pmatrix}+x\right)`;
  expect(texToLines(source, true)).toEqual([{ text: '((1; 2)+x)', wrap: true }]);
  expect(display(source + String.raw` + \begin{matrix}3\\4\end{matrix}`))
    .toEqual(['((1; 2)+x) + [3; 4]']);
});

test('a TeX line break inside boxed content uses inline brackets', () => {
  expect(display(String.raw`\boxed{x\\y}`)).toEqual(['[x; y]']);
});

test('scripts attach at a box\'s right edge', () => {
  expect(display(String.raw`\begin{bmatrix} x_1 \\ x_2 \end{bmatrix}^\top`)).toEqual(['⎡ x₁ ⎤^⊤', '⎣ x₂ ⎦']);
  expect(display(String.raw`\begin{bmatrix} a \\ b \end{bmatrix}^T_k`)).toEqual(['⎡ a ⎤ᵀ', '⎣ b ⎦ₖ']);
  expect(display(String.raw`\begin{bmatrix} a \\ b \\ c \end{bmatrix}_{ij}^{(n)}`)).toEqual(['⎡ a ⎤⁽ⁿ⁾', '⎢ b ⎥', '⎣ c ⎦ᵢⱼ']);
  expect(display(String.raw`\begin{bmatrix} a & b \end{bmatrix}_k^T`)).toEqual(['[ a  b ]ₖᵀ']);
  expect(display(String.raw`\left(\begin{matrix} a \\ b \end{matrix}\right)^{-1}`)).toEqual(['⎛ a ⎞⁻¹', '⎝ b ⎠']);
  expect(display(String.raw`{\begin{matrix} a \\ b \end{matrix}}^2`)).toEqual(['a²', 'b']);
});

test('two boxes on one line align on their baselines and pad above and below', () => {
  expect(display(String.raw`\begin{pmatrix} 1 \\ 2 \\ 3 \end{pmatrix} + \begin{pmatrix} a \\ b \end{pmatrix} = \begin{matrix} x \end{matrix}`))
    .toEqual(['⎛ 1 ⎞', '⎜ 2 ⎟ + ⎛ a ⎞ = x', '⎝ 3 ⎠   ⎝ b ⎠']);
  expect(display(String.raw`\overbrace{a}^{b} \underbrace{c}_{d}`)).toEqual(['b', '┴', 'a c', '  ┬', '  d']);
});

test('a too-wide or too-tall box line uses the inline form, and an unconvertible inline form keeps the block raw', () => {
  const wide = String.raw`A = \begin{bmatrix} 1 & 2 \\ 3 & 4 \end{bmatrix} \\ B = \begin{bmatrix} 5 \end{bmatrix}`;
  expect(texToLines(wide, true, { width: 12, tail: '.' })).toEqual([
    { text: 'A = ⎡ 1  2 ⎤', wrap: false }, { text: '    ⎣ 3  4 ⎦', wrap: false }, { text: 'B = [ 5 ].', wrap: false },
  ]);
  expect(texToLines(wide, true, { width: 11, tail: '.' })).toEqual([
    { text: 'A = [1 2; 3 4]', wrap: true }, { text: 'B = [ 5 ].', wrap: false },
  ]);
  const tall = String.raw`\begin{pmatrix}` + Array.from({ length: 51 }, (_, i) => String(i)).join(String.raw`\\`) + String.raw`\end{pmatrix}`;
  expect(texToLines(tall, true)).toEqual([{ text: '(' + Array.from({ length: 51 }, (_, i) => String(i)).join('; ') + ')', wrap: true }]);
  const fifty = String.raw`\begin{pmatrix}` + Array(50).fill('x').join(String.raw`\\`) + String.raw`\end{pmatrix}`;
  expect(texToLines(fifty, true)).toHaveLength(50);
  // Two 41-row arrays whose rules put one baseline low and the other high: 26 rows above and 27 below.
  const ruled = Array(14).fill('a').join(String.raw` \\ \hline `);
  const plain = Array(14).fill('a').join(String.raw` \\ `);
  const array = (body: string) => String.raw`\begin{array}{c}` + body + String.raw`\end{array}`;
  expect(texToLines(array(ruled + String.raw` \\ ` + plain), true)).toHaveLength(41);
  expect(texToLines(array(ruled + String.raw` \\ ` + plain) + array(plain + String.raw` \\ ` + ruled), true)).toEqual([
    { text: '[' + Array(28).fill('a').join('; ') + '][' + Array(28).fill('a').join('; ') + ']', wrap: true },
  ]);
  expect(texToLines(String.raw`\begin{pmatrix} & a \end{pmatrix} \begin{matrix} b \end{matrix}`, true, { width: 8 })).toBeUndefined();
});

test('redaction runs on cells first and again on each assembled box row', () => {
  const redact = (text: string) => text.replaceAll('ab  cd', '[redacted]').replaceAll('secret', '******');
  const lines = texToLines(String.raw`x = \begin{matrix} ab & cd \\ e & f \end{matrix}`, true, { width: 40, redact });
  expect(lines).toEqual([{ text: 'x = [redacted]', wrap: false }, { text: '    e   f', wrap: false }]);
  expect(texToLines(String.raw`\begin{aligned} \text{secret} &= 1 \\ x &= 2 \end{aligned}`, true, { width: 40, redact }))
    .toEqual([{ text: '****** = 1', wrap: false }, { text: '     x = 2', wrap: false }]);
  // A redaction that widens a row past the width uses the inline form.
  expect(texToLines(String.raw`x = \begin{matrix} ab & cd \\ e & f \end{matrix}`, true, { width: 13, redact })?.[0]?.wrap).toBe(true);
});

test('box width is checked before allocating padding for any row', () => {
  const cells = ['x'.repeat(10_000), ...Array<string>(48).fill('y')];
  const source = String.raw`\begin{pmatrix}` + cells.join(String.raw`\\`) + String.raw`\end{pmatrix}`;
  const repeat = vi.spyOn(String.prototype, 'repeat');
  try {
    const lines = texToLines(source, true, { width: 80 });
    // Padding the short cells to the first cell's width would repeat 9,999 spaces.
    const oversizedPadding = repeat.mock.calls.some(([count]) => count >= 1_000);
    expect(lines).toEqual([{ text: '(' + cells.join('; ') + ')', wrap: true }]);
    expect(oversizedPadding).toBe(false);
  } finally {
    repeat.mockRestore();
  }
  const tagged = String.raw`w\begin{pmatrix}x\\y\end{pmatrix}^{ab}\tag{1}`;
  expect(texToLines(tagged, true, { width: 12, tail: '.' })).toEqual([{ text: 'w(x; y)ᵃᵇ  (1).', wrap: true }]);
  expect(texToLines(tagged, true, { width: 13, tail: '.' })).toEqual([
    { text: 'w⎛ x ⎞ᵃᵇ  (1)', wrap: false }, { text: ' ⎝ y ⎠.', wrap: false },
  ]);
});

test('bare environments are display blocks, with raw output that keeps their delimiter lines', () => {
  expect(render('Before\n\\begin{align*}\na &= b \\\\\ncc &= d\n\\end{align*}.\nAfter'))
    .toEqual(['Before', '   a = b', '  cc = d.', 'After']);
  expect(render('\\begin{align*} a &= b \\end{align*};')).toEqual(['  a = b;']);
  expect(render('\\begin{equation}\nE = mc^2 \\tag{1}\n\\end{equation}')).toEqual(['  E = mc²  (1)']);
  expect(render('\\begin{equation}\\end{equation}')).toEqual(['\\begin{equation}\\end{equation}']);
  // Captured but not converted: the names outside equation, align and gather print raw, both delimiter lines included.
  expect(renderMarkdown('\\begin{multline}\na + b\n\\end{multline}', { ...options, style: styled }))
    .toEqual(['  ' + colors.dim('\\begin{multline}'), '  ' + colors.dim('a + b'), '  ' + colors.dim('\\end{multline}')]);
  expect(render('\\begin{flalign*} a \\end{flalign*}')).toEqual(['  \\begin{flalign*} a \\end{flalign*}']);
  expect(render('\\begin{align*}\n\\foo\n\\end{align*}.')).toEqual(['  \\begin{align*}', '  \\foo', '  \\end{align*}.']);
  expect(render('\\begin{displaymath}\nx\n\\end{displaymath}')).toEqual(['\\begin{displaymath}', 'x', '\\end{displaymath}']);
  // A closer must name the same environment; text-end and thinking draw the block without one.
  expect(render('\\begin{align*}\na\n\\end{gather*}\n\\end{align*}')).toEqual(['  \\begin{align*}', '  a', '  \\end{gather*}', '  \\end{align*}']);
  const stream = new StreamRenderer({ ...options, width: () => 64 });
  expect(stream.push('\\begin{align*}\na &= b\n')).toEqual([]);
  expect(stream.holding).toBe('maths');
  expect(stream.textEnd()).toEqual(['  \\begin{align*}', '  a &= b']);
  expect(stream.end()).toEqual([]);
  expect(render('\\begin{equation}\nx^2\n<think>secret\n\\end{equation}\n</think>after')).toEqual([
    '  \\begin{equation}', '  x^2', '· thinking hidden (use --reasoning to show it)', 'after',
  ]);
});

test('bare openers follow fences, list content columns and the four-column code threshold', () => {
  expect(render('```\n\\begin{align*}\na &= b\n\\end{align*}\n```')).toEqual(['  \\begin{align*}', '  a &= b', '  \\end{align*}']);
  // A fence marker inside a bare environment is content, not a fence.
  expect(render('\\begin{equation}\n```\nx\n```\n\\end{equation}\nafter')).toEqual(['  ``` x ```', 'after']);
  // An opener right after a list item: under its content column + 4, it opens; at + 4, it doesn't.
  expect(render('- item\n  \\begin{align*}\n  a &= b\n  \\end{align*}\n- next')).toEqual(['• item', '    a = b', '• next']);
  expect(render('- item\n     \\begin{align*}\n     a &= b\n     \\end{align*}')).toEqual(['• item', '       a = b']);
  expect(render('- item\n      \\begin{align*}\na &= b\n\\end{align*}')[1]).toBe('  \\begin{align*}');
  expect(render('10. item\n       \\begin{align*}\n       a &= b\n       \\end{align*}')).toEqual(['10. item', '         a = b']);
  expect(render('   \\begin{equation}\n   x\n   \\end{equation}')).toEqual(['     x']);
  expect(render('    \\begin{equation}\nx\n\\end{equation}')[0]).toBe('  \\begin{equation}');
});

test('a bare block at the limit is drawn and its late closer is consumed once in the root container', () => {
  const body = 'x\n'.repeat(200);
  const rows = render('\\begin{align*}\n' + body + '\\end{gather*}\n\\end{align*}\nafter\n\\end{align*}');
  expect(rows.slice(-3)).toEqual(['\\end{gather*}', 'after', '\\end{align*}']);
  expect(rows[0]).toBe('  \\begin{align*}');
  // Indentation can change while the closer still belongs to the root.
  expect(render('\\begin{align*}\n' + body + '  \\end{align*}').at(-1)).toBe('  x');
  // A new opener with the same name cancels the outstanding late closer.
  expect(render('\\begin{align*}\n' + body + '\\begin{align*}\na\n\\end{align*}\n\\end{align*}').slice(-2)).toEqual(['  a', '\\end{align*}']);
  const text = '\\begin{align*}\n' + body + '\\end{align*}\nafter';
  expect(streamed(text, 64, offset => offset + 7)).toEqual(render(text));
});

test('late bare closers stay with their opening list item', () => {
  const longBlock = '  \\begin{align}\n' + '  a\n'.repeat(200);
  expect(render('- first\n' + longBlock + '- second\n  \\end{align}\nafter').slice(-3))
    .toEqual(['• second', '  \\end{align}', '  after']);
  expect(render('- first\n' + longBlock + '   \\end{align}\nafter').at(-1)).toBe('after');
  expect(render('- first\n' + longBlock + '\noutside\n- second\n  \\end{align}').slice(-3))
    .toEqual(['outside', '• second', '  \\end{align}']);
  const nestedBlock = '    \\begin{align}\n' + '    a\n'.repeat(200);
  expect(render('- parent\n  - child\n' + nestedBlock + '  \\end{align}\n  - sibling\n    \\end{align}').slice(-3))
    .toEqual(['  \\end{align}', '  ◦ sibling', '    \\end{align}']);
});

test('dollar detection: back-to-back spans, escaped dollars and dollars inside text groups', () => {
  const line = (text: string) => render(text, 120)[0];
  expect(line('$$f(x)$$$$g(x)$$ and $$a$$ $$b$$ and $$a$$,$$b$$')).toBe('f(x)g(x) and a b and a,b');
  expect(line('$$a$$$$b$$$$c$$')).toBe('abc');
  expect(line('cost $$$$ here and $$$$x$$')).toBe('cost $$$$ here and $$$$x$$');
  expect(line('$$ x$$$$y$$')).toBe('$$ x$$$$y$$');
  expect(line('$a \\$ b$ and $$C = \\$4 \\times N$$')).toBe('a $ b and C = $4 × N');
  expect(line('\\$5 and $x^2$')).toBe('$5 and x²');
  expect(line('$\\text{costs $5$ now}$ y')).toBe('costs 5 now y');
  expect(line('$\\text{if $x$ then}^2$ and $y_1$')).toBe('(if x then)² and y₁');
  expect(line('\\( \\text{when \\(x^2\\)} \\) and \\(y\\)')).toBe('when x² and y');
  // Inside a text group, $$ is an empty formula and never closes the outer span.
  expect(line('$$\\mbox{a $$ b} c$$')).toBe('a b c');
  expect(line('$\\text{This is } \\color{red}{ \\text{math with } \\$x^2\\$ } \\text{ inside}$.')).toBe('This is math with $x²$ inside.');
  // The numeric guard: inline $$3.5$$ stays literal, while a standalone $$3.5$$ line is display maths.
  expect(line('| $$3.5$$ and $$\\tfrac{5}{4}$$')).toBe('| $$3.5$$ and 5/4');
  expect(render('$$3.5$$')).toEqual(['  3.5']);
});

test('whole and streamed layouts match for the new maths constructs at random splits', () => {
  let seed = 90210;
  const samples = [
    '$$f(x)$$$$g(x)$$ then $a \\$ b$ and $\\text{if $x$ then}$ and \\( \\text{when \\(x^2\\)} \\)\n',
    'Intro\n\\begin{align*}\na &= b \\\\\nc &= d\n\\end{align*}.\n- item\n  \\begin{equation}\n  x \\tag{1}\n  \\end{equation}\n',
    '\\[\nA = \\begin{pmatrix} 1 & 2 \\\\ 3 & 4 \\end{pmatrix}^T, \\boxed{x}\n\\]\n\\begin{multline}\na\n\\end{multline}\nend',
    '\\begin{equation}\nx\n<think>hidden\n\\end{equation}\n</think>after $$\\overbrace{a}^{b}$$',
  ];
  for (const text of samples) {
    for (const width of [20, 40, 100]) {
      const expected = render(text, width);
      for (let run = 0; run < 5; run++) {
        expect(streamed(text, width, offset => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return offset + 1 + seed % 17;
        })).toEqual(expected);
      }
    }
  }
});

test('box rows never exceed the width given, at every width from 10 to 60', () => {
  const source = String.raw`f(x) = \begin{cases} x^2 & x < 0 \\ \frac{1}{x} & \text{otherwise} \end{cases} + \overbrace{a+b}^{n} \begin{bmatrix} 1 \\ 2 \end{bmatrix}^T`;
  for (let width = 10; width <= 60; width++) {
    const lines = texToLines(source, true, { width, tail: '.' })!;
    for (const line of lines) if (!line.wrap) expect(displayWidth(line.text)).toBeLessThanOrEqual(width);
    expect(lines.at(-1)!.text.endsWith('.')).toBe(true);
  }
});
