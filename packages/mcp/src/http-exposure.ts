import {
  startCustomMcpHttpServer,
  type CustomMcpHttpAuthentication,
  type CustomMcpHttpServer,
  type McpHttpAuthentication,
  type McpHttpServer,
} from "./http-server";
import type {
  McpEndpoint,
  McpExposureProvider,
} from "./exposure";

export type CustomMcpExposureFactory = (
  local: CustomMcpHttpServer,
) => McpExposureProvider | Promise<McpExposureProvider>;

export interface CustomMcpHttpExposure {
  readonly kind: "http-exposure";
  readonly local: CustomMcpHttpServer;
  readonly publicEndpoint: McpEndpoint;
  readonly exposureKind: string;
  close(): Promise<void>;
}

export async function startCustomMcpHttpExposure(input: {
  readonly createServer: (initialUrl: URL) => import("@modelcontextprotocol/sdk/server/mcp.js").McpServer;
  readonly label: string;
  readonly exposure: CustomMcpExposureFactory;
  readonly local?: {
    readonly hostname?: string;
    readonly port?: number;
    readonly path?: string;
    readonly aliases?: readonly string[];
    readonly authentication?: CustomMcpHttpAuthentication;
    readonly maxRequestBodyBytes?: number;
    readonly maxSessions?: number;
    readonly sessionIdleTimeoutMs?: number;
  };
  readonly allowUnauthenticatedPublicEndpoint?: boolean;
  readonly signal?: AbortSignal;
}): Promise<CustomMcpHttpExposure> {
  return startMcpHttpExposure({
    exposure: input.exposure,
    ...(input.local ? { local: input.local } : {}),
    ...(input.allowUnauthenticatedPublicEndpoint !== undefined
      ? { allowUnauthenticatedPublicEndpoint: input.allowUnauthenticatedPublicEndpoint }
      : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    startLocal: local => startCustomMcpHttpServer({
      createServer: input.createServer,
      label: input.label,
      ...local,
    }),
  });
}

/**
 * Bind ChatGPT Tela's local Streamable HTTP MCP server to a replaceable public HTTPS exposure.
 *
 * Existing operator-managed routes (for example a DevSpace-managed Tailscale Funnel) can simply
 * return an ExistingHttpsExposure from the factory. A future managed exposure can instead inspect
 * `local.endpointUrl` and create its own route. ChatGPT Tela owns only lifecycles it explicitly starts.
 */
async function startMcpHttpExposure(input: {
  readonly exposure: (local: McpHttpServer) => McpExposureProvider | Promise<McpExposureProvider>;
  readonly startLocal: (input: {
    readonly hostname?: string;
    readonly port?: number;
    readonly path?: string;
    readonly aliases?: readonly string[];
    readonly authentication?: McpHttpAuthentication;
    readonly maxRequestBodyBytes?: number;
    readonly maxSessions?: number;
    readonly sessionIdleTimeoutMs?: number;
  }) => Promise<McpHttpServer>;
  readonly local?: {
    readonly hostname?: string;
    readonly port?: number;
    readonly path?: string;
    readonly aliases?: readonly string[];
    readonly authentication?: McpHttpAuthentication;
    readonly maxRequestBodyBytes?: number;
    readonly maxSessions?: number;
    readonly sessionIdleTimeoutMs?: number;
  };
  readonly allowUnauthenticatedPublicEndpoint?: boolean;
  readonly signal?: AbortSignal;
}): Promise<CustomMcpHttpExposure> {
  const local = await input.startLocal({
    ...(input.local?.hostname ? { hostname: input.local.hostname } : {}),
    ...(input.local?.port !== undefined ? { port: input.local.port } : {}),
    ...(input.local?.path ? { path: input.local.path } : {}),
    ...(input.local?.aliases ? { aliases: input.local.aliases } : {}),
    ...(input.local?.authentication ? { authentication: input.local.authentication } : {}),
    ...(input.local?.maxRequestBodyBytes !== undefined
      ? { maxRequestBodyBytes: input.local.maxRequestBodyBytes }
      : {}),
    ...(input.local?.maxSessions !== undefined ? { maxSessions: input.local.maxSessions } : {}),
    ...(input.local?.sessionIdleTimeoutMs !== undefined
      ? { sessionIdleTimeoutMs: input.local.sessionIdleTimeoutMs }
      : {}),
  });
  let exposure: McpExposureProvider | undefined;
  try {
    exposure = await input.exposure(local);
    const publicEndpoint = await exposure.prepare(input.signal);
    if (publicEndpoint.kind === "https") {
      if (publicEndpoint.url.protocol !== "https:") {
        throw new Error("public MCP exposure must use HTTPS");
      }
      if (publicEndpoint.authentication.kind === "none"
        && input.allowUnauthenticatedPublicEndpoint !== true) {
        throw new Error("public MCP exposure must require authentication");
      }
    } else if (publicEndpoint.authentication.kind !== "openai-tunnel") {
      throw new Error("Secure MCP Tunnel exposure must use OpenAI tunnel authentication");
    }
    const health = await exposure.verify(publicEndpoint, input.signal);
    if (!health.ready) {
      throw new Error(`public MCP exposure verification failed${health.detail ? `: ${health.detail}` : ""}`);
    }

    let stopping: Promise<void> | undefined;
    let exposureStopped = false, localStopped = false;
    return Object.freeze({
      kind: "http-exposure" as const,
      local,
      publicEndpoint,
      exposureKind: exposure.kind,
      close() {
        if (stopping) return stopping;
        stopping = (async () => {
          const results = await Promise.allSettled([
            ...(exposureStopped ? [] : [(async () => { await exposure!.stop(); exposureStopped = true; })()]),
            ...(localStopped ? [] : [(async () => { await local.stop(); localStopped = true; })()]),
          ]);
          const failures = results
            .filter((result): result is PromiseRejectedResult => result.status === "rejected")
            .map(result => result.reason);
          if (failures.length > 0) {
            throw new AggregateError(failures, "MCP exposure shutdown was incomplete");
          }
        })().catch(error => { stopping = undefined; throw error; });
        return stopping;
      },
    });
  } catch (error) {
    await Promise.allSettled([
      ...(exposure ? [exposure.stop()] : []),
      local.stop(),
    ]);
    throw error;
  }
}
