# Diagnostics

Find the exact operation and the first boundary that went wrong. Evidence is an
observation, not permission to repeat work, change accounts or stop an unknown
process. Commands use the installed launcher; from source use `bun run cli --`.

## Start here

~~~sh
tela diagnostics list
tela diagnostics inspect --ref INCIDENT_REF
tela diagnostics activity --minutes 5
tela diagnostics record --at 2026-01-01T12:00:00Z --symptom response-stalled --minutes 5
~~~

The logs directory has `diagnostics/` with a guide `START-HERE.md`, a rebuildable
`INDEX.json`, `incidents/` and a protected `private/`. Read the incident list and
timeline before raw events. Match exact scope, request, operation, session or
slot, not a similar title or time. Missing, rotated or cut sources stay unknown.

`activity` is a read-only view. `record` saves a report with the time you saw the
problem. Options:

- `--operation FINGERPRINT` selects one request or operation.
- `--recovered-at TIME` and `--output-started-at TIME` record what you saw.
- `--report-origin user-observation|worker-report|host-error` says who reported.
- `--symptom` is one of `stream-failure`, `connection-interrupted`,
  `response-stalled`, `additional-review`, `response-recovered`,
  `approval-stalled`, `tool-review-blocked`, `missing-models`, `startup-stalled`,
  `ui-anomaly` or `unknown`. Add no account data, commands or prompts.

For a failed Web ask, inspect its `diagnosticRef`. Then run
`tela diagnostics activity --at TIME --minutes 30 --operation FINGERPRINT` with
the report's `request_fingerprint` to find the browser events. For a submitted
ask the first 24 hex characters of the SHA-256 of its turn ID also work.

An external host can reject a call before Tela sees it. Tela then has no record;
report it with `tool-review-blocked`. RPC sequence numbers are not unique.

Free-text bug reports go to `tela bug report`. They stay local under
`diagnostics/reports/` with limited retention and best-effort secret removal; see
`tela bug --help`. Add later findings with `tela bug note` instead of a second report.

### What evidence proves

| Observation | Proves | Does not prove |
| --- | --- | --- |
| Tool is listed | Discovery on that connection | Execution or consent |
| HTTP response begins | Headers arrived | A complete stream or success |
| Chat dispatch received | A supported tool entered the dispatcher | Accepted change, exit or changed files |
| Command exit receipt | Result of that process | Success of the larger task |
| Provider accepted Send/Run | A submitted turn | An answer, or no earlier tool effects |
| Completion controls visible | Page structure | The right answer for this turn |
| Saved final answer | Local result | Host display, commits or passing tests |
| Missing owner or descriptor | One failed observation | Exit, or permission to repeat or delete |

A scope fingerprint is a correlation signal, not an account identity.

## Local MCP and Remote triage

~~~sh
tela bootstrap-status
tela chat roots
tela local-mcp doctor
tela local-mcp probe
tela remote-mcp status
tela ingress status --public
~~~

Use the permission flag of the configured host. Doctor checks installation,
service, folder policy and tools. Probe starts the installed stdio command with a
standard client; it does not test the real host's consent. The public ingress
probe is in the full CLI. Read these before restarting anything.

| Symptom | Check first |
| --- | --- |
| No tools | Chat running, approved folders applied, permission mode |
| Host refuses registration | Absolute executable and arguments, supported transport, consent |
| Saved folder not usable | Whether it is applied; then `apply-roots` |
| Tool result missing | Exact operation status, or the affected resource |
| Local start refused | Explicit stop, verified receipt, service ownership |
| Remote tools unavailable | Remote policy, Gateway, listener, OAuth consent, route |
| Remote on but unreachable | Route, DNS, TLS, metadata paths, host registration |
| Remote off but route visible | Listener and exact route states; an external route may remain |
| Local and Remote show different parameters | Host cached `tools/list`; probe, then reconnect the host |

