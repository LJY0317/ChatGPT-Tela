# Remote MCP and OAuth

Remote is optional and off by default. It lets an authorized cloud or web host use
the computer that runs Gateway. It proves nothing about the caller's device and
gives no access to other computers.

Gemini web needs **Tela Remote MCP** for file and command work; **Tela Local MCP** is
for apps on this computer. Turning Remote off therefore also stops tool calls of Web
delegates. Remote offers the same [11 tools](chat-capability-discovery.md) as Local
in full mode; reconnect the host if it still shows old schemas after an upgrade.

## Configure and connect

Remote calls always have full permission inside approved folders. Approve only
folders in which the remote host may read, change and run commands.

### 1. Prepare an HTTPS address

For Tailscale Funnel, in the tailnet admin console:

1. DNS: enable MagicDNS and **HTTPS Certificates**.
2. Access controls: grant the `funnel` node attribute to this device. The console's
   **Add Funnel to policy** adds a `nodeAttrs` entry for `autogroup:member`.
3. On the device, `tailscale status --json` should list `funnel` and `https` in
   `Self.CapMap`.

The address is the device's MagicDNS name with `/tela`, for example
`https://my-device.example-tailnet.ts.net/tela`. Cloud hosts connect from the
internet, so a tailnet-only Serve address is not enough. An existing HTTPS reverse
proxy also works; it stays yours, and must forward all paths listed under
[OAuth](#oauth) to Gateway.

### 2. Write the configuration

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

For a managed Funnel use `"kind": "tailscale-funnel"` and add
`"tailscaleCli": "tailscale"`. Use your own address and a free local port.

### 3. Turn it on

```sh
tela configure --file /absolute/product-config.json
tela services start gateway
tela remote-mcp enable
tela services start chat
tela chat allow-root --path /absolute/folder/to/share
tela chat apply-roots
tela remote-mcp status
tela ingress status --public
```

If Gateway was already running, restart only Gateway after saving the first
configuration. Without an approved folder the host sees no tools, and
`ingress status` reports `local-chat-tools-unavailable` with a `nextAction`.
Unauthenticated MCP requests should return 401 and the protected-resource metadata
200.

### 4. Connect the host

Enter the HTTPS address in the host's MCP connection page and choose OAuth. Approve
the request in the browser with the owner password. On macOS this copies it without
printing it:

```sh
jq -r '.ownerToken' "$HOME/Library/Application Support/Tela/config/remote-mcp-oauth-v1.json" | pbcopy
```

Then check that the tools appear and that a harmless read works. Never share that
file or reuse another service's password.

## OAuth

For the resource `https://example.invalid/tela` the issuer is
`https://example.invalid/tela-oauth`. The routes besides `/tela` are:

- `/.well-known/oauth-protected-resource/tela`
- `/.well-known/oauth-authorization-server/tela-oauth` and
  `/tela-oauth/.well-known/oauth-authorization-server`
- `/tela-oauth/authorize`, `/tela-oauth/token`, `/tela-oauth/register`,
  `/tela-oauth/revoke`

A managed Funnel uses exactly these paths. Tela never takes over the domain root,
resets Serve or changes another program's route. Startup checks the challenge,
metadata and MCP schema; that does not prove a real host's authorization.

- Clients register themselves (DCR), public or confidential. Authorization uses
  one-time tickets and codes, PKCE S256, an exact redirect URI and resource checks.
  A missing scope means `tela`.
- Access tokens last one hour, and refresh grants 30 days without renewal. Refresh
  tokens rotate, except for confidential Google clients, which keep theirs. Google's
  three documented callback hosts and their `/r/` and `/a/` variants are accepted.
- Revoking ends the grant and its access tokens. Every request is checked, and a
  session is bound to the grant that opened it.
- The state file holds the owner password and hashes of client and token secrets,
  not raw tokens.

One approval covers all remote tools. It is neither a permission per tool nor proof
of a device. Changing the configuration needs a Gateway restart, and clients must
authorize again. Missing or mismatched ownership of the policy folder fails closed.

`authentication: "none"` with `allowUnauthenticatedPublicEndpoint: true` exists only
for development. It needs `tela remote-mcp enable --allow-unauthenticated-development`,
and no OAuth failure falls back to it. See the
[MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).

## Local management interface

`tela remote-mcp status` only reads. `enable` and `disable` save the choice and ask
the running Gateway to apply it over an authenticated local channel; no restart is
needed. If the result has a `nextAction`, read the status before changing anything
else. Never repeat a change because its reply was lost.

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

| Field | Meaning |
| --- | --- |
| `policy` | Saved choice: `legacy-enabled`, `enabled`, `disabled` or `invalid` |
| `configurationState` | `configured`, `unconfigured` or `invalid`. Invalid refuses enable, not disable |
| `endpointConfigured` | A valid address is saved; says nothing about the network |
| `authentication` | `oauth`, `none`, `unconfigured` or `unknown` |
| `desiredAdmission` | `allowed` or `blocked`, from saved settings |
| `observedAdmission` | What the running Gateway does: `allowed`, `blocked` or `unknown` |
| `applied` | Saved and observed agree. Not proof that a route is gone or work ended |
| `transportState` | Tela's own listener: `unconfigured`, `not-listening`, `starting`, `listening`, `draining`, `closing`, `start-failed`, `cleanup-failed` or `unknown` |
| `routeState` | Last seen route: `present`, `absent`, `external` (not Tela's), `preserved` (not proven safe to remove), `unconfigured` or `unknown` |

| Combination | Meaning |
| --- | --- |
| Blocked, draining or closing | Off requested; accepted work is finishing |
| Blocked, not-listening, route absent | Off, and Tela's route is gone |
| Blocked, not-listening, route external or preserved | Off; the route was left alone |
| Blocked, unknown or cleanup-failed | New calls blocked if observed; disconnection not verified |
| Allowed, starting or start-failed | On requested; not ready |
| Allowed, listening | On; the host must sign in |

`remote-mcp-tools-paused` in `ingress status` means that Remote is off on purpose.

## Disable and drain

`tela remote-mcp disable` first saves the choice, then refuses new calls, lets
accepted calls and responses finish, closes the listener and removes only Tela's own
exact Funnel paths. It does not cancel a running command. To retry the cleanup, run
the same command again after reading the status.
