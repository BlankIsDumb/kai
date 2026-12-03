# Reviews

`kai review` checks a change against a brief and returns a structured review.
- **One model per run.** Each run starts a new chat with the `reviewer` profile unless you choose another.
- **One message carries everything:** the brief, the guide, the diff and the full changed files, pasted inline.
- **A complete review in the first answer.** If the reviewer asks for more files, kai sends them once (the file
  round), and the review is replaced only if kai can verify the new answer.
- **One cost check, before anything is sent.** After the first message goes out, kai doesn't refuse on its own, and
  it keeps a review it has paid for.

The reviewer sees only what kai sends. It can't browse the repository or run code. Treat its findings as claims to
check against the code.

```sh
kai review --repo ../my-app --brief docs/feature.md --guide docs/feature-review.md --base HEAD --include src/review-context.ts --json --out feature-review.md
```

## Choose a scope

Choose one scope per run.

| Flag | Scope |
|---|---|
| `--base <git-ref>` | Working-tree changes against the ref, including untracked files. The default is `HEAD`. |
| `--commit <sha>` | The change introduced by one commit, including a root commit. |
| `--range <a>..<b>` | Changes between two commits. Full files come from `b`. |
| `--staged` | Staged changes and full files from the index. |
| `--diff <patch-file>` | A supplied patch. |

```sh
kai review --brief docs/spec.md --range a..b
kai review --brief docs/spec.md --commit HEAD
kai review --brief docs/spec.md --staged --path src/
```

`--path <pathspec>` narrows a Git scope. It can repeat. Use it to review part of a change, not to make a review
smaller.

## Choose the material

- **`--brief <file>`** is required. Repeat it to amend earlier requirements with later briefs, such as a fix brief
  after the main brief.
- **`--guide <file>`** gives the reviewer settled decisions, review focus and files to read. Use `-` for one brief or
  guide to read stdin.
- **`--include <path>`** adds context the change depends on, such as callers or a base class. It can repeat. This is
  the best way to avoid findings based on code the reviewer couldn't see. kai reads includes from the working tree,
  also with `--commit`, `--range` and `--staged`.
- **`--repo <dir>`** selects the Git repository containing the folder. `--path` and `--include` are relative to that
  folder, or to the current folder if you omit `--repo`. `--brief`, `--guide`, `--diff`, `--previous` and `--out`
  are relative to the current folder.
- **`--diff-only`** leaves out the full copies of changed files. Includes are still sent.
- **`--max-findings <n>`** accepts 1–50. The default is 10.

**New files are sent once.** When a new file's whole text is in the diff, kai doesn't send it again as a full file
and tells the reviewer so. kai compares the text itself, ignoring CRLF versus LF and a leading UTF-8 byte-order mark.
A patch whose text differs from the file on disk gets the full copy too.

**Binary and non-UTF-8 changed files** are left out and named at the end of the scope line the reviewer sees, for
example `Not included: logo.png (binary), notes.txt (not UTF-8).`

## What kai refuses before sending

kai checks the material first. A refusal exits with code 1 (`USAGE`). Nothing is sent and nothing is charged.

