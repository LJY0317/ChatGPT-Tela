import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STANDARD_CHAT_TOOL_CAPABILITIES } from "@tela/service-protocol";
import { createChatToolRuntime } from "./tools";
import { startChatService } from "./index";

describe("Tela Chat private capability API", () => {
  test("publishes stable Tela-owned capability names and executes them behind local bearer auth", async () => {
    const base = mkdtempSync(join(tmpdir(), "tela-chat-private-"));
    const root = join(base, "project");
    mkdirSync(root);
    writeFileSync(join(root, "a.txt"), "A\n");
    const token = "p".repeat(48);
    const state = join(base, "state");
    mkdirSync(state);
    const historical = join(state, "agents-v1.json");
    const retained = JSON.stringify({ version: 1, agents: [{ id: "historical", status: "unknown" }] });
    writeFileSync(historical, retained);
    const tools = createChatToolRuntime({ allowedRoots: [root], stateRoot: state });
    const service = await startChatService({ bearerToken: token, tools });
    try {
      const request = (path: string, init: RequestInit = {}) => fetch(new URL(path, service.endpoint), {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      });
      const capabilities = await (await request("v1/capabilities")).json() as {
        capabilities: string[];
        catalog: Array<{ capability: string; description: string; inputSchema: Record<string, unknown>; semantics?: Record<string, unknown> }>;
      };
      expect(capabilities.capabilities).toContain("open_workspace");
      expect(capabilities.capabilities).toContain("process_status");
      expect([...capabilities.capabilities].sort()).toEqual([...STANDARD_CHAT_TOOL_CAPABILITIES, "cancel_process"].sort());
      for (const retired of ["start_agent", "continue_agent", "list_agents", "stop_agent", "get_agent", "wait_agents", "list_agent_targets", "import_file", "export_file", "open_file_import", "read_skill", "list_skills"]) {
        const response = await request("v1/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capability: retired, arguments: {} }) });
        expect(response.ok).toBe(false);
      }
      expect(capabilities.catalog.map(item => item.capability).sort()).toEqual([...capabilities.capabilities].sort());
      expect(capabilities.catalog.find(item => item.capability === "read")?.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      });
      expect(capabilities.catalog.find(item => item.capability === "exec_command")?.semantics).toMatchObject({
        version: 1, authority: "chat_service", effect: "arbitrary_execution", replay: "same_operation_id",
      });
      const openedResponse = await request("v1/call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ capability: "open_workspace", arguments: { path: root } }),
      });
      expect(openedResponse.status).toBe(200);
      const opened = await openedResponse.json() as { result: { id: string } };
      const readResponse = await request("v1/call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ capability: "read", arguments: { workspace_id: opened.result.id, path: "a.txt" } }),
      });
      expect((await readResponse.json() as { result: { content: string } }).result.content).toBe("1: A");
    } finally {
      await service.close();
      expect(readFileSync(historical, "utf8")).toBe(retained);
      rmSync(base, { recursive: true, force: true });
    }
  });

});
