import { expect, test } from "bun:test";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatToolRuntime } from "./tools";
import { ChatWorkspaceRegistry } from "./workspaces";
import { ChatProcessManager } from "./processes";
import { ProcessExecutionJournal } from "./process-execution-journal";
import { startProcessOwnerControl } from "./process-owner";
import { registerTemporaryFixtureCleanup } from "../../../tests/support/temporary-fixtures";

const removeFixture = registerTemporaryFixtureCleanup();

test("a pre-claim starting reservation retains its outcome until 24-hour unclaimed expiry", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tela-prior-boot-owner-")));
  const registry = new ChatWorkspaceRegistry({ allowedRoots: [root], storePath: join(root, "workspaces.json") });
  const workspace = registry.open(root);
  const storePath = join(root, "operations.json");
  const requestKey = randomBytes(32).toString("hex");
  const operationId = randomUUID(), command = "echo must-not-run";
  const startedAt = "2026-01-01T00:00:00.000Z";
  const requestFingerprint = createHmac("sha256", Buffer.from(requestKey, "hex"))
    .update(JSON.stringify(["tela-chat-exec-v1", workspace.id, root, command, false])).digest("hex");
  const operation = { operationId, serverInstanceId: randomUUID(), workspaceId: workspace.id, sessionId: 1,
    executionMode: "owned-worker-v1", requestFingerprint, state: "starting", startedAt, updatedAt: startedAt };
  writeFileSync(storePath, JSON.stringify({ version: 1, requestKey, operations: [operation] }), { mode: 0o600 });
  const options = { workspaces: registry, storePath, readBootTime: () => Date.now() + 60_000 };
  const sameBoot = new ChatProcessManager({ ...options, readBootTime: () => Date.parse(startedAt) });
  expect(sameBoot.maintenanceUnresolved()).toMatchObject([{ operationId, state: "unknown" }]);
  expect(() => sameBoot.assertCanClose()).toThrow("unresolved execution");
  // Model a restart while the original reservation remains unresolved.
  const manager = new ChatProcessManager(options);
  let reopened: ChatProcessManager | undefined;
  try {
    expect(manager.status(workspace.id, operationId)).toMatchObject({ state: "unknown", liveness: "not_running" });
    expect(manager.maintenanceUnresolved()).toEqual([]);
    await manager.waitUntilResolved();
    expect(await manager.exec({ workspaceId: workspace.id, operationId, command }))
      .toMatchObject({ state: "unknown", output: "", ioAvailable: false });
    const store = JSON.parse(readFileSync(storePath, "utf8"));
    expect(store.operations).toEqual([{ ...operation, state: "unknown", recoveredFromStarting: true,
      updatedAt: expect.any(String), ownerAbsentSince: expect.any(String) }]);
    await manager.close();
    store.operations[0].ownerAbsentSince = "2026-01-02T00:00:00.000Z";
    writeFileSync(storePath, JSON.stringify(store));
    reopened = new ChatProcessManager(options);
    expect(JSON.parse(readFileSync(storePath, "utf8"))).toMatchObject({ nextSessionId: 2, operations: [] });
  } finally {
    try { await (reopened ?? manager).close(); } finally { removeFixture(root); }
  }
});

