import { DatabaseSync } from "node:sqlite";
import { closeSync, lstatSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CliRefusalError } from "@tela/core";
import { prepareOwnedDirectory } from "./directory-registration";
import { readOwnershipManifest } from "./ownership";
import type { ProductPaths } from "./layout";
import { assertNoActivePackagedTransition, assertNoPackagedUninstall, macApplicationUpdatePath, packagedUninstallJournalPath, packagedUpgradeJournalPath, readPackagedTransitionValue } from "./packaged-transition";

const APPLICATION_ID = 0x54454c41;
/** Bounded wait for short runtime admissions (typically 5-50ms of local JSON/stat I/O)
 * so concurrent broker/setup starts serialize cleanly without hanging on a real transition. */
export const PACKAGED_ADMISSION_LOCK_TIMEOUT_MS = 2_000;
const ADMISSION_POLL_INTERVAL_MS = 25;

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  if (typeof errcode === "number") return (errcode & 0xff) === 5;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /database is locked/i.test(message);
}

/** One OS-backed writer lock, held across the whole transition, not each JSON write.
 * A process crash releases SQLite's lock. Uninstall may then re-observe its
 * remaining resources under the exact removal operation, never replay a plan.
 * Transitions never retry or take over another installer's lock; short runtime
 * admissions may wait briefly for another admission while immediately refusing
 * any active transition journal.
 */
export async function withPackagedTransitionOwner<T>(input: {
  readonly paths: ProductPaths;
  readonly installId: string;
  readonly uninstallOperationId?: string;
  readonly admission?: {
    readonly requested: string;
    readonly timeoutMs?: number;
  };
}, action: () => Promise<T>): Promise<T> {
  if (input.admission && input.uninstallOperationId !== undefined) {
    throw new Error("admission lock cannot be combined with uninstall resumption");
  }
  const admissionTimeoutMs = input.admission ? input.admission.timeoutMs ?? PACKAGED_ADMISSION_LOCK_TIMEOUT_MS : 0;
  if (!Number.isFinite(admissionTimeoutMs) || admissionTimeoutMs < 0) {
    throw new Error("admission lock timeout must be a non-negative finite number");
  }
  const admit = () => {
    if (input.admission) return assertNoActivePackagedTransition(input.paths, input.admission.requested);
    if (input.uninstallOperationId === undefined) return assertNoPackagedUninstall(input.paths);
    const removal = readPackagedTransitionValue(packagedUninstallJournalPath(input.paths)) as Record<string, unknown> | null;
    if (removal?.version !== 1 || removal.installId !== input.installId
      || removal.operationId !== input.uninstallOperationId || removal.phase !== "removing") {
      throw new Error("uninstall operation changed before removal could resume");
    }
  };
  const manifest = readOwnershipManifest(input.paths.installManifest);
  admit();
  if (!manifest || manifest.installId !== input.installId) throw new Error("transition coordinator install ownership changed");
  const installIdHex = Buffer.from(input.installId, "utf8").toString("hex");
  const directory = join(input.paths.stateRoot, "install", "coordinator");
  const prepared = await prepareOwnedDirectory({ manifestPath: input.paths.installManifest,
    installId: manifest.installId, productVersion: manifest.productVersion,
    resource: { kind: "directory", id: "transition-coordinator", owner: "product", path: directory, dataClass: "state" } });
  if (prepared.state === "external-existing") throw new Error("transition coordinator directory is not owned");
  const path = join(directory, "writer.sqlite");
  // Create the canonical inode exclusively. SQLite recovers interrupted initialization in place.
  try { closeSync(openSync(path, "wx", 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) throw new Error("transition coordinator database is unsafe");
  const database = new DatabaseSync(path);
  let locked = false;
  const lock = async () => {
    const deadline = admissionTimeoutMs > 0 ? performance.now() + admissionTimeoutMs : 0;
    for (;;) {
      try { database.exec("BEGIN IMMEDIATE"); locked = true; return; }
      catch (error) {
        if (!input.admission || !isSqliteBusyError(error)) {
          throw new CliRefusalError("another installer owns this transition; do not retry or replace its lock", { cause: error });
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          throw new CliRefusalError("another installer owns this transition; do not retry or replace its lock", { cause: error });
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(ADMISSION_POLL_INTERVAL_MS, remaining)));
        admit();
      }
    }
  };
  const prove = (expression: string) => {
    // Avoid leaving JS-owned prepared statements open on Bun for Windows.
    database.exec(`DROP TABLE IF EXISTS temp.owner_proof;
      CREATE TEMP TABLE owner_proof(v INTEGER NOT NULL CHECK(v=1));
      INSERT INTO temp.owner_proof VALUES (${expression});
      DROP TABLE temp.owner_proof;`);
  };
  try {
    database.exec("PRAGMA busy_timeout=0");
    await lock();
    const current = lstatSync(path);
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.isSymbolicLink()) throw new Error("transition coordinator database was replaced");
    let uninitialized = false;
    try {
      prove(`(SELECT application_id FROM pragma_application_id) = 0
        AND (SELECT user_version FROM pragma_user_version) = 0
        AND NOT EXISTS (SELECT 1 FROM main.sqlite_master)`);
      uninitialized = true;
    } catch { /* An existing database must pass the owner check below. */ }
    if (uninitialized) {
      database.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=1;
        CREATE TABLE authority (install_id TEXT PRIMARY KEY);
        INSERT INTO authority VALUES (CAST(X'${installIdHex}' AS TEXT));`);
      database.exec("COMMIT"); locked = false;
      // Keep the same database inode and re-acquire before admitting work.
      await lock();
    }
    try {
      prove(`(SELECT application_id FROM pragma_application_id) = ${APPLICATION_ID}
        AND (SELECT user_version FROM pragma_user_version) = 1
        AND (SELECT install_id FROM authority LIMIT 1) = CAST(X'${installIdHex}' AS TEXT)
        AND (SELECT count(*) FROM authority) = 1`);
    } catch {
      throw new Error("transition coordinator database ownership is invalid");
    }
    admit();
    // Only the renamed journal commits recovery state; a dead writer may leave its scratch file.
    if (!input.admission) {
      for (const journal of [macApplicationUpdatePath(input.paths), packagedUpgradeJournalPath(input.paths)]) {
        rmSync(journal + ".pending", { force: true });
      }
    }
    return await action();
  } finally {
    if (locked) database.exec("ROLLBACK");
    database.close();
  }
}
