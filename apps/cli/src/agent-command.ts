import { CliRefusalError, projectIdentity, quietNotice, watchQuiet } from "@tela/core";
import { resolveProductPaths, type ProductPaths } from "@tela/product-lifecycle";
import {
  CONVERSATION_CHOICE_LIMIT,
  conversationChoiceMessage,
  DEFAULT_DELEGATION_TITLE,
  DELEGATION_TITLE_PREFIX,
  formatDelegationConversationTitle,
  isDelegationCleanupSupportedProvider,
  isWebCallerReasonNote,
  describeUserTurns,
  type DelegationCleanupMode,
} from "@tela/web-delegation-core";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  ACTIVITY_TOLERANCE_MS,
  claudeUserTurnsAfter,
  agentConversationsPath,
  attachChatGptAppCleanupGuidance,
  attachClaudeDesktopCleanupGuidance,
  cleanupWithin,
  continuableAgentConversations,
  isChatGptAppCaller,
  isCodexThreadGone,
  listDeletedInClaudeApp,
  markAgentConversationDeleted,
  markAgentConversationDesktopOpened,
  planAgentCleanup,
  readAgentConversations,
  recordAgentConversation,
  runAgentCleanup,
  runDueAgentCleanup,
  touchAgentConversation,
  type AgentCleanupResultEntry,
  type AgentConversationRecord,
} from "./agent-cleanup";
import {
  codexUserTurnsAfter,
  runCodexAppServerTurn,
  CodexAppServerRequestTimeoutError,
  isCodexThreadInUse,
  setCodexThreadTitleViaClient,
  withCodexAppServer,
  type CodexAppServerClientFactory,
} from "./codex-app-server";
import { checkCliUpdate, claudeUsedModels, isModelFamily, listCodexModels, needsNewerCli, readCodexUsage, resolveCodexModel, type CliVersionReader } from "./agent-models";
import { isStandardInputRegularFile, resolvePromptInput } from "./web-command";
import { loadWebDelegationConfig } from "./web-runtime";

export type AgentProviderId = "codex" | "antigravity" | "claude";

export const AGENT_PROVIDERS: readonly AgentProviderId[] = Object.freeze(["codex", "antigravity", "claude"]);

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 900_000;
/** Bounds the steps around a request, such as opening the conversation. The work itself has no limit. */
const PREPARE_TIMEOUT_MS = 120_000;
const USAGE_READ_TIMEOUT_MS = 5_000;
const TOUCH_INTERVAL_MS = 60_000;

export const AGENT_USAGE: readonly string[] = Object.freeze([
  "agent auth --provider <codex|antigravity|claude> [--profile <name|alias>]",
  "agent models --provider <codex|antigravity|claude> [--profile <name|alias>]",
  "agent usage --provider <codex|antigravity|claude> [--profile <name|alias>]",
  `agent ask --provider <codex|antigravity|claude> --cwd <dir> [--profile <name|alias>] [--model <id|family>] [--effort <level>] [--session <id> | --new "<reason>"] [--prompt <text> | --prompt-file <path>] [--desktop-open | --no-desktop-open]`,
  "agent sessions [--provider <codex|antigravity|claude>] [--cwd <dir>] [--limit <n>]",
  "agent open --provider <codex|claude> --session <id> [--cwd <dir>] [--profile <name|alias>] [--timeout-ms <ms>]",
  "agent cleanup --provider <codex|antigravity|claude> [--profile <name|alias>] [--dry-run] [--timeout-ms <ms>]",
  "agent profiles [--provider <codex|antigravity|claude>]",
  "agent profile set --provider <codex|antigravity|claude> --profile <name> [--enabled <true|false>] [--codex-home <dir>] [--default-model <id|family>] [--default-effort <level>] [--alias <alias>] [--desktop-open <true|false>] [--make-default]",
  "agent profile remove --provider <codex|antigravity|claude> --profile <name>",
]);

const DEFAULT_PROFILE_ID = "default";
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
  /** An exact model ID, or a family name such as "sol" or "opus" for its newest model. */
  defaultModel?: string;
  defaultEffort?: string;
  /** Codex only: isolated CODEX_HOME directory path. */
  codexHome?: string;
  /** Claude only: auto-open successful ask sessions in Claude Desktop (default true). */
  desktopOpen?: boolean;
}

export interface AgentConfig {
  version: 1;
  defaults?: Partial<Record<AgentProviderId, string>>;
  profiles?: Partial<Record<AgentProviderId, Record<string, AgentProfileConfig>>>;
  conversationPolicy?: { cleanup?: DelegationCleanupMode };
}

export interface ResolvedAgentProfile {
  provider: AgentProviderId;
  id: string;
  enabled: boolean;
  alias?: string;
  defaultModel?: string;
  defaultEffort?: string;
  codexHome?: string;
  desktopOpen?: boolean;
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
  /** Absent: wait until the command ends. */
  timeoutMs?: number;
  onStart?: (pid: number) => void;
  /** Receives each stdout line; only lines it returns true for are kept in the result. */
  onLine?: (line: string) => boolean;
}

export interface AgentCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
  ptyUnavailable?: boolean;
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
  conversationsPath?: string;
  runner?: AgentCommandRunner;
  interactiveRunner?: AgentCommandRunner;
  isInteractive?: boolean;
  readPrompt?: () => Promise<string>;
  writeStdout?: (text: string) => void;
  cwdFallback?: () => string;
  platform?: NodeJS.Platform;
  now?: () => number;
  cleanupMode?: DelegationCleanupMode;
  codexHomeFallback?: string;
  claudeHome?: string;
  claudeAppSessions?: string;
  trashFile?: (filePath: string) => void;
  env?: Readonly<Record<string, string | undefined>>;
  codexAppServer?: CodexAppServerClientFactory;
  writeProgress?: (text: string) => void;
  quietNoticeMs?: number;
  /** Absent: never look for newer CLI versions. */
  cliVersions?: CliVersionReader;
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

