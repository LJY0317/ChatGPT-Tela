import { buildPackage } from "../../package-build/src/main";
import { registerTemporaryFixtureCleanup } from "../../../tests/support/temporary-fixtures";
import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { ChatWorkspaceRegistry } from "../../../packages/chat-service/src/workspaces";
import { ChatProcessManager } from "../../../packages/chat-service/src/processes";
import { chatApprovedRootsFingerprint, createChatToolRuntime, manageChatApprovedRoots, readChatApprovedRootsConfig, startChatService } from "@tela/chat-service";
import { createOwnershipManifest, ensureOwnershipManifest, PackagedPayloadManager, readPackagedProductManifest, resolveProductPaths, writeOwnershipManifest } from "@tela/product-lifecycle";
import { allowsLocalChatCapability, isStandardChatToolCapability, readServiceRuntimeDescriptor, writeServiceRuntimeDescriptor, type LocalChatPermissionMode } from "@tela/service-protocol";
import { ChatServiceClient } from "@tela/service-protocol/client";
import { runProductUninstall } from "../../../packages/product-uninstall/src/index";
import { createDeviceLocalChatMcpServer, registerDeviceLocalChatPlugin } from "../../local-mcp/src/main";
import { probeLocalStdio } from "../../local-mcp/src/client-probe";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { DynamicChatBackend, startPublicGateway, probePublicMcp } from "@tela/gateway";

import { resolvePackagedServiceLaunch } from "./runtime";

const removeFixture = registerTemporaryFixtureCleanup();

test("explicit packaged registration isolates device paths and uninstall restores only that device", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-local-registration-devices-"));
  try {
    const createDevice = (label: string) => {
      const home = join(root, label);
      const paths = resolveProductPaths({ platform: "linux", home, environment: {} });
      const launcherExecutablePath = join(paths.binaryRoot, `tela-${label}`);
      const marketplacePath = join(home, ".agents", "plugins", "marketplace.json");
      const foreign = { name: `user-${label}`, source: { source: "local", path: "./user-plugin" } };
      mkdirSync(paths.binaryRoot, { recursive: true });
      writeFileSync(launcherExecutablePath, `launcher:${label}`);
      mkdirSync(dirname(marketplacePath), { recursive: true });
      writeFileSync(marketplacePath, JSON.stringify({ name: `personal-${label}`, extra: { owner: label }, plugins: [foreign] }));
      writeOwnershipManifest(paths.installManifest, createOwnershipManifest("test", new Date(), `registration-${label}`));
      return { label, home, paths, launcherExecutablePath, marketplacePath, foreign };
    };
    const a = createDevice("a"), b = createDevice("b");
    const register = (device: ReturnType<typeof createDevice>) => registerDeviceLocalChatPlugin({
      paths: device.paths, launcherExecutablePath: device.launcherExecutablePath, marketplacePath: device.marketplacePath,
    });
    expect(await register(a)).toBe("registered");
    expect(await register(b)).toBe("registered");

    const pluginPath = (device: ReturnType<typeof createDevice>) =>
      join(device.paths.stateRoot, "install", "local-chat-plugin", "plugins", "tela-local-chat");
    for (const device of [a, b]) {
      const marketplace = JSON.parse(readFileSync(device.marketplacePath, "utf8")) as {
        name: string; extra: { owner: string }; plugins: { name: string; source: { path: string } }[];
      };
      expect(marketplace.extra).toEqual({ owner: device.label });
      expect(marketplace.plugins[0]).toEqual(device.foreign);
      expect(marketplace.plugins[1]!.name).toBe("tela-local-chat");
      expect(join(device.home, marketplace.plugins[1]!.source.path)).toBe(pluginPath(device));
      const config = JSON.parse(readFileSync(join(pluginPath(device), ".mcp.json"), "utf8"));
      expect(config.mcpServers["tela-local-chat"]).toEqual({ type: "stdio", command: basename(device.launcherExecutablePath),
        env: { PATH: dirname(device.launcherExecutablePath) }, args: ["local-mcp"] });
    }

    const bMarketplace = readFileSync(b.marketplacePath, "utf8");
    const missingHome = join(root, "not-installed");
    const missingPaths = resolveProductPaths({ platform: "linux", home: missingHome, environment: {} });
    const missingMarketplace = join(missingHome, ".agents", "plugins", "marketplace.json");
    await expect(registerDeviceLocalChatPlugin({ paths: missingPaths,
      launcherExecutablePath: join(missingPaths.binaryRoot, "tela"), marketplacePath: missingMarketplace }))
      .rejects.toThrow("local marketplace requires an installed Tela product");
    expect(existsSync(missingMarketplace)).toBe(false);

    const removed = await runProductUninstall({ mode: "apply", removeData: true, platform: "linux", home: a.home,
      environment: {}, paths: a.paths,
      serviceRegistrationRunner: { async run() { return { exitCode: 0, stdout: "", stderr: "" }; } } });
    expect(removed.failedCount).toBe(0);
    expect(existsSync(pluginPath(a))).toBe(false);
    expect(JSON.parse(readFileSync(a.marketplacePath, "utf8"))).toEqual({
      name: "personal-a", extra: { owner: "a" }, plugins: [a.foreign],
    });
    expect(readFileSync(b.marketplacePath, "utf8")).toBe(bMarketplace);
    expect(existsSync(pluginPath(b))).toBe(true);
    expect(() => createDeviceLocalChatMcpServer(a.paths)).toThrow("Tela is not installed on this computer");
  } finally { removeFixture(root); }
});

