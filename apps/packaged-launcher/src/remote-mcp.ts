import { join } from "node:path";
import { CliRefusalError } from "@tela/core";
import { readProductConfigIfPresent } from "@tela/product-config";
import { readServiceRuntimeDescriptor } from "@tela/service-protocol";
import { prepareRemoteMcpControlDirectory, remoteMcpControlDirectory, withPackagedTransitionOwner, type ProductPathOptions } from "@tela/product-lifecycle";
import { REMOTE_MCP_ACCESS_FILE, readRemoteMcpAccessPolicy, remoteMcpToolAdmission, writeRemoteMcpAccessPolicy,
  parseRemoteMcpIngressObservation, type RemoteMcpIngressObservation,
  type RemoteMcpAccessPolicy, type RemoteMcpToolAdmission } from "@tela/gateway";
import { verifyInstalledPackage } from "./runtime";

export interface RemoteMcpAccessSnapshot extends RemoteMcpIngressObservation {
  readonly contractVersion: 1;
  readonly authentication: "none" | "oauth" | "unconfigured" | "unknown";
  readonly configurationState: "configured" | "unconfigured" | "invalid";
  readonly policy: RemoteMcpAccessPolicy;
  readonly endpointConfigured: boolean;
  readonly desiredAdmission: RemoteMcpToolAdmission;
  readonly observedAdmission: RemoteMcpToolAdmission | "unknown";
  readonly applied: boolean;
}

/** Guide the caller after a policy change without changing the observation or replaying it. */
export function remoteMcpCliOutput(action: string, snapshot: RemoteMcpAccessSnapshot) {
  if (action === "status") return snapshot;
  const note = snapshot.transportState === "draining" || snapshot.transportState === "closing"
    ? "Accepted work may still be finishing. Observe status before considering another change."
    : snapshot.transportState === "starting"
      ? "Listener startup is still in progress. Observe status before considering another change."
      : !snapshot.applied || snapshot.transportState === "unknown" || snapshot.transportState === "start-failed" || snapshot.transportState === "cleanup-failed"
        || action === "disable" && snapshot.routeState === "unknown"
        ? "The saved policy is not proof of the final listener and route state. Review the observed state before retrying; do not restart services solely to confirm a change."
        : action === "disable" && (snapshot.routeState === "external" || snapshot.routeState === "preserved")
          ? "The remaining route is outside Tela's verified removal scope. Review status; do not remove a foreign route."
          : undefined;
  return note ? { ...snapshot, nextAction: { command: "tela remote-mcp status", note } } : snapshot;
}

/** Compare saved intent with the exact live, authenticated Gateway control-plane response.
 * A mutation requests reconciliation over loopback; status alone never mutates. */
export async function observeRemoteMcpAccess(input: {
  readonly policy: RemoteMcpAccessPolicy;
  readonly endpointConfigured: boolean;
  readonly configurationInvalid?: boolean;
  readonly authentication?: "none" | "oauth";
  readonly installId: string;
  readonly descriptorPath: string;
  readonly apply?: boolean;
}): Promise<RemoteMcpAccessSnapshot> {
  const desiredAdmission = remoteMcpToolAdmission(input.policy, input.endpointConfigured);
  const base = { contractVersion: 1 as const,
    authentication: input.configurationInvalid ? "unknown" as const : input.endpointConfigured ? (input.authentication ?? "none") : "unconfigured" as const,
    configurationState: input.configurationInvalid ? "invalid" as const : input.endpointConfigured ? "configured" as const : "unconfigured" as const,
    policy: input.policy, endpointConfigured: input.endpointConfigured, desiredAdmission };
  try {
    const descriptor = readServiceRuntimeDescriptor(input.descriptorPath);
    if (descriptor?.service !== "gateway" || descriptor.installId !== input.installId) throw Error("Gateway owner unavailable");
    const request = (apply: boolean) => fetch(new URL(apply ? "v1/remote-mcp-access/apply" : "v1/remote-mcp-access", descriptor.endpoint), {
      method: apply ? "POST" : "GET",
      headers: { authorization: "Bearer " + descriptor.bearerToken },
      signal: AbortSignal.timeout(3000), redirect: "error",
    });
    let response = await request(input.apply === true);
    // Older Gateways may understand the saved policy but not transport control.
    // Never replay the mutation; fall back only to a read-only observation.
    if (input.apply && response.status === 404) response = await request(false);
    if (!response.ok) throw Error("Gateway remote admission status unavailable");
    const observed = await response.json() as Record<string, unknown>;
    if (observed.contractVersion !== 1 || observed.instanceId !== descriptor.instanceId
      || typeof observed.endpointConfigured !== "boolean"
      || (observed.admission !== "allowed" && observed.admission !== "blocked")) throw Error("Invalid Gateway remote admission response");
    return { ...base, ...parseRemoteMcpIngressObservation(observed), observedAdmission: observed.admission,
      applied: !input.configurationInvalid && observed.policy === input.policy && observed.endpointConfigured === input.endpointConfigured
        && observed.admission === desiredAdmission
        && (observed.authentication === base.authentication || (observed.authentication === undefined && base.authentication !== "oauth")) };
  } catch {
    return { ...base, transportState: "unknown", routeState: "unknown", observedAdmission: "unknown", applied: false };
  }
}

