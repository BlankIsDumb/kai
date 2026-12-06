## 1. Piecewise

### Two-row cases
*Absolute-style definition with two branches.*

\[
f(x)=\begin{cases} x^2 & x\ge 0\\ -x & x<0\end{cases}
\]

### Four-row cases
*Recursive definition with four branches.*

\[
g(n)=\begin{cases}
0 & n=0\\
1 & n=1\\
g(n-1)+g(n-2) & n\ge 2\\
\text{undefined} & n<0
\end{cases}
\]

### dcases
*Sign function using display-style cases.*

\[
\operatorname{sgn}(x)=\begin{dcases} 1 & x>0 \\ 0 & x=0 \\ -1 & x<0 \end{dcases}
\]

## 2. Alignment

### aligned with several columns
*Binomial expansion derivation.*

\[
\begin{aligned}
(a+b)^3 &= a^3 + 3a^2b + 3ab^2 + b^3 \\
        &= \sum_{k=0}^{3}\binom{3}{k}a^{3-k}b^k
\end{aligned}
\]

### align*
*Two-equation system with three alignment points.*

\begin{align*}
x &= 1 & y &= 2 & z &= 3 \\
x+y &= 3 & y+z &= 5 & x+z &= 4
\end{align*}

### gathered
*Centred stack of independent equations.*

\[
\begin{gathered}
a = b+c \\
d = e\,f \\
\nabla \cdot \mathbf{E} = \frac{\rho}{\varepsilon_0}
\end{gathered}
\]

### split with \tag
*Split derivation inside a numbered equation.*

\begin{equation}
\begin{split}
\frac{d}{dx}\left(x^2 \sin x\right) &= 2x\sin x + x^2 \cos x \\
&= x\left(2\sin x + x\cos x\right)
\end{split}
\tag{2.1}
\end{equation}

## 3. Matrices

### Inline matrix
*Small matrix inside running text.*

The rotation is $$\begin{pmatrix}0&-1\\1&0\end{pmatrix}$$ in the plane.

### matrix
*Plain matrix with no delimiters.*

\[
\begin{matrix} a & b \\ c & d \end{matrix}
\]

### pmatrix
*Parentheses matrix.*

\[
\begin{pmatrix} 1 & 0 & 0 \\ 0 & 1 & 0 \\ 0 & 0 & 1 \end{pmatrix}
\]

### bmatrix
*Square-bracket matrix.*

\[
\begin{bmatrix} 2 & -1 \\ -1 & 2 \end{bmatrix}
\]

### Bmatrix
*Curly-brace matrix.*

\[
\begin{Bmatrix} x \\ y \\ z \end{Bmatrix}
\]

### vmatrix
*Determinant with single bars.*

\[
\begin{vmatrix} a & b \\ c & d \end{vmatrix} = ad-bc
\]

### Vmatrix
*Norm with double bars.*

\[
\begin{Vmatrix} 1 & 2 \\ 3 & 4 \end{Vmatrix}
\]

### smallmatrix
*Compact matrix for inline-sized display.*

\[
\left(\begin{smallmatrix} 1 & 2 \\ 3 & 4 \end{smallmatrix}\right)
\]

### array with column spec and \hline
*Augmented matrix with a rule and a vertical divider.*

\[
\left[\begin{array}{cc|c}
1 & 2 & 5 \\
\hline
3 & 4 & 6
\end{array}\right]
\]

## 4. Big delimiters

### \left( \right) with fractions
*Parentheses that grow to fit the content.*

\[
\left( \frac{a}{b} + \frac{c}{d} \right)^2
\]

### \left. \right| evaluation bar
*Invisible left delimiter with a visible evaluation bar.*

\[
\left. \frac{\partial f}{\partial x} \right|_{x=0}
\]

### Manual sizing
*Fixed-size delimiters from \big up to \Bigg.*

\[
\big( \Big( \bigg( \Bigg( x \Bigg) \bigg) \Big) \big)
\]

### Set braces
*Growing curly braces around a set-builder.*

\[
\left\{ x \in \mathbb{R} \;\middle|\; x > 0 \right\}
\]

### Angle brackets
*Inner product notation.*

\[
\langle u, v \rangle = \left\langle \sum_i u_i e_i, \, v \right\rangle
\]

### Floor and ceiling
*Integer part functions.*

\[
\lfloor x \rfloor + \lceil x \rceil = \left\lfloor \frac{n}{2} \right\rfloor + \left\lceil \frac{n}{2} \right\rceil
\]

## 5. Fractions, binomials and roots

### \binom
*Binomial coefficient.*

