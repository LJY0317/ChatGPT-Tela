# Product lifecycle

Tela uses one ownership-aware install, repair, update and removal lifecycle
for both editions. User instructions are in [installation](consumer-installation.md);
this document defines the implementation boundary.

## Ownership and plan

```text
inspect -> plan -> apply -> verify
```

A versioned install ownership manifest binds the exact install identity to
resource identities, ownership markers, fingerprints and creation intent.
It is not a secret store. A prepared plan is evidence of what was observed,
not permission to expand a later mutation. Reobserve at apply and before
destructive effects. Unknown, foreign or drifted resources are preserved.

Product-owned resources include:

- installed payload and generated launch helpers;
- Chat/Gateway registrations and the full macOS menu registration;
- config, state, cache, log and runtime roots;
- owned browser profiles and associated metadata in the combined edition;
- exact generated local MCP plugin source, where its ownership is proven;
- exact managed Funnel route leases and owned platform credential entries;
- bounded Chat execution, review and generated recovery state;
- eligible managed worktree resources, only when their ownership is proven.

Approved project folders are references, never install-owned data. The user
owns their source, commits and files. Changing folder access removes or adds
permission, not ownership. Do not remove an active or dirty worktree, one with
commits that no branch or tag holds, or an external directory merely because
Tela used it.

Browser profiles that predate an ownership marker are not silently claimed.
An account's remote conversation, login in the official host, other plugins
and unrelated account configuration remain outside local uninstall authority.
See [Desktop independence](official-desktop-provider.md).

### Install receipt

The package declares its edition, version, launch entrypoints, payload
resources, service definitions and supported lifecycle protocols. Validate
the exact package contents, then reserve creation intents for planned
resources. Publish the receipt only for verified payload bytes.

Install verifies an existing identity before reuse. A planned keep/preserve
cannot become a create because the resource disappeared after planning;
a planned create cannot overwrite a newly appearing foreign object. Interrupted
creation may continue only when the ownership intent and actual artifact
match. Do not adopt a same-named installation or edit its manifest.

Payload symlinks must be relative and resolve inside the payload, not
arbitrary external links. The payload fingerprint binds link text and
bytes. Full macOS verifies the signed app and keeps mutable receipts
outside its signed bundle.

## Path layout

