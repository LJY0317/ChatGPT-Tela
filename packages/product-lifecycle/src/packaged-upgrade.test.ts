import { runProductUninstall } from "../../product-uninstall/src/index";
import { serviceRegistrationResourceForDefinition, ServiceRegistrationInstaller } from "./service-registration";
import { systemdUnitFixture } from "../../../tests/support/systemd-unit";
import { withPackagedTransitionOwner } from "./transition-owner";
import { retainPackagedRecoveryArtifact, reviewPackagedRecoveryArtifact } from "./recovery-artifact";
import { describe, expect, test } from "bun:test";
import { isCliRefusalError, reportCliError } from "@tela/core";
import { cancelPackagedUpgrade } from "./packaged-upgrade";
import { assertPackagedLaunchAdmission } from "./packaged-launch-admission";
import { observeInstalledPackagedPayload } from "./packaged-payload";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPackagedInstallFromPayload, planPackagedInstallFromPayload } from "./packaged-install";
import { PACKAGED_PRODUCT_MANIFEST } from "./packaged-manifest";
import {
  applyPackagedUpgradeFromPayload,
  applyPackagedUpgradeWithRecovery,
  packagedUpgradeJournalPath,
  PackagedUpgradeRecoveryError,
  planPackagedUpgradeFromPayload,
  readPackagedUpgradeJournal,
  type PackagedUpgradeServiceController,
} from "./packaged-upgrade";
import { PackagedPlatformServiceController } from "./packaged-service-controller";
import { readOwnershipManifest, writeOwnershipManifest } from "./ownership";
import type { ServiceRegistrationCommandResult, ServiceRegistrationCommandRunner } from "./service-registration";
import type { TelaServiceId } from "./layout";
import { resolveProductPaths } from "./layout";
import { PackagedServiceShutdownNotStartedError } from "./service-shutdown";

class SystemdUpgradeRunner implements ServiceRegistrationCommandRunner {
  constructor(readonly home: string) {}
  readonly calls: string[] = [];
  readonly loaded = new Set<string>();
  readonly enabled = new Set<string>();
  readonly running = new Set<string>();

