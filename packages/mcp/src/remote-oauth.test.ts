import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { observeDiagnosticEvents } from "@tela/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { allowedRemoteOAuthRedirect, RemoteOAuthAuthority, remoteOAuthRoutes, type RemoteOAuthVerification } from "./remote-oauth";
import { startCustomMcpHttpServer } from "./http-server";

const principal = (result: RemoteOAuthVerification) => result.ok ? result.principal : undefined;

const publicUrl = "https://fixture.invalid/tela";
const googleRedirects = ["oauth-redirect.googleusercontent.com", "oauth-redirect-sandbox.googleusercontent.com", "oauth-redirect-test.googleusercontent.com"]
  .flatMap(host => ["r", "a"].map(path => `https://${host}/${path}/fixture`));
const openaiRedirect = "https://chatgpt.com/connector/oauth/fixture";
const verifier = "test-verifier-for-the-oauth-regression-0123456789012345";
const challenge = createHash("sha256").update(verifier).digest("base64url");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(now?: () => number, resourceName?: string) {
  const root = mkdtempSync(join(tmpdir(), "tela-oauth-"));
  roots.push(root);
  const path = join(root, "oauth.json");
  const auth = new RemoteOAuthAuthority({ publicUrl, statePath: path, ...(now ? { now } : {}), ...(resourceName ? { resourceName } : {}) });
  const password = (JSON.parse(readFileSync(path, "utf8")) as { ownerToken: string }).ownerToken;
  return { auth, password, path, routes: auth.routes };
}
function post(path: string, body: Record<string, string>, headers?: Record<string, string>) {
  return new Request(new URL(path, publicUrl), {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(body),
  });
}
async function register(auth: RemoteOAuthAuthority, redirects: string[], method = "none") {
  const response = await auth.handle(new Request(new URL(auth.routes.registerPath, publicUrl), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Fixture", redirect_uris: redirects, token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  }));
  expect(response?.status).toBe(201);
  return await response!.json() as { client_id: string; client_secret?: string; redirect_uris: string[] };
}
type Registered = Awaited<ReturnType<typeof register>>;
async function approval(auth: RemoteOAuthAuthority, client: Registered, redirect: string, password: string, options: { resource?: string; scope?: string } = {}) {
  const url = new URL(auth.routes.authorizePath, publicUrl);
  url.search = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirect, response_type: "code",
    code_challenge: challenge, code_challenge_method: "S256", resource: options.resource ?? publicUrl, state: "fixture-state",
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
  }).toString();
  const page = await auth.handle(new Request(url));
  expect(page?.status).toBe(200);
  expect(page?.headers.get("referrer-policy")).toBe("strict-origin");
  const csp = page?.headers.get("content-security-policy") ?? "";
  expect(csp).toMatch(new RegExp(`^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]+=*'; form-action 'self' ${new URL(redirect).origin.replace(/[.]/g, "\\.")}; frame-ancestors 'none'; base-uri 'none'$`));
  const html = await page!.clone().text();
  const style = html.match(/<style>([^<]*)<\/style>/)?.[1] ?? "";
  expect(csp).toContain("'sha256-" + createHash("sha256").update(style).digest("base64") + "'");
  expect(html).not.toMatch(/<script|<link|style="/);
  const ticket = (await page!.text()).match(/name="ticket" value="([^"]+)"/)?.[1];
  expect(ticket).toBeTruthy();
  const bad = await auth.handle(post(auth.routes.authorizePath, { ticket: ticket!, owner_token: "wrong" }));
  expect(bad?.status).toBe(401);
  expect(bad?.headers.get("referrer-policy")).toBe("strict-origin");
  expect(bad?.headers.get("content-security-policy")).toBe(page?.headers.get("content-security-policy"));
  const cross = await auth.handle(post(auth.routes.authorizePath, { ticket: ticket!, owner_token: password }, { origin: "https://elsewhere.invalid" }));
  expect(cross?.status).toBe(403);
  const opaque = await auth.handle(post(auth.routes.authorizePath, { ticket: ticket!, owner_token: password }, { origin: "null" }));
  expect(opaque?.status).toBe(403);
  const approved = await auth.handle(post(auth.routes.authorizePath, { ticket: ticket!, owner_token: password }, { origin: new URL(publicUrl).origin }));
  expect(approved?.status).toBe(303);
  expect(approved?.headers.get("referrer-policy")).toBe("no-referrer");
  const callback = new URL(approved!.headers.get("location")!);
  expect(callback.origin + callback.pathname).toBe(redirect);
  expect(callback.searchParams.get("state")).toBe("fixture-state");
  expect(callback.searchParams.get("iss")).toBe(auth.routes.issuer);
  const code = callback.searchParams.get("code")!;
  expect(code).toBeTruthy();
  expect((await auth.handle(post(auth.routes.authorizePath, { ticket: ticket!, owner_token: password })))?.status).toBe(400);
  return code;
}
function tokenParams(client: Registered, code: string, redirect: string, overrides: Record<string, string> = {}) {
  return { grant_type: "authorization_code", client_id: client.client_id, ...(client.client_secret ? { client_secret: client.client_secret } : {}),
    code, redirect_uri: redirect, resource: publicUrl, code_verifier: verifier, ...overrides };
}
type Tokens = { access_token: string; refresh_token: string; scope: string };
async function exchange(auth: RemoteOAuthAuthority, client: Registered, code: string, redirect: string) {
  const response = await auth.handle(post(auth.routes.tokenPath, tokenParams(client, code, redirect)));
  expect(response?.status).toBe(200);
  return await response!.json() as Tokens;
}
function bearer(token: string) { return new Request(publicUrl, { headers: { authorization: "Bearer " + token } }); }
function refreshParams(client: Registered, token: string) {
  return { grant_type: "refresh_token", refresh_token: token, client_id: client.client_id,
    ...(client.client_secret ? { client_secret: client.client_secret } : {}), resource: publicUrl };
}

