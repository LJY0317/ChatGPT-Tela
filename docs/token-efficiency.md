# Token and model-call efficiency

Minimize total work subject to correct authority, context, recovery and
useful completion. A cheaper incorrect result is not an improvement.

## Reuse current context

Ordinary Web follow-ups use the existing provider conversation and send
only the new caller-supplied message. Do not inject a copy of its whole
history or add a summary request merely to continue a healthy session.

An explicit rotation starts a different conversation with only its supplied
input. Preserve necessary current instructions and the task goal in that
input. It is not an implicit history import or proof that the new provider
knows the earlier conversation.

Reuse the exact workspace and instruction revision when the revision's full
text remains in the caller's context. When it has been lost or changed,
retrieve the instructions again. A matching revision is not a permission
token and does not authorize use of stale context.

The capability contract supports independent bounded reads and read_many
for known files/ranges. Search targeted symbols and use line ranges before
reading entire directories or long logs. Inspect diffs and current state
before reconstructing previous work. A partial search must not be presented
as complete evidence.

For a separate agent, include the concrete assignment and necessary scoped
instructions, not a dump of every previous conversation. Reuse shared
workspace artifacts when their ownership is verified and the recipient can
actually read them.

## Provider calls and admission

Do not make another model call merely because an observer lost its response.
Track pre-submit refusal, accepted turn, unconfirmed submission, terminal
outcome, archive persistence and result delivery separately.

Use the existing Web session or Gemini Task identity to reconcile the exact
attempt. A saved result can be returned from the archive without reopening
the browser. An unconfirmed turn is protected against automatic replay.
An explicit permitted new attempt is different from recovering the old one.

Discover live model and effort choices where necessary, verify the chosen
control before typing, and report unavailable selections. Do not silently
select another provider or increase effort to hide a failed request.

Provider quota failures and local profile capacity are different.
A configured fallback candidate is not an automatic provider switch.
See [Web configuration](multi-provider-web-delegation.md#configuration-and-cli).

## Delegation output and waiting

Do small jobs directly; delegate independent, substantial units. Make one
submission and at most one event-driven wait per meaningful result; never
poll. Send only the assignment, scoped instructions and the exact IDs
needed; the provider conversation already holds earlier history.
`web ask` prints compact metadata for a clean completed turn. Pass
`--answer` when the caller needs the answer in the original call, otherwise
run the printed `retrieve` command once: it reads that one saved turn, not the
whole conversation. An unsaved answer is always included. Uncertain, approval,
failure and attention results are always printed in full.

## Bounded resources

The common Web policy reports observed input/output bytes and turn counts.
An optional configured context-budget threshold is a soft byte limit,
not a measured model token window. Provider token usage and credits are
unknown unless the provider exposes them.

Local conversation retention, remote conversation cleanup and browser
occupancy are distinct. See the
[conversation lifecycle](multi-provider-web-delegation.md#conversation-lifecycle)
for their exact policy. Do not clear cookies, delete an unresolved archive
or retire a live browser to reduce a measurement.

Broker capacity is scoped to provider and profile. Reuse the on-demand
broker, use current capacity metadata and retire leases once their actual
owners settle. No continuous screen capture, background model maintenance
or additional always-running browser is needed for this policy.

Use existing process receipts, bounded output, incremental reads and
diagnostic summaries. A terminal command result can be read without
rerunning the command. Large output can be inspected selectively using
existing files and verified ranges; do not resend all prior terminal
output to every new agent.

## Measure actual work

Measure separate boundaries rather than inferring cost from elapsed time.
For the same representative assignment record, where observable:

| Metric | Meaning |
| --- | --- |
| Provider/model/effort | Actual verified selection, not a default label |
| Submission attempts | Real Send/Run dispatches, including unconfirmed attempts |
| New versus reused conversations | Logical session and verified remote identity |
| Input/output bytes | Observed transmitted and returned text, not billing |
| Tool input/output | Bounded local tool traffic and repeated reads |
| Discovery/setup | Necessary versus repeated login, model or connector observations |
| Recovery | Archive read, re-observation, restored session or actual new submission |
| Browser residency | Profile processes, active leases and post-settlement release |
| Completion | Exact result delivery and verified intended task effects |
| Latency/resources | Wall time, CPU, memory, disk/cache and idle resource use as relevant |

Record what is unavailable. Do not invent provider tokens, cost savings,
reset times, model reasoning or account quota from structural logs.
Compare actual costs only when measured with matching scope and
conditions.

## Standing continuity and efficiency regression gate

Compare current behavior against the last applicable verified baseline.
For an affected execution or context change, cover:

1. A new conversation or first workspace open with the required instructions.
2. A normal follow-up in the same conversation or workspace with no
   duplicated full history/instructions.
3. A changed instruction, model selection or scope requiring a new proof.
4. An explicit rotation or new task with necessary caller-supplied context.
5. A pre-submit refusal with no hidden model call or automatic replay.
6. A lost response after possible acceptance, followed by receipt recovery.
7. A saved completed result returned without unnecessary re-execution.
8. Concurrent work in independent scopes without an incorrect resource
   release or extra provider submission.
9. Settled job retirement and eligible cleanup without a background
   retry loop or deletion of protected work.

Use isolated fixtures for precise counts and control paths. For live
acceptance record actual provider actions and user-visible useful results.
Do not create production prompts simply to populate a metric.
A changed provider or browser adapter needs new evidence at the affected
boundary, not blind repetition of unrelated accepted checks.

Check first-send versus follow-up input, actual model calls, avoided
repeated setup, result retrieval and recovery behavior. An implementation
may improve local overhead without reducing billed tokens; report these
claims separately.

The gate does not grant permission to bypass context or ownership proofs.
When an observation is uncertain, preserving the existing attempt is
more important than an apparent latency improvement.

## Diagnostics and implementation limits

Use the current [diagnostic contracts](diagnostics.md) to obtain bounded
structural evidence. Prefer existing fingerprints and actual state
transitions to raw message capture or continuous polling.
Private material remains local and opt-in.

Keep this contract focused on current independent Web and MCP behavior.
Do not introduce a new model checkpoint pipeline, persistent history
mirror or general-purpose agent scheduler without a demonstrated need.

Review resource use and complexity together with correctness.
Do not assert improved efficiency when the relevant cost was not
measured. Document the smallest reproducible unresolved problem instead.
