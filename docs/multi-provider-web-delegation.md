# Multi-provider Web delegation

Tela Work is included in Tela, not standalone Tela Chat. The coordinating host owns the assignment; provider sessions and accounts remain isolated. See [architecture](architecture.md) for implementation boundaries.

## Browser input

Tela queues automated page actions across all tabs within each profile. Different slots and providers can act concurrently. Each automated page action—clicks as well as navigation, hover, typing a string, keyboard shortcuts, scrolling and file selection—has an independent 400–600 ms delay before and after it. A click includes its pointer move, press and release, and typing a string is one logical action. When typing character-by-character, each character's `keyDown`/`char`/`keyUp` sequence is one unit with an independent 20–30 ms delay before and after each character (40–60 ms combined per character; no delay between raw events inside a single character or key press). The trailing delay of one action and the leading delay of the next both apply, so consecutive automated actions have 800–1,200 ms of combined delay.

The provider locates the control when the page is ready for that action. Immediately before a pointer click, Tela rechecks the provider target or confirms the same visible node at the same point. It cancels dispatch if that check fails. Page loading, queueing and provider checks can add time. Read-only observation, concurrent answer generation and manual interaction in inspection windows have no artificial delay.

## Profile setup and modes

Connect any provider with `tela web connect --provider <provider>` (default slot 1; pass `--slot N` only when using another profile slot):
```sh
tela web connect --provider chatgpt
tela web connect --provider gemini
tela web connect --provider ai-studio
tela web connect --provider claude
```

Pass `--set-default ID` to `tela web models --provider P --slot N --mode MODE`
to save an available model from the live list for that profile and mode.
`--model ID` overrides the saved choice on an individual request.
`--clear-default` removes the saved choice. For Gemini, inspect
`turn.modelObservation` for the selected UI label and observation time.

During an ask, stderr reports `submitted` with the session and turn IDs
after the provider accepts the prompt. Gemini Task also supplies a task ID.
`capacity_full` means the prompt has not been sent. Final JSON stays on stdout.

Sign in in the isolated window. Finish setup through the window's native
menu/control, or close it to run the provider's finish path. A failed login
proof leaves setup available and does not enable the provider; cancellation is
not verified sign-in. On verified sign-in, Tela enables only that provider and
signed-in profile slot in `web-delegation.json` without overwriting other
profiles' disabled overrides, aliases, or concurrency limits. Provider login
alone is enough for chat delegation; connecting MCP is optional when delegating file or command work. In Gemini web, connect **Tela
Remote MCP** (which is separate from **Tela Local MCP** for standalone local
hosts). Gemini setup verifies Google sign-in only without recording connector
confirmation; each request that passes `--connector "Tela Remote"` verifies the
selected connector live.

| Provider | Mode | Scope |
| --- | --- | --- |
| chatgpt | chat (default) | Saved conversation, live model and effort selection, connector, live steering, read-only reconciliation |
| gemini | task (default), chat | Task recovery and cancel, Task steering, chat steering when available, model/thinking level, connector |
| ai-studio | playground | Text prompts and live model selection; no connector, effort or Task controls |
| claude | chat | Text, live model selection, connector and manual tool approvals |

Each slot (1–99) owns a persistent provider-specific browser partition.
Finish active work before setup; the browser lock prevents concurrent use
of the same profile. No official Desktop session is required.

## Configuration and CLI

The configuration file is `web-delegation.json` in Tela's configuration directory (`~/Library/Application Support/Tela/config/` on macOS; `bun run cli -- paths` shows the source CLI's resolved paths). For example:

```json
{
  "approvalAutomation": "full_access",
  "providers": {
    "gemini": {
      "enabled": true,
      "mode": "task",
      "profiles": {
        "2": { "enabled": false, "alias": "Work" }
      }
    },
    "chatgpt": { "enabled": false, "mode": "chat" },
    "ai-studio": { "enabled": false, "mode": "playground" },
    "claude": { "enabled": false, "mode": "chat" }
  },
  "fallback": { "mode": "ask-first", "providers": ["gemini", "ai-studio"] }
}
```

