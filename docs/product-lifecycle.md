# Product lifecycle

One ownership-aware lifecycle installs, repairs, updates and removes both
editions. User steps are in [installation](consumer-installation.md); this
document defines the implementation boundary.

## Ownership and plan

```text
inspect -> plan -> apply -> verify
```

An ownership manifest binds one installation to its resources, markers,
fingerprints and creation intents. It holds no secrets. A plan records what was
seen and is checked again before every effect. Unknown, foreign or changed
resources are preserved.

Tela owns:

- the installed payload and generated launch helpers;
- Chat and Gateway registrations and the full macOS menu registration;
- its config, state, cache, log and runtime folders;
- browser profiles it created, in the combined edition;
- the generated local MCP plugin source;
- exact managed Funnel routes and its own credential entries;
- Chat execution, review and recovery state;
- worktrees it created, while ownership is proven.

Approved project folders are references. Source, commits and files belong to the
user, and changing access never changes ownership. Never remove an active or
dirty worktree, one with commits that no branch or tag holds, or an external
folder. Remote conversations, host logins, other plugins and unmarked browser
profiles are outside local removal.

### Install receipt

The package declares edition, version, entrypoints, payload, services and
lifecycle protocols. Install checks the exact contents, reserves creation intents
and publishes the receipt only for verified bytes. A planned "keep" never becomes
a "create" because something vanished, and a planned "create" never overwrites
something new. An interrupted creation continues only when intent and artifact
match. Payload symlinks must stay inside the payload. Full macOS verifies the
signed app and keeps changing receipts outside its bundle.

## Path layout

Paths come from `packages/product-lifecycle/src/layout.ts`;
`bun run cli -- paths` prints them. Launcher paths are in the
[installation guide](consumer-installation.md#install).

| Category | macOS | Windows | Linux |
| --- | --- | --- | --- |
| config | ~/Library/Application Support/Tela/config | %APPDATA%/Tela | XDG_CONFIG_HOME/tela |
| state | ~/Library/Application Support/Tela/state | %LOCALAPPDATA%/Tela/state | XDG_STATE_HOME/tela |
| runtime | ~/Library/Application Support/Tela/runtime | %LOCALAPPDATA%/Tela/runtime | XDG_RUNTIME_DIR/tela, else state/runtime |
| cache | ~/Library/Caches/Tela | %LOCALAPPDATA%/Tela/cache | XDG_CACHE_HOME/tela |
| logs | ~/Library/Logs/Tela | %LOCALAPPDATA%/Tela/logs | state/logs |

Unset XDG variables use the standard `.config`, `.local/state`, `.cache` and
`.local/share` folders in the home directory.

| File | Content |
| --- | --- |
| `config/product-v1.json` | Runtime and exposure; change it with `configure` |
| `config/preferences-v1.json` | UI and display preferences |
| `config/web-delegation.json` | [Web settings](multi-provider-web-delegation.md#settings) |
| `state/install/` | Ownership, receipt and lifecycle state |
| `state/services/<service>/` | Each service's durable state |
| `runtime/services/<service>/descriptor.json` | Authenticated loopback endpoint, identity, PID, token, start time |
| `runtime/activities/` | Claims that setup and Web work are active |

Credentials, descriptors and profile files are private.

## Service control

Packages declare Chat and Gateway. Registrations start the stable launcher, which
checks the receipt and dispatches the service.

| Platform | Control boundary |
| --- | --- |
| macOS | current-user launchd LaunchAgents, exact plist and loaded definition |
| Linux | systemd user units, exact fragment and absence of foreign overrides |
| Windows | current-user interactive Scheduled Tasks, exact action/principal/settings |

The loaded registration must match recorded ownership; a label, marker or PID
alone is not enough. A temporary HOME does not isolate service-manager labels. The
optional bundled macOS registration checks the containing app, sealed plist and
ServiceManagement identity, and does not adopt an unowned one.

### Readiness and stop

A start is complete only with an authenticated ready status from the expected
service, installation and instance. The descriptor can appear later than the
process, so one bounded wait covers it. A normal stop needs the service's
acknowledgement and proof of exit where required. A missing or unreachable
descriptor, a timeout or an unknown owner never permits a kill, and there is no
forced fallback.

Local MCP starts Chat only when asked to, and an explicit stop blocks that.
Starting Gateway starts neither Chat nor Remote access. Closing the UI settles
nothing.

## Active work and transitions

All installs, updates, repairs, cancellations, removals and service changes share
one writer lock. It excludes other Tela lifecycle work, not outside actions, and a
new holder must still settle any journal. Never delete a journal to get the lock.

An idle reading is advisory; work can arrive before the stop is admitted. Keep an
uncertain owner and its receipts instead of repeating a shutdown. Full macOS
updates check Web activity, and removal also checks setup. Finish browser jobs and
close setup and inspection windows first. A returned `ask` does not mean that the
broker has already stopped.

Update, repair and removal work within one edition. To change edition, or from an
unsupported older layout, use the old release's own keep-data removal and then a
fresh install.

The manifest declares which Chat process-store formats it reads and writes. An
incompatible store refuses instead of rewriting user state. During a pending
transition, ordinary starts cannot revive a stopped service. See
[upgrade recovery](upgrade-recovery.md).

## Configuration and setup

Installing is not connecting. A missing configuration offers optional Remote
setup; an invalid one is never replaced silently. New configuration saves Remote
as off before the endpoint is published. Use
`configure --stdin --if-missing` or `configure --file`. If Gateway was already
running unconfigured, restart only Gateway.

Provider sign-in uses the packaged setup, install ownership and the profile's
browser lock. It never sends a prompt or changes the official Desktop.

## Uninstall and keep-data behavior

Removal is reviewable and runs from an extracted package outside the
installation, or from the staged maintenance runner. It:

1. stops new Gateway work and asks the running services to settle;
2. removes verified registrations and the exact owned route;
3. handles managed workspaces within their ownership;
4. removes the selected, verified resources;
5. removes the payload and finishes its metadata.

A refused or uncertain stop preserves whatever depends on it, and the plan lists
what is protected. By default configuration, profiles, credentials and state stay.
`--remove-data` also removes verified Tela-owned data, never other applications,
projects, external profiles or account conversations. Hosts must disconnect their
own MCP registration.

Older three-service previews must be removed with their own release, which also
restores their Desktop settings; see
[Desktop independence](official-desktop-provider.md). A durable checkpoint
protects an unfinished removal; see
[removal finalization](upgrade-recovery.md#removal-finalization).

Managed Tailscale uses one exact owned set of MCP and OAuth paths. A proxy kept by
the user stays, and global Serve/Funnel settings are never reset. Credential
records hold identity only; secrets stay in the platform store or private owned
state and are never printed.

## Acceptance

Fixture service managers prove composition and refusals, not real registration,
signing trust, OS behavior or consent. Use disposable identities in tests and an
authorized real host before release. Isolate every fixture from the live
installation, including its ownership ledger, and never try a destructive
transition on a user's running services.
