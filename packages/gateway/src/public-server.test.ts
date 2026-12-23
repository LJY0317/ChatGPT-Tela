import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { observeDiagnosticEvents, type StructuralDiagnosticEvent } from "@tela/core";
import { LocalChatPermissionError, type ChatCapabilityContract } from "@tela/service-protocol";
import { createPublicMcpServer } from "./public-server";
import {
  CHATGPT_TELA_REVIEW_RESOURCE_MIME_TYPE,
  CHATGPT_TELA_REVIEW_RESOURCE_URI,
} from "./review-widget";

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as unknown;
  if (!Array.isArray(content) || content.length !== 1) throw new Error("expected one MCP text content item");
  const item = content[0] as { type?: unknown; text?: unknown };
  if (item.type !== "text" || typeof item.text !== "string") throw new Error("expected MCP text content");
  return item.text;
}

test("local ordinary MCP tools follow runtime capabilities and share the original result dispatcher", async () => {
  const schema = { type: "object" as const, properties: { workspace_id: { type: "string" } },
    required: ["workspace_id"], additionalProperties: false };
  const contract = (capability: string, effect: NonNullable<ChatCapabilityContract["semantics"]>["effect"]): ChatCapabilityContract => ({
    capability, description: "Fixture " + capability, inputSchema: schema,
    semantics: { version: 1, authority: "chat_service", effect, scope: "workspace",
      replay: "observe_again", verification: "bounded_result", maturity: "implemented" },
  });
  let catalog = [contract("read", "read"), contract("show_changes", "service_state")];
  const calls: string[] = [];
  const server = createPublicMcpServer({ transport: "local", chat: {
    inventory(query = "") { return catalog.filter(row => row.capability.includes(query)); },
    async call(capability, args) {
      if (!catalog.some(row => row.capability === capability)) throw Error("Capability no longer available");
      calls.push(capability);
      return { capability, args };
    },
  } });
  const [s, c] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "local-capability-parity", version: "1" });
  try {
    await server.connect(s); await client.connect(c);
    const list = async () => (await client.listTools()).tools;
    expect(client.getServerVersion()).toMatchObject({ name: "tela-local", title: "Tela Local" });
    const args = { workspace_id: "fixture" };
    const invoke = (capability: string) => client.callTool({ name: capability, arguments: args });
    expect((await list()).map(t => t.name).sort()).toEqual([
      "read", "show_changes",
    ].sort());
    expect((await invoke("show_changes"))._meta).toMatchObject({ ui: { resourceUri: CHATGPT_TELA_REVIEW_RESOURCE_URI } });
    expect((await client.callTool({ name: "chatgpt_tela_chat_capability_call", arguments: { capability: "read", arguments: args } })).isError).toBe(true);
    catalog.push(contract("apply_patch", "workspace_write"), contract("future_runtime_tool", "workspace_write"));
    const listed = await list();
    const patch = listed.find(t => t.name === "apply_patch");
    expect(patch?.inputSchema).toEqual(schema);
    expect(patch?.annotations?.destructiveHint).toBe(true);
    expect(listed.some(t => t.name === "future_runtime_tool")).toBe(false);
    expect((await invoke("apply_patch")).isError).not.toBe(true);
    expect((await invoke("future_runtime_tool")).isError).toBe(true);
    const before = calls.length;
    expect((await client.callTool({ name: "apply_patch", arguments: { ...args, extra: true } })).isError).toBe(true);
    expect(calls).toHaveLength(before);
    catalog = catalog.filter(row => row.capability !== "apply_patch");
    expect((await invoke("apply_patch")).isError).toBe(true);
    expect((await list()).some(t => t.name === "apply_patch")).toBe(false);
    expect((await invoke("apply_patch")).isError).toBe(true);
    expect((await client.callTool({ name: "chatgpt_tela_codex_tool_call", arguments: {} })).isError).toBe(true);
  } finally { await client.close(); await server.close(); }
});

