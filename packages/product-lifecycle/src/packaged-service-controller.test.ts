import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createPackagedInstallBlueprint } from "./packaged-install";
import { PackagedPlatformServiceController } from "./packaged-service-controller";
import { PackagedPayloadManager } from "./packaged-payload";
import { createOwnershipManifest, readOwnershipManifest, writeOwnershipManifest } from "./ownership";
import { MAC_LAUNCHER, MAC_PARENT_BUNDLE_ID, MAC_REGISTRATION_HELPER, renderMacBundleAgent } from "./mac-background-registration";
import { reserveServiceRegistrationOwnership, type ServiceRegistrationCommandResult, type ServiceRegistrationCommandRunner } from "./service-registration";
import type { TelaServiceId } from "./layout";
import { PackagedServiceShutdownNotStartedError } from "./service-shutdown";

function blueprint(root: string, platform: "darwin" | "linux" | "win32") {
  const source = join(root, `payload-${platform}`);
  mkdirSync(source);
  writeFileSync(join(source, platform === "win32" ? "tela.exe" : "tela"), "fixture", { mode: 0o755 });
  const executable = platform === "win32" ? "tela.exe" : "tela";
  const built = createPackagedInstallBlueprint({
    spec: {
      productVersion: "1.0.0",
      payloadSourcePath: source,
      services: (["gateway", "chat"] as const).map(service => ({
        service,
        executableRelativePath: executable,
        arguments: ["service", service],
      })),
    },
    platform,
    home: platform === "win32" ? "C:\\Users\\test" : platform === "darwin" ? join(root, "home") : "/home/test",
    environment: platform === "win32"
      ? { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local", APPDATA: "C:\\Users\\test\\AppData\\Roaming" }
      : {},
  });
  if (platform === "darwin") for (const entry of built.services) {
    const path = entry.resource.identity!.definitionPath!;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "fixture-definition");
  }
  return built;
}

function bundledBlueprint(root: string) {
  const source = join(root, "source", "Tela.app");
  const macOS = join(source, "Contents", "MacOS");
  const agents = join(source, "Contents", "Library", "LaunchAgents");
  mkdirSync(macOS, { recursive: true });
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(macOS, "tela"), "launcher", { mode: 0o755 });
  writeFileSync(join(macOS, "tela-menu-bar"), "menu", { mode: 0o755 });
  writeFileSync(join(source, "Contents", "Info.plist"), "<plist/>");
  for (const service of ["gateway", "chat"] as const) {
    const label = `io.tela.${service}`;
    writeFileSync(join(agents, `${label}.plist`), renderMacBundleAgent(label, MAC_LAUNCHER, ["service", service]));
  }
  const menuLabel = "io.tela.menu-bar";
  writeFileSync(join(agents, `${menuLabel}.plist`), renderMacBundleAgent(menuLabel, MAC_LAUNCHER, ["--tela-open-at-login"], true));
  return createPackagedInstallBlueprint({
    spec: {
      productVersion: "1.0.0",
      payloadSourcePath: source,
      macBundledAgents: 1,
      menuBar: { executableRelativePath: "Contents/MacOS/tela-menu-bar" },
      services: (["gateway", "chat"] as const).map(service => ({
        service,
        executableRelativePath: "Contents/MacOS/tela",
      })),
    },
    platform: "darwin",
    home: join(root, "home"),
    environment: {},
  });
}

class BundledDarwinRunner implements ServiceRegistrationCommandRunner {
  readonly calls: string[] = [];
  readonly helperActions: string[] = [];
  kickstarts = 0;
  runs = 1;
  state: "running" | "not running" | "spawn failed" | "xpcproxy" = "spawn failed";
  staleLWCR = true;
  unloadPending = false;
  readonly built: ReturnType<typeof bundledBlueprint>;
  readonly options: {
    readonly requiresApproval?: boolean;
    readonly approvalOnRefresh?: boolean;
    readonly failAfterRefresh?: boolean;
    readonly omittedFirstExitCode?: boolean;
    readonly missingExitReason?: boolean;
    readonly failFirstSpawn?: boolean;
    readonly delayedLwcr?: boolean;
    readonly startingLwcr?: boolean;
    readonly stage2DelayPrints?: number;
    readonly stayInStage1?: boolean;
    readonly stage1RecoversToRunning?: boolean;
    readonly stage1KickstartExitCode?: number;
  };
  private delayedPrintCount = 0;
  private stage2Reached = false;
  private stage2PrintsAfterSecondKickstart = 0;

