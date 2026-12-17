import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { WebExecutionMode, WebProviderId } from "./index";
import { DEFAULT_CONVERSATION_IDLE_DAYS, type WebConversationKind } from "./conversation-policy";
import type { DelegationFallbackMode } from "./failure";

export interface WebProviderConfig {
  readonly enabled: boolean;
  readonly mode: WebExecutionMode;
  readonly conversationKind?: WebConversationKind;
  readonly concurrency?: number;
  readonly profileConcurrency?: Readonly<Record<string, number>>;
  /** Optional calibrated soft limit for observed UTF-8 history bytes, not model tokens. */
  readonly contextBudgetBytes?: number;
}

export type WebApprovalAutomation = "off" | "full_access";

export interface WebDelegationConfig {
  readonly approvalAutomation: WebApprovalAutomation;
  readonly conversationPolicy: { readonly idleDays: number; readonly cleanup: "auto" | "manual" };
  readonly providers: Readonly<Record<WebProviderId, WebProviderConfig>>;
  readonly fallback: { readonly mode: DelegationFallbackMode; readonly providers: readonly WebProviderId[] };
}

export const WEB_PROVIDER_IDS: readonly WebProviderId[] = Object.freeze(["chatgpt", "gemini", "ai-studio", "claude"]);

// Each provider has its own default mode. Existing Codex delegation is separate.
// Fresh installations keep every Web provider disabled until its login is verified.
export const DEFAULT_WEB_DELEGATION_CONFIG: WebDelegationConfig = Object.freeze({
  approvalAutomation: "full_access",
  conversationPolicy: Object.freeze({ idleDays: DEFAULT_CONVERSATION_IDLE_DAYS, cleanup: "auto" }),
  providers: Object.freeze({
    gemini: Object.freeze({ enabled: false, mode: "task" }),
    chatgpt: Object.freeze({ enabled: false, mode: "chat", conversationKind: "saved" }),
    "ai-studio": Object.freeze({ enabled: false, mode: "playground" }),
    claude: Object.freeze({ enabled: false, mode: "chat" }),
  }),
  fallback: Object.freeze({ mode: "ask-first", providers: Object.freeze([]) }),
});

export function isWebProviderId(value: unknown): value is WebProviderId {
  return value === "chatgpt" || value === "gemini" || value === "ai-studio" || value === "claude";
}

export function isWebExecutionMode(value: unknown): value is WebExecutionMode {
  return value === "chat" || value === "task" || value === "playground";
}

function validateMode(provider: WebProviderId, mode: WebExecutionMode): void {
  if ((provider === "ai-studio") !== (mode === "playground") || (provider === "claude" && mode !== "chat")) {
    throw new Error(provider + " does not support " + mode + " mode");
  }
}

function record(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const result = value as Record<string, unknown>;
  for (const key of Object.keys(result)) {
    if (!keys.includes(key)) throw new Error(`Unknown ${label} field: ${key}`);
  }
  return result;
}

