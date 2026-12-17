# Refactoring and nonregression guardrails

Prefer the smallest change that resolves the proven problem. Delete
superseded paths, compatibility branches, redundant checks and obsolete
tests before adding another abstraction. Retain tests for distinct,
reachable behavior and safety invariants.

## Select changes by behavior

- Compare a candidate with the current main and its recent corrections.
  A patch-unique commit is not proof of a unique required behavior.
- Classify changes as already implemented, necessary, unproven or harmful.
  Integrate only the necessary behavior into its current owner.
- Identify actual callers before deleting or moving an interface.
  Do not reintroduce the old implementation wholesale to fix one case.
- Keep one writer per physical checkout and preserve unrelated dirty work.
- Do not introduce shims, parallel ownership models or migration tools
  just to support an unneeded removed route.

## Authority and recovery

Use the exact current identity at each boundary: install, service,
workspace, operation, provider, account, slot, session or Task. A
display name, filename, PID or matching text is not an ownership proof.

An uncertain accepted operation is reconciled from its actual effects.
Do not convert a failed observation into a second send, command or
destructive action. A different authorized tool may continue the same
goal after a technical refusal and appropriate effect verification.

Official Desktop and Native work remain independent of Tela.
Keep the Local and Remote MCP authority boundaries distinct.
Do not broaden approved roots, operation scopes, account consent or
provider approval to bypass a failure.

For the relevant implementation rules see:

- [architecture](architecture.md);
- [product lifecycle](product-lifecycle.md) and [upgrade recovery](upgrade-recovery.md);
- [Web execution and cleanup](multi-provider-web-delegation.md);
- [MCP discovery and permissions](chat-capability-discovery.md).

## Evidence-driven improvement

Investigate existing bounded diagnostics before modifying execution.
Identify the first abnormal boundary and distinguish it from later
symptoms. Report unavailable evidence as unknown.

Generalize a verified correction in its existing owner or provider
adapter. Do not special-case an incident ID, account, machine path or
current display label. A new retry, fallback, store or poller needs an
actual unresolved requirement; it must not duplicate existing authority.

For an affected workflow, test normal operation and a conflicting or
uncertain case. Cover downstream consumers of shared logic. Verify both
result delivery and the intended effects; a completed task response does
not establish that all requested work was completed.

A provider page can work for a reason the code does not state. Before
refusing an action that currently succeeds, establish from live evidence what
it actually does and keep a proven path to the same result. Make the fixture
reproduce the live structure; a fixture that only models the assumption
passes while the real page fails. After installing a provider-page change,
ask every affected provider first, including a connector whose name contains
punctuation.

Check admission and retirement, active-work protection, interruption,
lost delivery and restart recovery where the change affects them.
Keep exact receipts until their ownership and outcome are settled.

## Review

For material changes report:

- affected workflows, reproduction and verified behavior;
- actual caller/dependency changes and diff size;
- typecheck, focused tests and broader regressions where affected;
- ownership, active work, persistence and recovery evidence;
- new or removed state, commands, dependencies and automatic work;
- measured latency, model calls, resource usage or context transfer
  when they change; unknown measurements remain unknown.

Use the [efficiency regression gate](token-efficiency.md#standing-continuity-and-efficiency-regression-gate)
for context, reuse and recovery changes.

Passing source tests is not proof of installed or real provider
acceptance. Keep those acceptance levels separate.
Do not reinstall or restart the product without separate authorization.

## Completion

Leave the approved branch in a recoverable state. Record remaining
work and unresolved operations in the appropriate private handoff
without adding a duplicate repository roadmap. Preserve user projects,
conversations, active jobs, credentials and needed rollback resources.

Before integrating, inspect the final diff and confirm that the
implementation has not expanded beyond the requested problem.
See [development and release](agent-workflow.md).
