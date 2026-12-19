import { systemdUnitFixture } from "../../../tests/support/systemd-unit";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildPackagedPayload, prepareOwnedDirectory, OWNERSHIP_MARKER, CURRENT_PACKAGED_LIFECYCLE,
  readOwnershipManifest, resolveProductPaths, packagedUninstallJournalPath, withPackagedTransitionOwner,
  type ServiceRegistrationCommandResult, type ServiceRegistrationCommandRunner,
  PackagedServiceShutdownNotStartedError, packagedUpgradeJournalPath,
  macApplicationUpdatePath, packagedRepairJournalPath, isChatExplicitlyStopped,
  acquireProductActivity, productActivityPath, releaseProductActivity,
} from "@tela/product-lifecycle";
import { runProductUninstall } from "@tela/product-uninstall";
import { runWorkMaintenanceCommand as runMaintenanceCommand } from "./work-maintenance";
import { runPackagedLifecycleCommand } from "./lifecycle";
import { runPackagedChatCommand } from "./chat";
import { runPackagedRemoteMcpCommand } from "./remote-mcp";
import { REMOTE_MCP_ACCESS_FILE } from "@tela/gateway";
import { chatApprovedRootsFingerprint, createChatToolRuntime, readChatApprovedRootsConfig, startChatService } from "@tela/chat-service";
import { writeServiceRuntimeDescriptor } from "@tela/service-protocol";
import { runPackagedServicesCommand, startLocalMcpChat } from "./services";
import { preparePackagedServiceLaunch } from "./runtime";
import { localMcpClientConfig } from "./local-mcp-setup";
import { readConfigurationInput, runPackagedBootstrapCommand } from "./bootstrap";
import { runSharedPackagedCommand } from "./shared-cli";
import { runPackagedWebCommand } from "./web";
import { readProductConfigIfPresent, writeProductConfig } from "@tela/product-config";
import { resolveChatGptTelaBrowserProfile } from "@tela/chatgpt-profile/browser-profile";
import { prepareInstalledProfileOwnership } from "../../cli/src/profile-ownership";
import { registerTemporaryFixtureCleanup } from "../../../tests/support/temporary-fixtures";

const removeFixture = registerTemporaryFixtureCleanup();

/** No real service manager, profile, credential store or user installation is used. */
class LifecycleServices implements ServiceRegistrationCommandRunner {
  constructor(readonly home: string) {}
  readonly loaded = new Set<string>();
  readonly running = new Set<string>();
  readonly calls: string[][] = [];
  failStopFor: string | undefined;
  failEnableFor: string | undefined;
  failDisableFor: string | undefined;
  async run(command: string, args: readonly string[]): Promise<ServiceRegistrationCommandResult> {
    this.calls.push([...args]);
    if (command !== "systemctl") throw new Error("fixture refused an external command");
    const unit = args.at(-1)!;
    const result = (stdout = "", exitCode = 0) => ({ stdout, exitCode, stderr: "" });
    if (args.includes("show")) return systemdUnitFixture(this.loaded.has(unit) ? join(this.home, ".config", "systemd", "user", unit) : undefined);
    if (args.includes("is-enabled")) return result(this.loaded.has(unit) ? "enabled\n" : "disabled\n", this.loaded.has(unit) ? 0 : 1);
    if (args.includes("is-active")) return result(this.running.has(unit) ? "active\n" : "inactive\n", this.running.has(unit) ? 0 : 3);
    if (args.includes("daemon-reload")) return result();
    if (args.includes("enable")) {
      if (unit === this.failEnableFor) return result("", 1);
      this.loaded.add(unit); return result();
    }
    if (args.includes("disable")) {
      if (unit === this.failDisableFor) return result("", 1);
      this.loaded.delete(unit); this.running.delete(unit); return result();
    }
    if (args.includes("start")) { this.running.add(unit); return result(); }
    if (args.includes("stop") && unit === this.failStopFor) return result("", 1);
    if (args.includes("stop")) { this.running.delete(unit); return result(); }
    throw new Error("fixture refused an unknown lifecycle operation");
  }
}