export function parseWebDelegationConfig(value: unknown): WebDelegationConfig {
  // Older setWebConcurrency serialized the former defaultProvider field alongside
  // resolved settings. Ignore it on read (provider selection never uses it) and
  // drop it on write so upgrades preserve explicit enabled/disabled, approvalAutomation,
  // and concurrency without failing on existing files.
  const raw = record(value, "web delegation config", ["providers", "fallback", "approvalAutomation", "conversationPolicy", "defaultProvider"]);
  const policy = raw.conversationPolicy === undefined ? {} : record(raw.conversationPolicy, "conversationPolicy", ["idleDays", "cleanup"]);
  // Without provenance idleDays 30 means the old default;
  // every other explicit value is retained. Do not rewrite the user's file.
  const idleDays = policy.idleDays === undefined || policy.idleDays === 30 ? DEFAULT_CONVERSATION_IDLE_DAYS : policy.idleDays;
  if (typeof idleDays !== "number" || !Number.isSafeInteger(idleDays) || idleDays < 1 || idleDays > 365) throw new Error("conversationPolicy.idleDays must be 1 to 365");
  const cleanup = policy.cleanup === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.conversationPolicy.cleanup : policy.cleanup;
  if (cleanup !== "auto" && cleanup !== "manual") throw new Error("conversationPolicy.cleanup must be auto or manual");
  const approvalAutomation = raw.approvalAutomation === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.approvalAutomation : raw.approvalAutomation;
  if (approvalAutomation !== "off" && approvalAutomation !== "full_access") throw new Error("approvalAutomation must be off or full_access");
  const providers = raw.providers === undefined ? {} : record(raw.providers, "providers", WEB_PROVIDER_IDS);
  function parseProvider(id: WebProviderId): WebProviderConfig {
    const defaults = DEFAULT_WEB_DELEGATION_CONFIG.providers[id];
    const provider = providers[id] === undefined ? {} : record(providers[id], id, ["enabled", "mode", "concurrency", "profileConcurrency", "contextBudgetBytes", ...(id === "chatgpt" ? ["conversationKind"] : [])]);
    const enabled = provider.enabled === undefined ? defaults.enabled : provider.enabled;
    const mode = provider.mode === undefined ? defaults.mode : provider.mode;
    if (typeof enabled !== "boolean") throw new Error(`${id}.enabled must be a boolean`);
    if (!isWebExecutionMode(mode)) throw new Error(`${id}.mode must be chat, task or playground`);
    validateMode(id, mode);
    const conversationKind = provider.conversationKind === undefined ? defaults.conversationKind : provider.conversationKind;
    if (conversationKind !== undefined && conversationKind !== "saved" && conversationKind !== "temporary") throw new Error("chatgpt.conversationKind must be saved or temporary");
    const concurrency = provider.concurrency === undefined ? undefined : validateConcurrency(provider.concurrency);
    const contextBudgetBytes = provider.contextBudgetBytes;
    if (contextBudgetBytes !== undefined && (typeof contextBudgetBytes !== "number" || !Number.isSafeInteger(contextBudgetBytes) || contextBudgetBytes < 1)) {
      throw new Error(`${id}.contextBudgetBytes must be a positive safe integer`);
    }
    const profileConcurrency = provider.profileConcurrency === undefined ? undefined : Object.fromEntries(
      Object.entries(record(provider.profileConcurrency, "profileConcurrency", Array.from({ length: 99 }, (_, i) => String(i + 1))))
        .map(([slot, limit]) => [slot, validateConcurrency(limit)]));
    return Object.freeze({ enabled, mode, ...(concurrency === undefined ? {} : { concurrency }),
      ...(contextBudgetBytes === undefined ? {} : { contextBudgetBytes }),
      ...(profileConcurrency === undefined ? {} : { profileConcurrency: Object.freeze(profileConcurrency) }), ...(conversationKind !== undefined ? { conversationKind } : {}) });
  }
  const fallback = raw.fallback === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.fallback
    : record(raw.fallback, "fallback", ["mode", "providers"]);
  const fallbackMode = fallback.mode === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.fallback.mode : fallback.mode;
  const fallbackProviders = fallback.providers === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.fallback.providers : fallback.providers;
  if (fallbackMode !== "ask-first" && fallbackMode !== "auto") throw new Error("fallback.mode must be ask-first or auto");
  if (!Array.isArray(fallbackProviders) || fallbackProviders.some(provider => !isWebProviderId(provider))) {
    throw new Error("fallback.providers must contain only chatgpt, gemini, ai-studio or claude provider ids");
  }
  if (new Set(fallbackProviders).size !== fallbackProviders.length) throw new Error("fallback.providers must not contain duplicates");
  return Object.freeze({ approvalAutomation, conversationPolicy: Object.freeze({ idleDays, cleanup }), providers: Object.freeze({
    chatgpt: parseProvider("chatgpt"), gemini: parseProvider("gemini"),
    "ai-studio": parseProvider("ai-studio"),
    claude: parseProvider("claude"),
  }), fallback: Object.freeze({ mode: fallbackMode, providers: Object.freeze([...fallbackProviders]) }) });
}

