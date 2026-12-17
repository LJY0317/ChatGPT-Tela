import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGatewayService, type GatewayRemoteMcpAccess } from "@tela/gateway";
import { writeServiceRuntimeDescriptor } from "@tela/service-protocol";
import { observeRemoteMcpAccess, remoteMcpCliOutput } from "./remote-mcp";

test("status proves the current installed Gateway policy and never equates saved intent with live application", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tela-remote-status-"));
  const descriptorPath = join(dir, "descriptor.json");
  const installId = "fixture-install";
  let appliedRequests = 0;
  let observed: GatewayRemoteMcpAccess = { policy: "legacy-enabled", endpointConfigured: true, admission: "allowed", transportState: "listening", routeState: "present" };
  const gateway = await startGatewayService({ resolveBackend: () => undefined, resolveRemoteMcpAccess: () => observed,
    applyRemoteMcpAccess() { appliedRequests++; },
  });
  const descriptor = { version: 1 as const, service: "gateway" as const, instanceId: gateway.instanceId,
    installId, pid: process.pid, endpoint: gateway.endpoint.href, bearerToken: gateway.bearerToken, startedAt: new Date().toISOString() };
  try {
    const input = { descriptorPath, installId, policy: "disabled" as const, endpointConfigured: true };
    expect(await observeRemoteMcpAccess(input)).toMatchObject({ observedAdmission: "unknown", applied: false });
    writeServiceRuntimeDescriptor(descriptorPath, descriptor);
    expect((await fetch(new URL("v1/remote-mcp-access", gateway.endpoint))).status).toBe(401);
    expect((await fetch(new URL("v1/remote-mcp-access/apply", gateway.endpoint), { method: "POST" })).status).toBe(401);
    expect(appliedRequests).toBe(0);
    expect(await observeRemoteMcpAccess(input)).toMatchObject({ desiredAdmission: "blocked", observedAdmission: "allowed", applied: false });
    observed = { policy: "disabled", endpointConfigured: true, admission: "blocked", transportState: "draining", routeState: "present" };
    const draining = await observeRemoteMcpAccess({ ...input, apply: true });
    expect(draining).toMatchObject({
      desiredAdmission: "blocked", observedAdmission: "blocked", applied: true, transportState: "draining", routeState: "present",
    });
    expect(remoteMcpCliOutput("disable", draining)).toEqual({ ...draining, nextAction: {
      command: "tela remote-mcp status", note: expect.stringContaining("Accepted work may still be finishing"),
    } });
    expect(remoteMcpCliOutput("status", draining)).toEqual(draining);
    expect(appliedRequests).toBe(1);
    observed = { ...observed, transportState: "not-listening", routeState: "absent" };
    const closed = await observeRemoteMcpAccess(input);
    expect(closed).toMatchObject({ desiredAdmission: "blocked", observedAdmission: "blocked", applied: true, transportState: "not-listening", routeState: "absent" });
    expect(remoteMcpCliOutput("disable", closed)).toEqual(closed);
    expect(remoteMcpCliOutput("disable", { ...closed, applied: false, observedAdmission: "unknown", transportState: "unknown" })).toMatchObject({
      nextAction: { command: "tela remote-mcp status", note: expect.stringContaining("saved policy") },
    });
    expect(remoteMcpCliOutput("enable", { ...closed, transportState: "starting" })).toMatchObject({
      nextAction: { command: "tela remote-mcp status", note: expect.stringContaining("startup is still in progress") },
    });
    expect(appliedRequests).toBe(1);
    expect(await observeRemoteMcpAccess({ ...input, installId: "foreign" })).toMatchObject({ observedAdmission: "unknown", applied: false });
    writeServiceRuntimeDescriptor(descriptorPath, { ...descriptor, instanceId: "other-instance" });
    expect(await observeRemoteMcpAccess(input)).toMatchObject({ observedAdmission: "unknown", applied: false });
  } finally { await gateway.close(); rmSync(dir, { recursive: true, force: true }); }
});
