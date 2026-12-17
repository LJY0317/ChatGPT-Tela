import { PRODUCT_IDENTIFIERS } from "@tela/core";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { FilesystemOwnershipObserver, OWNERSHIP_MARKERS, packagedUninstallJournalPath, readPackagedTransitionValue,
  readOwnershipManifest, readOwnershipMarker, type OwnedResource, type ProductPaths } from "@tela/product-lifecycle";

const COORDINATOR = "transition-coordinator";
export interface UninstallCheckpoint {
  readonly version: 1;
  readonly operationId: string;
  readonly installId: string;
  readonly ownerPid: number;
  readonly phase: "removing" | "finalizing";
}
export function readUninstallCheckpoint(paths: ProductPaths): UninstallCheckpoint | undefined {
  const path = packagedUninstallJournalPath(paths);
  if (!existsSync(path)) return;
  const value = readPackagedTransitionValue(path) as Partial<UninstallCheckpoint> | null;
  if (value?.version !== 1 || typeof value.operationId !== "string" || !/^[a-f0-9-]{36}$/.test(value.operationId)
    || typeof value.installId !== "string" || !value.installId || value.installId.length > 512
    || !Number.isSafeInteger(value.ownerPid) || value.ownerPid! <= 0
    || !(value.phase === "removing" || value.phase === "finalizing")) throw new Error("uninstall checkpoint is invalid");
  return value as UninstallCheckpoint;
}
export function writeUninstallCheckpoint(paths: ProductPaths, value: UninstallCheckpoint): void {
  const path = packagedUninstallJournalPath(paths), temporary = `${path}.tmp-${value.operationId}`;
  try {
    writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}
export function startUninstallCheckpoint(paths: ProductPaths, installId: string): UninstallCheckpoint {
  if (readUninstallCheckpoint(paths)) throw new Error("another uninstall checkpoint already exists");
  const value = { version: 1 as const, operationId: randomUUID(), installId, ownerPid: process.pid, phase: "removing" as const };
  writeUninstallCheckpoint(paths, value); return value;
}
export function clearUninstallCheckpoint(paths: ProductPaths, expected: UninstallCheckpoint): void {
  const current = readUninstallCheckpoint(paths);
  if (!current || current.operationId !== expected.operationId || current.installId !== expected.installId
    || current.phase !== expected.phase || current.ownerPid !== process.pid) throw new Error("uninstall checkpoint owner changed");
  rmSync(packagedUninstallJournalPath(paths));
}
function ownerCouldBeAlive(pid: number): boolean {
  // Signal zero is an existence/permission probe; no signal is delivered.
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw new Error("uninstall coordinator liveness is unknown; preserve checkpoint");
  }
}
export function coordinatorResource(paths: ProductPaths): Extract<OwnedResource, { kind: "directory" }> {
  return { kind: "directory", id: COORDINATOR, owner: "product", path: join(paths.stateRoot, "install", "coordinator"), dataClass: "state" };
}

// macOS may create these outside the product's normal storage directories.
const MENU_BUNDLE_ID = PRODUCT_IDENTIFIERS.macMenuBarBundleId;
const CHAT_GUI_BUNDLE_ID = PRODUCT_IDENTIFIERS.macChatControlCenterBundleId;
function removeMacAppData(library: string): void {
  const root = realpathSync(library);
  for (const [folder, name, directory] of [
    ["Caches", MENU_BUNDLE_ID, true],
    ["Caches", PRODUCT_IDENTIFIERS.macMenuBarExecutable, true],
    ["HTTPStorages", MENU_BUNDLE_ID, true],
    ["HTTPStorages", `${MENU_BUNDLE_ID}.binarycookies`, false],
    ["Preferences", `${MENU_BUNDLE_ID}.plist`, false],
    ["Caches", CHAT_GUI_BUNDLE_ID, true],
    ["HTTPStorages", CHAT_GUI_BUNDLE_ID, true],
    ["HTTPStorages", `${CHAT_GUI_BUNDLE_ID}.binarycookies`, false],
    ["Preferences", `${CHAT_GUI_BUNDLE_ID}.plist`, false],
    ["Preferences", `${PRODUCT_IDENTIFIERS.macMaintenanceBundleId}.plist`, false],
  ] as const) {
    const path = join(root, folder, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) continue;
    if (realpathSync(path) !== path || (directory ? !entry.isDirectory() : !entry.isFile())) {
      throw new Error(`Tela menu data path is unsafe: ${path}`);
    }
    rmSync(path, { recursive: directory });
  }
}