\[
\binom{n}{k} = \frac{n!}{k!(n-k)!}
\]

### \dfrac and \tfrac
*Display-style and text-style fractions.*

\[
\dfrac{1}{1+\dfrac{1}{x}} \quad \text{versus inline} \quad \tfrac{1}{2}
\]

### \cfrac
*Continued fraction.*

\[
\phi = 1+\cfrac{1}{1+\cfrac{1}{1+\cfrac{1}{1+\cdots}}}
\]

### Nested fraction in exponent
*Fraction inside an exponent inside a fraction.*

\[
e^{\frac{1}{1+\frac{1}{x}}} = \exp\!\left(\frac{x}{x+1}\right)
\]

### Cube root
*Optional index on the radical.*

\[
\sqrt[3]{x^2+1} \approx 1.26
\]

## 6. Annotations and accents

### Braces with labels
*Overbrace and underbrace with text labels.*

\[
\overbrace{a+b+c}^{\text{three terms}} \qquad \underbrace{x+\cdots+x}_{n\ \text{times}}
\]

### Lines, box and accents
*Overline, underline, box and single-letter accents.*

\[
\overline{AB} \quad \underline{\text{ok}} \quad \boxed{E=mc^2}
\]

\[
\hat{x} \quad \bar{x} \quad \vec{v} \quad \dot{x} \quad \ddot{x} \quad \tilde{x} \quad \widehat{abc} \quad \widetilde{xyz}
\]

## 7. Operators and font styles

### Operators with limits
*Summation, product, integrals and limits.*

\[
\sum_{i=1}^{n} i = \prod_{k=1}^{n} k^{1/n} \qquad \int_0^1 x\,\mathrm{d}x = \tfrac{1}{2}
\]

\[
\iint_D f\,dA \qquad \oint_C \mathbf{F}\cdot d\mathbf{r} \qquad \lim_{x\to 0}\frac{\sin x}{x} = 1
\]

\[
\sup_{x\in A} f(x) \qquad \max_{1\le i\le n} a_i
\]

### Font styles
*Each font command in one row.*

\[
\operatorname{Re}(z) \quad \mathrm{d}x \quad \mathbb{R}^n \quad \mathcal{L}\{f\} \quad \mathfrak{g} \quad \mathbf{v} \quad \boldsymbol{\alpha}
\]

## 8. Spacing, dots and symbols

### Spacing commands
*Thin, medium, thick, quad, double quad and negative space.*

\[
a\,b\;c\quad d\qquad e\!f
\]

### Dots
*Horizontal, diagonal and vertical ellipses.*

\[
a_1, a_2, \ldots, a_n \qquad 1+2+\cdots+n \qquad \begin{matrix} \vdots & \ddots \end{matrix}
\]

### Primes and factorials
*Derivative primes and factorial notation.*

\[
f'(x),\quad f''(x),\quad f'''(x),\quad 5! = 120,\quad \frac{(n+1)!}{n!} = n+1
\]

### Modular arithmetic and relations
*Congruence, membership, mapping and labelled arrows.*

\[
a \equiv b \pmod{n} \qquad x \not\in S \qquad f:x\mapsto x^2 \qquad A \xrightarrow{\;f\;} B
\]

## 9. Text and colour

### \text with nested inline maths
*Math switched back on inside \text.*

\[
\text{the inequality } x>0 \text{ holds when } \text{$x^2 > 0$ for all $x \neq 0$}
\]

### Colour
*Coloured symbols inside a display equation.*

\[
{\color{red} x} + {\color{blue} y} = {\color{green!50!black} z}
\]

### Multi-line inline maths
*An inline expression that breaks across source lines.*

The total is $$S = a + b + c +
\; d + e + f$$ which is then simplified.

## 10. Inside a list

### Maths in list items
*Bulleted items each containing an inline expression.*

- Quadratic formula: $$x = \dfrac{-b \pm \sqrt{b^2-4ac}}{2a}$$
- Euler: $$e^{i\pi}+1=0$$
- Sum of squares: $$\sum_{k=1}^{n}k^2=\tfrac{n(n+1)(2n+1)}{6}$$

## 11. Blockquote and table

### Blockquote with maths
*A quoted statement containing a display equation.*

> Fundamental theorem of calculus:
> \[
> \int_a^b F'(x)\,dx = F(b)-F(a)
> \]

### Table with maths cells
*A small table of symbols and meanings.*

| Symbol | Meaning |
|---|---|
| $$\alpha$$ | learning rate |
| $$\nabla f$$ | gradient of $$f$$ |
| $$\mathbb{E}[X]$$ | expected value of $$X$$ |