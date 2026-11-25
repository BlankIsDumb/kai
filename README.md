# kai

An unofficial command-line client for [ai.KMITL](https://ai.kmitl.ac.th), the KMITL AI chat. Site updates can break it. Start with `kai doctor` when something stops working.

**kai is not made, endorsed or supported by KMITL or KDMC.** It talks to the site the way the web app does, with your own account and quota.

- **Use your own KMITL account.** The site allows individual use only, so don't share credentials or sessions.
- **Follow the site's rules:** educational and personal use, and the weekly quota.
- **Credentials stay on your machine,** in the OS keychain only if you choose `--save`. kai sends them only to KMITL's own sign-in page.
- **Report problems with kai here, not to KDMC.** Report security issues in the site itself privately to kdmc@kmitl.ac.th.

## Install

Use Node.js 22.13 or newer on Windows 11 or macOS. In the repository, run:

```sh
npm install
npm run build
npm link
```

On either platform, run `kai login --save` in a terminal and enter your university username and password. `--save` uses Windows Credential Manager or macOS Keychain. For a changed SSO page, try `kai login --browser --headed --save` with Chrome, Edge or Playwright Chromium available.

Headless environments can supply both `KAI_USERNAME` and `KAI_PASSWORD`. They override saved credentials. Environment variables are less safe because child processes inherit them. `KAI_HOME` overrides the config and data directories.

## Commands

| Example | What it does |
|---|---|
| `kai login --save` | Sign in and remember credentials. |
| `kai logout --forget` | Clear the local session and remove saved credentials. |
| `kai status --json` | Show session expiry, credential availability and local paths. |
| `kai quota` | Show daily and combined weekly quota and Economy Mode. |
| `kai models --sort cost` | Show supported models, estimates and historical cost multipliers. |
| `kai list`, `kai list --more`, `kai list --search physics` | List recent chats, show the next page or search by title. |
| `kai show 2`, `kai show 2 --history 4 --full` | Print chat history or show the last four messages in full. |
| `kai files 2 --json` | List a chat’s workspace files, with optional JSON output. |
| `kai pull 2`, `kai pull 2 --all --to output` | Save files from the last answer, named paths, or the whole workspace. |
| `kai chat` | Open a new interactive chat with the config defaults. |
| `kai chat --model claude-opus-5-5 --effort high` | Start a chat with the selected model and effort. |
| `kai chat --profile cheap --web` | Start a chat with the cheap profile and web search. |
| `kai chat --select 2` | Open chat #2 from the last list. |
| `kai chat --select CHAT_ID --history 4 --full` | Open a chat by id and show its last four messages in full. |
| `kai ask "Explain this file" -f src/cli.ts --max-cost 2` | Stream a prompt with one text attachment and cap estimated daily cost. |
| `kai ask --thread THREAD_ID --pull output "Update the notes"` | Continue a thread and download files written by the model. |
| `kai ask --thread 2 "and now in Thai?"` | Continue chat #2 from the last list. |
| `kai review --brief docs/briefs/phase-1.md --base HEAD --out review.md` | Review a Git patch against its brief and save Markdown. |
| `kai config get defaults.model` | Read a setting. |
| `kai config set defaults.effort high` | Update a setting. |
| `kai config list` | Show effective defaults and profiles. |
| `kai doctor --rediscover` | Run diagnostics and refresh server-function discovery. |

`kai ask` reads stdin when the prompt is omitted or `-`. Use `--thread` to continue a conversation and `--web` to enable search. `--force` skips kai's estimated cost guard and local quota check. The site's own limits still apply. `--no-lock` skips the request lock.

Chat numbers refer to the last `kai list` and expire after 24 hours.

## Inside the chat

| Command | What it does |
|---|---|
| `/help [command]` | Show commands and keys, or get detailed help for a command such as `/help pull`. |
| `/attach [paths…]` | Stage local files or tracked folders, or list what’s staged. |
| `/detach <path>` or `/detach --all` | Remove a staged path or clear the staging list. |
| `/files` | List the chat’s workspace files. |
| `/pull [--to <dir>] [paths…]` | Save the last answer’s files or the latest versions of named paths. |
| `/autopull [on/off]` | Show or save the automatic download setting. |
| `/model [id]` | Show model estimates or select a model by id or unique substring. |
| `/effort [low, medium, high]` | Show or change reasoning effort. |
| `/web [on, off]` | Toggle or set web search. |
| `/quota` | Refresh quota and show Economy Mode. |
| `/cost` | Show session spending and refresh the remaining daily budget. |
| `/history [n]` | Show the last n messages in this chat (default 10). |
| `/list`, `/list --more`, `/list --search <text>` | List, page through, or search chats. |
| `/select <chat>` | Switch chats by id or recent list number. |
| `/new` | Start a new chat in the same session. |
| `/exit`, `/quit` | Leave chat and print the session total. |

Enter sends. End a line with one `\` to continue on the next line. Ctrl-C stops an answer or clears the input.
Ctrl-D or two Ctrl-C presses at an empty prompt exit. Up and Down recall input during the session, and Tab
completes slash commands, model ids and paths after `@`, `/attach` or `/detach`. Use `//` to send a literal leading slash.
Mention a file with `@src/cli.ts` or `@"notes with spaces.md"` to attach it directly. A folder expands to at most 10 Git-tracked files.

Multi-line pastes appear as `[Pasted text #k …]` and expand when you press Enter to send. Model, effort and web
settings apply only to this session.

The request lock is taken per message, so agents' `kai ask` calls can run between your messages.

## Files

Uploads go into the chat’s workspace for the model to read as needed. The site accepts at most 10 files per message and limits each upload to 5 MB.
Text files whose extensions the site does not recognize get a `.txt` suffix. Images, PDF, DOCX and XLSX can also be uploaded.

`kai ask --file <path>` uploads files. Add `--inline` to paste text attachments into the prompt.

Pulls default to `./kai-files/<chat>/` and preserve workspace paths. Existing files are kept, with new copies
named `file (2).ext`, `file (3).ext` and so on. Use `--to <dir>` to pick a destination.
`/autopull on` saves the preference for future interactive chats. `kai ask` still requires `--pull <dir>`.

## Reviews

Start a review with an implementation brief and a separate guide for settled decisions, review focus and files to read.

```sh
kai review --repo ../my-app --brief docs/feature.md --guide docs/feature-review.md --base HEAD --include src/review-context.ts --json --out feature-review.md
```

Choose one scope per run.

| Flag | Scope |
|---|---|
| `--base <ref>` | Working-tree diff against the ref, including untracked files. Defaults to `HEAD`. |
| `--commit <sha>` | The change introduced by one commit, including a root commit. |
| `--range <a>..<b>` | Changes between two commits. Full files come from `b`. |
| `--staged` | Staged changes and full files from the index. |
| `--diff <file>` | A supplied patch. |

```sh
kai review --brief docs/spec.md --range a..b
kai review --brief docs/spec.md --commit HEAD
kai review --brief docs/spec.md --staged --path src/
```

`--repo <dir>` selects the repository containing that folder. Repeat `--path <pathspec>` to narrow a Git scope,
or `--include <path>` to add working-tree context. Both resolve relative to the `--repo` folder or the current
folder if `--repo` is omitted. `--brief`, `--guide`, `--diff`, `--previous` and `--out` resolve relative to
the current folder. Use `-` for one brief or the guide to pipe it in on stdin.

Repeat `--brief` to add a fix brief to the main brief. Later briefs amend earlier ones. They are sent together as
`brief.md`. The first brief identifies the review, so a follow-up round with a new fix brief continues the same chat.

```sh
kai review --brief docs/briefs/feature.md --brief docs/briefs/feature-fixes.md
```

Workspace reviews upload `brief.md`, optional `review-guide.md`, `changes.diff.txt`, an optional previous
review and the selected full files. `--inline` puts the same material into the message. `--diff-only` omits
full files from the initial message. `--max-findings <n>` caps findings at 1–50, default 10.
A workspace review with more than 10 files sends the material over several messages, which costs a little more.
`--max-tokens <n>` sets the estimated context limit at 1,000–2,000,000, default 150,000. A refused review sends nothing and lists its parts (diff, full files, brief, chat so far). New files are sent once, inside the diff, not again as full files.
`--no-auto-files` disables automatic file fulfillment. Kai can send up to 20 additional tracked text files
over two extra file rounds in the same chat, with limits of 64 KB per file and 160 KB total. Automatic
requests use the selected commit or index for `--commit`, `--range` and `--staged`. Use `--include` to
add larger files or supported binary attachments explicitly in workspace mode.

Run the same repo and brief again to continue the review within 14 days.

```text
$ kai review --brief docs/spec.md --staged
kai: review round 2, continuing chat CHAT_ID (use --fresh for a new review)
```

```sh
kai review --brief docs/spec.md --staged --fresh
kai review --brief docs/spec.md --staged --previous feature-review.json
```

`--thread <chat>` selects an existing chat by id or last-list number. A stdin brief needs `--thread` to
continue a review. `--previous <file>` accepts Markdown or JSON and starts round 2 in a new chat by default.

The reviewer replies with a JSON block. Kai renders it as Markdown for the terminal and `--out review.md`.
If the block is missing or invalid, Kai shows the raw reply instead. `--json` keeps the raw reply in
`text` and adds a `review` object with `json` (`ok`, `missing` or `invalid`), `round`, `requirements`,
`unrequested`, `findings`, `previous`, `nits` and `requestedFiles` (path, sent and reason for each request).
Kai drops malformed list entries. Structured lists are null if the block is missing or invalid.
`--out review.md` also writes `review.json` next to it with the review fields plus `verdict`, `model`,
`threadId` and `usage`. `--out review.json` writes that JSON file alone.

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | The command succeeded. |
| 1 | Usage, API or internal error. |
| 2 | Sign-in or authentication failed. |
| 3 | The local budget guard blocked the request. |
| 4 | The site reported that the quota was exhausted. |
| 5 | The request encountered a model swap. |
| 6 | The model response was truncated. |
| 7 | The site no longer matches the expected protocol. |
| 8 | A network error stopped the request. |
| 10 | The review verdict matched `--fail-on`. |
| 130 | The command was interrupted with Ctrl-C. |

## Security notes

Workspace pulls assume you control the destination directory, since a concurrent local process with write access
can replace a checked directory with a symlink before the write.

## Agents

Use `--json` and check the exit code. Prefer `-p reviewer` for review workloads. Run one request at a time. The default lock queues overlapping requests from other processes. For incremental responses, `kai ask --stream-json` emits NDJSON and ends with a result event.

`TRUNCATED` means the result contains what the model produced before reaching its output limit. `BUDGET` means kai refused the request before sending the prompt. Check the estimate and remaining quota before retrying.

## License

[WTFPL](LICENSE): do what the fuck you want to.