test("local MCP opt-in starts only owned Chat and respects durable stop intent and transitions", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tela-local-mcp-lazy-")));
  try {
    const home = join(root, "home"), launcher = join(root, "launcher"), payload = join(root, "payload");
    mkdirSync(home);
    writeFileSync(launcher, "fixture launcher", { mode: 0o755 });
    buildPackagedPayload({ outputPath: payload, productVersion: "1.0.0", edition: "chat",
      launcherSourcePath: launcher, lifecycle: CURRENT_PACKAGED_LIFECYCLE,
      services: { chat: { executableSourcePath: launcher }, gateway: { executableSourcePath: launcher } } });
    const runner = new LifecycleServices(home);
    const chatUnit = "tela-chat.service";
    const options = { platform: "linux" as const, home, environment: {}, runner,
      shutdownService: async (service: string) => {
        expect(service).toBe("chat"); runner.running.delete(chatUnit);
      } };
    await runPackagedLifecycleCommand(["install", "--apply"], { ...options, defaultPayloadRoot: payload });
    const paths = resolveProductPaths(options);
    const installId = readOwnershipManifest(paths.installManifest)!.installId;
    const ready: string[] = [];
    const controls = { payloadRoot: paths.binaryRoot, pathOptions: options, runner, shutdownService: options.shutdownService,
      waitUntilReady: async (service: string, timeoutMs: number) => {
        expect(service).toBe("chat"); expect(timeoutMs).toBeGreaterThan(0); ready.push(service);
      } };
    const configInput = { ...controls, launcherExecutablePath: join(paths.binaryRoot, "tela") };
    const before = runner.calls.length;
    expect(localMcpClientConfig(configInput).mcpServers["tela-local"].args).toEqual(["local-mcp"]);
    expect(localMcpClientConfig({ ...configInput, autoStart: true, permissionMode: "files" }).mcpServers["tela-local"].args)
      .toEqual(["local-mcp", "--auto-start", "--permission", "files"]);
    expect(runner.calls).toHaveLength(before);
    expect(runner.running.size).toBe(0);
    await startLocalMcpChat(controls);
    expect([...runner.running]).toEqual([chatUnit]);
    expect(ready).toEqual(["chat"]);
    const firstStart = runner.calls.slice(before).filter(args => args.includes("start"));
    expect(firstStart).toEqual([["--user", "start", chatUnit]]);
    const running = runner.calls.length;
    await startLocalMcpChat(controls);
    expect(runner.calls.slice(running).some(args => args.includes("start"))).toBe(false);
    expect((await runPackagedServicesCommand(["services", "stop", "chat"], controls)).success).toBe(true);
    expect(isChatExplicitlyStopped(paths, installId)).toBe(true);
    expect(runner.running.size).toBe(0);
    const stopped = runner.calls.length;
    await expect(startLocalMcpChat(controls)).rejects.toMatchObject({ code: "explicitly_stopped" });
    expect(runner.calls.slice(stopped).some(args => args.includes("start"))).toBe(false);
    expect((await runPackagedServicesCommand(["services", "start", "--at-login"], controls)).services).toEqual([]);
    expect(isChatExplicitlyStopped(paths, installId)).toBe(true);
    expect((await runPackagedServicesCommand(["services", "start", "chat"], controls)).success).toBe(true);
    expect(isChatExplicitlyStopped(paths, installId)).toBe(false);
    // An idle registration without explicit Stop can be started, unless a
    // journal or another active writer owns the installation transition.
    runner.running.clear();
    for (const path of [macApplicationUpdatePath(paths), packagedUpgradeJournalPath(paths), packagedRepairJournalPath(paths), packagedUninstallJournalPath(paths)]) {
      writeFileSync(path, "active fixture");
      const calls = runner.calls.length;
      try { await expect(startLocalMcpChat(controls)).rejects.toMatchObject({ code: "transition_active" }); }
      finally { rmSync(path); }
      expect(runner.calls).toHaveLength(calls);
    }
    await withPackagedTransitionOwner({ paths, installId }, async () => {
      await expect(startLocalMcpChat(controls)).rejects.toMatchObject({ code: "transition_active" });
    });
    const registration = readOwnershipManifest(paths.installManifest)!.resources.find(resource => resource.id === "chat-service");
    if (registration?.kind !== "service-registration") throw Error("fixture registration missing");
    const definition = registration.identity!.definitionPath!;
    const bytes = readFileSync(definition);
    writeFileSync(definition, "foreign fixture");
    try { await expect(startLocalMcpChat(controls)).rejects.toMatchObject({ code: "ownership_unverified" }); }
    finally { writeFileSync(definition, bytes); }
    expect(runner.running.size).toBe(0);
    expect(runner.calls.slice(before).filter(args => args.includes("start")).every(args => args.at(-1) === chatUnit)).toBe(true);
    expect((await runPackagedServicesCommand(["services", "stop", "chat"], controls)).success).toBe(true);
    expect(await runProductUninstall({ ...options, paths, mode: "apply", removeData: true,
      serviceRegistrationRunner: runner, executingBinaryPath: join(payload, "tela") })).toMatchObject({ failedCount: 0 });
    expect(existsSync(paths.installManifest)).toBe(false);
  } finally { removeFixture(root); }
});