export async function runPackagedRemoteMcpCommand(args: readonly string[], input: {
  readonly payloadRoot: string;
  readonly launcherExecutablePath?: string;
  readonly pathOptions?: ProductPathOptions;
}): Promise<RemoteMcpAccessSnapshot> {
  const action = args[1];
  if (args[0] !== "remote-mcp" || !((action === "status" || action === "disable") && args.length === 2
    || action === "enable" && (args.length === 2 || args.length === 3 && args[2] === "--allow-unauthenticated-development"))) {
    throw new CliRefusalError("usage: remote-mcp <status|disable> | remote-mcp enable [--allow-unauthenticated-development]");
  }
  const { paths, ownership, manifest } = verifyInstalledPackage(input);
  const operation = async () => {
    let endpointConfigured = false, configurationInvalid = false;
    let authentication: "none" | "oauth" = "none";
    try {
      const config = readProductConfigIfPresent(join(paths.configRoot, "product-v1.json"));
      endpointConfigured = Boolean(config);
      if (config) authentication = config.exposure.authentication;
    }
    catch { configurationInvalid = true; }
    // A broken endpoint configuration must not prevent the owner from
    // withdrawing admission from a daemon that still has its old config.
    if (action !== "status") {
      verifyInstalledPackage(input);
      if (action === "enable" && !endpointConfigured) throw new CliRefusalError("Configure a valid remote MCP endpoint explicitly before enabling access");
      if (action === "enable" && authentication === "none" && args[2] !== "--allow-unauthenticated-development") throw new CliRefusalError("Unauthenticated development access requires --allow-unauthenticated-development");
      if (action === "enable" && authentication === "oauth" && args[2]) throw new CliRefusalError("OAuth access does not accept the unauthenticated development flag");
      const directory = await prepareRemoteMcpControlDirectory({ paths,
        installId: ownership.installId, productVersion: ownership.productVersion });
      writeRemoteMcpAccessPolicy(join(directory, REMOTE_MCP_ACCESS_FILE), action === "enable");
    }
    let policy: RemoteMcpAccessPolicy;
    try {
      const selected = remoteMcpControlDirectory(paths, ownership.installId);
      policy = readRemoteMcpAccessPolicy(join(selected.directory, REMOTE_MCP_ACCESS_FILE),
        selected.dedicated || manifest.edition === "chat" || authentication === "oauth");
    } catch { policy = "invalid"; }
    return observeRemoteMcpAccess({ policy, endpointConfigured, configurationInvalid, authentication,
      installId: ownership.installId, descriptorPath: join(paths.serviceRuntime("gateway"), "descriptor.json"), apply: action !== "status" });
  };
  return action === "status" ? operation() : withPackagedTransitionOwner({ paths, installId: ownership.installId }, operation);
}
