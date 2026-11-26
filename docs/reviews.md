# Reviews

Start with an implementation brief and a separate guide for settled decisions, review focus and files to read.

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
- `--path <pathspec>` narrows a Git scope and can repeat. `--include <path>` adds working-tree context and can repeat.
  Both are relative to the `--repo` folder, or the current folder if you omit `--repo`.
- `--brief <file>` is required. `--guide <file>` is optional. Use `-` for one brief or guide to read it from stdin.
  `--brief`, `--guide`, `--diff`, `--previous` and `--out` are relative to the current folder.
- `--diff-only` omits full files from the initial message.
- `--max-findings <n>` caps findings at 1–50. The default is 10.
- `--inline` puts review material in the message. Workspace mode uploads `brief.md`, optional `review-guide.md`,
  `changes.diff.txt`, an optional previous review and selected full files.

Repeat `--brief` to add a fix brief to the main brief. Later briefs amend earlier ones, and kai sends them together
as `brief.md`. The first brief identifies the review, so adding a fix brief can continue the same chat.

```sh
kai review --brief docs/briefs/feature.md --brief docs/briefs/feature-fixes.md
```

A reviewer can ask for missing context with `needFiles`. Kai can send up to 20 additional Git-tracked text files across
two extra file rounds in the same chat. Each file can be up to 64 KB and the run can send up to 160 KB of requested files.
Automatic requests read the selected commit or index with `--commit`, `--range` or `--staged`.
Use `--include` to add larger files or supported binary attachments explicitly in workspace mode.
Use `--no-auto-files` to skip automatic file fulfillment.

## Continue a review

Run the same repository and first brief again within 14 days to continue the review.

```text
$ kai review --brief docs/spec.md --staged
kai: review round 2, continuing chat CHAT_ID (use --fresh for a new review)
```

`--fresh` opens a new review. `--thread <chat>` selects an existing chat by ID or last-list number.
A stdin brief needs `--thread` to continue. `--previous <file>` attaches a Markdown or JSON review and
starts round 2 in a new chat by default.

```sh
kai review --brief docs/spec.md --staged --fresh
kai review --brief docs/spec.md --staged --previous feature-review.json
kai review --brief docs/spec.md --thread 2
```

## Model and request flags

| Flag | What it does |
|---|---|
| `-m, --model <id>` | Set the requested model ID. |
| `-e, --effort <level>` | Set `low`, `medium` or `high` reasoning effort. |
| `-p, --profile <name>` | Select a profile. The default is `reviewer`. |
| `--max-cost <pct>` | Cap the estimated percentage of daily budget per turn. |
| `--allow-swap` | Permit an Economy Mode model swap. |
| `--force` | Skip kai’s cost and quota guards. Site limits still apply. |
| `--max-input <chars>` | Cap the assembled prompt length. |
| `--max-tokens <n>` | Cap estimated review context at the chosen value, from 1,000 to 2,000,000 tokens. |
| `--lock-wait <sec>` | Set the request lock wait. The default is 600 seconds. |
| `--no-lock` | Skip the request lock. |
| `--timeout <sec>` | Set the stream timeout. The default is 900 seconds. |

Review turns run with web search off.

## Reports and exit codes

The reviewer replies with a fenced JSON block. Kai renders it as Markdown for the terminal and `--out review.md`.
Kai shows the raw reply if the block is missing or invalid. `--json` keeps the raw reply in `text` and adds a `review`
object with `json` (`ok`, `missing` or `invalid`), `round`, `requirements`, `unrequested`, `findings`,
`previous`, `nits` and `requestedFiles`. Each requested file has a `path`, `sent` flag and `reason`.
Kai drops malformed list entries. Structured lists are null if the block is missing or invalid.

`--out review.md` also writes `review.json` next to it. The sidecar contains the review fields plus `verdict`, `model`,
`threadId` and `usage`. `--out review.json` writes the sidecar alone. JSON results include `warnings[]`.
Saved reports include large-review and follow-up refusal warnings when present. They list requested files and their skip reasons.

`--fail-on fail` is the default and returns exit 10 for `FAIL`. `--fail-on issues` returns exit 10 for `FAIL`
or `PASS WITH ISSUES`. `--fail-on never` leaves the exit code unaffected by the verdict.
Other request failures use the regular exit codes. [Exit codes](commands.md#exit-codes)

```sh
kai review --brief docs/spec.md --json --out review.json --fail-on issues
```

## Big changes

`--inline` pastes review text into one message and avoids upload limits. It still applies the 5 MB per-file cap
to `--previous`. In workspace mode, kai stages review material over several messages when it exceeds 10 files.
A staged review can cost more. New files are sent once inside the diff when it holds their full text, unless you
also pass them with `--include`. [Upload limits](limits.md#site-upload-limits)

Kai has no default review-context cap. At 150,000 estimated tokens it warns before uploading or staging.
The warning lists the diff, full files, brief and guide, any previous review, chat so far and 8,000 tokens of
fixed overhead. The estimate includes context from `--thread` and automatic continuation.
Use `--max-tokens` to refuse an initial review above an explicit limit, or `--max-input` to limit prompt characters.

```sh
kai review --brief docs/spec.md --inline
kai review --brief docs/spec.md --max-tokens 200000
```

Kai asks for a complete verdict immediately on big reviews. A later size or budget refusal keeps the latest
complete review from this run when one exists. Kai warns about the skipped request and applies `--fail-on` to
the kept verdict. If the reviewer only asked for files, kai reports the refusal and the cost so far when known.

Kai sends only the new message. Each sent follow-up can count the whole chat again for billing and context.
A Luna follow-up seconds later got a cache discount of about 1/8 of the uncached rate for the cached part
on 2026-11-24. A Sol round 2 three hours later on 2026-11-25 got no cache discount and cost about as much as round 1.
Pass likely files up front with `--include` to save the extra turn in either case. [API notes](API-NOTES.md#25-uploads-go-into-the-models-workspace-verified-live-2026-11-24)

## Agents

Use `--json` and check the exit code. Prefer `-p reviewer` for review workloads. Run one request at a time.
The default lock queues overlapping requests from other processes. For incremental responses, `kai ask --stream-json`
emits NDJSON and ends with a result event.

`TRUNCATED` means the result contains what the model produced before reaching its output limit. `BUDGET` means kai
refused a turn before sending it. Check the estimate and remaining quota before retrying.
A Claude Code skill for agent reviews exists in the author's setup.
