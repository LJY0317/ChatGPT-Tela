import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProductPaths, PackagedServiceShutdownNotStartedError } from "@tela/product-lifecycle";
import { startChatService, createChatToolRuntime } from "@tela/chat-service";
import { writeServiceRuntimeDescriptor } from "@tela/service-protocol";
import { ownedServiceShutdown } from "./service-shutdown";
import { settleOwnedUpdateWork } from "./update-work";
import { ChatServiceClient, descriptorForService } from "@tela/service-protocol/client";
import { ChatWorkspaceRegistry } from "../../../packages/chat-service/src/workspaces";
import { ProcessExecutionJournal } from "../../../packages/chat-service/src/process-execution-journal";
import { CHAT_PROCESS_STORE_FILENAME } from "@tela/product-lifecycle/chat-process-storage";

(process.platform === "darwin" ? test : test.skip)("packaged Chat shutdown and update wait honor recovered preboot owner evidence", async () => {
  for (const state of ["starting", "running", "unknown", "claimed-starting"] as const) {
    const home = mkdtempSync(join(tmpdir(), "tela-packaged-chat-recovery-"));
    const paths = resolveProductPaths({ platform: "darwin", home, environment: {} });
    const stateRoot = paths.serviceState("chat"), storePath = join(stateRoot, CHAT_PROCESS_STORE_FILENAME);
    const registry = new ChatWorkspaceRegistry({ allowedRoots: [home],
      storePath: join(stateRoot, "workspaces-v1.json") });
    const workspace = registry.open(home), operationId = randomUUID(), serverInstanceId = randomUUID();
    const requestKey = randomBytes(32).toString("hex"), requestFingerprint = randomBytes(32).toString("hex");
    const timestamp = "2000-01-01T00:00:00.000Z";
    writeFileSync(storePath, JSON.stringify({ version: 2, requestKey, nextSessionId: 2, operations: [{
      operationId, serverInstanceId, workspaceId: workspace.id, sessionId: 1,
      state: state === "claimed-starting" ? "starting" : state,
      executionMode: "owned-worker-v1", requestFingerprint, startedAt: timestamp, updatedAt: timestamp,
    }] }), { mode: 0o600 });
    const journal = new ProcessExecutionJournal({ root: `${storePath}.executions`, key: requestKey });
    const claimFor = () => journal.reserve({ operationId, workspaceId: workspace.id,
      launchingServerId: serverInstanceId, requestFingerprint });
    let claim = state === "claimed-starting" ? claimFor() : undefined;
    const tools = createChatToolRuntime({ allowedRoots: [home], stateRoot });
    const service = await startChatService({ bearerToken: randomBytes(36).toString("hex"), tools });
    const descriptor = { version: 1 as const, service: "chat" as const, instanceId: service.instanceId,
      installId: "fixture", pid: process.pid, endpoint: service.endpoint.href,
      bearerToken: service.bearerToken, startedAt: new Date().toISOString() };
    mkdirSync(paths.serviceRuntime("chat"), { recursive: true });
    writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), descriptor);
    const update = ownedServiceShutdown("fixture", paths);
    const request = (path: string, init: RequestInit = {}) => fetch(new URL(path, service.endpoint), {
      ...init, headers: { authorization: `Bearer ${service.bearerToken}` },
    });
    const unclaimed = state === "starting";
    try {
      const readback = await (await request("v1/status?shutdown-readiness=1")).json();
      expect(readback).toMatchObject({ state: "ready", shutdownReadiness: unclaimed ? "ready" : "blocked" });
      if (unclaimed) {
        expect(await new ChatServiceClient(descriptorForService(descriptor, "chat")).maintenanceProcesses()).toEqual([]);
        await update.prepare("chat");
        await update.wait("chat");
        expect((await request("v1/shutdown", { method: "POST" })).status).toBe(200);
        await service.shutdownRequested;
        expect(service.status().state).toBe("stopping");
      } else {
        await expect(update.prepare("chat")).rejects.toBeInstanceOf(PackagedServiceShutdownNotStartedError);
        await expect(update.wait("chat")).rejects.toMatchObject({ httpStatus: 409 });
        const refused = await request("v1/shutdown", { method: "POST" });
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ shutdown: "not-started" });
        await expect(service.close()).rejects.toThrow("unresolved execution");
        expect(service.status().state).toBe("ready");
      }
    } finally {
      if (!unclaimed) {
        claim ??= claimFor();
        journal.publishCompletion(claim, { state: "spawn_failed", endedAt: new Date().toISOString() });
      }
      try { await service.close(); } finally { rmSync(home, { recursive: true, force: true }); }
    }
  }
});