  async run(command: string, arguments_: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    this.calls.push(`${command} ${arguments_.join(" ")}`);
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
    if (arguments_.includes("is-active")) {
      const active = this.running.has(unit);
      return active ? { exitCode: 0, stdout: "active\n", stderr: "" }
        : { exitCode: 3, stdout: "inactive\n", stderr: "" };
    }
    if (arguments_.includes("daemon-reload")) return { exitCode: 0, stdout: "", stderr: "" };
    if (arguments_.includes("enable")) {
      this.loaded.add(unit);
      this.enabled.add(unit);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (arguments_.includes("disable")) {
      this.loaded.delete(unit);
      this.enabled.delete(unit);
      this.running.delete(unit);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (arguments_.includes("stop")) {
      this.running.delete(unit);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (arguments_.includes("start")) {
      this.running.add(unit);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected systemctl arguments: ${arguments_.join(" ")}`);
  }
}


test("macOS package replacement is retired before source reads or shutdown", async () => {
  await expect(planPackagedUpgradeFromPayload({ payloadSourcePath: "/unused", platform: "darwin" })).rejects.toThrow("updates use Sparkle");
});

async function recoveryFixture() {
  const root = mkdtempSync(join(tmpdir(), "tela-owned-recovery-")), home = join(root, "home"); mkdirSync(home);
  const runner = new SystemdUpgradeRunner(home), options = { platform: "linux" as const, home, environment: {}, runner };

  const source = createPayload(root, "1.0.0", "source"), target = createPayload(root, "2.0.0", "target");
  for (const path of [source, target]) {
    const manifest = JSON.parse(readFileSync(join(path, PACKAGED_PRODUCT_MANIFEST), "utf8"));
    Object.assign(manifest, { launcher: { executable: "tela" }, profileRuntime: { executable: "tela", entrypoint: "tela" },
      lifecycle: { transitionLaunch: 1, sourceCancellation: 1 },  });
    writeFileSync(join(path, PACKAGED_PRODUCT_MANIFEST), JSON.stringify(manifest));
  }
  const planned = await planPackagedInstallFromPayload({ payloadSourcePath: source, ...options });
  await applyPackagedInstallFromPayload({ planned, payloadSourcePath: source, ...options });
  const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...options });
  return { root, source, target, plan, options, services: new UpgradeServices(["gateway", "chat"]) };
}


test("three-service preview refuses install, upgrade, recovery and removal before mutation", async () => {
  const f = await recoveryFixture();
  try {
    const paths = f.plan.targetBlueprint.paths;
    const planned = await planPackagedInstallFromPayload({ payloadSourcePath: f.source, ...f.options });
    const owner = readOwnershipManifest(paths.installManifest)!;
    const chat = owner.resources.find(r => r.id === "chat-service")!;
    const old = { ...owner, resources: [...owner.resources,
      { ...chat, owner: "codex", id: "codex-service", registrationId: "tela-codex.service" }] };
    writeFileSync(paths.installManifest, JSON.stringify(old));
    mkdirSync(paths.configRoot, { recursive: true });
    const saved = join(paths.configRoot, "user-data.json");
    writeFileSync(saved, "saved user settings and conversations");
    const before = readFileSync(paths.installManifest);
    const calls = [...f.options.runner.calls];
    const message = "Use the previous Tela version to uninstall with data kept, then install this version.";
    await expect(planPackagedInstallFromPayload({ payloadSourcePath: f.source, ...f.options })).rejects.toThrow(message);
    await expect(applyPackagedInstallFromPayload({ planned, payloadSourcePath: f.source, ...f.options })).rejects.toThrow(message);
    await expect(planPackagedUpgradeFromPayload({ payloadSourcePath: f.target, ...f.options })).rejects.toThrow(message);
    const input = { plan: f.plan, payloadSourcePath: f.target, services: f.services, ...f.options };
    await expect(applyPackagedUpgradeFromPayload(input)).rejects.toThrow(message);
    await expect(applyPackagedUpgradeWithRecovery(input)).rejects.toThrow(message);
    for (const mode of ["dry-run", "apply"] as const) {
      await expect(runProductUninstall({ ...f.options, mode, serviceRegistrationRunner: f.options.runner })).rejects.toThrow(message);
    }
    expect(f.options.runner.calls).toEqual(calls);
    expect(f.services.events).toEqual([]);
    expect(readFileSync(paths.installManifest)).toEqual(before);
    expect(readFileSync(saved, "utf8")).toBe("saved user settings and conversations");
    expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths))).toBeUndefined();
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("upgrade still retires an exact-owned registration withdrawn by the target package", async () => {
  const f = await recoveryFixture();
  try {
    const paths = f.plan.targetBlueprint.paths;
    const registrationId = "tela-retired-fixture.service";
    const definitionPath = join(f.options.home, ".config", "systemd", "user", registrationId);
    const definition = { platform: "linux" as const, content: "[Service]\nExecStart=/bin/true\n" };
    const resource = serviceRegistrationResourceForDefinition({ resourceId: "retired-fixture", owner: "product",
      registrationId, definitionPath, markerPath: join(paths.stateRoot, "retired-fixture.json"), definition });
    await new ServiceRegistrationInstaller({ platform: "linux", runner: f.options.runner }).install({
      manifestPath: paths.installManifest, manifest: readOwnershipManifest(paths.installManifest)!, resource, definition });
    expect(f.options.runner.loaded.has(registrationId)).toBe(true);
    await applyPackagedUpgradeFromPayload({ plan: f.plan, payloadSourcePath: f.target, services: f.services, ...f.options });
    expect(f.options.runner.loaded.has(registrationId)).toBe(false);
    expect(existsSync(definitionPath)).toBe(false);
    expect(readOwnershipManifest(paths.installManifest)!.resources.some(r => r.id === resource.id)).toBe(false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a known participant blocker refuses the complete upgrade before any stop or journal", async () => {
  const f = await recoveryFixture();
  try {
    const services: PackagedUpgradeServiceController = { ...f.services,
      inspect: f.services.inspect.bind(f.services), quiesce: f.services.quiesce.bind(f.services), resume: f.services.resume.bind(f.services),
      async prepare() { throw new PackagedServiceShutdownNotStartedError("chat"); },
    };
    await expect(applyPackagedUpgradeFromPayload({ plan: f.plan, payloadSourcePath: f.target, services, ...f.options })).rejects.toBeInstanceOf(PackagedServiceShutdownNotStartedError);
    expect(f.services.events).toEqual([]);
    expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(f.plan.targetBlueprint.paths))).toBeUndefined();
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a late no-admission receipt restores stopped peers and leaves the refusing service running", async () => {
  const f = await recoveryFixture();
  try {
    const original = f.services.quiesce.bind(f.services);
    f.services.quiesce = async service => {
      if (service === "chat") throw new PackagedServiceShutdownNotStartedError(service);
      await original(service);
    };
    // Restoration must use the persisted acknowledgement, not an in-memory settlement guess.
    f.services.settleQuiescence = async () => false;
    await expect(applyPackagedUpgradeWithRecovery({ plan: f.plan, payloadSourcePath: f.target, services: f.services, ...f.options })).rejects.toMatchObject({
      recoveryState: "source-restored",
      message: expect.stringContaining("chat: not ready to stop. Finish active work or check the service status before maintenance. The previous version was restored and previously running services were resumed."),
    });
    expect(f.services.events).toEqual(["stop:gateway", "start:gateway"]);
    expect([...f.services.states.values()]).toEqual(["running", "running"]);
    expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(f.plan.targetBlueprint.paths))).toBeUndefined();
    expect(readOwnershipManifest(f.plan.targetBlueprint.paths.installManifest)?.productVersion).toBe("1.0.0");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("ordinary upgrade snapshots the installed source and restores without an operator recovery path", async () => {
  const f = await recoveryFixture();
  try {
    rmSync(f.source, { recursive: true }); // No dependency on the original download/workspace.
    const paths = f.plan.targetBlueprint.paths;
    expect(reviewPackagedRecoveryArtifact(f.plan).origin).toBe("installed");
    expect(existsSync(join(paths.stateRoot, "install", "recovery"))).toBe(false);
    const original = f.services.quiesce.bind(f.services);
    f.services.quiesce = async service => {
      expect(reviewPackagedRecoveryArtifact(f.plan).origin).toBe("retained");
      await original(service);
      if (service === "chat") throw new Error("synthetic stop failed after settlement");
    };
    await expect(applyPackagedUpgradeWithRecovery({ plan: f.plan, payloadSourcePath: f.target, services: f.services, ...f.options })).rejects.toMatchObject({ recoveryState: "source-restored" });
    expect(readOwnershipManifest(paths.installManifest)?.productVersion).toBe("1.0.0");
    expect(f.services.events).toEqual(["stop:gateway", "stop:chat", "start:chat", "start:gateway"]);
    expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths))).toBeUndefined();
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("retained recovery survives an interrupted restoration without a second stop or the original package", async () => {
  const f = await recoveryFixture();
  try {
    const original = f.services.quiesce.bind(f.services);
    f.services.quiesce = async service => { await original(service); if (service === "chat") throw new Error("synthetic stop failure"); };
    f.services.failResumeOnce = "gateway";
    const invoke = () => applyPackagedUpgradeWithRecovery({ plan: f.plan, payloadSourcePath: f.target, services: f.services, ...f.options });
    await expect(invoke()).rejects.toMatchObject({ recoveryState: "restoration-incomplete" });
    rmSync(f.source, { recursive: true });
    const stops = f.services.events.filter(row => row.startsWith("stop:")).length;
    await expect(invoke()).rejects.toMatchObject({ recoveryState: "source-restored" });
    expect(f.services.events.filter(row => row.startsWith("stop:"))).toHaveLength(stops);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("corrupted retained evidence is preserved and blocks shutdown instead of falling back", async () => {
  const f = await recoveryFixture();
  try {
    const retained = await withPackagedTransitionOwner({ paths: f.plan.targetBlueprint.paths, installId: f.plan.installId },
      () => retainPackagedRecoveryArtifact(f.plan));
    writeFileSync(join(retained.sourcePayloadPath, "tela"), "foreign bytes");
    await expect(applyPackagedUpgradeWithRecovery({ plan: f.plan, payloadSourcePath: f.target, services: f.services, ...f.options })).rejects.toThrow("receipt");
    expect(f.services.events).toEqual([]);
    expect(readFileSync(join(retained.sourcePayloadPath, "tela"), "utf8")).toBe("foreign bytes");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("owned interrupted snapshot staging resumes before any stop was issued", async () => {
  const f = await recoveryFixture();
  try {
    const input = { paths: f.plan.targetBlueprint.paths, installId: f.plan.installId };
    const retained = await withPackagedTransitionOwner(input, () => retainPackagedRecoveryArtifact(f.plan));
    const cache = join(input.paths.stateRoot, "install", "recovery"), pending = join(cache, "pending");
    renameSync(join(cache, "source"), pending);
    const receiptPath = join(pending, "receipt.json"), receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, phase: "copying" }));
    writeFileSync(join(pending, "payload", "tela"), "partial copy");
    expect(reviewPackagedRecoveryArtifact(f.plan).origin).toBe("installed");
    const restored = await withPackagedTransitionOwner(input, () => retainPackagedRecoveryArtifact(f.plan));
    expect(restored.sourcePayloadPath).toBe(retained.sourcePayloadPath);
    expect(readFileSync(join(restored.sourcePayloadPath, "tela"), "utf8")).toBe("source");
    expect(existsSync(pending)).toBe(false);
    expect(f.services.events).toEqual([]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

for (const evidence of ["pending", "absent"] as const) test(`resumed shutdown ${evidence} evidence remains protected without settlement`, async () => {
  const f = await recoveryFixture();
  try {
    const original = f.services.quiesce.bind(f.services);
    f.services.quiesce = async service => { await original(service); if (service === "chat") throw new Error("interrupted before acknowledgment"); };
    f.services.settleQuiescence = async () => false;
    const invoke = () => applyPackagedUpgradeWithRecovery({ plan: f.plan, payloadSourcePath: f.target, services: f.services, ...f.options });
    await expect(invoke()).rejects.toMatchObject({ recoveryState: "settlement-required" });
    expect(f.services.states.get("gateway")).toBe("running");
    expect(f.services.states.get("chat")).toBe("stopped"); // Uncertain stop is never restarted.
    const path = packagedUpgradeJournalPath(f.plan.targetBlueprint.paths);
    expect(readPackagedUpgradeJournal(path)).toMatchObject({ stopEvidenceVersion: 1, pendingStop: "chat" });
    if (evidence === "absent") {
      const journal = JSON.parse(readFileSync(path, "utf8")); delete journal.stopEvidenceVersion; delete journal.pendingStop;
      writeFileSync(path, JSON.stringify(journal));
    }
    const bytes = readFileSync(path);
    const stops = f.services.events.length;
    await expect(invoke()).rejects.toMatchObject({ recoveryState: "settlement-required" });
    expect(f.services.events).toHaveLength(stops);
    expect(readFileSync(path)).toEqual(bytes);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an acknowledged durable stop boundary permits source restoration with a fresh controller", async () => {
  const f = await recoveryFixture();
  try {
    const input = { paths: f.plan.targetBlueprint.paths, installId: f.plan.installId };
    await withPackagedTransitionOwner(input, () => retainPackagedRecoveryArtifact(f.plan));
    // A crash after the acknowledgment write, before the next service's intent.
    f.services.states.set("gateway", "stopped");
    const path = packagedUpgradeJournalPath(input.paths);
    writeFileSync(path, JSON.stringify({ version: 1, installId: f.plan.installId, fromVersion: f.plan.fromVersion,
      toVersion: f.plan.toVersion, sourcePayloadFingerprint: f.plan.sourcePayload.payloadFingerprint,
      targetPayloadFingerprint: f.plan.targetPayloadFingerprint, phase: "quiescing",
      resumeServices: ["gateway", "chat"], quiescedServices: ["gateway"], resumedServices: [],
      stopEvidenceVersion: 1, pendingStop: null }));
    f.services.settleQuiescence = async () => false;
    await expect(applyPackagedUpgradeWithRecovery({ plan: f.plan, payloadSourcePath: f.target, services: f.services, ...f.options })).rejects.toMatchObject({ recoveryState: "source-restored" });
    expect(f.services.events).toEqual(["start:gateway"]);
    expect(existsSync(path)).toBe(false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

class UpgradeServices implements PackagedUpgradeServiceController {
  readonly states = new Map<TelaServiceId, "running" | "stopped">();
  readonly events: string[] = [];
  failResumeOnce: TelaServiceId | undefined;

  constructor(running: readonly TelaServiceId[]) {
    for (const service of ["gateway", "chat"] as const) this.states.set(service, running.includes(service) ? "running" : "stopped");
  }

  async inspect(service: TelaServiceId): Promise<"running" | "stopped"> {
    return this.states.get(service)!;
  }

  async settleQuiescence(): Promise<boolean> { return true; }

  async quiesce(service: TelaServiceId): Promise<void> {
    this.events.push(`stop:${service}`);
    this.states.set(service, "stopped");
  }

  async resume(service: TelaServiceId): Promise<void> {
    if (this.states.get(service) === "running") return;
    this.events.push(`start:${service}`);
    if (this.failResumeOnce === service) {
      this.failResumeOnce = undefined;
      throw new Error(`fixture resume failure: ${service}`);
    }
    this.states.set(service, "running");
  }
}

function createPayload(root: string, version: string, content: string, gatewayArgument = "gateway"): string {
  const payload = join(root, `payload-${version.replaceAll(".", "-")}-${gatewayArgument}`);
  mkdirSync(payload, { recursive: true });
  writeFileSync(join(payload, "tela"), content, { mode: 0o755 });
  mkdirSync(join(payload, "native-engine"));
  writeFileSync(join(payload, "native-engine", "codex"), `engine ${content}`, { mode: 0o755 });
  const manifest = {
    version: 1,
    product: "tela",
    productVersion: version,
    launcher: { executable: "tela" }, profileRuntime: { executable: "tela", entrypoint: "tela" },
    lifecycle: { transitionLaunch: 1, sourceCancellation: 1 },
    services: {
      gateway: { executable: "tela", arguments: ["service", gatewayArgument] },
      chat: { executable: "tela", arguments: ["service", "chat"] },
    },
  };
  writeFileSync(join(payload, PACKAGED_PRODUCT_MANIFEST), `${JSON.stringify(manifest)}\n`);
  return payload;
}

async function installV1(root: string, home: string, runner: SystemdUpgradeRunner): Promise<string> {
  const payload = createPayload(root, "1.0.0", "v1\n");
  const planned = await planPackagedInstallFromPayload({ payloadSourcePath: payload, platform: "linux", home, environment: {}, runner });
  const result = await applyPackagedInstallFromPayload({ planned, payloadSourcePath: payload, platform: "linux", home, environment: {}, runner });
  expect(result.verify.ready).toBe(true);
  return payload;
}

test("direct upgrade cannot stop services while another transition owns the installation", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-upgrade-competing-owner-")), home = join(root, "home");
  mkdirSync(home); const runner = new SystemdUpgradeRunner(home);
  try {
    await installV1(root, home, runner);
    const options = { platform: "linux" as const, home, environment: {}, runner };
    const target = createPayload(root, "2.0.0", "v2\n");
    const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...options });
    const services = new UpgradeServices(["gateway", "chat"]);
    await withPackagedTransitionOwner({ paths: plan.targetBlueprint.paths, installId: plan.installId }, async () => {
      await expect(applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, services, ...options })).rejects.toThrow("another installer owns");
      expect(services.events).toEqual([]);
      expect(existsSync(packagedUpgradeJournalPath(plan.targetBlueprint.paths))).toBe(false);
      expect(readOwnershipManifest(plan.targetBlueprint.paths.installManifest)?.productVersion).toBe("1.0.0");
      expect(readFileSync(join(plan.targetBlueprint.paths.binaryRoot, "tela"), "utf8")).toBe("v1\n");
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

describe("packaged upgrade journal", () => {
  test("format changes during shutdown are refused before payload replacement and retain the checkpoint", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-upgrade-storage-drain-")), home = join(root, "home");
    mkdirSync(home); const runner = new SystemdUpgradeRunner(home);
    const options = { platform: "linux" as const, home, environment: {}, runner };
    try {
      await installV1(root, home, runner);
      const target = createPayload(root, "2.0.0", "v2\n"), paths = resolveProductPaths(options);
      mkdirSync(paths.serviceState("chat"), { recursive: true });
      const store = join(paths.serviceState("chat"), "process-operations-v1.json");
      writeFileSync(store, JSON.stringify({ version: 1, operations: [] }));
      const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...options });
      const services = new UpgradeServices(["chat"]);
      const original = services.quiesce.bind(services);
      services.quiesce = async service => {
        await original(service);
        if (service === "chat") writeFileSync(store, JSON.stringify({ version: 2, nextSessionId: 1024, operations: [] }));
      };
      // Establish the owned coordinator resource before comparing the protected install bytes.
      await withPackagedTransitionOwner({ paths, installId: plan.installId }, async () => {});
      const binary = readFileSync(join(paths.binaryRoot, "tela")), manifest = readFileSync(paths.installManifest);
      await expect(applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, services, ...options })).rejects.toThrow("cannot read");
      expect(readFileSync(join(paths.binaryRoot, "tela"))).toEqual(binary);
      expect(readFileSync(paths.installManifest)).toEqual(manifest);
      expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths))?.phase).toBe("quiesced");
      expect(services.events.filter(event => event.startsWith("start:"))).toEqual([]);
      expect(JSON.parse(readFileSync(store, "utf8")).nextSessionId).toBe(1024);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("concrete Linux service controller drives quiesce and restore through the upgrade journal", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-upgrade-platform-controller-"));
    const home = join(root, "home");
    mkdirSync(home);
    const runner = new SystemdUpgradeRunner(home);
    try {
      await installV1(root, home, runner);
      const target = createPayload(root, "2.0.0", "v2\n");
      const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, platform: "linux", home, environment: {}, runner });
      const gateway = plan.targetBlueprint.services.find(service => service.service === "gateway")!.resource.registrationId;
      const chat = plan.targetBlueprint.services.find(service => service.service === "chat")!.resource.registrationId;
      runner.running.add(gateway);
      runner.running.add(chat);
      const services = new PackagedPlatformServiceController({ blueprint: plan.targetBlueprint, runner, shutdownService: async service => {
        const id = plan.targetBlueprint.services.find(entry => entry.service === service)!.resource.registrationId;
        runner.running.delete(id);
      } });
      const result = await applyPackagedUpgradeFromPayload({ plan, services, payloadSourcePath: target,
        platform: "linux", home, environment: {}, runner });
      expect(result.resumedServices).toEqual(["chat", "gateway"]);
      expect(runner.running.has(gateway)).toBe(true);
      expect(runner.running.has(chat)).toBe(true);
      expect(readOwnershipManifest(plan.targetBlueprint.paths.installManifest)?.productVersion).toBe("2.0.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("quiesces all services, replaces exact payload, commits version, and restores only prior running services", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-upgrade-"));
    const home = join(root, "home");
    mkdirSync(home);
    const runner = new SystemdUpgradeRunner(home);
    try {
      await installV1(root, home, runner);
      const target = createPayload(root, "2.0.0", "v2\n");
      const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, platform: "linux", home, environment: {}, runner });
      const services = new UpgradeServices(["gateway", "chat"]);
      const result = await applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, services,
        platform: "linux", home, environment: {}, runner });
      expect(result).toMatchObject({ fromVersion: "1.0.0", toVersion: "2.0.0", resumedServices: ["chat", "gateway"] });
      expect(services.events).toEqual([
        "stop:gateway", "stop:chat",
        "start:chat", "start:gateway",
      ]);
      expect(services.states.get("gateway")).toBe("running");
      expect(services.states.get("chat")).toBe("running");
      const manifest = readOwnershipManifest(plan.targetBlueprint.paths.installManifest)!;
      expect(manifest.productVersion).toBe("2.0.0");
      expect(readFileSync(join(plan.targetBlueprint.paths.binaryRoot, "tela"), "utf8")).toBe("v2\n");
      expect(readFileSync(join(plan.targetBlueprint.paths.binaryRoot, "native-engine", "codex"), "utf8")).toBe("engine v2\n");
      expect(existsSync(packagedUpgradeJournalPath(plan.targetBlueprint.paths))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resume failure leaves a target-version journal and a retry completes only outstanding restarts", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-upgrade-resume-"));
    const home = join(root, "home");
    mkdirSync(home);
    const runner = new SystemdUpgradeRunner(home);
    try {
      await installV1(root, home, runner);
      const target = createPayload(root, "2.0.0", "v2\n");
      const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, platform: "linux", home, environment: {}, runner });
      const services = new UpgradeServices(["gateway", "chat"]);
      services.failResumeOnce = "gateway";
      await expect(applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, services,
        platform: "linux", home, environment: {}, runner })).rejects.toThrow("fixture resume failure");
      const journalPath = packagedUpgradeJournalPath(plan.targetBlueprint.paths);
      const journal = readPackagedUpgradeJournal(journalPath)!;
      expect(journal.phase).toBe("manifest-updated");
      expect(journal.resumedServices).toEqual(["chat"]);
      expect(readOwnershipManifest(plan.targetBlueprint.paths.installManifest)?.productVersion).toBe("2.0.0");

      services.events.length = 0;
      const replanned = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, platform: "linux",
        home, environment: {}, runner });
      expect(replanned).toMatchObject({ fromVersion: "1.0.0", toVersion: "2.0.0" });
      const completed = await applyPackagedUpgradeFromPayload({ plan: replanned, payloadSourcePath: target, services,
        platform: "linux", home, environment: {}, runner });
      expect(completed.resumedServices).toEqual(["chat", "gateway"]);
      expect(services.events).toEqual(["start:gateway"]);
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("service definition changes and current payload drift fail before an upgrade journal is created", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-upgrade-drift-"));
    const home = join(root, "home");
    mkdirSync(home);
    const runner = new SystemdUpgradeRunner(home);
    try {
      await installV1(root, home, runner);
      const changedDefinition = createPayload(root, "2.0.0", "v2\n", "gateway-new");
      const changedManifestPath = join(changedDefinition, PACKAGED_PRODUCT_MANIFEST);
      const changedManifest = JSON.parse(readFileSync(changedManifestPath, "utf8"));
      renameSync(join(changedDefinition, "tela"), join(changedDefinition, "new-launcher"));
      changedManifest.launcher.executable = "new-launcher";
      for (const service of Object.values(changedManifest.services) as any[]) service.executable = "new-launcher";
      changedManifest.profileRuntime = { executable: "new-launcher", entrypoint: "new-launcher" };
      writeFileSync(changedManifestPath, JSON.stringify(changedManifest));
      await expect(planPackagedUpgradeFromPayload({ payloadSourcePath: changedDefinition, platform: "linux",
        home, environment: {}, runner })).rejects.toThrow("stable service registration identity");

      const target = createPayload(root, "2.0.0", "v2-other\n");
      const installedBinary = join(home, ".local", "share", "tela", "bin", "tela");
      writeFileSync(installedBinary, "foreign drift\n");
      await expect(planPackagedUpgradeFromPayload({ payloadSourcePath: target, platform: "linux",
        home, environment: {}, runner })).rejects.toThrow("cannot be proven exact");
      const paths = (await import("./layout")).resolveProductPaths({ platform: "linux", home, environment: {} });
      expect(existsSync(packagedUpgradeJournalPath(paths))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("isolated upgrade preserves optional provider, official config and external registration", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-upgrade-independent-"));
  const home = join(root, "home"); mkdirSync(home);
  const runner = new SystemdUpgradeRunner(home);
  try {
    await installV1(root, home, runner);
    const target = createPayload(root, "2.0.0", "v2\n");
    const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, platform: "linux", home, environment: {}, runner });
    const provider = join(home, "PluraDesktop", "launcher");
    const official = join(home, ".codex", "config.toml");
    const integration = join(plan.targetBlueprint.paths.configRoot, "optional-provider-fixture.json");
    const journal = join(plan.targetBlueprint.paths.stateRoot, "web-delegations", "preserved.json");
    const question = journal + ".request.ndjson";
    for (const path of [provider, official, integration, journal, question]) {
      mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "preserved-independent-fixture");
    }
    runner.loaded.add("plura-fixture.service"); runner.running.add("plura-fixture.service");
    const services = new UpgradeServices(["chat"]);
    const result = await applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, services,
      platform: "linux", home, environment: {}, runner });
    expect(result.toVersion).toBe("2.0.0");
    for (const path of [provider, official, integration, journal, question]) expect(readFileSync(path, "utf8")).toBe("preserved-independent-fixture");
    expect(runner.loaded.has("plura-fixture.service")).toBe(true);
    expect(runner.running.has("plura-fixture.service")).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const boundary of ["restore", "interrupted", "replacing", "payload-drift", "store-version", "old-launcher"] as const) {
  test(`pre-replacement cancellation: ${boundary}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-source-cancel-")), home = join(root, "home");
    mkdirSync(home); const runner = new SystemdUpgradeRunner(home);
    const options = { platform: "linux" as const, home, environment: {}, runner };
    try {
      const source = createPayload(root, "1.0.0", "source");
      const sourceManifest = JSON.parse(readFileSync(join(source, PACKAGED_PRODUCT_MANIFEST), "utf8"));
      if (boundary === "old-launcher") delete sourceManifest.lifecycle;
      else sourceManifest.lifecycle = { transitionLaunch: 1, sourceCancellation: 1 };
      sourceManifest.launcher = { executable: "tela" };
      sourceManifest.profileRuntime = { executable: "tela", entrypoint: "tela" };

      writeFileSync(join(source, PACKAGED_PRODUCT_MANIFEST), JSON.stringify(sourceManifest));
      const planned = await planPackagedInstallFromPayload({ payloadSourcePath: source, ...options });
      await applyPackagedInstallFromPayload({ planned, payloadSourcePath: source, ...options });
      const target = createPayload(root, "2.0.0", "target"), paths = resolveProductPaths(options);
      const targetManifest = JSON.parse(readFileSync(join(target, PACKAGED_PRODUCT_MANIFEST), "utf8"));
      Object.assign(targetManifest, { launcher: sourceManifest.launcher, profileRuntime: sourceManifest.profileRuntime });
      writeFileSync(join(target, PACKAGED_PRODUCT_MANIFEST), JSON.stringify(targetManifest));
      const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...options });
      const services = new UpgradeServices(["chat", "gateway"]), originalStop = services.quiesce.bind(services);
      services.quiesce = async service => {
        if (service === "chat") throw new Error("active owner refuses shutdown");
        await originalStop(service);
      };
      await expect(applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, services, ...options })).rejects.toThrow("active owner");
      const journalPath = packagedUpgradeJournalPath(paths);
      const originalResume = services.resume.bind(services);
      services.resume = async service => {
        const ownership = readOwnershipManifest(paths.installManifest)!;
        const resource = ownership.resources.find(resource => resource.id === "product-binaries")!;
        if (resource.kind !== "directory") throw new Error("wrong resource");
        const observed = observeInstalledPackagedPayload(resource, ownership);
        if (observed.state !== "owned") throw new Error("wrong receipt");
        assertPackagedLaunchAdmission({ paths, ownership, receipt: observed.receipt, service });
        await originalResume(service);
      };
      if (boundary === "replacing") writeFileSync(journalPath, JSON.stringify({ ...readPackagedUpgradeJournal(journalPath), phase: "payload-replacing" }));
      if (boundary === "payload-drift") writeFileSync(join(paths.binaryRoot, "tela"), "changed");
      if (boundary === "store-version") {
        mkdirSync(paths.serviceState("chat"), { recursive: true });
        writeFileSync(join(paths.serviceState("chat"), "process-operations-v1.json"), JSON.stringify({ version: 2, nextSessionId: 1024, operations: [] }));
      }
      const journal = readFileSync(journalPath), manifest = readFileSync(paths.installManifest), binary = readFileSync(join(paths.binaryRoot, "tela"));
      const cancel = () => cancelPackagedUpgrade({ ...options, sourcePayloadPath: source, services,});
      if (boundary === "restore" || boundary === "interrupted") {
        if (boundary === "interrupted") {
          services.failResumeOnce = "gateway";
          await expect(cancel()).rejects.toThrow("fixture resume failure");
          expect(readPackagedUpgradeJournal(journalPath)?.phase).toBe("restoring-source");
          expect(readPackagedUpgradeJournal(journalPath)?.resumedServices).toEqual(["chat"]);
          await expect(applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, services, ...options })).rejects.toThrow("cancellation must finish");
        }
        expect((await cancel()).restoredServices).toEqual(["chat", "gateway"]);
        expect(existsSync(journalPath)).toBe(false);
        expect(services.events.filter(event => event === "start:chat")).toEqual([]);
        expect(services.states.get("gateway")).toBe("running");
      } else {
        await expect(cancel()).rejects.toThrow();
        expect(readFileSync(journalPath)).toEqual(journal);
        expect(services.events.filter(event => event.startsWith("start:"))).toEqual([]);
      }
      expect(readFileSync(paths.installManifest)).toEqual(manifest);
      expect(readFileSync(join(paths.binaryRoot, "tela"))).toEqual(binary);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

for(const boundary of ['restore','uncertain','post-replacement','restoration-interrupted'] as const){
 test(`automatic upgrade recovery: ${boundary}`,async()=>{
  const root=mkdtempSync(join(tmpdir(),'tela-auto-recover-')),home=join(root,'home');mkdirSync(home);
  const runner=new SystemdUpgradeRunner(home),options={platform:'linux' as const,home,environment:{},runner};
  try{
   const source=createPayload(root,'1.0.0','source'), target=createPayload(root,'2.0.0','target');
   for(const payload of[source,target]){
    const manifest=JSON.parse(readFileSync(join(payload,PACKAGED_PRODUCT_MANIFEST),'utf8'));
    Object.assign(manifest,{launcher:{executable:'tela'},profileRuntime:{executable:'tela',entrypoint:'tela'},lifecycle:{transitionLaunch:1,sourceCancellation:1}});
    writeFileSync(join(payload,PACKAGED_PRODUCT_MANIFEST),JSON.stringify(manifest));
   }
   const planned=await planPackagedInstallFromPayload({payloadSourcePath:source,...options});
   await applyPackagedInstallFromPayload({planned,payloadSourcePath:source,...options});
   const paths=resolveProductPaths(options),plan=await planPackagedUpgradeFromPayload({payloadSourcePath:target,...options});
   const services=new UpgradeServices(['gateway','chat']);
   if(boundary==='post-replacement')services.failResumeOnce='gateway';
   else {const original=services.quiesce.bind(services);services.quiesce=async service=>{await original(service);if(service==='chat')throw Error('fixture shutdown failed after settlement');};}
   if(boundary==='uncertain')services.settleQuiescence=async()=>false;
   if(boundary==='restoration-interrupted')services.failResumeOnce='gateway';
   const invoke=()=>applyPackagedUpgradeWithRecovery({plan,payloadSourcePath:target,services,...options,
    recovery:{sourcePayloadPath:source,}});
   if(boundary==='uncertain'){
    await expect(invoke()).rejects.toMatchObject({recoveryState:'settlement-required'});
    expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths))?.phase).toBe('quiescing');
    expect(services.events.filter(x=>x.startsWith('start:'))).toEqual(['start:gateway']);
   }else if(boundary==='post-replacement'){
    let caught: unknown;
    try { await invoke(); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(PackagedUpgradeRecoveryError);
    expect(caught).toMatchObject({ recoveryState: "resume-required" });
    expect(isCliRefusalError(caught)).toBe(true);
    const message = (caught as Error).message;
    expect(message).toContain("Upgrade installed the new version, but restarting services did not finish");
    expect(message).toContain("fixture resume failure: gateway");
    expect(message).toContain("tela upgrade --apply");
    const lines: string[] = [];
    const unexpected: unknown[] = [];
    expect(reportCliError(caught, { writeStderr: text => { lines.push(text); }, logUnexpected: err => { unexpected.push(err); } })).toBe(1);
    expect(unexpected).toEqual([]);
    expect(lines).toEqual([`${message}\n`]);
    expect(readOwnershipManifest(paths.installManifest)?.productVersion).toBe('2.0.0');
    expect(readFileSync(join(paths.binaryRoot,'tela'),'utf8')).toBe('target');
   }else{
    if(boundary==='restoration-interrupted'){
     await expect(invoke()).rejects.toMatchObject({recoveryState:'restoration-incomplete'});
     expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths))?.phase).toBe('restoring-source');
    }
    const stops=services.events.filter(x=>x.startsWith('stop:')).length;
    await expect(invoke()).rejects.toMatchObject({recoveryState:'source-restored'});
    if(boundary==='restoration-interrupted')expect(services.events.filter(x=>x.startsWith('stop:'))).toHaveLength(stops);
    expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths))).toBeUndefined();
    expect(readOwnershipManifest(paths.installManifest)?.productVersion).toBe('1.0.0');
    expect(readFileSync(join(paths.binaryRoot,'tela'),'utf8')).toBe('source');
    expect([...services.states.values()]).toEqual(['running','running']);
    expect(services.events.filter(x=>x==='start:chat')).toHaveLength(1);
   }
  }finally{rmSync(root,{recursive:true,force:true});}
 });
}

