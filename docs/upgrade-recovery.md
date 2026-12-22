# Upgrade recovery

Upgrade verifies the exact owned installed source and retains a clean snapshot before stopping services.
Dry-run reports the source origin without creating files. The installed receipt, source version and
payload fingerprint identify the recovery bytes; no original download or public-key file is required.
A source without the cancellation lifecycle protocol is refused before shutdown.

## Recovery storage

One registered state directory contains fixed `source`, `previous` and `pending`
slots. A bundle holds clean payload bytes and a receipt bound to the install and
source fingerprint. Recovery uses the owned receipt and exact payload bytes. No development checkout or agent workspace is needed for restoration.
Data-preserving removal retains these receipts; complete removal owns their cleanup.

Snapshot publication uses verified bytes and same-filesystem renames. Interrupted
copying is discarded/rebuilt only under the owned staging intent, while no upgrade
journal exists and the source is proven again. Interrupted publication can reuse a
complete matching slot. Changed bytes, unknown files/ownership or a conflicting
journal are preserved and block mutation. Storage is bounded to the fixed slots;
there is no idle retention timer or model/network retry. Process-interruption tests
are distinct from power-loss guarantees and OS-level installed acceptance.

## Failure boundary

`applyPackagedUpgradeWithRecovery` verifies target bytes and a
restoration artifact matching the exact installed source version/fingerprint.
It reuses the existing cancellation journal and service controller.

- Before replacement: cancel/restore only after stop settlement is proven.
- Uncertain shutdown: preserve the journal and report `settlement-required`.
- If Gateway's own stop was acknowledged, restore that ingress while preserving
  the uncertain backend stop. A backend is never restarted on this evidence.
- After replacement: report `resume-required`; never restore old files.
- Restoration failure: retain `restoring-source` for reconciliation.
- Successful restoration: report `source-restored` as an **upgrade failure**,
  not successful target installation. Restore only prior running services.
- Interrupted pre-replacement transactions reconcile restoration without
  repeating quit. Unknown prior stop ownership remains blocked.

No new daemon, model request, forced kill, UI click, journal deletion shortcut
or authority transfer is introduced. The launcher must run independently of
services being updated. Initial install, upgrade, repair, cancellation, removal
and installed service controls share a product-owned SQLite writer lock
across the entire operation, including awaits and restoration. An OS process exit
releases this lock; no stale-age/PID takeover or heartbeat is used. An existing
transition journal is still reconciled by the recovery boundary, never
removed or replayed merely because the lock became available. The coordination
directory is registered in the install manifest and follows normal data-preserving
or complete removal policy. This does not serialize external platform commands or
original host actions; there is no OS watchdog.

## Removal finalization

A removal checkpoint protects the namespace before shutdown/resource changes and
remains visible while the coordinator database closes, its directory is removed
and the install manifest is removed. Install, update, repair, cancellation and
installed service launch/control refuse this checkpoint. This closes the interval
where deleting a lock file alone could admit a new installer. Read-only inspection
does not create state.

Only final metadata cleanup may resume after its former process is proven absent;
PID reuse or inaccessible liveness conservatively blocks takeover. A tiny exclusive
finalization claim prevents competing cleanup. Unknown abandoned claims, unexpected
files, ownership drift or interrupted service/resource removal remain protected for
inspection: the client does not guess or replay shutdown. A normal data-preserving
removal retains the coordinator; complete removal deletes it after database close.
An owned directory enclosing active coordination metadata is preserved rather than
recursively deleting the live authority boundary.

Fixtures use a fake service-registration runner and disposable identities. The
compiled lifecycle fixture proves install, failed update/source restoration, a
successful update and complete removal while preserving external synthetic data.
On macOS the compiled fixture uses the same normal ad-hoc signing/verification
procedure as package smoke; no security setting or existing app is changed.

## Readiness and stop evidence

