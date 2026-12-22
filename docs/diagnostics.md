# Diagnostics

Start with exact ownership and the first abnormal boundary. Diagnostic evidence
is an observation, not permission to replay work, modify accounts or stop an
unknown process. Use the installed launcher; source development uses
bun run cli -- with the corresponding source commands.

## Start here

~~~sh
tela diagnostics list
tela diagnostics inspect --ref INCIDENT_REF
tela diagnostics activity --minutes 5
tela diagnostics record --at 2026-01-01T12:00:00Z --symptom response-stalled --minutes 5
~~~

The timestamp is illustrative; use the actual observation time and offset.
The normal logs directory contains the diagnostic guide START-HERE.md,
a rebuildable INDEX.json, canonical incidents/ and separately protected
private/ under diagnostics/.

Use the incident list and bounded timeline before reading raw events. Correlate
the exact scope, request, operation, provider/slot or session identity rather
than a similar title or nearby timestamp. Missing/rotated sources, truncated
events and unavailable observations remain explicit unknowns.

The record command saves a user report with the observed time; activity
provides a read-only bounded view. Optional selectors include:

- --operation <fingerprint> for the correlated request or operation;
- --recovered-at <ISO-time> and --output-started-at <ISO-time> for actual
  human observations;
- --report-origin user-observation|worker-report|host-error to classify
  a report without claiming authenticated platform origin.

Supported symptom categories include stream-failure, connection-interrupted,
response-stalled, additional-review, response-recovered, approval-stalled,
tool-review-blocked, missing-models, startup-stalled, ui-anomaly and unknown.
Use the actual observed category. Do not add raw account data, exception prose,
commands or prompts to a structural report.

### Interpreting the evidence

| Observation | Establishes | Does not establish |
| --- | --- | --- |
| Host tool is advertised | Discovery on that transport | Dispatch, execution or user consent |
| HTTP response begins | Response headers reached this boundary | Complete provider stream or task success |
| Chat dispatch received | A supported tool entered the local dispatcher | Accepted mutation, exit or changed files |
| Command exit receipt | Result of that exact process operation | Success of the user's larger assignment |
| Provider Send/Run accepted | A bound submitted turn | Paired final answer or no earlier tool effects |
| Visible completion controls | Structural browser evidence | Correct final answer without lineage/body proof |
| Archived final | Locally retained result | Host displayed it, committed code or passed tests |
| Missing owner or descriptor | A failed observation or absence at one boundary | Safe replay, process exit or permission to remove files |

A scope fingerprint is a correlation signal, not proof of account identity.

For a failed Web ask, run `tela diagnostics inspect --ref <diagnosticRef>`
when the CLI provides a reference. Use the report's `request_fingerprint`
with `tela diagnostics activity --at <incident-time> --minutes 30 --operation <fingerprint>`
to find the matching broker and browser events. For a submitted ask, the
same query also accepts the first 24 hex characters of the SHA-256 digest
of its receipt's turn ID. If the observer stops before returning a result,
check the saved turn before attempting another submission.

RPC sequence numbers are not globally unique. A report about an external
host rejection can precede all Tela callbacks; local instrumentation cannot
invent that missing receipt. Use tool-review-blocked and actual report
origin for such a report.

## Local MCP and Remote triage

For local MCP, start with:

~~~sh
tela bootstrap-status
tela chat roots
tela local-mcp doctor
tela local-mcp probe
~~~

Pass the same permission flag as the configured host. Doctor checks install,
service, saved/applied folder policy and capability catalog. Probe launches
the actual installed stdio command with a standard client. A successful
probe does not exercise the external host's account/UI permissions.

| Symptom | Check first |
| --- | --- |
| No tools | Exact running Chat, applied approved roots, permission subset |
| Host refuses registration | Absolute executable and args, host's supported transport/consent |
| Saved folder not usable | Whether the new policy is applied, then explicit apply-roots |
| Tool result missing | Exact operation status or safe affected-resource observation |
| Local start refused | Explicit stop intent, verified installed receipt and service ownership |
| Remote tools unavailable | Remote policy, Gateway status, listener, OAuth consent and route |
| Remote access on but host unreachable | External route/DNS/TLS, metadata paths, host registration |
| Remote disabled but route still visible | Local listener and exact route states; external route may remain |
| Local and Remote show different tool parameters | Host-cached `tools/list` registration after an upgrade; verify live probe, then reload/reconnect the host |

