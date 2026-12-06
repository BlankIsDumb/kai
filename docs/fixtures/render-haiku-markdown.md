Setext H1
=========

Setext H2
---------

# ATX with closing hashes ##

### Heading with `inline code` ###

Paragraph with snake_case_words, 2*3*4, **bold**text, ***both***, __underscores__, escaped \* and \_, and ~~strike~~.

1. Ordered top
   - Bullet level 2
     1) Paren level 3
     2) Second paren item
   - Another level 2

     Second paragraph inside the level 2 item.
2. Item two
   lazy continuation line
continued lazily without indent

Next list starts at seven:

7. Starts at seven
8. Eight
- [ ] task unchecked
  - [x] nested task done
    - [ ] deep nested task

Code spans: `` `x` `` and `a | b` and `  padded  `.

~~~
tilde fence
~~~

````markdown
```js
console.log("nested fence");
```
````

Indented code block:

    four space indented
    code block

```diff
- old line
+ new line
```

```json
{"key": "value", "n": 2, "nested": {"ok": true}}
```

Hard breaks:
line one  
line two\
line three

<br> HTML break. <kbd>Ctrl</kbd>+<kbd>C</kbd>, E = mc<sup>2</sup>

<details>
<summary>Click to expand</summary>

Hidden **markdown** content.

</details>

Links: <https://example.com>, [text][1], ![alt](https://example.com/a.png), footnote[^1].

[1]: https://example.com/ref "Ref title"
[^1]: Footnote body.

| Left | Center | Right |
|:-----|:------:|------:|
| a \| b | `x \| y` | |
| empty | | cell |
| 😀 ภาษาไทย | 中文字符 | very long cell content that keeps going and going to test wrapping behavior in the terminal renderer width |

> Quote with list:
> - item A
> - item B
>
> ```python
> print("quoted")
> ```

> Outer
> > Nested quote
> > > Deeper

> Start of quote
lazy continuation line

---

***

___

Long URL: https://example.com/a/very/long/path/that/keeps/going/for/a/while/segment-after-segment/another-segment/yet-another-segment/final?query=alpha&beta=gamma&delta=epsilon

Emoji: 👍🏽 👨‍👩‍👧‍👦 🏳️‍🌈 🧑🏻‍💻

```mermaid
flowchart TD
  A["Start"] --> B["Done"]
```
