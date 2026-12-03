# Limits and troubleshooting

## Quota

`kai quota` shows the daily bucket, the site-bar (combined) bucket, the separate weekly bucket and reset times.
The site bar is the figure shown on the website. In measurements on 2026-11-23 the daily cap behaved like
about $1 USD and the site bar like about $6 USD. The separate weekly bucket stayed flat during those measurements.
The site reserves budget during a request and can take a few seconds to settle the charge. [API notes](API-NOTES.md#4-quota-semantics-measured-2026-11-23)

```sh
kai quota
kai models --sort cost
kai config set defaults.maxCost 20
```

kai estimates the cost before it sends: once for `ask`, once for each `kai chat` message, and once for a review,
before its first message. The budget guard refuses the request if the daily or site-bar quota is used up, or if the
estimate exceeds what's left of the daily budget. In `kai chat`, a message estimated at 5% of the daily budget or
more asks you to confirm first.

- **Set your own cap** with `defaults.maxCost`, a profile's `maxCost` or `--max-cost <pct>`, as a percentage of the
  daily budget.
- **Estimates are rough and can read low.** kai prices the input only, adjusted by recent measured costs. It doesn't
  price the model's output. Reviews write a lot of output, and measured reviews cost about twice kai's estimate.
  [Cost and time](reviews.md#cost-and-time)
- **`--force` skips kai's guard.** The site's own limits still apply.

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
