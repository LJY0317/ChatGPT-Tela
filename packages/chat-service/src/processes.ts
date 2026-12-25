import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { CURRENT_CHAT_PROCESS_STORE_COMPATIBILITY } from "@tela/product-lifecycle/chat-process-storage";
import { diagnosticContext, diagnosticDurationMs, diagnosticFailureClass, diagnosticFingerprint, emitDiagnosticEvent, withDiagnosticContext } from "@tela/core";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
} from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import type { ChatWorkspaceRegistry } from "./workspaces";
import type { ManagedChatWorktreeConfig } from "./worktrees";
import { resolveWorkspaceDirectory } from "./paths";
import { readBoundedProcessState, replaceProcessState, writeExclusiveProcessState } from "./process-state";
import { consumeProcessOutput, MAX_COMMAND_WAIT_MS, PROCESS_OUTPUT_LIMIT, limitProcessOutput, validateOutputBudget, type ProcessOutputState } from "./process-output";
import { ProcessExecutionJournal } from "./process-execution-journal";
import { ProcessRetirement, type RetirementArtifactProof } from "./process-retirement";
import { ProcessCompletionArchive } from "./process-completion-archive";
import { callProcessOwner, OWNER_WAIT_LIMIT_MS, type ProcessOwnerRequest } from "./process-owner";
import { commandInvocation } from "./command-environment";
import { assertTerminalSupported, commandIdentity, commandInput, commandInputAvailable, spawnCommand, terminalDimensions, terminalRequested, type CommandChild, type TerminalDimensions } from "./command-terminal";

const OWNER_READY_LIMIT_MS = 12_000;
const DEFAULT_YIELD_MS = 10_000;
const MAX_OUTPUT_BYTES = PROCESS_OUTPUT_LIMIT;
// Hot reservations primarily protect unfinished/uncertain executions.
// Authenticated completed receipts are independently bounded in SQLite;
// archive failure preserves the original hot reservation and may still
// exhaust this cap. 1,024 is an engineering guard, not an industry standard.
// The 1 MiB hot JSON budget remains independently enforced.
const MAX_OPERATIONS = 1024;
const MAX_COMPLETED_ARCHIVE = 50_000;
const MAX_STORE_BYTES = 1024 * 1024;
const TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;

function readMacBootTime(): number | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const value = execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8" });
    // Use the start of the reported second as a conservative cutoff.
    const seconds = Number(/^\{\s*sec\s*=\s*(\d+),/.exec(value)?.[1]);
    if (Number.isSafeInteger(seconds) && seconds > 0 && seconds * 1000 <= Date.now()) return seconds * 1000;
  } catch { /* Without a boot observation, keep the existing shutdown rule. */ }
}

function noOwnerRecords(root: string, operationId: string): boolean {
  try {
    const directory = lstatSync(root, { throwIfNoEntry: false });
    if (directory && !directory.isDirectory()) return false;
    return ["claim", "live", "completed"].every(phase =>
      lstatSync(`${root}/${operationId}.${phase}.json`, { throwIfNoEntry: false }) === undefined);
  } catch {
    return false;
  }
}

/** Capacity-only, read-only outlook. Never promises successful archival, disk
 * persistence or a new execution: those require the real admission path.
 */
export function processAdmissionOutlook(capacity: {
  readonly registryCount: number;
  readonly registryLimit: number;
  readonly terminalRecentCount: number;
  readonly terminalExpiredCount: number;
  readonly archivedTerminalCount: number;
  readonly archiveLimit: number;
}): "slot_available" | "on_demand_reclaim_candidate" | "archive_capacity_uncertain" | "no_terminal_candidate" {
  if (capacity.registryCount < capacity.registryLimit) return "slot_available";
  // Expired terminal-marked reservations can be retired without using the
  // completion archive. The actual owner proof/store operations may still fail.
  if (capacity.terminalExpiredCount > 0) return "on_demand_reclaim_candidate";
  // Recent terminal reservations are safely moved to the archive on demand.
  if (capacity.terminalRecentCount > 0 && capacity.archivedTerminalCount < capacity.archiveLimit) {
    return "on_demand_reclaim_candidate";
  }
  // A full archive may have expired receipts eligible for retirement, but this
  // snapshot deliberately does not perform retirement or attest its success.
  if (capacity.terminalRecentCount > 0) return "archive_capacity_uncertain";
  return "no_terminal_candidate";
}

/** Never log the attempted command, executable, cwd, stderr or raw error. */
export function safeProcessSpawnFailure(error: unknown): {
  readonly error_class: "bad_file_descriptor" | "resource_exhausted"
    | "permission_denied" | "missing_executable" | "unknown";
  readonly runtime_class: "bun" | "node" | "other";
  readonly platform_class: "darwin" | "linux" | "win32" | "other";
} {
  const code = error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code : undefined;
  const error_class = code === "EBADF" ? "bad_file_descriptor"
    : code === "EAGAIN" || code === "EMFILE" || code === "ENFILE" || code === "ENOMEM"
      ? "resource_exhausted"
    : code === "EACCES" || code === "EPERM" ? "permission_denied"
    : code === "ENOENT" ? "missing_executable" : "unknown";
  return {
    error_class,
    runtime_class: typeof process.versions.bun === "string" ? "bun"
      : typeof process.versions.node === "string" ? "node" : "other",
    platform_class: process.platform === "darwin" || process.platform === "linux"
      || process.platform === "win32" ? process.platform : "other",
  };
}

export type ProcessOperationState =
  | "starting"
  | "running"
  | "exited"
  | "signaled"
  | "spawn_failed"
  | "unknown";

interface DurableOperation {
  readonly operationId: string;
  readonly serverInstanceId: string;
  readonly workspaceId: string;
  readonly requestFingerprint?: string;
  readonly executionMode?: "owned-worker-v1" | undefined;
  readonly resultFingerprint?: string;
  readonly resultTruncated?: boolean;
  readonly ownerAbsentSince?: string;
  /** The reservation was still awaiting owner claim when first recovered. */
  readonly recoveredFromStarting?: true;
  readonly sessionId: number;
  readonly pid?: number;
  readonly state: ProcessOperationState;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly endedAt?: string;
  readonly exitCode?: number;
  readonly signal?: string;
}

interface OperationStore {
  readonly version: typeof CURRENT_CHAT_PROCESS_STORE_COMPATIBILITY.writeVersion;
  readonly requestKey?: string;
  readonly operations: readonly DurableOperation[];
  readonly nextSessionId: number;
}

/** Internal candidate admission. Caller must supply a package-verified Chat executable. */
export interface OwnedProcessWorkerConfig {
  readonly executable: string;
  readonly workspaceStorePath: string;
  readonly approvedRootsPath: string;
  readonly managedWorktrees?: ManagedChatWorktreeConfig;
  /** PATH of the user's own terminal; a background service inherits only system folders. */
  readonly commandPath?: () => Promise<string | undefined>;
}

interface LiveSession {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly sessionId: number;
  readonly child: CommandChild;
  chunks: Buffer[];
  outputBytes: number;
  baseOffset: number;
  readOffset: number;
  truncated: boolean;
  closed: boolean;
}

/** Lightweight same-instance output cursor retained after process close.
 * Command/output bytes are not held in memory once signed result storage
 * has been committed; restart intentionally recovers the full verified tail.
 */
interface CompletedSessionCursor {
  readonly operationId: string;
  readonly workspaceId: string;
  readonly baseOffset: number;
  readOffset: number;
}

export interface ChatProcessSnapshot {
  readonly operationId: string;
  readonly serverInstanceId: string;
  readonly workspaceId: string;
  readonly sessionId: number;
  readonly pid?: number;
  readonly state: ProcessOperationState;
  readonly ioAvailable: boolean;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly endedAt?: string;
  readonly exitCode?: number;
  readonly signal?: string;
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly outputRecovered: boolean;
}

export interface ChatProcessStatus {
  readonly operationId: string;
  readonly serverInstanceId: string;
  readonly workspaceId: string;
  readonly sessionId: number;
  readonly pid?: number;
  readonly state: ProcessOperationState;
  readonly liveness: "alive" | "not_running" | "unknown";
  readonly ioAvailable: boolean;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly endedAt?: string;
  readonly exitCode?: number;
  readonly signal?: string;
  /** Opaque retained result receipt, not a claim that output is still available. */
  readonly resultReceipt?: { readonly fingerprint: string; readonly truncated: boolean };
  /** Populated only when includeOutput=true is requested on process_status. */
  readonly outputStatus?: "retained" | "not_final" | "unavailable";
  readonly output?: string;
  readonly outputTruncated?: boolean;
  readonly outputRecovered?: boolean;
}