`remote-mcp-tools-paused` is an intentional block, not an outage. If Tailscale is
unavailable, leave the rest of its Serve/Funnel setup alone. See
[Remote states](remote-mcp-access.md#local-management-interface).

`chat_capability_dispatch_received` is written when `exec_command`, `apply_patch`
or `write_stdin` enters the dispatcher, with the tool name and at most a
workspace fingerprint. Failed patches keep their exact error and file headers
only in opt-in private capture.

### Runaway commands

Tela checks a command and everything it started every 5 seconds, only while the
command runs. Its notices start with `[Tela]` in the command's output.

| Condition | Result |
| --- | --- |
| Memory reaches 50% and 75% of the limit | One warning each |
| Memory exceeds the limit (75% of the computer's memory) | Tela stops the command and says why |
| About one CPU core used without a pause for 30 minutes, then 1, 2, 4 hours | A warning; never stopped |

The limit applies to each command separately. With the default, a computer with
16 GB warns at 6 GB and 9 GB and stops at 12 GB; with 32 GB it is 12, 18 and
24 GB. Raise it for work that needs more, such as large AI models or virtual
machines.

Memory includes compressed and swapped memory. On Windows it is the memory the
programs have reserved, which can be more than they use.

A command that Tela stopped can still show `exitCode: 0` when its shell had
already ended, so read the output as well.

To change the limit, create `command-limits-v1.json` next to
`approved-roots-v1.json` in Tela's `chat` configuration folder. The stop notice
shows the full path. The file is read when a command starts, so remove it after
starting one command to raise the limit only for that one:

```json
{ "version": 1, "memoryLimitPercent": 100 }
```

Use 10 to 1000, or 0 to keep the warnings and never stop a command.

## Local command recovery

Keep the workspace and operation ID, and choose the operation ID before the first
call when a command can have effects. A new ID is a new operation.

1. Ask for the exact operation with `process_status` or `list_processes` in the
   same workspace. Do not run the command again to see its output.
2. While it runs, wait with `process_status` (`wait_ms`), which consumes nothing,
   or read new output with `write_stdin` without `chars`. `ioAvailable=false`
   means only that standard input is closed.
3. When it has ended (`exited`, `signaled`), read the exit code and pass
   `include_output=true` for the verified output tail. Check `outputTruncated`
   and the real effects, such as files or Git state.
4. If acceptance or the end is unknown, keep the reservation and say so. A
   refusal before acceptance is different; another verified way may continue.
5. A caller timeout permits neither cancelling nor a second run.

| Bound | Value |
| --- | --- |
| Active reservations | 1,024, and 1 MiB |
| Archive of finished commands | 50,000 receipts |
| Receipt kept | 24 hours |
| Output kept | 512 KiB |
| Wait per call | Up to 45 seconds |

These limit storage and observation, not how long a task may run. Unresolved
operations are never evicted for new work, and an expired receipt does not prove
that nothing happened.

| Event | Meaning |
| --- | --- |
| `process_spawn_failed` | Start failed; fixed error category |
| `process_started` | Started, not finished |
| `process_wait_started`, `process_wait_completed` | One observation, not the end |
| `process_wait_failed` | Observation failed; the command may continue |
| `process_settled` | The exact process ended |
| `process_state_storage_failed` | Registry write failed; the command may have started |
| `process_result_retention_failed` | Output was not saved; no permission to repeat |
| `process_completion_archive_failed` | The final receipt was not archived |
| `process_retirement_failed` | Cleanup failed; keep ownership evidence |
| `process_capacity_rejected` | No room for a new reservation |

## Web observation and recovery

~~~sh
tela web capacity
tela web sessions --provider gemini --slot 1
tela web transcripts --session SESSION_ID
tela web tasks --slot 1
~~~

A transcript marked running does not mean that a slot is busy. See
[Web delegation](multi-provider-web-delegation.md) for the commands.

| Boundary | Next action |
| --- | --- |
| Model, effort or connector refused before sending | Fix that selection |
| Existing draft | Keep it unless the owner permits replacement |
| No free place | Wait; do not move the task to another slot by itself |
| Unconfirmed send | Keep the receipt; never resend |
| Waiting for approval | Review the approval window |
| Observer lost | Check the saved session or Task and local tool effects |
| Provider failed at the end | Inspect earlier effects; do not guess the cause from time |
| Answer saved but reply lost | Read the transcript or recover the Task |
| Inspection finished | Close the window, then resume the original Task |

A long wait does not prove a time, context or quota limit. A generic provider
error after generation stopped is a page outcome, not its cause. If the needed
boundary is missing, record that instead of adding a speculative retry.

### Browser events

Events contain fingerprints, times, status and classes, never URLs, headers,
cookies, prompts or answers.

| Event | Meaning |
| --- | --- |
| `session_storage_observed` | Profile storage first seen, replaced or lost |
| `renderer_surface_bound` | Links a renderer to its page and lease |
| `renderer_request_failed` | Failed XHR, fetch or WebSocket with its Chromium failure class. Can carry status 200 when a stream broke after its headers |
| `renderer_http_failed` | HTTP status 400 or higher |
| `renderer_stream_candidate` | Start, first byte, end and release of Gemini POSTs and `geminiweb-*` requests; `batchexecute` only after 5 seconds |
| `web_turn_submitted`, `web_turn_first_answer_observed` | Same turn and lease fingerprints, with the time between them |
| `web_turn_task_completion_evidence` | Changed completion signals and recovery blockers |

A page can send unrelated requests later, and a failure inside its scripts may
have no network event. A sign-out differs from an HTTP failure; why a provider
revoked a session cannot be known. Do not export cookies or try another account
to work around it.

An approval card is not a tool call. Distinguish card seen, decision, click, card
gone, tool run and answer.

### Title and cleanup events

| Event | Meaning |
| --- | --- |
| `web_history_rename_skipped` | Why the title prefix was not tried or stopped |
| `web_history_title_observed` | One summary after the title settled (`settle_outcome`, `provisional_kind`, `prefix_state`, lengths, waits) |
| `web_history_mutation_unproven` | `phase` (`title`, `reveal`, `trigger`, `menu`, `editor`, `readback`), `reason_class` such as `timeout`, `pointer_target_changed` or `ownership_unproven`, and structural counts such as `trigger_state` |
| `web_history_mutation_verified` | The page showed the new title (`immediate_dom_readback`). Gemini may still not keep it |
| `web_history_prefix_observed` | Prefix `present`, `absent` or `unobserved` after a natural reopen for a follow-up or cleanup |

A missing prefix is repaired once at a follow-up and by the cleanup pass. A click
or a missing local record does not prove deletion. A cleanup that reports nothing
can look like one that works, so compare attempts with verified deletions. Rules
are in [conversation cleanup](multi-provider-web-delegation.md#remote-conversation-cleanup).

## Maintenance and update

`update.diagnostics.jsonl` in the logs directory records each phase of
`application-update` with a start and a timed end: signature, payload check,
stopping and resuming services, registration and recovery. Match
`instance_fingerprint` and `action`. An unfinished phase shows where a worker was
last seen, not that it failed. The menu's messages include overall waiting time;
phase times leave out copying the launcher and Sparkle's own replacement.

`tela diagnostics decisions` lists recorded Tela dialogs. An unmatched pending one
does not prove that a dialog is visible. Never delete transition records or
force-stop an unverified owner. Continue with
[upgrade recovery](upgrade-recovery.md).

## Optional private evidence

Ordinary logs hold event names, states, durations, counts and fingerprints. If a
specific fact is missing, capture a short reproduction:

~~~sh
tela diagnostics capture-status
tela diagnostics capture --minutes 15
# Reproduce only the authorized case.
tela diagnostics capture --minutes 0
~~~

`--mode until-disabled` keeps it on until you turn it off. Captures can contain
page content, screenshots and failure details. They stay on this computer; never
commit, upload or return them to a model. An incident can refer to a capture that
no longer exists; the index shows what is still available.

## Storage and retention

| Store | Age | Total | Single file |
| --- | --- | --- | --- |
| Structural logs (JSONL) | 30 days | 32 MiB | 4 MiB segments |
| Incidents | 30 days | 16 MiB | Bounded timelines |
| Private capture | 7 days | 64 MiB | 8 MiB |

The limits come from `packages/core/src/diagnostic-store.ts` and are upper bounds;
a burst can push out older events. A timeline keeps at most 128 events and reads
the last 4 MiB per source, 96 MiB in total. Cleanup runs on writes, not on a
timer. Equal failures are grouped by cause and owner.

Record only useful state changes and first failure boundaries, and do not turn
diagnosis into another execution or retry engine.