  constructor(built: ReturnType<typeof bundledBlueprint>, options: {
    readonly requiresApproval?: boolean;
    readonly approvalOnRefresh?: boolean;
    readonly failAfterRefresh?: boolean;
    readonly omittedFirstExitCode?: boolean;
    readonly missingExitReason?: boolean;
    readonly failFirstSpawn?: boolean;
    readonly delayedLwcr?: boolean;
    readonly startingLwcr?: boolean;
    readonly stage2DelayPrints?: number;
    readonly stayInStage1?: boolean;
    readonly stage1RecoversToRunning?: boolean;
    readonly stage1KickstartExitCode?: number;
  } = {}) {
    this.built = built;
    this.options = options;
    if (options.delayedLwcr || options.failFirstSpawn) {
      this.state = "not running";
      this.staleLWCR = false;
      this.runs = 0;
    }
    if (options.startingLwcr) {
      this.state = "xpcproxy";
      this.runs = 0;
    }
    if (!options.omittedFirstExitCode && !options.stayInStage1 && !options.failFirstSpawn && !options.delayedLwcr && !options.startingLwcr) {
      this.stage2Reached = true;
    }
    this.registrationStatus = options.requiresApproval ? "requiresApproval" : "enabled";
  }

  registrationStatus: "enabled" | "requiresApproval" | "notRegistered";

  async run(command: string, arguments_: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    this.calls.push(`${command} ${arguments_.join(" ")}`);
    if (command === "/bin/launchctl") {
      if (arguments_[0] === "kickstart") {
        this.kickstarts++;
        this.runs++;
        const isStage1Advance = this.options.stage1KickstartExitCode !== undefined && this.staleLWCR && !this.stage2Reached;
        if (this.options.stage1RecoversToRunning && this.kickstarts >= 2) {
          this.state = "running";
          this.staleLWCR = false;
        } else if (this.staleLWCR || (this.options.failFirstSpawn && this.kickstarts === 1)
          || (this.options.failAfterRefresh && this.helperActions.includes("register"))) {
          this.state = "spawn failed";
          this.staleLWCR = true;
          if (!this.options.stayInStage1 && this.runs >= 2 && !this.options.stage2DelayPrints) {
            this.stage2Reached = true;
          }
        } else if (this.options.delayedLwcr && this.kickstarts === 1) {
          this.state = "xpcproxy";
        } else {
          this.state = "running";
          this.staleLWCR = false;
        }
        return { exitCode: isStage1Advance ? this.options.stage1KickstartExitCode! : 0, stdout: "", stderr: "" };
      }
      if (arguments_[0] === "print") {
        if (this.registrationStatus === "notRegistered") {
          if (!this.unloadPending) return { exitCode: 113, stdout: "", stderr: "Could not find service" };
          this.unloadPending = false;
        }
        if (this.options.stage2DelayPrints && this.staleLWCR && this.runs >= 2 && !this.stage2Reached) {
          this.stage2PrintsAfterSecondKickstart++;
          if (this.stage2PrintsAfterSecondKickstart >= this.options.stage2DelayPrints) {
            this.stage2Reached = true;
          }
        }
        if (this.options.delayedLwcr && this.kickstarts === 1 && this.helperActions.length === 0) {
          this.delayedPrintCount++;
          if (this.delayedPrintCount >= 2) {
            this.state = "spawn failed";
            this.staleLWCR = true;
            this.stage2Reached = true;
          }
        }
        if (this.options.startingLwcr && this.kickstarts === 0 && this.helperActions.length === 0) {
          this.delayedPrintCount++;
          if (this.delayedPrintCount >= 2) {
            this.state = "spawn failed";
            this.runs = 1;
            this.stage2Reached = true;
          }
        }
        return { exitCode: 0, stdout: this.launchdOutput(), stderr: "" };
      }
    }

    if (command === join(this.built.paths.binaryRoot, MAC_REGISTRATION_HELPER)) {
      const action = arguments_[1]!;
      this.helperActions.push(action);
      if (action === "status") return { exitCode: 0, stdout: this.registrationStatus, stderr: "" };
      if (action === "refresh-unregister") {
        if (this.registrationStatus === "requiresApproval") return { exitCode: 0, stdout: "requiresApproval", stderr: "" };
        if (this.options.approvalOnRefresh) {
          this.registrationStatus = "requiresApproval";
          return { exitCode: 0, stdout: "requiresApproval", stderr: "" };
        }
        this.registrationStatus = "notRegistered";
        this.unloadPending = true;
        return { exitCode: 0, stdout: "notRegistered", stderr: "" };
      }
      if (action === "register") {
        if (this.registrationStatus === "requiresApproval") return { exitCode: 0, stdout: "requiresApproval", stderr: "" };
        if (this.unloadPending) throw Error("registration refreshed before the old job unloaded");
        // Real macOS behavior: refreshing from stage 1 (before EX_CONFIG 78) does not clear stale LWCR.
        const refreshedFromStage2 = this.stage2Reached;
        this.registrationStatus = "enabled";
        this.state = "not running";
        this.staleLWCR = !refreshedFromStage2;
        this.runs = 0;
        return { exitCode: 0, stdout: "enabled", stderr: "" };
      }
    }
    throw Error(`unexpected bundled macOS fixture command ${command} ${arguments_.join(" ")}`);
  }

