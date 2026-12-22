import { PRODUCT_IDENTIFIERS } from "@tela/core";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { PackagedProductInstallSpec, PackagedServiceLaunchSpec } from "./packaged-install";
import { parseChatProcessStoreCompatibility, type ChatProcessStoreCompatibility } from "./chat-process-storage";

export const PACKAGED_PRODUCT_MANIFEST = PRODUCT_IDENTIFIERS.packageManifest;

export interface PackagedProductManifestService {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
}

export interface PackagedProductManifestLauncher {
  readonly executable: string;
}

export interface PackagedProductManifestProfileRuntime {
  readonly executable: string;
  readonly entrypoint?: string;
  /** Present only in packages built before ChatGPT web delegation was removed. */
  readonly setupEntrypoint?: string;
  readonly webEntrypoint?: string;
  readonly geminiSetupEntrypoint?: string;
}

export interface PackagedProductManifestMenuBar {
  readonly executable: string;
  readonly maintenanceExecutable?: string;
}

export interface PackagedNativeEngine {
  readonly executable: string;
  readonly version: string;
  readonly sha256: string;
  readonly platform: "darwin" | "linux" | "win32";
  readonly architecture: "arm64" | "x64";
  readonly upstreamCommit: string;
  readonly patchSha256: string;
  readonly capabilities: readonly ["model-local-compaction-v1"] | readonly ["model-local-compaction-v1", "model-catalog-refresh-v1"] | readonly ["model-local-compaction-v1", "model-catalog-refresh-v1", "model-catalog-seed-v1"];
}

export const CURRENT_PACKAGED_LIFECYCLE = Object.freeze({ transitionLaunch: 1 as const, sourceCancellation: 1 as const });
export interface PackagedLifecycleProtocol {
  readonly transitionLaunch: 1;
  readonly sourceCancellation: 1;
}

export interface PackagedProductManifest {
  readonly version: 1;
  readonly product: typeof PRODUCT_IDENTIFIERS.packageProduct;
  readonly productVersion: string;
  readonly edition?: "chat";
  readonly launcher?: PackagedProductManifestLauncher;
  readonly profileRuntime?: PackagedProductManifestProfileRuntime;
  readonly menuBar?: PackagedProductManifestMenuBar;
  readonly nativeEngine?: PackagedNativeEngine;
  readonly workspaceFiles?: { readonly executable: string; readonly protocolVersion: 2 };
  readonly chatProcessStore?: ChatProcessStoreCompatibility;
  readonly lifecycle?: PackagedLifecycleProtocol;
  readonly macBundledAgents?: 1;
  readonly services: Readonly<{ chat: PackagedProductManifestService; gateway?: PackagedProductManifestService }>;
}

function oneLine(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || /[\u0000\r\n]/.test(value)) throw new Error(`${field} is invalid`);
  return value;
}

function relativePayloadPath(value: unknown, field: string): string {
  const path = oneLine(value, field);
  if (path.startsWith("/") || path.includes("\\") || /^[A-Za-z]:/.test(path)) {
    throw new Error(`${field} must be a portable relative payload path`);
  }
  const segments = path.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) {
    throw new Error(`${field} contains unsafe path segments`);
  }
  return path;
}

function stringArray(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return Object.freeze(value.map((item, index) => oneLine(item, `${field}[${index}]`)));
}

function environment(value: unknown, field: string): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  const result: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`${field} key is invalid: ${key}`);
    result[key] = oneLine(raw, `${field}.${key}`);
  }
  return Object.freeze(result);
}

function service(value: unknown, field: string): PackagedProductManifestService {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  const item = value as Record<string, unknown>;
  const extra = Object.keys(item).filter(key => !["executable", "arguments", "environment"].includes(key));
  if (extra.length > 0) throw new Error(`${field} contains unknown fields: ${extra.join(", ")}`);
  const env = environment(item.environment, `${field}.environment`);
  return Object.freeze({
    executable: relativePayloadPath(item.executable, `${field}.executable`),
    arguments: stringArray(item.arguments ?? [], `${field}.arguments`),
    ...(env ? { environment: env } : {}),
  });
}

function launcher(value: unknown): PackagedProductManifestLauncher | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("packaged launcher must be an object");
  const item = value as Record<string, unknown>;
  const extra = Object.keys(item).filter(key => key !== "executable");
  if (extra.length > 0) throw new Error(`packaged launcher contains unknown fields: ${extra.join(", ")}`);
  const executable = relativePayloadPath(item.executable, "packaged launcher executable");
  return Object.freeze({ executable });
}

