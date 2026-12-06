# Maths renderer torture test

## 1. Piecewise functions
Two rows:
\[
f(x)=
\begin{cases}
x^2, & x\ge 0,\\
-x, & x<0.
\end{cases}
\]

Four rows:
\[
g(n)=
\begin{cases}
0, & n=0,\\
1, & n=1,\\
n!, & 2\le n\le 5,\\
2^n \pmod 7, & n>5.
\end{cases}
\]

## 2. Derivations and equation layouts
Aligned:
\[
\begin{aligned}
(a+b)^2
  &= (a+b)(a+b) && \text{expand the product}\\
  &= a^2+ab+ba+b^2 && \text{distribute}\\
  &= a^2+2ab+b^2 && \text{if } ab=ba.
\end{aligned}
\]

`align*`:
\begin{align*}
x+y &= 7 & 2x-y &= 2\\
3x &= 9 & x &= 3\\
y &= 4 & (x,y) &= (3,4)
\end{align*}

Gathered:
\[
\begin{gathered}
\sin^2\theta+\cos^2\theta=1,\\
1+\tan^2\theta=\sec^2\theta.
\end{gathered}
\]

Split:
\[
\begin{equation}
\begin{split}
(a+b+c)^2
  &= a^2+b^2+c^2\\
  &\quad+2ab+2ac+2bc.
\end{split}
\end{equation}
\]

Tagged equation:
\[
E=mc^2. \tag{1}
\]

## 3. Matrices
Inline matrix: \( \begin{smallmatrix}1&2\\3&4\end{smallmatrix} \).

`matrix`:
\[
\begin{matrix} a&b\\c&d\end{matrix}
\]

`pmatrix`:
\[
\begin{pmatrix} 1&0\\0&1\end{pmatrix}
\]

`bmatrix`:
\[
\begin{bmatrix} x_1\\x_2\\x_3\end{bmatrix}
\]

`Bmatrix`:
\[
\begin{Bmatrix} 1&2\\3&4\end{Bmatrix}
\]

`vmatrix`:
\[
\begin{vmatrix} a&b\\c&d\end{vmatrix}=ad-bc
\]

`Vmatrix`:
\[
\begin{Vmatrix} x_1\\x_2\\x_3\end{Vmatrix}
\]

`smallmatrix`:
\[
\left(\begin{smallmatrix}1&2\\3&4\end{smallmatrix}\right)
\]

`array` with column spec and `\hline`:
\[
\begin{array}{c|rr}
\hline
i & 1 & 2\\
\hline
x_i & 3 & 5\\
\hline
\end{array}
\]

## 4. Delimiters and sizes
\[
\left( \frac{a+b}{c+d} \right),\qquad
\left. F(x)\right|_{x=0}^{x=1},\qquad
\big(a\big)\ \Big[b\Big]\ \bigg\{c\bigg\}\ \Bigg|d\Bigg|.
\]
\[
\left\{x\in\mathbb R:|x|<1\right\},\qquad
\langle u,v\rangle,\qquad
\left\lfloor \frac{x}{2}\right\rfloor,\quad
\left\lceil \frac{x}{2}\right\rceil.
\]

## 5. Fractions, roots, and binomial coefficients
\[
\binom{n}{k},\qquad
\dfrac{1}{1+x},\qquad
\tfrac{1}{2},\qquad
\cfrac{1}{1+\cfrac{1}{1+x}}.
\]
\[
x^{\frac{1}{1+\frac{1}{n}}},\qquad
\sqrt[3]{a^3+b^3}.
\]

## 6. Accents, annotations, and boxes
\[
\overbrace{x_1+\cdots+x_n}^{\text{sum of terms}},\qquad
\underbrace{(x-a)(x-b)}_{\text{two factors}}.
\]
\[
\overline{AB},\quad \underline{xy},\quad
\boxed{a^2+b^2=c^2},\quad
\hat{x},\ \bar{x},\ \vec{v},\ \dot{x},\ \tilde{y},\ \widehat{ABC}.
\]

## 7. Operators and number systems
\[
\sum_{k=1}^{n}k,\quad
\prod_{j=1}^{m}j,\quad
\int_0^1 x^2\,dx,\quad
\iint_D f(x,y)\,dA,\quad
\oint_C \mathbf F\cdot d\mathbf r.
\]
\[
\lim_{n\to\infty}a_n,\qquad
\sup_{x\in S} f(x),\qquad
\max_{1\le i\le n} x_i,\qquad
\operatorname{rank}(A).
\]
\[
\mathrm{d}x,\qquad
\mathbb{R},\ \mathcal{F},\ \mathfrak{g},\ \mathbf{A},\ \boldsymbol{\alpha}.
\]

## 8. Spacing, dots, primes, and relations
\[
a\,b\;c\quad d\qquad e\!f,\qquad
x_1,x_2,\cdots,x_n\quad\ldots\quad
\begin{matrix}1\\\vdots\\n\end{matrix},\quad
\begin{matrix}1& &\\&\ddots&\\&&n\end{matrix}.
\]
\[
f'(x)+f''(x)+f^{(3)}(x),\qquad
n!,\qquad
a\equiv b\pmod m,\qquad
x\not\in A.
\]
\[
x\mapsto x^2,\qquad
a_n\xrightarrow[n\to\infty]{}0.
\]

## 9. Text, color, and inline math
\[
\text{If $x>0$, then $\sqrt{x^2}=x$; otherwise, $\sqrt{x^2}=|x|$.}
\qquad
\color{blue}{\text{blue }x^2}.
\]

Multi-line inline maths:  
The first inline line is \(a+b=c\), and the second is
\(x^2+y^2=z^2\), followed by \(e^{i\pi}+1=0\).

## 10. Maths inside a list
- First item: \( \sum_{k=1}^{n} k=\frac{n(n+1)}{2} \).
- Second item:
  \[
  \prod_{k=1}^{n} k=n!.
  \]

## 11. Maths in a blockquote
> Euler’s identity: \(e^{i\pi}+1=0\).  
> Its companion is \(\displaystyle \sum_{k=0}^{\infty}\frac{x^k}{k!}=e^x\).

## 12. Maths in a table
| Name | Expression |
|:---|:---|
| Gaussian integral | \( \int_{-\infty}^{\infty}e^{-x^2}\,dx=\sqrt{\pi} \) |
| Modular relation | \( 2^n\equiv 1\pmod 7 \) |
| Limit | \( \lim_{x\to 0}\frac{\sin x}{x}=1 \) |