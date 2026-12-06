### Comprehensive Mathematical Torture Test

#### 1. Piecewise Functions
Two rows:
\[ f(x) = \begin{cases} x^2 & x < 0 \\ x+1 & x \ge 0 \end{cases} \]
Four rows (using `dcases` for display style):
\[ \mathcal{P}(n) = \begin{dcases} 1 & n = 0 \\ 1 & n = 1 \\ 2 & n = 2 \\ \sum_{i=0}^{n-1} \mathcal{P}(i) & n > 2 \end{dcases} \]

#### 2. Alignments and Tags
Aligned derivation:
\[
\begin{aligned}
a &= b + c && \text{first} \\
&= d + e + f && \text{second} \\
&= g && \text{result}
\end{aligned}
\]
`align*` and `gathered`:
\begin{align*}
x &= \begin{gathered} y + z \\ + w \end{gathered} \\
&= \alpha \tag{1.1}
\end{align*}
Split:
\[ \begin{split} A &= B + C \\ &= D + E \end{split} \]

#### 3. Matrix Variants
Matrix types:
\[
\begin{matrix} 1&2 \\ 3&4 \end{matrix}, \begin{pmatrix} 1&2 \\ 3&4 \end{pmatrix}, \begin{bmatrix} 1&2 \\ 3&4 \end{bmatrix}, \begin{Bmatrix} 1&2 \\ 3&4 \end{Bmatrix}, \begin{vmatrix} 1&2 \\ 3&4 \end{vmatrix}, \begin{Vmatrix} 1&2 \\ 3&4 \end{Vmatrix}
\]
Inline: $\begin{smallmatrix} 1&2 \\ 3&4 \end{smallmatrix}$ inside text.
Array:
\[ \left( \begin{array}{c|c} 1 & 2 \\ \hline 3 & 4 \end{array} \right) \]

#### 4. Delimiters
\[ \left( \frac{a}{b} \right), \left. \int f \right|_a^b, \big( \Big( \bigg( \Bigg( \Bigg) \bigg) \Big) \big), \left\{ x \right\}, \langle \phi, \psi \rangle, \lfloor x \rfloor, \lceil x \rceil \]

#### 5. Fractions and Roots
\[ \binom{n}{k}, \dfrac{1}{2}, \tfrac{1}{2}, \cfrac{1}{1+\cfrac{1}{2}}, e^{\frac{a}{b}}, \sqrt[3]{x^2+1} \]

#### 6. Annotations and Accents
\[ \underbrace{x + \cdots + x}_{n \text{ times}}, \overbrace{y + \cdots + y}^{m \text{ times}}, \overline{A}, \underline{B}, \boxed{E=mc^2}, \hat{x}, \bar{x}, \vec{v}, \dot{x}, \tilde{f}, \widehat{XYZ} \]

#### 7. Operators and Fonts
\[ \sum_{i=1}^n i, \prod_{j=1}^m j, \int_0^\infty f(x) dx, \iint_D dA, \oint_C \mathbf{F} \cdot d\mathbf{r}, \lim_{x \to \infty} f(x), \sup_{x \in S} f(x), \max_{i} x_i \]
Styles: $\operatorname{diag}(A), \mathrm{roman}, \mathbb{R}, \mathcal{L}, \mathfrak{g}, \mathbf{v}, \boldsymbol{\theta}$

#### 8. Spacing and Relations
\[ a \, b \; c \quad d \qquad e \! f, \quad \dots, \ldots, \vdots, \ddots, \quad a', a'', \quad n!, \quad x \equiv y \pmod{p}, \quad x \not\in S, \quad x \mapsto y, \quad A \xrightarrow{f} B \]

#### 9. Text, Color, and Layout
*   $\text{This is } \color{red}{ \text{math with } \$x^2\$ } \text{ inside}$.
*   Inline multi-line: $\begin{array}{l} \text{first line} \\ \text{second line} \end{array}$

> Blockquote containing equation: $E = \sum_{i} \psi_i$

| Column 1 | Column 2 |
| :--- | :--- |
| $\alpha$ | $\beta$ |