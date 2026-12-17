import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server as NodeHttpServer } from "node:http";
import { observeDiagnosticEvents, diagnosticFingerprint } from "@tela/core";
import { startCustomMcpHttpServer } from "./http-server";

test("MCP shutdown retains a failed owned session close and settles only the remaining resource", async () => {
  let serverCloseAttempts = 0;
  const server = await startCustomMcpHttpServer({ label: "partial-cleanup-fixture",
    createServer() {
      const mcp = new McpServer({ name: "shutdown-fixture", version: "1" }, { capabilities: {} });
      const originalClose = mcp.close.bind(mcp);
      mcp.close = async () => {
        serverCloseAttempts++;
        if (serverCloseAttempts === 1) throw Error("owned MCP session close failed");
        await originalClose();
      };
      return mcp;
    },
  });
  const transport = new StreamableHTTPClientTransport(server.endpointUrl, {
    requestInit: { headers: { authorization: `Bearer ${server.bearerToken}` } },
  });
  const client = new Client({ name: "shutdown-fixture", version: "1" }, { capabilities: {} });
  try {
    await client.connect(transport as unknown as Transport);
    expect(server.activeSessionCount).toBe(1);
    await expect(server.stop()).rejects.toThrow("MCP HTTP cleanup failed");
    expect(server.activeSessionCount).toBe(1);
    await server.stop();
    await server.stop();
    expect(server.activeSessionCount).toBe(0);
    expect(serverCloseAttempts).toBe(2);
  } finally {
    await client.close().catch(() => {});
    await server.stop().catch(() => {});
  }
});

