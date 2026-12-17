# Official Desktop independence

Official ChatGPT Desktop and Native Codex must work independently of Tela.
They own their own inference, local work, process/session state, configuration,
login and conversation history. Native-model Work/Codex uses the official
host's Native tools. Ordinary Chat and Web-backed work use their authorized
MCP connection. Tool availability alone is not permission to cross those
boundaries.

Tela's independent Web CLI uses its own provider browser profiles.
It does not require an official Desktop instance, change the official
model selection, or take ownership of the host's saved conversations.
The optional Local MCP plugin is a separate connection: install, enable,
authorize and remove it through the host's supported interface.

## Upgrade and removal safety

For a previously installed release that recorded Tela-owned changes to
the official host configuration, settle its work and restore the exact
owned settings through that release's supported restoration/removal
procedure before removing dependent resources. Never edit an unowned
provider, model setting, account or official history to force a transition.

The current launcher never edits the official host configuration.
Three-service preview installations must be removed with their own release
(keep data) before installing the current package. See
[installation](consumer-installation.md#repair-update-and-removal).

## Release gate

Validate real official Native inference and local work while Tela is
stopped and after an authorized clean removal, using harmless disposable
inputs. Verify that official settings and conversations are preserved.
A mock Native fixture or successful Tela CLI build is not proof.
Do not quit/reopen an unrelated official app just to make Tela ready.

Current installed acceptance remains separate from source verification;
see [roadmap](roadmap.md).
