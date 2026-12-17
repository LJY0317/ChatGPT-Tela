# Architecture

Tela has two independent user-facing capabilities:

- Tela Chat: the local workspace/file/command engine, with Local MCP over stdio
  and optional Remote MCP through Gateway.
- Tela Work: independent Web delegation, using isolated provider profiles and
  an on-demand browser runtime. It can be coordinated from any host and uses
  authorized MCP for device-local effects.

Standalone Tela Chat contains the former capability; the combined Tela package
contains both. See [installation](consumer-installation.md).
Official ChatGPT Desktop and Native Codex remain first-party-owned.
They do not need a Tela backend for their own inference, local tools or history.
An MCP connection is optional and subject to its own authorization.

## Runtime topology

```text
Local host -- stdio MCP --> installed launcher --> Chat
Remote host -- HTTPS/OAuth MCP --> Gateway --> Chat
Coordinator -- tela web --> provider/profile broker --> provider Web UI
Provider Web UI -- authorized Remote MCP --> Gateway --> Chat
```

Only Chat and Gateway are background services in a newly built package.
Gateway is optional for local operation. Web brokers are per-provider,
per-slot Electron processes started on demand; they are not installed
background services. The browser provider can still be waiting after its
local observer disappears. Chat command ownership and browser turn ownership
are different lifetimes.

The launcher dispatches installed commands from the package manifest.
It revalidates the receipt and service identity at the lifecycle boundary.
The macOS menu bar and Control Center are clients, not service authorities.
The standalone Chat entrypoint excludes browser execution/Electron.
Full builds bundle the runtime needed by the independent Web CLI.

## Component map

| Source | Responsibility |
| --- | --- |
| `apps/cli` | Source CLI, Web parsing, per-profile broker, runtime composition and diagnostics |
| `apps/packaged-launcher` | Installed launcher, shared lifecycle commands, service controls, Web entrypoint |
| `apps/chat-daemon`, `packages/chat-service` | Workspace approvals, instruction discovery, files, patches, execution, review and process receipts |
| `apps/gateway-daemon`, `packages/gateway` | Remote HTTP MCP, admission, dynamic Chat backend and private lifecycle status |
| `apps/local-mcp`, `packages/mcp` | Local stdio registration/transport and common MCP tool schemas |
| `packages/http-host`, `packages/service-protocol` | HTTP/loopback transport, validated service contracts and clients |
| `packages/service-supervisor` | Authenticated service discovery, ready/stop/exit observation |
| `packages/product-config`, `packages/credential-store` | Product settings, platform credentials and ownership |
| `packages/product-lifecycle`, `packages/product-uninstall` | Owned resource plans, install/update/repair/removal and transition recovery |
| `packages/tailscale-ingress` | Exact managed Funnel routes and public reachability diagnostics |
| `packages/core` | Shared identity, errors, diagnostics and bounded evidence |
| `packages/web-delegation-core` | Provider contract, session/turn orchestration, policy, archive and configuration |
| `packages/chatgpt` | ChatGPT semantic Web adapter, model/composer/approval/answer behavior |
| `packages/chatgpt-profile` | Isolated ChatGPT browser partition, account and setup proof |
| `packages/provider-gemini-web` | Gemini Chat and durable Task adapter |
| `packages/provider-ai-studio-web` | AI Studio Playground adapter |
| `packages/provider-claude-web` | Claude Chat adapter |
| `packages/browser-host`, `packages/electron-host` | Browser leases, capabilities, input/observation and Electron implementation |
| `apps/profile-setup`, `apps/gemini-profile-setup` | Interactive provider sign-in |
| `apps/menu-bar-macos` | AppKit Control Center/menu and maintenance UI |
| `apps/package-build`, `apps/package-smoke` | Payload composition and isolated acceptance |

The Web core is independent of Electron and provider DOM. Adapters consume
a BrowserHost contract; the CLI runtime composes the actual host. Do not
duplicate the execution engine per provider or implement a second transport
for a host-specific presentation issue.

## Local execution and MCP

