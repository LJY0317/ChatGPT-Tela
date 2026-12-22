import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { WebExecutionMode } from "./index";
import { DEFAULT_CONVERSATION_IDLE_DAYS } from "./conversation-policy";
import { isArchivedWebProviderId, isWebProviderId, RETIRED_WEB_PROVIDER_IDS, WEB_PROVIDER_IDS, type WebProviderId } from "./provider";
import type { DelegationFallbackMode } from "./failure";

export interface WebProfileConfig {
  readonly enabled?: boolean;
  readonly alias?: string;
  readonly defaultModels?: Readonly<Partial<Record<WebExecutionMode, { readonly selectionId: string; readonly displayName: string }>>>;
}

export type WebProfileEffectiveState = "enabled" | "disabled_by_profile" | "disabled_by_provider";

export interface WebProfileAliasMatch {
  readonly providerId: WebProviderId;
  readonly profileSlot: number;
  readonly alias: string;
}

export interface WebProviderConfig {
  readonly enabled: boolean;
  readonly mode: WebExecutionMode;
  readonly concurrency?: number;
  readonly profileConcurrency?: Readonly<Record<string, number>>;
  readonly profiles?: Readonly<Record<string, WebProfileConfig>>;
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

const WEB_PROFILE_SLOT_KEYS: readonly string[] = Object.freeze(Array.from({ length: 99 }, (_, i) => String(i + 1)));
const WEB_PROFILE_ALIAS_MAX_LENGTH = 64;

// Each provider has its own default mode. Codex and Claude use the CLI agent route.
// Fresh installations keep every Web provider disabled until its login is verified.
export const DEFAULT_WEB_DELEGATION_CONFIG: WebDelegationConfig = Object.freeze({
  approvalAutomation: "full_access",
  conversationPolicy: Object.freeze({ idleDays: DEFAULT_CONVERSATION_IDLE_DAYS, cleanup: "auto" }),
  providers: Object.freeze({
    gemini: Object.freeze({ enabled: false, mode: "task" }),
    "ai-studio": Object.freeze({ enabled: false, mode: "playground" }),
  }),
  fallback: Object.freeze({ mode: "ask-first", providers: Object.freeze([]) }),
});

export function isWebExecutionMode(value: unknown): value is WebExecutionMode {
  return value === "chat" || value === "task" || value === "playground";
}

export function validateWebProfileSlot(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 99) {
    throw new Error("Profile slot must be an integer from 1 to 99");
  }
  return value;
}

export function validateWebProfileAlias(value: unknown): string {
  if (typeof value !== "string") throw new Error("Profile alias must be a non-empty string");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > WEB_PROFILE_ALIAS_MAX_LENGTH || /[\p{Cc}]/u.test(trimmed)) {
    throw new Error(`Profile alias must be 1 to ${WEB_PROFILE_ALIAS_MAX_LENGTH} printable characters`);
  }
  if (trimmed.startsWith("-")) throw new Error("Profile alias cannot start with '-'");
  if (/^\d+$/.test(trimmed)) throw new Error("Profile alias cannot be purely numeric; use --slot for slot numbers");
  return trimmed;
}

