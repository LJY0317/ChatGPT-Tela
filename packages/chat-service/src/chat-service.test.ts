import { describe, expect, test } from "bun:test";
import { startChatService } from "./index";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setPrivateDiagnosticCapture, readDiagnosticTail, observeDiagnosticEvents, withDiagnosticContext } from "@tela/core";
import { ChatServiceClient, ServiceHttpError } from "@tela/service-protocol/client";
import { createChatToolRuntime } from "./tools";


describe("Tela Chat service boundary", () => {
  test("starts independently with no Codex/browser dependency and serves only a private loopback contract", async () => {
    const token = "c".repeat(48);
    const service = await startChatService({ bearerToken: token });
    try {
      const response = await fetch(new URL("v1/status", service.endpoint), {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      expect((await response.json() as { state: string }).state).toBe("ready");
      const unauthenticated = await fetch(new URL("v1/status", service.endpoint));
      expect(unauthenticated.status).toBe(401);
    } finally {
      await service.close();
    }
  });
});


function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function shutdownFixture() {
  const base = mkdtempSync(join(tmpdir(), "tela-chat-shutdown-"));
  const root = join(base, "root"); mkdirSync(root);
  const tools = createChatToolRuntime({ allowedRoots: [root], stateRoot: join(base, "state") });
  const token = "fixture-shutdown-token".repeat(3);
  return { base, root, tools, token };
}

test("a failure after shutdown admission never advertises a partially closed runtime as ready", async () => {
  const f = shutdownFixture(); let attempts = 0;
  const service = await startChatService({ bearerToken: f.token, tools: { ...f.tools,
    async close() { attempts++; if (attempts === 1) throw new Error("synthetic teardown failure"); await f.tools.close(); },
  } });
  try {
    await expect(service.close()).rejects.toThrow("teardown failure");
    expect(service.status().state).toBe("stopping");
    const response = await fetch(new URL("v1/call", service.endpoint), { method: "POST",
      headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
      body: JSON.stringify({ capability: "open_workspace", arguments: { path: f.root } }) });
    expect(response.status).toBe(503);
    await Promise.all([service.close(), service.close()]); expect(attempts).toBe(2);
  } finally { await service.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("refused shutdown preserves the private endpoint and work; completion allows one close", async () => {
  const f = shutdownFixture(); let unresolved = true, closes = 0;
  const service = await startChatService({ bearerToken: f.token, tools: { ...f.tools,
    assertCanClose() { if (unresolved) throw new Error("synthetic unresolved owner"); },
    async close() { closes++; await f.tools.close(); },
  } });
  const request = (path: string, init: RequestInit = {}) => fetch(new URL(path, service.endpoint), {
    ...init, headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
  });
  try {
    const blocked = await request("v1/shutdown", { method: "POST" });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ contractVersion: 1, service: "chat", instanceId: service.instanceId, shutdown: "not-started" });
    expect(await (await request("v1/status?shutdown-readiness=1")).json()).toMatchObject({ shutdownReadiness: "blocked" });
    expect(await (await request("v1/status")).json()).not.toHaveProperty("shutdownReadiness");
    await expect(service.close()).rejects.toThrow("unresolved owner");
    expect(closes).toBe(0); expect(service.status().state).toBe("ready");
    expect((await request("v1/status")).status).toBe(200);
    const opened = await request("v1/call", { method: "POST", body: JSON.stringify({ capability: "open_workspace", arguments: { path: f.root } }) });
    expect(opened.status).toBe(200); await opened.json();
    unresolved = false;
    expect(await (await request("v1/status?shutdown-readiness=1")).json()).toMatchObject({ shutdownReadiness: "ready" });
    expect((await request("v1/shutdown", { method: "POST" })).status).toBe(200);
    await service.shutdownRequested;
    expect(service.status().state).toBe("stopping");
    const repeated = await request("v1/shutdown", { method: "POST" });
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).not.toHaveProperty("shutdown");
    expect((await request("v1/call", { method: "POST", body: JSON.stringify({ capability: "open_workspace", arguments: { path: f.root } }) })).status).toBe(503);
    await Promise.all([service.close(), service.close()]); expect(closes).toBe(1);
  } finally { unresolved = false; await service.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("authenticated shutdown wait resumes only after owned work becomes ready", async () => {
  const f = shutdownFixture();
  let blocked = true, entered!: () => void, release!: () => void;
  const enteredWait = new Promise<void>(resolve => { entered = resolve; });
  const work = new Promise<void>(resolve => { release = resolve; });
  const service = await startChatService({ bearerToken: f.token, tools: { ...f.tools,
    assertCanClose() { if (blocked) throw new Error("unsettled work"); },
    async waitUntilIdle() { entered(); await work; },
  } });
  try {
    const waiting = fetch(new URL("v1/wait-shutdown-readiness", service.endpoint), { method: "POST",
      headers: { authorization: `Bearer ${f.token}` }, body: "{}" });
    await enteredWait;
    expect(service.status().state).toBe("ready");
    blocked = false; release();
    const response = await waiting;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ service: "chat", instanceId: service.instanceId, shutdownReadiness: "ready" });
  } finally { blocked = false; release(); await service.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("an idle wait returning without settling its blocker fails once instead of spinning", async () => {
  const f = shutdownFixture();
  let blocked = true, waits = 0;
  const service = await startChatService({ bearerToken: f.token, tools: { ...f.tools,
    assertCanClose() { if (blocked) throw Error("unsettled owner"); },
    async waitUntilIdle() { if (++waits > 1) throw Error("repeated wait without a change"); },
  } });
  try {
    const response = await fetch(new URL("v1/wait-shutdown-readiness", service.endpoint), {
      method: "POST", headers: { authorization: `Bearer ${f.token}` }, body: "{}",
    });
    expect(response.status).toBe(409);
    await response.json();
    expect(waits).toBe(1);
    expect(service.status().state).toBe("ready");
  } finally { blocked = false; await service.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("blocked shutdown is classified without exposing unresolved owner's exception text", async () => {
  const previous = process.env.TELA_DIAGNOSTIC_FILE;
  const f = shutdownFixture();
  const log = join(f.base, "structural.jsonl");
  process.env.TELA_DIAGNOSTIC_FILE = log;
  let unresolved = true;
  const service = await startChatService({ bearerToken: f.token, tools: { ...f.tools,
    assertCanClose() { if (unresolved) throw Error("private /Users/someone/executable task pending"); },
  } });
  try {
    const response = await fetch(new URL("v1/shutdown", service.endpoint), {
      method: "POST", headers: { authorization: `Bearer ${f.token}` },
    });
    expect(response.status).toBe(409);
    const safeEvents = readFileSync(log, "utf8");
    expect(safeEvents).toContain('"stage":"shutdown_rejected"');
    expect(safeEvents).toContain('"reason_class":"unresolved_work"');
    expect(safeEvents).not.toContain("private /Users/");
  } finally {
    unresolved = false;
    await service.close();
    if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = previous;
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("HTTP capability errors preserve a safe reason class without logging request payload", async () => {
  const previous = process.env.TELA_DIAGNOSTIC_FILE;
  const f = shutdownFixture();
  const log = join(f.base, "http-safe.jsonl");
  process.env.TELA_DIAGNOSTIC_FILE = log;
  const secret = "absolute-private-location-and-command-should-not-be-logged";
  const service = await startChatService({ bearerToken: f.token, tools: { ...f.tools,
    async call() { throw Error(`Tela Chat process operation registry is at capacity; no process was started: ${secret}`); },
  } });
  try {
    const response = await fetch(new URL("v1/call", service.endpoint), {
      method: "POST",
      headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
      body: JSON.stringify({ capability: "exec_command", arguments: {
        workspace_id: "opaque-fixture", cmd: secret,
      } }),
    });
    expect(response.status).toBe(409);
    const safeEvents = readFileSync(log, "utf8");
    expect(safeEvents).toContain('"stage":"capability_call_failed"');
    expect(safeEvents).toContain('"reason_class":"capacity_exhausted"');
    expect(safeEvents).not.toContain(secret);
    expect(safeEvents).not.toContain("opaque-fixture");
  } finally {
    await service.close();
    if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = previous;
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("409 workspace lookup and approval failures emit distinct safe reason classes without leaking IDs or paths", async () => {
  const previous = process.env.TELA_DIAGNOSTIC_FILE;
  const f = shutdownFixture();
  const outside = join(f.base, "unapproved-secret-dir");
  mkdirSync(outside);
  const log = join(f.base, "workspace-409.jsonl");
  process.env.TELA_DIAGNOSTIC_FILE = log;
  const service = await startChatService({ bearerToken: f.token, tools: f.tools });
  try {
    const unknownWsId = "chatws_missing_secret_id";
    const listRes = await fetch(new URL("v1/call", service.endpoint), {
      method: "POST",
      headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
      body: JSON.stringify({ capability: "list_directory", arguments: { workspace_id: unknownWsId } }),
    });
    expect(listRes.status).toBe(409);
    const outsideRes = await fetch(new URL("v1/call", service.endpoint), {
      method: "POST",
      headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
      body: JSON.stringify({ capability: "open_workspace", arguments: { path: outside } }),
    });
    expect(outsideRes.status).toBe(409);
    const raw = readFileSync(log, "utf8");
    const failed = raw.trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(ev => ev.stage === "capability_call_failed");
    expect(failed.map(ev => ({ capability: ev.capability, reason: ev.reason_class }))).toEqual([
      { capability: "list_directory", reason: "not_found" },
      { capability: "open_workspace", reason: "permission_rejected" },
    ]);
    expect(raw).not.toContain(unknownWsId);
    expect(raw).not.toContain("unapproved-secret-dir");
  } finally {
    await service.close();
    if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = previous;
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("admitted asynchronous work blocks shutdown until completed delivery", async () => {
  const f = shutdownFixture(), admitted = deferred<void>(), release = deferred<void>(); let closes = 0;
  const service = await startChatService({ bearerToken: f.token, tools: { ...f.tools,
    async call() { admitted.resolve(); await release.promise; return { fixtureComplete: true }; },
    async close() { closes++; await f.tools.close(); },
  } });
  const request = (path: string, init: RequestInit = {}) => fetch(new URL(path, service.endpoint), {
    ...init, headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
  });
  const pending = request("v1/call", { method: "POST", body: JSON.stringify({ capability: "read" }) });
  try {
    await admitted.promise;
    expect((await request("v1/shutdown", { method: "POST" })).status).toBe(409);
    await expect(service.close()).rejects.toThrow("active capability"); expect(closes).toBe(0);
    release.resolve(); expect(await (await pending).json()).toMatchObject({ result: { fixtureComplete: true } });
    expect((await request("v1/shutdown", { method: "POST" })).status).toBe(200);
    await service.shutdownRequested; await service.close(); expect(closes).toBe(1);
  } finally { release.resolve(); await pending; await service.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("disconnected capability work continues to block shutdown until its actual completion", async () => {
  const f = shutdownFixture(), admitted = deferred<void>(), release = deferred<void>(), finished = deferred<void>();
  const service = await startChatService({ bearerToken: f.token, tools: { ...f.tools,
    async call() { admitted.resolve(); await release.promise; finished.resolve(); return {}; },
  } });
  const controller = new AbortController();
  const pending = fetch(new URL("v1/call", service.endpoint), { method: "POST", signal: controller.signal,
    headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" }, body: JSON.stringify({ capability: "read" }) }).catch(() => {});
  try {
    await admitted.promise; controller.abort(); await pending;
    await expect(service.close()).rejects.toThrow("active capability"); expect(service.status().state).toBe("ready");
    const ready = fetch(new URL("v1/wait-shutdown-readiness", service.endpoint), { method: "POST",
      headers: { authorization: `Bearer ${f.token}` }, body: "{}" });
    release.resolve(); await finished.promise;
    expect(await (await ready).json()).toMatchObject({ state: "ready", shutdownReadiness: "ready" });
    await fetch(new URL("v1/status", service.endpoint), { headers: { authorization: `Bearer ${f.token}` } });
    await service.close();
  } finally { release.resolve(); await finished.promise; await service.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("unknown caller capability names cannot leak private input into structural diagnostics",async()=>{
 const {observeDiagnosticEvents}=await import('@tela/core');const events:any[]=[];
 const stop=observeDiagnosticEvents(row=>{if(row.stage.startsWith('capability_call_'))events.push(row)});
 const f=shutdownFixture();const service=await startChatService({bearerToken:f.token,tools:{...f.tools,
  async call(){throw Error('PRIVATE_FAILURE /some/user/source')},
 }});
 try{
  const response=await fetch(new URL('v1/call',service.endpoint),{method:'POST',headers:{authorization:`Bearer ${f.token}`,'content-type':'application/json'},
   body:JSON.stringify({capability:'PRIVATE_CAPABILITY',arguments:{}})});
  expect(response.status).toBe(409);
  expect(events.map(row=>row.capability)).toEqual(['unknown','unknown']);
  expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|some\/user/);
 }finally{stop?.();await service.close();rmSync(f.base,{recursive:true,force:true})}
});


test.each([false, true])("failed patch headers and exact errors use existing opt-in capture only: %s", async enabled => {
  const f = shutdownFixture();
  const previous = process.env.TELA_DIAGNOSTIC_FILE;
  const log = join(f.base, "events.jsonl");
  process.env.TELA_DIAGNOSTIC_FILE = log;
  if (enabled) setPrivateDiagnosticCapture(join(f.base, "diagnostics"), 1);
  const workspace = f.tools.workspaces.open(f.root);
  const header = `*** Add File: ${join(f.root, "private-path.txt")}`;
  const secretBody = "source-hunk-must-not-enter-failure-capture";
  const service = await startChatService({ bearerToken: f.token, tools: f.tools });
  try {
    const response = await fetch(new URL("v1/call", service.endpoint), {
      method: "POST", headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
      body: JSON.stringify({ capability: "apply_patch", arguments: { workspace_id: workspace.id,
        patch: `*** Begin Patch\n${header}\n+${secretBody}\n*** End Patch` } }),
    });
    expect(response.status).toBe(409);
    expect(readFileSync(log, "utf8")).not.toContain("private-path.txt");
    expect(readFileSync(log, "utf8")).not.toContain(secretBody);
    const directory = join(f.base, "diagnostics", "private");
    const files = enabled ? readdirSync(directory).filter(name => name.endsWith(".json") && !name.endsWith(".meta.json")) : [];
    expect(files).toHaveLength(enabled ? 1 : 0);
    if (enabled) {
      const captured = JSON.parse(readFileSync(join(directory, files[0]!), "utf8"));
      expect(captured.value.patchHeaders).toEqual([header]);
      expect(captured.value.error).toBe("workspace-relative path must not be absolute");
      expect(JSON.stringify(captured)).not.toContain(secretBody);
    }
  } finally {
    await service.close();
    if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = previous;
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("empty and populated Chat capability results survive sanitized durable readback", async () => {
  const f = shutdownFixture(), path = join(f.base, "call-events.jsonl");
  const previous = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = path;
  let calls = 0;
  const service = await startChatService({ bearerToken: f.token, tools: { ...f.tools,
    async call() { return ++calls === 1 ? {} : { finished: true, privateText: "PRIVATE_RESULT", isError: true }; },
  } });
  try {
    for (let i = 0; i < 2; i++) {
      const reply = await fetch(new URL("v1/call", service.endpoint), {
        method: "POST", headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
        body: JSON.stringify({ capability: "read", arguments: {} }),
      });
      expect(reply.status).toBe(200);
      await reply.json();
    }
    const rows = readDiagnosticTail(path).events.filter(row => row.stage === "capability_call_complete");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ result_present: true, result_empty: true, result_bytes: 2, result_kind: "object", result_is_error: false });
    expect(rows[1]).toMatchObject({ result_present: true, result_empty: false, result_kind: "object", result_is_error: true });
    expect(readDiagnosticTail(path).events.filter(row => row.stage === "capability_call_complete")).toMatchObject(rows);
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_RESULT");
  } finally {
    await service.close();
    if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = previous;
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("concurrent patch HTTP calls have distinct execution evidence, with failures and diagnostics isolated", async () => {
  const f = shutdownFixture();
  const log = join(f.base, "correlation.jsonl");
  const previous = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = log;
  const workspace = f.tools.workspaces.open(f.root);
  const service = await startChatService({ bearerToken: f.token, tools: f.tools });
  // Throwing diagnostic observers must never alter the patch or HTTP outcome.
  const stop = observeDiagnosticEvents(() => { throw Error("PRIVATE_OBSERVER_FAILURE"); });
  const call = (patch: string) => fetch(new URL("v1/call", service.endpoint), {
    method: "POST",
    headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" },
    body: JSON.stringify({ capability: "apply_patch", arguments: { workspace_id: workspace.id, patch } }),
  });
  const first = "*** Begin Patch\n*** Add File: first.txt\n+PRIVATE_FIRST_BODY\n*** End Patch";
  const second = "*** Begin Patch\n*** Add File: second.txt\n+PRIVATE_SECOND_BODY\n*** End Patch";
  const invalid = "*** Begin Patch\n*** Update File: missing.txt\n@@\n-nope\n+PRIVATE_ERROR_BODY\n*** End Patch";
  try {
    const [one, two, failed, repeated] = await Promise.all([call(first), call(second), call(invalid), call(invalid)]);
    expect([one.status, two.status, failed.status, repeated.status]).toEqual([200, 200, 409, 409]);
    expect((await one.json() as { result: { files: unknown[] } }).result.files).toHaveLength(1);
    expect((await two.json() as { result: { files: unknown[] } }).result.files).toHaveLength(1);
    expect((await failed.json() as { error: { type: string } }).error.type).toBe("tela_chat_capability_error");
    expect((await repeated.json() as { error: { type: string } }).error.type).toBe("tela_chat_capability_error");
    expect(readFileSync(join(f.root, "first.txt"), "utf8")).toBe("PRIVATE_FIRST_BODY\n");
    expect(readFileSync(join(f.root, "second.txt"), "utf8")).toBe("PRIVATE_SECOND_BODY\n");
    const rows = readDiagnosticTail(log).events.filter(row => row.stage.startsWith("capability_call_")
      && row.capability === "apply_patch");
    expect(rows).toHaveLength(8);
    const starts = rows.filter(row => row.stage === "capability_call_start");
    expect(new Set(starts.map(row => row.request_fingerprint)).size).toBe(4);
    expect(new Set(starts.map(row => row.capability_input_fingerprint)).size).toBe(3);
    for (const start of starts) {
      const matches = rows.filter(row => row.request_fingerprint === start.request_fingerprint);
      expect(matches).toHaveLength(2);
      expect(matches[1]?.request_fingerprint).toBe(start.request_fingerprint);
      expect(matches[1]?.capability_input_fingerprint).toBe(start.capability_input_fingerprint);
      expect(matches[1]?.workspace_fingerprint).toBe(start.workspace_fingerprint);
    }
    expect(rows.filter(row => row.stage === "capability_call_complete")).toHaveLength(2);
    expect(rows.filter(row => row.stage === "capability_call_failed")).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/PRIVATE_|first\\.txt|second\\.txt|missing\\.txt/);
  } finally {
    stop?.();
    await service.close();
    if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = previous;
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("existing Chat client parent links one HTTP patch result and one failure without claiming approval", async () => {
  const f = shutdownFixture();
  const log = join(f.base, "client-correlation.jsonl");
  const previous = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = log;
  const workspace = f.tools.workspaces.open(f.root);
  const service = await startChatService({ bearerToken: f.token, tools: f.tools });
  const client = new ChatServiceClient({ version: 1, service: "chat", instanceId: service.instanceId,
    installId: "fixture", pid: process.pid, endpoint: service.endpoint.href, bearerToken: f.token,
    startedAt: new Date().toISOString() });
  const parent = "d".repeat(24);
  try {
    const argumentsFor = (patch: string) => ({ workspace_id: workspace.id, patch });
    const good = "*** Begin Patch\n*** Add File: client.txt\n+PRIVATE_CLIENT_BODY\n*** End Patch";
    const bad = "*** Begin Patch\n*** Update File: absent.txt\n@@\n-missing\n+PRIVATE_FAILED_BODY\n*** End Patch";
    const result = await withDiagnosticContext({ request_fingerprint: parent },
      () => client.call("apply_patch", argumentsFor(good))) as { files: readonly unknown[] };
    expect(result.files).toHaveLength(1);
    await expect(withDiagnosticContext({ request_fingerprint: parent },
      () => client.call("apply_patch", argumentsFor(bad)))).rejects.toBeInstanceOf(ServiceHttpError);
    expect(readFileSync(join(f.root, "client.txt"), "utf8")).toBe("PRIVATE_CLIENT_BODY\n");
    const rows = readDiagnosticTail(log).events;
    const calls = rows.filter(row => row.event === "chatgpt_tela_chat" && row.stage.startsWith("capability_call_")
      && row.capability === "apply_patch");
    expect(calls).toHaveLength(4);
    expect(new Set(calls.map(row => row.request_fingerprint)).size).toBe(2);
    for (const call of calls) {
      expect(call.parent_fingerprint).toBe(parent);
      expect(rows.some(row => row.event === "chatgpt_tela_http" && row.stage === "http_response_finished"
        && row.request_fingerprint === call.request_fingerprint && row.parent_fingerprint === parent)).toBe(true);
    }
    expect(calls.map(row => row.stage)).toContain("capability_call_complete");
    expect(calls.map(row => row.stage)).toContain("capability_call_failed");
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_CLIENT_BODY");
  } finally {
    await service.close();
    if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = previous;
    rmSync(f.base, { recursive: true, force: true });
  }
});
