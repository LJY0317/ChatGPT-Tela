import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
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
  readonly defaultProvider: WebProviderId;
  readonly providers: Readonly<Record<WebProviderId, WebProviderConfig>>;
  readonly fallback: { readonly mode: DelegationFallbackMode; readonly providers: readonly WebProviderId[] };
}

// Each provider has its own default mode. Existing Codex delegation is separate.
export const DEFAULT_WEB_DELEGATION_CONFIG: WebDelegationConfig = Object.freeze({
  defaultProvider: "chatgpt",
  approvalAutomation: "off",
  conversationPolicy: Object.freeze({ idleDays: DEFAULT_CONVERSATION_IDLE_DAYS, cleanup: "auto" }),
  providers: Object.freeze({
    gemini: Object.freeze({ enabled: true, mode: "task" }),
    chatgpt: Object.freeze({ enabled: true, mode: "chat", conversationKind: "saved" }),
    "ai-studio": Object.freeze({ enabled: true, mode: "playground" }),
    claude: Object.freeze({ enabled: true, mode: "chat" }),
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
  const raw = record(value, "web delegation config", ["defaultProvider", "providers", "fallback", "approvalAutomation", "conversationPolicy"]);
  const policy = raw.conversationPolicy === undefined ? {} : record(raw.conversationPolicy, "conversationPolicy", ["idleDays", "cleanup"]);
  // Older setWebConcurrency writes the fully resolved config, including the
  // former default 30. Without provenance that value means the old default;
  // every other explicit value is retained. Do not rewrite the user's file.
  const idleDays = policy.idleDays === undefined || policy.idleDays === 30 ? DEFAULT_CONVERSATION_IDLE_DAYS : policy.idleDays;
  if (typeof idleDays !== "number" || !Number.isSafeInteger(idleDays) || idleDays < 1 || idleDays > 365) throw new Error("conversationPolicy.idleDays must be 1 to 365");
  const cleanup = policy.cleanup === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.conversationPolicy.cleanup : policy.cleanup;
  if (cleanup !== "auto" && cleanup !== "manual") throw new Error("conversationPolicy.cleanup must be auto or manual");
  const approvalAutomation = raw.approvalAutomation === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.approvalAutomation : raw.approvalAutomation;
  if (approvalAutomation !== "off" && approvalAutomation !== "full_access") throw new Error("approvalAutomation must be off or full_access");
  const defaultProvider = raw.defaultProvider === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.defaultProvider : raw.defaultProvider;
  if (!isWebProviderId(defaultProvider)) throw new Error("defaultProvider must be chatgpt, gemini, ai-studio or claude");
  const providers = raw.providers === undefined ? {} : record(raw.providers, "providers", ["chatgpt", "gemini", "ai-studio", "claude"]);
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
  return Object.freeze({ defaultProvider, approvalAutomation, conversationPolicy: Object.freeze({ idleDays, cleanup }), providers: Object.freeze({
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

export function resolveWebDelegationTarget(config: WebDelegationConfig, input: {
  readonly providerId?: WebProviderId;
  readonly mode?: WebExecutionMode;
} = {}): { readonly providerId: WebProviderId; readonly mode: WebExecutionMode } {
  const providerId = input.providerId ?? config.defaultProvider;
  const provider = config.providers[providerId];
  if (!provider.enabled) throw new Error(`Web delegation provider ${providerId} is disabled. Enable it or explicitly choose another provider.`);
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

export function setWebConcurrency(path: string, provider: WebProviderId, limit: number, slot?: number): WebDelegationConfig {
  validateConcurrency(limit);
  const raw = readRawWebDelegationConfig(path);
  const current = raw === undefined ? {} : raw;
  parseWebDelegationConfig(current);
  // Preserve the validated raw values and omissions rather than serializing resolved defaults.
  const config = current as { providers?: Partial<Record<WebProviderId, Partial<WebProviderConfig>>> };
  const providers = config.providers ?? {};
  const entry = providers[provider] ?? {};
  const updated = { ...config, providers: { ...providers, [provider]: {
    ...entry, ...(slot === undefined ? { concurrency: limit } : {
      profileConcurrency: { ...entry.profileConcurrency, [String(slot)]: limit },
    }),
  } } };
  const next = parseWebDelegationConfig(updated);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + ".tmp-" + randomUUID();
  try { writeFileSync(temporary, JSON.stringify(updated, null, 2) + "\n", { mode: 0o600, flag: "wx" }); renameSync(temporary, path); }
  finally { rmSync(temporary, { force: true }); }
  return next;
}
