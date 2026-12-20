import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeDiagnosticEvents, type StructuralDiagnosticEvent } from "@tela/core";
import { ownedInstalledPlugin, readLocalPluginStatus, refreshInstalledLocalPlugin, SystemLocalPluginCommandRunner, type LocalPluginCommandRunner } from "./local-plugin";
import { LOCAL_CHAT_PLUGIN_VERSION, prepareLocalChatPlugin } from "../../local-mcp/src/plugin-package";
import { registerDeviceLocalChatPlugin } from "../../local-mcp/src/main";
import { resolveProductPaths, createOwnershipManifest, prepareOwnedDirectory, writeOwnershipManifest } from "@tela/product-lifecycle";

test("installed identity comes from the exact local source, not a personal marketplace name or matching title", () => {
  const own = { name: "tela-local-chat", pluginId: "tela-local-chat@personal-name", version: "0.0.3", enabled: true,
    source: { source: "local", path: join(tmpdir(), "owned") } };
  expect(ownedInstalledPlugin({ installed: [own] }, own.source.path)?.pluginId).toBe(own.pluginId);
  expect(ownedInstalledPlugin({ installed: [{ ...own, source: { source: "remote" } }] }, own.source.path)).toBeUndefined();
  expect(ownedInstalledPlugin({ installed: [{ ...own, source: { source: "local", path: join(tmpdir(), "foreign") } }] }, own.source.path)).toBeUndefined();
  expect(() => ownedInstalledPlugin({}, own.source.path)).toThrow();
  expect(() => ownedInstalledPlugin({ installed: [own, own] }, own.source.path)).toThrow();
});

