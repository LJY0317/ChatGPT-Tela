import { PRODUCT_IDENTIFIERS, PRODUCT_BRAND } from "@tela/core";
import { withPackagedTransitionOwner } from "./transition-owner";
import { homedir } from "node:os";
import { readFileSync, lstatSync } from "node:fs";
import { MAC_LAUNCHER, macAgentPath, renderMacBundleAgent } from "./mac-background-registration";
import { dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { createOwnershipManifest, readOwnershipManifest, type OwnedResource, type OwnershipManifest } from "./ownership";
import { mutateOwnershipManifest, registerOwnedResource } from "./ownership-store";
import { applyInstallPlan, planInstall, verifyInstall, type InstallApplyResult, type InstallPlan } from "./install";
import { PackagedPayloadManager, packagedPayloadFingerprint, type PackagedPayloadSpec } from "./packaged-payload";
import {
  ServiceRegistrationInstaller,
  ServiceRegistrationManager,
  serviceRegistrationResourceForDefinition,
  SystemServiceRegistrationCommandRunner,
  type ServiceRegistrationCommandRunner,
  type ServiceRegistrationDefinition,
} from "./service-registration";
import { resolveProductPaths, type ProductPathOptions, type ProductPaths, type TelaServiceId } from "./layout";
import { type OwnershipObservation } from "./uninstall";
import { packagedInstallSpecFromPayload, readPackagedProductManifest } from "./packaged-manifest";
import { assertChatProcessStoreCompatible } from "./chat-process-storage";
import { assertNoActivePackagedTransition } from "./packaged-transition";
import { ensureMacBundledMenuBarAgentReady } from "./mac-lwcr-recovery";

export interface PackagedServiceLaunchSpec {
  readonly service: TelaServiceId;
  readonly executableRelativePath: string;
  readonly arguments?: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
}

export interface PackagedProductInstallSpec {
  readonly productVersion: string;
  readonly payloadSourcePath: string;
  readonly edition?: "chat";
  readonly macBundledAgents?: 1;
  readonly services: readonly PackagedServiceLaunchSpec[];
  readonly menuBar?: {
    readonly executableRelativePath: string;
    readonly arguments?: readonly string[];
  };
}

export interface PackagedServiceBlueprint {
  readonly service: TelaServiceId;
  readonly resource: Extract<OwnedResource, { readonly kind: "service-registration" }>;
  readonly definition: ServiceRegistrationDefinition;
  readonly legacyResource?: Extract<OwnedResource, { readonly kind: "service-registration" }>;
}

export interface PackagedMenuBarBlueprint {
  readonly resource: Extract<OwnedResource, { readonly kind: "service-registration" }>;
  readonly definition: ServiceRegistrationDefinition;
}

export interface PackagedInstallBlueprint {
  readonly platform: "darwin" | "win32" | "linux";
  readonly edition?: "chat";
  readonly paths: ProductPaths;
  readonly payload: PackagedPayloadSpec;
  readonly payloadFingerprint: string;
  readonly services: readonly PackagedServiceBlueprint[];
  readonly menuBar?: PackagedMenuBarBlueprint;
  readonly desiredResources: readonly OwnedResource[];
}

export interface PlannedPackagedInstall {
  readonly manifest: OwnershipManifest;
  readonly blueprint: PackagedInstallBlueprint;
  readonly plan: InstallPlan;
}

function oneLine(value: string, field: string): string {
  if (!value.trim() || /[\u0000\r\n]/.test(value)) throw new Error(`${field} is invalid`);
  return value;
}

function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function systemdQuote(value: string): string {
  oneLine(value, "systemd service argument");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
}

export function windowsCommandLineArgument(value: string): string {
  if (/\u0000/.test(value)) throw new Error("Windows scheduled-task argument contains NUL");
  if (value && !/[\s"]/.test(value)) return value;
  let output = '"';
  let slashes = 0;
  for (const character of value) {
    if (character === "\\") {
      slashes += 1;
      continue;
    }
    if (character === '"') {
      output += "\\".repeat(slashes * 2 + 1) + '"';
      slashes = 0;
      continue;
    }
    output += "\\".repeat(slashes) + character;
    slashes = 0;
  }
  output += "\\".repeat(slashes * 2) + '"';
  return output;
}

function windowsConhostExecutable(environment: Readonly<Record<string, string | undefined>>): string {
  const entries = Object.entries(environment);
  const find = (target: string) => entries.find(([key, value]) => key.toUpperCase() === target && value?.trim())?.[1]?.trim();
  const systemRoot = oneLine(find("SYSTEMROOT") ?? "C:\\Windows", "Windows SystemRoot");
  if (!win32.isAbsolute(systemRoot)) throw new Error("Windows SystemRoot must be absolute");
  return win32.join(systemRoot, "System32", "conhost.exe");
}

function serviceRegistrationId(platform: "darwin" | "win32" | "linux", service: TelaServiceId): string {
  if (platform === "darwin") return `${PRODUCT_IDENTIFIERS.macLaunchAgentPrefix}${service}`;
  if (platform === "linux") return `${PRODUCT_IDENTIFIERS.linuxServicePrefix}${service}.service`;
  return `${PRODUCT_IDENTIFIERS.windowsServicePrefix}${service[0]!.toUpperCase()}${service.slice(1)}`;
}

function serviceDefinitionPath(input: {
  readonly platform: "darwin" | "win32" | "linux";
  readonly home: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly registrationId: string;
}): string | undefined {
  if (input.platform === "darwin") return join(input.home, "Library", "LaunchAgents", `${input.registrationId}.plist`);
  if (input.platform === "linux") {
    const configHome = input.environment.XDG_CONFIG_HOME?.trim()
      ? resolve(input.environment.XDG_CONFIG_HOME)
      : join(input.home, ".config");
    return join(configHome, "systemd", "user", input.registrationId);
  }
  return undefined;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function installedExecutable(binaryRoot: string, relativePath: string): string {
  oneLine(relativePath, "packaged service executable relative path");
  if (isAbsolute(relativePath)) throw new Error("packaged service executable path must be relative to the payload root");
  const target = resolve(binaryRoot, relativePath);
  if (!inside(resolve(binaryRoot), target) || target === resolve(binaryRoot)) {
    throw new Error("packaged service executable path escapes the binary root");
  }
  return target;
}

function sortedEnvironment(environment: Readonly<Record<string, string>> | undefined): readonly [string, string][] {
  if (!environment) return Object.freeze([]);
  const entries = Object.entries(environment).sort(([a], [b]) => a.localeCompare(b));
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`service environment key is invalid: ${key}`);
    oneLine(value, `service environment ${key}`);
  }
  return Object.freeze(entries);
}

function renderDarwinService(input: {
  readonly registrationId: string;
  readonly executable: string;
  readonly arguments_: readonly string[];
  readonly environment: readonly [string, string][];
  readonly workingDirectory: string;
}): string {
  const argumentsXml = [input.executable, ...input.arguments_]
    .map(value => `      <string>${xml(oneLine(value, "launchd argument"))}</string>`)
    .join("\n");
  const environmentXml = input.environment.length === 0
    ? ""
    : `\n    <key>EnvironmentVariables</key>\n    <dict>\n${input.environment.map(([key, value]) =>
      `      <key>${xml(key)}</key>\n      <string>${xml(value)}</string>`).join("\n")}\n    </dict>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n  <dict>\n    <key>Label</key>\n    <string>${xml(input.registrationId)}</string>\n    <key>ProgramArguments</key>\n    <array>\n${argumentsXml}\n    </array>\n    <key>WorkingDirectory</key>\n    <string>${xml(input.workingDirectory)}</string>${environmentXml}\n    <key>RunAtLoad</key>\n    <false/>\n    <key>ProcessType</key>\n    <string>Background</string>\n  </dict>\n</plist>\n`;
}

function renderDarwinMenuBar(input: {
  readonly registrationId: string;
  readonly executable: string;
  readonly arguments_: readonly string[];
  readonly workingDirectory: string;
}): string {
  const argumentsXml = [input.executable, ...input.arguments_]
    .map(value => `      <string>${xml(oneLine(value, "menu bar argument"))}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n  <dict>\n    <key>Label</key>\n    <string>${xml(input.registrationId)}</string>\n    <key>ProgramArguments</key>\n    <array>\n${argumentsXml}\n    </array>\n    <key>WorkingDirectory</key>\n    <string>${xml(input.workingDirectory)}</string>\n    <key>RunAtLoad</key>\n    <true/>\n    <key>KeepAlive</key>\n    <false/>\n    <key>LimitLoadToSessionType</key>\n    <string>Aqua</string>\n    <key>ProcessType</key>\n    <string>Interactive</string>\n  </dict>\n</plist>\n`;
}

function renderLinuxService(input: {
  readonly service: TelaServiceId;
  readonly executable: string;
  readonly arguments_: readonly string[];
  readonly environment: readonly [string, string][];
  readonly workingDirectory: string;
}): string {
  const environmentLines = input.environment.map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`).join("\n");
  // WorkingDirectory is one literal path. Only the command and environment
  // assignments below use systemd's quoted word syntax.
  const workingDirectory = oneLine(input.workingDirectory, "systemd working directory").replaceAll("%", "%%");
  return `[Unit]\nDescription=${PRODUCT_BRAND.name} ${input.service}\n\n[Service]\nType=simple\nWorkingDirectory=${workingDirectory}\nExecStart=${[input.executable, ...input.arguments_].map(systemdQuote).join(" ")}\n${environmentLines ? `${environmentLines}\n` : ""}\n[Install]\nWantedBy=default.target\n`;
}

function renderLegacyWindowsServiceDefinition(input: {
  readonly service: PackagedServiceLaunchSpec;
  readonly executable: string;
  readonly binaryRoot: string;
}): Extract<ServiceRegistrationDefinition, { readonly platform: "win32" }> {
  const arguments_ = Object.freeze([...(input.service.arguments ?? [])].map(value => oneLine(value, "service argument")));
  const environment = sortedEnvironment(input.service.environment);
  if (environment.length > 0) throw new Error("Windows packaged tasks must read product configuration from standard paths, not installer environment variables");
  return Object.freeze({
    platform: "win32",
    executable: input.executable,
    arguments: arguments_.map(windowsCommandLineArgument).join(" "),
    workingDirectory: input.binaryRoot,
  });
}

function renderServiceDefinition(input: {
  readonly platform: "darwin" | "win32" | "linux";
  readonly service: PackagedServiceLaunchSpec;
  readonly registrationId: string;
  readonly executable: string;
  readonly binaryRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}): ServiceRegistrationDefinition {
  const arguments_ = Object.freeze([...(input.service.arguments ?? [])].map(value => oneLine(value, "service argument")));
  const environment = sortedEnvironment(input.service.environment);
  if (input.platform === "darwin") {
    return Object.freeze({ platform: "darwin", content: renderDarwinService({
      registrationId: input.registrationId,
      executable: input.executable,
      arguments_,
      environment,
      workingDirectory: input.binaryRoot,
    }) });
  }
  if (input.platform === "linux") {
    return Object.freeze({ platform: "linux", content: renderLinuxService({
      service: input.service.service,
      executable: input.executable,
      arguments_,
      environment,
      workingDirectory: input.binaryRoot,
    }) });
  }
  if (environment.length > 0) throw new Error("Windows packaged tasks must read product configuration from standard paths, not installer environment variables");
  return Object.freeze({
    platform: "win32",
    executable: windowsConhostExecutable(input.environment),
    arguments: ["--headless", input.executable, ...arguments_].map(windowsCommandLineArgument).join(" "),
    workingDirectory: input.binaryRoot,
  });
}

function platformKind(platform: NodeJS.Platform): "darwin" | "win32" | "linux" {
  if (platform === "darwin" || platform === "win32" || platform === "linux") return platform;
  throw new Error(`packaged install is unsupported on ${platform}`);
}

export function createPackagedInstallBlueprint(input: {
  readonly spec: PackagedProductInstallSpec;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}): PackagedInstallBlueprint {
  const platform = platformKind(input.platform ?? process.platform);
  const home = resolve(input.home ?? homedir());
  const environment = input.environment ?? process.env;
  const basePaths = resolveProductPaths({ platform, home, environment });
  const application = platform === "darwin" && input.spec.menuBar?.executableRelativePath.startsWith("Contents/MacOS/");
  if (input.spec.macBundledAgents && !application) throw Error("bundled agents require a macOS app");
  const bundled = input.spec.macBundledAgents === 1;
  const paths = application ? Object.freeze({ ...basePaths, binaryRoot: join(home, "Applications", PRODUCT_IDENTIFIERS.appBundle) }) : basePaths;
  const payloadResource = Object.freeze({
    kind: "directory" as const,
    id: "product-binaries",
    owner: "product" as const,
    path: paths.binaryRoot,
    dataClass: "binary" as const,
    ...(application ? { metadataRoot: join(paths.stateRoot, "install", "application") } : {}),
  });
  const payload: PackagedPayloadSpec = Object.freeze({
    sourcePath: resolve(input.spec.payloadSourcePath),
    resource: payloadResource,
    productVersion: oneLine(input.spec.productVersion, "product version"),
  });

  const bundleDefinition = (label: string, args: readonly string[], menu = false): ServiceRegistrationDefinition => {
    const path = macAgentPath(payload.sourcePath, label);
    const expected = renderMacBundleAgent(label, MAC_LAUNCHER, args, menu);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || readFileSync(path, "utf8") !== expected) throw Error("sealed macOS agent definition does not match package");
    return { platform: "darwin", content: expected, macBundleProgram: MAC_LAUNCHER };
  };
  const seen = new Set<TelaServiceId>();
  const services: PackagedServiceBlueprint[] = [];
  for (const service of input.spec.services) {
    if (seen.has(service.service)) throw new Error(`duplicate packaged service spec: ${service.service}`);
    seen.add(service.service);
    const registrationId = serviceRegistrationId(platform, service.service);
    const executable = installedExecutable(paths.binaryRoot, service.executableRelativePath);
    const definition = bundled ? bundleDefinition(registrationId, ["service", service.service])
      : renderServiceDefinition({ platform, service, registrationId, executable, binaryRoot: paths.binaryRoot, environment });
    const definitionPath = bundled ? macAgentPath(paths.binaryRoot, registrationId) : serviceDefinitionPath({ platform, home, environment, registrationId });
    const markerPath = join(paths.stateRoot, "install", "service-markers", `${service.service}.json`);
    const resource = serviceRegistrationResourceForDefinition({
      resourceId: `${service.service}-service`,
      owner: service.service,
      registrationId,
      markerPath,
      ...(definitionPath ? { definitionPath } : {}),
      definition,
    });
    const legacyResource = platform === "win32"
      ? serviceRegistrationResourceForDefinition({
          resourceId: `${service.service}-service`,
          owner: service.service,
          registrationId,
          markerPath,
          definition: renderLegacyWindowsServiceDefinition({ service, executable, binaryRoot: paths.binaryRoot }),
        })
      : undefined;
    services.push(Object.freeze({ service: service.service, resource, definition, ...(legacyResource ? { legacyResource } : {}) }));
  }
  const chatOnly = input.spec.edition === "chat";
  if (chatOnly && (seen.size !== 2 || !seen.has("chat") || !seen.has("gateway") || bundled || application
    || input.spec.menuBar && platform !== "darwin")) throw Error("Tela Chat install requires only Chat and Gateway, with no bundled login agents");
  for (const required of ["gateway", "chat"] as const) {
    if (!seen.has(required)) throw new Error(`packaged install requires a ${required} service spec`);
  }
  let menuBar: PackagedMenuBarBlueprint | undefined;
  if (platform === "darwin" && input.spec.menuBar && !chatOnly) {
    const registrationId = PRODUCT_IDENTIFIERS.macMenuBarBundleId;
    // LaunchServices owns the GUI lifetime, including Sparkle relaunches.
    // launchd tracks the stable OS opener rather than cached identity of replaced app bytes.
    const executable = "/usr/bin/open";
    const arguments_ = Object.freeze(["-g", "-a", paths.binaryRoot]);
    const definition = bundled ? bundleDefinition(registrationId, ["--tela-open-at-login"], true) : Object.freeze({
      platform: "darwin" as const,
      content: renderDarwinMenuBar({ registrationId, executable, arguments_, workingDirectory: paths.binaryRoot }),
    });
    const definitionPath = bundled ? macAgentPath(paths.binaryRoot, registrationId) : serviceDefinitionPath({ platform, home, environment, registrationId })!;
    const markerPath = join(paths.stateRoot, "install", "service-markers", "menu-bar.json");
    const resource = serviceRegistrationResourceForDefinition({
      resourceId: "menu-bar-registration",
      owner: "product",
      registrationId,
      markerPath,
      definitionPath,
      definition,
    });
    menuBar = Object.freeze({ resource, definition });
  }
  return Object.freeze({
    platform,
    ...(input.spec.edition ? { edition: input.spec.edition } : {}),
    paths,
    payload,
    payloadFingerprint: packagedPayloadFingerprint(payload.sourcePath),
    services: Object.freeze(services),
    ...(menuBar ? { menuBar } : {}),
    desiredResources: Object.freeze([
      payloadResource,
      ...services.map(service => service.resource),
      ...(menuBar ? [menuBar.resource] : []),
    ]),
  });
}

/**
 * Called only inside the prepared application-update transition, after
 * validating the replacement app. Preserve registration IDs and markers;
 * legacy external definitions are released before reserving bundled agents.
 */
export async function convergeMacBundleRegistrations(input: {
  blueprint: PackagedInstallBlueprint;
  manifest: OwnershipManifest;
  runner?: ServiceRegistrationCommandRunner;
}): Promise<OwnershipManifest> {
  const { blueprint, manifest } = input;
  if (!blueprint.menuBar?.resource.identity?.macBundleProgram) return manifest;
  const desired = [...blueprint.services.map(entry => entry.resource), blueprint.menuBar.resource];
  const manager = new ServiceRegistrationManager({ platform: "darwin", ...(input.runner ? { runner: input.runner } : {}) });
  const changes = [];
  // Preflight the complete set before releasing any legacy definition.
  for (const resource of desired) {
    const old = manifest.resources.find(item => item.id === resource.id);
    if (JSON.stringify(old) === JSON.stringify(resource)) continue;
    if (old?.kind !== "service-registration" || old.owner !== resource.owner || old.registrationId !== resource.registrationId
      || old.identity?.platform !== "darwin" || old.identity.macBundleProgram
      || old.identity.markerPath !== resource.identity!.markerPath) {
      throw Error("registration identity changed outside supported legacy migration");
    }
    const expected = join(dirname(dirname(blueprint.paths.binaryRoot)), "Library", "LaunchAgents", old.registrationId + ".plist");
    if (old.identity.definitionPath !== expected) throw Error("legacy registration path is not the owned LaunchAgents location");
    const observation = await manager.observe(old, manifest, "remove");
    if (observation !== "owned" && observation !== "missing") throw Error("legacy registration was modified; preserve it");
    changes.push({ old, resource, observation });
  }
  let current = manifest;
  for (const change of changes) {
    if (change.observation === "owned" && !(await manager.release(change.old, current)).removed) {
      throw Error("legacy registration release could not be confirmed");
    }
    current = await mutateOwnershipManifest({ path: blueprint.paths.installManifest,
      installId: current.installId, productVersion: current.productVersion,
      mutate(value) {
        if (JSON.stringify(value.resources.find(item => item.id === change.old.id)) !== JSON.stringify(change.old)) throw Error("registration ownership changed during migration");
        return { ...value, resources: value.resources.map(item => item.id === change.old.id ? change.resource : item) };
      } });
  }
  return current;
}

/**
 * Temporary: remove with legacyResource once no Windows install predates the
 * headless tasks (Windows packages were only installed from source so far).
 * Migrate exact-owned legacy Windows scheduled tasks (direct tela.exe) to the
 * headless conhost wrapper during an upgrade. Preflights the complete set
 * before releasing any legacy registration; foreign or drifted tasks are preserved.
 */
export async function convergeWindowsServiceRegistrations(input: {
  readonly blueprint: PackagedInstallBlueprint;
  readonly manifest: OwnershipManifest;
  readonly runner?: ServiceRegistrationCommandRunner;
}): Promise<OwnershipManifest> {
  const { blueprint, manifest } = input;
  if (blueprint.platform !== "win32") return manifest;
  const manager = new ServiceRegistrationManager({ platform: "win32", ...(input.runner ? { runner: input.runner } : {}) });
  const changes: Array<{
    readonly old: Extract<OwnedResource, { readonly kind: "service-registration" }>;
    readonly resource: Extract<OwnedResource, { readonly kind: "service-registration" }>;
    readonly observation: OwnershipObservation;
  }> = [];
  // Preflight the complete set before releasing any legacy definition.
  for (const service of blueprint.services) {
    const old = manifest.resources.find(item => item.id === service.resource.id);
    if (JSON.stringify(old) === JSON.stringify(service.resource)) continue;
    if (!service.legacyResource || JSON.stringify(old) !== JSON.stringify(service.legacyResource)) {
      throw new Error(`registration identity changed outside supported Windows legacy migration: ${service.service}`);
    }
    const observation = await manager.observe(service.legacyResource, manifest, "remove");
    if (observation !== "owned" && observation !== "missing") {
      throw new Error(`legacy Windows registration was modified; preserve it: ${service.service}`);
    }
    changes.push({ old: service.legacyResource, resource: service.resource, observation });
  }
  let current = manifest;
  for (const change of changes) {
    if (change.observation === "owned" && !(await manager.release(change.old, current)).removed) {
      throw new Error("legacy Windows registration release could not be confirmed");
    }
    current = await mutateOwnershipManifest({
      path: blueprint.paths.installManifest,
      installId: current.installId,
      productVersion: current.productVersion,
      mutate(value) {
        if (JSON.stringify(value.resources.find(item => item.id === change.old.id)) !== JSON.stringify(change.old)) {
          throw new Error("registration ownership changed during Windows migration");
        }
        return { ...value, resources: value.resources.map(item => item.id === change.old.id ? change.resource : item) };
      },
    });
  }
  return current;
}

/**
 * Retire resources explicitly withdrawn by the new package. Runtime-created
 * user state is not inferred to be obsolete merely because it is not in the
 * install blueprint.
 */
export async function retireRemovedPackagedResources(input: {
  readonly blueprint: PackagedInstallBlueprint;
  readonly manifest: OwnershipManifest;
  readonly runner?: ServiceRegistrationCommandRunner;
  readonly userId?: number;
}): Promise<OwnershipManifest> {
  const { blueprint, manifest } = input;
  const desiredIds = new Set(blueprint.desiredResources.map(resource => resource.id));
  const removed = manifest.resources.filter(resource => !desiredIds.has(resource.id)
    && resource.kind === "service-registration");
  if (removed.length === 0) return manifest;
  const manager = new ServiceRegistrationManager({
    platform: blueprint.platform,
    ...(input.runner ? { runner: input.runner } : {}),
    ...(input.userId === undefined ? {} : { userId: input.userId }),
  });
  let current = manifest;
  for (const old of removed) {
    if (old.kind === "service-registration") {
      const observation = await manager.observe(old, current, "remove");
      const retiredBundled = Boolean(old.identity?.macBundleProgram && observation === "ownership-drift");
      if (observation !== "owned" && observation !== "missing" && !retiredBundled) {
        throw Error(`removed service registration ${old.id} could not be verified for retirement (${observation})`);
      }
      if (observation === "owned" || retiredBundled) {
        const released = await manager.release(old, current, undefined, { allowRemovedBundleDefinition: true });
        if (!released.removed) throw Error(`removed service registration ${old.id} release could not be confirmed: ${released.detail}`);
      }
    }
    current = await mutateOwnershipManifest({
      path: blueprint.paths.installManifest,
      installId: current.installId,
      productVersion: current.productVersion,
      mutate(value) {
        if (JSON.stringify(value.resources.find(item => item.id === old.id)) !== JSON.stringify(old)) throw Error("resource ownership changed during retirement");
        return { ...value, resources: value.resources.filter(item => item.id !== old.id) };
      },
    });
  }
  return current;
}

class PackagedInstallOperator {
  readonly #manifestPath: string;
  readonly #manifest: OwnershipManifest;
  readonly #payload: PackagedPayloadManager;
  readonly #serviceInstaller: ServiceRegistrationInstaller;
  readonly #runner: ServiceRegistrationCommandRunner;
  readonly #registrations: ReadonlyMap<string, {
    readonly resource: Extract<OwnedResource, { readonly kind: "service-registration" }>;
    readonly definition: ServiceRegistrationDefinition;
  }>;

  constructor(input: {
    readonly blueprint: PackagedInstallBlueprint;
    readonly manifest: OwnershipManifest;
    readonly runner?: ServiceRegistrationCommandRunner;
  }) {
    this.#manifestPath = input.blueprint.paths.installManifest;
    this.#manifest = input.manifest;
    this.#runner = input.runner ?? new SystemServiceRegistrationCommandRunner();
    this.#payload = new PackagedPayloadManager({
      manifestPath: this.#manifestPath,
      installId: input.manifest.installId,
      spec: input.blueprint.payload,
    });
    this.#serviceInstaller = new ServiceRegistrationInstaller({
      platform: input.blueprint.platform,
      runner: this.#runner,
    });
    this.#registrations = new Map([
      ...input.blueprint.services.map(service => [service.resource.id, service] as const),
      ...(input.blueprint.menuBar ? [[input.blueprint.menuBar.resource.id, input.blueprint.menuBar] as const] : []),
    ]);
  }

  observe = async (resource: OwnedResource, manifest: OwnershipManifest): Promise<OwnershipObservation> => {
    if (resource.id === this.#payload.resource.id) return this.#payload.observe(manifest);
    const registration = this.#registrations.get(resource.id);
    if (registration && resource.kind === "service-registration") {
      return this.#serviceInstaller.observeReady(registration.resource, manifest);
    }
    return "unknown";
  };

  create = async (resource: OwnedResource, manifest: OwnershipManifest): Promise<{ readonly created: boolean; readonly detail: string }> => {
    if (resource.id === this.#payload.resource.id) return this.#payload.install(manifest);
    const registration = this.#registrations.get(resource.id);
    if (!registration || resource.kind !== "service-registration") {
      return Object.freeze({ created: false, detail: "unsupported packaged resource" });
    }
    if (this.#payload.observe(manifest) !== "owned") throw new Error("packaged services cannot be registered before the binary payload is verified");
    const installed = await this.#serviceInstaller.install({
      manifestPath: this.#manifestPath,
      manifest,
      resource: registration.resource,
      definition: registration.definition,
    });
    if (registration.resource.id === "menu-bar-registration" && registration.resource.identity?.macBundleProgram) {
      await ensureMacBundledMenuBarAgentReady({
        manifestPath: this.#manifestPath,
        resource: registration.resource,
        runner: this.#runner,
      });
    }
    return installed;
  };
}

function hasProductInstallation(manifest: OwnershipManifest): boolean {
  return manifest.resources.some(resource => resource.kind === "service-registration"
    || (resource.kind === "directory" && resource.dataClass === "binary"));
}

/** Component migration is intentionally not an ordinary install/repair/update. */
export function assertCompatiblePackagedEdition(manifest: OwnershipManifest, blueprint: PackagedInstallBlueprint): void {
  const binary = manifest.resources.find(resource => resource.id === "product-binaries");
  if (binary?.kind !== "directory") return;
  if (binary.path !== blueprint.payload.resource.path) throw Error("package edition or installed binary location changed; existing installation preserved");
  let installed;
  try { installed = readPackagedProductManifest(binary.path); } catch {
    // Chat and Gateway registrations alone cannot distinguish a damaged full
    // installation from Tela Chat during a partially completed transition.
    // The full macOS app has its own installation location and external receipt.
    if (!(blueprint.platform === "darwin" && !blueprint.edition && binary.metadataRoot === blueprint.payload.resource.metadataRoot && binary.metadataRoot)
      && (blueprint.edition === "chat" || manifest.resources.some(resource => resource.id === "chat-service"))) {
      throw Error("installed package edition could not be proved; existing installation preserved");
    }
  }
  if (installed && installed.edition !== blueprint.edition) throw Error("package edition change requires explicit migration");
}

function existingOrProposedManifest(blueprint: PackagedInstallBlueprint, productVersion: string): OwnershipManifest {
  const existing = readOwnershipManifest(blueprint.paths.installManifest);
  if (!existing) return createOwnershipManifest(productVersion);
  assertCompatiblePackagedEdition(existing, blueprint);
  if (existing.productVersion !== productVersion && hasProductInstallation(existing)) {
    throw new Error(`installed product version ${existing.productVersion} requires an explicit upgrade plan before ${productVersion}`);
  }
  return existing;
}

export async function planPackagedInstall(input: {
  readonly spec: PackagedProductInstallSpec;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly runner?: ServiceRegistrationCommandRunner;
}): Promise<PlannedPackagedInstall> {
  const blueprint = createPackagedInstallBlueprint(input);
  readOwnershipManifest(blueprint.paths.installManifest);
  assertNoActivePackagedTransition(blueprint.paths, "install");
  const manifest = existingOrProposedManifest(blueprint, input.spec.productVersion);
  const operator = new PackagedInstallOperator({ blueprint, manifest, ...(input.runner ? { runner: input.runner } : {}) });
  const observedPlan = await planInstall({ manifest, desiredResources: blueprint.desiredResources, observer: operator });
  const plan = Object.freeze({ ...observedPlan, productVersion: input.spec.productVersion });
  return Object.freeze({ manifest, blueprint, plan });
}

function admittedInstallManifest(current: OwnershipManifest, planned: PlannedPackagedInstall, productVersion: string): OwnershipManifest {
  if (current.productVersion !== planned.manifest.productVersion) {
    throw new Error("install manifest product version changed after planning");
  }
  if (current.productVersion !== productVersion) {
    // Source runtimes can own data before any product is installed. Preserve that
    // identity, but recheck under the manifest lock before its first binary install.
    if (hasProductInstallation(current)) throw new Error("product installation appeared after planning");
    if (planned.plan.preservedCount !== 0) throw new Error("first product install has unresolved ownership conflicts");
    return { ...current, productVersion };
  }
  return current;
}

async function applyPackagedInstallOwned(input: {
  readonly planned: PlannedPackagedInstall;
  readonly spec: PackagedProductInstallSpec;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly runner?: ServiceRegistrationCommandRunner;
}): Promise<{
  readonly apply: InstallApplyResult;
  readonly verify: Awaited<ReturnType<typeof verifyInstall>>;
  readonly manifest: OwnershipManifest;
}> {
  const blueprint = createPackagedInstallBlueprint(input);
  readOwnershipManifest(blueprint.paths.installManifest);
  assertNoActivePackagedTransition(blueprint.paths, "install");
  if (blueprint.payloadFingerprint !== input.planned.blueprint.payloadFingerprint) {
    throw new Error("packaged payload bytes changed after planning");
  }
  let manifest = await mutateOwnershipManifest({
    path: blueprint.paths.installManifest,
    installId: input.planned.manifest.installId,
    productVersion: input.planned.manifest.productVersion,
    mutate(current) {
      assertCompatiblePackagedEdition(current, blueprint);
      return admittedInstallManifest(current, input.planned, input.spec.productVersion);
    },
  });
  const desiredById = new Map(blueprint.desiredResources.map(resource => [resource.id, resource] as const));
  for (const step of input.planned.plan.steps) {
    if (step.action !== "create") continue;
    const resource = desiredById.get(step.resourceId);
    if (!resource) throw new Error(`planned packaged resource is missing at apply: ${step.resourceId}`);
    manifest = await registerOwnedResource({
      path: blueprint.paths.installManifest,
      installId: manifest.installId,
      productVersion: manifest.productVersion,
      resource,
    });
  }
  const operator = new PackagedInstallOperator({ blueprint, manifest, ...(input.runner ? { runner: input.runner } : {}) });
  const apply = await applyInstallPlan({
    manifest,
    desiredResources: blueprint.desiredResources,
    plan: input.planned.plan,
    operator,
  });
  const current = readOwnershipManifest(blueprint.paths.installManifest) ?? manifest;
  const verify = await verifyInstall({ manifest: current, desiredResources: blueprint.desiredResources, observer: operator });
  return Object.freeze({ apply, verify, manifest: current });
}

export async function planPackagedInstallFromPayload(input: {
  readonly payloadSourcePath: string;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly runner?: ServiceRegistrationCommandRunner;
}): Promise<PlannedPackagedInstall> {
  const spec = packagedInstallSpecFromPayload(input.payloadSourcePath);
  assertChatProcessStoreCompatible(resolveProductPaths(input), readPackagedProductManifest(input.payloadSourcePath).chatProcessStore);
  return planPackagedInstall({
    spec,
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.home ? { home: input.home } : {}),
    ...(input.environment ? { environment: input.environment } : {}),
    ...(input.runner ? { runner: input.runner } : {}),
  });
}

export async function applyPackagedInstallFromPayload(input: {
  readonly planned: PlannedPackagedInstall;
  readonly payloadSourcePath: string;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly runner?: ServiceRegistrationCommandRunner;
}): ReturnType<typeof applyPackagedInstall> {
  const spec = packagedInstallSpecFromPayload(input.payloadSourcePath);
  assertChatProcessStoreCompatible(resolveProductPaths(input), readPackagedProductManifest(input.payloadSourcePath).chatProcessStore);
  return applyPackagedInstall({
    planned: input.planned,
    spec,
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.home ? { home: input.home } : {}),
    ...(input.environment ? { environment: input.environment } : {}),
    ...(input.runner ? { runner: input.runner } : {}),
  });
}

/** Persist only the reviewed identity before acquiring the shared initial-install lock. */
export async function applyPackagedInstall(input: Parameters<typeof applyPackagedInstallOwned>[0]): ReturnType<typeof applyPackagedInstallOwned> {
  const blueprint = createPackagedInstallBlueprint(input);
  readOwnershipManifest(blueprint.paths.installManifest);
  assertNoActivePackagedTransition(blueprint.paths, "install");
  if (blueprint.payloadFingerprint !== input.planned.blueprint.payloadFingerprint) throw new Error("packaged payload bytes changed after planning");
  await mutateOwnershipManifest({ path: blueprint.paths.installManifest, installId: input.planned.manifest.installId,
    productVersion: input.planned.manifest.productVersion, mutate(current) {
      assertCompatiblePackagedEdition(current, blueprint);
      admittedInstallManifest(current, input.planned, input.spec.productVersion);
      return current;
    } });
  return withPackagedTransitionOwner({ paths: blueprint.paths, installId: input.planned.manifest.installId }, () => applyPackagedInstallOwned(input));
}
