import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { observeDiagnosticEvents, type StructuralDiagnosticEvent } from "@tela/core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  acquireProductActivity, productActivityPath, releaseProductActivity, applyPackagedInstallFromPayload, macApplicationUpdatePath, packagedProductManifestPath,
  PackagedServiceShutdownNotStartedError,
  planPackagedInstallFromPayload, readMacApplicationUpdate,
  readOwnershipManifest, prepareOwnedDirectory, type TelaServiceId,
} from "@tela/product-lifecycle";
import { LaunchdUpgradeRunner } from "../../../tests/support/launchd-upgrade-runner";
import { macAgentPath, MAC_LAUNCHER, renderMacBundleAgent } from "../../../packages/product-lifecycle/src/mac-background-registration";
import { applyPackagedRepairFromPayload, planPackagedRepairFromPayload, packagedMenuBarReadyPath, ServiceRegistrationInstaller, type ServiceRegistrationCommandRunner } from "@tela/product-lifecycle";
import { runProductUninstall } from "@tela/product-uninstall";
import { registerDeviceLocalChatPlugin } from "../../local-mcp/src/main";
import { LOCAL_CHAT_PLUGIN_VERSION } from "../../local-mcp/src/plugin-package";
import { ApplicationUpdateRecoveryError, restoreMissingApplicationSource, reviewMissingApplicationSource, runApplicationUpdate } from "./application-update";
import { verifyInstalledPackage } from "./runtime";
import { runPackagedServicesCommand } from "./services";

// These simulate macOS Sparkle/launchd updates with POSIX shell fixtures.
const macOnlyTest = process.platform === "win32" ? test.skip : test;

// Synthetic launchd tests need a synthetic uid where the host has no POSIX uid.
const needsFixtureUid = typeof process.getuid !== "function";
beforeAll(() => { if (needsFixtureUid) Object.defineProperty(process, "getuid", { value: () => 501, configurable: true }); });
afterAll(() => { if (needsFixtureUid) Reflect.deleteProperty(process, "getuid"); });

function writeBundledAgents(root: string) {
  for (const kind of ["chat", "gateway", "menu-bar"] as const) {
    const label = "io.tela." + kind;
    const file = macAgentPath(root, label);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, renderMacBundleAgent(label, MAC_LAUNCHER,
      kind === "menu-bar" ? ["--tela-open-at-login"] : ["service", kind], kind === "menu-bar"));
  }
}