test("idle MCP cleanup failure is reported and remains retryable on shutdown", async () => {
  let closeAttempts = 0;
  const diagnostics: Record<string, string | number | boolean>[] = [];
  const stopObserving = observeDiagnosticEvents(row => diagnostics.push(row));
  const server = await startCustomMcpHttpServer({
    label: "idle-cleanup-fixture",
    sessionIdleTimeoutMs: 20,
    createServer() {
      const mcp = new McpServer({ name: "idle-cleanup-fixture", version: "1" }, { capabilities: {} });
      const originalClose = mcp.close.bind(mcp);
      mcp.close = async () => {
        if (++closeAttempts === 1) throw new Error("idle MCP cleanup failed");
        await originalClose();
      };
      return mcp;
    },
  });
  try {
    const response = await fetch(server.endpointUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${server.bearerToken}`, "content-type": "application/json",
        accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "idle-fixture", version: "1" },
      } }),
    });
    expect(response.status).toBe(200);
    await response.text();
    for (let index = 0; index < 40 && !diagnostics.some(row => row.stage === "mcp_session_close_failed"); index++) {
      await Bun.sleep(10);
    }
    expect(closeAttempts).toBe(1);
    expect(diagnostics.some(row => row.stage === "mcp_session_close_failed")).toBe(true);
    expect(server.activeSessionCount).toBe(1);
    const closed = await fetch(server.endpointUrl, {
      method: "POST", headers: { authorization: `Bearer ${server.bearerToken}`, "content-type": "application/json",
        accept: "application/json, text/event-stream", "mcp-session-id": response.headers.get("mcp-session-id")! },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(closed.status).toBe(404);
    expect(diagnostics.find(row => row.reason_class === "unknown_connection")).toMatchObject({
      entry_class: "closed", connection_observed: false, http_status: 404,
    });
    await server.stop();
    expect(server.activeSessionCount).toBe(0);
  } finally {
    stopObserving?.();
    await server.stop().catch(() => {});
  }
});

test("MCP listener close failure remains retryable without readmitting requests", async () => {
  const server = await startCustomMcpHttpServer({ label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }, { capabilities: { tools: {} } }), });
  const original = NodeHttpServer.prototype.close;
  let closeAttempts = 0;
  try {
    NodeHttpServer.prototype.close = function (...args: Parameters<typeof original>) {
      closeAttempts++;
      if (closeAttempts === 1) {
        const callback = args[0];
        queueMicrotask(() => callback?.(new Error("MCP listener close failed")));
        return this;
      }
      return original.apply(this, args);
    };
    await expect(server.stop()).rejects.toThrow("MCP HTTP cleanup failed");
    const refusal = await fetch(server.endpointUrl, {
      method: "POST", headers: { authorization: `Bearer ${server.bearerToken}` },
    }).catch(() => undefined);
    if (refusal) expect(refusal.status).toBe(503);
    await server.stop();
    await server.stop();
    expect(closeAttempts).toBe(2);
    const rebound = await startCustomMcpHttpServer({ label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }, { capabilities: { tools: {} } }), port: server.port });
    try { expect(rebound.port).toBe(server.port); }
    finally { await rebound.stop(); }
  } finally {
    NodeHttpServer.prototype.close = original;
    await server.stop().catch(() => {});
  }
});

test("pre-session rejection identifies the MCP boundary without invoking or retaining private arguments", async () => {
  const rows: Record<string, string | number | boolean>[] = [];
  const stop = observeDiagnosticEvents(row => rows.push(row));
  const server = await startCustomMcpHttpServer({ label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }, { capabilities: { tools: {} } }), });
  const headers = { authorization: `Bearer ${server.bearerToken}`, "content-type": "application/json",
    accept: "application/json, text/event-stream" };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 101, method: "tools/call", params: {
    name: "read", arguments: { path: "private-credential" },
    _meta: { "openai/session": "private-client-scope", "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } });
  try {
    const missing = await fetch(server.endpointUrl, { method: "POST", headers: { ...headers, "mcp-protocol-version": "2026-07-28" }, body });
    expect(missing.status).toBe(400);
    expect(rows.find(row => row.stage === "mcp_rpc_received")).toMatchObject({
      method_class: "tools_call", kind: "chat_call", connection_observed: false,
      rpc_fingerprint: diagnosticFingerprint("101"), scope_fingerprint: diagnosticFingerprint("private-client-scope"),
      protocol_year: 2026, protocol_month: 7, protocol_day: 28 });
    expect(rows.find(row => row.reason_class === "missing_connection")).toMatchObject({
      http_status: 400, connection_header_present: false, protocol_header_present: true });
    const unknown = await fetch(server.endpointUrl, { method: "POST", headers: { ...headers, "mcp-session-id": "private-unknown" }, body });
    expect(unknown.status).toBe(404);
    expect(rows.find(row => row.reason_class === "unknown_connection")).toMatchObject({
      http_status: 404, connection_header_present: true, entry_class: "missing" });
    const invalid = await fetch(server.endpointUrl, { method: "POST", headers, body: "{" });
    expect(invalid.status).toBe(400);
    expect(rows.some(row => row.reason_class === "invalid_json")).toBe(true);
    expect(server.activeSessionCount).toBe(0);
    expect(JSON.stringify(rows)).not.toMatch(/private-credential|private-client-scope|private-unknown/);
  } finally { stop?.(); await server.stop(); }
});

describe("custom MCP Streamable HTTP server", () => {

  test("rejects unauthenticated and browser-origin requests before MCP session work", async () => {
    const server = await startCustomMcpHttpServer({ label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }, { capabilities: { tools: {} } }), });
    try {
      const noAuth = await fetch(server.endpointUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(noAuth.status).toBe(401);

      const browser = await fetch(server.endpointUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${server.bearerToken}`,
          origin: "https://example.com",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(browser.status).toBe(403);
      expect(server.activeSessionCount).toBe(0);
    } finally {
      await server.stop();
    }
  });

  test("supports an explicitly unauthenticated loopback listener for an auth-owning exposure layer", async () => {
    const server = await startCustomMcpHttpServer({ label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }, { capabilities: { tools: {} } }),
      authentication: { kind: "none" },
    });
    try {
      expect(server.authentication).toBe("none");
      expect(server.bearerToken).toBeUndefined();
      expect(server.endpointUrl.hostname).toBe("127.0.0.1");
    } finally {
      await server.stop();
    }
  });

  test("reclaims the oldest idle MCP session instead of permanently exhausting capacity", async () => {
    const server = await startCustomMcpHttpServer({ label: "fixture", createServer: () => {
      const mcp = new McpServer({ name: "fixture", version: "1" });
      for (const name of ["fixture_one", "fixture_two"]) {
        mcp.registerTool(name, { description: "Fixture tool" }, async () => ({ content: [{ type: "text", text: "ok" }] }));
      }
      return mcp;
    },
      maxSessions: 1,
      sessionIdleTimeoutMs: 60_000,
    });
    const firstTransport = new StreamableHTTPClientTransport(server.endpointUrl, {
      requestInit: { headers: { authorization: `Bearer ${server.bearerToken}` } },
    });
    const first = new Client({ name: "chatgpt-tela-capacity-first", version: "0.0.0" }, { capabilities: {} });
    const secondTransport = new StreamableHTTPClientTransport(server.endpointUrl, {
      requestInit: { headers: { authorization: `Bearer ${server.bearerToken}` } },
    });
    const second = new Client({ name: "chatgpt-tela-capacity-second", version: "0.0.0" }, { capabilities: {} });
    try {
      await first.connect(firstTransport as unknown as Transport);
      expect(server.activeSessionCount).toBe(1);

      await second.connect(secondTransport as unknown as Transport);
      expect(server.activeSessionCount).toBe(1);
      expect((await second.listTools()).tools.length).toBe(2);
      await expect(first.listTools()).rejects.toThrow();
    } finally {
      await first.close().catch(() => {});
      await second.close().catch(() => {});
      await server.stop();
    }
  });

  test("expires an abandoned idle MCP session without polling", async () => {
    const server = await startCustomMcpHttpServer({ label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }, { capabilities: { tools: {} } }),
      maxSessions: 1,
      sessionIdleTimeoutMs: 20,
    });
    try {
      // Abandon after initialization: a full SDK connect sends another request,
      // which can legitimately arrive after this deliberately short idle expiry.
      const response = await fetch(server.endpointUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${server.bearerToken}`, "content-type": "application/json",
          accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
          protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "idle-expiry", version: "1" },
        } }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("mcp-session-id")).toBeTruthy();
      await response.text();
      for (let index = 0; index < 50 && server.activeSessionCount !== 0; index += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(server.activeSessionCount).toBe(0);
    } finally {
      await server.stop();
    }
  });
});
