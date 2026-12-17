# Remaining work and release gates

Track only unmet product requirements here. Completed development records,
historical experiments and per-version measurements belong in Git history.
This roadmap describes acceptance goals, not promises that they are
implemented or verified. Existing scoped acceptance remains valid within
its tested revision and environment.

## P0: independent official Desktop

The official ChatGPT Desktop and Native Codex must work without Tela.
Verify the supported host's real inference and local work with Tela stopped
and after safe Tela removal. Confirm that account login, original
conversations, local files and unowned settings are preserved.

Where an earlier installation still has owned integration settings, use
the exact restoration contract in
[official Desktop independence](official-desktop-provider.md).
Do not change the official application or depend on it being reopened.

Prove that the current release package does not require the official host
to start its local MCP or Web runtime. Do not claim actual installed
independence from a source grep or synthetic test alone.

## P0: installation and lifecycle

Verify both editions on supported target platforms. Use the actual signed
or distributed package rather than an unrelated development checkout.

| Boundary | Required acceptance |
| --- | --- |
| New install | Correct edition and verified resource identities |
| Same-edition update | Matching source/target, data preservation, actual services restored |
| Repair | Matching payload and safe refusal of drifted resources |
| Keep-data removal/reinstall | Owned binaries/registrations removed, user settings retained and usable |
| Explicit data removal | Only owned authorized data removed; unowned resources preserved |
| Active work | Local commands, Web jobs and profile activities respected |
| Interrupted operation | Exact journal/receipt recovery, no second conflicting owner |
| Host independence | No unrelated Desktop/application changes |

For macOS full updates, verify normal Sparkle presentation and actual
restart, interrupted replacement, refusal while work is active, and
recovery when the destination app is absent. Use a verified exact source
package and the current [upgrade recovery](upgrade-recovery.md) boundary.
Confirm restoration of only the previously running services.

For Windows/Linux, verify real Task Scheduler/systemd registration,
upgrade/repair/uninstall, including refusal of an unowned conflicting
registration. Exercise current user paths and packaged process behavior.
A cross-compiled artifact is not target-platform acceptance.

For standalone Tela Chat, verify the smaller install and real local host
registration without Gateway, Electron or a Web account.

Complete production signing, notarization where applicable, verified
archive distribution and actual release/update-feed acceptance.
Keep build procedures in [development and release](agent-workflow.md).
Review the CI workflow against current repository scripts before relying
on end-to-end CI.

## P0: MCP and authorization

### Local

Verify actual supported local clients, not only synthetic MCP requests.
Use the current full, files and read-only permission profiles and check
that discovery and actual invocation enforce the same authority.

- Test scoped folder approval and subsequent changes while connected.
- Verify real read results (including fileText), patch results and command
  recovery with exact workspace/operation identity.
- Verify stale or changed workspace instruction revisions and complete
  reloading when the caller no longer has the previous context.
- Check long-running commands, output retrieval, interrupted delivery and
  safe maintenance refusal; inspect actual effects rather than replaying.
- On Windows, verify actual terminal/process-owner behavior and output
  recovery in the packaged target environment.

Observe real host registration and consent, including reconnect after
upgrade. Separate supported transport/host registration from the local
server's readiness. No capability advertisement alone proves execution.

### Remote

Verify the standard OAuth flow in real supported remote hosts, using an
owned test route and separately authorized credentials.

- Discovery metadata, authorization, token exchange, refresh, expiration
  and revocation.
- Exact configured endpoint, TLS and actual public reachability.
- Tool discovery and dispatch through the shared local Chat service.
- Disable during an accepted call: reject new admission, drain the
  accepted call, then close the owned listener and verify the route.
- Restart/recovery with the saved admission policy.
- Leave unrelated routes and applications unaffected.
- Clear scoped authorization boundaries and host consent presentation;
  local grants are not implicit Remote grants.

Test the host's rejection and connection recovery rather than assuming
all hosts implement identical registration behavior.
Do not use anonymous public access as a substitute for failed OAuth.
See [Remote MCP](remote-mcp-access.md).

### Device and account scope

On two separately owned test computers, verify the local connection
against distinct harmless sentinel files. Verify that Remote targets only
the explicitly configured endpoint and does not provide automatic access
to the other computer. Local and Remote connection authority must remain
separate when either service is stopped.

Do not use client display names, chat names, IP addresses or account
identity alone as a proof of physical device locality.

## P1: independent Web delegation

