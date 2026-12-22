# Official Desktop independence

Official ChatGPT Desktop and Native Codex work without Tela. They own their inference,
local work, configuration, login and conversations. Tela's Web CLI uses its own browser
profiles, needs no official app and never changes its model or history. The Local MCP
plugin is a separate connection that you install, authorize and remove in the host.

## Upgrade and removal safety

The current launcher never edits the official app's configuration. Older three-service
previews did. Remove them with their own release, keeping data, so that it restores
exactly the settings it owned; then install the current package. See
[installation](consumer-installation.md#repair-update-and-removal). Never edit an unowned
provider, model setting, account or history to force this.

The release gate for this is in the [roadmap](roadmap.md#p0-official-desktop-stays-independent).
