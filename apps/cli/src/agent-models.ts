import type { AgentCommandRunner, AgentProviderId } from "./agent-command";
import type { CodexAppServerClient } from "./codex-app-server";
import { CliRefusalError } from "@tela/core";
import { writeAtomicJsonFile } from "@tela/web-delegation-core";
import { readFileSync } from "node:fs";

/** A bare name such as "sol" or "opus" means the newest model of that family. */
export function isModelFamily(model: string): boolean {
  return /^[a-z]+$/i.test(model);
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number), right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export function newestCodexModel(ids: readonly string[], family: string): string | undefined {
  const wanted = family.toLowerCase();
  return ids.flatMap(id => {
    const match = /(?:^|-)(\d+(?:\.\d+)*)-([a-z]+)$/i.exec(id);
    return match && match[2]!.toLowerCase() === wanted ? [{ id, version: match[1]! }] : [];
  }).sort((a, b) => compareVersions(b.version, a.version))[0]?.id;
}

type CodexModel = { readonly model?: string; readonly displayName?: string; readonly hidden?: boolean; readonly isDefault?: boolean;
  readonly defaultReasoningEffort?: string; readonly supportedReasoningEfforts?: readonly { readonly reasoningEffort?: string }[] };

/** The live list Codex offers this account. */
export async function listCodexModels(client: CodexAppServerClient, timeoutMs: number) {
  const models: { id: string; name?: string; default?: true; defaultEffort?: string; efforts?: string[] }[] = [];
  let cursor: string | null | undefined;
  do {
    const page = await client.request<{ data?: readonly CodexModel[]; nextCursor?: string | null }>(
      "model/list", cursor ? { cursor } : {}, timeoutMs);
    for (const entry of page?.data ?? []) if (entry.model && !entry.hidden) {
      const efforts = (entry.supportedReasoningEfforts ?? []).flatMap(item => item.reasoningEffort ? [item.reasoningEffort] : []);
      models.push({ id: entry.model, ...(entry.displayName ? { name: entry.displayName } : {}), ...(entry.isDefault ? { default: true } : {}),
        ...(entry.defaultReasoningEffort ? { defaultEffort: entry.defaultReasoningEffort } : {}), ...(efforts.length ? { efforts } : {}) });
    }
    cursor = page?.nextCursor;
  } while (cursor);
  return models;
}

/** Codex takes exact IDs only, so a family is resolved from the live list it offers this account. */
export async function resolveCodexModel(client: CodexAppServerClient, model: string, timeoutMs: number): Promise<string> {
  if (!isModelFamily(model)) return model;
  const ids = (await listCodexModels(client, timeoutMs)).map(entry => entry.id);
  const newest = newestCodexModel(ids, model);
  if (!newest) {
    throw new CliRefusalError(`Codex offers no "${model}" model. Nothing was sent. Available: ${ids.join(", ") || "none"}`);
  }
  return newest;
}

type CodexWindow = { readonly usedPercent?: number; readonly windowDurationMins?: number | null; readonly resetsAt?: number | null };
type CodexLimits = { readonly limitId?: string | null; readonly limitName?: string | null; readonly primary?: CodexWindow | null;
  readonly secondary?: CodexWindow | null; readonly rateLimitReachedType?: string | null };

export interface CodexUsageLimit {
  readonly limit: string;
  /** Null when Codex reports no reached limit, so an early stop was not caused by one. */
  readonly reached: string | null;
  readonly windows: readonly { readonly hours?: number; readonly usedPercent: number; readonly resetsAt?: string }[];
}

/** The limits Codex itself reports for this account. Account and plan details are left out. */
export async function readCodexUsage(client: CodexAppServerClient, timeoutMs: number): Promise<readonly CodexUsageLimit[]> {
  const value = await client.request<{ rateLimits?: CodexLimits; rateLimitsByLimitId?: Record<string, CodexLimits> | null }>(
    "account/rateLimits/read", {}, timeoutMs);
  const limits = Object.entries(value?.rateLimitsByLimitId ?? {});
  return (limits.length ? limits : value?.rateLimits ? [[value.rateLimits.limitId ?? "codex", value.rateLimits] as const] : [])
    .map(([id, item]) => ({ limit: item.limitName ?? id, reached: item.rateLimitReachedType ?? null,
      windows: [item.primary, item.secondary].flatMap(window => typeof window?.usedPercent !== "number" ? [] : [{
        ...(window.windowDurationMins ? { hours: window.windowDurationMins / 60 } : {}), usedPercent: window.usedPercent,
        ...(window.resetsAt ? { resetsAt: new Date(window.resetsAt * 1000).toISOString() } : {}) }]) }));
}