test("install -> update -> keep-data removal -> reinstall -> complete removal preserves external ChatGPT state", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-lifecycle-acceptance-"));
  try {
    const home = join(root, "home");
    const input = join(root, "input");
    mkdirSync(home); mkdirSync(join(input, "electron"), { recursive: true });

    writeFileSync(join(input, "electron", "electron"), "fixture", { mode: 0o755 });
    writeFileSync(join(input, "runtime.cjs"), "module.exports = {};\n");
    const payload = (version: string) => {
      writeFileSync(join(input, "launcher"), `launcher ${version}`, { mode: 0o755 });
      const outputPath = join(root, version);
      buildPackagedPayload({ outputPath, productVersion: version, lifecycle: CURRENT_PACKAGED_LIFECYCLE,
        launcherSourcePath: join(input, "launcher"),
        services: Object.fromEntries(["gateway", "chat"].map(service => [service,
          { executableSourcePath: join(input, "launcher") }])) as Record<"gateway" | "chat", { executableSourcePath: string }>,
        profileRuntime: { electronBundleSourcePath: join(input, "electron"),
          electronExecutableRelativePath: "electron", setupEntrypointSourcePath: join(input, "runtime.cjs") },
      });
      return outputPath;
    };
    const first = payload("1.0.0"), next = payload("1.0.1");
    const runner = new LifecycleServices(home);
    const shutdownService = async (service: "gateway" | "chat") => {
      const unit = `tela-${service}.service`;
      if (unit === runner.failStopFor) throw new Error("synthetic service shutdown refused");
      runner.running.delete(unit);
    };
    const options = { platform: "linux" as const, home, environment: {}, runner, shutdownService };
    const paths = resolveProductPaths(options);
    const profileRoot = join(home, ".local", "share", "tela", "profiles");
    const legacyProfile = join(profileRoot, "Canary-Profile3");
    mkdirSync(legacyProfile, { recursive: true });
    writeFileSync(join(legacyProfile, "legacy-fixture.txt"), "external profile fixture");
    // Synthetic external state, never read or write the real app or its private databases.
    const external = [join(home, "official-app"), join(home, "default-config.toml"), join(home, "native-conversation.txt"), join(home, "user-project.txt")];
    for (const path of external) writeFileSync(path, "external fixture: preserve exactly\n");
    const execute = (command: string, mode: "dry-run" | "apply", source: string) => runPackagedLifecycleCommand(
      [command, `--${mode}`, ], { ...options, defaultPayloadRoot: source });
    await execute("install", "dry-run", first);
    expect(existsSync(paths.installManifest)).toBe(false);
    const installed = await execute("install", "apply", first) as { verify: { ready: boolean } };
    expect(installed.verify.ready).toBe(true);
    const manifest = readOwnershipManifest(paths.installManifest)!;
    const configFile = join(root, "product-config.json");
    writeFileSync(configFile, JSON.stringify({ version: 1, exposure: {
      kind: "existing-https", publicUrl: "https://example.test/mcp", localPort: 18743,
      authentication: "none", allowUnauthenticatedPublicEndpoint: true,
    } }));
    const bootstrap = { payloadRoot: paths.binaryRoot, pathOptions: options };
    expect(await runPackagedBootstrapCommand(["bootstrap-status"], bootstrap)).toEqual({ configuration: "missing" });
    await expect(runPackagedBootstrapCommand(["configure", "--stdin", "--if-missing"], {
      ...bootstrap, configurationInput: '{"version":1,"exposure":{}}',
    })).rejects.toThrow();
    expect(existsSync(join(paths.configRoot, "product-v1.json"))).toBe(false);
    const remotePolicyPath = join(paths.configRoot, REMOTE_MCP_ACCESS_FILE);
    expect(await runPackagedRemoteMcpCommand(["remote-mcp", "status"], bootstrap)).toMatchObject({
      endpointConfigured: false, desiredAdmission: "blocked", observedAdmission: "unknown", applied: false,
    });
    await expect(runPackagedRemoteMcpCommand(["remote-mcp", "enable", "--allow-unauthenticated-development"], bootstrap)).rejects.toThrow("Configure");
    expect(existsSync(remotePolicyPath)).toBe(false);
    const controls = { ...bootstrap, runner, shutdownService };
    expect(await runPackagedServicesCommand(["services", "start", "chat"], controls)).toMatchObject({
      success: true, services: [{ service: "chat", state: "running" }],
    });
    expect(runner.running.size).toBe(1);
    expect(await runPackagedServicesCommand(["services", "stop", "chat"], controls)).toMatchObject({
      success: true, services: [{ service: "chat", state: "stopped" }],
    });
    expect(runner.running.size).toBe(0);
    expect(await runPackagedServicesCommand(["services", "start", "chat"], controls)).toMatchObject({
      success: true, services: [{ service: "chat", state: "running" }],
    });
    const project = join(root,"approved-project"); mkdirSync(project); writeFileSync(join(project,"notes.txt"),"user data");
    const policyPath = join(paths.configRoot, "chat", "approved-roots-v1.json");
    const emptyPolicy = chatApprovedRootsFingerprint(readChatApprovedRootsConfig(policyPath));
    // This live HTTP fixture is not the lifecycle runner's installed daemon.
    // Keep its workspace registry outside the installed state removal fixture.
    const tools = createChatToolRuntime({ allowedRoots: [], stateRoot: join(root, "chat-http-fixture-state") });

    const chat = await startChatService({ bearerToken: "fixture-policy-".repeat(4), tools, workspacePolicyFingerprint: emptyPolicy,
      reloadWorkspacePolicy() {
        const saved = readChatApprovedRootsConfig(policyPath);
        tools.workspaces.applyApprovedRoots(saved.roots);
        return chatApprovedRootsFingerprint(saved);
      },
    });
    const descriptor = join(paths.serviceRuntime("chat"), "descriptor.json");
    try {
      writeServiceRuntimeDescriptor(descriptor, {
        version: 1, service: "chat", instanceId: chat.instanceId, installId: manifest.installId,
        pid: process.pid, endpoint: chat.endpoint.href, bearerToken: chat.bearerToken, startedAt: new Date().toISOString(),
      });
      expect(await runPackagedChatCommand(["chat","roots"],bootstrap)).toEqual({ roots: [], applied: true });
      const approved = await runPackagedChatCommand(["chat","allow-root","--path",project],bootstrap);
      expect(approved).toEqual({ roots: [realpathSync(project)], applied: false });
      expect(await runPackagedChatCommand(["chat","allow-root","--path",project],bootstrap)).toEqual(approved);
      expect(tools.capabilities).toEqual([]);
      expect(await runPackagedChatCommand(["chat","apply-roots"],bootstrap)).toEqual({ ...approved, applied: true });
      expect(tools.capabilities).toContain("read");
      const workspace = tools.workspaces.open(project);
      expect(await runPackagedChatCommand(["chat","disallow-root","--path",project],bootstrap)).toEqual({ roots: [], applied: false });
      expect(tools.workspaces.get(workspace.id)).toEqual(workspace);
      expect(await runPackagedChatCommand(["chat","apply-roots"],bootstrap)).toEqual({ roots: [], applied: true });
      expect(tools.capabilities).toEqual([]);
      expect(() => tools.workspaces.get(workspace.id)).toThrow("no longer inside locally approved roots");
      expect(readFileSync(join(project,"notes.txt"),"utf8")).toBe("user data");
      await expect(runPackagedChatCommand(["chat","allow-root","--path","relative"],bootstrap)).rejects.toThrow("absolute");
    } finally { await chat.close(); rmSync(descriptor, { force: true }); }

    await withPackagedTransitionOwner({ paths, installId: manifest.installId }, async () => {
      const calls = runner.calls.length;
      await expect(runPackagedServicesCommand(["services", "start"], controls)).rejects.toThrow("another installer owns");
      expect(runner.calls).toHaveLength(calls);
    });
    const removalCheckpoint = packagedUninstallJournalPath(paths);
    writeFileSync(removalCheckpoint, "unfinished removal");
    try {
      const calls = runner.calls.length;
      await expect(runPackagedServicesCommand(["services", "start"], controls)).rejects.toThrow("uninstall is incomplete");
      expect(runner.calls).toHaveLength(calls);
    } finally { rmSync(removalCheckpoint); }
    expect((await runPackagedServicesCommand(["services", "start"], controls)).success).toBe(true);
    expect(runner.running.size).toBe(2);
    const gatewayRegistration = manifest.resources.find(resource => resource.id === "gateway-service");
    if (gatewayRegistration?.kind !== "service-registration") throw new Error("fixture registration missing");
    const definitionPath = gatewayRegistration.identity!.definitionPath!;
    const definition = readFileSync(definitionPath, "utf8");
    writeFileSync(definitionPath, "foreign definition");
    const peerProofBefore = runner.calls.length;
    expect(await runPackagedServicesCommand(["services","restart","chat"],controls)).toMatchObject({success:true,services:[{service:"chat",state:"running"}]});
    const chatRegistration = manifest.resources.find(resource => resource.id === "chat-service");
    if (chatRegistration?.kind !== "service-registration") throw new Error("missing Chat registration");
    const peerMutations = runner.calls.slice(peerProofBefore).filter(args=>args.includes("start") || args.includes("stop"));
    expect(peerMutations.length).toBeGreaterThan(0);
    expect(peerMutations.every(args=>args.at(-1)===chatRegistration.registrationId)).toBe(true);
    expect(runner.running.size).toBe(2);
    const before = runner.calls.length;
    await expect(runPackagedServicesCommand(["services", "stop"], controls)).rejects.toThrow("ownership");
    expect(runner.running.size).toBe(2);
    expect(runner.calls.slice(before).every(args => !args.includes("stop") && !args.includes("start"))).toBe(true);
    writeFileSync(definitionPath, definition);
    runner.failStopFor = chatRegistration.registrationId;
    const partial = await runPackagedServicesCommand(["services", "stop"], controls);
    expect(partial.success).toBe(false);
    expect(partial.services).toEqual([{ service: "gateway", state: "running" }, { service: "chat", state: "failed" }]);
    expect(partial.restoredServices).toEqual(["gateway"]);
    expect(partial.restoreFailures).toEqual([]);
    expect(runner.running.size).toBe(2);
    runner.failStopFor = undefined;
    expect((await runPackagedServicesCommand(["services", "stop"], controls)).success).toBe(true);
    expect(runner.running.size).toBe(0);
    expect(runner.loaded.size).toBe(2);
    await expect(runPackagedServicesCommand(["services", "restart"], controls)).rejects.toThrow("usage");
    const configurationInput = readFileSync(configFile, "utf8");
    expect(await runPackagedBootstrapCommand(["configure", "--stdin", "--if-missing"], {
      ...bootstrap, configurationInput,
    })).toMatchObject({ configured: true });
    expect(await runPackagedBootstrapCommand(["bootstrap-status"], bootstrap)).toEqual({
      configuration: "configured", publicUrl: "https://example.test/mcp", exposureKind: "existing-https", localPort: 18743,
    });
    const remoteCallsBefore = runner.calls.length;
    expect(await runPackagedRemoteMcpCommand(["remote-mcp", "status"], bootstrap)).toMatchObject({
      policy: "disabled", authentication: "none", desiredAdmission: "blocked", applied: false,
    });
    await expect(runPackagedRemoteMcpCommand(["remote-mcp", "enable"], bootstrap)).rejects.toThrow("allow-unauthenticated-development");
    expect(await runPackagedRemoteMcpCommand(["remote-mcp", "disable"], bootstrap)).toMatchObject({ policy: "disabled", desiredAdmission: "blocked", applied: false });
    expect(await runPackagedRemoteMcpCommand(["remote-mcp", "enable", "--allow-unauthenticated-development"], bootstrap)).toMatchObject({ policy: "enabled", desiredAdmission: "allowed", applied: false });
    expect(await runPackagedRemoteMcpCommand(["remote-mcp", "disable"], bootstrap)).toMatchObject({ policy: "disabled", desiredAdmission: "blocked", applied: false });
    // With an invalid saved endpoint the running daemon can still have its
    // old configuration; disabling must remain available, enabling must not.
    const configuredProductPath = join(paths.configRoot, "product-v1.json");
    const configuredProduct = readFileSync(configuredProductPath, "utf8");
    writeFileSync(configuredProductPath, "{invalid");
    try {
      expect(await runPackagedRemoteMcpCommand(["remote-mcp", "status"], bootstrap)).toMatchObject({ configurationState: "invalid", authentication: "unknown", applied: false });
      await expect(runPackagedRemoteMcpCommand(["remote-mcp", "enable", "--allow-unauthenticated-development"], bootstrap)).rejects.toThrow("Configure");
      expect(await runPackagedRemoteMcpCommand(["remote-mcp", "disable"], bootstrap)).toMatchObject({ configurationState: "invalid", policy: "disabled", desiredAdmission: "blocked", applied: false });
    } finally { writeFileSync(configuredProductPath, configuredProduct); }
    expect(runner.calls).toHaveLength(remoteCallsBefore);
    const savedRemotePolicy = readFileSync(remotePolicyPath, "utf8");
    writeFileSync(configFile, JSON.stringify({ ...JSON.parse(configurationInput), unknownSetting: "unused" }));
    await expect(runPackagedBootstrapCommand(["configure", "--file", configFile], bootstrap)).rejects.toThrow("unknown fields");
    writeFileSync(configuredProductPath, JSON.stringify({ ...JSON.parse(configurationInput), unknownSetting: "unused", anotherUnknown: true }));
    writeFileSync(configFile, configurationInput);
    await runPackagedBootstrapCommand(["configure", "--file", configFile], bootstrap);
    expect(JSON.parse(readFileSync(configuredProductPath, "utf8"))).toEqual(JSON.parse(configurationInput));
    const productConfig = readFileSync(join(paths.configRoot, "product-v1.json"), "utf8");
    await expect(runPackagedBootstrapCommand(["configure", "--stdin", "--if-missing"], {
      ...bootstrap, configurationInput: configurationInput.replace("18743", "18744"),
    })).rejects.toThrow("preserved");
    expect(readFileSync(join(paths.configRoot, "product-v1.json"), "utf8")).toBe(productConfig);
    const selectedConfig = join(root, "selected-profile-config.toml");
    const codexHome = join(home, ".codex"); mkdirSync(codexHome);
    const codexConfig = join(codexHome, "config.toml");
    const codexOriginal = 'model_provider = "openai"\nmodel = "user-native-model"\n# preserve desktop settings\n';
    const selectedOriginal = 'model_provider = "openai"\nmodel = "native-choice"\n# selected profile\n[mcp_servers.local_chat]\ncommand = "/fixture/local-chat"\n[profiles.other]\nmodel_provider = "other"\nmodel = "user-choice"\n';
    writeFileSync(codexConfig, codexOriginal, { mode: 0o640 });
    writeFileSync(selectedConfig, selectedOriginal);
    writeFileSync(join(paths.logsRoot, "fixture.log"), "synthetic diagnostic\n");
    writeFileSync(join(paths.serviceState("chat"), "fixture-state.txt"), "synthetic chat state\n");
    const setupProfile = resolveChatGptTelaBrowserProfile({ slot: 1, platform: "linux", homeDirectory: home, environment: {} });
    await runPackagedWebCommand(["connect", "--provider", "chatgpt"], bootstrap.payloadRoot, { ...bootstrap, launchSetup: async launch => {
      expect(launch.arguments[0]).toBe(realpathSync(join(paths.binaryRoot, "runtime/profile-setup.cjs")));
      expect(launch.environment.TELA_PROFILE_SETUP_REVEAL).toBe("1");
      const removal = await runProductUninstall({ ...options, mode: "dry-run", removeData: true, serviceRegistrationRunner: runner });
      expect(removal.activityBlockers).toEqual(["profile 1 setup is active"]);
      writeFileSync(join(setupProfile.userDataDir, "login-fixture.txt"), "synthetic login state\n");
      return 0;
    } });
    // The ordinary Codex connect path now prepares ownership before Electron starts.
    const direct = await prepareInstalledProfileOwnership({
      slot: 2, productPaths: paths, installId: manifest.installId,
      environment: { TELA_PROFILE_ROOT: profileRoot },
    });
    expect(direct.browserProfile.state).toBe("created-owned");
    expect(existsSync(join(direct.profile.userDataDir, OWNERSHIP_MARKER))).toBe(true);
    writeFileSync(join(direct.profile.userDataDir, "connected-fixture.txt"), "synthetic runtime state");
    const moved = await prepareInstalledProfileOwnership({
      slot: 2, productPaths: paths, installId: manifest.installId,
      environment: { TELA_PROFILE_ROOT: join(root, "relocated-profiles") },
    });
    expect(moved.browserProfile.state).toBe("created-owned");
    writeFileSync(join(moved.profile.userDataDir, "connected-fixture.txt"), "relocated runtime state");
    const legacy = await prepareInstalledProfileOwnership({
      slot: 3, productPaths: paths, installId: manifest.installId,
      environment: { TELA_PROFILE_ROOT: profileRoot },
    });
    expect(legacy.browserProfile.state).toBe("external-existing");
    expect(readOwnershipManifest(paths.installManifest)?.resources.some(row => row.id === "browser-profile:3")).toBe(false);
    await expect(runPackagedWebCommand(["connect", "--provider", "chatgpt", "--slot", "1"], bootstrap.payloadRoot, { ...bootstrap, launchSetup: async () => { throw new Error("fixture setup failed"); } })).rejects.toThrow("fixture setup failed");
    const afterFailure = await runProductUninstall({ ...options, mode: "dry-run", removeData: true, serviceRegistrationRunner: runner });
    expect(afterFailure.activityBlockers).toEqual([]);
    const browser = join(paths.stateRoot, "services", "codex", "browser-fixture");
    for (const resource of [
      { kind: "directory" as const, id: "product-config", owner: "product" as const, path: paths.configRoot, dataClass: "config" as const },
      { kind: "directory" as const, id: "browser-fixture", owner: "product" as const, path: browser, dataClass: "browser-profile" as const },
    ]) await prepareOwnedDirectory({ manifestPath: paths.installManifest, installId: manifest.installId, productVersion: manifest.productVersion, resource });
    const preferences = join(paths.configRoot, "preferences-v1.json");
    const prefs = '{"version":1,"uiLanguage":"ko","mcpDeviceName":"Fixture"}\n';
    writeFileSync(preferences, prefs);
    const binding = join(browser, "binding-fixture.txt");
    writeFileSync(binding, "synthetic login binding\n");
    const ownedBytes = JSON.parse(readFileSync(paths.installManifest, "utf8"));
    for (const resource of ownedBytes.resources) if (resource.id === "browser-fixture" || resource.id.startsWith("browser-profile:") || resource.id.startsWith("account-bindings")) resource.owner = "codex";
    writeFileSync(paths.installManifest, JSON.stringify(ownedBytes));
    const userSettings = [
      [join(paths.configRoot, "remote-mcp-oauth-v1.json"), '{"version":1,"fixture":"oauth"}'],
      [join(paths.configRoot, "web-delegation.json"), '{"version":1,"approvalAutomation":"off"}'],
      [join(paths.configRoot, "chat", "approved-roots-v1.json"), '{"version":1,"roots":["/fixture/approved"]}'],
      [join(browser, "conversation.json"), '{"answer":"preserve"}'],
    ] as const;
    for (const [file, bytes] of userSettings) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); }
    const assertSaved = () => {
      for (const [file, bytes] of userSettings) expect(readFileSync(file, "utf8")).toBe(bytes);

      expect(readFileSync(join(paths.configRoot, "product-v1.json"), "utf8")).toBe(productConfig);
      expect(readFileSync(remotePolicyPath, "utf8")).toBe(savedRemotePolicy);
      expect(readFileSync(join(setupProfile.userDataDir, "login-fixture.txt"), "utf8")).toBe("synthetic login state\n");
      expect(readFileSync(join(direct.profile.userDataDir, "connected-fixture.txt"), "utf8")).toBe("synthetic runtime state");
      expect(readFileSync(join(moved.profile.userDataDir, "connected-fixture.txt"), "utf8")).toBe("relocated runtime state");
      expect(readFileSync(join(legacyProfile, "legacy-fixture.txt"), "utf8")).toBe("external profile fixture");
      expect(readFileSync(preferences, "utf8")).toBe(prefs);
      expect(readFileSync(binding, "utf8")).toBe("synthetic login binding\n");
      for (const path of external) expect(readFileSync(path, "utf8")).toBe("external fixture: preserve exactly\n");
      expect(readOwnershipManifest(paths.installManifest)?.installId).toBe(manifest.installId);
    };
    // Upgrade exercises quiesce and restoration while preserving registration identity.
    for (const unit of runner.loaded) runner.running.add(unit);
    await execute("upgrade", "dry-run", next);
    assertSaved();
    expect(readOwnershipManifest(paths.installManifest)?.productVersion).toBe("1.0.0");
    const upgrade = ["upgrade", "--apply", "--payload", next, ];
    // A live Web broker holds the payload's Electron files open.
    const brokerPath = productActivityPath(paths.runtimeRoot, "web-broker", "gemini-1");
    const broker = acquireProductActivity({ path: brokerPath, installId: manifest.installId, kind: "web-broker", scope: "gemini-1" });
    await expect(runPackagedLifecycleCommand(upgrade, options)).rejects.toThrow("Upgrade postponed: Web broker gemini-1");
    expect(runner.running.size).toBe(2);
    expect(existsSync(packagedUpgradeJournalPath(paths))).toBe(false);
    releaseProductActivity({ path: brokerPath, expected: broker });
    await expect(runPackagedLifecycleCommand(upgrade, { ...options, async prepareShutdownService(service) {
      if (service === "chat") throw new PackagedServiceShutdownNotStartedError(service);
    } })).rejects.toBeInstanceOf(PackagedServiceShutdownNotStartedError);
    expect(runner.running.size).toBe(2);
    expect(existsSync(packagedUpgradeJournalPath(paths))).toBe(false);
    await expect(runPackagedLifecycleCommand(upgrade, { ...options, async shutdownService(service) {
      if (service === "chat") throw new PackagedServiceShutdownNotStartedError(service);
      await shutdownService(service);
    } })).rejects.toMatchObject({ recoveryState: "source-restored" });
    expect(runner.running.size).toBe(2);
    expect(existsSync(packagedUpgradeJournalPath(paths))).toBe(false);
    expect(readOwnershipManifest(paths.installManifest)?.productVersion).toBe("1.0.0");
    assertSaved();
    await execute("upgrade", "apply", next);
    expect(readOwnershipManifest(paths.installManifest)?.productVersion).toBe("1.0.1");
    expect(runner.running.size).toBe(2);
    assertSaved();
    const uninstall = (mode: "dry-run" | "apply", removeData: boolean) => runProductUninstall({
      ...options, mode, removeData, serviceRegistrationRunner: runner,
      executingBinaryPath: join(next, "tela"),
    });
    await uninstall("dry-run", false);
    expect(existsSync(paths.binaryRoot)).toBe(true);
    expect(readFileSync(codexConfig, "utf8")).toBe(codexOriginal);
    expect(readFileSync(selectedConfig, "utf8")).toBe(selectedOriginal);
    // Exit with the real SQLite writer held, after a physical effect but before
    // manifest settlement. Recovery must observe that absence, not replay a plan.
    const interrupted = Bun.spawn([process.execPath, "--eval", `
      import { withPackagedTransitionOwner, resolveProductPaths } from '@tela/product-lifecycle';
      import { startUninstallCheckpoint } from ${JSON.stringify(new URL("../../../packages/product-uninstall/src/coordination.ts", import.meta.url).href)};
      import { rmSync } from 'node:fs';
      const paths = resolveProductPaths(${JSON.stringify({ platform: "linux", home, environment: {} })});
      await withPackagedTransitionOwner({paths,installId:${JSON.stringify(manifest.installId)}}, async()=>{
        startUninstallCheckpoint(paths,${JSON.stringify(manifest.installId)});
        rmSync(paths.logsRoot,{recursive:true}); process.exit(23);
      });`], { stdout: "ignore", stderr: "pipe" });
    expect(await interrupted.exited).toBe(23);
    expect(await runMaintenanceCommand(["maintenance", "status"], options)).toMatchObject({ pendingTransition: "uninstall" });
    await expect(execute("install", "apply", next)).rejects.toThrow("uninstall is incomplete");
    const reviewed = await runMaintenanceCommand(["maintenance", "review", "uninstall"], options);
    expect(reviewed.resources).toContainEqual({ name: "product-logs", action: "already-absent" });
    const kept = await runMaintenanceCommand(["maintenance", "apply", "uninstall", "--review-token", reviewed.reviewToken!],
      { ...options, executingBinaryPath: join(next, "tela") });
    expect(kept).toMatchObject({ success: true, failedCount: 0 });
    expect(existsSync(packagedUninstallJournalPath(paths))).toBe(false);
    expect(await runMaintenanceCommand(["maintenance", "status"], options)).toMatchObject({ pendingTransition: "none" });
    expect(existsSync(paths.binaryRoot)).toBe(false);
    expect(runner.loaded.size).toBe(0);
    assertSaved();
    expect(readFileSync(codexConfig, "utf8")).toBe(codexOriginal);
    expect(readFileSync(selectedConfig, "utf8")).toBe(selectedOriginal);
    const reinstalled = await execute("install", "apply", next) as { verify: { ready: boolean } };
    expect(reinstalled.verify.ready).toBe(true);
    assertSaved();
    expect(readFileSync(codexConfig, "utf8")).toBe(codexOriginal);
    expect(readFileSync(selectedConfig, "utf8")).toBe(selectedOriginal);
    await uninstall("dry-run", true);
    const reviewFullRemoval = await runMaintenanceCommand(["maintenance", "review", "uninstall", "--remove-data"], options);
    expect(reviewFullRemoval.resources).toContainEqual({ name: legacyProfile, action: "preserve-ownership-unverified" });
    expect(reviewFullRemoval.resources).not.toContainEqual({ name: direct.profile.userDataDir, action: "preserve-ownership-unverified" });
    assertSaved();
    const removed = await uninstall("apply", true);
    expect(removed).toMatchObject({ failedCount: 0, preservedCount: 0, manifestRemoved: true });
    expect(readFileSync(codexConfig, "utf8")).toBe(codexOriginal);
    expect(readFileSync(selectedConfig, "utf8")).toBe(selectedOriginal);
    for (const path of [paths.binaryRoot, paths.configRoot, paths.cacheRoot, paths.logsRoot,
      paths.serviceState("chat"), browser, setupProfile.userDataDir, direct.profile.userDataDir, moved.profile.userDataDir,
      paths.installManifest]) expect(existsSync(path)).toBe(false);
    expect(readFileSync(join(legacyProfile, "legacy-fixture.txt"), "utf8")).toBe("external profile fixture");
    expect(runner.loaded.size).toBe(0);
    for (const path of external) expect(readFileSync(path, "utf8")).toBe("external fixture: preserve exactly\n");
  } finally { removeFixture(root); }
});

