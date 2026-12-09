# Commands

Use `-h` or `--help` on any command. Use `-V` or `--version` at the top level to print kai's version.
`--json` prints machine-readable output wherever supported. `--quiet` suppresses normal stderr diagnostics.
`--stream-json` is only for `ask`. Choose either `--json` or `--stream-json`.

## Help

### `help`

Show the command list or help for one command. For a config subcommand, add `--help` after its name.

```sh
kai --version
kai help review
kai config set --help
```

## Account

### `login`

Sign in with your university account. `--save` prompts in a terminal and stores the verified credentials in the OS keychain.
Use `--browser` if browserless sign-in fails. `--headed` shows the browser and requires `--browser`.
The fallback needs Chrome, Edge or Playwright Chromium. Sign in through the university username and password form.

```sh
kai login --save
kai login --browser --headed --save
```

### `logout`

Clear local session and browser cookies. `--forget` also removes the saved credential.
`--lock-wait <sec>` controls how long to wait for the request lock. The default is 600 seconds.

```sh
kai logout --forget
```

### `status`

Check sign-in, session and token expiry, saved credential availability and local paths.

```sh
kai status --json
```

### `doctor`

Check the local setup and site compatibility. `--rediscover` forces a refresh of the site's server-function cache.

```sh
kai doctor
kai doctor --rediscover
```

## Usage

### `quota`

Show today's allowance, the weekly reserve, the combined total, reset times and Economy Mode. [Limits](limits.md)

```sh
kai quota
```

### `models`

List model IDs, the site's cost figures and the learned or seed input price in USD per million tokens.
`--sort name` is the default. Use `--sort cost` to sort by the site's estimated weekly cost per message.
`models --json` replaces `multiplier` with `inputUsdPerMTok` and `priceBasis`. This is a breaking JSON change.
`inputUsdPerMTok` is `null` for a cold start. `priceBasis` is `learned`, `seed`, `site` or `default`.

```sh
kai models --sort cost
```

## Chats

Terminal formatting wraps words, draws Markdown and tables, and hides thinking blocks in `chat`, `ask` and `show`.
Maths written in TeX is converted to symbols where possible, and environments such as `cases`, `aligned` and
matrices are drawn as aligned blocks. Task lists show boxes.
Simple HTML such as `<br>`, `<b>`, `<kbd>`, `<sup>` and `<details>` is drawn, entities are decoded, and comments are hidden.
It applies to human output in a terminal at least 21 columns wide at startup. Use `--raw` for one command or
`kai config set display.markdown off` to turn it off. `NO_COLOR` disables styling while keeping the layout.
Set `display.theme` to `default`, `light` or `basic` to choose the terminal colour palette.
Set `display.longWords` to `break` to split words and URLs that are wider than the window, or use the default `keep` to leave them whole.

### `chat`

Start a new interactive chat or open an existing one with `--select <chat>`. Interactive chat uses terminal output.

```sh
kai chat
kai chat --model claude-opus-5-5 --effort high
kai chat --profile cheap --web
kai chat --select 2
kai chat --select CHAT_ID --history 4 --full
```

| Flag | What it does |
|---|---|
| `--select <chat>` | Open a chat by ID or last-list number. |
| `--history <n>` | Show the last n messages on open. The default is 10 and the range is 1–500. Requires `--select`. |
| `--all` | Show all messages on open. Requires `--select`. Choose this or `--history`. |
| `--full` | Show the full text on open. Requires `--select`. |
| `--raw` | Use the original prompt and print answers without terminal formatting. |
| `--reasoning` | Show thinking in formatted answers and include available reasoning in history. |
| `-m, --model <id>` | Select the starting model by ID or unique substring. |
| `-e, --effort <level>` | Set `low`, `medium` or `high` reasoning effort. |
| `-p, --profile <name>` | Use a config profile. |
| `--web` / `--no-web` | Enable or disable web search. |
| `--max-cost <pct>` | Cap the estimated percentage of a day's allowance per message. |
| `--allow-swap` | Permit an Economy Mode model swap. |
| `--force` | Skip local quota and cost refusals, including `--max-cost`, and all cost questions. Site limits still apply. |
| `--lock-wait <sec>` | Set the request lock wait. The default is 600 seconds. |
| `--timeout <sec>` | Set the stream timeout per message. The default is 900 seconds. |

