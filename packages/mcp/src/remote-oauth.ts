import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

/** Fixed approval-page style: white page, one quiet card, system fonts. No external assets. */
const APPROVAL_PAGE_STYLE = [
  "*{box-sizing:border-box}",
  "body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#fff;color:#1d1d1f;font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif}",
  "main{width:100%;max-width:420px;padding:32px;border:1px solid #e5e5ea;border-radius:16px}",
  "h1{margin:0 0 8px;font-size:22px;font-weight:600;letter-spacing:-.01em}",
  ".note{margin:0 0 24px;color:#6e6e73;font-size:14px}",
  "dl{margin:0 0 24px;padding:16px;background:#f5f5f7;border-radius:10px}",
  "dt{color:#6e6e73;font-size:12px;font-weight:500}",
  "dd{margin:0 0 12px;overflow-wrap:anywhere}",
  "dd:last-child{margin-bottom:0}",
  "label{display:block;margin-bottom:6px;font-size:14px;font-weight:500}",
  "input[type=password]{width:100%;padding:10px 12px;border:1px solid #d2d2d7;border-radius:10px;font:inherit;background:#fff;color:inherit}",
  "input[type=password]:focus{outline:2px solid #0071e3;outline-offset:1px;border-color:#0071e3}",
  ".error{margin:8px 0 0;color:#d70015;font-size:14px}",
  "button{width:100%;margin-top:16px;padding:11px 16px;border:0;border-radius:10px;background:#1d1d1f;color:#fff;font:inherit;font-weight:600;cursor:pointer}",
  "button:hover{background:#000}",
  "button:focus-visible{outline:2px solid #0071e3;outline-offset:2px}",
].join("");
const APPROVAL_PAGE_STYLE_HASH = "sha256-" + createHash("sha256").update(APPROVAL_PAGE_STYLE).digest("base64");

export const REMOTE_OAUTH_FILE = "remote-mcp-oauth-v1.json";
const CLIENT_RETENTION_SECONDS = 30 * 24 * 3600;
export const REMOTE_OAUTH_SCOPE = "tela";
const ACCESS_SECONDS = 3600;
const REFRESH_SECONDS = 30 * 24 * 3600;
const FLOW_SECONDS = 300;
const MAX_STORE_BYTES = 4 * 1024 * 1024;
const MAX_CLIENTS = 256;
const MAX_GRANTS = 256;
const MAX_ACCESS = 2048;
const MAX_FLOWS = 256;
const googleHosts = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);
const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
function equal(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
const safeUrl = (value: string) => {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) throw Error("Remote OAuth requires a credential-free HTTPS URL");
  return url;
};
export function allowedRemoteOAuthRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search || url.port) return false;
    if (googleHosts.has(url.hostname)) return /^\/(r|a)\/[A-Za-z0-9._~-]+$/.test(url.pathname);
    if (url.hostname === "chatgpt.com") return url.pathname === "/connector_platform_oauth_redirect"
      || /^\/connector\/oauth\/[A-Za-z0-9._~-]+$/.test(url.pathname);
    if (url.hostname === "claude.ai" || url.hostname === "claude.com") return url.pathname === "/api/mcp/auth_callback";
    return false;
  } catch { return false; }
}

export function remoteOAuthRoutes(publicUrl: string | URL) {
  const resource = safeUrl(String(publicUrl));
  const resources = [resource.href];
  // Each configured service has a distinct issuer, not the shared domain root.
  const issuerPath = resource.pathname === "/" ? "/tela-oauth" : resource.pathname.replace(/\/+$/, "") + "-oauth";
  const issuer = new URL(issuerPath, resource).href;
  const authorizationMetadataPaths = [
    "/.well-known/oauth-authorization-server" + issuerPath,
    issuerPath + "/.well-known/oauth-authorization-server",
  ];
  const resourceMetadataPaths = resources.map(value => "/.well-known/oauth-protected-resource" + (new URL(value).pathname === "/" ? "" : new URL(value).pathname));
  const authorizePath = issuerPath + "/authorize", tokenPath = issuerPath + "/token",
    registerPath = issuerPath + "/register", revokePath = issuerPath + "/revoke";
  const paths = [...authorizationMetadataPaths, ...resourceMetadataPaths, authorizePath, tokenPath, registerPath, revokePath];
  return { resource: resource.href, resources, issuer, authorizationMetadataPaths, resourceMetadataPaths, authorizePath, tokenPath, registerPath, revokePath, paths };
}

const hashSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const clientSchema = z.object({
  id: hashSchema, name: z.string().max(200), redirects: z.array(z.string()).min(1).max(16),
  method: z.enum(["none", "client_secret_post", "client_secret_basic"]),
  secretHash: hashSchema.optional(), created: z.number().int(),
}).strict();
const grantSchema = z.object({
  id: hashSchema, clientId: hashSchema, resource: z.string(), refreshHash: hashSchema,
  previousRefreshHashes: z.array(hashSchema).max(32), expires: z.number().int(),
}).strict();
const accessSchema = z.object({ hash: hashSchema, grantId: hashSchema, expires: z.number().int() }).strict();
const stateSchema = z.object({
  version: z.literal(1), issuer: z.string(), ownerToken: hashSchema,
  clients: z.array(clientSchema).max(MAX_CLIENTS), grants: z.array(grantSchema).max(MAX_GRANTS),
  access: z.array(accessSchema).max(MAX_ACCESS),
}).strict();
type State = z.infer<typeof stateSchema>;
type Registered = z.infer<typeof clientSchema>;
const isGoogleClient = (client: Registered) => client.redirects.every(uri => googleHosts.has(new URL(uri).hostname));
type Grant = z.infer<typeof grantSchema>;
type Flow = { clientId: string; redirect: string; challenge: string; resource: string; state?: string; expires: number };
export interface RemoteOAuthPrincipal {
  readonly grantId: string;
  readonly probe: boolean;
  readonly stateless?: true;
}
export type RemoteOAuthRejectionReason =
  | "missing"
  | "malformed"
  | "unknown"
  | "expired"
  | "revoked"
  | "resource_mismatch";
export type RemoteOAuthVerification =
  | { readonly ok: true; readonly principal: RemoteOAuthPrincipal }
  | { readonly ok: false; readonly reason: RemoteOAuthRejectionReason };

function save(path: string, state: State, first = false): void {
  const body = JSON.stringify(stateSchema.parse(state)) + "\n";
  if (Buffer.byteLength(body) > MAX_STORE_BYTES) throw Error("Remote OAuth state capacity reached");
  const temporary = first ? path : path + ".tmp-" + secret();
  const fd = openSync(temporary, "wx", 0o600);
  let complete = false;
  try {
    writeFileSync(fd, body); fsyncSync(fd); closeSync(fd);
    if (!first) renameSync(temporary, path);
    complete = true;
  } finally {
    if (!complete) {
      try { closeSync(fd); } catch {}
      try { unlinkSync(temporary); } catch {}
    }
  }
}
function load(path: string, issuer: string): State {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const state: State = { version: 1, issuer, ownerToken: secret(), clients: [], grants: [], access: [] };
    save(path, state, true);
    return state;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_STORE_BYTES || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
      throw Error("Remote OAuth state must be a private owned regular file");
    }
    const state = stateSchema.parse(JSON.parse(readFileSync(fd, "utf8")));
    if (state.issuer !== issuer) throw Error("Remote OAuth issuer changed; explicit credential migration is required");
    if (state.clients.some(client => client.redirects.some(uri => !allowedRemoteOAuthRedirect(uri)))) throw Error("Remote OAuth state contains an invalid redirect");
    return state;
  } finally { closeSync(fd); }
}
const noStore = { "cache-control": "no-store", "pragma": "no-cache" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStore });
const error = (kind: string, description: string, status = 400) => json({ error: kind, error_description: description }, status);
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
function unique(params: URLSearchParams): boolean {
  const keys: string[] = [];
  params.forEach((_, key) => keys.push(key));
  return new Set(keys).size === keys.length;
}
async function form(request: Request): Promise<URLSearchParams | undefined> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/x-www-form-urlencoded")) return;
  const body = await request.text();
  if (body.length > 32_768) return;
  const params = new URLSearchParams(body);
  return unique(params) ? params : undefined;
}

/** Single-owner, install-local authorization server. Client and token secrets
 * are hashed; one-time approval tickets and PKCE codes are memory-only.
 * The opaque access token is checked against this issuer's live grant on every
 * request. Nothing trusts forwarded headers, a client label or a session ID. */