test("runtime readiness failure retains target journal and retry observes without another OS start", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-upgrade-runtime-ready-")), home = join(root, "home");
  mkdirSync(home);
  const runner = new SystemdUpgradeRunner(home);
  try {
    await installV1(root, home, runner);
    const target = createPayload(root, "2.0.0", "runtime-ready");
    const options = { platform: "linux" as const, home, environment: {}, runner };
    const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...options });
    const id = plan.targetBlueprint.services.find(entry => entry.service === "chat")!.resource.registrationId;
    runner.running.add(id);
    let ready = false, checks = 0;
    const services = new PackagedPlatformServiceController({ blueprint: plan.targetBlueprint, runner,
      async shutdownService() { runner.running.delete(id); },
      async waitUntilReady(service) { expect(service).toBe("chat"); checks++; if (!ready) throw Error("runtime deadline"); },
    });
    const apply = () => applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, ...options, services });
    await expect(apply()).rejects.toThrow("runtime deadline");
    const journal = readPackagedUpgradeJournal(packagedUpgradeJournalPath(plan.targetBlueprint.paths));
    expect(journal?.phase).toBe("manifest-updated");
    expect(journal?.resumedServices).toEqual([]);
    expect(readOwnershipManifest(plan.targetBlueprint.paths.installManifest)?.productVersion).toBe("2.0.0");
    ready = true;
    expect((await apply()).resumedServices).toEqual(["chat"]);
    expect(checks).toBe(2);
    expect(runner.calls.filter(call => call.includes(`systemctl --user start ${id}`))).toHaveLength(1);
    expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(plan.targetBlueprint.paths))).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

