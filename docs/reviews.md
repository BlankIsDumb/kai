# Reviews

Each `kai review` run uses one model and starts a new chat. The first message contains the brief, patch and
selected text files. The reviewer is asked for a complete review in its first answer.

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

## Choose the material

- `--repo <dir>` selects the Git repository containing the folder.
- `--path <pathspec>` narrows a Git scope. `--include <path>` adds working-tree context. Both can repeat and are
  relative to the `--repo` folder, or the current folder if you omit `--repo`.
- `--brief <file>` is required. Repeat it to amend earlier requirements with later briefs. `--guide <file>`
  gives the reviewer settled decisions, review focus and files to read. Use `-` for one brief or guide to read stdin.
- `--brief`, `--guide`, `--diff`, `--previous` and `--out` paths are relative to the current folder.
- `--diff-only` omits full copies of changed files. Explicit includes are still sent. Kai marks a new file as
  complete in the diff when its added text matches the selected file, treating CRLF and LF as equivalent.
  Kai omits the duplicate full copy by default.
- `--max-findings <n>` accepts 1–50 and defaults to 10.

Kai checks the inputs before sending. Briefs and guides must be readable, nonempty UTF-8 text. A diff must
contain a change and decode as UTF-8. A supplied patch needs a changed hunk or Git metadata for a rename,
copy, file creation, deletion or mode change. Kai refuses a diff consisting entirely of binary changes.
File deletions, renames, copies and mode changes count as reviewable changes even if Git adds a binary
marker. Each explicit include must be a readable regular UTF-8 text file. Binary and non-UTF-8 full copies
of changed files are skipped and named in the scope line.

### Round 2 and later

Pass an earlier Markdown report, JSON sidecar or review JSON from stdout using `--previous`. Each round
starts a new chat. The reviewer checks whether earlier findings are fixed, then reports new or still-open
findings. A kai result with a valid verdict supplies its round number. Other accepted reports start at
round 2.

The previous report must be readable, nonempty UTF-8 and at most 5 MB. A `.json` file must contain a JSON
object. Kai recognizes its JSON results by content regardless of the file extension and refuses one with no
valid verdict. A report with verdict `FAIL` can be used for the next round.

```sh
kai review --brief docs/spec.md --brief docs/fixes.md --staged --previous feature-review.json
```

## Automatic file requests

The reviewer can ask for missing paths in `needFiles`. Kai can send one file round in the same chat, with up
to 20 tracked UTF-8 text files, 64 KB per file and 160 KB total. Requests use the selected snapshot for commit,
range and staged reviews. Kai skips paths that look like secrets, files already sent in full and new files marked
complete in the diff. Larger text files can be passed up front with `--include`. Use `--no-auto-files` to disable
the round.

The updated review must come from the same chat and model. Kai must successfully read the saved messages
and match the updated answer. A summary created before that answer blocks the update if it covers the
original prompt or first answer, or if Kai couldn't identify the original prompt in the first read. The JSON
field `review.fileRound` records what happened.

| Value | Meaning |
|---|---|
| `none` | No files were requested, or automatic file requests were disabled. |
| `skipped` | No requested files could be sent, or the chat ID was unavailable. |
| `updated` | The file round returned a verified review. |
| `kept-first` | The file round could not replace the first review. A warning gives the reason. |
| `failed` | The file round failed and the first answer had no review. |

GPT 6.1 Sol charges $2 per million uncached input tokens, $0.10 per million cached input tokens and $10 per
million output tokens. A file round sent seconds after the first answer reads most of the chat from cache.
A second review round run hours later starts a new chat and pays full price.
[Measured prices and cache usage](API-NOTES.md#6-threads-and-message-history-verified-live-2026-11-23)

## Model and request flags

| Flag | What it does |
|---|---|
| `-m, --model <id>` | Set the requested model ID. |
| `-e, --effort <level>` | Set `low`, `medium` or `high` reasoning effort. |
| `-p, --profile <name>` | Select a profile. The default is `reviewer`. |
| `--max-cost <pct>` | Limit the first message's estimated share of the daily budget. |
| `--allow-swap` | Permit an Economy Mode model swap. |
| `--force` | Skip kai’s cost and quota guards. Site limits still apply. |
| `--max-input <chars>` | Refuse if the assembled prompt exceeds this many characters. |
| `--lock-wait <sec>` | Set the request lock wait. The default is 600 seconds. |
| `--no-lock` | Skip the request lock. |
| `--timeout <sec>` | Set the stream timeout. The default is 900 seconds per message. |
| `--json` | Print the result as JSON. |
| `--quiet` | Suppress normal stderr diagnostics. |

Kai checks cost once, before the first message. Web search is off for both messages.

## Big changes

There is no default prompt size cap. At 150,000 estimated tokens, kai warns before sending. The breakdown
counts the diff, full files, brief and guide, previous report and 8,000 tokens of fixed overhead. Use
`--max-input` to set a character limit for the assembled prompt. Kai sends the material in full or refuses it.

## Reports and exit codes

Kai renders an accepted fenced JSON review as Markdown. `--json` includes its redacted raw text in `text`.
If no review was accepted, `text` holds the latest nonempty redacted answer. Human mode prints that answer
before reporting the error. JSON includes `warnings`, the first message's `estimate`, and `review` with the
round, structured findings, `fileRound` and `requestedFiles` (each with a path, sent flag and reason).

`--out review.json` writes just the JSON sidecar. `--out review.md` writes the sidecar first and the Markdown
report second. Each write is independent. `outFiles` lists the paths written, and `out` is set when the
requested path was written. The sidecar includes `fileRound` among the review fields and an `error` field
that is null or contains a code and message. Without a review, the sidecar includes `text` and the Markdown
includes the error and redacted answer.

Ctrl-C returns 130 and preserves any review already accepted. With a review in hand, later failures are
warnings. The default `--fail-on fail` returns 10 for `FAIL`. Use `--fail-on issues` to include
`PASS WITH ISSUES`, or `--fail-on never` to leave the exit code unaffected by the verdict.

| Exit | Review outcome |
|---|---|
| 0 | A review was accepted and its verdict did not match `--fail-on`. |
| 1 | Invalid input, API or local error, or no valid review JSON. |
| 2 | Sign-in or authentication failed. |
| 3 | The first message was blocked by the local budget guard. |
| 4 | The site reported quota exhaustion before delivering a review. |
| 5 | A model swap was refused before sending, or the file round's answer came from a different model and there was no first review. |
| 6 | The answer was cut off and there was no earlier accepted review. |
| 7 | The site's protocol changed, or the file round's answer couldn't be verified and there was no first review. |
| 8 | A connection error stopped the run without a review. |
| 10 | The accepted verdict matched `--fail-on`. |
| 130 | The run was interrupted with Ctrl-C. |

```sh
kai review --brief docs/spec.md --json --out review.json --fail-on issues
```

## Agents

Use `--json` and check the exit code. Run one model per review. To compare models, run each model in
sequence with its own output path. The default request lock queues overlapping commands and holds through
accounting. Use `kai ask --stream-json` for incremental responses to one-off prompts.
