import { dlopen, ptr } from "bun:ffi";
import { tmpdir } from "node:os";
import { refreshInstalledLocalPluginOwned } from "./local-plugin";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  assertNoActivePackagedTransition, createPackagedInstallBlueprint, convergeMacBundleRegistrations, FilesystemOwnershipObserver, installPackagedMenuBarRegistration,
  macApplicationUpdatePath, mutateOwnershipManifest, packagedInstallSpecFromPayload, packagedPayloadFingerprint,
  PackagedPlatformServiceController, PackagedServiceShutdownNotStartedError, readMacApplicationUpdate,
  readOwnershipManifest, readPackagedPayloadReceipt, readPackagedProductManifest, recordInstalledApplicationPayload, resolveProductPaths, ServiceRegistrationInstaller,
  hasActiveWebBroker, linkInstalledCli, retireRemovedPackagedResources, webBrokerActivityBlockers, withPackagedTransitionOwner, type MacApplicationUpdate, type TelaServiceId,
} from "@tela/product-lifecycle";
import { ownedServiceShutdown } from "./service-shutdown";
import { settleOwnedUpdateWork } from "./update-work";
import type { PackagedLifecycleOptions } from "./lifecycle";
import { verifyInstalledPackage } from "./runtime";
import { emitDiagnosticEvent } from "@tela/core";

const stopOrder: readonly TelaServiceId[] = ["gateway", "chat"];
const startOrder: readonly TelaServiceId[] = ["chat", "gateway"];

function isNewerBuild(target: string, source: string): boolean {
  const numericBuild = /^\d+(\.\d+){0,2}$/;
  if (!numericBuild.test(target) || !numericBuild.test(source)) return false;
  const targetParts = target.split(".").map(BigInt);
  const sourceParts = source.split(".").map(BigInt);
  for (let index = 0; index < 3; index++) {
    const targetPart = targetParts[index] ?? 0n;
    const sourcePart = sourceParts[index] ?? 0n;
    if (targetPart !== sourcePart) return targetPart > sourcePart;
  }
  return false;
}

function verifyApplicationSignature(path: string) {
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", path], { stdio: "pipe" });
}

function readApplicationBuild(path: string) {
  return execFileSync("/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", "-o", "-",
    join(path, "Contents/Info.plist")], { encoding: "utf8" }).trim();
}

function readMacBootSession(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const value = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().toLowerCase();
    return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value) ? value : undefined;
  } catch { return undefined; }
}

type RecoverySourceInput = {
  payloadRoot: string; options?: PackagedLifecycleOptions;
  verifySignature?: (path: string) => void;
  readBuild?: (path: string) => string;
  readBootSession?: () => string | undefined;
};

function inspectMissingApplicationSource(input: RecoverySourceInput) {
  const options = input.options ?? {};
  const paths = resolveProductPaths(options);
  const owner = readOwnershipManifest(paths.installManifest);
  const update = readMacApplicationUpdate(paths);
  if (!update || update.phase !== "ready" || update.pendingStop) {
    throw Error("no prepared update for the missing Tela application");
  }
  const source = realpathSync(input.payloadRoot);
  const spec = packagedInstallSpecFromPayload(source);
  const blueprint = createPackagedInstallBlueprint({ spec, ...options });
  const resource = blueprint.payload.resource;
  const applicationPath = join(realpathSync(dirname(resource.path)), basename(resource.path));
  if (update.applicationPath !== applicationPath) throw Error("the pending update does not match the owned Tela installation");
  if (lstatSync(applicationPath, { throwIfNoEntry: false })) {
    throw Error("the installed app path is occupied");
  }
  if (blueprint.platform !== "darwin" || !resource.metadataRoot
    || !owner || owner.installId !== update.installId || owner.productVersion !== update.sourceVersion
    || JSON.stringify(owner.resources.find(item => item.id === resource.id)) !== JSON.stringify(resource)
    || new FilesystemOwnershipObserver().observe(resource, owner) !== "owned") {
    throw Error("the pending update does not match the owned Tela installation");
  }
  const receipt = readPackagedPayloadReceipt(resource);
  if (!receipt || receipt.installId !== owner.installId || receipt.resourceId !== resource.id
    || receipt.productVersion !== update.sourceVersion || receipt.payloadFingerprint !== update.sourceFingerprint
    || spec.productVersion !== update.sourceVersion || blueprint.payloadFingerprint !== update.sourceFingerprint) {
    throw Error("use the exact previous Tela app for recovery");
  }
  (input.verifySignature ?? verifyApplicationSignature)(source);
  if ((input.readBuild ?? readApplicationBuild)(source) !== update.sourceBuild) {
    throw Error("use the exact previous Tela app for recovery");
  }
  const currentBootSession = (input.readBootSession ?? readMacBootSession)();
  const status: "manual" | "restart-required" | "available" = !update.sourceBootSession || !currentBootSession ? "manual"
    : update.sourceBootSession === currentBootSession ? "restart-required" : "available";
  return { source, update, status };
}