class WindowsUpgradeTaskRunner implements ServiceRegistrationCommandRunner {
  readonly tasks = new Map<string, { executable: string; arguments: string; workingDirectory: string; running: boolean; currentUser: boolean }>();
  readonly calls: string[] = [];
  failRegisterOnce: string | undefined;

  async run(command: string, arguments_: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    if (command !== "powershell.exe") throw new Error(`unexpected command ${command}`);
    const script = Buffer.from(arguments_[3] ?? "", "base64").toString("utf16le");
    const encoded = /FromBase64String\('([^']+)'\)/.exec(script)?.[1] ?? "";
    const { values } = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { values: string[] };
    const name = values[0]!;
    if (script.includes("Unregister-ScheduledTask")) {
      this.calls.push(`unregister:${name}`);
      this.tasks.delete(name);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (script.includes("Register-ScheduledTask")) {
      this.calls.push(`register:${name}`);
      if (this.failRegisterOnce === name) {
        this.failRegisterOnce = undefined;
        return { exitCode: 1, stdout: "", stderr: "synthetic register failure" };
      }
      if (this.tasks.has(name)) return { exitCode: 6, stdout: "", stderr: "already exists" };
      this.tasks.set(name, {
        executable: values[1]!,
        arguments: values[2]!,
        workingDirectory: values[3]!,
        running: false,
        currentUser: true,
      });
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (script.includes("$t.Run($null)")) {
      this.calls.push(`start:${name}`);
      const task = this.tasks.get(name);
      if (!task) return { exitCode: 1, stdout: "", stderr: "missing task" };
      task.running = true;
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (script.includes("switch([int]$t.State)")) {
      const task = this.tasks.get(name);
      if (!task) return { exitCode: 1, stdout: "", stderr: "missing task" };
      return { exitCode: 0, stdout: task.running ? "Running\n" : "Ready\n", stderr: "" };
    }
    if (script.includes("Schedule.Service")) {
      const task = this.tasks.get(name);
      if (!task) return { exitCode: 3, stdout: "", stderr: "" };
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          name,
          taskPath: "\\",
          executable: task.executable,
          arguments: task.arguments,
          workingDirectory: task.workingDirectory,
          logonType: "Interactive",
          runLevel: "Limited",
          enabled: true,
          currentUser: task.currentUser,
        }),
        stderr: "",
      };
    }
    throw new Error(`unexpected Windows fixture script: ${script}`);
  }
}

