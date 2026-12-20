import { PRODUCT_IDENTIFIERS, PRODUCT_BRAND, emitDiagnosticEvent, windowsPowerShellArguments } from "@tela/core";
import { assertLaunchdJobDefinition, describeLaunchdEvidence, launchdJobFailureEvidence, launchdJobField } from "./launchd-inspection";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { macAgentRoot, MAC_REGISTRATION_HELPER, MAC_LAUNCHER } from "./mac-background-registration";
import { observeInstalledPackagedPayload } from "./packaged-payload";
import {
  parseOwnedResource,
  readOwnershipManifest,
  type OwnedResource,
  type OwnershipManifest,
  type ServiceRegistrationIdentity,
  type ServiceRegistrationPlatform,
} from "./ownership";
import { registerOwnedResource } from "./ownership-store";
import type { OwnershipObservation, UninstallObserver } from "./uninstall";

/** A hang bound only: a cold Windows PowerShell scheduled-task query took
 * over 10 s on a busy machine and failed upgrades midway. */
export const COMMAND_TIMEOUT_MS = 60_000;
const MAC_LWCR_SETTLE_TIMEOUT_MS = 1_000;
const MAC_LWCR_SETTLE_POLL_MS = 50;

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

export interface ServiceRegistrationCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ServiceRegistrationCommandRunner {
  run(command: string, arguments_: readonly string[], timeoutMs?: number): Promise<ServiceRegistrationCommandResult>;
}

export class SystemServiceRegistrationCommandRunner implements ServiceRegistrationCommandRunner {
  async run(command: string, arguments_: readonly string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<ServiceRegistrationCommandResult> {
    const result = spawnSync(command, [...arguments_], {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (result.error && (result.error as NodeJS.ErrnoException).code !== "ETIMEDOUT") throw result.error;
    return Object.freeze({
      exitCode: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.error ? `${command} timed out after ${timeoutMs} ms` : result.stderr ?? "",
    });
  }
}

interface ServiceRegistrationMarker {
  readonly version: 1;
  readonly installId: string;
  readonly resourceId: string;
  readonly registrationId: string;
  readonly platform: ServiceRegistrationPlatform;
  readonly definitionFingerprint: string;
}

type ServiceRegistrationResource = Extract<OwnedResource, { readonly kind: "service-registration" }>;

export type ServiceRegistrationDefinition =
  | {
      readonly platform: "darwin" | "linux";
      readonly content: string;
      readonly macBundleProgram?: typeof MAC_LAUNCHER;
    }
  | {
      readonly platform: "win32";
      readonly executable: string;
      readonly arguments: string;
      readonly workingDirectory: string;
    };

function fingerprint(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function singleLine(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || /[\u0000\r\n]/.test(value)) throw new Error(`${field} is invalid`);
  return value.trim();
}

function singleLineAllowEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || /[\u0000\r\n]/.test(value)) throw new Error(`${field} is invalid`);
  return value;
}

function marker(value: unknown): ServiceRegistrationMarker {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("service registration marker is invalid");
  const item = value as Record<string, unknown>;
  if (item.version !== 1) throw new Error("service registration marker version is unsupported");
  const platform = item.platform;
  if (!(platform === "darwin" || platform === "win32" || platform === "linux")) {
    throw new Error("service registration marker platform is invalid");
  }
  const definitionFingerprint = singleLine(item.definitionFingerprint, "service registration marker fingerprint");
  if (!/^[a-f0-9]{64}$/.test(definitionFingerprint)) throw new Error("service registration marker fingerprint is invalid");
  return Object.freeze({
    version: 1,
    installId: singleLine(item.installId, "service registration marker install id"),
    resourceId: singleLine(item.resourceId, "service registration marker resource id"),
    registrationId: singleLine(item.registrationId, "service registration marker registration id"),
    platform,
    definitionFingerprint,
  });
}

function readMarker(path: string): ServiceRegistrationMarker | undefined {
  if (!existsSync(path)) return undefined;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("service registration marker path is unsafe or replaced");
  return marker(JSON.parse(readFileSync(path, "utf8")) as unknown);
}

function writeMarker(path: string, value: ServiceRegistrationMarker): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(temporary, 0o600); } catch { /* Windows ACLs own permissions there. */ }
  renameSync(temporary, path);
}

function sameMarker(left: ServiceRegistrationMarker, right: ServiceRegistrationMarker): boolean {
  return left.version === right.version
    && left.installId === right.installId
    && left.resourceId === right.resourceId
    && left.registrationId === right.registrationId
    && left.platform === right.platform
    && left.definitionFingerprint === right.definitionFingerprint;
}

function fileFingerprint(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("service definition path is unsafe or replaced");
  return fingerprint(readFileSync(path));
}

interface WindowsTaskEvidence {
  readonly name: string;
  readonly taskPath: "\\";
  readonly executable: string;
  readonly arguments: string;
  readonly workingDirectory: string;
  readonly logonType: "Interactive";
  readonly runLevel: "Limited";
  readonly enabled: true;
}

