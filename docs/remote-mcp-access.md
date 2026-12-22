# Remote MCP and OAuth

Remote is optional in either edition. It reaches the computer hosting Gateway;
it is not proof of the caller's physical device, and it does not authorize
access to another device. Local stdio authority is separate. Web delegates
using Remote share its admission, so disabling it can affect their tool calls;
in particular, Gemini web connects to **Tela Remote MCP** for file and command
tools, whereas **Tela Local MCP** is only for standalone local hosts (prefer
Local when client and server share the same machine). Remote serves the same
11-tool contract as full-mode Local; after upgrading Tela, refresh or reconnect
the Remote connector in the host if it still caches older tool schemas.

## Configure and connect

Create a secret-free `product-v1.json` using the installed configuration command.
Example for an existing HTTPS reverse proxy (use your own endpoint and free
local port):

```json
{
  "version": 1,
  "exposure": {
    "kind": "existing-https",
    "publicUrl": "https://example.invalid/tela",
    "localPort": 18743,
    "authentication": "oauth",
    "allowUnauthenticatedPublicEndpoint": false
  }
}
```

For a managed Tailscale Funnel use `"kind": "tailscale-funnel"` and
`"tailscaleCli": "tailscale"`. Set up Tailscale/Funnel prerequisites yourself.
The endpoint path is /tela.

Tailscale Funnel prerequisites, in the tailnet admin console:

1. DNS: enable MagicDNS and **HTTPS Certificates**.
2. Access controls: grant the `funnel` node attribute to this device. The
   console's **Add Funnel to policy** adds a `nodeAttrs` entry for
   `autogroup:member`.
3. On the device, `tailscale status --json` should list `funnel` and `https`
   in `Self.CapMap`.

The `publicUrl` is the device's MagicDNS name with the `/tela` path, for
example `https://my-device.example-tailnet.ts.net/tela`. This is the URL to
enter in Gemini web or another remote MCP host. Cloud hosts connect from the
internet, so a tailnet-only Serve address is not enough.

An existing HTTPS proxy is externally owned;
Tela cannot promise its removal. See [lifecycle ownership](product-lifecycle.md).

```sh
tela configure --file /absolute/product-config.json
tela services start gateway
tela remote-mcp status
tela remote-mcp enable
tela services start chat
tela chat allow-root --path /absolute/folder/to/share
tela chat apply-roots
tela ingress status --public
```

Remote tools are served by Chat and cover only approved folders. With no
approved folder the host sees an empty tool list: `ingress status` reports
`local-chat-tools-unavailable` with a `nextAction` to approve a folder, and
the server instructions tell the remote model to ask the owner to do so.
Remote calls always have full permission inside approved folders (local
permission modes do not apply), so approve only folders you want the remote
host to read, change and run commands in.
On the route, unauthenticated MCP requests return 401 and the
protected-resource metadata returns 200.

First configuration persists Off before publishing the config. If Gateway
was already started unconfigured, explicitly restart only Gateway after
saving the first settings. Do not overwrite an existing route using an
unsupported configuration change. Use the local-only setup unless you need
Remote. In a supported host's MCP connection UI enter the canonical HTTPS
URL, select OAuth, and approve the authorization in the browser. Verify
discovery and a harmless read. Host eligibility/consent is separate.

## OAuth remote connection (source implementation)

The product configuration selects `authentication: "oauth"` and `allowUnauthenticatedPublicEndpoint: false`. The existing `none` / `true` pair remains explicit development-only compatibility; mismatched pairs are rejected. Changing existing configuration requires an owned Gateway reconfiguration/restart; old clients must reconnect and authorize. New configuration still starts remote access Off. Missing OAuth policy is always Off, even on a legacy Full installation. A recorded dedicated control directory with missing or mismatched ownership fails closed.

For the canonical resource `https://example.invalid/tela`, the issuer is `https://example.invalid/tela-oauth`. The independent routes are:

- `/.well-known/oauth-protected-resource/tela`
- `/.well-known/oauth-authorization-server/tela-oauth` and `/tela-oauth/.well-known/oauth-authorization-server`
- `/tela-oauth/authorize`, `/tela-oauth/token`, `/tela-oauth/register`, `/tela-oauth/revoke`

Managed Funnel acquires/verifies only the exact MCP and additional OAuth paths through its existing ownership manager. Existing HTTPS proxies must forward these paths to the same Gateway. No domain-root OAuth takeover, global Serve reset, or DevSpace route modification is authorized. Startup verifies authentication challenges, metadata, and the MCP schema through a restricted internal probe; this does not prove a real cloud host's authorization.

The owner approves each authorization in the browser with an independently generated owner password. On macOS, after the OAuth listener has initialized, copy it locally without printing it:

```sh
jq -r '.ownerToken' "$HOME/Library/Application Support/Tela/config/remote-mcp-oauth-v1.json" | pbcopy
```

The private owned state file stores the owner password and hashed client/token secrets, not raw access or refresh tokens. DCR supports public and confidential clients; authorization uses one-time approval tickets and codes, PKCE S256, exact registered redirect URI and resource validation. The default `tela` scope is used when omitted. Google registration accepts the three documented callback hosts and `/r/` and `/a/` variants; confidential Google clients retain their refresh token, while other clients rotate refresh tokens. Access tokens expire after one hour and refresh grants after 30 days without renewal. Revocation invalidates the grant and its access tokens. The HTTP boundary checks bearer authorization on every request and binds MCP sessions to the originating grant. Owner approval grants the existing remote tool surface; it is not a per-tool permission or physical-device identity guarantee. Local stdio checks remain independent. Never share the state file or reuse another service's owner password.