export interface InspectProcessOptions {
  readonly includeOutput?: boolean;
  readonly maxOutputTokens?: number;
  readonly waitMs?: number;
}

function parseStore(value: unknown): OperationStore {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Tela Chat process store must be an object");
  const root = value as Record<string, unknown>;
  if (![1, 2].includes(root.version as number) || !Array.isArray(root.operations)) throw new Error("Tela Chat process store version is invalid");
  // Version 2 makes the monotonic counter authoritative. A version-1 writer must
  // refuse rather than discard it after terminal retirement and reuse an id.
  if (root.version === 2 && (root.nextSessionId === undefined || root.requestKey === undefined)) {
    throw new Error("Tela Chat process store durable identity is missing");
  }
  if (root.operations.length > MAX_OPERATIONS) throw new Error("process operation store exceeds capacity");
  if (root.requestKey !== undefined && (typeof root.requestKey !== "string" || !/^[a-f0-9]{64}$/.test(root.requestKey))) {
    throw new Error("process request identity key is invalid");
  }
  const operationIds = new Set<string>();
  const sessionIds = new Set<number>();
  const operations = root.operations.map((entry, index): DurableOperation => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`operation[${index}] is invalid`);
    const row = entry as Record<string, unknown>;
    const text = (field: string): string => {
      const value = row[field];
      if (typeof value !== "string" || !value.trim() || /[\u0000\r\n]/.test(value)) throw new Error(`operation[${index}].${field} is invalid`);
      return value;
    };
    if (row.executionMode !== undefined && row.executionMode !== "owned-worker-v1") throw new Error("invalid process execution mode");
    const state = row.state;
    if (!(["starting", "running", "exited", "signaled", "spawn_failed", "unknown"] as const).includes(state as never)) {
      throw new Error(`operation[${index}].state is invalid`);
    }
    if (!Number.isSafeInteger(row.sessionId) || (row.sessionId as number) < 1 || row.sessionId === Number.MAX_SAFE_INTEGER) throw new Error("operation session id is invalid");
    const operationId = uuid(text("operationId"));
    if (operationIds.has(operationId.toLowerCase()) || sessionIds.has(row.sessionId as number)) {
      throw new Error("process operation store contains duplicate execution identities");
    }
    operationIds.add(operationId.toLowerCase());
    sessionIds.add(row.sessionId as number);
    if (row.pid !== undefined && (!Number.isSafeInteger(row.pid) || (row.pid as number) < 1)) throw new Error("operation pid is invalid");
    if (row.exitCode !== undefined && !Number.isSafeInteger(row.exitCode)) throw new Error("operation exit code is invalid");
    if (row.requestFingerprint !== undefined && (root.requestKey === undefined || typeof row.requestFingerprint !== "string"
      || !/^[a-f0-9]{64}$/.test(row.requestFingerprint))) throw new Error("operation request identity is invalid");
    if (row.resultFingerprint !== undefined && (typeof row.resultFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(row.resultFingerprint)
      || root.requestKey === undefined || typeof row.resultTruncated !== "boolean"
      || !["exited", "signaled"].includes(state as string))) throw new Error("operation result identity is invalid");
    const ownerAbsentSince = row.ownerAbsentSince === undefined ? undefined : text("ownerAbsentSince");
    if (ownerAbsentSince !== undefined && (state !== "unknown" || !Number.isFinite(Date.parse(ownerAbsentSince)))) {
      throw new Error("invalid process owner absence date");
    }
    if (row.recoveredFromStarting !== undefined && row.recoveredFromStarting !== true) {
      throw new Error("invalid process starting recovery provenance");
    }
    return Object.freeze({
      operationId,
      serverInstanceId: text("serverInstanceId"),
      workspaceId: text("workspaceId"),
      ...(row.requestFingerprint === undefined ? {} : { requestFingerprint: row.requestFingerprint as string }),
      ...(row.executionMode === undefined ? {} : { executionMode: "owned-worker-v1" as const }),
      ...(row.resultFingerprint === undefined ? {} : { resultFingerprint: row.resultFingerprint as string, resultTruncated: row.resultTruncated as boolean }),
      ...(ownerAbsentSince === undefined ? {} : { ownerAbsentSince }),
      ...(row.recoveredFromStarting === true ? { recoveredFromStarting: true as const } : {}),
      sessionId: row.sessionId as number,
      ...(row.pid === undefined ? {} : { pid: row.pid as number }),
      state: state as ProcessOperationState,
      startedAt: text("startedAt"),
      updatedAt: text("updatedAt"),
      ...(row.endedAt === undefined ? {} : { endedAt: text("endedAt") }),
      ...(row.exitCode === undefined ? {} : { exitCode: row.exitCode as number }),
      ...(row.signal === undefined ? {} : { signal: text("signal") }),
    });
  });
  const minimumNext = Math.max(1, ...operations.map(operation => operation.sessionId + 1));
  if (root.nextSessionId !== undefined && (!Number.isSafeInteger(root.nextSessionId)
    || (root.nextSessionId as number) < minimumNext || (root.nextSessionId as number) >= Number.MAX_SAFE_INTEGER)) throw new Error("process session high-water mark is invalid");
  return Object.freeze({ version: CURRENT_CHAT_PROCESS_STORE_COMPATIBILITY.writeVersion, nextSessionId: (root.nextSessionId as number | undefined) ?? minimumNext,
    ...(root.requestKey === undefined ? {} : { requestKey: root.requestKey as string }),
    operations: Object.freeze(operations) });
}

function yieldMs(value: number | undefined): number {
  const parsed = value ?? DEFAULT_YIELD_MS;
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_COMMAND_WAIT_MS) {
    throw new Error(`yieldTime must be an integer from 0 to ${MAX_COMMAND_WAIT_MS}`);
  }
  return parsed;
}

function uuid(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error("operation id must be a UUID");
  }
  return value;
}

function waitForProcessClose(session: LiveSession, signal?: AbortSignal): Promise<void> {
  if (session.closed) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new DOMException("operation aborted", "AbortError"));
  return new Promise((resolvePromise, rejectPromise) => {
    const cleanup = () => {
      session.child.removeListener("close", closed);
      signal?.removeEventListener("abort", aborted);
    };
    const closed = () => { cleanup(); resolvePromise(); };
    const aborted = () => { cleanup(); rejectPromise(new DOMException("operation aborted", "AbortError")); };
    session.child.once("close", closed);
    signal?.addEventListener("abort", aborted, { once: true });
    if (session.closed) closed();
    else if (signal?.aborted) aborted();
  });
}


export class ChatProcessManager {
  readonly #workspaces: ChatWorkspaceRegistry;
  readonly #storePath: string;
  readonly #serverInstanceId = randomUUID();
  readonly #requestKey: string;
  readonly #ownerWorker: OwnedProcessWorkerConfig | undefined;
  readonly #archive: ProcessCompletionArchive<DurableOperation>;
  readonly #operations = new Map<string, DurableOperation>();
  readonly #sessions = new Map<number, LiveSession>();
  readonly #completedSessions = new Map<number, CompletedSessionCursor>();
  readonly #noLiveOwner = new Set<string>();
  #nextSessionId = 1;
  #closed = false;

