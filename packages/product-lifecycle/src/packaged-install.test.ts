import { systemdUnitFixture } from "../../../tests/support/systemd-unit";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createOwnershipManifest, writeOwnershipManifest, readOwnershipManifest } from "./ownership";
import {
  applyPackagedInstall,
  applyPackagedInstallFromPayload,
  createPackagedInstallBlueprint,
  planPackagedInstall,
  planPackagedInstallFromPayload,
  windowsCommandLineArgument,
} from "./packaged-install";
import { PACKAGED_PRODUCT_MANIFEST, packagedProductManifestPath } from "./packaged-manifest";
import { packagedRepairJournalPath, packagedUpgradeJournalPath } from "./packaged-transition";
import { packagedUninstallJournalPath } from "./packaged-transition";
import { withPackagedTransitionOwner } from "./transition-owner";
import type { ServiceRegistrationCommandResult, ServiceRegistrationCommandRunner } from "./service-registration";

class SystemdFixtureRunner implements ServiceRegistrationCommandRunner {
  constructor(readonly home: string) {}
  readonly loaded = new Set<string>();
  readonly enabled = new Set<string>();
  readonly calls: Array<readonly [string, readonly string[]]> = [];

  async run(command: string, arguments_: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    this.calls.push([command, [...arguments_]]);
    if (command !== "systemctl") throw new Error(`unexpected command ${command}`);
    const unit = arguments_.at(-1) ?? "";
    if (arguments_.includes("show")) {
      const present = this.loaded.has(unit);
      return systemdUnitFixture(present ? join(this.home, ".config", "systemd", "user", unit) : undefined);
    }
    if (arguments_.includes("is-enabled")) {
      const present = this.enabled.has(unit);
      return { exitCode: present ? 0 : 1, stdout: present ? "enabled\n" : "disabled\n", stderr: "" };
    }
    if (arguments_.includes("daemon-reload")) return { exitCode: 0, stdout: "", stderr: "" };
    if (arguments_.includes("enable")) {
      this.loaded.add(unit);
      this.enabled.add(unit);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected systemctl args ${arguments_.join(" ")}`);
  }
}

test("initial install shares the transition lock and preserves an active removal checkpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-first-install-owner-")), home = join(root, "home"); mkdirSync(home);
  const runner = new SystemdFixtureRunner(home), spec = fixture(root), options = { platform: "linux" as const, home, environment: {}, runner };
  try {
    const planned = await planPackagedInstall({ spec, ...options });
    writeOwnershipManifest(planned.blueprint.paths.installManifest, planned.manifest);
    await withPackagedTransitionOwner({ paths: planned.blueprint.paths, installId: planned.manifest.installId }, async () => {
      const before = runner.calls.length;
      await expect(applyPackagedInstall({ planned, spec, ...options })).rejects.toThrow("another installer owns");
      expect(runner.calls).toHaveLength(before);
      expect(existsSync(planned.blueprint.paths.binaryRoot)).toBe(false);
    });
    const path = packagedUninstallJournalPath(planned.blueprint.paths);
    writeFileSync(path, "unreadable removal checkpoint");
    await expect(planPackagedInstall({ spec, ...options })).rejects.toThrow("uninstall is incomplete");
    await expect(applyPackagedInstall({ planned, spec, ...options })).rejects.toThrow("uninstall is incomplete");
    expect(readFileSync(path, "utf8")).toBe("unreadable removal checkpoint");
    expect(existsSync(planned.blueprint.paths.binaryRoot)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

class LaunchctlFixtureRunner implements ServiceRegistrationCommandRunner {
  readonly loaded = new Set<string>();
  readonly running = new Set<string>();
  readonly paths = new Map<string, string>();
  readonly calls: Array<readonly [string, readonly string[]]> = [];

  async run(command: string, arguments_: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    this.calls.push([command, [...arguments_]]);
    if (command !== "/bin/launchctl") throw new Error(`unexpected command ${command}`);
    if (arguments_[0] === "print") {
      const registrationId = (arguments_[1] ?? "").split("/").at(-1) ?? "";
      const present = this.loaded.has(registrationId);
      return { exitCode: present ? 0 : 1, stdout: present ? `service = {\n path = ${this.paths.get(registrationId)}\n state = running\n}\n` : "", stderr: "" };
    }
    if (arguments_[0] === "bootstrap") {
      const definitionPath = arguments_[2] ?? "";
      const registrationId = definitionPath.split("/").at(-1)?.replace(/\.plist$/, "") ?? "";
      if (!registrationId) return { exitCode: 2, stdout: "", stderr: "missing registration" };
      this.loaded.add(registrationId);
      this.paths.set(registrationId, definitionPath);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (arguments_[0] === "kickstart") {
      const registrationId = (arguments_[1] ?? "").split("/").at(-1) ?? "";
      if (!this.loaded.has(registrationId)) return { exitCode: 3, stdout: "", stderr: "not loaded" };
      this.running.add(registrationId);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected launchctl args ${arguments_.join(" ")}`);
  }
}

