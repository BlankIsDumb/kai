# Terminal Renderer Test

Markdown rendering is the process of converting plain text with lightweight syntax into formatted output that a terminal or browser can display correctly. A good renderer needs to handle many block and inline elements at once, including headings, paragraphs with long wrapped lines, nested lists, ordered lists, tables with varying cell widths, fenced code blocks that must not wrap or reflow, and inline mathematics such as $$f(x) \to 0$$ within running text. It also needs to keep punctuation and currency symbols intact, so that amounts like $0.40 and $1.20 are not mistaken for the start of a math expression. Finally, it must handle non-Latin scripts, such as Thai, which uses combining vowel and tone marks that can break naive width calculations. Testing all of these elements together in one response helps reveal whether the renderer preserves structure, alignment, and character encoding across the full range of common output.

- Block elements
  - Headings and paragraphs
  - Lists and tables
    - Nested items at the third level
- Inline elements
  - Code spans such as `ls -la`
  - Math such as $x \to \infty$

1. Install the dependencies
2. Run the test suite
3. Review the rendered output

| Language | Typing | Primary use | Notable trade-off |
|---|---|---|---|
| Python | Dynamic, strong | Data science, scripting, automation, and rapid prototyping across many domains | Slower execution speed than compiled languages, and runtime errors can surface late |
| Go | Static, strong | Cloud services, networking, and concurrent backend systems | Less expressive type system and more verbose error handling |
| Rust | Static, strong | Systems programming, embedded software, and memory-safe performance-critical code | Steeper learning curve due to the borrow checker |

```shell
find /var/log/myapp -type f -name "*.log" -mtime +30 -exec gzip -9 {} \; && tar -czf /backup/archive_$(date +%Y%m%d).tar.gz /var/log/myapp && echo "Archive complete"
```

The coffee shop sells a small latte for $0.40 more than a drip coffee, and a large pastry costs $1.20.

สวัสดีครับ นี่คือประโยคภาษาไทยสำหรับทดสอบการแสดงผลตัวอักษร