  private launchdOutput(): string {
    const state = this.state === "spawn failed" ? "not running" : this.state;
    const jobState = this.state === "spawn failed" && !this.options.missingExitReason ? "\n job state = spawn failed" : "";
    const reason = this.runs === 0 || this.options.missingExitReason ? "" : `\n last exit reason = ${this.staleLWCR ? "OS_REASON_CODESIGNING" : "none"}`;
    const exitCode = this.runs === 0 || (this.staleLWCR && !this.stage2Reached)
      ? "" : `\n last exit code = ${this.staleLWCR ? "78: EX_CONFIG" : "0"}`;
    return `job = {\n managed_by = com.apple.xpc.ServiceManagement\n parent bundle identifier = ${MAC_PARENT_BUNDLE_ID}\n program identifier = ${MAC_LAUNCHER} (mode: 2)\n state = ${state}${jobState}\n runs = ${this.runs}\n pid = ${this.state === "running" || this.state === "xpcproxy" ? 123 : 0}${reason}${exitCode}\n properties = partial import | resolve program | ${this.staleLWCR ? "needs LWCR update | " : ""}has LWCR\n}`;
  }
}

async function bundledControllerFixture(options: {
  readonly requiresApproval?: boolean;
  readonly approvalOnRefresh?: boolean;
  readonly failAfterRefresh?: boolean;
  readonly removeOwnershipRecord?: boolean;
  readonly omittedFirstExitCode?: boolean;
  readonly missingExitReason?: boolean;
  readonly failFirstSpawn?: boolean;
  readonly delayedLwcr?: boolean;
  readonly startingLwcr?: boolean;
  readonly stage2DelayPrints?: number;
  readonly stayInStage1?: boolean;
  readonly stage1RecoversToRunning?: boolean;
  readonly stage1KickstartExitCode?: number;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "tela-lwcr-refresh-"));
  const built = bundledBlueprint(root);
  const manifestPath = built.paths.installManifest;
  const manifest = createOwnershipManifest("1.0.0");
  writeOwnershipManifest(manifestPath, manifest);
  await new PackagedPayloadManager({ manifestPath, installId: manifest.installId, spec: built.payload }).install(manifest);
  const chat = built.services.find(entry => entry.service === "chat")!;
  await reserveServiceRegistrationOwnership({ manifestPath, installId: manifest.installId,
    productVersion: manifest.productVersion, resource: chat.resource });
  if (options.removeOwnershipRecord) {
    const current = readOwnershipManifest(manifestPath)!;
    writeOwnershipManifest(manifestPath, { ...current, resources: current.resources.filter(resource => resource.id !== chat.resource.id) });
  }
  const runner = new BundledDarwinRunner(built, options);
  const controller = new PackagedPlatformServiceController({
    blueprint: built,
    runner,
    userId: 501,
    shutdownService: async () => {},
    transitionTimeoutMs: 500,
  });
  return { root, runner, controller };
}

class LinuxRunner implements ServiceRegistrationCommandRunner {
  readonly state = new Map<string, "running" | "stopped">();
  readonly calls: string[] = [];
  async run(command: string, arguments_: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    this.calls.push(`${command} ${arguments_.join(" ")}`);
    if (command !== "systemctl") throw new Error("unexpected Linux fixture command");
    const id = arguments_.at(-1)!;
    const state = this.state.get(id) ?? "stopped";
    if (arguments_.includes("is-active")) return state === "running"
      ? { exitCode: 0, stdout: "active\n", stderr: "" }
      : { exitCode: 3, stdout: "inactive\n", stderr: "" };
    if (arguments_.includes("stop")) { this.state.set(id, "stopped"); return { exitCode: 0, stdout: "", stderr: "" }; }
    if (arguments_.includes("start")) { this.state.set(id, "running"); return { exitCode: 0, stdout: "", stderr: "" }; }
    throw new Error("unexpected systemctl fixture arguments");
  }
}

class WindowsRunner implements ServiceRegistrationCommandRunner {
  readonly state = new Map<string, "running" | "stopped">();
  readonly calls: string[] = [];
  async run(command: string, arguments_: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    if (command !== "powershell.exe") throw new Error("unexpected Windows fixture command");
    const script = Buffer.from(arguments_[3] ?? "", "base64").toString("utf16le");
    this.calls.push(`${command} ${script}`);
    const encoded = /FromBase64String\('([^']+)'\)/.exec(script)?.[1] ?? "";
    const { values: [id] } = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    if (script.includes("Stop-ScheduledTask")) { this.state.set(id, "stopped"); return { exitCode: 0, stdout: "", stderr: "" }; }
    if (script.includes("$t.Run($null)")) { this.state.set(id, "running"); return { exitCode: 0, stdout: "", stderr: "" }; }
    return { exitCode: 0, stdout: this.state.get(id) === "running" ? "Running\n" : "Ready\n", stderr: "" };
  }
}