/** Review only. The original app path may appear again before applying recovery. */
export function reviewMissingApplicationSource(input: RecoverySourceInput) {
  const { update, status } = inspectMissingApplicationSource(input);
  return { applicationPath: update.applicationPath, sourceBuild: update.sourceBuild, targetBuild: update.targetBuild, status };
}

export async function restoreMissingApplicationSource(input: RecoverySourceInput) {
  const paths = resolveProductPaths(input.options ?? {});
  readOwnershipManifest(paths.installManifest);
  const pending = readMacApplicationUpdate(paths);
  if (!pending) throw Error("no prepared update for the missing Tela application");
  return withPackagedTransitionOwner({ paths, installId: pending.installId }, async () => {
    const { source, update, status } = inspectMissingApplicationSource(input);
    if (status !== "available") throw Error("restart macOS before restoring Tela");
    const staging = mkdtempSync(join(tmpdir(), "tela-recovery-"));
    const staged = join(staging, basename(update.applicationPath));
    try {
      execFileSync("/usr/bin/ditto", [source, staged], { stdio: "pipe" });
      (input.verifySignature ?? verifyApplicationSignature)(staged);
      if (packagedPayloadFingerprint(staged) !== update.sourceFingerprint) {
        throw Error("the previous app changed during recovery");
      }
      // Darwin's exclusive rename publishes the whole signed bundle or leaves the destination intact.
      const system = dlopen("/usr/lib/libSystem.B.dylib", { renamex_np: { args: ["ptr", "ptr", "u32"], returns: "i32" } });
      try {
        const from = Buffer.from(staged + "\0"), to = Buffer.from(update.applicationPath + "\0");
        const renameExcl = 0x00000004;
        if (system.symbols.renamex_np(ptr(from), ptr(to), renameExcl) !== 0) {
          throw Error("the verified app could not be restored to the installed path");
        }
      } finally { system.close(); }
      return { applicationPath: update.applicationPath };
    } finally { rmSync(staging, { recursive: true, force: true }); }
  });
}

/** A failed finish with an exact, persisted service-restoration journal. */
export class ApplicationUpdateRecoveryError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "application update recovery failed", { cause });
  }
}

