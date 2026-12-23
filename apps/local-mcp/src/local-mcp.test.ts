import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, cpSync, rmSync, readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { observeDiagnosticEvents, type StructuralDiagnosticEvent } from "@tela/core";
import { chatCapabilityCatalog, createChatToolRuntime, startChatService, TELA_CHAT_CAPABILITIES } from "@tela/chat-service";
import { createPublicMcpServer, DynamicChatBackend } from "@tela/gateway";
import { createOwnershipManifest, resolveProductPaths, writeOwnershipManifest, prepareOwnedDirectory } from "@tela/product-lifecycle";
import { validateOwnedLocalChatPlugin, prepareLocalChatPlugin, refreshOwnedLocalChatPlugin } from "./plugin-package";
import { allowsLocalChatCapability, chatCapabilityAnnotations, isStandardChatToolCapability, STANDARD_CHAT_TOOL_CAPABILITIES, writeServiceRuntimeDescriptor } from "@tela/service-protocol";
import { ChatServiceClient } from "@tela/service-protocol/client";
import { createDeviceLocalChatMcpServer } from "./main";

async function ownedPluginRoot(home: string) {
  const paths = resolveProductPaths({ home, environment: {} });
  const owner = createOwnershipManifest("test", new Date(), "current-plugin");
  writeOwnershipManifest(paths.installManifest, owner);
  const root = join(paths.stateRoot, "install", "local-chat-plugin");
  const resource = { kind: "directory" as const, id: "local-chat-plugin-source",
    owner: "product" as const, path: root, dataClass: "binary" as const };
  expect((await prepareOwnedDirectory({ manifestPath: paths.installManifest,
    installId: owner.installId, productVersion: owner.productVersion, resource })).state).toBe("created-owned");
  return { paths, root };
}

test("standard named tools preserve canonical schemas and core-surface annotation parity", async () => {
  const catalog = chatCapabilityCatalog(TELA_CHAT_CAPABILITIES);
  const chat = { inventory: () => catalog, async call() { throw Error("unexpected capability execution"); } };
  const standard = createPublicMcpServer({ chat, transport: "local" });
  const workspace = createPublicMcpServer({ chat, transport: "remote" });
  const clients = [new Client({ name: "standard", version: "1" }), new Client({ name: "workspace", version: "1" })];
  try {
    for (const [index, server] of [standard, workspace].entries()) {
      const [s, c] = InMemoryTransport.createLinkedPair();
      await server.connect(s);
      await clients[index]!.connect(c);
    }
    expect(clients[0]!.getServerVersion()).toMatchObject({ name: "tela-local", title: "Tela Local" });
    expect(clients[1]!.getServerVersion()).toMatchObject({ name: "tela-remote", title: "Tela Remote" });
    const named = (await clients[0]!.listTools()).tools;
    expect(named).toHaveLength(STANDARD_CHAT_TOOL_CAPABILITIES.length);
    const expectedCatalog = catalog.filter(contract => isStandardChatToolCapability(contract.capability));
    for (const contract of expectedCatalog) {
      const tool = named.find(item => item.name === contract.capability)!;
      expect(tool.inputSchema as unknown).toEqual(contract.inputSchema);
      expect(tool.annotations).toEqual(chatCapabilityAnnotations(contract.capability, contract.semantics));
    }
    const fileTools = (await clients[1]!.listTools()).tools;
    expect(fileTools).toEqual(named);
    for (const tool of fileTools) expect(named.find(item => item.name === tool.name)?.annotations).toEqual(tool.annotations);
    expect(named).toHaveLength(11);
    expect(Buffer.byteLength(JSON.stringify({ tools: named }))).toBeLessThan(8_000);
    expect(Buffer.byteLength(JSON.stringify(clients[0]!.getInstructions()))).toBeLessThan(1_257);
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await Promise.all([standard.close(), workspace.close()]);
  }
});

