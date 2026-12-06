# Torture Test Level 1
## Torture Test Level 2
### Torture Test with `inline code` ###

---

**Bold** and *italics* and ***both*** and __underscores__.
snake_case_words and 2\*3\*4 and escaped \* and \_.
~~Strike through~~.

1. First
    * Nested level 2
        1. Nested level 3
    * Back to level 2 with a paragraph.
        
        This is a second paragraph for the list item, keeping the indentation consistent.
        And a lazy continuation line.
7. List starting at 7
1) 1) style list

- [x] Task
    - [ ] Nested task
        - [x] Deep nested task

> Blockquote with:
> 1. List item
> 2. Another item
>
>     ```
>     Code in blockquote
>     ```
>
>> Nested blockquote
>
> Lazy line here.

```
~~~
Fence test
```

````
```
Four backticks containing three
```
````

    Indented code block with 4 spaces
    Still indented.

```diff
+ Added line
- Removed line
```

```json
{"key": "value"}
```

Text with hard line break  
backslash line break \
<br>
Press <kbd>Ctrl</kbd>+C to copy.
E = mc<sup>2</sup>

<details><summary>Click to expand</summary>
Hidden content
</details>

| Header | Pipe \| Test | Emoji |
| :--- | :---: | ---: |
| `code|pipe` | | 😄 |
| Thai | ภาษาไทย | 👨‍👩‍👧‍👦 |
| 中文 | Very long cell text that might wrap depending on the renderer | ✋🏽 |

---

[Link](https://example.com) and <https://example.com>
[Reference][1]
![alt](https://example.com/a.png)
[^1]

[^1]: Footnote content.
[1]: https://example.com

***

___

https://very-long-url-that-does-not-contain-spaces-but-is-designed-to-test-word-wrapping-behavior-in-a-terminal-environment-that-might-struggle-with-continuous-strings.example.com

```mermaid
graph LR
    A["Start"] --> B["End"]
```