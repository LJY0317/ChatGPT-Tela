import { randomUUID } from "node:crypto";
import { DEFAULT_PRODUCT_PREFERENCES, mcpDisplayNames } from "@tela/product-config";
import { existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Prepare an inactive marketplace; installation remains a separate host operation. */
const defaultDisplayName = mcpDisplayNames(DEFAULT_PRODUCT_PREFERENCES).local;

export function prepareLocalChatPlugin(destination: string, launcher?: string, displayName = defaultDisplayName) {
  const root = resolve(destination);
  // Preserve the installed launcher's stable alias across updates.
  const executable = launcher ? resolve(launcher) : undefined;
  const plugin = join(root, "plugins", "tela-local-chat");
  const manifest = join(plugin, ".codex-plugin");
  const catalog = join(root, ".agents", "plugins");
  mkdirSync(manifest, { recursive: true });
  mkdirSync(catalog, { recursive: true });
  if (executable) {
    for (const file of ["server.cjs", "probe.cjs"]) rmSync(join(plugin, file), { force: true });
  }
  const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
  write(join(manifest, "plugin.json"), localPluginManifest(displayName));
  write(join(plugin, ".mcp.json"), localMcpManifest(executable));
  const marketplace = join(catalog, "marketplace.json");
  write(marketplace, localPluginMarketplace());
  writeFileSync(join(root, "README.md"), [
    "Device-local Tela Chat for supported ChatGPT Desktop local threads. Preparation does not install or enable the plugin in ChatGPT.",
    executable ? "Uses this computer's installed Tela launcher and embedded runtime; no Node or runtime copy."
      : "Developer bundle: node plugins/tela-local-chat/server.cjs (Node must be on PATH).",
    "1. Start this computer's Tela Chat service; no HTTPS address or Tailscale is required.",
    "2. Approve local folders in Tela Settings and apply Chat settings if prompted.",
    "3. Install the Tela Local plugin from this marketplace in ChatGPT Desktop's Plugins Directory; this preparation is not host installation.",
    "4. In a supported local Desktop thread, invoke a Chat tool to open an approved workspace and read a file.",
    "The service ownership and loopback descriptor are resolved at call time.",
    "Chat tools only: no Native work tools, discovery of other computers, or remote fallback.",
    "The inactive marketplace is .agents/plugins/marketplace.json; source paths resolve from this output root.",
    "Use a supported personal/repository marketplace; install and enable the plugin in ChatGPT Desktop's Plugins Directory.",
    "ChatGPT controls account-level plugin visibility. Other signed-in devices are not guaranteed to hide the plugin's existence.",
    "Packaging and Native/Codex acceptance do not prove Desktop installation, Work or Electron Web-worker support.",
  ].join("\n") + "\n");
  return { root, plugin, marketplace };
}

export const LOCAL_CHAT_PLUGIN_VERSION = "0.0.5";

function localPluginManifest(displayName: string) {
  return { name: "tela-local-chat", version: LOCAL_CHAT_PLUGIN_VERSION, description: "Device-local Tela MCP",
    mcpServers: "./.mcp.json", interface: { displayName } };
}

function localPluginMarketplace(displayName = defaultDisplayName) {
  return { name: "tela-local-development", interface: { displayName },
    plugins: [{ name: "tela-local-chat", source: { source: "local", path: "./plugins/tela-local-chat" },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }] };
}

// Recognize only former generated files, not arbitrary host or user manifests.
function previousPluginManifest(version: string) {
  return { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "tela-local-chat", version, description: "Device-local Tela Chat MCP" };
}

function localMcpManifest(executable?: string, legacyWorkingDirectory = false) {
  return { $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: { "tela-local-chat": { type: "stdio", command: executable ? basename(executable) : "node",
      ...(executable ? { env: { PATH: dirname(executable) } } : {}),
      args: executable ? ["local-mcp"] : ["${PLUGIN_ROOT}/server.cjs"],
      ...(!executable || legacyWorkingDirectory ? { cwd: "${PLUGIN_ROOT}" } : {}) } } };
}

type GeneratedFile = { path: string; before: string; next: object };

/** Inspect generated files once; custom manifests or MCP settings are never overwritten. */
export function inspectOwnedLocalChatPlugin(destination: string, launcher: string, displayName = defaultDisplayName) {
  validateOwnedLocalChatPlugin(destination);
  const plugin = join(resolve(destination), "plugins", "tela-local-chat");
  const generated = (name: string, next: object): GeneratedFile => {
    const path = join(plugin, name);
    return { path, before: readFileSync(path, "utf8"), next };
  };
  const executable = resolve(launcher);
  const manifest = generated(".codex-plugin/plugin.json", localPluginManifest(displayName));
  const mcp = generated(".mcp.json", localMcpManifest(executable));
  let state: "current" | "outdated" | "customized" = "customized";
  try {
    const parsed = JSON.parse(manifest.before);
    const currentManifest = JSON.stringify(parsed);
    const currentMcp = JSON.stringify(JSON.parse(mcp.before));
    const sameMcp = currentMcp === JSON.stringify(mcp.next);
    const oldLabel = parsed?.interface?.displayName;
    const generatedLabel = typeof oldLabel === "string" && (oldLabel === defaultDisplayName
      || oldLabel.startsWith(defaultDisplayName + " (") && oldLabel.endsWith(")"));
    if (currentManifest === JSON.stringify(manifest.next) && sameMcp) state = "current";
    else if ((["0.0.2", "0.0.3", "0.0.4"].some(version => currentManifest === JSON.stringify(previousPluginManifest(version)))
      || generatedLabel && currentManifest === JSON.stringify(localPluginManifest(oldLabel)))
      && (sameMcp || currentMcp === JSON.stringify(localMcpManifest(executable, true)))) state = "outdated";
  } catch { /* Edited/unreadable contents remain outside automatic replacement. */ }
  return { state, manifest, mcp };
}

function replaceGeneratedFile({ path, before, next }: GeneratedFile): boolean {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    if (readFileSync(path, "utf8") !== before) return false;
    renameSync(temporary, path);
    return true;
  } finally { rmSync(temporary, { force: true }); }
}