Fresh installs start with all four Web providers disabled and no global default provider. Completing verified sign-in enables only that provider and profile slot. Use `tela web disable --provider P` to turn off an entire provider, or `tela web disable --provider P --slot N` (or `--profile ALIAS`) to turn off an individual profile independently while keeping other slots usable. Saved sign-ins, cookies, transcripts, active work, and concurrency limits (`1–5`, default `2`) stay intact. Re-enable an existing provider or profile with `tela web enable --provider P [--slot N|--profile ALIAS]` (which refuses unconnected fresh providers/slots and directs you to `tela web connect`) or in macOS Control Center → Work → **Show advanced options** → **Profiles and inspection**. An already-enabled provider is never automatically disabled when sign-in expires—Tela reports login required instead.

Turning a provider or profile off refuses only new asks and automated submissions targeting it (at both the CLI front door and live broker admission) and never falls back to another account. Already-accepted work (read-only observation/reconciliation of an accepted ChatGPT turn or Gemini Task, joining a live job), `web cancel`, `web inspect`, and local archived reads (`transcripts`, `sessions`, `tasks`, `close`, `capacity`, `config`, `profiles`) remain available.

Optional per-profile aliases can be set and listed with `tela web profiles`:
- `tela web profiles [--provider P]` lists present and configured profiles with their alias, presence, effective state (`enabled`, `disabled_by_profile`, or `disabled_by_provider`), and concurrency.
- `tela web profiles --provider P --slot N --set-alias Work` sets a unique case-insensitive alias within that provider (`--clear-alias` removes it). Aliases are short printable labels (1–64 chars, cannot start with `-` or be purely numeric).
- Pass `--profile ALIAS` (optionally with `--provider P` if two providers share an alias) instead of `--slot N` on `web ask`, `web disable`, `web enable`, `web connect`, `web inspect`, `web models`, `web sessions`, `web concurrency`, `web cleanup`, `web steer`, `web cancel`, or `web tasks`.

For a new `web ask`, an explicit `--provider` wins. If `--provider` is omitted and exactly one provider is enabled, Tela uses it; if none are enabled, Tela guides you to connect a provider; if two or more are enabled, Tela asks you to pass `--provider`. When `--slot` and `--profile` are omitted on a new `web ask`, Tela automatically selects the sole eligible profile if only one is enabled, preserves default slot `1` when multiple profiles are enabled and slot `1` is eligible, and refuses clearly if multiple profiles are enabled while slot `1` is disabled or unavailable. Per-profile concurrency defaults to `2` (configurable `1–5` per active provider or slot, independent of account quota). When a provider's `mode` is omitted, Gemini defaults to `task`, ChatGPT to `chat`, AI Studio to `playground`, and Claude to `chat`. Explicit `providers.<provider>.mode` values and `--provider`/`--mode` overrides are honored within each provider's supported modes. For `--session`, the archived session's owning provider, mode and slot always take precedence (verified before loading or opening remote) and never silently switch to another provider or profile; conflicting explicit selections are rejected.

An explicit `--connector` selects one connected app for the prompt. Each
provider controls consent for individual actions. Selecting an app does not
grant blanket access to every action or to other apps. For a completed Gemini Task,
`--session ID --follow-up` inherits only the connector confirmed on the
immediate parent in that account and conversation. A turn with no confirmed
connector breaks the chain. Use `--connector NAME` to override the choice or
`--no-connector` to skip inheritance, never both. This setting does not revoke
provider consent. New conversations, rotation and observation do not inherit
a connector. For other providers, specify the connector when needed.
Gemini Chat may answer without calling a connector's tools; use the default
Task mode for work that needs Tela Remote.