test("one compiled runtime dispatches isolated daemons, CLI and a real owned command", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-shared-runtime-"));
  const executable = join(root, process.platform === "win32" ? "tela.exe" : "tela");
  let manager: ChatProcessManager | undefined;
  let service: Awaited<ReturnType<typeof startChatService>> | undefined;
  let client: Client | undefined;
  let workspaceClient: Client | undefined;
  try {
    const build = Bun.spawn([process.execPath, "build", fileURLToPath(new URL("./entrypoint.ts", import.meta.url)),
      "--compile", `--outfile=${executable}`], { stdout: "pipe", stderr: "pipe" });
    const [built, , buildError] = await Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()]);
    expect(buildError).not.toContain("error:");
    expect(built).toBe(0);
    // Match package finalization: Bun appends the bundle after its runtime's signed bytes.
    if (process.platform === "darwin") execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", executable]);
    const run = async (args: string[], environment: Record<string, string> = {}, input?: string) => {
      const child = Bun.spawn([executable, ...args], { env: { PATH: process.env.PATH, ...environment }, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code, out, err };
    };
    const help = await run(["--help"]);
    expect(help.code).toBe(0); expect(help.out).toContain("Tela packaged runtime"); expect(help.err).toBe("");
    expect(help.out).toContain("tela web ask");
    const webHelp = await run(["web", "--help"]);
    expect(webHelp.code).toBe(0);
    expect(webHelp.out).toContain("a fresh install has none enabled");
    expect(webHelp.out).toContain("Gemini uses task mode");
    if (process.platform !== "win32") {
      // Exercise the compiled launcher with a stand-in Electron executable.
      // The real entrypoints are bundled and relocated by the package builder.
      const electron = "electron/Electron.app/Contents/MacOS/Electron";
      const web = "runtime/web-runtime-main.cjs", setup = "runtime/gemini-profile-setup.cjs";
      const manifest = join(root, "tela-package-v1.json");
      mkdirSync(dirname(join(root, electron)), { recursive: true });
      mkdirSync(join(root, "runtime"));
      writeFileSync(join(root, electron), '#!/bin/sh\nprintf "%s\\n" "$@"\n/bin/cat\nexit 7\n', { mode: 0o755 });
      writeFileSync(join(root, web), "// fixture");
      writeFileSync(join(root, setup), "// fixture");
      writeFileSync(manifest, JSON.stringify({ version: 1, product: "tela", productVersion: "0.0.0-test",
        launcher: { executable: basename(executable) },
        services: Object.fromEntries(["gateway", "chat"].map(service => [service, { executable: basename(executable), arguments: [] }])),
        profileRuntime: { executable: electron, webEntrypoint: web, geminiSetupEntrypoint: setup },
      }));
      const webHome = join(root, "web home");
      mkdirSync(webHome);
      const env = { HOME: webHome, USERPROFILE: webHome, XDG_STATE_HOME: join(webHome, "state"), XDG_CONFIG_HOME: join(webHome, "config") };
      try {
        const freshConfig = await run(["web", "config"], env);
        expect(freshConfig.code).toBe(0);
        expect(JSON.parse(freshConfig.out)).toMatchObject({ approvalAutomation: "full_access", enabledProviders: [] });
        const disabledAsk = await run(["web", "ask", "--provider", "gemini", "--connector", "Tela Remote"], env, "  exact prompt\nsecond line\n");
        expect(disabledAsk.code).toBe(1);
        expect(disabledAsk.err).toBe("");
        expect(JSON.parse(disabledAsk.out)).toMatchObject({ error: "invalid_request", message: expect.stringContaining("gemini is disabled"), submissionState: "not_submitted" });
        expect(disabledAsk.out).not.toContain("exact prompt");
        const flags = ["--provider", "gemini", "--slot", "2"];
        const setupResult = await run(["web", "connect", ...flags], env);
        expect(setupResult.code).toBe(1);
        expect(setupResult.err).toContain("installed ownership manifest");
        const webConfigRoot = resolveProductPaths({ home: webHome, environment: env }).configRoot;
        mkdirSync(webConfigRoot, { recursive: true });
        writeFileSync(join(webConfigRoot, "web-delegation.json"), JSON.stringify({ providers: { gemini: { enabled: true } } }));
        const models = ["models", "--provider", "gemini", "--slot", "2"];
        const modelResult = await run(["web", ...models], env);
        expect(modelResult.code).toBe(1);
        expect(modelResult.err).toContain("installed ownership manifest");
        const ask = ["ask", "--provider", "gemini", "--connector", "Tela Remote"];
        const prompt = "  exact prompt\nsecond line\n";
        const askResult = await run(["web", ...ask], env, prompt);
        expect(askResult.code).toBe(1);
        expect(askResult.err).toBe("");
        expect(JSON.parse(askResult.out)).toMatchObject({ error: "broker_unavailable",
          message: expect.stringContaining("installed ownership manifest"), submissionState: "not_submitted", nextAction: "retry_request" });
        expect(askResult.out).not.toContain("exact prompt");
        const transcripts = await run(["web", "transcripts"], env);
        expect(transcripts.code).toBe(0);
        expect(JSON.parse(transcripts.out)).toEqual({ transcripts: [] });
      } finally { rmSync(manifest); }
    }
    for (const service of ["gateway", "chat"]) {
      const refused = await run(["--tela-daemon", service, "--help"]);
      expect(refused.code).toBe(1); expect(refused.out).toBe("");
      expect(refused.err).toContain(`Tela ${service[0]!.toUpperCase() + service.slice(1)} daemon accepts no command-line arguments`);
      const selected = await run(["--tela-daemon", service]);
      expect(selected.code).toBe(1); expect(selected.out).toBe("");
      expect(selected.err).toContain(`Tela ${service[0]!.toUpperCase() + service.slice(1)} daemon requires`);
    }
    const registryPath = join(root, "workspaces.json"), approvedRootsPath = join(root, "roots.json");
    const registry = new ChatWorkspaceRegistry({ allowedRoots: [root], storePath: registryPath });
    const workspace = registry.open(root);
    writeFileSync(approvedRootsPath, JSON.stringify({ version: 1, roots: [root] }));
    manager = new ChatProcessManager({ workspaces: registry, storePath: join(root, "operations.json"),
      ownerWorker: { executable, workspaceStorePath: registryPath, approvedRootsPath } });
    const initial = await manager.exec({ workspaceId: workspace.id, command: "echo shared-runtime-worker > result.txt", yieldTimeMs: 0 });
    await manager.waitUntilResolved();
    expect(manager.status(workspace.id, initial.operationId)).toMatchObject({ state: "exited", exitCode: 0 });
    expect(readFileSync(join(root, "result.txt"), "utf8").trim()).toBe("shared-runtime-worker");

    if (process.platform !== "win32") {
      // An independent owner has published its live endpoint, but the
      // reservation remains starting until signed completion is reconciled.
      const gated = await manager.exec({ workspaceId: workspace.id,
        command: 'i=0; while [ ! -f release-owner ]; do i=$((i+1)); [ "$i" -lt 200 ] || exit 2; sleep 0.05; done; echo gated-owner',
        yieldTimeMs: 0 });
      const completion = manager.awaitProcess({ workspaceId: workspace.id, sessionId: gated.sessionId });
      try {
        expect(manager.status(workspace.id, gated.operationId).state).toBe("starting");
        expect(await Promise.race([completion.then(() => "settled"), Bun.sleep(75).then(() => "pending")])).toBe("pending");
      } finally {
        writeFileSync(join(root, "release-owner"), "");
        await manager.waitUntilResolved();
      }
      expect(await completion).toMatchObject({ operationId: gated.operationId, state: "exited", exitCode: 0 });
    }


    const destination = join(root, "local marketplace");
    const exported = await run(["local-mcp", "package", destination]);
    expect(exported).toMatchObject({ code: 0, err: "" });
    const { plugin, marketplace } = JSON.parse(exported.out);
    const entry = JSON.parse(readFileSync(marketplace, "utf8")).plugins[0];
    expect(join(destination, entry.source.path)).toBe(plugin);
    expect(readdirSync(plugin).sort()).toEqual([".codex-plugin", ".mcp.json"]);
    writeFileSync(join(destination, "README.md"), "user content");
    expect((await run(["local-mcp", "package", destination])).code).toBe(1);
    expect(readFileSync(join(destination, "README.md"), "utf8")).toBe("user content");
    expect((await run(["local-mcp", "package"])).code).toBe(1);

    // Host caches the plugin elsewhere; only the installed Tela executable is needed on PATH.
    const cached = join(root, "plugin cache", "local");
    cpSync(plugin, cached, { recursive: true });
    rmSync(destination, { recursive: true });
    const config = JSON.parse(readFileSync(join(cached, ".mcp.json"), "utf8")).mcpServers["tela-local-chat"];
    const home = join(root, "isolated home");
    const paths = resolveProductPaths({ home, environment: {} });
    const project = join(root, "approved-project"), outside = join(root, "unapproved-project");
    mkdirSync(project); mkdirSync(outside);
    renameSync(join(root, "result.txt"), join(project, "result.txt"));
    writeFileSync(join(outside, "result.txt"), "outside sentinel");
    const policyPath = join(paths.configRoot, "chat", "approved-roots-v1.json");
    const empty = chatApprovedRootsFingerprint(readChatApprovedRootsConfig(policyPath));
    expect(existsSync(policyPath)).toBe(false);
    const tools = createChatToolRuntime({ allowedRoots: [], stateRoot: paths.serviceState("chat") });

    service = await startChatService({ bearerToken: "x".repeat(48), tools, workspacePolicyFingerprint: empty,
      reloadWorkspacePolicy() {
        const saved = readChatApprovedRootsConfig(policyPath);
        tools.workspaces.applyApprovedRoots(saved.roots);
        return chatApprovedRootsFingerprint(saved);
      },
    });
    const owned = createOwnershipManifest("test", new Date(), "compiled-local-plugin");
    writeOwnershipManifest(paths.installManifest, owned);
    const marketplacePath = join(home, ".agents", "plugins", "marketplace.json");
    expect(await registerDeviceLocalChatPlugin({ paths, launcherExecutablePath: executable, marketplacePath })).toBe("registered");
    const personal = JSON.parse(readFileSync(join(home, ".agents", "plugins", "marketplace.json"), "utf8"));
    expect(personal.plugins[0].source.path.startsWith("./")).toBe(true);
    const ownedPlugin = join(home, personal.plugins[0].source.path);
    expect(readdirSync(ownedPlugin).sort()).toEqual([".codex-plugin", ".mcp.json"]);
    expect(await registerDeviceLocalChatPlugin({ paths, launcherExecutablePath: executable, marketplacePath })).toBe("already-registered");
    const descriptor = {
      version: 1 as const, service: "chat" as const, instanceId: service.instanceId, installId: owned.installId,
      pid: process.pid, endpoint: service.endpoint.href, bearerToken: service.bearerToken, startedAt: new Date().toISOString(),
    };
    writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), descriptor);
    const policy = new ChatServiceClient(descriptor);
    // Keep the installed path while replacing actual executable bytes. The
    // cached host plugin must use the replacement without re-registration.
    const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    const versionA = digest(executable);
    const replacement = join(root, process.platform === "win32" ? "tela-next.exe" : "tela-next");
    const upgrade = Bun.spawn([process.execPath, "build", fileURLToPath(new URL("./entrypoint.ts", import.meta.url)),
      "--compile", "--minify", `--outfile=${replacement}`], { stdout: "pipe", stderr: "pipe" });
    const [upgraded, , upgradeError] = await Promise.all([upgrade.exited,
      new Response(upgrade.stdout).text(), new Response(upgrade.stderr).text()]);
    expect(upgraded).toBe(0);
    expect(upgradeError).not.toContain("error:");
    if (process.platform === "darwin") execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", replacement]);
    const versionB = digest(replacement);
    expect(versionB).not.toBe(versionA);
    renameSync(replacement, executable);
    expect(digest(executable)).toBe(versionB);
    expect((await run(["--help"])).code).toBe(0);
    client = new Client({ name: "compiled-local-plugin", version: "0.0.1" }, { capabilities: {} });
    const localEnv = { ...config.env, HOME: home, USERPROFILE: home,
        APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
        XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config"),
        XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache"),
        XDG_RUNTIME_DIR: "" };
    await client.connect(new StdioClientTransport({ command: config.command, args: config.args,
      cwd: cached, env: localEnv }));
    workspaceClient = new Client({ name: "generic-local-mcp", version: "1" }, { capabilities: {} });
    await workspaceClient.connect(new StdioClientTransport({ command: executable,
      args: ["local-mcp", "--permission", "files"], cwd: cached, env: localEnv }));
    const workspaceTools = (await workspaceClient.listTools()).tools;
    expect(workspaceClient.getServerVersion()).toMatchObject({ name: "tela-local", title: "Tela Local", version: "1.0.0" });
    expect(workspaceTools).toEqual([]);
    const fileCall = (name: string, arguments_: Record<string, unknown>) =>
      workspaceClient!.callTool({ name: name, arguments: arguments_ });
    const call = (capability: string, arguments_: Record<string, unknown>) =>
      client!.callTool({ name: capability, arguments: arguments_ });
    const inventory = async () => {
      return (await client!.listTools()).tools.map(tool => ({ capability: tool.name }));
    };
    const denied = async (capability: string, arguments_: Record<string, unknown>, message: string) => {
      const result = await call(capability, arguments_);
      expect(result.isError).toBe(true);
      expect((result.content as { text: string }[])[0]!.text).toContain(message);
    };
    expect(client.getInstructions()).toMatch(/\bopen\b[^.]*\bapproved workspace\b/i);
    expect(client.getInstructions()).toContain("Open an approved workspace");
    expect((await client.listTools()).tools).toEqual([]);
    const guide = readFileSync(join(paths.stateRoot, "install", "local-chat-plugin", "README.md"), "utf8");
    expect(guide).toContain("Approve local folders in Tela Settings and apply Chat settings if prompted.");
    expect(guide).toContain("this preparation is not host installation.");
    expect(guide).toContain("In a supported local Desktop thread");
    expect(await inventory()).toEqual([]);
    expect((await fileCall("open_workspace", { path: project })).isError).toBe(true);
    await denied("open_workspace", { path: project }, "unavailable");
    const saved = manageChatApprovedRoots(policyPath, "allow-root", project);
    expect(await policy.workspacePolicyFingerprint()).toBe(empty);
    expect(await inventory()).toEqual([]);
    await denied("open_workspace", { path: project }, "unavailable");
    expect(await policy.workspacePolicyFingerprint(undefined, "POST")).toBe(chatApprovedRootsFingerprint(saved));
    expect((await inventory()).map(t => t.capability)).toEqual(expect.arrayContaining(["open_workspace", "read", "exec_command"]));
    expect((await workspaceClient.listTools()).tools).toHaveLength(8);
    const expandedTools = (await client.listTools()).tools;
    expect(expandedTools.map(tool => tool.name).sort()).toEqual(
      (await inventory()).map(item => item.capability).sort(),
    );
    expect(expandedTools).toHaveLength(11);
    expect(expandedTools.find(tool => tool.name === "apply_patch")?.annotations?.destructiveHint).toBe(true);
    expect(expandedTools.find(tool => tool.name === "read")?.annotations?.readOnlyHint).toBe(true);
    expect(expandedTools.find(tool => tool.name === "exec_command")?.annotations?.destructiveHint).toBe(true);
    expect(expandedTools.some(tool => tool.name.includes("codex_tool") || tool.name.includes("goal_control"))).toBe(false);
    await denied("open_workspace", { path: outside }, "outside locally approved roots");
    await denied("open_workspace", { path: root }, "outside locally approved roots");
    const opened = await call("open_workspace", { path: project });
    expect(opened.isError).not.toBe(true);
    const localWorkspace = JSON.parse((opened.content as { text: string }[])[0]!.text);
    const read = await call("read", { workspace_id: localWorkspace.workspace_id, path: "result.txt" });
    expect(read.isError).not.toBe(true);
    expect(JSON.stringify(read.content)).toContain("shared-runtime-worker");
    const fileOpened = await fileCall("open_workspace", { path: project });
    expect(fileOpened.isError).not.toBe(true);
    const fileWorkspace = JSON.parse((fileOpened.content as { text: string }[])[0]!.text);
    expect(fileWorkspace.workspace_id).toBe(localWorkspace.workspace_id);
    const fileScope = { workspace_id: fileWorkspace.workspace_id };
    expect(JSON.stringify((await fileCall("read", { ...fileScope, path: "result.txt" })).content)).toContain("shared-runtime-worker");
    expect(JSON.stringify((await fileCall("list_directory", { ...fileScope })).content)).toContain("result.txt");
    expect(JSON.stringify((await fileCall("search_text", { ...fileScope, query: "shared-runtime-worker" })).content)).toContain("result.txt");
    expect((await fileCall("search_files", { ...fileScope, query: "result.txt" })).isError).toBe(true);
    expect((await fileCall("apply_patch", { ...fileScope, patch: "*** Begin Patch\n*** Add File: generic.txt\n+first\n*** End Patch" })).isError).not.toBe(true);
    expect((await fileCall("apply_patch", { ...fileScope, patch: "*** Begin Patch\n*** Update File: generic.txt\n@@\n-first\n+second\n*** End Patch" })).isError).not.toBe(true);
    expect(readFileSync(join(project, "generic.txt"), "utf8").trim()).toBe("second");
    expect((await fileCall("read", { ...fileScope, path: "../unapproved-project/result.txt" })).isError).toBe(true);
    expect((await fileCall("apply_patch", { ...fileScope, patch: "*** Begin Patch\n*** Add File: ../unapproved-project/escaped.txt\n+forbidden\n*** End Patch" })).isError).toBe(true);
    expect(existsSync(join(outside, "escaped.txt"))).toBe(false);
    expect((await fileCall("exec_command", { ...fileScope, cmd: "echo forbidden > generic-command.txt" })).isError).toBe(true);
    expect((await workspaceClient.callTool({ name: "chatgpt_tela_chat_capability_call", arguments: { capability: "exec_command", arguments: { ...fileScope, cmd: "echo forbidden > generic-command.txt" } } })).isError).toBe(true);
    expect(existsSync(join(project, "generic-command.txt"))).toBe(false);
    const command = await client.callTool({ name: "exec_command", arguments: { ...fileScope, cmd: "echo generic-runtime > generic-command.txt" } });
    expect(command.isError).not.toBe(true);
    expect(readFileSync(join(project, "generic-command.txt"), "utf8").trim()).toBe("generic-runtime");
    expect((await fileCall("read", { ...fileScope, path: "result.txt", extra: true })).isError).toBe(true);
    await denied("read", { workspace_id: localWorkspace.workspace_id, path: "../unapproved-project/result.txt" }, "path escapes the workspace");
    const write = await call("exec_command", { workspace_id: localWorkspace.workspace_id, cmd: "echo upgraded-runtime > upgraded.txt" });
    expect(write.isError).not.toBe(true);
    expect(readFileSync(join(project, "upgraded.txt"), "utf8").trim()).toBe("upgraded-runtime");
    manageChatApprovedRoots(policyPath, "disallow-root", project);
    expect(await policy.workspacePolicyFingerprint()).toBe(chatApprovedRootsFingerprint(saved));
    expect((await call("read", { workspace_id: localWorkspace.workspace_id, path: "result.txt" })).isError).not.toBe(true);
    expect(await policy.workspacePolicyFingerprint(undefined, "POST")).toBe(empty);
    expect(await inventory()).toEqual([]);
    expect((await workspaceClient.listTools()).tools).toEqual(workspaceTools);
    await denied("open_workspace", { path: project }, "unavailable");
    await denied("read", { workspace_id: localWorkspace.workspace_id, path: "result.txt" }, "unavailable");
    expect((await fileCall("read", { ...fileScope, path: "generic.txt" })).isError).toBe(true);
    expect((await fileCall("apply_patch", { ...fileScope, patch: "*** Begin Patch\n*** Delete File: generic.txt\n*** End Patch" })).isError).toBe(true);
    expect(readFileSync(join(project, "generic.txt"), "utf8").trim()).toBe("second");
    // Keep the capability available for an independent approval: the old ID
    // itself must still be denied, not merely hidden by the empty catalog.
    const other = manageChatApprovedRoots(policyPath, "allow-root", outside);
    expect(await policy.workspacePolicyFingerprint(undefined, "POST")).toBe(chatApprovedRootsFingerprint(other));
    await denied("read", { workspace_id: localWorkspace.workspace_id, path: "result.txt" }, "no longer inside locally approved roots");
    await denied("open_workspace", { path: project }, "outside locally approved roots");
    expect(readFileSync(join(project, "result.txt"), "utf8").trim()).toBe("shared-runtime-worker");
    expect(readFileSync(join(outside, "result.txt"), "utf8")).toBe("outside sentinel");
    manageChatApprovedRoots(policyPath, "disallow-root", outside);
    expect(await policy.workspacePolicyFingerprint(undefined, "POST")).toBe(empty);
    expect(await inventory()).toEqual([]);

  } finally {
    await workspaceClient?.close();
    await client?.close();
    await service?.close();
    await manager?.close();
    removeFixture(root);
  }
}, 60_000);

