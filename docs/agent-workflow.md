# Development and release

Use a clean checkout or an isolated worktree. Keep one writer per checkout.
Follow the repository and workspace instructions before changing files.
Never use a user's live installation or account as a disposable test fixture.

## Development setup

Use Bun 1.4.4 (the version in package.json), Git and the locked dependencies.
On macOS, building the menu and package also requires the Swift toolchain.

~~~sh
bun install --frozen-lockfile
bun run typecheck
bun run verify
~~~

The verify script runs typecheck and tests under apps and packages.
For a targeted change, start with the owning package's tests:

~~~sh
bun test path/to/affected.test.ts
git diff --check
~~~

Use the source CLI from the checkout as needed:

~~~sh
bun run cli -- paths
bun run cli -- web --help
~~~

Source commands that start browser profiles or change service registrations
are real operations, not tests. Inspect their data paths and obtain consent
before invoking them against an existing installation.

### macOS UI

~~~sh
bun run menu-bar:build
bun run menu-bar:test
~~~

Build does not install the product. Tests should exercise UI presentation
without assuming access to an actual provider login.
Do not launch the built menu against the user's installed service simply
to check compilation.

### Package verification

~~~sh
bun run package:smoke
~~~

The smoke runner builds an isolated package fixture and validates the
packaged behavior. It is not an install/upgrade of the running product.
When testing OS registration behavior, use isolated identities and a
disposable environment. Ordinary package and source tests should not
stop a user's services, change external account data or require real
credentials.

The physical filesystem proof (`bun run package:physical-fs`) is separate from the ordinary package smoke.
Review the script and its platform prerequisites before invoking it.

## Build packages

Package assembly takes an explicit version. A new build must not overwrite
an existing output directory. Use the same checked-out source and
dependencies for the candidate you verify and publish.

### Tela Chat

~~~sh
bun run package:build --edition chat --version 0.1.0-preview.1
~~~

Chat-only contains the shared local MCP implementation and optional
Gateway, without Web execution or Electron. On macOS it is a directory
package rather than the full application bundle.

### Full Tela on Windows or Linux

~~~sh
bun run package:build --edition full --version 0.1.0-preview.1 --target-platform linux --target-arch x64
~~~

Targets are linux, win32 and darwin, with x64 or arm64.
The default target is the build host's platform and architecture.
Cross-platform Windows/Linux builds use Bun's target compiler and the
pinned official Electron distribution for the requested target.
A cross-compiled executable is not evidence of successful installation
on its target OS.

### Full Tela on macOS

Build on a matching macOS architecture. The full application requires a
numeric build number, update feed URL and update verification public key.
Supply the actual release values from the authorized release configuration.

~~~sh
bun run package:build --edition full --version 0.1.0-preview.1 \
  --build-number 100 --update-feed-url "$FEED_URL" \
  --update-public-key "$UPDATE_PUBLIC_KEY"
~~~

For a distributed release use the appropriate signing identity through
--mac-codesign-identity. The default is ad-hoc signing, not Developer ID
distribution. Sign, notarize and verify release artifacts before publishing
where required by the distribution channel. Keep signing private keys
and credentials out of the repository and diagnostic reports.

The optional bundled-agent mode is selected at build time with
--mac-bundled-agents; it is not a general-purpose install switch.
Do not claim its acceptance from testing a different registration mode.

### Build outputs and retention

Outputs are under build/packages/<version>/<edition>-<platform>-<arch>/.
The directory contains the assembled payload, not a new installation.
Inspect the builder's returned output path rather than assuming the
archive filename or copying from a previous build.

The builder uses a staging area and refuses an existing final output.
It retains the new version, installed version and preceding available
version (or the new and most recent other build when there is no installed
version), pruning older generated versions. Do not keep irreplaceable
work, diagnostic evidence or manually chosen rollback artifacts in that
generated build tree.

See [installation](consumer-installation.md) for the actual package
operations and [upgrade recovery](upgrade-recovery.md) for rollback
and interruption rules.

## Verification matrix

Select tests from the actual affected paths. Fixture acceptance and
real installed acceptance are distinct.