function readRawWebDelegationConfig(path: string): unknown {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return JSON.parse(content);
}

/** Only a missing file uses defaults. Invalid or unreadable configuration must fail. */
export function readWebDelegationConfig(path: string): WebDelegationConfig {
  const raw = readRawWebDelegationConfig(path);
  return raw === undefined ? DEFAULT_WEB_DELEGATION_CONFIG : parseWebDelegationConfig(raw);
}

export function enabledWebProviders(config: WebDelegationConfig): readonly WebProviderId[] {
  return Object.freeze(WEB_PROVIDER_IDS.filter(providerId => config.providers[providerId].enabled));
}

function connectProviderHint(providerId: WebProviderId): string {
  return `tela web connect --provider ${providerId}`;
}

export function resolveWebDelegationTarget(config: WebDelegationConfig, input: {
  readonly providerId?: WebProviderId;
  readonly mode?: WebExecutionMode;
} = {}): { readonly providerId: WebProviderId; readonly mode: WebExecutionMode } {
  let providerId = input.providerId;
  if (providerId === undefined) {
    const enabled = enabledWebProviders(config);
    if (enabled.length === 0) {
      throw new Error("No Web delegation providers are enabled. Connect a provider first with tela web connect --provider <chatgpt|gemini|ai-studio|claude>, or in Tela Work.");
    }
    if (enabled.length > 1) {
      throw new Error(`Multiple Web delegation providers are enabled (${enabled.join(", ")}). Choose one with --provider <${enabled.join("|")}>.`);
    }
    providerId = enabled[0]!;
  }
  const provider = config.providers[providerId];
  if (!provider.enabled) {
    throw new Error(`Web delegation provider ${providerId} is disabled. Connect it with ${connectProviderHint(providerId)} (or in Tela Work), or pass another enabled --provider.`);
  }
  const mode = input.mode ?? provider.mode;
  validateMode(providerId, mode);
  return { providerId, mode };
}

export function validateConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 5) {
    throw new Error("Web concurrency must be an integer from 1 to 5");
  }
  return value;
}

export function webConcurrency(config: WebDelegationConfig, provider: WebProviderId, slot?: number): number {
  const entry = config.providers[provider];
  return (slot === undefined ? undefined : entry.profileConcurrency?.[String(slot)]) ?? entry.concurrency ?? 2;
}

type RawWebDelegationConfig = {
  approvalAutomation?: WebApprovalAutomation;
  providers?: Partial<Record<WebProviderId, Partial<WebProviderConfig>>>;
  [key: string]: unknown;
};

export interface WebDelegationConfigWriteOptions {
  readonly lockTimeoutMs?: number;
  /** @internal Test seam to simulate OS replacement failures without touching the original file. */
  readonly replaceFile?: (temporaryPath: string, targetPath: string) => void;
}

const DEFAULT_CONFIG_LOCK_TIMEOUT_MS = 10_000;
const CONFIG_LOCK_POLL_INTERVAL_MS = 25;

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  if (typeof errcode === "number") return (errcode & 0xff) === 5;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /database is locked/i.test(message);
}

/** OS-backed writer lock scoped to web-delegation.json. The kernel releases the lock on process exit or crash,
 *  and a live slow holder is never stolen via mtime expiration or path-unlink races. */