function fixture(root: string) {
  const source = join(root, "payload");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "tela"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(source, PACKAGED_PRODUCT_MANIFEST), JSON.stringify({ version: 1, product: "tela", productVersion: "1.2.3", services: Object.fromEntries(["gateway", "chat"].map(service => [service, { executable: "tela", arguments: ["service", service] }])) }));
  return {
    productVersion: "1.2.3",
    payloadSourcePath: source,
    services: (["gateway", "chat"] as const).map(service => ({
      service,
      executableRelativePath: "tela",
      arguments: ["service", service],
    })),
  };
}

test("generated Linux units use a literal working directory even with spaces and percent signs", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-systemd-definition-"));
  try {
    const home = join(root, "home % with spaces");
    const blueprint = createPackagedInstallBlueprint({ spec: fixture(root), home, platform: "linux", environment: {} });
    const service = blueprint.services[0]!;
    if (service.definition.platform !== "linux") throw Error("Expected a Linux unit");
    const directory = blueprint.paths.binaryRoot;
    expect(service.definition.content.split("\n")).toContain(`WorkingDirectory=${directory.replaceAll("%", "%%")}`);
    expect(service.definition.content.split("\n").find(line => line.startsWith("ExecStart="))).toStartWith('ExecStart="');
    const analyzer = process.platform === "linux" ? Bun.which("systemd-analyze") : null;
    if (analyzer) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "tela"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const path = join(root, service.resource.registrationId);
      writeFileSync(path, service.definition.content);
      const verification = spawnSync(analyzer, ["verify", "--man=no", path], { encoding: "utf8" });
      expect(verification.stderr).not.toContain("WorkingDirectory");
      expect(verification.status).toBe(0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

describe("packaged product install", () => {
  const darwinLifecycleTest = process.platform === "win32" ? test.skip : test;
  test("payload manifest is the authoritative high-level install contract", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-manifest-install-"));
    const home = join(root, "home");
    const payload = join(root, "payload");
    mkdirSync(home);
    mkdirSync(payload);
    writeFileSync(join(payload, "tela"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const packageManifest = {
      version: 1,
      product: "tela",
      productVersion: "1.2.3",
      services: Object.fromEntries((["gateway", "chat"] as const).map(service => [service,
        { executable: "tela", arguments: ["service", service] }])),
    };
    writeFileSync(join(payload, PACKAGED_PRODUCT_MANIFEST), `${JSON.stringify(packageManifest)}\n`);
    const runner = new SystemdFixtureRunner(home);
    try {
      const planned = await planPackagedInstallFromPayload({ payloadSourcePath: payload, platform: "linux",
        home, environment: {}, runner });
      expect(planned.plan.createCount).toBe(3);
      const applied = await applyPackagedInstallFromPayload({ planned, payloadSourcePath: payload, platform: "linux",
        home, environment: {}, runner });
      expect(applied.verify.ready).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("changing the package manifest after plan invalidates manifest-driven apply", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-manifest-drift-"));
    const home = join(root, "home");
    const payload = join(root, "payload");
    mkdirSync(home);
    mkdirSync(payload);
    writeFileSync(join(payload, "tela"), "fixture", { mode: 0o755 });
    const manifestPath = join(payload, PACKAGED_PRODUCT_MANIFEST);
    const packageManifest = {
      version: 1,
      product: "tela",
      productVersion: "1.2.3",
      services: Object.fromEntries((["gateway", "chat"] as const).map(service => [service,
        { executable: "tela", arguments: ["service", service] }])),
    };
    writeFileSync(manifestPath, `${JSON.stringify(packageManifest)}\n`);
    const runner = new SystemdFixtureRunner(home);
    try {
      const planned = await planPackagedInstallFromPayload({ payloadSourcePath: payload, platform: "linux",
        home, environment: {}, runner });
      packageManifest.services.gateway!.arguments.push("changed");
      writeFileSync(manifestPath, `${JSON.stringify(packageManifest)}\n`);
      await expect(applyPackagedInstallFromPayload({ planned, payloadSourcePath: payload, platform: "linux",
        home, environment: {}, runner })).rejects.toThrow();
      expect(existsSync(planned.blueprint.paths.installManifest)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dry plan is non-mutating, apply creates exact payload plus two dormant user services, verify is ready", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-install-"));
    const home = join(root, "home");
    mkdirSync(home);
    const spec = fixture(root);
    const runner = new SystemdFixtureRunner(home);
    try {
      const planned = await planPackagedInstall({ spec, platform: "linux", home, environment: {}, runner });
      expect(planned.plan.createCount).toBe(3);
      expect(planned.plan.keepCount).toBe(0);
      expect(existsSync(planned.blueprint.paths.installManifest)).toBe(false);
      expect(existsSync(planned.blueprint.paths.binaryRoot)).toBe(false);
      expect(planned.blueprint.services.every(service => !existsSync(service.resource.identity!.definitionPath!))).toBe(true);

      const applied = await applyPackagedInstall({ planned, spec, platform: "linux", home, environment: {}, runner });
      expect(applied.apply.createdCount).toBe(3);
      expect(applied.apply.failedCount).toBe(0);
      expect(applied.verify.ready).toBe(true);
      const owned = readOwnershipManifest(planned.blueprint.paths.installManifest)!.resources;
      expect(owned.filter(resource => resource.id !== "transition-coordinator")).toHaveLength(3);
      expect(owned.find(resource => resource.id === "transition-coordinator")).toMatchObject({ kind: "directory", owner: "product", dataClass: "state" });
      expect(runner.calls.some(([, args]) => args.includes("enable") && !args.includes("--now"))).toBe(true);
      expect(runner.calls.some(([, args]) => args.includes("start") || args.includes("--now"))).toBe(false);

      const second = await planPackagedInstall({ spec, platform: "linux", home, environment: {}, runner });
      expect(second.plan.keepCount).toBe(3);
      expect(second.plan.createCount).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("payload bytes changing after plan invalidates apply before install manifest creation", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-plan-drift-"));
    const home = join(root, "home");
    mkdirSync(home);
    const spec = fixture(root);
    const runner = new SystemdFixtureRunner(home);
    try {
      const planned = await planPackagedInstall({ spec, platform: "linux", home, environment: {}, runner });
      writeFileSync(join(spec.payloadSourcePath, "tela"), "changed after plan\n");
      await expect(applyPackagedInstall({ planned, spec, platform: "linux", home, environment: {}, runner }))
        .rejects.toThrow("payload bytes changed");
      expect(existsSync(planned.blueprint.paths.installManifest)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("foreign service definition is preserved while independent resources still install", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-foreign-service-"));
    const home = join(root, "home");
    mkdirSync(home);
    const spec = fixture(root);
    const runner = new SystemdFixtureRunner(home);
    try {
      const blueprint = createPackagedInstallBlueprint({ spec, platform: "linux", home, environment: {} });
      const chat = blueprint.services.find(service => service.service === "chat")!;
      mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
      writeFileSync(chat.resource.identity!.definitionPath!, "foreign unit\n");
      const planned = await planPackagedInstall({ spec, platform: "linux", home, environment: {}, runner });
      expect(planned.plan.steps.find(step => step.resourceId === "chat-service")?.action).toBe("preserve");
      const applied = await applyPackagedInstall({ planned, spec, platform: "linux", home, environment: {}, runner });
      expect(applied.apply.createdCount).toBe(2);
      expect(applied.apply.preservedCount).toBe(1);
      expect(applied.verify.ready).toBe(false);
      expect(readFileSync(chat.resource.identity!.definitionPath!, "utf8")).toBe("foreign unit\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install planning and apply refuse incomplete repair or upgrade transitions", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-install-transition-"));
    const home = join(root, "home");
    mkdirSync(home);
    const spec = fixture(root);
    const runner = new SystemdFixtureRunner(home);
    try {
      const planned = await planPackagedInstall({ spec, platform: "linux", home, environment: {}, runner });
      mkdirSync(join(planned.blueprint.paths.stateRoot, "install"), { recursive: true });
      writeFileSync(packagedRepairJournalPath(planned.blueprint.paths), "{}\n");
      await expect(planPackagedInstall({ spec, platform: "linux", home, environment: {}, runner }))
        .rejects.toThrow("transition journal");
      await expect(applyPackagedInstall({ planned, spec, platform: "linux", home, environment: {}, runner }))
        .rejects.toThrow("transition journal");
      rmSync(packagedRepairJournalPath(planned.blueprint.paths));
      writeFileSync(packagedUpgradeJournalPath(planned.blueprint.paths), "{}\n");
      await expect(planPackagedInstall({ spec, platform: "linux", home, environment: {}, runner }))
        .rejects.toThrow("transition journal");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("service definitions stay platform-native and Windows command-line quoting is deterministic", () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-blueprint-"));
    const source = join(root, "payload");
    mkdirSync(source);
    writeFileSync(join(source, "tela.exe"), "fixture");
    const spec = {
      productVersion: "1.2.3",
      payloadSourcePath: source,
      services: (["gateway", "chat"] as const).map(service => ({
        service,
        executableRelativePath: "tela.exe",
        arguments: ["service", service, "space value"],
      })),
    };
    try {
      const windows = createPackagedInstallBlueprint({ spec, platform: "win32", home: "C:\\Users\\test",
        environment: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local", APPDATA: "C:\\Users\\test\\AppData\\Roaming", SystemRoot: "D:\\Windows" } });
      expect(windows.services.every(service => service.resource.identity?.definitionPath === undefined)).toBe(true);
      const winDef = windows.services[0]!.definition as { executable: string; arguments: string; workingDirectory: string };
      expect(winDef.executable).toBe("D:\\Windows\\System32\\conhost.exe");
      expect(winDef.arguments).toStartWith("--headless ");
      expect(winDef.arguments).toContain("tela.exe");
      expect(winDef.arguments).toContain('"space value"');
      expect(winDef.workingDirectory).toBe(windows.paths.binaryRoot);
      expect(windows.services[0]!.legacyResource).toBeDefined();
      expect(windows.services[0]!.legacyResource!.identity!.definitionFingerprint).not.toBe(
        windows.services[0]!.resource.identity!.definitionFingerprint,
      );
      expect(windowsCommandLineArgument('C:\\Program Files\\Tela\\tela.exe')).toBe('"C:\\Program Files\\Tela\\tela.exe"');
      const windowsSpaced = createPackagedInstallBlueprint({ spec, platform: "win32", home: "C:\\Users\\my user",
        environment: { LOCALAPPDATA: "C:\\Users\\my user\\AppData\\Local", APPDATA: "C:\\Users\\my user\\AppData\\Roaming" } });
      const spacedDef = windowsSpaced.services[0]!.definition as { executable: string; arguments: string };
      expect(spacedDef.executable).toBe("C:\\Windows\\System32\\conhost.exe");
      expect(spacedDef.arguments).toContain(windowsCommandLineArgument(join(windowsSpaced.paths.binaryRoot, "tela.exe")));
      expect(spacedDef.arguments.startsWith('--headless "')).toBe(true);

      const macSource = join(root, "mac-payload");
      mkdirSync(macSource);
      writeFileSync(join(macSource, "tela"), "fixture", { mode: 0o755 });
      writeFileSync(join(macSource, "menu-bar"), "fixture", { mode: 0o755 });
      const macSpec = {
        productVersion: "1.2.3",
        payloadSourcePath: macSource,
        menuBar: { executableRelativePath: "tela", arguments: ["menu-bar"] },
        services: (["gateway", "chat"] as const).map(service => ({
          service,
          executableRelativePath: "tela",
          arguments: ["service", service, "a&b"],
          environment: { TELA_FIXTURE: "x<y" },
        })),
      };
      const mac = createPackagedInstallBlueprint({ spec: macSpec, platform: "darwin",
        home: "/Users/test", environment: {} });
      const plist = (mac.services[0]!.definition as { content: string }).content;
      expect(plist).toContain("<key>RunAtLoad</key>\n    <false/>");
      expect(plist).toContain("a&amp;b");
      expect(plist).toContain("x&lt;y");
      expect(mac.services[0]!.legacyResource).toBeUndefined();
      expect(mac.menuBar?.resource).toMatchObject({
        kind: "service-registration",
        owner: "product",
        registrationId: "io.tela.menu-bar",
      });
      const menuPlist = (mac.menuBar!.definition as { content: string }).content;
      expect(menuPlist).toContain("<key>RunAtLoad</key>\n    <true/>");
      expect(menuPlist).toContain("<key>LimitLoadToSessionType</key>\n    <string>Aqua</string>");
      expect(menuPlist).toContain("<string>/usr/bin/open</string>");
      expect(menuPlist).toContain("<string>-a</string>");
      expect(mac.desiredResources.some(resource => resource.id === "menu-bar-registration")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  darwinLifecycleTest("macOS install owns and bootstraps the menu bar LaunchAgent separately from two backend services", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-packaged-menu-bar-install-"));
    const home = join(root, "home");
    const source = join(root, "payload");
    mkdirSync(home);
    mkdirSync(source);
    writeFileSync(join(source, "tela"), "fixture", { mode: 0o755 });
    writeFileSync(join(source, "menu-bar"), "fixture", { mode: 0o755 });
    const spec = {
      productVersion: "1.2.3",
      payloadSourcePath: source,
      menuBar: { executableRelativePath: "menu-bar" },
      services: (["gateway", "chat"] as const).map(service => ({
        service,
        executableRelativePath: "tela",
        arguments: ["service", service],
      })),
    };
    const runner = new LaunchctlFixtureRunner();
    try {
      const planned = await planPackagedInstall({ spec, platform: "darwin", home, environment: {}, runner });
      expect(planned.plan.createCount).toBe(4);
      expect(planned.blueprint.menuBar?.resource.owner).toBe("product");
      const applied = await applyPackagedInstall({ planned, spec, platform: "darwin", home, environment: {}, runner });
      expect(applied.apply.createdCount).toBe(4);
      expect(applied.verify.ready).toBe(true);
      expect(readOwnershipManifest(planned.blueprint.paths.installManifest)?.resources)
        .toEqual(expect.arrayContaining([expect.objectContaining({
          id: "menu-bar-registration",
          owner: "product",
          registrationId: "io.tela.menu-bar",
        })]));
      expect(runner.calls.some(([command, args]) => command === "/bin/launchctl"
        && args[0] === "bootstrap"
        && args[2]?.endsWith("io.tela.menu-bar.plist"))).toBe(true);
      expect(runner.calls.some(([command, args]) => command === "/bin/launchctl"
        && args[0] === "kickstart"
        && args[1]?.endsWith("/io.tela.menu-bar"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  darwinLifecycleTest("macOS app bundle installs to owned Applications path and is reused without another registration", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-installed-app-")), home = join(root, "home"), source = join(root, "payload");
    mkdirSync(join(source, "Contents", "MacOS"), { recursive: true });
    mkdirSync(home);
    writeFileSync(join(source, "Contents", "MacOS", "tela"), "launcher", { mode: 0o755 });
    writeFileSync(join(source, "Contents", "Info.plist"), "<plist/>");
    writeFileSync(join(source, "Contents", "MacOS", "tela-menu-bar"), "menu", { mode: 0o755 });
    const spec = { productVersion: "1.2.3", payloadSourcePath: source,
      menuBar: { executableRelativePath: "Contents/MacOS/tela-menu-bar" },
      services: (["gateway", "chat"] as const).map(service => ({ service, executableRelativePath: "Contents/MacOS/tela" })) };
    const manifestPath = packagedProductManifestPath(source);
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify({ version: 1, product: "tela", productVersion: "1.2.3", services: Object.fromEntries(["gateway", "chat"].map(service => [service, { executable: "Contents/MacOS/tela", arguments: ["service", service] }])) }));
    const runner = new LaunchctlFixtureRunner();
    try {
      const options = { spec, platform: "darwin" as const, home, environment: {}, runner };
      const planned = await planPackagedInstall(options);
      expect(planned.plan.createCount).toBe(4);
      const appPath = join(home, "Applications", "Tela.app");
      expect((planned.blueprint.menuBar!.definition as { content: string }).content)
        .toContain(`<string>${planned.blueprint.paths.binaryRoot}</string>`);
      const applied = await applyPackagedInstall({ ...options, planned });
      expect(applied.verify.ready).toBe(true);
      expect(readFileSync(join(appPath, "Contents", "Info.plist"), "utf8")).toBe("<plist/>");
      expect(readOwnershipManifest(planned.blueprint.paths.installManifest)!.resources)
        .toEqual(expect.arrayContaining([expect.objectContaining({ id: "product-binaries", path: appPath })]));
      const reused = await planPackagedInstall(options);
      expect(reused.plan.steps.find(s => s.resourceId === "product-binaries")?.action).toBe("keep");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});


test("first binary install preserves preexisting runtime data ownership across a version change", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-first-package-"));
  try {
    const home = join(root, "home"); mkdirSync(home);
    const spec = fixture(root); const runner = new SystemdFixtureRunner(home);
    const options = { spec, platform: "linux" as const, home, environment: {}, runner };
    const blueprint = createPackagedInstallBlueprint(options);
    const state = join(home, "chat-state"); mkdirSync(state); writeFileSync(join(state, "user-data"), "keep");
    const resource = { kind: "directory" as const, id: "chat-state", owner: "chat" as const, path: state, dataClass: "state" as const };
    const existing = { ...createOwnershipManifest("0.0.0"), resources: [resource] };
    writeOwnershipManifest(blueprint.paths.installManifest, existing);
    const planned = await planPackagedInstall(options);
    expect(readOwnershipManifest(blueprint.paths.installManifest)).toEqual(existing);
    expect(planned.plan.productVersion).toBe(spec.productVersion);
    const applied = await applyPackagedInstall({ ...options, planned });
    expect(applied.apply.failedCount).toBe(0);
    expect(applied.manifest.installId).toBe(existing.installId);
    expect(applied.manifest.productVersion).toBe(spec.productVersion);
    expect(applied.manifest.resources).toContainEqual(resource);
    expect(readFileSync(join(state, "user-data"), "utf8")).toBe("keep");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a claimed binary installation still requires an explicit version upgrade", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-existing-package-"));
  try {
    const home = join(root, "home"); mkdirSync(home); const spec = fixture(root);
    const options = { spec, platform: "linux" as const, home, environment: {}, runner: new SystemdFixtureRunner(home) };
    const blueprint = createPackagedInstallBlueprint(options);
    writeOwnershipManifest(blueprint.paths.installManifest, { ...createOwnershipManifest("0.0.0"), resources: [blueprint.payload.resource] });
    await expect(planPackagedInstall(options)).rejects.toThrow("explicit upgrade plan");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a concurrent first binary installation invalidates the bootstrap plan before writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-package-bootstrap-race-"));
  try {
    const home = join(root, "home"); mkdirSync(home); const spec = fixture(root);
    const options = { spec, platform: "linux" as const, home, environment: {}, runner: new SystemdFixtureRunner(home) };
    const blueprint = createPackagedInstallBlueprint(options); const initial = createOwnershipManifest("0.0.0");
    writeOwnershipManifest(blueprint.paths.installManifest, initial);
    const planned = await planPackagedInstall(options);
    const concurrent = { ...initial, resources: [blueprint.payload.resource] };
    writeOwnershipManifest(blueprint.paths.installManifest, concurrent);
    await expect(applyPackagedInstall({ ...options, planned })).rejects.toThrow("installation appeared after planning");
    expect(readOwnershipManifest(blueprint.paths.installManifest)).toEqual(concurrent);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
