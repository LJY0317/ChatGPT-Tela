/** Compact descriptions for the common public Chat tool contract. */
const descriptions: Readonly<Record<string, string>> = {
  open_workspace: "Open approved absolute or ~/ checkout. Full permission supports mode=worktree from base_ref (HEAD by default), excluding uncommitted changes. Reuse workspace_id and follow instructions.",
  list_directory: "List a bounded workspace directory without shell execution.",
  search_text: "Search bounded workspace text; skips dependency/build trees and symlinks. scanComplete=false means partial coverage.",
  read: "Read a bounded line range from one file in an opened workspace.",
  read_many: "Batch independent file reads with optional max_total_lines. Read dependent files sequentially.",
  apply_patch: "Apply one transactional workspace patch using workspace-relative paths.",
  exec_command: "Run in workspace-relative working_directory. interactive=true keeps stdin open. tty=true uses a PTY (columns/rows). Reuse operation_id for retries. max_output_tokens is approximate.",
  write_stdin: "Send stdin, resize PTY (columns/rows) or collect output. max_output_tokens is approximate.",
  list_processes: "List saved workspace command reservations (unresolved by default; include_completed adds finished records). Use process_status for live owner status.",
  process_status: "Inspect one durable process operation by operation_id without re-running it.",
  show_changes: "Show Git workspace changes and record a bounded review checkpoint.",
};

export function standardChatToolDescription(capability: string, fallback: string): string {
  return Object.hasOwn(descriptions, capability) ? descriptions[capability]! : fallback;
}