#### Inside the chat

| Command | What it does |
|---|---|
| `/help [command]` | Show commands and keys or get details for one command. |
| `/attach [paths…]` | Stage local files or Git-tracked folders for the next send, or list what's staged. |
| `/detach <path>` or `/detach --all` | Remove a staged path or clear the staging list. |
| `/files` | List workspace files. |
| `/pull [--to <dir>] [paths…]` | Save the last answer's files or the latest versions of named paths. |
| `/autopull [on\|off]` | Show or save the automatic download setting. |
| `/model [id]` | Show model estimates or select a model by ID or unique substring. |
| `/effort [low\|medium\|high]` | Show or change reasoning effort. |
| `/reasoning [on\|off]` | Show or set whether to display thinking and history reasoning for this session. |
| `/web [on\|off]` | Toggle or set web search. |
| `/quota` | Refresh today's allowance and the weekly reserve, and show the total and Economy Mode. |
| `/cost` | Show session spending and refresh both quota pots. |
| `/history [n]` | Show the last n messages. The default is 10 and the range is 1–500. |
| `/list`, `/list --more`, `/list --search <text>` | List, page through or search chats. |
| `/select <chat>` | Switch chats by ID or recent list number. |
| `/new` | Start a new chat in the same session. |
| `/exit` or `/quit` | Leave chat and print session totals. |

```text
/help pull
/attach "project notes.md" src
/pull --to output report.md
/autopull on
Explain @src/cli.ts and @"notes with spaces.md"
```

Enter sends. End a line with one backslash to continue on the next line. Ctrl-C stops an answer or clears the input.
Ctrl-D or two Ctrl-C presses at an empty prompt exit. Up and Down recall input from this session.
Tab completes slash commands, model IDs and paths after `@`, `/attach` or `/detach`.
Use `//` to send a literal leading slash. A folder attachment expands to at most 10 Git-tracked files.

Multi-line pastes appear as `[Pasted text #k …]` and expand on send. Model, effort and web settings apply to this session.
The request lock is taken per message, so agents can run `kai ask` between messages.

### `ask`

Send a prompt and stream the answer. A pipe supplies stdin when the prompt is omitted or `-`.
Use `--thread` to continue a chat.

```sh
kai ask "Explain this file" -f src/cli.ts --max-cost 2
kai ask --thread THREAD_ID --pull output "Update the notes"
kai ask --thread 2 "And now in Thai?"
echo "Explain how recursion works" | kai ask -
```

| Flag | What it does |
|---|---|
| `-f, --file <path>` | Upload a local attachment. Repeat for more files. |
| `--inline` | Paste text attachments into the prompt. |
| `--thread <chat>` | Continue a chat by ID or last-list number. |
| `--web` / `--no-web` | Enable or disable web search. |
| `--pull <dir>` | Download files written by workspace tools. |
| `-m, --model <id>` | Set the requested model ID. |
| `-e, --effort <level>` | Set `low`, `medium` or `high` reasoning effort. |
| `-p, --profile <name>` | Use a config profile. |
| `--max-cost <pct>` | Cap the estimated percentage of a day's allowance. |
| `--allow-swap` | Permit an Economy Mode model swap. |
| `--force` | Override local quota and cost refusals, including `--max-cost` and the weekly draw cap. Site limits still apply. |
| `--max-input <chars>` | Cap the assembled prompt. The default is 600,000 characters. |
| `--lock-wait <sec>` | Set the request lock wait. The default is 600 seconds. |
| `--no-lock` | Skip the request lock. |
| `--timeout <sec>` | Set the stream timeout. The default is 900 seconds. |
| `--raw` | Print answers without terminal formatting. |
| `--reasoning` | Show thinking blocks in formatted answers. |
| `--stream-json` | Emit NDJSON events and finish with a result event. |