test("ordinary install without explicit plugin preparation does not create a source or host installation", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-plugin-optional-"));
  try {
    const paths = resolveProductPaths({ home, environment: {} });
    writeOwnershipManifest(paths.installManifest, createOwnershipManifest("test", new Date(), "plugin-optional"));
    expect(await refreshInstalledLocalPlugin({ home, environment: {}, launcherExecutablePath: join(home, "tela") })).toBe("prepare");
    expect(readOwnershipManifestSource(paths.installManifest)).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
function readOwnershipManifestSource(path: string) {
  return JSON.parse(readFileSync(path, "utf8")).resources.some((r: any) => r.id === "local-chat-plugin-source");
}

test("a generated local plugin without its marketplace entry still needs preparation", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-plugin-partial-setup-"));
  try {
    const input = { home, environment: {}, launcherExecutablePath: join(home, "tela") };
    const paths = resolveProductPaths(input);
    const manifest = createOwnershipManifest("test", new Date(), "plugin-partial-setup");
    writeOwnershipManifest(paths.installManifest, manifest);
    const root = join(paths.stateRoot, "install", "local-chat-plugin");
    await prepareOwnedDirectory({ manifestPath: paths.installManifest, installId: manifest.installId,
      productVersion: manifest.productVersion,
      resource: { kind: "directory", id: "local-chat-plugin-source", owner: "product", path: root, dataClass: "binary" } });
    prepareLocalChatPlugin(root, input.launcherExecutablePath);
    expect(await readLocalPluginStatus(input)).toEqual({ source: "prepare", profiles: [] });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

async function preparedPluginHostFixture(root: string, codexScript = "#!/bin/sh\nexec sleep 60\n") {
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  mkdirSync(codexHome, { recursive: true });
  const chatGptExecutable = join(root, "chatgpt-fixture");
  const codexExecutable = join(root, "codex-fixture");
  const launcherExecutablePath = join(root, "tela");
  writeFileSync(chatGptExecutable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(codexExecutable, codexScript, { mode: 0o755 });
  writeFileSync(launcherExecutablePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const environment = { CHATGPT_EXECUTABLE: chatGptExecutable, CODEX_EXECUTABLE: codexExecutable };
  const paths = resolveProductPaths({ home, environment });
  writeOwnershipManifest(paths.installManifest, createOwnershipManifest("test", new Date(), "plugin-timeout-fixture"));
  await registerDeviceLocalChatPlugin({
    paths,
    launcherExecutablePath,
    marketplacePath: join(root, "personal", "marketplace.json"),
  });
  const sourcePath = join(paths.stateRoot, "install", "local-chat-plugin", "plugins", "tela-local-chat");
  return { home, codexHome, chatGptExecutable, codexExecutable, launcherExecutablePath, environment, paths, sourcePath };
}

test("hung native command hits the timeout bound for both refresh and status and records safe per-command diagnostics", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-plugin-timeout-"));
  const events: StructuralDiagnosticEvent[] = [];
  const unobserve = observeDiagnosticEvents(event => { if (event.event === "chatgpt_tela_update") events.push(event); });
  try {
    const f = await preparedPluginHostFixture(root);
    const hangScript = join(root, "hang.js");
    writeFileSync(hangScript, "setInterval(() => {}, 60_000);\n");
    const systemRunner = new SystemLocalPluginCommandRunner();
    const pluginCommandRunner: LocalPluginCommandRunner = {
      run: (_command, args, opts) => systemRunner.run(process.execPath, [hangScript, ...args], opts),
    };
    const input = {
      home: f.home,
      environment: f.environment,
      launcherExecutablePath: f.launcherExecutablePath,
      pluginCommandTimeoutMs: 120,
      pluginCommandRunner,
    };
    expect(await refreshInstalledLocalPlugin(input)).toBe("unavailable");
    expect(events.find(e => e.stage === "local_plugin_command")).toMatchObject({
      slot: 1, action: "list", outcome: "timeout", duration_ms: expect.any(Number),
    });
    expect(events.find(e => e.stage === "local_plugin_refresh_failed")).toMatchObject({
      slot: 1, reason_class: "timeout",
    });
    const serializedRefresh = JSON.stringify(events);
    expect(serializedRefresh).not.toContain(f.home);
    expect(serializedRefresh).not.toContain(f.codexExecutable);

    events.length = 0;
    expect(await readLocalPluginStatus(input)).toEqual({
      source: "prepared",
      profiles: [{ slot: 1, state: "unavailable" }],
    });
    expect(events.find(e => e.stage === "local_plugin_command")).toMatchObject({
      slot: 1, action: "list", outcome: "timeout", duration_ms: expect.any(Number),
    });
    expect(events.find(e => e.stage === "local_plugin_status_failed")).toMatchObject({
      slot: 1, reason_class: "timeout",
    });
    const serializedStatus = JSON.stringify(events);
    expect(serializedStatus).not.toContain(f.home);
    expect(serializedStatus).not.toContain(f.codexExecutable);
  } finally { unobserve?.(); rmSync(root, { recursive: true, force: true }); }
});

test("per-command diagnostics distinguish list/add actions and ok/failed/timeout outcomes without leaking paths or accounts", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-plugin-diag-"));
  const events: StructuralDiagnosticEvent[] = [];
  const unobserve = observeDiagnosticEvents(event => { if (event.event === "chatgpt_tela_update") events.push(event); });
  try {
    const f = await preparedPluginHostFixture(root);
    const pluginId = "tela-local-chat@personal-account-secret";
    const staleList = JSON.stringify({
      installed: [{
        name: "tela-local-chat",
        pluginId,
        version: "0.0.1",
        enabled: true,
        source: { source: "local", path: f.sourcePath },
      }],
    });
    const okRunner: LocalPluginCommandRunner = {
      async run(_command, args) {
        if (args[1] === "list") {
          // Scoped to the owned marketplace: an unscoped list also fetches the slow remote catalog.
          expect(args.slice(2)).toEqual(["--json", "--marketplace", "tela-local-development"]);
          return { stdout: staleList, stderr: "" };
        }
        return { stdout: JSON.stringify({ ok: true }), stderr: "" };
      },
    };
    expect(await refreshInstalledLocalPlugin({
      home: f.home, environment: f.environment, launcherExecutablePath: f.launcherExecutablePath, pluginCommandRunner: okRunner,
    })).toBe("updated");
    expect(events.filter(e => e.stage === "local_plugin_command")).toEqual([
      expect.objectContaining({ slot: 1, action: "list", outcome: "ok", duration_ms: expect.any(Number) }),
      expect.objectContaining({ slot: 1, action: "add", outcome: "ok", duration_ms: expect.any(Number) }),
    ]);
    expect(JSON.stringify(events)).not.toContain("personal-account-secret");
    expect(JSON.stringify(events)).not.toContain(f.home);

    events.length = 0;
    const failAddRunner: LocalPluginCommandRunner = {
      async run(_command, args) {
        if (args[1] === "list") return { stdout: staleList, stderr: "" };
        throw Error("boom with " + f.home + " personal-account-secret");
      },
    };
    expect(await refreshInstalledLocalPlugin({
      home: f.home, environment: f.environment, launcherExecutablePath: f.launcherExecutablePath, pluginCommandRunner: failAddRunner,
    })).toBe("unavailable");
    expect(events.filter(e => e.stage === "local_plugin_command")).toEqual([
      expect.objectContaining({ slot: 1, action: "list", outcome: "ok", duration_ms: expect.any(Number) }),
      expect.objectContaining({ slot: 1, action: "add", outcome: "failed", duration_ms: expect.any(Number) }),
    ]);
    expect(JSON.stringify(events)).not.toContain("personal-account-secret");
    expect(JSON.stringify(events)).not.toContain(f.home);

    events.length = 0;
    const currentRunner: LocalPluginCommandRunner = {
      async run() {
        return {
          stdout: JSON.stringify({
            installed: [{
              name: "tela-local-chat",
              pluginId,
              version: LOCAL_CHAT_PLUGIN_VERSION,
              enabled: true,
              source: { source: "local", path: f.sourcePath },
            }],
          }),
          stderr: "",
        };
      },
    };
    expect(await readLocalPluginStatus({
      home: f.home, environment: f.environment, launcherExecutablePath: f.launcherExecutablePath, pluginCommandRunner: currentRunner,
    })).toEqual({ source: "prepared", profiles: [{ slot: 1, state: "ready" }] });
    expect(events.filter(e => e.stage === "local_plugin_command")).toEqual([
      expect.objectContaining({ slot: 1, action: "list", outcome: "ok", duration_ms: expect.any(Number) }),
    ]);
  } finally { unobserve?.(); rmSync(root, { recursive: true, force: true }); }
});

test("discovers only registered real sibling Codex homes and refreshes only the owned enabled plugin", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-plugin-siblings-"));
  try {
    const f = await preparedPluginHostFixture(root);
    const registration = '[plugins."tela-local-chat@tela-local-development"]\nenabled = true\n';
    const sibling = (name: string, config: string) => {
      const dir = join(f.home, name);
      mkdirSync(dir); writeFileSync(join(dir, "config.toml"), config); return dir;
    };
    const registered = sibling(".codex-alpha", registration);
    const broken = sibling(".codex-broken", "[invalid");
    const foreign = sibling(".codex-foreign", registration);
    const unregistered = sibling(".codex-unused", "model = 'native'");
    const second = sibling(".codex-zeta", registration);
    if (process.platform !== "win32") symlinkSync(registered, join(f.home, ".codex-link"));
    const calls: { home: string; action: string }[] = [];
    const runner: LocalPluginCommandRunner = { async run(_command, args, options) {
      const home = options.env.CODEX_HOME!;
      calls.push({ home, action: args[1]! });
      const plugin = { name: "tela-local-chat", pluginId: "tela-local-chat@tela-local-development",
        version: "0.0.1", enabled: home !== second,
        source: { source: "local", path: home === foreign ? join(root, "foreign-source") : f.sourcePath } };
      return { stdout: JSON.stringify({ installed: [plugin] }), stderr: "" };
    } };
    const input = { home: f.home, environment: f.environment, launcherExecutablePath: f.launcherExecutablePath, pluginCommandRunner: runner };
    const status = await readLocalPluginStatus(input);
    expect(status).toEqual({ source: "prepared", profiles: [{ slot: 1, state: "update" }, { slot: 2, state: "update" }, { slot: 6, state: "disabled" }] });
    expect(calls.map(call => call.home).sort()).toEqual([f.codexHome, registered, foreign, second].sort());
    calls.length = 0;
    expect(await refreshInstalledLocalPlugin(input)).toBe("updated");
    expect(calls.filter(call => call.action === "add").map(call => call.home)).toEqual([f.codexHome, registered]);
    expect(calls.some(call => call.home === broken || call.home === unregistered)).toBe(false);
    expect(await readLocalPluginStatus(input)).toEqual(status);
    writeFileSync(join(unregistered, "config.toml"), registration);
    const changed = await readLocalPluginStatus(input);
    expect(changed.profiles.find(profile => profile.state === "disabled")?.slot).toBe(6);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