test("UI configuration input counts bytes and stops an oversized stream before parsing", async () => {
  async function* chunks() { yield Buffer.from("{"); yield '"version":1}'; }
  expect(await readConfigurationInput(chunks())).toBe('{"version":1}');
  let consumed = 0;
  async function* oversized() {
    consumed++; yield "é".repeat(33_000);
    consumed++; yield "never consumed";
  }
  await expect(readConfigurationInput(oversized())).rejects.toThrow("size limit");
  expect(consumed).toBe(1);
});

test("Tela Chat reuses owned lifecycle and never installs or starts Work components", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tela-chat-only-lifecycle-")));
  try {
    const home = join(root, "home"), input = join(root, "input");
    mkdirSync(home); mkdirSync(input);
    const launcher = join(input, "launcher");
    const make = (version: string, chatOnly: boolean) => {
      writeFileSync(launcher, "fixture " + version, { mode: 0o755 });
      const outputPath = join(root, version + (chatOnly ? "-chat" : "-full"));
      const service = { executableSourcePath: launcher, arguments: ["--tela-daemon", "chat"] };
      if (chatOnly) {
        const built = buildPackagedPayload({ outputPath, productVersion: version, edition: "chat",
          launcherSourcePath: launcher, lifecycle: CURRENT_PACKAGED_LIFECYCLE, services: { chat: service, gateway: { executableSourcePath: launcher, arguments: ["--tela-daemon", "gateway"] } } });
        expect(built.manifest.edition).toBe("chat");
        expect(Object.keys(built.manifest.services)).toEqual(["gateway", "chat"]);
        for (const path of ["electron", "runtime", "ui", "services"]) expect(existsSync(join(outputPath, path))).toBe(false);
      } else {
        mkdirSync(join(input, "electron"), { recursive: true });
        writeFileSync(join(input, "electron", "electron"), "fixture", { mode: 0o755 });
        writeFileSync(join(input, "runtime.cjs"), "fixture");
        buildPackagedPayload({ outputPath, productVersion: version, launcherSourcePath: launcher,
          lifecycle: CURRENT_PACKAGED_LIFECYCLE,
          services: { chat: service, gateway: { executableSourcePath: launcher } },
          profileRuntime: { electronBundleSourcePath: join(input, "electron"),
            electronExecutableRelativePath: "electron", setupEntrypointSourcePath: join(input, "runtime.cjs") } });
      }
      return outputPath;
    };
    const first = make("1.0.0", true), next = make("1.0.1", true), full = make("1.0.0", false);
    const runner = new LifecycleServices(home);
    const unit = "tela-chat.service", gatewayUnit = "tela-gateway.service";
    const stopped: string[] = [];
    const options = { platform: "linux" as const, home, environment: {}, runner,
      shutdownService: async (service: "chat" | "gateway") => {
        stopped.push(service); runner.running.delete(service === "chat" ? unit : gatewayUnit);
      } };
    const paths = resolveProductPaths(options);
    const execute = (command: string, mode: "dry-run" | "apply", source: string) =>
      runPackagedLifecycleCommand([command, "--" + mode], { ...options, defaultPayloadRoot: source });
    const controls = { payloadRoot: paths.binaryRoot, pathOptions: options, runner, shutdownService: options.shutdownService };
    const userFile = join(home, "keep.txt"); writeFileSync(userFile, "external");
    const install = await execute("install", "apply", first);
    expect(install).toMatchObject({ verify: { ready: true } });
    const installId = readOwnershipManifest(paths.installManifest)!.installId;
    expect([...runner.loaded].sort()).toEqual([unit, gatewayUnit].sort());
    expect(await runPackagedBootstrapCommand(["bootstrap-status"], controls)).toEqual({ configuration: "missing", edition: "chat" });
    expect(await runPackagedRemoteMcpCommand(["remote-mcp", "status"], controls)).toMatchObject({ policy: "disabled", endpointConfigured: false, observedAdmission: "unknown", desiredAdmission: "blocked" });
    await expect(runPackagedRemoteMcpCommand(["remote-mcp", "enable", "--allow-unauthenticated-development"], controls)).rejects.toThrow("Configure");
    await expect(runSharedPackagedCommand(["web", "connect", "--provider", "chatgpt"], "chat")).rejects.toThrow("not included");
    expect(existsSync(join(paths.configRoot, "product-v1.json"))).toBe(false);
    expect(await runPackagedServicesCommand(["services", "start"], controls)).toMatchObject({ success: true, services: [{ service: "chat", state: "running" }] });
    expect(runner.running.has(gatewayUnit)).toBe(false);
    const configurationInput = JSON.stringify({ version: 1, exposure: {
      kind: "existing-https", publicUrl: "https://example.invalid/mcp", localPort: 18743, authentication: "none", allowUnauthenticatedPublicEndpoint: true,
    } });
    await expect(runPackagedBootstrapCommand(["configure", "--stdin", "--enable-app-owned-desktop"], { ...controls, configurationInput })).rejects.toThrow("usage");
    expect(existsSync(join(paths.configRoot, "product-v1.json"))).toBe(false);
    expect(await runPackagedBootstrapCommand(["configure", "--stdin", "--if-missing"], { ...controls, configurationInput })).toMatchObject({ configured: true });
    expect(await runPackagedBootstrapCommand(["bootstrap-status"], controls)).toMatchObject({ configuration: "configured", edition: "chat" });
    expect(await runPackagedRemoteMcpCommand(["remote-mcp", "status"], controls)).toMatchObject({ policy: "disabled", desiredAdmission: "blocked", applied: false });
    const savedConfig = readFileSync(join(paths.configRoot, "product-v1.json"), "utf8");
    await expect(runPackagedBootstrapCommand(["configure", "--stdin"], { ...controls, configurationInput: configurationInput.replace("18743", "18744") })).rejects.toThrow("route migration");
    expect(readFileSync(join(paths.configRoot, "product-v1.json"), "utf8")).toBe(savedConfig);
    expect(existsSync(join(paths.stateRoot, "services", "codex"))).toBe(false);
    expect(await runPackagedServicesCommand(["services", "start", "gateway"], controls)).toMatchObject({ success: true, services: [{ service: "gateway", state: "running" }] });
    expect(await runPackagedServicesCommand(["services", "stop", "gateway"], controls)).toMatchObject({ success: true, services: [{ service: "gateway", state: "stopped" }] });
    expect(runner.running.has(unit)).toBe(true);
    expect(await runPackagedChatCommand(["chat", "allow-root", "--path", home], controls)).toMatchObject({ roots: [home] });
    // A different edition is not a normal repair or update; no service action.
    const before = runner.calls.length;
    for (const command of ["install", "repair", "upgrade"]) await expect(execute(command, "dry-run", full)).rejects.toThrow("edition");
    expect(runner.calls).toHaveLength(before);
    // A partial/corrupt manifest must not be inferred from a subset of service registrations.
    const installedManifest = join(paths.binaryRoot, "tela-package-v1.json");
    const manifestBytes = readFileSync(installedManifest);
    try {
      writeFileSync(installedManifest, "{invalid fixture");
      await expect(execute("repair", "dry-run", first)).rejects.toThrow("edition could not be proved");
      expect(runner.calls).toHaveLength(before);
    } finally { writeFileSync(installedManifest, manifestBytes); }

    // Corrupt only the regenerable, test-owned launcher. Repair and upgrade
    // quiesce and resume exactly Chat while preserving the allowed roots.
    const installedLauncher = join(paths.binaryRoot, "tela");
    writeFileSync(installedLauncher, "damaged fixture");
    await execute("repair", "apply", first);
    expect(readFileSync(installedLauncher, "utf8")).toBe("fixture 1.0.0");
    expect(runner.running.has(unit)).toBe(true);
    await execute("upgrade", "apply", next);
    expect(readOwnershipManifest(paths.installManifest)).toMatchObject({ productVersion: "1.0.1", installId });
    expect(readFileSync(installedLauncher, "utf8")).toBe("fixture 1.0.1");
    expect(stopped.filter(service => service === "chat")).toEqual(["chat", "chat"]);
    expect(await runPackagedChatCommand(["chat", "roots"], controls)).toMatchObject({ roots: [home] });
    expect(await runPackagedServicesCommand(["services", "stop"], controls)).toMatchObject({ success: true, services: [{ service: "gateway", state: "stopped" }, { service: "chat", state: "stopped" }] });
    const foreignConfig = join(home, ".codex", "config.toml");
    mkdirSync(join(home, ".codex"));
    writeFileSync(foreignConfig, "unrelated Desktop settings\n");
    const chatPaths = { ...paths, serviceRuntime(service: "gateway" | "chat") {
      return paths.serviceRuntime(service);
    } };
    const uninstall = (removeData: boolean) => runProductUninstall({ ...options, paths: chatPaths, mode: "apply", removeData,
      serviceRegistrationRunner: runner, executingBinaryPath: join(next, "tela") });
    expect(await uninstall(false)).toMatchObject({ failedCount: 0 });
    expect(existsSync(paths.binaryRoot)).toBe(false);
    expect(runner.loaded.size).toBe(0);
    expect(readChatApprovedRootsConfig(join(paths.configRoot, "chat", "approved-roots-v1.json")).roots).toEqual([home]);
    await execute("install", "apply", next);
    expect([...runner.loaded].sort()).toEqual([unit, gatewayUnit].sort());
    expect(await uninstall(true)).toMatchObject({ failedCount: 0 });
    expect(existsSync(paths.installManifest)).toBe(false);
    expect(readFileSync(userFile, "utf8")).toBe("external");
    expect(readFileSync(foreignConfig, "utf8")).toBe("unrelated Desktop settings\n");
    expect(runner.calls.every(call => !call.some(arg => /tela-codex/.test(arg)))).toBe(true);

    // Existing full installations must also refuse implicit shrinking.
    await execute("install", "apply", full);
    const fullCalls = runner.calls.length;
    for (const command of ["install", "repair", "upgrade"]) await expect(execute(command, "dry-run", first)).rejects.toThrow("edition");
    expect(runner.calls).toHaveLength(fullCalls);
  } finally { removeFixture(root); }
});