Read current observations before restarting anything. In Remote's case:

~~~sh
tela remote-mcp status
tela ingress status --public
~~~

The public ingress probe is distinct from the local state and does not grant
authority to change configuration. The full CLI exposes the public probe;
use the Remote status and supported host probe on the Chat edition.
See [Remote MCP and OAuth](remote-mcp-access.md#local-management-interface)
for admission, listener and route interpretation.

Intentional policy block (remote-mcp-tools-paused) is not a network outage.
If Tailscale is unavailable, inspect the owned route and backend state without
resetting the rest of the user's Serve/Funnel installation. External DNS,
TLS or public-host availability can differ from the healthy local backend.

For public MCP failures, distinguish discovery and actual invocation.
Transport, authentication/admission, Chat readiness, schema filtering and
dispatch can each reject at a different stage. A standard MCP session
already initialized before Remote Off does not bypass admission.

### Chat dispatch evidence

`chat_capability_dispatch_received` is emitted only after a supported effectful
Chat capability (`exec_command`, `apply_patch`, `write_stdin`) enters its service
dispatcher. The event contains a fixed capability name and, when safely
available, a workspace fingerprint; never the command, patch, input or path.
It is **not** evidence that the operation was accepted, executed or committed.
Use existing process operation/status and workspace diff evidence for those
claims. Its absence alone proves nothing when diagnostic transport or retention is unknown.
Failed `apply_patch` calls additionally retain the exact error and file-action
headers only in existing opt-in private failure capture. The full patch is not
copied; exception text can still contain source fragments and remains private. This distinguishes workspace-relative path errors from hunk failures
without placing paths or source text in the ordinary diagnostic log.


### Local command recovery

Retain the returned workspace and operation identity. For potentially
effectful commands choose the operation ID before the first invocation.
If a response is lost, use the same workspace with list_processes or
process_status. A new ID means a new operation.

A practical sequence:

1. Check the exact operation receipt; do not use a different workspace
   or repeat the shell command to reconstruct output.
2. While live (`running`), note that `ioAvailable=false` only means stdin
   is closed (normal for noninteractive commands), not that output is
   unreadable. Call `write_stdin` with `chars` omitted to wait and collect
   incremental output (may consume buffered output), or call `process_status`
   with optional `wait_ms` (0–12,000, observer-only) for non-consuming
   reconciliation without temporary redirect files or sleep loops.
3. If terminal (`exited`/`signaled`), inspect exit/signal and pass
   `include_output=true` (with optional `max_output_tokens`) to `process_status`
   to read the HMAC-verified retained merged stdout/stderr tail and check
   `outputTruncated`. Verify the affected files, Git state or other actual effects.
4. If acceptance or terminal evidence is unknown, preserve the reservation
   and report the ambiguity. A technical refusal before acceptance is
   different; a verified alternative route may continue the same goal.
5. A caller timeout does not authorize cancellation or a second operation.
   Use the exact live owner for any explicitly requested interrupt.

The service retains bounded command state. In the current process manager:

| Bound | Value |
| --- | --- |
| Hot operation reservations | 1,024 and a separate 1 MiB store limit |
| Authenticated completed archive | 50,000 receipts |
| Terminal receipt window | 24 hours |
| Retained process output | 512 KiB |
| Per-call yield / status wait | Up to 12 seconds |

These are engineering storage/observation limits, not maximum task durations.
Completion receipts can move out of the hot store. Protected unresolved
operations are not evicted to admit new work. Capacity reports describe
current admission outlook, not proof of successful disk archival or future
command acceptance. A terminal receipt's expiration is not proof that
the requested effect never occurred.

Use process diagnostics to locate the first abnormal storage, spawn,
observation or settlement boundary:

| Event | Interpretation |
| --- | --- |
| process_spawn_failed | Spawn failed at the observed owner boundary; fixed error category |
| process_started | Local process start, not completion |
| process_wait_started / process_wait_completed | An observation interval, not necessarily execution end |
| process_wait_failed | Local observation failure; actual execution may continue |
| process_settled | Local terminal observation for the exact process |
| process_state_storage_failed | Durable registry write failed; do not infer that a command was not started |
| process_result_retention_failed | Output persistence problem; not task replay authority |
| process_completion_archive_failed | Terminal receipt could not be archived safely |
| process_retirement_failed | Cleanup/retirement failed; keep ownership evidence |
| process_capacity_rejected | New reservation not admitted at current capacity |

A Windows file flush is not a POSIX directory synchronization guarantee.
Do not claim power-loss durability from a process-crash fixture.

## Web observation and recovery

Use the commands in [Web delegation](multi-provider-web-delegation.md) to
inspect the current provider session, not an unrelated official Desktop chat.

~~~sh
tela web capacity
tela web sessions --provider chatgpt --slot 1
tela web transcripts --session SESSION_ID
tela web tasks --slot 1
~~~

Capacity does not start Electron or test login/provider quota.
Before updating, `tela web capacity --wait-idle` waits for broker retirement.
Close inspection windows when finished. A historical running transcript alone
does not indicate an occupied slot. The updater still checks for active jobs.

A task may have a durable Task ID even if transcript persistence failed. Check the owning slot.
For an unresolved ChatGPT turn use the documented empty-stdin reconciliation;
for a Gemini Task use its original Task ID and observe without follow-up.

| Boundary | Next action |
| --- | --- |
| Provider/model/effort/connector refused before submission | Fix the specific verified selection or configuration |
| Existing unrelated draft | Preserve it unless owner explicitly permits replacement |
| Local profile capacity | Wait for existing owner; do not move the task to another slot automatically |
| Unconfirmed Send/Run | Preserve the exact receipt; no automatic replay |
| Waiting for approval | Review the owned approval window; no fabricated consent |
| Browser observer unavailable | Check saved session/Task and existing local tool effects |
| Provider terminal failure | Inspect prior effects; do not infer provider cause from elapsed time |
| Answer locally saved but response lost | Read the exact transcript or recover the Task |
| Manual inspection completed | Close window, then use read-only reconciliation where supported |

### Profile authentication

Web auth probes record only outcome, bounded reason class, HTTP status and duration. The Electron profile host
records expected user/account field-presence booleans when the response schema is unusable. It also
records main-frame ChatGPT/auth route classes, auth-cookie change/removal cause classes and a fingerprint of the
profile storage generation. Cookie names, values, account identifiers, request headers, URLs and page content are
excluded. Explicit sign-out observations and auth-entry removals retain a coalesced incident timeline. An HTTP
failure stays `unavailable`; only an explicit 401 or unauthenticated session shape is classified signed out.
Ordinary overwrite/insert renewal stays in structural events and does not create a removal incident.
Provider-side revocation reasons and storage changes made outside the observed Electron session remain unknowable.


An explicit sign-out is not the same as an HTTP failure. A profile's local
setup record is not a live connector authorization receipt. Use the existing
interactive setup path only after current work is settled. Do not export
cookies or probe another account to work around an unavailable session.

### Browser network and UI

Accepted requests and observations can be correlated with their exact
surface/lease and document generation. Opening a separate inspection
window does not authorize a turn or its result.

The renderer records failed XHR/fetch or WebSocket requests and HTTP responses >=400.
An error event remains `renderer_request_failed` even when response headers already supplied
an HTTP status such as 200; this distinguishes a stream aborted after headers from a
completed provider request. Only successful provider-API POST completion is recorded as
`renderer_api_request_completed`; HTTP completion does not prove JavaScript consumption or
semantic stream completion.
Owned provider requests also record passive `renderer_request_sent` and
`renderer_response_started` boundaries with their shared request fingerprint and timestamp.
Only response Content-Type is reduced to `browser_response` (event_stream/json/other/unknown);
other header values are not read. `renderer_surface_bound` links renderer identity to the
observed surface and lease.
`renderer_request_failed` carries the normalized Chromium failure class;
`renderer_http_failed` carries status. Domain/route/resource/method classes and one-way
origin/request fingerprints correlate them without URLs, headers, cookies or payloads.
A shared session listener is released with the last surface; no probes or retries are added.
A persistent page may issue unrelated later requests. JavaScript-only/provider failures may have no corresponding network event.

`web_provider_failure_observed` records the keyed turn, error marker class and body/progress
presence without error prose. Failure detection is independent of answer rendering; authored
content, progress and approval-owned alerts are excluded. Candidate counts distinguish all,
eligible and approval-owned alerts, alongside composer Stop visibility. A visible generic alert outside those regions
is terminal only when generation has stopped, even if an earlier answer or progress shell remains mounted. This proves a
provider UI failure, not its network cause or the outcome of an earlier tool operation.
An owned `Error in message stream` alert follows the same terminal failure path.
Earlier tool effects may already exist. The failure tells the user to inspect the
existing browser, and the same request stays protected against replay.
Progress probes retain only the last structural signature, so unchanged reads are omitted
without suppressing failures after an arbitrary number of earlier transitions.

The ChatGPT provider emits web_public_progress_extraction with structural
phase, completion controls, body availability and length. Controls alone do
not prove completion. web_dom_observation_failed identifies an observation
failure; it does not prove remote cancellation.

For the actual renderer evidence, correlate request fingerprint, time,
surface binding and provider observation. A completed provider API POST is
not proof of JavaScript stream consumption or a paired final. An error
after headers can still be a network failure. A generic provider error
after generation stops is a provider UI outcome, not evidence of its
internal upstream cause. Inspect prior effects separately.

Long waits are not proof of a particular provider time limit, context limit,
quota, owner interruption or automatic retry. Compare the current turn
identity and observation coverage; no response event might mean the observer
has already retired. Record a missing boundary rather than adding a
speculative retry.

### Inspection and approval

An inspection is a separate human-controlled lease. If there is a live job,
inspect is refused with active ownership evidence. A saved unresolved turn
may be viewed with its proven URL after its live observer has ended.

A waiting approval is not an authorized tool invocation. Distinguish
recognized card observation, explicit user or configured automation
decision, actual input dispatch, card clearance, local tool execution
and eventual answer. A card disappearing or a generic OK is not a command
receipt. For an unknown or suspended task, follow the existing session/Task
recovery route.

### Conversation cleanup

Use web cleanup --dry-run to examine local candidates without launching
Electron. The actual deletion path rechecks live ownership before mutation.
An unsupported provider, ambiguous account/route, human continuation or
unverified delete remains a distinct outcome. Do not report deletion from
a click or a missing local archive record.

The authoritative age, eligibility, replacement and verification rules
are in [conversation lifecycle](multi-provider-web-delegation.md#conversation-lifecycle).
Local archive compaction is not provider conversation deletion.

### Conversation title prefixing

New ChatGPT and Gemini conversations record structural prefix diagnostics correlated by request and one-way conversation fingerprints without logging titles, prompts, URLs, conversation IDs, or accounts:

- `web_history_rename_skipped` records why prefixing was not attempted or stopped (such as temporary chat, reused conversation, missing receipt/lease/fence, or already prefixed).
- `web_history_title_observed` records one summary after title observation/settlement (`settle_outcome`, `provisional_kind`, `prefix_state`, title lengths, wait count, duration) without per-poll entries.
- `web_history_mutation_unproven` records the normalized `phase` (`title`, `reveal`, `trigger`, `menu`, `editor`, `readback`), lowercase `reason_class` (such as `timeout`, `aborted`, `pointer_target_changed`, `title_limit`, `ownership_unproven`, `target_ambiguous`), and stage-specific structural evidence (including `trigger_state` with row/link/trigger/menu/dialog counts and clickability classification on trigger failures).
- `web_history_mutation_verified` records the immediate same-DOM sidebar readback (`verification_scope: "immediate_dom_readback"`). The ask does not reopen the conversation to re-verify; a prefix lost later is repaired on the next follow-up.
- `web_history_prefix_observed` records sidebar prefix presence (`present`, `absent`, `unobserved`) only once after verified natural reopen for a follow-up (`follow_up_reopen`) or cleanup (`cleanup_reopen`) by reusing the same read-only history-row title probe (never on hot-path turn snapshots, and never failing open/ask); without extra navigation or background observers. On an eligible Tela-created saved Gemini conversation whose prefix is missing at follow-up completion, Tela performs one bounded repair attempt with the same ownership and input-fencing rules.

## Maintenance and update

Packaged `application-update` workers write payload-free phase events to
`update.diagnostics.jsonl` in the normal logs directory, unless a diagnostic sink
was explicitly supplied. Match `instance_fingerprint` and `action` to follow one
prepare, finish or cancel invocation. Each phase has a start and a timed finish
or failure: signature, payload verification, per-service preparation/stop/resume,
registration changes and recovery. An unfinished phase identifies where a live
worker was last observed; it does not prove the worker failed.

The menu's preparation start/end messages include the caller's overall wait;
worker phase timings exclude launcher-copy and Sparkle-owned replacement time.
Installed verification supplies its already-proven fingerprint; receipt recording
after replacement retains its separate integrity check. Existing byte/age log
retention also runs on the first write from short-lived workers. No polling,
file contents, local paths or raw exception messages are added.


Inspect current activity and the exact recorded transition first. Keep
the original signed source and exact receipt available if recovery needs
them. The plan, ready observation, stop acknowledgement, process exit,
payload verification, registration and restored-instance readiness are
different steps. A running worker's unfinished last phase is not a failure
receipt; a returned CLI process alone is not proof of target restoration.

Use tela diagnostics decisions to inspect recorded Tela-owned UI decision
evidence. An unmatched pending event is not proof a dialog is currently
visible. Do not infer another app's windows from local logs. No unattended
approval or app quit is allowed to clear an uncertain maintenance condition.

Follow [upgrade recovery](upgrade-recovery.md) for explicit resume/cancel
and missing-app source review. Do not delete transition metadata or
force-stop an unverified owner to clear a diagnostic symptom.

## Optional private evidence

Ordinary logs are structural: fixed event names, state changes, durations,
counts and bounded fingerprints. They exclude prompt and answer bodies,
credentials, full URLs, paths, headers and raw exceptions.

When a concrete missing fact requires private evidence, enable capture
explicitly for a bounded reproduction:

~~~sh
tela diagnostics capture-status
tela diagnostics capture --minutes 15
# Reproduce only the authorized case.
tela diagnostics capture --minutes 0
~~~

--mode until-disabled is also supported; use it only for an explicitly
authorized ongoing local diagnosis and turn it off when finished.
Private captures may include DOM, screenshots and failure details.
They stay local, never committed, uploaded or returned in model-facing
tool results. Do not print secret-bearing artifacts for convenience.

An incident's recorded private artifact references are not proof that the
artifacts are still available. The index checks exact owned metadata/payload
pairs and reports current availability separately. An older artifact on
the same scope does not prove capture of a newer incident.

## Storage and retention

Current structural limits from packages/core/src/diagnostic-store.ts:

| Store | Age | Aggregate | Single file |
| --- | --- | --- | --- |
| Structural JSONL logs | 30 days | 32 MiB | 4 MiB segments |
| Incidents | 30 days | 16 MiB | Bounded timelines |
| Private capture | 7 days | 64 MiB | 8 MiB |

Timeline reports retain at most 128 target events; the source analysis
has a 4 MiB tail per source and a 96 MiB scan budget. Report source coverage
and omissions. The limits are upper bounds, not a guarantee that every
30-day event remains available after a burst.

Retention/index updates are event-driven, coalesced across bursts; no
idle housekeeping sampler is required. Repeated equivalent failure
observations can aggregate by structural cause and owner scope while
different causes/manual reports remain distinct. An index is rebuildable;
canonical incidents and exact receipt evidence are authoritative.

Only record useful state transitions or first/changed failure boundaries.
Measure ordinary execution without additional model calls or repeated
capture. Do not turn diagnosis into another execution/recovery engine.

## Local bug reports

For free-text bug reports (what was attempted, command, expected vs. actual output,
result JSON, and optional `diagnosticRef`), use `tela bug report` instead of
`tela diagnostics record`. Reports stay local and private under `diagnostics/reports/`
with bounded retention and best-effort secret redaction; see `tela bug --help`.

## Verification

A source test proves the code path and privacy/ownership fences exercised
by its fixtures. It cannot establish actual provider quota, host rendering,
network reachability or the running user's installed version. Distinguish
the tested revision, environment and observation coverage. Preserve
uncertainty and request an authorized real reproduction only when it is
necessary for the missing boundary.