class DarwinRunner implements ServiceRegistrationCommandRunner {
  constructor(readonly built: ReturnType<typeof blueprint>) {}
  readonly state = new Map<string, "running" | "stopped">();
  readonly calls: string[] = [];
  async run(command: string, arguments_: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    this.calls.push(`${command} ${arguments_.join(" ")}`);
    if (command !== "/bin/launchctl") throw new Error("unexpected macOS fixture command");
    const target = arguments_.at(-1)!;
    if (arguments_[0] === "kill") { this.state.set(target, "stopped"); return { exitCode: 0, stdout: "", stderr: "" }; }
    if (arguments_[0] === "kickstart") { this.state.set(target, "running"); return { exitCode: 0, stdout: "", stderr: "" }; }
    const state = this.state.get(target) ?? "stopped";
    return { exitCode: 0, stdout: `service = {\n\tpath = ${this.built.services.find(entry => target.endsWith("/" + entry.resource.registrationId))!.resource.identity!.definitionPath}\n\tstate = ${state === "running" ? "running" : "not running"}\n}\n`, stderr: "" };
  }
}

function registration(blueprintValue: ReturnType<typeof blueprint>, service: TelaServiceId): string {
  return blueprintValue.services.find(entry => entry.service === service)!.resource.registrationId;
}

function fixtureShutdown(built: ReturnType<typeof blueprint>, runner: ServiceRegistrationCommandRunner) {
  return async (service: TelaServiceId) => {
    if (runner instanceof DarwinRunner) runner.state.set(`gui/501/${registration(built, service)}`, "stopped");
    else if (runner instanceof LinuxRunner || runner instanceof WindowsRunner) runner.state.set(registration(built, service), "stopped");
    else throw new Error("unexpected shutdown before identity proof");
  };
}