test("pre-boot starting without an owner permits shutdown but running still requires settlement", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tela-preboot-starting-")));
  const registry = new ChatWorkspaceRegistry({ allowedRoots: [root], storePath: join(root, "workspaces.json") });
  const workspace = registry.open(root), storePath = join(root, "operations.json");
  const requestKey = randomBytes(32).toString("hex"), command = "echo must-not-run";
  const startedAt = "2026-01-01T00:00:00.000Z", serverInstanceId = randomUUID();
  const requestFingerprint = createHmac("sha256", Buffer.from(requestKey, "hex"))
    .update(JSON.stringify(["tela-chat-exec-v1", workspace.id, root, command, false])).digest("hex");
  const startingId = randomUUID(), runningId = randomUUID(), claimedStartingId = randomUUID();
  const operation = (operationId: string, sessionId: number, state: "starting" | "running") => ({
    operationId, serverInstanceId, workspaceId: workspace.id, sessionId,
    executionMode: "owned-worker-v1", requestFingerprint, state, startedAt, updatedAt: startedAt,
  });
  writeFileSync(storePath, JSON.stringify({ version: 1, requestKey, operations: [
    operation(startingId, 1, "starting"), operation(runningId, 2, "running"),
    operation(claimedStartingId, 3, "starting"),
  ] }), { mode: 0o600 });
  const journal = new ProcessExecutionJournal({ root: `${storePath}.executions`, key: requestKey });
  const claimedStarting = journal.reserve({ operationId: claimedStartingId, workspaceId: workspace.id,
    launchingServerId: serverInstanceId, requestFingerprint });
  const manager = new ChatProcessManager({ workspaces: registry, storePath,
    readBootTime: () => Date.parse("2026-01-02T00:00:00.000Z") });
  try {
    expect(manager.status(workspace.id, startingId)).toMatchObject({ state: "unknown", liveness: "not_running" });
    expect(manager.maintenanceUnresolved()).toMatchObject([
      { operationId: runningId, state: "unknown" }, { operationId: claimedStartingId, state: "unknown" },
    ]);
    expect(() => manager.assertCanClose()).toThrow("unresolved execution");
    // The original reservation must remain the only possible receipt for this exact request.
    expect(await manager.exec({ workspaceId: workspace.id, operationId: startingId, command }))
      .toMatchObject({ state: "unknown", output: "", ioAvailable: false });
    expect(JSON.parse(readFileSync(storePath, "utf8")).operations.find(
      (row: { operationId: string }) => row.operationId === startingId,
    )).toMatchObject({ state: "unknown", ownerAbsentSince: expect.any(String) });

    // A running record may represent executed work even if its owner files are absent.
    // Only a matching signed completion can remove its shutdown protection.
    const runningClaim = journal.reserve({ operationId: runningId, workspaceId: workspace.id,
      launchingServerId: serverInstanceId, requestFingerprint });
    journal.publishCompletion(runningClaim, { state: "spawn_failed", endedAt: new Date().toISOString() });
    expect(manager.maintenanceUnresolved()).toMatchObject([{ operationId: claimedStartingId }]);
    journal.publishCompletion(claimedStarting, { state: "spawn_failed", endedAt: new Date().toISOString() });
    expect(manager.maintenanceUnresolved()).toEqual([]);
    expect(() => manager.assertCanClose()).not.toThrow();
    await manager.close();
    const reopened = new ChatProcessManager({ workspaces: registry, storePath,
      readBootTime: () => Date.parse("2026-01-02T00:00:00.000Z") });
    try {
      expect(reopened.status(workspace.id, startingId)).toMatchObject({ state: "unknown", liveness: "not_running" });
      expect(reopened.maintenanceUnresolved()).toEqual([]);
    } finally { await reopened.close(); }
  } finally { try { await manager.close(); } finally { removeFixture(root); } }
});