Use the lifecycle readiness/stop rules in
[product lifecycle](product-lifecycle.md#readiness-and-stop). Read-only
readiness is not a future stop authorization. Active commands and
unverified reservations can block maintenance; reconcile them with exact
process evidence.

The journal records stop intent before sending a normal shutdown and clears
it only after acknowledgement/settlement. Descriptor disappearance is not
process exit. A previous process exiting cannot remove a replacement's
descriptor. A new coordinator can resume an acknowledged boundary but
cannot infer settlement from an empty process-local map, elapsed timeout,
or a new process using the old PID. Do not send another quit while
settling the earlier one.

## CLI upgrade and repair

Use the matching edition. The user-facing commands and apply locations are
in [installation](consumer-installation.md#repair-update-and-removal).

Before replacement, a verified source restoration may be possible using
`cancel-upgrade --dry-run|--apply --payload <source-package-directory>`.
The required source is the exact retained verified package; its declared
protocol and store compatibility must match. Unknown shutdown effects
remain a settlement problem. A cancellation cannot undo replacement.

After replacement, finish the target lifecycle rather than restoring
arbitrary older binaries. Repair uses the verified matching installed
package. A failure in restoration is an update failure even if the prior
services subsequently become ready.

## macOS Sparkle updates

The full macOS app uses Sparkle for discovery, download, EdDSA verification,
extraction, replacement and relaunch. Tela does not perform a second
payload replacement or read Sparkle's private cache. Its independent
maintenance UI handles repair/removal. Developer ID signing and
notarization are required for ordinary trusted distribution; an ad-hoc
signature alone is not publisher trust.

Use the normal updater UI. The launcher coordinates authenticated
shutdown/readiness and its transition owner:

- `wait` observes readiness without claiming mutation authority. It ends once
  the services are settled and no Web job or `agent ask` is running.
  Leaving that observation does not cancel existing work.
- `prepare --target-build N` verifies the newer build and source,
  checks current Web activity, saves the previous running service
  selection, and requests normal shutdown. The saved handoff reserves
  service startup while Sparkle replaces the app. Active/uncertain work
  must not be forced to stop just to make an update pass.
- `finish` verifies the installed signed target and prepared build,
  updates the external receipt/ownership, reinstates exact registrations,
  and restores the previously running services. Interrupted readiness
  can resume without another stop or duplicate start.
- `cancel` settles a prepared handoff only while the original signed
  source is still present. A refused preparation or cancelled installer
  does not authorize replacement later on an unrelated process exit.

An update that Sparkle downloaded by itself uses the same steps without
windows. If work starts before `prepare`, the update stays staged and is tried
again 15 minutes after that attempt. Quitting the app while an update is staged
prepares it too, and is refused while work is running.

Do not quit or reopen the original ChatGPT Desktop as a condition for
updating Tela. The official host remains independent. If a user chooses
to interrupt a Tela command, that is a separate explicit action, not
implicit consent from opening the updater.

A relaunch or a ready reply alone does not establish completed upgrade:
verify target build, external receipt, ownership version, exact restored
instances and the settled journal. Missing source or target evidence
remains recoverable/blocked rather than rewritten.

### Missing installed app

An interrupted system app replacement can leave the installed bundle absent.
Do not copy an arbitrary app into its place. The external launcher's
read-only `application-update review-source --payload <previous-app>`
checks the original signature and exact saved receipt/fingerprint and
reports the recorded location and build identifiers.

The source must match the prepared handoff. Source review does not prove
the system installer is no longer running. A known prior boot and absent
destination may allow the owned restore-source path; conflicting files,
unknown ownership or an unsettled installer remain protected. Open the
verified original through the supported restore action and settle its
recorded handoff. Never remove the transition record to force startup.

See [development and release](agent-workflow.md#build-packages) for build
flags and signing, and [diagnostics](diagnostics.md#maintenance-and-update)
for evidence when an update does not finish.

## Verification

Fixture acceptance covers the exact source, refusal, pre-replacement
settlement, target replacement and interrupted restoration boundaries.
Separate real platform-service tests from a synthetic registration manager,
and signed isolated replacement from an installed consumer's actual
updater interaction. Do not reuse a historical measurement as proof of the
current installed version.
