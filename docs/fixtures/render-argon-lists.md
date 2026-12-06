Haha, fair enough—a 7-column markdown table plus inline LaTeX is pretty much the worst-case stress test for a terminal renderer.

By the way, here is a **formatting quirk** you'll definitely want to know while fixing your CLI formatter:

1. **Why the LaTeX looked weird (`$$...$$`):**
   Some chat sites tell every model to use double-dollar signs (`$$like this$$`) for **inline** math, and `\[ \]` or `\( \)` for **block** math (which is backwards from standard Markdown where `$...$` is inline and `$$...$$` is a block).
   * If you use a standard terminal Markdown renderer (like Python's `rich` or Go's `glamour`), it will either choke on `$$` mid-sentence or try to break the line into a math block.
2. **Two easy fixes for your wrapper:**
   * **Prompt-level fix:** Have your CLI wrapper silently append a tiny system note to your messages (or the first turn), like:
     *"Note: Output is rendered in a terminal CLI. Use Unicode symbols (like -> or →) instead of LaTeX, keep tables narrow (max 3-4 columns) or use bulleted lists, and keep formatting terminal-friendly."*
   * **Parser-level fix:** Add a quick regex pass in your wrapper to convert common LaTeX symbols (`\rightarrow` → `→`, `\times` → `×`, etc.) and strip `$$`, plus style single backticks with a clean ANSI color instead of raw backticks.

Whenever you tweak your renderer and want me to spit out a specific formatting test (tables, nested code blocks, inline quotes, bullet lists, etc.) to see how it looks in your terminal, just say the word!