test("a running reservation remains unresolved after consecutive boots without owner records", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tela-running-recovery-")));
  const registry = new ChatWorkspaceRegistry({ allowedRoots: [root], storePath: join(root, "workspaces.json") });
  const workspace = registry.open(root), storePath = join(root, "operations.json");
  const requestKey = randomBytes(32).toString("hex"), operationId = randomUUID(), legacyUnknownId = randomUUID();
  const serverInstanceId = randomUUID();
  const command = "echo must-not-run", startedAt = "2026-01-01T00:00:00.000Z";
  const requestFingerprint = createHmac("sha256", Buffer.from(requestKey, "hex"))
    .update(JSON.stringify(["tela-chat-exec-v1", workspace.id, root, command, false])).digest("hex");
  const operation = (id: string, sessionId: number, state: "running" | "unknown") => ({
    operationId: id, serverInstanceId, workspaceId: workspace.id, sessionId,
    executionMode: "owned-worker-v1", requestFingerprint, state, startedAt, updatedAt: startedAt,
    ...(state === "unknown" ? { ownerAbsentSince: startedAt } : {}),
  });
  writeFileSync(storePath, JSON.stringify({ version: 1, requestKey, operations: [
    operation(operationId, 1, "running"), operation(legacyUnknownId, 2, "unknown"),
  ] }), { mode: 0o600 });
  const first = new ChatProcessManager({ workspaces: registry, storePath,
    readBootTime: () => Date.parse("2026-01-02T00:00:00.000Z") });
  let second: ChatProcessManager | undefined;
  try {
    expect(first.maintenanceUnresolved()).toMatchObject([
      { operationId, state: "unknown" }, { operationId: legacyUnknownId, state: "unknown" },
    ]);
    // Model a later boot after the first recovery persisted its unknown state.
    second = new ChatProcessManager({ workspaces: registry, storePath,
      readBootTime: () => Date.now() + 60_000 });
    expect(second.maintenanceUnresolved()).toMatchObject([
      { operationId, state: "unknown" }, { operationId: legacyUnknownId, state: "unknown" },
    ]);
    expect(() => second!.assertCanClose()).toThrow("unresolved execution");
    await expect(second.exec({ workspaceId: workspace.id, operationId, command }))
      .rejects.toThrow();
    await expect(second.exec({ workspaceId: workspace.id, operationId: legacyUnknownId, command }))
      .rejects.toThrow();
  } finally {
    const journal = new ProcessExecutionJournal({ root: `${storePath}.executions`, key: requestKey });
    const claim = journal.reserve({ operationId, workspaceId: workspace.id,
      launchingServerId: serverInstanceId, requestFingerprint });
    journal.publishCompletion(claim, { state: "spawn_failed", endedAt: new Date().toISOString() });
    const legacyClaim = journal.reserve({ operationId: legacyUnknownId, workspaceId: workspace.id,
      launchingServerId: serverInstanceId, requestFingerprint });
    journal.publishCompletion(legacyClaim, { state: "spawn_failed", endedAt: new Date().toISOString() });
    try { if (second) await second.close(); await first.close(); }
    finally { removeFixture(root); }
  }
});

test("an owner worker that exits before creating its claim does not block maintenance", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-owner-exit-before-claim-"));
  const stateRoot = join(root, "state");
  mkdirSync(stateRoot);
  const worker = join(root, "worker");
  writeFileSync(worker, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const runtime = createChatToolRuntime({ allowedRoots: [root], stateRoot, ownerWorker: {
    executable: worker, workspaceStorePath: join(stateRoot, "workspaces-v1.json"),
    approvedRootsPath: join(root, "unused-policy.json"),
  } });
  const workspace = runtime.workspaces.open(root), operationId = randomUUID();
  try {
    await expect(runtime.processes.exec({ workspaceId: workspace.id, operationId, command: "echo never" }))
      .rejects.toThrow("process owner");
    expect(runtime.processes.status(workspace.id, operationId).state).toBe("spawn_failed");
    expect(await runtime.maintenanceProcesses()).toEqual([]);
    expect(() => runtime.assertCanClose()).not.toThrow();
    expect(await runtime.processes.exec({ workspaceId: workspace.id, operationId, command: "echo never" }))
      .toMatchObject({ operationId, state: "spawn_failed" });
  } finally { try { await runtime.close(); } finally { removeFixture(root); } }
});

(process.platform === "win32" ? test.skip : test)("owner worker starts in the service state directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-owner-cwd-")), stateRoot = join(root, "state");
  mkdirSync(stateRoot);
  const worker = join(root, "worker"), observed = join(root, "cwd");
  writeFileSync(worker, `#!/bin/sh\npwd > '${observed}'\nexit 1\n`, { mode: 0o700 });
  const runtime = createChatToolRuntime({ allowedRoots: [root], stateRoot, ownerWorker: {
    executable: worker, workspaceStorePath: join(stateRoot, "workspaces-v1.json"),
    approvedRootsPath: join(root, "unused-policy.json"),
  } });
  const workspace = runtime.workspaces.open(root);
  try {
    await expect(runtime.processes.exec({ workspaceId: workspace.id, command: "echo never" })).rejects.toThrow("process owner");
    expect(readFileSync(observed, "utf8").trim()).toBe(realpathSync(stateRoot));
  } finally { try { await runtime.close(); } finally { removeFixture(root); } }
});

