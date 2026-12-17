import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  applyPackagedInstallFromPayload, applyPackagedUpgradeFromPayload, buildPackagedPayload,
  CHAT_CONTROL_CENTER_EXECUTABLE, chatControlCenterPids, CURRENT_PACKAGED_LIFECYCLE,
  planPackagedInstallFromPayload, planPackagedUpgradeFromPayload, readOwnershipManifest,
  resolveProductPaths, withPackagedTransitionOwner, type ServiceRegistrationCommandRunner,
} from "@tela/product-lifecycle";
import { runProductUninstall } from "@tela/product-uninstall";
import { runPackagedChatControlCenter } from "./runtime";

const macTest = process.platform === "darwin" ? test : test.skip;
macTest("manual Chat GUI launch releases transition ownership; upgrade and uninstall quit only the owned application", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tela-chat-gui-ownership-")));
  const home = join(root, "home");
  mkdirSync(home);
  const pathOptions = { platform: "darwin" as const, home, environment: {} };
  const paths = resolveProductPaths(pathOptions);
  const installedGUI = join(paths.binaryRoot, CHAT_CONTROL_CENTER_EXECUTABLE);
  const fixture = join(root, "fixture.swift"), binary = join(root, "fixture"), launcher = join(root, "launcher");
  const bundleId = "org.chatgpttela.disposable." + crypto.randomUUID();
  const registrations = new Map<string, string>();
  const calls: string[] = [];
  const runner: ServiceRegistrationCommandRunner = { async run(command, args) {
    if (command !== "/bin/launchctl") throw Error("unexpected service manager command");
    calls.push(args.join(" "));
    const id = args.at(-1)!.split("/").at(-1)!.replace(/\.plist$/, "");
    if (args[0] === "bootstrap") registrations.set(id, args.at(-1)!);
    else if (args[0] === "bootout") registrations.delete(id);
    else if (args[0] === "print") return { exitCode: registrations.has(id) ? 0 : 1,
      stdout: registrations.has(id) ? `job = {\n path = ${registrations.get(id)}\n state = not running\n}\n` : "", stderr: "" };
    else if (args[0] !== "kickstart") throw Error("unexpected launchd action");
    return { exitCode: 0, stdout: "", stderr: "" };
  } };
  try {
    // A disposable AppKit process uses the production exact-executable quit helper.
    // It has a unique bundle ID, never reads Tela configuration, and never opens a window.
    writeFileSync(fixture, `import AppKit
@MainActor final class Delegate: NSObject, NSApplicationDelegate {
  func applicationDidFinishLaunching(_ notification: Notification) {
    let env = ProcessInfo.processInfo.environment
    let ready = ["pid": Int(getpid()), "parentPid": Int(getppid()), "productVersion": env["TELA_PRODUCT_VERSION"]!] as [String: Any]
    try! JSONSerialization.data(withJSONObject: ready).write(to: URL(fileURLWithPath: env["TELA_MENU_BAR_READY_FILE"]!), options: .atomic)
  }
}
@main struct Fixture {
  @MainActor static func main() {
    let args = Array(CommandLine.arguments.dropFirst())
    if let result = telaChatControlCenterCommand(args, reopen: Notification.Name(Bundle.main.bundleIdentifier! + ".reopen")) { exit(result) }
    guard args == ["--tela-chat-control-center"] else { exit(1) }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = Delegate()
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
  }
}`);
    execFileSync("/usr/bin/xcrun", ["swiftc", "-parse-as-library", resolve("apps/menu-bar-macos/localization.swift"), resolve("apps/menu-bar-macos/single-instance.swift"), fixture, "-o", binary]);
    writeFileSync(launcher, "fixture launcher", { mode: 0o755 });
    const payload = (version: string) => {
      const outputPath = join(root, version);
      return buildPackagedPayload({ outputPath, productVersion: version, edition: "chat", lifecycle: CURRENT_PACKAGED_LIFECYCLE,
        launcherSourcePath: launcher, menuBarSourcePath: binary, services: {
          gateway: { executableSourcePath: launcher }, chat: { executableSourcePath: launcher },
        }, finalizeStagedPayload() {
          const plist = join(outputPath, "ui/Tela.app/Contents/Info.plist");
          writeFileSync(plist, readFileSync(plist, "utf8").replace("io.tela.chat-control-center", bundleId));
          execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", join(outputPath, "ui/Tela.app")], { stdio: "ignore" });
        } }).outputPath;
    };
    const source = payload("1.0.0"), target = payload("1.0.1");
    const planned = await planPackagedInstallFromPayload({ payloadSourcePath: source, ...pathOptions, runner });
    await applyPackagedInstallFromPayload({ planned, payloadSourcePath: source, ...pathOptions, runner });
    expect([...registrations.keys()].sort()).toEqual(["io.tela.chat", "io.tela.gateway"]);
    expect(calls.some(call => call.includes("menu-bar"))).toBe(false);
    const launch = (args: string[] = []) => runPackagedChatControlCenter(args, { payloadRoot: paths.binaryRoot, pathOptions });
    await launch();
    const pids = chatControlCenterPids(installedGUI);
    expect(pids).toHaveLength(1);
    await launch();
    expect(chatControlCenterPids(installedGUI)).toEqual(pids);
    const owner = readOwnershipManifest(paths.installManifest)!;
    await withPackagedTransitionOwner({ paths, installId: owner.installId }, async () => {
      expect(chatControlCenterPids(installedGUI)).toEqual(pids);
    });
    // A helper launched from another package copy cannot quit the installed GUI.
    const foreign = Bun.spawnSync([join(source, CHAT_CONTROL_CENTER_EXECUTABLE), "--tela-chat-quit", String(pids[0])]);
    expect(foreign.exitCode).not.toBe(0);
    expect(chatControlCenterPids(installedGUI)).toEqual(pids);
    await launch(["quit"]);
    expect(chatControlCenterPids(installedGUI)).toEqual([]);
    await launch();
    const upgrade = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...pathOptions, runner });
    const services = { async inspect() { return "stopped" as const; }, async quiesce() {}, async resume() {} };
    await applyPackagedUpgradeFromPayload({ plan: upgrade, payloadSourcePath: target, ...pathOptions, runner, services });
    expect(chatControlCenterPids(installedGUI)).toEqual([]);
    expect(readOwnershipManifest(paths.installManifest)?.productVersion).toBe("1.0.1");
    await launch();
    expect(chatControlCenterPids(installedGUI)).toHaveLength(1);
    const uninstalled = await runProductUninstall({ ...pathOptions, mode: "apply", serviceRegistrationRunner: runner });
    expect(uninstalled).toMatchObject({ applied: true, failedCount: 0 });
    expect(chatControlCenterPids(installedGUI)).toEqual([]);
    expect(existsSync(paths.binaryRoot)).toBe(false);
    expect(calls.some(call => call.includes("menu-bar"))).toBe(false);
  } finally {
    // Only processes in this test's unique temporary directory can match.
    for (const pid of chatControlCenterPids(installedGUI)) process.kill(pid, "SIGTERM");
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
