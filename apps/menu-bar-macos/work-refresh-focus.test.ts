import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

(process.platform === "darwin" ? test : test.skip)("Work refresh preserves live AppKit editor focus and independent profile controls", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-work-refresh-focus-"));
  const src = resolve("apps/menu-bar-macos");
  try {
    const swift = (args: string[]) => spawnSync("/usr/bin/xcrun",
      ["swiftc", "-module-cache-path", join(root, "cache"), ...args], { encoding: "utf8", timeout: 90_000 });
    const library = join(root, "libSparkle.dylib");
    const stub = swift(["-emit-library", "-emit-module", "-module-name", "Sparkle",
      join(src, "sparkle-test-stub.swift"), "-o", library]);
    expect(stub.status, stub.stderr).toBe(0);
    const main = readFileSync(join(src, "menu-bar-main.swift"), "utf8");
    const entry = "\n@main\nstruct TelaMenuBarMain";
    expect(main.includes(entry)).toBe(true);
    const menu = join(root, "menu-bar-main.swift");
    writeFileSync(menu, main.split(entry)[0]!);
    const controller = join(root, "control-center.swift");
    writeFileSync(controller, readFileSync(join(src, "control-center.swift"), "utf8") + "\n"
      + readFileSync(join(src, "work-refresh-focus-tests.swift"), "utf8"));
    const binary = join(root, "probe");
    const sources = ["localization", "work-connection", "gemini-profile", "diagnostic-retention",
      "single-instance", "sparkle-update"].map(name => join(src, name + ".swift"));
    const compiled = swift(["-parse-as-library", ...sources, menu, controller, "-I", root, "-L", root,
      "-lSparkle", "-framework", "AppKit", "-Xlinker", "-rpath", "-Xlinker", root, "-o", binary]);
    expect(compiled.status, compiled.stderr).toBe(0);
    const run = spawnSync(binary, [root], { encoding: "utf8", timeout: 20_000,
      env: { PATH: process.env.PATH, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root,
        TELA_PACKAGED_LAUNCHER_EXECUTABLE: "/usr/bin/false" } });
    console.log(run.stdout);
    expect(run.status, [run.stdout, run.stderr, run.error?.message].join("\n")).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120_000);

(process.platform === "darwin" ? test : test.skip)("standalone Chat Control Center exposes only Chat pages and bypasses Work and Desktop plugin discovery", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-chat-gui-ui-"));
  const src = resolve("apps/menu-bar-macos");
  try {
    const main = readFileSync(join(src, "menu-bar-main.swift"), "utf8");
    const entry = "\n@main\nstruct TelaMenuBarMain";
    const menu = join(root, "menu-bar-main.swift");
    writeFileSync(menu, main.split(entry)[0]! + `
extension TelaMenuBarController {
  func verifyChatMenuIsolation() throws {
    precondition(updater == nil)
  }
}
`);
    const controller = join(root, "control-center.swift");
    writeFileSync(controller, readFileSync(join(src, "control-center.swift"), "utf8") + `
extension TelaControlCenterController {
  func verifyChatEdition() async throws {
    precondition(chatOnlyEdition)
    let sidebar = makeSidebar()
    let heading = sidebar.subviews.compactMap { $0 as? NSStackView }.first?.arrangedSubviews.first as? NSTextField
    precondition(heading?.stringValue == ProductBrand.chat)
    precondition(Set(navigationButtons.keys) == Set([.home, .remote, .settings]))
    await loadLocalPluginStatus()
    precondition(localPluginStatus == nil)
  }
}
@main struct Probe {
  @MainActor static func main() async throws {
    _ = NSApplication.shared
    try await TelaControlCenterController().verifyChatEdition()
    try TelaMenuBarController().verifyChatMenuIsolation()
    print("Chat pages and Work isolation verified")
  }
}
`);
    const binary = join(root, "probe");
    const sources = ["localization", "work-connection", "diagnostic-retention",
      "single-instance", "sparkle-update"].map(name => join(src, name + ".swift"));
    const compiled = spawnSync("/usr/bin/xcrun", ["swiftc", "-D", "TELA_CHAT_GUI", "-parse-as-library",
      "-module-cache-path", join(root, "cache"), ...sources, menu, controller, "-framework", "AppKit", "-o", binary],
      { encoding: "utf8", timeout: 90_000 });
    expect(compiled.status, compiled.stderr).toBe(0);
    const run = spawnSync(binary, [], { encoding: "utf8", timeout: 20_000,
      env: { PATH: process.env.PATH, HOME: root, CFFIXED_USER_HOME: root, TMPDIR: root,
        TELA_PACKAGED_LAUNCHER_EXECUTABLE: "/usr/bin/false" } });
    expect(run.status, [run.stdout, run.stderr, run.error?.message].join("\n")).toBe(0);
    expect(run.stdout).toContain("Chat pages and Work isolation verified");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 120_000);
