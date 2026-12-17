import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveDefaultDesktopInstallation } from "@tela/default-desktop-target/platform";
import { mcpDisplayNames, readProductPreferences } from "@tela/product-config";
import { diagnosticFailureFields, emitDiagnosticEvent } from "@tela/core";
import { COMMAND_TIMEOUT_MS, FilesystemOwnershipObserver, LOCAL_MARKETPLACE_NAME, observeLocalMarketplaceEntry, readOwnershipManifest,
  resolveProductPaths, withPackagedTransitionOwner, type ProductPathOptions, type ProductPaths } from "@tela/product-lifecycle";
import { LOCAL_CHAT_PLUGIN_VERSION, refreshOwnedLocalChatPlugin, inspectOwnedLocalChatPlugin } from "../../local-mcp/src/plugin-package";

export type LocalPluginState = "prepare" | "install" | "update" | "disabled" | "ready" | "customized" | "unavailable";
export type LocalPluginCommandAction = "list" | "add";

export interface LocalPluginCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface LocalPluginCommandOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface LocalPluginCommandRunner {
  run(command: string, arguments_: readonly string[], options: LocalPluginCommandOptions): Promise<LocalPluginCommandResult>;
}

export class SystemLocalPluginCommandRunner implements LocalPluginCommandRunner {
  run(command: string, arguments_: readonly string[], options: LocalPluginCommandOptions): Promise<LocalPluginCommandResult> {
    return new Promise((accept, reject) => execFile(command, [...arguments_], {
      env: options.env, timeout: options.timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", windowsHide: true,
      ...(options.signal ? { signal: options.signal } : {}),
    }, (error, stdout, stderr) => {
      // execFile's own timeout kills the child and reports it as killed.
      if (error && (error as { killed?: boolean }).killed && !options.signal?.aborted) {
        reject(new DOMException("Official plugin metadata command timed out", "TimeoutError")); return;
      }
      if (error) { reject(error); return; }
      accept(Object.freeze({ stdout, stderr }));
    }));
  }
}

const systemLocalPluginCommandRunner: LocalPluginCommandRunner = new SystemLocalPluginCommandRunner();

type InstalledPlugin = { pluginId: string; version: string; enabled: boolean };
type Host = { slot: number; codexHome: string; executable: string };
type Input = ProductPathOptions & {
  launcherExecutablePath: string;
  signal?: AbortSignal;
  pluginCommandRunner?: LocalPluginCommandRunner;
  pluginCommandTimeoutMs?: number;
};

function preparedSource(paths: ProductPaths) {
  const manifest = readOwnershipManifest(paths.installManifest);
  const root = join(paths.stateRoot, "install", "local-chat-plugin");
  const resource = manifest?.resources.find(r => r.id === "local-chat-plugin-source");
  if (!resource || !existsSync(root)) return { state: "prepare" as const, root };
  if (resource.kind !== "directory" || resource.path !== root || resource.owner !== "product"
    || new FilesystemOwnershipObserver().observe(resource, manifest!) !== "owned") return { state: "customized" as const, root };
  const entry = manifest!.resources.find(r => r.id === "local-chat-personal-marketplace");
  if (!entry) return { state: "prepare" as const, root };
  if (entry.kind !== "marketplace-entry") return { state: "customized" as const, root };
  // Setup may have stopped after writing its intent. Retry only if the
  // marketplace entry is still absent; an existing entry keeps its owner.
  if (entry.state === "pending" && observeLocalMarketplaceEntry({ ...entry, state: "owned" }) === "missing") {
    return { state: "prepare" as const, root };
  }
  if (observeLocalMarketplaceEntry(entry) !== "owned") return { state: "customized" as const, root };
  return { state: "prepared" as const, root };
}

