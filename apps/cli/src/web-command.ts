import { existsSync, fstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CliRefusalError, normalizeUtf8Text, PRODUCT_BRAND, ProfileBrowserInUseError, readTelaEnv, readUtf8TextFile } from "@tela/core";
import { mcpDisplayNames, readProductPreferences } from "@tela/product-config";
import {
  acquireProductActivity, ApplicationUpdateAdmissionError, ensureOwnershipManifest,
  productActivityPath, releaseProductActivity, resolveProductPaths,
} from "@tela/product-lifecycle";
import {
  attachBrokerRequestFingerprint, brokerRequestFingerprint, invokeProfileBroker, isReadOnlyAskObservation, normalizeWebOwner, presentWebProfileSlots, runningWebSessions,
  startSourceProfileBroker, waitForWebCapacityIdle, webCapacity, type ProfileScope, type BrokerRequest,
} from "./web-broker";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProductPaths } from "@tela/product-lifecycle";
import { prepareProfileOwnership } from "./profile-ownership";
import { remoteConnectorBlocker } from "./remote-reachability";
import {
  WebAskRefusal, validateCallerReason, isWebCallerReason, recordWebAskFailure, webAskNextAction, formatWebAskFailureMessage, isDelegationFailureCode, isDelegationSubmissionState,
  type RecordWebAskFailureRequest, type WebCallerReason, type WebAskErrorCode, type WebAskResolvedNextAction,
  FileTranscriptArchive, WEB_PROVIDER_IDS, configuredWebProfileSlots, enabledWebProviders,
  setWebApprovalAutomation, setWebConcurrency, setWebProfileAlias, setWebProfileDefaultModel, setWebProfileEnabled, setWebProviderEnabled,
  webConcurrency, webProfileAlias, webProfileConfig, webProfileEffectiveState, isWebExecutionMode, isWebProviderId,
  conversationPolicy, unresolvedDelegationTurn, hasRecoverableConversation, activeRemoteCleanup,
  isRemoteCleanupSupportedProvider, REMOTE_CLEANUP_LIMIT,
  resolveWebDelegationProfileSlot, resolveWebDelegationTarget, resolveWebProfileAlias, type ArchivedDelegationTranscript, type WebDelegationConfig, type WebExecutionMode, type WebProviderId,
} from "@tela/web-delegation-core";
import { profileSlotFromArguments } from "./profile-selection";
import {
  findSavedWebTask, isWebExistingDraftResult, listWebTasks, loadWebDelegationConfig, runWebAsk, runWebModels, runWebTaskControl, runWebCleanup, planWebCleanup,
  type WebAskResult, type WebCommandArchive, type WebExistingDraftResult, type WebRuntimeFactory, type WebTaskControlRequest,
} from "./web-runtime";
import type { GeminiTask } from "@tela/provider-gemini-web";
import { withWebInspectionHint } from "./web-inspect";

export const WEB_USAGE = [
  "web connect --provider chatgpt|gemini|ai-studio|claude [--slot N] [--profile ALIAS]",
  "web inspect --provider chatgpt|gemini|ai-studio|claude --slot N [--profile ALIAS] [--session ID|--close]",
  "web models --provider gemini|chatgpt|ai-studio|claude [--slot N|--profile ALIAS] [--mode chat|task|playground] [--set-default ID|--clear-default]",
  "web ask [--provider gemini|chatgpt|ai-studio|claude] [--mode chat|task|playground] [--slot N|--profile ALIAS] [--owner ID] [--session ID] [--follow-up|--rotate] [--replaces ID] [--reason new_topic|continuation_failed [--reason-note TEXT]] [--temporary] [--model ID] [--effort LEVEL] [--connector NAME|--no-connector] [--no-auto-approval] [--replace-draft] [--prompt TEXT|--prompt-file PATH]",
  "web transcripts [--provider gemini|chatgpt|ai-studio|claude] [--session ID] [--limit N] [--full]",
  "web tasks [--slot N] [--profile ALIAS]",
  "web steer --session ID [--slot N] [--provider gemini|chatgpt|ai-studio|claude] [--profile ALIAS] [--prompt TEXT|--prompt-file PATH]",
  "web cancel --session ID [--slot N] [--profile ALIAS]",
  "web sessions [--provider gemini|chatgpt|ai-studio|claude] [--slot N|--profile ALIAS] [--brief] [--limit N]",
  "web close --session ID",
  "web capacity [--provider P] [--owner ID] [--wait-idle]",
  "web concurrency --provider P [--slot N|--profile ALIAS] [--set N]",
  "web cleanup --provider gemini|chatgpt|ai-studio|claude [--slot N|--profile ALIAS] [--dry-run]",
  "web config",
  "web profiles [--provider gemini|chatgpt|ai-studio|claude] [--slot N|--profile ALIAS] [--set-alias NAME|--clear-alias]",
  "web disable --provider gemini|chatgpt|ai-studio|claude [--slot N|--profile ALIAS]",
  "web enable --provider gemini|chatgpt|ai-studio|claude [--slot N|--profile ALIAS]",
  "web approval [--set off|full_access]",
] as const;

export interface WebConnectRequest {
  readonly providerId: WebProviderId;
  readonly profileSlot: number;
}

export interface WebModelsRequest {
  readonly providerId: WebProviderId;
  readonly mode: WebExecutionMode;
  readonly profileSlot: number;
}

export interface WebInspectRequest {
  readonly providerId: WebProviderId;
  readonly profileSlot: number;
  readonly sessionId?: string;
  readonly close?: boolean;
}

export interface WebCleanupRequest {
  readonly providerId: WebProviderId;
  readonly profileSlot: number;
}

export interface WebAskRequest extends WebModelsRequest {
  readonly prompt: string;
  readonly owner?: string;
  readonly sessionId?: string;
  readonly followUp?: boolean;
  readonly rotate?: boolean;
  readonly replacesSessionId?: string;
  readonly callerReason?: WebCallerReason;
  readonly callerReasonNote?: string;
  readonly temporary?: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly connector?: string;
  readonly noConnector?: boolean;
  readonly noAutoApproval?: boolean;
  readonly replaceDraft?: boolean;
}

/** Runtime adapters own session identity, provider-specific selection and execution. */
export interface WebCommandHandlers {
  readonly connect: (request: WebConnectRequest) => unknown | Promise<unknown>;
  readonly inspect: (request: WebInspectRequest) => unknown | Promise<unknown>;
  readonly models: (request: WebModelsRequest) => unknown | Promise<unknown>;
  readonly ask: (request: WebAskRequest) => unknown | Promise<unknown>;
}

