import { PRODUCT_BRAND, diagnosticFailureFields, diagnosticFingerprint, emitDiagnosticEvent } from "@tela/core";
import { observeMcpEnvelope } from "./transport-diagnostics";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { startWebHttpServer } from "@tela/http-host";
import { McpDrainCounter } from "./drain-counter";
import type { RemoteOAuthAuthority } from "./remote-oauth";

const DEFAULT_HOSTNAME = "127.0.0.1";
const DEFAULT_PATH = "/mcp";
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 16;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 120_000;
// OAuth-authenticated public MCP endpoints also serve browser clients. A
// browser must be able to read the 401 challenge and session identifier, and
// its preflight must complete before bearer authentication is evaluated.
const oauthMcpCors = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
};

export type McpHttpAuthentication =
  | { readonly kind: "none" }
  | { readonly kind: "oauth"; readonly authority: RemoteOAuthAuthority }
  | { readonly kind: "bearer"; readonly token?: string };

export interface McpHttpServer {
  readonly hostname: string;
  readonly port: number;
  readonly endpointUrl: URL;
  readonly authentication: "none" | "bearer" | "oauth";
  readonly bearerToken?: string;
  readonly activeSessionCount: number;
  /** Stop new requests and wait for admitted POST response completion or disconnect. */
  drain(signal?: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

interface SessionEntry {
  readonly grantId?: string;
  readonly transport: WebStandardStreamableHTTPServerTransport;
  readonly connectionFingerprint: string;
  readonly server: McpServer;
  closed: boolean;
  transportClosed: boolean;
  serverClosed: boolean;
  closing?: Promise<void>;
  inFlightRequests: number;
  lastUsedAtMs: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

export type CustomMcpHttpAuthentication = McpHttpAuthentication;
export type CustomMcpHttpServer = McpHttpServer;

function errorResponse(status: number, message: string): Response {
  return Response.json({
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  }, { status });
}

function bearer(request: Request): string | undefined {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return undefined;
  const token = authorization.slice("Bearer ".length).trim();
  return token || undefined;
}

function sameSecret(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function normalizePath(value: string | undefined): string {
  const path = value ?? DEFAULT_PATH;
  if (!path.startsWith("/") || path.includes("?") || path.includes("#") || path.includes("\u0000")) {
    throw new Error("MCP HTTP path must be an absolute URL pathname");
  }
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

/**
 * Start Tela's Streamable HTTP MCP endpoint.
 *
 * Each MCP session gets its own SDK transport/server pair while all pairs share the exact same
 * Chat service. Session storage is bounded and event-driven. The endpoint binds loopback by default
 * so an exposure provider can own public reachability separately.
 */
async function startMcpHttpServer(input: {
  readonly createServer: (initialUrl: URL) => McpServer;
  readonly label: string;
  readonly hostname?: string;
  readonly port?: number;
  readonly path?: string;
  readonly aliases?: readonly string[];
  readonly authentication?: McpHttpAuthentication;
  readonly maxRequestBodyBytes?: number;
  readonly maxSessions?: number;
  readonly sessionIdleTimeoutMs?: number;
}): Promise<McpHttpServer> {
  const hostname = input.hostname ?? DEFAULT_HOSTNAME;
  const path = normalizePath(input.path);
  const paths = new Set([path, ...(input.aliases ?? []).map(normalizePath)]);
  const maxRequestBodyBytes = input.maxRequestBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxSessions = input.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const sessionIdleTimeoutMs = input.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
  if (!Number.isSafeInteger(maxRequestBodyBytes) || maxRequestBodyBytes < 1) {
    throw new Error(`${input.label} MCP maxRequestBodyBytes must be a positive safe integer`);
  }
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) {
    throw new Error(`${input.label} MCP maxSessions must be a positive safe integer`);
  }
  if (!Number.isSafeInteger(sessionIdleTimeoutMs) || sessionIdleTimeoutMs < 1) {
    throw new Error(`${input.label} MCP sessionIdleTimeoutMs must be a positive safe integer`);
  }

  const requestedAuth = input.authentication ?? { kind: "bearer" as const };
  const oauth = requestedAuth.kind === "oauth" ? requestedAuth.authority : undefined;
  const bearerToken = requestedAuth.kind === "bearer"
    ? requestedAuth.token ?? randomBytes(32).toString("base64url")
    : undefined;
  if (bearerToken !== undefined && bearerToken.length < 32) {
    throw new Error(`${input.label} MCP bearer token must contain at least 32 characters`);
  }

  const sessions = new Map<string, SessionEntry>();
  const statelessConnections = new Set<SessionEntry>();
  let pendingInitializations = 0;
  let admissionClosed = false;
  const pendingResponses = new McpDrainCounter();
  let stopping: Promise<void> | undefined;
  let webClosed = false;

  const clearIdleTimer = (entry: SessionEntry): void => {
    if (!entry.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  };

  const closeEntry = (sessionId: string | undefined, entry: SessionEntry): Promise<void> => {
    if (entry.closing) return entry.closing;
    entry.closed = true;
    clearIdleTimer(entry);
    return entry.closing = (async () => {
      const results = await Promise.allSettled([
        ...(entry.transportClosed ? [] : [(async () => { await entry.transport.close(); entry.transportClosed = true; })()]),
        ...(entry.serverClosed ? [] : [(async () => { await entry.server.close(); entry.serverClosed = true; })()]),
      ]);
      if (entry.transportClosed && entry.serverClosed) {
        if (sessionId === undefined) statelessConnections.delete(entry);
        else if (sessions.get(sessionId) === entry) sessions.delete(sessionId);
      }
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "MCP session cleanup failed");
    })().catch(error => { delete entry.closing; throw error; });
  };

  const reportSessionCloseFailure = (error: unknown): void => {
    emitDiagnosticEvent("chatgpt_tela_mcp", "mcp_session_close_failed", diagnosticFailureFields(error));
  };

  const armIdleTimer = (sessionId: string, entry: SessionEntry): void => {
    clearIdleTimer(entry);
    if (entry.closed || entry.inFlightRequests !== 0 || sessions.get(sessionId) !== entry) return;
    const timer = setTimeout(() => {
      if (entry.closed || entry.inFlightRequests !== 0 || sessions.get(sessionId) !== entry) return;
      void closeEntry(sessionId, entry).catch(reportSessionCloseFailure);
    }, sessionIdleTimeoutMs);
    timer.unref?.();
    entry.idleTimer = timer;
  };

  const handleOwnedSessionRequest = async (
    sessionId: string,
    entry: SessionEntry,
    request: Request,
    parsedBody: unknown,
  ): Promise<Response> => {
    clearIdleTimer(entry);
    entry.inFlightRequests += 1;
    entry.lastUsedAtMs = Date.now();
    try {
      if (request.method === "POST") observeMcpEnvelope(parsedBody, entry.connectionFingerprint, "received");
      return await entry.transport.handleRequest(
        request,
        request.method === "POST" ? { parsedBody } : undefined,
      );
    } finally {
      entry.inFlightRequests -= 1;
      entry.lastUsedAtMs = Date.now();
      armIdleTimer(sessionId, entry);
    }
  };

  const oldestIdleSession = (): readonly [string, SessionEntry] | undefined => {
    let selected: readonly [string, SessionEntry] | undefined;
    for (const candidate of sessions.entries()) {
      const [, entry] = candidate;
      if (entry.closed || entry.inFlightRequests !== 0) continue;
      if (!selected || entry.lastUsedAtMs < selected[1].lastUsedAtMs) selected = candidate;
    }
    return selected;
  };

  const createSession = async (initialUrl: URL, grantId?: string, stateless = false): Promise<SessionEntry> => {
    const server = input.createServer(initialUrl);
    let entry: SessionEntry | undefined;
    const transport = new WebStandardStreamableHTTPServerTransport({
      ...(stateless ? {} : { sessionIdGenerator: randomUUID }),
      maxRequestBodySize: maxRequestBodyBytes,
      keepAliveMs: 15_000,
      onsessioninitialized(sessionId) {
        if (!entry) throw new Error(`${input.label} MCP session initialized before ownership was ready`);
        sessions.set(sessionId, entry);
      },
    });
    const connectionFingerprint = diagnosticFingerprint(randomUUID());
    const send = transport.send.bind(transport);
    transport.send = async (...args) => {
      try { await send(...args); }
      catch (error) {
        emitDiagnosticEvent("chatgpt_tela_mcp", "mcp_transport_send_failed", { connection_fingerprint: connectionFingerprint, ...diagnosticFailureFields(error) });
        throw error;
      }
      observeMcpEnvelope(args[0], connectionFingerprint, "emitted");
    };
    entry = {
      ...(grantId !== undefined ? { grantId } : {}),
      connectionFingerprint,
      transport,
      server,
      closed: false,
      transportClosed: false,
      serverClosed: false,
      inFlightRequests: 0,
      lastUsedAtMs: Date.now(),
      idleTimer: undefined,
    };
    if (stateless) statelessConnections.add(entry);
    transport.onclose = () => {
      const sessionId = transport.sessionId;
      if (!sessionId) return;
      const owned = sessions.get(sessionId);
      if (owned === entry && !entry!.closed) {
        entry!.transportClosed = true;
        void closeEntry(sessionId, entry!).catch(reportSessionCloseFailure);
      }
    };
    try {
      await server.connect(transport);
      return entry;
    } catch (error) {
      if (stateless) await closeEntry(undefined, entry).catch(reportSessionCloseFailure);
      else {
        entry.closed = true;
        await Promise.allSettled([transport.close(), server.close()]);
      }
      throw error;
    }
  };

  const webServer = await startWebHttpServer({
    hostname,
    port: input.port ?? 0,
    maxRequestBodyBytes,
    requestTooLarge: () => errorResponse(413, "MCP request body is too large"),
    async fetch(request, lifecycle) {
      const browserOauth = oauth !== undefined && paths.has(new URL(request.url).pathname);
      const response = await (async (): Promise<Response> => {
      if (admissionClosed) return errorResponse(503, `${PRODUCT_BRAND.name} ${input.label} MCP server is stopping`);
      if (browserOauth && request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
        "access-control-allow-methods": "GET, HEAD, POST, DELETE, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id, mcp-method, mcp-name",
        "access-control-max-age": "600",
      } });
      const url = new URL(request.url);
      if (oauth) {
        try {
          const authorizationResponse = await oauth.handle(request);
          if (authorizationResponse) return authorizationResponse;
        } catch {
          return Response.json({ error: "server_error" }, { status: 500, headers: { "cache-control": "no-store" } });
        }
      }
      if (!paths.has(url.pathname)) return new Response(null, { status: 404 });
      if (url.searchParams.has("tela-tools")) {
        return errorResponse(400, "The tela-tools selector is retired; use the MCP endpoint without it");
      }
      // Origin is a DNS-rebinding guard for loopback secrets. An OAuth route is
      // authorized only by its bearer token, and hosted clients (Gemini) send
      // their own Origin while registering, so it is not refused there.
      if (!oauth && request.headers.has("origin")) {
        emitDiagnosticEvent("chatgpt_tela_mcp", "mcp_http_rejected", { reason_class: "browser_origin", http_status: 403 });
        return errorResponse(403, "Browser-origin MCP requests are not accepted");
      }
      if (bearerToken !== undefined && !sameSecret(bearer(request), bearerToken)) {
        emitDiagnosticEvent("chatgpt_tela_mcp", "mcp_http_rejected", { reason_class: "authentication_rejected", http_status: 401 });
        return Response.json({
          jsonrpc: "2.0",
          error: { code: -32001, message: `Invalid ${PRODUCT_BRAND.name} MCP authorization` },
          id: null,
        }, { status: 401, headers: { "www-authenticate": "Bearer" } });
      }
      const verification = oauth?.verifyRequest(request);
      if (oauth && verification && !verification.ok) {
        emitDiagnosticEvent("chatgpt_tela_mcp", "mcp_http_rejected", {
          reason_class: `oauth_token_${verification.reason}`,
          http_status: 401,
        });
        return oauth.challenge(request);
      }
      const principal = verification?.ok ? verification.principal : undefined;

      // GET SSE can be long-lived. Wait only for accepted POST response boundaries,
      // not idle client streams. The Gateway also tracks actual backend dispatches.
      if (request.method === "POST") {
        const end = pendingResponses.enter();
        void lifecycle.responseFinished.then(end, end);
      }
      const sessionId = request.headers.get("mcp-session-id") ?? undefined;
      let parsedBody: unknown;
      if (request.method === "POST") {
        try {
          parsedBody = await request.json();
        } catch {
          emitDiagnosticEvent("chatgpt_tela_mcp", "mcp_http_rejected", { reason_class: "invalid_json", http_status: 400,
            connection_observed: false, connection_header_present: sessionId !== undefined });
          return errorResponse(400, "MCP request body must be valid JSON");
        }
        if (principal?.probe) {
          const message = parsedBody as { method?: unknown; params?: { name?: unknown; arguments?: { query?: unknown } } } | null;
          const method = message?.method;
          if (!message || Array.isArray(message) || !(method === "initialize" || method === "notifications/initialized" || method === "tools/list" || method === "ping")) {
            return errorResponse(403, "Internal MCP probe is limited to protocol discovery");
          }
        }
      }

      // Gemini's hosted client does not reliably recover from an unknown session
      // by initializing again. Use the SDK's legacy stateless HTTP mode for
      // Google OAuth grants from initialize onward. Remove this compatibility
      // path when Gemini reliably negotiates and recovers stateful MCP sessions.
      // An existing session is still accessible ONLY with its owning grant.
      const stateless = principal?.stateless === true;
      let entryClass: "missing" | "closed" | "grant_mismatch" | undefined;
      if (sessionId) {
        const entry = sessions.get(sessionId);
        if (entry && !entry.closed && (!oauth || entry.grantId === principal?.grantId)) {
          return handleOwnedSessionRequest(sessionId, entry, request, parsedBody);
        }
        entryClass = !entry ? "missing" : oauth && entry.grantId !== principal?.grantId ? "grant_mismatch" : "closed";
        if (!stateless || entryClass === "grant_mismatch" || request.method !== "POST") {
          if (request.method === "POST") observeMcpEnvelope(parsedBody, undefined, "received");
          emitDiagnosticEvent("chatgpt_tela_mcp", "mcp_http_rejected", { reason_class: "unknown_connection", http_status: 404,
            entry_class: entryClass, connection_observed: false, connection_header_present: true });
          return errorResponse(404, "Unknown or closed MCP session");
        }
      }

      if (stateless) {
        // No standalone SSE stream or DELETE session lifecycle in stateless mode.
        if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
        if (lifecycle.signal.aborted || statelessConnections.size >= maxSessions) {
          return errorResponse(503, `${input.label} MCP request capacity reached`);
        }
        // Unknown/expired session headers are never used to recover any state.
        // Each authorized POST receives its own transport and server, with a
        // separate concurrency budget so it cannot evict a stateful session.
        try {
          const entry = await createSession(url, principal.grantId, true);
          void lifecycle.responseFinished.then(() => closeEntry(undefined, entry)).catch(reportSessionCloseFailure);
          emitDiagnosticEvent("chatgpt_tela_mcp", "mcp_stateless_request", {
            connection_header_present: sessionId !== undefined, ...(entryClass ? { entry_class: entryClass } : {}),
            connection_fingerprint: entry.connectionFingerprint,
          });
          observeMcpEnvelope(parsedBody, entry.connectionFingerprint, "received");
          return await entry.transport.handleRequest(request, { parsedBody });
        } catch {
          return errorResponse(503, "Unable to handle stateless MCP request");
        }
      }

      if (request.method !== "POST" || !isInitializeRequest(parsedBody)) {
        if (request.method === "POST") observeMcpEnvelope(parsedBody, undefined, "received");
        emitDiagnosticEvent("chatgpt_tela_mcp", "mcp_http_rejected", { reason_class: "missing_connection", http_status: 400,
          connection_observed: false, connection_header_present: request.headers.has("mcp-session-id"),
          protocol_header_present: request.headers.has("mcp-protocol-version") });
        return errorResponse(400, "MCP request requires a valid session or initialize request");
      }

      let reclaimed: Promise<void> | undefined;
      if (sessions.size + pendingInitializations >= maxSessions) {
        const idle = oldestIdleSession();
        if (!idle) return errorResponse(503, `${input.label} MCP session capacity reached`);
        reclaimed = closeEntry(idle[0], idle[1]);
      }
      pendingInitializations += 1;

      let entry: SessionEntry | undefined;
      try {
        await reclaimed;
        entry = await createSession(url, principal?.grantId);
        entry.inFlightRequests += 1;
        entry.lastUsedAtMs = Date.now();
        observeMcpEnvelope(parsedBody, entry.connectionFingerprint, "received");
        const response = await entry.transport.handleRequest(request, { parsedBody });
        if (!entry.transport.sessionId) {
          entry.closed = true;
          await Promise.allSettled([entry.transport.close(), entry.server.close()]);
        } else {
          entry.inFlightRequests -= 1;
          entry.lastUsedAtMs = Date.now();
          armIdleTimer(entry.transport.sessionId, entry);
        }
        return response;
      } catch (error) {
        if (entry) {
          const ownedSessionId = entry.transport.sessionId;
          if (ownedSessionId) await closeEntry(ownedSessionId, entry);
          else if (!entry.closed) {
            entry.closed = true;
            clearIdleTimer(entry);
            await Promise.allSettled([entry.transport.close(), entry.server.close()]);
          }
        }
        return errorResponse(503, error instanceof Error ? error.message : "Unable to create MCP session");
      } finally {
        pendingInitializations -= 1;
      }
      })();
      if (browserOauth) for (const [key, value] of Object.entries(oauthMcpCors)) response.headers.set(key, value);
      return response;
    },
  });

  const port = webServer.port;
  const endpointUrl = new URL(`http://${hostname}:${port}${path}`);

  return {
    hostname,
    port,
    endpointUrl,
    authentication: oauth ? "oauth" : bearerToken === undefined ? "none" : "bearer",
    ...(bearerToken !== undefined ? { bearerToken } : {}),
    get activeSessionCount() { return sessions.size; },
    drain(signal) {
      admissionClosed = true;
      return pendingResponses.wait(signal);
    },
    stop() {
      if (stopping) return stopping;
      admissionClosed = true;
      return stopping = (async () => {
        const cleanup = await Promise.allSettled([
          ...(webClosed ? [] : [(async () => { await webServer.stop(); webClosed = true; })()]),
          ...[...sessions.entries()].map(([sessionId, entry]) => closeEntry(sessionId, entry)),
          ...[...statelessConnections].map(entry => closeEntry(undefined, entry)),
        ]);
        const failed = cleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failed.length) throw new AggregateError(failed.map(result => result.reason), "MCP HTTP cleanup failed");
      })().catch(error => { stopping = undefined; throw error; });
    },
  };
}

export async function startCustomMcpHttpServer(input: {
  readonly createServer: (initialUrl: URL) => McpServer;
  readonly label: string;
  readonly hostname?: string;
  readonly port?: number;
  readonly path?: string;
  readonly aliases?: readonly string[];
  readonly authentication?: CustomMcpHttpAuthentication;
  readonly maxRequestBodyBytes?: number;
  readonly maxSessions?: number;
  readonly sessionIdleTimeoutMs?: number;
}): Promise<CustomMcpHttpServer> {
  return startMcpHttpServer(input);
}