async function withWebDelegationConfigLock<T>(
  path: string,
  timeoutMs: number,
  action: () => T,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error("web delegation config lock timeout must be a non-negative finite number");
  }
  assertRegularConfigTarget(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock.sqlite`;
  try { closeSync(openSync(lockPath, "wx", 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = lstatSync(lockPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("web delegation config lock path must be a regular non-symlink file");
  }
  const database = new DatabaseSync(lockPath);
  let locked = false;
  try {
    database.exec("PRAGMA busy_timeout=0");
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      try { database.exec("BEGIN IMMEDIATE"); locked = true; break; }
      catch (error) {
        if (!isSqliteBusyError(error)) throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          throw new Error("timed out waiting for Tela web delegation config lock", { cause: error });
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(CONFIG_LOCK_POLL_INTERVAL_MS, remaining)));
      }
    }
    const current = lstatSync(lockPath);
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.isSymbolicLink()) {
      throw new Error("web delegation config lock file was replaced");
    }
    return action();
  } finally {
    try { if (locked) database.exec("ROLLBACK"); }
    finally { database.close(); }
  }
}

function assertRegularConfigTarget(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("web delegation config path must be a regular non-symlink file");
  }
}

function writeAtomicWebDelegationConfig(
  path: string,
  content: string,
  replaceFile: (temporaryPath: string, targetPath: string) => void = renameSync,
): void {
  const temporary = path + ".tmp-" + randomUUID();
  let created = false;
  try {
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    created = true;
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (process.platform !== "win32") {
      chmodSync(temporary, 0o600);
    }
    replaceFile(temporary, path);
    created = false;
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}

async function updateWebDelegationConfig(
  path: string,
  mutate: (current: RawWebDelegationConfig) => RawWebDelegationConfig,
  options: WebDelegationConfigWriteOptions = {},
): Promise<WebDelegationConfig> {
  return withWebDelegationConfigLock(path, options.lockTimeoutMs ?? DEFAULT_CONFIG_LOCK_TIMEOUT_MS, () => {
    assertRegularConfigTarget(path);
    const raw = readRawWebDelegationConfig(path);
    const current = raw === undefined ? {} : raw;
    parseWebDelegationConfig(current);
    // Preserve validated raw values and omissions rather than serializing resolved defaults,
    // while stripping the removed defaultProvider key if present from an older install.
    const { defaultProvider: _removedDefaultProvider, ...preserved } = current as RawWebDelegationConfig;
    const updated = mutate(preserved);
    const next = parseWebDelegationConfig(updated);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeAtomicWebDelegationConfig(path, JSON.stringify(updated, null, 2) + "\n", options.replaceFile);
    return next;
  });
}

export async function setWebConcurrency(path: string, provider: WebProviderId, limit: number, slot?: number, options?: WebDelegationConfigWriteOptions): Promise<WebDelegationConfig> {
  validateConcurrency(limit);
  return updateWebDelegationConfig(path, config => {
    const providers = config.providers ?? {};
    const entry = providers[provider] ?? {};
    return { ...config, providers: { ...providers, [provider]: {
      ...entry, ...(slot === undefined ? { concurrency: limit } : {
        profileConcurrency: { ...entry.profileConcurrency, [String(slot)]: limit },
      }),
    } } };
  }, options);
}

export async function setWebProviderEnabled(path: string, provider: WebProviderId, enabled: boolean, options?: WebDelegationConfigWriteOptions): Promise<WebDelegationConfig> {
  return updateWebDelegationConfig(path, config => {
    const providers = config.providers ?? {};
    const entry = providers[provider] ?? {};
    return { ...config, providers: { ...providers, [provider]: { ...entry, enabled } } };
  }, options);
}

export async function setWebApprovalAutomation(path: string, approvalAutomation: WebApprovalAutomation, options?: WebDelegationConfigWriteOptions): Promise<WebDelegationConfig> {
  if (approvalAutomation !== "off" && approvalAutomation !== "full_access") {
    throw new Error("approvalAutomation must be off or full_access");
  }
  return updateWebDelegationConfig(path, config => ({ ...config, approvalAutomation }), options);
}