test("explicit maintenance cancellation is followed by observed shutdown readiness", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-update-cancel-path-"));
  const paths = resolveProductPaths({ platform: "linux", home, environment: {} });
  const tools = createChatToolRuntime({ allowedRoots: [home], stateRoot: join(home, "tools") });
  const entry = { workspaceId: tools.workspaces.open(home).id, workspaceName: "example-project", operationId: "fixture-operation", sessionId: 3,
    startedAt: new Date().toISOString(), state: "running", liveness: "alive" };
  let terminalJournal = false, cancellations = 0;
  const service = await startChatService({ bearerToken: "fixture-maintenance-token".repeat(2), tools: {
    ...tools,
    assertCanClose() { if (!terminalJournal) throw Error("unresolved owner"); },
    async maintenanceProcesses() { return terminalJournal ? [] : [entry]; },
    async call(capability, args) {
      expect(capability).toBe("cancel_process");
      expect(args).toEqual({ workspace_id: entry.workspaceId, operation_id: entry.operationId });
      cancellations++; terminalJournal = true;
      return { state: "signaled" };
    },
  } });
  try {
    mkdirSync(paths.serviceRuntime("chat"), { recursive: true });
    const descriptor = { version: 1 as const, service: "chat" as const, instanceId: service.instanceId,
      installId: "fixture", pid: process.pid, endpoint: service.endpoint.href,
      bearerToken: service.bearerToken, startedAt: new Date().toISOString() };
    writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), descriptor);
    const owner = ownedServiceShutdown("fixture", paths);
    await expect(owner.prepare("chat")).rejects.toBeInstanceOf(PackagedServiceShutdownNotStartedError);
    const client = new ChatServiceClient(descriptorForService(descriptor, "chat"));
    expect(await client.maintenanceProcesses()).toEqual([entry]);
    await settleOwnedUpdateWork("fixture", paths, ["chat"]);
    expect(cancellations).toBe(1);
    expect(await client.maintenanceProcesses()).toEqual([]);
    await owner.prepare("chat");
    expect(service.status().state).toBe("ready");
  } finally { terminalJournal = true; await service.close(); rmSync(home, { recursive: true, force: true }); }
});

test("real Chat admission reports a blocker without closing and translates only its owner receipt", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-shutdown-blocker-"));
  const paths = resolveProductPaths({ platform: "linux", home, environment: {} });
  const tools = createChatToolRuntime({ allowedRoots: [home], stateRoot: join(home, "tools") });
  let blocked = true, scans = 0;
  const service = await startChatService({ bearerToken: "fixture-token".repeat(4), tools: { ...tools,
    assertCanClose() { scans++; if (blocked) throw Error("private owner work"); },
  } });
  try {
    mkdirSync(paths.serviceRuntime("chat"), { recursive: true });
    writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), {
      version: 1, service: "chat", instanceId: service.instanceId, installId: "fixture", pid: process.pid,
      endpoint: service.endpoint.href, bearerToken: service.bearerToken, startedAt: new Date().toISOString(),
    });
    const shutdown = ownedServiceShutdown("fixture", paths);
    service.status(); expect(scans).toBe(0);
    await expect(shutdown.prepare("chat")).rejects.toBeInstanceOf(PackagedServiceShutdownNotStartedError);
    expect(scans).toBe(1);
    expect(service.status().state).toBe("ready");
    blocked = false;
    await shutdown.prepare("chat");
    expect(scans).toBe(2);
    blocked = true;
    await expect(shutdown("chat")).rejects.toBeInstanceOf(PackagedServiceShutdownNotStartedError);
    expect(scans).toBe(3);
    expect(service.status().state).toBe("ready");
    blocked = false; await shutdown.prepare("chat");
    blocked = true; // A new operation won admission after preflight.
    await expect(shutdown("chat")).rejects.toMatchObject({ service: "chat", name: "PackagedServiceShutdownNotStartedError" });
    expect(service.status().state).toBe("ready");
  } finally { blocked = false; await service.close(); rmSync(home, { recursive: true, force: true }); }
});

test("a running registration without a runtime descriptor cannot authorize shutdown", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-shutdown-missing-"));
  try {
    const paths = resolveProductPaths({ platform: "linux", home, environment: {} });
    await expect(ownedServiceShutdown("fixture-install", paths)("chat")).rejects.toThrow("no authenticated runtime");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("foreign install runtime identity is preserved instead of authorizing shutdown", async () => {
  const home = mkdtempSync(join(tmpdir(), "tela-shutdown-foreign-"));
  const paths = resolveProductPaths({ platform: "linux", home, environment: {} });
  const service = await startChatService({ bearerToken: "foreign-fixture-token".repeat(3) });
  try {
    mkdirSync(paths.serviceRuntime("chat"), { recursive: true });
    writeServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"), {
      version: 1, service: "chat", instanceId: service.instanceId, installId: "foreign-install",
      pid: process.pid, endpoint: service.endpoint.href, bearerToken: service.bearerToken, startedAt: new Date().toISOString(),
    });
    await expect(ownedServiceShutdown("expected-install", paths)("chat")).rejects.toThrow();
    expect(service.status().state).toBe("ready");
    expect((await fetch(new URL("v1/status", service.endpoint), { headers: { authorization: `Bearer ${service.bearerToken}` } })).status).toBe(200);
  } finally { await service.close(); rmSync(home, { recursive: true, force: true }); }
});
