import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// Tiny public-API-shaped Sparkle stub: exercise the production Swift delegate
// without downloading a framework, showing real UI or installing an update.
(process.platform === "darwin" ? test : test.skip)(
  "Sparkle postpones ambiguous updates and recovers only its owned handoff",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-sparkle-recovered-abort-"));
    const app = join(root, "Probe.app"), mac = join(app, "Contents/MacOS");
    const framework = join(app, "Contents/Frameworks"), effects = join(root, "effects");
    try {
      mkdirSync(mac, { recursive: true });
      mkdirSync(framework, { recursive: true });
      const stub = resolve("apps/menu-bar-macos/sparkle-test-stub.swift");
      const library = join(root, "libSparkle.dylib");
      const stubBuild = spawnSync("/usr/bin/xcrun", [
        "swiftc", "-emit-library", "-emit-module", "-module-name", "Sparkle",
        stub, "-o", library,
      ], { encoding: "utf8" });
      expect(stubBuild.status, stubBuild.stderr).toBe(0);
      cpSync(library, join(framework, "libSparkle.dylib"));
      writeFileSync(join(app, "Contents/Info.plist"), `<?xml version="1.0"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.chatgpt-tela.disposable.recovered-abort</string>
<key>CFBundleName</key><string>Tela recovered abort fixture</string>
<key>CFBundleExecutable</key><string>probe</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>`);
      writeFileSync(join(mac, "tela"), `#!/bin/sh
case "$2" in
finish) if [ -n "$TELA_SPARKLE_RECOVERY_EFFECTS" ]; then
  printf '%s\\n' "$@" >> "$TELA_SPARKLE_RECOVERY_EFFECTS"
  if [ "$(wc -l < "$TELA_SPARKLE_RECOVERY_EFFECTS")" -lt 12 ]; then
    printf '{"ready":false,"recoveryPending":true}'; exit 1
  fi
  printf '{"ready":true,"restored":true}'
  elif [ -f "$TELA_SPARKLE_ABORT_EFFECTS.restored" ]; then
  printf '{"ready":true,"restored":true,"sourceRestoredFor":"2"}'
  else printf '{"ready":false,"prepared":true}'; fi ;;
cancel) printf 'cancel\\n' >> "$TELA_SPARKLE_ABORT_EFFECTS"; printf '{"ready":true,"restored":true}\\n' ;;
wait) printf '%s\\n' "$@" >> "$TELA_SPARKLE_PREPARE_EFFECTS"; printf '{"ready":true}' ;;
prepare)
  printf '%s\\n' "$@" >> "$TELA_SPARKLE_PREPARE_EFFECTS"
  if [ -f "$TELA_SPARKLE_PREPARE_EFFECTS.first" ]; then printf '{"prepared":true}'; exit 0; fi
  touch "$TELA_SPARKLE_PREPARE_EFFECTS.first"
  case "$TELA_SPARKLE_BLOCKED_REASON" in
  work_not_ready) printf '{"prepared":false,"blockedService":"chat","blockedReason":"work_not_ready"}' ;;
  *) exit 4 ;;
  esac ;;
*) exit 3 ;;
esac
`, { mode: 0o755 });
      const probe = join(root, "probe.swift");
      writeFileSync(probe, `
import AppKit
import Sparkle
import ObjectiveC

// Run the production AppKit termination delegate against the disposable launcher.
// Intercept only modal presentation so the fixture never needs user input.
extension NSAlert {
  @objc func telaFixtureRunModal() -> NSApplication.ModalResponse {
    let probe = NSApp.delegate as! BlockedProbe
    return probe.respond(to: self)
  }
}
@MainActor final class BlockedProbe: NSObject, NSApplicationDelegate {
  let tela = TelaSparkleUpdater()
  let source = SPUUpdater()
  let reason = ProcessInfo.processInfo.environment["TELA_SPARKLE_BLOCKED_REASON"]!
  var choices: [SPUUserUpdateChoice] = []
  var alerts = 0
  func applicationDidFinishLaunching(_ note: Notification) {
    SPUUpdater.latestUserDriver!.showReady(toInstallAndRelaunch: { self.choices.append($0) })
    precondition(tela.updater(source, shouldPostponeRelaunchForUpdate: SUAppcastItem(versionString: "2")) {
      DispatchQueue.main.async { self.attempt() }
    })
    precondition(tela.preparationStatus == telaText("Waiting to update…") && !tela.canCheck)
    precondition(tela.applicationShouldTerminate(NSApp) == .terminateCancel)
  }
  func attempt() {
    tela.updater(source, willInstallUpdate: SUAppcastItem(versionString: "2"))
    NSApp.terminate(nil)
  }
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    let reply = tela.applicationShouldTerminate(sender)
    precondition(reply == .terminateLater)
    return reply
  }
  func respond(to alert: NSAlert) -> NSApplication.ModalResponse {
    alerts += 1
    precondition(alerts == 1, "unexpected repeated confirmation")
    precondition(alert.messageText == telaText("Update postponed"))
    precondition(alert.buttons.map(\\.title) == [telaText("OK")])
    precondition(alert.informativeText == TelaUpdateBlocked.workNotReady.localizedDescription)
    precondition(choices == [.skip], "postponement must cancel the staged installer once")
    precondition(tela.preparationStatus == nil && tela.canCheck, "a blocked update must allow a later attempt")
    DispatchQueue.main.async { self.attempt() }
    return .alertFirstButtonReturn
  }
  func applicationWillTerminate(_ note: Notification) {
    precondition(alerts == 1)
  }
}
@main struct Probe {
  @MainActor static func main() async {
    if ProcessInfo.processInfo.environment["TELA_SPARKLE_RECOVERY_EFFECTS"] != nil {
      let externalHome = ProcessInfo.processInfo.environment["TELA_SPARKLE_EXTERNAL_RECOVERY"]
      let tela = TelaSparkleUpdater(homeDirectory: URL(fileURLWithPath: externalHome ?? NSTemporaryDirectory()))
      var completions = 0
      var busy = false
      tela.recoveryCompleted = { completions += 1 }
      tela.changed = {
        if tela.preparationStatus == telaText("Recovering Tela…") {
          precondition(!tela.canResumeRecovery && !tela.canCheck)
          busy = true
        }
      }
      let ordinaryStartup = await tela.start()
      precondition(!ordinaryStartup && tela.needsUpdateRecovery && tela.canResumeRecovery && !tela.canCheck)
      precondition(tela.problem == telaText("Resume recovery to restore Tela services."))
      if let externalHome {
        let journal = URL(fileURLWithPath: externalHome).appendingPathComponent(ProductIdentity.applicationSupportPath)
          .appendingPathComponent("state/install/application-update-v1.json")
        try! FileManager.default.createDirectory(at: journal.deletingLastPathComponent(), withIntermediateDirectories: true)
        try! Data(#"{"phase":"resuming"}"#.utf8).write(to: journal)
        var changes = 0
        tela.changed = { changes += 1 }
        tela.refreshRecoveryState()
        precondition(tela.needsUpdateRecovery && tela.canResumeRecovery && !tela.canCheck)
        precondition(tela.problem == telaText("Resume recovery to restore Tela services."))
        precondition(changes == 0 && completions == 0 && SPUUpdater.startCount == 0)
        // Simulate successful external finish removing the persisted journal.
        try! FileManager.default.removeItem(at: journal)
        tela.refreshRecoveryState()
        precondition(!tela.needsUpdateRecovery && !tela.canResumeRecovery && tela.canCheck && tela.problem == nil)
        precondition(changes > 0 && completions == 1 && SPUUpdater.startCount == 1)
        let settledChanges = changes
        tela.refreshRecoveryState()
        await tela.resumeRecovery()
        precondition(changes == settledChanges && completions == 1 && SPUUpdater.startCount == 1)
        return
      }
      await tela.resumeRecovery()
      precondition(tela.needsUpdateRecovery && tela.canResumeRecovery && !tela.canCheck && completions == 0)
      await tela.resumeRecovery()
      precondition(!tela.needsUpdateRecovery && !tela.canResumeRecovery && tela.canCheck && tela.problem == nil)
      precondition(busy && completions == 1)
      await tela.resumeRecovery()
      precondition(completions == 1)
      return
    }
    if ProcessInfo.processInfo.environment["TELA_SPARKLE_BLOCKED_REASON"] != nil {
      let app = NSApplication.shared
      app.setActivationPolicy(.prohibited)
      method_exchangeImplementations(
        class_getInstanceMethod(NSAlert.self, #selector(NSAlert.runModal))!,
        class_getInstanceMethod(NSAlert.self, #selector(NSAlert.telaFixtureRunModal))!)
      let probe = BlockedProbe()
      app.delegate = probe
      withExtendedLifetime(probe) { app.run() }
      return
    }
    let stagedDriver = TelaSparkleUserDriver(hostBundle: .main, delegate: nil)
    var choices: [SPUUserUpdateChoice] = []
    stagedDriver.showReady(toInstallAndRelaunch: { choices.append($0) })
    stagedDriver.cancelStagedInstallation()
    stagedDriver.cancelStagedInstallation()
    precondition(choices == [.skip], "Later must cancel the staged installer exactly once")
    let item = SUAppcastItem(versionString: "2")
    stagedDriver.showUpdateFound(with: item, state: SPUUserUpdateState(stage: .installing)) { choices.append($0) }
    stagedDriver.dismissUpdateInstallation()
    stagedDriver.cancelStagedInstallation()
    precondition(choices == [.skip], "an ended Sparkle session must not retain a cancellation callback")
    precondition(TelaUpdateBlocked.workNotReady.localizedDescription ==
      telaText("Tela could not prepare its services for updating. Check service status and try again. Your conversations are kept."))
    let appsRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: appsRoot) }
    let standard = appsRoot.appendingPathComponent("Applications/ChatGPT.app")
    let clone = appsRoot.appendingPathComponent("runtime/profile-2/ChatGPT.app")
    let resolved = telaDefaultDesktopApplicationURL(
      applicationDirectories: [standard.deletingLastPathComponent()], registeredApplications: { _ in [clone, standard] })
    precondition(resolved == standard, "shared bundle ID must not select the profile clone")
    precondition(telaDefaultDesktopApplicationURL( applicationDirectories: [],
      registeredApplications: { _ in [clone, standard] }) == nil, "ambiguous installation must not open the wrong profile")
    let prior = TelaSparkleUpdater()
    let couldStart = await prior.start()
    precondition(!couldStart, "a source-build prepared handoff must block ordinary startup")
    precondition(prior.recoveredPendingUpdate, "source-build handoff was not observed")
    let driver = SPUUpdater()
    let error = NSError(domain: "SUSparkleErrorDomain", code: 1001,
                        userInfo: [NSLocalizedDescriptionKey: "new session found no update"])
    prior.updater(driver, didAbortWithError: error)
    try? await Task.sleep(nanoseconds: 500_000_000)
    let path = ProcessInfo.processInfo.environment["TELA_SPARKLE_ABORT_EFFECTS"]!
    precondition(prior.recoveredPendingUpdate, "unrelated new-session abort consumed the prior handoff")
    precondition(!FileManager.default.fileExists(atPath: path), "unrelated abort invoked cancel")

    prior.updater(driver, willInstallUpdate: SUAppcastItem(versionString: "3"))
    prior.updater(driver, didAbortWithError: error)
    try? await Task.sleep(nanoseconds: 500_000_000)
    precondition(prior.recoveredPendingUpdate, "an update selected before preparation consumed the prior handoff")
    precondition(!FileManager.default.fileExists(atPath: path), "selection without preparation invoked cancel")

    let restored = TelaSparkleUpdater()
    try! Data().write(to: URL(fileURLWithPath: path + ".restored"))
    let startAfterRestoration = await restored.start()
    precondition(!startAfterRestoration, "normal service startup would override the restored selection")
  }
}
`);
      const compile = spawnSync("/usr/bin/xcrun", [
        "swiftc", "-parse-as-library", resolve("apps/menu-bar-macos/localization.swift"), resolve("apps/menu-bar-macos/diagnostic-retention.swift"), resolve("apps/menu-bar-macos/sparkle-update.swift"),
        probe, "-I", root, "-L", root, "-lSparkle", "-framework", "AppKit",
        "-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks",
        "-o", join(mac, "probe"),
      ], { encoding: "utf8" });
      expect(compile.status, compile.stderr).toBe(0);
      const run = spawnSync(join(mac, "probe"), [], {
        env: { ...process.env, CFFIXED_USER_HOME: root, TELA_SPARKLE_ABORT_EFFECTS: effects },
        encoding: "utf8", timeout: 10_000,
      });
      expect(run.status, run.stderr).toBe(0);
      expect(existsSync(effects)).toBe(false);
      const recoveryCalls = join(root, "recovery-calls");
      const recovery = spawnSync(join(mac, "probe"), [], {
        env: { ...process.env, CFFIXED_USER_HOME: root, TELA_SPARKLE_ABORT_EFFECTS: effects, TELA_SPARKLE_RECOVERY_EFFECTS: recoveryCalls },
        encoding: "utf8", timeout: 10_000,
      });
      expect(recovery.status, recovery.stderr).toBe(0);
      const finish = ["application-update", "finish", "--payload", app];
      expect(readFileSync(recoveryCalls, "utf8").trimEnd().split("\n")).toEqual([...finish, ...finish, ...finish]);
      const externalRecoveryCalls = join(root, "external-recovery-calls");
      const externalRecovery = spawnSync(join(mac, "probe"), [], {
        env: { ...process.env, CFFIXED_USER_HOME: root, TELA_SPARKLE_ABORT_EFFECTS: effects,
          TELA_SPARKLE_RECOVERY_EFFECTS: externalRecoveryCalls, TELA_SPARKLE_EXTERNAL_RECOVERY: root },
        encoding: "utf8", timeout: 10_000,
      });
      expect(externalRecovery.status, externalRecovery.stderr).toBe(0);
      expect(readFileSync(externalRecoveryCalls, "utf8").trimEnd().split("\n")).toEqual(finish);
      for (const reason of ["work_not_ready"]) {
        const calls = join(root, reason);
        const blocked = spawnSync(join(mac, "probe"), [], {
          env: { ...process.env, CFFIXED_USER_HOME: root, TELA_SPARKLE_ABORT_EFFECTS: effects,
            TELA_SPARKLE_BLOCKED_REASON: reason, TELA_SPARKLE_PREPARE_EFFECTS: calls },
          encoding: "utf8", timeout: 10_000,
        });
        expect(blocked.status, blocked.stderr).toBe(0);
        const args = readFileSync(calls, "utf8").trimEnd().split("\n");
        const wait = ["application-update", "wait", "--payload", app];
        expect(args.splice(0, wait.length)).toEqual(wait);
        const prepare = ["application-update", "prepare", "--target-build", "2", "--payload", app];
        expect(args.slice(0, prepare.length)).toEqual(prepare);
        expect(args).not.toContain("--interrupt-work");
        const retry = args.slice(prepare.length);
        expect(retry).toEqual(prepare);
      }
      expect(existsSync(effects)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000,
);
