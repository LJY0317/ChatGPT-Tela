import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createPublicMcpServer } from "./public-server";
import { startPublicGateway, probePublicMcp } from "./public-gateway";
import { readRemoteMcpAccessPolicy, remoteMcpToolAdmission, writeRemoteMcpAccessPolicy } from "./remote-mcp-access";

test("local persisted policy preserves the explicit legacy route and fails closed for invalid state", () => {
  const dir = mkdtempSync(join(tmpdir(), "tela-remote-policy-"));
  const path = join(dir, "policy.json");
  try {
    expect(readRemoteMcpAccessPolicy(path)).toBe("legacy-enabled");
    expect(readRemoteMcpAccessPolicy(path, true)).toBe("disabled");
    expect(remoteMcpToolAdmission(readRemoteMcpAccessPolicy(path, true), true)).toBe("blocked");
    expect(remoteMcpToolAdmission("legacy-enabled", false)).toBe("blocked");
    expect(remoteMcpToolAdmission("legacy-enabled", true)).toBe("allowed");
    writeRemoteMcpAccessPolicy(path, false);
    expect(readRemoteMcpAccessPolicy(path)).toBe("disabled");
    expect(remoteMcpToolAdmission("disabled", true)).toBe("blocked");
    writeRemoteMcpAccessPolicy(path, true);
    expect(readRemoteMcpAccessPolicy(path)).toBe("enabled");
    expect(readRemoteMcpAccessPolicy(path, true)).toBe("enabled");
    expect(remoteMcpToolAdmission("enabled", false)).toBe("blocked");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    for (const invalid of ["{}", "not-json", '{"version":1,"enabled":1}', '{"version":1,"enabled":true,"extra":true}', " ".repeat(257)]) {
      writeFileSync(path, invalid);
      expect(readRemoteMcpAccessPolicy(path)).toBe("invalid");
      expect(remoteMcpToolAdmission("invalid", true)).toBe("blocked");
    }
    rmSync(path);
    if (process.platform !== "win32") {
      const target = join(dir, "target");
      writeFileSync(target, '{"version":1,"enabled":true}');
      symlinkSync(target, path);
      expect(readRemoteMcpAccessPolicy(path)).toBe("invalid");
      expect(() => writeRemoteMcpAccessPolicy(path, false)).toThrow("unsafe");
      expect(readFileSync(target, "utf8")).toBe('{"version":1,"enabled":true}');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("remote policy gates every tool call in existing sessions while local MCP remains usable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tela-remote-session-"));
    const path = join(dir, "policy.json");
    writeRemoteMcpAccessPolicy(path, false);
    let chatCalls = 0;
    let holdChat: (() => Promise<void>) | undefined;
    const chat = {
      async inventory() {
        return [{
          capability: "read",
          description: "Read fixture",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          semantics: { version: 1 as const, authority: "chat_service" as const, effect: "read" as const, scope: "workspace" as const,
            replay: "observe_again" as const, verification: "bounded_result" as const, maturity: "implemented" as const },
        }];
      },
      async call(capability: string) { chatCalls++; if (holdChat) await holdChat(); return { capability }; },
    };
    const config = { publicUrl: "https://example.test/mcp", localPort: 0, allowUnauthenticatedPublicEndpoint: true };
    const gateway = await startPublicGateway({ chat, config,
      admitRemoteTools: () => remoteMcpToolAdmission(readRemoteMcpAccessPolicy(path), true) === "allowed",
      exposure: local => ({
        kind: "fixture",
        async prepare() { return { kind: "https" as const, url: new URL(config.publicUrl), authentication: { kind: "none" as const } }; },
        async verify() { return { ready: true }; },
        async stop() {},
      }),
    });
    const remote = new Client({ name: "remote-policy-fixture", version: "1" });
    const local = new Client({ name: "local-policy-fixture", version: "1" });
    const localServer = createPublicMcpServer({ transport: "local", chat });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const remoteChat = () => remote.callTool({ name: "read", arguments: {} });
    try {
      await remote.connect(new StreamableHTTPClientTransport(gateway.publicMcp.local.endpointUrl) as unknown as Transport);
      await localServer.connect(serverTransport); await local.connect(clientTransport);
      expect((await remote.listTools()).tools.length).toBeGreaterThan(0);
      expect((await remoteChat()).isError).toBe(true);
      expect(chatCalls).toBe(0);

      const localResult = await local.callTool({ name: "read", arguments: {} });
      expect(localResult.isError).not.toBe(true);
      expect(chatCalls).toBe(1);
      writeRemoteMcpAccessPolicy(path, true);
      expect((await remoteChat()).isError).not.toBe(true);
      expect(chatCalls).toBe(2);
      writeRemoteMcpAccessPolicy(path, false);
      expect((await remoteChat()).isError).toBe(true);
      writeFileSync(path, "invalid");
      expect((await remoteChat()).isError).toBe(true);
      expect(chatCalls).toBe(2);

      // A pause admits no new work, but it is not a cancellation of a call
      // already accepted by the backend.
      writeRemoteMcpAccessPolicy(path, true);
      let signalEntered!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { signalEntered = resolve; });
      const pending = new Promise<void>(resolve => { release = resolve; });
      holdChat = async () => { signalEntered(); await pending; };
      const accepted = remoteChat();
      let drained = false;
      let drain: Promise<void> | undefined;
      try {
        await entered;
        writeRemoteMcpAccessPolicy(path, false);
        expect((await remoteChat()).isError).toBe(true);
        expect(chatCalls).toBe(3);
        drain = gateway.drain().then(() => { drained = true; });
        // A concurrent enable does not revive an already draining listener.
        writeRemoteMcpAccessPolicy(path, true);
        const refused = await fetch(gateway.publicMcp.local.endpointUrl, { method: "POST", body: "{}" });
        expect(refused.status).toBe(503);
        expect(drained).toBe(false);
      } finally { release(); }
      expect((await accepted).isError).not.toBe(true);
      await drain;
      expect(drained).toBe(true);
      expect(chatCalls).toBe(3);
      const localStillWorks = await local.callTool({ name: "read", arguments: {} });
      expect(localStillWorks.isError).not.toBe(true);
      expect(chatCalls).toBe(4);
      await remote.close();
      await gateway.close();
      await expect(fetch(gateway.publicMcp.local.endpointUrl)).rejects.toThrow();
    } finally {
      await remote.close(); await local.close(); await localServer.close(); await gateway.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