/** Refresh the generated source without replacing user edits. */
export function refreshOwnedLocalChatPlugin(destination: string, launcher: string, displayName = defaultDisplayName): "current" | "updated" | "customized" {
  const { state, manifest, mcp } = inspectOwnedLocalChatPlugin(destination, launcher, displayName);
  if (state === "customized") return state;
  // The marketplace is a generated packaging artifact, not the user's personal catalog.
  // Update only the exact former generated catalog.
  const path = join(resolve(destination), ".agents", "plugins", "marketplace.json");
  if (existsSync(path) && lstatSync(path).isFile() && realpathSync(path) === join(realpathSync(destination), ".agents", "plugins", "marketplace.json")) {
    const before = readFileSync(path, "utf8");
    try {
      if (JSON.stringify(JSON.parse(before)) === JSON.stringify(localPluginMarketplace("Tela Local Chat"))) {
        if (!replaceGeneratedFile({ path, before, next: localPluginMarketplace() })) return "customized";
      }
    } catch { /* An edited catalog is not ours to rewrite. */ }
  }
  if (state !== "outdated") return state;
  // Publish the launcher before the manifest; an interrupted replacement is resumable.
  return replaceGeneratedFile(mcp) && replaceGeneratedFile(manifest) ? "updated" : "customized";
}

/** Preserve user edits; existing sources must already use the supported plugin layout. */
export function validateOwnedLocalChatPlugin(destination: string): void {
  const root = resolve(destination);
  const plugin = join(root, "plugins", "tela-local-chat");
  const manifestDirectory = join(plugin, ".codex-plugin");
  const manifest = join(manifestDirectory, "plugin.json");
  const mcp = join(plugin, ".mcp.json");
  // Ownership of the root does not include a linked external plugin.
  if (realpathSync(plugin) !== join(realpathSync(root), "plugins", "tela-local-chat")
    || !existsSync(manifest) || !existsSync(mcp)
    || !lstatSync(manifestDirectory).isDirectory()
    || !lstatSync(manifest).isFile() || !lstatSync(mcp).isFile())
    throw Error("existing local plugin source was modified; preserved");
}
