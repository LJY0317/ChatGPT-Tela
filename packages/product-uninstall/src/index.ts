import { readTelaEnv } from "@tela/core";
import { CliRefusalError, PRODUCT_BRAND } from "@tela/core";
import { coordinatorResource, finalizeUninstall, readUninstallCheckpoint, startUninstallCheckpoint, clearUninstallCheckpoint, writeUninstallCheckpoint } from "./coordination";
import { existsSync, lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  hasPendingFileImports,
  ChatManagedWorktreeManager,
  ChatManagedWorktreeOwnershipObserver,
} from "@tela/chat-service";
import {
  CredentialOwnershipManager,
  createPlatformCredentialStore,
} from "@tela/credential-store";
import {
  applyUninstallPlan,
  OWNERSHIP_MARKERS,
  PACKAGED_PAYLOAD_RECEIPTS,
  observeInstalledPackagedPayload,
  withPackagedTransitionOwner,
  stopPackagedChatControlCenter,
  FilesystemOwnershipObserver,
  packagedRepairJournalPath,
  packagedUpgradeJournalPath,
  planUninstall,
  readOwnershipManifest,
  observeLocalMarketplaceEntry,
  removeLocalMarketplaceEntry,
  readPackagedRepairJournal,
  readPackagedUpgradeJournal,
  resolveProductPaths,
  ServiceRegistrationManager,
  ServiceRegistrationOwnershipObserver,
  SystemServiceRegistrationCommandRunner,
  unlinkInstalledCli,
  unregisterOwnedResource,
  webBrokerActivityBlockers,
  type OwnedResource,
  type OwnershipManifest,
  type ProductPathOptions,
  type ProductPaths,
  type ServiceRegistrationCommandRunner,
  type TelaServiceId,
} from "@tela/product-lifecycle";
import { LocalServiceSupervisor } from "@tela/service-supervisor";
import {
  SystemTailscaleCommandRunner,
  TailscaleFunnelLeaseManager,
  tailscaleFunnelLeaseFromResource,
  TailscaleFunnelOwnershipObserver,
} from "@tela/tailscale-ingress";

export type ProductUninstallMode = "dry-run" | "apply";

export interface ProductUninstallOptions extends ProductPathOptions {
  readonly mode: ProductUninstallMode;
  readonly removeData?: boolean;
  readonly paths?: ProductPaths;
  readonly executingBinaryPath?: string;
  readonly serviceRegistrationRunner?: ServiceRegistrationCommandRunner;
}

function serviceDescriptorPath(paths: ProductPaths, service: TelaServiceId): string {
  return join(paths.serviceRuntime(service), "descriptor.json");
}