function createWindowsPayload(root: string, productVersion: string, body: string): string {
  const dir = join(root, `win-payload-${productVersion}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tela.exe"), body);
  writeFileSync(join(dir, PACKAGED_PRODUCT_MANIFEST), JSON.stringify({
    version: 1,
    product: "tela",
    productVersion,
    services: Object.fromEntries((["gateway", "chat"] as const).map(service => [service, {
      executable: "tela.exe",
      arguments: ["service", service],
    }])),
  }));
  return dir;
}

async function installLegacyWindowsV1(root: string, runner: WindowsUpgradeTaskRunner) {
  const home = join(root, "home");
  const local = join(home, "AppData", "Local");
  const roaming = join(home, "AppData", "Roaming");
  mkdirSync(local, { recursive: true });
  mkdirSync(roaming, { recursive: true });
  const environment = { LOCALAPPDATA: local, APPDATA: roaming, SystemRoot: "C:\\Windows" };
  const source = createWindowsPayload(root, "1.0.0", "v1-exe");
  const options = { platform: "win32" as const, home, environment, runner };
  const planned = await planPackagedInstallFromPayload({ payloadSourcePath: source, ...options });
  await applyPackagedInstallFromPayload({ planned, payloadSourcePath: source, ...options });
  // Rewrite the installed registrations and ownership manifest back to the legacy direct tela.exe format.
  const paths = planned.blueprint.paths;
  const current = readOwnershipManifest(paths.installManifest)!;
  const installer = new ServiceRegistrationInstaller({ platform: "win32", runner });
  const legacyResources = planned.blueprint.services.map(service => service.legacyResource!);
  for (const service of planned.blueprint.services) {
    runner.tasks.delete(service.resource.registrationId);
    rmSync(service.resource.identity!.markerPath, { force: true });
  }
  const legacyManifest = {
    ...current,
    resources: current.resources.map(resource => legacyResources.find(item => item.id === resource.id) ?? resource),
  };
  writeOwnershipManifest(paths.installManifest, legacyManifest);
  for (const service of planned.blueprint.services) {
    const legacy = service.legacyResource!;
    await installer.install({
      manifestPath: paths.installManifest,
      manifest: readOwnershipManifest(paths.installManifest)!,
      resource: legacy,
      definition: {
        platform: "win32",
        executable: join(paths.binaryRoot, "tela.exe"),
        arguments: `service ${service.service}`,
        workingDirectory: paths.binaryRoot,
      },
    });
  }
  runner.calls.length = 0;
  return { home, environment, options, paths, source };
}

test("Windows upgrade migrates exact-owned legacy direct tela.exe tasks to conhost --headless", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-win-headless-upgrade-"));
  const runner = new WindowsUpgradeTaskRunner();
  try {
    const { options, paths } = await installLegacyWindowsV1(root, runner);
    const target = createWindowsPayload(root, "2.0.0", "v2-exe");
    const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...options });
    const services = new UpgradeServices(["gateway", "chat"]);
    const result = await applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, services, ...options });
    expect(result.toVersion).toBe("2.0.0");
    expect(result.resumedServices).toEqual(["chat", "gateway"]);
    for (const id of ["TelaGateway", "TelaChat"]) {
      const task = runner.tasks.get(id)!;
      expect(task.executable).toBe("C:\\Windows\\System32\\conhost.exe");
      expect(task.arguments).toStartWith("--headless ");
      expect(task.arguments).toContain("tela.exe");
    }
    const manifest = readOwnershipManifest(paths.installManifest)!;
    const installer = new ServiceRegistrationInstaller({ platform: "win32", runner });
    for (const service of plan.targetBlueprint.services) {
      expect(await installer.observeReady(service.resource, manifest)).toBe("owned");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Windows upgrade refuses a modified legacy scheduled task without unregistering any task", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-win-headless-drift-"));
  const runner = new WindowsUpgradeTaskRunner();
  try {
    const { options } = await installLegacyWindowsV1(root, runner);
    runner.tasks.get("TelaChat")!.executable = "C:\\Other\\custom.exe";
    const target = createWindowsPayload(root, "2.0.0", "v2-exe");
    await expect(planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...options })).rejects.toThrow("ownership-drift");
    expect(runner.calls).toEqual([]);
    expect(runner.tasks.get("TelaChat")!.executable).toBe("C:\\Other\\custom.exe");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Windows upgrade recovers cleanly when interrupted mid-migration before registering new headless task", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-win-headless-resume-"));
  const runner = new WindowsUpgradeTaskRunner();
  try {
    const { options, paths } = await installLegacyWindowsV1(root, runner);
    const target = createWindowsPayload(root, "2.0.0", "v2-exe");
    const plan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...options });
    const services = new UpgradeServices(["gateway", "chat"]);
    runner.failRegisterOnce = "TelaChat";
    await expect(applyPackagedUpgradeFromPayload({ plan, payloadSourcePath: target, services, ...options }))
      .rejects.toThrow("Windows scheduled-task creation failed");
    expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths))?.phase).toBe("payload-installed");
    expect(runner.tasks.has("TelaChat")).toBe(false);
    const resumedPlan = await planPackagedUpgradeFromPayload({ payloadSourcePath: target, ...options });
    const result = await applyPackagedUpgradeFromPayload({ plan: resumedPlan, payloadSourcePath: target, services, ...options });
    expect(result.toVersion).toBe("2.0.0");
    expect(runner.tasks.get("TelaChat")?.executable).toBe("C:\\Windows\\System32\\conhost.exe");
    expect(runner.tasks.get("TelaGateway")?.executable).toBe("C:\\Windows\\System32\\conhost.exe");
    expect(readPackagedUpgradeJournal(packagedUpgradeJournalPath(paths))).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
