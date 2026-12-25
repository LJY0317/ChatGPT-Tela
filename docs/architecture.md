# Architecture

Tela has two independent capabilities:

- **Tela Chat**: the local workspace, file and command engine, reached over
  local stdio MCP or, optionally, Remote MCP through Gateway.
- **Tela Work**: Web delegation with isolated provider profiles and browsers
  started on demand. It works with any coordinating host and uses authorized MCP
  for effects on this computer.

Tela Chat can be installed alone; the combined Tela package has both. Official
ChatGPT Desktop and Native Codex do not depend on Tela for inference, local
tools or history. See [Desktop independence](official-desktop-provider.md).

## Runtime topology

```text
Local host -- stdio MCP --> installed launcher --> Chat
Remote host -- HTTPS/OAuth MCP --> Gateway --> Chat
Coordinator -- tela web --> provider/profile broker --> provider Web UI
Provider Web UI -- authorized Remote MCP --> Gateway --> Chat
```

Only Chat and Gateway are background services, and Gateway is optional. Web
brokers are Electron processes per provider and slot, started on demand. The
launcher dispatches commands from the package manifest and rechecks the receipt
and service identity. The macOS menu bar and Control Center are clients, not
service authorities. The standalone Chat package contains no browser code.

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
| `packages/provider-gemini-web` | Gemini Chat and durable Task adapter |
| `packages/provider-ai-studio-web` | AI Studio Playground adapter |
| `packages/browser-host`, `packages/electron-host` | Browser leases, capabilities, input/observation and Electron implementation |
| `apps/gemini-profile-setup` | Interactive provider sign-in |
| `apps/menu-bar-macos` | AppKit Control Center/menu and maintenance UI |
| `apps/package-build`, `apps/package-smoke` | Payload composition and isolated acceptance |

The Web core knows neither Electron nor provider pages. Adapters use a
BrowserHost contract and the CLI runtime supplies the real host. Do not copy the
execution engine per provider or add a second transport for one host's display
problem.

## Local execution and MCP

Chat is the single authority for approved folders and operation effects. Local
and Remote expose the same tools, filtered by permission, configuration and
readiness; see [Chat tools](chat-capability-discovery.md). The service checks
permission on every call, so a tool being listed is not permission to use it. A
local permission mode does not change Remote's.

Approving a folder does not make Tela the owner of its files and does not
sandbox shell commands. Path-based tools check scope; commands and nonempty
process input run with the OS user's permissions. Change review uses a private
baseline and never commits.

Commands get a filtered environment without provider credentials. On macOS and Linux
their PATH is the one of the user's own terminal: Chat runs the login shell once at
start and at most hourly after that, and takes only PATH from it.

### Command ownership

A command is reserved under its workspace and operation ID before it can start.
It can outlive the request: a separate owner process holds it, offers a private
status and input channel, and signs execution and exit receipts so that the
service can reconcile instead of starting it again.

- A launch acknowledgement is not an exit result.
- A live PID does not identify a replacement process.
- Reading output can consume it.
- A disconnected caller did not cancel the command.
- An exit code does not prove the intended effect.
- Unknown accepted work blocks a conflicting repeat, not unrelated reads.

An uncertain write keeps its reservation. Cleanup first authenticates the final
receipts and commits the registry, then removes files. POSIX directory sync and
Windows file flush give different guarantees, and a process-crash test is no
power-loss proof. For what to do after a lost reply, see
[local command recovery](diagnostics.md#local-command-recovery).

## Remote boundary

Gateway checks OAuth and admission before every dispatch, including on sessions
that already exist, and routes calls to Chat. Its owner control uses a separate
authenticated loopback channel. It never exposes service tokens, browser state
or provider credentials. The endpoint decides which computer is reached; client
names, accounts and addresses do not prove a device. Turning Remote off stops new
calls and lets accepted ones finish. See [Remote MCP](remote-mcp-access.md).

## Independent Web execution

A session belongs to one provider, mode, profile slot and conversation. That
saved scope wins over defaults and is never adopted by another provider or
account. Commands, settings and retention are in
[Web delegation](multi-provider-web-delegation.md).

### Broker and browser

A broker publishes a private endpoint for its exact profile and runtime build,
and later commands reuse it. Admission uses current capacity; it neither queues
nor switches slots. Setup and execution share a browser lock. Each job holds its
own page lease, and a person's inspection window grants no authority over a
turn. The protocol separates a refusal before connecting from a lost reply after
possible delivery; only the first allows starting another owner. The runtime
holds a product activity receipt so that updates and removal wait for it.

### Turns

The orchestrator saves the submission intent before sending. The adapter checks
account, model, effort, connector and message box where the provider allows it.
These facts are proven separately:

1. Before sending: the intended message box and controls are ready.
2. Accepted: one owned Send or Run, with evidence that the provider took it.
3. Observed: generation, approvals, errors and answer belong to this turn.
4. Completed: the provider's own completion evidence and the owned answer. A
   visible button or an HTTP response is not enough.
5. Saved: result and receipt are in the archive.
6. Delivered: the caller has the result. A failed delivery undoes nothing.

Keep not submitted, submitted and unconfirmed distinct, and never start another
turn because of an error after sending.

Model names, efforts and page structure are discovered in the live provider.
Unknown or locked controls fail before sending. Automatic approval applies only
to recognized controls in owned turns.

## Resource use

Capacity and transcript listing never start a browser. There is no cleanup
daemon or idle inspection loop; work happens at settled boundaries. See
[efficiency](token-efficiency.md).

## UI and platform

The macOS Control Center has Home, Remote access, Work (combined edition only)
and Settings. Status refresh must not disturb text being typed or keyboard
focus. Never quit, reopen or change the official Desktop app to make Tela ready.

Services use launchd, systemd user units or current-user Scheduled Tasks.
Registration, process identity, endpoint authentication, payload ownership and
readiness are separate facts. See [lifecycle](product-lifecycle.md) and
[upgrade recovery](upgrade-recovery.md).
