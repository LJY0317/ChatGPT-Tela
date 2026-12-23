# Development and release

Use a clean checkout or isolated worktree with one writer. Never use a live
installation or account as a test fixture.

## Setup and tests

You need Bun 1.4.4, Git and, for the macOS app, the Swift toolchain.

~~~sh
bun install --frozen-lockfile
bun run verify                    # typecheck and all tests
bun test path/to/affected.test.ts # one area
git diff --check
bun run menu-bar:build            # macOS UI
bun run menu-bar:test
bun run package:smoke             # isolated package, not an installation
~~~

`bun run cli -- ...` runs the source CLI. Commands that start browser profiles or
change service registrations are real operations. Check `bun run cli -- paths` and get
consent before using them against an existing installation. Read the script before
`bun run package:physical-fs`. Tests of OS registration need their own identities and
a disposable environment.

## Build packages

A build needs an explicit version and never overwrites an output folder. Publish the
package you verified, from the same source and dependencies.

~~~sh
# Tela Chat
bun run package:build --edition chat --version 0.1.0-preview.1
# Full Tela for Windows or Linux
bun run package:build --edition full --version 0.1.0-preview.1 --target-platform linux --target-arch x64
# Full Tela for macOS, on a Mac with the same architecture
bun run package:build --edition full --version 0.1.0-preview.1 \
  --build-number 100 --update-feed-url "$FEED_URL" \
  --update-public-key "$UPDATE_PUBLIC_KEY"
~~~

- Targets are `linux`, `win32` and `darwin` with `x64` or `arm64`; the default is this
  computer. A cross-compiled package is no proof that it installs on its target.
- macOS signing is ad-hoc by default. Use `--mac-codesign-identity` for a release, and
  notarize where the channel needs it. Keep private keys out of the repository.
- `--mac-bundled-agents` selects another macOS registration mode at build time; test
  that mode itself. Build an update in the mode of the installed app: when that app has
  `Contents/Library/LaunchAgents`, a build without this option stops the services and
  then cannot register them.
- Output goes to `build/packages/<version>/<edition>-<platform>-<arch>/`; use the path
  the builder prints. Older builds there are removed automatically except the new, the
  installed and the previous one, so keep nothing else in that folder.

## Verification matrix

Choose tests by the affected paths.

| Change | Check at least |
| --- | --- |
| MCP schemas or permissions | Discovery, dispatch, forbidden operations, folder scope, host registration |
| Command owner | Start, repeated operation ID, status, exit, disconnect, receipt retention |
| Remote Gateway | OAuth, admission, Local unaffected, draining, route ownership, reachability |
| Web provider | Model selection, prompt readback, single send, exact turn, completion, failure, recovery |
| Profile broker | Scope isolation, capacity, lost replies, inspection, active work |
| Conversation policy | Replacement, expiry, user continuation, deletion proof, local retention |
| Packaging | Both editions, contents, isolated install and removal |
| Lifecycle | Prior source, admission, interruption, recovery, changed ownership |
| macOS UI | Controls, states, focus, language, build |

Test success, a lost reply after acceptance and a conflicting operation. Do not mock
away the boundary under review or change a test to hide a failure. Keep these levels
apart when reporting: source tests, packaged archive, isolated OS installation, real
host or provider, and a user's own installation (only with consent). A result on one
OS, connection, provider or account does not carry over to another.

## Release procedure

1. Fix the commit, edition and target platforms. Confirm a clean tree.
2. Run all checks and record results, including what could not be checked.
3. Build with the real release parameters. Verify identity, contents and signatures.
4. Extract the actual archive and test it in a disposable environment.
5. Check installation and advertised host and provider features. Official Desktop must
   work without Tela.
6. Publish only those artifacts, with checksums and release notes.

The first release of the two-service lifecycle must not go through the existing
update feed.

CI workflows: [Tela Chat previews](../.github/workflows/tela-chat-packages.yml)
(manual, artifacts kept seven days),
[desktop packages](../.github/workflows/desktop-packages.yml) (Windows and Linux) and
[CI](../.github/workflows/ci.yml) (source checks). A workflow file is not a successful
run, and a preview artifact is not a signed release.

## Work and recovery

For an incident start from [diagnostics](diagnostics.md) and the existing receipts,
not from a new command or conversation. Keep workspace, operation, session and Task
IDs of unfinished work. For long tasks keep a private handoff with the goal, verified
changes, open operations and next step. When behavior changes, also read
[refactoring guardrails](refactoring-guardrails.md) and [efficiency](token-efficiency.md).

## Git and publication

The private mirror and the public `origin` are separate. Review every outgoing commit.
If private history holds local-only material, put only the reviewed changes on a
release branch from `origin/main`. Never force-push, and commit only approved files.
Credentials, browser data, personal paths, raw diagnostics and account identifiers
stay out of Git.
