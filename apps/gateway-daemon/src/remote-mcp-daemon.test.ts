import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveProductPaths } from "@tela/product-lifecycle";
import { readServiceRuntimeDescriptor } from "@tela/service-protocol";
import { REMOTE_MCP_ACCESS_FILE, writeRemoteMcpAccessPolicy } from "@tela/gateway";

for (const edition of ["full", "chat", "oauth"] as const) {
  test("real " + edition + " Gateway starts its owner control plane with remote access disabled without touching public transport", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-disabled-gateway-"));
  const environment = { PATH: process.env.PATH ?? "", HOME: root, USERPROFILE: root,
    APPDATA: join(root, "roaming"), LOCALAPPDATA: join(root, "local") };
  const paths = resolveProductPaths({ home: root, environment });
  mkdirSync(paths.configRoot, { recursive: true });
  // Tela Chat must fail closed even with a valid configured route and no policy file.
  if (edition === "full") writeRemoteMcpAccessPolicy(join(paths.configRoot, REMOTE_MCP_ACCESS_FILE), false);
  // The unrelated local listener also prevents a regressed daemon from opening
  // a public MCP endpoint and probing any real network service during the test.
  const unrelated = createServer(socket => socket.end());
  unrelated.listen(0, "127.0.0.1");
  await once(unrelated, "listening");
  const address = unrelated.address();
  if (!address || typeof address === "string") throw Error("fixture port missing");
  const installId = "disabled-daemon-fixture";
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("./main.ts", import.meta.url))], {
    env: { ...environment, ...(edition === "full" ? {
      TELA_INSTALL_ID: installId, TELA_PRODUCT_EDITION: edition,
      TELA_GATEWAY_PUBLIC_MCP_URL: "https://example.invalid/mcp",
      TELA_GATEWAY_LOCAL_MCP_PORT: String(address.port),
      TELA_GATEWAY_ALLOW_UNAUTHENTICATED_PUBLIC_MCP: "1",
    } : {
      TELA_INSTALL_ID: installId, TELA_PRODUCT_EDITION: edition === "oauth" ? "full" : edition,
      TELA_GATEWAY_PUBLIC_MCP_URL: "https://example.invalid/tela",
      TELA_GATEWAY_LOCAL_MCP_PORT: String(address.port),
      TELA_GATEWAY_ALLOW_UNAUTHENTICATED_PUBLIC_MCP: edition === "oauth" ? "0" : "1",
      ...(edition === "oauth" ? { TELA_GATEWAY_PUBLIC_MCP_AUTHENTICATION: "oauth" } : {}),
      CHATGPT_TELA_INSTALL_ID: "wrong-legacy-install", CHATGPT_TELA_PRODUCT_EDITION: "full",
      CHATGPT_TELA_GATEWAY_ALLOW_UNAUTHENTICATED_PUBLIC_MCP: "0",
    }) },
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const descriptorPath = join(paths.serviceRuntime("gateway"), "descriptor.json");
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  try {
    let descriptor = readServiceRuntimeDescriptor(descriptorPath);
    const deadline = Date.now() + 4_000;
    while (!descriptor && Date.now() < deadline && child.exitCode === null) {
      await Bun.sleep(10);
      descriptor = readServiceRuntimeDescriptor(descriptorPath);
    }
    if (!descriptor) throw Error("isolated Gateway failed to publish its descriptor");
    expect(descriptor.installId).toBe(installId);
    const options = { headers: { authorization: "Bearer " + descriptor.bearerToken }, signal: AbortSignal.timeout(1500) };
    const response = await fetch(new URL("v1/remote-mcp-access", descriptor.endpoint), options);
    expect(await response.json()).toMatchObject({ policy: "disabled", admission: "blocked",
      endpointConfigured: true, transportState: "not-listening", routeState: "external" });
    const state = await fetch(new URL("v1/status", descriptor.endpoint), options);
    expect(await state.json()).toMatchObject({ service: "gateway", state: "ready" });
    const applied = await fetch(new URL("v1/remote-mcp-access/apply", descriptor.endpoint), { ...options, method: "POST" });
    expect(await applied.json()).toMatchObject({ transportState: "not-listening", routeState: "external" });
    expect(unrelated.listening).toBe(true);
    const shutdown = await fetch(new URL("v1/shutdown", descriptor.endpoint), { ...options, method: "POST" });
    expect(shutdown.ok).toBe(true);
    expect(await child.exited).toBe(0);
    const diagnosticEvents = (await stderr).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    expect(diagnosticEvents.some(event => event.stage === "http_response_finished" && event.status === 200)).toBe(true);
    expect(diagnosticEvents.some(event => event.stage === "http_request_failed")).toBe(false);
  } finally {
    // Only this test's own isolated child and ephemeral socket are stopped.
    if (child.exitCode === null) { child.kill(); await child.exited; }
    await stdout; await stderr;
    await new Promise<void>(resolve => unrelated.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
  }, 10_000);
}