Verify current supported providers against actual authorized live sessions.
The [Web guide](multi-provider-web-delegation.md) is the authoritative
description of supported commands and modes.

| Provider | Unmet acceptance to check |
| --- | --- |
| ChatGPT | Login, model/effort, exact composer/send, connector approvals, completion and saved-turn reconciliation |
| Gemini | Chat and Task mode, live model/thinking controls, Task follow-up, steer/cancel and recovery |
| AI Studio | Playground input, model selection, exact Run/result, permission/quota refusal |
| Claude | Chat selection, connector controls, manual approval, answer delivery |

For supported modes test multiple same-session follow-ups, explicit rotation,
provider route changes and incompatible ownership. Verify both completed
answer delivery and the actual MCP effects requested in the assignment.
A provider UI change or an error response must not cause hidden
resubmission.

For an unconfirmed turn, verify read-only reconciliation or safe refusal.
For Gemini, verify Task ownership across browser restarts, suspended
approval and lost control delivery. A completion from a different turn,
session, slot or account is never a successful recovery.

### Broker and cleanup

Validate multiple independent profiles, admission limits and the real
browser lock. Exercise an active job, an unresolved saved session without
a live observer, inspection, profile setup and maintenance exclusion.
Verify cleanup and idle retirement without interrupting other work.

Test eligible conversations using disposable owned test conversations
and authorized deletion only. Include:

- two-day and seven-day eligibility under current policy;
- replacement using --replaces and the replacement's verified answer;
- active/unresolved protection and user continuation;
- ambiguous ownership and wrong account;
- proven remote absence versus an unverified delete;
- local retention independently of provider deletion.

Use the [current cleanup rules](multi-provider-web-delegation.md#conversation-lifecycle);
do not add another timer or deletion authority to satisfy acceptance.

### Resource use and quota

Compare representative installed disk, cache residue, process count,
idle CPU/wakeups and active memory, especially across concurrent profiles
and repeated setup/retirement. Measure model calls, repeated input and
useful completion through the [efficiency gate](token-efficiency.md).

Verify actual reported quota, rate-limit and permission outcomes without
inventing a provider usage limit. Capacity and quota are separate.
Any fallback behavior must preserve the original attempt and respect
explicit owner policy; do not claim an independent provider pool is
unlimited or free.

Provider expansion should be justified by a distinct supported workflow
and observed user need, not by duplicating existing browser adapters.

## P1: UI and practical distribution

Verify macOS Home, Remote access, Work and Settings against actual
service/admission/profile observations. Check unavailable/stale
states, capacity refresh, login/inspection actions, language and
unfinished text-editor input. Ensure all destructive actions present
the actual requested scope.

Standalone Tela Chat must present only its own capabilities. Evaluate
a cross-platform interface only as a justified user-facing requirement;
do not add an unnecessary always-running UI/service to reproduce the
macOS layout.

### First use on another person's computer

The first audience is a small group using their own AI agents. Treat macOS
and Windows equally. On a clean account on each OS, an agent with only the
matching release and public instructions must be able to:

- select the edition and native architecture, verify the download and install
  as the current user without a development checkout or manual file edits,
- inspect existing state before repeating any step, explain a blocked action
  and resume safely after interruption using CLI results,
- apply an approved folder, connect a supported host and read a test file,
- for Tela with Web, let the user sign in and receive one delegated answer,
- update, repair, reinstall with data kept, then explicitly remove owned data,
  verifying registrations, services and preservation of unrelated files.

Prioritize non-interactive CLI commands and machine-readable results. Leave
folder choice, host consent and account login under user control. A new GUI,
installer wizard and store distribution can wait. Document preview warnings
and keep signing requirements for production. Record Windows ARM64, emulated
x64 and native x64 results separately. Check provider terms before sharing
Web automation.

For supported external hosts, reduce installation and configuration
friction with reviewed package and host registration procedures.
Do not promise a one-step installer, public directory approval or
automated consent until verified.

## Ongoing quality

Keep the [review guardrails](refactoring-guardrails.md) as standing
regression checks. Prioritize actual task completion and recoverability
over presentation-only metrics.

Report known gaps and partial results by scope. Use existing diagnostics
and private handoffs to track individual incidents and work in progress.
Keep this public roadmap limited to still-applicable product requirements.

## Deferred scope

Physical-device identity enforcement for remote cloud clients, Wi-Fi
access policies, a dedicated VPN, mobile app and a new central relay
are not current product requirements.

Do not add arbitrary provider automation, an additional agent scheduler
or new maintenance services merely to make the architecture extensible.
