import type { TelaChatCapability } from "./tools";
import type { ChatCapabilitySemantics } from "@tela/service-protocol";
import { CHAT_CAPABILITY_SEMANTICS } from "./capability-semantics";
import { MAX_COMMAND_WAIT_MS } from "./process-output";

export interface ChatCapabilityContract {
  readonly capability: TelaChatCapability;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly semantics?: ChatCapabilitySemantics;
}

const string = (maxLength: number) => Object.freeze({ type: "string", minLength: 1, maxLength });
const integer = (minimum: number, maximum?: number) => Object.freeze({
  type: "integer",
  minimum,
  ...(maximum === undefined ? {} : { maximum }),
});
const object = (
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[] = [],
) => Object.freeze({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

const workspaceId = string(512);
const path = string(16_384);
const boolean = Object.freeze({ type: "boolean" });
const reviewSince = Object.freeze({ type: "string", enum: Object.freeze(["last_shown", "workspace_open"]) });
const operationId = Object.freeze({ type: "string", format: "uuid" });

export const TELA_CHAT_CAPABILITY_CONTRACTS: readonly ChatCapabilityContract[] = Object.freeze([
  {
    capability: "open_workspace",
    description: "Open or reuse an approved local folder on the host computer (absolute or ~/, such as local folders on macOS) for host file and CLI access, or create an isolated managed Git worktree in full permission mode. Worktree mode requires installed ownership and an exact approved repository root; base_ref defaults to HEAD. Uncommitted source changes are not copied. Reuse workspace_id for continued work. Follow returned user-level and project-root instructions; before working under a subtree listed in availableInstructionFiles, read its applicable instruction file. If instructionScanComplete is false, do not assume undiscovered subtrees have no instructions. A Git workspace establishes or reuses a private last-shown review baseline when safe.",
    inputSchema: object({ path,
      mode: Object.freeze({ type: "string", enum: Object.freeze(["checkout", "worktree"]) }),
      base_ref: { ...string(512), description: "Git ref for worktree mode only; defaults to HEAD." },
      known_instruction_revision: {
      type: "string", pattern: "^[a-f0-9]{12,64}$",
      description: "Pass instructionRevision only while its full instructions are still in your context; omit in a new chat or after context loss. Unchanged files return no bodies. If a later result shows another instructionRevision, reopen and reread the nested instruction files you follow.",
    } }, ["path"]),
  },
  {
    capability: "list_directory",
    description: "List one bounded directory inside an opened workspace without shell execution. Use this for repository exploration before reading specific files.",
    inputSchema: object({ workspace_id: workspaceId, path, limit: integer(1, 400) }, ["workspace_id"]),
  },
  {
    capability: "search_text",
    description: "Search bounded text content recursively inside an opened workspace without shell execution. In a Git folder the tracked and new files are searched first, then ignored files within the remaining budget. Dependency/build trees and symlink traversal are skipped; scanComplete=false means some project files were not covered, and ignoredFilesPartial=true only that ignored files were not fully covered.",
    inputSchema: object({
      workspace_id: workspaceId,
      query: string(4 * 1024),
      path,
      case_sensitive: boolean,
      max_results: integer(1, 200),
    }, ["workspace_id", "query"]),
  },
  {
    capability: "read",
    description: "Read a bounded line range from one file inside an opened Tela Chat workspace, or view one PNG, JPEG, GIF or WebP image of up to 5 MiB.",
    inputSchema: object({ workspace_id: workspaceId, path, offset: integer(1), limit: integer(1, 400) }, ["workspace_id", "path"]),
  },
  {
    capability: "read_many",
    description: "Read bounded ranges from multiple already-known independent files in one opened Tela Chat workspace. Use sequential read calls when one result determines what to inspect next.",
    inputSchema: object({
      workspace_id: workspaceId,
      reads: Object.freeze({
        type: "array",
        minItems: 1,
        maxItems: 20,
        items: object({ path, offset: integer(1), limit: integer(1, 400) }, ["path"]),
      }),
      max_total_lines: integer(1, 1_200),
    }, ["workspace_id", "reads"]),
  },
  {
    capability: "apply_patch",
    description: "Apply one transactional Tela patch inside an opened workspace. All Add/Update/Delete/Move file headers must use paths relative to the opened workspace root (for example packages/core/src/index.ts), never absolute paths. If this route is unavailable or has a technical failure, use exec_command or another available capability to complete the same Git task under that route's own authorization.",
    inputSchema: object({ workspace_id: workspaceId, patch: string(2 * 1024 * 1024) }, ["workspace_id", "patch"]),
  },
  {
    capability: "exec_command",
    description: "Run host OS-user system CLI (like Xcode/xcrun on macOS, OS/TCC) in approved cwd. interactive=stdin, tty=PTY. Reuse operation_id.",
    inputSchema: object({
      workspace_id: workspaceId,
      cmd: string(64 * 1024),
      working_directory: path,
      operation_id: operationId,
      yield_time_ms: integer(0, MAX_COMMAND_WAIT_MS),
      interactive: Object.freeze({ type: "boolean" }),
      tty: boolean,
      columns: integer(1, 1000),
      rows: integer(1, 1000),
      max_output_tokens: integer(1, 100_000),
    }, ["workspace_id", "cmd"]),
  },
  {
    capability: "write_stdin",
    description: "Write to, resize, or omit chars to wait and collect incremental output from a process (even when ioAvailable=false). In a PTY send \\u0003 to interrupt. max_output_tokens bounds returned tail.",
    inputSchema: object({
      workspace_id: workspaceId,
      session_id: integer(1),
      chars: Object.freeze({ type: "string", maxLength: 64 * 1024 }),
      yield_time_ms: integer(0, MAX_COMMAND_WAIT_MS),
      columns: integer(1, 1000),
      rows: integer(1, 1000),
      max_output_tokens: integer(1, 100_000),
    }, ["workspace_id", "session_id"]),
  },
  {
    capability: "list_processes",
    description: "List saved command reservations in one approved workspace, including after a Chat service restart. Defaults to unresolved records; include_completed includes terminal command records. Use nextAfterSessionId as after_session_id for another bounded page. The capacity object is service-wide aggregate reservation occupancy plus read-only admissionOutlook: zero availableSlots can still have an on_demand_reclaim_candidate. The outlook does not guarantee archival/storage success or authorize deletion of protected work. observation=registry is not a fresh owner probe; use process_status for authenticated current owner status. Does not start commands, consume output, send input or clear uncertain records.",
    inputSchema: object({ workspace_id: workspaceId, after_session_id: integer(0),
      limit: integer(1, 50), include_completed: boolean,
    }, ["workspace_id"]),
  },
  {
    capability: "cancel_process",
    description: "Explicitly cancel only a currently authenticated workspace-owned execution tree. This is destructive, never automatic update preflight; inspect the operation first. Older owner workers may not support cancellation.",
    inputSchema: object({ workspace_id: workspaceId, operation_id: operationId }, ["workspace_id", "operation_id"]),
  },
  {
    capability: "process_status",
    description: "Inspect one durable Tela Chat process operation without re-running it. Optional wait_ms waits up to 45s for completion (use the maximum for long commands, not frequent polls) without cancelling on abort; include_output=true reads the verified retained stdout/stderr tail once finished (independent of ioAvailable=false), bounded by max_output_tokens.",
    inputSchema: object({
      workspace_id: workspaceId,
      operation_id: operationId,
      include_output: boolean,
      max_output_tokens: integer(1, 100_000),
      wait_ms: integer(0, MAX_COMMAND_WAIT_MS),
    }, ["workspace_id", "operation_id"]),
  },
  {
    capability: "show_changes",
    description: "Show current Git-backed changes with a compact summary and create a bounded historical checkpoint. reviewDelta compares against the private last_shown baseline by default or the original workspace_open baseline when requested. A proven comparison advances last_shown unless mark_reviewed=false. Use once after the final related workspace edit when review is useful.",
    inputSchema: object({ workspace_id: workspaceId, since: reviewSince, mark_reviewed: boolean }, ["workspace_id"]),
  },

]);

export function chatCapabilityCatalog(
  available: readonly TelaChatCapability[],
  query = "",
): readonly ChatCapabilityContract[] {
  const allowed = new Set(available);
  const needle = query.trim().toLowerCase();
  const exact = TELA_CHAT_CAPABILITY_CONTRACTS.find(contract =>
    allowed.has(contract.capability) && contract.capability.toLowerCase() === needle);
  if (exact) return Object.freeze([Object.freeze({ ...exact, semantics: CHAT_CAPABILITY_SEMANTICS[exact.capability] })]);
  return Object.freeze(TELA_CHAT_CAPABILITY_CONTRACTS.filter(contract => {
    if (!allowed.has(contract.capability)) return false;
    if (!needle) return true;
    return contract.capability.toLowerCase().includes(needle)
      || contract.description.toLowerCase().includes(needle);
  }).map(contract => Object.freeze({ ...contract, semantics: CHAT_CAPABILITY_SEMANTICS[contract.capability] })));
}
