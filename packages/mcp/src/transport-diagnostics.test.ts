import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeMcpEnvelope } from "./transport-diagnostics";

test("sent MCP receipt measures preserved read text without persisting its content", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-mcp-envelope-"));
  const path = join(root, "events.jsonl");
  const prior = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = path;
  try {
    const privateText = "PRIVATE_FILE_CONTENT_한글";
    observeMcpEnvelope({ jsonrpc: "2.0", id: 12, result: {
      content: [{ type: "text", text: privateText }],
    } }, "test-connection", "emitted");
    const raw = readFileSync(path, "utf8");
    const emitted = raw.trim().split("\n").map(line => JSON.parse(line))
      .find(row => row.stage === "mcp_rpc_emitted");
    expect(emitted).toMatchObject({ delivery: "transport_send_returned", part_count: 1,
      text_part_count: 1, image_part_count: 0, resource_part_count: 0,
      text_measurement_complete: true, text_bytes: Buffer.byteLength(privateText),
      structured_present: false, error_result: false });
    expect(raw).not.toContain(privateText);
  } finally {
    if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = prior;
    rmSync(root, { recursive: true, force: true });
  }
});

test("direct Chat request diagnostics use the same closed capability family without retaining names", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-mcp-direct-envelope-"));
  const path = join(root, "events.jsonl");
  const prior = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = path;
  try {
    for (const name of ["read", "read_many", "private_fixture_action"])
      observeMcpEnvelope({ jsonrpc: "2.0", id: name.length, method: "tools/call", params: { name, arguments: { path: "PRIVATE_FIXTURE_PATH" } } }, "direct-fixture", "received");
    const raw = readFileSync(path, "utf8");
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    expect(rows.map(row => [row.kind, row.chat_action_class])).toEqual([["chat_call","read"],["chat_call","read_many"],["other",undefined]]);
    expect(raw).not.toContain("private_fixture_action");
    expect(raw).not.toContain("PRIVATE_FIXTURE_PATH");
  } finally {
    if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = prior;
    rmSync(root, { recursive: true, force: true });
  }
});
