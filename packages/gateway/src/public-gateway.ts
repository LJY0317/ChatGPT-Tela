import { PRODUCT_IDENTIFIERS } from "@tela/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport, FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ExistingHttpsExposure,
  startCustomMcpHttpExposure,
  type CustomMcpExposureFactory,
  type CustomMcpHttpExposure,
  type RemoteOAuthAuthority,
  REMOTE_OAUTH_SCOPE,
} from "@tela/mcp";
import { createPublicMcpServer, type PublicChatBackend } from "./public-server";
import { RemoteMcpDispatchGate, type RemoteMcpAdmissionCheck } from "./remote-mcp-access";

import { STANDARD_CHAT_TOOL_CAPABILITIES } from "@tela/service-protocol";

export interface PublicGatewayConfig {
  readonly title?: string;
  readonly publicUrl: string;
  readonly localPort: number;
  readonly allowUnauthenticatedPublicEndpoint: boolean;
}

export interface PublicGateway {
  readonly publicMcp: CustomMcpHttpExposure;
  readonly status: {
    readonly exposureKind: string;
    readonly publicEndpoint: string;
  };
  drain(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export interface PublicMcpProbeResult {
  readonly ready: boolean;
  readonly detail?: string;
  readonly chatTools?: "verified" | "unavailable";
  readonly capabilityCount?: number;
}

/** Verify named-tool discovery without opening a workspace. An initialized
 * listener may legitimately have no approved folders. */
export async function probePublicMcp(
  url: URL,
  signal?: AbortSignal,
  fetch?: FetchLike,
  requireAvailable = false,
): Promise<PublicMcpProbeResult> {
  const transport = new StreamableHTTPClientTransport(url, fetch ? { fetch } : undefined);
  const client = new Client({ name: "chatgpt-tela-gateway-probe", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport as unknown as Transport, signal ? { signal } : undefined);
    const listed = await client.listTools(undefined, signal ? { signal } : undefined);
    const expected = new Set<string>(STANDARD_CHAT_TOOL_CAPABILITIES);
    const valid = client.getServerVersion()?.name === PRODUCT_IDENTIFIERS.remoteMcp
      && !listed.nextCursor && listed.tools.length === expected.size
      && listed.tools.every(tool => expected.delete(tool.name) && tool.inputSchema.type === "object");
    if (valid) return { ready: true, chatTools: "verified", capabilityCount: listed.tools.length };
    // An empty listing from Tela's own server means no approved folder yet.
    if (client.getServerVersion()?.name === PRODUCT_IDENTIFIERS.remoteMcp && !listed.nextCursor && listed.tools.length === 0)
      return { ready: !requireAvailable, chatTools: "unavailable", capabilityCount: 0 };
    return { ready: false, chatTools: "unavailable", detail: "Required Tela Chat tools are unavailable or invalid" };
  } catch (error) {
    return { ready: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  }
}

export async function startPublicGateway(input: {
  readonly chat: PublicChatBackend;
  readonly config: PublicGatewayConfig;
  readonly exposure?: CustomMcpExposureFactory;
  readonly signal?: AbortSignal;
  readonly admitRemoteTools?: RemoteMcpAdmissionCheck;
  readonly oauth?: RemoteOAuthAuthority;
}): Promise<PublicGateway> {
  if (input.oauth && input.oauth.routes.resource !== new URL(input.config.publicUrl).href) throw Error("OAuth authority resource does not match the public MCP URL");
  if (!input.oauth && !input.config.allowUnauthenticatedPublicEndpoint) throw Error("Public Gateway authentication is required");
  const gate = new RemoteMcpDispatchGate(input.admitRemoteTools);
  const chat: PublicChatBackend = {
    // Discovery has no workspace effects; it is needed before ingress admits calls.
    inventory: query => input.chat.inventory(query),
    ...(input.chat.resolveCapability ? { resolveCapability: capability => input.chat.resolveCapability!(capability) } : {}),
    call: (capability, args, signal) => gate.run(() => input.chat.call(capability, args, signal)),
  };
  const publicMcp = await startCustomMcpHttpExposure({
    createServer: () => createPublicMcpServer({ chat, transport: "remote",
      ...(input.config.title === undefined ? {} : { title: input.config.title }),
      ...(input.oauth ? { oauthScope: REMOTE_OAUTH_SCOPE } : {}) }),
    label: "public",
    local: { port: input.config.localPort, authentication: input.oauth ? { kind: "oauth", authority: input.oauth } : { kind: "none" },
      // Only the canonical public route is exposed.
      aliases: [PRODUCT_IDENTIFIERS.tailscalePath] },
    allowUnauthenticatedPublicEndpoint: !input.oauth && input.config.allowUnauthenticatedPublicEndpoint,
    exposure: input.exposure ?? (() => new ExistingHttpsExposure({
      url: input.config.publicUrl,
      authentication: input.oauth ? { kind: "oauth" } : { kind: "none" },
      probe: async (endpoint, signal) => input.oauth && !await input.oauth.verifyDiscovery(endpoint.url, signal)
        ? { ready: false, detail: "OAuth discovery failed" } : probePublicMcp(endpoint.url, signal, input.oauth?.probeFetch(endpoint.url)),
    })),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  return Object.freeze({
    publicMcp,
    status: Object.freeze({
      exposureKind: publicMcp.exposureKind,
      publicEndpoint: publicMcp.publicEndpoint.kind === "https"
        ? publicMcp.publicEndpoint.url.href
        : publicMcp.publicEndpoint.tunnelId,
    }),
    async drain(signal?: AbortSignal) { await Promise.all([gate.drain(signal), publicMcp.local.drain(signal)]); },
    close: () => publicMcp.close(),
  });
}