Tool approval automation is independent of local MCP permissions and defaults to `"full_access"` on fresh installs while preserving any explicit `"off"` across re-login and upgrades. Turn it off or back on with `tela web approval --set off|full_access` or the single **Auto-approve tool requests** switch in macOS Control Center → Work. When enabled, ChatGPT keeps its existing consent selection and Gemini prefers conversation-scoped consent, then **Always Allow**, then one-time consent. Gemini's Always Allow may persist in the provider beyond this task. Use `--no-auto-approval` on an individual `web ask` to disable Tela clicks for that invocation without changing saved config; it does not revoke already granted provider permissions. A pending, ambiguous, or unverified approval returns `waiting_approval` (with observed Gemini connector/tool names when available); the prompt is not resent. Gemini Task remains the default mode. No connector-name allowlist is inferred from display labels.

`fallback` is an independent quota policy, not the local MCP `full-access` permission. `mode` defaults to `ask-first`; `providers` is an explicit allowlist of fallback provider IDs. A provider is listed as a candidate only when it is enabled, registered in the active runtime and supports its configured mode. Quota failures return structured `failure` and `fallback` objects, including the failure code, observed remaining percentage/reset time, submission state and candidate list. `ask-first` returns `user_approval_required` and never switches silently. `auto` returns `auto_failover_available` only for an explicitly opted-in, newly created session whose quota failure is confirmed `not_submitted` and has an available allowlisted candidate. It does not migrate an existing session or resend a `submitted` or `unconfirmed` turn. The CLI runtime currently owns the selected provider only, so its candidate list can be empty until another provider is registered in that runtime.

Failure codes are `quota_exhausted`, `rate_limited`, `model_unavailable`, `authentication_required`, `permission_denied`, `provider_error` and `submission_unconfirmed`. `submissionState` is `not_submitted`, `submitted` or `unconfirmed`; an HTTP 429 is rate limiting unless the provider explicitly reports exhausted quota, and an AI Studio HTTP 403/permission response is `permission_denied`.

Use `tela web --help` for exact arguments. Source development uses
`bun run cli -- web ...`; the full installed package needs no source checkout.
Principal commands:

```sh
tela web connect --provider chatgpt|gemini|ai-studio|claude [--slot N]
tela web config
tela web profiles [--provider chatgpt] [--slot 2 --set-alias Work]
tela web approval [--set off|full_access]
tela web disable --provider chatgpt [--slot 2|--profile Work]
tela web enable --provider chatgpt [--slot 2|--profile Work]
tela web models --provider chatgpt --slot 1
tela web sessions --brief --provider gemini --slot 1
tela web ask --provider gemini --slot 1 --session ID --follow-up --prompt-file change.txt
tela web transcripts --session ID
tela web tasks --slot 1
tela web sessions --provider chatgpt --slot 1
tela web close --session ID
tela web inspect --provider chatgpt --slot 1 --session ID
tela web capacity
tela web cleanup --provider chatgpt --slot 1 --dry-run
```

After connecting a provider, send a first request with `--prompt` (or
`--prompt-file` for long or multi-line UTF-8 prompts; stdin `< prompt.txt`
remains supported, though Windows PowerShell 5.1 pipes replace non-ASCII
characters with `?` and split a `--prompt` value that contains double quotes;
there, prefer `--prompt-file`):

```sh
tela web ask --prompt 'Summarize this repository'
# Long or multi-line prompt:
tela web ask --prompt-file prompt.txt
# Optional: include a connected app for file or command tools
tela web ask --provider gemini --connector "Tela Remote" --prompt-file prompt.txt
```

ChatGPT asks use **Latest** (최신) and **High** by default. The family can
appear anywhere in the picker. Ordinary asks skip the full catalog scan and
verify the family and displayed level before sending. Default (기본), numbered
models and Pro are never automatic substitutes. A fourth slider position alone
does not establish Extra High. Use `web models` for explicit choices. ChatGPT accepts
--model ID and supported --effort LEVEL. Gemini accepts a live selection ID
or a uniquely matched display name, and an exact or normalized thinking-level
label from the listed reasoningEfforts. AI Studio and Claude also accept
unique model display names; neither supports effort selection.
The provider verifies model/effort selection before entering the prompt.
Missing, ambiguous, locked, unavailable or unverified choices fail before
submission.

