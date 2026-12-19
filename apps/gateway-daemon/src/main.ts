import { join } from "node:path";
import { mcpDisplayNames, readProductPreferences } from "@tela/product-config";
import { observeDaemonUncaughtFailures, reportDaemonFailure, readTelaEnv, canonicalRemoteMcpUrl } from "@tela/core";
import {
  RemoteOAuthAuthority,
  REMOTE_OAUTH_FILE,
  DynamicChatBackend,
  probePublicMcp,
  REMOTE_MCP_ACCESS_FILE,
  readRemoteMcpAccessPolicy,
  remoteMcpToolAdmission,
  startPublicGateway,
  startGatewayService,
  type GatewayIngressStatus,
  type GatewayRemoteMcpAccess,
  type PublicGateway,
  type PublicMcpProbeResult,
} from "@tela/gateway";
import { resolveProductPaths, remoteMcpControlDirectory } from "@tela/product-lifecycle";
import {
  readServiceRuntimeDescriptor,
  removeServiceRuntimeDescriptor,
  writeServiceRuntimeDescriptor,
} from "@tela/service-protocol";
import {
  createRemoteMcpFunnelLeases,
  diagnosePublicIngress,
  SystemTailscaleCommandRunner,
  tailscaleDiagnosisDetail,
  TailscaleFunnelExposure,
  TailscaleFunnelLeaseManager,
} from "@tela/tailscale-ingress";
import { RemoteMcpIngressController } from "./remote-mcp-ingress";

// An empty tool list almost always means no folder is approved yet; say so
// instead of reporting a generic tool check failure.
const NO_APPROVED_FOLDER_DETAIL = "No Chat tools are listed because no folder is approved on this device. Approve a folder, then apply the saved settings.";
const NO_APPROVED_FOLDER_ACTION = Object.freeze({ command: "tela chat allow-root --path <absolute-folder>",
  note: "Then run tela chat apply-roots and refresh the remote MCP host's tool list." });

function required(suffix: string): string {
  const value = readTelaEnv(process.env, suffix)?.trim();
  if (!value) throw new Error(`Tela Gateway daemon requires TELA_${suffix}`);
  return value;
}

function optionalPublicConfig(): {
  readonly publicUrl: string;
  readonly localPort: number;
  readonly allowUnauthenticatedPublicEndpoint: boolean;
  readonly authentication: "none" | "oauth";
} | undefined {
  const publicUrl = readTelaEnv(process.env, "GATEWAY_PUBLIC_MCP_URL")?.trim();
  const localPortRaw = readTelaEnv(process.env, "GATEWAY_LOCAL_MCP_PORT")?.trim();
  const allowRaw = readTelaEnv(process.env, "GATEWAY_ALLOW_UNAUTHENTICATED_PUBLIC_MCP")?.trim();
  const authentication = readTelaEnv(process.env, "GATEWAY_PUBLIC_MCP_AUTHENTICATION")?.trim() || (allowRaw === "1" ? "none" : undefined);
  if (!publicUrl && !localPortRaw && !allowRaw) return undefined;
  if (!publicUrl || !localPortRaw || !((authentication === "oauth" && allowRaw === "0") || (authentication === "none" && allowRaw === "1"))) {
    throw new Error("Tela Gateway public MCP exposure requires public URL, local port, and valid explicit authentication");
  }
  const localPort = Number(localPortRaw);
  if (!Number.isSafeInteger(localPort) || localPort < 1 || localPort > 65_535) {
    throw new Error("Tela Gateway public MCP local port is invalid");
  }
  const url = new URL(publicUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("Tela Gateway public URL must be credential-free HTTPS");
  }
  return Object.freeze({
    publicUrl: (readTelaEnv(process.env, "GATEWAY_MANAGE_TAILSCALE_FUNNEL") === "1" ? canonicalRemoteMcpUrl(url) : url).href,
    localPort,
    authentication,
    allowUnauthenticatedPublicEndpoint: authentication === "none",
  });
}

