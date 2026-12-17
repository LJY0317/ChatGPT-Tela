import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { RemoteOAuthAuthority } from "@tela/mcp";
import { chatCapabilityCatalog, TELA_CHAT_CAPABILITIES } from "@tela/chat-service";
import { STANDARD_CHAT_TOOL_CAPABILITIES } from "@tela/service-protocol";
import { createPublicMcpServer } from "./public-server";
import { probePublicMcp, startPublicGateway } from "./public-gateway";

const endpoint = new URL("https://fixture.invalid/tela");
const catalog = chatCapabilityCatalog(TELA_CHAT_CAPABILITIES);
const names = STANDARD_CHAT_TOOL_CAPABILITIES.map(name => name).sort();
const config = { publicUrl: endpoint.href, localPort: 0, allowUnauthenticatedPublicEndpoint: true };

test("the default /tela route and local server expose identical named tools; no legacy dispatch", async () => {
  const calls: string[] = [];
  let allowed = true, stopped = false;
  const chat = {
    inventory: async () => catalog,
    async call(capability: string) { calls.push(capability); return { capability }; },
  };
  const gateway = await startPublicGateway({
    chat, config, admitRemoteTools: () => allowed,
    exposure: local => ({
      kind: "fixture",
      async prepare() { return { kind: "https" as const, url: endpoint, authentication: { kind: "none" as const } }; },
      verify: async () => probePublicMcp(new URL("/tela", local.endpointUrl)),
      async stop() { stopped = true; },
    }),
  });
  const localServer = createPublicMcpServer({ chat, transport: "local" });
  const local = new Client({ name: "local-fixture", version: "1" });
  const remote = new Client({ name: "remote-fixture", version: "1" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const url = new URL("/tela", gateway.publicMcp.local.endpointUrl);
  try {
    expect(gateway.status).toEqual({ exposureKind: "fixture", publicEndpoint: endpoint.href });
    const methods: string[] = [];
    expect(await probePublicMcp(endpoint, AbortSignal.timeout(2000), async (target, init) => {
      expect(String(target)).toBe(endpoint.href);
      methods.push(init?.method ?? "GET");
      return fetch(url, init);
    }, true)).toEqual({ ready: true, chatTools: "verified", capabilityCount: 11 });
    expect(methods).toContain("POST");
    expect(methods).toContain("DELETE");
    expect(gateway.publicMcp.local.activeSessionCount).toBe(0);
    for (const query of ["tela-tools=direct", "tela-tools=bridge", "tela-tools=workspace", "tela-tools=local-compat", "tela-tools=", "tela-tools=direct&tela-tools=bridge"]) {
      const rejected = await fetch(new URL(`?${query}`, url), { method: "POST" });
      expect(rejected.status).toBe(400);
      expect((await rejected.json()).error.message).toContain("selector is retired");
    }
    expect(gateway.publicMcp.local.activeSessionCount).toBe(0);
    await remote.connect(new StreamableHTTPClientTransport(url) as unknown as Transport);
    await localServer.connect(serverSide);
    await local.connect(clientSide);
    const tools = (await remote.listTools()).tools;
    expect(tools.map(tool => tool.name).sort()).toEqual(names);
    expect((await local.listTools()).tools).toEqual(tools);
    expect(local.getServerVersion()?.name).toBe("tela-local");
    expect(remote.getServerVersion()?.name).toBe("tela-remote");
    for (const name of ["open_workspace", "show_changes"]) {
      expect(tools.find(tool => tool.name === name)?.annotations).toMatchObject({
        readOnlyHint: false, destructiveHint: false, idempotentHint: false,
      });
    }
    const resource = tools.find(tool => tool.name === "show_changes")?._meta?.ui;
    expect(resource).toBeDefined();
    const resources = (await remote.listResources()).resources;
    expect(resources).toHaveLength(1);
    expect(resource).toEqual({ resourceUri: resources[0]!.uri });
    expect((await remote.readResource({ uri: resources[0]!.uri })).contents).toHaveLength(1);
    for (const name of ["tela_chat_read", "tela_chat_open_workspace", "chatgpt_tela_chat_capability_call", "chatgpt_tela_chat_capability_inventory",
      "chatgpt_tela_codex_tool_call", "goal_control_call", "import_file", "tela_private_codex_tool_call", "tela_private_codex_tool_inventory"]) {
      expect((await remote.callTool({ name, arguments: {} })).isError).toBe(true);
    }
    expect((await local.callTool({ name: "tela_chat_read", arguments: {} })).isError).toBe(true);
    expect(calls).toEqual([]);
    const request = { name: "read", arguments: { workspace_id: "fixture", path: "README.md" } };
    expect((await remote.callTool(request)).isError).not.toBe(true);
    allowed = false;
    expect((await remote.callTool(request)).isError).toBe(true);
    expect((await local.callTool(request)).isError).not.toBe(true);
    expect(calls).toEqual(["read", "read"]);
    await gateway.drain();
  } finally {
    await remote.close(); await local.close(); await localServer.close(); await gateway.close();
  }
  expect(stopped).toBe(true);
});

test("probe distinguishes transport startup from available Chat tools without invoking a tool", async () => {
  let mode: "empty" | "valid" | "unavailable" | "partial" = "empty";
  let calls = 0;
  const gateway = await startPublicGateway({
    config,
    chat: {
      async inventory() {
        if (mode === "unavailable") throw Error("fixture unavailable");
        return mode === "valid" ? catalog : mode === "partial" ? catalog.slice(0, 1) : [];
      },
      async call() { calls++; throw Error("probe must not invoke tools"); },
    },
    exposure: local => ({
      kind: "fixture",
      async prepare() { return { kind: "https" as const, url: endpoint, authentication: { kind: "none" as const } }; },
      verify: async () => probePublicMcp(local.endpointUrl), async stop() {},
    }),
  });
  try {
    const url = new URL("/tela", gateway.publicMcp.local.endpointUrl);
    expect(await probePublicMcp(url)).toEqual({ ready: true, chatTools: "unavailable", capabilityCount: 0 });
    const inspect = () => probePublicMcp(url, AbortSignal.timeout(2000), undefined, true);
    expect(await inspect()).toMatchObject({ ready: false, chatTools: "unavailable" });
    mode = "partial";
    expect(await inspect()).toMatchObject({ ready: false, chatTools: "unavailable" });
    mode = "unavailable";
    expect(await inspect()).toMatchObject({ ready: false, chatTools: "unavailable" });
    mode = "valid";
    expect(await inspect()).toEqual({ ready: true, chatTools: "verified", capabilityCount: 11 });
    expect(calls).toBe(0);
  } finally { await gateway.close(); }
});

test("OAuth default /tela exposes eleven tools and internal probe cannot invoke them", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-gateway-oauth-"));
  const authority = new RemoteOAuthAuthority({ publicUrl: endpoint, statePath: join(root, "oauth.json") });
  let calls = 0;
  const gateway = await startPublicGateway({
    chat: { inventory: async () => catalog, async call() { calls++; return {}; } },
    config: { ...config, allowUnauthenticatedPublicEndpoint: false }, oauth: authority,
    exposure: local => ({
      kind: "oauth-fixture",
      prepare: async () => ({ kind: "https" as const, url: endpoint, authentication: { kind: "oauth" as const } }),
      verify: async () => {
        const routedFetch = (url: string | URL, init?: RequestInit) => fetch(new URL(new URL(url).pathname, local.endpointUrl), init);
        expect(await authority.verifyDiscovery(endpoint, undefined, routedFetch)).toBe(true);
        return probePublicMcp(endpoint, undefined, authority.probeFetch(endpoint, routedFetch), true);
      },
      async stop() {},
    }),
  });
  const url = new URL("/tela", gateway.publicMcp.local.endpointUrl);
  const client = new Client({ name: "oauth-probe", version: "1" });
  try {
    expect((await fetch(url, { method: "HEAD" })).status).toBe(401);
    const retired = await fetch(new URL("?tela-tools=direct", url), { method: "POST", headers: { origin: "https://gemini.google.com" } });
    expect(retired.status).toBe(400);
    expect(retired.headers.get("access-control-allow-origin")).toBe("*");
    expect((await retired.json()).error.message).toContain("selector is retired");
    // A hosted client that sends its own Origin still gets the OAuth challenge.
    const hosted = await fetch(url, { method: "POST", headers: { origin: "https://gemini.google.com",
      "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
    expect(hosted.status).toBe(401);
    expect(hosted.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(hosted.headers.get("www-authenticate")).not.toContain("invalid_token");
    expect((await hosted.json()).error).toBe("unauthorized");
    // Its web page reads discovery cross-origin, as the MCP SDK auth router allows.
    const discovery = await fetch(new URL("/.well-known/oauth-protected-resource/tela", url), { headers: { origin: "https://gemini.google.com" } });
    expect(discovery.headers.get("access-control-allow-origin")).toBe("*");
    const preflight = await fetch(new URL("/tela-oauth/register", url), { method: "OPTIONS", headers: { origin: "https://gemini.google.com", "access-control-request-method": "POST" } });
    expect(preflight.status).toBe(204);
    await client.connect(new StreamableHTTPClientTransport(url, { fetch: authority.probeFetch(url) }) as unknown as Transport);
    const listed = await client.listTools();
    expect(listed.tools.map(tool => tool.name).sort()).toEqual(names);
    for (const tool of listed.tools) expect(tool._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: ["tela"] }]);
    await expect(client.callTool({ name: "open_workspace", arguments: { path: "/" } })).rejects.toThrow();
    expect(calls).toBe(0);
  } finally { await client.close().catch(() => {}); await gateway.close(); rmSync(root, { recursive: true, force: true }); }
});