| Change | Minimum affected boundaries |
| --- | --- |
| MCP schemas or permissions | Discovery, actual dispatch, forbidden operations, scoped roots, host registration |
| Local process owner | Start, duplicate operation ID, live status, exit, disconnect, terminal receipt retention |
| Remote Gateway | OAuth/admission, local independence, accepted-call drain, route ownership and reachability |
| Web provider | Model selection, prompt readback, single send, exact turn, completion, failure and recovery |
| Profile broker | Scope/slot isolation, capacity, IPC loss, inspection and active-work exclusion |
| Conversation policy | Replacement, expiry, user continuation, deletion proof and local retention |
| Packaging | Both editions, actual contents/manifest, isolated installation and removal |
| Lifecycle | Exact prior source, maintenance admission, interruption/recovery and ownership drift |
| macOS UI | Actual control dispatch, state presentation, focus, language and build |

Tests should distinguish the successful operation from an accepted
operation whose delivery is lost, and from a conflicting or unowned
operation. Do not use a mock that simply bypasses the authority
boundary under review.

Do not modify tests merely to hide a failing contract. If a previously
documented command is no longer present, report the mismatch; do not
invent a compatibility implementation.

## Release procedure

1. Identify the intended commit, package edition and target platforms.
   Confirm the working tree and approved scope.
2. Run the repository verification and affected package/UI checks.
   Record actual results and environment, including unavailable checks.
3. Assemble versioned artifacts with matching release parameters.
   Verify package identity, contents and platform signatures.
4. Extract and test the actual archive in a disposable environment;
   a source build alone does not validate the distributed archive.
5. Run the required installed and host/provider acceptance for the
   advertised features. Keep official Desktop independence a release gate.
6. Publish only reviewed artifacts, checksums and release notes for that
   exact candidate. Do not publish credentials, browser data or logs.

The GitHub Actions workflows provide separate preview builds:

- [Tela Chat preview packages](../.github/workflows/tela-chat-packages.yml):
  manual macOS/Linux/Windows build, archive, checksum and extracted
  package test; CI artifacts are retained for seven days.
- [Desktop packages](../.github/workflows/desktop-packages.yml):
  Windows/Linux package and platform lifecycle tests.
- [CI](../.github/workflows/ci.yml): source verification across OSes.
  Confirm that all invoked scripts still exist before relying on the
  complete workflow.

A workflow definition is not a successful workflow run. A preview artifact
is not a published signed consumer release. Production update feeds,
notarization and real external host authorization require separate proof.

### Acceptance evidence

Report the tested commit/version, edition, OS, architecture, install and
registration identity class, verification scope and result. Distinguish:

- source typecheck and fixture tests;
- packaged archive and signature checks;
- real isolated OS install/update/remove;
- real authorized AI host and provider work;
- acceptance on a user's installed configuration, only with consent.

Never extrapolate results from one OS, transport, provider or account to
another. No private identifying path or account information is needed in
public release evidence.

## Work and recovery

For an incident, start from the existing [diagnostic evidence](diagnostics.md).
Find the exact operation and first abnormal boundary. Reuse the current
receipts rather than issuing a new command or opening a fresh conversation
to reconstruct a missing outcome.

Retain the workspace ID and operation ID for unfinished local commands,
and the provider slot/session/Task ID for Web jobs. Use those identities
when resuming the work. A stopped observer does not prove that a task
or command stopped.

Keep an explicit handoff for long coding tasks: objective, acceptance
criteria, verified changes, current worktree state, outstanding operations
and next action. Do not commit private handoffs or runtime artifacts.

Review [refactoring guardrails](refactoring-guardrails.md) and
[efficiency](token-efficiency.md) when changing runtime behavior.
A documentation change should be checked against source and all affected
relative links, including inbound links from README and contributing docs.

## Git and publication

The private working mirror and public origin are separate purposes.
Review the complete outgoing commit set before publishing to the public
repository. If the private history includes local-only material, promote
only the reviewed dependency-complete changes on an appropriate release
branch rather than pushing the private history wholesale.

Commit only the approved files; keep unrelated work intact. Do not push,
rewrite history or reconfigure remotes without the requested authority.
A missing optional generated report does not justify replaying a settled
operation.

Exclude real credentials, browser data, machine-specific paths, raw
diagnostics and private account/workspace identifiers from Git.
