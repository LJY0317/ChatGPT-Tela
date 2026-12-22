# Installation and local MCP

Tela Chat includes independent Local MCP and optional Remote Gateway. Tela also
includes [independent Web delegation](multi-provider-web-delegation.md) with
Electron and provider profiles. These are the two installation choices.
Local MCP requires no public endpoint or provider account. Install, host
registration, service readiness and account authorization are separate.

## Install

Get the matching OS/architecture package from a trusted source; these
instructions describe the development preview. See [build instructions](agent-workflow.md#build-packages)
if you are building from source. The compiled launcher embeds Bun. No Bun,
Node or Rust installation is needed to use a prebuilt package.

Choose Tela Chat for local tools alone or Tela for Web delegation as well.
Check the OS and processor architecture, then compare the archive SHA-256
with the trusted release checksum before extraction. Use `shasum -a 256`
on macOS or `Get-FileHash -Algorithm SHA256` in PowerShell. Stop on a mismatch.
An unsigned preview can trigger Gatekeeper or SmartScreen. Report a block
to the owner and leave OS protections in place.

Run as the intended user. Keep the extracted directory separate from the
installation. If the installed launcher already exists, inspect its
`local-mcp doctor` result and use the appropriate maintenance operation below.
For a new install, review the dry run before applying. Stop on errors or
conflicting registrations. Check that the apply result has `verify.ready`
set to true. Keep these variables in the same shell for subsequent steps.

**Windows PowerShell**

Sign in to the Windows desktop as the person who will use Tela. Open a
normal PowerShell window in the folder containing `tela.exe`. An agent can
run the commands in that same user session. Tela registers tasks that
start at that user's sign-in and require an [interactive sign-in](https://learn.microsoft.com/en-us/windows/win32/api/taskschd/ne-taskschd-task_logon_type).
Running PowerShell as a different user can leave installation verified
while Chat cannot start. Do not run these commands from a shell inside an
MSIX-packaged desktop app (some AI desktop apps are packaged this way). Such
apps can redirect writes under `%LOCALAPPDATA%` and `%APPDATA%` into their
private storage. Installation then appears to succeed, but the rest of the
system cannot see the installed launcher, and `local-mcp config` reports that
the launcher root does not match the owned binary resource. Use a normal
PowerShell window, or the app's terminal panel if it runs outside the package.
A source build for Windows uses `--target-platform win32 --target-arch x64`
(see [build instructions](agent-workflow.md#build-packages)).

~~~powershell
$source = (Resolve-Path .\tela.exe).Path
$tela = Join-Path $env:LOCALAPPDATA 'Tela\bin\tela.exe'
& $source install --dry-run
# After reviewing the plan
& $source install --apply
~~~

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

On Linux run `./tela install --dry-run`, review, then `./tela install --apply`.

Installed executable paths (expand home/environment placeholders):

| OS | Installed launcher |
| --- | --- |
| macOS Tela | `~/Applications/Tela.app/Contents/MacOS/tela` |
| macOS Tela Chat | `~/Library/Application Support/Tela/bin/tela` |
| Linux | `${XDG_DATA_HOME:-$HOME/.local/share}/tela/bin/tela` |
| Windows | `%LOCALAPPDATA%\Tela\bin\tela.exe` |

Current packages declare only Gateway and Chat services. Direct update
and recovery of three-service previews are no longer supported. Use the
previous release's own removal procedure with data kept, including any
Desktop restoration it requires, then install the current package. See
[Desktop independence](official-desktop-provider.md#upgrade-and-removal-safety).

Release gate: the first release of this two-service-only lifecycle must not be published through the existing appcast.

Installation leaves PATH unchanged. In the examples below replace `tela`
with `& $tela` in PowerShell or `"$tela"` on macOS. To let local agents and
scripts call plain `tela` (for example to delegate with `tela web ask`), add
the launcher's directory to your own user PATH. In Windows PowerShell:

~~~powershell
$bin = Split-Path $tela
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
[Environment]::SetEnvironmentVariable('Path', "$userPath;$bin", 'User')
~~~

On macOS (zsh/bash), either invoke `"$HOME/Applications/Tela.app/Contents/MacOS/tela"` directly or add its folder to your shell profile (for example `~/.zshrc`):

~~~sh
export PATH="$HOME/Applications/Tela.app/Contents/MacOS:$PATH"
~~~

Open a new terminal afterwards. Remove the entry yourself before uninstalling.

Replace `./tela` in maintenance commands with `& $source` or `"$source_cli"` respectively.
Check each native exit code before continuing (`$LASTEXITCODE` in PowerShell).
Service registration uses launchd, systemd user units or current-user
Scheduled Tasks. Check remote configuration with `tela bootstrap-status`.
Services start when the user signs in: the Windows tasks have a logon
trigger, the Linux units are enabled, and full macOS starts them from its
menu registration, which keeps an explicitly stopped Chat stopped. On
Windows and Linux `tela services stop` lasts until the next sign-in; to
turn off sign-in start on Windows, disable the tasks' logon trigger in
Task Scheduler (ownership does not depend on triggers).
On Windows a service launcher detaches from its console as it starts, so at
most a brief console flash appears; the services keep running in the
background and are stopped with `tela services stop`, not by closing windows.

A missing remote configuration is not a local installation failure. Both
editions can start Chat independently. Gateway serves Remote only once
remote configuration exists. The full edition's unqualified services start/stop selects its
declared services; Chat-only unqualified start selects Chat.

### macOS Control Center

Open Tela from Applications or Spotlight to show its menu/Control Center.
For Tela Chat use `tela control-center` (or `tela control-center quit`).
The Chat UI opens on demand; its auto-start is off.

Home exposes approved folders, local MCP/plugin setup and connection
configuration. Start Chat, choose Prepare Plugin when offered and complete
the install/consent in the official host. Use Apply Chat settings when folder
changes have not yet been applied. Remote access has its own enable/disable
control. Work in the combined edition (**Delegate to another AI**) shows AI
connection states (**Not connected**, **Connected**, **Sign in again…**,
**Turn off…**), a copyable first natural-language request example once a
provider is connected, optional file and command tool guidance with a single
**Auto-approve tool requests** switch, and a collapsible **Advanced** section
for concurrency limits, profile slots, inspection, and manual status refresh.
Settings includes diagnostics and maintenance. Provider login alone supports
text delegation, while connecting MCP is optional for file or command tasks
(Gemini web connects to Tela Remote MCP; Tela Local MCP is for standalone local
hosts). Closing the UI is not stopping accepted work.

## Connect Tela Chat

Both editions share one MCP tool contract. With an applied approved folder and a ready
Chat service, full access lists exactly 11 named tools on both local stdio and Remote
HTTPS with identical schemas and annotations. Connect once using the appropriate
transport; no selector is needed. When a host on the same machine has both Tela Local
and Tela Remote registered, prefer Tela Local and keep Tela Remote for another machine
or cloud/web hosts. After upgrading Tela, reload or reconnect the host's MCP registration
(for example `/mcp reload` in Gemini CLI) if a connector still shows older tool parameters.

### Local clients

Approve only intended folders and start Chat, then apply saved changes:

~~~sh
tela chat allow-root --path /absolute/approved/project
tela services start chat
tela chat apply-roots
tela local-mcp doctor
tela local-mcp probe
tela local-mcp config
~~~

For example, in PowerShell with `$project` set to the absolute path of
the folder the user approved, start with a read-only registration:

~~~powershell
& $tela chat roots
& $tela chat allow-root --path $project
& $tela services start chat
& $tela chat apply-roots
& $tela local-mcp doctor --permission read-only
& $tela local-mcp probe --permission read-only
& $tela local-mcp config --permission read-only
~~~

For an already running Chat service, skip the start step. Check
`tela chat roots` before changing an existing folder list. In doctor output,
look for `installation: verified`, `service: ready`, `folderPolicy: matched`
and `next: connect-client`. Probe should report `connection: connected` and
`discovery: available`. An exit code of zero alone only means the diagnostic
ran. Follow `nextAction` when present. The expected `hostConnection: not-tested`
requires a separate check in the actual client. Open the approved folder
and read a known test file there with the user's permission.

Use the absolute installed executable returned by the config command. Typical paths:
macOS Tela: ~/Applications/Tela.app/Contents/MacOS/tela; macOS Tela Chat:
~/Library/Application Support/Tela/bin/tela; Windows:
%LOCALAPPDATA%/Tela/bin/tela.exe; Linux:
$XDG_DATA_HOME/tela/bin/tela (defaults to $HOME/.local/share/tela/bin/tela).
Expand environment/home placeholders before pasting into a host field.

- ChatGPT Desktop: run **tela local-mcp register**, install or update
  **Tela Local** in Plugins Directory, and select it in a locally executed thread.
  The command prepares an owned marketplace source; the host owns installation and consent.
- A host with a single Command field: enter the quoted absolute executable and
  local-mcp, for example "/absolute/path/to/tela" local-mcp.
  With separate fields, enter the absolute executable as Command and local-mcp as the sole argument.
- Gemini CLI: inspect registrations with gemini mcp list; remove a conflicting entry through the host before adding one. For example, on macOS Tela:

~~~sh
gemini mcp add --scope user tela-local "$HOME/Applications/Tela.app/Contents/MacOS/tela" local-mcp
~~~

  Use /mcp to inspect discovery and /mcp reload after configuration changes.
  See [Gemini CLI MCP documentation](https://geminicli.com/docs/tools/mcp-server/).
- JSON hosts: paste the exact JSON printed by tela local-mcp config. Example:

~~~json
{"mcpServers":{"tela-local":{"command":"/absolute/path/to/tela","args":["local-mcp"]}}}
~~~

  Use the actual executable path including .exe on Windows, with JSON escaping.
  Do not paste JSON into a Command field.

Local and Remote use the same bare MCP tool IDs (host namespaces distinguish servers):
`open_workspace`, `list_directory`, `search_text`, `read`, `read_many`,
`apply_patch`, `exec_command`, `write_stdin`, `list_processes`, `process_status`,
`show_changes`. The same tool schemas and authority checks apply on both transports.

Permission modes use only --permission full (default, 11 tools), --permission files
(8 tools, no shell or Git review) or --permission read-only (7 tools, no file changes).
Use the same flag with config, doctor and probe. Opening a workspace records private
service state; show_changes can record review state. Neither is annotated read-only.
Restricted modes still allow opening approved workspaces without creating Git baselines.
Full-mode commands execute with the OS user's permissions, not a workspace sandbox.
Local restrictions do not change Remote authority. Only supported hosts that can
launch local stdio processes can use this transport.

The doctor checks installation, service, folder policy and catalog; probe additionally
launches the generated stdio registration and verifies the permission-filtered tool
contract without opening a workspace. Neither proves host consent. A valid empty
catalog can mean no applied approved folders. Local MCP never starts Chat by default;
explicitly add --auto-start to the registration (or generate it with
tela local-mcp config --auto-start) to allow starting the owned service. Explicit stop
intent and unverified ownership block lazy start. Verify a harmless read and then
any permitted write/command with host consent.

### Display names

Both editions share the same display-name preferences; these do not change
tool IDs, folder permissions or OAuth grants.

```sh
tela mcp-names
tela mcp-names device "My laptop"
tela mcp-names local-suffix true
tela mcp-names local-suffix false
tela mcp-names device none
tela mcp-names device auto
```

Local defaults to Tela Local; Remote uses Tela Remote (device). New local
sessions read the saved preference. Refresh the generated ChatGPT plugin source
with `tela local-mcp register` if needed; the host owns its own registration and
display name. Apply Remote metadata through the normal Gateway lifecycle.

## Remote HTTPS

Follow [Remote MCP access](remote-mcp-access.md) to configure the canonical
HTTPS /tela endpoint, start Gateway, enable admission and authorize in the
host. This reaches the endpoint's computer, not necessarily the computer
displaying the AI client. Cloud hosts cannot launch local stdio; local
Desktop-only plugins do not work on Web/mobile clients.

A prepared plugin source or ready Gateway does not prove external host
consent. Use the host's official registration UI or documented CLI.

## Repair, update and removal

Review a plan before applying it; keep active commands, Web jobs and setup
windows settled first. Use a trusted external matching package for repair.

```sh
./tela repair --dry-run
./tela repair --apply
```

On full macOS, a release published in the update feed is downloaded and
installed by itself once no command, Web job or agent request is running and
no Tela window is open; the menu bar app then reopens. Turn this off with
**Install updates automatically when no work is running** in Settings. To
update by hand, use Check for Updates and Install and Relaunch. Current
previews are not in the feed and are installed manually. The CLI whole-payload upgrade path is not supported
for this signed app. On Windows/Linux or the standalone Chat edition use a
matching new package (same edition):

```sh
./tela upgrade --dry-run
./tela upgrade --apply
```

Pass `--payload /absolute/package-directory` if using a different matching
package directory. If interrupted, follow [upgrade recovery](upgrade-recovery.md).
Do not delete journals or force-stop owners to make a plan pass.

For a different edition or an unsupported older installation, use the
installed release's own keep-data removal procedure, then a fresh install of
the target package. Do not edit manifests. See
[Desktop independence](official-desktop-provider.md) before removing old
host-owned configuration dependencies.

Default uninstall preserves saved configuration, state, profiles and
credentials. Run apply from a separately extracted package, not the installed
launcher directory. The macOS maintenance UI can stage the external runner.

```sh
./tela uninstall --dry-run
./tela uninstall --apply
```

Only when the owner explicitly wants to remove Tela-owned saved data:

```sh
./tela uninstall --dry-run --remove-data
./tela uninstall --apply --remove-data
```

Check the removal result for `applied: true` and `failedCount: 0`. For a
complete removal also check `manifestRemoved: true`. Confirm the installed
launcher and owned service registrations are gone. Leave any conflicting
resources in place and report their names to the owner.

Unverified/foreign resources remain protected. Original Desktop, user
projects, account conversations and other applications are not owned by
Tela's local uninstaller. Remove the MCP connection in each external host
separately. Retained folder approvals may be reused after reinstall; prepare
the plugin source again when offered. The host controls its consent.

See [ownership lifecycle](product-lifecycle.md) for state, service
coordination and removal boundaries. For an uncertain local command, use
the workspace's process tools rather than issuing it again.

## Host documentation

- [OpenAI plugin connection](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- [OpenAI Desktop-only plugins](https://developers.openai.com/plugins/deploy/desktop-only)
- [Gemini CLI MCP](https://geminicli.com/docs/tools/mcp-server/)
