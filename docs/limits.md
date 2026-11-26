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

Kai estimates a staged workspace review's cost for its staging messages and the review message together.
It checks automatic follow-ups one at a time. The budget guard blocks if the daily or combined quota is
used up, or if the estimate exceeds the remaining daily budget. Set `defaults.maxCost`, a profile's `maxCost`
or `--max-cost <pct>` to impose another cap as a percentage of the daily budget. Model estimates are approximate.
Kai uses recent measured costs where available. `--force` skips the local guard. Site limits still apply.

The guard blocks one turn. In a review it can block a follow-up after the first message was sent.
Kai keeps any complete review already returned in that run and reports what was skipped. [Big changes](reviews.md#big-changes)

## Site upload limits

These limits were observed on 2026-11-25. The site reports its own errors if an upload or message exceeds them.
Use `--inline` for text you want to send without uploading files. A previous review still has a 5 MB cap in inline mode.

| Site limit | What kai does |
|---|---|
| 5 MB per uploaded file | Kai checks locally. It rejects oversize explicit ask or chat attachments and required workspace review material. A workspace review skips oversize full files with a warning. |
| 32,000 estimated tokens per uploaded text file (128,000 characters) | The site estimates roughly four characters per token. Kai surfaces its rejection. Use inline review for a long diff or other large text. |
| 10 files per message | Kai rejects asks with more than 10 uploads, caps chat attachment batches, and stages overflow review files in earlier messages. Automatic review follow-ups send at most 10 files per message. |

Filename extensions determine which types the site accepts. Kai adds `.txt` to text files with unsupported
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
Kai keeps session cookies locally. OS processes can inherit environment variables, including supplied credentials.
[Credential settings](config.md#environment-variables)