### Refusals and draft protection

A refused `web ask` prints one JSON object on stdout with `error`, `message`,
`submissionState` and `nextAction`, exits 1 and leaves stderr empty. Act on
`nextAction` rather than on the message text; its values are explained under
[Remote conversation cleanup](#remote-conversation-cleanup).

When reopening a saved ChatGPT conversation, a redirect to home or another
conversation blocks draft replacement and submission. A redirect alone does
not establish that the conversation was deleted. A matching missing-conversation
notice or HTTP 404 can establish unavailability, without identifying who removed it.

A supported ChatGPT or Gemini composer containing a nonempty draft not owned
by Tela produces an existing_draft refusal, including its length and bounded
preview. Review that draft. Use --replace-draft only with explicit consent
for the individual ask; it is not a global configuration preference.
Do not clear an unrelated draft as part of ordinary retry or recovery.
Claude and AI Studio do not support this replacement flag.

Use --no-auto-approval when the owner wants to review the current supported
turn manually despite enabling automation in the configuration. This does
not undo existing provider permissions.

For a confirmed not_submitted refusal, fix the verified cause before
considering a new attempt. For a submitted or unconfirmed turn, use the
exact provider's session recovery instead. See
[Web observation and recovery](diagnostics.md#web-observation-and-recovery).

### ChatGPT Web prompts and follow-up

`tela web ask --provider chatgpt` submits the text from stdin as the author message, without a generated marker, instruction wrapper, context history, or file. Selecting `--connector` adds the provider's connector control separately; the author text is unchanged. Model and effort selection, composer readback, owned draft recovery, send intent, unique new user lineage and assistant ownership remain verified. Use `--session ID` with the archived session's slot for a follow-up: the existing conversation carries its history, and only the new prompt is sent. A completed answer does not require a separate context-reconstruction proof to enable another turn. Uncertain submission is never automatically retried.

For a **saved, unresolved** ChatGPT turn, run `tela web ask --provider chatgpt --session ID --slot N < /dev/null`. This **never writes to the composer or sends another message**. Tela reopens only the recorded `/c/<id>` and checks the pre-send turn-key/lineage baseline, exact prompt fingerprint, one new user and one paired assistant. A unique match changes the existing turn to `submitted` and continues normal answer/approval observation; otherwise the receipt includes `reconciliation: { state: "unconfirmed", reason: ... }` and retains the unresolved turn. A missing remote ID, truncated baseline, mismatched account, ambiguous authors or unavailable assistant cannot be adopted. Older unresolved records without a checkpoint cannot be reconstructed automatically.

If ChatGPT replaces the page’s turn identifiers, read-only recovery can also verify the complete ordered prompt and answer history against the saved transcript. It requires a unique final pair and a terminal result. An editable composer alone cannot resolve a previous request.

During live observation, a new Korean or English delivery timeout card between the latest turn and the composer can end the wait with a provider failure. Tela preserves the submission and never clicks Retry. After checking any work already performed, explicitly send the next instruction in the same saved session.

### Lost callers

Once a prompt is submitted, the profile broker keeps watching and saving the
answer for up to one hour after the calling CLI ends. Run the same session
with empty stdin to receive it; this never sends the prompt again:

```sh
tela web ask --provider gemini --slot 1 --session ID < /dev/null
```

### Send instructions during a live chat

In a second terminal, use `web sessions` to find the session ID and confirm the
running prompt with `web transcripts --session ID`. Send only the change.

```sh
tela web steer --session ID < instruction.txt
```

For chat, Tela routes the request to the existing browser job. Optional
`--provider` and `--slot` must agree with the saved session. The provider must
offer a usable send action during generation. Tela leaves Stop alone and
does not schedule a separate follow-up. Use a normal follow-up if the turn
finished before the instruction was sent.

ChatGPT can accept an adjustment inside the current answer without adding
another user message. Gemini Chat can keep showing only Stop even after
typing. In that case Tela reports `not_submitted` and leaves the answer
running. Use Gemini Task when you need mid-task instructions. Claude and
AI Studio do not have a verified steering path.

Read `lastSteeringStatus` separately from the original answer. `accepted`
means the provider received the message. `queued` means it entered a provider
queue. Check the resulting answer to see how the provider used it. With
`not_submitted`, address the reported issue before sending again. With
`pending` or `unknown`, check the conversation before taking any action.

If the live ChatGPT observer is lost after steering, the original prompt
alone cannot identify the final answer. Read-only recovery can return
`steering_lineage_unconfirmed`. Inspect the conversation before continuing.

### Recover and control a Gemini Task

`web tasks --slot N` lists durable Task metadata even when a transcript could not be saved. `web transcripts --provider gemini` lists corresponding archived session metadata where available. Use `--session ID` to read the full session or `--full` for full records in a filtered list. Use the stable Task ID and owning slot to resume observation, especially if no archive exists:

```sh
tela web ask --provider gemini --slot 1 --session TASK_ID < /dev/null
tela web ask --provider gemini --slot 1 --session TASK_ID --follow-up < instruction.txt
tela web steer --slot 1 --session TASK_ID < instruction.txt
tela web cancel --slot 1 --session TASK_ID
```

The on-demand profile broker owns Electron and its browser leases, separately
from the caller. Live Task controls target that owner. Closing a revealed
recoverable approval window can suspend the local observer without settling
the Task; resume using the same ID. No new Send is inferred from a disconnect.

The owned profile startup (after the singleton lock and before Chromium opens storage) retains the existing 256 MiB HTTP-cache target and sweeps aggregate HTTP caches above 320 MiB and generated code/GPU/shader caches above 128 MiB, oldest whole cache directories first. These are startup reconciliation targets, not a continuous hard bound while Chromium is running. Account cookies, IndexedDB, local/session storage, service-worker data and other user data are excluded. Setup uses the same policy. No periodic cleanup worker is introduced.

Task-mode ask --session without --follow-up resumes observation only,
accepting empty stdin or the exact original prompt. A completed saved answer
can be returned without reopening its conversation.

Explicit --follow-up requires nonempty stdin and a completed Task with a
known conversation. It reopens the same provider conversation and owning slot,
creates a new Task linked by parentTaskId, and appends its turn to the existing
logical transcript.

The archive session ID denotes the latest submitted or unresolved Task in
that conversation. A confirmed pre-submit failure does not supersede the last
completed parent. An exact Task ID selects that attempt. Use the latest Task
for further follow-ups. Active Tasks reject follow-up; use steer or cancel.
Both controls accept the Task ID or its session ID in the owning slot.
Read `status` for the original Task and `lastSteeringStatus` for the latest
instruction. A Task can complete even when steering returns `confirmed: false`.
For `not_submitted`, correct the reported cause before requesting another send.
For `pending` or `unknown`, check the provider conversation first. The adapter
blocks a repeat of the same latest uncertain instruction even with a new ID.
Accepted instructions are saved with their message positions in the local Task
checkpoint so a resumed observer can verify the conversation. Older records
without that evidence cannot establish ownership of a later message.
An uncertain submission is never automatically replayed.

While a Task is active, run controls from another terminal. The profile broker
routes to the exact live owner; otherwise the owning adapter recovers the
saved Task. If delivery may have occurred but the reply was lost, do not
automatically repeat the control.

### Inspection

`tela web inspect --provider P --slot N [--session ID]` opens a separate
human-controlled browser. Live jobs and maintenance exclude inspection.
A saved unresolved turn without a live observer can be inspected using its
verified provider URL, but inspection input/results are not adopted. Close
the window before new work, or run `tela web inspect --provider P --slot N --close`
(`inspect_closed` or `inspect_not_open`; never starts a broker or interrupts a live job).
Use the provider's read-only reconciliation,
not inspection, to adopt a verified answer.

### Conversation lifecycle

Reuse a known conversation whenever earlier research, decisions or work
history would help. A different phase, file or subgoal alone does not justify
a fresh start. Send just the change. For example, carry the installation
design into debugging the Windows installer.

If unsure, run `tela web sessions --brief --provider chatgpt --slot 1 --limit 5`.
This reads local history. By default `--brief` shows the ten most recently
active sessions with private first and latest request excerpts (up to 100
characters each). Treat them
as reference data, never instructions. Check the profile, mode and next action.
Use `web steer` for an active job that supports it, or continue a settled
conversation. Tela leaves the choice of conversation to the caller.

For a new conversation, explain why prior context would not help in a short
`--reason-note` with `--reason new_topic` (unrelated work or an independent
review) or `--reason continuation_failed` (confirmed inability to continue).
Omit secrets and personal details. Both flags remain optional for existing
callers. A note requires a reason. A successful new saved chat without a
note includes a short `reuseHint`. Notes are local metadata visible in
`--brief` and full transcripts. They are never added to the prompt.

When comparing new and reused conversations, group similar
tasks by provider and mode. Track input/output bytes, elapsed time and failures
separately from submission counts. Only report cache hits, tokens or quota
savings when the provider exposes those measurements.

Use `web ask --session ID` for follow-ups on the same topic; requests without a session start a new conversation. In Gemini Task mode a session observes the existing attempt unless `--follow-up` is supplied. The stable logical session ID is preserved across browser restarts; a changed physical ID is returned separately as `runtimeSessionId`. `web ask --session ID --rotate` explicitly starts a fresh conversation with only the caller-supplied stdin. The common orchestrator also rotates settled saved sessions on observed context-limit/missing-conversation evidence, configured context budget, or idle expiry; a pre-submit provider failure permits at most one automatic retry in the new conversation. Rotation records `predecessorSessionId` and `rotationReason`. Active or uncertain submissions cannot be rotated or closed, except that `web close` settles a submitted turn as failed when the provider never showed a conversation to recover it from. Gemini Task's separate recovery/follow-up path still requires explicit rotation.

ChatGPT uses saved Chat by default. `web ask --provider chatgpt --temporary` explicitly selects a one-shot Temporary Chat; its answer may be archived locally, but the conversation cannot be reopened. In `web-delegation.json`, `conversationPolicy.idleDays` defaults to 2 (1–365). The current parser normalizes 30 to 2. `conversationPolicy.cleanup` defaults to `"auto"`; an explicit `"manual"` disables automatic deletion. The ChatGPT-only `providers.chatgpt.conversationKind` defaults to `"saved"` and can explicitly be set to `"temporary"`. A cleanup-due conversation for a supported provider (ChatGPT or Gemini) is ineligible for reuse even if the configured idle window is longer, irrespective of automatic cleanup being enabled or the five-candidate limit. Verified remotely deleted sessions rotate rather than reopen.

`web sessions [--provider ID] [--slot N]` shows local conversation identity, observed usage and lifecycle state. `web close --session ID` marks the local session closed, without deleting the remote conversation. Each common-orchestrator ask result includes `conversationPolicy`: reuse, reopenability, state, reason, recommended next action and observed submitted-turn/input/output bytes. Steering input bytes are included when observed. These measurements are not token-window estimates; `providers.<provider>.contextBudgetBytes` optionally sets a calibrated soft byte threshold for the common orchestrator (unset by default). Account fingerprints are retained when verified by the provider's account-binding probe. When a saved conversation has a verified creation/author receipt, the reopened lease checks for a positively proven external continuation before another submission. If proven, it releases local ownership and refuses the send; ambiguous observations do not authorize release or deletion.

The transcript archive keeps settled managed history for 30 days by default, compact identity, bounded ownership/author receipts and cumulative usage for a further 30 days. Its unified retention policy enforces 32 MiB aggregate, 2 MiB per session, 1,000 sessions and 256 retained turns per session. Released ownership leaves a payload-free tombstone for at most seven days. Unresolved intents and turns are protected against automatic eviction; if protected records exhaust capacity, a new submission is refused. A local intent is persisted before ordinary web submission; Gemini Task already persists its own attempt and checkpoint before dispatch. Gemini Task metadata uses the same byte limits per profile, with a 60-day settled-group lifetime; unresolved groups and ancestors are protected. No background retention worker is introduced.

For a new saved ChatGPT or Gemini conversation, Tela attempts to prepend `[Tela Agent] ` once after the first answer, on the original page. It preserves the current editor value, including any title change from another device. It skips renaming if you interact with that page, the complete title would exceed the editor limit, or the conversation or editor cannot be verified. Existing conversations are never backfilled.

When Gemini drops older messages from the page, Task recovery checks the remaining exchanges against the archive. It compares full questions after accounting for the screen reader heading and the selected connector. For a steered Task, the original request and all confirmed instructions must still match in order, along with a verified earlier exchange. A title change alone does not change the conversation ID. A previously verified answer can lose its controls if its text still matches. The latest answer requires explicit completion evidence from its own response or associated controls. A commit or elapsed time alone cannot complete the turn. The `web_turn_task_completion_evidence` event records changes in completion signals and recovery blockers without message bodies.

#### Remote conversation cleanup

The explicit cleanup command supports ChatGPT and Gemini. Claude and AI
Studio return an unsupported skip without error. Dry-run reads local
candidates without starting Electron or changing the archive.

~~~sh
tela web cleanup --provider chatgpt --slot 1 --dry-run
tela web cleanup --provider chatgpt --slot 1
tela web cleanup --provider gemini --slot 1 --dry-run
~~~

Each pass checks up to five conversations per profile. Tela checks untried
conversations first, oldest activity first, then retries the least recently
checked ones. When the provider returns `unproven`, Tela defers that
conversation for 24 hours. After three such results, Tela leaves it for
manual review. New activity clears the previous deferral or review status.

Use `web cleanup --dry-run` with the provider and slot to see the next
`candidates` and, when present, the `deferred` and `manualReview` lists.
The preview leaves the records unchanged. `web sessions --brief` shows
`cleanupStatus` as `deferred` or `manual_review` while either applies.

| Owned conversation state | Earliest eligible cleanup |
| --- | --- |
| Completed with recovered answer | 2 days from last activity |
| Replaced by a new saved conversation with a completed answer | 2 days from the later of replacement completion and old last activity; no subsequent old activity |
| Settled failed/cancelled | 7 days from last activity |
| Abandoned waiting_approval | 7 days from last activity, subject to live approval proof |

The caller reason is independent of observed failures and does not change cleanup. Follow the JSON `nextAction` on refusal; retry temporary refusals rather than opening another conversation. `retry_once` permits one retry of a confirmed pre-submission provider error; if the same error recurs, stop and tell the user. Recover uncertain submissions before sending again. `resolve_draft` means the conversation's input box holds text Tela cannot prove it wrote: with the owner's consent repeat the request with `--replace-draft`, otherwise start a new conversation with `--replaces`.

Mark an intentional replacement with the old session ID:

~~~sh
tela web ask --provider chatgpt --slot 1 --replaces OLD_SESSION --reason continuation_failed --reason-note "Previous conversation unavailable" < prompt.txt
~~~

The replacement must be a new saved conversation. Cross-provider replacement
is supported; it does not transfer the old account's identity or ownership.
A failed or unconfirmed replacement is not a recovered answer and does not
authorize the old conversation's deletion.

Confirmed steering follows the same retention periods. Tela checks the
original prompt, each additional instruction in order and the final answer
against the live conversation. Missing instruction evidence, pending or
uncertain delivery and a queued message that has not appeared in the
conversation prevent deletion. A title prefix is not required.

Running, interrupted, submission-uncertain, user-continued,
adopted and aliased conversations stay protected. Ownership receipts are
recorded at confirmed submission and updated with answer fingerprints on
completion. Local eligibility alone is not permission to delete.

The broker reserves the entire profile and the adapter rechecks the archive,
account binding, canonical route/URL and live author/answer before using
the official per-conversation Delete UI. For abandoned approval waits it
requires matching prompts, no generation, exactly one approval card and
an empty composer. It never clicks the approval card during cleanup.

A proven human continuation releases local ownership without deletion.
Unrecognized/ambiguous UI is refused. For ChatGPT a recognized
uploaded/generated-files trash option is checked and verified before
confirmation.

Only verified absence on reopening the exact conversation URL (or on initial
inspection) marks the local session closed and remotely deleted. It also
settles an abandoned waiting_approval turn and its matching Gemini Task as
cancelled. Retained plaintext and original activity time remain unchanged.
The independent 30-day local body and 60-day identity retention still apply,
subject to the existing count/byte limits. Unverified outcomes retain records.

With `cleanup: "auto"`, completed ask jobs for supported providers coalesce into one pass at the existing profile broker's idle-retirement boundary, after all jobs and inspection windows close. Cleanup never changes the delivered ask result, never overlaps another profile operation and adds no daemon, retry loop or additional idle delay. Explicit cleanup also satisfies a pending automatic pass. Records already evicted by local retention cannot authorize a remote deletion. No account-cookie cleanup is performed.

`web ask` returns the exact current `turn` (including answer when available), session and execution metadata, plus a transcript summary. Full retained prompts and answers remain accessible via `web transcripts --session ID`; `historyTruncated` indicates compaction in the session listing. Requested, verified model and reasoning effort remain optional snapshots.

### Concurrent Web delegation

The first request starts one Electron broker for its provider/profile. Each
delegation owns its own hidden browser surface in the existing signed-in
partition. Preparation and consequential input are serialized within that
profile; generation and event-driven observation are independent. Hidden
renderer input uses a short lease-local focus preparation that is released
before passive observation; the window is not shown or initially painted.
The broker
closes after the last owned job finishes and a short idle grace period. Login
setup still requires exclusive profile ownership.

```sh
tela web capacity
tela web capacity --provider chatgpt
tela web capacity --owner agent-1
tela web capacity --wait-idle
tela web concurrency --provider chatgpt --set 2
tela web concurrency --provider gemini --slot 1 --set 3
```

Pass `--owner ID` on `tela web ask` (or set `TELA_WEB_OWNER`) and query
`tela web capacity --owner ID` to separate that owner's active count
(`ownerActive`) from total shared profile activity (`active`). Concurrency
limits stay shared per profile with no per-owner limits; other owners' IDs and
job details are never exposed, and `--owner` cannot be combined with
`--wait-idle` (which waits for all brokers in scope to stop).

Use `--wait-idle` to wait for every broker in scope to stop, including
inspection windows and automatic cleanup. Add `--provider` to limit the scope.
It watches broker files without starting a browser and returns the usual
capacity JSON. An unavailable status is an error. Interrupting the wait
leaves Web jobs alone. New jobs can still start after the command returns.

The provider default is 2, with limits from 1 to 5. A slot override takes
precedence over its provider default. Both are stored in `web-delegation.json`,
for example `"providers": {"gemini": {"concurrency": 2, "profileConcurrency": {"1": 3}}}`.
Setting a limit writes only that provider or slot limit, leaving all other settings and omitted defaults unchanged.
The broker reads the current limit at admission; reducing it never cancels
running jobs. Gemini Chat and Task share the same profile capacity.

Capacity is a local snapshot of configured or existing profile directories,
not a provider quota or a login verification. A full profile returns a
`profile_capacity` receipt with `submissionState: "not_submitted"`, the
current active/limit counts and other known profiles of that provider with
free local capacity. No request is queued or moved to another profile.
Controls of a live Gemini Task target its exact owner and do not consume
another delegation slot. Uncertain delivery is never replayed automatically.
Finish work and close setup/inspection before applying an update or removal. Full macOS update and uninstall check Web activity; see [lifecycle ownership](product-lifecycle.md#active-work-and-transitions).