Chat is the single authority for approved workspace roots and operation effects.
Local and Remote expose the same named MCP tools, filtered by authority,
configuration and readiness. See [capability discovery](chat-capability-discovery.md)
for the tool contract and [local registration](consumer-installation.md#connect-tela-chat)
for user instructions.

Workspace approval is not ownership of user files. A workspace ID identifies
an approved root and private service state; it does not turn an arbitrary
shell command into a filesystem/network sandbox. Typed path-based tools check
scope and reject unsafe paths. Shell commands and nonempty input execute with
the OS user's permissions.

The Chat service, not the UI or an MCP client, enforces permission and
dispatch boundaries. The local transport selects its requested permission
subset; it does not modify Remote permissions. A public discovery response is
not authority to bypass a later dispatch check.

### Workspace and instruction continuity

The workspace registry reuses the exact opened root. The instructions returned
by opening the workspace include applicable user-level/project-root material
and advertised nested files. A bounded search can be incomplete; read the
applicable nested instruction file before acting.

The revision receipt permits reuse only when the caller still has the exact
previous instruction set in context. It is not a permission token or a server
guarantee that a model remembers the instructions. Changes return the current
full set; do not merge stale text into it. See
[capability discovery](chat-capability-discovery.md#read-result-projection-and-discovery-diagnostics).

Git change review uses a private baseline; a review call may create or advance
review state. It never commits user changes. Review and test actual effects
before describing a completed coding task. Separate a successfully executed
command from a successfully achieved goal.

### Command ownership and recovery

The execution manager records a command reservation under its workspace and
operation ID before a side effect can be accepted. When the caller chooses an
ID, retain it before the first call. A repeated ID is not authorization to
execute a different request.

A long command can outlive the host request. A process-owner worker exposes a
private bound status/input interface; signed execution/terminal receipts let
the service reconcile the command rather than recreate it. Recovery uses the
existing operation and result evidence, not a guess based on elapsed time or a
PID by itself.

Important distinctions:

- A launch acknowledgement is not a terminal exit result.
- A live PID is not proof of the identity of a replacement process.
- An output read can consume output; an empty input call is not an
  unconditional replay-safe read.
- A disconnected caller is not proof the command was cancelled.
- An exit code is not proof the task's intended files or external effects exist.
- Unknown accepted work blocks conflicting replay; unrelated safe observations
  should remain available.

Use `list_processes` and `process_status` first after uncertain delivery.
See [diagnostics](diagnostics.md#local-command-recovery) for a triage sequence.

Process state uses bounded files and exclusive publication/replacement.
An uncertain write leaves its reservation for reconciliation. Retirement
authenticates the relevant terminal artifacts and records a bounded cleanup
intent; the registry commit precedes artifact removal. POSIX directory sync
and Windows file synchronization have different guarantees; a process-crash
fixture is not a power-loss proof.

## Remote boundary

Gateway serves admitted HTTPS MCP requests and routes them to the current Chat
service. Its private owner status/control uses a different authenticated
loopback boundary from the public endpoint. It must not expose service tokens,
browser state or provider credentials.

Gateway verifies public OAuth and admission before dispatch, including on
already initialized sessions. It can be running without a configured public
listener; Chat works without either public listener or Gateway.

The endpoint determines the computer reached. Client account identity,
display names, IP addresses and conversation names are not physical-device
or task-specific access proof.

Remote disable stops new admission and drains accepted calls without assuming
they were cancelled. Exact route ownership and listener state remain separate.
See [Remote MCP and OAuth](remote-mcp-access.md) for configuration, discovery
and status fields.

## Independent Web execution

A session is bound to provider, execution mode, profile slot and conversation
identity. The archived owning scope takes precedence over defaults on a
follow-up. It is never silently adopted by another provider or account.
The current supported adapters and user commands are in
[Web delegation](multi-provider-web-delegation.md).

### Broker and browser ownership

A profile broker publishes a private endpoint for its exact scope and owning
runtime build. Admission uses current capacity and session identity, not a
queue or automatic slot switch. Models, asks and controls reuse that owner;
the broker retires when its jobs and inspection windows have closed.

Provider profiles share storage only between setup and execution of the same
provider/slot. Browser locks exclude conflicting setup/runtime ownership.
Each delegated job uses owned page leases; opening a separate human inspection
does not grant a delegation write lease or turn-result authority.

The IPC protocol separates pre-connect refusal from lost replies after a
possible delivery. Only a proven pre-delivery failure can authorize starting a
new owner. Do not resend a request whose acceptance may have occurred.

The installed Web runtime acquires a product activity receipt before using
its packaged resources. Lifecycle operations must not replace or remove a
runtime while owned work uses it. See [lifecycle](product-lifecycle.md#active-work-and-transitions).

### Turn admission and completion

The common orchestrator validates session/mode/provider scope and archives
submission intent before dispatch. Gemini Task additionally has its durable
Task attempt/checkpoint. The adapter verifies account, requested model/effort,
connector and composer where supported. A user-owned draft is protected by
default; replacing it requires explicit per-call permission.

Provider UI and network evidence answer distinct questions:

1. Pre-submit proof: the intended editable composer and controls are ready.
2. Dispatch/acceptance: a unique owned Send/Run and provider-observed author
   evidence; passive accepted request evidence can establish submission only.
3. Observation: generation, approvals, error markers and paired answer body
   belong to the exact turn.
4. Completion: the appropriate provider terminal evidence and the owned
   answer; a mounted final control or HTTP response alone is not enough.
5. Local persistence: the result and exact receipt are written to the archive.
6. Delivery: the caller receives the result; delivery failure does not undo
   a provider action or earlier device-local tool effects.

Keep not-submitted, submitted and unconfirmed distinct. A provider error after
submission must not automatically start another turn. Reconcile a known
unresolved ChatGPT turn read-only; recover a Gemini Task through its own
checkpoint. User inspection does not adopt an answer. See
[Web diagnostics](diagnostics.md#web-observation-and-recovery).

### Provider interaction

Discover unstable model names, efforts and UI structures in the actual
provider. A unique display name is allowed only when the adapter supports it
and can verify selection. Unknown/locked/unavailable controls fail before
submission. Avoid provider-specific exceptions in shared orchestration.

Approval automation is separate from MCP authorization. The default is off;
an explicitly enabled policy applies only to supported, recognized controls
in owned turns. Do not infer that an unrelated provider consent, hidden card
or user gesture authorizes a new approval. Manual approval can expose its
owned view without turning the inspection window into a delegation surface.

### Context and retention

Normal follow-ups send only the new user text into the same provider-owned
conversation. Rotation starts a different conversation with explicitly
supplied context; it is not a silent history import.

The archive contains bounded transcript bodies, identities, ownership
receipts and usage observations. The remote provider owns the original
conversation. Local expiry and remote deletion are distinct; never delete
an unproven conversation because a local record expired. The complete
[conversation lifecycle](multi-provider-web-delegation.md#conversation-lifecycle)
is the canonical policy for cleanup, replacement and retention.

### Resource use

Broker state, archived history and live browser occupancy are separate
resources. Do not start a browser for capacity or transcript listing.
No background cleanup daemon or idle inspection loop is needed. Reuse
existing leases and activity evidence, release them at settled boundaries,
and avoid repeated model prompts or context transfer.
See [efficiency contract](token-efficiency.md).

## UI and platform ownership

The macOS Control Center has Home, Remote access, Work (combined edition)
and Settings. Home covers Chat folders, Local MCP and host preparation;
Remote observes the admitted/listener/route contract; Work reads capacity
once when needed and launches existing setup/inspect commands; Settings
exposes maintenance and diagnostic controls. The Chat edition has no Work UI.
The menu bar is an on-demand user control surface, not a scheduler for Web
tasks. Preserve live text-editor composition and keyboard focus during
status refresh.

An original Desktop app remains an independent user-owned application.
Do not quit, reopen or mutate it to make Tela readiness pass. Use its official
tools for Native work. See [Desktop independence](official-desktop-provider.md).

Platform lifecycle adapters use launchd, systemd user units or current-user
Scheduled Tasks. Service registration, process identity, endpoint
authentication, payload ownership and ready status are separate facts.
Lifecycle and credential stores have their own scoped responsibilities.
The [ownership lifecycle](product-lifecycle.md) and
[upgrade recovery](upgrade-recovery.md) specify the mutation boundaries.

## Development evidence

Unit/fixture tests prove their exercised boundaries only. A built executable,
a locally ready service, a real OS installation, and an authorized AI host
successfully completing a task are separate acceptance levels. Use
[development and release](agent-workflow.md) and [remaining work](roadmap.md).