test("restricted local permission is enforced by the same Chat dispatcher across all stdio views", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-local-permission-"));
  const root = join(home, "workspace");
  mkdirSync(root);
  writeFileSync(join(root, "sample.txt"), "original");
  const paths = resolveProductPaths({ home, environment: {} });
  const owned = createOwnershipManifest("test", new Date(), "local-permission");
  writeOwnershipManifest(paths.installManifest, owned);
  const tools = createChatToolRuntime({ allowedRoots: [root], stateRoot: join(home, "state") });
  const service = await startChatService({ bearerToken: "p".repeat(48), tools });
  const descriptor = { version: 1 as const, service: "chat" as const, instanceId: service.instanceId, installId: owned.installId,
    pid: process.pid, endpoint: service.endpoint.href, bearerToken: service.bearerToken, startedAt: new Date().toISOString() };
  writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), descriptor);
  const clients: Client[] = [];
  const servers: Array<ReturnType<typeof createDeviceLocalChatMcpServer>> = [];
  try {
    const fullCatalog = await new ChatServiceClient(descriptor).capabilityCatalog();
    for (const mode of ["read-only", "files"] as const) {
      const expected = fullCatalog.filter(item => allowsLocalChatCapability(mode, item.capability, item.semantics))
        .map(item => item.capability).sort();
      {
        const server = createDeviceLocalChatMcpServer(paths, mode);
        servers.push(server);
        const [s, c] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: mode, version: "1" });
        clients.push(client);
        await server.connect(s);
        await client.connect(c);
        expect(client.getInstructions()).toContain("Local permission: " + mode);
        const names = (await client.listTools()).tools.map(tool => tool.name).sort();
        expect(names).toEqual(expected.filter(name => isStandardChatToolCapability(name)));
        expect(names).toHaveLength(mode === "files" ? 8 : 7);
        const call = (capability: string, args: Record<string, unknown>) =>
          client.callTool({ name: capability, arguments: args });
        const opened = await call("open_workspace", { path: root });
        expect(opened.isError).not.toBe(true);
        const workspace = JSON.parse((opened.content as { text: string }[])[0]!.text);
        expect(workspace.reviewBaseline.available).toBe(false);
        expect((await call("read", { workspace_id: workspace.workspace_id, path: "sample.txt" })).isError).not.toBe(true);
        const file = mode + ".txt";
        const patch = await call("apply_patch", { workspace_id: workspace.workspace_id,
          patch: `*** Begin Patch\n*** Add File: ${file}\n+created\n*** End Patch` });
        if (mode === "read-only") {
          expect(patch.isError).toBe(true);
          expect(JSON.parse((patch.content as { text: string }[])[0]!.text)).toMatchObject({ code: "local_permission_denied", permissionMode: mode });
          expect(existsSync(join(root, file))).toBe(false);
        } else {
          expect(patch.isError).not.toBe(true);
          expect(readFileSync(join(root, file), "utf8")).toContain("created");
        }
        {
          const denied = await call("exec_command", { workspace_id: workspace.workspace_id, cmd: "echo forbidden > denied.txt" });
          expect(denied.isError).toBe(true);
          expect(JSON.parse((denied.content as { text: string }[])[0]!.text)).toMatchObject({ code: "local_permission_denied", permissionMode: mode });
          expect((await call("show_changes", { workspace_id: workspace.workspace_id })).isError).toBe(true);
          expect(existsSync(join(root, "denied.txt"))).toBe(false);
        }
      }
    }
    // The independently configured remote standard backend retains its
    // existing authority even while restricted stdio sessions are active.
    const remote = createPublicMcpServer({ transport: "remote", chat: new DynamicChatBackend(() => descriptor) });
    servers.push(remote);
    const [s, c] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "remote", version: "1" });
    clients.push(client);
    await remote.connect(s);
    await client.connect(c);
    expect((await client.listTools()).tools.map(tool => tool.name).sort())
      .toEqual(fullCatalog.filter(item => isStandardChatToolCapability(item.capability)).map(item => item.capability).sort());
    const opened = await client.callTool({ name: "open_workspace", arguments: { path: root } });
    const workspace = JSON.parse((opened.content as { text: string }[])[0]!.text);
    const result = await client.callTool({ name: "exec_command", arguments: {
      workspace_id: workspace.workspace_id, cmd: "echo full-authority", yield_time_ms: 1000,
    } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.content)).toContain("full-authority");
  } finally {
    await Promise.all(clients.map(client => client.close()));
    await Promise.all(servers.map(server => server.close()));
    await service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("current source validation preserves an external plugin reached through a symlink", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-local-plugin-link-"));
  try {
    const { root } = await ownedPluginRoot(home);
    const launcher = join(home, "tela");
    const external = prepareLocalChatPlugin(join(home, "external"), launcher).plugin;
    mkdirSync(join(root, "plugins"));
    symlinkSync(external, join(root, "plugins", "tela-local-chat"), "dir");
    expect(() => validateOwnedLocalChatPlugin(root)).toThrow("preserved");
    expect(existsSync(join(external, ".codex-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(external, ".mcp.json"))).toBe(true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("incomplete current plugin source is preserved; current user edits are accepted", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-local-plugin-current-"));
  try {
    const { root } = await ownedPluginRoot(home);
    const launcher = join(home, "tela");
    const plugin = prepareLocalChatPlugin(root, launcher).plugin;
    const manifest = join(plugin, ".codex-plugin", "plugin.json");
    writeFileSync(manifest, "user-edited standard manifest");
    validateOwnedLocalChatPlugin(root);
    expect(readFileSync(manifest, "utf8")).toBe("user-edited standard manifest");
    rmSync(manifest);
    expect(() => validateOwnedLocalChatPlugin(root)).toThrow("preserved");
    expect(readdirSync(join(plugin, ".codex-plugin"))).toEqual([]);
    expect(existsSync(join(plugin, ".mcp.json"))).toBe(true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("regenerating a launcher plugin removes old bundles and preserves unrelated files", () => {
  const destination = mkdtempSync(join(tmpdir(), "tela-mcp-launcher-"));
  try {
    const initial = spawnSync("bun", ["run", "apps/local-mcp/src/package.ts", destination], { encoding: "utf8" });
    expect(initial.status).toBe(0);
    const plugin = join(destination, "plugins", "tela-local-chat");
    const guide = readFileSync(join(destination, "README.md"), "utf8");
    expect(guide).toContain("no HTTPS address or Tailscale is required");
    expect(guide).toContain("preparation is not host installation");
    expect(guide).toContain("Other signed-in devices are not guaranteed to hide");
    expect(JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8")).mcpServers["tela-local-chat"].type).toBe("stdio");
    expect(readdirSync(plugin)).toContain("server.cjs");
    writeFileSync(join(plugin, "keep.txt"), "unrelated");
    const build = spawnSync("bun", ["run", "apps/local-mcp/src/package.ts", destination,
      "--launcher", process.execPath], { encoding: "utf8" });
    expect(build.status).toBe(0);
    const config = JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8"));
    expect(config.mcpServers["tela-local-chat"]).toEqual({ type: "stdio", command: basename(process.execPath),
      env: { PATH: dirname(process.execPath) },
      args: ["local-mcp"] });
    expect(readdirSync(plugin).sort()).toEqual([".codex-plugin", ".mcp.json", "keep.txt"]);
  } finally { rmSync(destination, { recursive: true, force: true }); }
});

test("copied SDK stdio package initializes, lists, calls and exits without checkout", async () => {
  const destination = mkdtempSync(join(tmpdir(), "tela-mcp-portable-"));
  const built = join(destination, "built");
  try {
    const build = spawnSync("bun", ["run", "apps/local-mcp/src/package.ts", built], { encoding: "utf8" });
    expect(build.status).toBe(0);
    const plugin = join(built, "plugins", "tela-local-chat");
    const copy = join(destination, "standalone");
    cpSync(plugin, copy, { recursive: true });
    const transport = new StdioClientTransport({ command: "node", args: [join(copy, "probe.cjs")], cwd: copy });
    const client = new Client({ name: "portable-probe", version: "0.0.1" }, { capabilities: {} });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map(x => x.name)).toEqual(["tela_local_stdio_probe"]);
      const result = await client.callTool({ name: "tela_local_stdio_probe", arguments: {} });
      expect(result.content).toEqual([{ type: "text", text: "tela-local-stdio-probe-ok" }]);
      expect(result.isError).not.toBe(true);
    } finally { await client.close(); }
    expect(transport.pid).toBeNull();
  } finally { rmSync(destination, { recursive: true, force: true }); }
});

test("Chat-only MCP isolates two explicit device installations and never falls back", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-local-chat-"));
  const instances = [];
  const clients: Client[] = [];
  const workspaceClients: Client[] = [];
  const workspaces: { workspace_id: string }[] = [];
  const stopped = new Set<string>();
  try {
    // A Chat-only public server must not be mistaken for the device-local entry point.
    const publicServer = createPublicMcpServer({ transport: "remote", chat: { inventory: () => [], call: async () => ({}) } });
    const [publicServerTransport, publicClientTransport] = InMemoryTransport.createLinkedPair();
    const publicClient = new Client({ name: "public", version: "1" }, { capabilities: {} });
    const publicTools = await (async () => {
      try {
        await publicServer.connect(publicServerTransport);
        await publicClient.connect(publicClientTransport);
        return (await publicClient.listTools()).tools;
      } finally { await publicClient.close(); await publicServer.close(); }
    })();
    expect(JSON.stringify(publicTools)).not.toContain("read-delegation-result");
    expect(JSON.stringify(publicTools)).not.toContain("read-open-web-tabs");
    expect(JSON.stringify(publicTools)).not.toContain("Contents/MacOS/chatgpt-tela");
    for (const label of ["one", "two"]) {
      const home = join(root, label);
      const allowed = join(home, "workspace");
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(allowed, { recursive: true });
      writeFileSync(join(allowed, "sample.txt"), label);
      const tools = createChatToolRuntime({ allowedRoots: [allowed], stateRoot: join(home, "state") });

      const service = await startChatService({ bearerToken: label.repeat(48), tools });
      const paths = resolveProductPaths({ platform: label === "one" ? "darwin" : "win32", home, environment: {} });
      const owned = createOwnershipManifest("test", new Date(), label);
      writeOwnershipManifest(paths.installManifest, owned);
      writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), {
        version: 1, service: "chat", instanceId: service.instanceId, installId: owned.installId,
        pid: process.pid, endpoint: service.endpoint.href, bearerToken: service.bearerToken, startedAt: new Date().toISOString()
      });
      instances.push({ label, paths, service, allowed });
    }
    for (const instance of instances) {
      const server = createDeviceLocalChatMcpServer(instance.paths);
      const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: "local", version: "0.0.1" }, { capabilities: {} });
      await client.connect(clientTransport);
      clients.push(client);
      expect(client.getInstructions()).toContain("Open an approved workspace");
      expect(client.getInstructions()).not.toContain("DevSpace");
      expect(client.getServerVersion()).toMatchObject({ name: "tela-local", title: "Tela Local" });
      const listed = (await client.listTools()).tools;
      expect(listed.map(x => x.name).sort()).toEqual(
        STANDARD_CHAT_TOOL_CAPABILITIES.map(item => item).sort(),
      );
      expect(listed.some(tool => tool.name.startsWith("chatgpt_tela_"))).toBe(false);
      expect(publicTools.some(tool => tool.name === "chatgpt_tela_chat_capability_call")).toBe(false);
      const result = await client.callTool({ name: "open_workspace",
        arguments: { path: instance.allowed } });
      const workspace = JSON.parse(((result as { content: readonly { text: string }[] }).content[0]!).text) as { workspace_id: string };
      workspaces.push(workspace);
      const read = await client.callTool({ name: "read",
        arguments: { workspace_id: workspace.workspace_id, path: "sample.txt" } });
      expect(JSON.stringify((read as { content: unknown }).content)).toContain(instance.label);
      const fileServer = createDeviceLocalChatMcpServer(instance.paths);
      const [fileServerTransport, fileClientTransport] = InMemoryTransport.createLinkedPair();
      await fileServer.connect(fileServerTransport);
      const fileClient = new Client({ name: "generic-local", version: "1" }, { capabilities: {} });
      workspaceClients.push(fileClient);
      await fileClient.connect(fileClientTransport);
      expect((await fileClient.listTools()).tools).toEqual(listed);
      const opened = await fileClient.callTool({ name: "open_workspace", arguments: { path: instance.allowed } });
      expect(JSON.parse((opened.content as { text: string }[])[0]!.text).workspace_id).toBe(workspace.workspace_id);
      expect((await fileClient.callTool({ name: "apply_patch", arguments: { workspace_id: workspace.workspace_id,
        patch: `*** Begin Patch\n*** Add File: local.txt\n+${instance.label}\n*** End Patch` } })).isError).not.toBe(true);
      expect(readFileSync(join(instance.allowed, "local.txt"), "utf8").trim()).toBe(instance.label);
    }
    for (const index of [0, 1]) {
      const outside = await clients[index]!.callTool({ name: "open_workspace",
        arguments: { path: instances[1 - index]!.allowed } });
      expect(outside.isError).toBe(true);
      expect(JSON.stringify(outside.content)).toContain("outside locally approved roots");
      const cross = await clients[index]!.callTool({ name: "read",
        arguments: { workspace_id: workspaces[1 - index]!.workspace_id, path: "sample.txt" } });
      expect(cross.isError).toBe(true);
      const crossWrite = await clients[index]!.callTool({ name: "apply_patch",
        arguments: { workspace_id: workspaces[1 - index]!.workspace_id,
          patch: `*** Begin Patch\n*** Update File: sample.txt\n@@\n-${instances[1 - index]!.label}\n+cross-write\n*** End Patch` } });
      expect(crossWrite.isError).toBe(true);
      const crossScope = { workspace_id: workspaces[1 - index]!.workspace_id };
      expect((await workspaceClients[index]!.callTool({ name: "open_workspace",
        arguments: { path: instances[1 - index]!.allowed } })).isError).toBe(true);
      expect((await workspaceClients[index]!.callTool({ name: "read",
        arguments: { ...crossScope, path: "local.txt" } })).isError).toBe(true);
      expect((await workspaceClients[index]!.callTool({ name: "apply_patch",
        arguments: { ...crossScope, patch: "*** Begin Patch\n*** Delete File: local.txt\n*** End Patch" } })).isError).toBe(true);
      expect(readFileSync(join(instances[1 - index]!.allowed, "local.txt"), "utf8").trim()).toBe(instances[1 - index]!.label);
      expect(readFileSync(join(instances[1 - index]!.allowed, "sample.txt"), "utf8")).toBe(instances[1 - index]!.label);
    }
    // A live service descriptor from a different installation must never be
    // selected, even when it points to an otherwise working local endpoint.
    const firstDescriptor = join(instances[0]!.paths.serviceRuntime("chat"), "descriptor.json");
    const secondDescriptor = join(instances[1]!.paths.serviceRuntime("chat"), "descriptor.json");
    const original = readFileSync(firstDescriptor);
    try {
      writeFileSync(firstDescriptor, readFileSync(secondDescriptor));
      expect((await clients[0]!.listTools()).tools).toEqual([]);
      const denied = await clients[0]!.callTool({ name: "read",
        arguments: { workspace_id: workspaces[1]!.workspace_id, path: "sample.txt" } });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toContain("Tela Chat backend is unavailable");
    } finally { writeFileSync(firstDescriptor, original); }
    await instances[0]!.service.close(); stopped.add(instances[0]!.label);
    expect((await clients[0]!.listTools()).tools).toEqual([]);
    const available = await clients[1]!.callTool({ name: "read",
      arguments: { workspace_id: workspaces[1]!.workspace_id, path: "sample.txt" } });
    expect(available.isError).not.toBe(true);
    expect(JSON.stringify(available.content)).toContain("two");
    // Even a still-running local stdio connection cannot keep accessing a
    // service after its installation ownership was removed or replaced.
    rmSync(instances[1]!.paths.installManifest);
    expect((await clients[1]!.listTools()).tools).toEqual([]);
    writeOwnershipManifest(instances[1]!.paths.installManifest,
      createOwnershipManifest("test", new Date(), "replacement"));
    const replaced = await clients[1]!.callTool({ name: "read",
      arguments: { workspace_id: workspaces[1]!.workspace_id, path: "sample.txt" } });
    expect(replaced.isError).toBe(true);
    expect((await workspaceClients[1]!.callTool({ name: "read", arguments: { workspace_id: workspaces[1]!.workspace_id, path: "local.txt" } })).isError).toBe(true);
    expect(readFileSync(join(instances[1]!.allowed, "sample.txt"), "utf8")).toBe("two");
  } finally {
    await Promise.all(workspaceClients.map(client => client.close()));
    await Promise.all(clients.map(client => client.close()));
    await Promise.all(instances.filter(i => !stopped.has(i.label)).map(i => i.service.close()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("an uninstalled device cannot initialize local MCP or list any tools", () => {
  const home = mkdtempSync(join(tmpdir(), "tela-local-not-installed-"));
  try {
    const paths = resolveProductPaths({ platform: "darwin", home, environment: {} });
    expect(() => createDeviceLocalChatMcpServer(paths)).toThrow("Tela is not installed on this computer");
  } finally { rmSync(home, { recursive: true, force: true }); }
});


test("generated refresh adds no hooks and preserves custom plugin and MCP settings", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-plugin-refresh-"));
  try {
    const launcher = join(root, "tela"), { plugin } = prepareLocalChatPlugin(root, launcher);
    const path = join(plugin, ".codex-plugin/plugin.json");
    const next = JSON.parse(readFileSync(path, "utf8"));
    expect(next.interface.displayName).toBe("Tela Local");
    expect(next.mcpServers).toBe("./.mcp.json");
    const previous = { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "tela-local-chat", version: "0.0.3", description: "Device-local Tela Chat MCP" };
    expect(next.hooks).toBeUndefined();
    const mcpPath = join(plugin, ".mcp.json");
    const currentMcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    const previousMcp = structuredClone(currentMcp);
    previousMcp.mcpServers["tela-local-chat"].cwd = "${PLUGIN_ROOT}";
    writeFileSync(path, JSON.stringify(previous));
    writeFileSync(mcpPath, JSON.stringify(previousMcp));
    expect(refreshOwnedLocalChatPlugin(root, launcher)).toBe("updated");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(next);
    expect(JSON.parse(readFileSync(mcpPath, "utf8"))).toEqual(currentMcp);
    writeFileSync(path, JSON.stringify(previous)); // Interrupted after the MCP file replacement.
    expect(refreshOwnedLocalChatPlugin(root, launcher)).toBe("updated");
    expect(refreshOwnedLocalChatPlugin(root, launcher, "Tela Local (Fixture PC)")).toBe("updated");
    expect(JSON.parse(readFileSync(path, "utf8")).interface.displayName).toBe("Tela Local (Fixture PC)");
    expect(refreshOwnedLocalChatPlugin(root, launcher, "Tela Local (Fixture PC)")).toBe("current");
    expect(refreshOwnedLocalChatPlugin(root, launcher)).toBe("updated");
    const edited = JSON.stringify({ ...next, description: "user customization" });
    writeFileSync(path, edited);
    refreshOwnedLocalChatPlugin(root, launcher);
    expect(readFileSync(path, "utf8")).toBe(edited);
    writeFileSync(path, JSON.stringify(previous));
    const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    mcp.mcpServers["tela-local-chat"].args = ["custom-server"];
    writeFileSync(mcpPath, JSON.stringify(mcp));
    expect(refreshOwnedLocalChatPlugin(root, launcher)).toBe("customized");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(previous);
    expect(JSON.parse(readFileSync(mcpPath, "utf8"))).toEqual(mcp);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("real stdio Local MCP cancels only process_status wait observer and retrieves retained output", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-local-stdio-wait-"));
  const workspaceRoot = join(home, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, "stdio-wait.ts"), `
    console.log("stdio:out-1");
    setTimeout(() => {
      console.error("stdio:err-2");
      console.log("stdio:out-3");
    }, 320);
  `);
  const paths = resolveProductPaths({ home, environment: {} });
  const owned = createOwnershipManifest("test", new Date(), "local-stdio-wait");
  writeOwnershipManifest(paths.installManifest, owned);
  const tools = createChatToolRuntime({ allowedRoots: [workspaceRoot], stateRoot: join(home, "state") });
  const service = await startChatService({ bearerToken: "s".repeat(48), tools });
  writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), {
    version: 1, service: "chat", instanceId: service.instanceId, installId: owned.installId,
    pid: process.pid, endpoint: service.endpoint.href, bearerToken: service.bearerToken,
    startedAt: new Date().toISOString(),
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), "apps", "local-mcp", "src", "main.ts")],
    env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_RUNTIME_DIR: "" } as Record<string, string>,
  });
  const client = new Client({ name: "local-stdio-wait", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = (await client.listTools()).tools;
    expect(listed).toHaveLength(11);
    const opened = JSON.parse(((await client.callTool({ name: "open_workspace", arguments: { path: workspaceRoot } })).content as { text: string }[])[0]!.text) as { workspace_id: string };
    const operationId = randomUUID();
    const cmd = process.platform === "win32"
      ? `"${process.execPath}" stdio-wait.ts`
      : `'${process.execPath}' stdio-wait.ts`;
    const started = JSON.parse(((await client.callTool({
      name: "exec_command",
      arguments: { workspace_id: opened.workspace_id, cmd, operation_id: operationId, yield_time_ms: 0 },
    })).content as { text: string }[])[0]!.text) as { state: string; ioAvailable: boolean };
    expect(["starting", "running"]).toContain(started.state);
    expect(started.ioAvailable).toBe(false);

    const controller = new AbortController();
    const waiting = client.callTool(
      { name: "process_status", arguments: { workspace_id: opened.workspace_id, operation_id: operationId, wait_ms: 5000 } },
      undefined,
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 40);
    await expect(waiting).rejects.toThrow();

    const settled = JSON.parse(((await client.callTool({
      name: "process_status",
      arguments: { workspace_id: opened.workspace_id, operation_id: operationId, wait_ms: 5000, include_output: true },
    })).content as { text: string }[])[0]!.text) as { state: string; exitCode: number; outputStatus: string; output: string };
    expect(settled).toMatchObject({ state: "exited", exitCode: 0, outputStatus: "retained" });
    expect(settled.output).toContain("stdio:out-1");
    expect(settled.output).toContain("stdio:err-2");
    expect(settled.output).toContain("stdio:out-3");
  } finally {
    await client.close().catch(() => {});
    await service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("local-mcp emits state-transition diagnostics for startup, backend failures, and recovery", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-local-mcp-diag-"));
  const workspaceRoot = join(home, "workspace");
  mkdirSync(workspaceRoot);
  const paths = resolveProductPaths({ home, environment: {} });
  const events: StructuralDiagnosticEvent[] = [];
  const stopObserving = observeDiagnosticEvents(event => {
    if (event.event === "chatgpt_tela_service" && event.stage.startsWith("local_mcp_")) events.push(event);
  });
  let client: Client | undefined;
  let server: ReturnType<typeof createDeviceLocalChatMcpServer> | undefined;
  let service: Awaited<ReturnType<typeof startChatService>> | undefined;
  try {
    expect(() => createDeviceLocalChatMcpServer(paths)).toThrow("Tela is not installed");
    expect(events).toMatchObject([
      { stage: "local_mcp_backend_failed", transport: "local", mode: "full", reason_class: "not_installed" },
    ]);

    const owned = createOwnershipManifest("test", new Date(), "local-diag");
    writeOwnershipManifest(paths.installManifest, owned);
    server = createDeviceLocalChatMcpServer(paths, "files");
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "diag-client", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ stage: "local_mcp_started", transport: "local", mode: "files" });

    // Missing Chat service descriptor: repeated failures emit only once.
    expect((await client.callTool({ name: "open_workspace", arguments: { path: workspaceRoot } })).isError).toBe(true);
    expect((await client.callTool({ name: "open_workspace", arguments: { path: workspaceRoot } })).isError).toBe(true);
    expect(events.filter(e => e.stage === "local_mcp_backend_failed" && e.reason_class === "chat_service_missing")).toHaveLength(1);

    // Stale descriptor (mismatched installId): emits once on transition.
    writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), {
      version: 1, service: "chat", instanceId: "stale-instance", installId: "other-install",
      pid: process.pid, endpoint: "http://127.0.0.1:1/", bearerToken: "t".repeat(48), startedAt: new Date().toISOString(),
    });
    expect((await client.callTool({ name: "open_workspace", arguments: { path: workspaceRoot } })).isError).toBe(true);
    expect(events.filter(e => e.stage === "local_mcp_backend_failed" && e.reason_class === "stale_descriptor")).toHaveLength(1);

    // Connection refused (matching installId, closed endpoint): emits once on transition.
    const deadServer = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const deadEndpoint = deadServer.url.href;
    await deadServer.stop(true);
    writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), {
      version: 1, service: "chat", instanceId: "dead-instance", installId: owned.installId,
      pid: process.pid, endpoint: deadEndpoint, bearerToken: "t".repeat(48), startedAt: new Date().toISOString(),
    });
    expect((await client.callTool({ name: "open_workspace", arguments: { path: workspaceRoot } })).isError).toBe(true);
    expect(events.filter(e => e.stage === "local_mcp_backend_failed" && e.reason_class === "connection_refused")).toHaveLength(1);

    // Recovery once Chat service is up: emits recovered once, not on subsequent calls.
    const tools = createChatToolRuntime({ allowedRoots: [workspaceRoot], stateRoot: join(home, "state") });
    service = await startChatService({ bearerToken: "r".repeat(48), tools });
    writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), {
      version: 1, service: "chat", instanceId: service.instanceId, installId: owned.installId,
      pid: process.pid, endpoint: service.endpoint.href, bearerToken: service.bearerToken, startedAt: new Date().toISOString(),
    });
    expect((await client.callTool({ name: "open_workspace", arguments: { path: workspaceRoot } })).isError).not.toBe(true);
    expect((await client.callTool({ name: "open_workspace", arguments: { path: workspaceRoot } })).isError).not.toBe(true);
    expect(events.filter(e => e.stage === "local_mcp_backend_recovered")).toHaveLength(1);
  } finally {
    stopObserving?.();
    await client?.close().catch(() => {});
    await server?.close().catch(() => {});
    await service?.close();
    rmSync(home, { recursive: true, force: true });
  }
});