export function formatAgentConversationTitle(prompt: string): string {
  return formatDelegationConversationTitle(prompt, {
    firstLineOnly: true,
    maxLength: DELEGATION_TITLE_PREFIX.length + 40,
    ellipsis: true,
    fallbackToPrefixOnly: true,
  }) ?? DEFAULT_DELEGATION_TITLE;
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
    if (key !== "version" && key !== "defaults" && key !== "profiles" && key !== "conversationPolicy") {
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
          if (field !== "enabled" && field !== "alias" && field !== "defaultModel" && field !== "defaultEffort" && field !== "codexHome" && field !== "desktopOpen") {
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
        if (entryRaw.defaultEffort !== undefined) {
          if (provider === "antigravity") throw new CliRefusalError("Antigravity effort is part of its model ID; set defaultModel instead");
          if (typeof entryRaw.defaultEffort !== "string") {
            throw new CliRefusalError(`profiles.${provider}.${profileName}.defaultEffort must be a string`);
          }
          entry.defaultEffort = validateEffort(entryRaw.defaultEffort);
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
        if (entryRaw.desktopOpen !== undefined) {
          if (provider !== "claude") {
            throw new CliRefusalError(
              `desktopOpen is only supported for provider "claude" (not "${provider}")`,
            );
          }
          if (typeof entryRaw.desktopOpen !== "boolean") {
            throw new CliRefusalError(`profiles.${provider}.${profileName}.desktopOpen must be a boolean`);
          }
          entry.desktopOpen = entryRaw.desktopOpen;
        }
        if (provider === "codex" && profileName !== DEFAULT_PROFILE_ID && !entry.codexHome) {
          throw new CliRefusalError(`Codex profile "${profileName}" requires its own --codex-home directory`);
        }
        providerProfiles[profileName] = entry;
      }
      profiles[provider] = providerProfiles;
    }
  }

  let conversationPolicy: { cleanup?: DelegationCleanupMode } | undefined;
  if (raw.conversationPolicy !== undefined) {
    if (!isPlainRecord(raw.conversationPolicy)) {
      throw new CliRefusalError("agent config conversationPolicy must be an object");
    }
    for (const key of Object.keys(raw.conversationPolicy)) {
      if (key !== "cleanup") throw new CliRefusalError(`unknown agent config conversationPolicy field "${key}"`);
    }
    if (raw.conversationPolicy.cleanup !== undefined) {
      if (raw.conversationPolicy.cleanup !== "auto" && raw.conversationPolicy.cleanup !== "manual") {
        throw new CliRefusalError("agent config conversationPolicy.cleanup must be auto or manual");
      }
      conversationPolicy = { cleanup: raw.conversationPolicy.cleanup };
    }
  }

  const config: AgentConfig = { version: 1 };
  if (Object.keys(defaults).length > 0) config.defaults = defaults;
  if (Object.keys(profiles).length > 0) config.profiles = profiles;
  if (conversationPolicy) config.conversationPolicy = conversationPolicy;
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
    if (entry?.defaultEffort !== undefined) profile.defaultEffort = entry.defaultEffort;
    if (entry?.codexHome !== undefined) profile.codexHome = entry.codexHome;
    if (provider === "claude") profile.desktopOpen = entry?.desktopOpen ?? true;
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

function parseClaudeResult(stdout: string): ReturnType<typeof parseAgyJson> & { usedModels: readonly string[]; contextWindow?: number; conversationMissing?: boolean } {
  const value: unknown = JSON.parse(stdout);
  if (!isPlainRecord(value) || value.type !== "result") throw new Error("Claude Code returned no terminal result");
  const response = typeof value.result === "string" ? value.result : undefined;
  const success = value.subtype === "success" && value.is_error === false && Boolean(response);
  const usedModels = claudeUsedModels(value.modelUsage);
  const main = isPlainRecord(value.modelUsage) && usedModels[0] ? value.modelUsage[usedModels[0]] : undefined;
  return {
    status: success ? "SUCCESS" : "ERROR",
    ...(response === undefined ? {} : { response }),
    ...(typeof value.session_id === "string" ? { conversationId: value.session_id } : {}),
    usedModels,
    ...(isPlainRecord(main) && typeof main.contextWindow === "number" ? { contextWindow: main.contextWindow } : {}),
    ...(value.startup_failure_reason === "resume_target_not_found" ? { conversationMissing: true } : {}),
    ...(!success ? { errorMessage: response?.trim()
      || (Array.isArray(value.errors) ? value.errors.filter(item => typeof item === "string").join("; ") : "")
      || "Claude Code did not complete successfully" } : {}),
  };
}

async function readKeptLines(stream: ReadableStream<Uint8Array>, keep: (line: string) => boolean): Promise<string> {
  const decoder = new TextDecoder();
  let pending: string[] = [];
  let kept = "";
  const take = (line: string) => { if (line.trim() && keep(line)) kept += line + "\n"; };
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    const parts = decoder.decode(chunk, { stream: true }).split("\n");
    pending.push(parts[0]!);
    for (const part of parts.slice(1)) {
      take(pending.join(""));
      pending = [part];
    }
  }
  take(pending.join("") + decoder.decode());
  return kept;
}

const CLAUDE_ACTIVITY: Readonly<Record<string, string>> = { tool_use: "a tool call", thinking: "thinking", text: "a message" };

/** Reads one stream-json event: which session, what happened, and how full its context is. */
function readClaudeEvent(line: string): { type?: string; sessionId?: string; activity?: string; contextTokens?: number } {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return {}; }
  if (!isPlainRecord(value)) return {};
  const message = isPlainRecord(value.message) ? value.message : undefined;
  const block = value.type === "assistant" && Array.isArray(message?.content) ? message.content.at(-1) : undefined;
  const usage = value.type === "assistant" && !value.parent_tool_use_id && isPlainRecord(message?.usage) ? message.usage : undefined;
  const activity = isPlainRecord(block) && typeof block.type === "string" ? CLAUDE_ACTIVITY[block.type] : undefined;
  const contextTokens = usage ? ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"]
    .reduce((sum, key) => sum + (Number(usage[key]) || 0), 0) : 0;
  return {
    ...(typeof value.type === "string" ? { type: value.type } : {}),
    ...(typeof value.session_id === "string" ? { sessionId: value.session_id } : {}),
    ...(activity ? { activity } : {}),
    ...(contextTokens > 0 ? { contextTokens } : {}),
  };
}