Platform paths come from `packages/product-lifecycle/src/layout.ts`.
Source `bun run cli -- paths` reports resolved locations.
Installed launcher paths are in the [installation guide](consumer-installation.md#install).

| Category | macOS | Windows | Linux |
| --- | --- | --- | --- |
| config | ~/Library/Application Support/Tela/config | %APPDATA%/Tela | XDG_CONFIG_HOME/tela |
| state | ~/Library/Application Support/Tela/state | %LOCALAPPDATA%/Tela/state | XDG_STATE_HOME/tela |
| runtime | ~/Library/Application Support/Tela/runtime | %LOCALAPPDATA%/Tela/runtime | XDG_RUNTIME_DIR/tela, else state/runtime |
| cache | ~/Library/Caches/Tela | %LOCALAPPDATA%/Tela/cache | XDG_CACHE_HOME/tela |
| logs | ~/Library/Logs/Tela | %LOCALAPPDATA%/Tela/logs | state/logs |

Linux defaults for unset XDG variables are the standard home-relative
.config, .local/state, .cache and .local/share locations.

- `config/product-v1.json`: runtime/exposure config; use configure, not
  a hand edit of an active installation.
- `config/preferences-v1.json`: UI and display preferences.
- `config/web-delegation.json`: independent Web settings; see
  [Web configuration](multi-provider-web-delegation.md#configuration-and-cli).
- `state/install/`: install ownership/receipt and lifecycle state.
- `state/services/<service>/`: each service's own durable state.
- `runtime/services/<service>/descriptor.json`: ephemeral authenticated
  loopback endpoint, install/instance identity, PID, token and start time.
- `runtime/activities/`: bounded product activity claims for setup and
  Web runtime ownership.

Keep all credentials, descriptors and saved profile files private.
A generated path is not permission to delete unverified external files.
See [diagnostics](diagnostics.md#storage-and-retention) for log limits.

## Service control and platform adapters

New packages declare Chat and Gateway. Both editions can use Chat without
Gateway; the full package additionally carries browser runtime entrypoints.
The registration targets the stable launcher, which verifies the package
receipt and dispatches the declared service.

Platform service definitions are owned individually:

| Platform | Control boundary |
| --- | --- |
| macOS | current-user launchd LaunchAgents, exact plist and loaded definition |
| Linux | systemd user units, exact fragment and absence of foreign overrides |
| Windows | current-user interactive Scheduled Tasks, exact action/principal/settings |

The actual loaded registration and recorded ownership must agree. Matching a
label, a local marker or a PID alone is insufficient. A temporary HOME by
itself does not isolate OS service-manager labels.

The optional bundled macOS registration path verifies the containing
application, sealed plist and ServiceManagement identity. An unowned
approval-required registration is not adopted. Real GUI acceptance is a
separate release gate.

### Readiness and stop

Start/restart is complete only with authenticated ready status from the
expected service, install and instance, not merely a successful OS command.
Descriptor publication may lag process creation; use one bounded readiness
observation. An already running registration still requires proof.

A descriptor that is missing/unreachable while a registration is running
does not authorize platform kill or replacement. Normal shutdown requires
the owning service to acknowledge its lifecycle, then prove exit as needed.
No forced-PID fallback is offered. A timeout/unknown owner remains protected.

Local MCP can explicitly opt into starting Chat; an explicit Stop intent
blocks lazy start. Starting only Gateway is not permission to start Chat,
or to enable Remote. See [Local MCP](consumer-installation.md#local-clients)
and [Remote MCP](remote-mcp-access.md).

The UI is independent of service ownership. Opening/closing the menu or
Control Center does not in itself settle a command or browser task. Full
macOS has an owned menu registration; standalone Chat UI is on demand.

## Active work and transitions

Install/update/repair/cancel/removal and installed service mutations use a
product-owned writer lock and existing transition metadata. The lock prevents
concurrent product lifecycle owners, not arbitrary external OS or host
actions. A new process obtaining it must still reconcile any journal and
outstanding activity. Never remove a journal merely to obtain launch authority.

Chat maintenance uses its authenticated readiness/stop contract and existing
command reservations. A previous idle observation is advisory; work may
arrive before actual stop admission. Preserve an uncertain owner and its
receipts rather than replaying shutdown or commands.

Web setup and delegation share the profile browser lock. Full macOS update
checks the installed Web broker activity; uninstall also checks setup and
Web broker activities. Active or unverified activity can block removal.
Before any lifecycle apply, finish browser jobs and close setup/inspection
windows. Do not assume that a retired UI or a returned ask implies the
broker has already released the packaged resources.

The current same-edition package lifecycle supports matching update, repair
and uninstall. Use the old release's own keep-data removal then fresh install
when changing editions or when the old layout is unsupported. Do not
manufacture compatibility by editing metadata.

### Persistent format

The package manifest declares Chat process-store read/write compatibility.
The existing physical store is checked before replacement and Chat startup.
An incompatible reader/format refuses instead of rewriting user state.
Other service readiness is independent of a damaged Chat store.

Verify package and recovery source fingerprints, ownership and declared
protocols before service shutdown. While a transition is pending, ordinary
service starts must not revive a quiesced source. At the recorded final
checkpoint only the intended resume services can start through the owning
lifecycle.

See [upgrade recovery](upgrade-recovery.md) for the precise recovery sequence
and Sparkle behavior. Unverified stop/replace effects remain pending.

## Configuration and setup

Install is not connect. First-use UI uses receipt-verified bootstrap status.
Missing config is an opportunity to set optional Remote settings; invalid
configuration must not be silently replaced. New config persists Off before
publishing the endpoint configuration. First-use stdin input is bounded.
Use `configure --stdin --if-missing` or the documented file path.

If Gateway was already started unconfigured, restart only that service
after saving its first configuration. Saved configuration, listener state
and external route state are different facts. Authorization happens at the
actual public host boundary.

Independent profile login uses the packaged setup entrypoints, install
ownership and the same profile browser lock. A verified login is not proof
of provider connector consent. Setup must not launch a model turn or alter
the official Desktop.

## Uninstall and keep-data behavior

Uninstall is reviewable and must be executed from an external extracted
package (or the separately staged maintenance runner), not an installed
binary directory.

The operator observes the exact install, activities, selected data policy,
normal service shutdown and resource ownership. It:

1. stops new admitted Gateway work and asks exact running services to settle;
2. removes verified service/menu registrations and the exact owned route;
3. handles managed workspace/review resources within their ownership boundary;
4. removes only the selected, verified product-generated resources;
5. removes the owned payload and finalizes its metadata.

A refused or uncertain service stop preserves dependent resources.
Other independently owned resources may be handled only when their own
admission/ownership and removal dependencies are satisfied. The plan
reports protected items rather than guessing completion.

Default keep-data removal preserves configuration, saved profiles,
credentials and state. `--remove-data` is an explicit opt-in to removal
of verified Tela-owned saved data, not permission to delete other
applications, user projects, external profiles or account conversations.
Unmarked/drifted browser directories are reported and preserved.
A host's plugin or MCP registration must be disconnected through the host.

The current lifecycle never edits official Desktop configuration. Older
three-service previews must use their own release to restore their settings
and remove the installation with data kept; see
[Desktop independence](official-desktop-provider.md).

A durable removal checkpoint protects the namespace through finalization.
Only final metadata cleanup may resume on proof of former owner absence.
Unknown claims, drifted resources and interrupted destructive work are
not permission to replay the removal. See [upgrade recovery](upgrade-recovery.md#removal-finalization).

### Funnel and credentials

Managed Tailscale uses one exact owned set of MCP/OAuth paths. Verify the
route before release. A proxy maintained by the user or another tool
remains external; do not reset global Serve/Funnel configuration or claim
external reachability has ceased based on local listener closure.

Credential ownership records identity only. Store secrets using the existing
platform credential or private owned state mechanism; never print them
in an uninstall plan. Remove only entries whose owner is still proven.

See [Remote MCP](remote-mcp-access.md#disable-and-drain) for the admission,
drain and public route boundary.

## Acceptance

Fixture service managers can prove composition and refusal behavior, but not
actual host registration, signing trust, OS lifecycle or provider consent.
Use isolated disposable identities and exact cleanup in tests, then
authorized real-host acceptance before release. Do not test a destructive
transition against a user's running service or account to resolve an
otherwise synthetic test failure.