test("single-file MCP reads avoid the reserved outer content key without losing text", async () => {
  const receipt = { path: "sample.txt", startLine: 1, endLine: 2, totalLines: 3, hasMore: true, content: "1: one\n2: two" };
  const schema = { type: "object" as const, properties: {} };
  const contracts: ChatCapabilityContract[] = ["read", "read_many"].map(capability => ({
    capability, description: capability, inputSchema: schema, semantics: {
      version: 1, authority: "chat_service", effect: "read", scope: "workspace",
      replay: "observe_again", verification: "bounded_result", maturity: "implemented",
    },
  }));
  const chat = { inventory: async () => contracts,
    async call(capability: string) {
      return capability === "read_many" ? [{ ...receipt, status: "ok" }] : receipt;
    },
  };
  for (const deviceLocalDiscovery of [false, true]) {
    const server = createPublicMcpServer(deviceLocalDiscovery ? { chat, transport: "local" } : { chat, transport: "remote" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "read-projection", version: "1" });
    try {
      await server.connect(serverSide);
      await client.connect(clientSide);
      const result = await client.callTool({ name: "read", arguments: {} });
      const parsed = JSON.parse(text(result));
      expect(parsed.fileText).toBe(receipt.content);
      expect(parsed).not.toHaveProperty("content");
      expect(parsed).toMatchObject({ path: receipt.path, startLine: 1, endLine: 2, totalLines: 3, hasMore: true });
      const many = await client.callTool({ name: "read_many", arguments: {} });
      expect(JSON.parse(text(many))).toEqual([{ ...receipt, status: "ok" }]);
    } finally { await client.close(); await server.close(); }
  }
  expect(receipt.content).toBe("1: one\n2: two");
});

test("local direct tools refresh stale schemas before dispatch, never replay a backend call", async () => {
  let schema: ChatCapabilityContract["inputSchema"] = { type: "object" as const, properties: { old: { type: "string" } },
    required: ["old"], additionalProperties: false };
  let calls = 0, inventories = 0;
  let available = true;
  const server = createPublicMcpServer({ transport: "local", chat: {
    inventory() {
      inventories++;
      return available ? [{ capability: "apply_patch", description: "fixture", inputSchema: schema,
        semantics: { version: 1, authority: "chat_service", effect: "workspace_write", scope: "workspace",
          replay: "inspect_before_repeat", verification: "bounded_result", maturity: "implemented" } } as ChatCapabilityContract] : [];
    },
    async call(_capability, args) { calls++; if (calls === 2) throw Error("uncertain effect"); return args; },
  } });
  const [s, c] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "local-refresh", version: "1" });
  try {
    await server.connect(s); await client.connect(c);
    expect(client.getInstructions()).not.toContain("DevSpace");
    await client.listTools();
    schema = { type: "object", properties: { newer: { type: "string" } },
      required: ["newer"], additionalProperties: false };
    const invoke = (args: Record<string, unknown>) => client.callTool({ name: "apply_patch", arguments: args });
    expect(JSON.parse(text(await invoke({ newer: "works" })))).toEqual({ newer: "works" });
    expect(inventories).toBe(2); expect(calls).toBe(1);
    expect((await invoke({ newer: "uncertain" })).isError).toBe(true);
    expect(calls).toBe(2); expect(inventories).toBe(2);
    expect((await invoke({ old: "invalid" })).isError).toBe(true);
    expect(calls).toBe(2); expect(inventories).toBe(3);
    available = false;
    expect((await invoke({ old: "removed" })).isError).toBe(true);
    expect(calls).toBe(2);
  } finally { await client.close(); await server.close(); }
});