Real installed-host authorization remains a separate [release gate](roadmap.md).

## Local management interface

Use the installed launcher, not the public MCP endpoint, for these owner actions:

- `tela remote-mcp status` (read-only)
- `tela remote-mcp disable` (persist the local pause policy and request ingress reconciliation)
- `tela remote-mcp enable` (configured OAuth; owner authorization required)
- `tela remote-mcp enable --allow-unauthenticated-development` (explicit development-only consent; valid configured endpoint required)

Mutations prove the installed payload and config-directory ownership and serialize with the existing packaged lifecycle. The policy is a small versioned file in the owned config directory (legacy unmarked config roots keep their external ownership; a new dedicated owned remote-mcp-control child stores the policy instead); it is written atomically and read at tool admission. The launcher requests reconciliation through the authenticated, loopback-only Gateway control endpoint. The daemon has one serialized ingress owner; status is read-only, while the mutation requests reconciliation and returns the current observation without waiting for an active call to finish. There is no idle polling, apart from the existing retry of failed enabled startup. The owner may explicitly retry cleanup through the same disable command. The remote endpoint is not the control API.

If a policy change is still transitioning, uncertain, or leaves a route outside verified removal scope, the CLI includes a `nextAction` to read `tela remote-mcp status` before considering another change. This guidance never starts or restarts services, retries a mutation, or treats `applied` as final listener/route proof.

Start Gateway explicitly if stopped. A correctly configured running Gateway
does not need a restart to change admission. Unverified observations stay
unknown; never replay a mutation just because its response was lost.

Example status after a successful locally observed disable of a Tela-owned Funnel route:

```json
{
  "contractVersion": 1,
  "authentication": "oauth",
  "configurationState": "configured",
  "policy": "disabled",
  "endpointConfigured": true,
  "desiredAdmission": "blocked",
  "observedAdmission": "blocked",
  "applied": true,
  "transportState": "not-listening",
  "routeState": "absent"
}
```

- `policy`: legacy-enabled, enabled, disabled, or invalid. Saved intent is distinct from the running observation.
- `configurationState`: configured, unconfigured, or invalid. Invalid configuration refuses enable but does not prevent an owner from disabling an already running Gateway. `endpointConfigured` means a valid saved endpoint configuration exists, not proof of network availability.
- `authentication`: oauth, none (explicit development compatibility), unconfigured, or unknown (invalid configuration or unverified old runtime). Saved authentication mode is compared with the running observation before reporting applied.
- `desiredAdmission`: allowed or blocked from saved policy/configuration.
- `observedAdmission`: allowed, blocked, or unknown. The authenticated loopback control endpoint proves the exact running instance; its admission is blocked unless the running policy allows a listening transport. Old/stopped/mismatched Gateways can yield unknown.
- `applied`: saved intent and observed admission/configured state agree. It is not a proof that an external route has been removed or that work was canceled. A corrupted config cannot report applied. A disable may be applied while transport is still draining. Do not use this field alone to display "remote disconnected".
- `transportState`: unconfigured, not-listening, starting, listening, draining, closing, start-failed, cleanup-failed, or unknown. Not-listening is a scoped observation of this daemon's listener, not a claim about every process on the port. Unknown is deliberately distinct from closed.
- `routeState`: unconfigured, unknown, present, external, absent, or preserved. Present means the Tailscale startup route was successfully prepared/verified, not a claim that the route was adopted by Tela. External means the route lifecycle is outside Tela. Absent means the exact configured Funnel route was observed absent by the release manager. Preserved means it was not proven safe to remove. These are last observed states, not continuous external reachability monitoring.

The existing ingress status reports cause `remote-mcp-tools-paused` when the saved policy blocks remote calls. Treat this as intentional policy, not a network error. An explicitly invoked public transport/schema probe remains a separate observation.

The Control Center Remote access page observes this contract.

Interpret the combined state:

| Saved/observed state | Meaning |
| --- | --- |
| Blocked, draining or closing | Off requested; finishing accepted work |
| Blocked, not-listening, route absent | This Tela listener closed; exact owned route absent |
| Blocked, not-listening, route external or preserved | This Tela listener closed; external/foreign route unchanged |
| Blocked, unknown or cleanup-failed | New tools blocked if observed; disconnection not verified |
| Allowed, starting or start-failed | Enable requested; listener not ready |
| Allowed, listening | Remote tool admission available; OAuth sign-in required, or explicit unauthenticated development mode |


## Disable and drain

Disable persists the local pause policy before refusing new public tool dispatches.
Gateway drains admitted calls and accepted HTTP response boundaries, closes
its listener, then releases only its exact owned Funnel paths. Drain is not
cancellation; a command may continue, and an HTTP response is not proof
that the host displayed it. Unknown or external routes remain protected.
Use the same disable command for an explicit retry after inspecting status.

Do not use anonymous public access for consumers. The explicit development-only
configuration pairs authentication none with allowUnauthenticatedPublicEndpoint
true and requires the separate enable acknowledgement. No OAuth failure
falls back to that mode. Consult the
[MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
for discovery, tokens and resource-server requirements.
