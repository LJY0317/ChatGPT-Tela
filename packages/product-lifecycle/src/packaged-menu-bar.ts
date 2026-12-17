import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import type { ProductPaths } from "./layout";
import { PACKAGED_TRANSITION_TIMEOUT_MS } from "./service-shutdown";
import type { PackagedInstallBlueprint } from "./packaged-install";
import type { OwnershipManifest } from "./ownership";
import { CHAT_CONTROL_CENTER_EXECUTABLE, readPackagedProductManifest } from "./packaged-manifest";
import { observeInstalledPackagedPayload, ownedPackagedBinaryResource } from "./packaged-payload";
import { mutateOwnershipManifest } from "./ownership-store";
import { ServiceRegistrationInstaller, ServiceRegistrationManager, SystemServiceRegistrationCommandRunner, type ServiceRegistrationCommandRunner } from "./service-registration";
import { ensureMacBundledMenuBarAgentReady } from "./mac-lwcr-recovery";

export function packagedMenuBarReadyPath(paths: ProductPaths, chatOnly = false): string {
  return join(paths.runtimeRoot, chatOnly ? "chat-control-center-ready.json" : "menu-bar-ready.json");
}

/** A launch command is not GUI readiness. Observe the UI's own one-shot
 * startup acknowledgement without polling or another resident service. */
export async function waitForPackagedMenuBar(input: {
  readonly paths: ProductPaths; readonly productVersion: string;
  readonly signal: AbortSignal;
  readonly chatPid?: number;
}): Promise<void> {
  const path = packagedMenuBarReadyPath(input.paths, input.chatPid !== undefined);
  mkdirSync(input.paths.runtimeRoot, { recursive: true, mode: 0o700 });
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      observer.close(); input.signal.removeEventListener("abort", aborted);
      if (error) reject(error); else resolve();
    };
    const check = () => {
      try {
        const ready = JSON.parse(readFileSync(path, "utf8"));
        if (ready.productVersion === input.productVersion
          && Number.isSafeInteger(ready.pid) && ready.pid > 0
          && (input.chatPid === undefined || ready.pid === input.chatPid && ready.parentPid === process.pid)) {
          process.kill(ready.pid, 0);
          finish();
        }
      } catch { /* The UI publishes atomically after creating its status item. */ }
    };
    const aborted = () => finish(new Error("updated menu bar did not acknowledge startup; resume installation to finish UI refresh"));
    // Event filenames are optional; the owned receipt itself proves readiness.
    const observer = watch(input.paths.runtimeRoot, check);
    observer.once("error", finish);
    input.signal.addEventListener("abort", aborted, { once: true });
    if (input.signal.aborted) aborted(); else check();
  });
}

/** Match the executable of this installed directory, never a process name or another Tela app. */
export function chatControlCenterPids(executable: string): readonly number[] {
  if (process.platform !== "darwin") return [];
  const canonical = existsSync(executable) ? realpathSync(executable) : executable;
  const rows = execFileSync("/bin/ps", ["-ww", "-axo", "pid=,comm="], { encoding: "utf8" });
  return rows.split("\n").flatMap(row => {
    const match = /^\s*(\d+)\s+(.+)$/.exec(row);
    return match && (match[2] === executable || match[2] === canonical) ? [Number(match[1])] : [];
  });
}

/** Called under the transition owner before replacing or removing a directory package.
 * The native helper re-proves the running AppKit application's exact executable before
 * asking it to terminate. No login job or shared Full app is involved.
 */
export function stopPackagedChatControlCenter(paths: ProductPaths, ownership: OwnershipManifest): void {
  if (process.platform !== "darwin" || !paths.macAppLibrary) return;
  const resource = ownedPackagedBinaryResource(ownership);
  if (!resource || resource.metadataRoot || resource.path !== paths.binaryRoot) return;
  const executable = join(resource.path, CHAT_CONTROL_CENTER_EXECUTABLE);
  const pids = chatControlCenterPids(executable);
  let owned = false;
  try {
    const manifest = readPackagedProductManifest(resource.path);
    owned = manifest.edition === "chat" && manifest.menuBar?.executable === CHAT_CONTROL_CENTER_EXECUTABLE
      && observeInstalledPackagedPayload(resource, ownership).state === "owned";
  } catch { /* A missing or damaged package cannot authorize a native quit. */ }
  if (!owned) {
    if (!pids.length) return;
    throw Error("Cannot prove the running Control Center belongs to the installed Tela Chat package; quit it before continuing");
  }
  for (const pid of pids) {
    try { execFileSync(executable, ["--tela-chat-quit", String(pid)], { timeout: 20_000, stdio: "ignore" }); }
    catch (error) {
      if (chatControlCenterPids(executable).includes(pid)) throw Error("Owned Tela Chat Control Center could not quit", { cause: error });
    }
  }
  if (chatControlCenterPids(executable).length) throw Error("Tela Chat Control Center has not quit");
  rmSync(packagedMenuBarReadyPath(paths, true), { force: true });
  rmSync(join(paths.runtimeRoot, "chat-control-center.lock"), { force: true });
}

