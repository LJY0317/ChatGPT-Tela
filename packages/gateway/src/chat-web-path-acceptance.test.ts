import { registerTemporaryFixtureCleanup } from "../../../tests/support/temporary-fixtures";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { readDiagnosticTail } from "@tela/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createChatToolRuntime, startChatService } from "@tela/chat-service";
import {
  startCustomMcpHttpServer,
} from "@tela/mcp";
import { DynamicChatBackend } from "./dynamic-chat-backend";
import { startPublicGateway } from "./public-gateway";
import { createPublicMcpServer } from "./public-server";

function jsonContent(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const content = result.content as readonly { type: string; text?: string }[];
  expect(result.isError).not.toBe(true);
  expect(content).toHaveLength(1);
  expect(content[0]?.type).toBe("text");
  return JSON.parse(content[0]!.text!);
}

const removeFixture = registerTemporaryFixtureCleanup();

describe("Web Chat independent tool path acceptance", () => {
  test("public MCP reaches Chat workspace workspace effects through named tools, including after a Chat outage", async () => {
    const base = mkdtempSync(join(tmpdir(), "tela-web-chat-acceptance-"));
    const previousDiagnostics = process.env.TELA_DIAGNOSTIC_FILE;
    const diagnosticFile = join(base, "events.jsonl");
    process.env.TELA_DIAGNOSTIC_FILE = diagnosticFile;
    const root = join(base, "project");
    mkdirSync(root);
    writeFileSync(join(root, "AGENTS.md"), "project instruction receipt\n");
    writeFileSync(join(root, "README.md"), "before\n");
    const png = Buffer.from("89504e470d0a1a0a0000000049454e44ae426082", "hex");
    writeFileSync(join(root, "sample.png"), png);
    writeFileSync(join(root, "extensionless-capture"), png);
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "web-route.ts"), "export const webRoute = true;\n");

    const createTools = () => createChatToolRuntime({ allowedRoots: [root], stateRoot: join(base, "chat-state") });
    const tools = createTools();

    const token = "c".repeat(48);
    let chat = await startChatService({ bearerToken: token, tools });
    let currentToken = token;
    let chatAvailable = true;
    const backend = new DynamicChatBackend(() => chatAvailable ? {
      version: 1, service: "chat", instanceId: chat.instanceId,
      installId: "chat-web-acceptance", pid: process.pid, endpoint: chat.endpoint.href,
      bearerToken: currentToken, startedAt: new Date(0).toISOString(),
    } : undefined);
    const mcp = await startCustomMcpHttpServer({
      label: "web-chat-acceptance",
      createServer: () => createPublicMcpServer({ transport: "remote", chat: backend }),
    });
    const transport = new StreamableHTTPClientTransport(mcp.endpointUrl, {
      requestInit: { headers: { authorization: "Bearer " + mcp.bearerToken } },
    });
    const client = new Client({ name: "web-chat-acceptance", version: "1.0.0" }, { capabilities: {} });

    const call = (capability: string, arguments_: Record<string, unknown>) =>
      client.callTool({ name: capability, arguments: arguments_ });
    try {
      await client.connect(transport as unknown as Transport);
      expect((await client.listTools()).tools.map(item => item.name)).toEqual(expect.arrayContaining([
        "open_workspace", "apply_patch", "exec_command", "read", "list_directory", "search_text",
      ]));
      const workspace = jsonContent(await call("open_workspace", { path: root })) as {
        workspace_id: string; instructionRevision: string; instructions: { content: string }[];
      };
      expect(workspace.instructions.some(row => row.content === "project instruction receipt\n")).toBe(true);
      expect(jsonContent(await call("open_workspace", {
        path: root, known_instruction_revision: workspace.instructionRevision,
      }))).toMatchObject({ instructionsUnchanged: true, instructions: [] });
      expect(jsonContent(await call("search_text", {
        workspace_id: workspace.workspace_id, query: "webRoute", case_sensitive: true, max_results: 5,
      }))).toMatchObject({ matches: [{ path: "src/web-route.ts", line: 1 }], hasMore: false, scanComplete: true });
      jsonContent(await call("apply_patch", {
        workspace_id: workspace.workspace_id,
        patch: "*** Begin Patch\n*** Add File: notes.txt\n+created-through-chat\n*** End Patch",
      }));
      expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("created-through-chat\n");
      const readback = jsonContent(await call("read", {
        workspace_id: workspace.workspace_id, path: "notes.txt",
      })) as { fileText: string };
      expect(readback.fileText).toContain("created-through-chat");
      const rows = readFileSync(diagnosticFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const completedRead = rows.find(row => row.stage === "capability_call_complete" && row.capability === "read");
      const returned = rows.find(row => row.stage === "backend_call_complete" && row.kind === "object"
        && row.request_fingerprint === completedRead?.parent_fingerprint);
      const returnedRpc = returned?.rpc_fingerprint;
      const receivedRead = rows.find(row => row.stage === "mcp_rpc_received"
        && row.kind === "chat_call" && row.chat_action_class === "read"
        && row.rpc_fingerprint === returnedRpc);
      expect(receivedRead).toMatchObject({ connection_fingerprint: expect.any(String),
        rpc_fingerprint: returnedRpc });
      expect(returned).toMatchObject({ service: "chat", kind: "object", result_bytes: expect.any(Number),
        rpc_fingerprint: expect.any(String), request_fingerprint: expect.any(String) });
      expect(completedRead).toMatchObject({ result_kind: "object", result_present: true, result_empty: false,
          result_is_error: false, result_bytes: expect.any(Number) });
      expect(JSON.stringify(rows)).not.toContain("created-through-chat");

      const operationId = randomUUID();
      const command = process.platform === "win32"
        ? "echo command-complete > command.txt"
        : "printf command-complete > command.txt";
      const execution = jsonContent(await call("exec_command", {
        workspace_id: workspace.workspace_id, cmd: command, operation_id: operationId, yield_time_ms: 1000,
      })) as { state: string; sessionId: number };
      if (execution.state !== "exited") {
        jsonContent(await call("write_stdin", {
          workspace_id: workspace.workspace_id, session_id: execution.sessionId, chars: "", yield_time_ms: 1000,
        }));
      }
      expect(jsonContent(await call("process_status", {
        workspace_id: workspace.workspace_id, operation_id: operationId,
      }))).toMatchObject({ state: "exited", exitCode: 0 });
      expect(readFileSync(join(root, "command.txt"), "utf8")).toContain("command-complete");
      const delivered = readFileSync(diagnosticFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(delivered.find(row => row.stage === "mcp_rpc_emitted"
        && row.rpc_fingerprint === returnedRpc))
        .toMatchObject({ kind: "text", part_count: 1, text_part_count: 1,
          connection_fingerprint: receivedRead.connection_fingerprint,
          text_measurement_complete: true, text_bytes: Buffer.byteLength(JSON.stringify(readback)),
          body_bytes: expect.any(Number), result_bytes: expect.any(Number),
          error_result: false, delivery: "transport_send_returned" });
      expect(readDiagnosticTail(diagnosticFile).events.find(row => row.stage === "mcp_rpc_emitted"
        && row.rpc_fingerprint === returnedRpc)).toMatchObject({ kind: "text", part_count: 1,
          body_bytes: expect.any(Number), result_bytes: expect.any(Number) });

      chatAvailable = false;
      const unavailable = await call("read", { workspace_id: workspace.workspace_id, path: "notes.txt" });
      expect(unavailable.isError).toBe(true);
      const errorRows = readFileSync(diagnosticFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(errorRows.some(row => row.stage === "mcp_rpc_emitted" && row.error_result === true
        && row.kind === "text" && row.delivery === "transport_send_returned")).toBe(true);
      expect((await client.listTools()).tools).toEqual([]);
      chatAvailable = true;
      expect((await client.listTools()).tools.some(item => item.name === "read")).toBe(true);
      expect((jsonContent(await call("read", {
        workspace_id: workspace.workspace_id, path: "notes.txt",
      })) as { fileText: string }).fileText).toContain("created-through-chat");

      // A real Chat service restart changes its private endpoint and bearer,
      // while the public MCP client and its approved workspace remain usable.
      const previousInstanceId = chat.instanceId;
      await chat.close();
      // The descriptor still points at the stopped Chat process. A socket-level
      // failure must stay on the Chat route, even though a Native backend is
      // present in the same public MCP connection.
      const stoppedChat = await call("read", { workspace_id: workspace.workspace_id, path: "notes.txt" });
      expect(stoppedChat.isError).toBe(true);
      const restartedTools = createTools();

      currentToken = "d".repeat(48);
      chat = await startChatService({ bearerToken: currentToken, tools: restartedTools });
      expect(chat.instanceId).not.toBe(previousInstanceId);
      const recovered = jsonContent(await call("open_workspace", { path: root })) as { workspace_id: string };
      expect(recovered.workspace_id).toBe(workspace.workspace_id);
      // A restarted Chat service does not need a delivery registry to reuse a caller's retained result.
      expect(jsonContent(await call("open_workspace", {
        path: root, known_instruction_revision: workspace.instructionRevision,
      }))).toMatchObject({ instructionsUnchanged: true, instructions: [] });
      writeFileSync(join(root, "AGENTS.md"), "updated project instructions\n");
      const updated = jsonContent(await call("open_workspace", {
        path: root, known_instruction_revision: workspace.instructionRevision,
      })) as { instructionsUnchanged: boolean; instructions: { content: string }[] };
      expect(updated.instructionsUnchanged).toBe(false);
      expect(updated.instructions.some(row => row.content === "updated project instructions\n")).toBe(true);
      expect(jsonContent(await call("process_status", {
        workspace_id: recovered.workspace_id, operation_id: operationId,
      }))).toMatchObject({ state: "exited", exitCode: 0 });
    } finally {
      await client.close().catch(() => {});
      await mcp.stop();
      await chat.close();
      if (previousDiagnostics === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
      else process.env.TELA_DIAGNOSTIC_FILE = previousDiagnostics;
      removeFixture(base);
    }
  });

  test("Local and Remote transports expose identical 11-tool contracts and support noninteractive output retrieval and observer-only wait cancellation", async () => {
    const base = mkdtempSync(join(tmpdir(), "tela-local-remote-parity-"));
    const root = join(base, "project");
    mkdirSync(root);
    writeFileSync(join(root, "async-fixture.ts"), `
      import { writeFileSync } from "node:fs";
      const tag = process.argv[2] ?? "run";
      console.log(tag + ":stdout-1");
      setTimeout(() => {
        console.error(tag + ":stderr-2");
        console.log(tag + ":stdout-3");
        writeFileSync(tag + ".done", "ok");
      }, 320);
    `);
    const tools = createChatToolRuntime({ allowedRoots: [root], stateRoot: join(base, "chat-state") });
    const token = "p".repeat(48);
    const chat = await startChatService({ bearerToken: token, tools });
    const backend = new DynamicChatBackend(() => ({
      version: 1, service: "chat", instanceId: chat.instanceId,
      installId: "parity-test", pid: process.pid, endpoint: chat.endpoint.href,
      bearerToken: token, startedAt: new Date(0).toISOString(),
    }));
    const localServer = createPublicMcpServer({ transport: "local", chat: backend });
    const [localServerTransport, localClientTransport] = InMemoryTransport.createLinkedPair();
    const localClient = new Client({ name: "local-parity", version: "1.0.0" }, { capabilities: {} });
    const remoteGateway = await startPublicGateway({
      chat: backend,
      config: {
        publicUrl: "https://example.invalid/tela",
        localPort: 0,
        allowUnauthenticatedPublicEndpoint: true,
      },
      exposure: () => ({
        kind: "existing-https",
        async prepare() { return { kind: "https" as const, url: new URL("https://example.invalid/tela"), authentication: { kind: "none" as const } }; },
        async verify() { return { ready: true }; },
        async stop() {},
      }),
    });
    const remoteTransport = new StreamableHTTPClientTransport(remoteGateway.publicMcp.local.endpointUrl);
    const remoteClient = new Client({ name: "remote-parity", version: "1.0.0" }, { capabilities: {} });
    try {
      await localServer.connect(localServerTransport);
      await localClient.connect(localClientTransport);
      await remoteClient.connect(remoteTransport as unknown as Transport);

      // Exact schema, description, and annotation parity across Local and Remote.
      const localTools = (await localClient.listTools()).tools;
      const remoteTools = (await remoteClient.listTools()).tools;
      expect(localTools).toHaveLength(11);
      expect(remoteTools).toEqual(localTools);
      const byName = new Map(remoteTools.map(tool => [tool.name, tool]));
      expect(Object.keys((byName.get("open_workspace")!.inputSchema as { properties: Record<string, unknown> }).properties))
        .toEqual(expect.arrayContaining(["path", "mode", "base_ref", "known_instruction_revision"]));
      expect(Object.keys((byName.get("exec_command")!.inputSchema as { properties: Record<string, unknown> }).properties))
        .toEqual(expect.arrayContaining(["tty", "columns", "rows", "max_output_tokens"]));
      expect(Object.keys((byName.get("write_stdin")!.inputSchema as { properties: Record<string, unknown> }).properties))
        .toEqual(expect.arrayContaining(["columns", "rows", "max_output_tokens"]));
      expect(Object.keys((byName.get("process_status")!.inputSchema as { properties: Record<string, unknown> }).properties))
        .toEqual(expect.arrayContaining(["workspace_id", "operation_id", "include_output", "max_output_tokens", "wait_ms"]));
      expect(localClient.getInstructions()).toBe(remoteClient.getInstructions());
      expect(localClient.getInstructions()).toContain("prefer Tela Local");
      expect(localClient.getInstructions()).toContain("ioAvailable=false");
      expect(byName.get("open_workspace")!.description!.split(". ")[0]).toContain("local folder on the host");
      expect(byName.get("exec_command")!.description!.split(". ")[0]).toContain("Xcode/xcrun");

      for (const [label, client] of [["local", localClient], ["remote", remoteClient]] as const) {
        const workspace = jsonContent(await client.callTool({ name: "open_workspace", arguments: { path: root } })) as { workspace_id: string };
        const operationId = randomUUID();
        const cmd = process.platform === "win32"
          ? `"${process.execPath}" async-fixture.ts ${label}`
          : `'${process.execPath}' async-fixture.ts ${label}`;
        const started = jsonContent(await client.callTool({
          name: "exec_command",
          arguments: { workspace_id: workspace.workspace_id, cmd, operation_id: operationId, yield_time_ms: 0 },
        })) as { state: string; ioAvailable: boolean; nextAction: string };
        expect(["starting", "running"]).toContain(started.state);
        expect(started.ioAvailable).toBe(false);
        expect(started.nextAction).toContain("write_stdin");

        // Cancelling a bounded process_status wait aborts only the observer on this transport.
        const controller = new AbortController();
        const waiting = client.callTool(
          { name: "process_status", arguments: { workspace_id: workspace.workspace_id, operation_id: operationId, wait_ms: 5000 } },
          undefined,
          { signal: controller.signal },
        );
        setTimeout(() => controller.abort(), 40);
        await expect(waiting).rejects.toThrow();

        // Underlying execution continues and finishes; include_output=true retrieves merged stdout+stderr tail.
        const settled = jsonContent(await client.callTool({
          name: "process_status",
          arguments: { workspace_id: workspace.workspace_id, operation_id: operationId, wait_ms: 5000, include_output: true },
        })) as { state: string; exitCode: number; ioAvailable: boolean; outputStatus: string; output: string; outputRecovered: boolean };
        expect(settled).toMatchObject({
          state: "exited",
          exitCode: 0,
          ioAvailable: false,
          outputStatus: "retained",
          outputRecovered: true,
        });
        expect(settled.output).toContain(`${label}:stdout-1`);
        expect(settled.output).toContain(`${label}:stderr-2`);
        expect(settled.output).toContain(`${label}:stdout-3`);
        expect(readFileSync(join(root, `${label}.done`), "utf8")).toBe("ok");

        // Recover through the parameters available in an older Local MCP catalog.
        const status = jsonContent(await client.callTool({
          name: "process_status",
          arguments: { workspace_id: workspace.workspace_id, operation_id: operationId },
        })) as { state: string; sessionId: number; nextAction: string };
        expect(status.state).toBe("exited");
        expect(status).not.toHaveProperty("output");
        expect(status.nextAction).toContain("omitting chars");
        const recovered = jsonContent(await client.callTool({
          name: "write_stdin",
          arguments: { workspace_id: workspace.workspace_id, session_id: status.sessionId },
        })) as { state: string; output: string };
        expect(recovered.state).toBe("exited");
        expect(recovered.output).toContain(`${label}:stdout-3`);
      }

      // write_stdin with omitted chars also collects output when ioAvailable=false.
      const workspace = jsonContent(await localClient.callTool({ name: "open_workspace", arguments: { path: root } })) as { workspace_id: string };
      const pollCmd = process.platform === "win32"
        ? `"${process.execPath}" async-fixture.ts poll`
        : `'${process.execPath}' async-fixture.ts poll`;
      const running = jsonContent(await localClient.callTool({
        name: "exec_command",
        arguments: { workspace_id: workspace.workspace_id, cmd: pollCmd, yield_time_ms: 0 },
      })) as { sessionId: number; ioAvailable: boolean };
      expect(running.ioAvailable).toBe(false);
      const collected = jsonContent(await localClient.callTool({
        name: "write_stdin",
        arguments: { workspace_id: workspace.workspace_id, session_id: running.sessionId, yield_time_ms: 5000 },
      })) as { state: string; output: string; ioAvailable: boolean };
      expect(collected.state).toBe("exited");
      expect(collected.ioAvailable).toBe(false);
      expect(collected.output).toContain("poll:stderr-2");
      expect(collected.output).toContain("poll:stdout-3");
    } finally {
      await localClient.close().catch(() => {});
      await remoteClient.close().catch(() => {});
      await localServer.close().catch(() => {});
      await remoteGateway.close().catch(() => {});
      await chat.close().catch(() => {});
      removeFixture(base);
    }
  });
});