function canonicalWindowsEvidence(value: unknown, expectedName: string): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Windows scheduled-task evidence is invalid");
  const item = value as Record<string, unknown>;
  if (item.enabled !== true) throw new Error("Windows scheduled-task must be enabled");
  const evidence: WindowsTaskEvidence = Object.freeze({
    name: singleLine(item.name, "Windows scheduled-task name"),
    taskPath: singleLine(item.taskPath, "Windows scheduled-task path") as "\\",
    executable: singleLine(item.executable, "Windows scheduled-task executable"),
    arguments: singleLineAllowEmpty(item.arguments, "Windows scheduled-task arguments"),
    workingDirectory: singleLine(item.workingDirectory, "Windows scheduled-task working directory"),
    logonType: singleLine(item.logonType, "Windows scheduled-task logon type") as "Interactive",
    runLevel: singleLine(item.runLevel, "Windows scheduled-task run level") as "Limited",
    enabled: true,
  });
  if (evidence.name.toLowerCase() !== expectedName.toLowerCase()) throw new Error("Windows scheduled task returned a different registration id");
  if (evidence.taskPath !== "\\" || evidence.logonType !== "Interactive" || evidence.runLevel !== "Limited" || evidence.enabled !== true) {
    throw new Error("Windows scheduled-task execution identity is invalid");
  }
  return JSON.stringify(evidence);
}

function desiredWindowsEvidence(
  registrationId: string,
  definition: Extract<ServiceRegistrationDefinition, { readonly platform: "win32" }>,
): string {
  return canonicalWindowsEvidence({
    name: registrationId,
    taskPath: "\\",
    executable: singleLine(definition.executable, "Windows scheduled-task executable"),
    arguments: singleLineAllowEmpty(definition.arguments, "Windows scheduled-task arguments"),
    workingDirectory: singleLine(definition.workingDirectory, "Windows scheduled-task working directory"),
    logonType: "Interactive",
    runLevel: "Limited",
    enabled: true,
  }, registrationId);
}

async function windowsFingerprint(
  runner: ServiceRegistrationCommandRunner,
  registrationId: string,
): Promise<{ readonly exists: boolean; readonly fingerprint?: string }> {
  const script = [
    "$s=New-Object -ComObject Schedule.Service; $s.Connect();",
    "try { $t=$s.GetFolder('\\').GetTask($telaArguments[0]) } catch { if ($_.Exception.HResult -eq -2147024894 -or ($_.Exception.InnerException -and $_.Exception.InnerException.HResult -eq -2147024894)) { exit 3 }; throw };",
    "$d=$t.Definition; if($d.Actions.Count -ne 1){ exit 4 }; $a=$d.Actions.Item(1);",
    "$currentSid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;",
    "$taskUser=[string]$d.Principal.UserId;",
    "if ($taskUser -notmatch '^S-[0-9]+(-[0-9]+)+$') {",
    "  $account=[System.Security.Principal.NTAccount]::new($taskUser);",
    "  $taskUser=$account.Translate([System.Security.Principal.SecurityIdentifier]).Value;",
    "};",
    "$logonType=switch([int]$d.Principal.LogonType){0{'None'}1{'Password'}2{'S4U'}3{'Interactive'}4{'Group'}5{'ServiceAccount'}6{'InteractiveOrPassword'}default{[string]$d.Principal.LogonType}};",
    "$runLevel=switch([int]$d.Principal.RunLevel){0{'Limited'}1{'Highest'}default{[string]$d.Principal.RunLevel}};",
    "$taskPath=if($t.Path.EndsWith($t.Name)){$t.Path.Substring(0,$t.Path.Length-$t.Name.Length)}else{$t.Path};",
    "[pscustomobject]@{name=$t.Name;taskPath=$taskPath;executable=$a.Path;arguments=[string]$a.Arguments;workingDirectory=$a.WorkingDirectory;logonType=$logonType;runLevel=$runLevel;enabled=[bool]$d.Settings.Enabled;currentUser=($taskUser -eq $currentSid)} | ConvertTo-Json -Compress",
  ].join(" ");
  const result = await runner.run("powershell.exe", windowsPowerShellArguments(script, [registrationId]));
  if (result.exitCode === 3) return Object.freeze({ exists: false });
  if (result.exitCode !== 0) throw new Error(`Windows scheduled-task inspection failed: ${result.stderr.trim().slice(0, 240)}`);
  let value: unknown;
  try { value = JSON.parse(result.stdout) as unknown; }
  catch (error) { throw new Error("Windows scheduled-task inspection returned invalid JSON", { cause: error }); }
  // Triggers are not identity: Tela registers a logon trigger and the user
  // may change or disable it without losing ownership.
  const evidence = value as { currentUser?: unknown } | null;
  if (typeof evidence?.currentUser !== "boolean") throw Error("Windows scheduled-task account evidence is unavailable");
  if (!evidence.currentUser) return Object.freeze({ exists: true });
  return Object.freeze({ exists: true, fingerprint: fingerprint(canonicalWindowsEvidence(value, registrationId)) });
}

async function serviceLoaded(
  resource: ServiceRegistrationResource,
  runner: ServiceRegistrationCommandRunner,
  userId = typeof process.getuid === "function" ? process.getuid() : undefined,
): Promise<boolean> {
  const identity = resource.identity;
  if (!identity) return false;
  if (identity.platform === "darwin") {
    if (userId === undefined) throw new Error("macOS service inspection requires a user id");
    const result = await runner.run("/bin/launchctl", ["print", `gui/${userId}/${resource.registrationId}`]);
    if (result.exitCode !== 0) return false;
    // Registration labels belong to the user session, not HOME. A fixture or
    // second installation can have the same label but a different loaded job.
    assertLaunchdJobDefinition(result.stdout, identity.definitionPath, identity.macBundleProgram);
    return true;
  }
  if (identity.platform === "linux") {
    const unit = await inspectLinuxUnit(resource, runner);
    if (unit.load === "not-found" && unit.source === "" && unit.dropIns === "" && unit.inactive) return false;
    if (unit.exitCode !== 0 || !unit.load || !unit.source || unit.dropIns !== "") {
      throw Error("systemd user service definition is unavailable or overridden");
    }
    const expected = identity.definitionPath!;
    if (unit.source !== expected && realpathSync(unit.source) !== realpathSync(expected)) {
      throw Error("systemd loaded a different service definition");
    }
    return true;
  }
  return (await windowsFingerprint(runner, resource.registrationId)).exists;
}