function pruneEmptyDirectories(parent: string, directories: readonly string[]): void {
  if (!existsSync(parent)) return;
  const canonicalParent = realpathSync(parent);
  for (const relative of directories) {
    const path = join(parent, relative);
    if (!existsSync(path) || realpathSync(path) !== join(canonicalParent, relative)) continue;
    try { rmdirSync(path); }
    catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

function pruneEmptyProductDirectories(paths: ProductPaths): void {
  const support = dirname(paths.stateRoot);
  const commonRoot = paths.macAppLibrary || support === dirname(paths.binaryRoot) ? support : undefined;
  if (commonRoot && lstatSync(commonRoot, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  const runtimeParent = commonRoot ?? dirname(paths.runtimeRoot);
  const runtimeRoot = relative(runtimeParent, paths.runtimeRoot);
  const stateRoot = basename(paths.stateRoot);
  pruneEmptyDirectories(runtimeParent, [join(runtimeRoot, "services"), runtimeRoot]);
  pruneEmptyDirectories(support, [
    join(stateRoot, "install", "service-markers"),
    join(stateRoot, "install"),
    join(stateRoot, "services"),
    stateRoot,
  ]);
  if (commonRoot) pruneEmptyDirectories(dirname(commonRoot), [basename(commonRoot)]);
}

/** No service, model, account or profile action remains at this point. */
export async function finalizeUninstall(paths: ProductPaths, expected: UninstallCheckpoint, originalOwner = false): Promise<void> {
  const current = readUninstallCheckpoint(paths);
  if (!current || current.operationId !== expected.operationId || current.installId !== expected.installId
    || current.phase !== "finalizing") throw new Error("uninstall finalization checkpoint changed");
  if (originalOwner ? current.ownerPid !== process.pid : ownerCouldBeAlive(current.ownerPid)) {
    throw new Error("uninstall finalization owner is still active; do not take over");
  }
  const claim = `${packagedUninstallJournalPath(paths)}.finalizing`;
  // Unknown abandoned claims remain protected; no stale-age deletion/takeover.
  try { mkdirSync(claim, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("uninstall finalization is already claimed; preserve it for inspection");
    throw error;
  }
  try {
    const latest = readUninstallCheckpoint(paths);
    if (JSON.stringify(latest) !== JSON.stringify(current)) throw new Error("uninstall finalization changed during claim");
    const claimed = { ...current, ownerPid: process.pid };
    writeUninstallCheckpoint(paths, claimed);
    const manifest = readOwnershipManifest(paths.installManifest), resource = coordinatorResource(paths);
    if (manifest && (manifest.installId !== current.installId || manifest.resources.length !== 1
      || JSON.stringify(manifest.resources[0]) !== JSON.stringify(resource))) throw new Error("uninstall still owns non-coordinator resources");
    if (existsSync(resource.path)) {
      if (!lstatSync(resource.path).isDirectory() || lstatSync(resource.path).isSymbolicLink()) throw new Error("uninstall coordinator directory is unsafe");
      const marker = readOwnershipMarker(resource);
      if (!marker || marker.installId !== current.installId || marker.resourceId !== COORDINATOR
        || (manifest && await new FilesystemOwnershipObserver().observe(resource, manifest) !== "owned")) throw new Error("uninstall coordinator ownership drift");
      if (readdirSync(resource.path).some(name => ![...OWNERSHIP_MARKERS, "writer.sqlite", "writer.sqlite-journal", "writer.sqlite-wal", "writer.sqlite-shm",
        "chat-stop-intent-v1.json", "chat-stop-intent-v1.json.pending"].includes(name))) {
        throw new Error("uninstall coordinator contains unrecognized files");
      }
      rmSync(resource.path, { recursive: true });
    }
    // The journal remains visible across database close/removal and manifest removal.
    if (paths.macAppLibrary) removeMacAppData(paths.macAppLibrary);
    if (manifest) rmSync(paths.installManifest);
    clearUninstallCheckpoint(paths, claimed);
  } finally { rmdirSync(claim); }
  pruneEmptyProductDirectories(paths);
}
