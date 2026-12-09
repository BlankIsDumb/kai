# Limits and troubleshooting

## Quota

`kai quota` shows today's allowance, the weekly reserve and their combined total, which is the figure in the
site's header. Requests draw from today first, then the reserve. Each quota bucket has its own reported reset time.
The site reserves some quota during a request and can take a few seconds to settle the final charge. [API notes](API-NOTES.md#4-quota-semantics-measured-2026-12-07)

```sh
kai quota
kai models --sort cost
kai config set defaults.maxCost 20
```

kai estimates input, cache and output costs before sending. A review estimate covers the possible file round.
The likely estimate drives the guard. With attached `ask` requests under the lock, kai checks again after upload.

- `--max-cost <pct>`, `defaults.maxCost` and a profile's `maxCost` all cap the estimate as a percentage of a day's
  allowance. This cap refuses the request in every mode.
- When the site reports no quota left or the estimate exceeds the balance of both pots, `ask`, `review` and `check`
  refuse and `chat` asks whether to send.
- `ask`, `review` and `check` refuse a weekly draw above `weeklyCap`. The default is 20%. Set it to `none` to disable
  that check, or 0 to refuse any draw on the reserve. `chat` asks at a draw of 5% of the week or more.
- `chat` also asks at 5% of a day's allowance or more. Set `chat.confirmCost` to `off` to disable this question.
- `--force` skips all budget refusals and cost questions. Economy Mode checks, model validation, secret-file
  confirmation and server limits still apply.

kai warns when it expects to use the weekly reserve, when quota is low, and when the estimate uses the long-prompt
price step or has little pricing history. A forced send above the reported balance warns that the site may refuse or
cut it off. [Configuration](config.md#keys)

After the first message, `kai check` budgets $0.70 times the remaining share of today's quota, with a $0.40 floor.
Both quota pots limit follow-ups. `--force` lifts the request allowance. Each follow-up still needs enough quota
to cover its estimated final answer. [Checks](checks.md)

## Tuning the estimate

The tuning table in `src/util/estimate.ts` holds the seed prices, learner windows and assumptions. Replay a local
history export with `npm run backtest -- history.jsonl`. Add `--tuning tuning.json` to compare a partial JSON
override against the built-in table. The replay prints prices and errors without chat IDs or message text.

## Site upload limits

These limits were observed on 2026-11-25. The site reports its own errors if an upload or message exceeds them.
Use `ask --inline` for text you want to send without uploading files.

| Site limit | What kai does |
|---|---|
| 5 MB per uploaded file | kai checks locally. It rejects oversize explicit ask or chat attachments. |
| 32,000 estimated tokens per uploaded text file (128,000 characters) | The site estimates roughly four characters per token. kai surfaces its rejection. |
| 10 files per message | kai rejects asks with more than 10 uploads and caps chat attachment batches. |

Filename extensions determine which types the site accepts. kai adds `.txt` to text files with unsupported
extensions and preserves folder paths. Attached text enters the model's context and can count again on later turns.
[Upload observations](API-NOTES.md#25-uploads-go-into-the-models-workspace-verified-live-2026-11-24)

## Troubleshooting

```sh
kai status
kai doctor
kai login --save
kai login --browser --headed --save
kai doctor --rediscover
```

- Start with `kai doctor`. It checks the local setup, session, token and site protocol.
- If sign-in expires or the site rejects a saved password, sign in again with `kai login --save`.
  Use the browser fallback with Chrome, Edge or Playwright Chromium if the SSO page changed.
- If the site fails before answering in a chat with an image, switch models and ask again. On 2026-12-07,
  `gemini-4-argon` failed with image attachments and on later messages in the same chat. Another model could
  use the saved image. Try reattaching only if it can't see it.
- If kai reports that the site changed, try `kai doctor --rediscover`. Site updates can break the unofficial interface.
  Report kai issues in this project.
- `kai status` shows local paths. Request metadata and usage are in `history.jsonl` under the data directory.
  On Windows the default is `%LOCALAPPDATA%\kai\Data`. On macOS it is `~/Library/Application Support/kai`.
  With `KAI_HOME` it is the directory you set. Diagnostics go to stderr and chat history is available via `kai show`.

## Security notes

Workspace pulls assume you control the destination directory. A concurrent local process with write access can
replace a checked directory with a symlink before the write.

Use your own account and keep credentials and session cookies private. Saved passwords go in the OS keychain.
kai keeps session cookies locally. OS processes can inherit environment variables, including supplied credentials.
[Credential settings](config.md#environment-variables)