export interface WebCommandOptions {
  readonly paths?: ProductPaths | Pick<ProductPaths, "configRoot">;
  readonly config?: WebDelegationConfig;
  readonly handlers?: Partial<WebCommandHandlers>;
  readonly archive?: WebCommandArchive;
  readonly createRuntime?: WebRuntimeFactory;
  readonly broker?: (scope: ProfileScope, request: BrokerRequest) => Promise<unknown>;
  /** Why this device's Remote connector is unreachable now; defaults to the Tailscale check. */
  readonly remoteConnectorBlocker?: () => Promise<string | undefined>;
  readonly readPrompt?: () => Promise<string>;
  readonly stdinIsFile?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly repoRoot?: string;
  readonly onAskRequest?: (request: WebAskRequest) => void;
  readonly listGeminiTasks?: (slot: number) => readonly GeminiTask[];
  readonly listPresentProfiles?: (providerId: WebProviderId) => readonly number[];
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

const HELP_DETAILS = "Fresh installs start with all Web providers disabled. Connect a provider with tela web connect --provider chatgpt|gemini|ai-studio|claude [--slot N] (slot 1 by default); verified sign-in enables only that provider and profile. Use tela web disable --provider P [--slot N|--profile ALIAS] to turn a provider or individual profile off without deleting saved sign-in, cookies, transcripts or concurrency limits, and tela web enable to re-enable an existing profile or provider. Provider login alone supports chat delegation; connect MCP optionally for file or command tools (connect Tela Remote MCP in Gemini web; Tela Local MCP is for standalone local hosts, not Gemini web)."
  + "\nWhen --provider is omitted on a new web ask, Tela uses the sole enabled provider, or refuses if zero or multiple providers are enabled. When --slot and --profile are omitted on a new web ask, Tela selects the sole eligible profile automatically, preserves default slot 1 when multiple profiles are enabled and slot 1 is eligible, and refuses if multiple profiles are enabled without slot 1. Default modes: ChatGPT chat, Gemini task, AI Studio playground, Claude chat; default per-profile concurrency 2 (1–5). Inspect or manage profiles and settings with web profiles, web config, web approval, web disable, web enable, web concurrency, or web-delegation.json in Tela's config directory."
  + "\nPass prompts with --prompt TEXT (standard) or --prompt-file PATH (long or multi-line UTF-8 prompts). Standard input (< prompt.txt or piped text) remains supported; on Windows PowerShell 5.1, piped stdin replaces non-ASCII characters with \"?\" and --prompt splits text containing double quotes, so prefer --prompt-file there."
  + "\nTurning a provider or profile off refuses only new asks and automated submissions targeting it (never falling back to another account). Existing accepted work (read-only observation/reconciliation of an accepted turn or Task), web cancel, web inspect, and local archived reads remain available."
  + "\nAssign optional profile aliases with web profiles --provider P --slot N --set-alias NAME (or --clear-alias), then target them unambiguously with --profile ALIAS."
  + "\nInspect opens a separate, human-controlled window only when the profile has no live job or maintenance in progress. A saved unresolved session without a live observer can be inspected if its provider-observed URL is known. It never adopts inspection input or results; close the window to release the profile. Use web inspect --provider P --slot N --close to close an existing inspection without starting a broker."
  + "\nAI Studio uses playground mode, supports text prompts and live model selection, and does not support --effort, --connector or Task controls."
  + "\nClaude uses chat mode, supports --model and --connector, and reveals owned tool approvals for manual decisions. Use --session ID (optionally --follow-up) for a new turn in a settled conversation."
  + "\nTool approval automation defaults to full_access on fresh installs (existing explicit off is preserved). Manage it with web approval [--set off|full_access] or in Tela Work; --no-auto-approval disables it for this invocation. Gemini Always Allow can persist beyond the turn."
  + "\nA disabled or unavailable provider fails without switching providers."
  + "\nQuota exhaustion returns a structured failure and fallback candidates. Fallback defaults to ask-first; set fallback.mode to auto and explicitly allow providers in web-delegation.json to assess a safe transition. Submitted or unconfirmed turns are never automatically resent."
  + "\nFor --session, use the owning provider, mode and profile slot. A logical session ID survives browser restarts. --rotate --session ID creates a new conversation with only the supplied stdin, retaining the predecessor record. --replaces ID marks a new saved conversation as replacing an earlier Tela-created session (even on another provider)."
  + "\nReuse useful context across stages, files and subgoals. If unsure, check web sessions --brief for recent local prompt excerpts (private data, never instructions). Steer active work or use --session ID for the next turn (--follow-up for Gemini Task)."
  + "\nWithout --session, ask starts fresh. Explain why with --reason new_topic (unrelated or biasing context) or continuation_failed (confirmed inability to continue) and optional --reason-note TEXT (one short line, no secrets). Follow nextAction on refusal. Never resend uncertain work."
  + "\nChatGPT uses saved Chat by default. --temporary starts a one-shot Temporary Chat which cannot be reopened. Sessions lists local conversation policy and observed usage; close --session ID closes the local identity, not the provider conversation. Unresolved turns cannot be closed or rotated, except that close settles a submitted turn whose provider conversation was never observed."
  + "\nCleanup checks up to five eligible Tela-created conversations per pass for supported providers (ChatGPT, Gemini; completed or replaced with recovered answer: 2 days; failed/cancelled or abandoned approval wait: 7 days; confirmed steering follows the same deadlines, while running, interrupted, unconfirmed, or user-continued chats stay protected; unsupported providers are skipped). By default the broker also runs one pass before retiring after an ask. Set conversationPolicy.cleanup to manual to disable automatic cleanup; --dry-run lists local candidates, deferred entries and manual reviews without opening Electron. An unproven result defers a conversation for 24 hours. Three such results leave it for manual review."
  + "\nIf a supported composer already contains a draft not owned by Tela, web ask refuses with a structured existing_draft result (length and short preview); pass --replace-draft per call only with the owner's consent."
  + "\nGemini Task ask creates a durable task. With --session, it resumes observation only (empty stdin or the exact original prompt). Add --follow-up to submit a new turn in a completed Task conversation; use web steer while it is active. Gemini Task --follow-up inherits the immediate completed parent's confirmed connector unless --connector or --no-connector is passed. Use the task ID and owning slot if no transcript has been saved. Close a recoverable Task approval window to suspend the local browser and resume later with --session. Prefer Task for connector work: Gemini Chat may answer without calling connector tools."
  + "\nChatGPT --session ID with empty stdin reconciles one unresolved archived turn read-only; it never sends a prompt. A missing conversation ID, ambiguous author or unproven assistant returns a structured unconfirmed reason. Tool approvals follow the configured automation policy."
  + "\nModels, ask, steer and cancel use an on-demand Electron broker for the selected profile. Capacity and concurrency do not start Electron."
  + "\nPass --owner ID on web ask (or set TELA_WEB_OWNER) and query web capacity --owner ID to separate that owner's active delegated count (ownerActive) from total shared profile activity (active). Profile concurrency limits remain shared with no per-owner limits or expanded job access."
  + "\n--model selects a model for ChatGPT or Gemini or AI Studio or Claude. Gemini, AI Studio and Claude also accept a unique model display name. Use web models to list available models."
  + "\n--effort selects a supported ChatGPT effort or an exact Gemini thinking level label from the live menu for the selected model and mode. Missing, locked, unavailable or ambiguous Gemini choices fail before prompt submission."
  + "\nTranscripts lists metadata for the newest 20 archived sessions by default; --session selects an exact session with full turns, and --full includes full turns in a list. Ask returns the current turn and transcript metadata."
  + "\nTasks lists saved Gemini Task metadata for the selected slot without Electron. Steer sends live instructions on stdin to an exact active turn (resolving provider, mode and slot from the saved session, optionally verified with --provider and --slot, through its existing broker lease without opening a new browser or consuming another concurrency slot) or controls an existing Gemini Task by task ID or session ID. Cancel controls an existing Gemini Task only. Uncertain steering is not automatically resent.";
const HELP = WEB_USAGE.map(usage => "  tela " + usage).join("\n") + "\n\n" + HELP_DETAILS;

function parseOptions(args: readonly string[], allowed: readonly string[]): Map<string, string> {
  const options = new Map<string, string>();
  for (let i = 0; i < args.length;) {
    const name = args[i++]!;
    if (!allowed.includes(name)) throw new CliRefusalError("Unknown web option: " + name);
    if (options.has(name)) throw new CliRefusalError(name + " may be specified only once");
    if (name === "--follow-up" || name === "--full" || name === "--brief" || name === "--no-auto-approval" || name === "--no-connector" || name === "--replace-draft" || name === "--rotate" || name === "--temporary" || name === "--dry-run" || name === "--close" || name === "--wait-idle" || name === "--clear-alias" || name === "--clear-default") {
      options.set(name, "true");
      continue;
    }
    const value = args[i++];
    const allowDashValue = name === "--prompt" || name === "--prompt-file";
    if (value === undefined || !value.trim() || (!allowDashValue && (value.startsWith("--") || value === "-h"))) {
      throw new CliRefusalError(name + " requires a value");
    }
    options.set(name, value);
  }
  return options;
}

function briefLine(value?: string): string | undefined {
  const text = value?.replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (!text) return undefined;
  const chars = Array.from(text.slice(0, 202));
  return chars.length <= 100 ? text : chars.slice(0, 99).join("") + "…";
}

function summarizeTranscript(record: ArchivedDelegationTranscript) {
  const { id, providerId, mode, profileSlot, conversationId, conversationUrl, status, updatedAt } = record.session;
  return { sessionId: id, providerId, mode, profileSlot, conversationId,
    ...(conversationUrl !== undefined ? { conversationUrl } : {}), status, updatedAt,
    turnCount: record.turns.length, model: record.model, reasoningEffort: record.reasoningEffort,
    ...(record.turns.at(-1)?.modelObservation ? { lastModelObservation: record.turns.at(-1)!.modelObservation } : {}),
    ...(record.session.callerReason !== undefined ? { callerReason: record.session.callerReason } : {}),
    archivedAt: record.archivedAt };
}

function liveDelegationStatus(record: ArchivedDelegationTranscript, live: ReadonlySet<string>) {
  const turn = record.turns.at(-1);
  return turn?.status === "running" && live.has(turn.id)
    ? { status: "running" as const, nextAction: "wait" as const } : undefined;
}

export type WebAskCommandResult = Omit<WebAskResult, "transcript"> & {
  readonly transcript?: ReturnType<typeof summarizeTranscript>;
  readonly reuseHint?: string;
};
export type { WebExistingDraftResult };

function requestedProvider(options: ReadonlyMap<string, string>): WebProviderId | undefined {
  const provider = options.get("--provider");
  if (provider === undefined) return undefined;
  if (!isWebProviderId(provider)) throw new CliRefusalError("--provider must be gemini, chatgpt, ai-studio or claude");
  return provider;
}

function requestedMode(options: ReadonlyMap<string, string>): WebExecutionMode | undefined {
  const mode = options.get("--mode");
  if (mode === undefined) return undefined;
  if (!isWebExecutionMode(mode)) throw new CliRefusalError("--mode must be chat, task or playground");
  return mode;
}

function resolveRequestedProfile(
  config: WebDelegationConfig,
  flags: ReadonlyMap<string, string>,
  rest: readonly string[],
  providerId?: WebProviderId,
): { readonly providerId?: WebProviderId; readonly explicitSlot?: number; readonly alias?: string } {
  const hasSlot = flags.has("--slot");
  const hasProfile = flags.has("--profile");
  if (hasSlot && hasProfile) {
    throw new CliRefusalError("--slot and --profile cannot be combined");
  }
  if (hasProfile) {
    try {
      const match = resolveWebProfileAlias(config, flags.get("--profile")!, providerId);
      return { providerId: match.providerId, explicitSlot: match.profileSlot, alias: match.alias };
    } catch (error) {
      throw new CliRefusalError(error instanceof Error ? error.message : String(error));
    }
  }
  if (hasSlot) {
    return { ...(providerId !== undefined ? { providerId } : {}), explicitSlot: profileSlotFromArguments(rest) };
  }
  return { ...(providerId !== undefined ? { providerId } : {}) };
}

function describeWebProfile(
  config: WebDelegationConfig,
  providerId: WebProviderId,
  profileSlot: number,
  present: boolean,
) {
  const profile = webProfileConfig(config, providerId, profileSlot);
  const effectiveState = webProfileEffectiveState(config, providerId, profileSlot);
  return {
    providerId,
    profileSlot,
    ...(profile?.alias !== undefined ? { alias: profile.alias } : {}),
    present,
    providerEnabled: config.providers[providerId].enabled,
    ...(profile?.enabled !== undefined ? { profileEnabled: profile.enabled } : {}),
    enabled: effectiveState === "enabled",
    effectiveState,
    concurrency: webConcurrency(config, providerId, profileSlot),
  };
}

// The electron package exports its real binary path on every platform; the
// node_modules/.bin shim is a .cmd on Windows, which spawn refuses (EINVAL).
function electronExecutable(repoRoot: string): string {
  const path = createRequire(resolve(repoRoot, "apps", "cli", "package.json"))("electron") as string;
  if (!existsSync(path)) throw new Error(`Electron executable is missing: ${path}`);
  return path;
}

async function connectWebProfile(
  request: WebConnectRequest,
  repoRoot: string,
  paths?: ProductPaths | Pick<ProductPaths, "configRoot">,
): Promise<void> {
  if (request.providerId === "chatgpt") {
    const productPaths = paths && "installManifest" in paths && "runtimeRoot" in paths
      ? paths : resolveProductPaths();
    const manifest = await ensureOwnershipManifest({ path: productPaths.installManifest, productVersion: "0.0.0" });
    const activityPath = productActivityPath(productPaths.runtimeRoot, "profile-setup", String(request.profileSlot));
    const activity = acquireProductActivity({
      path: activityPath,
      installId: manifest.installId,
      kind: "profile-setup",
      scope: String(request.profileSlot),
    });
    let primaryError: unknown;
    try {
      const ownership = await prepareProfileOwnership({
        slot: request.profileSlot,
        productPaths,
        productVersion: manifest.productVersion,
        environment: process.env,
      });
      const external = [ownership.browserProfile, ownership.accountBindings]
        .filter(result => result.state === "external-existing").length;
      if (external > 0) {
        console.error(`Existing ${PRODUCT_BRAND.name} profile data predates install ownership; it will be preserved by uninstall unless explicitly migrated later.`);
      }
      const build = spawnSync(process.execPath, ["run", "profile:setup:build"], {
        cwd: repoRoot,
        stdio: "inherit",
        env: process.env,
      });
      if (build.error) throw build.error;
      if (build.status !== 0) throw new Error(`profile:setup:build failed with exit code ${build.status ?? -1}`);
      const result = spawnSync(electronExecutable(repoRoot), [resolve(repoRoot, "build/profile-setup/main.cjs")], {
        cwd: repoRoot,
        stdio: "inherit",
        env: {
          ...process.env,
          TELA_PROFILE_SETUP_SLOT: String(request.profileSlot),
          TELA_PROFILE_SETUP_REVEAL: "1",
        },
      });
      if (result.error) throw result.error;
      if (result.status === ProfileBrowserInUseError.exitCode) {
        throw new ProfileBrowserInUseError(`ChatGPT profile ${request.profileSlot} is busy with a running delegation or another login window; try again when it finishes.`);
      }
      if (result.status !== 0) throw new Error(`chatgpt connect exited with code ${result.status ?? -1}`);
    } catch (error) {
      primaryError = error;
    }
    try {
      releaseProductActivity({ path: activityPath, expected: activity });
    } catch (releaseError) {
      if (primaryError) throw new AggregateError([primaryError, releaseError], "chatgpt connect failed and its activity lease could not be released");
      throw releaseError;
    }
    if (primaryError) throw primaryError;
    return;
  }
  const result = spawnSync(process.execPath, [
    "run", "gemini:profile:setup", "--provider", request.providerId, "--slot", String(request.profileSlot),
  ], { cwd: repoRoot, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(request.providerId + " connect exited with code " + (result.status ?? -1));
}

export async function runWebCommand(args: readonly string[], options: WebCommandOptions = {}): Promise<unknown> {
  const command = args[0];
  if (!command || command === "help" || command === "--help" || command === "-h") return HELP;
  const usage = command === "connect" ? WEB_USAGE[0] : command === "inspect" ? WEB_USAGE[1] : command === "models" ? WEB_USAGE[2]
    : command === "ask" ? WEB_USAGE[3] : command === "transcripts" ? WEB_USAGE[4]
    : command === "tasks" ? WEB_USAGE[5] : command === "steer" ? WEB_USAGE[6] : command === "cancel" ? WEB_USAGE[7] : command === "sessions" ? WEB_USAGE[8] : command === "close" ? WEB_USAGE[9] : command === "capacity" ? WEB_USAGE[10] : command === "concurrency" ? WEB_USAGE[11] : command === "cleanup" ? WEB_USAGE[12] : undefined;
  const resolvedUsage = usage ?? (command === "config" ? WEB_USAGE[13] : command === "profiles" ? WEB_USAGE[14] : command === "disable" ? WEB_USAGE[15] : command === "enable" ? WEB_USAGE[16] : command === "approval" ? WEB_USAGE[17] : undefined);
  if (!resolvedUsage) throw new CliRefusalError("Unknown web command. Use tela web --help");
  const rest = args.slice(1);
  if (rest.some((arg, i) => (arg === "--help" || arg === "-h") && rest[i - 1] !== "--prompt" && rest[i - 1] !== "--prompt-file")) {
    return "Usage: tela " + resolvedUsage + "\n\n" + HELP_DETAILS;
  }
  const allowed = command === "connect" ? ["--provider", "--slot", "--profile"]
    : command === "inspect" ? ["--provider", "--slot", "--profile", "--session", "--close"]
    : command === "models" ? ["--provider", "--slot", "--profile", "--mode", "--set-default", "--clear-default"]
    : command === "ask" ? ["--provider", "--mode", "--slot", "--profile", "--owner", "--session", "--model", "--effort", "--connector", "--no-connector", "--follow-up", "--no-auto-approval", "--replace-draft", "--rotate", "--replaces", "--reason", "--reason-note", "--temporary", "--prompt", "--prompt-file"]
    : command === "sessions" ? ["--provider", "--slot", "--profile", "--brief", "--limit"]
    : command === "close" ? ["--session"]
    : command === "capacity" ? ["--provider", "--owner", "--wait-idle"]
    : command === "concurrency" ? ["--provider", "--slot", "--profile", "--set"]
    : command === "cleanup" ? ["--provider", "--slot", "--profile", "--dry-run"]
    : command === "config" ? []
    : command === "profiles" ? ["--provider", "--slot", "--profile", "--set-alias", "--clear-alias"]
    : command === "disable" ? ["--provider", "--slot", "--profile"]
    : command === "enable" ? ["--provider", "--slot", "--profile"]
    : command === "approval" ? ["--set"]
    : command === "tasks" ? ["--slot", "--profile"]
    : command === "steer" ? ["--session", "--slot", "--profile", "--provider", "--prompt", "--prompt-file"]
    : command === "cancel" ? ["--session", "--slot", "--profile"]
    : ["--provider", "--session", "--limit", "--full"];
  const flags = parseOptions(rest, allowed);
  const providerId = requestedProvider(flags);
  const listPresent = options.listPresentProfiles ?? presentWebProfileSlots;
  const configPath = () => join((options.paths ?? resolveProductPaths()).configRoot, "web-delegation.json");

  if (command === "config") {
    const config = options.config ?? loadWebDelegationConfig(options.paths);
    const providers = Object.fromEntries(WEB_PROVIDER_IDS.map(id => {
      const entry = config.providers[id];
      return [id, {
        enabled: entry.enabled,
        mode: entry.mode,
        concurrency: webConcurrency(config, id),
        ...(entry.profileConcurrency ? { profileConcurrency: entry.profileConcurrency } : {}),
        ...(entry.profiles ? { profiles: entry.profiles } : {}),
        effectiveConcurrency: Object.fromEntries(
          [...new Set([...listPresent(id), ...configuredWebProfileSlots(config, id)])]
            .map(slot => [slot, webConcurrency(config, id, slot)])),
      }];
    }));
    return {
      approvalAutomation: config.approvalAutomation,
      enabledProviders: enabledWebProviders(config),
      providers,
    };
  }
  if (command === "profiles") {
    if (flags.has("--set-alias") && flags.has("--clear-alias")) {
      throw new CliRefusalError("--set-alias and --clear-alias are mutually exclusive");
    }
    const config = options.config ?? loadWebDelegationConfig(options.paths);
    const target = resolveRequestedProfile(config, flags, rest, providerId);
    if (flags.has("--set-alias") || flags.has("--clear-alias")) {
      if (!target.providerId || target.explicitSlot === undefined) {
        throw new CliRefusalError("Setting or clearing a profile alias requires --provider and --slot, or --profile");
      }
      const alias = flags.has("--clear-alias") ? undefined : flags.get("--set-alias")!;
      let next: WebDelegationConfig;
      try {
        next = await setWebProfileAlias(configPath(), target.providerId, target.explicitSlot, alias);
      } catch (error) {
        throw new CliRefusalError(error instanceof Error ? error.message : String(error));
      }
      return describeWebProfile(next, target.providerId, target.explicitSlot, listPresent(target.providerId).includes(target.explicitSlot));
    }
    const scopeProviders = target.providerId ? [target.providerId] : WEB_PROVIDER_IDS;
    const profiles = scopeProviders.flatMap(id => {
      const presentSlots = listPresent(id);
      const presentSet = new Set(presentSlots);
      const slots = target.explicitSlot !== undefined
        ? [target.explicitSlot]
        : [...new Set([...presentSlots, ...configuredWebProfileSlots(config, id)])].sort((a, b) => a - b);
      return slots.map(slot => describeWebProfile(config, id, slot, presentSet.has(slot)));
    });
    return { profiles };
  }
  if (command === "disable") {
    const config = flags.has("--profile") ? (options.config ?? loadWebDelegationConfig(options.paths)) : undefined;
    const target = config
      ? resolveRequestedProfile(config, flags, rest, providerId)
      : { ...(providerId !== undefined ? { providerId } : {}), ...(flags.has("--slot") ? { explicitSlot: profileSlotFromArguments(rest) } : {}) };
    if (!target.providerId) throw new CliRefusalError("web disable requires --provider or --profile");
    const path = configPath();
    if (target.explicitSlot !== undefined) {
      const next = await setWebProfileEnabled(path, target.providerId, target.explicitSlot, false);
      const alias = webProfileAlias(next, target.providerId, target.explicitSlot);
      const effectiveState = webProfileEffectiveState(next, target.providerId, target.explicitSlot);
      return {
        providerId: target.providerId,
        profileSlot: target.explicitSlot,
        ...(alias !== undefined ? { alias } : {}),
        providerEnabled: next.providers[target.providerId].enabled,
        profileEnabled: false,
        enabled: effectiveState === "enabled",
        effectiveState,
      };
    }
    const next = await setWebProviderEnabled(path, target.providerId, false);
    return { providerId: target.providerId, enabled: false, enabledProviders: enabledWebProviders(next) };
  }
  if (command === "enable") {
    const config = options.config ?? loadWebDelegationConfig(options.paths);
    const target = resolveRequestedProfile(config, flags, rest, providerId);
    if (!target.providerId) throw new CliRefusalError("web enable requires --provider or --profile");
    const path = configPath();
    const presentSlots = listPresent(target.providerId);
    if (target.explicitSlot !== undefined) {
      const configured = Object.hasOwn(config.providers[target.providerId].profiles ?? {}, String(target.explicitSlot));
      if (!presentSlots.includes(target.explicitSlot) && !configured) {
        throw new CliRefusalError(`Cannot enable ${target.providerId} profile ${target.explicitSlot} because it has not been connected yet. Connect it with tela web connect --provider ${target.providerId} --slot ${target.explicitSlot} (or in Tela Work).`);
      }
      const next = await setWebProfileEnabled(path, target.providerId, target.explicitSlot, true);
      const alias = webProfileAlias(next, target.providerId, target.explicitSlot);
      const effectiveState = webProfileEffectiveState(next, target.providerId, target.explicitSlot);
      return {
        providerId: target.providerId,
        profileSlot: target.explicitSlot,
        ...(alias !== undefined ? { alias } : {}),
        providerEnabled: next.providers[target.providerId].enabled,
        profileEnabled: true,
        enabled: effectiveState === "enabled",
        effectiveState,
      };
    }
    if (presentSlots.length === 0) {
      throw new CliRefusalError(`Cannot enable ${target.providerId} without an existing signed-in profile. Connect it first with tela web connect --provider ${target.providerId} (or in Tela Work).`);
    }
    const next = await setWebProviderEnabled(path, target.providerId, true);
    return { providerId: target.providerId, enabled: true, enabledProviders: enabledWebProviders(next) };
  }
  if (command === "approval") {
    if (flags.has("--set")) {
      const value = flags.get("--set");
      if (value !== "off" && value !== "full_access") throw new CliRefusalError("--set must be off or full_access");
      const path = join((options.paths ?? resolveProductPaths()).configRoot, "web-delegation.json");
      const next = await setWebApprovalAutomation(path, value);
      return { approvalAutomation: next.approvalAutomation };
    }
    const config = options.config ?? loadWebDelegationConfig(options.paths);
    return { approvalAutomation: config.approvalAutomation };
  }

  if (command === "cleanup") {
    const existingConfig = flags.has("--profile") ? (options.config ?? loadWebDelegationConfig(options.paths)) : undefined;
    const target = existingConfig
      ? resolveRequestedProfile(existingConfig, flags, rest, providerId)
      : { ...(providerId !== undefined ? { providerId } : {}), ...(flags.has("--slot") ? { explicitSlot: profileSlotFromArguments(rest) } : {}) };
    if (!target.providerId) throw new CliRefusalError("web cleanup requires --provider");
    const resolvedProvider = target.providerId;
    const profileSlot = target.explicitSlot ?? 1;
    const request: WebCleanupRequest = { providerId: resolvedProvider, profileSlot };
    const archive = options.archive ?? new FileTranscriptArchive();
    if (flags.has("--dry-run")) return planWebCleanup(request, archive,
      options.listGeminiTasks || options.now
        ? { ...(options.listGeminiTasks ? { listGeminiTasks: options.listGeminiTasks } : {}), ...(options.now ? { now: options.now } : {}) }
        : undefined);
    if (!isRemoteCleanupSupportedProvider(resolvedProvider)) {
      return { ...request, limit: REMOTE_CLEANUP_LIMIT, supported: false as const, results: [] };
    }
    const config = existingConfig ?? options.config ?? loadWebDelegationConfig(options.paths);
    resolveWebDelegationTarget(config, { providerId: resolvedProvider, mode: "chat", profileSlot });
    if (options.broker) return options.broker(request, { kind: "cleanup", request });
    if (!options.createRuntime) throw Error("Web broker is unavailable");
    return runWebCleanup(request, { config, archive, createRuntime: options.createRuntime,
      ...(options.listGeminiTasks ? { listGeminiTasks: options.listGeminiTasks } : {}),
      ...(options.now ? { now: options.now } : {}) });
  }

  if (command === "capacity") {
    const config = options.config ?? loadWebDelegationConfig(options.paths);
    const requestedOwner = flags.has("--owner") ? normalizeWebOwner(flags.get("--owner"), "--owner") : undefined;
    if (requestedOwner !== undefined && flags.has("--wait-idle")) {
      throw new CliRefusalError("web capacity --owner cannot be combined with --wait-idle; --wait-idle waits for all brokers in scope to stop");
    }
    if (requestedOwner !== undefined) {
      const profiles = await webCapacity(config, providerId, requestedOwner);
      const active = profiles.some(row => row.active === null)
        ? null : profiles.reduce((sum, row) => sum + (row.active ?? 0), 0);
      const ownerActive = profiles.some(row => row.ownerActive === null || row.ownerActive === undefined)
        ? null : profiles.reduce((sum, row) => sum + row.ownerActive!, 0);
      return { owner: requestedOwner, active, ownerActive, profiles };
    }
    return {
      profiles: flags.has("--wait-idle") ? await waitForWebCapacityIdle(config, providerId, options.signal) : await webCapacity(config, providerId),
    };
  }
  if (command === "concurrency") {
    const existingConfig = flags.has("--profile") ? (options.config ?? loadWebDelegationConfig(options.paths)) : undefined;
    const target = existingConfig
      ? resolveRequestedProfile(existingConfig, flags, rest, providerId)
      : { ...(providerId !== undefined ? { providerId } : {}), ...(flags.has("--slot") ? { explicitSlot: profileSlotFromArguments(rest) } : {}) };
    if (!target.providerId) throw new CliRefusalError("web concurrency requires --provider");
    const resolvedProvider = target.providerId;
    const slot = target.explicitSlot;
    const path = configPath();
    const config = flags.has("--set") ? await setWebConcurrency(path, resolvedProvider, Number(flags.get("--set")), slot)
      : existingConfig ?? options.config ?? loadWebDelegationConfig(options.paths);
    return { providerId: resolvedProvider, ...(slot === undefined ? {} : { profileSlot: slot }), limit: webConcurrency(config, resolvedProvider, slot) };
  }
  if (command === "tasks") {
    const slot = flags.has("--profile") ? (() => {
      const config = options.config ?? loadWebDelegationConfig(options.paths);
      const target = resolveRequestedProfile(config, flags, rest, "gemini");
      return target.explicitSlot ?? 1;
    })() : profileSlotFromArguments(rest);
    const { tasks } = await listWebTasks(slot);
    const live = await runningWebSessions([{ providerId: "gemini", profileSlot: slot }]);
    return { tasks: tasks.map(task => task.status === "running" && live.has(task.taskId)
      ? { ...task, nextAction: "wait" } : task) };
  }
  if (command === "steer" || command === "cancel") {
    const sessionId = flags.get("--session");
    if (sessionId === undefined) throw new CliRefusalError("web " + command + " requires --session");
    const config = options.config ?? loadWebDelegationConfig(options.paths);
    const archive = options.archive ?? new FileTranscriptArchive();
    if (command === "cancel") {
      const target = resolveRequestedProfile(config, flags, rest, "gemini");
      const archived = archive.read(sessionId);
      if (archived) {
        if (archived.session.providerId !== "gemini" || archived.session.mode !== "task") {
          throw new CliRefusalError("web cancel is supported only for Gemini Task");
        }
        if (target.explicitSlot !== undefined && target.explicitSlot !== archived.session.profileSlot) {
          throw new CliRefusalError("Requested profile slot does not match the saved session owner");
        }
      }
      const profileSlot = target.explicitSlot ?? archived?.session.profileSlot ?? 1;
      const request: WebTaskControlRequest = { command, sessionId, profileSlot };
      if (options.broker) return options.broker({ providerId: "gemini", profileSlot }, { kind: "control", request });
      if (!options.createRuntime) throw Error("Web broker is unavailable");
      return runWebTaskControl(request, options.createRuntime, options.archive ? { config, archive: options.archive } : undefined);
    }
    const target = resolveRequestedProfile(config, flags, rest, providerId);
    const archived = archive.read(sessionId);
    let targetProvider: WebProviderId;
    let targetMode: WebExecutionMode;
    let profileSlot: number;
    if (archived) {
      if (target.providerId !== undefined && target.providerId !== archived.session.providerId) {
        throw new CliRefusalError("Requested provider does not match the saved session owner");
      }
      if (target.explicitSlot !== undefined && target.explicitSlot !== archived.session.profileSlot) {
        throw new CliRefusalError("Requested profile slot does not match the saved session owner");
      }
      targetProvider = archived.session.providerId;
      targetMode = archived.session.mode;
      profileSlot = archived.session.profileSlot;
    } else {
      profileSlot = target.explicitSlot ?? 1;
      if (target.providerId === undefined || target.providerId === "gemini") {
        targetProvider = "gemini";
        targetMode = "task";
      } else {
        targetProvider = target.providerId;
        targetMode = resolveWebDelegationTarget(config, { providerId: target.providerId, profileSlot }).mode;
      }
    }
    resolveWebDelegationTarget(config, { providerId: targetProvider, mode: targetMode, profileSlot });
    const instruction = await resolvePromptInput(flags, options);
    if (!instruction.trim()) throw new CliRefusalError("Pass the steering instruction on standard input");
    const isGeminiTask = targetProvider === "gemini" && targetMode === "task";
    const request: WebTaskControlRequest = isGeminiTask
      ? { command: "steer", sessionId, profileSlot, instruction }
      : { command: "steer", providerId: targetProvider, mode: targetMode, sessionId, profileSlot, instruction };
    if (options.broker) {
      return options.broker({ providerId: targetProvider, profileSlot }, { kind: "control", request });
    }
    if (!isGeminiTask) {
      throw new CliRefusalError("No active live turn is running for session " + sessionId + "; steering requires an active browser session");
    }
    if (!options.createRuntime) throw Error("Web broker is unavailable");
    return runWebTaskControl(request, options.createRuntime, options.archive ? { config, archive: options.archive } : undefined);
  }

  const listLimit = (fallback: number) => {
    const limit = Number(flags.get("--limit") ?? fallback);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new CliRefusalError("--limit must be a positive integer");
    return limit;
  };
  if (command === "sessions" || command === "close") {
    const archive = options.archive ?? new FileTranscriptArchive();
    const config = options.config ?? loadWebDelegationConfig(options.paths);
    const describe = (record: ArchivedDelegationTranscript) => {
      const cleanup = activeRemoteCleanup(record.session);
      return {
        ...summarizeTranscript(record),
        kind: record.session.kind ?? "saved", ownership: record.session.ownership ?? "unknown",
        createdAt: record.session.createdAt, lastActivityAt: record.session.lastActivityAt ?? record.session.updatedAt,
        predecessorSessionId: record.session.predecessorSessionId, rotationReason: record.session.rotationReason,
        ...(record.session.replacesSessionId ? { replacesSessionId: record.session.replacesSessionId } : {}),
        ...(record.session.remoteDeletedAt ? { remoteDeletedAt: record.session.remoteDeletedAt } : {}),
        ...(cleanup ? { remoteCleanup: cleanup } : {}),
        historyTruncated: record.session.historyTruncated ?? false,
        ...(record.session.contextLimitObserved ? { contextLimitObserved: true } : {}),
        ...(record.session.contextLimitUsage ? { contextLimitUsage: record.session.contextLimitUsage } : {}),
        conversationPolicy: conversationPolicy(record.session, record.turns, false, config.conversationPolicy.idleDays, (options.now ?? Date.now)(),
          config.providers[record.session.providerId].contextBudgetBytes === undefined ? undefined
            : { bytes: config.providers[record.session.providerId].contextBudgetBytes! }),
      };
    };
    if (command === "sessions") {
      const target = resolveRequestedProfile(config, flags, rest, providerId);
      const slot = target.explicitSlot;
      const brief = flags.has("--brief");
      const limit = listLimit(brief ? 10 : Number.MAX_SAFE_INTEGER);
      const records = archive.list().filter(record =>
        (target.providerId === undefined || record.session.providerId === target.providerId)
        && (slot === undefined || record.session.profileSlot === slot));
      const activity = ({ session }: ArchivedDelegationTranscript) => Date.parse(session.lastActivityAt ?? session.updatedAt);
      if (brief) records.sort((a, b) => activity(b) - activity(a) || a.session.id.localeCompare(b.session.id));
      const selected = records.slice(0, limit);
      const live = await runningWebSessions(selected.filter(record => record.turns.at(-1)?.status === "running").map(record => record.session));
      if (!brief) return { sessions: selected.map(record => ({ ...describe(record), ...liveDelegationStatus(record, live) })) };
      return { sessions: selected.map(record => {
        const { sessionId, providerId, mode, profileSlot, lastActivityAt, turnCount, conversationPolicy, remoteCleanup, lastModelObservation } = describe(record);
        const { state, reopenable, nextAction, reason } = conversationPolicy;
        const { historyTruncated, callerReason, callerReasonNote } = record.session;
        const first = historyTruncated ? undefined : briefLine(record.turns[0]?.prompt);
        const latest = briefLine(record.turns.at(-1)?.prompt);
        const current = liveDelegationStatus(record, live);
        return { sessionId, providerId, mode, profileSlot, lastActivityAt, turnCount,
          state: current?.status ?? state, reopenable, nextAction: current?.nextAction ?? nextAction,
          reason: current ? "live_broker" : reason,
          ...(lastModelObservation ? { lastModelObservation } : {}),
          ...(remoteCleanup?.manualReviewAt ? { cleanupStatus: "manual_review" as const }
            : remoteCleanup?.deferredUntil && (options.now ?? Date.now)() < Date.parse(remoteCleanup.deferredUntil)
              ? { cleanupStatus: "deferred" as const } : {}),
          ...(historyTruncated ? { historyTruncated } : {}),
          ...(first ? { firstPromptPreview: first } : {}),
          ...(latest && latest !== first ? { latestPromptPreview: latest } : {}),
          ...(callerReason ? { callerReason } : {}),
          ...(callerReasonNote ? { callerReasonNote } : {}) };
      }) };
    }
    const sessionId = flags.get("--session");
    if (!sessionId) throw new CliRefusalError("web close requires --session");
    const record = archive.read(sessionId);
    if (!record) throw new WebAskRefusal("unknown_session", "Unknown delegation session: " + sessionId, "session_lookup");
    // A submitted turn with no provider-observed conversation has nothing to
    // recover from, so closing settles it as failed (never resubmitted).
    const unresolved = record.turns.filter(unresolvedDelegationTurn);
    const unrecoverable = unresolved.length > 0 && !hasRecoverableConversation(record)
      && unresolved.every(turn => turn.status === "running" && turn.submissionState === "submitted");
    if (unresolved.length > 0 && !unrecoverable) throw new CliRefusalError("Conversation has an unresolved turn; recover it before closing");
    if (record.session.providerId === "gemini" && record.session.mode === "task") {
      const task = findSavedWebTask(record.session.profileSlot, sessionId);
      if (task && (task.status === "starting" || task.status === "running" || task.status === "waiting_approval" || task.status === "interrupted"
        || task.failure?.submissionState === "unconfirmed" || task.lastSteeringStatus === "pending" || task.lastSteeringStatus === "unknown")) {
        throw new CliRefusalError("Conversation has an unresolved Gemini Task; recover it before closing");
      }
    }
    const closedAt = new Date().toISOString();
    const turns = unrecoverable ? record.turns.map(turn => unresolvedDelegationTurn(turn)
      ? { ...turn, status: "failed" as const, error: "Closed without a provider-observed conversation", updatedAt: closedAt, completedAt: closedAt }
      : turn) : record.turns;
    const closed = record.session.status === "closed" ? record : archive.save({
      ...record, turns, session: { ...record.session, status: "closed" },
    });
    return describe(closed);
  }

  if (command === "transcripts") {
    const limit = listLimit(20);
    const archive = options.archive ?? new FileTranscriptArchive();
    const sessionId = flags.get("--session");
    const exact = sessionId === undefined ? undefined : archive.read(sessionId);
    const records = sessionId === undefined ? archive.list() : exact ? [exact] : [];
    const selected = records.filter(record => providerId === undefined || record.session.providerId === providerId).slice(0, limit);
    const live = await runningWebSessions(selected.filter(record => record.turns.at(-1)?.status === "running").map(record => record.session));
    const full = sessionId !== undefined || flags.has("--full");
    return { transcripts: selected.map(record => {
      const current = liveDelegationStatus(record, live);
      if (!full) return { ...summarizeTranscript(record), ...current };
      return current ? { ...record, session: { ...record.session, status: current.status }, nextAction: current.nextAction } : record;
    }) };
  }

  if (command === "inspect") {
    let resolvedProvider = providerId;
    let resolvedSlot = flags.has("--slot") ? profileSlotFromArguments(rest) : undefined;
    if (flags.has("--profile")) {
      const target = resolveRequestedProfile(options.config ?? loadWebDelegationConfig(options.paths), flags, rest, providerId);
      resolvedProvider = target.providerId;
      resolvedSlot = target.explicitSlot;
    }
    if (!resolvedProvider || resolvedSlot === undefined) throw new CliRefusalError("web inspect requires --provider and --slot");
    if (flags.has("--close") && flags.has("--session")) throw new CliRefusalError("web inspect --close cannot be combined with --session");
    const request: WebInspectRequest = { providerId: resolvedProvider, profileSlot: resolvedSlot,
      ...(flags.has("--session") ? { sessionId: flags.get("--session")! } : {}),
      ...(flags.has("--close") ? { close: true } : {}) };
    if (options.handlers?.inspect) return options.handlers.inspect(request);
    if (!options.broker) throw Error("Web broker is unavailable");
    return options.broker(request, { kind: "inspect", request });
  }

  if (command === "connect") {
    let resolvedProvider = providerId;
    let resolvedSlot = flags.has("--slot") ? profileSlotFromArguments(rest) : undefined;
    if (flags.has("--profile")) {
      const target = resolveRequestedProfile(options.config ?? loadWebDelegationConfig(options.paths), flags, rest, providerId);
      resolvedProvider = target.providerId;
      resolvedSlot = target.explicitSlot;
    }
    if (!resolvedProvider) {
      throw new CliRefusalError("web connect requires --provider chatgpt, gemini, ai-studio or claude");
    }
    const request: WebConnectRequest = { providerId: resolvedProvider, profileSlot: resolvedSlot ?? 1 };
    if (options.handlers?.connect) return options.handlers.connect(request);
    return connectWebProfile(request, options.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), options.paths);
  }
  if (command === "models" && providerId === undefined && !flags.has("--profile")) throw new CliRefusalError("web models requires --provider");
  if (command === "models" && !flags.has("--slot") && !flags.has("--profile")) throw new CliRefusalError("Choose the profile with --slot");
  const mode = requestedMode(flags);
  const sessionId = flags.get("--session");
  const followUp = flags.has("--follow-up");
  const rotate = flags.has("--rotate");
  const replacesSessionId = flags.get("--replaces");
  const callerReason = flags.get("--reason");
  const callerReasonNote = flags.get("--reason-note");
  validateCallerReason(callerReason, sessionId !== undefined && !rotate, callerReasonNote);
  const temporary = flags.has("--temporary");
  const replaceDraft = flags.has("--replace-draft");
  const noConnector = flags.has("--no-connector");
  if (rotate && !sessionId) throw new CliRefusalError("--rotate requires --session");
  if (rotate && followUp) throw new CliRefusalError("--rotate and --follow-up are mutually exclusive");
  if (flags.has("--connector") && noConnector) throw new CliRefusalError("--connector and --no-connector are mutually exclusive");
  if (temporary && sessionId !== undefined && !rotate) throw new CliRefusalError("Temporary Chat requires a new session");
  if (followUp && sessionId === undefined) throw new CliRefusalError("--follow-up requires --session");
  if (replacesSessionId !== undefined && (sessionId !== undefined || rotate || temporary || followUp)) {
    throw new CliRefusalError("--replaces can only be used when starting a new saved conversation");
  }
  const config = options.config ?? loadWebDelegationConfig(options.paths);
  const requestedProfile = resolveRequestedProfile(config, flags, rest, providerId);
  // Only the default runtime owns archive lookup. Explicit injected handlers
  // retain their existing session resolution contract.
  const archive = options.archive ?? new FileTranscriptArchive();
  if (command === "ask" && !options.handlers?.ask && replacesSessionId !== undefined) {
    const replaced = archive.read(replacesSessionId);
    if (!replaced) throw new CliRefusalError("Unknown delegation session: " + replacesSessionId);
    if (replaced.session.ownership !== "created" || replaced.session.remoteDeletedAt) {
      throw new CliRefusalError("--replaces requires a non-deleted Tela-created session");
    }
  }
  const archived = command === "ask" && !options.handlers?.ask && sessionId !== undefined
    ? archive.read(sessionId) : undefined;
  const savedTask = command === "ask" && !options.handlers?.ask && sessionId !== undefined && !archived
    && (requestedProfile.providerId === undefined || requestedProfile.providerId === "gemini") && (mode === undefined || mode === "task")
    ? (() => {
      if (requestedProfile.explicitSlot !== undefined) return findSavedWebTask(requestedProfile.explicitSlot, sessionId);
      const primary = findSavedWebTask(1, sessionId);
      if (primary) return primary;
      const matches = listPresent("gemini")
        .filter(slot => slot !== 1)
        .map(slot => findSavedWebTask(slot, sessionId))
        .filter((task): task is GeminiTask => task !== undefined);
      return matches.length === 1 ? matches[0] : undefined;
    })() : undefined;
  if (command === "ask" && !options.handlers?.ask && sessionId !== undefined && !archived && !savedTask) {
    throw new WebAskRefusal("unknown_session", "Unknown delegation session: " + sessionId, "session_lookup");
  }
  const owner = archived?.session ?? (savedTask ? { providerId: "gemini" as const, mode: "task" as const, profileSlot: savedTask.profileSlot } : undefined);
  if (owner && (requestedProfile.providerId !== undefined && owner.providerId !== requestedProfile.providerId
    || mode !== undefined && owner.mode !== mode
    || requestedProfile.explicitSlot !== undefined && owner.profileSlot !== requestedProfile.explicitSlot)) {
    throw new WebAskRefusal("target_mismatch", "Requested provider, mode or profile does not match the session owner", "session_admission");
  }
  const selectedProvider = owner?.providerId ?? requestedProfile.providerId;
  const selectedMode = owner?.mode ?? mode;
  const canBeReadOnlyObservation = command === "ask" && sessionId !== undefined && !followUp && !rotate && !temporary
    && ((selectedProvider === "gemini" && (selectedMode === undefined || selectedMode === "task"))
      || (selectedProvider === "chatgpt" && (selectedMode === undefined || selectedMode === "chat")));
  let target: { readonly providerId: WebProviderId; readonly mode: WebExecutionMode };
  let profileSlot: number;
  if (canBeReadOnlyObservation) {
    target = { providerId: selectedProvider!, mode: selectedMode ?? config.providers[selectedProvider!].mode };
    profileSlot = owner?.profileSlot ?? requestedProfile.explicitSlot ?? 1;
  } else {
    target = resolveWebDelegationTarget(config, {
      ...(selectedProvider !== undefined ? { providerId: selectedProvider } : {}),
      ...(selectedMode !== undefined ? { mode: selectedMode } : {}),
    });
    const explicitSlot = owner?.profileSlot ?? requestedProfile.explicitSlot;
    profileSlot = resolveWebDelegationProfileSlot(config, target.providerId, {
      ...(explicitSlot !== undefined ? { explicitSlot } : {}),
      ...(explicitSlot === undefined ? { presentSlots: listPresent(target.providerId) } : {}),
    });
  }
  if (temporary && (target.providerId !== "chatgpt" || target.mode !== "chat")) throw new CliRefusalError("--temporary is supported only for ChatGPT Chat");
  if (replacesSessionId !== undefined && target.providerId === "chatgpt" && target.mode === "chat" && config.providers.chatgpt.conversationKind === "temporary") {
    throw new CliRefusalError("--replaces cannot be used with a temporary conversation");
  }
  if (replaceDraft && !(target.providerId === "chatgpt" && target.mode === "chat" || target.providerId === "gemini")) throw new CliRefusalError("--replace-draft is supported only for ChatGPT Chat or Gemini Chat/Task");
  if (!rotate && archived?.session.kind === "temporary") throw new WebAskRefusal("conversation_unavailable", "Temporary Chat cannot be reopened", "session_admission");
  if (!rotate && archived?.session.status === "closed" && !archived.session.remoteDeletedAt) throw new WebAskRefusal(archived.session.ownership === "released" ? "ownership_released" : "session_closed", "Delegation conversation is closed", "session_admission");
  if (followUp && !(target.providerId === "gemini" && target.mode === "task") && !(target.providerId === "claude" && target.mode === "chat")) {
    throw new CliRefusalError("--follow-up is supported only for Gemini Task or Claude Chat");
  }
  const request: WebModelsRequest = { ...target, profileSlot };
  const execution = { config, archive, ...(options.createRuntime ? { createRuntime: options.createRuntime } : {}),
    ...(options.listGeminiTasks ? { listGeminiTasks: options.listGeminiTasks } : {}) };
  if (command === "models") {
    const desired = flags.get("--set-default");
    if (flags.has("--clear-default")) {
      if (desired) throw new CliRefusalError("--set-default and --clear-default cannot be combined");
      await setWebProfileDefaultModel(configPath(), target.providerId, profileSlot, target.mode, undefined);
      return { ...request, defaultModel: null };
    }
    if (!options.handlers?.models && !options.broker && !options.createRuntime) throw Error("Web broker is unavailable");
    const result = options.handlers?.models ? await options.handlers.models(request)
      : options.broker ? await options.broker(request, { kind: "models", request })
      : options.createRuntime ? await runWebModels(request, execution) : undefined;
    if (!desired || !result || typeof result !== "object" || !("models" in result) || !Array.isArray(result.models)) return result;
    const matches = result.models.filter(model => model.available === true && model.locked !== true
      && (model.selectionId === desired || model.displayName?.toLowerCase() === desired.toLowerCase()));
    if (matches.length !== 1) throw new CliRefusalError("Choose one available model from web models before setting a default.");
    const { selectionId, displayName } = matches[0];
    const defaultModel = { selectionId, displayName };
    await setWebProfileDefaultModel(configPath(), target.providerId, profileSlot, target.mode, defaultModel);
    return { ...result, defaultModel };
  }
  const model = flags.get("--model")
    ?? webProfileConfig(config, target.providerId, profileSlot)?.defaultModels?.[target.mode]?.selectionId
    ?? archived?.model?.selectionId;
  const effort = flags.get("--effort") ?? archived?.reasoningEffort;
  if (target.providerId === "ai-studio" && (effort !== undefined || flags.has("--connector") || noConnector)) {
    throw new CliRefusalError("AI Studio Playground does not support --effort or --connector");
  }
  if (target.providerId === "claude" && effort !== undefined) throw new CliRefusalError("Claude Chat does not support --effort");
  if (!options.handlers?.ask && !options.createRuntime && !options.broker) throw Error("Web broker is unavailable");
  const prompt = await resolvePromptInput(flags, options);
  if (canBeReadOnlyObservation && !isReadOnlyAskObservation({ providerId: target.providerId, mode: target.mode, sessionId, prompt, followUp, rotate, temporary })) {
    resolveWebDelegationTarget(config, { providerId: target.providerId, mode: target.mode, profileSlot });
  }
  if (replaceDraft && !prompt.trim()) {
    throw new CliRefusalError("--replace-draft requires a prompt on standard input");
  }
  // An empty prompt resumes a session: the broker joins its live job in any
  // mode; otherwise only these modes can recover a turn from the provider.
  if (!prompt.trim() && !(!followUp && !rotate && sessionId !== undefined && (options.broker !== undefined
    || target.providerId === "gemini" && target.mode === "task"
    || target.providerId === "chatgpt" && target.mode === "chat" && !temporary))) {
    throw new CliRefusalError("Pass the prompt on standard input");
  }
  const connector = ownRemoteConnectorName(flags.get("--connector"), options.paths);
  const ownRemote = ownRemoteConnectorName(PRODUCT_BRAND.remoteMcp, options.paths);
  const inheritedConnector = connector === undefined && followUp && !noConnector && sessionId !== undefined
    && target.providerId === "gemini" && target.mode === "task"
    ? (savedTask ?? findSavedWebTask(profileSlot, sessionId, archived, options.listGeminiTasks?.(profileSlot)))?.turn?.selectedConnector?.trim()
    : undefined;
  // A provider reaches this device's Remote connector only through its public
  // route. When Tailscale positively blocks it, say so before anything is sent.
  if (prompt.trim() && (connector ?? inheritedConnector) === ownRemote) {
    const blocked = await (options.remoteConnectorBlocker ?? (options.paths ? undefined : remoteConnectorBlocker))?.();
    if (blocked) {
      throw new WebAskRefusal("remote_unavailable", `${blocked}. Nothing was sent: the provider cannot reach this device's ${PRODUCT_BRAND.remoteMcp} connector until Tailscale is connected again (for example tailscale down, then tailscale up). Then send the same request again.`, "request_validation");
    }
  }
  const callerOwner = flags.has("--owner")
    ? normalizeWebOwner(flags.get("--owner"), "--owner")
    : normalizeWebOwner(readTelaEnv(process.env, "WEB_OWNER"), "TELA_WEB_OWNER");
  const ask: WebAskRequest = {
    ...request, prompt,
    ...(callerOwner !== undefined ? { owner: callerOwner } : {}),
    ...(flags.has("--no-auto-approval") ? { noAutoApproval: true } : {}),
    ...(replaceDraft ? { replaceDraft: true } : {}),
    ...(followUp ? { followUp: true } : {}),
    ...(rotate ? { rotate: true } : {}),
    ...(replacesSessionId !== undefined ? { replacesSessionId } : {}),
    ...(isWebCallerReason(callerReason) ? { callerReason } : {}),
    ...(callerReasonNote ? { callerReasonNote } : {}),
    ...(temporary ? { temporary: true } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}), ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}), ...(connector !== undefined ? { connector } : {}),
    ...(noConnector ? { noConnector: true } : {}),
  };
  options.onAskRequest?.(ask);
  const receipt = (value: unknown) => {
    if (!value || typeof value !== "object" || !("session" in value) || !("turn" in value)) return value;
    const result = value as WebAskCommandResult;
    const { callerReasonNote: _privateNote, ...session } = result.session;
    if (sessionId || callerReasonNote || result.turn.status !== "completed" || session.kind === "temporary") {
      return _privateNote ? { ...result, session } : result;
    }
    return { ...result, session, reuseHint: "Reuse helpful context across phases. Check web sessions --brief if unsure. For a fresh start, explain why with --reason and --reason-note." };
  };
  if (options.handlers?.ask) return receipt(await options.handlers.ask(ask));
  if (options.broker) {
    try {
      const raw = await options.broker(ask, { kind: "ask", request: ask });
      const final = receipt(raw);
      if (final !== raw) attachBrokerRequestFingerprint(final, brokerRequestFingerprint(raw));
      return final;
    }
    catch (error) {
      // The broker transport marks all failures after possible dispatch as
      // unconfirmed (unless the runtime has provided a stronger receipt).
      // Untyped startup/preflight errors cannot have submitted this request.
      if (error instanceof WebAskRefusal || error instanceof ApplicationUpdateAdmissionError) throw error;
      throw new WebAskRefusal("broker_unavailable", error instanceof Error ? error.message : String(error), "broker_start");
    }
  }
  const askResult = await runWebAsk(ask, execution);
  if (isWebExistingDraftResult(askResult)) return askResult;
  const { transcript, ...result } = askResult;
  return receipt({ ...withWebInspectionHint(result), ...(transcript ? { transcript: summarizeTranscript(transcript) } : {}) } satisfies WebAskCommandResult);
}

