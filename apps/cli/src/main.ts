import { runWebCli, WEB_USAGE } from "./web-command";
import { DIAGNOSTIC_LIMITS, diagnosticLogPaths, diagnosticCenter, diagnosticSourcePaths, PRODUCT_BRAND, ProfileBrowserInUseError, reportCliError } from "@tela/core";
import {
  existsSync,
  lstatSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareProfileOwnership } from "./profile-ownership";
import { summarizeDiagnosticWorkload } from "./diagnostic-workload";
import { summarizeWorkIncident } from "./work-incident";
import { observeDesktopPerformance } from "./desktop-performance";
import { diagnosePublicIngress } from "@tela/tailscale-ingress";
import { diagnoseDefaultDesktop } from "@tela/default-desktop-target";
import { probePublicMcp } from "@tela/gateway";
import {
  hasEffectiveProductConfig,
  nativeProductConfigPath,
  readEffectiveProductConfig,
} from "./product-config-selection";
import { profileSlotFromArguments } from "./profile-selection";
import { inspectNativeThreadHistoricalEvidence } from "@tela/core";
import {
  readChatApprovedRootsConfig,
  manageChatApprovedRoots,
  writeChatApprovedRootsConfig,
} from "@tela/chat-service";
import {
  writeProductConfig,
  type ProductConfig,
} from "@tela/product-config";
import {
  acquireProductActivity,
  ensureOwnershipManifest,
  packagedRepairJournalPath,
  packagedUpgradeJournalPath,
  productActivityPath,
  readPackagedRepairJournal,
  readPackagedUpgradeJournal,
  readOwnershipManifest,
  releaseProductActivity,
  resolveProductPaths,
} from "@tela/product-lifecycle";
import { runUninstallCli } from "./uninstall-command";
import {
  readServiceRuntimeDescriptor,
  type TelaServiceId,
} from "@tela/service-protocol";
import {
  LocalServiceClient,
} from "@tela/service-protocol/client";
import { LocalServiceSupervisor } from "@tela/service-supervisor";
import {
  createRemoteMcpFunnelLeases,
  SystemTailscaleCommandRunner,
  tailscaleDiagnosisDetail,
  TailscaleFunnelLeaseManager,
} from "@tela/tailscale-ingress";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function flag(name: string): boolean {
  return process.argv.includes(name);
}

function slot(): number {
  return profileSlotFromArguments(process.argv.slice(2));
}

