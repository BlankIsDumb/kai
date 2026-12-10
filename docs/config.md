# Config

Run `kai config` to see the absolute path and active settings. The config file is `config.json`.

| Platform | Default path |
|---|---|
| Windows | `%APPDATA%\kai\Config\config.json` |
| macOS | `~/Library/Preferences/kai/config.json` |

Set `KAI_HOME` to use one directory for both config and data. `kai status` shows the resolved paths.

## Keys

| Key | Values | Default | Description |
|---|---|---|---|
| `defaults.model` | Nonempty model ID | `gpt-6-1-sol` | Model for `chat` and `ask`. |
| `defaults.effort` | `low`, `medium` or `high` | `medium` | Reasoning effort. |
| `defaults.maxCost` | Number ≥ 0 or `none` | `none` | Refuse above this estimated percentage of a day's allowance. |
| `defaults.weeklyCap` | Number ≥ 0 or `none` | 20 | Refuse an `ask`, `review` or `check` with a weekly draw above this percentage of the weekly reserve. |
| `defaults.web` | `on` or `off` | `off` | Let the model use web search. |
| `profiles.<name>.model` | Nonempty model ID | inherit | Model for this profile. |
| `profiles.<name>.effort` | `low`, `medium` or `high` | inherit | Effort for this profile. |
| `profiles.<name>.maxCost` | Number ≥ 0 or `none` | inherit | Cost cap for this profile. |
| `profiles.<name>.weeklyCap` | Number ≥ 0 or `none` | inherit | Weekly reserve draw cap for this profile. |
| `profiles.<name>.web` | `on` or `off` | inherit | Web search for this profile. |
| `chat.autopull` | `on` or `off` | `off` | Download the files of each new answer in `kai chat` automatically. |
| `chat.confirmCost` | `on` or `off` | `on` | Confirm chat messages at 5% of a day's allowance or more. Weekly draw and quota confirmations still apply when off. |
| `chat.ui` | `full` or `line` | `full` | The `kai chat` interface. `full` keeps an input box and a status bar at the bottom of the terminal, with the conversation in the normal scrollback. `line` is the plain prompt. `kai chat` also uses `line` with `--line` or `--raw`, with `display.markdown` off, under `TERM=dumb`, or in a window under 40 columns or 8 rows. |
| `display.markdown` | `on` or `off` | `on` | Format answers in the terminal with word wrapping, tables and Markdown styling. |
| `display.theme` | `default`, `light` or `basic` | `default` | `default` uses the accent palette on the terminal's background. `light` uses darker accents for light terminals. `basic` uses the original ANSI styling and is also the fallback at 16 colours or fewer. |
| `display.longWords` | `keep` or `break` | `keep` | `keep` leaves words wider than the window whole, so long URLs stay clickable and copyable in one piece. `break` splits them at the window edge. In the full `kai chat` interface, a word wider than the window is still broken at the edge by the screen. |
| `display.width` | `auto`, `full` or a whole number 40–400 | `auto` | Answer width in the full `kai chat` interface. `auto` uses the largest of 60, 80, 100 and 120 columns that fits the window (the whole window below 61 columns), `full` uses the whole window, and a number is capped at the window width. The input box and status bar always span the window. Line mode, `ask` and `show` keep the window width. |
| `auth.username` | String or `none` | `none` | Saved sign-in username. `kai login --save` sets it. |

Boolean values also accept `true`, `false`, `yes` and `no`. Boolean, effort and width words are case-insensitive.
Cost caps must be finite. `none` and `null` clear a nullable setting. For a string, quote the JSON value
to store those words literally. In Windows PowerShell 5.1, write each inner `"` as `\"`.

macOS/Linux

```sh
kai config set auth.username '"none"'
```

Windows PowerShell 5.1

```powershell
kai config set auth.username '\"none\"'
```

`config set` accepts model IDs offline.
Use `kai models` for a list from the site.

## Profiles

Profiles override the defaults. CLI flags override the selected profile. Fields that a profile leaves out
inherit the defaults. Set a profile's `maxCost` or `weeklyCap` to `none` to clear that inherited cap.

| Profile | Model | Effort |
|---|---|---|
| `reviewer` | `gpt-6-1-sol` | `high` |
| `cheap` | `gpt-6-luna` | `low` |

`kai review` and `kai check` select `reviewer` by default. Use `-p` or `--profile` on `ask`, `chat`, `review` or `check`.
New profile names can use 1–24 lowercase ASCII letters, digits or hyphens. Existing names remain usable.

```sh
kai config set profiles.coder.model gpt-6-1-sol
kai ask --profile coder "Review this explanation"
```

To set a whole profile, use the form for your shell.

macOS/Linux

```sh
kai config set profiles.coder '{"model":"gpt-6-1-sol","effort":"high"}'
```

Windows PowerShell 5.1

```powershell
kai config set profiles.coder '{\"model\":\"gpt-6-1-sol\",\"effort\":\"high\"}'
```

## Commands

```sh
kai config
kai config list
kai config keys
kai config get profiles.reviewer
kai config set defaults.effort high
kai config set defaults.maxCost 20
kai config unset defaults.effort
kai config unset profiles.coder.maxCost
kai config unset profiles.coder
kai config edit
```

The overview and `list` mark changed values with `*`. `keys` and `set --help` show the key table.
`get` accepts a setting or a whole section or profile. Add `--json` to see raw values.
`set` and `unset` print the old and new values. With `--json` they return `ok`, `key`, `old` and `new`.

Setting a whole section or profile replaces its registered fields. It preserves existing extra fields.
An unknown key in a new write is an error.

Setting the whole `profiles` section replaces all profiles' registered settings. An omitted custom profile
is removed unless it has legacy fields to preserve. An omitted built-in profile becomes empty apart from
any legacy fields and inherits the defaults. Omitting `reviewer` makes `kai review` use `defaults.effort`.
Run `kai config unset profiles.reviewer` to restore it.

macOS/Linux

```sh
kai config set chat '{"autopull":true}'
kai config set profiles '{"coder":{"effort":"high"}}'
```

Windows PowerShell 5.1

```powershell
kai config set chat '{\"autopull\":true}'
kai config set profiles '{\"coder\":{\"effort\":\"high\"}}'
```

`unset` restores a default, chat or display setting and clears `auth.username`. Unsetting a profile field makes it
inherit. Unsetting a whole custom profile removes it. Unsetting `reviewer` or `cheap` restores that built-in profile.

`edit` needs an interactive terminal. Use the arrow keys and Enter to move through the menus. Each change
saves immediately. Ctrl-C exits with code 130 and preserves changes that already saved. For model choices,
kai uses the saved session if available. You can type a model ID if the list is unavailable or you want a different ID.
Choose `Inherit` in a profile picker to remove that override. For `display.width`, empty input keeps the current value.

Changing or clearing `auth.username` can leave the old password in the keychain. This includes replacing it
with `kai login --save`. If a saved password exists, kai prints this note on stderr and includes it in JSON
`warnings` when requested.

```text
The saved password stays in the keychain. Run kai logout --forget first to remove it.
```

## Environment variables

- `KAI_HOME` overrides the config and data directories.
- `KAI_USERNAME` and `KAI_PASSWORD` together provide credentials in headless environments and override saved credentials.
  Environment variables are less safe because child processes inherit them.

## Site personalization

The site's **Settings → Customization** (Your Name, AI Personality, Additional Context) applies to every
request kai sends, including `kai review`. This was verified on 2026-11-26.
Use those settings for standing instructions. Keep them free of rules about output format or language because
a review must answer in kai's JSON format.
