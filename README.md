# kai

An unofficial cli wrapper for [ai.KMITL](https://ai.kmitl.ac.th), the KMITL AI chat.

Talk to ai.kmitl right from your terminal, plus some nice qol features for other agents to call. Credentials are stored on your device only.

**kai is not made, endorsed or supported by KMITL or KDMC.** This tool is made for personal agentic use and educational purposes only.

## Features

![kai chat listing its own features: chat in the terminal, formatted answers, one-shot prompts, files both ways, budget-aware, tools for agents, and your chats anywhere](docs/images/kai-chat.png)

## Version History

Older versions are tagged; check out a tag, for example `git checkout v0.0.1`, to use one.

- **0.0.3** (2026-12-10): the new `kai chat` interface, formatted answers, `kai check`, and a budget guard that knows about both the daily and weekly pots.
- **0.0.2** (2026-12-04): kai review rework.
- **0.0.1** (2026-11-27): initial functional version.

## Install

Use Node.js 22.13 or newer on Windows or macOS. Run these from the repository.

```sh
npm install
npm run build
npm link
kai --version
```

## Sign in

```sh
kai login --save
```

Enter your university username and password. Saved credentials go into Windows Credential Manager or the macOS Keychain.

## First steps

Open an interactive chat.

```sh
kai chat
```

Send one prompt and stream the answer.

```sh
kai ask "Explain how recursion works"
```

Find a recent chat.

```sh
kai list
```

Check your remaining budget.

```sh
kai quota
```

## More

- Account, chat, file and config commands, plus exit codes. [Commands](docs/commands.md)
- Terminal answers wrap words and format Markdown and tables. Use `--raw` to turn formatting off for one command.
- Defaults, profiles, environment variables and the interactive editor. [Config](docs/config.md)
- Review scopes, automatic file requests, reports and agent usage. [Reviews](docs/reviews.md)
- Check plans and coder briefs against the working tree. [Checks](docs/checks.md)
- Quota, site limits, troubleshooting and security. [Limits](docs/limits.md)

| Config key | Values | Default |
| --- | --- | --- |
| `display.theme` | `default`, `light`, `basic` | `default` |
| `display.longWords` | `keep`, `break` | `keep` |

## Rules

Claude insisted I add these
- **Use your own KMITL account.** The site allows individual use only, so don't share credentials or sessions.
- **Follow the site's rules:** educational and personal use, and the weekly quota.
- **Report problems with kai here, not to KDMC.** Report security issues in the site itself privately to kdmc@kmitl.ac.th.

## License

[WTFPL](LICENSE): do what the fuck you want to.