async function inspectLinuxUnit(resource: ServiceRegistrationResource, runner: ServiceRegistrationCommandRunner) {
  const response = await runner.run("systemctl", ["--user", "show", "--all",
    "--property=LoadState,ActiveState,FragmentPath,DropInPaths", resource.registrationId]);
  const fields = new Map(response.stdout.split(/\r?\n/).flatMap(line => {
    const separator = line.indexOf("=");
    return separator < 0 ? [] : [[line.slice(0, separator), line.slice(separator + 1)] as const];
  }));
  const active = fields.get("ActiveState");
  return { load: fields.get("LoadState"), source: fields.get("FragmentPath"), dropIns: fields.get("DropInPaths"),
    inactive: active === "inactive" || active === "failed", exitCode: response.exitCode };
}

/** A prior removal may have deleted the file before clearing systemd's cached unit. */
async function linuxRemovedDefinitionState(
  resource: ServiceRegistrationResource,
  runner: ServiceRegistrationCommandRunner,
): Promise<"missing" | "cached" | "unproven"> {
  const unit = await inspectLinuxUnit(resource, runner);
  if (!unit.inactive || unit.dropIns !== "") return "unproven";
  if (unit.load === "not-found" && unit.source === "") return "missing";
  if (unit.exitCode === 0 && unit.load === "loaded" && unit.source === resource.identity!.definitionPath) return "cached";
  return "unproven";
}

async function linuxServiceEnabled(
  runner: ServiceRegistrationCommandRunner,
  registrationId: string,
): Promise<boolean> {
  const result = await runner.run("systemctl", ["--user", "is-enabled", registrationId]);
  return result.exitCode === 0 && result.stdout.trim() === "enabled";
}

async function currentDefinitionFingerprint(
  resource: ServiceRegistrationResource,
  runner: ServiceRegistrationCommandRunner,
): Promise<string | undefined> {
  const identity = resource.identity;
  if (!identity) return undefined;
  if (identity.platform === "win32") return (await windowsFingerprint(runner, resource.registrationId)).fingerprint;
  return fileFingerprint(identity.definitionPath!);
}

function exactMarker(
  resource: ServiceRegistrationResource,
  manifest: OwnershipManifest,
): ServiceRegistrationMarker | undefined {
  const identity = resource.identity;
  if (!identity) return undefined;
  const current = readMarker(identity.markerPath);
  if (!current) return undefined;
  const recorded = manifest.resources.find(candidate => candidate.id === resource.id);
  if (!recorded || JSON.stringify(recorded) !== JSON.stringify(resource)) {
    throw new Error("service registration marker exists without matching manifest authority");
  }
  if (current.installId !== manifest.installId
    || current.resourceId !== resource.id
    || current.registrationId !== resource.registrationId
    || current.platform !== identity.platform
    || current.definitionFingerprint !== identity.definitionFingerprint) {
    throw new Error("service registration ownership marker drifted");
  }
  return current;
}

// The helper runs in the containing app, not a copied helper/login-item bundle.
const macStatuses = ["enabled", "requiresApproval", "notRegistered", "notFound", "unknown"];
function macRegistrationFailure(resource: ServiceRegistrationResource, action: string, fields: Record<string, string | number>) {
  emitDiagnosticEvent("chatgpt_tela_service", "mac_background_registration_failed", {
    service: resource.registrationId.split(".").at(-1) ?? "unknown", action, ...fields,
  });
}

async function macBundleAction(resource: ServiceRegistrationResource, manifest: OwnershipManifest,
  runner: ServiceRegistrationCommandRunner, action: "status" | "register" | "unregister" | "refresh-unregister" | "unload",
  preserveApproval = false, allowRemovedDefinition = false): Promise<string> {
  const identity = resource.identity!;
  const root = macAgentRoot(identity, resource.registrationId, allowRemovedDefinition);
  const payload = manifest.resources.find(item => item.id === "product-binaries");
  if (payload?.kind !== "directory" || payload.path !== root || !payload.metadataRoot
      || observeInstalledPackagedPayload(payload, manifest).state !== "owned"
      || (!allowRemovedDefinition && fileFingerprint(identity.definitionPath!) !== identity.definitionFingerprint)) {
    throw Error("bundled agent requires its exact owned application");
  }
  const result = await runner.run(join(root, MAC_REGISTRATION_HELPER),
    ["--tela-background-registration", action, basename(identity.definitionPath!)]);
  const status = result.stdout.trim();
  if (result.exitCode !== 0) {
    let details: Record<string, unknown> | undefined;
    try { details = JSON.parse(result.stderr.trim()); } catch { /* Older helper or process failure. */ }
    if (details && typeof details.error_domain === "string" && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(details.error_domain)
      && typeof details.error_code === "number" && Number.isSafeInteger(details.error_code)
      && (details.phase === "launch_services" || details.phase === "service_management")
      && typeof details.status_before === "string" && macStatuses.includes(details.status_before)
      && typeof details.status_after === "string" && macStatuses.includes(details.status_after)) {
      macRegistrationFailure(resource, action, { error_domain: details.error_domain, error_code: details.error_code,
        phase: details.phase, status_before: details.status_before, status_after: details.status_after, exit_code: result.exitCode });
      throw Error(`macOS background registration failed: ${details.error_domain}/${details.error_code}`);
    }
    macRegistrationFailure(resource, action, { reason_class: "helper_exit", exit_code: result.exitCode });
    throw Error("macOS background registration failed: " + result.stderr.trim().slice(0, 240));
  }
  if (action === "status") {
    if (!["enabled", "requiresApproval", "notRegistered", "notFound"].includes(status)) throw Error("macOS background registration status unavailable");
    return status;
  }
  if (action === "refresh-unregister" && status === "requiresApproval") return status;
  if (status === "requiresApproval") {
    if (preserveApproval && action === "register") return status;
    macRegistrationFailure(resource, action, { reason_class: "approval_required", status_after: status });
    throw Error(`Allow ${PRODUCT_BRAND.name} in System Settings > Login Items & Extensions`);
  }
  const expectedUnregistered = status === "notRegistered" || (allowRemovedDefinition && action === "unregister" && status === "notFound");
  if (action === "register" ? status !== "enabled" : !expectedUnregistered) {
    macRegistrationFailure(resource, action, { reason_class: "status_unconfirmed", status_after: macStatuses.includes(status) ? status : "unknown" });
    throw Error("macOS background registration is not confirmed: " + status.slice(0, 80));
  }
  return status;
}

