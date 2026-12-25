# Chat tools

Local and Remote MCP offer the same 11 tools with the same schemas and
descriptions, filtered by permission and readiness. Hosts call standard
`tools/list`. The service checks workspace, resource and ownership on every
call, so a listed tool is neither permission nor proof of success.

| Tool | Notes |
| --- | --- |
| `open_workspace` | Opens an approved folder and returns its instructions; creates private review state |
| `list_directory` | Bounded; reports partial coverage |
| `search_text` | Searches the files Git tracks or would add first, then ignored ones. `scanComplete=false` means project files were missed; `ignoredFilesPartial` concerns ignored files only |
| `read`, `read_many` | Exact relative files and ranges; `max_total_lines` bounds a batch. `read` returns the text as `fileText`, or a PNG, JPEG, GIF or WebP up to 5 MiB as an image (Gemini web does not show it to its model; use `tela web ask --attach`). `read_many` returns `files` |
| `apply_patch` | Applies file changes as one transaction; inspect before repeating |
| `exec_command` | Runs with the OS user's permissions under an operation ID |
| `write_stdin` | Input to a live process, or its new output when `chars` is omitted; may consume output |
| `list_processes`, `process_status` | Status without consuming output |
| `show_changes` | Diff against a private baseline, which it may advance; never commits. The model gets at most 24,000 characters (`patchTruncated`); the review card gets up to 1 MiB |

## Commands

- `interactive=true` keeps standard input open and `tty=true` gives a terminal;
  set `columns` and `rows` at launch or through `write_stdin`.
- A call returns after at most 45 seconds and the command keeps running. Continue
  with `process_status` (`wait_ms` 0–45,000) or `write_stdin` without `chars`.
  Aborting a wait never stops the command.
- `ioAvailable=false` means only that standard input is closed, which is normal.
- After the end, `process_status` with `include_output=true` returns the verified
  tail of the output.
- `max_output_tokens` returns only the tail (about four bytes per token). Check
  `outputTruncated` before relying on completeness.
- A line starting with `[Tela]` in the output comes from Tela, not the command. See
  [runaway commands](diagnostics.md#runaway-commands).

The folder selects where a command starts; it is not a file or network sandbox.
See [local command recovery](diagnostics.md#local-command-recovery) for lost
replies, retention and limits.

## Repeating a call

Each tool declares its effect, scope and one of these replay policies. Unknown
versions or invalid values are rejected.

| Policy | Required behavior |
| --- | --- |
| `observe_again` | A new observation may differ; nothing is changed twice |
| `inspect_before_repeat` | Inspect the result first; never blindly repeat an uncertain action |
| `same_operation_id` | For `exec_command`, choose and keep `operation_id` before the first call and check it with `process_status`. Without one, a later request is a new operation |

If a tool fails before any effect, another authorized tool may finish the job.
Never repeat an uncertain change through the other connection.

## Instructions

`open_workspace` returns the global and project-root instructions with an
`instructionRevision`. Pass it back as `known_instruction_revision` only while
that exact set is still in context. If it matches, the reply has
`instructionsUnchanged: true` and an empty list, which means keep using the set,
not that there is none. A changed set returns in full and replaces the old one.

Every other result carries the current `instructionRevision`. When it differs
from the one you hold, open the workspace again before continuing. It covers the
text of the global, root and listed nested files. Files in
`availableInstructionFiles` must still be read separately.

## Worktrees

With full permission, `open_workspace` with `mode=worktree` on an approved Git
root creates a detached worktree from `base_ref` (default `HEAD`). Uncommitted
edits stay in the original. Reuse the returned `workspace_id` or open its path
without a mode; repeating the request creates another one.

Tela removes a worktree it created after 30 days without use, checked at most
once a day when a workspace is opened. It keeps any with uncommitted or untracked
changes, or with commits that no branch or tag holds. Ignored files such as build
output are removed with it.

## Finding the tools

An empty list means that Chat is not ready or no approved folder is applied. Use
the [Local or Remote probes](diagnostics.md#local-mcp-and-remote-triage). An
agent whose own tools already reach this computer with the needed access can use
those. Otherwise it loads the tools its host defers; an isolated sandbox shell
does not reach this computer. When
Local and Remote reach the same computer, prefer Local; if one is missing, check
whether the other reaches the same computer and folder. Hosts cache the list for
each connection, so reconnect after an upgrade. Permission modes are in the
[installation guide](consumer-installation.md#permissions).