test("Chat-first start without configure reserves service directories so uninstall --remove-data leaves no leftovers", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tela-chat-first-remove-data-")));
  try {
    const home = join(root, "home"), input = join(root, "input");
    mkdirSync(home); mkdirSync(input);
    const launcher = join(input, "launcher");
    writeFileSync(launcher, "fixture 1.0.0", { mode: 0o755 });
    const payload = join(root, "chat-1.0.0");
    buildPackagedPayload({
      outputPath: payload, productVersion: "1.0.0", edition: "chat",
      launcherSourcePath: launcher, lifecycle: CURRENT_PACKAGED_LIFECYCLE,
      services: {
        chat: { executableSourcePath: launcher, arguments: ["--tela-daemon", "chat"] },
        gateway: { executableSourcePath: launcher, arguments: ["--tela-daemon", "gateway"] },
      },
    });
    const runner = new LifecycleServices(home);
    const options = {
      platform: "linux" as const, home, environment: {}, runner,
      shutdownService: async (service: "chat" | "gateway") => {
        runner.running.delete(service === "chat" ? "tela-chat.service" : "tela-gateway.service");
      },
    };
    const paths = resolveProductPaths(options);
    const controls = { payloadRoot: paths.binaryRoot, pathOptions: options, runner, shutdownService: options.shutdownService };
    expect(await runPackagedLifecycleCommand(["install", "--apply"], { ...options, defaultPayloadRoot: payload }))
      .toMatchObject({ verify: { ready: true } });
    await preparePackagedServiceLaunch({ service: "chat", payloadRoot: paths.binaryRoot, pathOptions: options });
    expect(await runPackagedChatCommand(["chat", "allow-root", "--path", home], controls)).toMatchObject({ roots: [home] });
    writeFileSync(join(paths.logsRoot, "chat.diagnostics.jsonl"), "{\"event\":\"probe\"}\n");
    writeFileSync(join(paths.serviceState("chat"), "process-operations-v1.json.completed.sqlite"), "sqlite");
    mkdirSync(join(paths.serviceState("chat"), "managed-worktrees"), { recursive: true });
    mkdirSync(join(paths.serviceState("chat"), "reviews"), { recursive: true });
    expect(await runPackagedServicesCommand(["services", "stop", "chat"], controls))
      .toMatchObject({ success: true, services: [{ service: "chat", state: "stopped" }] });
    const removed = await runProductUninstall({
      ...options, mode: "apply", removeData: true, serviceRegistrationRunner: runner,
      executingBinaryPath: join(payload, "tela"),
    });
    expect(removed).toMatchObject({ applied: true, failedCount: 0, preservedCount: 0, manifestRemoved: true });
    for (const leftover of [paths.binaryRoot, paths.configRoot, paths.logsRoot, paths.stateRoot, paths.runtimeRoot, paths.installManifest]) {
      expect(existsSync(leftover)).toBe(false);
    }
  } finally { removeFixture(root); }
});

