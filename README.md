# Tela

Tela lets AI apps you authorize use files and commands on your computer, and lets one
AI agent hand work to others: Gemini and AI Studio in a browser, or Codex, Claude Code
and Antigravity through their own command-line tools. Official ChatGPT Desktop and
Native Codex keep working independently.

This is a development preview. The default branch can be built from source, and
[Releases](https://github.com/LJY0317/Tela/releases) has a macOS Apple silicon
package for manual installation. It is ad-hoc signed and does not update itself; later
signed releases can.

## Choose an edition

| | Tela Chat | Tela |
| --- | --- | --- |
| Local MCP (stdio) | Yes | Yes |
| Optional Remote MCP (HTTPS/OAuth) | Yes | Yes |
| Delegation to Web and CLI agents | No | Yes |
| macOS UI | On-demand Control Center | Menu bar, Control Center, Sparkle updates |

Local use needs no AI account, VPN or public address. Remote access is off until you turn
it on.

## Install and connect

Follow the [installation guide](docs/consumer-installation.md). It covers each platform,
folder approval, connecting an app, updates and removal, and an agent can carry it out
with you. To build from source, see [development and release](docs/agent-workflow.md).

In short: install, approve a folder, run `local-mcp doctor`, `local-mcp probe` and
`local-mcp config`, and paste the result into your AI app. Permissions are `full`,
`files` or `read-only`. With `full`, commands run with your user account's permissions and
are not confined to the folder. For cloud or web apps, set up
[Remote MCP with OAuth](docs/remote-mcp-access.md).

## Web delegation

Both providers start disabled. Sign in once and ask:

```sh
tela web connect --provider gemini
tela web ask --answer --prompt 'Reply with only TELA_OK'
```

This creates a conversation in your Gemini account. In PowerShell write `& $tela` instead
of `tela`. For file or command tasks, also connect **Tela Remote MCP** in Gemini web.

[Web delegation](docs/multi-provider-web-delegation.md) explains long prompts, follow-ups,
steering, recovery, models, profiles and cleanup. If delivery is uncertain, check
`tela web sessions` and `tela web transcripts` instead of sending again.

## Local CLI delegation preview

Install and sign in to Codex, Claude Code or Antigravity CLI first. Every profile starts
turned off.

```sh
tela agent auth --provider codex
tela agent profile set --provider codex --profile default --enabled true
tela agent ask --provider codex --cwd /absolute/project --prompt-file prompt.txt
```

**Access.** Tela runs each CLI with full access and no approval prompts (Codex
`--dangerously-bypass-approvals-and-sandbox`, Claude Code and Antigravity
`--dangerously-skip-permissions`). Enable only profiles you would let act on this computer
unattended; `--enabled false` turns one off.

**Model.** `--model` takes an exact ID or a family such as `sol` or `opus`, which uses the
newest version your CLI offers. Save defaults for new Codex and Claude Code conversations
with `tela agent profile set ... --default-model sol --default-effort medium`. Without one,
Claude Code uses `opus` and Codex your own settings. `--effort` sets it per request; for
Antigravity choose an exact ID from `tela agent models --provider antigravity`. The result
reports the `model` used.

**Conversations.** `tela agent sessions` lists this project's conversations. Continue one
with `--session ID` or start with `--new "<reason>"`. With neither, and a conversation used
in the last two days, Tela sends nothing and lists the recent ones
(`conversation_choice_required`). Worktrees of one repository are one project. An
interrupted request can be continued with its session ID. See
[titles and cleanup](docs/multi-provider-web-delegation.md#codex-and-claude-code-conversations).

**Time.** There is no limit, so run long work in the background. After 15 minutes without
activity Tela says so on stderr and never stops the work. Antigravity reports no activity.

**Updates.** At most once a week Tela compares your Codex or Claude Code version with the
public npm registry and adds `cliUpdate` to the result if it is behind. Run `codex update`
or `claude update` yourself.

**Desktop apps.** `tela agent open --provider codex|claude --session ID` opens a
conversation in the official app. Codex links open in that app's active account. Finished
Claude Code requests open in the Claude app by themselves unless you pass
`--no-desktop-open`; reload from its View menu if it shows older answers. The ChatGPT app
holds each opened conversation until it quits, and Codex refuses follow-ups meanwhile.

`tela agent profiles` lists profiles; a second Codex login needs its own `--codex-home`.
`tela agent usage` shows the quota windows of Codex and Antigravity, and `tela agent models`
their models. A Codex result includes `usageLimits`; `reached: null` means no limit stopped it.

## Documentation

- [Installation and local MCP](docs/consumer-installation.md)
- [Remote MCP and OAuth](docs/remote-mcp-access.md)
- [Web delegation](docs/multi-provider-web-delegation.md)
- [Chat tools](docs/chat-capability-discovery.md)
- [Diagnostics](docs/diagnostics.md) and [upgrade recovery](docs/upgrade-recovery.md)
- For developers: [contributing](CONTRIBUTING.md), [architecture](docs/architecture.md),
  [development and release](docs/agent-workflow.md), [lifecycle](docs/product-lifecycle.md),
  [Desktop independence](docs/official-desktop-provider.md),
  [guardrails](docs/refactoring-guardrails.md), [efficiency](docs/token-efficiency.md)
  and [remaining work](docs/roadmap.md)

## License

See [LICENSE](LICENSE) and [third-party notices](release/licenses/README.md).
