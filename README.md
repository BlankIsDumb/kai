# kai

An unofficial command-line client for KMITL AI chat. Site updates can break it. Start with `kai doctor` when something stops working.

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

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | Success |
| 1 | `USAGE`, `API_ERROR` or `INTERNAL` |
| 2 | `AUTH_REQUIRED`, `AUTH_BAD_CREDENTIALS`, `AUTH_FAILED` or `AUTH_UNEXPECTED_PAGE` |
| 3 | `BUDGET` |
| 4 | `QUOTA` |
| 5 | `MODEL_SWAP` |
| 6 | `TRUNCATED` |
| 7 | `SITE_CHANGED` |
| 8 | `NETWORK` |
| 10 | `REVIEW_FAIL` |
| 130 | Interrupted with Ctrl-C |

## Security notes

Workspace pulls assume you control the destination directory, since a concurrent local process with write access
can replace a checked directory with a symlink before the write.

## Agents

Use `--json` and check the exit code. Prefer `-p reviewer` for review workloads. Run one request at a time. The default lock queues overlapping requests from other processes. For incremental responses, `kai ask --stream-json` emits NDJSON and ends with a result event.

`TRUNCATED` means the result contains what the model produced before reaching its output limit. `BUDGET` means kai refused the request before sending the prompt. Check the estimate and remaining quota before retrying.
