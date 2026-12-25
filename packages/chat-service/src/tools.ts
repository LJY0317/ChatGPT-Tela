import { join } from "node:path";
import { emitDiagnosticEvent, diagnosticFingerprint, jobWorkspaceId, parseJobWorkspaceId } from "@tela/core";
import { CHAT_PROCESS_STORE_FILENAME } from "@tela/product-lifecycle/chat-process-storage";
import { ChatChangeReviewer } from "./changes";
import { ChatFileTools } from "./files";
import { ChatExplorationTools } from "./exploration";
import { ChatPatchTool } from "./patch";
import { ChatProcessManager, type OwnedProcessWorkerConfig } from "./processes";
import { ChatReviewCheckpointStore } from "./reviews";
import { ChatWorkspaceRegistry } from "./workspaces";
import { JobActivityLog } from "./job-activity";
import { ChatManagedWorktreeManager } from "./worktrees";
import { currentInstructionRevision, discoverWorkspaceInstructions } from "./workspace-instructions";
import { LocalChatPermissionError, type LocalChatPermissionMode } from "@tela/service-protocol";
import { assertLocalChatPermission } from "./capability-semantics";

/** Under the Chat service's private state. */
export const JOB_ACTIVITY_DIRECTORY = "job-activity";

export const TELA_CHAT_CAPABILITIES = Object.freeze([
  "open_workspace",
  "list_directory",
  "search_text",
  "read",
  "read_many",
  "apply_patch",
  "exec_command",
  "write_stdin",
  "list_processes",
  "process_status",
  "cancel_process",
  "show_changes",
] as const);

export type TelaChatCapability = typeof TELA_CHAT_CAPABILITIES[number];

const PROCESS_OUTPUT_NEXT_ACTION =
  "Call write_stdin with the same workspace_id and session_id, omitting chars, to read any available output without re-running the command. This works even if ioAvailable=false.";

export interface ChatToolRuntime {
  readonly workspaces: ChatWorkspaceRegistry;
  readonly worktrees?: ChatManagedWorktreeManager;
  readonly exploration: ChatExplorationTools;
  readonly files: ChatFileTools;
  readonly patch: ChatPatchTool;
  readonly processes: ChatProcessManager;
  readonly changes: ChatChangeReviewer;
  readonly reviews: ChatReviewCheckpointStore;
  readonly capabilities: readonly TelaChatCapability[];
  call(capability: TelaChatCapability, arguments_: unknown, signal?: AbortSignal, permissionMode?: LocalChatPermissionMode): Promise<unknown>;
  assertCanClose(): void;
  waitUntilIdle(signal?: AbortSignal): Promise<void>;
  maintenanceProcesses(): Promise<readonly { workspaceId: string; workspaceName: string; operationId: string; sessionId: number; startedAt: string; state: string; liveness: string }[]>;
  close(): Promise<void>;
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || /[\u0000\r\n]/.test(value)) throw new Error(`${field} is invalid`);
  return value;
}

function multilineText(value: unknown, field: string, maximumBytes: number): string {
  if (typeof value !== "string" || !value || value.includes("\u0000")) throw new Error(`${field} is invalid`);
  if (Buffer.byteLength(value, "utf8") > maximumBytes) throw new Error(`${field} exceeds ${maximumBytes} bytes`);
  return value;
}

function optionalText(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : text(value, field);
}

function optionalInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value)) throw new Error(`${field} must be an integer`);
  return value as number;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
  return value;
}

function reviewSince(value: unknown): "last_shown" | "workspace_open" | undefined {
  if (value === undefined) return undefined;
  if (value === "last_shown" || value === "workspace_open") return value;
  throw new Error("since must be last_shown or workspace_open");
}

function capability(value: string, allowed: readonly TelaChatCapability[]): TelaChatCapability {
  if (!allowed.includes(value as TelaChatCapability)) throw new Error(`unknown or unavailable Tela Chat capability: ${value}`);
  return value as TelaChatCapability;
}