function profileRuntime(value: unknown): PackagedProductManifestProfileRuntime | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("packaged profile runtime must be an object");
  const item = value as Record<string, unknown>;
  const extra = Object.keys(item).filter(key => !["executable", "entrypoint", "setupEntrypoint", "webEntrypoint", "geminiSetupEntrypoint"].includes(key));
  if (extra.length > 0) throw new Error(`packaged profile runtime contains unknown fields: ${extra.join(", ")}`);
  return Object.freeze({
    executable: relativePayloadPath(item.executable, "packaged profile runtime executable"),
    ...(item.entrypoint === undefined ? {} : { entrypoint: relativePayloadPath(item.entrypoint, "packaged profile runtime entrypoint") }),
    ...(item.setupEntrypoint === undefined ? {} : { setupEntrypoint: relativePayloadPath(item.setupEntrypoint, "packaged profile setup entrypoint") }),
    ...(item.webEntrypoint === undefined ? {} : { webEntrypoint: relativePayloadPath(item.webEntrypoint, "packaged Web runtime entrypoint") }),
    ...(item.geminiSetupEntrypoint === undefined ? {} : { geminiSetupEntrypoint: relativePayloadPath(item.geminiSetupEntrypoint, "packaged Gemini setup entrypoint") }),
  });
}

export const CHAT_CONTROL_CENTER_EXECUTABLE = PRODUCT_IDENTIFIERS.macControlCenterExecutable;

function menuBar(value: unknown): PackagedProductManifestMenuBar | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("packaged menu bar must be an object");
  const item = value as Record<string, unknown>;
  const extra = Object.keys(item).filter(key => key !== "executable" && key !== "maintenanceExecutable");
  if (extra.length > 0) throw new Error(`packaged menu bar contains unknown fields: ${extra.join(", ")}`);
  return Object.freeze({ executable: relativePayloadPath(item.executable, "packaged menu bar executable"),
    ...(item.maintenanceExecutable === undefined ? {} : { maintenanceExecutable: relativePayloadPath(item.maintenanceExecutable, "maintenance executable") }) });
}

export function parsePackagedNativeEngine(value: unknown): PackagedNativeEngine {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("packaged Native engine must be an object");
  const item = value as Record<string, unknown>;
  const fields = ["executable", "version", "sha256", "platform", "architecture", "upstreamCommit", "patchSha256", "capabilities"];
  if (Object.keys(item).some(key => !fields.includes(key))) throw new Error("packaged Native engine contains unknown fields");
  if (item.platform !== "darwin" && item.platform !== "linux" && item.platform !== "win32") throw new Error("packaged Native engine platform is unsupported");
  if (item.architecture !== "arm64" && item.architecture !== "x64") throw new Error("packaged Native engine architecture is unsupported");
  if (typeof item.version !== "string" || !/^\d+\.\d+\.\d+$/.test(item.version)) throw new Error("packaged Native engine version is invalid");
  for (const key of ["sha256", "patchSha256"] as const) {
    if (typeof item[key] !== "string" || !/^[a-f0-9]{64}$/.test(item[key])) throw new Error(`packaged Native engine ${key} is invalid`);
  }
  if (typeof item.upstreamCommit !== "string" || !/^[a-f0-9]{40}$/.test(item.upstreamCommit)) throw new Error("packaged Native engine upstream commit is invalid");
  const catalogRefresh = JSON.stringify(item.capabilities) === JSON.stringify(["model-local-compaction-v1", "model-catalog-refresh-v1"]);
  const catalogSeed = JSON.stringify(item.capabilities) === JSON.stringify(["model-local-compaction-v1", "model-catalog-refresh-v1", "model-catalog-seed-v1"]);
  if (!catalogSeed && !catalogRefresh && JSON.stringify(item.capabilities) !== JSON.stringify(["model-local-compaction-v1"])) throw new Error("packaged Native engine capabilities are unsupported");
  return Object.freeze({
    executable: relativePayloadPath(item.executable, "packaged Native engine executable"),
    version: item.version, sha256: item.sha256 as string, platform: item.platform,
    architecture: item.architecture, upstreamCommit: item.upstreamCommit,
    patchSha256: item.patchSha256 as string,
    capabilities: catalogSeed
      ? Object.freeze(["model-local-compaction-v1", "model-catalog-refresh-v1", "model-catalog-seed-v1"] as const)
      : catalogRefresh
      ? Object.freeze(["model-local-compaction-v1", "model-catalog-refresh-v1"] as const)
      : Object.freeze(["model-local-compaction-v1"] as const),
  });
}