async function main(): Promise<void> {
  if (process.argv.length > 2) throw new Error("Tela Gateway daemon accepts no command-line arguments");
  const installId = required("INSTALL_ID");
  const productVersion = readTelaEnv(process.env, "PRODUCT_VERSION")?.trim() || "0.0.0";
  const paths = resolveProductPaths();
  const descriptorPath = join(paths.serviceRuntime("gateway"), "descriptor.json");
  const chatOnly = readTelaEnv(process.env, "PRODUCT_EDITION") === "chat";
  const publicConfig = optionalPublicConfig();
  const endpointConfigured = Boolean(publicConfig);
  let oauth: RemoteOAuthAuthority | undefined;
  const policy = () => {
    try {
      const selected = remoteMcpControlDirectory(paths, installId);
      return readRemoteMcpAccessPolicy(join(selected.directory, REMOTE_MCP_ACCESS_FILE),
        selected.dedicated || chatOnly || publicConfig?.authentication === "oauth");
    } catch { return "invalid" as const; }
  };
  const remoteAllowed = () => remoteMcpToolAdmission(policy(), endpointConfigured) === "allowed";
  const resolveRemoteMcpAccess = (): GatewayRemoteMcpAccess => {
    const observation = ingress.observation;
    const currentPolicy = policy();
    const admission = observation.transportState === "listening"
      ? remoteMcpToolAdmission(currentPolicy, endpointConfigured) : "blocked" as const;
    return { policy: currentPolicy, endpointConfigured, admission, authentication: publicConfig?.authentication ?? "unconfigured", ...observation };
  };
  const admitRemoteTools = (): boolean => resolveRemoteMcpAccess().admission === "allowed";
  const managedTailscale = Boolean(publicConfig)
    && readTelaEnv(process.env, "GATEWAY_MANAGE_TAILSCALE_FUNNEL") === "1";
  const tailscaleManager = managedTailscale
    ? new TailscaleFunnelLeaseManager({
        runner: new SystemTailscaleCommandRunner(readTelaEnv(process.env, "TAILSCALE_CLI")?.trim() || "tailscale"),
        manifestPath: paths.installManifest,
        installId,
        productVersion,
      })
    : undefined;
  const tailscaleLeases = publicConfig && tailscaleManager
    ? createRemoteMcpFunnelLeases({
        publicUrl: publicConfig.publicUrl,
        localTarget: `http://127.0.0.1:${publicConfig.localPort}/mcp`,
        oauth: publicConfig.authentication === "oauth",
      })
    : undefined;
  const probe = async (url: URL, signal?: AbortSignal, request?: Parameters<typeof probePublicMcp>[2], requireAvailable = false): Promise<PublicMcpProbeResult> => {
    if (publicConfig?.authentication === "oauth" && !oauth) return { ready: false, detail: "Remote OAuth listener is not initialized" };
    if (oauth && url.protocol === "https:" && !await oauth.verifyDiscovery(url, signal, request)) return { ready: false, detail: "Remote OAuth discovery or authentication challenge failed" };
    const authenticatedFetch = oauth?.probeFetch(url, request) ?? request;
    return probePublicMcp(url, signal, authenticatedFetch, requireAvailable);
  };
  // Startup verifies transport; owner status requires all named tools.
  const publicProbe = (url: URL, signal?: AbortSignal) => probe(url, signal);
  const statusProbe = (url: URL, signal?: AbortSignal, request?: Parameters<typeof probePublicMcp>[2]) => probe(url, signal, request, true);
  const ingress: RemoteMcpIngressController = new RemoteMcpIngressController({
    configured: endpointConfigured,
    allowed: remoteAllowed,
    start: startPublicMcp,
    ...(tailscaleManager && tailscaleLeases ? {
      async releaseOwnedRoute(signal: AbortSignal) {
        let preserved = false;
        for (const lease of tailscaleLeases) {
          const result = await tailscaleManager.release(lease, signal);
          if (result.state === "preserved") preserved = true;
        }
        return preserved ? "preserved" : "absent";
      },
    } : {}),
  });
  const resolveIngressStatus = publicConfig
    ? async (signal?: AbortSignal, options?: { readonly publicTransport: boolean }): Promise<GatewayIngressStatus> => {
        if (!remoteAllowed()) return { contractVersion: 1, availability: "unavailable", cause: "remote-mcp-tools-paused",
          detail: "Remote MCP is disabled; consult the remote access status for drain, listener and route observations",
          exposureKind: tailscaleManager ? "tailscale-funnel" : "existing-https" };
        if (tailscaleManager && tailscaleLeases) {
          const diagnosis = await tailscaleManager.diagnose(tailscaleLeases, signal);
          if (diagnosis.availability !== "ready") {
            return Object.freeze({
              contractVersion: 1 as const,
              availability: "unavailable" as const,
              cause: diagnosis.cause,
              detail: tailscaleDiagnosisDetail(diagnosis.cause),
              exposureKind: "tailscale-funnel",
            });
          }
        }
        if (options?.publicTransport) {
          const local = await statusProbe(new URL(`http://127.0.0.1:${publicConfig.localPort}/mcp`), signal);
          signal?.throwIfAborted();
          const transport = await diagnosePublicIngress(new URL(publicConfig.publicUrl), "https://dns.google/resolve",
            tailscaleManager ? new SystemTailscaleCommandRunner(readTelaEnv(process.env, "TAILSCALE_CLI")?.trim() || "tailscale") : undefined,
            { ...(signal ? { signal } : {}), ...(oauth ? { metadataPaths: [...oauth.routes.authorizationMetadataPaths, ...oauth.routes.resourceMetadataPaths] } : {}), verify: (fetch, deadline) => statusProbe(new URL(publicConfig.publicUrl), deadline, fetch) });
          const publicReady = transport.mcpContract === "verified";
          const ready = local.ready && publicReady;
          const noFolders = !ready && local.capabilityCount === 0;
          return { contractVersion: 1, availability: ready ? "ready" : "unavailable",
            cause: ready ? "ready" : local.chatTools === "unavailable" ? "local-chat-tools-unavailable"
              : !local.ready ? "local-mcp-unreachable" : transport.mcpContract === "failed" ? "public-mcp-unreachable" : "public-transport-unreachable",
            detail: ready ? (local.chatTools === "verified"
              ? "Public-DNS MCP contract and Chat tools verified from this machine; cloud-client/model receipt is not observed"
              : "Public-DNS MCP contract verified from this machine; cloud-client access is not independently observed")
              : noFolders ? NO_APPROVED_FOLDER_DETAIL
              : !local.ready ? "The local MCP contract or required Chat tools check failed"
              : "The independent public connection or required tool discovery check failed",
            ...(noFolders ? { nextAction: NO_APPROVED_FOLDER_ACTION } : {}),
            localAvailability: local.ready ? "ready" : "unavailable", publicAvailability: publicReady ? "ready" : "unavailable",
            observationScope: "this-machine-via-public-dns", externalClientReachability: "not-observed",
            exposureKind: tailscaleManager ? "tailscale-funnel" : "existing-https" };
        }

        const local = await statusProbe(
          new URL(`http://127.0.0.1:${publicConfig.localPort}/mcp`),
          signal,
        );
        if (!local.ready) {
          const noFolders = local.capabilityCount === 0;
          return Object.freeze({
            contractVersion: 1 as const,
            availability: "unavailable" as const,
            cause: local.chatTools === "unavailable" ? "local-chat-tools-unavailable" : "local-mcp-unreachable",
            localAvailability: "unavailable" as const,
            publicAvailability: "not-checked" as const,
            detail: noFolders ? NO_APPROVED_FOLDER_DETAIL : local.chatTools === "unavailable"
              ? "The local MCP schema responds but required Chat tools are unavailable"
              : "The local Tela Gateway MCP listener is not reachable",
            ...(noFolders ? { nextAction: NO_APPROVED_FOLDER_ACTION } : {}),
            exposureKind: tailscaleManager ? "tailscale-funnel" : "existing-https",
          });
        }
        const publicHealth = await statusProbe(new URL(publicConfig.publicUrl), signal);
        return publicHealth.ready
          ? Object.freeze({
              contractVersion: 1 as const,
              availability: "ready" as const,
              cause: "ready",
              localAvailability: "ready" as const,
              publicAvailability: "not-checked" as const,
              detail: publicHealth.chatTools === "verified"
                ? "The configured MCP endpoint and Chat tools respond from this machine; cloud-client/model receipt is not observed"
                : "The configured MCP endpoint responds from this machine; public client access is not independently verified",
              observationScope: "this-machine" as const,
              externalClientReachability: "not-observed" as const,
              exposureKind: tailscaleManager ? "tailscale-funnel" : "existing-https",
            })
          : Object.freeze({
              contractVersion: 1 as const,
              availability: "unavailable" as const,
              cause: publicHealth.chatTools === "unavailable" ? "public-chat-tools-unavailable" : "public-mcp-unreachable",
              localAvailability: "ready" as const,
              publicAvailability: "not-checked" as const,
              detail: publicHealth.chatTools === "unavailable"
                ? "The public MCP schema responds but required Chat tools are unavailable"
                : "Local MCP is ready, but the configured public MCP endpoint is not reachable",
              exposureKind: tailscaleManager ? "tailscale-funnel" : "existing-https",
            });
      }
    : undefined;
  const resolveBackend = (service: "chat") => {
    const path = join(paths.serviceRuntime(service), "descriptor.json");
    const descriptor = readServiceRuntimeDescriptor(path);
    if (!descriptor) return undefined;
    if (descriptor.installId !== installId) throw new Error(`${service} belongs to a different Tela install instance`);
    return descriptor;
  };
  const gateway = await startGatewayService({
    resolveBackend,
    resolveRemoteMcpAccess,
    applyRemoteMcpAccess: () => ingress.apply(),
    ...(resolveIngressStatus ? { resolveIngressStatus } : {}),
  });
  writeServiceRuntimeDescriptor(descriptorPath, {
    version: 1,
    service: "gateway",
    instanceId: gateway.instanceId,
    installId,
    pid: process.pid,
    endpoint: gateway.endpoint.href,
    bearerToken: gateway.bearerToken,
    startedAt: new Date().toISOString(),
  });

  async function startPublicMcp(signal: AbortSignal): Promise<PublicGateway> {
    if (!publicConfig) throw new Error("No remote MCP endpoint is configured");
    const title = mcpDisplayNames(readProductPreferences(join(paths.configRoot, "preferences-v1.json"))).remote;
    if (publicConfig.authentication === "oauth") oauth ??= new RemoteOAuthAuthority({ publicUrl: publicConfig.publicUrl, statePath: join(paths.configRoot, REMOTE_OAUTH_FILE), resourceName: title });
    const exposure = tailscaleManager
      ? (probe: typeof probePublicMcp) => (local: { readonly endpointUrl: URL }) => new TailscaleFunnelExposure({
          publicUrl: publicConfig.publicUrl,
          localTarget: local.endpointUrl,
          authentication: { kind: publicConfig.authentication },
          manager: tailscaleManager,
          probe: (endpoint, signal) => probe(endpoint.url, signal),
        })
      : undefined;
    return startPublicGateway({
      chat: new DynamicChatBackend(() => resolveBackend("chat")),
      config: { ...publicConfig, title },
      ...(oauth ? { oauth } : {}),
      admitRemoteTools: () => !signal.aborted && admitRemoteTools(),
      ...(exposure ? { exposure: exposure(publicProbe) } : {}),
      signal,
    });
  }
  ingress.apply();
  let stopping: Promise<void> | undefined;
  const stop = () => {
    if (!stopping) {
      stopping = (async () => {
        const results = await Promise.allSettled([
          ingress.shutdown(),
          gateway.close(),
        ]);
        const failures = results
          .filter((result): result is PromiseRejectedResult => result.status === "rejected")
          .map(result => result.reason);
        if (failures.length > 0) throw new AggregateError(failures, "Tela Gateway daemon shutdown was incomplete");
        removeServiceRuntimeDescriptor(descriptorPath, { instanceId: gateway.instanceId, pid: process.pid, installId });
      })().catch(error => {
        stopping = undefined;
        throw error;
      });
    }
    return stopping;
  };
  let resolveSignal!: () => void;
  const signaled = new Promise<void>(resolvePromise => { resolveSignal = resolvePromise; });
  const signal = () => resolveSignal();
  process.once("SIGINT", signal);
  process.once("SIGTERM", signal);
  await Promise.race([gateway.shutdownRequested, signaled]);
  await stop();
}

observeDaemonUncaughtFailures("gateway");
void main().catch(error => {
  reportDaemonFailure("gateway", error);
  console.error(error);
  process.exitCode = 1;
});