  constructor(input: { readonly workspaces: ChatWorkspaceRegistry; readonly storePath: string;
    readonly ownerWorker?: OwnedProcessWorkerConfig; readonly readBootTime?: () => number | undefined }) {
    this.#workspaces = input.workspaces;
    this.#storePath = resolve(input.storePath);
    this.#ownerWorker = input.ownerWorker;
    let recoveryPhase: "read" | "retire" | "write" = "read";
    try {
      if (existsSync(this.#storePath)) {
        const store = parseStore(JSON.parse(readBoundedProcessState(this.#storePath, MAX_STORE_BYTES).toString("utf8")) as unknown);
        this.#requestKey = store.requestKey ?? randomBytes(32).toString("hex");
        this.#nextSessionId = store.nextSessionId!;
        const isUnclaimedCandidate = (row: DurableOperation) => row.state === "starting"
          || (row.state === "unknown" && row.recoveredFromStarting === true);
        const bootTime = store.operations.some(row => isUnclaimedCandidate(row)
          && row.executionMode === "owned-worker-v1")
          ? (input.readBootTime ?? readMacBootTime)() : undefined;
        for (const stored of store.operations) {
          this.#nextSessionId = Math.max(this.#nextSessionId, stored.sessionId + 1);
          const operation = stored.state === "starting" || stored.state === "running"
            ? Object.freeze({ ...stored, state: "unknown" as const,
                ...(stored.state === "starting" ? { recoveredFromStarting: true as const } : {}),
                updatedAt: new Date().toISOString() })
            : stored;
          // Only a persisted pre-claim starting origin can establish non-execution
          // after a boot; an unknown converted from running may have executed.
          // Preserve a previously proven owner absence across service restarts.
          const priorAbsenceProven = stored.state === "unknown"
            && stored.recoveredFromStarting === true && stored.ownerAbsentSince !== undefined;
          if (stored.executionMode === "owned-worker-v1" && isUnclaimedCandidate(stored)
            && stored.pid === undefined && stored.resultFingerprint === undefined
            && (priorAbsenceProven || (bootTime !== undefined
              && Date.parse(stored.startedAt) < bootTime && Date.parse(stored.updatedAt) < bootTime))
            && noOwnerRecords(`${this.#storePath}.executions`, stored.operationId)) {
            this.#noLiveOwner.add(stored.operationId);
            this.#operations.set(stored.operationId, Object.freeze({ ...operation,
              state: "unknown" as const, ownerAbsentSince: stored.ownerAbsentSince ?? new Date().toISOString() }));
          } else {
            this.#operations.set(operation.operationId, operation);
          }
        }
        this.#archive = new ProcessCompletionArchive(`${this.#storePath}.completed.sqlite`, this.#requestKey, MAX_COMPLETED_ARCHIVE);
        recoveryPhase = "retire";
        this.#prune();
        this.#unsettledOperations();
        // Drain hot terminal receipts on startup, even if no command arrives.
        // Any archive failure leaves the original hot evidence intact.
        try { this.#archiveCompleted([...this.#operations.values()]); }
        catch (error) {
          emitDiagnosticEvent("tela_chat", "process_completion_archive_failed", {
            reason_class: diagnosticFailureClass(error),
            registry_count: this.#operations.size, archive_limit: MAX_COMPLETED_ARCHIVE,
          });
        }
        recoveryPhase = "write";
        this.#save();
      } else {
        this.#requestKey = randomBytes(32).toString("hex");
        this.#archive = new ProcessCompletionArchive(`${this.#storePath}.completed.sqlite`, this.#requestKey, MAX_COMPLETED_ARCHIVE);
      }
    } catch (error) {
      emitDiagnosticEvent("tela_chat", "process_recovery_failed", {
        phase: recoveryPhase,
        reason_class: diagnosticFailureClass(error),
        registry_count: this.#operations.size,
        registry_limit: MAX_OPERATIONS,
      });
      throw error;
    }
    this.#workspaces.registerRemovalGuard(ids => {
      for (const operation of this.#operations.values()) {
        if (ids.has(operation.workspaceId) && this.#needsSettlement(operation)) {
          throw new Error("workspace has an active or unresolved process operation");
        }
      }
    });
  }

