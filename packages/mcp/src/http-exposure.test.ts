import { describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ExistingHttpsExposure } from "./exposure";
import type { CustomMcpHttpServer } from "./http-server";
import { startCustomMcpHttpExposure } from "./http-exposure";

describe("development MCP HTTP exposure", () => {
  test("uses an existing authenticated HTTPS route without acquiring a second tunnel", async () => {
    let local: CustomMcpHttpServer | undefined;
    const runtime = await startCustomMcpHttpExposure({
      label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }),
      local: { port: 0 },
      exposure(server) {
        local = server;
        return new ExistingHttpsExposure({
          url: "https://chatgpt-tela.example.ts.net/mcp",
          authentication: { kind: "bearer", secretReference: "keychain:chatgpt-tela-test" },
          probe: async endpoint => ({
            ready: endpoint.url.pathname === "/mcp" && server.endpointUrl.pathname === "/mcp",
          }),
        });
      },
    });

    try {
      expect(local).toBe(runtime.local);
      expect(runtime.exposureKind).toBe("existing-https-endpoint");
      expect(runtime.publicEndpoint.kind).toBe("https");
      if (runtime.publicEndpoint.kind !== "https") throw new Error("expected HTTPS endpoint");
      expect(runtime.publicEndpoint.url.href).toBe("https://chatgpt-tela.example.ts.net/mcp");
      expect(runtime.publicEndpoint.authentication.kind).toBe("bearer");
      expect(runtime.local.endpointUrl.protocol).toBe("http:");
      expect(runtime.local.endpointUrl.hostname).toBe("127.0.0.1");
    } finally {
      await runtime.close();
      await runtime.close();
    }
  });

  test("fails closed on a public unauthenticated endpoint unless explicitly allowed", async () => {
    await expect(startCustomMcpHttpExposure({
      label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }),
      exposure: () => new ExistingHttpsExposure({
        url: "https://public.example.test/mcp",
        authentication: { kind: "none" },
        probe: async () => ({ ready: true }),
      }),
    })).rejects.toThrow("must require authentication");
  });

  test("verification failure tears down the local listener and external lifecycle", async () => {
    let local: CustomMcpHttpServer | undefined;
    let stopped = 0;
    await expect(startCustomMcpHttpExposure({
      label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }),
      exposure(server) {
        local = server;
        return {
          kind: "fixture-exposure",
          async prepare() {
            return {
              kind: "https" as const,
              url: new URL("https://broken.example.test/mcp"),
              authentication: { kind: "bearer" as const, secretReference: "fixture" },
            };
          },
          async verify() { return { ready: false, detail: "not routed" }; },
          async stop() { stopped += 1; },
        };
      },
    })).rejects.toThrow("not routed");

    expect(stopped).toBe(1);
    if (!local) throw new Error("fixture did not receive local server");
    await expect(fetch(local.endpointUrl)).rejects.toThrow();
  });


});

describe("Codex bridge MCP HTTP exposure", () => {

});

test("exposure shutdown retries only failed cleanup and never reopens its closed listener", async () => {
  let stops = 0;
  const runtime = await startCustomMcpHttpExposure({
    label: "fixture", createServer: () => new McpServer({ name: "fixture", version: "1" }),
    exposure: () => ({
      kind: "cleanup-retry-fixture",
      async prepare() { return { kind: "https" as const, url: new URL("https://example.invalid/mcp"), authentication: { kind: "bearer" as const, secretReference: "fixture" } }; },
      async verify() { return { ready: true }; },
      async stop() { if (++stops === 1) throw Error("fixture partial release"); },
    }),
  });
  try {
    await expect(runtime.close()).rejects.toThrow("shutdown was incomplete");
    await expect(fetch(runtime.local.endpointUrl)).rejects.toThrow();
    await runtime.close();
    await runtime.close();
    expect(stops).toBe(2);
  } finally { await runtime.close(); }
});
