# Installation and local MCP

Tela Chat includes Local MCP and optional Remote access. Tela adds
[Web delegation](multi-provider-web-delegation.md) with its own browser profiles.
Local MCP needs no public address and no AI account.

## Install

Get the package for your OS and processor from a trusted source; for a source
build see [build instructions](agent-workflow.md#build-packages). A prebuilt
package needs no Bun, Node or Rust.

1. Compare the archive's SHA-256 with the release checksum before extracting
   (`shasum -a 256` on macOS, `Get-FileHash -Algorithm SHA256` in PowerShell).
   Stop if they differ. An unsigned preview can trigger Gatekeeper or SmartScreen;
   tell the owner and leave the protection on.
2. If Tela is already installed, check `local-mcp doctor` and use
   [update or repair](#repair-update-and-removal) instead.
3. Run as the person who will use Tela, from the extracted folder. Review the dry
   run, then apply. Stop on errors or conflicting registrations.
4. Check that the result has `verify.ready` set to true. Keep the same shell for
   the next steps, and keep the archive for repair.

**Windows PowerShell**

~~~powershell
$source = (Resolve-Path .\tela.exe).Path
$tela = Join-Path $env:LOCALAPPDATA 'Tela\bin\tela.exe'
& $source install --dry-run
# After reviewing the plan
& $source install --apply
~~~

Use a normal PowerShell window in that person's own desktop session. Tela's tasks
need an [interactive sign-in](https://learn.microsoft.com/en-us/windows/win32/api/taskschd/ne-taskschd-task_logon_type);
as another user the installation can verify while Chat cannot start. Do not use a
shell inside an MSIX-packaged app, as some AI desktop apps are. Such apps can
redirect writes to private storage: installation seems to work, but the system
cannot see it, and `local-mcp config` reports that the launcher root does not match
the owned binary resource. The app's terminal panel is fine if it runs outside the
package.

**macOS**, from the folder containing Tela.app:

~~~sh
source_cli="$PWD/Tela.app/Contents/MacOS/tela"
tela="$HOME/Applications/Tela.app/Contents/MacOS/tela"
# For Tela Chat instead, from the directory containing its launcher, use
# source_cli="$PWD/tela"
# tela="$HOME/Library/Application Support/Tela/bin/tela"
"$source_cli" install --dry-run
# After reviewing the plan
"$source_cli" install --apply
~~~

**Linux**: `./tela install --dry-run`, review, then `./tela install --apply`.

| OS | Installed launcher |
| --- | --- |
| macOS Tela | `~/Applications/Tela.app/Contents/MacOS/tela` |
| macOS Tela Chat | `~/Library/Application Support/Tela/bin/tela` |
| Linux | `${XDG_DATA_HOME:-$HOME/.local/share}/tela/bin/tela` |
| Windows | `%LOCALAPPDATA%\Tela\bin\tela.exe` |

Below, `tela` means the installed launcher (`& $tela` in PowerShell, `"$tela"` on
macOS) and `./tela` the extracted one (`& $source`, `"$source_cli"`). Check each
exit code before continuing (`$LASTEXITCODE` in PowerShell).

### The `tela` command

On macOS and Linux, installing or updating links `tela` into `~/.local/bin` when
that folder exists, and removal deletes the link. Another `tela` already there is
left alone. The folder must be on your PATH. If it does not exist yet, create it and
run `repair`, or add the launcher's folder to PATH.

On Windows, add the launcher's folder yourself, then open a new terminal. Remove the
entry before uninstalling.

~~~powershell
$bin = Split-Path $tela
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
[Environment]::SetEnvironmentVariable('Path', "$userPath;$bin", 'User')
~~~

`tela --version` shows the installed version.

### Services

Chat and Gateway start at sign-in. Gateway serves Remote only after
[Remote is configured](remote-mcp-access.md); without that, `tela bootstrap-status`
reports a missing remote configuration, which is not an installation failure.
`tela services start|stop` handles all services of the edition, and
`tela services start chat` just one. On macOS a stopped Chat stays stopped; on
Windows and Linux a stop lasts until the next sign-in. To turn off sign-in start on
Windows, disable the tasks' logon trigger in Task Scheduler. A console window can
flash briefly on Windows; closing windows does not stop the services.

### macOS Control Center

Open Tela from Applications or Spotlight. For Tela Chat run `tela control-center`;
it has no automatic start.

- **Home**: approved folders, starting Chat, **Prepare Plugin** and **Apply Chat
  settings** for folder changes that are not in effect yet.
- **Remote access**: turns Remote on or off.
- **Work** (Tela only): connects AI providers, offers a first example request and
  the **Auto-approve tool requests** switch. **Advanced** has concurrency, profile
  slots and inspection.
- **Settings**: diagnostics, updates and maintenance.

Closing the window does not stop accepted work.

## Connect Tela Chat

### Local clients

Approve only the folders you want to share, start Chat, apply and check:

~~~sh
tela chat allow-root --path /absolute/approved/project
tela services start chat
tela chat apply-roots
tela local-mcp doctor
tela local-mcp probe
tela local-mcp config
~~~

Skip the start if Chat is running, and read `tela chat roots` before changing an
existing list. Doctor should show `installation: verified`, `service: ready`,
`folderPolicy: matched` and `next: connect-client`; probe should show
`connection: connected` and `discovery: available`. An exit code of 0 only means
that the check ran, so follow `nextAction` when present. `hostConnection:
not-tested` is expected: the real app is checked separately by reading a known file
there. An empty tool list can mean that no approved folder is applied.

Then register the installed launcher in your app:

- **ChatGPT Desktop**: run `tela local-mcp register`, install or update **Tela
  Local** in the Plugins Directory and select it in a thread that runs locally.
- **One command field**: `"/absolute/path/to/tela" local-mcp`. With separate
  fields, the absolute path is the command and `local-mcp` the only argument.
- **Gemini CLI**: check `gemini mcp list` for an older entry first, then

  ~~~sh
  gemini mcp add --scope user tela-local "$HOME/Applications/Tela.app/Contents/MacOS/tela" local-mcp
  ~~~

  `/mcp` shows the tools and `/mcp reload` refreshes them.
- **JSON hosts**: paste what `tela local-mcp config` prints, for example

  ~~~json
  {"mcpServers":{"tela-local":{"command":"/absolute/path/to/tela","args":["local-mcp"]}}}
  ~~~

If an app has both Tela Local and Tela Remote for the same computer, prefer Local.
After an upgrade, reload or reconnect if the app still shows old tool parameters.
The tools are described in [Chat tools](chat-capability-discovery.md).

Local MCP does not start Chat by itself. To allow that, register the output of
`tela local-mcp config --auto-start`; an explicit stop still wins.

### Permissions

| `--permission` | Tools | Allows |
| --- | --- | --- |
| `full` (default) | 11 | Everything, including commands |
| `files` | 8 | Reading and changing files; no commands or Git review |
| `read-only` | 7 | Reading only |

Use the same option with `config`, `doctor` and `probe`. Commands run with your OS
user's permissions and are not confined to the folder. These modes do not change
Remote.

### Display names

These change only the names shown, not tools, folders or authorization:

```sh
tela mcp-names
tela mcp-names device "My laptop"      # or: auto, none
tela mcp-names local-suffix true       # or: false
```

The defaults are Tela Local and Tela Remote (device). New local sessions use the
saved names. Run `tela local-mcp register` again to refresh the ChatGPT plugin; for
Remote, restart Gateway.

## Remote HTTPS

Follow [Remote MCP access](remote-mcp-access.md). Remote reaches the computer that
runs Gateway, not necessarily the one showing the AI app. Cloud and mobile apps
cannot start Local MCP.

## Repair, update and removal

Let commands, Web jobs and setup windows finish first, and review every plan. If a
step is interrupted, follow [upgrade recovery](upgrade-recovery.md). Never delete
journals or force-stop services to make a plan pass.

**Update.** Full macOS downloads and installs published releases by itself when no
command, Web job or agent request is running and no Tela window is open; the menu
bar app then reopens. Turn this off with **Install updates automatically when no
work is running** in Settings, or use Check for Updates. Current previews are not in
the update feed and are installed by hand. On Windows, Linux and Tela Chat, use a
new package of the same edition:

```sh
./tela upgrade --dry-run
./tela upgrade --apply
```

**Repair**, with the package that matches the installed version:

```sh
./tela repair --dry-run
./tela repair --apply
```

`--payload /absolute/package-directory` selects another package folder.

**Remove.** Run it from a separately extracted package, not from the installed
folder. On macOS the maintenance window can do this. Settings, profiles, credentials
and state are kept:

```sh
./tela uninstall --dry-run
./tela uninstall --apply
```

Add `--remove-data` to both commands only if the owner wants Tela's saved data gone
too. Check for `applied: true` and `failedCount: 0`, and `manifestRemoved: true`
after a complete removal. Conflicting or unverified resources stay; report their
names. Your projects, AI accounts and other apps are never touched. Remove the
connection in each AI app yourself.

**Another edition or an old preview.** Remove the installed release with its own
procedure, keeping data, then install the new package. This also applies to
three-service previews, which must restore their Desktop settings first; see
[Desktop independence](official-desktop-provider.md#upgrade-and-removal-safety).
Do not edit manifests.

## Host documentation

- [OpenAI plugin connection](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- [OpenAI Desktop-only plugins](https://developers.openai.com/plugins/deploy/desktop-only)
- [Gemini CLI MCP](https://geminicli.com/docs/tools/mcp-server/)
