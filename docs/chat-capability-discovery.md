# Chat capability discovery

Tela Chat publishes only capabilities available in its current runtime. Each catalog entry keeps its
existing name, description and input schema, and adds optional `semantics` version 1. The public Local and Remote
MCP connections expose the same 11 unprefixed tool names, subject to authorization and readiness.

The descriptor records effect, resource scope, replay policy, verification route, the owning
sandbox declaration, retry policy and verification metadata. The service still checks
workspace, resource identity and ownership for each invocation. Unknown descriptor versions or invalid
values are rejected rather than interpreted as permission; unknown fields are discarded.

| Replay policy | Required behavior |
| --- | --- |
| `observe_again` | A new observation may differ; it does not replay a mutation. |
| `inspect_before_repeat` | Inspect the affected resource/result before deciding whether a new action is needed. An uncertain accepted action must not be blindly repeated. |
| `same_operation_id` | For `exec_command`, supply and retain `operation_id` before the first call. Reconcile with `process_status` after delivery loss. Omitting the ID generates a fresh operation and cannot deduplicate a later request. |

With full permission and installed ownership, `open_workspace` accepts `mode=worktree` on an
approved Git repository root. This creates a detached worktree from `base_ref` (default `HEAD`).
Uncommitted source edits stay in the original checkout. Reuse the returned `workspace_id` or
reopen its path without specifying a mode. Repeating the creation request creates another worktree.

Tela removes a worktree it created after 30 days without use, checked at most once a day when a
workspace is opened. It keeps any worktree with uncommitted or untracked changes, or with commits
that no branch or tag holds. Files ignored by Git, such as build output, are removed with it.

Use `read_many.max_total_lines` to bound a batch. For shell input, `interactive=true` keeps a pipe
open and `tty=true` provides a terminal. Set `columns` and `rows` at launch or resize through
`write_stdin`. Both command tools accept `max_output_tokens` to return just the output tail
(approximately four UTF-8 bytes per token). Check `outputTruncated` before relying on completeness.

Shell commands use the user's local execution permissions: workspace scope selects an approved cwd,
not a filesystem or network sandbox. Commands and nonempty process input therefore advertise
`arbitrary_execution`. A command exit is not proof the requested task succeeded; validate its effects.
Longer commands yield after up to 12s while continuing in the background. `ioAvailable=false` means
standard input is closed (normal for noninteractive commands), not that output cannot be read:
`write_stdin` with `chars` omitted waits and collects incremental output (which may consume buffered
output), while `process_status` provides non-consuming reconciliation with optional `wait_ms` (0–12,000,
observer-only; aborting the call never stops execution) and `include_output=true` (optional
`max_output_tokens`) to read the HMAC-verified retained merged stdout/stderr tail once finished.
Default `process_status` omits output to stay lightweight.
`show_changes` creates review state and may advance a baseline, so it also requires inspection before
repetition.

Verification labels identify the kind of evidence to collect, not a finished acceptance check:
workspace diffs/content, exact process status, review checkpoint, bounded read result
or user confirmation. Keep unavailable, advertised, source-tested, installed and
model-verified states separate.

Source tests cover descriptor validation, runtime availability filtering
and service/protocol/Gateway delivery. They do not establish real-model
success or cost superiority. See [remaining work](roadmap.md).

The private capability catalog supplies the public schemas. Its metadata adds
serialized bytes, not a model inference or execution call. Public discovery uses
standard MCP `tools/list` directly rather than a capability-discovery tool.

## Read result projection and discovery diagnostics

An empty public tool list can indicate that Chat is unavailable or that approved
folders have not been applied. Check the service and folder policy with the
documented Local or Remote probes. Discovery is not evidence of authorization
or successful execution.

For model-facing MCP calls, public single-file `read` projects
the file contents as `fileText` alongside the existing line/path metadata,
rather than a top-level `content` string. The private Chat HTTP result and read_many array retain their existing
content fields. A missing host result is not evidence of an empty file
or an unavailable service.

`open_workspace` returns an `instructionRevision` for its global and project-root instruction set.
Supply it as `known_instruction_revision` only when that exact prior set remains in the caller's context.
A matching workspace-scoped revision returns `instructionsUnchanged: true` and an empty `instructions`
array; this means reuse the retained set, not that no instructions apply. New chats or lost context omit
the argument to receive full bodies. Changed sources return a new revision and the full current set,
which supersedes the old set. Nested files remain explicit reads advertised by `availableInstructionFiles`;
this revision does not attest their contents. No server-side delivery history, cache or model call is added.

## Tool selection and recovery

Use the host's runtime discovery (including loading deferred MCP tools before falling back to an
isolated host sandbox shell) rather than assuming every named tool is available. When both Local
and Remote connections target the same machine, prefer Local; use Remote for another machine or
cloud/web hosts. The [installation guide](consumer-installation.md#local-clients) lists the public
names and permission modes. If one endpoint fails or is absent (for example `auto_start_not_enabled`
on Local or a host `not-found` error on Remote), do not treat both as unavailable until you verify
whether the other endpoint targets the same machine and approved workspace for read-only checks.
Never replay an uncertain mutation across connectors.

| Operation | Ownership / observation |
| --- | --- |
| open_workspace | Approved root, instruction set and private review state |
| list_directory / search_text | Bounded scoped exploration; report partial coverage |
| read / read_many | Exact relative file/range; independent bounded reads |
| apply_patch | Transactional workspace-relative file effects; inspect changes before repeat |
| exec_command | OS-user command with reserved operation identity |
| write_stdin | Exact live process input or incremental output (omit `chars` even when `ioAvailable=false`); may consume output |
| list_processes / process_status | Scoped operation inventory or exact status without replay (optional `wait_ms`, `include_output=true` verified final tail) |
| show_changes | Private review checkpoint; no Git commit authority |

If a tool fails technically before an effect, an available authorized
alternative can complete the user's goal. For uncertain accepted effects
inspect the original operation/resource first. No tool result authorizes
cross-account, cross-workspace or unapproved access.

A public catalog is not a static permission grant. Changes to approved
folders, service availability or Remote admission can affect subsequent
calls. A ready server with an empty applied folder policy may legitimately
offer no tools. Use the exact permission in doctor/probe and distinguish
host registration from local health. Full-mode Local and Remote expose
the exact same tool names, input schemas, descriptions and annotations
from the shared catalog; because `listChanged` is `false`, hosts cache
`tools/list` independently per connector registration until refreshed or
reconnected after an upgrade.

See [local command recovery](diagnostics.md#local-command-recovery) for
receipt lifetimes, capacity and output limits.