function inside(rootValue: string, candidateValue: string): boolean {
  const root = resolve(rootValue);
  const candidate = resolve(candidateValue);
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function hasDirectSymlink(directory: string): boolean {
  for (const name of readdirSync(directory)) {
    if (lstatSync(join(directory, name)).isSymbolicLink()) return true;
  }
  return false;
}

function assertExternalUninstaller(manifest: OwnershipManifest, executingBinaryPath: string | undefined): void {
  if (!executingBinaryPath) return;
  const binary = manifest.resources.find(resource => resource.kind === "directory"
    && resource.id === "product-binaries"
    && resource.dataClass === "binary");
  // A running binary may use a physical path while the manifest uses an OS path alias.
  // Resolve the nearest existing parent too, so a missing leaf cannot bypass this guard.
  const canonical = (path: string) => {
    let parent = resolve(path);
    const suffix: string[] = [];
    while (!existsSync(parent) && dirname(parent) !== parent) {
      suffix.unshift(basename(parent)); parent = dirname(parent);
    }
    return join(realpathSync(parent), ...suffix);
  };
  if (binary?.kind === "directory" && (inside(binary.path, executingBinaryPath)
    || inside(canonical(binary.path), canonical(executingBinaryPath)))) {
    throw new CliRefusalError(`uninstall --apply cannot run from the installed ${PRODUCT_BRAND.name} binary directory; run it from a separately extracted package copy`);
  }
}


async function runProductUninstallOwned(input: ProductUninstallOptions): Promise<Readonly<Record<string, unknown>>> {
  const platform = input.platform ?? process.platform;
  const environment = input.environment ?? process.env;
  const paths = input.paths ?? resolveProductPaths({
    platform,
    ...(input.home ? { home: input.home } : {}),
    environment,
  });
  const removeData = input.removeData === true;
  const manifest = readOwnershipManifest(paths.installManifest);
  if (!manifest) {
    return Object.freeze({
      status: "not-installed-by-manifest",
      installManifest: paths.installManifest,
      destructiveActions: 0,
    });
  }

  if (input.mode === "apply") {
    assertExternalUninstaller(manifest, input.executingBinaryPath);
    const upgradeJournal = readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths));
    if (upgradeJournal) {
      throw new Error(`packaged upgrade ${upgradeJournal.fromVersion} -> ${upgradeJournal.toVersion} is incomplete; resume or repair it before uninstall apply`);
    }
    const repairJournal = readPackagedRepairJournal(packagedRepairJournalPath(paths));
    if (repairJournal) {
      throw new Error(`packaged repair for ${repairJournal.productVersion} is incomplete; resume it before uninstall apply`);
    }
  }
  const filesystemObserver = new FilesystemOwnershipObserver();
  const hasManagedWorktrees = manifest.resources.some(resource => resource.kind === "managed-worktree");
  const hasTailscaleRoutes = manifest.resources.some(resource => resource.kind === "tailscale-route");
  const hasServiceRegistrations = manifest.resources.some(resource => resource.kind === "service-registration");
  const hasCredentials = manifest.resources.some(resource => resource.kind === "credential");
  const managedWorktreeManager = hasManagedWorktrees
    ? new ChatManagedWorktreeManager({
        managedRoot: join(paths.serviceState("chat"), "managed-worktrees"),
        storePath: join(paths.serviceState("chat"), "managed-worktrees-v1.json"),
        ownershipManifestPath: paths.installManifest,
        installId: manifest.installId,
        productVersion: manifest.productVersion,
        createManagedRoot: false,
      })
    : undefined;
  const managedWorktreeObserver = managedWorktreeManager
    ? new ChatManagedWorktreeOwnershipObserver(managedWorktreeManager)
    : undefined;
  const tailscaleManager = hasTailscaleRoutes
    ? new TailscaleFunnelLeaseManager({
        runner: new SystemTailscaleCommandRunner(readTelaEnv(environment, "TAILSCALE_CLI")?.trim() || "tailscale"),
        manifestPath: paths.installManifest,
        installId: manifest.installId,
        productVersion: manifest.productVersion,
      })
    : undefined;
  const tailscaleObserver = tailscaleManager ? new TailscaleFunnelOwnershipObserver(tailscaleManager) : undefined;
  const serviceRegistrationManager = hasServiceRegistrations
    ? new ServiceRegistrationManager({ runner: input.serviceRegistrationRunner ?? new SystemServiceRegistrationCommandRunner(), platform })
    : undefined;
  const serviceRegistrationObserver = serviceRegistrationManager
    ? new ServiceRegistrationOwnershipObserver(serviceRegistrationManager)
    : undefined;
  const credentialStore = hasCredentials
    ? createPlatformCredentialStore({ platform, stateRoot: paths.stateRoot })
    : undefined;
  const credentialOwnership = credentialStore
    ? new CredentialOwnershipManager({
        store: credentialStore,
        manifestPath: paths.installManifest,
        installId: manifest.installId,
        productVersion: manifest.productVersion,
      })
    : undefined;
  const activityBlockers = [
    ...webBrokerActivityBlockers(paths, manifest.installId),
  ];
  const managedWorktreesRoot = join(paths.serviceState("chat"), "managed-worktrees");
  const observeManagedWorktreesSubtree = async (
    directoryPath: string,
    currentManifest: OwnershipManifest,
  ): Promise<"clean" | "dirty" | "unsafe"> => {
    if (!inside(directoryPath, managedWorktreesRoot)) return "clean";
    const rootStat = lstatSync(managedWorktreesRoot, { throwIfNoEntry: false });
    if (!rootStat) return "clean";
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return "unsafe";
    for (const name of readdirSync(managedWorktreesRoot)) {
      const entryPath = join(managedWorktreesRoot, name);
      const entryStat = lstatSync(entryPath);
      if (entryStat.isSymbolicLink()) return "unsafe";
      const resolvedEntry = resolve(entryPath);
      const matching = currentManifest.resources.find(
        candidate => candidate.kind === "managed-worktree" && resolve(candidate.path) === resolvedEntry,
      );
      if (!matching || !managedWorktreeObserver) return "dirty";
      const observation = await managedWorktreeObserver.observe(matching, currentManifest);
      if (observation !== "owned" && observation !== "missing") return "dirty";
    }
    return "clean";
  };
  const observer = {
    async observe(resource: OwnedResource, currentManifest: OwnershipManifest) {
      if (resource.kind === "directory" && resource.id !== "transition-coordinator"
        && inside(resource.path, coordinatorResource(paths).path)) return "dirty" as const;
      if (resource.kind === "directory" && resource.id === "product-binaries" && resource.dataClass === "binary") {
        const payload = observeInstalledPackagedPayload(resource, currentManifest);
        // Finder can remove the .app independently of its external, install-owned
        // receipt. Retire that exact metadata root after proving its owner; do
        // not require the already-absent app to supply a payload fingerprint.
        if (payload.state === "missing" && resource.metadataRoot && !existsSync(resource.path)
          && filesystemObserver.observe(resource, currentManifest) === "owned") return "owned" as const;
        return payload.state === "owned" && payload.receipt.productVersion === currentManifest.productVersion
          ? "owned" as const : payload.state === "missing" ? "ownership-drift" as const : payload.state;
      }
      if (resource.kind === "directory" && hasPendingFileImports(join(paths.serviceState("chat"), "imports-v2"))
        && (inside(resource.path, join(paths.serviceState("chat"), "imports-v2")) || inside(resource.path, paths.installManifest))) {
        return "dirty" as const;
      }
      if (resource.kind === "managed-worktree" && managedWorktreeObserver) {
        return managedWorktreeObserver.observe(resource, currentManifest);
      }
      if (resource.kind === "tailscale-route" && tailscaleObserver) {
        return tailscaleObserver.observe(resource, currentManifest);
      }
      if (resource.kind === "service-registration" && serviceRegistrationObserver) {
        return serviceRegistrationObserver.observe(resource, currentManifest);
      }
      if (resource.kind === "credential" && credentialOwnership) {
        return credentialOwnership.observe(resource, currentManifest);
      }
      if (resource.kind === "marketplace-entry") return observeLocalMarketplaceEntry(resource);
      const observed = filesystemObserver.observe(resource, currentManifest);
      if (observed !== "owned" || resource.kind !== "directory"
        || resource.dataClass === "binary" || resource.dataClass === "browser-profile") {
        return observed;
      }
      const worktrees = await observeManagedWorktreesSubtree(resource.path, currentManifest);
      if (worktrees !== "clean") return worktrees;
      if (hasDirectSymlink(resource.path)) return "unsafe" as const;
      return "owned" as const;
    },
  };

  const blockedOwners = new Set<"product" | "gateway" | "chat">();
  const shutdownFailures: Array<{ readonly owner: string; readonly detail: string }> = [];
  const plan = await planUninstall({ manifest: { ...manifest, resources: manifest.resources.filter(row => row.id !== "transition-coordinator") }, observer, removeData });
  const recoveryNotice = hasPendingFileImports(join(paths.serviceState("chat"), "imports-v2"))
    ? { fileImportRecoveryPending: true, recoveryNotice: "Resolve pending file imports with the previous verified package before removing saved data; recovery records are preserved." } : {};
  const services: readonly TelaServiceId[] = ["gateway", "chat"];
  const supervisor = new LocalServiceSupervisor({ installId: manifest.installId });
  const readiness = await Promise.all(services.map(async owner => {
    try {
      const running = await supervisor.current({ service: owner, descriptorPath: serviceDescriptorPath(paths, owner),
        shutdownReadiness: true });
      if (running && (running.status.state !== "ready" || running.status.shutdownReadiness === "blocked")) {
        const detail = "the service has unfinished or unresolved work";
        return { owner, detail };
      }
    } catch (error) {
      return { owner, detail: error instanceof Error ? error.message : String(error) };
    }
  }));
  const serviceBlockers = readiness.filter(failure => failure !== undefined);
  if (input.mode === "dry-run") {
    const shutdownBlockers = serviceBlockers.map(({ owner, detail }) => `Tela ${owner}: ${detail}`);
    return Object.freeze({ dryRun: true, activityBlockers, shutdownBlockers, ...recoveryNotice, ...plan });
  }
  if (activityBlockers.length) return Object.freeze({ applied: false, status: "uninstall-blocked",
    activityBlockers, removedCount: 0, preservedCount: 0, failedCount: 1,
    shutdownFailures: [{ owner: "web", detail: activityBlockers.join("; ") }], destructiveActions: 0 });
  shutdownFailures.push(...serviceBlockers);
  if (shutdownFailures.length === 0) {
    try { stopPackagedChatControlCenter(paths, manifest); }
    catch (error) {
      shutdownFailures.push({ owner: "control-center", detail: error instanceof Error ? error.message : String(error) });
    }
  }
  if (shutdownFailures.length === 0) {
    for (const service of services) {
      try {
        await supervisor.shutdown({ service, descriptorPath: serviceDescriptorPath(paths, service) });
      } catch (error) {
        blockedOwners.add(service);
        shutdownFailures.push({ owner: service, detail: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  if (shutdownFailures.length > 0) {
    return Object.freeze({ applied: false, status: "uninstall-blocked",
      activityBlockers, shutdownFailures, removedCount: 0, preservedCount: 0,
      failedCount: shutdownFailures.length, destructiveActions: 0 });
  }
  const result = await applyUninstallPlan({
    manifest,
    plan,
    blockedOwners,
    operator: {
      observe: observer.observe,
      async remove(resource, currentManifest) {
        if (resource.kind === "managed-worktree") {
          if (!managedWorktreeManager) return { removed: false, detail: "managed worktree lifecycle is unavailable" };
          const record = managedWorktreeManager.recordForResource(resource.id);
          if (!record) return { removed: false, detail: "managed worktree resource is not present in the Chat ownership store" };
          const removed = await managedWorktreeManager.remove(record.id);
          return { removed: removed.removed, detail: removed.detail };
        }
        if (resource.kind === "tailscale-route") {
          if (!tailscaleManager) return { removed: false, detail: "Tailscale lifecycle is unavailable" };
          const released = await tailscaleManager.release(tailscaleFunnelLeaseFromResource(resource));
          return { removed: released.state === "released" || released.state === "already-absent", detail: released.detail };
        }
        if (resource.kind === "directory") {
          if (await observer.observe(resource, currentManifest) !== "owned") {
            return { removed: false, detail: "directory ownership could not be re-proven immediately before removal" };
          }
          const absolute = resolve(resource.path);
          if (dirname(absolute) === absolute) throw new Error("refusing to remove a filesystem root");
          const allowedMetadata: readonly string[] = [...OWNERSHIP_MARKERS, ...PACKAGED_PAYLOAD_RECEIPTS];
          if (resource.metadataRoot && readdirSync(resource.metadataRoot).some(name => !allowedMetadata.includes(name))) {
            return { removed: false, detail: "binary metadata contains files outside this resource" };
          }
          rmSync(absolute, { recursive: true, force: true });
          if (resource.metadataRoot) rmSync(resource.metadataRoot, { recursive: true, force: false });
          return { removed: true, detail: "exact marker-owned directory removed" };
        }
        if (resource.kind === "service-registration") {
          if (!serviceRegistrationManager) return { removed: false, detail: "service-registration lifecycle is unavailable" };
          return serviceRegistrationManager.release(resource, currentManifest);
        }
        if (resource.kind === "credential") {
          if (!credentialOwnership) return { removed: false, detail: "credential lifecycle is unavailable" };
          return credentialOwnership.remove(resource, currentManifest);
        }
        if (resource.kind === "marketplace-entry") return removeLocalMarketplaceEntry(resource);
        return { removed: false, detail: "resource lifecycle is unavailable" };
      },
    },
  });

  for (const step of result.steps) {
    if (step.outcome !== "removed" && step.outcome !== "already-absent") continue;
    const resource = manifest.resources.find(row => row.id === step.resourceId);
    if (resource?.kind === "directory" && resource.dataClass === "binary") unlinkInstalledCli(resource.path, input);
    if (!existsSync(paths.installManifest)) continue;
    await unregisterOwnedResource({
      path: paths.installManifest,
      installId: manifest.installId,
      productVersion: manifest.productVersion,
      resourceId: step.resourceId,
    });
  }
  const remaining = readOwnershipManifest(paths.installManifest);
  const canRemoveManifest = removeData
    && result.failedCount === 0
    && result.preservedCount === 0
    && (remaining?.resources.filter(row => row.id !== "transition-coordinator").length ?? 0) === 0;
  return Object.freeze({
    applied: true,
    ...recoveryNotice,
    removeData,
    activityBlockers,
    shutdownFailures,
    ...result,
    manifestRemoved: false,
    coordinatorCleanupReady: canRemoveManifest,
  });
}

/** One mutation owner from admission through service/resource removal. */
export async function runProductUninstall(input: ProductUninstallOptions): Promise<Readonly<Record<string, unknown>>> {
  const paths = input.paths ?? resolveProductPaths(input);
  const manifest = readOwnershipManifest(paths.installManifest);
  const checkpoint = readUninstallCheckpoint(paths);
  if (checkpoint?.phase === "finalizing") {
    if (input.mode === "dry-run") return Object.freeze({ dryRun: true, status: "uninstall-incomplete", phase: checkpoint.phase, destructiveActions: 0 });
    await finalizeUninstall(paths, checkpoint);
    return Object.freeze({ applied: true, manifestRemoved: true, resumedMetadataCleanup: true });
  }
  if (checkpoint && (!manifest || manifest.installId !== checkpoint.installId)) throw new Error("uninstall checkpoint does not match the installed owner");
  if (input.mode === "dry-run" || !manifest) return runProductUninstallOwned(input);
  assertExternalUninstaller(manifest, input.executingBinaryPath);
  let finalizing: ReturnType<typeof startUninstallCheckpoint> | undefined;
  const result = await withPackagedTransitionOwner({ paths, installId: manifest.installId,
    ...(checkpoint ? { uninstallOperationId: checkpoint.operationId } : {}) }, async () => {
    // Recheck under the same lock used by install, update, repair and cancellation.
    const current = readOwnershipManifest(paths.installManifest);
    if (!current || current.installId !== manifest.installId || current.productVersion !== manifest.productVersion) throw new Error("uninstall ownership changed while awaiting admission");
    if (readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths)) || readPackagedRepairJournal(packagedRepairJournalPath(paths))) {
      throw new Error("packaged transition is incomplete; restore it before uninstall apply");
    }
    const owned = checkpoint ? { ...checkpoint, ownerPid: process.pid } : startUninstallCheckpoint(paths, manifest.installId);
    if (checkpoint) writeUninstallCheckpoint(paths, owned);
    const removed = await runProductUninstallOwned(input);
    if (removed.coordinatorCleanupReady === true) {
      finalizing = { ...owned, phase: "finalizing" };
      writeUninstallCheckpoint(paths, finalizing);
    } else if (!Array.isArray(removed.shutdownFailures) || removed.shutdownFailures.length === 0) {
      clearUninstallCheckpoint(paths, owned);
    }
    return removed;
  });
  if (finalizing) {
    await finalizeUninstall(paths, finalizing, true);
    return Object.freeze({ ...result, manifestRemoved: true, coordinatorCleanupReady: false });
  }
  return result;
}
