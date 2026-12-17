import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { allowsLocalChatCapability, isStandardChatToolCapability, type ChatCapabilityContract, type LocalChatPermissionMode } from "@tela/service-protocol";

type ProbeResult = {
  permissionMode: LocalChatPermissionMode;
  connection: "connected" | "unreachable";
  discovery: "unknown" | "available" | "empty" | "unavailable" | "mismatch";
  toolCount?: number;
  directToolCount?: number;
  capabilityCount?: number;
  stage: "initialize" | "list-tools" | "verified";
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => [key, canonical(entry)]));
  return value;
}

/** Probe the exact installed stdio executable with a standard MCP client.
 * No workspace is opened and no tool effects or service starts are requested.
 * Only counts and closed status fields leave this probe, never stderr, paths,
 * credentials, arbitrary responses or host approval claims. */
export async function probeLocalStdio(input: { command: string; args: readonly string[]; environment?: NodeJS.ProcessEnv;
  permissionMode: LocalChatPermissionMode; backendCatalog?: readonly ChatCapabilityContract[] }): Promise<ProbeResult> {
  const env: Record<string, string> = {};
  for (const key of ["HOME", "USERPROFILE", "PATH", "SystemRoot", "COMSPEC", "APPDATA", "LOCALAPPDATA",
    "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"]) {
    const value = (input.environment ?? process.env)[key];
    if (typeof value === "string") env[key] = value;
  }
  const transport = new StdioClientTransport({ command: input.command, args: [...input.args], env, stderr: "ignore" });
  const client = new Client({ name: "tela-local-mcp-probe", version: "1" }, { capabilities: {} });
  const result: ProbeResult = { permissionMode: input.permissionMode, connection: "unreachable", discovery: "unknown", stage: "initialize" };
  const options = { signal: AbortSignal.timeout(10_000), timeout: 10_000 };
  try {
    await client.connect(transport, options);
    result.connection = "connected";
    result.stage = "list-tools";
    const listed = await client.listTools(undefined, options);
    const tools = listed.tools;
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    result.toolCount = tools.length;
    result.directToolCount = tools.filter(tool => isStandardChatToolCapability(tool.name)).length;
    if (listed.nextCursor || byName.size !== tools.length
        || tools.some(tool => !isStandardChatToolCapability(tool.name))) {
      return { ...result, discovery: "mismatch" };
    }
    // Compare against the owning backend's independently observed catalog.
    // Agreement between tools/list and inventory alone could hide both a
    // forbidden tool and an allowed tool accidentally omitted from both.
    if (!input.backendCatalog) return { ...result, discovery: "unavailable" };
    const permitted = input.backendCatalog.filter(entry =>
      isStandardChatToolCapability(entry.capability)
      && allowsLocalChatCapability(input.permissionMode, entry.capability, entry.semantics));
    result.capabilityCount = permitted.length;
    if (permitted.length !== result.directToolCount || permitted.some(entry => {
      const name = entry.capability;
      return !byName.has(name) || JSON.stringify(canonical(byName.get(name)!.inputSchema)) !== JSON.stringify(canonical(entry.inputSchema));
    })) return { ...result, discovery: "mismatch" };
    return { ...result, stage: "verified", discovery: permitted.length ? "available" : "empty" };
  } catch {
    return { ...result, discovery: result.connection === "connected" ? "unavailable" : "unknown" };
  } finally {
    // The SDK owns only the probe's short-lived stdio process.
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}