function validateMode(provider: WebProviderId, mode: WebExecutionMode): void {
  if ((provider === "ai-studio") !== (mode === "playground")) {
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
  // Entries of retired providers are ignored, not validated: an older file must
  // keep loading, and updates leave them in place.
  const providers = raw.providers === undefined ? {} : record(raw.providers, "providers", [...WEB_PROVIDER_IDS, ...RETIRED_WEB_PROVIDER_IDS]);
  function parseProvider(id: WebProviderId): WebProviderConfig {
    const defaults = DEFAULT_WEB_DELEGATION_CONFIG.providers[id];
    const provider = providers[id] === undefined ? {} : record(providers[id], id, ["enabled", "mode", "concurrency", "profileConcurrency", "profiles", "contextBudgetBytes"]);
    const enabled = provider.enabled === undefined ? defaults.enabled : provider.enabled;
    const mode = provider.mode === undefined ? defaults.mode : provider.mode;
    if (typeof enabled !== "boolean") throw new Error(`${id}.enabled must be a boolean`);
    if (!isWebExecutionMode(mode)) throw new Error(`${id}.mode must be chat, task or playground`);
    validateMode(id, mode);
    const concurrency = provider.concurrency === undefined ? undefined : validateConcurrency(provider.concurrency);
    const contextBudgetBytes = provider.contextBudgetBytes;
    if (contextBudgetBytes !== undefined && (typeof contextBudgetBytes !== "number" || !Number.isSafeInteger(contextBudgetBytes) || contextBudgetBytes < 1)) {
      throw new Error(`${id}.contextBudgetBytes must be a positive safe integer`);
    }
    const profileConcurrency = provider.profileConcurrency === undefined ? undefined : Object.fromEntries(
      Object.entries(record(provider.profileConcurrency, "profileConcurrency", WEB_PROFILE_SLOT_KEYS))
        .map(([slot, limit]) => [slot, validateConcurrency(limit)]));
    let profiles: Readonly<Record<string, WebProfileConfig>> | undefined;
    if (provider.profiles !== undefined) {
      const rawProfiles = record(provider.profiles, `${id}.profiles`, WEB_PROFILE_SLOT_KEYS);
      const seenAliases = new Set<string>();
      const parsedProfiles: Record<string, WebProfileConfig> = {};
      for (const [slot, rawProfile] of Object.entries(rawProfiles)) {
        const entry = record(rawProfile, `${id}.profiles.${slot}`, ["enabled", "alias", "defaultModels"]);
        if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
          throw new Error(`${id}.profiles.${slot}.enabled must be a boolean`);
        }
        const alias = entry.alias === undefined ? undefined : validateWebProfileAlias(entry.alias);
        if (alias !== undefined) {
          const key = alias.toLowerCase();
          if (seenAliases.has(key)) throw new Error(`Duplicate profile alias "${alias}" for ${id}`);
          seenAliases.add(key);
        }
        let defaultModels: WebProfileConfig["defaultModels"];
        if (entry.defaultModels !== undefined) {
          defaultModels = Object.freeze(Object.fromEntries(Object.entries(
            record(entry.defaultModels, "defaultModels", ["chat", "task", "playground"]),
          ).map(([mode, value]) => {
            if (!isWebExecutionMode(mode)) throw new Error("Invalid default model mode");
            validateMode(id, mode);
            const model = record(value, "default model", ["selectionId", "displayName"]);
            if (typeof model.selectionId !== "string" || !model.selectionId.trim()
              || typeof model.displayName !== "string" || !model.displayName.trim()) {
              throw new Error("Default model requires a selection ID and display name");
            }
            return [mode, Object.freeze({ selectionId: model.selectionId, displayName: model.displayName })];
          })));
        }
        parsedProfiles[slot] = Object.freeze({ ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
          ...(alias !== undefined ? { alias } : {}), ...(defaultModels ? { defaultModels } : {}) });
      }
      profiles = Object.freeze(parsedProfiles);
    }
    return Object.freeze({ enabled, mode, ...(concurrency === undefined ? {} : { concurrency }),
      ...(contextBudgetBytes === undefined ? {} : { contextBudgetBytes }),
      ...(profileConcurrency === undefined ? {} : { profileConcurrency: Object.freeze(profileConcurrency) }),
      ...(profiles === undefined ? {} : { profiles }) });
  }
  const fallback = raw.fallback === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.fallback
    : record(raw.fallback, "fallback", ["mode", "providers"]);
  const fallbackMode = fallback.mode === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.fallback.mode : fallback.mode;
  const fallbackProviders = fallback.providers === undefined ? DEFAULT_WEB_DELEGATION_CONFIG.fallback.providers : fallback.providers;
  if (fallbackMode !== "ask-first" && fallbackMode !== "auto") throw new Error("fallback.mode must be ask-first or auto");
  if (!Array.isArray(fallbackProviders) || fallbackProviders.some(provider => !isArchivedWebProviderId(provider))) {
    throw new Error("fallback.providers must contain only gemini or ai-studio provider ids");
  }
  if (new Set(fallbackProviders).size !== fallbackProviders.length) throw new Error("fallback.providers must not contain duplicates");
  return Object.freeze({ approvalAutomation, conversationPolicy: Object.freeze({ idleDays, cleanup }), providers: Object.freeze({
    gemini: parseProvider("gemini"), "ai-studio": parseProvider("ai-studio"),
  }), fallback: Object.freeze({ mode: fallbackMode, providers: Object.freeze(fallbackProviders.filter(isWebProviderId)) }) });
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

export function webProfileConfig(config: WebDelegationConfig, provider: WebProviderId, slot: number): WebProfileConfig | undefined {
  return config.providers[provider].profiles?.[String(slot)];
}

export function webProfileAlias(config: WebDelegationConfig, provider: WebProviderId, slot: number): string | undefined {
  return webProfileConfig(config, provider, slot)?.alias;
}

export function webProfileEffectiveState(config: WebDelegationConfig, provider: WebProviderId, slot: number): WebProfileEffectiveState {
  if (!config.providers[provider].enabled) return "disabled_by_provider";
  if (config.providers[provider].profiles?.[String(slot)]?.enabled === false) return "disabled_by_profile";
  return "enabled";
}

export function isWebProfileEnabled(config: WebDelegationConfig, provider: WebProviderId, slot: number): boolean {
  return webProfileEffectiveState(config, provider, slot) === "enabled";
}

export function configuredWebProfileSlots(config: WebDelegationConfig, provider: WebProviderId): readonly number[] {
  const entry = config.providers[provider];
  const slots = new Set<number>();
  for (const key of Object.keys(entry.profiles ?? {})) slots.add(Number(key));
  for (const key of Object.keys(entry.profileConcurrency ?? {})) slots.add(Number(key));
  return Object.freeze([...slots].sort((a, b) => a - b));
}

export function resolveWebProfileAlias(
  config: WebDelegationConfig,
  alias: string,
  providerId?: WebProviderId,
): WebProfileAliasMatch {
  const normalized = validateWebProfileAlias(alias);
  const target = normalized.toLowerCase();
  const scope = providerId ? [providerId] : WEB_PROVIDER_IDS;
  const matches: WebProfileAliasMatch[] = [];
  for (const id of scope) {
    for (const [slot, entry] of Object.entries(config.providers[id].profiles ?? {})) {
      if (entry.alias && entry.alias.toLowerCase() === target) {
        matches.push({ providerId: id, profileSlot: Number(slot), alias: entry.alias });
      }
    }
  }
  if (matches.length === 0) {
    throw new Error(providerId
      ? `Unknown profile alias "${normalized}" for ${providerId}. Run tela web profiles --provider ${providerId} to list profiles.`
      : `Unknown profile alias "${normalized}". Run tela web profiles to list profiles.`);
  }
  if (matches.length > 1) {
    const list = matches.map(match => `${match.providerId} slot ${match.profileSlot}`).join(", ");
    throw new Error(`Profile alias "${normalized}" matches multiple providers (${list}). Pass --provider to disambiguate.`);
  }
  return matches[0]!;
}

function connectProviderHint(providerId: WebProviderId): string {
  return `tela web connect --provider ${providerId}`;
}

function profileLabel(config: WebDelegationConfig, providerId: WebProviderId, slot: number): string {
  const alias = webProfileAlias(config, providerId, slot);
  return alias ? `slot ${slot} ("${alias}")` : `slot ${slot}`;
}

export function resolveWebDelegationTarget(config: WebDelegationConfig, input: {
  readonly providerId?: WebProviderId;
  readonly mode?: WebExecutionMode;
  readonly profileSlot?: number;
} = {}): { readonly providerId: WebProviderId; readonly mode: WebExecutionMode } {
  let providerId = input.providerId;
  if (providerId === undefined) {
    const enabled = enabledWebProviders(config);
    if (enabled.length === 0) {
      throw new Error("No Web delegation providers are enabled. Connect a provider first with tela web connect --provider <gemini|ai-studio>, or in Tela Work.");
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
  if (input.profileSlot !== undefined) {
    const slot = validateWebProfileSlot(input.profileSlot);
    if (!isWebProfileEnabled(config, providerId, slot)) {
      throw new Error(`Web delegation profile ${providerId} ${profileLabel(config, providerId, slot)} is disabled. Re-enable it with tela web enable --provider ${providerId} --slot ${slot} (or in Tela Work), or choose another enabled profile.`);
    }
  }
  const mode = input.mode ?? provider.mode;
  validateMode(providerId, mode);
  return { providerId, mode };
}

export function resolveWebDelegationProfileSlot(
  config: WebDelegationConfig,
  providerId: WebProviderId,
  input: {
    readonly explicitSlot?: number;
    readonly presentSlots?: readonly number[];
  } = {},
): number {
  if (input.explicitSlot !== undefined) {
    const slot = validateWebProfileSlot(input.explicitSlot);
    resolveWebDelegationTarget(config, { providerId, profileSlot: slot });
    return slot;
  }
  resolveWebDelegationTarget(config, { providerId });
  const present = [...new Set((input.presentSlots ?? []).map(validateWebProfileSlot))].sort((a, b) => a - b);
  const candidates = present.length > 0
    ? present
    : [...new Set([1, ...configuredWebProfileSlots(config, providerId)])].sort((a, b) => a - b);
  const eligible = candidates.filter(slot => isWebProfileEnabled(config, providerId, slot));
  if (eligible.length === 0) {
    const list = candidates.map(slot => profileLabel(config, providerId, slot)).join(", ");
    throw new Error(`All available ${providerId} profiles are disabled (${list}). Re-enable one with tela web enable --provider ${providerId} --slot <N> (or in Tela Work).`);
  }
  if (eligible.length === 1) return eligible[0]!;
  if (eligible.includes(1)) return 1;
  const list = eligible.map(slot => profileLabel(config, providerId, slot)).join(", ");
  throw new Error(`Multiple ${providerId} profiles are enabled (${list}) while slot 1 is unavailable. Choose one with --slot <N> or --profile <alias>.`);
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

/** Synchronous OS-backed SQLite writer lock scoped to a JSON file path. */
export function withJsonFileLockSync<T>(
  path: string,
  action: () => T,
  timeoutMs = 5_000,
): T {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error("JSON file lock timeout must be a non-negative finite number");
  }
  assertRegularConfigTarget(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock.sqlite`;
  try { closeSync(openSync(lockPath, "wx", 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = lstatSync(lockPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("JSON file lock path must be a regular non-symlink file");
  }
  const database = new DatabaseSync(lockPath);
  let locked = false;
  try {
    database.exec(`PRAGMA busy_timeout=${Math.ceil(timeoutMs)}`);
    database.exec("BEGIN IMMEDIATE");
    locked = true;
    const current = lstatSync(lockPath);
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.isSymbolicLink()) {
      throw new Error("JSON file lock file was replaced");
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
    chmodSync(temporary, 0o600);
    replaceFile(temporary, path);
    created = false;
  } finally {
    if (created) rmSync(temporary, { force: true });
  }
}

export function writeAtomicJsonFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeAtomicWebDelegationConfig(path, content);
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

export async function setWebProfileEnabled(
  path: string,
  provider: WebProviderId,
  slot: number,
  enabled: boolean,
  options?: WebDelegationConfigWriteOptions,
): Promise<WebDelegationConfig> {
  const validatedSlot = validateWebProfileSlot(slot);
  const slotKey = String(validatedSlot);
  return updateWebDelegationConfig(path, config => {
    const providers = config.providers ?? {};
    const entry = providers[provider] ?? {};
    const profiles = entry.profiles ?? {};
    const slotEntry = profiles[slotKey] ?? {};
    return {
      ...config,
      providers: {
        ...providers,
        [provider]: {
          ...entry,
          profiles: {
            ...profiles,
            [slotKey]: { ...slotEntry, enabled },
          },
        },
      },
    };
  }, options);
}

export async function setWebProfileAlias(
  path: string,
  provider: WebProviderId,
  slot: number,
  alias: string | undefined,
  options?: WebDelegationConfigWriteOptions,
): Promise<WebDelegationConfig> {
  const validatedSlot = validateWebProfileSlot(slot);
  const slotKey = String(validatedSlot);
  const normalizedAlias = alias === undefined ? undefined : validateWebProfileAlias(alias);
  return updateWebDelegationConfig(path, config => {
    const providers = config.providers ?? {};
    const entry = providers[provider] ?? {};
    const profiles = { ...(entry.profiles ?? {}) };
    if (normalizedAlias === undefined) {
      const { alias: _removed, ...restSlot } = profiles[slotKey] ?? {};
      if (Object.keys(restSlot).length === 0) delete profiles[slotKey];
      else profiles[slotKey] = restSlot;
    } else {
      profiles[slotKey] = { ...(profiles[slotKey] ?? {}), alias: normalizedAlias };
    }
    const { profiles: _existingProfiles, ...restEntry } = entry;
    const nextEntry = Object.keys(profiles).length === 0 ? restEntry : { ...restEntry, profiles };
    return { ...config, providers: { ...providers, [provider]: nextEntry } };
  }, options);
}

export async function setWebProfileDefaultModel(path: string, provider: WebProviderId, slot: number,
  mode: WebExecutionMode, model: NonNullable<WebProfileConfig["defaultModels"]>[WebExecutionMode]): Promise<WebDelegationConfig> {
  const slotKey = String(validateWebProfileSlot(slot));
  return updateWebDelegationConfig(path, config => {
    const providers = config.providers ?? {};
    const entry = providers[provider] ?? {};
    const profile = entry.profiles?.[slotKey] ?? {};
    const defaultModels = { ...profile.defaultModels };
    if (model) defaultModels[mode] = model;
    else delete defaultModels[mode];
    return { ...config, providers: { ...providers, [provider]: {
      ...entry, profiles: { ...entry.profiles, [slotKey]: { ...profile, defaultModels } },
    } } };
  });
}

export async function activateWebProfileOnVerifiedSignIn(
  path: string,
  provider: WebProviderId,
  slot: number,
  options?: WebDelegationConfigWriteOptions,
): Promise<WebDelegationConfig> {
  const validatedSlot = validateWebProfileSlot(slot);
  const slotKey = String(validatedSlot);
  return updateWebDelegationConfig(path, config => {
    const providers = config.providers ?? {};
    const entry = providers[provider] ?? {};
    const existingSlot = entry.profiles?.[slotKey];
    const nextProfiles = existingSlot?.enabled === false
      ? { ...entry.profiles, [slotKey]: { ...existingSlot, enabled: true } }
      : entry.profiles;
    return { ...config, providers: { ...providers, [provider]: { ...entry, enabled: true, ...(nextProfiles ? { profiles: nextProfiles } : {}) } } };
  }, options);
}

export async function setWebApprovalAutomation(path: string, approvalAutomation: WebApprovalAutomation, options?: WebDelegationConfigWriteOptions): Promise<WebDelegationConfig> {
  if (approvalAutomation !== "off" && approvalAutomation !== "full_access") {
    throw new Error("approvalAutomation must be off or full_access");
  }
  return updateWebDelegationConfig(path, config => ({ ...config, approvalAutomation }), options);
}
