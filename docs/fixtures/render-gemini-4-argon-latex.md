Here is a brutal **LaTeX & `$`-Identification Torture Test**. It specifically targets regex greediness, false-positive currency `$` signs, shell variables, adjacent math spans, escaped `$` characters, and nested braces.

---

### 1. The Currency vs. Math Ambiguity Test (False Positive Traps)
*If your `$` parser is too eager, these sentences will get eaten as giant math blocks:*

* **Two prices in one line:** Gemini 4 Carbon costs **$4.00** per 1M input tokens and **$20.00** per 1M output tokens, while GPT-6.2 Sol is **$2** in and **$10** out.
* **Price right next to actual inline math:** At **$4** input and **$20** output, the cost function $$C(x) = 4x_{\text{in}} + 20x_{\text{out}}$$ scales linearly, meaning 500k tokens cost **$2.00** plus $$20 \times 0.5 = 10$$ dollars (**$12.00** total).
* **Standard single-dollar math mixed with currency:** What if a model outputs single-dollar math like $x^2 + y^2 = z^2$ right next to a price tag of $15.99 and another equation $E = mc^2$?
* **Ranges and adjacent dollar signs:** The per-task cost ranges from $1.01–$2.22 on Sol to $7.50/$15.00 on higher tiers.
* **Escaped dollar signs:** Inside text: \$100 is escaped, and inside math: $$C = \$4 \times N$$.

---

### 2. Regex Greediness Test (Multiple `$$...$$` on a Single Line)
*If a regex uses greedy `.*` instead of lazy `.*?`, it will merge everything from the first `$$` to the very last `$$` on the line:*

* **Three separate inline spans:** First span $$a_1 \rightarrow b_1$$, normal text in the middle with `inline_code`, second span $$a_2 \Rightarrow b_2$$, more normal **bold text**, and third span $$a_3 \iff b_3$$.
* **Back-to-back math with zero space:** $$f(x)$$$$g(x)$$ or separated only by a comma: $$\alpha$$, $$\beta$$, $$\gamma$$, $$\delta$$, $$\epsilon$$.
* **Math inside parentheses and quotes:** (see equation $$\Delta x \approx 0$$) and "quoted math $$\lambda \neq 0$$" followed by punctuation: $$\pi \approx 3.14159$$!

---

### 3. Shell Variables & Code vs. Math (`$VAR` Protection)
*Testing that `$HOME`, `$1`, and `$$` (PID in bash) inside backticks or code blocks don't trigger LaTeX parsing:*

* Inline backticks with single dollar: Run `export API_KEY=$PORTAL_KEY` and check `echo $PATH` or `awk '{print $1, $2}'`.
* Inline backticks with double dollar (Bash PID): What happens when inline code has `kill -9 $$` or `echo $$_TEMP_$$` inside single backticks?
* Math right next to shell code: The script `run.sh $1 $2` computes $$\sum_{i=1}^{n} x_i$$ in $$O(n)$$ time.

---

### 4. Weird & Heavy Inline LaTeX (`$$...$$`)
* **Deeply nested curly braces:** $$\frac{1}{1 + \frac{1}{1 + \frac{1}{x}}}$$ and $$\sqrt{1 + \sqrt{1 + \sqrt{x}}}$$.
* **Subscripts & Superscripts combo:** $$x_{i,j}^{(k+1)} = x_{i,j}^{(k)} - \eta \nabla L(x_{i,j}^{(k)})$$.
* **Set notation & escaped braces:** $$S = \{ x \in \mathbb{R}^n \mid \|x\|_2 \leq 1, \; x_i \neq 0 \}$$.
* **Logic, Calculus & Relations:** $$\forall \epsilon > 0, \; \exists \delta > 0 \text{ s.t. } 0 < |x - c| < \delta \implies |f(x) - L| < \epsilon$$.
* **Integrals, Limits & Infinity:** $$\lim_{n \to \infty} \left(1 + \frac{1}{n}\right)^n = e = \int_{0}^{\infty} e^{-t} \, dt$$.

---

### 5. Block Math Variations (`\[ ... \]`, `\( ... \)`, and Multi-line `$$`)

* **Single-line `\[ ... \]` block:**
\[ \hat{y} = \arg\max_{y \in \mathcal{Y}} \prod_{i=1}^{m} P(x_i \mid y) P(y) \]

* **Inline `\( ... \)` delimiter test:**
Sometimes models use `\( ... \)` for inline math like \( \alpha^2 + \beta^2 = \gamma^2 \) and \( f: A \to B \) in the same sentence as **$50**.

* **Multi-line `\[ ... \]` with alignment (`&` and `\\`):**
\[
\begin{aligned}
\nabla \cdot \mathbf{E} &= \frac{\rho}{\varepsilon_0} \\
\nabla \cdot \mathbf{B} &= 0 \\
\nabla \times \mathbf{E} &= -\frac{\partial \mathbf{B}}{\partial t}
\end{aligned}
\]

* **Piecewise function (`\begin{cases}`):**
\[
\text{ReLU}(x) = \begin{cases} 
x & \text{if } x > 0 \\
0 & \text{if } x \leq 0 
\end{cases}
\]

---

### 6. LaTeX & `$` Inside a Table
| Test Case | Raw Example | Math Expression | Price Check |
| :--- | :--- | :---: | ---: |
| Currency + Math | `$4` vs `$$4$$` | $$2^2 = 4$$ | $4.00 |
| Env Vars + Math | `$USER` & `$$` | $$\theta_0 \to \theta_1$$ | $10.50–$20.00 |
| Complex Inline | `\frac{a}{b}` | $$\frac{\partial \mathcal{L}}{\partial w_{ij}} \approx 0$$ | $0.002 |

---

How did the `$` detector and LaTeX parser hold up against those?