export function createChatToolRuntime(input: {
  readonly allowedRoots: readonly string[];
  readonly stateRoot: string;
  /** Internal candidate admission only; the caller verifies the executable before selecting it. */
  readonly ownerWorker?: OwnedProcessWorkerConfig;
  readonly ownership?: {
    readonly installId: string;
    readonly productVersion: string;
    readonly manifestPath: string;
  };
}): ChatToolRuntime {
  const managedRoot = join(input.stateRoot, "managed-worktrees");
  const workspaces = new ChatWorkspaceRegistry({
    allowedRoots: input.allowedRoots,
    ...(input.ownership ? { managedRoots: [managedRoot] } : {}),
    storePath: join(input.stateRoot, "workspaces-v1.json"),
  });
  const managedWorktrees = input.ownership ? {
    managedRoot, storePath: join(input.stateRoot, "managed-worktrees-v1.json"),
    ownershipManifestPath: input.ownership.manifestPath, installId: input.ownership.installId,
    productVersion: input.ownership.productVersion,
  } : undefined;
  const worktrees = managedWorktrees ? new ChatManagedWorktreeManager({ workspaces, ...managedWorktrees }) : undefined;
  let worktreesCheckedAt = 0;
  // Runs behind an open request at most once a day; there is no timer.
  const retireIdleWorktrees = (): void => {
    if (!worktrees || Date.now() - worktreesCheckedAt < 24 * 60 * 60 * 1000) return;
    worktreesCheckedAt = Date.now();
    void worktrees.retireIdle().then(result => {
      if (result.removed || result.preserved) emitDiagnosticEvent("tela_chat", "idle_worktrees_checked",
        { removed_count: result.removed, preserved_count: result.preserved });
    }, () => {});
  };
  const files = new ChatFileTools(workspaces);
  const exploration = new ChatExplorationTools(workspaces);
  const patch = new ChatPatchTool(workspaces);
  const processes = new ChatProcessManager({ workspaces, storePath: join(input.stateRoot, CHAT_PROCESS_STORE_FILENAME),
    ...(input.ownerWorker ? { ownerWorker: { ...input.ownerWorker,
      ...(managedWorktrees ? { managedWorktrees } : {}) } } : {}) });
  const reviews = new ChatReviewCheckpointStore({ root: join(input.stateRoot, "reviews") });
  const changes = new ChatChangeReviewer(workspaces, reviews, join(input.stateRoot, "review-comparisons"));
  const capabilities = (): readonly TelaChatCapability[] => workspaces.hasApprovedRoots ? TELA_CHAT_CAPABILITIES : [];
  // open_workspace is the only call that delivers instructions. The other results name the
  // current revision, so a long conversation can tell that it should reopen the workspace.
  const withInstructionRevision = (name: TelaChatCapability, inputValue: unknown, result: unknown): unknown => {
    if (name === "open_workspace" || !result || typeof result !== "object") return result;
    const value = Array.isArray(result) ? { files: result } : result;
    try {
      const workspaceId = text(object(inputValue, "arguments").workspace_id, "workspace_id");
      return Object.freeze({ ...value, instructionRevision: currentInstructionRevision(workspaces.get(workspaceId).root) });
    } catch { return value; }
  };
  const dispatch = async (name: TelaChatCapability, inputValue: unknown, signal: AbortSignal | undefined, permissionMode: LocalChatPermissionMode): Promise<unknown> => {
    const selected = capability(name, capabilities());
    assertLocalChatPermission(permissionMode, selected);
    const args = object(inputValue, `${selected} arguments`);
    if (selected === "list_processes" || selected === "process_status") {
      const allowed = selected === "list_processes"
        ? ["workspace_id", "after_session_id", "limit", "include_completed"]
        : ["workspace_id", "operation_id", "include_output", "max_output_tokens", "wait_ms"];
      for (const key of Object.keys(args)) if (!allowed.includes(key)) throw Error("Unknown " + selected + " argument: " + key);
    }
    // A fixed-name, payload-free witness for mutations/executions that actually
    // Its absence alone is not proof of a refusal (logs may be unavailable).
    if (selected === "exec_command" || selected === "apply_patch" || selected === "write_stdin" || selected === "cancel_process") {
      const workspaceId = args.workspace_id;
      emitDiagnosticEvent("tela_chat", "chat_capability_dispatch_received", {
        capability: selected,
        ...(typeof workspaceId === "string" && workspaceId.length > 0
          && workspaceId.length <= 16_384 && !workspaceId.includes("\0")
          ? { scope_fingerprint: diagnosticFingerprint(workspaceId) } : {}),
      });
    }
    switch (selected) {
      case "open_workspace": {
        const path = text(args.path, "workspace path");
        const mode = args.mode === undefined ? "checkout" : args.mode;
        if (mode !== "checkout" && mode !== "worktree") throw new Error("mode must be checkout or worktree");
        const baseRef = optionalText(args.base_ref, "base_ref");
        if (mode === "checkout" && baseRef !== undefined) throw new Error("base_ref requires worktree mode");
        const knownInstructionRevision = optionalText(args.known_instruction_revision, "known_instruction_revision");
        if (mode === "worktree" && permissionMode !== "full") throw new LocalChatPermissionError(permissionMode);
        if (mode === "worktree" && !worktrees) throw new Error("managed worktrees require installed ownership");
        const existingManaged = worktrees?.reopen(path);
        if (mode === "worktree" && existingManaged) throw new Error("managed worktrees require a user-owned source workspace");
        const source = existingManaged ?? workspaces.open(path);
        const created = mode === "worktree" ? await workspaces.use(source.id, () => worktrees!.create({
          sourceWorkspaceId: source.id, ...(baseRef === undefined ? {} : { baseRef }),
        })) : undefined;
        const workspace = created?.workspace ?? source;
        retireIdleWorktrees();
        const reviewBaseline = permissionMode === "full" ? await changes.initializeWorkspace(workspace.id)
          : { available: false as const, reason: "Git review requires full local permission" };
        return Object.freeze({ ...workspace, workspace_id: workspace.id, mode: workspace.kind === "managed" ? "worktree" : "checkout",
          ...(created ? { source_root: source.root, worktree: Object.freeze({
            path: created.worktree.path, base_ref: created.baseRef, base_sha: created.worktree.baseSha,
            dirty_source: created.dirtySource, detached: true, managed: true,
          }) } : {}),
          ...discoverWorkspaceInstructions(workspace.root,
            knownInstructionRevision === undefined ? {} : { knownInstructionRevision }), reviewBaseline });
      }
      case "list_directory":
        return exploration.listDirectory({
          workspaceId: text(args.workspace_id, "workspace_id"),
          ...(optionalText(args.path, "path") === undefined ? {} : { path: optionalText(args.path, "path")! }),
          ...(optionalInteger(args.limit, "limit") === undefined ? {} : { limit: optionalInteger(args.limit, "limit")! }),
        });
      case "search_text":
        return workspaces.use(text(args.workspace_id, "workspace_id"), () => exploration.searchText({
          workspaceId: text(args.workspace_id, "workspace_id"),
          query: multilineText(args.query, "query", 4 * 1024),
          ...(optionalText(args.path, "path") === undefined ? {} : { path: optionalText(args.path, "path")! }),
          ...(args.case_sensitive === undefined ? {} : typeof args.case_sensitive === "boolean"
            ? { caseSensitive: args.case_sensitive }
            : (() => { throw new Error("case_sensitive must be a boolean"); })()),
          ...(optionalInteger(args.max_results, "max_results") === undefined ? {} : { maxResults: optionalInteger(args.max_results, "max_results")! }),
        }));
      case "read":
        return files.readImage({ workspaceId: text(args.workspace_id, "workspace_id"), path: text(args.path, "path") })
            ?? files.read({ workspaceId: text(args.workspace_id, "workspace_id"), path: text(args.path, "path"),
          ...(optionalInteger(args.offset, "offset") === undefined ? {} : { offset: optionalInteger(args.offset, "offset")! }),
          ...(optionalInteger(args.limit, "limit") === undefined ? {} : { limit: optionalInteger(args.limit, "limit")! }) });
      case "read_many": {
        if (!Array.isArray(args.reads)) throw new Error("reads must be an array");
        const maxTotalLines = optionalInteger(args.max_total_lines, "max_total_lines");
        return files.readMany({ workspaceId: text(args.workspace_id, "workspace_id"),
          ...(maxTotalLines === undefined ? {} : { maxTotalLines }), reads: args.reads.map((entry, index) => {
          const read = object(entry, `reads[${index}]`);
          const offset = optionalInteger(read.offset, `reads[${index}].offset`);
          const limit = optionalInteger(read.limit, `reads[${index}].limit`);
          return { path: text(read.path, `reads[${index}].path`),
            ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) };
        }) });
      }
      case "apply_patch":
        return patch.apply({ workspaceId: text(args.workspace_id, "workspace_id"), patch: multilineText(args.patch, "patch", 2 * 1024 * 1024) });
      case "exec_command": {
        const result = await processes.exec({ workspaceId: text(args.workspace_id, "workspace_id"), command: multilineText(args.cmd, "cmd", 64 * 1024),
          ...(optionalText(args.working_directory, "working_directory") === undefined ? {} : { workingDirectory: optionalText(args.working_directory, "working_directory")! }),
          ...(optionalText(args.operation_id, "operation_id") === undefined ? {} : { operationId: optionalText(args.operation_id, "operation_id")! }),
          ...(optionalInteger(args.yield_time_ms, "yield_time_ms") === undefined ? {} : { yieldTimeMs: optionalInteger(args.yield_time_ms, "yield_time_ms")! }),
          ...(optionalBoolean(args.interactive, "interactive") === undefined ? {} : { interactive: optionalBoolean(args.interactive, "interactive")! }),
          ...(optionalBoolean(args.tty, "tty") === undefined ? {} : { tty: optionalBoolean(args.tty, "tty")! }),
          ...(optionalInteger(args.columns, "columns") === undefined ? {} : { columns: optionalInteger(args.columns, "columns")! }),
          ...(optionalInteger(args.rows, "rows") === undefined ? {} : { rows: optionalInteger(args.rows, "rows")! }),
          ...(optionalInteger(args.max_output_tokens, "max_output_tokens") === undefined ? {} : { maxOutputTokens: optionalInteger(args.max_output_tokens, "max_output_tokens")! }) });
        return result.state === "starting" || result.state === "running"
          ? { ...result, nextAction: PROCESS_OUTPUT_NEXT_ACTION }
          : result;
      }
      case "write_stdin":
        return processes.writeStdin({ workspaceId: text(args.workspace_id, "workspace_id"), sessionId: optionalInteger(args.session_id, "session_id")!,
          ...(args.chars === undefined ? {} : { chars: typeof args.chars === "string" ? args.chars : (() => { throw new Error("chars must be a string"); })() }),
          ...(optionalInteger(args.yield_time_ms, "yield_time_ms") === undefined ? {} : { yieldTimeMs: optionalInteger(args.yield_time_ms, "yield_time_ms")! }),
          ...(optionalInteger(args.columns, "columns") === undefined ? {} : { columns: optionalInteger(args.columns, "columns")! }),
          ...(optionalInteger(args.rows, "rows") === undefined ? {} : { rows: optionalInteger(args.rows, "rows")! }),
          ...(optionalInteger(args.max_output_tokens, "max_output_tokens") === undefined ? {} : { maxOutputTokens: optionalInteger(args.max_output_tokens, "max_output_tokens")! }) });
      case "list_processes":
        return processes.list({ workspaceId: text(args.workspace_id, "workspace_id"),
          ...(optionalInteger(args.after_session_id, "after_session_id") === undefined ? {} : { afterSessionId: optionalInteger(args.after_session_id, "after_session_id")! }),
          ...(optionalInteger(args.limit, "limit") === undefined ? {} : { limit: optionalInteger(args.limit, "limit")! }),
          ...(optionalBoolean(args.include_completed, "include_completed") === undefined ? {} : { includeCompleted: optionalBoolean(args.include_completed, "include_completed")! }) });
      case "cancel_process":
        return processes.cancel(text(args.workspace_id, "workspace_id"), text(args.operation_id, "operation_id"));
      case "process_status": {
        const includeOutput = optionalBoolean(args.include_output, "include_output");
        const maxOutputTokens = optionalInteger(args.max_output_tokens, "max_output_tokens");
        const waitMs = optionalInteger(args.wait_ms, "wait_ms");
        const result = await processes.inspect(
          text(args.workspace_id, "workspace_id"),
          text(args.operation_id, "operation_id"),
          {
            ...(includeOutput === undefined ? {} : { includeOutput }),
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
            ...(waitMs === undefined ? {} : { waitMs }),
          },
          signal,
        );
        return includeOutput !== true && result.resultReceipt !== undefined
          ? { ...result, nextAction: PROCESS_OUTPUT_NEXT_ACTION }
          : result;
      }
      case "show_changes": {
        const since = reviewSince(args.since);
        const markReviewed = optionalBoolean(args.mark_reviewed, "mark_reviewed");
        return changes.show(text(args.workspace_id, "workspace_id"), {
          ...(since === undefined ? {} : { since }),
          ...(markReviewed === undefined ? {} : { markReviewed }),
        });
      }

    }
  };
  const jobActivity = new JobActivityLog(join(input.stateRoot, JOB_ACTIVITY_DIRECTORY));
  /** Runs a delegated conversation's call on the real folder and records it under that conversation. */
  const callForJob = async (name: TelaChatCapability, inputValue: unknown, run: (args: unknown) => Promise<unknown>): Promise<unknown> => {
    const args = inputValue as Record<string, unknown> | undefined;
    const opening = name === "open_workspace";
    const job = parseJobWorkspaceId(opening ? args?.path : args?.workspace_id);
    if (!job) return run(inputValue);
    const started = Date.now();
    try {
      const result = await run({ ...args, ...(opening
        ? { path: workspaces.get(job.workspaceId).root } : { workspace_id: job.workspaceId }) });
      jobActivity.record(job.jobId, name, args, started, { result });
      return opening ? { ...result as object,
        workspace_id: jobWorkspaceId((result as { workspace_id: string }).workspace_id, job.jobId) } : result;
    } catch (error) {
      jobActivity.record(job.jobId, name, args, started, { error });
      throw error;
    }
  };
  return Object.freeze({
    workspaces,
    ...(worktrees ? { worktrees } : {}),
    exploration,
    files,
    patch,
    processes,
    changes,
    reviews,
    get capabilities() { return capabilities(); },
    async call(name: TelaChatCapability, inputValue: unknown, signal?: AbortSignal, permissionMode: LocalChatPermissionMode = "full") {
      return callForJob(name, inputValue, async args =>
        withInstructionRevision(name, args, await dispatch(name, args, signal, permissionMode)));
    },
    assertCanClose() { processes.assertCanClose(); },
    waitUntilIdle(signal?: AbortSignal) { return processes.waitUntilResolved(signal); },
    async maintenanceProcesses() {
      const unresolved: { workspaceId: string; workspaceName: string; operationId: string; sessionId: number; startedAt: string; state: string; liveness: string }[] = [];
      for (const row of processes.maintenanceUnresolved()) {
        const workspaceName = workspaces.recordedName(row.workspaceId) ?? "Unavailable workspace";
        let current = row;
        try { current = await processes.maintenanceObserve(row.workspaceId, row.operationId); }
        catch { /* An unobservable owner remains an unresolved shutdown blocker. */ }
        if (!["exited", "signaled", "spawn_failed"].includes(current.state)) {
          unresolved.push({ workspaceId: row.workspaceId, workspaceName, operationId: row.operationId,
            sessionId: row.sessionId, startedAt: row.startedAt, state: current.state, liveness: current.liveness });
        }
      }
      return unresolved;
    },
    async close() {
      // Refuse before closing any peer subsystem; recovery must remain usable.
      processes.assertCanClose();
      await processes.close();
    },
  });
}
