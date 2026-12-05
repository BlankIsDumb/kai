Here is a full formatting torture test for your CLI renderer—covering inline styles, quotes, lists, narrow and wide tables, code blocks, and both inline and block LaTeX using the portal's syntax.

---

# Heading 1: CLI Renderer Stress Test
## Heading 2: Typography & Inline Elements
### Heading 3: Sub-sections & Edge Cases

Here is a paragraph mixing **bold text**, *italic text*, ***bold italic text***, ~~strikethrough~~, and `inline_code_snippets()` inside a sentence. What happens when `inline code has **asterisks** or $$math$$ inside it`? Or when a sentence has an external link like [ai.KMITL Portal](https://ai.kmitl.ac.th)?

> **Blockquote Test:** "Premature optimization is the root of all evil." — Donald Knuth
>
> > **Nested Blockquote:** Testing how your wrapper handles multi-level indentation and `inline_code` inside a quote block.

---

## 2. Lists & Task Items

1. **First ordered item** with a `config.json` reference.
2. **Second ordered item** with nested bullets:
   * Unordered sub-item A (`--flag-one`)
   * Unordered sub-item B with inline math: $$O(N \log N)$$
     * Deeply nested sub-item C
3. **Checklist / Task list:**
   - [x] Connect CLI wrapper to portal API
   - [x] Fix inline `backtick` and table rendering
   - [ ] Handle streaming LaTeX blocks gracefully

---

## 3. Tables (Narrow vs. Wide with Math & Code)

### Narrow Table (3 Columns)
| Symbol | LaTeX Syntax | Meaning |
| :--- | :---: | ---: |
| $$\rightarrow$$ | `\rightarrow` | Maps to / Redirects |
| $$\approx$$ | `\approx` | Approximately equal |
| $$\sum_{i=1}^{n}$$ | `\sum_{i=1}^{n}` | Summation |

### Wide Table (6 Columns + Mixed Formatting)
| Model ID | Tier | Price (In/Out) | Context | Complexity | Status |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `gemini-4-argon` | Legacy | $4 / $20 | 1M | $$\Theta(n^2)$$ | ~~Deprecated~~ (Dec 15) |
| `gemini-4-carbon` | **Flagship** | $4 / $20 | 1M | $$\mathcal{O}(n \log n)$$ | **Active Redirect** |
| `claude-fable-5-2` | *Surgical* | $3 / $15 | 200K | $$\Omega(n)$$ | Available |
| `gpt-6-2-sol` | Ultrafast | **$2 / $10** | 1.05M | $$\mathcal{O}(1)$$ | Available |

---

## 4. Math & LaTeX Rendering (Portal Format)

* **Inline Math (`$$...$$`):**
  The attention mechanism scales quadratically with sequence length $$L$$, where $$Attention(Q, K, V) = \text{softmax}\left(\frac{QK^T}{\sqrt{d_k}}\right)V$$ and $$d_k$$ is the head dimension. Also testing Greek letters: $$\alpha, \beta, \gamma, \Delta, \lambda, \pi$$ and arrows: $$A \Rightarrow B \leftrightarrow C$$.

* **Block Math (`\[ ... \]`):**
\[
\mathcal{L}_{\text{total}}(\theta) = -\frac{1}{N} \sum_{i=1}^{N} \log P(y_i \mid x_i; \theta) + \lambda \|\theta\|_2^2
\]

* **Matrix / Multi-line Block Math (`\[ ... \]`):**
\[
\mathbf{J}_f(\mathbf{x}) = \begin{bmatrix}
\frac{\partial f_1}{\partial x_1} & \cdots & \frac{\partial f_1}{\partial x_n} \\
\vdots & \ddots & \vdots \\
\frac{\partial f_m}{\partial x_1} & \cdots & \frac{\partial f_m}{\partial x_n}
\end{bmatrix}
\]

---

## 5. Code Blocks (Syntax Highlighting & Special Characters)

```python
import asyncio
from typing import AsyncGenerator

async def stream_subagent(prompt: str, timeout: float = 90.0) -> AsyncGenerator[str, None]:
    """Test docstring with `backticks` and $$math$$ inside a code block."""
    headers = {"Authorization": "Bearer $PORTAL_TOKEN", "Accept": "text/event-stream"}
    # Ensure regex doesn't accidentally mangle code comments -> like this!
    for attempt in range(1, 4):
        yield f"[Attempt {attempt}] Streaming response...\n"
        await asyncio.sleep(0.05)
```

```diff
--- a/cli_renderer.py
+++ b/cli_renderer.py
@@ -42,7 +42,8 @@ def format_inline(text: str) -> str:
-    return text
+    text = re.sub(r"\$\$(.+?)\$\$", render_latex_inline, text)
+    return style_backticks(text)
```

---

How did your terminal survive that? Let me know which parts rendered cleanly and which ones broke!