test("compiled Tela Chat payload runs isolated local Chat and optional Gateway without Work", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tela-chat-only-runtime-")));
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  let client: Client | undefined;
  let control: ChatServiceClient | undefined;
  try {
    const home = join(root, "home"), project = join(root, "approved"), outside = join(root, "outside");
    mkdirSync(home); mkdirSync(project); mkdirSync(outside);
    writeFileSync(join(project, "sample.txt"), "local sample");
    writeFileSync(join(outside, "sample.txt"), "outside sentinel");
    // Release CI may explicitly provide an extracted, freshly built archive.
    // Never operate on that source in place; copy it to the isolated test home.
    const provided = process.env.TELA_CHAT_SMOKE_PACKAGE;
    const output = provided ? realpathSync(provided) : (await buildPackage(
      ["--edition", "chat", "--version", "0.0.0-chat-only-smoke"], root)).outputPath;
    const manifest = readPackagedProductManifest(output);
    const version = manifest.productVersion;
    expect(manifest.workspaceFiles).toBeUndefined();
    expect(manifest.edition).toBe("chat");
    expect(Object.keys(manifest.services)).toEqual(["gateway", "chat"]);
    expect(manifest.profileRuntime).toBeUndefined();
    if (process.platform === "darwin") {
      expect(manifest.menuBar?.executable).toBe("ui/Tela.app/Contents/MacOS/tela-menu-bar");
      expect(manifest.menuBar?.maintenanceExecutable).toBeUndefined();
      expect(existsSync(join(output, manifest.menuBar!.executable))).toBe(true);
      expect(existsSync(join(output, "ui/Tela.app/Contents/Frameworks"))).toBe(false);
      expect(existsSync(join(output, "ui/Tela.app/Contents/Library/LaunchAgents"))).toBe(false);
    } else expect(manifest.menuBar).toBeUndefined();
    for (const name of ["electron", "runtime", "services"]) expect(existsSync(join(output, name))).toBe(false);

    // Install the payload into an isolated home without touching an OS service manager.
    const localEnv = { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home,
      SystemRoot: process.env.SystemRoot ?? "", COMSPEC: process.env.COMSPEC ?? "",
      APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
      XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache"),
      XDG_RUNTIME_DIR: "" };
    const paths = resolveProductPaths({ home, environment: localEnv });
    const extracted = join(output, manifest.launcher!.executable);
    const extractedDoctor = Bun.spawnSync([extracted, "local-mcp", "doctor"], { env: localEnv, stdout: "pipe", stderr: "pipe" });
    expect(extractedDoctor.exitCode).toBe(0);
    expect(JSON.parse(extractedDoctor.stdout.toString())).toMatchObject({ installation: "not-installed", next: "install" });
    expect(Bun.spawnSync([extracted, "local-mcp", "config"], { env: localEnv, stdout: "pipe", stderr: "pipe" }).exitCode).not.toBe(0);
    const refusedAutoStart = Bun.spawnSync([extracted, "local-mcp", "--auto-start"], { env: localEnv, stdout: "pipe", stderr: "pipe" });
    expect(refusedAutoStart.exitCode).toBe(1);
    expect(refusedAutoStart.stdout.toString()).toBe("");
    expect(JSON.parse(refusedAutoStart.stderr.toString())).toMatchObject({ code: "ownership_unverified" });
    const uninstalledProbe = Bun.spawnSync([extracted, "local-mcp", "probe"], { env: localEnv, stdout: "pipe", stderr: "pipe" });
    expect(uninstalledProbe.exitCode).toBe(0);
    expect(JSON.parse(uninstalledProbe.stdout.toString())).toMatchObject({ connection: "not-tested", readiness: { installation: "not-installed" } });
    const ownership = await ensureOwnershipManifest({ path: paths.installManifest, productVersion: version });
    const payload = new PackagedPayloadManager({ manifestPath: paths.installManifest, installId: ownership.installId,
      spec: { sourcePath: output, productVersion: version, resource: {
        kind: "directory", id: "product-binaries", owner: "product", path: paths.binaryRoot, dataClass: "binary",
      } } });
    expect((await payload.install(ownership)).created).toBe(true);
    const installed = join(paths.binaryRoot, manifest.launcher!.executable);
    const run = (args: string[]) => Bun.spawnSync([installed, ...args], { env: localEnv, stdout: "pipe", stderr: "pipe" });
    expect(run(["--help"]).stdout.toString()).toContain("Tela Chat");
    const mcpHelp = run(["--help"]).stdout.toString().split("\n").filter(line => line.includes("local-mcp"));
    expect(mcpHelp.length).toBeGreaterThan(0);
    expect(mcpHelp.join("\n")).not.toMatch(/\b(?:workspace|direct)\b/);
    for (const command of [["--tela-daemon", "codex"], ["service", "codex"], ["work"], ["setup"], ["desktop-provider", "register", "--dry-run"]]) {
      const refused = run(command);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr.toString()).toContain("not included");
    }
    const doctor = () => {
      const result = run(["local-mcp", "doctor"]);
      expect(result.exitCode).toBe(0);
      const raw = result.stdout.toString();
      expect(raw).not.toContain(home);
      expect(raw).not.toContain(project);
      return JSON.parse(raw);
    };
    const probe = (mode?: LocalChatPermissionMode) => {
      const result = run(["local-mcp", "probe", ...(mode ? ["--permission", mode] : [])]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const raw = result.stdout.toString();
      expect(raw).not.toContain(home);
      expect(raw).not.toContain(project);
      return JSON.parse(raw);
    };
    const config = run(["local-mcp", "config"]);
    expect(config.exitCode, config.stderr.toString()).toBe(0);
    expect(JSON.parse(config.stdout.toString())).toEqual({ mcpServers: { "tela-local": { command: realpathSync.native(installed), args: ["local-mcp"] } } });
    const autoConfig = run(["local-mcp", "config", "--auto-start", "--permission", "files"]);
    expect(autoConfig.exitCode).toBe(0);
    expect(JSON.parse(autoConfig.stdout.toString())).toEqual({ mcpServers: { "tela-local": {
      command: realpathSync.native(installed), args: ["local-mcp", "--auto-start", "--permission", "files"],
    } } });
    expect(run(["local-mcp", "doctor", "--auto-start"]).exitCode).not.toBe(0);
    for (const mode of ["files", "read-only"] as const) {
      const restrictedConfig = run(["local-mcp", "config", "--permission", mode]);
      expect(restrictedConfig.exitCode).toBe(0);
      expect(JSON.parse(restrictedConfig.stdout.toString())).toEqual({ mcpServers: { "tela-local": {
        command: realpathSync.native(installed), args: ["local-mcp", "--permission", mode],
      } } });
    }
    const restrictedDoctor = run(["local-mcp", "doctor", "--permission", "files"]);
    expect(restrictedDoctor.exitCode).toBe(0);
    expect(JSON.parse(restrictedDoctor.stdout.toString()).permissionMode).toBe("files");
    expect(run(["local-mcp", "config", "--permission", "invalid"]).exitCode).not.toBe(0);
    expect(doctor()).toMatchObject({ installation: "verified", edition: "chat",
      service: "not-observed", folders: "none", approvedRootCount: 0, next: "check-chat-service", hostConnection: "not-tested",
      nextAction: { command: "tela services start chat" } });
    expect(probe()).toMatchObject({ connection: "connected", discovery: "unavailable", directToolCount: 0, toolCount: 0,
      readiness: { next: "check-chat-service" }, hostConnection: "not-tested", nextAction: { command: "tela services start chat" } });
    const launch = resolvePackagedServiceLaunch({ service: "chat", payloadRoot: paths.binaryRoot, pathOptions: { home, environment: localEnv } });
    daemon = Bun.spawn([launch.executable, ...launch.arguments], {
      env: { ...localEnv, ...launch.environment }, stdout: "ignore", stderr: "ignore", stdin: "ignore",
    });
    const descriptorPath = join(paths.serviceRuntime("chat"), "descriptor.json");
    for (let attempt = 0; attempt < 100 && !existsSync(descriptorPath) && daemon.exitCode === null; attempt++) await Bun.sleep(50);
    const descriptor = readServiceRuntimeDescriptor(descriptorPath);
    if (!descriptor || descriptor.service !== "chat" || descriptor.pid !== daemon.pid || descriptor.installId !== ownership.installId) {
      throw Error("isolated Chat daemon did not publish its exact owned descriptor");
    }
    control = new ChatServiceClient({ ...descriptor, service: "chat" });
    await control.status();
    expect(doctor()).toMatchObject({ service: "ready", folders: "none", approvedRootCount: 0,
      folderPolicy: "matched", catalog: "available", capabilityCount: 0, next: "approve-folder" });
    expect(probe()).toMatchObject({ connection: "connected", discovery: "empty", stage: "verified", capabilityCount: 0,
      directToolCount: 0, readiness: { next: "approve-folder" }, nextAction: { note: expect.stringContaining("empty catalog is expected") } });
    expect(probe("read-only")).toMatchObject({ permissionMode: "read-only", discovery: "empty", stage: "verified", capabilityCount: 0 });
    const approval = run(["chat", "allow-root", "--path", project]);
    expect(approval.exitCode).toBe(0);
    expect(JSON.parse(approval.stdout.toString())).toMatchObject({ applied: false, nextAction: { command: "tela chat apply-roots" } });
    expect(doctor()).toMatchObject({ service: "ready", folders: "configured", folderPolicy: "pending",
      capabilityCount: 0, next: "apply-folder-settings", nextAction: { command: "tela chat apply-roots" } });
    await control.workspacePolicyFingerprint(undefined, "POST");
    const ready = doctor();
    expect(ready).not.toHaveProperty("nextAction");
    expect(ready).toMatchObject({ installation: "verified", service: "ready", folders: "configured", approvedRootCount: 1,
      folderPolicy: "matched", catalog: "available", next: "connect-client", hostConnection: "not-tested" });
    expect(ready.capabilityCount).toBeGreaterThan(0);
    const verifiedProtocol = probe();
    expect(verifiedProtocol).not.toHaveProperty("nextAction");
    const fullCatalog = await control.capabilityCatalog();
    const standardFullCount = fullCatalog.filter(item => isStandardChatToolCapability(item.capability)).length;
    expect(verifiedProtocol).toMatchObject({ connection: "connected", discovery: "available", stage: "verified",
      permissionMode: "full",
      capabilityCount: standardFullCount, directToolCount: standardFullCount, toolCount: standardFullCount,
      readiness: { next: "connect-client" }, hostConnection: "not-tested" });
    for (const mode of ["files", "read-only"] as const) {
      const count = fullCatalog.filter(item =>
        isStandardChatToolCapability(item.capability)
        && allowsLocalChatCapability(mode, item.capability, item.semantics)).length;
      expect(count).toBeLessThan(standardFullCount);
      expect(probe(mode)).toMatchObject({ connection: "connected", discovery: "available", stage: "verified",
        permissionMode: mode, capabilityCount: count, directToolCount: count, toolCount: count });
    }
    // A self-consistent tool list and inventory from the wrong mode cannot pass.
    expect(await probeLocalStdio({ command: installed, args: ["local-mcp"], environment: localEnv,
      permissionMode: "read-only", backendCatalog: fullCatalog })).toMatchObject({ discovery: "mismatch", permissionMode: "read-only" });
    expect(await probeLocalStdio({ command: installed, args: ["local-mcp", "--permission", "read-only"], environment: localEnv,
      permissionMode: "full", backendCatalog: fullCatalog })).toMatchObject({ discovery: "mismatch", permissionMode: "full" });
    expect(JSON.stringify(verifiedProtocol)).not.toContain(descriptor.bearerToken);
    expect(JSON.stringify(verifiedProtocol)).not.toContain(descriptor.endpoint);
    expect(JSON.stringify(ready)).not.toContain(descriptor.bearerToken);
    expect(JSON.stringify(ready)).not.toContain(descriptor.endpoint);
    // A different install's descriptor may not be probed. A saved folder
    // approval change is not equivalent to an applied runtime policy.
    writeServiceRuntimeDescriptor(descriptorPath, { ...descriptor, installId: "another-install" });
    try { expect(doctor()).toMatchObject({ service: "unverified", catalog: "unknown", next: "check-chat-service" }); }
    finally { writeServiceRuntimeDescriptor(descriptorPath, descriptor); }
    const approvedRootsPath = join(paths.configRoot, "chat", "approved-roots-v1.json");
    manageChatApprovedRoots(approvedRootsPath, "allow-root", outside);
    expect(doctor()).toMatchObject({ service: "ready", folderPolicy: "pending", approvedRootCount: 2, next: "apply-folder-settings" });
    manageChatApprovedRoots(approvedRootsPath, "disallow-root", outside);
    const saved = readFileSync(approvedRootsPath, "utf8");
    try {
      writeFileSync(approvedRootsPath, "invalid fixture");
      expect(doctor()).toMatchObject({ folders: "invalid", folderPolicy: "unknown", next: "check-folder-settings" });
    } finally { writeFileSync(approvedRootsPath, saved); }
    client = new Client({ name: "chat-only-smoke", version: "1" }, { capabilities: {} });
    await client.connect(new StdioClientTransport({ command: installed, args: ["local-mcp"], cwd: root, env: localEnv }));
    const advertised = (await client.listTools()).tools;
    const names = advertised.map(tool => tool.name);
    for (const retired of ["workspace", "direct"]) {
      const refused = run(["local-mcp", retired]);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr.toString()).toContain("usage: tela local-mcp");
    }
    const publicUrl = new URL("https://fixture.invalid/tela");
    const publicGateway = await startPublicGateway({
      chat: new DynamicChatBackend(() => descriptor),
      config: { publicUrl: publicUrl.href, localPort: 0, allowUnauthenticatedPublicEndpoint: true },
      exposure: local => ({
        kind: "isolated-fixture",
        async prepare() { return { kind: "https" as const, url: publicUrl, authentication: { kind: "none" as const } }; },
        verify: async () => probePublicMcp(new URL("/tela", local.endpointUrl), undefined, undefined, true),
        async stop() {},
      }),
    });
    const remoteClient = new Client({ name: "chat-only-remote-smoke", version: "1" });
    try {
      await remoteClient.connect(new StreamableHTTPClientTransport(new URL("/tela", publicGateway.publicMcp.local.endpointUrl)) as unknown as Transport);
      const remoteTools = (await remoteClient.listTools()).tools;
      expect(remoteTools).toEqual(advertised);
      expect(remoteTools).toHaveLength(11);
      expect(remoteTools.find(t => t.name === "read")?.annotations?.readOnlyHint).toBe(true);
      for (const name of ["open_workspace", "show_changes"]) {
        expect(remoteTools.find(t => t.name === name)?.annotations).toMatchObject({
          readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false,
        });
      }
      expect(remoteTools.find(t => t.name === "exec_command")?.annotations?.readOnlyHint).toBe(false);
      expect((await remoteClient.callTool({ name: "chatgpt_tela_chat_capability_call", arguments: { capability: "list_worktrees" } })).isError).toBe(true);
    } finally { await remoteClient.close(); await publicGateway.close(); }
    const restrictedClient = new Client({ name: "chat-only-restricted", version: "1" });
    try {
      await restrictedClient.connect(new StdioClientTransport({ command: installed,
        args: ["local-mcp", "--permission", "read-only"], cwd: root, env: localEnv }));
      expect(restrictedClient.getInstructions()).toContain("Local permission: read-only");
      const opened = await restrictedClient.callTool({ name: "open_workspace", arguments: { path: project } });
      expect(opened.isError).not.toBe(true);
      const id = JSON.parse((opened.content as { text: string }[])[0]!.text).workspace_id;
      const denied = await restrictedClient.callTool({ name: "exec_command",
        arguments: { workspace_id: id, cmd: "echo forbidden" } });
      expect(denied.isError).toBe(true);
      expect(JSON.parse((denied.content as { text: string }[])[0]!.text)).toMatchObject({
        code: "local_permission_denied", permissionMode: "read-only",
      });
    } finally { await restrictedClient.close(); }
    const filesClient = new Client({ name: "chat-only-files-smoke", version: "1" });
    try {
      await filesClient.connect(new StdioClientTransport({ command: installed, args: ["local-mcp", "--permission", "files"], cwd: root, env: localEnv }));
      expect(filesClient.getServerVersion()).toMatchObject({ name: "tela-local", title: "Tela Local", version: "1.0.0" });
      const filesTools = (await filesClient.listTools()).tools;
      expect(filesTools.map(t => t.name).sort()).toEqual([
        "apply_patch", "list_directory", "open_workspace", "read",
        "read_many", "search_text",
        "list_processes", "process_status",
      ].sort());
      expect(filesTools.filter(t => t.annotations?.readOnlyHint === true)).toHaveLength(6);
      expect((await filesClient.callTool({ name: "exec_command", arguments: {} })).isError).toBe(true);
      const opened = await filesClient.callTool({ name: "open_workspace", arguments: { path: project } });
      expect(opened.isError).not.toBe(true);
      const id = JSON.parse((opened.content as { text: string }[])[0]!.text).workspace_id;
      expect(JSON.stringify((await filesClient.callTool({ name: "read", arguments: { workspace_id: id, path: "sample.txt" } })).content)).toContain("local sample");
    } finally { await filesClient.close(); }

    expect(client.getInstructions()).toContain("Open an approved workspace");
    expect(client.getInstructions()).not.toContain("DevSpace");
    expect(advertised.some(tool => tool.name.startsWith("chatgpt_tela_"))).toBe(false);
    expect(names).toContain("read");
    expect(names).not.toContain("tela_codex_tool_call");
    const call = (capability: string, args: Record<string, unknown>) => client!.callTool({ name: capability, arguments: args });
    const opened = await call("open_workspace", { path: project });
    expect(opened.isError).not.toBe(true);
    const workspace = JSON.parse((opened.content as { text: string }[])[0]!.text);
    const scope = { workspace_id: workspace.workspace_id };
    expect(JSON.stringify((await call("read", { ...scope, path: "sample.txt" })).content)).toContain("local sample");
    expect((await call("apply_patch", { ...scope, patch: "*** Begin Patch\n*** Add File: created.txt\n+chat-only\n*** End Patch" })).isError).not.toBe(true);
    expect(readFileSync(join(project, "created.txt"), "utf8").trim()).toBe("chat-only");
    expect((await call("open_workspace", { path: outside })).isError).toBe(true);
    expect((await call("read", { ...scope, path: "../outside/sample.txt" })).isError).toBe(true);
    const command = await call("exec_command", { ...scope, cmd: "echo local-only > command.txt" });
    expect(command.isError).not.toBe(true);
    expect(readFileSync(join(project, "command.txt"), "utf8").trim()).toBe("local-only");
    expect(existsSync(join(paths.serviceRuntime("gateway"), "descriptor.json"))).toBe(false);
    expect(existsSync(join(join(paths.runtimeRoot, "services", "codex"), "descriptor.json"))).toBe(false);
    expect(JSON.parse(run(["bootstrap-status"]).stdout.toString())).toEqual({ configuration: "missing", edition: "chat" });
    expect(JSON.parse(run(["remote-mcp", "status"]).stdout.toString())).toMatchObject({
      policy: "disabled", desiredAdmission: "blocked", endpointConfigured: false, applied: false,
    });
    // An actual Gateway can run its authenticated owner control plane without
    // any public configuration. Inherited development variables are cleared.
    const gatewayLaunch = resolvePackagedServiceLaunch({ service: "gateway", payloadRoot: paths.binaryRoot, pathOptions: { home, environment: localEnv } });
    expect(gatewayLaunch.environment.TELA_GATEWAY_PUBLIC_MCP_URL).toBe("");
    expect(gatewayLaunch.environment.TELA_PRODUCT_EDITION).toBe("chat");
    const gateway = Bun.spawn([gatewayLaunch.executable, ...gatewayLaunch.arguments], { env: { ...localEnv, ...gatewayLaunch.environment },
      stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    try {
      const gatewayPath = join(paths.serviceRuntime("gateway"), "descriptor.json");
      for (let attempt = 0; attempt < 100 && !existsSync(gatewayPath) && gateway.exitCode === null; attempt++) await Bun.sleep(50);
      const descriptor = readServiceRuntimeDescriptor(gatewayPath);
      if (!descriptor || descriptor.service !== "gateway" || descriptor.pid !== gateway.pid || descriptor.installId !== ownership.installId) throw Error("isolated Gateway ownership not observed");
      expect(JSON.parse(run(["remote-mcp", "status"]).stdout.toString())).toMatchObject({
        policy: "disabled", endpointConfigured: false, observedAdmission: "blocked", applied: true, transportState: "unconfigured", routeState: "unconfigured",
      });
      expect((await fetch(new URL("v1/shutdown", descriptor.endpoint), { method: "POST", headers: { authorization: "Bearer " + descriptor.bearerToken } })).ok).toBe(true);
      expect(await gateway.exited).toBe(0);
    } finally {
      if (gateway.exitCode === null) { gateway.kill(); await gateway.exited; }
    }
    await client.close(); client = undefined;
    await control.shutdown(AbortSignal.timeout(5_000));
    expect(await daemon.exited).toBe(0);
  } finally {
    await client?.close();
    // The only process eligible for cleanup is the exact child spawned in this temporary home.
    if (daemon && daemon.exitCode === null) {
      if (control) await control.shutdown(AbortSignal.timeout(3_000)).catch(() => {});
      if (daemon.exitCode === null) daemon.kill();
      await daemon.exited;
    }
    await control?.close();
    removeFixture(root);
  }
}, 120_000);