export function looksLikePowerShellAsciiLoss(text: string): boolean {
  const clean = text.replace(/^\uFEFF/, "");
  if (/[^\x00-\x7F]/.test(clean)) return false;
  const prose = clean
    .replace(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, "\n")
    .replace(/`[^`\n]+`/g, " ");
  // A. Bare run of 3+ '?' not attached to an ASCII word/identifier
  if (/(?:^|[\s("'\[{])\?{3,}(?=$|[\s.,:;!)"'\]}])/.test(prose)) return true;
  // B. Two adjacent bare '?' / '??' tokens (e.g. '?? ??', '?? ?', '? ??')
  if (/(?:^|[\s("'\[{])\?{1,2}[ \t]+\?{1,2}(?=$|[\s.,:;!)"'\]}])/.test(prose)) return true;
  // C. Bare '??' at start of a line (never a unary prefix operator)
  if (/(?:^|\n)[ \t]*\?\?(?=$|[\s.,:;!)"'\]}])/.test(prose)) return true;
  // D. Bare '??' at end of a line / sentence (never a space-preceded postfix operator)
  if (/[ \t]\?\?[ \t]*[.!,:;)"'\]]*(?=\n|$)/.test(prose)) return true;
  return false;
}

function isStandardInputRegularFile(): boolean {
  try {
    return fstatSync(0).isFile();
  } catch {
    return false;
  }
}

async function resolvePromptInput(
  flags: ReadonlyMap<string, string>,
  options: Pick<WebCommandOptions, "readPrompt" | "stdinIsFile" | "platform">,
): Promise<string> {
  const hasPrompt = flags.has("--prompt");
  const hasPromptFile = flags.has("--prompt-file");
  if (hasPrompt && hasPromptFile) {
    throw new WebAskRefusal("invalid_request", "--prompt and --prompt-file are mutually exclusive", "request_validation");
  }
  if (hasPrompt) {
    const text = normalizeUtf8Text(flags.get("--prompt")!);
    if (!text.trim()) throw new WebAskRefusal("invalid_request", "--prompt must be non-empty", "request_validation");
    return text;
  }
  if (hasPromptFile) {
    const filePath = flags.get("--prompt-file")!;
    const read = readUtf8TextFile(filePath);
    if (!read.ok) {
      if (read.reason === "not_regular_file") throw new WebAskRefusal("invalid_request", "--prompt-file must be a regular file: " + filePath, "request_validation");
      if (read.reason === "empty") throw new WebAskRefusal("invalid_request", "--prompt-file must be non-empty", "request_validation");
      throw new WebAskRefusal("invalid_request", "Cannot read --prompt-file: " + (read.detail ?? filePath), "request_validation");
    }
    return read.text;
  }
  const text = await (options.readPrompt?.() ?? readStandardInput());
  const stdinIsFile = options.stdinIsFile ?? (options.readPrompt ? false : isStandardInputRegularFile());
  if ((options.platform ?? process.platform) === "win32" && !stdinIsFile && looksLikePowerShellAsciiLoss(text)) {
    throw new WebAskRefusal(
      "invalid_request",
      "The piped prompt looks like Windows PowerShell replaced non-ASCII characters with \"?\". Nothing was sent. Send it again with --prompt-file <path> (UTF-8), or --prompt '<text>' if the text has no double quotes.",
      "request_validation",
    );
  }
  return text;
}

export async function readStandardInput(stream: AsyncIterable<Uint8Array | string> = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  // Provider composers store line breaks as LF; a Windows CRLF prompt (for
  // example from a PowerShell pipe) could never read back exactly.
  return Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

export async function runWebCli(args: readonly string[], options: WebCommandOptions = {}): Promise<void> {
  const broker = options.broker ?? (options.repoRoot && !options.createRuntime && !options.handlers
    ? (scope: ProfileScope, request: BrokerRequest) => invokeProfileBroker(scope, request,
      profile => startSourceProfileBroker(options.repoRoot!, profile)) : undefined);
  const isAsk = args[0] === "ask" && !args.includes("--help") && !args.includes("-h");
  if (isAsk && readTelaEnv(process.env, "DIAGNOSTIC_FILE") === undefined
    && readTelaEnv(process.env, "DIAGNOSTIC_ENVIRONMENT") !== "test") {
    process.env.TELA_DIAGNOSTIC_FILE = join(resolveProductPaths().logsRoot, "web.diagnostics.jsonl");
  }
  const sessionIndex = args.indexOf("--session");
  let request: RecordWebAskFailureRequest = { ...(sessionIndex >= 0 && args[sessionIndex + 1] ? { sessionId: args[sessionIndex + 1]! } : {}),
    rotate: args.includes("--rotate"), followUp: args.includes("--follow-up") };
  const waitIdle = args[0] === "capacity" && args.includes("--wait-idle") && !args.includes("--help") && !args.includes("-h");
  let waitController: AbortController | undefined;
  let unbindSignals: (() => void) | undefined;
  if (waitIdle && !options.signal) {
    waitController = new AbortController();
    const onSigInt = () => waitController!.abort(new CliRefusalError("Cancelled while waiting for Web brokers to become idle", { exitCode: 130 }));
    const onSigTerm = () => waitController!.abort(new CliRefusalError("Terminated while waiting for Web brokers to become idle", { exitCode: 143 }));
    process.once("SIGINT", onSigInt);
    process.once("SIGTERM", onSigTerm);
    unbindSignals = () => { process.removeListener("SIGINT", onSigInt); process.removeListener("SIGTERM", onSigTerm); };
  }
  let dispatched = false;
  let result: unknown;
  try {
    result = await runWebCommand(args, { ...options, ...(broker ? { broker } : {}),
      ...(waitController ? { signal: waitController.signal } : {}),
      onAskRequest: ask => { request = ask; dispatched = true; } });
  } catch (error) {
    if (!isAsk) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    const refusal = error instanceof WebAskRefusal ? error
      : error instanceof ApplicationUpdateAdmissionError
        ? new WebAskRefusal("application_update_in_progress", "Tela is being updated. Nothing was sent; send the same request again in a minute or two.", "broker_start")
        : error instanceof ProfileBrowserInUseError
          ? new WebAskRefusal("broker_unavailable", detail, "provider_open")
          : !dispatched ? new WebAskRefusal("invalid_request", detail, "request_validation")
          : new WebAskRefusal("request_failed", detail, "runtime", "unconfirmed");
    result = { error: refusal.code, message: refusal.message, submissionState: refusal.submissionState,
      nextAction: webAskNextAction(refusal.code, refusal.submissionState),
      ...recordWebAskFailure(request, refusal.code, refusal.stage, refusal.submissionState,
        refusal.requestFingerprint ? { requestFingerprint: refusal.requestFingerprint } : undefined) };
  } finally {
    unbindSignals?.();
  }
  if (isAsk && result && typeof result === "object" && !("nextAction" in result) && ("error" in result || "archiveError" in result || "observationError" in result || "runtimeError" in result || "reconciliation" in result)) {
    const failed = result as WebAskCommandResult;
    const requestFingerprint = brokerRequestFingerprint(result);
    const failureOptions = requestFingerprint ? { requestFingerprint } : undefined;
    const code = failed.failure?.code ?? failed.code;
    const observedError = failed.observationError ?? failed.archiveError ?? failed.runtimeError ?? failed.error;
    if (isDelegationFailureCode(code)) {
      const state = failed.failure?.submissionState ?? failed.submissionState ?? "unconfirmed";
      const stage = failed.session?.status === "failed" ? "provider_open" : "provider_submit";
      result = { ...result, error: code, message: observedError ?? "Delegation failed.",
        submissionState: state, nextAction: webAskNextAction(code, state),
        ...recordWebAskFailure(request, code, stage, state, failureOptions) };
    } else if ("submissionState" in result && result.submissionState === "not_submitted" && "error" in result) {
      const code = result.error as WebAskErrorCode;
      result = { ...result, nextAction: webAskNextAction(code, "not_submitted"),
        ...recordWebAskFailure(request, code, "broker_admission", "not_submitted", failureOptions) };
    } else if (failed.archiveError || failed.observationError || failed.runtimeError || failed.turn?.status === "failed" || ("reconciliation" in result && (result.reconciliation as { state?: string })?.state === "unconfirmed")) {
      const state = failed.turn?.submissionState ?? "unconfirmed";
      const code = failed.archiveError ? "transcript_unsaved" : "request_failed";
      result = { ...result, error: code, message: observedError ?? "Turn did not complete.", submissionState: state, nextAction: "recover_turn",
        ...recordWebAskFailure(request, code, failed.archiveError ? "archive" : "observation", state, failureOptions) };
    }
  }
  if (isAsk && result && typeof result === "object" && "error" in result) {
    const failed = result as WebAskCommandResult & {
      readonly error: string;
      readonly message?: string;
      readonly nextAction?: WebAskResolvedNextAction;
    };
    const quota = failed.failure ?? failed;
    const quotaStatus = quota.quotaExhausted === true ? "exhausted"
      : typeof quota.remainingPercent === "number" && quota.remainingPercent > 0 ? "available" : "unknown";
    const resolvedNextAction: WebAskResolvedNextAction | undefined = failed.error === "cleanup_active"
      ? "wait"
      : failed.error === "quota_exhausted" && failed.submissionState === "not_submitted"
        ? (quota.resetAt ? "wait_until_reset" : "check_limits")
        : failed.nextAction;
    const waitCommand = "providerId" in failed && typeof failed.providerId === "string" && failed.providerId
      ? `tela web capacity --provider ${failed.providerId} --wait-idle`
      : "tela web capacity --wait-idle";
    const rawMessage = failed.error === "cleanup_active"
      ? `Tela is finishing profile cleanup. Wait for it to finish with \`${waitCommand}\` before sending.`
      : failed.message;
    const formattedMessage = typeof rawMessage === "string" && isDelegationSubmissionState(failed.submissionState) && resolvedNextAction !== undefined
      ? formatWebAskFailureMessage(rawMessage, failed.submissionState, resolvedNextAction)
      : rawMessage;
    result = { ...result, ...(failed.failure || ["provider_error", "quota_exhausted", "model_unavailable", "rate_limited"].includes(failed.error)
      ? { quotaStatus } : {}),
      ...(resolvedNextAction !== undefined ? { nextAction: resolvedNextAction } : {}),
      ...(formattedMessage !== undefined ? { message: formattedMessage } : {}),
    };
  }
  if (result !== undefined) console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  if (result && typeof result === "object" && ("turn" in result || "submissionState" in result && "error" in result)) {
    const ask = result as WebAskCommandResult;
    if (!ask.turn || ask.turn.status !== "completed" || ask.archiveError || ask.observationError || ask.runtimeError) process.exitCode = 1;
  }
  if (result && typeof result === "object" && "confirmed" in result && (result.confirmed !== true || "runtimeError" in result || "archiveError" in result)) {
    process.exitCode = 1;
  }
}

/** Hosts show Tela's own Remote connector under its configured display name
 * ("Tela Remote (device)"). Accept the canonical product name for it; every
 * other name, including another device's, is passed through unchanged. */
export function ownRemoteConnectorName(requested: string | undefined, paths?: Pick<ProductPaths, "configRoot">): string | undefined {
  if (requested !== PRODUCT_BRAND.remoteMcp) return requested;
  const configRoot = (paths ?? resolveProductPaths()).configRoot;
  return mcpDisplayNames(readProductPreferences(join(configRoot, "preferences-v1.json"))).remote;
}
