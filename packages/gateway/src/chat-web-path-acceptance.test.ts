import { registerTemporaryFixtureCleanup } from "../../../tests/support/temporary-fixtures";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { readDiagnosticTail } from "@tela/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createChatToolRuntime, startChatService } from "@tela/chat-service";
import {
  startCustomMcpHttpServer,
} from "@tela/mcp";
import { DynamicChatBackend } from "./dynamic-chat-backend";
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
        id: string; instructionRevision: string; instructions: { content: string }[];
      };
      expect(workspace.instructions.some(row => row.content === "project instruction receipt\n")).toBe(true);
      expect(jsonContent(await call("open_workspace", {
        path: root, known_instruction_revision: workspace.instructionRevision,
      }))).toMatchObject({ instructionsUnchanged: true, instructions: [] });
      expect(jsonContent(await call("search_text", {
        workspace_id: workspace.id, query: "webRoute", case_sensitive: true, max_results: 5,
      }))).toMatchObject({ matches: [{ path: "src/web-route.ts", line: 1 }], hasMore: false, scanComplete: true });
      jsonContent(await call("apply_patch", {
        workspace_id: workspace.id,
        patch: "*** Begin Patch\n*** Add File: notes.txt\n+created-through-chat\n*** End Patch",
      }));
      expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("created-through-chat\n");
      const readback = jsonContent(await call("read", {
        workspace_id: workspace.id, path: "notes.txt",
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
        workspace_id: workspace.id, cmd: command, operation_id: operationId, yield_time_ms: 1000,
      })) as { state: string; sessionId: number };
      if (execution.state !== "exited") {
        jsonContent(await call("write_stdin", {
          workspace_id: workspace.id, session_id: execution.sessionId, chars: "", yield_time_ms: 1000,
        }));
      }
      expect(jsonContent(await call("process_status", {
        workspace_id: workspace.id, operation_id: operationId,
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
      const unavailable = await call("read", { workspace_id: workspace.id, path: "notes.txt" });
      expect(unavailable.isError).toBe(true);
      const errorRows = readFileSync(diagnosticFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(errorRows.some(row => row.stage === "mcp_rpc_emitted" && row.error_result === true
        && row.kind === "text" && row.delivery === "transport_send_returned")).toBe(true);
      expect((await client.listTools()).tools).toEqual([]);
      chatAvailable = true;
      expect((await client.listTools()).tools.some(item => item.name === "read")).toBe(true);
      expect((jsonContent(await call("read", {
        workspace_id: workspace.id, path: "notes.txt",
      })) as { fileText: string }).fileText).toContain("created-through-chat");

      // A real Chat service restart changes its private endpoint and bearer,
      // while the public MCP client and its approved workspace remain usable.
      const previousInstanceId = chat.instanceId;
      await chat.close();
      // The descriptor still points at the stopped Chat process. A socket-level
      // failure must stay on the Chat route, even though a Native backend is
      // present in the same public MCP connection.
      const stoppedChat = await call("read", { workspace_id: workspace.id, path: "notes.txt" });
      expect(stoppedChat.isError).toBe(true);
      const restartedTools = createTools();

      currentToken = "d".repeat(48);
      chat = await startChatService({ bearerToken: currentToken, tools: restartedTools });
      expect(chat.instanceId).not.toBe(previousInstanceId);
      const recovered = jsonContent(await call("open_workspace", { path: root })) as { id: string };
      expect(recovered.id).toBe(workspace.id);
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
        workspace_id: recovered.id, operation_id: operationId,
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
});