  #save(): void {
    mkdirSync(dirname(this.#storePath), { recursive: true, mode: 0o700 });
    const store: OperationStore = { version: CURRENT_CHAT_PROCESS_STORE_COMPATIBILITY.writeVersion, requestKey: this.#requestKey,
      nextSessionId: this.#nextSessionId,
      operations: Object.freeze([...this.#operations.values()]) };
    const contents = `${JSON.stringify(store, null, 2)}\n`;
    const bytes = Buffer.byteLength(contents, "utf8");
    if (bytes > MAX_STORE_BYTES) {
      emitDiagnosticEvent("tela_chat", "process_state_storage_failed", {
        reason_class: "storage_capacity", store_bytes: bytes, store_limit_bytes: MAX_STORE_BYTES,
        registry_count: this.#operations.size,
      });
      throw new Error("process operation store exceeds its byte limit");
    }
    try {
      replaceProcessState(this.#storePath, contents);
    } catch (error) {
      emitDiagnosticEvent("tela_chat", "process_state_storage_failed", {
        reason_class: diagnosticFailureClass(error) === "storage_capacity" ? "storage_capacity" : "storage_failure",
        store_bytes: bytes, store_limit_bytes: MAX_STORE_BYTES,
        registry_count: this.#operations.size,
      });
      throw error;
    }
  }

  /** Content-free, read-only admission diagnostics even when exec is full.
   * This is service-wide aggregate occupancy, never operation identities,
   * commands, workspace paths or proof that a PID has stopped.
   */
  #capacitySnapshot() {
    let unknownCount = 0, activeCount = 0;
    let terminalRecentCount = 0, terminalExpiredCount = 0;
    const cutoff = Date.now() - TERMINAL_RETENTION_MS;
    for (const operation of this.#operations.values()) {
      if (operation.state === "unknown") unknownCount++;
      else if (operation.state === "running" || operation.state === "starting") activeCount++;
      else if (Number.isFinite(Date.parse(operation.updatedAt))
        && Date.parse(operation.updatedAt) <= cutoff) terminalExpiredCount++;
      else terminalRecentCount++;
    }
    const capacity = {
      registryCount: this.#operations.size,
      registryLimit: MAX_OPERATIONS,
      availableSlots: Math.max(0, MAX_OPERATIONS - this.#operations.size),
      unknownCount, activeCount, terminalRecentCount, terminalExpiredCount,
      archivedTerminalCount: this.#archive.count(),
      archiveLimit: MAX_COMPLETED_ARCHIVE,
    };
    return Object.freeze({ ...capacity, admissionOutlook: processAdmissionOutlook(capacity) });
  }

  /** Durable handoff: commit authenticated archive first, then remove hot
   * terminal reservations in one synchronized state publication. A crash
   * between the two leaves both copies, with hot remaining authoritative.
   */
  #archiveCompleted(candidates: readonly DurableOperation[]): void {
    const completed = candidates.filter(operation =>
      ["exited", "signaled", "spawn_failed"].includes(operation.state)
      && this.#operations.get(operation.operationId) === operation);
    if (!completed.length) return;
    this.#archive.saveMany(completed);
    for (const operation of completed) this.#operations.delete(operation.operationId);
    try { this.#save(); }
    catch (error) {
      for (const operation of completed) this.#operations.set(operation.operationId, operation);
      throw error;
    }
    // Ordinary completions are not incidents. Keep this structural receipt
    // for a one-off legacy backlog drain, not every short shell command.
    if (completed.length > 1) emitDiagnosticEvent("tela_chat", "process_completion_archived", {
      registry_count: this.#operations.size, archived_count: this.#archive.count(),
      archive_limit: MAX_COMPLETED_ARCHIVE,
    });
  }

  #archiveCompletedSafely(operation: DurableOperation): void {
    try { this.#archiveCompleted([operation]); }
    catch (error) {
      // The command has already completed. Failed completion archival
      // cannot revoke its committed hot receipt or authorize replay.
      emitDiagnosticEvent("tela_chat", "process_completion_archive_failed", {
        reason_class: diagnosticFailureClass(error),
        registry_count: this.#operations.size, archive_limit: MAX_COMPLETED_ARCHIVE,
      });
    }
  }

  #prune(allowArchival = false): void {
    const retirement = new ProcessRetirement({ storePath: this.#storePath, key: this.#requestKey });
    const commit = (value: unknown): void => {
      const retired = parseStore({ version: 1, requestKey: this.#requestKey, operations: [value] }).operations[0]!;
      if (!["exited", "signaled", "spawn_failed"].includes(retired.state)) throw new Error("retirement is not terminal");
      const current = this.#operations.get(retired.operationId);
      const archived = this.#archive.get(retired.operationId);
      const canonical = (row: DurableOperation) => JSON.stringify(Object.entries(row).sort(([left], [right]) => left.localeCompare(right)));
      if (current && canonical(current) !== canonical(retired)) throw new Error("retirement reservation changed");
      if (archived && canonical(archived) !== canonical(retired)) throw new Error("archived retirement reservation changed");
      this.#nextSessionId = Math.max(this.#nextSessionId, retired.sessionId + 1);
      if (current) {
        this.#operations.delete(retired.operationId);
        try {
          this.#save(); // Commit authoritative removal/high-water mark before deleting any output.
        } catch (error) {
          this.#operations.set(retired.operationId, current);
          throw error;
        }
      }
      // A crash between these two commits is resumed by the signed retirement
      // plan. Neither uncertainty nor a partially completed archive move can
      // grant a second execution of the same operation ID.
      if (archived) this.#archive.remove(retired);
      this.#sessions.delete(retired.sessionId);
      this.#completedSessions.delete(retired.sessionId);
    };
    retirement.resume(commit);
    const threshold = Date.now() - TERMINAL_RETENTION_MS;
    // These reservations have no owner files or output to retire. Their
    // removal and the session high-water mark commit in one store write.
    const expiredUnclaimed = [...this.#operations.values()].filter(operation =>
      this.#noLiveOwner.has(operation.operationId) && operation.ownerAbsentSince !== undefined
      && Date.parse(operation.ownerAbsentSince) <= threshold);
    if (expiredUnclaimed.length) {
      for (const operation of expiredUnclaimed) this.#operations.delete(operation.operationId);
      try {
        this.#save();
        for (const operation of expiredUnclaimed) this.#noLiveOwner.delete(operation.operationId);
      } catch (error) {
        for (const operation of expiredUnclaimed) this.#operations.set(operation.operationId, operation);
        emitDiagnosticEvent("tela_chat", "process_retirement_failed", {
          reason_class: diagnosticFailureClass(error), registry_count: this.#operations.size,
        });
      }
    }
    const retire = (operation: DurableOperation): void => {
      const artifacts: RetirementArtifactProof[] = [];
      if (operation.resultFingerprint !== undefined) {
        this.#recoverOutput(operation, digest => artifacts.push({ kind: "result", digest }));
      }
      if (operation.executionMode === "owned-worker-v1") {
        const { journal, claim } = this.#ownedEvidence(operation, digest => artifacts.push({ kind: "claim", digest }));
        const completed = journal.readCompletion(claim, digest => artifacts.push({ kind: "completed", digest }));
        if (completed.state !== operation.state || completed.endedAt !== operation.endedAt
          || completed.exitCode !== operation.exitCode || completed.signal !== operation.signal
          || completed.resultFingerprint !== operation.resultFingerprint || completed.resultTruncated !== operation.resultTruncated) throw new Error("retirement completion does not match reservation");
        if (existsSync(`${this.#storePath}.executions/${operation.operationId}.live.json`)) {
          journal.readLive(claim, digest => artifacts.push({ kind: "live", digest }));
        }
      }
      retirement.prepare(operation, artifacts);
      retirement.resume(commit);
    };
    for (const operation of this.#operations.values()) {
      if (this.#operations.size < MAX_OPERATIONS) break;
      // Unknown execution may still be live. Preserve its reservation until resolved.
      if (!["exited", "signaled", "spawn_failed"].includes(operation.state)) continue;
      const updated = Date.parse(operation.updatedAt);
      if (!Number.isFinite(updated) || updated > threshold) continue;
      retire(operation);
    }
    // Expired archive receipts are retired with the same authenticated plan,
    // before admitting another terminal receipt. This remains demand-driven.
    for (let count = 0; count < 8; count++) {
      const expired = this.#archive.oldestExpired(new Date(threshold).toISOString());
      if (!expired) break;
      retire(expired);
    }
    // Fallback for terminal hot receipts left behind by failed archive
    // publication: never evict active/uncertain work just to admit a command.
    if (allowArchival && this.#operations.size >= MAX_OPERATIONS) {
      const completed = [...this.#operations.values()].find(operation =>
        ["exited", "signaled", "spawn_failed"].includes(operation.state));
      if (completed) {
        this.#archiveCompleted([completed]);
      }
    }
  }

  #update(operationId: string, update: Partial<DurableOperation>): DurableOperation {
    const previous = this.#operations.get(operationId);
    if (!previous) throw new Error("unknown process operation");
    const next = Object.freeze({ ...previous, ...update, operationId: previous.operationId,
      updatedAt: update.updatedAt ?? new Date().toISOString() });
    this.#operations.set(operationId, next);
    try { this.#save(); }
    catch (error) { this.#operations.set(operationId, previous); throw error; }
    return next;
  }

  /** Child events must not crash the service or publish an uncommitted outcome. */
  #recordTransition(operationId: string, update: Partial<DurableOperation>): boolean {
    try {
      const committed = this.#update(operationId, update);
      if (["exited", "signaled", "spawn_failed"].includes(committed.state)) this.#archiveCompletedSafely(committed);
      return true;
    }
    catch {
      const previous = this.#operations.get(operationId);
      if (previous) this.#operations.set(operationId, Object.freeze({ ...previous,
        state: "unknown" as const, updatedAt: new Date().toISOString() }));
      return false;
    }
  }

  #directIoAvailable(operation: DurableOperation, session: LiveSession | undefined): boolean {
    return session !== undefined && ["starting", "running", "unknown"].includes(operation.state)
      && commandInputAvailable(session.child);
  }

  #ownedEvidence(operation: DurableOperation, authenticatedDigest?: (digest: string) => void) {
    const journal = new ProcessExecutionJournal({ root: `${this.#storePath}.executions`, key: this.#requestKey });
    const claim = journal.readClaim(operation.operationId, authenticatedDigest);
    if (claim.workspaceId !== operation.workspaceId || claim.launchingServerId !== operation.serverInstanceId
      || claim.requestFingerprint !== operation.requestFingerprint) throw new Error("execution owner does not match process reservation");
    return { journal, claim };
  }

  #reconcileOwnedCompletion(operation: DurableOperation): DurableOperation {
    // An async owner observation may have started before another request
    // committed and archived its completion. Always use the current durable
    // receipt rather than updating a stale hot-record object.
    const current = this.#operations.get(operation.operationId) ?? this.#archive.get(operation.operationId);
    if (!current || current.workspaceId !== operation.workspaceId) throw new Error("process owner reservation changed");
    if (current.executionMode !== "owned-worker-v1" || this.#noLiveOwner.has(current.operationId)
      || ["exited", "signaled", "spawn_failed"].includes(current.state)) return current;
    // A reservation without a completion stays unresolved. Keep examining
    // the other reservations even when this one never published a claim.
    if (!existsSync(`${this.#storePath}.executions/${current.operationId}.completed.json`)) return current;
    const { journal, claim } = this.#ownedEvidence(current);
    const completion = journal.readCompletion(claim);
    const committed = this.#update(current.operationId, { ...completion, updatedAt: completion.endedAt });
    this.#archiveCompletedSafely(committed);
    return committed;
  }

  async #observeOwned(operation: DurableOperation, request: ProcessOwnerRequest, signal?: AbortSignal): Promise<ChatProcessSnapshot> {
    const completed = this.#reconcileOwnedCompletion(operation);
    if (["exited", "signaled", "spawn_failed"].includes(completed.state)) {
      if (request.action === "stdin" || request.action === "terminal-input") throw new Error("process input is no longer available");
      return this.#snapshot(completed, false);
    }
    const { journal, claim } = this.#ownedEvidence(completed);
    const descriptor = journal.readLive(claim);
    let result: ChatProcessSnapshot;
    try {
      result = await callProcessOwner(descriptor, request, signal) as ChatProcessSnapshot;
    } catch (error) {
      signal?.throwIfAborted();
      // A fast owner can publish its terminal receipt and close its transport
      // after our initial read but before this observation is delivered.
      // Recover only independently verified completion, never replay a write
      // or claim that a lost cancellation/input acknowledgement was delivered.
      if (request.action === "status" || request.action === "wait" || request.action === "await-completion") {
        const settled = this.#reconcileOwnedCompletion(completed);
        if (["exited", "signaled", "spawn_failed"].includes(settled.state)) return this.#snapshot(settled, false);
      }
      throw error;
    }
    if (!result || result.operationId !== operation.operationId || result.workspaceId !== operation.workspaceId
      || result.serverInstanceId !== operation.serverInstanceId || result.sessionId !== operation.sessionId
      || result.startedAt !== operation.startedAt || typeof result.output !== "string"
      || Buffer.byteLength(result.output) > MAX_OUTPUT_BYTES || typeof result.outputTruncated !== "boolean"
      || typeof result.ioAvailable !== "boolean" || typeof result.outputRecovered !== "boolean"
      || !Number.isFinite(Date.parse(result.updatedAt))
      || (result.pid !== undefined && (!Number.isSafeInteger(result.pid) || result.pid < 1))
      || !["starting", "running", "exited", "signaled", "spawn_failed", "unknown"].includes(result.state)) {
      throw new Error("execution owner snapshot does not match process reservation");
    }
    this.#reconcileOwnedCompletion(completed);
    return Object.freeze(result);
  }

  /** Each owner wait consumes the output it returns, so join the pieces into one observation. */
  async #waitOwned(operation: DurableOperation, waitMs: number): Promise<ChatProcessSnapshot> {
    let joined: ChatProcessSnapshot | undefined;
    for (let remaining = waitMs; ; remaining -= OWNER_WAIT_LIMIT_MS) {
      let next: ChatProcessSnapshot;
      try {
        next = await this.#observeOwned(this.#operations.get(operation.operationId) ?? this.#archive.get(operation.operationId) ?? operation,
          { action: "wait", yieldTimeMs: Math.min(remaining, OWNER_WAIT_LIMIT_MS) });
      } catch (error) {
        // Output already taken from the owner must still reach the caller.
        if (joined?.output) return joined;
        throw error;
      }
      // A recovered result already holds the complete retained output.
      joined = !joined || next.outputRecovered ? next : Object.freeze({ ...limitProcessOutput({
        ...next, output: joined.output + next.output, outputTruncated: joined.outputTruncated || next.outputTruncated,
      }, PROCESS_OUTPUT_LIMIT / 4) });
      if (remaining <= OWNER_WAIT_LIMIT_MS || !["starting", "running"].includes(next.state)) return joined;
    }
  }

  async #launchOwner(operation: DurableOperation, command: string, workingDirectory: string | undefined, interactive: boolean,
    tty?: Required<TerminalDimensions>): Promise<void> {
    const config = this.#ownerWorker!;
    const userPath = await config.commandPath?.().catch(() => undefined);
    let child: ChildProcess;
    try {
      // Independent owner lifetime; manager death must not close command pipes or authorize replay.
      child = spawn(config.executable, ["--tela-operation-owner-v1"], {
        cwd: dirname(this.#storePath), detached: true, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
        ...(userPath ? { env: { ...process.env, PATH: [userPath, process.env.PATH].filter(Boolean).join(delimiter) } } : {}),
      });
    } catch (error) {
      this.#update(operation.operationId, { executionMode: undefined, state: "spawn_failed", endedAt: new Date().toISOString() });
      throw error;
    }
    let ownerExitedBeforeReady = false;
    const ready = new Promise<void>((resolveReady, reject) => {
      let bytes = 0, text = "", settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout!.removeListener("data", received);
        child.removeListener("exit", exited);
        child.removeListener("error", failed);
        // No ongoing observation pipes or event-loop ownership in the manager.
        if (!error) child.stdout!.destroy();
        else {
          child.stdout!.resume();
          (child.stdout as typeof child.stdout & { unref?: () => void })?.unref?.();
        }
        child.unref();
        error ? reject(error) : resolveReady();
      };
      const received = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1024) { finish(new Error("process owner readiness exceeded its bound")); return; }
        text += chunk.toString("utf8");
        if (text === "TELA_OPERATION_READY\n") finish();
      };
      const failed = () => finish(new Error("process owner could not start; inspect execution evidence before retrying"));
      const exited = () => {
        ownerExitedBeforeReady = true;
        finish(new Error("process owner exited before readiness; inspect execution evidence"));
      };
      const timer = setTimeout(() => finish(new Error("process owner readiness is uncertain; execution was not retried")), OWNER_READY_LIMIT_MS);
      child.stdout!.on("data", received);
      child.once("exit", exited); child.once("error", failed);
      // A closed bootstrap pipe alone does not settle whether a worker ran.
      // Wait for its process exit or the existing readiness deadline.
      child.stdin!.once("error", () => {});
    });
    // Key remains in the private reservation store, never in argv or this ephemeral command payload.
    child.stdin!.end(JSON.stringify({ version: 1, operationId: operation.operationId, storePath: this.#storePath,
      workspaceStorePath: config.workspaceStorePath, approvedRootsPath: config.approvedRootsPath, command,
      ...(config.managedWorktrees ? { managedWorktrees: config.managedWorktrees } : {}),
      ...(workingDirectory === undefined ? {} : { workingDirectory }), interactive,
      ...(tty ? { tty: true, ...tty } : {}) }));
    try { await ready; }
    catch (error) {
      // The worker publishes its claim before launching the command. Only an
      // observed failed launch or worker exit settles the missing evidence.
      const claimMissing = (ownerExitedBeforeReady || child.pid === undefined)
        && noOwnerRecords(`${this.#storePath}.executions`, operation.operationId);
      this.#update(operation.operationId, claimMissing
        ? { executionMode: undefined, state: "spawn_failed", endedAt: new Date().toISOString() }
        : { state: "unknown" });
      throw error;
    }
  }

  #resultPath(operationId: string): string {
    return resolve(`${this.#storePath}.results`, `${uuid(operationId)}.bin`);
  }

  #resultFingerprint(operation: DurableOperation, output: Buffer): string {
    return createHmac("sha256", Buffer.from(this.#requestKey, "hex"))
      .update(JSON.stringify(["tela-chat-result-v1", operation.operationId, operation.workspaceId]))
      .update(output).digest("hex");
  }

  #retainOutput(operation: DurableOperation, session: LiveSession): Partial<DurableOperation> {
    const output = Buffer.concat(session.chunks);
    const path = this.#resultPath(operation.operationId);
    const root = dirname(path);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (lstatSync(root).isSymbolicLink()) throw new Error("process result directory must not be a symlink");
    // One immutable file per reservation; exclusive creation refuses replaced evidence.
    writeExclusiveProcessState(path, output);
    return { resultFingerprint: this.#resultFingerprint(operation, output), resultTruncated: session.truncated };
  }

  #verifiedOutputBytes(operation: DurableOperation, authenticatedDigest?: (digest: string) => void): Buffer {
    const path = this.#resultPath(operation.operationId);
    if (lstatSync(dirname(path)).isSymbolicLink()) throw new Error("process result directory must not be a symlink");
    const output = readBoundedProcessState(path, MAX_OUTPUT_BYTES);
    if (this.#resultFingerprint(operation, output) !== operation.resultFingerprint) throw new Error("process retained result does not match its reservation");
    authenticatedDigest?.(createHash("sha256").update(output).digest("hex"));
    return output;
  }

  #recoverOutput(operation: DurableOperation, authenticatedDigest?: (digest: string) => void): { output: string; truncated: boolean } {
    const output = this.#verifiedOutputBytes(operation, authenticatedDigest);
    return { output: output.toString("utf8"), truncated: operation.resultTruncated ?? false };
  }

  #output(session: LiveSession): { readonly output: string; readonly truncated: boolean } {
    return consumeProcessOutput(session);
  }

  async #wait(session: LiveSession, timeout: number): Promise<void> {
    const operation = this.#operations.get(session.operationId);
    if (!operation || session.closed || !["starting", "running", "unknown"].includes(operation.state) || timeout === 0) return;
    await new Promise<void>(resolvePromise => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.child.removeListener("close", finish);
        session.child.removeListener("error", finish);
        resolvePromise();
      };
      session.child.once("close", finish);
      session.child.once("error", finish);
      const timer = setTimeout(finish, timeout);
    });
  }

  #snapshot(operation: DurableOperation, consumeOutput: boolean): ChatProcessSnapshot {
    const session = this.#sessions.get(operation.sessionId);
    const terminalCursor = this.#completedSessions.get(operation.sessionId);
    const recovered = session === undefined && terminalCursor === undefined && operation.resultFingerprint !== undefined;
    let output: { output: string; truncated: boolean };
    if (terminalCursor && operation.resultFingerprint !== undefined) {
      // Match the old direct-process read-once semantics even though the
      // completed process and all its buffered chunks have been released.
      // A new service instance has no cursor, so it recovers the full tail.
      const verified = this.#verifiedOutputBytes(operation);
      const offset = Math.max(0, terminalCursor.readOffset - terminalCursor.baseOffset);
      output = consumeOutput
        ? { output: verified.subarray(offset).toString("utf8"),
          truncated: (operation.resultTruncated ?? false) && offset === 0 }
        : { output: "", truncated: false };
      if (consumeOutput) terminalCursor.readOffset = terminalCursor.baseOffset + verified.length;
    } else {
      output = recovered ? this.#recoverOutput(operation)
        : session && consumeOutput ? this.#output(session) : { output: "", truncated: false };
    }
    return Object.freeze({
      operationId: operation.operationId,
      serverInstanceId: operation.serverInstanceId,
      workspaceId: operation.workspaceId,
      sessionId: operation.sessionId,
      ...(operation.pid === undefined ? {} : { pid: operation.pid }),
      state: operation.state,
      ioAvailable: this.#directIoAvailable(operation, session),
      startedAt: operation.startedAt,
      updatedAt: operation.updatedAt,
      ...(operation.endedAt === undefined ? {} : { endedAt: operation.endedAt }),
      ...(operation.exitCode === undefined ? {} : { exitCode: operation.exitCode }),
      ...(operation.signal === undefined ? {} : { signal: operation.signal }),
      output: output.output,
      outputTruncated: output.truncated,
      outputRecovered: recovered,
    });
  }

  async exec(input: {
    readonly workspaceId: string;
    readonly command: string;
    readonly workingDirectory?: string;
    readonly operationId?: string;
    readonly yieldTimeMs?: number;
    readonly interactive?: boolean;
    readonly tty?: boolean;
    readonly columns?: number;
    readonly rows?: number;
    readonly maxOutputTokens?: number;
  }): Promise<ChatProcessSnapshot> {
    if (this.#closed) throw new Error("Tela Chat process manager is closed");
    if (typeof input.command !== "string" || !input.command.trim() || input.command.includes("\0")
      || Buffer.byteLength(input.command, "utf8") > 64 * 1024) {
      throw new Error("command is empty or too large");
    }
    const workspace = this.#workspaces.get(input.workspaceId);
    if (this.#ownerWorker && workspace.kind === "managed" && !this.#ownerWorker.managedWorktrees) {
      throw new Error("owner-worker managed workspace requires installed ownership");
    }
    const tty = terminalRequested(input);
    const interactive = !!tty || input.interactive === true;
    validateOutputBudget(input.maxOutputTokens);
    const cwd = resolveWorkspaceDirectory(workspace.root, input.workingDirectory);
    const waitTime = yieldMs(input.yieldTimeMs);
    const requestFingerprint = createHmac("sha256", Buffer.from(this.#requestKey, "hex"))
      .update(commandIdentity(workspace.id, cwd, input.command, interactive, tty)).digest("hex");
    const operationId = input.operationId ? uuid(input.operationId) : randomUUID();
    const existing = this.#operations.get(operationId) ?? this.#archive.get(operationId);
    if (existing) {
      if (existing.workspaceId !== workspace.id) throw new Error("process operation belongs to another workspace");
      if (existing.requestFingerprint === undefined) throw new Error("process operation request identity is unavailable; inspect its status instead");
      if (existing.requestFingerprint !== requestFingerprint) throw new Error("process operation request does not match its reserved command and directory");
      if (existing.executionMode === "owned-worker-v1" && !this.#noLiveOwner.has(operationId)) {
        return limitProcessOutput(await this.#waitOwned(existing, waitTime), input.maxOutputTokens);
      }
      return limitProcessOutput(this.#snapshot(existing, false), input.maxOutputTokens);
    }
    if (tty) assertTerminalSupported();
    try {
      this.#prune(true);
    } catch (error) {
      emitDiagnosticEvent("tela_chat", "process_retirement_failed", {
        reason_class: diagnosticFailureClass(error), registry_count: this.#operations.size,
        registry_limit: MAX_OPERATIONS,
      });
      throw error;
    }
    if (this.#operations.size >= MAX_OPERATIONS) {
      const occupancy = this.#capacitySnapshot();
      withDiagnosticContext({
        operation_fingerprint: diagnosticFingerprint(operationId),
        scope_fingerprint: diagnosticFingerprint(workspace.id),
      }, () => emitDiagnosticEvent("tela_chat", "process_capacity_rejected", {
        reason_class: "capacity_exhausted", registry_count: occupancy.registryCount,
        registry_limit: occupancy.registryLimit, unknown_count: occupancy.unknownCount,
        active_count: occupancy.activeCount,
        terminal_recent_count: occupancy.terminalRecentCount,
        terminal_expired_count: occupancy.terminalExpiredCount,
        archived_terminal_count: this.#archive.count(),
        archive_limit: MAX_COMPLETED_ARCHIVE,
      }));
      throw new Error("Tela Chat process operation registry is at capacity; no process was started");
    }
    if (this.#nextSessionId >= Number.MAX_SAFE_INTEGER) throw new Error("process session identity capacity exhausted");
    const sessionId = this.#nextSessionId++;
    const startedAt = new Date().toISOString();
    const diagnostic = diagnosticContext();
    const diagnosticOrigin = { ...diagnostic, operation_fingerprint: diagnosticFingerprint(operationId), scope_fingerprint: diagnostic.scope_fingerprint ?? diagnosticFingerprint(workspace.id) };
    const processDiagnostic = (stage: string, fields: Record<string, string | number | boolean> = {}) => withDiagnosticContext(diagnosticOrigin, () => emitDiagnosticEvent("tela_chat", stage, {
      duration_ms: diagnosticDurationMs(Date.parse(startedAt)), ...fields,
    }));
    const reserved: DurableOperation = Object.freeze({
      operationId,
      serverInstanceId: this.#serverInstanceId,
      workspaceId: workspace.id,
      requestFingerprint,
      ...(this.#ownerWorker ? { executionMode: "owned-worker-v1" as const } : {}),
      sessionId,
      state: "starting",
      startedAt,
      updatedAt: startedAt,
    });
    this.#operations.set(operationId, reserved);
    this.#save();
    if (this.#ownerWorker) {
      await this.#launchOwner(reserved, input.command, input.workingDirectory, interactive, tty);
      return limitProcessOutput(await this.#waitOwned(reserved, waitTime), input.maxOutputTokens);
    }
    const invocation = commandInvocation(input.command, { cwd, workspaceRoot: workspace.root });
    let child: CommandChild;
    const output: ProcessOutputState = { chunks: [], outputBytes: 0, baseOffset: 0, readOffset: 0, truncated: false };
    try {
      child = spawnCommand(invocation, cwd, { interactive, ...(tty ? { tty } : {}) }, output);
    } catch (error) {
      processDiagnostic("process_spawn_failed", safeProcessSpawnFailure(error));
      this.#update(operationId, { state: "spawn_failed", endedAt: new Date().toISOString() });
      throw error;
    }
    const session: LiveSession = Object.assign(output, {
      operationId,
      workspaceId: workspace.id,
      sessionId,
      child,
      closed: false,
    });
    this.#sessions.set(sessionId, session);
    child.once("spawn", () => {
      processDiagnostic("process_started");
      if (!this.#recordTransition(operationId, { state: "running", ...(child.pid ? { pid: child.pid } : {}) })) {
        processDiagnostic("process_state_storage_failed");
      }
    });
    child.once("error", error => {
      const current = this.#operations.get(operationId);
      if (current && ["starting", "running"].includes(current.state)) {
        processDiagnostic("process_spawn_failed", safeProcessSpawnFailure(error));
        if (!this.#recordTransition(operationId, { state: child.pid === undefined ? "spawn_failed" : "unknown",
          endedAt: new Date().toISOString() })) processDiagnostic("process_state_storage_failed");
      }
    });
    child.once("close", (code, signal) => {
      session.closed = true;
      const current = this.#operations.get(operationId) ?? this.#archive.get(operationId);
      if (!current) return;
      if (current.state === "spawn_failed") {
        // A child with an emitted spawn error can still deliver a 'close'
        // event. Its already-committed terminal receipt must not retain a
        // dead ChildProcess or its output buffers indefinitely.
        this.#completedSessions.set(sessionId, {
          operationId, workspaceId: workspace.id,
          baseOffset: session.baseOffset, readOffset: session.readOffset,
        });
        this.#sessions.delete(sessionId);
        return;
      }
      if (!["starting", "running", "unknown"].includes(current.state)) return;
      const endedAt = new Date().toISOString();
      let result: Partial<DurableOperation>;
      try {
        result = this.#retainOutput(current, session);
      } catch (error) {
        // Preserve uncertain/partial evidence and its capacity reservation, without replay.
        processDiagnostic("process_result_retention_failed", {
          reason_class: diagnosticFailureClass(error),
        });
        if (!this.#recordTransition(operationId, { state: "unknown", endedAt, ...(code === null ? {} : { exitCode: code }) })) {
          processDiagnostic("process_state_storage_failed");
        }
        return;
      }
      const committed = this.#recordTransition(operationId, signal
        ? { state: "signaled", signal, endedAt, ...result }
        : { state: "exited", exitCode: code ?? -1, endedAt, ...result });
      if (committed) {
        // The archived receipt authenticates the complete bounded tail.
        // Preserve only the byte cursor needed for remaining incremental
        // reads; never retain up to 512 KiB per completed child in RAM.
        this.#completedSessions.set(sessionId, {
          operationId, workspaceId: workspace.id,
          baseOffset: session.baseOffset, readOffset: session.readOffset,
        });
        this.#sessions.delete(sessionId);
        processDiagnostic("process_settled", { exit_code: code ?? -1, signaled: signal !== null, result_bytes: session.outputBytes, truncated: session.truncated });
      }
      else processDiagnostic("process_completion_storage_failed", { result_bytes: session.outputBytes, truncated: session.truncated });
    });
    await this.#wait(session, waitTime);
    return limitProcessOutput(this.#snapshot((this.#operations.get(operationId) ?? this.#archive.get(operationId))!, true), input.maxOutputTokens);
  }

  async writeStdin(input: {
    readonly workspaceId: string;
    readonly sessionId: number;
    readonly chars?: string;
    readonly yieldTimeMs?: number;
    readonly columns?: number;
    readonly rows?: number;
    readonly maxOutputTokens?: number;
  }): Promise<ChatProcessSnapshot> {
    this.#workspaces.get(input.workspaceId);
    terminalDimensions(input);
    validateOutputBudget(input.maxOutputTokens);
    if (input.chars !== undefined && (typeof input.chars !== "string" || Buffer.byteLength(input.chars) > 64 * 1024)) {
      throw new Error("chars must be a string of at most 65536 bytes");
    }
    const resize = input.columns !== undefined || input.rows !== undefined;
    if (!Number.isSafeInteger(input.sessionId) || input.sessionId < 1) throw new Error("process session id is invalid");
    const waitTime = yieldMs(input.yieldTimeMs);
    const owned = [...this.#operations.values()].find(operation => operation.sessionId === input.sessionId
      && operation.workspaceId === input.workspaceId && operation.executionMode === "owned-worker-v1")
      ?? (() => {
        const archived = this.#archive.getBySessionId(input.sessionId);
        return archived?.workspaceId === input.workspaceId && archived.executionMode === "owned-worker-v1"
          ? archived : undefined;
      })();
    if (owned) {
      if (["exited", "signaled", "spawn_failed"].includes(owned.state)) {
        if (input.chars || resize) throw new Error("process input is no longer available");
        return limitProcessOutput(this.#snapshot(owned, false), input.maxOutputTokens);
      }
      if (resize) await this.#observeOwned(owned, { action: "terminal-input",
        ...(input.chars === undefined ? {} : { chars: input.chars }),
        ...(input.columns === undefined ? {} : { columns: input.columns }),
        ...(input.rows === undefined ? {} : { rows: input.rows }) });
      else if (input.chars) await this.#observeOwned(owned, { action: "stdin", chars: input.chars });
      return limitProcessOutput(await this.#waitOwned((this.#operations.get(owned.operationId) ?? this.#archive.get(owned.operationId))!, waitTime), input.maxOutputTokens);
    }
    const session = this.#sessions.get(input.sessionId);
    if (!session) {
      const finished = this.#completedSessions.get(input.sessionId);
      if (!finished || finished.workspaceId !== input.workspaceId) throw new Error("process session is not available in this workspace");
      if (resize) throw new Error("process input is no longer available");
      const terminal = this.#operations.get(finished.operationId) ?? this.#archive.get(finished.operationId);
      if (!terminal) throw new Error("completed process receipt is no longer available");
      return limitProcessOutput(this.#snapshot(terminal, true), input.maxOutputTokens);
    }
    if (session.workspaceId !== input.workspaceId) throw new Error("process session is not available in this workspace");
    const operation = this.#operations.get(session.operationId) ?? this.#archive.get(session.operationId);
    if (!operation) throw new Error("process reservation is no longer available");
    if (input.chars || resize) {
      if (!this.#directIoAvailable(operation, session)) throw new Error("process input is no longer available");
      commandInput(session.child, input.chars, input);
    }
    await this.#wait(session, waitTime);
    return limitProcessOutput(this.#snapshot((this.#operations.get(session.operationId) ?? this.#archive.get(session.operationId))!, true), input.maxOutputTokens);
  }

  status(workspaceId: string, operationId: string): ChatProcessStatus {
    this.#workspaces.get(workspaceId);
    return this.#recordedStatus(workspaceId, operationId);
  }

  #recordedStatus(workspaceId: string, operationId: string): ChatProcessStatus {
    const stored = this.#operations.get(uuid(operationId)) ?? this.#archive.get(operationId);
    if (!stored || stored.workspaceId !== workspaceId) throw new Error("unknown process operation in this workspace");
    return this.#statusSnapshot(this.#reconcileOwnedCompletion(stored));
  }

  #statusSnapshot(operation: DurableOperation): ChatProcessStatus {
    const session = this.#sessions.get(operation.sessionId);
    const ioAvailable = this.#directIoAvailable(operation, session);
    const liveness = session && session.child.pid !== undefined && session.child.exitCode === null
      && session.child.signalCode === null ? "alive" : !this.#needsSettlement(operation)
      ? "not_running" : "unknown";
    return Object.freeze({
      operationId: operation.operationId,
      serverInstanceId: operation.serverInstanceId,
      workspaceId: operation.workspaceId,
      sessionId: operation.sessionId,
      ...(operation.pid === undefined ? {} : { pid: operation.pid }),
      state: operation.state,
      liveness,
      ioAvailable,
      startedAt: operation.startedAt,
      updatedAt: operation.updatedAt,
      ...(operation.endedAt === undefined ? {} : { endedAt: operation.endedAt }),
      ...(operation.exitCode === undefined ? {} : { exitCode: operation.exitCode }),
      ...(operation.signal === undefined ? {} : { signal: operation.signal }),
      ...(operation.resultFingerprint === undefined ? {} : {
        resultReceipt: { fingerprint: operation.resultFingerprint, truncated: operation.resultTruncated! },
      }),
    });
  }

  #needsSettlement(operation: DurableOperation): boolean {
    return !this.#noLiveOwner.has(operation.operationId) && !["exited", "signaled", "spawn_failed"].includes(operation.state);
  }

  #unsettledOperations(): DurableOperation[] {
    const unresolved: DurableOperation[] = [];
    for (const operation of this.#operations.values()) {
      if (!this.#needsSettlement(operation)) continue;
      let current = operation;
      try { current = this.#reconcileOwnedCompletion(operation); }
      catch { /* Keep unverified evidence unresolved while settling other reservations. */ }
      if (this.#needsSettlement(current)) unresolved.push(current);
    }
    return unresolved;
  }

  /** Workspace directories may have disappeared; their reservations still count. */
  maintenanceUnresolved(): readonly ChatProcessStatus[] {
    return Object.freeze(this.#unsettledOperations().map(operation => this.#statusSnapshot(operation)));
  }

  /** Wait for an exact unsettled execution to settle; signal stops only this observer. */
  async #awaitSettlement(operation: DurableOperation, signal?: AbortSignal): Promise<DurableOperation> {
    let current = this.#reconcileOwnedCompletion(operation);
    if (!["exited", "signaled", "spawn_failed"].includes(current.state)) {
      if (current.executionMode === "owned-worker-v1") {
        if (this.#noLiveOwner.has(current.operationId)) {
          throw new Error("the exact process owner is unavailable");
        }
        const { journal, claim } = this.#ownedEvidence(current);
        try {
          await callProcessOwner(journal.readLive(claim), { action: "await-completion" }, signal);
        } catch (error) {
          signal?.throwIfAborted();
          current = this.#reconcileOwnedCompletion(current);
          if (!["exited", "signaled", "spawn_failed"].includes(current.state)) throw error;
        }
      } else {
        const session = this.#sessions.get(current.sessionId);
        if (!session) throw new Error("the exact process session is no longer available for completion waiting");
        await waitForProcessClose(session, signal);
      }
    }
    signal?.throwIfAborted();
    return this.#reconcileOwnedCompletion(current);
  }

  /** Wait for the exact existing executions to settle; the signal stops only this observer. */
  async awaitProcess(input: { workspaceId: string; sessionId: number; signal?: AbortSignal }): Promise<ChatProcessSnapshot> {
    const workspace = this.#workspaces.get(input.workspaceId);
    if (!workspace) throw new Error("workspace is not open");
    const operation = [...this.#operations.values()].find(candidate =>
      candidate.workspaceId === input.workspaceId && candidate.sessionId === input.sessionId)
      ?? this.#archive.getBySessionId(input.sessionId);
    if (!operation || operation.workspaceId !== input.workspaceId) {
      throw new Error("the exact process session is not available in this workspace");
    }

    const startedAt = Date.now();
    const diagnostic = {
      scope_fingerprint: diagnosticFingerprint(input.workspaceId),
      operation_fingerprint: diagnosticFingerprint(operation.operationId),
      wait_kind: "completion",
    };
    emitDiagnosticEvent("tela_chat", "process_wait_started", diagnostic);
    try {
      const current = await this.#awaitSettlement(operation, input.signal);
      if (!["exited", "signaled", "spawn_failed"].includes(current.state)) {
        throw new Error("the process owner returned without a terminal result");
      }
      const snapshot = await this.#snapshot(current, true);
      emitDiagnosticEvent("tela_chat", "process_wait_completed", {
        ...diagnostic, duration_ms: diagnosticDurationMs(startedAt), state: snapshot.state,
      });
      return snapshot;
    } catch (error) {
      emitDiagnosticEvent("tela_chat", "process_wait_failed", {
        ...diagnostic, duration_ms: diagnosticDurationMs(startedAt),
        reason_class: input.signal?.aborted ? "observer_aborted" : diagnosticFailureClass(error),
        abort_observed: input.signal?.aborted === true,
      });
      throw error;
    }
  }

  maintenanceObserve(workspaceId: string, operationId: string): Promise<ChatProcessStatus> {
    return this.#observeProcess(workspaceId, operationId, "status");
  }

  async waitUntilResolved(signal?: AbortSignal): Promise<void> {
    while (true) {
      signal?.throwIfAborted();
      const unresolved = this.#unsettledOperations();
      if (!unresolved.length) return;
      for (const pending of unresolved) {
        signal?.throwIfAborted();
        const operation = this.#reconcileOwnedCompletion(pending);
        if (["exited", "signaled", "spawn_failed"].includes(operation.state)) continue;
        try {
          if (operation.executionMode === "owned-worker-v1") {
            const { journal, claim } = this.#ownedEvidence(operation);
            await callProcessOwner(journal.readLive(claim), { action: "await-completion" }, signal);
          } else {
            const session = this.#sessions.get(operation.sessionId);
            if (!session) throw new Error("an unresolved Chat execution has no observable owner");
            await waitForProcessClose(session, signal);
          }
        } catch (error) {
          signal?.throwIfAborted();
          // The owner can finish and close its transport between the initial
          // observation and our request. Its signed terminal receipt is decisive.
          if (["exited", "signaled", "spawn_failed"].includes(this.#reconcileOwnedCompletion(operation).state)) continue;
          throw error;
        }
        signal?.throwIfAborted();
        const current = this.#reconcileOwnedCompletion(operation);
        if (!["exited", "signaled", "spawn_failed"].includes(current.state)) {
          throw new Error("a Chat execution completed without verifiable terminal evidence");
        }
      }
    }
  }

  /** Bounded registry discovery only: no owner probes, output consumption or execution replay. */
  list(input: { readonly workspaceId: string; readonly afterSessionId?: number;
    readonly limit?: number; readonly includeCompleted?: boolean }) {
    this.#workspaces.get(input.workspaceId);
    const after = input.afterSessionId ?? 0;
    const limit = input.limit ?? 25;
    if (!Number.isSafeInteger(after) || after < 0) throw new Error("after_session_id must be a nonnegative integer");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("limit must be between 1 and 50");
    if (input.includeCompleted !== undefined && typeof input.includeCompleted !== "boolean") {
      throw new Error("include_completed must be a boolean");
    }
    // An interrupted hot-to-archive publication can temporarily have both
    // authenticated copies; the hot record remains canonical until committed.
    const archived = input.includeCompleted ? this.#archive.page(input.workspaceId, after, limit + 1)
      .filter(operation => !this.#operations.has(operation.operationId)) : [];
    const matching = [...this.#operations.values(), ...archived].filter(operation => operation.workspaceId === input.workspaceId
      && operation.sessionId > after && (input.includeCompleted
        || !["exited", "signaled", "spawn_failed"].includes(operation.state)))
      .sort((left, right) => left.sessionId - right.sessionId);
    const page = matching.slice(0, limit);
    return Object.freeze({ observation: "registry" as const,
      capacity: this.#capacitySnapshot(),
      processes: Object.freeze(page.map(operation => this.#statusSnapshot(operation))),
      nextAfterSessionId: matching.length > limit ? page.at(-1)!.sessionId : null });
  }

  /** Public on-demand observation and explicit cancellation share one authenticated owner exchange. */
  async inspect(
    workspaceId: string,
    operationId: string,
    options: InspectProcessOptions = {},
    signal?: AbortSignal,
  ): Promise<ChatProcessStatus> {
    if (options.includeOutput !== undefined && typeof options.includeOutput !== "boolean") {
      throw new Error("include_output must be a boolean");
    }
    validateOutputBudget(options.maxOutputTokens);
    if (options.maxOutputTokens !== undefined && options.includeOutput !== true) {
      throw new Error("max_output_tokens requires include_output=true");
    }
    const waitMs = options.waitMs === undefined ? 0 : yieldMs(options.waitMs);
    signal?.throwIfAborted();
    if (waitMs > 0) {
      const known = this.status(workspaceId, operationId);
      const operation = this.#operations.get(known.operationId);
      const canAwait = operation !== undefined && this.#needsSettlement(operation)
        && (operation.executionMode === "owned-worker-v1" || this.#sessions.has(operation.sessionId));
      if (canAwait) {
        const observer = new AbortController();
        let timedOut = false;
        const onCallerAbort = () => observer.abort(signal?.reason ?? new DOMException("operation aborted", "AbortError"));
        const timer = setTimeout(() => {
          timedOut = true;
          observer.abort(new DOMException("process status wait timed out", "TimeoutError"));
        }, waitMs);
        signal?.addEventListener("abort", onCallerAbort, { once: true });
        try {
          await this.#awaitSettlement(operation, observer.signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          if (!timedOut) throw error;
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onCallerAbort);
        }
        signal?.throwIfAborted();
      }
    }
    this.#workspaces.get(workspaceId);
    const observed = await this.#observeProcess(workspaceId, operationId, "status", signal);
    if (options.includeOutput !== true) return observed;
    const current = this.#operations.get(observed.operationId) ?? this.#archive.get(observed.operationId);
    if (current && current.workspaceId === workspaceId && current.resultFingerprint !== undefined) {
      const recovered = this.#recoverOutput(current);
      const bounded = limitProcessOutput(
        { output: recovered.output, outputTruncated: recovered.truncated },
        options.maxOutputTokens,
      );
      return Object.freeze({
        ...observed,
        outputStatus: "retained" as const,
        output: bounded.output,
        outputTruncated: bounded.outputTruncated,
        outputRecovered: true,
      });
    }
    return Object.freeze({
      ...observed,
      outputStatus: ["exited", "signaled", "spawn_failed"].includes(observed.state)
        ? "unavailable" as const
        : "not_final" as const,
    });
  }

  async #observeProcess(workspaceId: string, operationId: string, action: "status" | "cancel", signal?: AbortSignal): Promise<ChatProcessStatus> {
    // The recorded reservation and its signed owner identify the execution, also
    // after its folder was removed. Callers that read output check the workspace.
    const known = this.#recordedStatus(workspaceId, operationId);
    const operation = this.#operations.get(known.operationId);
    if (!operation || !this.#needsSettlement(operation)) return known;
    if (operation.executionMode !== "owned-worker-v1") {
      if (action === "cancel") throw new Error("execution has no verified owner cancellation authority; inspect its original lifecycle");
      return known;
    }
    const observed = await this.#observeOwned(operation, { action }, signal);
    const settled = this.#recordedStatus(workspaceId, operationId);
    // A signed terminal journal wins if the owner completed while replying.
    if (["exited", "signaled", "spawn_failed"].includes(settled.state)) return settled;
    return Object.freeze({ ...settled,
      state: observed.state, ioAvailable: observed.ioAvailable, updatedAt: observed.updatedAt,
      ...(observed.pid === undefined ? {} : { pid: observed.pid }),
      liveness: ["starting", "running"].includes(observed.state) ? "alive" as const
        : ["exited", "signaled", "spawn_failed"].includes(observed.state) ? "not_running" as const : "unknown" as const,
    });
  }

  /** Explicit workspace-owned cancellation only; update readiness never invokes it. */
  async cancel(workspaceId: string, operationId: string): Promise<ChatProcessStatus> {
    return this.#observeProcess(workspaceId, operationId, "cancel");
  }

  /** Shutdown cannot substitute for unproved process-tree cancellation. */
  assertCanClose(): void {
    if (this.#unsettledOperations().length) {
      throw new Error("Tela Chat still has an unresolved execution; complete it before normal shutdown");
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.assertCanClose();
    this.#closed = true;
    this.#archive.close();
  }
}