/** Renew only this install's menu registration. RunAtLoad opens the app once;
 * LaunchServices reuses an already-running UI rather than spawning a wrapper. */
export async function installPackagedMenuBarRegistration(input: {
  readonly blueprint: PackagedInstallBlueprint;
  readonly manifest: OwnershipManifest;
  readonly runner?: ServiceRegistrationCommandRunner;
  readonly userId?: number;
  readonly transitionTimeoutMs?: number;
}): Promise<void> {
  const { blueprint, manifest } = input;
  if (!blueprint.menuBar) return;
  const menu = blueprint.menuBar;
  const existing = manifest.resources.find(resource => resource.id === menu.resource.id);
  if (existing?.kind !== "service-registration" || existing.owner !== menu.resource.owner
    || existing.registrationId !== menu.resource.registrationId
    || existing.identity?.definitionPath !== menu.resource.identity?.definitionPath
    || existing.identity?.markerPath !== menu.resource.identity?.markerPath) {
    throw new Error("menu bar registration ownership changed during installation");
  }
  const runner = input.runner ?? new SystemServiceRegistrationCommandRunner();
  const installer = new ServiceRegistrationInstaller({ platform: blueprint.platform, runner });
  if (menu.resource.identity?.macBundleProgram) {
    // The user-approved registration is not renewed just to reopen the UI,
    // but a stale LWCR / spawn-failed login agent must run the same owned
    // recovery path as chat and gateway so login launch does not stay broken.
    await installer.install({ manifestPath: blueprint.paths.installManifest, manifest,
      resource: menu.resource, definition: menu.definition });
    await ensureMacBundledMenuBarAgentReady({
      manifestPath: blueprint.paths.installManifest,
      resource: menu.resource,
      runner,
      ...(input.userId === undefined ? {} : { userId: input.userId }),
      ...(input.transitionTimeoutMs === undefined ? {} : { timeoutMs: input.transitionTimeoutMs }),
    });
    return;
  }
  // Missing registration is also the durable recovery state after an interrupted
  // release. A foreign/edited registration is never overwritten by install.
  if (await installer.observeReady(menu.resource, manifest) !== "missing") {
    const released = await new ServiceRegistrationManager({ platform: blueprint.platform, runner }).release(existing, manifest);
    if (!released.removed) throw new Error("menu bar registration ownership could not be re-proven");
  }
  const next = await mutateOwnershipManifest({ path: blueprint.paths.installManifest, installId: manifest.installId,
    productVersion: manifest.productVersion, mutate(current) {
      return { ...current, resources: current.resources.map(resource => resource.id === menu.resource.id ? menu.resource : resource) };
    } });
  await installer.install({ manifestPath: blueprint.paths.installManifest, manifest: next,
    resource: menu.resource, definition: menu.definition });
}

export async function refreshPackagedMenuBar(input: {
  readonly blueprint: PackagedInstallBlueprint;
  readonly manifest: OwnershipManifest;
  readonly runner?: ServiceRegistrationCommandRunner;
  readonly userId?: number;
  readonly transitionTimeoutMs?: number;
}): Promise<void> {
  if (!input.blueprint.menuBar) return;
  await installPackagedMenuBarRegistration(input);
  if (input.blueprint.menuBar.resource.identity?.macBundleProgram) {
    const runner = input.runner ?? new SystemServiceRegistrationCommandRunner();
    const opened = await runner.run("/usr/bin/open", ["-g", "-a", input.blueprint.paths.binaryRoot]);
    if (opened.exitCode !== 0) throw Error("Tela menu bar could not be reopened");
  }
  await waitForPackagedMenuBar({ paths: input.blueprint.paths, productVersion: input.manifest.productVersion,
    signal: AbortSignal.timeout(PACKAGED_TRANSITION_TIMEOUT_MS) });
}
