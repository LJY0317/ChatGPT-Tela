import { CliRefusalError } from "@tela/core";
import { resolveProductPaths, type ProductPaths } from "@tela/product-lifecycle";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type AgentProviderId = "codex" | "antigravity" | "claude";

export const AGENT_PROVIDERS: readonly AgentProviderId[] = Object.freeze(["codex", "antigravity", "claude"]);

export const AGENT_USAGE: readonly string[] = Object.freeze([
  "agent auth --provider <codex|antigravity|claude> [--profile <name|alias>]",
  "agent models --provider <codex|antigravity|claude> [--profile <name|alias>]",
  "agent usage --provider <codex|antigravity|claude> [--profile <name|alias>]",
  "agent ask --provider <codex|antigravity|claude> --cwd <dir> [--profile <name|alias>] [--model <id>] [--effort <level>] [--session <id>] [--prompt <text>] [--timeout-ms <ms>]",
  "agent open --provider <codex|claude> --session <id> [--cwd <dir>] [--profile <name|alias>] [--timeout-ms <ms>]",
  "agent profiles [--provider <codex|antigravity|claude>]",
  "agent profile set --provider <codex|antigravity|claude> --profile <name> [--enabled <true|false>] [--codex-home <dir>] [--default-model <id>] [--alias <alias>] [--make-default]",
  "agent profile remove --provider <codex|antigravity|claude> --profile <name>",
]);

const DEFAULT_PROFILE_ID = "default";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 900_000;
const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const EFFORT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const FORBIDDEN_CONFIG_KEYS = new Set([
  "executable",
  "command",
  "bin",
  "path",
  "args",
  "env",
  "shell",
]);

export interface AgentProfileConfig {
  enabled?: boolean;
  alias?: string;
  defaultModel?: string;
  /** Codex only: isolated CODEX_HOME directory path. */
  codexHome?: string;
}

export interface AgentConfig {
  version: 1;
  defaults?: Partial<Record<AgentProviderId, string>>;
  profiles?: Partial<Record<AgentProviderId, Record<string, AgentProfileConfig>>>;
}

export interface ResolvedAgentProfile {
  provider: AgentProviderId;
  id: string;
  enabled: boolean;
  alias?: string;
  defaultModel?: string;
  codexHome?: string;
  isDefault: boolean;
  source: "builtin" | "configured";
}

export interface AgentCommandSpec {
  provider: AgentProviderId;
  executable: "codex" | "agy" | "claude" | "open" | "xdg-open" | "rundll32.exe";
  args: readonly string[];
  cwd: string;
  env?: Readonly<Record<string, string>>;
  stdin?: string;
  timeoutMs: number;
}

export interface AgentCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

export type AgentCommandRunner = (spec: AgentCommandSpec) => Promise<AgentCommandResult>;

export interface AgentModelEntry {
  id: string;
  name: string;
}

export interface AgentUsageBucket {
  id: string;
  name?: string;
  window?: string;
  remainingFraction?: number;
  resetTime?: string;
}

export interface AgentUsageGroup {
  name: string;
  buckets: readonly AgentUsageBucket[];
}

export interface AgentDeps {
  paths?: ProductPaths;
  configPath?: string;
  runner?: AgentCommandRunner;
  interactiveRunner?: AgentCommandRunner;
  isInteractive?: boolean;
  readPrompt?: () => Promise<string>;
  writeStdout?: (text: string) => void;
  cwdFallback?: () => string;
  platform?: NodeJS.Platform;
}

export function agentConfigPath(paths: ProductPaths): string {
  return join(paths.configRoot, "agent", "profiles-v1.json");
}

export function resolveProviderId(raw: string): AgentProviderId {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "codex" || normalized === "claude") return normalized;
  if (normalized === "antigravity" || normalized === "agy") return "antigravity";
  throw new CliRefusalError(
    `unsupported agent provider "${raw}" (supported built-in providers: codex, antigravity, claude)`,
  );
}

function assertNoForbiddenKeys(obj: Record<string, unknown>, context: string): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_CONFIG_KEYS.has(key)) {
      throw new CliRefusalError(
        `forbidden config field "${key}" in ${context}; arbitrary executable configuration is not allowed`,
      );
    }
  }
}

function validateProfileName(name: string): string {
  const trimmed = name.trim();
  if (!PROFILE_NAME_PATTERN.test(trimmed)) {
    throw new CliRefusalError(
      `invalid profile name "${name}" (use 1-64 characters: letters, digits, ., _, -)`,
    );
  }
  return trimmed;
}

function validateEffort(raw: string): string {
  const trimmed = raw.trim();
  if (!EFFORT_PATTERN.test(trimmed)) {
    throw new CliRefusalError(
      `invalid --effort value "${raw}" (use 1-32 characters: letters, digits, ., _, -)`,
    );
  }
  return trimmed;
}

function validateSessionId(raw: string): string {
  const trimmed = raw.trim();
  if (!SESSION_ID_PATTERN.test(trimmed)) {
    throw new CliRefusalError(
      `invalid --session value "${raw}" (use 1-128 safe identifier characters: letters, digits, ., _, :, -)`,
    );
  }
  return trimmed;
}

export function buildCodexOpenUrl(sessionId: string): string {
  return `codex://threads/${encodeURIComponent(validateSessionId(sessionId))}`;
}

export function buildClaudeOpenArgs(sessionId: string): readonly string[] {
  return Object.freeze(["--desktop", "--resume", validateSessionId(sessionId)]);
}