describe("packaged platform service controller", () => {
  test("macOS never stops or starts a same-label job loaded from another root", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-control-root-proof-"));
    try {
      const built = blueprint(root, "darwin");
      const foreignPath = join(root, "foreign.plist");
      writeFileSync(foreignPath, "fixture-definition");
      const calls: string[] = [];
      const runner: ServiceRegistrationCommandRunner = {
        async run(_command, args) {
          calls.push(args[0]!);
          return { exitCode: 0, stdout: `job = {\n path = ${foreignPath}\n state = running\n}\n`, stderr: "" };
        },
      };
      const controller = new PackagedPlatformServiceController({ blueprint: built, shutdownService: fixtureShutdown(built, runner), runner, userId: 501 });
      await expect(controller.quiesce("chat")).rejects.toThrow("different definition");
      await expect(controller.resume("chat")).rejects.toThrow("different definition");
      expect(calls).toEqual(["print", "print"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Linux uses authenticated shutdown and OS start without disabling registration", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-service-control-linux-"));
    try {
      const built = blueprint(root, "linux");
      const runner = new LinuxRunner();
      runner.state.set(registration(built, "gateway"), "running");
      const controller = new PackagedPlatformServiceController({ blueprint: built, shutdownService: fixtureShutdown(built, runner), runner, transitionTimeoutMs: 100 });
      expect(await controller.inspect("gateway")).toBe("running");
      await controller.quiesce("gateway");
      expect(await controller.inspect("gateway")).toBe("stopped");
      await controller.resume("gateway");
      expect(await controller.inspect("gateway")).toBe("running");
      expect(runner.calls.some(call => call.includes("systemctl --user stop"))).toBe(false);
      expect(runner.calls.some(call => call.includes("systemctl --user start"))).toBe(true);
      expect(runner.calls.some(call => call.includes("disable"))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("Windows uses authenticated shutdown and scheduled-task start with final state proof", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-service-control-win-"));
    try {
      const built = blueprint(root, "win32");
      const runner = new WindowsRunner();
      runner.state.set(registration(built, "chat"), "running");
      const controller = new PackagedPlatformServiceController({ blueprint: built, shutdownService: fixtureShutdown(built, runner), runner, transitionTimeoutMs: 100 });
      await controller.quiesce("chat");
      await controller.resume("chat");
      expect(await controller.inspect("chat")).toBe("running");
      expect(runner.calls.some(call => call.includes("Stop-ScheduledTask"))).toBe(false);
      expect(runner.calls.some(call => call.includes("$t.Run($null)"))).toBe(true);
      expect(runner.calls.every(call => call.includes("Schedule.Service") && !call.includes("Get-ScheduledTask"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("macOS keeps registration and uses authenticated shutdown plus kickstart", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-service-control-mac-"));
    try {
      const built = blueprint(root, "darwin");
      const runner = new DarwinRunner(built);
      const target = `gui/501/${registration(built, "chat")}`;
      runner.state.set(target, "running");
      const controller = new PackagedPlatformServiceController({ blueprint: built, shutdownService: fixtureShutdown(built, runner), runner, userId: 501, transitionTimeoutMs: 100 });
      await controller.quiesce("chat");
      expect(await controller.inspect("chat")).toBe("stopped");
      await controller.resume("chat");
      expect(await controller.inspect("chat")).toBe("running");
      expect(runner.calls.some(call => call.includes("launchctl kill SIGTERM"))).toBe(false);
      expect(runner.calls.some(call => call.includes("launchctl kickstart"))).toBe(true);
      expect(runner.calls.some(call => call.includes("bootout"))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("macOS refreshes an already failed owned bundled agent before its one kickstart", async () => {
    const fixture = await bundledControllerFixture();
    try {
      await fixture.controller.resume("chat");
      expect(fixture.runner.helperActions).toEqual(["status", "refresh-unregister", "register"]);
      expect(fixture.runner.calls.filter(call => call.includes("kickstart"))).toHaveLength(1);
      expect(fixture.runner.calls.findIndex(call => call.includes("refresh-unregister")))
        .toBeLessThan(fixture.runner.calls.findIndex(call => call.includes("kickstart")));
      expect(fixture.runner.kickstarts).toBe(1);
      expect(fixture.runner.registrationStatus).toBe("enabled");
      expect(fixture.runner.state).toBe("running");
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS recovers exit 78 + needs LWCR even without exit reason or spawn-failed job state", async () => {
    const fixture = await bundledControllerFixture({ missingExitReason: true });
    try {
      await fixture.controller.resume("chat");
      expect(fixture.runner.calls.flatMap(call => {
        const action = /\b(kickstart|status|refresh-unregister|register)\b/.exec(call)?.[1];
        return action ? [action] : [];
      })).toEqual(["status", "refresh-unregister", "register", "kickstart"]);
      expect(fixture.runner.kickstarts).toBe(1);
      expect(fixture.runner.state).toBe("running");
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS advances stage 1 LWCR via a second kickstart to EX_CONFIG (78) before refresh and running", async () => {
    const fixture = await bundledControllerFixture({ failFirstSpawn: true, omittedFirstExitCode: true, stage2DelayPrints: 3 });
    const diagFile = join(fixture.root, "lwcr.diagnostics.jsonl");
    const prevDiagFile = process.env.TELA_DIAGNOSTIC_FILE;
    process.env.TELA_DIAGNOSTIC_FILE = diagFile;
    try {
      expect(fixture.runner.runs).toBe(0);
      await fixture.controller.resume("chat");
      expect(fixture.runner.helperActions).toEqual(["status", "refresh-unregister", "register"]);
      expect(fixture.runner.kickstarts).toBe(3);
      expect(fixture.runner.state).toBe("running");
      expect(fixture.runner.runs).toBe(1);
      expect(fixture.runner.calls.flatMap(call => {
        const action = /\b(kickstart|status|refresh-unregister|register)\b/.exec(call)?.[1];
        return action ? [action] : [];
      })).toEqual(["kickstart", "kickstart", "status", "refresh-unregister", "register", "kickstart"]);
      const events = readFileSync(diagFile, "utf8").trim().split("\n")
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(event => event.event === "chatgpt_tela_update" && (event.stage === "lwcr_resume_step" || event.stage === "lwcr_refresh_step"));
      const resumeStages = events
        .filter(event => event.stage === "lwcr_resume_step")
        .map(event => `${event.step}:${event.lwcr_stage}`);
      expect(resumeStages).toContain("stage1:stage1");
      expect(resumeStages).toContain("stage2:stage2");
      expect(resumeStages).toContain("refreshed:refreshed");
      expect(resumeStages).toContain("running:running");
      expect(resumeStages.indexOf("stage1:stage1")).toBeLessThan(resumeStages.indexOf("stage2:stage2"));
      expect(resumeStages.indexOf("stage2:stage2")).toBeLessThan(resumeStages.indexOf("refreshed:refreshed"));
      expect(resumeStages.indexOf("refreshed:refreshed")).toBeLessThan(resumeStages.indexOf("running:running"));
      const refreshSteps = events
        .filter(event => event.stage === "lwcr_refresh_step")
        .map(event => `${event.step}:${event.lwcr_stage}`);
      expect(refreshSteps).toEqual(["post_unload:stage2", "post_register:refreshed"]);
    } finally {
      if (prevDiagFile === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
      else process.env.TELA_DIAGNOSTIC_FILE = prevDiagFile;
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("macOS never refreshes directly from stage 1 when EX_CONFIG (78) is not observed", async () => {
    const fixture = await bundledControllerFixture({ failFirstSpawn: true, omittedFirstExitCode: true, stayInStage1: true });
    try {
      await expect(fixture.controller.resume("chat")).rejects.toThrow(
        /did not advance to EX_CONFIG \(78\) or running.*launchctl exit code 0; .*needs LWCR update=yes/);
      expect(fixture.runner.helperActions).toEqual([]);
      expect(fixture.runner.kickstarts).toBe(2);
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS recovers in one resume when stage 1 kickstart exits 1 but advances to stage 2, refresh, and running", async () => {
    const fixture = await bundledControllerFixture({
      failFirstSpawn: true,
      omittedFirstExitCode: true,
      stage2DelayPrints: 2,
      stage1KickstartExitCode: 1,
    });
    const diagFile = join(fixture.root, "lwcr-exit1.diagnostics.jsonl");
    const prevDiagFile = process.env.TELA_DIAGNOSTIC_FILE;
    process.env.TELA_DIAGNOSTIC_FILE = diagFile;
    try {
      await fixture.controller.resume("chat");
      expect(fixture.runner.helperActions).toEqual(["status", "refresh-unregister", "register"]);
      expect(fixture.runner.kickstarts).toBe(3);
      expect(fixture.runner.state).toBe("running");
      expect(fixture.runner.calls.flatMap(call => {
        const action = /\b(kickstart|status|refresh-unregister|register)\b/.exec(call)?.[1];
        return action ? [action] : [];
      })).toEqual(["kickstart", "kickstart", "status", "refresh-unregister", "register", "kickstart"]);
      const resumeEvents = readFileSync(diagFile, "utf8").trim().split("\n")
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(event => event.event === "chatgpt_tela_update" && event.stage === "lwcr_resume_step");
      const stage1Kick = resumeEvents.find(event => event.step === "stage1_kickstart");
      expect(stage1Kick?.exit_code).toBe(1);
      expect(typeof stage1Kick?.duration_ms).toBe("number");
      expect(stage1Kick?.duration_ms as number).toBeGreaterThanOrEqual(0);
      const resumeStages = resumeEvents.map(event => `${event.step}:${event.lwcr_stage}`);
      expect(resumeStages.indexOf("stage1:stage1")).toBeLessThan(resumeStages.indexOf("stage1_kickstart:stage1"));
      expect(resumeStages.indexOf("stage1_kickstart:stage1")).toBeLessThan(resumeStages.indexOf("stage2:stage2"));
      expect(resumeStages.indexOf("stage2:stage2")).toBeLessThan(resumeStages.indexOf("refreshed:refreshed"));
      expect(resumeStages.indexOf("refreshed:refreshed")).toBeLessThan(resumeStages.indexOf("running:running"));
    } finally {
      if (prevDiagFile === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
      else process.env.TELA_DIAGNOSTIC_FILE = prevDiagFile;
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("macOS succeeds without refresh if the stage 1 second kickstart reaches running", async () => {
    const fixture = await bundledControllerFixture({ failFirstSpawn: true, omittedFirstExitCode: true, stage1RecoversToRunning: true });
    try {
      await fixture.controller.resume("chat");
      expect(fixture.runner.helperActions).toEqual([]);
      expect(fixture.runner.kickstarts).toBe(2);
      expect(fixture.runner.state).toBe("running");
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS refreshes registration when stale LWCR appears asynchronously after kickstart", async () => {
    const fixture = await bundledControllerFixture({ delayedLwcr: true });
    try {
      await fixture.controller.resume("chat");
      expect(fixture.runner.helperActions).toEqual(["status", "refresh-unregister", "register"]);
      expect(fixture.runner.kickstarts).toBe(2);
      expect(fixture.runner.registrationStatus).toBe("enabled");
      expect(fixture.runner.state).toBe("running");
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS does not mistake xpcproxy with a PID and needs LWCR for a running service", async () => {
    const fixture = await bundledControllerFixture();
    try {
      fixture.runner.state = "xpcproxy";
      fixture.runner.runs = 0;
      await expect(fixture.controller.resume("chat")).rejects.toThrow("job state=xpcproxy");
      expect(fixture.runner.kickstarts).toBe(0);
      expect(fixture.runner.helperActions).toEqual([]);
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS refreshes a pending xpcproxy only after it reports EX_CONFIG", async () => {
    const fixture = await bundledControllerFixture({ startingLwcr: true, missingExitReason: true });
    try {
      await fixture.controller.resume("chat");
      expect(fixture.runner.helperActions).toEqual(["status", "refresh-unregister", "register"]);
      expect(fixture.runner.kickstarts).toBe(1);
      expect(fixture.runner.state).toBe("running");
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS preserves requiresApproval and skips the LWCR registration refresh", async () => {
    const fixture = await bundledControllerFixture({ requiresApproval: true });
    try {
      await expect(fixture.controller.resume("chat")).rejects.toThrow("requires approval in System Settings");
      expect(fixture.runner.helperActions).toEqual(["status"]);
      expect(fixture.runner.kickstarts).toBe(0);
      expect(fixture.runner.registrationStatus).toBe("requiresApproval");
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS preserves requiresApproval if it appears during the unregister refresh", async () => {
    const fixture = await bundledControllerFixture({ approvalOnRefresh: true });
    try {
      await expect(fixture.controller.resume("chat")).rejects.toThrow("requires approval in System Settings");
      expect(fixture.runner.helperActions).toEqual(["status", "refresh-unregister"]);
      expect(fixture.runner.kickstarts).toBe(0);
      expect(fixture.runner.registrationStatus).toBe("requiresApproval");
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS fails fast with a Launch Constraint diagnostic when the retry spawn still fails", async () => {
    const fixture = await bundledControllerFixture({ failAfterRefresh: true });
    try {
      await expect(fixture.controller.resume("chat")).rejects.toThrow(
        "Launch Constraint violation persisted for chat after one owned LWCR refresh and kickstart");
      expect(fixture.runner.helperActions).toEqual(["status", "refresh-unregister", "register"]);
      expect(fixture.runner.kickstarts).toBe(1);
      expect(fixture.runner.state).toBe("spawn failed");
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });

  test("macOS refuses LWCR refresh when the service registration ownership record is missing", async () => {
    const fixture = await bundledControllerFixture({ removeOwnershipRecord: true });
    try {
      await expect(fixture.controller.resume("chat")).rejects.toThrow("installation ownership could not be re-proven");
      expect(fixture.runner.helperActions).toEqual([]);
      expect(fixture.runner.kickstarts).toBe(0);
    } finally { rmSync(fixture.root, { recursive: true, force: true }); }
  });



  test("transitional/ambiguous service states fail closed", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-service-control-ambiguous-"));
    try {
      const built = blueprint(root, "linux");
      const runner: ServiceRegistrationCommandRunner = {
        async run() { return { exitCode: 0, stdout: "activating\n", stderr: "" }; },
      };
      const controller = new PackagedPlatformServiceController({ blueprint: built, shutdownService: fixtureShutdown(built, runner), runner, transitionTimeoutMs: 100 });
      await expect(controller.inspect("gateway")).rejects.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("macOS job state ignores coalition states but rejects ambiguous or incomplete job dictionaries", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-service-control-coalition-"));
    try {
      const built = blueprint(root, "darwin");
      let stdout = "";
      const runner: ServiceRegistrationCommandRunner = {
        async run() { return { exitCode: 0, stdout, stderr: "" }; },
      };
      const controller = new PackagedPlatformServiceController({ blueprint: built, shutdownService: fixtureShutdown(built, runner), runner, userId: 501 });
      for (const state of ["running", "not running"]) {
        stdout = `service = {\n path = ${built.services.find(entry => entry.service === "chat")!.resource.identity!.definitionPath}\n state = ${state}\n resource coalition = {\n state = active\n }\n jetsam coalition = {\n state = active\n }\n}\n`;
        expect(await controller.inspect("chat")).toBe(state === "running" ? "running" : "stopped");
      }
      for (const invalid of [
        "service = {\n state = running\n state = not running\n}\n",
        "service = {\n resource coalition = {\n state = active\n }\n}\n",
        "service = {\n state = running\n",
        "service = {\n state = running\n}\nother = {\n state = running\n}\n",
      ]) {
        stdout = invalid;
        await expect(controller.inspect("chat")).rejects.toThrow();
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("macOS transitional xpcproxy evidence survives a failed start deadline", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-launchd-transition-"));
    try {
      const built = blueprint(root, "darwin");
      const path = built.services.find(entry => entry.service === "chat")!.resource.identity!.definitionPath!;
      const runner: ServiceRegistrationCommandRunner = { async run(_command, args) {
        return { exitCode: 0, stdout: `job = {\n path = ${path}\n state = ${args[0] === "print" ? "xpcproxy" : "not running"}\n}\n`, stderr: "" };
      } };
      const controller = new PackagedPlatformServiceController({ blueprint: built, runner, userId: 501,
        shutdownService: async () => {}, transitionTimeoutMs: 100 });
      await expect(controller.resume("chat")).rejects.toThrow("job state=xpcproxy");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("macOS fails fast when launchd reports spawn failed without stale-LWCR properties", async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-launchd-spawn-failed-"));
    try {
      const built = blueprint(root, "darwin");
      const path = built.services.find(entry => entry.service === "chat")!.resource.identity!.definitionPath!;
      let kickstarts = 0;
      const runner: ServiceRegistrationCommandRunner = { async run(_command, args) {
        if (args[0] === "kickstart") kickstarts++;
        return { exitCode: 0, stdout: `job = {\n path = ${path}\n state = spawn failed\n pid = 0\n last exit reason = OS_REASON_CODESIGNING\n last exit code = 78: EX_CONFIG\n}\n`, stderr: "" };
      } };
      const controller = new PackagedPlatformServiceController({ blueprint: built, runner, userId: 501,
        shutdownService: async () => {}, transitionTimeoutMs: 5_000 });
      const startedAt = Date.now();
      await expect(controller.resume("chat")).rejects.toThrow("launchd spawn failed for chat");
      expect(kickstarts).toBe(1);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

test("service refusal never authorizes an OS kill/stop on any platform", async () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    const root = mkdtempSync(join(tmpdir(), "tela-service-refusal-"));
    try {
      const built = blueprint(root, platform);
      const runner = platform === "darwin" ? new DarwinRunner(built) : platform === "linux" ? new LinuxRunner() : new WindowsRunner();
      const target = platform === "darwin" ? `gui/501/${registration(built, "chat")}` : registration(built, "chat");
      runner.state.set(target, "running"); let requests = 0;
      const controller = new PackagedPlatformServiceController({ blueprint: built, runner, userId: 501,
        shutdownService: async () => { requests++; throw new Error("active Chat shutdown refused"); },
      });
      await expect(controller.quiesce("chat")).rejects.toThrow("shutdown refused");
      expect(requests).toBe(1); expect(runner.state.get(target)).toBe("running");
      expect(runner.calls.some(call => /\bkill\b|\bstop\b|Stop-ScheduledTask|bootout/.test(call))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('stop settlement observes eventual registration exit without sending another stop',async()=>{
 const root=mkdtempSync(join(tmpdir(),'tela-stop-settle-'));let timer:ReturnType<typeof setTimeout>|undefined;
 try{
  const built=blueprint(root,'linux'),runner=new LinuxRunner(),id=registration(built,'chat');runner.state.set(id,'running');let sends=0;
  const controller=new PackagedPlatformServiceController({blueprint:built,runner,transitionTimeoutMs:500,
   shutdownService:async()=>{sends++;timer=setTimeout(()=>runner.state.set(id,'stopped'),50);throw Error('caller receipt failed');}});
  await expect(controller.quiesce('chat')).rejects.toThrow('receipt failed');
  expect(await controller.settleQuiescence()).toBe(true);expect(sends).toBe(1);
  expect(runner.calls.some(x=>x.includes(' stop '))).toBe(false);
 }finally{if(timer)clearTimeout(timer);rmSync(root,{recursive:true,force:true});}
});

test("an acknowledged no-admission does not leave a pending OS stop on any platform", async () => {
 for (const platform of ["darwin", "linux", "win32"] as const) {
  const root = mkdtempSync(join(tmpdir(), "tela-stop-not-started-"));
  try {
   const built = blueprint(root, platform);
   const runner = platform === "darwin" ? new DarwinRunner(built) : platform === "linux" ? new LinuxRunner() : new WindowsRunner();
   const target = platform === "darwin" ? `gui/501/${registration(built, "chat")}` : registration(built, "chat");
   runner.state.set(target, "running");
   const controller = new PackagedPlatformServiceController({ blueprint: built, runner, userId: 501, transitionTimeoutMs: 100,
    shutdownService: async service => { throw new PackagedServiceShutdownNotStartedError(service); } });
   await expect(controller.quiesce("chat")).rejects.toBeInstanceOf(PackagedServiceShutdownNotStartedError);
   expect(await controller.settleQuiescence()).toBe(false); // No outstanding stop to settle, not a fresh-controller proof.
   expect(runner.state.get(target)).toBe("running");
   expect(runner.calls.some(call => /\bkill\b|\bstop\b|Stop-ScheduledTask|bootout/.test(call))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
 }
});

test('unknown previous stops and deadline-expired live services cannot authorize restoration',async()=>{
 const root=mkdtempSync(join(tmpdir(),'tela-stop-unknown-'));
 try{
  const built=blueprint(root,'linux'),runner=new LinuxRunner(),id=registration(built,'chat');runner.state.set(id,'running');
  const controller=new PackagedPlatformServiceController({blueprint:built,runner,transitionTimeoutMs:100,shutdownService:async()=>{throw Error('refused');}});
  expect(await controller.settleQuiescence()).toBe(false);
  await expect(controller.quiesce('chat')).rejects.toThrow('refused');
  expect(await controller.settleQuiescence()).toBe(false);expect(runner.state.get(id)).toBe('running');
  expect(runner.calls.some(x=>x.includes(' start ')||x.includes(' stop '))).toBe(false);
 }finally{rmSync(root,{recursive:true,force:true});}
});


for (const platform of ["darwin", "linux", "win32"] as const) {
  test(`${platform}: running OS registration still waits for runtime readiness without duplicate start`, async () => {
    const root = mkdtempSync(join(tmpdir(), "tela-resume-ready-"));
    try {
      const built = blueprint(root, platform);
      const runner = platform === "darwin" ? new DarwinRunner(built) : platform === "linux" ? new LinuxRunner() : new WindowsRunner();
      let ready = false, checks = 0;
      const controller = new PackagedPlatformServiceController({ blueprint: built, runner, userId: 501,
        shutdownService: fixtureShutdown(built, runner), transitionTimeoutMs: 500,
        async waitUntilReady(service, remaining) {
          expect(service).toBe("chat"); expect(remaining).toBeGreaterThan(0); expect(remaining).toBeLessThanOrEqual(500);
          checks++; if (!ready) throw Error("runtime is not ready");
        },
      });
      await expect(controller.resume("chat")).rejects.toThrow("runtime is not ready");
      ready = true;
      await controller.resume("chat");
      expect(checks).toBe(2);
      const starts = runner.calls.filter(call => call.includes("kickstart") || call.includes("--user start") || call.includes("$t.Run($null)"));
      expect(starts).toHaveLength(1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("OS inspection and runtime readiness share one deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-resume-deadline-"));
  try {
    const built = blueprint(root, "linux"), os = new LinuxRunner();
    os.state.set(registration(built, "chat"), "running");
    let readinessCalls = 0;
    const runner: ServiceRegistrationCommandRunner = { async run(command, args) {
      await new Promise(resolve => setTimeout(resolve, 120));
      return os.run(command, args);
    } };
    const controller = new PackagedPlatformServiceController({ blueprint: built, runner,
      shutdownService: async () => { throw Error("not expected"); }, transitionTimeoutMs: 100,
      async waitUntilReady() { readinessCalls++; },
    });
    await expect(controller.resume("chat")).rejects.toThrow("readiness deadline expired");
    expect(readinessCalls).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