export class RemoteOAuthAuthority {
  readonly routes: ReturnType<typeof remoteOAuthRoutes>;
  readonly #statePath: string;
  readonly #resourceName: string;
  #state: State;
  readonly #clock: () => number;
  readonly #tickets = new Map<string, Flow>();
  readonly #codes = new Map<string, Flow>();
  readonly #probeToken = secret();
  readonly #limits = new Map<string, { start: number; count: number }>();
  constructor(input: { publicUrl: string | URL; statePath: string; now?: () => number; resourceName?: string }) {
    this.routes = remoteOAuthRoutes(input.publicUrl);
    this.#statePath = input.statePath;
    this.#resourceName = input.resourceName ?? "Tela Remote";
    this.#state = load(input.statePath, this.routes.issuer);
    this.#clock = input.now ?? (() => Math.floor(Date.now() / 1000));
  }
  #limited(key: string, max: number, window: number): boolean {
    const now = this.#clock();
    let bucket = this.#limits.get(key);
    if (!bucket || bucket.start + window <= now) { bucket = { start: now, count: 0 }; this.#limits.set(key, bucket); }
    return ++bucket.count > max;
  }
  #mutate<T>(fn: (state: State) => T): T {
    const state = structuredClone(this.#state);
    const now = this.#clock();
    state.grants = state.grants.filter(grant => grant.expires > now);
    const ids = new Set(state.grants.map(grant => grant.id));
    state.access = state.access.filter(access => access.expires > now && ids.has(access.grantId));
    const value = fn(state);
    // Prune after the mutation: a token exchange may create the first grant of a client
    // registered long ago. Hosts cache their client_id, so unused clients are kept for
    // CLIENT_RETENTION_SECONDS; MAX_CLIENTS still bounds the count.
    state.clients = state.clients.filter(client => state.grants.some(grant => grant.clientId === client.id) || client.created + CLIENT_RETENTION_SECONDS > now);
    save(this.#statePath, state);
    this.#state = state;
    return value;
  }
  #resource(value: string | null, fallback = this.routes.resource): string | undefined {
    if (value === null) return fallback;
    try {
      const normalized = safeUrl(value).href;
      return this.routes.resources.includes(normalized) ? normalized : undefined;
    } catch { return undefined; }
  }
  #client(id: string | null): Registered | undefined { return this.#state.clients.find(client => client.id === id); }
  #authenticatedClient(request: Request, params: URLSearchParams): Registered | undefined {
    let id = params.get("client_id"), supplied = params.get("client_secret");
    const authorization = request.headers.get("authorization");
    if (authorization) {
      if (id !== null || supplied !== null || !/^Basic [A-Za-z0-9+/=]+$/i.test(authorization)) return;
      try {
        const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
        const sep = decoded.indexOf(":");
        if (sep < 0) return;
        id = decodeURIComponent(decoded.slice(0, sep).replace(/\+/g, " "));
        supplied = decodeURIComponent(decoded.slice(sep + 1).replace(/\+/g, " "));
      } catch { return; }
    }
    const client = this.#client(id);
    if (!client) return;
    if (client.method === "none") return !authorization && supplied === null ? client : undefined;
    if ((client.method === "client_secret_basic") !== Boolean(authorization) || !supplied || !client.secretHash) return;
    return equal(digest(supplied), client.secretHash) ? client : undefined;
  }
  #pruneFlows(map: Map<string, Flow>) {
    const now = this.#clock();
    for (const [key, flow] of map) if (flow.expires <= now) map.delete(key);
  }
  #tokenResponse(state: State, grant: Grant, refresh: string) {
    if (state.access.length >= MAX_ACCESS) throw Error("Remote OAuth access capacity reached");
    const token = secret();
    state.access.push({ hash: digest(token), grantId: grant.id, expires: this.#clock() + ACCESS_SECONDS });
    return { access_token: token, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: REMOTE_OAUTH_SCOPE };
  }
  verifyRequest(request: Request): RemoteOAuthVerification {
    const auth = request.headers.get("authorization");
    if (auth === null) return { ok: false, reason: "missing" };
    if (!/^Bearer [A-Za-z0-9_-]{43}$/i.test(auth)) return { ok: false, reason: "malformed" };
    const token = auth.slice(7);
    if (equal(token, this.#probeToken)) return { ok: true, principal: { grantId: "internal-probe", probe: true } };
    const now = this.#clock();
    const hash = digest(token);
    const entry = this.#state.access.find(item => equal(item.hash, hash));
    if (!entry) return { ok: false, reason: "unknown" };
    if (entry.expires <= now) return { ok: false, reason: "expired" };
    const grant = this.#state.grants.find(item => item.id === entry.grantId);
    if (!grant) return { ok: false, reason: "revoked" };
    if (grant.expires <= now) return { ok: false, reason: "expired" };
    if (!this.routes.resources.includes(grant.resource)) return { ok: false, reason: "resource_mismatch" };
    const client = this.#client(grant.clientId);
    // Transport compatibility only, not an authorization decision. Use the
    // registered OAuth callback family, not request headers or a client name.
    return { ok: true, principal: { grantId: grant.id, probe: false,
      ...(client && isGoogleClient(client) ? { stateless: true } : {}) } };
  }
  /** RFC 6750: absence of credentials is a challenge, not an invalid token.
   * Include an error only when a submitted credential was rejected. */
  challenge(request: Request): Response {
    const metadata = new URL(this.routes.resourceMetadataPaths[0]!, this.routes.resource).href;
    const supplied = request.headers.has("authorization");
    const description = supplied ? "Invalid or expired access token" : "Missing Authorization header";
    const challenge = supplied ? `Bearer error="invalid_token", error_description="${description}", scope="${REMOTE_OAUTH_SCOPE}", resource_metadata="${metadata}"`
      : `Bearer scope="${REMOTE_OAUTH_SCOPE}", resource_metadata="${metadata}"`;
    return Response.json(supplied ? { error: "invalid_token", error_description: description } : { error: "unauthorized" }, { status: 401, headers: { ...noStore,
      "www-authenticate": challenge } });
  }
  async verifyDiscovery(target: URL, signal?: AbortSignal, delegate: FetchLike = fetch): Promise<boolean> {
    try {
      if (target.href !== this.routes.resource) return false;
      const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
      const request = (path: string, method = "GET") => delegate(new URL(path, target), { method, signal: deadline, redirect: "error" });
      const challenge = await request(target.pathname, "HEAD");
      if (challenge.status !== 401 || !challenge.headers.get("www-authenticate")?.includes(new URL(this.routes.resourceMetadataPaths[0]!, target).href)) return false;
      for (let index = 0; index < this.routes.resourceMetadataPaths.length; index++) {
        const response = await request(this.routes.resourceMetadataPaths[index]!);
        if (!response.ok) return false;
        const body = await response.json() as { resource?: unknown; authorization_servers?: unknown[] };
        if (body.resource !== this.routes.resources[index] || body.authorization_servers?.length !== 1 || body.authorization_servers[0] !== this.routes.issuer) return false;
      }
      for (const path of this.routes.authorizationMetadataPaths) {
        const response = await request(path);
        if (!response.ok) return false;
        const body = await response.json() as Record<string, unknown>;
        if (body.issuer !== this.routes.issuer || body.authorization_endpoint !== new URL(this.routes.authorizePath, target).href
          || body.token_endpoint !== new URL(this.routes.tokenPath, target).href || body.registration_endpoint !== new URL(this.routes.registerPath, target).href
          || body.revocation_endpoint !== new URL(this.routes.revokePath, target).href || !Array.isArray(body.code_challenge_methods_supported)
          || !body.code_challenge_methods_supported.includes("S256")) return false;
      }
      return true;
    } catch { return false; }
  }
  /** The startup/status probe is not a user grant and cannot invoke mutations.
   * Never send its secret to redirects or to a destination other than this
   * exact configured probe URL. */
  probeFetch(target: URL, delegate: FetchLike = fetch): FetchLike {
    return (input, init) => {
      if (new URL(input).href !== target.href) throw Error("Remote MCP probe attempted a different URL");
      const headers = new Headers(init?.headers);
      headers.set("authorization", "Bearer " + this.#probeToken);
      return delegate(input, { ...init, headers, redirect: "error" });
    };
  }
  /** Discovery, registration, token and revocation answer cross-origin
   * reads like the MCP SDK auth router: hosted clients (Gemini) run discovery
   * from their web page. They carry no cookies or ambient authority. The
   * consent page keeps its same-origin rule. */
  async handle(request: Request): Promise<Response | undefined> {
    const path = new URL(request.url).pathname;
    if (!this.routes.paths.includes(path)) return undefined;
    if (path === this.routes.authorizePath) return this.#route(request);
    const cors = { "access-control-allow-origin": "*" };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors,
      "access-control-allow-methods": "GET, HEAD, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
      "access-control-max-age": "600" } });
    const response = await this.#route(request);
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  }
  async #route(request: Request): Promise<Response> {
    const url = new URL(request.url), path = url.pathname, method = request.method;
    if (method === "GET" || method === "HEAD") {
      if (this.routes.authorizationMetadataPaths.includes(path)) {
        const metadata = {
          issuer: this.routes.issuer, authorization_endpoint: new URL(this.routes.authorizePath, this.routes.resource).href,
          token_endpoint: new URL(this.routes.tokenPath, this.routes.resource).href, registration_endpoint: new URL(this.routes.registerPath, this.routes.resource).href,
          revocation_endpoint: new URL(this.routes.revokePath, this.routes.resource).href,
          response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
          revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
          code_challenge_methods_supported: ["S256"], scopes_supported: [REMOTE_OAUTH_SCOPE], authorization_response_iss_parameter_supported: true,
        };
        return method === "HEAD" ? new Response(null, { headers: { "content-type": "application/json" } }) : json(metadata);
      }
      const index = this.routes.resourceMetadataPaths.indexOf(path);
      if (index >= 0) return method === "HEAD" ? new Response(null, { headers: { "content-type": "application/json" } }) : json({
        resource: this.routes.resources[index], authorization_servers: [this.routes.issuer],
        scopes_supported: [REMOTE_OAUTH_SCOPE], bearer_methods_supported: ["header"], resource_name: this.#resourceName,
      });
      if (path === this.routes.authorizePath && method === "GET") return this.#begin(url.searchParams);
    }
    if (method !== "POST") return new Response(null, { status: 405, headers: { allow: path === this.routes.authorizePath ? "GET, POST" : "POST" } });
    if (path === this.routes.registerPath) return this.#register(request);
    if (path !== this.routes.authorizePath && path !== this.routes.tokenPath && path !== this.routes.revokePath) return new Response(null, { status: 405 });
    const params = await form(request);
    if (!params) return error("invalid_request", "Invalid form request");
    if (path === this.routes.authorizePath) return this.#approve(request, params);
    if (this.#limited("token", 180, 60)) return error("temporarily_unavailable", "Too many token requests", 429);
    const client = this.#authenticatedClient(request, params);
    if (!client) return error("invalid_client", "Client authentication failed", 401);
    if (path === this.routes.revokePath) {
      const token = params.get("token");
      if (!token) return error("invalid_request", "Missing token");
      const hash = digest(token);
      this.#mutate(state => {
        const grant = state.grants.find(item => item.clientId === client.id && (item.refreshHash === hash || item.previousRefreshHashes.includes(hash)));
        const access = state.access.find(item => item.hash === hash && state.grants.some(g => g.id === item.grantId && g.clientId === client.id));
        const revoked = grant?.id ?? access?.grantId;
        if (revoked) {
          state.grants = state.grants.filter(item => item.id !== revoked);
          state.access = state.access.filter(item => item.grantId !== revoked);
        }
      });
      return new Response(null, { status: 200, headers: noStore });
    }
    return this.#exchange(client, params);
  }
  async #register(request: Request): Promise<Response> {
    if (this.#limited("registration", 60, 3600)) return error("temporarily_unavailable", "Too many registrations", 429);
    if (!request.headers.get("content-type")?.startsWith("application/json")) return error("invalid_client_metadata", "Expected JSON");
    let input: unknown;
    try { input = await request.json(); } catch { return error("invalid_client_metadata", "Invalid registration"); }
    const parsed = OAuthClientMetadataSchema.safeParse(input);
    if (!parsed.success) return error("invalid_client_metadata", "Invalid registration");
    const data = parsed.data;
    if (!data.redirect_uris.length || data.redirect_uris.length > 16 || data.redirect_uris.some(uri => uri.length > 2048 || !allowedRemoteOAuthRedirect(uri))) {
      return error("invalid_redirect_uri", "Use a supported exact host callback URI");
    }
    const method = data.token_endpoint_auth_method ?? "client_secret_basic";
    if (method !== "none" && method !== "client_secret_post" && method !== "client_secret_basic") return error("invalid_client_metadata", "Unsupported client authentication method");
    if (data.grant_types?.some(value => value !== "authorization_code" && value !== "refresh_token")
      || data.response_types?.some(value => value !== "code") || (data.scope && data.scope !== REMOTE_OAUTH_SCOPE)) return error("invalid_client_metadata", "Unsupported OAuth grant or scope");
    const rawSecret = method === "none" ? undefined : secret();
    const client: Registered = { id: secret(), name: (data.client_name ?? "MCP client").slice(0, 200), redirects: [...new Set(data.redirect_uris)], method,
      ...(rawSecret ? { secretHash: digest(rawSecret) } : {}), created: this.#clock() };
    if (!this.#mutate(state => {
      if (state.clients.length >= MAX_CLIENTS) return false;
      state.clients.push(client); return true;
    })) return error("temporarily_unavailable", "Registration capacity reached", 429);
    return json({ client_id: client.id, client_id_issued_at: client.created, client_name: client.name,
      redirect_uris: client.redirects, token_endpoint_auth_method: method,
      ...(rawSecret ? { client_secret: rawSecret, client_secret_expires_at: 0 } : {}),
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }, 201);
  }
  #begin(params: URLSearchParams): Response {
    if (this.#limited("authorize", 120, 60) || !unique(params)) return error("invalid_request", "Authorization request refused");
    const client = this.#client(params.get("client_id"));
    const redirect = params.get("redirect_uri");
    const challenge = params.get("code_challenge");
    const resource = this.#resource(params.get("resource"));
    const state = params.get("state");
    const scope = params.get("scope");
    if (!client || !redirect || !client.redirects.includes(redirect) || !allowedRemoteOAuthRedirect(redirect)) return error("invalid_request", "Unregistered redirect");
    if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || params.get("code_challenge_method") !== "S256" || params.get("response_type") !== "code"
      || !resource || (scope !== null && scope !== REMOTE_OAUTH_SCOPE) || (state?.length ?? 0) > 4096) return error("invalid_request", "Invalid authorization parameters");
    this.#pruneFlows(this.#tickets);
    if (this.#tickets.size >= MAX_FLOWS) return error("temporarily_unavailable", "Approval capacity reached", 429);
    const ticket = secret();
    this.#tickets.set(ticket, { clientId: client.id, redirect, challenge, resource, ...(state !== null ? { state } : {}), expires: this.#clock() + FLOW_SECONDS });
    return this.#approvalPage(ticket, client.name, resource);
  }
  #approvalPage(ticket: string, name: string, resource: string, rejected = false): Response {
    const product = escapeHtml(this.#resourceName);
    return new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<meta name="color-scheme" content="light"><title>Connect ' + product + '</title><style>' + APPROVAL_PAGE_STYLE + '</style>'
      + '<main><h1>Connect ' + product + '</h1><p class="note">Only approve a connection you started yourself. Approved clients can access your allowed local files and run commands under Tela’s existing permissions.</p>'
      + '<dl><dt>Client</dt><dd>' + escapeHtml(name) + '</dd><dt>Resource</dt><dd>' + escapeHtml(resource) + '</dd></dl>'
      + '<form method="post" action="' + escapeHtml(this.routes.authorizePath) + '"><input type="hidden" name="ticket" value="' + ticket + '">'
      + '<label for="owner_token">Owner password</label><input id="owner_token" type="password" name="owner_token" autocomplete="current-password" required autofocus>'
      + (rejected ? '<p class="error" role="alert">Owner password was not accepted.</p>' : '')
      + '<button type="submit">Authorize ' + product + '</button></form></main></html>',
      // HTML form navigation under no-referrer serializes Origin as null.
      // Keep the same-origin approval check without exposing the query string.
      { status: rejected ? 401 : 200, headers: { ...noStore, "content-type": "text/html; charset=utf-8", "referrer-policy": "strict-origin",
        // Chromium applies form-action to every redirect after the submission,
        // and a client callback may redirect again to another origin (Gemini's
        // does). The page has no script or injected markup, so allow HTTPS
        // rather than guess each client's chain; approval itself stays local.
        // The only style is the fixed sheet above, allowed by its exact hash.
        "x-frame-options": "DENY", "content-security-policy": `default-src 'none'; style-src '${APPROVAL_PAGE_STYLE_HASH}'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'` } });
  }
  #approve(request: Request, params: URLSearchParams): Response {
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(this.routes.resource).origin) return error("invalid_request", "Cross-origin approval refused", 403);
    const ticket = params.get("ticket") ?? "";
    const flow = this.#tickets.get(ticket);
    if (!flow || flow.expires <= this.#clock()) return error("invalid_request", "Approval expired; reconnect");
    if (this.#limited("owner-approval", 30, 300)) return error("temporarily_unavailable", "Too many approval attempts", 429);
    if (!equal(params.get("owner_token") ?? "", this.#state.ownerToken)) {
      return this.#approvalPage(ticket, this.#client(flow.clientId)?.name ?? "MCP client", flow.resource, true);
    }
    this.#pruneFlows(this.#codes);
    if (this.#codes.size >= MAX_FLOWS) return error("temporarily_unavailable", "Approval capacity reached", 429);
    this.#tickets.delete(ticket);
    const code = secret();
    this.#codes.set(digest(code), { ...flow, expires: this.#clock() + FLOW_SECONDS });
    const redirect = new URL(flow.redirect);
    redirect.searchParams.set("code", code);
    redirect.searchParams.set("iss", this.routes.issuer);
    if (flow.state !== undefined) redirect.searchParams.set("state", flow.state);
    return new Response(null, { status: 303, headers: { ...noStore, location: redirect.href, "referrer-policy": "no-referrer" } });
  }
  #exchange(client: Registered, params: URLSearchParams): Response {
    const type = params.get("grant_type");
    if (type === "authorization_code") {
      const code = params.get("code") ?? "", verifier = params.get("code_verifier") ?? "";
      const hash = digest(code), flow = this.#codes.get(hash);
      if (!flow || flow.expires <= this.#clock() || flow.clientId !== client.id || params.get("redirect_uri") !== flow.redirect
        || this.#resource(params.get("resource"), flow.resource) !== flow.resource || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
        || !equal(digest(verifier), flow.challenge)) return error("invalid_grant", "Authorization code or PKCE invalid");
      const refresh = secret();
      const result = this.#mutate(state => {
        if (state.grants.length >= MAX_GRANTS) return undefined;
        const grant: Grant = { id: secret(), clientId: client.id, resource: flow.resource, refreshHash: digest(refresh), previousRefreshHashes: [], expires: this.#clock() + REFRESH_SECONDS };
        state.grants.push(grant);
        return this.#tokenResponse(state, grant, refresh);
      });
      if (!result) return error("temporarily_unavailable", "Grant capacity reached", 429);
      this.#codes.delete(hash);
      return json(result);
    }
    if (type !== "refresh_token") return error("unsupported_grant_type", "Unsupported OAuth grant");
    const refresh = params.get("refresh_token") ?? "", hash = digest(refresh);
    const grant = this.#state.grants.find(item => item.clientId === client.id && item.expires > this.#clock() && item.refreshHash === hash);
    if (!grant) {
      const replay = this.#state.grants.find(item => item.clientId === client.id && item.previousRefreshHashes.includes(hash));
      if (replay) this.#mutate(state => { state.grants = state.grants.filter(item => item.id !== replay.id); state.access = state.access.filter(item => item.grantId !== replay.id); });
      return error("invalid_grant", "Refresh token invalid");
    }
    if (this.#resource(params.get("resource"), grant.resource) !== grant.resource || (params.has("scope") && params.get("scope") !== REMOTE_OAUTH_SCOPE)) return error("invalid_grant", "Resource or scope mismatch");
    const result = this.#mutate(state => {
      const current = state.grants.find(item => item.id === grant.id)!;
      // Google's persistent linking requires the same refresh token on each
      // refresh, including public PKCE clients registered with method "none".
      // Other clients retain rotation and replay detection.
      const stable = isGoogleClient(client);
      const next = stable ? refresh : secret();
      if (!stable) {
        current.previousRefreshHashes = [...current.previousRefreshHashes, current.refreshHash].slice(-32);
        current.refreshHash = digest(next);
      }
      current.expires = this.#clock() + REFRESH_SECONDS;
      return this.#tokenResponse(state, current, next);
    });
    return json(result);
  }
}