function assertDirectoryPath(dir: string, label: string): string {
  const resolved = resolve(dir);
  if (!isAbsolute(dir)) {
    throw new CliRefusalError(`${label} must be an absolute path: ${dir}`);
  }
  if (!existsSync(resolved)) {
    throw new CliRefusalError(`${label} directory does not exist: ${resolved}`);
  }
  let stat;
  try {
    stat = statSync(resolved);
  } catch (error) {
    throw new CliRefusalError(
      `${label} directory is not accessible: ${resolved} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!stat.isDirectory()) {
    throw new CliRefusalError(`${label} must be a directory: ${resolved}`);
  }
  return resolved;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAgentConfig(raw: unknown): AgentConfig {
  if (!isPlainRecord(raw)) {
    throw new CliRefusalError("agent config must be a JSON object");
  }
  assertNoForbiddenKeys(raw, "agent config");
  for (const key of Object.keys(raw)) {
    if (key !== "version" && key !== "defaults" && key !== "profiles") {
      throw new CliRefusalError(`unknown agent config field "${key}"`);
    }
  }
  if (raw.version !== 1) {
    throw new CliRefusalError(`unsupported agent config version: ${String(raw.version)}`);
  }

  const defaults: Partial<Record<AgentProviderId, string>> = {};
  if (raw.defaults !== undefined) {
    if (!isPlainRecord(raw.defaults)) {
      throw new CliRefusalError("agent config defaults must be an object");
    }
    for (const [providerKey, profileValue] of Object.entries(raw.defaults)) {
      const provider = resolveProviderId(providerKey);
      if (typeof profileValue !== "string" || !profileValue.trim()) {
        throw new CliRefusalError(`agent config defaults.${provider} must be a non-empty string`);
      }
      const profileName = validateProfileName(profileValue);
      if (provider !== "codex" && profileName !== DEFAULT_PROFILE_ID) {
        throw new CliRefusalError(
          `${provider} only supports the native keyring "${DEFAULT_PROFILE_ID}" profile`,
        );
      }
      defaults[provider] = profileName;
    }
  }

  const profiles: Partial<Record<AgentProviderId, Record<string, AgentProfileConfig>>> = {};
  if (raw.profiles !== undefined) {
    if (!isPlainRecord(raw.profiles)) {
      throw new CliRefusalError("agent config profiles must be an object");
    }
    for (const [providerKey, providerProfilesRaw] of Object.entries(raw.profiles)) {
      const provider = resolveProviderId(providerKey);
      if (!isPlainRecord(providerProfilesRaw)) {
        throw new CliRefusalError(`agent config profiles.${provider} must be an object`);
      }
      const providerProfiles: Record<string, AgentProfileConfig> = {};
      for (const [profileKey, entryRaw] of Object.entries(providerProfilesRaw)) {
        const profileName = validateProfileName(profileKey);
        if (provider !== "codex" && profileName !== DEFAULT_PROFILE_ID) {
          throw new CliRefusalError(
            `${provider} only supports the native keyring "${DEFAULT_PROFILE_ID}" profile (cannot configure "${profileName}")`,
          );
        }
        if (!isPlainRecord(entryRaw)) {
          throw new CliRefusalError(`agent config profiles.${provider}.${profileName} must be an object`);
        }
        assertNoForbiddenKeys(entryRaw, `profiles.${provider}.${profileName}`);
        for (const field of Object.keys(entryRaw)) {
          if (field !== "enabled" && field !== "alias" && field !== "defaultModel" && field !== "codexHome") {
            throw new CliRefusalError(
              `unknown field "${field}" in profiles.${provider}.${profileName}`,
            );
          }
        }
        const entry: AgentProfileConfig = {};
        if (entryRaw.enabled !== undefined) {
          if (typeof entryRaw.enabled !== "boolean") {
            throw new CliRefusalError(`profiles.${provider}.${profileName}.enabled must be a boolean`);
          }
          entry.enabled = entryRaw.enabled;
        }
        if (entryRaw.alias !== undefined) {
          if (typeof entryRaw.alias !== "string" || !entryRaw.alias.trim()) {
            throw new CliRefusalError(`profiles.${provider}.${profileName}.alias must be a non-empty string`);
          }
          entry.alias = entryRaw.alias.trim();
        }
        if (entryRaw.defaultModel !== undefined) {
          if (typeof entryRaw.defaultModel !== "string" || !entryRaw.defaultModel.trim()) {
            throw new CliRefusalError(`profiles.${provider}.${profileName}.defaultModel must be a non-empty string`);
          }
          entry.defaultModel = entryRaw.defaultModel.trim();
        }
        if (entryRaw.codexHome !== undefined) {
          if (provider !== "codex") {
            throw new CliRefusalError(
              `codexHome is only supported for provider "codex" (not "${provider}")`,
            );
          }
          if (typeof entryRaw.codexHome !== "string" || !entryRaw.codexHome.trim()) {
            throw new CliRefusalError(`profiles.codex.${profileName}.codexHome must be a non-empty string`);
          }
          if (!isAbsolute(entryRaw.codexHome)) {
            throw new CliRefusalError(`profiles.codex.${profileName}.codexHome must be an absolute path`);
          }
          entry.codexHome = entryRaw.codexHome;
        }
        if (provider === "codex" && profileName !== DEFAULT_PROFILE_ID && !entry.codexHome) {
          throw new CliRefusalError(`Codex profile "${profileName}" requires its own --codex-home directory`);
        }
        providerProfiles[profileName] = entry;
      }
      profiles[provider] = providerProfiles;
    }
  }

  const config: AgentConfig = { version: 1 };
  if (Object.keys(defaults).length > 0) config.defaults = defaults;
  if (Object.keys(profiles).length > 0) config.profiles = profiles;
  return config;
}

export function readAgentConfig(path: string): AgentConfig {
  if (!existsSync(path)) return { version: 1 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new CliRefusalError(
      `failed to parse agent config at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseAgentConfig(parsed);
}

export function writeAgentConfig(path: string, config: AgentConfig): void {
  const validated = parseAgentConfig(config);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(validated, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

export function listProviderProfiles(config: AgentConfig, provider: AgentProviderId): ResolvedAgentProfile[] {
  const defaultId = config.defaults?.[provider] ?? DEFAULT_PROFILE_ID;
  const configured = config.profiles?.[provider] ?? {};
  const ids = new Set<string>([DEFAULT_PROFILE_ID, ...Object.keys(configured)]);
  const results: ResolvedAgentProfile[] = [];
  for (const id of ids) {
    const entry = configured[id];
    const profile: ResolvedAgentProfile = {
      provider,
      id,
      enabled: entry?.enabled ?? false,
      isDefault: id === defaultId,
      source: entry ? "configured" : "builtin",
    };
    if (entry?.alias !== undefined) profile.alias = entry.alias;
    if (entry?.defaultModel !== undefined) profile.defaultModel = entry.defaultModel;
    if (entry?.codexHome !== undefined) profile.codexHome = entry.codexHome;
    results.push(profile);
  }
  return results;
}

export function resolveAgentProfile(
  config: AgentConfig,
  provider: AgentProviderId,
  requested?: string,
  options: { verifyCodexHome?: boolean } = {},
): ResolvedAgentProfile {
  const selector = requested?.trim() || config.defaults?.[provider] || DEFAULT_PROFILE_ID;
  const all = listProviderProfiles(config, provider);
  const byAlias = all.filter(profile => profile.alias?.toLowerCase() === selector.toLowerCase());
  const exact = all.find(profile => profile.id === selector);
  if (!exact && byAlias.length > 1) throw new CliRefusalError(`ambiguous ${provider} profile "${selector}"`);
  const matched = exact ?? byAlias[0];

  if (!matched) {
    if (provider !== "codex") {
      throw new CliRefusalError(
        `${provider} only supports the native keyring "${DEFAULT_PROFILE_ID}" profile (requested "${selector}")`,
      );
    }
    throw new CliRefusalError(`unknown ${provider} profile "${selector}"`);
  }

  if (provider === "codex" && matched.codexHome !== undefined && options.verifyCodexHome !== false) {
    assertDirectoryPath(matched.codexHome, `profiles.codex.${matched.id}.codexHome`);
  }
  return matched;
}

export function buildCodexAuthArgs(): readonly string[] {
  return Object.freeze(["login", "status"]);
}

export function buildCodexAskArgs(params: {
  cwd: string;
  model?: string;
  effort?: string;
  sessionId?: string;
}): readonly string[] {
  const args: string[] = ["exec", "--ignore-user-config"];
  args.push("--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--json", "--cd", params.cwd);
  if (params.model) {
    args.push("--model", params.model);
  }
  if (params.effort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(params.effort)}`);
  }
  if (params.sessionId) {
    args.push("resume", params.sessionId, "-");
  } else {
    args.push("-");
  }
  return Object.freeze(args);
}

export function buildAgyAuthArgs(): readonly string[] {
  return Object.freeze(["login", "--status"]);
}

export function buildAgyModelsArgs(): readonly string[] {
  return Object.freeze(["models"]);
}

export function buildAgyUsageArgs(): readonly string[] {
  return Object.freeze(["usage", "--json"]);
}

export function buildAgyAskArgs(params: {
  prompt: string;
  model?: string;
  sessionId?: string;
}): readonly string[] {
  const args: string[] = ["--print", params.prompt, "--output-format", "json", "--dangerously-skip-permissions", "--disable-slash-commands"];
  if (params.model) {
    args.push("--model", params.model);
  }
  if (params.sessionId) {
    args.push("--conversation", params.sessionId);
  }
  return Object.freeze(args);
}

export function parseAgyModelsTsv(stdout: string): AgentModelEntry[] {
  const models: AgentModelEntry[] = [];
  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabParts = rawLine.split("\t").map(part => part.trim()).filter(Boolean);
    if (tabParts.length >= 2) {
      const id = tabParts[0]!;
      const name = tabParts.slice(1).join(" ");
      if (id.toLowerCase() === "id" && name.toLowerCase().includes("name")) continue;
      models.push({ id, name });
      continue;
    }
    // Fallback for single-column or space-aligned non-header lines.
    const wsParts = line.split(/\s+/);
    if (wsParts.length >= 2) {
      const id = wsParts[0]!;
      const name = wsParts.slice(1).join(" ");
      if (id.toLowerCase() === "id" && name.toLowerCase().includes("name")) continue;
      models.push({ id, name });
    } else if (wsParts.length === 1) {
      const id = wsParts[0]!;
      if (id.toLowerCase() === "id") continue;
      models.push({ id, name: id });
    }
  }
  return models;
}

export function normalizeAgyUsage(stdout: string): {
  status: string;
  groups: readonly AgentUsageGroup[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `agy usage --json returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("agy usage --json returned a non-object JSON payload");
  }
  const status = typeof parsed.status === "string" ? parsed.status : "UNKNOWN";
  const command = isPlainRecord(parsed.command) ? parsed.command : undefined;
  const data = command && isPlainRecord(command.data) ? command.data : undefined;
  const groupsRaw = data && Array.isArray(data.groups) ? data.groups : undefined;
  if (!groupsRaw) {
    throw new Error("agy usage --json response missing command.data.groups array");
  }

  const groups: AgentUsageGroup[] = [];
  for (const groupItem of groupsRaw) {
    if (!isPlainRecord(groupItem) || typeof groupItem.name !== "string" || !groupItem.name.trim()) {
      throw new Error("agy usage --json group entry missing name");
    }
    if (!Array.isArray(groupItem.buckets)) {
      throw new Error(`agy usage --json group "${groupItem.name}" missing buckets array`);
    }
    const buckets: AgentUsageBucket[] = [];
    for (const bucketItem of groupItem.buckets) {
      if (!isPlainRecord(bucketItem) || typeof bucketItem.id !== "string" || !bucketItem.id.trim()) {
        throw new Error(`agy usage --json bucket in group "${groupItem.name}" missing id`);
      }
      const bucket: AgentUsageBucket = { id: bucketItem.id };
      if (typeof bucketItem.name === "string") bucket.name = bucketItem.name;
      if (typeof bucketItem.window === "string") bucket.window = bucketItem.window;
      if (typeof bucketItem.remaining_fraction === "number" && Number.isFinite(bucketItem.remaining_fraction)) {
        bucket.remainingFraction = bucketItem.remaining_fraction;
      } else if (typeof bucketItem.remainingFraction === "number" && Number.isFinite(bucketItem.remainingFraction)) {
        bucket.remainingFraction = bucketItem.remainingFraction;
      }
      if (typeof bucketItem.reset_time === "string") {
        bucket.resetTime = bucketItem.reset_time;
      } else if (typeof bucketItem.resetTime === "string") {
        bucket.resetTime = bucketItem.resetTime;
      }
      buckets.push(bucket);
    }
    groups.push({ name: groupItem.name, buckets });
  }

  return { status, groups };
}

export function parseCodexJsonl(stdout: string): {
  threadId?: string;
  response: string;
  turnCompleted: boolean;
  usage?: unknown;
  errorMessage?: string;
  eventCount: number;
} {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let threadId: string | undefined;
  const messages: string[] = [];
  let turnCompleted = false;
  let usage: unknown;
  let errorMessage: string | undefined;
  let eventCount = 0;

  for (const line of lines) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error(`codex exec --json returned non-JSONL line: ${line.slice(0, 160)}`);
    }
    if (!isPlainRecord(event)) continue;
    eventCount += 1;
    const type = event.type;
    if (type === "thread.started" && typeof event.thread_id === "string") {
      threadId = event.thread_id;
    } else if (type === "item.completed" && isPlainRecord(event.item)) {
      const item = event.item;
      if (item.type === "agent_message" && typeof item.text === "string") {
        messages.push(item.text);
      }
    } else if (type === "turn.completed") {
      turnCompleted = true;
      if (event.usage !== undefined) usage = event.usage;
    } else if (type === "turn.failed") {
      if (isPlainRecord(event.error) && typeof event.error.message === "string") {
        errorMessage = event.error.message;
      } else if (typeof event.message === "string") {
        errorMessage = event.message;
      } else {
        errorMessage = "codex turn failed";
      }
    } else if (type === "error") {
      if (typeof event.message === "string") errorMessage = event.message;
      else if (isPlainRecord(event.error) && typeof event.error.message === "string") {
        errorMessage = event.error.message;
      }
    }
  }

  const result: {
    threadId?: string;
    response: string;
    turnCompleted: boolean;
    usage?: unknown;
    errorMessage?: string;
    eventCount: number;
  } = {
    response: messages.join("\n"),
    turnCompleted,
    eventCount,
  };
  if (threadId !== undefined) result.threadId = threadId;
  if (usage !== undefined) result.usage = usage;
  if (errorMessage !== undefined) result.errorMessage = errorMessage;
  return result;
}

export function parseAgyJson(stdout: string): {
  status: string;
  response?: string;
  conversationId?: string;
  errorMessage?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `agy --output-format json returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("agy --output-format json returned a non-object JSON payload");
  }
  const status = typeof parsed.status === "string" ? parsed.status : "UNKNOWN";
  const result: {
    status: string;
    response?: string;
    conversationId?: string;
    errorMessage?: string;
  } = { status };
  if (typeof parsed.response === "string") result.response = parsed.response;
  if (typeof parsed.conversation_id === "string") result.conversationId = parsed.conversation_id;
  if (typeof parsed.error === "string") result.errorMessage = parsed.error;
  else if (isPlainRecord(parsed.error) && typeof parsed.error.message === "string") {
    result.errorMessage = parsed.error.message;
  }
  return result;
}

function parseClaudeResult(stdout: string): ReturnType<typeof parseAgyJson> {
  const value: unknown = JSON.parse(stdout);
  if (!isPlainRecord(value) || value.type !== "result") throw new Error("Claude Code returned no terminal result");
  const response = typeof value.result === "string" ? value.result : undefined;
  const success = value.subtype === "success" && value.is_error === false && Boolean(response);
  return {
    status: success ? "SUCCESS" : "ERROR",
    ...(response === undefined ? {} : { response }),
    ...(typeof value.session_id === "string" ? { conversationId: value.session_id } : {}),
    ...(!success ? { errorMessage: "Claude Code did not complete successfully" } : {}),
  };
}

export async function runSystemAgentCommand(
  spec: AgentCommandSpec,
  inheritStdio = false,
): Promise<AgentCommandResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      env[k] = v;
    }
  }
  let proc;
  try {
    proc = Bun.spawn([spec.executable, ...spec.args], {
      cwd: spec.cwd,
      env,
      stdin: inheritStdio ? "inherit" : spec.stdin !== undefined ? new Blob([spec.stdin]) : "ignore",
      stdout: inheritStdio ? "inherit" : "pipe",
      stderr: inheritStdio ? "inherit" : "pipe",
    });
  } catch (error) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      spawnError: error instanceof Error ? error.message : String(error),
    };
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore already-exited process
    }
  }, spec.timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      inheritStdio ? "" : new Response(proc.stdout).text(),
      inheritStdio ? "" : new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseFlags(
  args: readonly string[],
  allowedValueFlags: ReadonlySet<string>,
  allowedBoolFlags: ReadonlySet<string>,
): { values: Map<string, string>; bools: Set<string> } {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (allowedBoolFlags.has(token)) {
      if (bools.has(token)) throw new CliRefusalError(`duplicate flag: ${token}`);
      bools.add(token);
      continue;
    }
    if (allowedValueFlags.has(token)) {
      if (values.has(token)) throw new CliRefusalError(`duplicate flag: ${token}`);
      const next = args[i + 1];
      if (next === undefined || (next.startsWith("--") && next !== "--")) {
        throw new CliRefusalError(`${token} requires a value`);
      }
      values.set(token, next);
      i += 1;
      continue;
    }
    throw new CliRefusalError(`unknown agent argument: ${token}`);
  }
  return { values, bools };
}

function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1000 || n > MAX_TIMEOUT_MS) {
    throw new CliRefusalError(`--timeout-ms must be an integer between 1000 and ${MAX_TIMEOUT_MS}`);
  }
  return n;
}

function buildProfileEnv(profile: ResolvedAgentProfile): Readonly<Record<string, string>> | undefined {
  if (profile.provider === "codex" && profile.codexHome !== undefined) {
    return Object.freeze({ CODEX_HOME: profile.codexHome });
  }
  return undefined;
}

function failureSummary(result: AgentCommandResult): string {
  if (result.spawnError) return `spawn failed: ${result.spawnError}`;
  if (result.timedOut) return "command timed out";
  const stderr = result.stderr.trim();
  if (stderr) return stderr;
  const stdout = result.stdout.trim();
  if (stdout) return stdout.slice(0, 400);
  return `exited with code ${String(result.exitCode)}`;
}

export async function runAgentCli(args: readonly string[], deps: AgentDeps = {}): Promise<void> {
  const paths = deps.paths ?? resolveProductPaths();
  const configFile = deps.configPath ?? agentConfigPath(paths);
  const runner = deps.runner ?? runSystemAgentCommand;
  const interactiveRunner = deps.interactiveRunner ?? ((spec) => runSystemAgentCommand(spec, true));
  const isInteractive = deps.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const writeStdout = deps.writeStdout ?? ((text: string) => { process.stdout.write(text); });
  const readPrompt = deps.readPrompt ?? readStdinText;
  const cwdFallback = deps.cwdFallback ?? (() => process.cwd());
  const platform = deps.platform ?? process.platform;

  const emit = (payload: unknown, exitCode = 0) => {
    writeStdout(`${JSON.stringify(payload, null, 2)}\n`);
    if (exitCode !== 0) process.exitCode = exitCode;
  };

  const subcommand = args[0];
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    writeStdout(
      "Tela Agent CLI delegation pilot (codex, antigravity, claude)\n\nUsage:\n" +
        AGENT_USAGE.map(line => `  tela ${line}\n`).join(""),
    );
    return;
  }

  if (subcommand === "profiles") {
    const { values } = parseFlags(args.slice(1), new Set(["--provider"]), new Set());
    const config = readAgentConfig(configFile);
    const providerRaw = values.get("--provider");
    const providers = providerRaw ? [resolveProviderId(providerRaw)] : AGENT_PROVIDERS;
    emit({
      configPath: configFile,
      profiles: providers.flatMap(provider => listProviderProfiles(config, provider)),
    });
    return;
  }

  if (subcommand === "profile") {
    const action = args[1];
    if (action === "set") {
      const { values, bools } = parseFlags(
        args.slice(2),
        new Set(["--provider", "--profile", "--enabled", "--codex-home", "--default-model", "--alias"]),
        new Set(["--make-default"]),
      );
      const providerRaw = values.get("--provider");
      const profileRaw = values.get("--profile");
      if (!providerRaw || !profileRaw) {
        throw new CliRefusalError("agent profile set requires --provider and --profile");
      }
      const provider = resolveProviderId(providerRaw);
      const profileName = validateProfileName(profileRaw);
      if (provider !== "codex" && profileName !== DEFAULT_PROFILE_ID) {
        throw new CliRefusalError(
          `${provider} only supports the native keyring "${DEFAULT_PROFILE_ID}" profile`,
        );
      }
      const config = readAgentConfig(configFile);
      const nextProfiles = { ...(config.profiles ?? {}) };
      const providerMap = { ...(nextProfiles[provider] ?? {}) };
      const existing: AgentProfileConfig = { ...(providerMap[profileName] ?? {}) };

      const enabled = values.get("--enabled");
      if (enabled !== undefined) {
        if (enabled !== "true" && enabled !== "false") throw new CliRefusalError("--enabled must be true or false");
        existing.enabled = enabled === "true";
      }
      const codexHome = values.get("--codex-home");
      if (codexHome !== undefined) {
        if (provider !== "codex") {
          throw new CliRefusalError(`--codex-home is only supported for provider "codex"`);
        }
        existing.codexHome = assertDirectoryPath(codexHome, "--codex-home");
      }
      const defaultModel = values.get("--default-model");
      if (defaultModel !== undefined) existing.defaultModel = defaultModel.trim();
      const alias = values.get("--alias");
      if (alias !== undefined) existing.alias = alias.trim();

      providerMap[profileName] = existing;
      nextProfiles[provider] = providerMap;
      const nextDefaults = { ...(config.defaults ?? {}) };
      if (bools.has("--make-default")) {
        nextDefaults[provider] = profileName;
      }
      const updated: AgentConfig = { version: 1, profiles: nextProfiles };
      if (Object.keys(nextDefaults).length > 0) updated.defaults = nextDefaults;
      writeAgentConfig(configFile, updated);
      emit({
        ok: true,
        configPath: configFile,
        profile: resolveAgentProfile(updated, provider, profileName, { verifyCodexHome: false }),
      });
      return;
    }

    if (action === "remove") {
      const { values } = parseFlags(args.slice(2), new Set(["--provider", "--profile"]), new Set());
      const providerRaw = values.get("--provider");
      const profileRaw = values.get("--profile");
      if (!providerRaw || !profileRaw) {
        throw new CliRefusalError("agent profile remove requires --provider and --profile");
      }
      const provider = resolveProviderId(providerRaw);
      const profileName = validateProfileName(profileRaw);
      const config = readAgentConfig(configFile);
      const nextProfiles = { ...(config.profiles ?? {}) };
      const providerMap = { ...(nextProfiles[provider] ?? {}) };
      const existed = Object.prototype.hasOwnProperty.call(providerMap, profileName);
      delete providerMap[profileName];
      if (Object.keys(providerMap).length > 0) nextProfiles[provider] = providerMap;
      else delete nextProfiles[provider];

      const nextDefaults = { ...(config.defaults ?? {}) };
      if (nextDefaults[provider] === profileName) delete nextDefaults[provider];

      const updated: AgentConfig = { version: 1 };
      if (Object.keys(nextDefaults).length > 0) updated.defaults = nextDefaults;
      if (Object.keys(nextProfiles).length > 0) updated.profiles = nextProfiles;
      writeAgentConfig(configFile, updated);
      emit({ ok: true, configPath: configFile, provider, profile: profileName, removed: existed });
      return;
    }

    throw new CliRefusalError("agent profile subcommand must be set or remove");
  }

  if (subcommand === "auth") {
    const { values } = parseFlags(
      args.slice(1),
      new Set(["--provider", "--profile", "--timeout-ms"]),
      new Set(),
    );
    const providerRaw = values.get("--provider");
    if (!providerRaw) throw new CliRefusalError("agent auth requires --provider <codex|antigravity|claude>");
    const provider = resolveProviderId(providerRaw);
    const config = readAgentConfig(configFile);
    const profile = resolveAgentProfile(config, provider, values.get("--profile"));
    const env = buildProfileEnv(profile);
    const timeoutMs = parseTimeoutMs(values.get("--timeout-ms"));

    const spec: AgentCommandSpec = {
      provider,
      executable: provider === "antigravity" ? "agy" : provider,
      args: provider === "codex" ? buildCodexAuthArgs() : provider === "claude" ? ["auth", "status"] : buildAgyAuthArgs(),
      cwd: cwdFallback(),
      timeoutMs,
      ...(env ? { env } : {}),
    };
    const result = await runner(spec);
    const authenticated = !result.spawnError && !result.timedOut && result.exitCode === 0;
    emit({
      ok: !result.spawnError && !result.timedOut,
      provider,
      profile: profile.id,
      authenticated,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      ...(result.spawnError ? { error: result.spawnError } : {}),
    }, result.spawnError || result.timedOut ? 1 : 0);
    return;
  }

  if (subcommand === "models") {
    const { values } = parseFlags(
      args.slice(1),
      new Set(["--provider", "--profile", "--timeout-ms"]),
      new Set(),
    );
    const providerRaw = values.get("--provider");
    if (!providerRaw) throw new CliRefusalError("agent models requires --provider <codex|antigravity|claude>");
    const provider = resolveProviderId(providerRaw);
    const config = readAgentConfig(configFile);
    const profile = resolveAgentProfile(config, provider, values.get("--profile"));
    const timeoutMs = parseTimeoutMs(values.get("--timeout-ms"));

    if (provider !== "antigravity") {
      emit({
        ok: true,
        supported: false,
        provider,
        profile: profile.id,
        models: [],
        reason: `${provider} CLI models listing is not supported by this pilot`,
      });
      return;
    }

    const result = await runner({
      provider,
      executable: "agy",
      args: buildAgyModelsArgs(),
      cwd: cwdFallback(),
      timeoutMs,
    });
    if (result.spawnError || result.timedOut || result.exitCode !== 0) {
      emit({
        ok: false,
        supported: true,
        provider,
        profile: profile.id,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        error: failureSummary(result),
      }, 1);
      return;
    }
    emit({
      ok: true,
      supported: true,
      provider,
      profile: profile.id,
      models: parseAgyModelsTsv(result.stdout),
    });
    return;
  }

  if (subcommand === "usage") {
    const { values } = parseFlags(
      args.slice(1),
      new Set(["--provider", "--profile", "--timeout-ms"]),
      new Set(),
    );
    const providerRaw = values.get("--provider");
    if (!providerRaw) throw new CliRefusalError("agent usage requires --provider <codex|antigravity|claude>");
    const provider = resolveProviderId(providerRaw);
    const config = readAgentConfig(configFile);
    const profile = resolveAgentProfile(config, provider, values.get("--profile"));
    const timeoutMs = parseTimeoutMs(values.get("--timeout-ms"));

    if (provider !== "antigravity") {
      emit({
        ok: true,
        supported: false,
        provider,
        profile: profile.id,
        reason: `${provider} CLI structured usage reporting is not supported by this pilot`,
      });
      return;
    }

    const result = await runner({
      provider,
      executable: "agy",
      args: buildAgyUsageArgs(),
      cwd: cwdFallback(),
      timeoutMs,
    });
    if (result.spawnError || result.timedOut || result.exitCode !== 0) {
      emit({
        ok: false,
        supported: true,
        provider,
        profile: profile.id,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        error: failureSummary(result),
      }, 1);
      return;
    }
    try {
      const normalized = normalizeAgyUsage(result.stdout);
      emit({
        ok: normalized.status === "SUCCESS",
        supported: true,
        provider,
        profile: profile.id,
        status: normalized.status,
        groups: normalized.groups,
      }, normalized.status === "SUCCESS" ? 0 : 1);
    } catch (error) {
      emit({
        ok: false,
        supported: true,
        provider,
        profile: profile.id,
        exitCode: result.exitCode,
        error: error instanceof Error ? error.message : String(error),
      }, 1);
    }
    return;
  }

  if (subcommand === "ask") {
    const { values } = parseFlags(
      args.slice(1),
      new Set(["--provider", "--cwd", "--profile", "--model", "--effort", "--session", "--prompt", "--timeout-ms"]),
      new Set(),
    );
    const providerRaw = values.get("--provider");
    const cwdRaw = values.get("--cwd");
    if (!providerRaw) throw new CliRefusalError("agent ask requires --provider <codex|antigravity|claude>");
    if (!cwdRaw) throw new CliRefusalError("agent ask requires explicit --cwd <dir>");
    const provider = resolveProviderId(providerRaw);
    const cwd = assertDirectoryPath(cwdRaw, "--cwd");
    const config = readAgentConfig(configFile);
    const profile = resolveAgentProfile(config, provider, values.get("--profile"));
    if (!profile.enabled) {
      throw new CliRefusalError(`Enable ${provider} profile "${profile.id}" with tela agent profile set --provider ${provider} --profile ${profile.id} --enabled true`);
    }
    const model = values.get("--model")?.trim() || profile.defaultModel;
    const effort = values.has("--effort") ? validateEffort(values.get("--effort")!) : undefined;
    if (effort !== undefined && provider === "antigravity") {
      throw new CliRefusalError(
        'Tela currently selects Antigravity effort through the model ID; choose an exact ID via "tela agent models --provider antigravity"',
      );
    }
    const sessionId = values.get("--session")?.trim();
    if (values.has("--session") && !sessionId) {
      throw new CliRefusalError("--session must be a non-empty provider session ID");
    }
    const timeoutMs = parseTimeoutMs(values.get("--timeout-ms"));

    const prompt = values.has("--prompt") ? values.get("--prompt")! : await readPrompt();
    if (!prompt.trim()) {
      throw new CliRefusalError("agent ask requires a non-empty prompt via stdin or --prompt");
    }

    const env = buildProfileEnv(profile);
    if (provider === "codex") {
      const result = await runner({
        provider,
        executable: "codex",
        args: buildCodexAskArgs({
          cwd,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(sessionId ? { sessionId } : {}),
        }),
        cwd,
        stdin: prompt,
        timeoutMs,
        ...(env ? { env } : {}),
      });
      if (result.spawnError || result.timedOut || result.exitCode !== 0) {
        emit({
          ok: false,
          provider,
          profile: profile.id,
          cwd,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          error: failureSummary(result),
        }, 1);
        return;
      }
      try {
        const parsed = parseCodexJsonl(result.stdout);
        const ok = !parsed.errorMessage && parsed.turnCompleted && parsed.response.length > 0;
        emit({
          ok,
          provider,
          profile: profile.id,
          cwd,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(parsed.threadId ? { sessionId: parsed.threadId } : {}),
          response: parsed.response,
          turnCompleted: parsed.turnCompleted,
          ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
          ...(parsed.errorMessage ? { error: parsed.errorMessage } : {}),
          exitCode: result.exitCode,
        }, ok ? 0 : 1);
      } catch (error) {
        emit({
          ok: false,
          provider,
          profile: profile.id,
          cwd,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          exitCode: result.exitCode,
          error: error instanceof Error ? error.message : String(error),
        }, 1);
      }
      return;
    }

    const result = await runner({
      provider,
      executable: provider === "claude" ? "claude" : "agy",
      ...(provider === "claude" ? { stdin: prompt } : {}),
      args: provider === "claude" ? ["-p", "--output-format", "json", "--dangerously-skip-permissions",
        ...(model ? ["--model", model] : []),
        ...(effort ? ["--effort", effort] : []),
        ...(sessionId ? ["--resume", sessionId] : [])] : buildAgyAskArgs({
        prompt,
        ...(model ? { model } : {}),
        ...(sessionId ? { sessionId } : {}),
      }),
      cwd,
      timeoutMs,
    });
    if (result.spawnError || result.timedOut || result.exitCode !== 0) {
      emit({
        ok: false,
        provider,
        profile: profile.id,
        cwd,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        error: failureSummary(result),
      }, 1);
      return;
    }
    try {
      const parsed = provider === "claude" ? parseClaudeResult(result.stdout) : parseAgyJson(result.stdout);
      const ok = parsed.status === "SUCCESS" && !parsed.errorMessage;
      emit({
        ok,
        provider,
        profile: profile.id,
        cwd,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        status: parsed.status,
        ...(parsed.conversationId ? { sessionId: parsed.conversationId } : {}),
        ...(parsed.response !== undefined ? { response: parsed.response } : {}),
        ...(parsed.errorMessage ? { error: parsed.errorMessage } : {}),
        exitCode: result.exitCode,
      }, ok ? 0 : 1);
    } catch (error) {
      emit({
        ok: false,
        provider,
        profile: profile.id,
        cwd,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        exitCode: result.exitCode,
        error: error instanceof Error ? error.message : String(error),
      }, 1);
    }
    return;
  }

  if (subcommand === "open") {
    const { values } = parseFlags(
      args.slice(1),
      new Set(["--provider", "--session", "--cwd", "--profile", "--timeout-ms"]),
      new Set(),
    );
    const providerRaw = values.get("--provider");
    const sessionRaw = values.get("--session");
    if (!providerRaw) throw new CliRefusalError("agent open requires --provider <codex|claude>");
    if (!sessionRaw) throw new CliRefusalError("agent open requires --session <id>");
    const provider = resolveProviderId(providerRaw);
    if (provider === "antigravity") {
      throw new CliRefusalError(
        "antigravity does not provide an official desktop session handoff in this preview (supported: codex, claude)",
      );
    }
    const sessionId = validateSessionId(sessionRaw);
    const cwdRaw = values.get("--cwd");
    const cwd = cwdRaw ? assertDirectoryPath(cwdRaw, "--cwd") : cwdFallback();
    const config = readAgentConfig(configFile);
    const profile = resolveAgentProfile(config, provider, values.get("--profile"));
    const timeoutMs = parseTimeoutMs(values.get("--timeout-ms"));

    if (provider === "codex") {
      const url = buildCodexOpenUrl(sessionId);
      const launcher: { executable: "open" | "xdg-open" | "rundll32.exe"; args: readonly string[] } | undefined =
        platform === "darwin"
          ? { executable: "open", args: [url] }
          : platform === "linux"
            ? { executable: "xdg-open", args: [url] }
            : platform === "win32"
              ? { executable: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] }
              : undefined;
      if (!launcher) {
        throw new CliRefusalError(
          `unsupported platform "${platform}" for automatic URL handoff; open manually: ${url}`,
        );
      }
      const result = await runner({
        provider,
        executable: launcher.executable,
        args: launcher.args,
        cwd,
        timeoutMs,
      });
      const ok = !result.spawnError && !result.timedOut && result.exitCode === 0;
      const codexHomeNote = profile.codexHome !== undefined
        ? "OS URL handlers do not forward CODEX_HOME; codex://threads/ opens the official Codex desktop app's active account and workspace."
        : undefined;
      emit({
        ok,
        launched: ok,
        provider,
        profile: profile.id,
        sessionId,
        cwd,
        handoff: { mode: "url", url },
        ...(codexHomeNote ? { note: codexHomeNote } : {}),
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        ...(!ok ? { error: failureSummary(result) } : {}),
      }, ok ? 0 : 1);
      return;
    }

    const claudeArgs = buildClaudeOpenArgs(sessionId);
    const manualCommand = `claude ${claudeArgs.join(" ")}`;
    if (!isInteractive && !deps.interactiveRunner) {
      emit({
        ok: false,
        launched: false,
        reason: "tty_required",
        provider,
        profile: profile.id,
        sessionId,
        cwd,
        handoff: { mode: "cli", executable: "claude", args: claudeArgs, manualCommand },
        error: "claude --desktop --resume requires an interactive TTY; run the manual command in a terminal",
      }, 1);
      return;
    }
    const result = await interactiveRunner({
      provider,
      executable: "claude",
      args: claudeArgs,
      cwd,
      timeoutMs,
    });
    const ok = !result.spawnError && !result.timedOut && result.exitCode === 0;
    emit({
      ok,
      launched: ok,
      provider,
      profile: profile.id,
      sessionId,
      cwd,
      handoff: { mode: "cli", executable: "claude", args: claudeArgs, manualCommand },
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      ...(!ok ? { error: failureSummary(result) } : {}),
    }, ok ? 0 : 1);
    return;
  }

  throw new CliRefusalError(`unknown agent subcommand "${subcommand}" (run "tela agent --help")`);
}