test("standard local view advertises direct read-only tools, never the mixed-effect router", async () => {
  const chat = {
    inventory: () => [
      { capability: "list_directory", description: "fixture", inputSchema: { type: "object" as const },
        semantics: { version: 1 as const, authority: "chat_service" as const, effect: "read" as const, scope: "workspace" as const,
          replay: "observe_again" as const, verification: "bounded_result" as const, maturity: "implemented" as const } },
      { capability: "list_worktrees", description: "removed from standard surface", inputSchema: { type: "object" as const },
        semantics: { version: 1 as const, authority: "chat_service" as const, effect: "read" as const, scope: "service" as const,
          replay: "observe_again" as const, verification: "bounded_result" as const, maturity: "implemented" as const } },
    ],
    async call(capability: string) { return { capability }; },
  };
  const server = createPublicMcpServer({ transport: "local", chat });
  const client = new Client({ name: "standard-local", version: "1" });
  const [s, c] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(s); await client.connect(c);
    const tools = (await client.listTools()).tools;
    expect(tools.map(t => t.name)).toEqual(["list_directory"]);
    expect(tools.every(t => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(client.getInstructions()).not.toContain("DevSpace");
    expect(client.getInstructions()).toContain("reuse its workspace_id");
    expect((await client.callTool({ name: "chatgpt_tela_chat_capability_call", arguments: { capability: "list_directory" } })).isError).toBe(true);
    expect((await client.callTool({ name: "list_worktrees", arguments: {} })).isError).toBe(true);
    expect(JSON.parse(text(await client.callTool({ name: "list_directory", arguments: {} })))).toEqual({ capability: "list_directory" });
  } finally { await client.close(); await server.close(); }
});

test("pre-dispatch rejections emit bounded reason_class without payloads or post-dispatch duplicates", async () => {
  const schema = { type: "object" as const, properties: { path: { type: "string" } },
    required: ["path"], additionalProperties: false };
  const contract: ChatCapabilityContract = {
    capability: "open_workspace", description: "fixture", inputSchema: schema,
    semantics: { version: 1, authority: "chat_service", effect: "service_state", scope: "approved_root",
      replay: "inspect_before_repeat", verification: "bounded_result", maturity: "implemented" },
  };
  let available = true;
  let denyLookup = false;
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(event => {
    if (event.event === "chatgpt_tela_mcp") events.push(event);
  });
  const server = createPublicMcpServer({
    transport: "remote",
    chat: {
      inventory: () => available ? [contract] : [],
      async resolveCapability(capability) {
        if (denyLookup) throw new LocalChatPermissionError("read-only");
        return available && capability === "open_workspace" ? contract : undefined;
      },
      async call() { throw new Error("post-dispatch backend error"); },
    },
  });
  const [s, c] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "pre-dispatch-diag", version: "1" });
  try {
    await server.connect(s); await client.connect(c);
    const secret = "/Users/private/secret-worktree";
    denyLookup = true;
    events.length = 0;
    expect((await client.callTool({ name: "open_workspace", arguments: { path: secret } })).isError).toBe(true);
    expect(events.map(e => ({ stage: e.stage, phase: e.phase, reason: e.reason_class }))).toEqual([
      { stage: "tool_pre_dispatch_rejected", phase: "capability_lookup", reason: "permission_rejected" },
    ]);

    denyLookup = false;
    available = false;
    events.length = 0;
    expect((await client.callTool({ name: "open_workspace", arguments: { path: secret } })).isError).toBe(true);
    expect(events.map(e => ({ stage: e.stage, phase: e.phase, reason: e.reason_class }))).toEqual([
      { stage: "tool_pre_dispatch_rejected", phase: "capability_lookup", reason: "unavailable" },
    ]);

    available = true;
    events.length = 0;
    expect((await client.callTool({ name: "open_workspace", arguments: { path: secret, extra: 1 } })).isError).toBe(true);
    expect(events.map(e => ({ stage: e.stage, phase: e.phase, reason: e.reason_class }))).toEqual([
      { stage: "tool_pre_dispatch_rejected", phase: "validation", reason: "input_rejected" },
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);

    // Counterexample: once dispatched, traceDiagnosticToolCall owns failure diagnostics without pre-dispatch duplicate.
    events.length = 0;
    expect((await client.callTool({ name: "open_workspace", arguments: { path: secret } })).isError).toBe(true);
    expect(events.some(e => e.stage === "tool_pre_dispatch_rejected")).toBe(false);
    expect(events.map(e => e.stage)).toEqual(["tool_started", "tool_failed", "tool_settled"]);
  } finally {
    stop?.();
    await client.close();
    await server.close();
  }
});