function hosts(input: ProductPathOptions): Host[] {
  const installation = resolveDefaultDesktopInstallation(input);
  const { codexHome, codexExecutable: executable } = installation;
  const result: Host[] = [{ slot: 1, codexHome, executable }];
  const parent = dirname(codexHome);
  try {
    // Number the sorted sibling directories, independently of plugin registration.
    // A change to a sibling's registration does not renumber the other rows.
    const names = readdirSync(parent, { withFileTypes: true })
      .filter(entry => entry.name.startsWith(".codex-") && entry.isDirectory() && !entry.isSymbolicLink())
      .map(entry => entry.name).sort();
    for (const [index, name] of names.entries()) {
      const sibling = join(parent, name);
      if (sibling === codexHome) continue;
      try {
        const directory = lstatSync(sibling);
        const config = join(sibling, "config.toml");
        const file = lstatSync(config);
        if (!directory.isDirectory() || directory.isSymbolicLink() || !file.isFile() || file.isSymbolicLink()) continue;
        const parsed = Bun.TOML.parse(readFileSync(config, "utf8")) as Record<string, any>;
        const registration = parsed.plugins?.[`tela-local-chat@${LOCAL_MARKETPLACE_NAME}`];
        if (!registration || typeof registration !== "object" || Array.isArray(registration)) continue;
        result.push({ slot: index + 2, codexHome: sibling, executable });
      } catch { /* A sibling without readable configuration is not a candidate. */ }
    }
  } catch { /* Sibling discovery must not block the default host. */ }
  return result;
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const item = error as { readonly name?: unknown; readonly code?: unknown };
  return item.name === "TimeoutError" || item.code === "ETIMEDOUT";
}

/** Only the owned marketplace. An unscoped list also fetches ChatGPT's remote
 * catalog, which took 22 s (HTTP 500) on 2026-12-12 and timed out every refresh. */
const PLUGIN_LIST_ARGS = ["plugin", "list", "--json", "--marketplace", LOCAL_MARKETPLACE_NAME] as const;