export function parsePackagedProductManifest(value: unknown): PackagedProductManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("packaged product manifest must be an object");
  const item = value as Record<string, unknown>;
  const extra = Object.keys(item).filter(key => !["version", "product", "productVersion", "edition", "launcher", "profileRuntime", "menuBar", "nativeEngine", "workspaceFiles", "chatProcessStore", "lifecycle", "macBundledAgents", "integrity", "services"].includes(key));
  if (extra.length > 0) throw new Error(`packaged product manifest contains unknown fields: ${extra.join(", ")}`);
  if (item.version !== 1 || item.product !== PRODUCT_IDENTIFIERS.packageProduct) throw new Error("packaged product manifest identity is unsupported");
  if (!item.services || typeof item.services !== "object" || Array.isArray(item.services)) {
    throw new Error("packaged product manifest services must be an object");
  }
  const services = item.services as Record<string, unknown>;
  const serviceKeys = Object.keys(services).sort();
  if (item.edition !== undefined && item.edition !== "chat") throw Error("unsupported package edition");
  const chatOnly = item.edition === "chat";
  const currentServices = JSON.stringify(serviceKeys) === JSON.stringify(["chat", "gateway"]);
  if (!currentServices) {
    throw new Error(chatOnly ? "Tela Chat manifest must define exactly Chat and Gateway services" : "packaged product manifest must define gateway and chat services");
  }
  let workspaceFiles: PackagedProductManifest["workspaceFiles"];
  if (item.workspaceFiles !== undefined) {
    const helper = item.workspaceFiles as Record<string, unknown>;
    if (!helper || typeof helper !== "object" || Array.isArray(helper) || helper.protocolVersion !== 2
      || Object.keys(helper).some(key => !["executable", "protocolVersion"].includes(key))) throw new Error("packaged file publisher metadata is invalid");
    workspaceFiles = Object.freeze({ executable: relativePayloadPath(helper.executable, "file publisher executable"), protocolVersion: 2 });
  }
  let lifecycle: PackagedLifecycleProtocol | undefined;
  if (item.lifecycle !== undefined) {
    const protocol = item.lifecycle as Record<string, unknown>;
    if (!protocol || typeof protocol !== "object" || Array.isArray(protocol)
      || protocol.transitionLaunch !== 1 || protocol.sourceCancellation !== 1
      || Object.keys(protocol).some(key => !["transitionLaunch", "sourceCancellation"].includes(key))) {
      throw new Error("packaged lifecycle protocol is unsupported");
    }
    lifecycle = CURRENT_PACKAGED_LIFECYCLE;
  }
  const parsedLauncher = launcher(item.launcher);
  const parsedRuntime = profileRuntime(item.profileRuntime);
  const parsedMenuBar = menuBar(item.menuBar);
  const nativeEngine = item.nativeEngine === undefined ? undefined : parsePackagedNativeEngine(item.nativeEngine);
  if (item.macBundledAgents !== undefined && (item.macBundledAgents !== 1 || parsedLauncher?.executable !== PRODUCT_IDENTIFIERS.macLauncherPath || parsedMenuBar?.executable !== PRODUCT_IDENTIFIERS.macMenuBarPath)) throw Error("invalid bundled macOS registration layout");
  if (chatOnly && (!parsedLauncher || parsedRuntime || nativeEngine || item.macBundledAgents
    || parsedMenuBar && (parsedMenuBar.executable !== PRODUCT_IDENTIFIERS.macControlCenterExecutable || parsedMenuBar.maintenanceExecutable))) throw Error("Tela Chat requires a launcher and excludes Work runtime, bundled agents and full-app GUI metadata");
  if (!chatOnly && lifecycle && !(parsedLauncher && parsedRuntime)) throw new Error("lifecycle protocol requires the launcher layout");
  if (!chatOnly && workspaceFiles && !(parsedLauncher && parsedRuntime)) throw new Error("file publisher requires the launcher layout");
  if (nativeEngine && !(parsedLauncher && parsedRuntime)) throw new Error("packaged Native engine requires the launcher layout");
  if (!chatOnly && (parsedLauncher || parsedRuntime) && !(parsedLauncher && parsedRuntime)) {
    throw new Error("packaged launcher, profile runtime must be declared together");
  }
  return Object.freeze({
    version: 1,
    product: PRODUCT_IDENTIFIERS.packageProduct,
    productVersion: oneLine(item.productVersion, "packaged product version"),
    ...(chatOnly ? { edition: "chat" as const } : {}),
    ...(parsedLauncher ? { launcher: parsedLauncher } : {}),
    ...(parsedRuntime ? { profileRuntime: parsedRuntime } : {}),
    ...(parsedMenuBar ? { menuBar: parsedMenuBar } : {}),
    ...(nativeEngine ? { nativeEngine } : {}),
    ...(workspaceFiles ? { workspaceFiles } : {}),
    ...(item.chatProcessStore === undefined ? {} : { chatProcessStore: parseChatProcessStoreCompatibility(item.chatProcessStore) }),
    ...(lifecycle ? { lifecycle } : {}),
    ...(item.macBundledAgents === 1 ? { macBundledAgents: 1 as const } : {}),
    services: Object.freeze({
      gateway: service(services.gateway, "packaged gateway service"),
      chat: service(services.chat, "packaged chat service"),
    }),
  });
}

