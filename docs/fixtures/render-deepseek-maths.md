The test content (also saved as `maths-torture-test.md` so you can compare file rendering against chat rendering):

# Maths Torture Test

## 1. `cases` — piecewise, 2 rows
\[ |x|=\begin{cases} x & x\ge 0 \\ -x & x<0 \end{cases} \]

## 2. `cases` — piecewise, 4 rows
\[
u(t)=\begin{cases}
0 & t<0\\
t^2 & 0\le t<1\\
2-t & 1\le t<2\\
3 & t\ge 2
\end{cases}
\]

## 3. `dcases` — display-style cases
\[
g(n)=\begin{dcases}
\frac{1}{n!} & n \text{ even}\\
\frac{1}{n^{2}} & n \text{ odd}
\end{dcases}
\]

## 4. `aligned` — several `&` columns
\[
\begin{aligned}
(a+b)^2 &= a^2 + 2ab + b^2 && \text{expand}\\
        &= a^2 + ab + ab + b^2 && \text{collect}\\
        &= a^2 + 2ab + b^2 && \checkmark
\end{aligned}
\]

## 5. `align*` — derivation
\begin{align*}
S_n &= \sum_{k=1}^{n} k\\
    &= \frac{n(n+1)}{2}\\
\Rightarrow\quad S_{100} &= 5050
\end{align*}

## 6. `gathered`
\[
\begin{gathered}
a = b + c\\
d = e + f\\
g = h + i
\end{gathered}
\]

## 7. `split`
\[
\begin{split}
\cos 2x &= \cos^{2}x - \sin^{2}x\\
        &= 1 - 2\sin^{2}x
\end{split}
\]

## 8. `\tag`
\[ e^{i\pi} + 1 = 0 \tag{Euler} \]

## 9. `matrix`
\[ \begin{matrix} 1 & 2 \\ 3 & 4 \end{matrix} \]

## 10. `pmatrix`
\[ \begin{pmatrix} a & b \\ c & d \end{pmatrix} \]

## 11. `bmatrix`
\[ \begin{bmatrix} 1 & 0 \\ 0 & 1 \end{bmatrix} \]

## 12. `Bmatrix`
\[ \begin{Bmatrix} x_1 \\ x_2 \\ x_3 \end{Bmatrix} \]

## 13. `vmatrix`
\[ \det A = \begin{vmatrix} a & b \\ c & d \end{vmatrix} = ad-bc \]

## 14. `Vmatrix`
\[ \|v\| = \begin{Vmatrix} v_1 \\ v_2 \end{Vmatrix} \]

## 15. `smallmatrix` — one inline matrix
The inverse is $$M^{-1}=\begin{smallmatrix} d & -b \\ -c & a \end{smallmatrix}/(ad-bc)$$ here.

## 16. `array` — column spec and `\hline`
\[
\begin{array}{c|c|c}
x & y & z\\ \hline
1 & 2 & 3\\
4 & 5 & 6
\end{array}
\]

## 17. `\left( \right)` and `\left. \right|`
\[ \left(\frac{a+b}{c}\right)^{n} \qquad \left.\frac{df}{dx}\right|_{x=0} \]

## 18. `\left\{ \right\}`, `\langle \rangle`, floor, ceiling
\[ \left\{\frac{p}{q}\in\mathbb{Q}\right\} \qquad \langle u,v\rangle \qquad \lfloor x\rfloor \qquad \lceil y\rceil \]

## 19. `\big \Big \bigg \Bigg`
\[ \big( x \big)\;\Big( x \Big)\;\bigg( x \bigg)\;\Bigg( x \Bigg) \]

## 20. `\binom \dfrac \tfrac \cfrac`
\[ \binom{n}{k}=\dfrac{n!}{k!(n-k)!} \qquad \tfrac{1}{2} \qquad \cfrac{1}{1+\cfrac{1}{1+\cfrac{1}{1+x}}} \]

## 21. Nested fractions in exponents, `\sqrt[3]{}`
\[ 2^{\frac{a}{b}} \cdot 3^{\frac{1}{2^{\frac{1}{2}}}} \cdot \sqrt[3]{x^{3}+y^{3}} \cdot \sqrt{\sqrt{z}} \]

## 22. `\overbrace` and `\underbrace` with labels
\[ \overbrace{a+b+\cdots+z}^{26} \qquad \underbrace{x\cdot x\cdots x}_{n\text{ factors}} \]

## 23. `\overline \underline \boxed \hat \bar \vec \dot \tilde \widehat`
\[ \overline{z}\quad\underline{u}\quad\boxed{E=mc^{2}}\quad\hat{a}\quad\bar{b}\quad\vec{v}\quad\dot{q}\quad\tilde{f}\quad\widehat{ABC} \]

## 24. Big operators with limits
\[ \sum_{n=1}^{\infty}\frac{1}{n^{2}} \quad \prod_{k=1}^{n}k \quad \int_0^1 x\,dx \quad \iint_D f\,dA \quad \oint_C \vec{F}\cdot d\vec{r} \quad \lim_{x\to 0}\frac{\sin x}{x} \quad \sup_n a_n \quad \max_{x\in[0,1]} f(x) \]

## 25. `\operatorname \mathrm \mathbb \mathcal \mathfrak \mathbf \boldsymbol`
\[ \operatorname{Res}(f,z_0) \quad \mathrm{d}x \quad \mathbb{R} \quad \mathcal{F} \quad \mathfrak{g} \quad \mathbf{v} \quad \boldsymbol{\theta} \]

## 26. Spacing and dots
\[ a\,b\;c\quad d\qquad e\!f \quad a_1,\ldots,a_n \quad a_1+\cdots+a_n \quad \vdots \quad \ddots \]

## 27. Primes, factorials, `\pmod`, `\equiv`, `\not\in`, `\mapsto`, `\xrightarrow`
\[ f'(x),\; f''(x),\; n!, \quad a\equiv b \pmod{p}, \quad 5\not\in\{1,2,3\}, \quad x\mapsto x^{2}, \quad A\xrightarrow{f} B \]

## 28. `\text` with nested `$...$`
\[ P(A\mid B)=\frac{P(A\cap B)}{P(B)} \qquad \text{provided $P(B)>0$, i.e. $B\neq\varnothing$} \]

## 29. `\color`
\[ {\color{red} a}+{\color{blue} b}={\color{green!50!black} c} \]

## 30. Multi-line inline maths
The identity $$e^{i\theta}
= \cos\theta + i\sin\theta$$ holds for all real $$\theta$$, hence $$|e^{i\theta}|=1$$ for every such $$\theta$$.

## 31. Maths inside a list
1. First the definition: $$F(x)=\int_0^x f(t)\,dt$$
2. Then the theorem: $$F'(x)=f(x)$$ almost everywhere.
   - A nested remark: if $$f\in L^{1}$$ then $$F$$ is absolutely continuous.

## 32. Maths inside a blockquote
> The Basel problem asks for
> \[ \sum_{n=1}^{\infty}\frac{1}{n^{2}}=\frac{\pi^{2}}{6}, \]
> equivalently $$\zeta(2)=\pi^{2}/6$$.

## 33. Maths inside a table
| Object | Definition | Value |
| --- | --- | --- |
| Mean | $$\bar{x}=\frac{1}{n}\sum_{i=1}^{n}x_i$$ | $$3.5$$ |
| Variance | $$\sigma^{2}=\frac{1}{n}\sum_{i=1}^{n}(x_i-\bar{x})^{2}$$ | $$\tfrac{5}{4}$$ |
| Integral | $$\int_0^1 x^{n}\,dx$$ | $$\frac{1}{n+1}$$ |