function runScript(script: string): void {
  const result = spawnSync(process.execPath, ["run", script], {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${script} failed with exit code ${result.status ?? -1}`);
}

function electronExecutable(): string {
  const name = process.platform === "win32" ? "electron.cmd" : "electron";
  const path = resolve(repoRoot, "node_modules/.bin", name);
  if (!existsSync(path)) throw new Error(`Electron executable is missing: ${path}`);
  return path;
}

function serviceDescriptorPath(
  productPaths: ReturnType<typeof resolveProductPaths>,
  service: TelaServiceId,
): string {
  return join(productPaths.serviceRuntime(service), "descriptor.json");
}

function serviceLogPath(
  productPaths: ReturnType<typeof resolveProductPaths>,
  service: TelaServiceId,
): string {
  return join(productPaths.logsRoot, `${service}.log`);
}

function diagnosticFileMetadata(path: string): Readonly<Record<string, string | number | boolean>> {
  if (!existsSync(path)) return Object.freeze({ state: "missing" });
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return Object.freeze({ state: "unsafe" });
    return Object.freeze({ state: "present", bytes: stat.size });
  } catch {
    return Object.freeze({ state: "unreadable" });
  }
}

function diagnosticsSummary(productPaths: ReturnType<typeof resolveProductPaths>): Readonly<Record<string, unknown>> {
  const service = (id: TelaServiceId) => {
    const raw = serviceLogPath(productPaths, id);
    const sourceDiagnostics = `${raw}.diagnostics.jsonl`;
    const packagedDiagnostics = join(productPaths.logsRoot, `${id}.diagnostics.jsonl`);
    return Object.freeze({
      serviceLog: diagnosticFileMetadata(raw),
      sourceDiagnostics: diagnosticLogPaths(sourceDiagnostics).map(diagnosticFileMetadata),
      packagedDiagnostics: diagnosticLogPaths(packagedDiagnostics).map(diagnosticFileMetadata),
    });
  };
  return Object.freeze({
    privacy: "metadata-only",
    contentRead: false,
    pathsEmitted: false,
    rotation: "byte-bounded",
    retention: {
      detailed: { bytes: DIAGNOSTIC_LIMITS.logBytes, segmentBytes: DIAGNOSTIC_LIMITS.logFileBytes },
      incidents: { bytes: DIAGNOSTIC_LIMITS.incidentBytes, days: DIAGNOSTIC_LIMITS.incidentAgeMs / 86400000 },
      private: { bytes: DIAGNOSTIC_LIMITS.privateBytes, days: DIAGNOSTIC_LIMITS.privateAgeMs / 86400000 },
    },
    discovery: { guide: "logs/diagnostics/START-HERE.md", index: "logs/diagnostics/INDEX.json",
      commands: ["diagnostics list", "diagnostics inspect --ref <ref>", "diagnostics record --at <ISO> --symptom <kind>", "diagnostics activity"],
      privateCapture: "off by default; explicit capture --minutes 15 or --mode until-disabled, stop with --minutes 0; private files stay local" },
    services: Object.freeze({
      gateway: service("gateway"),
      chat: service("chat"),
    }),
  });
}


function packagedTransitionStatus(productPaths: ReturnType<typeof resolveProductPaths>): readonly Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const collect = (
    kind: "upgrade" | "repair",
    path: string,
    read: (path: string) => unknown,
  ) => {
    if (!existsSync(path)) return;
    try {
      results.push(Object.freeze({ kind, state: "incomplete", journal: read(path) }));
    } catch (error) {
      results.push(Object.freeze({ kind, state: "invalid", detail: error instanceof Error ? error.message : String(error) }));
    }
  };
  collect("upgrade", packagedUpgradeJournalPath(productPaths), readPackagedUpgradeJournal);
  collect("repair", packagedRepairJournalPath(productPaths), readPackagedRepairJournal);
  return Object.freeze(results);
}

async function serviceStatus(
  supervisor: LocalServiceSupervisor,
  productPaths: ReturnType<typeof resolveProductPaths>,
  service: TelaServiceId,
): Promise<Record<string, unknown>> {
  try {
    const running = await supervisor.current({ service, descriptorPath: serviceDescriptorPath(productPaths, service) });
    return running
      ? { state: running.status.state, pid: running.descriptor.pid, instanceId: running.descriptor.instanceId }
      : { state: "stopped" };
  } catch (error) {
    return { state: "unavailable", detail: error instanceof Error ? error.message : String(error) };
  }
}

function publicMcpStatus(
  productPaths: ReturnType<typeof resolveProductPaths>,
): Record<string, unknown> {
  if (!hasEffectiveProductConfig(productPaths)) return { status: "unconfigured" };
  try {
    const config = readEffectiveProductConfig(productPaths);
    return { displayName: PRODUCT_BRAND.remoteMcp, endpoint: config.exposure.publicUrl, status: "configured" };
  } catch (error) {
    return { status: "configuration-error", detail: error instanceof Error ? error.message : String(error) };
  }
}

async function diagnoseConfiguredIngress(
  productPaths: ReturnType<typeof resolveProductPaths>,
  publicTransport = false,
): Promise<Record<string, unknown>> {
  if (!hasEffectiveProductConfig(productPaths)) {
    return { state: "unconfigured", cause: "product-unconfigured" };
  }
  const config = readEffectiveProductConfig(productPaths);
  if (config.exposure.authentication === "oauth") {
    try {
      const descriptor = readServiceRuntimeDescriptor(serviceDescriptorPath(productPaths, "gateway"));
      const owner = readOwnershipManifest(productPaths.installManifest);
      if (!descriptor || !owner || descriptor.installId !== owner.installId || descriptor.service !== "gateway") throw Error("Gateway owner unavailable");
      const observation = await new LocalServiceClient(descriptor).ingressStatus(AbortSignal.timeout(publicTransport ? 30_000 : 20_000), { publicTransport });
      return { state: observation.availability, cause: observation.cause, detail: observation.detail, authentication: "oauth" };
    } catch {
      return { state: "unavailable", cause: "gateway-owner-unavailable", detail: "The authenticated local Gateway owner could not verify remote OAuth", authentication: "oauth" };
    }
  }
  const probe = probePublicMcp;
  const probeEndpoint = async (url: URL): Promise<Record<string, unknown>> => {
    const health = await probe(url, AbortSignal.timeout(4_000), undefined, true);
    // This process may resolve a public Funnel hostname through MagicDNS to
    // its tailnet address. A successful schema probe cannot attest cloud access.
    return {
      observationScope: "this-machine",
      externalClientReachability: "not-observed",
      ...(health.ready
        ? { state: "ready" }
        : { state: "unavailable", cause: "public-mcp-unreachable", detail: health.detail ?? "MCP probe from this machine failed" }),
    };
  };
  const localMcp = await probeEndpoint(new URL(`http://127.0.0.1:${config.exposure.localPort}/mcp`));
  const normalizedLocalMcp = localMcp.state === "ready"
    ? localMcp
    : { ...localMcp, cause: "local-mcp-unreachable" };

  if (config.exposure.kind !== "tailscale-funnel") {
    if (normalizedLocalMcp.state !== "ready") {
      return {
        kind: "existing-https",
        state: "unavailable",
        cause: "local-mcp-unreachable",
        detail: "The configured public route cannot work because the local Tela Gateway MCP listener is not reachable",
        localMcp: normalizedLocalMcp,
        publicMcp: { state: "not-probed", blockedBy: "local-mcp-unreachable" },
      };
    }
    const publicMcp = await probeEndpoint(new URL(config.exposure.publicUrl));
    return {
      kind: "existing-https",
      state: publicMcp.state,
      cause: publicMcp.state === "ready" ? "ready" : "public-mcp-unreachable",
      localMcp: normalizedLocalMcp,
      publicMcp,
    };
  }

  const manifest = readOwnershipManifest(productPaths.installManifest);
  const manager = new TailscaleFunnelLeaseManager({
    runner: new SystemTailscaleCommandRunner(config.exposure.tailscaleCli),
    manifestPath: productPaths.installManifest,
    installId: manifest?.installId ?? "diagnostic-unowned-install",
    productVersion: manifest?.productVersion ?? "0.0.0",
  });
  const leases = createRemoteMcpFunnelLeases({
    publicUrl: config.exposure.publicUrl,
    localTarget: `http://127.0.0.1:${config.exposure.localPort}/mcp`,
    oauth: false,
  });
  const tailscale = await manager.diagnose(leases);
  if (tailscale.availability !== "ready") {
    return {
      kind: "tailscale-funnel",
      state: "unavailable",
      cause: tailscale.cause,
      detail: tailscaleDiagnosisDetail(tailscale.cause),
      localMcp: normalizedLocalMcp,
      tailscale,
      publicMcp: { state: "not-probed", blockedBy: tailscale.cause },
    };
  }
  if (normalizedLocalMcp.state !== "ready") {
    return {
      kind: "tailscale-funnel",
      state: "unavailable",
      cause: "local-mcp-unreachable",
      detail: "Tailscale and the exact Funnel route are ready, but the local Tela Gateway MCP listener is not reachable",
      localMcp: normalizedLocalMcp,
      tailscale,
      publicMcp: { state: "not-probed", blockedBy: "local-mcp-unreachable" },
    };
  }
  const publicMcp = await probeEndpoint(new URL(config.exposure.publicUrl));
  return {
    kind: "tailscale-funnel",
    state: publicMcp.state,
    cause: publicMcp.state === "ready" ? "ready" : "public-mcp-unreachable",
    detail: publicMcp.state === "ready"
      ? "Tailscale is online and the configured MCP URL responds from this machine; external client reachability is not independently verified"
      : "Tailscale and the Funnel route are configured, but this machine cannot reach the configured MCP URL",
    localMcp: normalizedLocalMcp,
    tailscale,
    publicMcp,
  };
}

async function configure(
  productPaths: ReturnType<typeof resolveProductPaths>,
): Promise<void> {
  const publicMcpUrl = option("--public-mcp-url");
  if (!publicMcpUrl) {
    throw new Error("configure requires --public-mcp-url <https-url>");
  }
  const remoteAuth = flag("--allow-unauthenticated-public-mcp")
    ? { authentication: "none" as const, allowUnauthenticatedPublicEndpoint: true as const }
    : { authentication: "oauth" as const, allowUnauthenticatedPublicEndpoint: false as const };
  const localPort = Number(option("--local-mcp-port") ?? "18743");
  const manageTailscale = flag("--manage-tailscale-funnel");
  const requestedTailscaleCli = option("--tailscale-cli") ?? "tailscale";
  const config: ProductConfig = {
    version: 1,
    exposure: manageTailscale
      ? {
          kind: "tailscale-funnel",
          publicUrl: publicMcpUrl,
          localPort,
          ...remoteAuth,
          // Service managers often start Gateway with a narrower PATH than this setup shell.
          // Persist the resolved executable so source and packaged services use the same CLI.
          tailscaleCli: Bun.which(requestedTailscaleCli) ?? requestedTailscaleCli,
        }
      : {
          kind: "existing-https",
          publicUrl: publicMcpUrl,
          localPort,
          ...remoteAuth,
        },
  };
  const productConfigPath = nativeProductConfigPath(productPaths);
  writeProductConfig(config, productConfigPath);
  console.log(JSON.stringify({ configured: true, path: productConfigPath,
    exposureOwnership: manageTailscale ? "managed-tailscale-funnel" : "external-https" }, null, 2));
}

async function setupProfile(
  profileSlot: number,
  productPaths: ReturnType<typeof resolveProductPaths>,
): Promise<void> {
  const manifest = await ensureOwnershipManifest({ path: productPaths.installManifest, productVersion: "0.0.0" });
  const activityPath = productActivityPath(productPaths.runtimeRoot, "profile-setup", String(profileSlot));
  const activity = acquireProductActivity({
    path: activityPath,
    installId: manifest.installId,
    kind: "profile-setup",
    scope: String(profileSlot),
  });
  let primaryError: unknown;
  try {
    const ownership = await prepareProfileOwnership({
      slot: profileSlot,
      productPaths,
      productVersion: manifest.productVersion,
      environment: process.env,
    });
    const external = [ownership.browserProfile, ownership.accountBindings]
      .filter(result => result.state === "external-existing").length;
    if (external > 0) {
      console.error(`Existing ${PRODUCT_BRAND.name} profile data predates install ownership; it will be preserved by uninstall unless explicitly migrated later.`);
    }
    runScript("profile:setup:build");
    const result = spawnSync(electronExecutable(), [resolve(repoRoot, "build/profile-setup/main.cjs")], {
      cwd: repoRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        TELA_PROFILE_SETUP_SLOT: String(profileSlot),
        TELA_PROFILE_SETUP_REVEAL: "1",
      },
    });
    if (result.error) throw result.error;
    if (result.status === ProfileBrowserInUseError.exitCode) {
      throw new ProfileBrowserInUseError(`ChatGPT profile ${profileSlot} is busy with a running delegation or another login window; try again when it finishes.`);
    }
    if (result.status !== 0) throw new Error(`profile setup exited with code ${result.status ?? -1}`);
  } catch (error) {
    primaryError = error;
  }
  try {
    releaseProductActivity({ path: activityPath, expected: activity });
  } catch (releaseError) {
    if (primaryError) throw new AggregateError([primaryError, releaseError], "profile setup failed and its activity lease could not be released");
    throw releaseError;
  }
  if (primaryError) throw primaryError;
}

function chatRootsPath(productPaths: ReturnType<typeof resolveProductPaths>): string {
  return join(productPaths.configRoot, "chat", "approved-roots-v1.json");
}

async function manageChatRoots(productPaths: ReturnType<typeof resolveProductPaths>): Promise<void> {
  const subcommand = process.argv[3] ?? "roots";
  const path = chatRootsPath(productPaths);
  if (subcommand === "roots" || subcommand === "allow-root" || subcommand === "disallow-root") {
    const config = manageChatApprovedRoots(path, subcommand, option("--path"));
    console.log(JSON.stringify({path,roots:config.roots,requiresChatRestart:subcommand !== "roots"},null,2));
    return;
  }
  throw new Error("chat command is unsupported");
}

async function manageIngress(
  productPaths: ReturnType<typeof resolveProductPaths>,
): Promise<void> {
  const subcommand = process.argv[3] ?? "status";
  const config = readEffectiveProductConfig(productPaths);
  if (config.exposure.kind !== "tailscale-funnel") {
    throw new Error("ingress management requires configure --manage-tailscale-funnel");
  }
  if (subcommand === "status") {
    const status = await diagnoseConfiguredIngress(productPaths, flag("--public"));
    // Explicit support probe only; never a startup, tool-admission or health gate.
    if (flag("--public") && config.exposure.authentication !== "oauth") {
      const transport = await diagnosePublicIngress(new URL(config.exposure.publicUrl),
        option("--public-dns-url") ?? "https://dns.google/resolve", new SystemTailscaleCommandRunner(config.exposure.tailscaleCli), {
          verify: (fetch, signal) => probePublicMcp(new URL(config.exposure.publicUrl), signal, fetch, true),
        });
      status.publicTransport = transport;
      if (transport.state === "unavailable") Object.assign(status, { state: "unavailable",
        cause: transport.mcpContract === "failed" ? "public-mcp-unreachable" : "public-transport-unreachable", detail: "The explicit public-DNS connection probe failed; inspect publicTransport for its boundary" });
    }
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  const manifest = await ensureOwnershipManifest({ path: productPaths.installManifest, productVersion: "0.0.0" });
  const manager = new TailscaleFunnelLeaseManager({
    runner: new SystemTailscaleCommandRunner(config.exposure.tailscaleCli),
    manifestPath: productPaths.installManifest,
    installId: manifest.installId,
    productVersion: manifest.productVersion,
  });
  const leases = createRemoteMcpFunnelLeases({
    publicUrl: config.exposure.publicUrl,
    localTarget: `http://127.0.0.1:${config.exposure.localPort}/mcp`,
    oauth: config.exposure.authentication === "oauth",
  });
  if (subcommand === "adopt-existing") {
    const physical = await manager.inspectRoutes(leases);
    if (physical.some(route => route.state === "drift")) throw Error("cannot adopt a drifted Funnel path");
    const matching = leases.filter((_, index) => physical[index]?.state === "owned");
    if (matching.length === 0) throw Error("cannot adopt Funnel path because its exact current mapping is not present");
    const results = [];
    for (const lease of matching) {
      const result = await manager.acquire(lease, { adoptExisting: true });
      results.push({ ...result, ownership: manager.ownership(lease) });
    }
    console.log(JSON.stringify({ ...results[0], ...(results.length > 1 ? { aliases: results.slice(1) } : {}) }, null, 2));
    return;
  }
  throw new Error("ingress command must be status or adopt-existing");
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "help";
  const productPaths = resolveProductPaths();
  if (command === "version") {
    console.log(`${PRODUCT_BRAND.name} 0.0.0 (pre-alpha)`);
    return;
  }
  if (command === "configure") {
    await configure(productPaths);
    return;
  }
  if (command === "paths") {
    console.log(JSON.stringify({
      binaryRoot: productPaths.binaryRoot,
      configRoot: productPaths.configRoot,
      stateRoot: productPaths.stateRoot,
      cacheRoot: productPaths.cacheRoot,
      logsRoot: productPaths.logsRoot,
      runtimeRoot: productPaths.runtimeRoot,
      installManifest: productPaths.installManifest,
      services: {
        gateway: {
          state: productPaths.serviceState("gateway"),
          runtime: productPaths.serviceRuntime("gateway"),
        },
        chat: {
          state: productPaths.serviceState("chat"),
          runtime: productPaths.serviceRuntime("chat"),
        },
      },
    }, null, 2));
    return;
  }
  if (command === "doctor") {
    const configured = hasEffectiveProductConfig(productPaths);
    console.log(JSON.stringify({
      stage: "pre-alpha",
      defaultDesktop: await diagnoseDefaultDesktop(),
      ingress: await diagnoseConfiguredIngress(productPaths),
      productConfigured: configured,
      packagedTransitions: packagedTransitionStatus(productPaths),
      mutating: false,
    }, null, 2));
    return;
  }
  if (command === "diagnostics") {
    const subcommand = process.argv[3];
    const center = diagnosticCenter(join(productPaths.logsRoot, "diagnostics"), diagnosticSourcePaths(productPaths.logsRoot), subcommand, option);
    if (center !== undefined) { console.log(JSON.stringify(center, null, 2)); return; }
    if (subcommand === "desktop") {
      console.error("Observing for a bounded interval. Reproduce the slow scroll now; no app restart is needed.");
      console.log(JSON.stringify(await observeDesktopPerformance(Number(option("--seconds") ?? 20)), null, 2));
      return;
    }
    if (subcommand === "incident" || subcommand === "trace") {
      const minutesRaw = option("--minutes");
      const minutes = minutesRaw === undefined ? 15 : Number(minutesRaw);
      console.log(JSON.stringify(summarizeWorkIncident({
        paths: diagnosticSourcePaths(productPaths.logsRoot),
        mode: subcommand,
        minutes,
      }), null, 2));
      return;
    }
    if (subcommand === "workload") {
      const minutesRaw = option("--minutes");
      const minutes = minutesRaw === undefined ? 15 : Number(minutesRaw);
      console.log(JSON.stringify(summarizeDiagnosticWorkload({
        paths: diagnosticSourcePaths(productPaths.logsRoot),
        minutes,
      }), null, 2));
      return;
    }
    if (subcommand !== undefined) throw new Error("usage: tela diagnostics [list|inspect|record|activity|context|capture|workload|incident|trace] [--minutes <1-120>] | desktop [--seconds <5-60>]");
    console.log(JSON.stringify(diagnosticsSummary(productPaths), null, 2));
    return;
  }
  if (command === "web") {
    await runWebCli(process.argv.slice(3), { paths: productPaths, repoRoot });
    return;
  }
  if (command === "uninstall") {
    await runUninstallCli(process.argv.slice(2), { paths: productPaths });
    return;
  }
  if (command === "chat") {
    await manageChatRoots(productPaths);
    return;
  }
  if (command === "ingress") {
    await manageIngress(productPaths);
    return;
  }
  if (command === "setup") {
    await setupProfile(slot(), productPaths);
    return;
  }
  if (command === "thread") {
    if (process.argv[3] !== "evidence") {
      throw new Error("usage: tela thread evidence --thread UUID [--turn UUID] [--minutes 1-360]");
    }
    const threadId = option("--thread");
    if (!threadId) throw new Error("thread evidence requires --thread UUID");
    // Historical logs are useful after Native termination, and cannot prove
    // current profile ownership. Never connect, act, or show content here.
    console.log(JSON.stringify(inspectNativeThreadHistoricalEvidence({
      threadId, ...(option("--turn") ? { turnId: option("--turn")! } : {}),
      diagnosticPaths: diagnosticSourcePaths(productPaths.logsRoot),
      ...(option("--minutes") ? { minutes: Number(option("--minutes")) } : {}),
    }), null, 2));
    return;
  }
  if (command === "shutdown") {
    const failures: unknown[] = [];
    const manifest = readOwnershipManifest(productPaths.installManifest);
    const stopped: TelaServiceId[] = [];
    if (manifest) {
      const supervisor = new LocalServiceSupervisor({ installId: manifest.installId });
      try {
        if (await supervisor.shutdown({ service: "gateway", descriptorPath: serviceDescriptorPath(productPaths, "gateway") })) {
          stopped.push("gateway");
        }
      } catch (error) { failures.push(error); }
      try {
        if (await supervisor.shutdown({ service: "chat", descriptorPath: serviceDescriptorPath(productPaths, "chat") })) stopped.push("chat");
      } catch (error) { failures.push(error); }
    }
    console.log(JSON.stringify({ stoppedServices: stopped }, null, 2));
    if (failures.length > 0) throw new AggregateError(failures, "one or more Tela services did not shut down normally");
    return;
  }
  if (command === "status") {
    const manifest = readOwnershipManifest(productPaths.installManifest);
    if (!manifest) {
      console.log(JSON.stringify({
        stage: "pre-alpha",
        publicMcp: publicMcpStatus(productPaths),
        connectorSetup: "manual-pre-alpha",
        runtime: "split-services",
        services: {
          gateway: { state: "stopped" },
          chat: { state: "stopped" },
        },
        packagedTransitions: packagedTransitionStatus(productPaths),
        configured: hasEffectiveProductConfig(productPaths),
      }, null, 2));
      return;
    }
    const supervisor = new LocalServiceSupervisor({ installId: manifest.installId });
    const [gatewayStatus, chatStatus, ingressStatus] = await Promise.all([
      serviceStatus(supervisor, productPaths, "gateway"),
      serviceStatus(supervisor, productPaths, "chat"),
      diagnoseConfiguredIngress(productPaths),
    ]);
    console.log(JSON.stringify({
      stage: "pre-alpha",
      publicMcp: publicMcpStatus(productPaths),
      connectorSetup: "manual-pre-alpha",
      runtime: "split-services",
      services: { gateway: gatewayStatus, chat: chatStatus },
      ingress: ingressStatus,
      packagedTransitions: packagedTransitionStatus(productPaths),
      configured: hasEffectiveProductConfig(productPaths),
    }, null, 2));
    return;
  }
  console.log(
    `${PRODUCT_BRAND.name} — device-local MCP and Web delegation.\n\n`
    + "Commands:\n"
    + "  version\n"
    + "  configure --public-mcp-url <https-url> --allow-unauthenticated-public-mcp [--manage-tailscale-funnel] [--tailscale-cli <path-or-name>]\n"
    + "  paths\n"
    + "  doctor\n"
    + "  diagnostics\n"
    + "  diagnostics workload [--minutes <1-120>]\n"
    + "  diagnostics context [--scope <fingerprint>] [--at <ISO-time>] [--minutes <1-120>] [--view summary|full] [--limit <1-64>]\n"
    + "  diagnostics incident [--minutes <1-120>]\n"
    + "  diagnostics trace [--minutes <1-120>]\n"
    + "  diagnostics desktop [--seconds <5-60>] (macOS)\n"
    + WEB_USAGE.map(usage => "  " + usage + "\n").join("")
    + "  uninstall (--dry-run | --apply) [--remove-data]\n"
    + "  chat roots\n"
    + "  chat allow-root --path <workspace-root>\n"
    + "  chat disallow-root --path <workspace-root>\n"
    + "  ingress status [--public] [--public-dns-url <DNS-JSON-URL>]\n"
    + "  ingress adopt-existing\n"
    + "  setup [--slot <n>]\n"
    + "  status\n"
    + "  shutdown",
  );
}

void main().catch(error => {
  process.exitCode = reportCliError(error);
});