function contextPercent(used: unknown, size: unknown): number | undefined {
  return typeof used === "number" && typeof size === "number" && used > 0 && size > 0
    ? Math.min(100, Math.round(used / size * 100)) : undefined;
}

export async function runSystemAgentCommand(
  spec: AgentCommandSpec,
  inheritStdio = false,
): Promise<AgentCommandResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  if (!inheritStdio) {
    env.TELA_DELEGATED_AGENT = "1";
    delete env.CLAUDE_CODE_ENTRYPOINT;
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
  const timer = spec.timeoutMs === undefined ? undefined : setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore already-exited process
    }
  }, spec.timeoutMs);
  spec.onStart?.(proc.pid);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      inheritStdio ? "" : spec.onLine ? readKeptLines(proc.stdout as ReadableStream<Uint8Array>, spec.onLine) : new Response(proc.stdout).text(),
      inheritStdio ? "" : new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

function quotePosixShellArg(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function isMissingExecutableError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /ENOENT|Executable not found|No such file or directory/i.test(message);
}

export async function runSystemPtyAgentCommand(
  spec: AgentCommandSpec,
  platform: NodeJS.Platform = process.platform,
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

  const chunks: Buffer[] = [];
  try {
    const proc = Bun.spawn([spec.executable, ...spec.args], {
      cwd: spec.cwd,
      env,
      terminal: {
        cols: 80,
        rows: 24,
        data(_terminal, chunk) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
        },
      },
    });
    let timedOut = false;
    const timer = spec.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch { /* ignore */ }
    }, spec.timeoutMs);
    try {
      const exitCode = await proc.exited;
      return { exitCode, stdout: Buffer.concat(chunks).toString("utf8"), stderr: "", timedOut };
    } finally {
      clearTimeout(timer);
      try { proc.terminal?.close(); } catch { /* ignore */ }
    }
  } catch (error) {
    if (isMissingExecutableError(error)) {
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (platform === "darwin" || platform === "linux") {
    const scriptArgs = platform === "darwin"
      ? ["-q", "/dev/null", spec.executable, ...spec.args]
      : ["-q", "-e", "-c", [spec.executable, ...spec.args].map(quotePosixShellArg).join(" "), "/dev/null"];
    const { stdin: _ignoredStdin, ...restSpec } = spec;
    const fallback = await runSystemAgentCommand({
      ...restSpec,
      executable: "script" as AgentCommandSpec["executable"],
      args: scriptArgs,
    }, false);
    if (!fallback.spawnError || !isMissingExecutableError(fallback.spawnError)) return fallback;
  }

  return {
    exitCode: null,
    stdout: "",
    stderr: "",
    timedOut: false,
    spawnError: "PTY is unavailable in this environment",
    ptyUnavailable: true,
  };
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

function parseTimeoutMs(raw: string | undefined, max = MAX_TIMEOUT_MS): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1000 || n > max) {
    throw new CliRefusalError(`--timeout-ms must be an integer between 1000 and ${max}`);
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
  const stderr = stripVTControlCharacters(result.stderr).trim();
  if (stderr) return stderr;
  const stdout = stripVTControlCharacters(result.stdout).trim();
  if (stdout) return stdout.slice(0, 400);
  return `exited with code ${String(result.exitCode)}`;
}

function codexContextPercent(usage: unknown): number | undefined {
  if (!isPlainRecord(usage) || !isPlainRecord(usage.last)) return undefined;
  return contextPercent(usage.last.totalTokens, usage.modelContextWindow);
}

function describeAgentConversation(record: AgentConversationRecord, at: number) {
  return {
    sessionId: record.conversationId,
    ...(record.subject ?? record.title ? { subject: record.subject ?? record.title } : {}),
    cwd: record.cwd,
    state: record.status === "failed" ? "stopped_or_failed" : record.status,
    lastActivityAt: record.lastActivityAt,
    minutesSinceLastActivity: Math.max(0, Math.floor((at - Date.parse(record.lastActivityAt)) / 60_000)),
    ...(record.turnCount !== undefined ? { turnCount: record.turnCount } : {}),
    ...(record.contextPercent !== undefined ? { contextPercent: record.contextPercent } : {}),
    ...(record.newReason ? { newReason: record.newReason } : {}),
    ...(record.userContinuedAt ? { userContinued: true } : {}),
    ...(record.archivedAt ? { archived: true } : {}),
  };
}

function cleanupModeOf(config: AgentConfig, deps: AgentDeps, paths: ProductPaths): DelegationCleanupMode {
  if (deps.cleanupMode) return deps.cleanupMode;
  if (config.conversationPolicy?.cleanup) return config.conversationPolicy.cleanup;
  try {
    return loadWebDelegationConfig(paths).conversationPolicy.cleanup;
  } catch {
    return "auto";
  }
}

/** Automatic cleanup of the Codex and Claude conversations that Tela created. Never fails its caller. */
export async function cleanUpAgentConversations(deps: AgentDeps = {}): Promise<readonly AgentCleanupResultEntry[]> {
  try {
    const paths = deps.paths ?? resolveProductPaths();
    const config = readAgentConfig(deps.configPath ?? agentConfigPath(paths));
    if (cleanupModeOf(config, deps, paths) !== "auto") return [];
    return await runDueAgentCleanup({
      conversationsPath: deps.conversationsPath
        ?? (deps.configPath ? join(dirname(deps.configPath), "conversations-v1.json") : agentConversationsPath(paths)),
      runner: deps.runner ?? runSystemAgentCommand, now: deps.now ?? Date.now, platform: deps.platform ?? process.platform,
      resolveProfile: (provider, id) => {
        const profile = resolveAgentProfile(config, provider, id);
        return profile.enabled ? profile : undefined;
      },
      ...(deps.codexHomeFallback ? { codexHomeFallback: deps.codexHomeFallback } : {}),
      ...(deps.claudeHome ? { claudeHome: deps.claudeHome } : {}),
      ...(deps.trashFile ? { trashFile: deps.trashFile } : {}),
      ...(deps.codexAppServer ? { codexAppServer: deps.codexAppServer } : {}),
    });
  } catch { return []; }
}

export async function runAgentCli(args: readonly string[], deps: AgentDeps = {}): Promise<void> {
  const paths = deps.paths ?? resolveProductPaths();
  const configFile = deps.configPath ?? agentConfigPath(paths);
  const conversationsFile = deps.conversationsPath ?? (deps.configPath ? join(dirname(deps.configPath), "conversations-v1.json") : agentConversationsPath(paths));
  const now = deps.now ?? Date.now;
  const runner = deps.runner ?? runSystemAgentCommand;
  const isInteractive = deps.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const platform = deps.platform ?? process.platform;
  const ptyRunner = deps.interactiveRunner ?? ((spec) => runSystemPtyAgentCommand(spec, platform));
  const interactiveRunner = deps.interactiveRunner ?? (isInteractive
    ? ((spec) => runSystemAgentCommand(spec, true))
    : ((spec) => runSystemPtyAgentCommand(spec, platform)));
  const writeStdout = deps.writeStdout ?? ((text: string) => { process.stdout.write(text); });
  const writeProgress = deps.writeProgress ?? ((text: string) => { process.stderr.write(`${text}\n`); });
  const readPrompt = deps.readPrompt ?? readStdinText;
  const cwdFallback = deps.cwdFallback ?? (() => process.cwd());

  const resolveCleanupMode = (config: AgentConfig): DelegationCleanupMode => cleanupModeOf(config, deps, paths);
  let cleanup: ReturnType<typeof cleanUpAgentConversations> | undefined;
  const cleanUpOnce = () => cleanup ??= cleanUpAgentConversations(deps);
  /** The app's agent needs the list with the answer, so there cleanup runs first, for a bounded time. */
  const withAppCleanup = async <T extends Record<string, unknown>>(payload: T, completed: boolean): Promise<T> =>
    completed && isChatGptAppCaller(deps.env) ? attachChatGptAppCleanupGuidance(payload, await cleanupWithin(cleanUpOnce())) : payload;

  const emit = (payload: unknown, exitCode = 0) => {
    writeStdout(`${JSON.stringify(payload, null, 2)}\n`);
    if (exitCode !== 0) process.exitCode = exitCode;
  };

  const subcommand = args[0];
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h"
    || (subcommand === "ask" && args.length === 2 && (args[1] === "--help" || args[1] === "-h"))) {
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
        new Set(["--provider", "--profile", "--enabled", "--codex-home", "--default-model", "--default-effort", "--alias", "--desktop-open"]),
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
      const defaultEffort = values.get("--default-effort");
      if (defaultEffort !== undefined) existing.defaultEffort = validateEffort(defaultEffort);
      const alias = values.get("--alias");
      if (alias !== undefined) existing.alias = alias.trim();
      const desktopOpen = values.get("--desktop-open");
      if (desktopOpen !== undefined) {
        if (provider !== "claude") {
          throw new CliRefusalError(`--desktop-open is only supported for provider "claude"`);
        }
        if (desktopOpen !== "true" && desktopOpen !== "false") throw new CliRefusalError("--desktop-open must be true or false");
        existing.desktopOpen = desktopOpen === "true";
      }

      providerMap[profileName] = existing;
      nextProfiles[provider] = providerMap;
      const nextDefaults = { ...(config.defaults ?? {}) };
      if (bools.has("--make-default")) {
        nextDefaults[provider] = profileName;
      }
      const updated: AgentConfig = { version: 1, profiles: nextProfiles };
      if (Object.keys(nextDefaults).length > 0) updated.defaults = nextDefaults;
      if (config.conversationPolicy) updated.conversationPolicy = config.conversationPolicy;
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
      if (config.conversationPolicy) updated.conversationPolicy = config.conversationPolicy;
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

    if (provider === "codex") {
      try {
        const models = await withCodexAppServer({ cwd: cwdFallback(), ...(profile.codexHome ? { codexHome: profile.codexHome } : {}), timeoutMs: PREPARE_TIMEOUT_MS },
          client => listCodexModels(client, PREPARE_TIMEOUT_MS), deps.codexAppServer);
        emit({ ok: true, supported: true, provider, profile: profile.id, models });
      } catch (error) {
        emit({ ok: false, supported: true, provider, profile: profile.id, error: error instanceof Error ? error.message : String(error) }, 1);
      }
      return;
    }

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

    if (provider === "codex") {
      try {
        const limits = await withCodexAppServer({ cwd: cwdFallback(), ...(profile.codexHome ? { codexHome: profile.codexHome } : {}), timeoutMs: PREPARE_TIMEOUT_MS },
          client => readCodexUsage(client, PREPARE_TIMEOUT_MS), deps.codexAppServer);
        emit({ ok: true, supported: true, provider, profile: profile.id, limits });
      } catch (error) {
        emit({ ok: false, supported: true, provider, profile: profile.id, error: error instanceof Error ? error.message : String(error) }, 1);
      }
      return;
    }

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

  if (subcommand === "sessions") {
    const { values } = parseFlags(args.slice(1), new Set(["--provider", "--cwd", "--limit"]), new Set());
    const provider = values.has("--provider") ? resolveProviderId(values.get("--provider")!) : undefined;
    const project = values.has("--cwd") ? projectIdentity(assertDirectoryPath(values.get("--cwd")!, "--cwd")) : undefined;
    const limit = Number(values.get("--limit") ?? 10);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new CliRefusalError("--limit must be a positive integer");
    emit({
      sessions: readAgentConversations(conversationsFile)
        .filter(record => !record.deletedAt && (!provider || record.provider === provider) && (!project || record.project === project))
        .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
        .slice(0, limit)
        .map(record => ({ provider: record.provider, profile: record.profile, ...describeAgentConversation(record, now()) })),
    });
    return;
  }

  if (subcommand === "ask") {
    if (args.includes("--timeout-ms")) {
      throw new CliRefusalError("agent ask has no time limit; remove --timeout-ms. Tela waits until the work ends and reports when it goes quiet.");
    }
    const { values, bools } = parseFlags(
      args.slice(1),
      new Set(["--provider", "--cwd", "--profile", "--model", "--effort", "--session", "--new", "--prompt", "--prompt-file"]),
      new Set(["--desktop-open", "--no-desktop-open"]),
    );
    const providerRaw = values.get("--provider");
    const cwdRaw = values.get("--cwd");
    if (!providerRaw) throw new CliRefusalError("agent ask requires --provider <codex|antigravity|claude>");
    if (!cwdRaw) throw new CliRefusalError("agent ask requires explicit --cwd <dir>");
    const provider = resolveProviderId(providerRaw);
    const cwd = assertDirectoryPath(cwdRaw, "--cwd");
    if (bools.has("--desktop-open") && bools.has("--no-desktop-open")) {
      throw new CliRefusalError("--desktop-open and --no-desktop-open are mutually exclusive");
    }
    if (bools.has("--desktop-open") && provider !== "claude") {
      throw new CliRefusalError(`--desktop-open is currently supported only for provider "claude" (not "${provider}")`);
    }
    const config = readAgentConfig(configFile);
    const profile = resolveAgentProfile(config, provider, values.get("--profile"));
    if (!profile.enabled) {
      throw new CliRefusalError(`Enable ${provider} profile "${profile.id}" with tela agent profile set --provider ${provider} --profile ${profile.id} --enabled true`);
    }
    // A continued Codex or Claude conversation keeps the model and effort it started with.
    const fresh = provider === "antigravity" || !values.has("--session");
    const model = values.get("--model")?.trim()
      || (fresh ? profile.defaultModel ?? (provider === "claude" ? "opus" : undefined) : undefined);
    const effort = values.has("--effort") ? validateEffort(values.get("--effort")!) : fresh ? profile.defaultEffort : undefined;
    if (effort !== undefined && provider === "antigravity") {
      throw new CliRefusalError(
        'Tela currently selects Antigravity effort through the model ID; choose an exact ID via "tela agent models --provider antigravity"',
      );
    }
    const sessionId = values.get("--session")?.trim();
    if (values.has("--session") && !sessionId) {
      throw new CliRefusalError("--session must be a non-empty provider session ID");
    }
    const newReason = values.get("--new")?.trim();
    if (values.has("--new")) {
      if (sessionId) throw new CliRefusalError("--new and --session are mutually exclusive");
      if (!isWebCallerReasonNote(newReason)) throw new CliRefusalError("--new requires a short reason on one line, up to 240 characters");
    }
    const continuation = (id: string | undefined, note: string) => {
      if (!id) return {};
      const quote = platform === "win32"
        ? (arg: string) => `'${arg.replace(/'/g, "''")}'`
        : quotePosixShellArg;
      return {
        sessionId: id,
        nextAction: {
          command: `tela agent ask --provider ${provider} --profile ${profile.id} --cwd ${quote(cwd)} --session ${quote(id)}`,
          note,
        },
      };
    };
    const interruptedContinuation = (id: string | undefined) => continuation(id,
      "Check the last turn in the provider session, then supply a follow-up via stdin or --prompt.");
    const inUseContinuation = (id: string | undefined) => continuation(id,
      "Nothing was sent. Another program has this conversation open, usually the ChatGPT app, which releases it only when it quits. Ask the user to restart the app and then send the same request again, or start a new conversation with --new \"<reason>\" and include the context it needs.");

    const prompt = await resolvePromptInput(values, { readPrompt, platform,
      stdinIsFile: deps.readPrompt ? false : isStandardInputRegularFile() });
    if (!prompt.trim()) {
      throw new CliRefusalError("agent ask requires a non-empty prompt via stdin, --prompt or --prompt-file");
    }

    const known = readAgentConversations(conversationsFile);
    const emitConversationGone = (id: string) => {
      // Cleanup still has to remove the transcript that a deletion in the Claude app leaves behind.
      if (!deletedInApp.has(id)) {
        try { markAgentConversationDeleted(conversationsFile, provider, profile.id, id, now()); } catch { /* ignore metadata store errors */ }
      }
      emit({ ok: false, provider, profile: profile.id, cwd, sessionId: id, submissionState: "not_submitted", error: "conversation_unavailable",
        message: "This conversation no longer exists; it was probably deleted in the app. Nothing was sent. Start a new one with --new \"<reason>\" instead of --session, and include the context it needs, because the new conversation does not know the earlier messages." }, 1);
    };
    // The Claude app leaves the transcript behind, so the CLI alone could still open what the user deleted.
    const deletedInApp = new Set(provider === "claude" ? listDeletedInClaudeApp(known.filter(record => record.profile === profile.id), {
      ...(deps.claudeHome ? { claudeHome: deps.claudeHome } : {}),
      ...(deps.claudeAppSessions ? { claudeAppSessions: deps.claudeAppSessions } : {}) }).map(({ record }) => record.conversationId) : []);
    // Set for a continued conversation when the user wrote there since Tela's last request.
    let userTurns: ReturnType<typeof describeUserTurns>;
    let previousRequestMs: number | undefined;
    if (sessionId) {
      const current = known.find(record => record.provider === provider && record.profile === profile.id && record.conversationId === sessionId);
      if (current?.status === "running") {
        emit({ ok: false, provider, profile: profile.id, cwd, sessionId, submissionState: "not_submitted", error: "session_busy",
          message: "This conversation is still working on its last request. Nothing was sent. Send this again after it finishes; tela agent sessions shows its last activity." }, 1);
        return;
      }
      if (deletedInApp.has(sessionId)) {
        emitConversationGone(sessionId);
        return;
      }
      if (current) previousRequestMs = Date.parse(current.lastActivityAt) + ACTIVITY_TOLERANCE_MS;
    } else if (!newReason) {
      const candidates = continuableAgentConversations(known, { provider, profile: profile.id, project: projectIdentity(cwd), now: now() })
        .filter(record => !deletedInApp.has(record.conversationId));
      if (candidates.length > 0) {
        const conversations = candidates.slice(0, CONVERSATION_CHOICE_LIMIT)
          .map(record => ({ continueWith: `--session ${record.conversationId}`, ...describeAgentConversation(record, now()) }));
        emit({ ok: false, provider, profile: profile.id, cwd, submissionState: "not_submitted", error: "conversation_choice_required",
          message: conversationChoiceMessage(conversations[0]!), conversations }, 1);
        return;
      }
    }

    const checkUpdate = (force: boolean) => deps.cliVersions
      ? checkCliUpdate({ provider, statePath: join(dirname(conversationsFile), "cli-versions-v1.json"), now: now(),
        runner, cwd, read: deps.cliVersions, force })
      : Promise.resolve(undefined);
    // Runs beside the ask, which normally outlasts it.
    const update = checkUpdate(false);
    const modelFields = (used: string | undefined) => ({
      ...(used ?? model ? { model: used ?? model } : {}),
      ...(used && model && model !== used ? { requestedModel: model } : {}),
    });
    const emitAsk = async (payload: { readonly error?: string } & Record<string, unknown>, exitCode: number) => {
      const cliUpdate = await update ?? (needsNewerCli(payload.error) ? await checkUpdate(true) : undefined);
      emit({ ...payload, ...(userTurns ? { userTurns } : {}), ...(cliUpdate ? { cliUpdate } : {}) }, exitCode);
    };

    const sent = { request: { prompt, newReason, continued: Boolean(sessionId) } };
    let liveId: string | undefined;
    let touchedAt = 0;
    const quiet = watchQuiet((ms, last) => writeProgress(quietNotice(ms, last,
      "Keep waiting, or stop this command if the work is no longer needed.")), deps.quietNoticeMs);
    // Antigravity reports nothing until it finishes, so silence there means nothing.
    if (provider === "antigravity") quiet.stop();
    const active = (activity?: string) => {
      quiet.active(activity);
      if (!liveId || quiet.lastActivityAt - touchedAt < TOUCH_INTERVAL_MS) return;
      touchedAt = quiet.lastActivityAt;
      try { touchAgentConversation(conversationsFile, provider, profile.id, liveId, now()); } catch { /* ignore metadata store errors */ }
    };
    try {
    if (provider === "codex") {
      let emitted = false;
      let startedThreadId: string | undefined = sessionId;
      let usedModel: string | undefined;
      // Until Codex has opened the thread nothing was sent, so an existing record stays as it was.
      let threadOpened = false;
      try {
        await withCodexAppServer(
          {
            cwd,
            ...(profile.codexHome ? { codexHome: profile.codexHome } : {}),
            timeoutMs: PREPARE_TIMEOUT_MS,
          },
          async (client) => {
            const exactModel = model ? await resolveCodexModel(client, model, PREPARE_TIMEOUT_MS) : undefined;
            const turnResult = await runCodexAppServerTurn(client, {
              prompt,
              cwd,
              ...(exactModel ? { model: exactModel } : {}),
              ...(effort ? { effort } : {}),
              ...(sessionId ? { sessionId } : {}),
              requestTimeoutMs: PREPARE_TIMEOUT_MS,
              onActivity: active,
              onRetry: message => writeProgress(`Codex had a problem and is trying again: ${message}`),
              onThreadStarted: (threadId, thread) => {
                if (thread && previousRequestMs !== undefined) {
                  userTurns = describeUserTurns(codexUserTurnsAfter(thread, previousRequestMs), thread.path ?? undefined);
                }
                startedThreadId = threadId;
                threadOpened = true;
                liveId = threadId;
                touchedAt = Date.now();
                try {
                  recordAgentConversation(conversationsFile, {
                    provider,
                    profile: profile.id,
                    conversationId: threadId,
                    cwd,
                    status: "running",
                    ...sent,
                    now: now(),
                  });
                } catch { /* ignore metadata store errors */ }
              },
            });

            if (sessionId && !threadOpened && !turnResult.ok && !turnResult.timedOut
              && await isCodexThreadGone(client, sessionId, PREPARE_TIMEOUT_MS)) {
              emitConversationGone(sessionId);
              emitted = true;
              return;
            }
            usedModel = turnResult.model ?? exactModel;
            const recordedSessionId = turnResult.threadId ?? startedThreadId;
            if (recordedSessionId && threadOpened) {
              try {
                recordAgentConversation(conversationsFile, {
                  provider,
                  profile: profile.id,
                  conversationId: recordedSessionId,
                  cwd,
                  status: turnResult.ok ? "completed" : "failed",
                  ...(turnResult.submissionUncertain ? { submissionUncertain: true } : {}),
                  contextPercent: codexContextPercent(turnResult.usage),
                  now: now(),
                });
              } catch { /* ignore metadata store errors */ }
            }

            if (turnResult.timedOut) {
              await emitAsk({
                ok: false,
                provider,
                profile: profile.id,
                cwd,
                ...modelFields(usedModel),
                ...(effort ? { effort } : {}),
                ...interruptedContinuation(recordedSessionId),
                response: turnResult.response,
                turnCompleted: false,
                exitCode: turnResult.exitCode,
                timedOut: true,
                error: turnResult.errorMessage ?? "command timed out",
              }, 1);
              emitted = true;
              return;
            }

            // Tells a model that stopped by itself from one that ran out of usage.
            const usageLimits = threadOpened ? await readCodexUsage(client, USAGE_READ_TIMEOUT_MS).catch(() => undefined) : undefined;
            await emitAsk(await withAppCleanup(attachClaudeDesktopCleanupGuidance({
              ok: turnResult.ok,
              provider,
              profile: profile.id,
              cwd,
              ...modelFields(usedModel),
              ...(effort ? { effort } : {}),
              ...(recordedSessionId ? { sessionId: recordedSessionId } : {}),
              ...(!threadOpened && isCodexThreadInUse(turnResult.errorMessage) ? inUseContinuation(sessionId) : {}),
              response: turnResult.response,
              turnCompleted: turnResult.turnCompleted,
              ...(turnResult.usage !== undefined ? { usage: turnResult.usage } : {}),
              ...(usageLimits?.length ? { usageLimits } : {}),
              ...(turnResult.errorMessage ? { error: turnResult.errorMessage } : {}),
              exitCode: turnResult.exitCode,
            }, {
              completed: turnResult.ok,
              conversationsPath: conversationsFile,
              cleanupMode: resolveCleanupMode(config),
              env: deps.env,
              claudeHome: deps.claudeHome,
              now,
            }), turnResult.ok), turnResult.ok ? 0 : 1);
            emitted = true;

            // A conversation whose first turn was interrupted gets its prefix after a later one.
            const adopted = !recordedSessionId || readAgentConversations(conversationsFile).some(record => record.provider === provider
              && record.profile === profile.id && record.conversationId === recordedSessionId && record.adopted);
            if (turnResult.ok && recordedSessionId && !adopted) {
              await setCodexThreadTitleViaClient(client, recordedSessionId, prompt).catch(() => {});
            }
          },
          deps.codexAppServer,
        );
        if (emitted) {
          await cleanUpOnce();
        }
      } catch (error) {
        if (!emitted) {
          const timedOut = error instanceof CodexAppServerRequestTimeoutError;
          if (startedThreadId && threadOpened) {
            try {
              recordAgentConversation(conversationsFile, {
                provider,
                profile: profile.id,
                conversationId: startedThreadId,
                cwd,
                status: "failed",
                now: now(),
              });
            } catch { /* ignore metadata store errors */ }
          }
          await emitAsk({
            ok: false,
            provider,
            profile: profile.id,
            cwd,
            ...modelFields(usedModel),
            ...(effort ? { effort } : {}),
            ...(startedThreadId ? { sessionId: startedThreadId } : {}),
            exitCode: null,
            timedOut,
            ...(timedOut ? interruptedContinuation(startedThreadId) : {}),
            error: error instanceof Error ? error.message : String(error),
          }, 1);
        }
      }
      return;
    }

    const claude = provider === "claude";
    const claudeTitle = claude && !sessionId ? formatAgentConversationTitle(prompt) : undefined;
    // Choosing the ID here keeps the conversation known even if this command is interrupted.
    const conversationId = sessionId ?? (claude ? randomUUID() : undefined);
    let workerPid: number | undefined;
    let contextTokens: number | undefined;
    if (claude && previousRequestMs !== undefined) {
      const added = claudeUserTurnsAfter(conversationId!, previousRequestMs, deps.claudeHome);
      userTurns = added && describeUserTurns(added.turns, added.path);
    }
    const result = await runner({
      provider,
      executable: claude ? "claude" : "agy",
      ...(claude ? {
        stdin: prompt,
        onStart: (pid: number) => { workerPid = pid; },
        onLine: (line: string) => {
          const event = readClaudeEvent(line);
          // A result without an earlier event means that the conversation never opened.
          if (!liveId && event.sessionId && event.type !== "result") {
            liveId = conversationId!;
            touchedAt = Date.now();
            try {
              recordAgentConversation(conversationsFile, { provider, profile: profile.id, conversationId: liveId, cwd,
                status: "running", ownerPid: workerPid, ...sent, now: now() });
            } catch { /* ignore metadata store errors */ }
          }
          contextTokens = event.contextTokens ?? contextTokens;
          active(event.activity);
          return event.type === "result";
        },
      } : {}),
      args: claude ? ["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions",
        ...(model ? ["--model", model] : []),
        ...(claudeTitle ? ["--name", claudeTitle] : []),
        ...(effort ? ["--effort", effort] : []),
        ...(sessionId ? ["--resume", sessionId] : ["--session-id", conversationId!])] : buildAgyAskArgs({
        prompt,
        ...(model ? { model } : {}),
        ...(sessionId ? { sessionId } : {}),
      }),
      cwd,
    });
    if (result.spawnError || result.exitCode !== 0) {
      let detail = failureSummary(result);
      if (claude && result.stdout) {
        try {
          const failed = parseClaudeResult(result.stdout);
          if (sessionId && failed.conversationMissing) {
            emitConversationGone(sessionId);
            return;
          }
          detail = failed.errorMessage ?? detail;
        } catch { /* Keep the command's own output. */ }
      }
      const recordedSessionId = liveId ?? sessionId;
      if (recordedSessionId) {
        try {
          recordAgentConversation(conversationsFile, {
            provider, profile: profile.id, conversationId: recordedSessionId, cwd,
            status: "failed", now: now(),
          });
        } catch { /* ignore metadata store errors */ }
      }
      await emitAsk({
        ok: false,
        provider,
        profile: profile.id,
        cwd,
        ...modelFields(undefined),
        ...(effort ? { effort } : {}),
        exitCode: result.exitCode,
        ...(liveId ? interruptedContinuation(liveId) : {}),
        error: detail,
      }, 1);
      return;
    }
    try {
      const claudeResult = provider === "claude" ? parseClaudeResult(result.stdout) : undefined;
      const parsed = claudeResult ?? parseAgyJson(result.stdout);
      const ok = parsed.status === "SUCCESS" && !parsed.errorMessage;
      const usedModels = claudeResult?.usedModels ?? [];
      const usedModel = usedModels.find(id => model !== undefined && isModelFamily(model) && id.includes(`-${model.toLowerCase()}-`))
        ?? usedModels.find(id => id === model) ?? usedModels[0];
      let desktopOpen: {
        attempted: boolean;
        opened: boolean;
        manualCommand: string;
        reason?: string;
        note?: string;
        error?: string;
      } | undefined;
      if (provider === "claude" && ok && parsed.conversationId) {
        const shouldDesktopOpen = bools.has("--desktop-open")
          ? true
          : bools.has("--no-desktop-open")
            ? false
            : (profile.desktopOpen ?? true);
        const claudeArgs = buildClaudeOpenArgs(parsed.conversationId);
        const manualCommand = `claude ${claudeArgs.join(" ")}`;
        if (shouldDesktopOpen) {
          const openResult = await ptyRunner({
            provider,
            executable: "claude",
            args: claudeArgs,
            cwd,
            timeoutMs: 30_000,
          });
          const opened = !openResult.spawnError && !openResult.timedOut && openResult.exitCode === 0;
          const alreadyOpen = !opened && /is open in another terminal/i.test(failureSummary(openResult));
          desktopOpen = {
            attempted: true,
            opened,
            manualCommand,
            ...(alreadyOpen ? {
              reason: "already_open",
              note: "The answer is saved. The Claude app already has this conversation open and may still show older answers. If the user looks at it there, tell them to reload the app (View menu) to see this one.",
            } : !opened ? {
              ...(openResult.ptyUnavailable ? { reason: "pty_unavailable" } : {}),
              error: failureSummary(openResult),
            } : {}),
          };
        } else {
          desktopOpen = { attempted: false, opened: false, manualCommand };
        }
      }
      const recordedSessionId = parsed.conversationId ?? sessionId;
      if (recordedSessionId) {
        try {
          recordAgentConversation(conversationsFile, {
            provider, profile: profile.id, conversationId: recordedSessionId, cwd,
            status: ok ? "completed" : "failed",
            ...(liveId ? {} : sent),
            contextPercent: contextPercent(contextTokens, claudeResult?.contextWindow),
            ...(desktopOpen?.opened ? { desktopOpened: true } : {}), now: now(),
          });
        } catch { /* ignore metadata store errors */ }
      }
      await emitAsk(await withAppCleanup(attachClaudeDesktopCleanupGuidance({
        ok,
        provider,
        profile: profile.id,
        cwd,
        ...modelFields(usedModel),
        ...(effort ? { effort } : {}),
        ...(usedModels.length > 1 ? { usedModels } : {}),
        status: parsed.status,
        ...(parsed.conversationId ? { sessionId: parsed.conversationId } : {}),
        ...(parsed.response !== undefined ? { response: parsed.response } : {}),
        ...(parsed.errorMessage ? { error: parsed.errorMessage } : {}),
        ...(desktopOpen ? { desktopOpen } : {}),
        exitCode: result.exitCode,
      }, {
        completed: ok,
        conversationsPath: conversationsFile,
        cleanupMode: resolveCleanupMode(config),
        env: deps.env,
        claudeHome: deps.claudeHome,
        now,
      }), ok), ok ? 0 : 1);
      await cleanUpOnce();
    } catch (error) {
      await emitAsk({
        ok: false,
        provider,
        profile: profile.id,
        cwd,
        ...modelFields(undefined),
        ...(effort ? { effort } : {}),
        exitCode: result.exitCode,
        error: error instanceof Error ? error.message : String(error),
      }, 1);
    }
    return;
    } finally {
      quiet.stop();
    }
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
    const result = await interactiveRunner({
      provider,
      executable: "claude",
      args: claudeArgs,
      cwd,
      timeoutMs,
    });
    const ok = !result.spawnError && !result.timedOut && result.exitCode === 0;
    if (ok) {
      try { markAgentConversationDesktopOpened(conversationsFile, provider, profile.id, sessionId); } catch { /* ignore */ }
    }
    emit({
      ok,
      launched: ok,
      ...(!ok && result.ptyUnavailable ? { reason: "pty_unavailable" } : {}),
      provider,
      profile: profile.id,
      sessionId,
      cwd,
      handoff: { mode: "cli", executable: "claude", args: claudeArgs, manualCommand },
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      ...(!ok ? {
        error: result.ptyUnavailable
          ? `PTY is unavailable in this environment; run the manual command in a terminal: ${manualCommand}`
          : failureSummary(result),
      } : {}),
    }, ok ? 0 : 1);
    return;
  }

  if (subcommand === "cleanup") {
    const { values, bools } = parseFlags(
      args.slice(1),
      new Set(["--provider", "--profile", "--timeout-ms"]),
      new Set(["--dry-run"]),
    );
    const providerRaw = values.get("--provider");
    if (!providerRaw) throw new CliRefusalError("agent cleanup requires --provider <codex|antigravity|claude>");
    const provider = resolveProviderId(providerRaw);
    const config = readAgentConfig(configFile);
    const profile = resolveAgentProfile(config, provider, values.get("--profile"));
    const timeoutMs = parseTimeoutMs(values.get("--timeout-ms"));
    if (bools.has("--dry-run")) {
      emit(planAgentCleanup({ conversationsPath: conversationsFile, provider, profile, now,
        ...(deps.claudeHome ? { claudeHome: deps.claudeHome } : {}) }));
      return;
    }
    const result = await runAgentCleanup({
      conversationsPath: conversationsFile,
      provider,
      profile,
      runner,
      now,
      timeoutMs,
      platform,
      ...(deps.codexHomeFallback ? { codexHomeFallback: deps.codexHomeFallback } : {}),
      ...(deps.claudeHome ? { claudeHome: deps.claudeHome } : {}),
      ...(deps.trashFile ? { trashFile: deps.trashFile } : {}),
      ...(deps.codexAppServer ? { codexAppServer: deps.codexAppServer } : {}),
    }, "manual");
    emit(result);
    return;
  }

  throw new CliRefusalError(`unknown agent subcommand "${subcommand}" (run "tela agent --help")`);
}
