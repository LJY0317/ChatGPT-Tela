import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { chatApprovedRootsFingerprint, readChatApprovedRootsConfig } from "@tela/chat-service";
import { readOwnershipManifest, resolveProductPaths, type ProductPathOptions } from "@tela/product-lifecycle";
import { readServiceRuntimeDescriptor, type ChatCapabilityContract, type LocalChatPermissionMode } from "@tela/service-protocol";
import { ChatServiceClient, ServiceHttpError, ServiceStatusValidationError } from "@tela/service-protocol/client";
import { verifyInstalledPackage } from "./runtime";

const STANDARD_LOCAL_MCP_ARGS = ["local-mcp"] as const;

interface LocalMcpSetupInput {
  readonly payloadRoot: string;
  readonly launcherExecutablePath: string;
  readonly pathOptions?: ProductPathOptions;
  readonly permissionMode?: LocalChatPermissionMode;
  readonly autoStart?: boolean;
}

function localMcpArgs(mode?: LocalChatPermissionMode, autoStart = false): string[] {
  return [...STANDARD_LOCAL_MCP_ARGS, ...(autoStart ? ["--auto-start"] : []), ...(mode === undefined ? [] : ["--permission", mode])];
}

/** A portable configuration, not an automatic host configuration-file editor.
 * Never emit a remote endpoint, credentials or an unverified downloaded path. */
export function localMcpClientConfig(input: LocalMcpSetupInput) {
  const { manifest, payloadRoot } = verifyInstalledPackage(input);
  return { mcpServers: { "tela-local": {
    command: realpathSync(join(payloadRoot, ...manifest.launcher!.executable.split("/"))),
    args: localMcpArgs(input.permissionMode, input.autoStart),
  } } };
}

type LocalMcpDoctor = {
  contractVersion: 1;
  permissionMode: LocalChatPermissionMode;
  installation: "not-installed" | "unverified" | "verified";
  edition: "unknown" | "full" | "chat";
  service: "not-checked" | "not-observed" | "unverified" | "unreachable" | "ready" | "degraded" | "stopping";
  folders: "not-checked" | "invalid" | "none" | "configured";
  approvedRootCount?: number;
  folderPolicy: "unknown" | "matched" | "pending";
  catalog: "unknown" | "available" | "unavailable";
  capabilityCount?: number;
  next: "install" | "verify-installation" | "check-chat-service" | "check-folder-settings" | "approve-folder" | "apply-folder-settings" | "connect-client";
  hostConnection: "not-tested";
};

/** Turn the existing readiness decision into an actionable CLI hint. */
export function localMcpNextAction(readiness: LocalMcpDoctor, probe?: { connection: string; discovery: string }) {
  if (probe && (readiness.next === "connect-client" || readiness.next === "approve-folder")
    && (probe.connection !== "connected" || !["available", "empty"].includes(probe.discovery))) {
    return { note: "The local backend is ready but the requested stdio tool view is not verified. Check the probe's connection and discovery fields and the client's launcher and permission mode before relying on its tools." };
  }
  if (readiness.next === "apply-folder-settings") return { command: "tela chat apply-roots",
    note: "Apply saved folder access, then refresh discovery in the client." };
  if (readiness.next === "approve-folder") return { note: "An empty catalog is expected without approved folders. Approve only the intended folder with tela chat allow-root --path <absolute-folder>, then apply the saved settings." };
  if (readiness.next === "check-chat-service" && readiness.service === "not-observed") return { command: "tela services start chat",
    note: "No owned Chat service was observed. Start Chat explicitly if it is intended to run; then recheck readiness." };
  return undefined;
}

/** Read-only, bounded local diagnostics. No service starts, configuration writes,
 * automatic approvals, cloud probes or raw paths/tokens in the status output. */
export function diagnoseLocalMcp(input: LocalMcpSetupInput): Promise<LocalMcpDoctor> {
  return inspectLocalMcp(input);
}