async function fixture(options: { holdWait?: boolean; rejectWaitReply?: boolean; rejectCompletionReply?: boolean; completeBeforeStartup?: boolean; runningOutputs?: readonly string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tela-owner-status-")), stateRoot = join(root, "state");
  mkdirSync(stateRoot);
  const registry = new ChatWorkspaceRegistry({ allowedRoots: [root], storePath: join(stateRoot, "workspaces-v1.json") });
  const workspace = registry.open(root), operationId = randomUUID(), serverInstanceId = randomUUID();
  const requestKey = randomBytes(32).toString("hex"), requestFingerprint = randomBytes(32).toString("hex");
  const timestamp = new Date().toISOString(), storePath = join(stateRoot, "process-operations-v1.json");
  writeFileSync(storePath, JSON.stringify({ version: 1, requestKey, operations: [{ operationId, workspaceId: workspace.id,
    serverInstanceId, requestFingerprint, sessionId: 1, state: "running", executionMode: "owned-worker-v1", startedAt: timestamp, updatedAt: timestamp }] }), { mode: 0o600 });
  const journal = new ProcessExecutionJournal({ root: `${storePath}.executions`, key: requestKey });
  const claim = journal.reserve({ operationId, workspaceId: workspace.id, launchingServerId: serverInstanceId, requestFingerprint });
  let queries = 0, waits = 0, writes = 0, cancellations = 0, wrongOwner = false;
  const durations: number[] = [];
  let releaseWait!: () => void;
  let markWaitStarted!: () => void;
  const waitGate = new Promise<void>(resolve => { releaseWait = resolve; });
  const waitStarted = new Promise<void>(resolve => { markWaitStarted = resolve; });
  let releaseCompletion!: () => void;
  const completionGate = new Promise<void>(resolve => { releaseCompletion = resolve; });
  const running = () => ({ operationId, workspaceId: workspace.id, serverInstanceId: wrongOwner ? randomUUID() : serverInstanceId,
    sessionId: 1, state: "running", startedAt: timestamp, updatedAt: timestamp, pid: 321,
    ioAvailable: true, output: "", outputTruncated: false, outputRecovered: false });
  const control = await startProcessOwnerControl({ binding: { ownerId: claim.ownerId, operationId, workspaceId: workspace.id },
    secret: randomBytes(32).toString("hex"), authority: {
      status() { queries++; return running(); },
      async wait(yieldTimeMs) {
        waits++; markWaitStarted(); durations.push(yieldTimeMs);
        if (options.runningOutputs) return { ...running(), output: options.runningOutputs[waits - 1]! };
        if (options.holdWait) await waitGate;
        if (options.rejectWaitReply) throw Error("wait reply unavailable");
        return { operationId, workspaceId: workspace.id, serverInstanceId,
          sessionId: 1, state: "spawn_failed", startedAt: timestamp,
          updatedAt: new Date().toISOString(), ioAvailable: false,
          output: "", outputTruncated: false, outputRecovered: false };
      }, write() { writes++; },
      async awaitCompletion() {
        waits++; markWaitStarted(); await completionGate;
        if (options.rejectCompletionReply) throw Error("completion reply unavailable");
        return { operationId, workspaceId: workspace.id, serverInstanceId,
          sessionId: 1, state: "spawn_failed", startedAt: timestamp,
          updatedAt: new Date().toISOString(), ioAvailable: false,
          output: "", outputTruncated: false, outputRecovered: false };
      },
      async cancelOwnedExecution() { cancellations++; return running(); },
    } });
  journal.publishLive(claim, control.descriptor);
  let completed = false;
  const complete = () => {
    if (completed) return;
    journal.publishCompletion(claim, { state: "spawn_failed", endedAt: new Date().toISOString() });
    completed = true;
    releaseCompletion();
  };
  if (options.completeBeforeStartup) complete();
  const runtime = createChatToolRuntime({ allowedRoots: [root], stateRoot });
  return { workspace, operationId, serverInstanceId, runtime, storePath,
    complete, waitStarted, releaseWait, closeControl: () => control.close(), counts: () => ({ queries, waits, writes }),
    cancelRequests: () => cancellations, waitDurations: () => durations,
    corruptOwner: () => { wrongOwner = true; }, async close() {
      complete();
      await runtime.close(); await control.close(); removeFixture(root);
    } };
}

test("restart reconciles the signed outcome before servicing any request", async () => {
  const f = await fixture({ completeBeforeStartup: true });
  try {
    expect(JSON.parse(readFileSync(f.storePath, "utf8")).operations).toEqual([]);
    expect(f.counts()).toEqual({ queries: 0, waits: 0, writes: 0 });
    expect(f.runtime.processes.status(f.workspace.id, f.operationId)).toMatchObject({
      state: "spawn_failed",
      liveness: "not_running",
    });
  } finally { await f.close(); }
});

test("public process status authenticates the current owner on demand without consuming output or input", async () => {
  const f = await fixture();
  try {
    expect(f.runtime.processes.status(f.workspace.id, f.operationId).liveness).toBe("unknown");
    expect(f.counts().queries).toBe(0);
    const listed = await f.runtime.call("list_processes", { workspace_id: f.workspace.id }) as { observation: string; processes: { operationId: string; liveness: string }[] };
    expect(listed.observation).toBe("registry");
    expect(listed.processes).toHaveLength(1);
    expect(listed.processes[0]!.operationId).toBe(f.operationId);
    expect(listed.processes[0]!.liveness).toBe("unknown");
    expect(f.counts()).toEqual({ queries: 0, waits: 0, writes: 0 });
    const observed = await f.runtime.call("process_status", { workspace_id: f.workspace.id, operation_id: f.operationId }) as Record<string, unknown>;
    expect(observed.state).toBe("running"); expect(observed.liveness).toBe("alive"); expect(observed.ioAvailable).toBe(true);
    expect(observed.serverInstanceId).toBe(f.serverInstanceId); expect(observed.pid).toBe(321);
    expect(observed).not.toHaveProperty("output"); expect(observed).not.toHaveProperty("secret");
    expect(f.counts()).toEqual({ queries: 1, waits: 0, writes: 0 });
    await expect(f.runtime.call("process_status", { workspace_id: "unapproved-workspace", operation_id: f.operationId })).rejects.toThrow();
    expect(f.counts().queries).toBe(1);
  } finally { await f.close(); }
});

test.each([false, true])("shutdown wait trusts the terminal receipt even with a lost reply: %s", async rejectCompletionReply => {
  const f = await fixture({ rejectCompletionReply });
  try {
    const waiting = f.runtime.processes.waitUntilResolved();
    await f.waitStarted;
    expect(() => f.runtime.processes.assertCanClose()).toThrow("unresolved execution");
    f.complete();
    await waiting;
    expect(f.cancelRequests()).toBe(0);
    expect(f.runtime.processes.status(f.workspace.id, f.operationId).state).toBe("spawn_failed");
    expect(() => f.runtime.processes.assertCanClose()).not.toThrow();
  } finally { await f.close(); }
});

test("owned cancellation replies with one owner exchange and waits for signed terminal evidence before shutdown", async () => {
  const f = await fixture();
  try {
    const cancelled = await f.runtime.call("cancel_process", { workspace_id: f.workspace.id,
      operation_id: f.operationId }) as { state: string; liveness: string };
    expect(cancelled.state).toBe("running");
    expect(cancelled.liveness).toBe("alive");
    expect(f.cancelRequests()).toBe(1);
    expect(f.counts()).toEqual({ queries: 0, waits: 0, writes: 0 });
    expect(() => f.runtime.processes.assertCanClose()).toThrow("unresolved execution");
    f.complete();
    const terminal = await f.runtime.call("process_status", { workspace_id: f.workspace.id,
      operation_id: f.operationId }) as { state: string; liveness: string };
    expect(terminal.state).toBe("spawn_failed");
    expect(terminal.liveness).toBe("not_running");
    expect(() => f.runtime.processes.assertCanClose()).not.toThrow();
  } finally { await f.close(); }
});

test("await_process routes to the exact owner and cancellation stops only the observer", async () => {
  const f = await fixture({ holdWait: true });
  try {
    const observer = new AbortController();
    const cancelled = f.runtime.processes.awaitProcess({ workspaceId: f.workspace.id, sessionId: 1, signal: observer.signal });
    await f.waitStarted;
    observer.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(f.cancelRequests()).toBe(0);
    const observed = await f.runtime.call("process_status", { workspace_id: f.workspace.id,
      operation_id: f.operationId }) as { state: string; liveness: string };
    expect(observed).toMatchObject({ state: "running", liveness: "alive" });
    expect(f.counts()).toEqual({ queries: 1, waits: 1, writes: 0 });

    const resumed = f.runtime.processes.awaitProcess({ workspaceId: f.workspace.id, sessionId: 1 });
    await f.waitStarted;
    f.complete();
    f.releaseWait();
    const terminal = await resumed;
    expect(terminal.state).toBe("spawn_failed");
    expect(f.counts()).toEqual({ queries: 1, waits: 2, writes: 0 });
    expect(f.cancelRequests()).toBe(0);
  } finally { f.releaseWait(); await f.close(); }
});

test("process_status wait_ms on owned worker aborts only the observer and reports unavailable output on spawn_failed", async () => {
  const f = await fixture({ holdWait: true });
  try {
    const observer = new AbortController();
    const cancelled = f.runtime.call("process_status", {
      workspace_id: f.workspace.id,
      operation_id: f.operationId,
      wait_ms: 5000,
      include_output: true,
    }, observer.signal);
    await f.waitStarted;
    observer.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(f.cancelRequests()).toBe(0);

    const resumed = f.runtime.call("process_status", {
      workspace_id: f.workspace.id,
      operation_id: f.operationId,
      wait_ms: 5000,
      include_output: true,
    });
    await f.waitStarted;
    f.complete();
    f.releaseWait();
    const terminal = await resumed as Record<string, unknown>;
    expect(terminal).toMatchObject({
      state: "spawn_failed",
      liveness: "not_running",
      outputStatus: "unavailable",
    });
    expect(terminal).not.toHaveProperty("output");
    expect(f.cancelRequests()).toBe(0);
  } finally { f.releaseWait(); await f.close(); }
});

test("a signed response from a different launch owner cannot become live process status", async () => {
  const f = await fixture();
  try {
    f.corruptOwner();
    await expect(f.runtime.call("process_status", { workspace_id: f.workspace.id, operation_id: f.operationId })).rejects.toThrow("snapshot");
    expect(f.runtime.processes.status(f.workspace.id, f.operationId).liveness).toBe("unknown");
    expect(f.counts()).toEqual({ queries: 1, waits: 0, writes: 0 });
  } finally { await f.close(); }
});


test("failed signed completion commit cannot leak a terminal registry state", async () => {
  const f = await fixture(), backup = `${f.storePath}.saved`;
  let blocked = false;
  try {
    f.complete();
    const saved = readFileSync(f.storePath, "utf8");
    renameSync(f.storePath, backup); mkdirSync(f.storePath); blocked = true;
    expect(() => f.runtime.processes.status(f.workspace.id, f.operationId)).toThrow();
    const listed = await f.runtime.call("list_processes", { workspace_id: f.workspace.id }) as {
      processes: { state: string }[];
    };
    expect(listed.processes).toHaveLength(1);
    expect(listed.processes[0]!.state).toBe("unknown");
    await expect(f.runtime.close()).rejects.toThrow();
    expect(readFileSync(backup, "utf8")).toBe(saved);
    expect(f.counts()).toEqual({ queries: 0, waits: 0, writes: 0 });
    rmSync(f.storePath, { recursive: true }); renameSync(backup, f.storePath); blocked = false;
    expect(f.runtime.processes.status(f.workspace.id, f.operationId).state).toBe("spawn_failed");
    await f.runtime.close();
  } finally {
    if (blocked) { rmSync(f.storePath, { recursive: true }); renameSync(backup, f.storePath); }
    await f.close();
  }
});

test("an in-flight owner wait accepts a completion archived by another authenticated observer", async () => {
  const f = await fixture({ holdWait: true });
  try {
    const waiting = f.runtime.processes.writeStdin({
      workspaceId: f.workspace.id, sessionId: 1, yieldTimeMs: 0,
    });
    await f.waitStarted;
    f.complete();
    expect(f.runtime.processes.status(f.workspace.id, f.operationId).state).toBe("spawn_failed");
    const capacity = f.runtime.processes.list({ workspaceId: f.workspace.id }).capacity;
    expect(capacity.registryCount).toBe(0);
    expect(capacity.archivedTerminalCount).toBe(1);
    f.releaseWait();
    const completed = await waiting;
    expect(completed.state).toBe("spawn_failed");
    expect(completed.operationId).toBe(f.operationId);
    expect(f.counts().waits).toBe(1);
  } finally { f.releaseWait(); await f.close(); }
});

test("one long wait joins the output of several owner waits", async () => {
  const f = await fixture({ runningOutputs: ["one ", "two ", "three ", "four "] });
  try {
    const waited = await f.runtime.processes.writeStdin({ workspaceId: f.workspace.id, sessionId: 1, yieldTimeMs: 45_000 });
    expect(waited).toMatchObject({ state: "running", output: "one two three four " });
    expect(f.waitDurations()).toEqual([12_000, 12_000, 12_000, 9_000]);
    await expect(f.runtime.processes.writeStdin({ workspaceId: f.workspace.id, sessionId: 1, yieldTimeMs: 45_001 })).rejects.toThrow("yieldTime");
  } finally { await f.close(); }
});

test("an admitted owner wait recovers a signed completion when its reply is lost", async () => {
  const f = await fixture({ holdWait: true, rejectWaitReply: true });
  try {
    const waiting = f.runtime.processes.writeStdin({ workspaceId: f.workspace.id, sessionId: 1, yieldTimeMs: 0 });
    await f.waitStarted;
    f.complete();
    f.releaseWait();
    expect(await waiting).toMatchObject({ operationId: f.operationId, state: "spawn_failed", ioAvailable: false });
    expect(f.counts()).toEqual({ queries: 0, waits: 1, writes: 0 });
    expect(f.cancelRequests()).toBe(0);
    expect(() => f.runtime.processes.assertCanClose()).not.toThrow();
  } finally { f.releaseWait(); await f.close(); }
});

test("an owner transport closed before observation recovers the exact newly committed receipt", async () => {
  const f = await fixture();
  try {
    await f.closeControl();
    const waiting = f.runtime.processes.writeStdin({ workspaceId: f.workspace.id, sessionId: 1, yieldTimeMs: 0 });
    f.complete();
    expect(await waiting).toMatchObject({ operationId: f.operationId, state: "spawn_failed", ioAvailable: false });
    expect(f.counts()).toEqual({ queries: 0, waits: 0, writes: 0 });
  } finally { await f.close(); }
});

test("an unavailable owner without a signed completion remains unresolved", async () => {
  const f = await fixture({ rejectWaitReply: true });
  try {
    await expect(f.runtime.processes.writeStdin({ workspaceId: f.workspace.id, sessionId: 1, yieldTimeMs: 0 })).rejects.toThrow("process owner refused");
    expect(f.runtime.processes.status(f.workspace.id, f.operationId).state).toBe("unknown");
    expect(() => f.runtime.processes.assertCanClose()).toThrow("unresolved execution");
    expect(f.counts()).toEqual({ queries: 0, waits: 1, writes: 0 });
  } finally { await f.close(); }
});

test("a failed input exchange is never converted to successful input delivery by a completion", async () => {
  const f = await fixture();
  try {
    await f.closeControl();
    const writing = f.runtime.processes.writeStdin({ workspaceId: f.workspace.id, sessionId: 1, chars: "do not replay", yieldTimeMs: 0 });
    f.complete();
    await expect(writing).rejects.toThrow();
    expect(f.counts()).toEqual({ queries: 0, waits: 0, writes: 0 });
    expect(f.runtime.processes.status(f.workspace.id, f.operationId).state).toBe("spawn_failed");
  } finally { await f.close(); }
});