function expectedMarker(resource: ServiceRegistrationResource, installId: string): ServiceRegistrationMarker {
  const identity = resource.identity;
  if (!identity) throw new Error("service registration resource has no ownership identity");
  return Object.freeze({
    version: 1,
    installId,
    resourceId: resource.id,
    registrationId: resource.registrationId,
    platform: identity.platform,
    definitionFingerprint: identity.definitionFingerprint,
  });
}

export function serviceRegistrationResourceForDefinition(input: {
  readonly resourceId: string;
  readonly owner: "product" | "gateway" | "chat";
  readonly registrationId: string;
  readonly markerPath: string;
  readonly definitionPath?: string;
  readonly definition: ServiceRegistrationDefinition;
}): ServiceRegistrationResource {
  let definitionFingerprint: string;
  if (input.definition.platform === "win32") {
    if (input.definitionPath !== undefined) throw new Error("Windows scheduled-task definition must not use a definition path");
    definitionFingerprint = fingerprint(desiredWindowsEvidence(input.registrationId, input.definition));
  } else {
    if (!input.definitionPath) throw new Error(`${input.definition.platform} service definition requires a definition path`);
    definitionFingerprint = fingerprint(input.definition.content);
  }
  return parseOwnedResource({
    kind: "service-registration",
    id: input.resourceId,
    owner: input.owner,
    registrationId: input.registrationId,
    identity: {
      platform: input.definition.platform,
      markerPath: input.markerPath,
      definitionFingerprint,
      ...(input.definitionPath ? { definitionPath: input.definitionPath } : {}),
      ...(input.definition.platform === "darwin" && input.definition.macBundleProgram ? { macBundleProgram: input.definition.macBundleProgram } : {}),
    },
  }) as ServiceRegistrationResource;
}

export async function reserveServiceRegistrationOwnership(input: {
  readonly manifestPath: string;
  readonly installId: string;
  readonly productVersion: string;
  readonly resource: ServiceRegistrationResource;
}): Promise<void> {
  const identity = input.resource.identity;
  if (!identity) throw new Error("service registration resource has no ownership identity");
  const marker = expectedMarker(input.resource, input.installId);
  if (existsSync(identity.markerPath)) {
    const existing = readMarker(identity.markerPath);
    if (!existing || !sameMarker(existing, marker)) {
      throw new Error("service registration marker path is already occupied by different ownership state");
    }
  }
  await registerOwnedResource({
    path: input.manifestPath,
    installId: input.installId,
    productVersion: input.productVersion,
    resource: input.resource,
  });
  if (!existsSync(identity.markerPath)) writeMarker(identity.markerPath, marker);
}

function writeDefinitionFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try { chmodSync(temporary, 0o600); } catch { /* Windows ACLs own permissions there. */ }
  renameSync(temporary, path);
}

interface ServiceRegistrationInstallInput {
  readonly manifestPath: string;
  readonly manifest: OwnershipManifest;
  readonly resource: ServiceRegistrationResource;
  readonly definition: ServiceRegistrationDefinition;
}

export class ServiceRegistrationInstaller {
  readonly #runner: ServiceRegistrationCommandRunner;
  readonly #platform: NodeJS.Platform;

  constructor(input: {
    readonly runner?: ServiceRegistrationCommandRunner;
    readonly platform?: NodeJS.Platform;
  } = {}) {
    this.#runner = input.runner ?? new SystemServiceRegistrationCommandRunner();
    this.#platform = input.platform ?? process.platform;
  }

