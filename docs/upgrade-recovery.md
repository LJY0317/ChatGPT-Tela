# Upgrade recovery

An upgrade verifies the installed source and keeps a clean copy before it stops
services. No original download, checkout or public key is needed to go back.
`--dry-run` reports the source without creating files. A source without the
cancellation protocol is refused before shutdown.

## CLI upgrade and repair

Commands are in [installation](consumer-installation.md#repair-update-and-removal).
Use the matching edition. Before replacement, a verified source can be restored:

```sh
tela cancel-upgrade --dry-run --payload <source-package-directory>
tela cancel-upgrade --apply --payload <source-package-directory>
```

After replacement, finish the new version; cancelling cannot undo it. A failed
restoration is an update failure even if the services come back.

## Failure boundary

| Situation | Result |
| --- | --- |
| Before replacement | Cancel and restore, once the stop is proven settled |
| Uncertain shutdown | Journal kept, `settlement-required` |
| Gateway's own stop acknowledged | Gateway restored; an uncertain Chat stop is kept and Chat is not restarted |
| After replacement | `resume-required`; old files are never restored |
| Restoration failed | `restoring-source` kept for reconciliation |
| Restoration worked | `source-restored`, reported as an upgrade failure; only services that ran before are started |

The journal records the intent to stop before asking, and clears it only after the
stop is acknowledged and settled. A missing descriptor, a timeout or a reused PID
proves nothing. Never send another quit while an earlier one is settling. See
[readiness and stop](product-lifecycle.md#readiness-and-stop).

All lifecycle commands share a SQLite writer lock for the whole operation. The OS
releases it when the process exits; there is no takeover by age or PID and no
heartbeat. The next holder still settles an existing journal. The lock covers
neither outside platform commands nor the original host's actions.

### Recovery storage

One registered folder has fixed `source`, `previous` and `pending` slots. Each
holds clean payload bytes and a receipt bound to the installation and source
fingerprint. Copies are verified and published by rename on the same file system.
An interrupted copy is rebuilt only while no journal exists and the source is
proven again. Changed or unknown files block changes and are preserved. Removal
with data kept keeps the receipts; complete removal deletes them.

## Removal finalization

A checkpoint protects the installation from before shutdown until the coordinator
database is closed and the manifest removed. Install, update, repair,
cancellation and service starts refuse while it exists.

Only the final metadata cleanup can resume, and only when the former process is
proven gone. Unknown claims, unexpected files, changed ownership and interrupted
service or resource removal stay protected for inspection.

## macOS Sparkle updates

Sparkle finds, downloads, verifies (EdDSA), replaces and relaunches the full app.
Tela only coordinates; it never replaces the payload a second time. Ordinary
trusted distribution needs Developer ID signing and notarization.

- `wait` watches until services are settled and no Web job or `agent ask` runs.
  It claims nothing, and leaving it cancels nothing.
- `prepare --target-build N` verifies the newer build and the source, checks Web
  activity, saves which services ran and asks them to stop. The handoff blocks
  service starts while Sparkle works.
- `finish` verifies the installed target, updates receipt and ownership, restores
  registrations and the saved services. It can be run again after an
  interruption; that causes no second stop or duplicate start.
- `cancel` settles a handoff only while the original signed source is present.

An update downloaded automatically uses the same steps without windows. If work
starts first, it is tried again 15 minutes later. Quitting the app while an update
is ready prepares it too, and is refused while work is running.

A relaunch or a ready reply does not prove the update. Check the target build,
receipt, ownership version, restored services and the settled journal. The
official ChatGPT app never needs to be closed.

After an update macOS can refuse the first service start because its launch
requirement still names the old build. `finish` then refreshes its own
registration and judges the result by a running service, not by an exit code.
Refreshing before that refusal does not help. After a failed install, run
`tela application-update finish --payload <installed-app>` again; the journal is
still there.

### Missing installed app

An interrupted replacement can leave no installed app. Do not copy in just any
version. From an external launcher run:

```sh
tela application-update review-source --payload <previous-app>
```

It checks signature, receipt and fingerprint without changing anything. The source
must match the prepared handoff, and the system installer may still be running.
Open the verified original through the restore action it supports and let it settle
the handoff. Conflicting files or unknown ownership stay protected. Never delete
the transition record to force a start.

Build flags and signing are in
[development and release](agent-workflow.md#build-packages); evidence for a stuck
update is in [diagnostics](diagnostics.md#maintenance-and-update).

## Verification

Test the exact source, refusals, settlement before replacement, target replacement
and interrupted restoration. The compiled fixture covers install, a failed update
with restoration, a successful update and complete removal with outside data
preserved. Process interruption is not power loss, a synthetic registration
manager is not a real service, and old results do not prove the installed version.