test("Web connect before any configuration claims the config root so Remote can be configured later", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tela-web-first-config-")));
  try {
    const home = join(root, "home"), input = join(root, "input");
    mkdirSync(home); mkdirSync(join(input, "electron"), { recursive: true });
    writeFileSync(join(input, "electron", "electron"), "fixture", { mode: 0o755 });
    writeFileSync(join(input, "runtime.cjs"), "module.exports = {};\n");
    writeFileSync(join(input, "launcher"), "launcher 1.0.0", { mode: 0o755 });
    const payload = join(root, "1.0.0");
    buildPackagedPayload({ outputPath: payload, productVersion: "1.0.0", lifecycle: CURRENT_PACKAGED_LIFECYCLE,
      launcherSourcePath: join(input, "launcher"),
      services: { gateway: { executableSourcePath: join(input, "launcher") }, chat: { executableSourcePath: join(input, "launcher") } },
      profileRuntime: { electronBundleSourcePath: join(input, "electron"),
        electronExecutableRelativePath: "electron", setupEntrypointSourcePath: join(input, "runtime.cjs") },
    });
    const runner = new LifecycleServices(home);
    const options = { platform: "linux" as const, home, environment: {}, runner,
      shutdownService: async (service: "gateway" | "chat") => { runner.running.delete(`tela-${service}.service`); } };
    const paths = resolveProductPaths(options);
    expect(await runPackagedLifecycleCommand(["install", "--apply"], { ...options, defaultPayloadRoot: payload }))
      .toMatchObject({ verify: { ready: true } });
    const bootstrap = { payloadRoot: paths.binaryRoot, pathOptions: options };
    expect(existsSync(paths.configRoot)).toBe(false);
    await runPackagedWebCommand(["connect", "--provider", "chatgpt"], bootstrap.payloadRoot, { ...bootstrap, launchSetup: async () => {
      // Provider setup writes Web settings into the config root.
      writeFileSync(join(paths.configRoot, "web-delegation.json"), "{}\n");
      return 0;
    } });
    expect(existsSync(join(paths.configRoot, OWNERSHIP_MARKER))).toBe(true);
    await runPackagedBootstrapCommand(["configure", "--stdin"], { ...bootstrap, configurationInput: JSON.stringify({ version: 1, exposure: {
      kind: "existing-https", publicUrl: "https://example.test/tela", localPort: 18743,
      authentication: "oauth", allowUnauthenticatedPublicEndpoint: false,
    } }) });
    expect(existsSync(join(paths.configRoot, "product-v1.json"))).toBe(true);
  } finally { removeFixture(root); }
});