Streamed text is released at word boundaries for redaction, so `text` event deltas can differ from the site's chunk boundaries.
The final result's `text` is unchanged.

#### Attachments

`ask -f` and chat's `/attach` upload files into the chat's workspace. Attached text is available to the model in the
message. Text filenames with unsupported extensions get a `.txt` suffix. You can also attach common images, PDFs,
DOCX and XLSX. Use `ask --inline` to paste text into the prompt instead. [Upload limits](limits.md#site-upload-limits)

### `list`

List recent chats. Use `--limit <n>` for 1–100 results per page (default 20), `--more` for the next page
or `--search <text>` to search titles. Chat numbers refer to the last list and expire after 24 hours.

```sh
kai list
kai list --more
kai list --search physics
```

### `show`

Print a chat's history. Use `--history <n>` for 1–500 recent messages (default 10) or `--all` for the whole chat.
Use `--full` to show full text, `--reasoning` to include available reasoning, and `--raw` to turn off terminal formatting.
When the site has summarized earlier messages of a long chat, the summary appears as one line, and `--json` includes its text.
An attached file appears as `· attached <name>`, and `--json` lists it under `attachments`.
In `--json`, each message has `error` set to `null` or, for a saved assistant site error, an object with
`code` and `message` fields (each a string or `null`).

```sh
kai show 2
kai show 2 --history 4 --full
```

## Files

### `files`

List workspace paths, versions, sizes and update times for a chat.

```sh
kai files 2 --json
```

### `pull`

Save files from the last answer by default. Supply paths to get their latest versions or use `--all`
to download every latest workspace file. Files go to `./kai-files/<chat>/` unless you use `--to <dir>`.
Pulls preserve workspace paths. Existing files are kept. New copies get names like `file (2).ext` and `file (3).ext`.

```sh
kai pull 2
kai pull 2 notes/report.md
kai pull 2 --all --to output
```

For automatic downloads, use `ask --pull <dir>` for a one-off prompt, or `/autopull on` in `kai chat`, which saves
the setting for future chats.

## Preferences

### `config`

Show the config overview or use a subcommand to change settings. See the full key table and examples on the config page. [Config](config.md)

#### `config get`

Read a setting, section or profile.

#### `config set`

Write a setting or replace the registered fields in a section or profile.

#### `config list`

Print the effective settings.

#### `config keys`

Show the supported keys, values and defaults.

#### `config unset`

Reset a setting or remove a custom profile.

#### `config edit`

Change settings in a terminal menu.

```sh
kai config
kai config get defaults.model
kai config set defaults.effort high
kai config list --json
kai config keys
kai config unset defaults.effort
kai config edit
```

For a JSON object, use the form for your shell. In Windows PowerShell 5.1, write each inner `"` as `\"`.

macOS/Linux

```sh
kai config set chat '{"autopull":true}'
```

Windows PowerShell 5.1

```powershell
kai config set chat '{\"autopull\":true}'
```

## Code review

### `review`

Review a Git change or supplied patch in a new chat, using the reviewer profile by default.
See the review page for every flag, the automatic file round and saved reports. [Reviews](reviews.md)

```sh
kai review --brief docs/spec.md --base HEAD --out review.md
```

### `check`

Check one or more documents against the Git working tree, using the reviewer profile by default.
The checker can ask for files, line ranges, literal searches and directory listings. [Checks](checks.md)

```sh
kai check plan.md brief.md --guide guide.md --out check.md
```

## Exit codes

| Exit | Meaning |
|---|---|
| 0 | The command succeeded. |
| 1 | Usage, API or internal error. |
| 2 | Sign-in or authentication failed. |
| 3 | The local guard refused the estimated cost, the site reports no quota left, or a check dry run finished. |
| 4 | The site refused the request because of a quota or model-availability problem. |
| 5 | Economy Mode would swap the model or the site refused it in Economy Mode. |
| 6 | The model response was truncated. |
| 7 | The site no longer matches the expected protocol. |
| 8 | A network error stopped the request. |
| 10 | The review or check verdict matched `--fail-on`. |
| 130 | The command was interrupted with Ctrl-C. |