async function inspectLocalMcp(input: LocalMcpSetupInput, observeCatalog?: (catalog: readonly ChatCapabilityContract[]) => void): Promise<LocalMcpDoctor> {
  const result: LocalMcpDoctor = {
    contractVersion: 1, permissionMode: input.permissionMode ?? "full", installation: "unverified", edition: "unknown",
    service: "not-checked", folders: "not-checked", folderPolicy: "unknown",
    catalog: "unknown", next: "verify-installation", hostConnection: "not-tested",
  };
  const paths = resolveProductPaths(input.pathOptions);
  let installed: ReturnType<typeof verifyInstalledPackage>;
  try {
    if (!readOwnershipManifest(paths.installManifest)) {
      return { ...result, installation: existsSync(paths.installManifest) ? "unverified" : "not-installed",
        next: existsSync(paths.installManifest) ? "verify-installation" : "install" };
    }
    installed = verifyInstalledPackage(input);
  } catch { return result; }
  result.installation = "verified";
  result.edition = installed.manifest.edition ?? "full";

  let rootsFingerprint: string | undefined;
  try {
    const roots = readChatApprovedRootsConfig(join(paths.configRoot, "chat", "approved-roots-v1.json"));
    result.approvedRootCount = roots.roots.length;
    result.folders = roots.roots.length ? "configured" : "none";
    rootsFingerprint = chatApprovedRootsFingerprint(roots);
  } catch { result.folders = "invalid"; }

  const descriptorPath = join(paths.serviceRuntime("chat"), "descriptor.json");
  let client: ChatServiceClient | undefined;
  result.next = "check-chat-service";
  try {
    const descriptor = readServiceRuntimeDescriptor(descriptorPath);
    if (!descriptor) {
      result.service = existsSync(descriptorPath) ? "unverified" : "not-observed";
      return result;
    }
    if (descriptor.service !== "chat" || descriptor.installId !== installed.ownership.installId) {
      result.service = "unverified";
      return result;
    }
    // The descriptor parser only accepts the owned loopback service contract.
    client = new ChatServiceClient({ ...descriptor, service: "chat" });
    const signal = AbortSignal.timeout(3000);
    result.service = (await client.status(signal)).state;
    if (result.service !== "ready") return result;
    const [policy, catalog] = await Promise.allSettled([
      client.workspacePolicyFingerprint(signal), client.capabilityCatalog(signal),
    ]);
    if (policy.status === "fulfilled" && rootsFingerprint !== undefined && policy.value !== undefined) {
      result.folderPolicy = policy.value === rootsFingerprint ? "matched" : "pending";
    }
    if (catalog.status === "fulfilled") {
      result.capabilityCount = catalog.value.length;
      // An empty catalog is expected when no roots have been approved and
      // the saved policy is applied. Do not disguise an unexpectedly empty
      // catalog for an approved workspace as a ready connection.
      result.catalog = catalog.value.length || (result.folders === "none" && result.folderPolicy === "matched")
        ? "available" : "unavailable";
    } else { result.catalog = "unavailable"; }
    // A removed/replaced installation or descriptor observed after the probe
    // invalidates readiness rather than granting authority to a new owner.
    const current = readServiceRuntimeDescriptor(descriptorPath);
    if (readOwnershipManifest(paths.installManifest)?.installId !== installed.ownership.installId
      || current?.instanceId !== descriptor.instanceId || current?.installId !== descriptor.installId
      || current?.endpoint !== descriptor.endpoint || current?.bearerToken !== descriptor.bearerToken) {
      delete result.capabilityCount;
      return { ...result, service: "unverified", folderPolicy: "unknown", catalog: "unknown" };
    }
    if (catalog.status === "fulfilled") observeCatalog?.(catalog.value);
    result.next = result.folders === "invalid" ? "check-folder-settings"
      : result.folderPolicy === "pending" ? "apply-folder-settings"
      : result.catalog !== "available" ? "check-chat-service"
      : result.folders === "none" ? "approve-folder"
      : result.folderPolicy === "unknown" ? "check-chat-service" : "connect-client";
    return result;
  } catch (error) {
    delete result.capabilityCount;
    const unverified = !client || error instanceof ServiceStatusValidationError || error instanceof ServiceHttpError;
    return { ...result, service: unverified ? "unverified" : "unreachable", folderPolicy: "unknown", catalog: "unknown" };
  } finally { await client?.close(); }
}

/** Distinguish the installed backend doctor from a real standard MCP handshake.
 * The probe does not register a host or expose its private configuration. */
export async function verifyLocalMcpProtocol(input: LocalMcpSetupInput) {
  let backendCatalog: readonly ChatCapabilityContract[] | undefined;
  const readiness = await inspectLocalMcp(input, catalog => { backendCatalog = catalog; });
  const base = { contractVersion: 1 as const, transport: "stdio" as const, permissionMode: readiness.permissionMode,
    readiness, hostConnection: "not-tested" as const };
  if (readiness.installation !== "verified") return { ...base, connection: "not-tested", discovery: "unknown" };
  try {
    const before = verifyInstalledPackage(input);
    const command = realpathSync(join(before.payloadRoot, ...before.manifest.launcher!.executable.split("/")));
    const { probeLocalStdio } = await import("../../local-mcp/src/client-probe");
    const result = await probeLocalStdio({ command, args: localMcpArgs(input.permissionMode),
      permissionMode: readiness.permissionMode, ...(backendCatalog === undefined ? {} : { backendCatalog }),
      ...(input.pathOptions?.environment ? { environment: input.pathOptions.environment } : {}) });
    const after = verifyInstalledPackage(input);
    if (after.ownership.installId !== before.ownership.installId
        || after.manifest.productVersion !== before.manifest.productVersion)
      return { ...base, connection: "unverified", discovery: "unknown" };
    return { ...base, ...result };
  } catch { return { ...base, connection: "unverified", discovery: "unknown" }; }
}