/** Sparkle replaces the app. This command only settles existing Tela service ownership. */
export async function runApplicationUpdate(action: "wait" | "prepare" | "finish" | "cancel", input: {
  payloadRoot: string; targetBuild?: string; workAction?: "interrupt-work"; options?: PackagedLifecycleOptions;
  verifySignature?: (path: string) => void;
  readBuild?: (path: string) => string;
  waitForShutdownService?: (service: TelaServiceId, signal?: AbortSignal) => Promise<void>;
  waitSignal?: AbortSignal;
  hasActiveAgent?: () => boolean;
  delegationPollMs?: number;
  readBootSession?: () => string | undefined;
}) {
  const options = input.options ?? {}, paths = resolveProductPaths(options);
  const step = async <T>(phase: string, run: () => T | Promise<T>, service?: TelaServiceId): Promise<T> => {
    const started = performance.now();
    const fields = { action, phase, ...(service ? { service } : {}) };
    emitDiagnosticEvent("chatgpt_tela_update", "application_update_phase_started", fields);
    let completed = false;
    try {
      const result = await run();
      completed = true;
      return result;
    } finally {
      emitDiagnosticEvent("chatgpt_tela_update", completed ? "application_update_phase_finished" : "application_update_phase_failed",
        { ...fields, outcome: completed ? "completed" : "failed", duration_ms: Math.round(performance.now() - started) });
    }
  };
  const owner = readOwnershipManifest(paths.installManifest);
  const root = realpathSync(input.payloadRoot), spec = packagedInstallSpecFromPayload(root);
  const blueprint = createPackagedInstallBlueprint({ spec, ...options });
  if (blueprint.platform !== "darwin" || !blueprint.payload.resource.metadataRoot
    || realpathSync(blueprint.payload.resource.path) !== root) throw Error("application update requires the installed complete macOS app");
  if (!owner || new FilesystemOwnershipObserver().observe(blueprint.payload.resource, owner) !== "owned"
    || JSON.stringify(owner.resources.find(item => item.id === "product-binaries")) !== JSON.stringify(blueprint.payload.resource)) {
    throw Error("application update ownership does not match this installed app");
  }
  const shutdown = ownedServiceShutdown(owner.installId, paths);
  const prepare = options.prepareShutdownService ?? (options.shutdownService ? undefined : shutdown.prepare);
  const controller = new PackagedPlatformServiceController({ blueprint,
    shutdownService: options.shutdownService ?? shutdown,
    prepareShutdownService: prepare ? service => step("service_prepare", () => prepare(service), service) : undefined,
    waitUntilReady: options.waitUntilReady ?? (options.shutdownService ? undefined : shutdown.ready),
    ...(options.runner ? { runner: options.runner } : {}), ...(options.userId === undefined ? {} : { userId: options.userId }),
  });
  const activeServices = (order: readonly TelaServiceId[]) => order.filter(service => blueprint.services.some(entry => entry.service === service));
  // Observation precedes the mutation lock and creates no transition journal.
  if (action === "wait") {
    for (const service of activeServices(["chat", "gateway"])) {
      input.waitSignal?.throwIfAborted();
      if (await step("service_inspect", () => controller.inspect(service), service) !== "running") continue;
      await step("work_completion", () => (input.waitForShutdownService ?? shutdown.wait)(service, input.waitSignal), service);
    }
    // The processes that run delegations belong to the app being replaced.
    const delegating = () => hasActiveWebBroker(paths, owner.installId) || input.hasActiveAgent?.() === true;
    if (delegating()) await step("delegation_completion", async () => {
      do await setTimeout(input.delegationPollMs ?? 10_000, undefined, input.waitSignal ? { signal: input.waitSignal } : {});
      while (delegating());
    });
    return { ready: true };
  }
  const verifySignature = input.verifySignature ?? verifyApplicationSignature;
  const readBuild = input.readBuild ?? readApplicationBuild;
  const path = macApplicationUpdatePath(paths);
  const temporary = path + ".pending";
  const save = (state: MacApplicationUpdate) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(temporary, JSON.stringify(state) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
    return state;
  };
  return step("transition", () => withPackagedTransitionOwner({ paths, installId: owner.installId }, async () => {
    if (action === "prepare" || action === "finish") {
      const blockers = webBrokerActivityBlockers(paths, owner.installId);
      if (blockers.length) throw Error("Application update postponed: " + blockers.join("; ") + ". Finish active Web delegations first.");
    }
    const previous = readMacApplicationUpdate(paths);
    if (previous && previous.installId !== owner.installId) throw Error("application update belongs to another installation");
    if (action === "cancel" && !previous) return { ready: true, productVersion: spec.productVersion };
    await step("signature", () => verifySignature(root));
    const build = readBuild(root);
    // A prepared replacement has the old receipt until finish records its new bytes.
    // Otherwise reuse the fingerprint already proven by ordinary installed verification.
    const fingerprint = await step("payload_verification", () => previous ? packagedPayloadFingerprint(root)
      : verifyInstalledPackage({ payloadRoot: root, pathOptions: options, menuBar: action === "finish" }).receipt.payloadFingerprint);
    const installer = new ServiceRegistrationInstaller({ platform: "darwin", ...(options.runner ? { runner: options.runner } : {}) });
    const finish = async (state: MacApplicationUpdate) => {
      const restoredSource = fingerprint === state.sourceFingerprint && build === state.sourceBuild;
      // A failed restoration must not pin the install to a broken payload.
      // Only the exact signed source or a strictly newer signed build may
      // replace the resume fingerprint; a same-build mutation is not recovery.
      const newerRecovery = state.phase === "resuming" && isNewerBuild(build, state.targetBuild);
      if (state.installId !== owner.installId || state.applicationPath !== root
        || (!restoredSource && build !== state.targetBuild && !newerRecovery)
        || (state.pendingStop && !restoredSource)) throw Error("installed app does not match the prepared update or its source");
      if (state.phase === "resuming" && !restoredSource && !newerRecovery
        && (state.resumeVersion !== spec.productVersion || state.resumeFingerprint !== fingerprint)) {
        throw Error("application changed during service restoration");
      }
      if (state.pendingStop) {
        const pending = state.pendingStop;
        // An interrupted worker cannot reuse its old in-memory stop deadline.
        // Only the exact launchd registration being stopped can settle its
        // persisted intent; an unavailable or still-running job remains pending.
        let stopped = false;
        try { stopped = await step("pending_stop_observation", () => controller.inspect(pending), pending) === "stopped"; }
        catch { /* Restore acknowledged peers, but preserve the uncertain intent. */ }
        if (stopped) state = save({ ...state, pendingStop: undefined,
          stoppedServices: [...state.stoppedServices, pending] });
      }
      const current = readOwnershipManifest(paths.installManifest);
      if (!current || current.installId !== state.installId
        || ![state.sourceVersion, state.resumeVersion].includes(current.productVersion)) throw Error("application update ledger changed");
      state = save({ ...state, phase: "resuming", ...(newerRecovery ? { targetBuild: build } : {}),
        resumeVersion: spec.productVersion, resumeFingerprint: fingerprint,
        ...(newerRecovery || restoredSource ? { resumedServices: [] } : {}) });
      await step("payload_record", () => recordInstalledApplicationPayload(blueprint.payload.resource, current, spec.productVersion, fingerprint));
      let manifest = await step("ownership_record", () => mutateOwnershipManifest({ path: paths.installManifest, installId: current.installId,
        productVersion: spec.productVersion, mutate(value) { return { ...value, productVersion: spec.productVersion, updatedAt: new Date().toISOString() }; } }));
      const launcherExecutablePath = join(blueprint.payload.resource.path, readPackagedProductManifest(root).launcher!.executable);
      const localPlugin = await step("local_plugin_refresh", () => refreshInstalledLocalPluginOwned({ ...options, launcherExecutablePath }));
      const cliLink = linkInstalledCli(launcherExecutablePath, options);
      // Unknown stop settlement never authorizes replacing a service owner. Restore only acknowledged peers.
      if (fingerprint !== state.sourceFingerprint) manifest = await step("registration_convergence", () => convergeMacBundleRegistrations({ blueprint, manifest, ...(options.runner ? { runner: options.runner } : {}) }));
      if (fingerprint !== state.sourceFingerprint) manifest = await step("registration_retirement", () => retireRemovedPackagedResources({
        blueprint, manifest, ...(options.runner ? { runner: options.runner } : {}), ...(options.userId === undefined ? {} : { userId: options.userId }),
      }));
      const activeStartOrder = activeServices(startOrder);
      const admitted = state.pendingStop
        ? state.stoppedServices.filter(service => blueprint.services.some(entry => entry.service === service))
        : activeStartOrder;
      for (const service of admitted) {
        const entry = blueprint.services.find(entry => entry.service === service)!;
        await step("registration_install", () => installer.install({ manifestPath: paths.installManifest, manifest, resource: entry.resource, definition: entry.definition }), service);
      }
      for (const service of activeStartOrder) {
        if (!state.runningServices.includes(service)
          || state.pendingStop && !state.stoppedServices.includes(service)) continue;
        // A prior resume receipt is not proof the service is still ready after
        // this worker or a later profile-restore attempt was interrupted.
        await step("service_resume", () => controller.resume(service), service);
        if (!state.resumedServices.includes(service)) {
          state = save({ ...state, resumedServices: [...state.resumedServices, service] });
        }
      }
      if (state.pendingStop) throw Error(`application update is postponed: ${state.pendingStop} shutdown has not been settled; acknowledged peers were restored`);
      if (fingerprint !== state.sourceFingerprint || blueprint.menuBar?.resource.identity?.macBundleProgram) {
        await step("menu_registration", () => installPackagedMenuBarRegistration({ blueprint, manifest,
          ...(options.runner ? { runner: options.runner } : {}), ...(options.userId === undefined ? {} : { userId: options.userId }) }));
      }
      rmSync(path);
      return { ready: true, restored: true, productVersion: spec.productVersion, buildVersion: build, localPlugin, cliLink,
        ...(fingerprint === state.sourceFingerprint ? { sourceRestoredFor: state.targetBuild } : {}) };
    };
    if (action === "cancel" && previous) {
      if (fingerprint !== previous.sourceFingerprint) throw Error("a replaced application cannot be cancelled back to source");
      return finish(previous);
    }
    if (action === "finish") {
      if (previous?.phase === "ready" && fingerprint === previous.sourceFingerprint) {
        const currentBootSession = (input.readBootSession ?? readMacBootSession)();
        // Sparkle's submitted installer is a non-persistent launchd job.
        if (previous.sourceBootSession && currentBootSession && previous.sourceBootSession !== currentBootSession) {
          return finish(previous);
        }
        return { ready: false, prepared: true, targetBuild: previous.targetBuild };
      }
      if (previous) return finish(previous);
      return { ready: true, productVersion: spec.productVersion, buildVersion: build };
    }
    if (previous?.phase === "ready" && previous.targetBuild === input.targetBuild && previous.sourceFingerprint === fingerprint) {
      return { prepared: true, targetBuild: previous.targetBuild };
    }
    assertNoActivePackagedTransition(paths, "application update");
    if (!input.targetBuild || !isNewerBuild(input.targetBuild, build)) throw Error("a newer numeric build is required for the update");
    const running: TelaServiceId[] = [];
    const activeStopOrder = activeServices(stopOrder);
    for (const service of activeStopOrder) if (await step("service_inspect", () => controller.inspect(service), service) === "running") running.push(service);
    const workAction = input.workAction;
    if (workAction) await step("work_interruption",
      () => settleOwnedUpdateWork(owner.installId, paths, running));
    await step("services_prepare", () => controller.prepare(activeStopOrder));
    const sourceBootSession = (input.readBootSession ?? readMacBootSession)();
    let state = save({ version: 1, installId: owner.installId, sourceVersion: owner.productVersion, sourceBuild: build,
      ...(sourceBootSession ? { sourceBootSession } : {}), targetBuild: input.targetBuild, applicationPath: root, sourceFingerprint: fingerprint, phase: "quiescing",
      runningServices: running, stoppedServices: [], resumedServices: [] });
    try {
      for (const service of running) {
        state = save({ ...state, pendingStop: service });
        try { await step("service_stop", () => controller.quiesce(service), service); }
        catch (error) {
          if (error instanceof PackagedServiceShutdownNotStartedError) state = save({ ...state, pendingStop: undefined });
          throw error;
        }
        state = save({ ...state, pendingStop: undefined, stoppedServices: [...state.stoppedServices, service] });
      }
      // Unload registered jobs before Sparkle changes signed executable bytes; no cached launchd code identity survives.
      for (const entry of blueprint.services) await step("registration_unload", () => installer.unloadForPayloadReplacement({ manifestPath: paths.installManifest, manifest: owner, resource: entry.resource, definition: entry.definition }), entry.service);
      if (blueprint.menuBar?.resource.identity?.macBundleProgram) await step("menu_registration_unload", () => installer.unloadForPayloadReplacement({ manifestPath: paths.installManifest, manifest: owner, resource: blueprint.menuBar!.resource, definition: blueprint.menuBar!.definition }));
      state = save({ ...state, phase: "ready" });
      return { prepared: true, targetBuild: state.targetBuild };
    } catch (error) {
      if (state.pendingStop && await step("shutdown_settlement", () => controller.settleQuiescence())) {
        state = save({ ...state, stoppedServices: [...state.stoppedServices, state.pendingStop], pendingStop: undefined });
      }
      try { await finish(state); }
      catch (recovery) { throw new AggregateError([error, recovery], "application update was postponed and needs service settlement"); }
      throw error;
    }
  })).catch(error => {
    if (action === "finish") {
      let pending: MacApplicationUpdate | undefined;
      try { pending = readMacApplicationUpdate(paths); } catch { /* Preserve the original failure. */ }
      if (pending?.phase === "resuming" && pending.installId === owner.installId && pending.applicationPath === root) {
        throw new ApplicationUpdateRecoveryError(error);
      }
    }
    throw error;
  });
}
