import { OWNERSHIP_MARKERS } from "@tela/product-lifecycle";
import { mcpDisplayNames, readProductPreferences } from "@tela/product-config";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { diagnosticFailureClass, emitDiagnosticEvent } from "@tela/core";
import { DynamicChatBackend, createPublicMcpServer } from "@tela/gateway";
import { prepareOwnedDirectory, readOwnershipManifest, registerLocalMarketplace, resolveProductPaths,
  withPackagedTransitionOwner, type ProductPaths } from "@tela/product-lifecycle";
import { LocalChatPermissionError, readServiceRuntimeDescriptor, type LocalChatPermissionMode } from "@tela/service-protocol";
import { ServiceHttpError } from "@tela/service-protocol/client";
import { refreshOwnedLocalChatPlugin, prepareLocalChatPlugin } from "./plugin-package";

function isConnectionRefusedError(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    const item = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (item.code === "ECONNREFUSED" || item.code === "ConnectionRefused") return true;
    if (typeof item.message === "string" && (item.message.includes("ECONNREFUSED") || item.message.includes("Unable to connect"))) return true;
    current = item.cause;
  }
  return false;
}

function classifyLocalMcpBackendFailure(error: unknown, resolverReason?: string): string | undefined {
  if (error instanceof LocalChatPermissionError) return undefined;
  if (resolverReason) return resolverReason;
  if (error instanceof ServiceHttpError) return error.httpStatus === 401 ? "stale_descriptor" : undefined;
  if (isConnectionRefusedError(error)) return "connection_refused";
  const cls = diagnosticFailureClass(error);
  return cls === "transport_failure" || cls === "timeout" || cls === "unavailable" ? cls : undefined;
}

/** The installed service's local runtime descriptor is the only backend selector. */
function createDeviceLocalChatBackend(paths: ProductPaths = resolveProductPaths(), permissionMode?: LocalChatPermissionMode, autoStart = false) {
  const mode = permissionMode ?? "full";
  const emit = (stage: string, extra?: Readonly<Record<string, string>>) =>
    emitDiagnosticEvent("chatgpt_tela_service", stage, { transport: "local", mode, ...extra });
  const install = readOwnershipManifest(paths.installManifest);
  if (!install) {
    emit("local_mcp_backend_failed", { reason_class: "not_installed" });
    throw new Error("Tela is not installed on this computer");
  }
  let backendState: string | undefined;
  let resolverReason: string | undefined;
  const backend = new DynamicChatBackend(() => {
    // An existing stdio session must not retain access after local removal or
    // attach itself to a replacement installation with a different owner.
    if (readOwnershipManifest(paths.installManifest)?.installId !== install.installId) {
      resolverReason = "not_installed";
      return undefined;
    }
    const descriptor = readServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"));
    if (!descriptor) {
      resolverReason = "chat_service_missing";
      if (!autoStart) throw Error("Tela Chat backend is unavailable [auto_start_not_enabled]: start Chat explicitly or opt in with local-mcp --auto-start.");
      return undefined;
    }
    if (descriptor.service !== "chat" || descriptor.installId !== install.installId) {
      resolverReason = "stale_descriptor";
      return undefined;
    }
    return descriptor;
  }, permissionMode);
  const observe = async <T>(run: () => Promise<T>): Promise<T> => {
    resolverReason = undefined;
    try {
      const result = await run();
      if (backendState?.startsWith("failed:")) emit("local_mcp_backend_recovered");
      backendState = "healthy";
      return result;
    } catch (error) {
      const reason = classifyLocalMcpBackendFailure(error, resolverReason);
      if (reason) {
        const nextState = `failed:${reason}`;
        if (backendState !== nextState) {
          backendState = nextState;
          emit("local_mcp_backend_failed", { reason_class: reason });
        }
      } else {
        if (backendState?.startsWith("failed:")) emit("local_mcp_backend_recovered");
        backendState = "healthy";
      }
      throw error;
    }
  };
  return {
    call: (capability: string, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal) => observe(() => backend.call(capability, arguments_, signal)),
    inventory: (query?: string) => observe(() => backend.inventory(query)),
    resolveCapability: (capability: string) => observe(() => backend.resolveCapability(capability)),
  };
}

export function createDeviceLocalChatMcpServer(paths?: ProductPaths, permissionMode?: LocalChatPermissionMode, autoStart = false) {
  // Reuse the public Chat tool/asset registration; omit the Native tool bridge entirely.
  const chat = createDeviceLocalChatBackend(paths, permissionMode, autoStart);
  emitDiagnosticEvent("chatgpt_tela_service", "local_mcp_started", { transport: "local", mode: permissionMode ?? "full" });
  const title = mcpDisplayNames(readProductPreferences(join((paths ?? resolveProductPaths()).configRoot, "preferences-v1.json"))).local;
  const permission = permissionMode === undefined ? {} : { localPermissionMode: permissionMode };
  return createPublicMcpServer({ chat, transport: "local", title, ...permission });
}

export async function serveDeviceLocalChatStdio(paths?: ProductPaths, permissionMode?: LocalChatPermissionMode, autoStart = false): Promise<void> {
  const server = createDeviceLocalChatMcpServer(paths, permissionMode, autoStart);
  await server.connect(new StdioServerTransport());
}

export async function registerDeviceLocalChatPlugin(input: { paths: ProductPaths; launcherExecutablePath: string; marketplacePath: string }) {
  const manifest = readOwnershipManifest(input.paths.installManifest);
  if (!manifest) throw new Error("local marketplace requires an installed Tela product");
  const root = join(input.paths.stateRoot, "install", "local-chat-plugin");
  const resource = { kind: "directory" as const, id: "local-chat-plugin-source", owner: "product" as const, path: root, dataClass: "binary" as const };
  return withPackagedTransitionOwner({ paths: input.paths, installId: manifest.installId }, async () => {
    const prepared = await prepareOwnedDirectory({ manifestPath: input.paths.installManifest, installId: manifest.installId, productVersion: manifest.productVersion, resource });
    if (prepared.state === "external-existing") throw Error("local plugin source belongs to another owner");
    const contents = readdirSync(root).filter(name => !(OWNERSHIP_MARKERS as readonly string[]).includes(name));
    const title = mcpDisplayNames(readProductPreferences(join(input.paths.configRoot, "preferences-v1.json"))).local;
    if (contents.length === 0) prepareLocalChatPlugin(root, input.launcherExecutablePath, title);
    else if (refreshOwnedLocalChatPlugin(root, input.launcherExecutablePath, title) === "customized") {
      return "preserved-user-change";
    }
    return registerLocalMarketplace({ manifestPath: input.paths.installManifest, marketplacePath: input.marketplacePath, pluginPath: join(root, "plugins", "tela-local-chat") });
  });
}

if (import.meta.main) {
  void serveDeviceLocalChatStdio().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