  async observeReady(resource: ServiceRegistrationResource, manifest: OwnershipManifest): Promise<OwnershipObservation> {
    const identity = resource.identity;
    if (!identity || identity.platform !== this.#platform) return "unknown";
    let marker: ServiceRegistrationMarker | undefined;
    try { marker = exactMarker(resource, manifest); }
    catch { return "ownership-drift"; }

    if (identity.platform === "win32") {
      let current;
      try { current = await windowsFingerprint(this.#runner, resource.registrationId); }
      catch { return "unknown"; }
      if (!marker) return current.exists ? "ownership-drift" : "missing";
      if (!current.exists) return "missing";
      return current.fingerprint === identity.definitionFingerprint ? "owned" : "ownership-drift";
    }

    let currentFingerprint: string | undefined;
    let loaded = false;
    let enabled = true;
    try {
      currentFingerprint = fileFingerprint(identity.definitionPath!);
      loaded = await serviceLoaded(resource, this.#runner);
      if (identity.platform === "linux") enabled = await linuxServiceEnabled(this.#runner, resource.registrationId);
    } catch {
      return "unknown";
    }
    if (identity.macBundleProgram) {
      if (currentFingerprint !== undefined && currentFingerprint !== identity.definitionFingerprint) return "ownership-drift";
      if (!marker) return !loaded ? "missing" : "ownership-drift";
      if (currentFingerprint === undefined) return loaded ? "ownership-drift" : "missing";
      return loaded ? "owned" : "missing";
    }
    if (!marker) return currentFingerprint === undefined && !loaded ? "missing" : "ownership-drift";
    if (currentFingerprint === undefined) return loaded ? "ownership-drift" : "missing";
    if (currentFingerprint !== identity.definitionFingerprint) return "ownership-drift";
    return loaded && enabled ? "owned" : "missing";
  }

  async install(input: ServiceRegistrationInstallInput): Promise<{ readonly created: boolean; readonly detail: string }> {
    const identity = input.resource.identity;
    if (!identity) throw new Error("service registration resource has no ownership identity");
    if (identity.platform !== this.#platform || input.definition.platform !== identity.platform) {
      throw new Error("service registration platform does not match the installer platform");
    }
    const expected = serviceRegistrationResourceForDefinition({
      resourceId: input.resource.id,
      owner: input.resource.owner,
      registrationId: input.resource.registrationId,
      markerPath: identity.markerPath,
      ...(identity.definitionPath ? { definitionPath: identity.definitionPath } : {}),
      definition: input.definition,
    });
    if (JSON.stringify(expected) !== JSON.stringify(input.resource)) {
      throw new Error("service registration definition does not match the desired ownership resource");
    }

    const before = await this.observeReady(input.resource, input.manifest);
    if (before === "owned") return Object.freeze({ created: false, detail: "exact service registration already installed" });
    if (before !== "missing") throw new Error(`service registration cannot be installed from ${before} state`);

    if (identity.macBundleProgram && !exactMarker(input.resource, input.manifest)) {
      const status = await macBundleAction(input.resource, input.manifest, this.#runner, "status");
      if (status !== "notFound" && status !== "notRegistered") {
        macRegistrationFailure(input.resource, "status", { reason_class: "unowned_registration", status_before: status, status_after: status });
        throw Error("existing macOS background registration has no Tela ownership marker");
      }
    }
    await reserveServiceRegistrationOwnership({
      manifestPath: input.manifestPath,
      installId: input.manifest.installId,
      productVersion: input.manifest.productVersion,
      resource: input.resource,
    });
    const reservedManifest = readOwnershipManifest(input.manifestPath);
    if (!reservedManifest || reservedManifest.installId !== input.manifest.installId) {
      throw new Error("service registration ownership intent was not persisted");
    }

    let mutated = false;
    let macStatus: string | undefined;
    if (identity.macBundleProgram) {
      macStatus = await macBundleAction(input.resource, reservedManifest, this.#runner, "register");
      mutated = true;
    } else if (identity.platform === "win32") {
      const definition = input.definition as Extract<ServiceRegistrationDefinition, { readonly platform: "win32" }>;
      const current = await windowsFingerprint(this.#runner, input.resource.registrationId);
      if (current.exists && current.fingerprint !== identity.definitionFingerprint) {
        throw new Error("Windows scheduled-task name is occupied by a different definition");
      }
      if (!current.exists) {
        const script = [
          "$name=$telaArguments[0]; $exe=$telaArguments[1]; $arguments=$telaArguments[2]; $working=$telaArguments[3];",
          "if($null -ne (Get-ScheduledTask -TaskName $name -TaskPath '\\' -ErrorAction SilentlyContinue)){ exit 6 };",
          "$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name;",
          "$action=New-ScheduledTaskAction -Execute $exe -Argument $arguments -WorkingDirectory $working;",
          "$trigger=New-ScheduledTaskTrigger -AtLogOn -User $user;",
          "$principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited;",
          "$settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries;",
          "Register-ScheduledTask -TaskName $name -TaskPath '\\' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -ErrorAction Stop | Out-Null",
        ].join(" ");
        const created = await this.#runner.run("powershell.exe", windowsPowerShellArguments(script, [
          input.resource.registrationId, definition.executable, definition.arguments, definition.workingDirectory]));
        if (created.exitCode !== 0) throw new Error(`Windows scheduled-task creation failed: ${created.stderr.trim().slice(0, 240)}`);
        mutated = true;
      }
    } else {
      const definition = input.definition as Extract<ServiceRegistrationDefinition, { readonly platform: "darwin" | "linux" }>;
      const definitionPath = identity.definitionPath!;
      const currentFingerprint = fileFingerprint(definitionPath);
      if (currentFingerprint !== undefined && currentFingerprint !== identity.definitionFingerprint) {
        throw new Error("service definition path is occupied by different content");
      }
      if (currentFingerprint === undefined) {
        writeDefinitionFile(definitionPath, definition.content);
        mutated = true;
      }
      const loaded = await serviceLoaded(input.resource, this.#runner);
      const enabled = identity.platform === "linux"
        ? await linuxServiceEnabled(this.#runner, input.resource.registrationId)
        : true;
      if (!loaded || !enabled) {
        if (identity.platform === "darwin") {
          const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
          if (uid === undefined) throw new Error("macOS service install requires a user id");
          const result = await this.#runner.run("/bin/launchctl", ["bootstrap", `gui/${uid}`, definitionPath]);
          if (result.exitCode !== 0) throw new Error(`launchd registration failed: ${result.stderr.trim().slice(0, 240)}`);
        } else {
          const reload = await this.#runner.run("systemctl", ["--user", "daemon-reload"]);
          if (reload.exitCode !== 0) throw new Error(`systemd daemon-reload failed: ${reload.stderr.trim().slice(0, 240)}`);
          await serviceLoaded(input.resource, this.#runner);
          const enable = await this.#runner.run("systemctl", ["--user", "enable", input.resource.registrationId]);
          if (enable.exitCode !== 0) throw new Error(`systemd enable failed: ${enable.stderr.trim().slice(0, 240)}`);
        }
        mutated = true;
      }
    }

    if (await this.observeReady(input.resource, reservedManifest) !== "owned") {
      if (macStatus) macRegistrationFailure(input.resource, "register", { reason_class: "registration_unverified", status_after: macStatus });
      throw new Error("service registration verification failed after install");
    }
    return Object.freeze({ created: mutated, detail: mutated
      ? "service registration installed and verified"
      : "service registration recovered and verified" });
  }

  /** Unload the exact owned, quiesced job before refreshing the executable registration. */
  async unloadForPayloadReplacement(input: ServiceRegistrationInstallInput): Promise<void> {
    const identity = input.resource.identity;
    if (this.#platform !== "darwin" || identity?.platform !== "darwin" || input.definition.platform !== "darwin") {
      throw new Error("launchd refresh requires a macOS service registration");
    }
    const expected = serviceRegistrationResourceForDefinition({
      resourceId: input.resource.id, owner: input.resource.owner, registrationId: input.resource.registrationId,
      markerPath: identity.markerPath, ...(identity.definitionPath ? { definitionPath: identity.definitionPath } : {}),
      definition: input.definition,
    });
    if (JSON.stringify(expected) !== JSON.stringify(input.resource) || !exactMarker(input.resource, input.manifest)
      || fileFingerprint(identity.definitionPath!) !== identity.definitionFingerprint) {
      throw new Error("launchd refresh requires an exact owned service definition");
    }
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("macOS service refresh requires a user id");
    const target = `gui/${uid}/${input.resource.registrationId}`;
    const loaded = await this.#runner.run("/bin/launchctl", ["print", target]);
    if (loaded.exitCode === 0) {
      assertLaunchdJobDefinition(loaded.stdout, identity.definitionPath, identity.macBundleProgram);
      const state = launchdJobField(loaded.stdout, "state").toLowerCase();
      if (state !== "not running" && state !== "exited" && state !== "spawn failed") {
        throw new Error(`cannot refresh a launchd service that is not quiesced: ${state}`);
      }
      if (!identity.macBundleProgram) {
        const stopped = await this.#runner.run("/bin/launchctl", ["bootout", target]);
        if (stopped.exitCode !== 0) throw Error("launchd registration unload failed: " + stopped.stderr.trim().slice(0, 240));
      }
    }
    if (identity.macBundleProgram) {
      await macBundleAction(input.resource, input.manifest, this.#runner, "unload");
      if (await serviceLoaded(input.resource, this.#runner)) throw Error("bundled agent remains loaded");
    }
  }
}

export class ServiceRegistrationManager {
  readonly #runner: ServiceRegistrationCommandRunner;
  readonly #platform: NodeJS.Platform;
  readonly #userId: number | undefined;

  constructor(input: {
    readonly runner?: ServiceRegistrationCommandRunner;
    readonly platform?: NodeJS.Platform;
    readonly userId?: number;
  } = {}) {
    this.#runner = input.runner ?? new SystemServiceRegistrationCommandRunner();
    this.#platform = input.platform ?? process.platform;
    this.#userId = input.userId ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  }

  async observe(resource: ServiceRegistrationResource, manifest: OwnershipManifest,
    operation: "control" | "remove" = "control",
  ): Promise<OwnershipObservation> {
    const identity = resource.identity;
    if (!identity) return "unknown";
    if (identity.platform !== this.#platform) return "unknown";
    let ownedMarker: ServiceRegistrationMarker | undefined;
    try { ownedMarker = exactMarker(resource, manifest); }
    catch { return "ownership-drift"; }
    let currentFingerprint: string | undefined;
    let loaded: boolean;
    try {
      currentFingerprint = await currentDefinitionFingerprint(resource, this.#runner);
      if (operation === "remove" && ownedMarker && identity.platform === "linux" && currentFingerprint === undefined) {
        const state = await linuxRemovedDefinitionState(resource, this.#runner);
        return state === "unproven" ? "unknown" : "owned";
      }
      loaded = await serviceLoaded(resource, this.#runner, this.#userId);
    } catch {
      return "unknown";
    }
    if (identity.macBundleProgram) {
      if (currentFingerprint !== undefined && currentFingerprint !== identity.definitionFingerprint) return "ownership-drift";
      if (!ownedMarker) {
        if (loaded) return "ownership-drift";
        // A disabled BTM registration need not appear in launchctl print.
        if (currentFingerprint !== undefined) {
          try {
            const status = await macBundleAction(resource, manifest, this.#runner, "status");
            return status === "notRegistered" || status === "notFound" ? "missing" : "ownership-drift";
          } catch { return "unknown"; }
        }
        return "missing";
      }
      if (currentFingerprint === undefined) return "ownership-drift"; // cannot prove deregistration without the containing app
      return operation === "remove" || loaded ? "owned" : "missing";
    }
    if (!ownedMarker) return currentFingerprint === undefined && !loaded ? "missing" : "ownership-drift";
    if (currentFingerprint === undefined) return loaded ? "ownership-drift" : "owned";
    return currentFingerprint === identity.definitionFingerprint ? "owned" : "ownership-drift";
  }

  /** Refresh one exact owned bundled agent after a confirmed stale-LWCR launch failure. */
  async refreshBundledAgent(resource: ServiceRegistrationResource, manifest: OwnershipManifest): Promise<"refreshed" | "requiresApproval"> {
    const identity = resource.identity;
    if (this.#platform !== "darwin" || identity?.platform !== "darwin" || !identity.macBundleProgram) {
      throw Error("LWCR refresh requires an owned bundled macOS agent");
    }
    if (this.#userId === undefined) throw Error("LWCR refresh requires a macOS user id");
    if (await this.observe(resource, manifest) !== "owned") {
      throw Error("LWCR refresh refused because bundled agent installation ownership could not be re-proven");
    }

    const before = await macBundleAction(resource, manifest, this.#runner, "status");
    if (before === "requiresApproval") return "requiresApproval";
    if (before !== "enabled") throw Error(`LWCR refresh requires an enabled owned agent, current status is ${before}`);

    const target = `gui/${this.#userId}/${resource.registrationId}`;
    const service = resource.registrationId.split(".").at(-1) ?? "unknown";
    const unloadStarted = Date.now();
    const unregistered = await macBundleAction(resource, manifest, this.#runner, "refresh-unregister");
    if (unregistered === "requiresApproval") return "requiresApproval";
    if (unregistered !== "notRegistered") throw Error(`LWCR refresh could not confirm unregistration, current status is ${unregistered}`);

    // Give launchd a bounded opportunity to remove the old job before re-registering.
    const unloadDeadline = Date.now() + MAC_LWCR_SETTLE_TIMEOUT_MS;
    let unloaded = false;
    while (Date.now() < unloadDeadline) {
      const result = await this.#runner.run("/bin/launchctl", ["print", target], Math.max(1, unloadDeadline - Date.now()));
      if (result.exitCode === 113) { unloaded = true; break; }
      if (result.exitCode !== 0) throw Error(`LWCR refresh could not inspect launchd unload (exit code ${result.exitCode})`);
      assertLaunchdJobDefinition(result.stdout, identity.definitionPath, identity.macBundleProgram);
      await sleep(MAC_LWCR_SETTLE_POLL_MS);
    }
    emitDiagnosticEvent("chatgpt_tela_update", "lwcr_refresh_step", {
      service, step: "post_unload", lwcr_stage: "stage2", unloaded, duration_ms: Date.now() - unloadStarted,
    });
    if (!unloaded) throw Error("LWCR refresh could not confirm launchd unload before re-registration");

    const registerStarted = Date.now();
    const registered = await macBundleAction(resource, manifest, this.#runner, "register", true);
    if (registered === "requiresApproval") return "requiresApproval";
    if (registered !== "enabled") throw Error(`LWCR refresh could not confirm registration, current status is ${registered}`);

    const deadline = Date.now() + MAC_LWCR_SETTLE_TIMEOUT_MS;
    let lastRegisterEvidence = "unavailable";
    while (Date.now() < deadline) {
      const result = await this.#runner.run("/bin/launchctl", ["print", target], Math.max(1, deadline - Date.now()));
      if (result.exitCode === 0) {
        assertLaunchdJobDefinition(result.stdout, identity.definitionPath, identity.macBundleProgram);
        const evidence = launchdJobFailureEvidence(result.stdout);
        lastRegisterEvidence = describeLaunchdEvidence(evidence);
        if (evidence.needsLWCRUpdate === "no") {
          emitDiagnosticEvent("chatgpt_tela_update", "lwcr_refresh_step", {
            service, step: "post_register", lwcr_stage: "refreshed", from_stage: "stage2", settled: true,
            duration_ms: Date.now() - registerStarted, launchd: lastRegisterEvidence.slice(0, 160),
          });
          return "refreshed";
        }
      }
      await sleep(MAC_LWCR_SETTLE_POLL_MS);
    }
    emitDiagnosticEvent("chatgpt_tela_update", "lwcr_refresh_step", {
      service, step: "post_register", lwcr_stage: "stage2", settled: false,
      duration_ms: Date.now() - registerStarted, launchd: lastRegisterEvidence.slice(0, 160),
    });
    throw Error("Launch Constraint / LWCR refresh did not settle within 1 second after re-registration");
  }

  async release(resource: ServiceRegistrationResource, manifest: OwnershipManifest,
    requireStopped?: () => Promise<void>,
    options?: { readonly allowRemovedBundleDefinition?: boolean },
  ): Promise<{ readonly removed: boolean; readonly detail: string }> {
    const identity = resource.identity;
    if (identity?.macBundleProgram && options?.allowRemovedBundleDefinition && !existsSync(identity.definitionPath!)) {
      let marker: ServiceRegistrationMarker | undefined;
      try { marker = exactMarker(resource, manifest); }
      catch { return Object.freeze({ removed: false, detail: "retired bundled agent ownership marker drifted" }); }
      if (await serviceLoaded(resource, this.#runner, this.#userId)) {
        // The new bundle no longer carries this plist, so ServiceManagement may
        // refuse to resolve it. Whether the job is gone decides, not its answer.
        await macBundleAction(resource, manifest, this.#runner, "unregister", false, true).catch(() => undefined);
        if (await serviceLoaded(resource, this.#runner, this.#userId)) {
          if (this.#userId === undefined) throw new Error("macOS service removal requires a user id");
          const bootout = await this.#runner.run("/bin/launchctl", ["bootout", `gui/${this.#userId}/${resource.registrationId}`]);
          if (bootout.exitCode !== 0 || await serviceLoaded(resource, this.#runner, this.#userId)) {
            throw Error("retired bundled agent remains loaded after payload replacement");
          }
        }
      }
      if (marker) rmSync(identity.markerPath);
      return Object.freeze({ removed: true, detail: "exact owned retired bundled agent removed" });
    }
    if (!identity || await this.observe(resource, manifest, "remove") !== "owned") {
      return Object.freeze({ removed: false, detail: "service registration ownership could not be re-proven" });
    }
    if (identity.macBundleProgram) {
      await macBundleAction(resource, manifest, this.#runner, "unregister");
      if (await serviceLoaded(resource, this.#runner, this.#userId)) throw Error("bundled agent remains loaded after removal");
      // The sealed plist is removed only along with the owned app payload.
      rmSync(identity.markerPath);
      return Object.freeze({ removed: true, detail: "exact owned bundled agent unregistered" });
    }
    const currentFingerprint = await currentDefinitionFingerprint(resource, this.#runner);
    if (identity.platform === "linux" && currentFingerprint === undefined) {
      const state = await linuxRemovedDefinitionState(resource, this.#runner);
      if (state === "unproven") {
        return Object.freeze({ removed: false, detail: "systemd removal could not be confirmed" });
      }
      if (state === "cached") {
        const reload = await this.#runner.run("systemctl", ["--user", "daemon-reload"]);
        if (reload.exitCode !== 0 || await linuxRemovedDefinitionState(resource, this.#runner) !== "missing") {
          throw Error("systemd still reports a removed service definition");
        }
      }
      if (fileFingerprint(identity.definitionPath!) !== undefined) {
        return Object.freeze({ removed: false, detail: "service definition reappeared during removal" });
      }
      rmSync(identity.markerPath, { force: true });
      return Object.freeze({ removed: true, detail: "exact owned service registration removed" });
    }
    const loaded = await serviceLoaded(resource, this.#runner, this.#userId);
    if (currentFingerprint !== undefined && currentFingerprint !== identity.definitionFingerprint) {
      return Object.freeze({ removed: false, detail: "service registration definition changed before removal" });
    }
    if (currentFingerprint !== undefined || loaded) await requireStopped?.();
    if (identity.platform === "linux") {
      const result = await this.#runner.run("systemctl", ["--user", "disable", "--now", resource.registrationId]);
      if (result.exitCode !== 0) throw new Error(`service registration normal stop failed: ${result.stderr.trim().slice(0, 240)}`);
    } else if (loaded && identity.platform === "darwin") {
      let result: ServiceRegistrationCommandResult;
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid === undefined) throw new Error("macOS service removal requires a user id");
      result = await this.#runner.run("/bin/launchctl", ["bootout", `gui/${uid}/${resource.registrationId}`]);
      if (result.exitCode !== 0) throw new Error(`service registration normal stop failed: ${result.stderr.trim().slice(0, 240)}`);
    }

    if (identity.platform === "win32") {
      const beforeDelete = await windowsFingerprint(this.#runner, resource.registrationId);
      if (beforeDelete.exists && beforeDelete.fingerprint !== identity.definitionFingerprint) {
        return Object.freeze({ removed: false, detail: "Windows scheduled-task definition changed before removal; deletion was preserved" });
      }
      if (beforeDelete.exists) {
        await requireStopped?.();
        const script = [
          "$t=Get-ScheduledTask -TaskName $telaArguments[0] -TaskPath '\\' -ErrorAction Stop;",
          "if($t.State.ToString() -eq 'Running'){ Stop-ScheduledTask -InputObject $t -ErrorAction Stop };",
          "Unregister-ScheduledTask -InputObject $t -Confirm:$false -ErrorAction Stop",
        ].join(" ");
        const deleted = await this.#runner.run("powershell.exe", windowsPowerShellArguments(script, [resource.registrationId]));
        if (deleted.exitCode !== 0) throw new Error(`Windows scheduled-task deletion failed: ${deleted.stderr.trim().slice(0, 240)}`);
      }
      if ((await windowsFingerprint(this.#runner, resource.registrationId)).exists) {
        throw new Error("Windows scheduled task still exists after deletion request");
      }
    } else {
      const definitionPath = identity.definitionPath!;
      if (existsSync(definitionPath)) {
        if (fileFingerprint(definitionPath) !== identity.definitionFingerprint) {
          return Object.freeze({ removed: false, detail: "service definition changed before file removal" });
        }
        rmSync(definitionPath, { force: false });
      }
      if (identity.platform === "linux") {
        const reload = await this.#runner.run("systemctl", ["--user", "daemon-reload"]);
        if (reload.exitCode !== 0) throw new Error(`systemd daemon-reload failed: ${reload.stderr.trim().slice(0, 240)}`);
      }
      if (await serviceLoaded(resource, this.#runner)) throw new Error("service registration is still loaded after removal");
    }
    rmSync(identity.markerPath, { force: true });
    return Object.freeze({ removed: true, detail: "exact owned service registration removed" });
  }
}

export class ServiceRegistrationOwnershipObserver implements UninstallObserver {
  readonly #manager: ServiceRegistrationManager;
  constructor(manager: ServiceRegistrationManager) { this.#manager = manager; }
  observe(resource: OwnedResource, manifest: OwnershipManifest): Promise<OwnershipObservation> | OwnershipObservation {
    return resource.kind === "service-registration" ? this.#manager.observe(resource, manifest, "remove") : "unknown";
  }
}
