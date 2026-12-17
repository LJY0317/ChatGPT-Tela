import { allowsLocalChatCapability, LocalChatPermissionError, type LocalChatPermissionMode, type ChatCapabilitySemantics } from "@tela/service-protocol";
import type { TelaChatCapability } from "./tools";

function descriptor(effect: ChatCapabilitySemantics["effect"], scope: ChatCapabilitySemantics["scope"],
  replay: ChatCapabilitySemantics["replay"], verification: ChatCapabilitySemantics["verification"]): ChatCapabilitySemantics {
  return Object.freeze({ version: 1, authority: "chat_service", effect, scope, replay, verification, maturity: "implemented" });
}
const read = descriptor("read", "workspace", "observe_again", "bounded_result");

/** Exhaustive Tela-owned mapping; no external tool names or model identities. */
export const CHAT_CAPABILITY_SEMANTICS: Readonly<Record<TelaChatCapability, ChatCapabilitySemantics>> = Object.freeze({
  open_workspace: descriptor("service_state", "approved_root", "inspect_before_repeat", "bounded_result"),
  list_directory: read, search_text: read, read: read, read_many: read,
  apply_patch: descriptor("workspace_write", "workspace", "inspect_before_repeat", "workspace_diff"),
  // A workspace selects cwd, not a sandbox for arbitrary shell effects.
  exec_command: descriptor("arbitrary_execution", "workspace", "same_operation_id", "process_status"),
  // Even empty-input collection consumes output; nonempty chars can affect a process.
  write_stdin: descriptor("arbitrary_execution", "owned_process", "inspect_before_repeat", "process_status"),
  list_processes: descriptor("read", "workspace", "observe_again", "bounded_result"),
  cancel_process: descriptor("arbitrary_execution", "owned_process", "inspect_before_repeat", "process_status"),
  process_status: descriptor("read", "owned_process", "observe_again", "process_status"),
  show_changes: descriptor("service_state", "workspace", "inspect_before_repeat", "review_checkpoint"),
});

/** Restricted sessions permit bounded observations and, in files mode, scoped
 * file changes. Git operations can run repository-configured filters/hooks;
 * arbitrary execution requires full authority. */
export function assertLocalChatPermission(mode: LocalChatPermissionMode, capability: TelaChatCapability): void {
  if (!allowsLocalChatCapability(mode, capability, CHAT_CAPABILITY_SEMANTICS[capability])) throw new LocalChatPermissionError(mode);
}
