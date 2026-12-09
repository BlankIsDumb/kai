# Checks

Use `kai check` before implementing a plan or coder brief. It checks the documents against the working tree
and reports incorrect claims about the code, missing cases, contradictions and ambiguous instructions.

```sh
kai check plan.md brief.md --guide settled.md --repo ./project --out check.md
kai check plan.md --previous check.json --json
kai check plan.md --max-cost 0 --json
```

| Argument or option | Meaning |
|---|---|
| `<document...>` | One or more UTF-8 documents in reading order. Use `-` for piped input. |
| `--guide <file>` | Settled decisions and focus areas. Either the guide or one document can use stdin. |
| `--repo <dir>` | Use the Git work tree containing this directory. Defaults to the current directory. |
| `--include <path>` | Send a file up front. Repeatable, relative to `--repo` or the current directory. Explicit includes can follow links and refer to files outside the work tree. |
| `--no-named-files` | Skip automatic attachments from document and guide mentions. |
| `--rounds <n>` | Maximum follow-ups, from 0 to 20. Default 6. |
| `--previous <file>` | Compare against an earlier check report or JSON result. Starts a new chat. |
| `--max-findings <n>` | Keep 1 to 50 findings. Default 20. |
| `--out <file>` | Save Markdown and a JSON sidecar with the same basename. A `.json` path writes JSON only. |
| `--fail-on <level>` | `not-ready` gives exit 10 for NOT READY. `notes` also includes READY WITH NOTES. `never` disables verdict-based failure. |
| `-m`, `-e`, `-p` | Select model, effort and profile. The default profile is `reviewer`. |
| `--max-cost <pct>` | Cap estimated spend as a percentage of a day's allowance. Zero gives a dry run unless forced. |
| `--allow-swap` | Allow Economy Mode to substitute a model. |
| `--timeout <sec>` | Timeout for each answer. Default 900 seconds. |
| `--max-input <chars>` | Cap the posted first message. There is no default. |
| `--lock-wait <sec>`, `--no-lock` | Control the request lock. The default wait is 600 seconds. |
| `--force` | Bypass the initial budget guard and lift the follow-up allowance. |
| `--json`, `--quiet` | Emit the structured result or suppress stderr diagnostics. |

Document, guide, previous report and output paths resolve from the current directory.

## What the model sees

The first message contains the documents, an optional guide and previous check, a repository map and any
attached files. The map includes tracked files and untracked files Git does not ignore. It switches to
folder summaries when the file list is too large. Paths match exactly. Automatic reads refuse links,
secret-named files and binary data. Web search is disabled.

The model can request a whole file, a line range, a literal text search within the repository or a folder
listing. Large requests can be refused, or a search or listing can be shortened to fit. Requests use the
file list from the start of the run and read current working-tree content. The report gives the outcome
for every request from an accepted answer.

## Cost, time and completion

The first message is separate from the request allowance. Follow-ups get at most $0.70 times the remaining
fraction of today's quota, with a $0.40 minimum. For example, 80% remaining gives $0.56. The remaining balance
in both quota pots, context size and round count also limit requests. `--force` removes the allowance while
the quota pots and size limits still apply to follow-ups. kai may send one final-only message above the
allowance if the pots and context can cover it. The reserve is estimated because the model controls its output
length. Each round reads the conversation again and produces an answer, so a check can take several times as
long as a review.

With `--json`, the top-level `verdict` and `check.complete` indicate the outcome. The `check` object also
contains the latest JSON parse status, findings, previous-round assessments, unchecked items, requests,
first-message details and the allowance. `check.sends` counts attempted messages. `usage` holds exact site
figures where available and `cost` records the measured quota change. An incomplete check retains accepted
provisional findings. A verified final answer supplies the complete replacement list.

| Exit | Meaning |
|---|---|
| 0 | Complete and the verdict did not match the selected failure level. |
| 1 | Usage or API error, lost lock, or a check that finished without a final answer. |
| 2 | Authentication failed or the sign-in changed. |
| 3 | Dry run or budget refusal. |
| 4–8 | Site quota refusal, model swap, truncation, failed transcript verification, or network error, respectively. |
| 10 | Complete and the verdict matched `--fail-on`. |
| 130 | Interrupted, including an interruption while measuring a completed check. |

## Using findings in an agent

Verify every finding against the code and the document it refers to. `verified` means kai found the quote in
material it sent. `moved` has the same evidence with a corrected line number. A quote match establishes
where the text came from. The finding's reasoning still needs checking. Prioritize findings marked
`not found`, `not sent` or `no file` for verification. `none` means there was no usable quote to compare.
