import { OWNERSHIP_MARKERS } from "@tela/product-lifecycle";
import { mcpDisplayNames, readProductPreferences } from "@tela/product-config";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DynamicChatBackend, createPublicMcpServer } from "@tela/gateway";
import { prepareOwnedDirectory, readOwnershipManifest, registerLocalMarketplace, resolveProductPaths,
  withPackagedTransitionOwner, type ProductPaths } from "@tela/product-lifecycle";
import { readServiceRuntimeDescriptor, type LocalChatPermissionMode } from "@tela/service-protocol";
import { refreshOwnedLocalChatPlugin, prepareLocalChatPlugin } from "./plugin-package";

/** The installed service's local runtime descriptor is the only backend selector. */
function createDeviceLocalChatBackend(paths: ProductPaths = resolveProductPaths(), permissionMode?: LocalChatPermissionMode, autoStart = false) {
  const install = readOwnershipManifest(paths.installManifest);
  if (!install) throw new Error("Tela is not installed on this computer");
  return new DynamicChatBackend(() => {
    // An existing stdio session must not retain access after local removal or
    // attach itself to a replacement installation with a different owner.
    if (readOwnershipManifest(paths.installManifest)?.installId !== install.installId) return undefined;
    const descriptor = readServiceRuntimeDescriptor(join(paths.serviceRuntime("chat"), "descriptor.json"));
    if (!descriptor && !autoStart) throw Error("Tela Chat backend is unavailable [auto_start_not_enabled]: start Chat explicitly or opt in with local-mcp --auto-start.");
    return descriptor?.service === "chat" && descriptor.installId === install.installId ? descriptor : undefined;
  }, permissionMode);
}

export function createDeviceLocalChatMcpServer(paths?: ProductPaths, permissionMode?: LocalChatPermissionMode, autoStart = false) {
  // Reuse the public Chat tool/asset registration; omit the Native tool bridge entirely.
  const chat = createDeviceLocalChatBackend(paths, permissionMode, autoStart);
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
