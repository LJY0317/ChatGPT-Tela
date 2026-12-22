# Remaining work and release gates

Only unmet product requirements. These are goals, not claims that something works.
Finished work belongs in Git history.

## P0: official Desktop stays independent

With Tela stopped, and again after removal, verify real ChatGPT Desktop inference and
local work, and that login, conversations, files and settings are unchanged. Restore
settings an older release changed as described in
[Desktop independence](official-desktop-provider.md). A source search is not proof.

## P0: installation and lifecycle

Verify both editions with the distributed package on each supported platform.

| Boundary | Required |
| --- | --- |
| New install | Right edition, verified resources |
| Update | Matching source and target, data kept, only the previous services restored |
| Repair | Matching package, refusal of changed resources |
| Remove with data kept, reinstall | Programs and registrations gone, settings usable |
| Remove with data | Only Tela's own data gone |
| Active work | Commands, Web jobs and profile windows respected |
| Interruption | Exact recovery, no second owner |

- macOS: the normal Sparkle flow, interrupted replacement, refusal while working and
  recovery when the installed app is missing.
- Windows and Linux: real Task Scheduler and systemd registration, including refusal of
  a conflicting one. Verify real terminal behavior and output recovery on Windows.
- Tela Chat alone: install and connect without Gateway, Electron or a Web account.
- Production signing, notarization and the real update feed. Check the CI workflows
  against the current scripts.

## P0: MCP and authorization

**Local.** With real clients and all three permission modes, verify that the listed
tools and the actual calls match, folder changes while connected, reads, patches, long
commands, lost replies, changed instructions, and reconnecting after an upgrade.

**Remote.** With real hosts and your own test route, verify discovery, authorization,
refresh, expiry and revocation, TLS and reachability, turning off during a call, and
restart. Unrelated routes stay untouched, and a failed sign-in never becomes anonymous
access. See [Remote MCP](remote-mcp-access.md).

**Two computers.** With different harmless files on each, verify that Local and Remote
reach only the intended one.

## P1: Web delegation

| Provider | Still to verify with live accounts |
| --- | --- |
| Gemini | Task and Chat, model and thinking controls, follow-up, steering, cancel, recovery across browser restarts, suspended approval |
| AI Studio | Playground input, model selection, exact result, permission and quota refusals |

- Several follow-ups, rotation and conflicting ownership. No provider change or error
  may cause a hidden resend, and no other turn, session or account counts as recovery.
- Several profiles at once, inspection, setup and maintenance during active work.
- Cleanup with disposable conversations: 2-day and 7-day rules, `--replaces`, user
  continuation, wrong account and unverified deletion. Follow the
  [current rules](multi-provider-web-delegation.md#remote-conversation-cleanup).
- Disk, idle CPU, wakeups and memory with several profiles, measured with the
  [efficiency gate](token-efficiency.md). Real quota and rate-limit results.

Add a provider only for a distinct, observed need.

## P1: first use on another person's computer

The first audience is a small group using their own AI agents, on macOS and Windows
equally. On a clean account, an agent with only the release and the public
instructions must be able to:

- choose edition and architecture, verify the download and install without a checkout
  or manual file edits;
- look at existing state first, explain a blocked step and resume after interruption;
- approve a folder, connect a host and read a test file;
- let the user sign in to a Web provider and receive one answer;
- update, repair, reinstall with data kept and remove Tela's data.

Prefer commands with machine-readable results. The user chooses folders, consents and
signs in. A new GUI, installer wizard or store release can wait. Record Windows ARM64,
emulated x64 and native x64 separately. Check provider terms before sharing Web
automation, and do not promise one-step installation or automatic consent.

Check the macOS Control Center with real, unavailable and outdated states, language and
text being typed. Destructive actions must show their real scope. Tela Chat shows only
its own features.

## Not planned

Device identity for remote clients, Wi-Fi rules, a VPN, a mobile app, a central relay,
another agent scheduler, or an always-running UI on other platforms.