/** Claude Code reports usage per model; helper models may appear beside the main one. */
export function claudeUsedModels(modelUsage: unknown): string[] {
  if (typeof modelUsage !== "object" || modelUsage === null) return [];
  const output = (value: unknown) => Number((value as { outputTokens?: unknown } | null)?.outputTokens) || 0;
  return Object.entries(modelUsage).sort((a, b) => output(b[1]) - output(a[1])).map(([id]) => id);
}

const CLI_PACKAGES = {
  codex: { name: "Codex CLI", package: "@openai/codex", executable: "codex", update: "codex update" },
  claude: { name: "Claude Code", package: "@anthropic-ai/claude-code", executable: "claude", update: "claude update" },
} as const;
export const CLI_VERSION_CHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const CLI_VERSION_CHECK_TIMEOUT_MS = 3_000;

export interface CliVersions { readonly installed: string; readonly latest: string }
export type CliVersionReader = (provider: "codex" | "claude", runner: AgentCommandRunner, cwd: string) => Promise<CliVersions | undefined>;

export interface CliUpdateNotice extends CliVersions {
  readonly command: string;
  readonly message: string;
}

/** Reads the installed version and the public npm "latest" tag. Sends no account or project data. */
export const readCliVersions: CliVersionReader = async (provider, runner, cwd) => {
  const cli = CLI_PACKAGES[provider];
  const [version, response] = await Promise.all([
    runner({ provider, executable: cli.executable, args: ["--version"], cwd, timeoutMs: CLI_VERSION_CHECK_TIMEOUT_MS }),
    fetch(`https://registry.npmjs.org/-/package/${cli.package}/dist-tags`, { signal: AbortSignal.timeout(CLI_VERSION_CHECK_TIMEOUT_MS) }),
  ]);
  const installed = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0];
  const latest = response.ok ? (await response.json() as { latest?: unknown }).latest : undefined;
  return installed && typeof latest === "string" && /^\d+\.\d+\.\d+$/.test(latest) ? { installed, latest } : undefined;
};

function readChecks(path: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, string> : {};
  } catch { return {}; }
}

/** At most once a week per CLI unless forced; any failure stays silent and never affects the ask. */
export async function checkCliUpdate(input: {
  readonly provider: AgentProviderId;
  readonly statePath: string;
  readonly now: number;
  readonly runner: AgentCommandRunner;
  readonly cwd: string;
  readonly read: CliVersionReader;
  readonly force?: boolean;
}): Promise<CliUpdateNotice | undefined> {
  const { provider, statePath, now } = input;
  if (provider === "antigravity") return undefined;
  try {
    const checkedAt = Date.parse(readChecks(statePath)[provider] ?? "");
    if (!input.force && now - checkedAt < CLI_VERSION_CHECK_INTERVAL_MS) return undefined;
    const versions = await input.read(provider, input.runner, input.cwd);
    if (!versions) return undefined;
    writeAtomicJsonFile(statePath, `${JSON.stringify({ ...readChecks(statePath), [provider]: new Date(now).toISOString() }, null, 2)}\n`);
    if (compareVersions(versions.installed, versions.latest) >= 0) return undefined;
    const cli = CLI_PACKAGES[provider];
    return { ...versions, command: cli.update,
      message: `${cli.name} ${versions.installed} is older than ${versions.latest}, so newer models may be missing. Tell the user they can run "${cli.update}". Do not update without their approval.` };
  } catch { return undefined; }
}

/** The vendor refused the model because this CLI is too old. */
export function needsNewerCli(error: string | undefined): boolean {
  return error !== undefined && /(?:requires?|need|update|upgrade)[^.\n]{0,60}(?:newer|latest) version/i.test(error);
}