async function nativeJson(host: Host, action: LocalPluginCommandAction, args: readonly string[], input: Input): Promise<any> {
  const runner = input.pluginCommandRunner ?? systemLocalPluginCommandRunner;
  const timeoutMs = input.pluginCommandTimeoutMs ?? COMMAND_TIMEOUT_MS;
  const started = performance.now();
  let outcome: "ok" | "timeout" | "failed" = "failed";
  try {
    const { stdout } = await runner.run(host.executable, args, {
      env: { ...process.env, ...(input.environment ?? {}), CODEX_HOME: host.codexHome },
      timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    let parsed: unknown;
    try { parsed = JSON.parse(stdout); } catch { throw Error("Official plugin metadata is invalid"); }
    outcome = "ok";
    return parsed;
  } catch (error) {
    if (isTimeoutError(error)) {
      outcome = "timeout";
      throw new DOMException("Official plugin metadata command timed out", "TimeoutError");
    }
    if (error instanceof Error && error.message === "Official plugin metadata is invalid") throw error;
    throw Error("Official plugin metadata command failed", { cause: error });
  } finally {
    emitDiagnosticEvent("chatgpt_tela_update", "local_plugin_command", {
      slot: host.slot, action, duration_ms: Math.round(performance.now() - started), outcome,
    });
  }
}

/** Resolve the actual installed identity by its local source, never a personal marketplace name. */
export function ownedInstalledPlugin(value: any, sourcePath: string): InstalledPlugin | undefined {
  if (!Array.isArray(value?.installed)) throw Error("Official installed-plugin metadata is unavailable");
  const matches = value.installed.filter((p: any) => p?.name === "tela-local-chat"
    && p.source?.source === "local" && typeof p.source.path === "string"
    && resolve(p.source.path) === resolve(sourcePath));
  if (matches.length > 1) throw Error("Owned plugin identity is ambiguous");
  const plugin = matches[0];
  if (!plugin) return undefined;
  if (typeof plugin.pluginId !== "string" || typeof plugin.version !== "string" || typeof plugin.enabled !== "boolean") throw Error("Official plugin state is invalid");
  return plugin;
}

/** On-demand disk configuration, not proof an already-running Desktop loaded new settings. */
export async function readLocalPluginStatus(input: Input) {
  const paths = resolveProductPaths(input);
  try {
    const source = preparedSource(paths);
    if (source.state !== "prepared") return { source: source.state, profiles: [] };
    const title = mcpDisplayNames(readProductPreferences(join(paths.configRoot, "preferences-v1.json"))).local;
    const prepared = inspectOwnedLocalChatPlugin(source.root, input.launcherExecutablePath, title).state;
    if (prepared !== "current") return { source: prepared === "outdated" ? "prepare" : "customized", profiles: [] };
    const sourcePath = join(source.root, "plugins", "tela-local-chat");
    const profiles = await Promise.all(hosts(input).map(async host => {
      let state: LocalPluginState = "unavailable";
      try {
        if (!existsSync(host.codexHome)) return { slot: host.slot, state: "install" as const };
        const plugin = ownedInstalledPlugin(await nativeJson(host, "list", PLUGIN_LIST_ARGS, input), sourcePath);
        if (!plugin && host.slot !== 1) return undefined;
        if (!plugin) state = "install";
        else if (!plugin.enabled) state = "disabled";
        else if (plugin.version !== LOCAL_CHAT_PLUGIN_VERSION) state = "update";
        else state = "ready";
      } catch (error) {
        emitDiagnosticEvent("chatgpt_tela_update", "local_plugin_status_failed", { slot: host.slot, ...diagnosticFailureFields(error) });
      }
      return { slot: host.slot, state };
    }));
    return { source: "prepared" as const, profiles: profiles.filter(profile => profile !== undefined) };
  } catch (error) {
    emitDiagnosticEvent("chatgpt_tela_update", "local_plugin_status_failed", diagnosticFailureFields(error));
    return { source: "unavailable" as const, profiles: [] };
  }
}

/** Called inside existing install/update ownership. Never enrolls a missing or disabled host plugin. */
export async function refreshInstalledLocalPluginOwned(input: Input) {
  try {
    const paths = resolveProductPaths(input), source = preparedSource(paths);
    if (source.state !== "prepared") return source.state;
    const launcherExecutablePath = input.launcherExecutablePath;
    const title = mcpDisplayNames(readProductPreferences(join(paths.configRoot, "preferences-v1.json"))).local;
    let refreshed = refreshOwnedLocalChatPlugin(source.root, launcherExecutablePath, title);
    if (refreshed === "customized") return refreshed;
    const sourcePath = join(source.root, "plugins", "tela-local-chat");
    let unavailable = false;
    for (const host of hosts(input)) {
      try {
        if (!existsSync(host.codexHome)) continue;
        const plugin = ownedInstalledPlugin(await nativeJson(host, "list", PLUGIN_LIST_ARGS, { ...input, launcherExecutablePath }), sourcePath);
        if (!plugin?.enabled || plugin.version === LOCAL_CHAT_PLUGIN_VERSION) continue;
        await nativeJson(host, "add", ["plugin", "add", plugin.pluginId, "--json"], { ...input, launcherExecutablePath });
        refreshed = "updated";
      } catch (error) {
        unavailable = true;
        emitDiagnosticEvent("chatgpt_tela_update", "local_plugin_refresh_failed", { slot: host.slot, ...diagnosticFailureFields(error) });
      }
    }
    return unavailable ? "unavailable" : refreshed;
  } catch (error) {
    // Optional plugin maintenance cannot turn a completed app upgrade into a failed one.
    emitDiagnosticEvent("chatgpt_tela_update", "local_plugin_refresh_failed", diagnosticFailureFields(error));
    return "unavailable";
  }
}


/** Normal install/repair/upgrade have released their lifecycle owner on return. */
export async function refreshInstalledLocalPlugin(input: Input) {
  const paths = resolveProductPaths(input), manifest = readOwnershipManifest(paths.installManifest);
  if (!manifest) return "prepare";
  try {
    return await withPackagedTransitionOwner({ paths, installId: manifest.installId }, () => refreshInstalledLocalPluginOwned(input));
  } catch (error) {
    emitDiagnosticEvent("chatgpt_tela_update", "local_plugin_refresh_failed", diagnosticFailureFields(error));
    return "unavailable";
  }
}
