import { PRODUCT_BRAND } from "@tela/core";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { readProductConfig, readProductConfigIfPresent, type ProductConfig } from "@tela/product-config";
import {
  observeInstalledPackagedPayload,
  ownedPackagedBinaryResource,
  prepareProductServiceDirectories,
  readOwnershipManifest,
  readPackagedProductManifest,
  resolveProductPaths,
  assertChatProcessStoreCompatible,
  assertPackagedLaunchAdmission,
  packagedMenuBarReadyPath,
  chatControlCenterPids,
  stopPackagedChatControlCenter,
  waitForPackagedMenuBar,
  withPackagedTransitionOwner,
  PACKAGED_TRANSITION_TIMEOUT_MS,
  type PackagedProductManifest,
  type ProductPathOptions,
  type TelaServiceId,
} from "@tela/product-lifecycle";

export interface ResolvedPackagedServiceLaunch {
  readonly service: TelaServiceId;
  readonly payloadRoot: string;
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}

export interface ResolvedPackagedMenuBarLaunch {
  readonly payloadRoot: string;
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function regularPayloadFile(root: string, relativePath: string, field: string): string {
  const absolute = resolve(root, ...relativePath.split("/"));
  if (!inside(root, absolute) || absolute === root) throw new Error(`${field} escapes the packaged payload root`);
  if (!existsSync(absolute)) throw new Error(`${field} is missing: ${absolute}`);
  const stat = lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${field} must be a real regular file`);
  return realpathSync(absolute);
}

function derivedEnvironment(input: {
  readonly service: TelaServiceId;
  readonly manifest: PackagedProductManifest;
  readonly installId: string;
  readonly payloadRoot: string;
  readonly productConfig?: ProductConfig;
}): Readonly<Record<string, string>> {
  const result: Record<string, string> = {
    TELA_INSTALL_ID: input.installId,
    TELA_PRODUCT_VERSION: input.manifest.productVersion,
    TELA_PRODUCT_EDITION: input.manifest.edition ?? "full",
  };
  if (input.service === "chat") {
    // Local Chat needs its installed ownership, not a public MCP endpoint.
    return Object.freeze(result);
  }
  const config = input.productConfig;
  if (!config && input.service === "gateway" && input.manifest.edition === "chat") {
    // Explicit empty values also clear inherited development exposure variables.
    for (const key of ["PUBLIC_MCP_URL", "LOCAL_MCP_PORT", "ALLOW_UNAUTHENTICATED_PUBLIC_MCP", "PUBLIC_MCP_AUTHENTICATION", "MANAGE_TAILSCALE_FUNNEL"]) result["TELA_GATEWAY_" + key] = "";
    return Object.freeze(result);
  }
  if (!config) throw new Error("packaged public services require product configuration");
  if (input.service === "gateway") {
    result.TELA_GATEWAY_MANAGE_TAILSCALE_FUNNEL = "";
    result.TELA_GATEWAY_PUBLIC_MCP_URL = config.exposure.publicUrl;
    result.TELA_GATEWAY_LOCAL_MCP_PORT = String(config.exposure.localPort);
    result.TELA_GATEWAY_ALLOW_UNAUTHENTICATED_PUBLIC_MCP = config.exposure.allowUnauthenticatedPublicEndpoint ? "1" : "0";
    result.TELA_GATEWAY_PUBLIC_MCP_AUTHENTICATION = config.exposure.authentication;
    if (config.exposure.kind === "tailscale-funnel") {
      result.TELA_GATEWAY_MANAGE_TAILSCALE_FUNNEL = "1";
      result.TELA_TAILSCALE_CLI = config.exposure.tailscaleCli;
    }
  }
  return Object.freeze(result);
}

export function verifyInstalledPackage(input: {
  readonly payloadRoot: string;
  readonly launcherExecutablePath?: string;
  readonly pathOptions?: ProductPathOptions;
  readonly service?: TelaServiceId;
  readonly menuBar?: boolean;
}) {
  const payloadRoot = realpathSync(resolve(input.payloadRoot));
  const manifest = readPackagedProductManifest(payloadRoot);
  if (!manifest.launcher || (!manifest.profileRuntime && manifest.edition !== "chat")) {
    throw new Error("installed package does not declare the launcher layout");
  }
  if (input.service && !manifest.services[input.service]) throw Error("service is not included in this package edition");
  const expectedLauncher = regularPayloadFile(payloadRoot, manifest.launcher.executable, "packaged launcher executable");
  if (input.launcherExecutablePath && realpathSync.native(resolve(input.launcherExecutablePath)) !== realpathSync.native(expectedLauncher)) {
    throw new Error("running launcher executable does not match the installed package manifest");
  }
  const paths = resolveProductPaths(input.pathOptions);
  const ownership = readOwnershipManifest(paths.installManifest);
  if (!ownership) throw new Error("packaged launcher requires an installed ownership manifest");
  if (ownership.productVersion !== manifest.productVersion) throw new Error("installed product version does not match the packaged launcher payload");
  const resource = ownedPackagedBinaryResource(ownership);
  if (!resource) throw Error("installed ownership manifest has no product binary resource");
  // Only the native resolver expands Windows 8.3 names (RUNNER~1), so both sides must use it.
  if (realpathSync.native(resource.path) !== realpathSync.native(payloadRoot)) throw new Error("packaged launcher root does not match the owned binary resource");
  const observed = observeInstalledPackagedPayload(resource, ownership);
  if (observed.state !== "owned" || observed.receipt.productVersion !== manifest.productVersion) {
    throw new Error("packaged launcher payload ownership/receipt could not be re-proven");
  }
  assertPackagedLaunchAdmission({ paths, ownership, receipt: observed.receipt, declaredServices: Object.keys(manifest.services) as TelaServiceId[], ...(input.service ? { service: input.service } : {}), ...(input.menuBar ? { menuBar: true } : {}) });
  return { payloadRoot, manifest, paths, ownership, receipt: observed.receipt };
}

function buildPackagedServiceLaunch(
  service: TelaServiceId,
  verified: ReturnType<typeof verifyInstalledPackage>,
  productConfigOverride?: ProductConfig,
): ResolvedPackagedServiceLaunch {
  const { payloadRoot, manifest, paths, ownership } = verified;
  if (service === "chat") assertChatProcessStoreCompatible(paths, manifest.chatProcessStore);
  const productConfig = service === "chat"
    ? undefined : productConfigOverride ?? (service === "gateway" && manifest.edition === "chat"
      ? readProductConfigIfPresent(join(paths.configRoot, "product-v1.json")) : readProductConfig(join(paths.configRoot, "product-v1.json")));
  const entry = manifest.services[service]!;
  const executable = regularPayloadFile(payloadRoot, entry.executable, `packaged ${service} executable`);
  const environment = Object.freeze({
    ...(entry.environment ?? {}),
    TELA_DIAGNOSTIC_FILE: join(paths.logsRoot, `${service}.diagnostics.jsonl`),
    ...derivedEnvironment({
      service,
      manifest,
      installId: ownership.installId,
      payloadRoot,
      ...(productConfig ? { productConfig } : {}),
    }),
  });
  return Object.freeze({
    service,
    payloadRoot,
    executable,
    arguments: entry.arguments,
    environment,
  });
}

export function resolvePackagedServiceLaunch(input: {
  readonly service: TelaServiceId;
  readonly payloadRoot: string;
  readonly launcherExecutablePath?: string;
  readonly productConfig?: ProductConfig;
  readonly pathOptions?: ProductPathOptions;
}): ResolvedPackagedServiceLaunch {
  return buildPackagedServiceLaunch(input.service, verifyInstalledPackage(input), input.productConfig);
}

export async function preparePackagedServiceLaunch(
  input: Parameters<typeof resolvePackagedServiceLaunch>[0],
): Promise<ResolvedPackagedServiceLaunch> {
  const verified = verifyInstalledPackage(input);
  const launch = buildPackagedServiceLaunch(input.service, verified, input.productConfig);
  await prepareProductServiceDirectories({
    paths: verified.paths,
    installId: verified.ownership.installId,
    productVersion: verified.ownership.productVersion,
    services: [input.service],
  });
  return launch;
}

export function resolvePackagedMenuBarLaunch(input: {
  readonly payloadRoot: string;
  readonly launcherExecutablePath?: string;
  readonly pathOptions?: ProductPathOptions;
}): ResolvedPackagedMenuBarLaunch {
  if (process.platform !== "darwin" && input.pathOptions?.platform !== "darwin") {
    throw new Error(`packaged ${PRODUCT_BRAND.name} menu bar is available only on macOS`);
  }
  const { payloadRoot, manifest, paths } = verifyInstalledPackage({ ...input, menuBar: true });
  if (!manifest.menuBar) throw new Error("installed package does not declare the macOS menu bar layout");
  return Object.freeze({
    payloadRoot,
    executable: regularPayloadFile(payloadRoot, manifest.menuBar.executable, "packaged menu bar executable"),
    arguments: Object.freeze(manifest.edition === "chat" ? ["--tela-chat-control-center"] : []),
    environment: Object.freeze({
      TELA_PACKAGED_LAUNCHER_EXECUTABLE: regularPayloadFile(payloadRoot, manifest.launcher!.executable, "packaged launcher executable"),
      TELA_MENU_BAR_READY_FILE: packagedMenuBarReadyPath(paths, manifest.edition === "chat"),
      TELA_PRODUCT_VERSION: manifest.productVersion,
      TELA_PRODUCT_EDITION: manifest.edition ?? "full",
    }),
  });
}

/** Manual Chat GUI admission ends after the exact child acknowledges startup. */
export async function runPackagedChatControlCenter(args: readonly string[], input: Parameters<typeof resolvePackagedMenuBarLaunch>[0]): Promise<void> {
  if (process.platform !== "darwin") throw Error("Tela Chat Control Center is available only on macOS");
  if (args.length > 1 || args.length === 1 && args[0] !== "quit") throw Error("usage: tela control-center [quit]");
  const initial = verifyInstalledPackage({ ...input, menuBar: true });
  await withPackagedTransitionOwner({ paths: initial.paths, installId: initial.ownership.installId }, async () => {
    const current = verifyInstalledPackage({ ...input, menuBar: true });
    if (current.manifest.edition !== "chat") throw Error("command is for standalone Tela Chat");
    const launch = resolvePackagedMenuBarLaunch(input);
    if (args[0] === "quit") {
      stopPackagedChatControlCenter(current.paths, current.ownership);
      return;
    }
    const existing = chatControlCenterPids(launch.executable);
    if (existing.length) {
      const helper = Bun.spawnSync([launch.executable, "--tela-chat-reopen", String(existing[0])], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      if (helper.exitCode !== 0) throw Error("Tela Chat Control Center could not be reopened");
      return;
    }
    mkdirSync(current.paths.runtimeRoot, { recursive: true, mode: 0o700 });
    const child = spawn(launch.executable, [...launch.arguments], {
      cwd: launch.payloadRoot, env: { ...process.env, ...launch.environment },
      detached: true, stdio: "ignore",
    });
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), PACKAGED_TRANSITION_TIMEOUT_MS);
    const exited = new Promise<void>(resolve => {
      const failed = () => { abort.abort(); resolve(); };
      child.once("error", failed);
      child.once("exit", failed);
    });
    try {
      if (!child.pid) throw Error("Tela Chat Control Center could not start");
      await waitForPackagedMenuBar({ paths: current.paths, productVersion: current.manifest.productVersion,
        signal: abort.signal, chatPid: child.pid });
      child.unref();
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await exited;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  });
}

export async function runPackagedServiceLauncher(input: {
  readonly launch: ResolvedPackagedServiceLaunch | ResolvedPackagedMenuBarLaunch;
  readonly baseEnvironment?: NodeJS.ProcessEnv;
  readonly spawnChild?: (executable: string, arguments_: readonly string[], environment: NodeJS.ProcessEnv) => ChildProcess;
}): Promise<number> {
  const spawnChild = input.spawnChild ?? ((executable, arguments_, environment) => spawn(executable, [...arguments_], {
    cwd: input.launch.payloadRoot,
    env: environment,
    stdio: "inherit",
    windowsHide: true,
  }));
  const environment: NodeJS.ProcessEnv = { ...(input.baseEnvironment ?? process.env), ...input.launch.environment };
  const child = spawnChild(input.launch.executable, input.launch.arguments, environment);
  const forward = (signal: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const sigint = () => forward("SIGINT");
  const sigterm = () => forward("SIGTERM");
  process.once("SIGINT", sigint);
  process.once("SIGTERM", sigterm);
  try {
    return await new Promise<number>((resolvePromise, rejectPromise) => {
      child.once("error", rejectPromise);
      child.once("exit", (code, signal) => {
        if (signal) resolvePromise(128);
        else resolvePromise(code ?? 1);
      });
    });
  } finally {
    process.off("SIGINT", sigint);
    process.off("SIGTERM", sigterm);
  }
}

export function payloadRootForLauncherExecutable(executable = process.execPath): string {
  const directory = dirname(realpathSync(executable));
  return basename(directory) === "MacOS" && basename(dirname(directory)) === "Contents"
    ? dirname(dirname(directory)) : directory;
}