describe("install-local Remote MCP OAuth", () => {
  test("the device label is metadata and escaped approval text, not a resource identity", async () => {
    const { auth, routes } = fixture(undefined, "Tela Remote (Fixture & <PC>)");
    const metadata = await auth.handle(new Request(new URL(routes.resourceMetadataPaths[0]!, publicUrl)));
    expect(await metadata!.json()).toMatchObject({ resource: publicUrl, resource_name: "Tela Remote (Fixture & <PC>)" });
    const client = await register(auth, [openaiRedirect]);
    const url = new URL(routes.authorizePath, publicUrl);
    url.search = new URLSearchParams({ client_id: client.client_id, redirect_uri: openaiRedirect,
      response_type: "code", code_challenge: challenge, code_challenge_method: "S256", resource: publicUrl }).toString();
    const page = await auth.handle(new Request(url));
    expect(page?.status).toBe(200);
    const html = await page!.text();
    expect(html).toContain("Tela Remote (Fixture &amp; &lt;PC&gt;)");
    expect(html).not.toContain("<PC>");
  });

  test("publishes isolated RFC and Google discovery with all six exact callback variants", async () => {
    const { auth, routes } = fixture();
    expect(routes.issuer).toBe("https://fixture.invalid/tela-oauth");
    expect(routes.paths).not.toContain("/.well-known/oauth-authorization-server");
    expect(routes.paths).not.toContain("/register");
    expect(routes.paths).not.toContain("/token");
    expect(routes.resourceMetadataPaths).not.toContain("/.well-known/oauth-protected-resource/chatgpt-tela");
    for (const path of routes.authorizationMetadataPaths) {
      const response = await auth.handle(new Request(new URL(path, publicUrl)));
      expect(response?.status).toBe(200);
      expect(await response!.json()).toMatchObject({ issuer: routes.issuer, code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"] });
    }
    expect(googleRedirects.every(allowedRemoteOAuthRedirect)).toBe(true);
    expect(allowedRemoteOAuthRedirect("https://oauth-redirect.googleusercontent.com.evil.invalid/r/test")).toBe(false);
    expect(allowedRemoteOAuthRedirect("https://oauth-redirect.googleusercontent.com/evil/test")).toBe(false);
    expect(allowedRemoteOAuthRedirect("https://user@chatgpt.com/connector/oauth/test")).toBe(false);
    expect(allowedRemoteOAuthRedirect("http://claude.ai/api/mcp/auth_callback")).toBe(false);
    expect(allowedRemoteOAuthRedirect("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    const challenged = auth.challenge(new Request(publicUrl));
    expect(challenged.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(challenged.headers.get("www-authenticate")).not.toContain("invalid_token");
    expect(await challenged.json()).toEqual({ error: "unauthorized" });
    const rejected = auth.challenge(new Request(publicUrl, { headers: { authorization: "Bearer invalid" } }));
    expect(rejected.headers.get("www-authenticate")).toContain('error="invalid_token"');
    const client = await register(auth, googleRedirects, "client_secret_post");
    expect(client.redirect_uris).toHaveLength(6);
    expect(client.client_secret).toBeTruthy();
  });

  test("Google DCR, omitted scope, one-use approval, PKCE, stable refresh, restart and revocation", async () => {
    let now = 1_000_000;
    const { auth, path, password } = fixture(() => now);
    const client = await register(auth, googleRedirects, "client_secret_post");
    const redirect = googleRedirects[0]!;
    const code = await approval(auth, client, redirect, password);
    for (const overrides of [{ client_secret: "wrong" }, { code_verifier: "a".repeat(43) },
      { resource: "https://fixture.invalid/mcp" }, { redirect_uri: googleRedirects[1]! }]) {
      expect((await auth.handle(post(auth.routes.tokenPath, tokenParams(client, code, redirect, overrides))))!.status).not.toBe(200);
    }
    const tokens = await exchange(auth, client, code, redirect);
    expect(tokens.scope).toBe("tela");
    expect(principal(auth.verifyRequest(bearer(tokens.access_token)))?.probe).toBe(false);
    expect((await auth.handle(post(auth.routes.tokenPath, tokenParams(client, code, redirect))))?.status).toBe(400);
    const onDisk = readFileSync(path, "utf8");
    for (const value of [tokens.access_token, tokens.refresh_token, client.client_secret!]) expect(onDisk).not.toContain(value);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0);
    now += 3601;
    expect(principal(auth.verifyRequest(bearer(tokens.access_token)))).toBeUndefined();
    const restored = new RemoteOAuthAuthority({ publicUrl, statePath: path, now: () => now });
    const refreshed = await restored.handle(post(restored.routes.tokenPath, refreshParams(client, tokens.refresh_token)));
    expect(refreshed?.status).toBe(200);
    const next = await refreshed!.json() as Tokens;
    expect(next.refresh_token).toBe(tokens.refresh_token);
    expect(principal(restored.verifyRequest(bearer(next.access_token)))?.probe).toBe(false);
    const other = await register(restored, [openaiRedirect]);
    expect((await restored.handle(post(restored.routes.revokePath, { client_id: other.client_id, token: next.refresh_token })))?.status).toBe(200);
    expect(principal(restored.verifyRequest(bearer(next.access_token)))).toBeDefined();
    expect((await restored.handle(post(restored.routes.revokePath, { client_id: client.client_id, client_secret: client.client_secret!, token: next.refresh_token })))?.status).toBe(200);
    expect(principal(restored.verifyRequest(bearer(next.access_token)))).toBeUndefined();
    expect((await restored.handle(post(restored.routes.tokenPath, refreshParams(client, tokens.refresh_token))))?.status).toBe(400);
    expect(() => new RemoteOAuthAuthority({ publicUrl: "https://other.invalid/tela", statePath: path })).toThrow("issuer changed");
  });

  test("a client registered over a day ago keeps its first grant and can authorize again", async () => {
    let now = 1_000_000;
    const { auth, password, path } = fixture(() => now);
    const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
    const client = await register(auth, [redirect]);
    now += 2 * 24 * 3600; // The host cached its client_id; consent happens days later.
    const tokens = await exchange(auth, client, await approval(auth, client, redirect, password), redirect);
    expect(principal(auth.verifyRequest(bearer(tokens.access_token)))?.probe).toBe(false);
    const stored = JSON.parse(readFileSync(path, "utf8")) as { clients: { id: string }[] };
    expect(stored.clients.map(entry => entry.id)).toContain(client.client_id);
    now += 40 * 24 * 3600; // Grant-holding clients outlive the unused-client window.
    await approval(auth, client, redirect, password);
  });
  test("Google public PKCE client keeps its refresh token across requests", async () => {
    const { auth, password } = fixture();
    const client = await register(auth, [googleRedirects[0]!]);
    const first = await exchange(auth, client, await approval(auth, client, googleRedirects[0]!, password), googleRedirects[0]!);
    const secondResponse = await auth.handle(post(auth.routes.tokenPath, refreshParams(client, first.refresh_token)));
    expect(secondResponse?.status).toBe(200);
    const second = await secondResponse!.json() as Tokens;
    expect(second.refresh_token).toBe(first.refresh_token);
    expect(principal(auth.verifyRequest(bearer(second.access_token)))).toBeDefined();
  });

  test("public clients rotate refresh tokens and old-token replay revokes the grant", async () => {
    const { auth, password } = fixture();
    const client = await register(auth, [openaiRedirect]);
    const code = await approval(auth, client, openaiRedirect, password);
    const first = await exchange(auth, client, code, openaiRedirect);
    const response = await auth.handle(post(auth.routes.tokenPath, refreshParams(client, first.refresh_token)));
    expect(response?.status).toBe(200);
    const next = await response!.json() as Tokens;
    expect(next.refresh_token).not.toBe(first.refresh_token);
    expect(principal(auth.verifyRequest(bearer(next.access_token)))).toBeDefined();
    expect((await auth.handle(post(auth.routes.tokenPath, refreshParams(client, first.refresh_token))))?.status).toBe(400);
    expect(principal(auth.verifyRequest(bearer(next.access_token)))).toBeUndefined();
  });

  test("HTTP MCP requires OAuth on every request, isolates grant sessions and restricts internal probes", async () => {
    const { auth, password, routes } = fixture();
    const clientA = await register(auth, [openaiRedirect]);
    const clientB = await register(auth, [googleRedirects[0]!], "client_secret_post");
    const tokenA = await exchange(auth, clientA, await approval(auth, clientA, openaiRedirect, password), openaiRedirect);
    const tokenB = await exchange(auth, clientB, await approval(auth, clientB, googleRedirects[0]!, password), googleRedirects[0]!);
    let calls = 0;
    const server = await startCustomMcpHttpServer({
      label: "OAuth fixture", authentication: { kind: "oauth", authority: auth }, aliases: ["/tela"],
      createServer() {
        const mcp = new McpServer({ name: "oauth-fixture", version: "1" });
        mcp.registerTool("mutate", { inputSchema: z.object({}) }, async () => { calls++; return { content: [{ type: "text", text: "done" }] }; });
        return mcp;
      },
    });
    const mcpUrl = server.endpointUrl;
    const publicFetch = (url: string | URL, init?: RequestInit) => {
      const target = new URL(url);
      expect(target.origin).toBe(new URL(publicUrl).origin);
      const local = new URL(target.pathname === "/tela" ? "/mcp" : target.pathname, mcpUrl);
      return fetch(local, init);
    };
    const transport = new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { authorization: "Bearer " + tokenA.access_token } } });
    const mcpClient = new Client({ name: "fixture", version: "1" });
    const probeTransport = new StreamableHTTPClientTransport(mcpUrl, { fetch: auth.probeFetch(mcpUrl) });
    const probe = new Client({ name: "probe-fixture", version: "1" });
    const rows: Record<string, string | number | boolean>[] = [];
    const stop = observeDiagnosticEvents(row => rows.push(row));
    try {
      expect(server.authentication).toBe("oauth");
      expect(await auth.verifyDiscovery(new URL(publicUrl), undefined, publicFetch)).toBe(true);
      for (const path of ["/mcp", "/tela"]) expect((await fetch(new URL(path, mcpUrl), { method: "HEAD" })).status).toBe(401);
      const browserChallenge = await fetch(new URL("/tela", mcpUrl), { method: "HEAD", headers: { origin: "https://gemini.google.com" } });
      expect(browserChallenge.headers.get("access-control-allow-origin")).toBe("*");
      expect(browserChallenge.headers.get("access-control-expose-headers")).toContain("www-authenticate");
      expect(browserChallenge.headers.get("www-authenticate")).toContain("resource_metadata=");
      const preflight = await fetch(new URL("/tela", mcpUrl), { method: "OPTIONS", headers: {
        origin: "https://gemini.google.com", "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,mcp-protocol-version",
      } });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-headers")).toContain("mcp-protocol-version");
      const browserInitialize = await fetch(new URL("/tela", mcpUrl), { method: "POST", headers: {
        origin: "https://gemini.google.com", "content-type": "application/json",
      }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
      expect(browserInitialize.status).toBe(401);
      expect(browserInitialize.headers.get("access-control-expose-headers")).toContain("www-authenticate");
      expect((await fetch(new URL("/chatgpt-tela", mcpUrl), { method: "HEAD" })).status).toBe(404);
      expect((await fetch(new URL(routes.authorizationMetadataPaths[1]!, mcpUrl))).status).toBe(200);
      await mcpClient.connect(transport as unknown as Transport);
      expect((await mcpClient.listTools()).tools[0]?.name).toBe("mutate");
      expect(transport.sessionId).toBeTruthy();
      const request = (token: string) => fetch(mcpUrl, { method: "POST", headers: {
        authorization: "Bearer " + token, "mcp-session-id": transport.sessionId!,
        "content-type": "application/json", accept: "application/json, text/event-stream",
      }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "mutate", arguments: {} } }) });
      expect((await request(tokenB.access_token)).status).toBe(404);
      expect(rows.find(row => row.reason_class === "unknown_connection")).toMatchObject({
        entry_class: "grant_mismatch", connection_observed: false, http_status: 404,
      });
      expect(calls).toBe(0);
      await mcpClient.callTool({ name: "mutate", arguments: {} });
      expect(calls).toBe(1);
      await probe.connect(probeTransport as unknown as Transport);
      expect((await probe.listTools()).tools.length).toBe(1);
      await expect(probe.callTool({ name: "mutate", arguments: {} })).rejects.toThrow();
      expect(calls).toBe(1);
      await auth.handle(post(auth.routes.revokePath, { client_id: clientA.client_id, token: tokenA.refresh_token }));
      expect((await request(tokenA.access_token)).status).toBe(401);
      expect(calls).toBe(1);
    } finally {
      stop?.(); await probe.close().catch(() => {}); await mcpClient.close().catch(() => {}); await server.stop();
    }
  });

  test("Google OAuth handles double initialize and stale session discovery with fresh request transports", async () => {
    const { auth, password, routes } = fixture();
    const redirect = googleRedirects[0]!;
    const clientA = await register(auth, [redirect]);
    const clientB = await register(auth, [redirect]);
    const tokenA = await exchange(auth, clientA, await approval(auth, clientA, redirect, password), redirect);
    const tokenB = await exchange(auth, clientB, await approval(auth, clientB, redirect, password), redirect);
    const chatgpt = await register(auth, [openaiRedirect]);
    const chatgptToken = await exchange(auth, chatgpt, await approval(auth, chatgpt, openaiRedirect, password), openaiRedirect);
    expect(principal(auth.verifyRequest(bearer(tokenA.access_token)))?.grantId)
      .not.toBe(principal(auth.verifyRequest(bearer(tokenB.access_token)))?.grantId);
    let created = 0;
    let closed = 0;
    let calls = 0;
    const server = await startCustomMcpHttpServer({
      label: "Gemini fixture", authentication: { kind: "oauth", authority: auth }, maxSessions: 1,
      createServer() {
        const instance = ++created;
        const mcp = new McpServer({ name: "fixture", version: "1" });
        mcp.registerTool("fixture", { inputSchema: z.object({}) }, async () => {
          calls++;
          return { content: [{ type: "text", text: String(instance) }] };
        });
        const close = mcp.close.bind(mcp);
        mcp.close = async () => { closed++; await close(); };
        return mcp;
      },
    });
    const rows: Record<string, string | number | boolean>[] = [];
    const stop = observeDiagnosticEvents(row => rows.push(row));
    const send = (token: string | undefined, message: Record<string, unknown>, session?: string) =>
      fetch(server.endpointUrl, { method: "POST", headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...(session ? { "mcp-session-id": session } : {}),
      }, body: JSON.stringify({ jsonrpc: "2.0", ...message }) });
    const init = { id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
    } };
    const initialized = { method: "notifications/initialized" };
    const list = { id: 2, method: "tools/list" };
    const call = { id: 3, method: "tools/call", params: { name: "fixture", arguments: {} } };
    const result = async (response: Response) => {
      expect(response.status).toBe(200);
      const body = await response.text();
      return JSON.parse(body.split("\n").find(line => line.startsWith("data: "))!.slice(6)).result;
    };
    const stale = "private-cached-session-id";
    try {
      // Keep a stateful session alive even at its capacity limit.
      const stateful = await send(chatgptToken.access_token, init);
      const owned = stateful.headers.get("mcp-session-id")!;
      expect(owned).toBeTruthy();
      await result(stateful);
      expect((await send(chatgptToken.access_token, initialized, owned)).status).toBe(202);
      expect(server.activeSessionCount).toBe(1);

      // Reproduce A initialize, B initialize, B initialized, then tools/list.
      // A previously cached session header must not bind the new request.
      for (const token of [tokenA.access_token, tokenB.access_token]) {
        const response = await send(token, init);
        expect(response.headers.get("mcp-session-id")).toBeNull();
        expect(await result(response)).toMatchObject({ serverInfo: { name: "fixture" } });
      }
      expect((await send(tokenB.access_token, initialized)).status).toBe(202);
      expect(await result(await send(tokenB.access_token, list, stale))).toMatchObject({ tools: [{ name: "fixture" }] });
      expect(await result(await send(tokenB.access_token, list))).toMatchObject({ tools: [{ name: "fixture" }] });
      expect(rows.find(row => row.stage === "mcp_stateless_request" && row.entry_class === "missing"))
        .toMatchObject({ connection_header_present: true });
      const a = await result(await send(tokenA.access_token, call, stale));
      const b = await result(await send(tokenB.access_token, call, stale));
      expect(a.content[0].text).not.toBe(b.content[0].text);
      expect(calls).toBe(2);
      expect(server.activeSessionCount).toBe(1);
      expect(closed).toBe(created - 1);

      // Even a valid Google grant cannot use another grant's live transport.
      expect((await send(tokenB.access_token, call, owned)).status).toBe(404);
      expect((await send(undefined, call, stale)).status).toBe(401);
      expect((await send(chatgptToken.access_token, list, stale)).status).toBe(404);
      expect((await send(chatgptToken.access_token, list)).status).toBe(400);
      expect(calls).toBe(2);
      expect((await result(await send(chatgptToken.access_token, call, owned))).content[0].text).toBe("1");
      expect(calls).toBe(3);
      await auth.handle(post(routes.revokePath, { client_id: clientB.client_id, token: tokenB.refresh_token }));
      expect((await send(tokenB.access_token, call, stale)).status).toBe(401);
      expect(calls).toBe(3);
      const serialized = JSON.stringify(rows);
      for (const secretValue of [owned, stale, tokenA.access_token, tokenB.access_token, chatgptToken.access_token,
        principal(auth.verifyRequest(bearer(tokenA.access_token)))!.grantId]) expect(serialized).not.toContain(secretValue);
    } finally {
      stop?.(); await server.stop();
    }
    expect(closed).toBe(created);
  });

  test("classifies every 401 rejection reason in diagnostics without changing RFC 6750 responses or leaking tokens", async () => {
    let now = 2_000_000;
    const { auth, path, password } = fixture(() => now);
    const client = await register(auth, [googleRedirects[0]!], "client_secret_post");
    const issued = await exchange(auth, client, await approval(auth, client, googleRedirects[0]!, password), googleRedirects[0]!);
    const unknownToken = "u".repeat(43);
    const malformedHeader = "Bearer short-malformed-token";
    const tokenDigest = (value: string) => createHash("sha256").update(value).digest("base64url");

    // Direct verifyRequest checks for existing decision branches.
    expect(auth.verifyRequest(new Request(publicUrl))).toEqual({ ok: false, reason: "missing" });
    expect(auth.verifyRequest(new Request(publicUrl, { headers: { authorization: "" } }))).toEqual({ ok: false, reason: "malformed" });
    expect(auth.verifyRequest(new Request(publicUrl, { headers: { authorization: malformedHeader } }))).toEqual({ ok: false, reason: "malformed" });
    expect(auth.verifyRequest(bearer(unknownToken))).toEqual({ ok: false, reason: "unknown" });
    expect(auth.verifyRequest(bearer(issued.access_token))).toMatchObject({ ok: true, principal: { probe: false } });

    // Prepare persisted state variants for expired, revoked (missing grant), and resource_mismatch.
    const baseState = JSON.parse(readFileSync(path, "utf8")) as {
      version: 1; issuer: string; ownerToken: string; clients: unknown[];
      grants: Array<{ id: string; clientId: string; resource: string; refreshHash: string; previousRefreshHashes: string[]; expires: number }>;
      access: Array<{ hash: string; grantId: string; expires: number }>;
    };
    const revokedToken = "r".repeat(43);
    const mismatchToken = "m".repeat(43);
    const grantExpiredToken = "g".repeat(43);
    const mismatchGrantId = "M".repeat(43);
    const expiredGrantId = "G".repeat(43);
    const persisted = {
      ...baseState,
      grants: [
        ...baseState.grants,
        { ...baseState.grants[0]!, id: mismatchGrantId, resource: "https://fixture.invalid/chatgpt-tela" },
        { ...baseState.grants[0]!, id: expiredGrantId, expires: now - 1 },
      ],
      access: [
        ...baseState.access,
        { hash: tokenDigest(revokedToken), grantId: "X".repeat(43), expires: now + 3600 },
        { hash: tokenDigest(mismatchToken), grantId: mismatchGrantId, expires: now + 3600 },
        { hash: tokenDigest(grantExpiredToken), grantId: expiredGrantId, expires: now + 3600 },
      ],
    };
    writeFileSync(path, JSON.stringify(persisted) + "\n", { mode: 0o600 });
    const reloaded = new RemoteOAuthAuthority({ publicUrl, statePath: path, now: () => now });

    expect(reloaded.verifyRequest(bearer(revokedToken))).toEqual({ ok: false, reason: "revoked" });
    expect(reloaded.verifyRequest(bearer(mismatchToken))).toEqual({ ok: false, reason: "resource_mismatch" });
    expect(reloaded.verifyRequest(bearer(grantExpiredToken))).toEqual({ ok: false, reason: "expired" });

    const rows: Record<string, string | number | boolean>[] = [];
    const stop = observeDiagnosticEvents(row => rows.push(row));
    const server = await startCustomMcpHttpServer({
      label: "OAuth reason fixture",
      authentication: { kind: "oauth", authority: reloaded },
      aliases: ["/tela"],
      createServer: () => new McpServer({ name: "oauth-reason-fixture", version: "1" }),
    });
    const target = new URL("/tela", server.endpointUrl);
    const rejectedReasons = () => rows
      .filter(row => row.event === "chatgpt_tela_mcp" && row.stage === "mcp_http_rejected")
      .map(row => ({ reason_class: row.reason_class, http_status: row.http_status }));
    try {
      const missingRes = await fetch(target, { method: "HEAD" });
      expect(missingRes.status).toBe(401);
      expect(missingRes.headers.get("www-authenticate")).toContain("resource_metadata=");
      expect(missingRes.headers.get("www-authenticate")).not.toContain("invalid_token");

      const cases: Array<{ header: string; expected: string }> = [
        { header: malformedHeader, expected: "oauth_token_malformed" },
        { header: "Bearer " + unknownToken, expected: "oauth_token_unknown" },
        { header: "Bearer " + revokedToken, expected: "oauth_token_revoked" },
        { header: "Bearer " + mismatchToken, expected: "oauth_token_resource_mismatch" },
      ];
      for (const item of cases) {
        const res = await fetch(target, { method: "HEAD", headers: { authorization: item.header } });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
      }

      now += 3601;
      const expiredRes = await fetch(target, { method: "HEAD", headers: { authorization: "Bearer " + issued.access_token } });
      expect(expiredRes.status).toBe(401);
      expect(expiredRes.headers.get("www-authenticate")).toContain('error="invalid_token"');

      expect(rejectedReasons()).toEqual([
        { reason_class: "oauth_token_missing", http_status: 401 },
        { reason_class: "oauth_token_malformed", http_status: 401 },
        { reason_class: "oauth_token_unknown", http_status: 401 },
        { reason_class: "oauth_token_revoked", http_status: 401 },
        { reason_class: "oauth_token_resource_mismatch", http_status: 401 },
        { reason_class: "oauth_token_expired", http_status: 401 },
      ]);

      const serialized = JSON.stringify(rows);
      for (const secretValue of [
        issued.access_token, issued.refresh_token, unknownToken, revokedToken, mismatchToken, grantExpiredToken,
        malformedHeader, tokenDigest(issued.access_token), tokenDigest(unknownToken),
        tokenDigest(revokedToken), tokenDigest(mismatchToken),
      ]) {
        expect(serialized).not.toContain(secretValue);
      }
    } finally {
      stop?.();
      await server.stop();
    }
  });
});