async function fixture(root: string, application = true, nativeEngine = false, bundled = false) {
  const path = (value: string) => application ? value : value.replace(/^Contents\//, "");
  const source = join(root, "source.app"), home = join(root, "home");
  const nativePath = path("Contents/Helpers/native-engine/codex");
  if (nativeEngine) {
    mkdirSync(dirname(join(source, nativePath)), { recursive: true });
    writeFileSync(join(source, nativePath), "fixture native executable", { mode: 0o755 });
    writeFileSync(join(dirname(join(source, nativePath)), "codex-code-mode-host"), "fixture native helper", { mode: 0o755 });
  }
  const manifest = { version: 1, product: "tela", productVersion: "1.0.0",
    launcher: { executable: path("Contents/MacOS/tela") }, menuBar: { executable: path("Contents/MacOS/tela-menu-bar") },
    profileRuntime: { executable: path("Contents/Frameworks/Electron.app/Contents/MacOS/Electron"), entrypoint: path("Contents/Resources/runtime.js") },
    services: Object.fromEntries(["gateway", "chat"].map(id => [id, { executable: path(`Contents/Helpers/${id}`), arguments: [] }])),
    ...(nativeEngine ? { nativeEngine: { executable: nativePath, version: "0.159.0",
      sha256: createHash("sha256").update(readFileSync(join(source, nativePath))).digest("hex"), platform: "darwin" as const, architecture: process.arch,
      upstreamCommit: "a".repeat(40), patchSha256: "b".repeat(64), capabilities: ["model-local-compaction-v1"] } } : {}),
  };
  const files = [manifest.launcher.executable, manifest.menuBar.executable, manifest.profileRuntime.executable,
    manifest.profileRuntime.entrypoint, ...Object.values(manifest.services).map(service => service.executable)];
  for (const file of files) { mkdirSync(dirname(join(source, file)), { recursive: true }); writeFileSync(join(source, file), "fixture", { mode: 0o755 }); }
  writeFileSync(join(source, path("Contents/Info.plist")), "fixture-info");
  writeFileSync(join(source, path("Contents/Resources/build.txt")), "1");
  if (bundled) writeBundledAgents(source);
  writeFileSync(packagedProductManifestPath(source), JSON.stringify({ ...manifest, ...(bundled ? { macBundledAgents: 1 } : {}) }));
  const runner = new LaunchdUpgradeRunner(), options = { home, platform: "darwin" as const, environment: {}, runner };
  const planned = await planPackagedInstallFromPayload({ payloadSourcePath: source, ...options });
  const result = await applyPackagedInstallFromPayload({ planned, payloadSourcePath: source, ...options });
  expect(result.verify.ready).toBe(true);
  const paths = planned.blueprint.paths;
  const sourceRoot = paths.binaryRoot;
  const input = { payloadRoot: sourceRoot, options: { ...options, async shutdownService(service: TelaServiceId) {
    runner.jobs.get(`io.tela.${service}`)!.running = false;
  }, async waitUntilReady(service: TelaServiceId) {
    verifyInstalledPackage({ payloadRoot: sourceRoot, pathOptions: options, service });
  } }, verifySignature() {}, readBuild(app: string) { return readFileSync(join(app, "Contents/Resources/build.txt"), "utf8"); } };
  for (const [id, job] of runner.jobs) job.running = !(bundled && id.endsWith("menu-bar"));
  runner.calls.length = 0;
  return { input, runner, paths, manifest, sourceRoot, source };
}

macOnlyTest("replacement finish refuses a three-service preview ledger without touching the replacement or recovery journal", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-preview-refusal-"));
  try {
    const f = await fixture(root, true, false, true);
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    const owner = readOwnershipManifest(f.paths.installManifest)!;
    const chat = owner.resources.find(r => r.id === "chat-service")!;
    writeFileSync(f.paths.installManifest, JSON.stringify({ ...owner, resources: [...owner.resources,
      { ...chat, id: "codex-service", owner: "codex", registrationId: "io.tela.codex" }] }));
    const journalPath = macApplicationUpdatePath(f.paths);
    const journal = readFileSync(journalPath);
    const ownership = readFileSync(f.paths.installManifest);
    // The previous updater has already replaced the app. B must not claim or alter it.
    const target = packagedProductManifestPath(f.sourceRoot);
    writeFileSync(target, JSON.stringify({ ...f.manifest, productVersion: "2.0.0", macBundledAgents: 1 }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    const replacement = readFileSync(target);
    const calls = [...f.runner.calls];
    const message = "Use the previous Tela version to uninstall with data kept, then install this version.";
    await expect(runApplicationUpdate("finish", f.input)).rejects.toThrow(message);
    await expect(runApplicationUpdate("cancel", f.input)).rejects.toThrow(message);
    expect(f.runner.calls).toEqual(calls);
    expect(readFileSync(f.paths.installManifest)).toEqual(ownership);
    expect(readFileSync(journalPath)).toEqual(journal);
    expect(readFileSync(target)).toEqual(replacement);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

macOnlyTest.each(["registration error", "stale enabled status"])("legacy Sparkle update resumes after %s and restores only the previously running services", async failure => {
  const root = mkdtempSync(join(tmpdir(), "tela-bundled-migration-"));
  const events: StructuralDiagnosticEvent[] = [];
  const unobserve = observeDiagnosticEvents(event => {
    if (event.stage === "mac_background_registration_failed" || event.stage === "application_update_phase_failed") events.push(event);
  });
  try {
    const f = await fixture(root);
    const old = readOwnershipManifest(f.paths.installManifest)!;
    const registrations = old.resources.filter(r => r.kind === "service-registration");
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    writeBundledAgents(f.sourceRoot);
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0", macBundledAgents: 1 }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    f.runner.failBundledRegistrationOnce = failure === "registration error";
    f.runner.staleBundledStatusOnce = failure === "stale enabled status";
    const callsBeforeFinish = f.runner.calls.length;
    const rejected = await runApplicationUpdate("finish", f.input).catch(error => error);
    expect(rejected).toBeInstanceOf(ApplicationUpdateRecoveryError);
    const diagnostic = events.find(event => event.stage === "mac_background_registration_failed");
    expect(diagnostic).toMatchObject(failure === "registration error"
      ? { service: "chat", action: "register", error_domain: "SMAppServiceErrorDomain", error_code: 22,
          phase: "service_management", status_before: "notRegistered", status_after: "notRegistered", exit_code: 1 }
      : { service: "chat", action: "status", reason_class: "unowned_registration", status_before: "enabled", status_after: "enabled" });
    expect(JSON.stringify(diagnostic)).not.toContain("fixture private detail");
    expect(events).toContainEqual(expect.objectContaining({ stage: "application_update_phase_failed", action: "finish", phase: "registration_install", service: "chat" }));
    expect(readMacApplicationUpdate(f.paths)).toMatchObject({ phase: "resuming", resumedServices: [] });
    expect(f.runner.calls.slice(callsBeforeFinish).filter(call => call.startsWith("--tela-background-registration register"))).toHaveLength(failure === "registration error" ? 1 : 0);
    expect([...f.runner.jobs.values()].every(job => !job.running)).toBe(true);
    for (const r of registrations) expect(existsSync(r.identity!.definitionPath!)).toBe(false);
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: true, productVersion: "2.0.0" });
    const current = readOwnershipManifest(f.paths.installManifest)!;
    expect(current.installId).toBe(old.installId);
    expect(current.resources.filter(r => r.kind === "service-registration")).toHaveLength(3);
    for (const r of current.resources) if (r.kind === "service-registration") {
      expect(r.identity?.macBundleProgram).toBe(MAC_LAUNCHER);
      expect(existsSync(r.identity!.definitionPath!)).toBe(true);
      expect(f.runner.jobs.get(r.registrationId)?.bundled).toBe(true);
    }
    expect(f.runner.jobs.get("io.tela.chat")?.running).toBe(true);
    expect(f.runner.jobs.get("io.tela.gateway")?.running).toBe(true);
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
    const calls = [...f.runner.calls];
    await runApplicationUpdate("finish", f.input);
    expect(f.runner.calls).toEqual(calls);
  } finally { unobserve?.(); rmSync(root, { recursive: true, force: true }); }
});

test("migration refuses a modified legacy registration before releasing any other registration", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-bundled-foreign-"));
  try {
    const f = await fixture(root);
    const registrations = readOwnershipManifest(f.paths.installManifest)!.resources.filter(r => r.kind === "service-registration");
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    const edited = registrations.at(-1)!.identity!.definitionPath!;
    writeFileSync(edited, "external edit");
    writeBundledAgents(f.sourceRoot);
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0", macBundledAgents: 1 }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    await expect(runApplicationUpdate("finish", f.input)).rejects.toThrow("legacy registration was modified");
    expect(readFileSync(edited, "utf8")).toBe("external edit");
    for (const r of registrations) expect(existsSync(r.identity!.definitionPath!)).toBe(true);
    expect(f.runner.calls.some(call => call.startsWith("--tela-background-registration register"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

macOnlyTest("bundled registration survives update cancellation, normal repair, keep-data removal and full removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-bundled-lifecycle-"));
  try {
    const f = await fixture(root, true, false, true);
    const owner = readOwnershipManifest(f.paths.installManifest)!;
    const original = owner.resources.filter(r => r.kind === "service-registration");
    expect(original).toHaveLength(3);
    expect([...f.runner.jobs.values()].every(job => job.bundled)).toBe(true);
    for (const r of original) expect(existsSync(join(root, "home/Library/LaunchAgents", r.registrationId + ".plist"))).toBe(false);
    await prepareOwnedDirectory({ manifestPath: f.paths.installManifest, installId: owner.installId,
      productVersion: owner.productVersion, resource: { kind: "directory", id: "product-config", owner: "product", path: f.paths.configRoot, dataClass: "config" } });
    const saved = join(f.paths.configRoot, "saved.json");
    writeFileSync(saved, "keep exact bytes");
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    expect(f.runner.jobs.size).toBe(0);
    expect(await runApplicationUpdate("cancel", f.input)).toMatchObject({ ready: true, restored: true });
    expect(f.runner.jobs.size).toBe(3);
    // Healthy menu registration does not get unregistered/re-registered for a repair.
    const opts = { ...f.input.options, payloadSourcePath: f.source };
    f.runner.onOpen = () => {
      mkdirSync(f.paths.runtimeRoot, { recursive: true });
      writeFileSync(packagedMenuBarReadyPath(f.paths), JSON.stringify({ pid: process.pid, productVersion: "1.0.0" }));
    };
    const controller = { async inspect(service: TelaServiceId) { return f.runner.jobs.get("io.tela." + service)?.running ? "running" as const : "stopped" as const; },
      async quiesce(service: TelaServiceId) { f.runner.jobs.get("io.tela." + service)!.running = false; },
      async resume(service: TelaServiceId) { f.runner.jobs.get("io.tela." + service)!.running = true; } };
    f.runner.jobs.delete("io.tela.chat");
    let plan = await planPackagedRepairFromPayload(opts);
    expect(plan.services.find(s => s.service === "chat")?.action).toBe("repair");
    let count = f.runner.calls.length;
    await applyPackagedRepairFromPayload({ ...opts, plan, services: controller });
    expect(f.runner.calls.slice(count).filter(c => c.startsWith("--tela-background-registration register"))).toHaveLength(1);
    expect(f.runner.calls.slice(count).some(c => c.startsWith("--tela-background-registration unregister"))).toBe(false);
    writeFileSync(join(f.sourceRoot, "Contents/Resources/runtime.js"), "damaged runtime");
    plan = await planPackagedRepairFromPayload(opts);
    expect(plan.payload.action).toBe("repair");
    await applyPackagedRepairFromPayload({ ...opts, plan, services: controller });
    expect(readFileSync(join(f.sourceRoot, "Contents/Resources/runtime.js"), "utf8")).toBe("fixture");
    for (const job of f.runner.jobs.values()) job.running = false;
    const uninstall = (removeData: boolean) => runProductUninstall({ ...f.input.options, mode: "apply", removeData,
      serviceRegistrationRunner: f.runner, executingBinaryPath: process.execPath });
    f.runner.failBundledRemovalOnce = true;
    expect((await uninstall(false)).failedCount).toBe(1);
    expect(existsSync(f.sourceRoot)).toBe(true);
    expect(readFileSync(saved, "utf8")).toBe("keep exact bytes");
    expect((await uninstall(false)).failedCount).toBe(0);
    expect(f.runner.jobs.size).toBe(0);
    expect(existsSync(f.sourceRoot)).toBe(false);
    for (const r of original) expect(existsSync(r.identity!.markerPath)).toBe(false);
    expect(readFileSync(saved, "utf8")).toBe("keep exact bytes");
    const planned = await planPackagedInstallFromPayload(opts);
    expect((await applyPackagedInstallFromPayload({ ...opts, planned })).verify.ready).toBe(true);
    expect(readOwnershipManifest(f.paths.installManifest)?.installId).toBe(owner.installId);
    expect(await uninstall(true)).toMatchObject({ failedCount: 0, manifestRemoved: true });
    expect(f.runner.jobs.size).toBe(0);
    expect(existsSync(f.sourceRoot)).toBe(false);
    expect(existsSync(saved)).toBe(false);
    for (const r of original) expect(existsSync(r.identity!.markerPath)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

macOnlyTest("bundled-to-bundled replacement and approval-required ownership remain explicit", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-bundled-replacement-"));
  try {
    const f = await fixture(root, true, false, true);
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0", macBundledAgents: 1 }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: true, productVersion: "2.0.0" });
    expect(f.runner.jobs.size).toBe(3);
    const current = readOwnershipManifest(f.paths.installManifest)!;
    // An unloaded job with a pre-existing disabled registration is not ours
    // merely because the label and sealed plist match.
    const entry = current.resources.find(r => r.id === "chat-service");
    if (entry?.kind !== "service-registration") throw Error("missing fixture service");
    const marker = entry.identity!.markerPath;
    const markerBytes = readFileSync(marker);
    rmSync(marker);
    f.runner.jobs.delete(entry.registrationId);
    f.runner.approvalRequired = true;
    const plan = await planPackagedInstallFromPayload({ ...f.input.options, payloadSourcePath: f.sourceRoot });
    const desired = plan.blueprint.services.find(s => s.service === "chat")!;
    const installer = new ServiceRegistrationInstaller({ platform: "darwin", runner: f.runner });
    const before = f.runner.calls.length;
    await expect(installer.install({ manifestPath: f.paths.installManifest, manifest: current, resource: desired.resource, definition: desired.definition })).rejects.toThrow("has no Tela ownership marker");
    expect(existsSync(marker)).toBe(false);
    expect(f.runner.calls.slice(before).some(c => c.startsWith("--tela-background-registration register"))).toBe(false);
    writeFileSync(marker, markerBytes);
    await expect(installer.install({ manifestPath: f.paths.installManifest, manifest: current, resource: desired.resource, definition: desired.definition })).rejects.toThrow("System Settings");
    expect(readFileSync(marker)).toEqual(markerBytes);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Synthetic launchd only; signature storage is separately tested with real codesign.
test("update phases retain failure evidence and reject changed payloads before stopping services", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-update-phase-cost-"));
  const events: StructuralDiagnosticEvent[] = [];
  const unobserve = observeDiagnosticEvents(event => { if (event.event === "chatgpt_tela_update") events.push(event); });
  try {
    const f = await fixture(root);
    await expect(runApplicationUpdate("prepare", { ...f.input, targetBuild: "2",
      verifySignature() { throw Error("private failure detail must not be logged"); },
    })).rejects.toThrow("private failure detail");
    expect(events.find(event => event.stage === "application_update_phase_failed" && event.phase === "signature"))
      .toMatchObject({ action: "prepare", outcome: "failed", duration_ms: expect.any(Number) });
    expect(f.runner.calls).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("private failure detail");
    const file = join(f.sourceRoot, "Contents/Resources/runtime.js");
    writeFileSync(file, "changed payload");
    await expect(runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" })).rejects.toThrow("ownership/receipt");
    expect(events.find(event => event.stage === "application_update_phase_failed" && event.phase === "payload_verification"))
      .toMatchObject({ action: "prepare", outcome: "failed", duration_ms: expect.any(Number) });
    expect(f.runner.calls).toEqual([]);
    writeFileSync(file, "fixture");
    events.length = 0;
    expect(await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" })).toMatchObject({ prepared: true });
    expect(events.filter(event => event.phase === "service_stop" && event.stage === "application_update_phase_finished")
      .map(event => event.service)).toEqual(["gateway", "chat"]);
    expect(events.at(-1)).toMatchObject({ phase: "transition", outcome: "completed", duration_ms: expect.any(Number) });
  } finally { unobserve?.(); rmSync(root, { recursive: true, force: true }); }
});

test("removed Desktop close action is rejected before update", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-legacy-close-"));
  try {
    const home = join(root, "home");
    mkdirSync(home);
    const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? "",
      APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
      XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: join(home, "cache"),
      TELA_LIFECYCLE_WORKER: "1", TELA_DIAGNOSTIC_FILE: join(root, "diagnostic.jsonl") };
    for (const plan of [[], ["{}"], [JSON.stringify({ instanceId: "old-service", profiles: [] })]]) {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "application-update", "prepare",
        "--target-build", "2", "--close-chatgpt", ...plan, "--payload", join(root, "missing.app")],
        { env, stdout: "pipe", stderr: "pipe" });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain("application-update");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an older or equivalent update build never quiesces the installed app", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-older-build-"));
  try {
    const f = await fixture(root);
    const input = { ...f.input, readBuild: () => "10.2" };
    for (const targetBuild of ["9.20", "10.2.0"]) {
      await expect(runApplicationUpdate("prepare", { ...input, targetBuild })).rejects.toThrow("newer numeric build");
    }
    expect(f.runner.calls).toEqual([]);
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

macOnlyTest.each([false, true])("Sparkle replacement restores only prior running services and promotes external metadata (Chat running: %s)", async chatRunning => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-settlement-"));
  try {
    const f = await fixture(root);
    // The plugin refresh asks the host's Codex CLI; never depend on ChatGPT being installed here.
    const codex = join(root, "codex-fixture");
    writeFileSync(codex, "#!/bin/sh\nprintf '{\"installed\":[]}'\n", { mode: 0o755 });
    f.input.options.environment = { CHATGPT_EXECUTABLE: codex, CODEX_EXECUTABLE: codex };
    f.runner.jobs.get("io.tela.chat")!.running = chatRunning;
    const launcher = join(f.sourceRoot, f.manifest.launcher.executable);
    await registerDeviceLocalChatPlugin({ paths: f.paths, launcherExecutablePath: launcher,
      marketplacePath: join(root, "personal", "marketplace.json") });
    const pluginManifest = join(f.paths.stateRoot, "install/local-chat-plugin/plugins/tela-local-chat/.codex-plugin/plugin.json");
    const old = { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "tela-local-chat", version: "0.0.2", description: "Device-local Tela Chat MCP" };
    writeFileSync(pluginManifest, JSON.stringify(old));
    const executablePaths = [f.manifest.menuBar.executable, f.manifest.launcher.executable,
      ...Object.values(f.manifest.services).map(service => service.executable)];
    const observedStops: TelaServiceId[] = [], observedResumes: TelaServiceId[] = [];
    f.input.options.shutdownService = async service => {
      for (const path of executablePaths) expect(readFileSync(join(f.sourceRoot, path), "utf8")).toBe("fixture");
      observedStops.push(service);
      f.runner.jobs.get(`io.tela.${service}`)!.running = false;
    };
    f.input.options.waitUntilReady = async service => {
      for (const path of executablePaths) expect(readFileSync(join(f.sourceRoot, path), "utf8")).toBe("replacement fixture");
      observedResumes.push(service);
      verifyInstalledPackage({ payloadRoot: f.sourceRoot, pathOptions: f.input.options, service });
    };
    expect(await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" })).toMatchObject({ prepared: true });
    expect(observedStops).toEqual(chatRunning ? ["gateway", "chat"] : ["gateway"]);
    expect(observedResumes).toEqual([]);
    expect(JSON.parse(readFileSync(pluginManifest, "utf8")).version).toBe("0.0.2");
    expect(readMacApplicationUpdate(f.paths)?.phase).toBe("ready");
    expect([...f.runner.jobs.keys()]).toEqual(["io.tela.menu-bar"]);
    const before = [...f.runner.calls];
    const serviceInput = { payloadRoot: f.sourceRoot, pathOptions: f.input.options, runner: f.runner };
    await expect(runPackagedServicesCommand(["services", "start"], serviceInput)).rejects.toThrow("application update has not admitted this service restart");
    await expect(runPackagedServicesCommand(["services", "restart", "chat"], serviceInput)).rejects.toThrow("application update has not admitted this service restart");
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: false, prepared: true });
    expect(await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" })).toMatchObject({ prepared: true });
    expect(f.runner.calls).toEqual(before); // Resume a prepared Sparkle handoff without re-stopping or restoring source.

    // Simulates Sparkle's already authenticated replacement at the same app path.
    // Old prepare records require no close plan for the new launcher to finish.
    expect(Object.keys(readMacApplicationUpdate(f.paths)!)).not.toContain("closePlan");
    for (const path of executablePaths) writeFileSync(join(f.sourceRoot, path), "replacement fixture");
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0" }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: true, restored: true, productVersion: "2.0.0", localPlugin: "updated" });
    expect(observedResumes).toEqual(chatRunning ? ["chat", "gateway"] : ["gateway"]);
    expect(readOwnershipManifest(f.paths.installManifest)?.productVersion).toBe("2.0.0");
    expect(JSON.parse(readFileSync(pluginManifest, "utf8"))).toMatchObject({ version: LOCAL_CHAT_PLUGIN_VERSION });
    expect(JSON.parse(readFileSync(pluginManifest, "utf8")).hooks).toBeUndefined();
    expect(f.runner.jobs.get("io.tela.chat")?.running).toBe(chatRunning);
    expect(f.runner.jobs.get("io.tela.gateway")?.running).toBe(true);
    expect(existsSync(macApplicationUpdatePath(f.paths))).toBe(false);
    const calls = [...f.runner.calls];
    await runApplicationUpdate("finish", f.input);
    expect(f.runner.calls).toEqual(calls); // Startup reconciliation never sends another model/tool/service action.
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("active-work refusal is before any shutdown or app-termination permission", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-active-"));
  try {
    const f = await fixture(root); let stops = 0;
    await expect(runApplicationUpdate("prepare", { ...f.input, targetBuild: "2", options: { ...f.input.options,
      async shutdownService() { stops++; }, async prepareShutdownService() { throw new PackagedServiceShutdownNotStartedError("chat"); },
    } })).rejects.toThrow();
    expect(stops).toBe(0);
    expect(f.runner.calls.some(call => call.startsWith("bootout") || call.startsWith("kickstart"))).toBe(false);
    expect(existsSync(macApplicationUpdatePath(f.paths))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("shutdown refusal after a peer stopped restores that peer and keeps source version", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-refusal-"));
  try {
    const f = await fixture(root);
    f.runner.jobs.get("io.tela.chat")!.running = true;
    await expect(runApplicationUpdate("prepare", { ...f.input, targetBuild: "2", options: { ...f.input.options,
      async shutdownService(service) {
        if (service === "chat") throw new PackagedServiceShutdownNotStartedError("chat");
        await f.input.options.shutdownService(service);
      },
    } })).rejects.toThrow();
    expect(f.runner.jobs.get("io.tela.gateway")?.running).toBe(true);
    expect(f.runner.jobs.get("io.tela.chat")?.running).toBe(true);
    expect(readOwnershipManifest(f.paths.installManifest)?.productVersion).toBe("1.0.0");
    expect(existsSync(macApplicationUpdatePath(f.paths))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an aborted Sparkle install restores the unchanged source without another shutdown", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-abort-"));
  try {
    const f = await fixture(root);
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ prepared: true, ready: false });
    const temporary = macApplicationUpdatePath(f.paths) + ".pending";
    writeFileSync(temporary, "interrupted scratch write");
    f.runner.calls.length = 0;
    expect(await runApplicationUpdate("cancel", f.input)).toMatchObject({ ready: true, productVersion: "1.0.0" });
    expect(f.runner.calls.some(call => call.startsWith("bootout"))).toBe(false);
    expect(existsSync(macApplicationUpdatePath(f.paths))).toBe(false);
    expect(existsSync(temporary)).toBe(false);
    f.runner.calls.length = 0;
    expect(await runApplicationUpdate("cancel", { ...f.input,
      verifySignature() { throw Error("no pending update must not reverify the app"); },
      readBuild() { throw Error("no pending update must not read the build"); },
    })).toMatchObject({ ready: true });
    expect(f.runner.calls).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("missing app recovery reviews only the exact signed source and leaves the handoff intact", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-missing-app-source-"));
  try {
    const f = await fixture(root);
    const readBootSession = () => "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2", readBootSession });
    const journal = macApplicationUpdatePath(f.paths);
    const prepared = readFileSync(journal);
    const previous = join(root, "previous.app");
    renameSync(f.sourceRoot, previous);
    f.runner.calls.length = 0;
    const review = { ...f.input, payloadRoot: previous, readBootSession };
    let signed = false;
    expect(reviewMissingApplicationSource({ ...review, verifySignature(path) {
      expect(path).toBe(realpathSync(previous));
      signed = true;
    } })).toEqual({ applicationPath: join(realpathSync(dirname(f.sourceRoot)), "Tela.app"), sourceBuild: "1", targetBuild: "2", status: "restart-required" });
    expect(signed).toBe(true);
    expect(() => reviewMissingApplicationSource({ ...review, verifySignature() { throw Error("invalid signature"); } }))
      .toThrow("invalid signature");
    const file = join(previous, "Contents/Resources/runtime.js");
    writeFileSync(file, "different package with the same version");
    expect(() => reviewMissingApplicationSource(review)).toThrow("exact previous Tela app");
    symlinkSync(join(root, "absent"), f.sourceRoot, process.platform === "win32" ? "junction" : "dir");
    expect(() => reviewMissingApplicationSource(review)).toThrow("app path is occupied");
    expect(readFileSync(journal)).toEqual(prepared);
    expect(f.runner.calls).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

(process.platform === "darwin" ? test : test.skip)("restoration publishes the signed source exclusively after reboot", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-restore-source-"));
  try {
    const f = await fixture(root);
    const before = () => "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
    const after = () => "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2", readBootSession: before });
    const previous = join(root, "previous.app");
    renameSync(f.sourceRoot, previous);
    const source = { ...f.input, payloadRoot: previous };
    await expect(restoreMissingApplicationSource({ ...source, readBootSession: before })).rejects.toThrow("restart macOS");
    expect(existsSync(f.sourceRoot)).toBe(false);
    await expect(restoreMissingApplicationSource({ ...source, readBootSession: after, verifySignature(path) {
      if (path !== realpathSync(previous)) mkdirSync(f.sourceRoot);
    } })).rejects.toThrow("could not be restored");
    expect(existsSync(join(f.sourceRoot, "Contents"))).toBe(false);
    rmSync(f.sourceRoot, { recursive: true });
    expect(await restoreMissingApplicationSource({ ...source, readBootSession: after }))
      .toEqual({ applicationPath: realpathSync(f.sourceRoot) });
    expect(existsSync(previous)).toBe(true);
    expect(readMacApplicationUpdate(f.paths)?.phase).toBe("ready");
    expect(await runApplicationUpdate("finish", { ...f.input, readBootSession: after }))
      .toMatchObject({ restored: true, sourceRestoredFor: "2" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("UI process loss after preparation leaves a handoff for explicit restart settlement", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-process-exit-"));
  try {
    const f = await fixture(root);
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    const afterPreparation = [...f.runner.calls];
    // All Swift callbacks and their installHandler belong to the exited UI process.
    // A newly launched UI can only ask the existing lifecycle to reconcile bytes.
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: false, prepared: true });
    expect(f.runner.calls).toEqual(afterPreparation);
    expect(readMacApplicationUpdate(f.paths)).toMatchObject({ phase: "ready", targetBuild: "2" });
    // Explicit cancellation after the replacement was not observed is the only
    // source restoration; the stale approval cannot install anything by itself.
    expect(await runApplicationUpdate("cancel", f.input)).toMatchObject({ ready: true, restored: true });
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
    const afterCancellation = [...f.runner.calls];
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: true });
    expect(f.runner.calls).toEqual(afterCancellation);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("an exact prepared source resumes after a different boot, without repeating shutdown", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-prior-boot-"));
  try {
    const f = await fixture(root);
    const before = () => "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
    const after = () => "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2", readBootSession: before });
    expect(readMacApplicationUpdate(f.paths)?.sourceBootSession).toBe(before());
    f.runner.calls.length = 0;
    for (const readBootSession of [before, () => undefined]) {
      expect(await runApplicationUpdate("finish", { ...f.input, readBootSession }))
        .toMatchObject({ ready: false, prepared: true, targetBuild: "2" });
      expect(f.runner.calls).toEqual([]);
    }
    expect(await runApplicationUpdate("finish", { ...f.input, readBootSession: after }))
      .toMatchObject({ ready: true, restored: true, sourceRestoredFor: "2" });
    expect(f.runner.calls.some(call => call.startsWith("bootout"))).toBe(false);
    expect(f.runner.jobs.get("io.tela.chat")?.running).toBe(true);
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

macOnlyTest("killing the deferred wait worker leaves no install authority for the recreated process", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-wait-exit-"));
  const entered = join(root, "wait-entered"), effects = join(root, "effects");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let observer: ReturnType<typeof watch> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const f = await fixture(root);
    for (const job of f.runner.jobs.values()) job.running = true;
    const beforeManifest = readFileSync(f.paths.installManifest, "utf8");
    const code = [
      'import { appendFileSync, watch, writeFileSync } from "node:fs";',
      'import { runApplicationUpdate } from "./apps/packaged-launcher/src/application-update.ts";',
      'import { LaunchdUpgradeRunner } from "./tests/support/launchd-upgrade-runner.ts";',
      'const runner = new LaunchdUpgradeRunner();',
      'for (const [label, job] of JSON.parse(process.env.TELA_FIXTURE_JOBS!)) runner.jobs.set(label, job);',
      'const originalRun = runner.run.bind(runner);',
      'runner.run = async (command, args) => { if (args[0] !== "print") appendFileSync(process.env.TELA_FIXTURE_EFFECTS!, args[0] + "\\n"); return originalRun(command, args); };',
      'await runApplicationUpdate("wait", { payloadRoot: process.env.TELA_FIXTURE_APP!,',
      '  options: { home: process.env.TELA_FIXTURE_HOME!, platform: "darwin", environment: {}, runner },',
      '  waitForShutdownService: async (service) => {',
      '    writeFileSync(process.env.TELA_FIXTURE_ENTERED!, service);',
      '    await new Promise<void>(() => { watch(process.env.TELA_FIXTURE_HOME!, () => {}); });',
      '  }',
      '});',
    ].join("\n");
    const ready = new Promise<void>(resolve => {
      observer = watch(root, () => {
        if (existsSync(entered)) { observer?.close(); resolve(); }
      });
      if (existsSync(entered)) { observer.close(); resolve(); }
    });
    child = Bun.spawn([process.execPath, "-e", code], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin",
        TELA_FIXTURE_APP: f.sourceRoot, TELA_FIXTURE_HOME: join(root, "home"),
        TELA_FIXTURE_JOBS: JSON.stringify([...f.runner.jobs]),
        TELA_FIXTURE_ENTERED: entered, TELA_FIXTURE_EFFECTS: effects },
      stdout: "ignore", stderr: "ignore",
    });
    const running = child;
    deadline = setTimeout(() => running.kill("SIGKILL"), 15_000);
    await Promise.race([ready, running.exited.then(code => { throw Error(`observer exited before entering wait (${code})`); })]);
    expect(child.exitCode).toBeNull();
    child.kill("SIGKILL");
    expect(await child.exited).not.toBe(0);
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
    expect(readFileSync(f.paths.installManifest, "utf8")).toBe(beforeManifest);
    expect(existsSync(effects)).toBe(false);
    expect([...f.runner.jobs.values()].every(job => job.running)).toBe(true);
    // Fresh UI startup has no stale application-update approval to settle.
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: true });
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
  } finally {
    if (deadline) clearTimeout(deadline);
    observer?.close();
    if (child && child.exitCode === null) { child.kill("SIGKILL"); await child.exited; }
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

macOnlyTest("UI-only exit closes wait owner pipe and settles its abandoned observer", async () => {
  // Disposable UI parent + read-only Tela wait worker. No Sparkle helper,
  // signed archive, real service, or installed consumer app is exercised.
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-ui-exit-"));
  const entered = join(root, "wait-entered");
  const done = join(root, "wait-settled"), pidFile = join(root, "observer-pid");
  const effects = join(root, "effects");
  let ui: ReturnType<typeof Bun.spawn> | undefined;
  let waitPid: number | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const observers = new Set<ReturnType<typeof watch>>();
  const whenCreated = (path: string) => new Promise<void>(resolve => {
    const observer = watch(root, () => {
      if (!existsSync(path)) return;
      observer.close();
      observers.delete(observer);
      resolve();
    });
    observers.add(observer);
    if (existsSync(path)) { observer.close(); observers.delete(observer); resolve(); }
  });
  try {
    const f = await fixture(root);
    for (const job of f.runner.jobs.values()) job.running = true;
    const beforeManifest = readFileSync(f.paths.installManifest, "utf8");
    const waitCode = [
      'import { appendFileSync, writeFileSync } from "node:fs";',
      'import { runApplicationUpdate } from "./apps/packaged-launcher/src/application-update.ts";',
      'import { LaunchdUpgradeRunner } from "./tests/support/launchd-upgrade-runner.ts";',
      'const runner = new LaunchdUpgradeRunner();',
      'for (const [label, job] of JSON.parse(process.env.TELA_FIXTURE_JOBS!)) runner.jobs.set(label, job);',
      'const originalRun = runner.run.bind(runner);',
      'runner.run = async (command, args) => {',
      '  if (args[0] !== "print") appendFileSync(process.env.TELA_FIXTURE_EFFECTS!, args[0] + "\\n");',
      '  return originalRun(command, args);',
      '};',
      'const owner = new AbortController();',
      'process.stdin.once("end", () => owner.abort());',
      'process.stdin.resume();',
      'try { await runApplicationUpdate("wait", { payloadRoot: process.env.TELA_FIXTURE_APP!,',
      '  waitSignal: owner.signal,',
      '  options: { home: process.env.TELA_FIXTURE_HOME!, platform: "darwin", environment: {}, runner },',
      '  waitForShutdownService: async (service, signal) => {',
      '    if (service !== "chat") return;',
      '    writeFileSync(process.env.TELA_FIXTURE_ENTERED!, "waiting");',
      '    await new Promise<void>((_, reject) => {',
      '      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });',
      '    });',
      '  },',
      '}); } catch (error) { if (!owner.signal.aborted) throw error; }',
      'finally { process.stdin.pause(); writeFileSync(process.env.TELA_FIXTURE_DONE!, "owner-closed"); }',
    ].join("\n");
    const uiCode = [
      'import { spawn } from "node:child_process";',
      'import { watch, writeFileSync } from "node:fs";',
      'const worker = spawn(process.execPath, ["-e", process.env.TELA_FIXTURE_WAIT_CODE!],',
      '  { detached: true, stdio: ["pipe", "ignore", "ignore"], cwd: process.cwd(), env: process.env });',
      'if (!worker.pid) throw Error("fixture worker did not start");',
      'worker.unref();',
      'writeFileSync(process.env.TELA_FIXTURE_PID!, String(worker.pid));',
      'watch(process.env.TELA_FIXTURE_ROOT!, () => {});',
    ].join("\n");
    ui = Bun.spawn([process.execPath, "-e", uiCode], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin",
        TELA_FIXTURE_WAIT_CODE: waitCode,
        TELA_FIXTURE_ROOT: root, TELA_FIXTURE_APP: f.sourceRoot,
        TELA_FIXTURE_HOME: join(root, "home"),
        TELA_FIXTURE_JOBS: JSON.stringify([...f.runner.jobs]),
        TELA_FIXTURE_ENTERED: entered,
        TELA_FIXTURE_DONE: done, TELA_FIXTURE_PID: pidFile,
        TELA_FIXTURE_EFFECTS: effects },
      stdout: "ignore", stderr: "ignore",
    });
    const running = ui;
    const timeout = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(Error("isolated UI exit fixture timed out")), 15_000);
    });
    await Promise.race([whenCreated(entered), running.exited.then(code => { throw Error(`UI fixture exited before waiting (${code})`); }), timeout]);
    waitPid = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isSafeInteger(waitPid) && waitPid > 0).toBe(true);
    ui.kill("SIGKILL"); // Only the disposable parent UI fixture, not its waiting child.
    expect(await ui.exited).not.toBe(0);
    await Promise.race([whenCreated(done), timeout]);
    expect(readFileSync(done, "utf8")).toBe("owner-closed");
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
    expect(readFileSync(f.paths.installManifest, "utf8")).toBe(beforeManifest);
    expect(existsSync(effects)).toBe(false);
    expect([...f.runner.jobs.values()].every(job => job.running)).toBe(true);
    // A newly constructed UI starts without any persisted "apply after work" callback.
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: true });
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
    expect(existsSync(effects)).toBe(false);
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
  } finally {
    if (deadline) clearTimeout(deadline);
    for (const observer of observers) observer.close();
    if (ui && ui.exitCode === null) { ui.kill("SIGKILL"); await ui.exited; }
    if (waitPid && !existsSync(done)) {
      try { process.kill(waitPid, "SIGKILL"); } catch { /* worker already exited */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("interrupted readiness resumes the target without re-stopping or restarting ready peers", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-resume-"));
  try {
    const f = await fixture(root);
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0" }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    // A delayed abort from the original UI must not restore the source after
    // Sparkle has replaced the app, even before the target ledger is promoted.
    const journal = macApplicationUpdatePath(f.paths);
    const prepared = readFileSync(journal);
    const sourceLedger = readFileSync(f.paths.installManifest);
    const preparedCalls = [...f.runner.calls];
    await expect(runApplicationUpdate("cancel", f.input)).rejects.toThrow("a replaced application cannot be cancelled back to source");
    expect(readFileSync(journal)).toEqual(prepared);
    expect(readFileSync(f.paths.installManifest)).toEqual(sourceLedger);
    expect(f.runner.calls).toEqual(preparedCalls);
    await expect(runApplicationUpdate("finish", { ...f.input, options: { ...f.input.options,
      async waitUntilReady(service) {
        if (service === "gateway") throw Error("readiness interrupted");
        await f.input.options.waitUntilReady(service);
      },
    } })).rejects.toThrow("readiness interrupted");
    expect(readMacApplicationUpdate(f.paths)).toMatchObject({ phase: "resuming", resumedServices: ["chat"] });
    const resuming = readFileSync(journal);
    const targetLedger = readFileSync(f.paths.installManifest);
    const resumingCalls = [...f.runner.calls];
    await expect(runApplicationUpdate("cancel", f.input)).rejects.toThrow("a replaced application cannot be cancelled back to source");
    expect(readFileSync(journal)).toEqual(resuming);
    expect(readFileSync(f.paths.installManifest)).toEqual(targetLedger);
    expect(f.runner.calls).toEqual(resumingCalls);
    f.runner.calls.length = 0;
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: true, restored: true });
    expect(f.runner.calls.filter(call => call.startsWith("bootout"))).toEqual(["bootout gui/" + process.getuid!() + "/io.tela.menu-bar"]);
    expect(f.runner.calls.some(call => call.startsWith("kickstart"))).toBe(false);
    expect(existsSync(macApplicationUpdatePath(f.paths))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("resuming ledger recovers through a signed newer build without losing installation ownership", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-newer-resume-"));
  try {
    const f = await fixture(root);
    const installId = readOwnershipManifest(f.paths.installManifest)!.installId;
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0" }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    const interrupted = { ...f.input, options: { ...f.input.options, async waitUntilReady(service: TelaServiceId) {
      if (service === "gateway") throw Error("readiness blocked by old build");
      await f.input.options.waitUntilReady(service);
    } } };
    await expect(runApplicationUpdate("finish", interrupted)).rejects.toThrow("readiness blocked by old build");
    expect(readMacApplicationUpdate(f.paths)).toMatchObject({ phase: "resuming", targetBuild: "2", resumeVersion: "2.0.0", resumedServices: ["chat"] });

    // A signed in-place replacement with the same build but changed bytes must
    // not borrow the existing resume checkpoint's authority.
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.1" }));
    const journal = readFileSync(macApplicationUpdatePath(f.paths));
    const ownership = readFileSync(f.paths.installManifest);
    await expect(runApplicationUpdate("finish", f.input)).rejects.toThrow("application changed during service restoration");
    expect(readFileSync(macApplicationUpdatePath(f.paths))).toEqual(journal);
    expect(readFileSync(f.paths.installManifest)).toEqual(ownership);

    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "3.0.0" }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "3");
    await expect(runApplicationUpdate("finish", { ...f.input, verifySignature() { throw Error("unsigned replacement"); } }))
      .rejects.toThrow("unsigned replacement");
    expect(readFileSync(macApplicationUpdatePath(f.paths))).toEqual(journal);
    await expect(runApplicationUpdate("finish", interrupted)).rejects.toThrow("readiness blocked by old build");
    const newer = readMacApplicationUpdate(f.paths)!;
    expect(newer).toMatchObject({ phase: "resuming", targetBuild: "3", resumeVersion: "3.0.0", resumedServices: ["chat"] });
    expect(newer.resumeFingerprint).not.toBe(newer.sourceFingerprint);
    expect(readOwnershipManifest(f.paths.installManifest)).toMatchObject({ installId, productVersion: "3.0.0" });
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: true, productVersion: "3.0.0", buildVersion: "3" });
    expect(verifyInstalledPackage({ payloadRoot: f.sourceRoot, pathOptions: f.input.options }).ownership.installId).toBe(installId);
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("resuming ledger permits only the exact signed source to cancel restoration", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-source-resume-"));
  try {
    const f = await fixture(root);
    const installId = readOwnershipManifest(f.paths.installManifest)!.installId;
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0" }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    await expect(runApplicationUpdate("finish", { ...f.input, options: { ...f.input.options,
      async waitUntilReady() { throw Error("old build cannot start"); },
    } })).rejects.toThrow("old build cannot start");
    expect(readMacApplicationUpdate(f.paths)?.phase).toBe("resuming");
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify(f.manifest));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "1");
    expect(await runApplicationUpdate("cancel", f.input))
      .toMatchObject({ ready: true, restored: true, productVersion: "1.0.0", sourceRestoredFor: "2" });
    expect(readOwnershipManifest(f.paths.installManifest)).toMatchObject({ installId, productVersion: "1.0.0" });
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery rechecks a previously resumed service after it exited", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-resume-exited-"));
  try {
    const f = await fixture(root);
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0" }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    await expect(runApplicationUpdate("finish", { ...f.input, options: { ...f.input.options,
      async waitUntilReady(service) {
        if (service === "gateway") throw Error("gateway startup interrupted");
        await f.input.options.waitUntilReady(service);
      },
    } })).rejects.toThrow("gateway startup interrupted");
    expect(readMacApplicationUpdate(f.paths)?.resumedServices).toEqual(["chat"]);
    f.runner.jobs.get("io.tela.chat")!.running = false;
    f.runner.calls.length = 0;
    expect(await runApplicationUpdate("finish", f.input)).toMatchObject({ ready: true, restored: true });
    expect(f.runner.jobs.get("io.tela.chat")?.running).toBe(true);
    expect(f.runner.calls.some(call => call.startsWith("kickstart") && call.includes("chat"))).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("restart settles a persisted pending stop only from its exact OS state", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-pending-stop-"));
  try {
    const f = await fixture(root);
    // Simulate losing the coordinator after gateway stopped and before the
    // stop request for chat received a result. Registrations remain loaded.
    const jobs = [...f.runner.jobs].map(([label, job]) => [label, { ...job }] as const);
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    for (const [label, job] of jobs) f.runner.jobs.set(label, job);
    const path = macApplicationUpdatePath(f.paths);
    const ready = readMacApplicationUpdate(f.paths)!;
    writeFileSync(path, JSON.stringify({ ...ready, phase: "quiescing", pendingStop: "chat",
      stoppedServices: ["gateway"] }));
    f.runner.jobs.get("io.tela.gateway")!.running = false;
    f.runner.jobs.get("io.tela.chat")!.running = true;
    await expect(runApplicationUpdate("cancel", f.input)).rejects.toThrow("shutdown has not been settled");
    expect(readMacApplicationUpdate(f.paths)?.pendingStop).toBe("chat");
    expect(f.runner.jobs.get("io.tela.chat")?.running).toBe(true);
    f.runner.jobs.get("io.tela.chat")!.running = false;
    expect(await runApplicationUpdate("cancel", f.input)).toMatchObject({ ready: true, restored: true });
    expect(f.runner.jobs.get("io.tela.chat")?.running).toBe(true);
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("split-payload keep-data removal migrates to one app without a compatibility installer", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-sparkle-migration-"));
  try {
    const old = await fixture(root, false);
    const owner = readOwnershipManifest(old.paths.installManifest)!;
    await prepareOwnedDirectory({ manifestPath: old.paths.installManifest, installId: owner.installId,
      productVersion: owner.productVersion, resource: { kind: "directory", id: "product-config",
        owner: "product", path: old.paths.configRoot, dataClass: "config" } });
    const saved = join(old.paths.configRoot, "saved-settings.json");
    writeFileSync(saved, '{"keep":"exact bytes"}');
    for (const job of old.runner.jobs.values()) job.running = false;
    const removed = await runProductUninstall({ ...old.input.options, mode: "apply", removeData: false,
      serviceRegistrationRunner: old.runner, executingBinaryPath: process.execPath });
    expect(removed).toMatchObject({ failedCount: 0, manifestRemoved: false });
    expect(existsSync(old.sourceRoot)).toBe(false);
    expect(old.runner.jobs.size).toBe(0);
    rmSync(join(root, "source.app"), { recursive: true });
    const next = await fixture(root);
    expect(next.sourceRoot).toBe(join(root, "home/Applications/Tela.app"));
    expect(readOwnershipManifest(next.paths.installManifest)?.installId).toBe(owner.installId);
    expect(readFileSync(saved, "utf8")).toBe('{"keep":"exact bytes"}');
    expect(existsSync(join(next.sourceRoot, ".tela-owner.json"))).toBe(false);
    expect(readOwnershipManifest(next.paths.installManifest)?.resources.filter(item => item.kind === "directory" && item.dataClass === "binary"))
      .toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const action of ['reinstall', 'remove'] as const) test(`manual app removal settles external ownership on ${action}`, async () => {
  const root=mkdtempSync(join(tmpdir(),'tela-removed-app-'));
  try {
    const f=await fixture(root), metadata=join(f.paths.stateRoot,'install/application');
    for(const job of f.runner.jobs.values())job.running=false;
    rmSync(f.sourceRoot,{recursive:true}); // Finder/Trash removes the app, not its external receipts.
    expect(existsSync(metadata)).toBe(true);
    if(action==='reinstall') {
      const options={...f.input.options,payloadSourcePath:join(root,'source.app')};
      const planned=await planPackagedInstallFromPayload(options);
      expect((await applyPackagedInstallFromPayload({...options,planned})).verify.ready).toBe(true);
      expect(existsSync(join(f.sourceRoot,'.tela-owner.json'))).toBe(false);
    } else {
      expect(await runProductUninstall({...f.input.options,mode:'apply',removeData:false,
        serviceRegistrationRunner:f.runner,executingBinaryPath:process.execPath})).toMatchObject({failedCount:0});
      expect(existsSync(metadata)).toBe(false);
    }
  } finally {rmSync(root,{recursive:true,force:true});}
});


test("waiting for work creates no transition, stops nothing and retains ordinary install admission", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-update-idle-"));
  try {
    const f = await fixture(root);
    for (const job of f.runner.jobs.values()) job.running = true;
    const ownership = readFileSync(f.paths.installManifest, "utf8");
    const waited: string[] = [];
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const admission = new Promise<void>(resolve => { entered = resolve; });
    const wait = runApplicationUpdate("wait", { ...f.input, async waitForShutdownService(service) {
      waited.push(service);
      if (service === "chat") { entered(); await gate; }
    } });
    await admission;
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
    expect(readFileSync(f.paths.installManifest, "utf8")).toBe(ownership);
    expect([...f.runner.jobs.values()].every(job => job.running)).toBe(true);
    release();
    expect(await wait).toEqual({ ready: true });
    expect(waited).toEqual(["chat", "gateway"]);
    expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
    await expect(runApplicationUpdate("prepare", { ...f.input, targetBuild: "2", options: { ...f.input.options,
      async prepareShutdownService(service) { throw new PackagedServiceShutdownNotStartedError(service); },
    } })).rejects.toBeInstanceOf(PackagedServiceShutdownNotStartedError);
    expect([...f.runner.jobs.values()].every(job => job.running)).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("application update prepare and finish postpone replacement while an owned Web broker is active", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-update-web-broker-"));
  try {
    const f = await fixture(root);
    const owner = readOwnershipManifest(f.paths.installManifest)!;
    const path = productActivityPath(f.paths.runtimeRoot, "web-broker", "gemini-2");
    const activity = acquireProductActivity({ path, installId: owner.installId, kind: "web-broker", scope: "gemini-2" });
    const before = f.runner.calls.length;
    for (const action of ["prepare", "finish"] as const) {
      await expect(runApplicationUpdate(action, { ...f.input, targetBuild: "2" })).rejects.toThrow("Application update postponed: Web broker gemini-2");
      expect(f.runner.calls).toHaveLength(before);
      expect(readMacApplicationUpdate(f.paths)).toBeUndefined();
    }
    // Waiting covers the Web broker first and then a running agent.
    let agentChecks = 0;
    const waiting = runApplicationUpdate("wait", { ...f.input, async waitForShutdownService() {}, delegationPollMs: 5, hasActiveAgent: () => ++agentChecks < 3 });
    expect(await Promise.race([waiting.then(() => "ready"), Bun.sleep(30).then(() => "waiting")])).toBe("waiting");
    expect(agentChecks).toBe(0);
    releaseProductActivity({ path, expected: activity });
    expect(await waiting).toEqual({ ready: true });
    expect(agentChecks).toBe(3);
    expect(await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" })).toMatchObject({ prepared: true });
    await runApplicationUpdate("cancel", f.input);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

macOnlyTest("application update finish bounds a hung local plugin native command as unavailable and continues restoring services", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-update-plugin-timeout-"));
  const events: StructuralDiagnosticEvent[] = [];
  const unobserve = observeDiagnosticEvents(event => { if (event.event === "chatgpt_tela_update") events.push(event); });
  try {
    const f = await fixture(root);
    const home = join(root, "home");
    mkdirSync(join(home, ".codex"), { recursive: true });
    const chatGptExecutable = join(root, "chatgpt-fixture");
    const codexExecutable = join(root, "codex-hung-fixture");
    writeFileSync(chatGptExecutable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(codexExecutable, "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
    const launcher = join(f.sourceRoot, f.manifest.launcher.executable);
    await registerDeviceLocalChatPlugin({
      paths: f.paths,
      launcherExecutablePath: launcher,
      marketplacePath: join(root, "personal", "marketplace.json"),
    });
    const updateInput = {
      ...f.input,
      options: {
        ...f.input.options,
        environment: { CHATGPT_EXECUTABLE: chatGptExecutable, CODEX_EXECUTABLE: codexExecutable },
        pluginCommandTimeoutMs: 120,
      },
    };
    expect(await runApplicationUpdate("prepare", { ...updateInput, targetBuild: "2" })).toMatchObject({ prepared: true });
    const executablePaths = [f.manifest.menuBar.executable, f.manifest.launcher.executable,
      ...Object.values(f.manifest.services).map(service => service.executable)];
    for (const path of executablePaths) writeFileSync(join(f.sourceRoot, path), "replacement fixture");
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0" }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");
    events.length = 0;

    const result = await runApplicationUpdate("finish", updateInput);
    expect(result).toMatchObject({ ready: true, restored: true, productVersion: "2.0.0", localPlugin: "unavailable" });
    expect(readOwnershipManifest(f.paths.installManifest)?.productVersion).toBe("2.0.0");
    expect(f.runner.jobs.get("io.tela.chat")?.running).toBe(true);
    expect(f.runner.jobs.get("io.tela.gateway")?.running).toBe(true);
    expect(existsSync(macApplicationUpdatePath(f.paths))).toBe(false);
    expect(events.find(e => e.stage === "local_plugin_command")).toMatchObject({
      slot: 1, action: "list", outcome: "timeout", duration_ms: expect.any(Number),
    });
    expect(events.find(e => e.stage === "local_plugin_refresh_failed")).toMatchObject({
      slot: 1, reason_class: "timeout",
    });
    expect(events.find(e => e.stage === "application_update_phase_finished" && e.phase === "local_plugin_refresh"))
      .toMatchObject({ action: "finish", outcome: "completed", duration_ms: expect.any(Number) });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(home);
    expect(serialized).not.toContain(codexExecutable);
  } finally { unobserve?.(); rmSync(root, { recursive: true, force: true }); }
});

macOnlyTest("application update finish recovers stale LWCR across chat, gateway, and menu-bar together", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-bundled-all-lwcr-"));
  const events: Array<Record<string, unknown>> = [];
  const unobserve = observeDiagnosticEvents(event => {
    if (event.stage === "lwcr_recovery" || event.stage === "lwcr_resume_step") events.push(event);
  });
  try {
    const f = await fixture(root, true, false, true);
    await runApplicationUpdate("prepare", { ...f.input, targetBuild: "2" });
    writeFileSync(packagedProductManifestPath(f.sourceRoot), JSON.stringify({ ...f.manifest, productVersion: "2.0.0", macBundledAgents: 1 }));
    writeFileSync(join(f.sourceRoot, "Contents/Resources/build.txt"), "2");

    type LwcrState = { stale: boolean; stage2: boolean; runs: number; unloadPending: boolean; loaded: boolean; running: boolean };
    const labels = ["io.tela.chat", "io.tela.gateway", "io.tela.menu-bar"] as const;
    const states = new Map<string, LwcrState>(
      labels.map(label => [label, { stale: true, stage2: false, runs: 0, unloadPending: false, loaded: false, running: false }]),
    );
    const lwcrRunner: ServiceRegistrationCommandRunner = {
      async run(command, args) {
        if (command.endsWith("/Contents/MacOS/tela-menu-bar") && args[0] === "--tela-background-registration") {
          const action = args[1]!;
          const label = args[2]!.replace(/\.plist$/, "");
          const state = states.get(label)!;
          if (action === "status") return { exitCode: 0, stdout: state.loaded ? "enabled" : "notRegistered", stderr: "" };
          if (action === "refresh-unregister" || action === "unload") {
            state.loaded = false;
            state.running = false;
            state.unloadPending = true;
            return { exitCode: 0, stdout: "notRegistered", stderr: "" };
          }
          if (action === "register") {
            if (state.unloadPending) throw Error(`${label} registered before launchd unloaded old job`);
            state.loaded = true;
            if (state.stale && state.stage2) {
              state.stale = false;
              state.runs = label === "io.tela.menu-bar" ? 1 : 0;
            } else if (label === "io.tela.menu-bar" && state.stale) {
              // RunAtLoad spawns menu-bar immediately on register and hits stage 1 LWCR.
              state.runs = 1;
            }
            return { exitCode: 0, stdout: "enabled", stderr: "" };
          }
        }
        if (command === "/bin/launchctl") {
          const label = args.at(-1)!.split("/").at(-1)!;
          const state = states.get(label)!;
          if (args[0] === "print") {
            if (state.unloadPending) {
              state.unloadPending = false;
              return { exitCode: 113, stdout: "", stderr: "not loaded" };
            }
            if (!state.loaded) return { exitCode: 113, stdout: "", stderr: "not loaded" };
            if (state.stale && state.runs > 0) {
              const exitCode = state.stage2 ? "\n last exit code = 78: EX_CONFIG" : "";
              return {
                exitCode: 0,
                stdout: `gui/501/${label} = {\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = io.tela.menu-bar\n program identifier = Contents/MacOS/tela (mode: 2)\n state = not running\n job state = spawn failed\n runs = ${state.runs}\n last exit reason = OS_REASON_CODESIGNING${exitCode}\n properties = partial import | resolve program | needs LWCR update | has LWCR\n}\n`,
                stderr: "",
              };
            }
            return {
              exitCode: 0,
              stdout: `gui/501/${label} = {\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = io.tela.menu-bar\n program identifier = Contents/MacOS/tela (mode: 2)\n state = ${state.running ? "running" : "not running"}\n runs = ${state.runs}\n pid = ${state.running ? 4321 : 0}\n last exit code = 0\n properties = partial import | resolve program | ${state.stale ? "needs LWCR update | " : ""}has LWCR\n}\n`,
              stderr: "",
            };
          }
          if (args[0] === "kickstart") {
            state.runs += 1;
            if (state.stale) {
              if (state.runs >= 2) state.stage2 = true;
            } else if (label !== "io.tela.menu-bar") {
              state.running = true;
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          }
        }
        return f.runner.run(command, args);
      },
    };

    const result = await runApplicationUpdate("finish", { ...f.input, options: { ...f.input.options, runner: lwcrRunner, userId: 501 } });
    expect(result).toMatchObject({ ready: true, restored: true, productVersion: "2.0.0" });
    for (const label of labels) {
      expect(states.get(label)?.stale).toBe(false);
      expect(states.get(label)?.stage2).toBe(true);
    }
    expect(states.get("io.tela.chat")?.running).toBe(true);
    expect(states.get("io.tela.gateway")?.running).toBe(true);
    expect(events.filter(event => event.stage === "lwcr_recovery" && event.outcome === "refreshed").map(event => event.service).sort())
      .toEqual(["chat", "gateway", "menu-bar"]);
  } finally { unobserve?.(); rmSync(root, { recursive: true, force: true }); }
});
