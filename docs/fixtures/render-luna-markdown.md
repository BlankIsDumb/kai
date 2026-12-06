Setext heading
=============

Another setext heading
---------------------

# ATX heading with closing hashes ###

## Heading with `inline code` ##

A paragraph with a hard break  
and another hard break\
plus an HTML break<br>right here.

snake_case_words, 2*3*4, **bold**text, ***both***, __underscores__, escaped \* and \_, ~~strike~~.

Code spans: `` `x` ``, ``a|b``, and ``  padded  ``.

Start at seven:

7. seventh
8. eighth
   1) first nested
   2) second nested
      - third level
      - another third-level item

1) Parent with a second paragraph.

   This is that second paragraph.

   Lazy continuation from the paragraph above
   - [x] Nested task
   - [ ] Another task
     1. [x] Deeper task
     2. [ ] Still deeper
        - [ ] Third level task

- Bullet with a lazy continuation
  that keeps flowing.
- Another bullet

~~~text
This is inside a tilde fence.
~~~

````markdown
A four-backtick fence can contain:
```text
not the end
```
````

    This is an indented code block.
    It keeps its indentation.

```diff
- removed line
+ added line
```

```json
{"ok": true, "count": 3}
```

Autolink: <https://example.com>  
Reference link: [text][1]  
Image: ![alt](https://example.com/a.png)  
Footnote reference[^1]

[1]: https://example.com "Reference title"

[^1]: A footnote definition.

| Left | Center | Right | Notes |
|:-----|:------:|------:|:------|
| A \| B | `x|y` |  | empty cell |
| 🙂 | สวัสดี | 中文 | 👩🏽‍💻 |
| A very long cell with lots of words to see how the renderer wraps this content in a narrow terminal window | middle | end | wide |

> A blockquote with a list:
>
> - quoted bullet
> - another bullet
>
> ```text
> quoted code
> ```
>
> > A nested blockquote
> >
> > > A deeper nested quote
>
> A line starting with `>` followed by a lazy continuation
> that stays in the quote.

---

***

___

A very long URL: https://example.com/path/to/a/resource/with/many/segments/and/a/particularly/long-query-string?first=alpha&second=beta&third=gamma&fourth=delta&fifth=epsilon&sixth=zeta&seventh=eta&eighth=theta

Emoji: 👍🏽 👨‍👩‍👧‍👦 👩‍👩‍👧‍👦 🧑🏿‍🚀

<details>
<summary>Expandable details</summary>

Hidden content with **formatting**, a list, and `code`.

</details>

<kbd>Ctrl</kbd> + C; superscript: x<sup>2</sup>

```mermaid
graph TD
  A["Start"] --> B["Render Markdown"]
  B --> C["Check output"]
```