| Input | Refused when | Message |
|---|---|---|
| Brief or guide | it's empty | `The brief is empty.` or `The guide is empty.` |
| Any input file | it isn't valid UTF-8 | `<path> isn't valid UTF-8 text; kai review sends text only.` |
| The diff | it's empty | `Nothing to review.` |
| | it isn't valid UTF-8 | `The diff isn't valid UTF-8 text.` |
| | every change in it is binary | `The diff has only binary changes; kai review sends text only.` |
| `--diff <file>` | it changes nothing: no added or removed line, and no rename, copy, new file, deletion or mode change | `--diff <file> doesn't look like a patch with changes.` |
| `--include <path>` | it can't be read | `Could not read --include <path>.` |
| | it's a folder | `--include <path> is a directory.` |
| | it's binary | `--include <path> is binary; kai review sends text only.` |
| `--previous <file>` | see [Round 2 and later](#round-2-and-later) | |
| `--max-input <chars>` | the message is longer | `Input has <n> characters (limit <max>).` |

A deletion, rename, copy or mode change counts as a real change, even for a binary file.

## The file round

The reviewer can list missing paths in `needFiles`. kai then sends one more message in the same chat with those
files, and asks for the complete updated review.
- **At most one file round per run.** Paths the reviewer asks for after that are listed as `no more file rounds`.
- **Limits:** tracked text files only, up to 20 files, 64 KB per file and 160 KB in all.
- **Snapshot:** with `--commit`, `--range` or `--staged`, kai sends the file from that snapshot.
- **Skipped paths:** files that look like secrets, files already sent, and new files complete in the diff.
- **`--no-auto-files`** turns the file round off.

**When the updated review counts.** It replaces the first review only if kai can confirm all of these from the chat:
- it's in the same chat;
- it came from the same model;
- kai could read the chat's saved messages and find the new answer there;
- the site hadn't summarized the start of the chat before the new answer began. Long chats can be summarized, and a
  summarized chat no longer shows the reviewer the original material.

Otherwise the first review stands, and a warning says why.

`review.fileRound` in the JSON result says what happened:

| Value | Meaning |
|---|---|
| `none` | No files were requested, or `--no-auto-files` was set. |
| `skipped` | None of the requested files could be sent, or the site didn't report a chat ID. |
| `updated` | The file round's answer replaced the first review. |
| `kept-first` | The file round didn't complete. The first review stands, and a warning gives the reason. |
| `failed` | The first answer only asked for files, and the file round failed. There's no review. |

`review.requestedFiles` lists each requested path with `sent` and a `reason` when it wasn't sent, for example
`looks like a secret`, `not tracked`, `binary`, `not UTF-8 text`, `a new file; complete in the diff`, or a size limit
such as `run limit reached; add it with --include`. Pass large text files up front with `--include`.

## Round 2 and later

After fixing the findings, run another round. The reviewer first marks each earlier finding as `fixed`, `not fixed`
or `partial` in `review.previous`, then reports new or still-open problems.

**Every round starts a new chat.** kai pastes the earlier report into the message, together with the current diff and
files. The reviewer doesn't see the earlier chat, only what its report says.

```sh
kai review --brief docs/spec.md --guide docs/spec-review.md --out review-1.md
kai review --brief docs/spec.md --brief docs/fixes.md --guide docs/spec-review-2.md --previous review-1.json --out review-2.md
```

- **Pass the earlier report with `--previous`.** The best input is the `.json` file that `--out` wrote. Saved `--json`
  output and Markdown reports work too.
- **Pass the briefs again,** with the fix brief after the main brief.
- **Say in the guide what changed,** for example which findings you fixed and which you judged not real.
- **Choose the scope for what you want reviewed.** If you committed the first round's change, `--base HEAD` shows only
  the fixes. To review the whole change with its fixes, use `--range <before>..HEAD` or `--base <before>`.

kai reads the round number from its own JSON reports and adds 1. It recognizes them by content, whatever the file
extension. Any other report counts as round 1, so the new run is round 2.

kai refuses a previous report that:
- can't be read, is empty, isn't valid UTF-8 or is over 5 MB;
- has a `.json` extension but isn't valid JSON or isn't a JSON object;
- is a kai result with no review (`--previous <file> is a failed kai run with no review.`). Use the last run that
  produced a review. A `FAIL` review is fine.

## Cost and time

kai checks the cost once, before the first message. The budget guard refuses a review whose estimate is above what's
left of the daily budget, or above `--max-cost`. Nothing is sent then. [Limits](limits.md#quota)

**kai's estimate reads low for reviews.** It doesn't price the model's output, and a review writes a lot of it. Two
measured reviews cost about twice the estimate: 28.7% of the day against an estimated 14.7%, and 54% against
26.7% with a file round. Plan for about twice the estimate.

GPT 6.1 Sol, the `reviewer` profile's model, charges:
- $2 per million uncached input tokens;
- $0.10 per million cached input tokens;
- $10 per million output tokens, reasoning included.

The daily budget behaves like about $1. Measured Sol reviews at `high` effort:

| Review | Cost | Share of the day |
|---|---|---|
| A few small files | $0.01–0.02 | 1–2% |
| About 70k tokens of input | about $0.29 | about 29% |
| About 155k tokens of input, first message | about $0.42 | about 42% |
| Its file round, seconds later | about $0.12 | about 12% |

A file round sent seconds after the first answer reads most of the chat from cache. A round 2 is a new chat, so it
costs about as much as the first round. [API notes](API-NOTES.md#6-threads-and-message-history-verified-live-2026-11-23)

**A review usually takes 2–8 minutes,** longer with a file round. `--timeout` applies to each message. The default is
900 seconds.

## Model and request flags

| Flag | What it does |
|---|---|
| `-m, --model <id>` | Set the requested model ID. |
| `-e, --effort <level>` | Set `low`, `medium` or `high` reasoning effort. |
| `-p, --profile <name>` | Select a profile. The default is `reviewer`. |
| `--max-cost <pct>` | Cap the first message's estimated share of the daily budget. |
| `--allow-swap` | Permit an Economy Mode model swap. |
| `--force` | Skip kai's cost and quota guards. Site limits still apply. |
| `--max-input <chars>` | Refuse if the message would be longer than this. There's no limit by default. |
| `--lock-wait <sec>` | Set the request lock wait. The default is 600 seconds. |
| `--no-lock` | Skip the request lock. |
| `--timeout <sec>` | Set the stream timeout for each message. The default is 900 seconds. |
| `--json` | Print the result as JSON. |
| `--quiet` | Suppress normal stderr diagnostics. |

Web search is off for reviews.

## Big changes

There's no size limit. At 150,000 estimated tokens or more, kai warns before sending, with a breakdown: the diff, the
full files, the brief and guide, the previous report, and 8,000 tokens of fixed overhead. kai sends the material in
full or refuses it with `--max-input`; it never trims it.

## Reports

kai renders an accepted review as Markdown on stdout. With `--json`, the result includes:
- `verdict`, and `review` with `round`, `requirements`, `unrequested`, `findings`, `previous`, `nits`, `fileRound`
  and `requestedFiles`;
- `text`: the redacted raw answer. If no review was accepted, it holds the latest answer instead, and human mode
  prints it before the error;
- `usage`: the tokens and USD of both messages together. `usage.usd` is `null` if either message's charge is unknown;
- `cost`: the measured share of the daily (`dailyPct`) and site-bar (`combinedPct`) budgets, or `null` if kai couldn't
  measure it;
- `estimate`: kai's estimate for the first message;
- `threadId`, `warnings`, `error`, `out` and `outFiles`.

`--out review.md` writes `review.json` first, then `review.md`. Each write is independent, so one can succeed when
the other fails. `--out review.json` writes only the JSON file. `outFiles` lists every file written, and `out` is set
when the path you gave was written. The JSON file holds the review fields, `verdict`, `model`, `threadId`, `usage`,
`error` and any `warnings`, plus `text` when there's no review. Without a review, the Markdown file shows the error
and the answer.

## Exit codes

Once kai has a review, later failures are only warnings, so the exit is 0 or 10. Ctrl-C returns 130 and keeps any
review already accepted. The default `--fail-on fail` returns 10 for `FAIL`. Use `--fail-on issues` to include
`PASS WITH ISSUES`, or `--fail-on never` to leave the exit code unaffected by the verdict.

| Exit | Review outcome |
|---|---|
| 0 | A review was accepted, and its verdict didn't match `--fail-on`. |
| 1 | A refused input, a busy lock, an API or local error, or no valid review: the answer had no valid review JSON, or the reviewer only asked for files and none could be sent. |
| 2 | Sign-in failed, or the sign-in changed during the run. |
| 3 | The budget guard refused the review before sending. |
| 4 | The site reported quota exhaustion before a review arrived. |
| 5 | A model swap was refused before sending, or the file round's answer came from a different model and there was no first review. |
| 6 | The answer was cut off, and there was no review. |
| 7 | The site's protocol changed, or the file round's answer couldn't be verified and there was no first review. |
| 8 | A connection error stopped the run before a review arrived. |
| 10 | The accepted verdict matched `--fail-on`. |
| 130 | The run was interrupted with Ctrl-C. |

```sh
kai review --brief docs/spec.md --json --out review.json --fail-on issues
```

## Agents

Use `--json`, save the report with `--out`, and check the exit code. Run one model per review. To compare models,
run each model after the previous run finishes, with its own `--out` path. Overlapping kai commands wait for the
request lock, which a review holds until it has measured its cost.
