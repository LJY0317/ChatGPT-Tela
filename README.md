# Tela

Tela is a device-local MCP and independent Web delegation runtime. It lets
authorized AI clients use files and commands on the computer that owns the
installation, and lets a coordinating agent delegate work to browser-based AI
providers. Official ChatGPT Desktop and Native Codex remain independent.

The default branch contains the current development preview and can be built
from source. [Releases](https://github.com/LJY0317/ChatGPT-Tela/releases) lists
the macOS Apple silicon package for manual installation. This preview is
ad-hoc signed and has no automatic update. Later signed releases can install
updates by themselves when no work is running.

## Choose an edition

| | Tela Chat | Tela |
| --- | --- | --- |
| Local MCP (stdio) | Yes | Yes |
| Optional Remote MCP (HTTPS/OAuth) | Yes | Yes |
| Independent Web delegation and Electron profiles | No | Yes |
| macOS UI | On-demand Control Center | Menu bar, Control Center, Sparkle updates |

Both editions share the same local execution engine and ownership lifecycle.
Remote access is optional and off for new configuration. Local use does not
require an AI account, VPN, Electron or public listener.

## Install and connect

Use a matching package from a trusted source. See the
[installation guide](docs/consumer-installation.md) for platform paths,
installation, folder approval, host registration, updates and removal.
For a source build, see [development and release](docs/agent-workflow.md).

For an agent-assisted install, follow the [CLI procedure](docs/consumer-installation.md#install).
Use the extracted launcher for installation and removal. Use the installed
launcher for setup and diagnostics. Keep the matching archive for repair.
The CLI does not modify PATH. Check the release version and edition before
proceeding. Older three-service previews require their own removal procedure.

After applying folder access, run the installed launcher's `local-mcp doctor`,
`local-mcp probe` and `local-mcp config` in that order. Paste the generated
MCP registration into your supported host. Complete its
authorization and verify a harmless read. Local permissions are `full`,
`files` or `read-only`; full shell commands run with your OS user's
permissions, not in a workspace sandbox. For public HTTPS, follow
[Remote MCP and OAuth](docs/remote-mcp-access.md), not anonymous access.

## Independent Web work

The combined Tela distribution includes the Web CLI for Gemini and AI Studio.
For Codex and Claude, use [local CLI delegation](#local-cli-delegation-preview)
(`tela agent ask`). Fresh installs start with both Web providers disabled.
Connect a provider with one command (`gemini` or `ai-studio`; slot 1 by
default, add `--slot N` only when using another profile).
Verified sign-in enables only that provider. Login alone is enough for chat
delegation; connecting MCP is optional when you also want to delegate file or
command tasks. In Gemini web, connect **Tela Remote MCP** — **Tela Local MCP**
is for standalone local hosts and is not the same as Gemini web's connection.

```sh
tela web connect --provider gemini
tela web ask --answer --prompt 'Reply with only TELA_OK'
# Long or multi-line prompts:
tela web ask --prompt-file prompt.txt
```

A completed ask prints compact metadata without the prompt or answer; `--answer`
includes the answer in that call, otherwise run the printed `retrieve` command.
When only one provider is connected, `tela web ask` uses it automatically.
Pass `--provider <name>` when more than one provider is connected. Manage
settings with `tela web config`, `tela web approval --set off|full_access`, or
`tela web disable --provider <name>`.

In Windows PowerShell, use the installed launcher from the installation
guide with `--prompt` (or `--prompt-file` for long/multi-line prompts). Standard
input (`< prompt.txt`) remains supported, though Windows PowerShell 5.1 pipes
replace non-ASCII characters with `?` and split a `--prompt` value that contains
double quotes; there, prefer `--prompt-file`. Have the user finish sign-in before
sending anything. This example creates a provider conversation.

~~~powershell
& $tela web connect --provider gemini
& $tela web ask --answer --prompt 'Reply with only TELA_OK'
~~~

Use `tela web capacity --wait-idle` before an update to wait
for Web jobs, inspection windows and automatic cleanup to finish.

For later work, reuse a conversation when its background or decisions help.
Use `tela web sessions --brief` to see recent request excerpts locally.
Send only the change with `--session ID` for a chat or `--session ID --follow-up`
for a completed Gemini Task. A Gemini Task follow-up reuses the connector
confirmed on the immediately preceding task. Pass `--no-connector` to skip it
or `--connector NAME` to select another app. Without a session ID, ask lists
this project's recent conversations and sends nothing; start a new one with
`--new "<reason>"`. If there are none, it simply starts.

Check the returned answer. If delivery is uncertain, inspect
`web sessions` and `web transcripts` before taking further action.

Conversations saved by the removed ChatGPT and Claude web delegation stay
readable with `web sessions` and `web transcripts` until they expire, at most
60 days after their last activity.

Use [Web delegation](docs/multi-provider-web-delegation.md) for setup, model selection, mid-response steering, follow-up, Task recovery, inspection, concurrency
and conversation cleanup. Never resend an uncertain submission simply because
the local observer lost its answer.

## Local CLI delegation preview

The combined installation can run Codex, Antigravity CLI and Claude Code on the same
computer. Install and sign in to each vendor's CLI first. Each Tela CLI
profile starts with delegation off.

```sh
tela agent auth --provider codex
tela agent profile set --provider codex --profile default --enabled true
tela agent profile set --provider codex --profile default --default-model sol --default-effort medium
tela agent ask --provider codex --cwd /absolute/project --prompt-file prompt.txt
tela agent models --provider antigravity
tela agent usage --provider antigravity
```

A model can be an exact ID or a family name. A family name such as `sol` or
`opus` uses the newest version your installed CLI offers. Defaults apply to new
Codex and Claude Code conversations; a continued one keeps its model. Without a
default, Claude Code uses `opus` and Codex uses your own Codex settings. The
result reports the `model` that was used.

New models can need a newer CLI. At most once a week, `tela agent ask` compares
your Codex or Claude Code version with the public npm registry and adds
`cliUpdate` to the result when it is behind. Tela never updates these CLIs
itself; run `codex update` or `claude update`.

`tela agent ask` has no time limit, so run long work in the background. If
nothing has happened for 15 minutes, Tela says so on stderr and names the last
activity it saw; it never stops the work. Antigravity reports no activity, so
it gets no notice. `tela agent sessions` lists this project's
conversations, with the first line of the prompt that started each one. If a request is interrupted, its
result or `agent sessions` gives the `--session ID` to continue with.

When you give neither `--session ID` nor `--new "<reason>"` and this project
used a conversation in the last two days, Tela sends nothing and lists the
recent ones (`conversation_choice_required`). Choose one, or start fresh with
`--new`. Worktrees of one repository count as the same project. `tela web ask`
works the same way.

Use `tela agent profiles` to see available profiles. A second Codex login needs
its own Codex home directory, which you can select with `--codex-home`. The
Antigravity and Claude Code adapters use their native CLI logins. Antigravity's usage command returns the
provider's model groups and each group's quota windows. For per-request effort,
`tela agent ask --effort <level>` passes Codex's `model_reasoning_effort`
override and Claude Code's `--effort`; for Antigravity, choose an exact model
ID from `tela agent models`. To open a saved vendor session manually in its
official desktop app, use
`tela agent open --provider <codex|claude> --session <id> [--cwd <dir>]`
(`codex://threads/<id>` for Codex, `claude --desktop --resume <id>` for
Claude Code in an interactive TTY). For Codex, OS URL handlers do not forward
`CODEX_HOME`, so the link opens the desktop app's active account. A completed
Claude Code request opens in the Claude desktop app by default; use
`--no-desktop-open` to prevent it. That app may keep showing older answers when
the conversation is continued; reload it from the View menu. The ChatGPT app
holds each conversation you open until it quits, and Codex refuses follow-ups to
it meanwhile. Turn
delegation off again with `--enabled false`. Tela runs each CLI with full local access and
no approval prompts (Codex `--dangerously-bypass-approvals-and-sandbox`,
Claude Code and Antigravity `--dangerously-skip-permissions`), so only enable
profiles you would let act on this computer unattended.

## Documentation

- [Installation and local MCP](docs/consumer-installation.md)
- [Remote MCP and OAuth](docs/remote-mcp-access.md)
- [Web delegation](docs/multi-provider-web-delegation.md)
- [Architecture](docs/architecture.md) and [Desktop independence](docs/official-desktop-provider.md)
- [Lifecycle ownership](docs/product-lifecycle.md) and [upgrade recovery](docs/upgrade-recovery.md)
- [Diagnostics](docs/diagnostics.md)
- [Development and release](docs/agent-workflow.md), [review guardrails](docs/refactoring-guardrails.md)
- [Remaining work](docs/roadmap.md)

## License

See [LICENSE](LICENSE) and [third-party notices](release/licenses/README.md).
