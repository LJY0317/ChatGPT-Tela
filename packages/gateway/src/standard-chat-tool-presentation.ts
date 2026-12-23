/** Compact descriptions for the common public Chat tool contract. */
const descriptions: Readonly<Record<string, string>> = {
  open_workspace: "Open an approved local folder on the host machine (absolute or ~/, like on macOS) for host file/CLI work. Full mode: mode=worktree (base_ref=HEAD, no uncommitted edits). Reuse workspace_id.",
  list_directory: "List a bounded workspace directory without shell execution.",
  search_text: "Search bounded text, project files before ignored ones; skips build trees, symlinks. scanComplete=false: files missed.",
  read: "Read a line range from one file, or view a PNG/JPEG/GIF/WebP image.",
  read_many: "Batch independent file reads with optional max_total_lines. Read dependent files sequentially.",
  apply_patch: "Apply one transactional workspace patch using workspace-relative paths.",
  exec_command: "Run local system CLI as the host OS user (like Xcode/xcrun on macOS, subject to OS/TCC) in workspace cwd. interactive=stdin, tty=PTY. Returns on exit or after yield_time_ms (<=45000; max for long commands); reuse operation_id; read output via write_stdin (omit chars) or process_status.",
  write_stdin: "Send stdin, resize PTY, or omit chars to wait/collect output even if ioAvailable=false.",
  list_processes: "List workspace command reservations (unresolved by default; include_completed adds finished). Use process_status for live status.",
  process_status: "Inspect durable process without replay. Optional wait_ms<=45000 (use max); include_output=true reads verified final tail even if ioAvailable=false.",
  show_changes: "Show Git changes (bounded diff) and record a review checkpoint.",
};

export function standardChatToolDescription(capability: string, fallback: string): string {
  return Object.hasOwn(descriptions, capability) ? descriptions[capability]! : fallback;
}