export function packagedProductManifestPath(payloadSourcePath: string): string {
  const directory = join(payloadSourcePath, ...(existsSync(join(payloadSourcePath, "Contents", "Info.plist")) ? ["Contents", "Resources"] : []));
  return join(directory, PACKAGED_PRODUCT_MANIFEST);
}

export function readPackagedProductManifest(payloadSourcePath: string): PackagedProductManifest {
  const path = packagedProductManifestPath(payloadSourcePath);
  if (!existsSync(path)) throw new Error(`packaged product manifest is missing: ${path}`);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("packaged product manifest path is unsafe or replaced");
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf8")) as unknown; }
  catch (error) { throw new Error("packaged product manifest is invalid JSON", { cause: error }); }
  const manifest = parsePackagedProductManifest(value);
  if (basename(path) !== PACKAGED_PRODUCT_MANIFEST) throw Error("packaged manifest filename does not match its product identity");
  return manifest;
}

export function packagedInstallSpecFromPayload(payloadSourcePath: string): PackagedProductInstallSpec {
  const manifest = readPackagedProductManifest(payloadSourcePath);
  const requiredFiles = [
    ...Object.values(manifest.services).map(service => service.executable),
    manifest.launcher?.executable, manifest.menuBar?.executable, manifest.menuBar?.maintenanceExecutable,
    manifest.profileRuntime?.executable, manifest.profileRuntime?.entrypoint,
    manifest.profileRuntime?.setupEntrypoint, manifest.profileRuntime?.webEntrypoint,
    manifest.profileRuntime?.geminiSetupEntrypoint, manifest.nativeEngine?.executable,
    manifest.workspaceFiles?.executable,
  ];
  for (const file of requiredFiles) {
    if (file && (!existsSync(join(payloadSourcePath, file)) || !statSync(join(payloadSourcePath, file)).isFile())) {
      throw new Error(`packaged required file is missing: ${file}`);
    }
  }
  const declared = (["gateway", "chat"] as const).filter(id => manifest.services[id] !== undefined);
  const services: PackagedServiceLaunchSpec[] = declared.map(serviceId => {
    const entry = manifest.services[serviceId]!;
    if (manifest.launcher) {
      return Object.freeze({
        service: serviceId,
        executableRelativePath: manifest.launcher.executable,
        arguments: Object.freeze(["service", serviceId]),
      });
    }
    return Object.freeze({
      service: serviceId,
      executableRelativePath: entry.executable,
      arguments: entry.arguments,
      ...(entry.environment ? { environment: entry.environment } : {}),
    });
  });
  return Object.freeze({
    productVersion: manifest.productVersion,
    payloadSourcePath,
    ...(manifest.edition ? { edition: manifest.edition } : {}),
    ...(manifest.macBundledAgents ? { macBundledAgents: manifest.macBundledAgents } : {}),
    ...(manifest.menuBar ? { menuBar: { executableRelativePath: manifest.menuBar.executable } } : {}),
    services: Object.freeze(services),
  });
}
