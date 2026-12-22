import { join } from "node:path";
import { CliRefusalError, diagnosticFailureClass, diagnosticFingerprint, emitDiagnosticEvent, ProfileBrowserInUseError } from "@tela/core";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BROWSER_INSPECTION_INPUT, BROWSER_INPUT_PREPARATION, BROWSER_PAGE_AUTOMATION, BROWSER_USER_HIDE, waitOutsideRendererBudget, type BrowserHost, type BrowserSurfaceCapability, type BrowserSurfaceLease, type BrowserPageAutomation } from "@tela/browser-host";
import {
  CHATGPT_SAVED_CHAT_URL, CHATGPT_SURFACE_DRIVER, CHATGPT_WEB_EFFORTS,
  ChatGptDomSurfaceDriver, ChatGptWebDelegationAdapter, historyConversationFingerprint, observeChatGptAccountIdentity,
  type ChatGptWebEffort,
} from "@tela/chatgpt";
import {
  assertChatGptTelaAccountBinding,
  readChatGptTelaAccountBinding, resolveChatGptTelaBrowserProfile,
} from "@tela/chatgpt-profile/browser-profile";
import { createElectronMainProcessBrowserHost, type ElectronMainRuntimeLike, type InputTiming } from "@tela/electron-host";
import {
  createGeminiWebRuntime, GeminiWebProfileManager, GeminiWebChatProvider, GeminiTaskAdapter, GEMINI_TASK_RECOVERY_WARNING, geminiConnectorBodyFingerprint, geminiTaskError, geminiTaskBlocksFollowUp, hasGeminiTaskConversation, isGeminiTaskGroupProtected, taskSteeringProofs, unresolvedGeminiTask, type GeminiTask, type GeminiTaskSnapshot,
} from "@tela/provider-gemini-web";
import { AiStudioWebProvider, ensureAiStudioUserDataDirectory, resolveAiStudioWebProfile } from "@tela/provider-ai-studio-web";
import { ClaudeWebProvider, ensureClaudeUserDataDirectory, resolveClaudeWebProfile } from "@tela/provider-claude-web";
import { resolveProductPaths, type ProductPaths } from "@tela/product-lifecycle";
import {
  WebAskRefusal, validateCallerReason, type WebAskNextAction, FileTranscriptArchive, readWebDelegationConfig, WebDelegationManager, WebDelegationOrchestrator,
  isExistingDraftError, type ExistingDraftSummary,
  conversationPolicy, cumulativeConversationUsage, hasSteeringActivity, unresolvedDelegationTurn, isRemoteCleanupSupportedProvider, partitionRemoteCleanupCandidates, remoteCleanupCandidates, REMOTE_CLEANUP_LIMIT,
  type ActiveTurnIdentity, type WebDelegationAskResult, type WebDelegationConfig, type WebDelegationProvider, type WebDelegationSteerResult,
  type WebApprovalAutomation, type WebExecutionMode, type WebProviderId, type DelegationSession, type DelegationTurn, type ArchivedDelegationTranscript,
} from "@tela/web-delegation-core";
import type { WebAskRequest, WebCleanupRequest, WebModelsRequest } from "./web-command";
export type LiveControlOperation =
  | { readonly command: "steer"; readonly instruction: string; readonly steeringId: string }
  | { readonly command: "cancel" };

export type LiveTurnSteerOperation = {
  readonly command: "steer";
  readonly instruction: string;
  readonly operationId: string;
};

export type WebRuntimeRequest = WebModelsRequest & Pick<WebAskRequest, "model" | "effort" | "connector" | "replaceDraft"> & { readonly approvalAutomation?: WebApprovalAutomation };
export type WebCommandArchive = Pick<FileTranscriptArchive, "save" | "read" | "list" | "release" | "markRemoteDeleted" | "recordRemoteCleanupUnproven">;

export interface WebAskResult extends WebDelegationAskResult {
  readonly taskId?: string;
  readonly parentTaskId?: string;
  readonly lastSteeringStatus?: GeminiTask["lastSteeringStatus"];
  readonly lastSteeringError?: string;
  /** The browser lease may acquire a new id on recovery; the archive keeps its original id. */
  readonly runtimeError?: string;
  readonly reconciliation?: { readonly state: "adopted" | "unconfirmed"; readonly reason?: string };
}

export interface WebExistingDraftResult {
  readonly error: "existing_draft";
  readonly providerId: WebProviderId;
  readonly mode: WebExecutionMode;
  readonly profileSlot: number;
  readonly sessionId?: string;
  readonly submissionState: "not_submitted";
  readonly draft: ExistingDraftSummary;
  readonly replaceDraftOption: "--replace-draft";
  readonly nextAction?: WebAskNextAction;
  readonly diagnosticRef?: string;
  readonly runtimeError?: string;
}

export function isWebExistingDraftResult(
  value: WebAskResult | WebExistingDraftResult,
): value is WebExistingDraftResult {
  return !("turn" in value) && value.error === "existing_draft";
}

/** The runtime owns the browser; the common manager owns its logical sessions. */
export interface WebRuntime {
  readonly provider: WebDelegationProvider;
  readonly geminiTasks?: GeminiTaskAdapter;
  /** Reveal and observe the exact owned browser when a human approval is needed. */
  readonly continueAfterApproval?: (
    result: WebAskResult,
    resume: (signal?: AbortSignal) => Promise<WebAskResult>,
  ) => Promise<WebAskResult>;
  close(): Promise<void>;
}

export type WebRuntimeFactory = (request: WebRuntimeRequest) => Promise<WebRuntime>;

export interface WebExecutionOptions {
  readonly config: WebDelegationConfig;
  readonly archive: WebCommandArchive;
  readonly createRuntime?: WebRuntimeFactory;
  readonly signal?: AbortSignal;
  readonly eventDriven?: boolean;
  readonly onActiveTask?: (identity: { taskId: string; sessionId: string }, control: (operation: LiveControlOperation) => Promise<WebTaskControlResult>) => () => void;
  readonly onActiveTurn?: (identity: ActiveTurnIdentity, control: (operation: LiveTurnSteerOperation) => Promise<WebDelegationSteerResult>) => () => void;
  readonly onSessionOwner?: (session: Pick<DelegationSession, "id" | "conversationId" | "conversationUrl">) => void;
  readonly onSubmittedTurn?: (result: WebAskResult) => void;
  readonly claimTask?: (identity: { taskId: string; sessionId: string }) => void;
  readonly listGeminiTasks?: (profileSlot: number) => readonly GeminiTask[];
  readonly now?: () => number;
}

export type WebTaskControlRequest = {
  readonly providerId?: WebProviderId;
  readonly mode?: WebExecutionMode;
  readonly profileSlot: number;
  readonly sessionId: string;
} & (
  { readonly command: "steer"; readonly instruction: string } | { readonly command: "cancel" }
);

function steeringSummary(task: GeminiTask) {
  return {
    ...(task.lastSteeringStatus !== undefined ? { lastSteeringStatus: task.lastSteeringStatus } : {}),
    ...((task.lastSteeringStatus === "unknown" || task.lastSteeringStatus === "not_submitted") && task.lastSteeringError !== undefined ? { lastSteeringError: task.lastSteeringError } : {}),
  };
}

function taskSummary(task: GeminiTask) {
  return {
    taskId: task.taskId, profileSlot: task.profileSlot, status: task.status, updatedAt: task.updatedAt,
    ...(task.parentTaskId !== undefined ? { parentTaskId: task.parentTaskId } : {}),
    ...(task.archiveSessionId !== undefined ? { archiveSessionId: task.archiveSessionId } : {}),
    ...(task.sessionId !== undefined ? { sessionId: task.sessionId } : {}),
    ...(task.conversationId !== undefined ? { conversationId: task.conversationId } : {}),
    ...(task.conversationUrl !== undefined ? { conversationUrl: task.conversationUrl } : {}),
    ...steeringSummary(task),
  };
}

/** Use the adapter's existing metadata parser without acquiring a browser or creating a profile. */
function webTaskDirectory(profileSlot: number): string {
  const profile = new GeminiWebProfileManager().resolve(profileSlot);
  return join(profile.profileRoot, "gemini-tasks", "Profile" + profile.slot);
}

function readWebTasks(profileSlot: number): readonly GeminiTask[] {
  const unavailable = async (): Promise<never> => { throw new Error("Web task listing cannot acquire a browser"); };
  const provider = new GeminiWebChatProvider({ profileSlot, browserHost: {
    acquire: unavailable, release: unavailable, close: unavailable,
  } });
  const tasks = new GeminiTaskAdapter({ provider, profileSlot,
    storageDirectory: webTaskDirectory(profileSlot),
  });
  return tasks.listTasks();
}

export function listWebTasks(profileSlot: number) {
  return { tasks: [...readWebTasks(profileSlot)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(taskSummary) };
}

export function findSavedWebTask(
  profileSlot: number,
  id: string,
  record?: ArchivedDelegationTranscript,
  tasks?: readonly GeminiTask[],
) {
  return findTaskByIdentity(tasks ?? readWebTasks(profileSlot), id, record);
}

function findTaskByIdentity(tasks: readonly GeminiTask[], id: string, record?: ArchivedDelegationTranscript): GeminiTask | undefined {
  const exact = tasks.find(task => task.taskId === id);
  if (exact) return exact;
  const matches = tasks.filter(task => task.sessionId === id || task.archiveSessionId === id
    || (record !== undefined && archiveOwnsTask(record, task)));
  // A logical archive session denotes the latest submitted or unresolved Task.
  // A confirmed pre-submit failure does not supersede its parent. The exact
  // Task ID still identifies the failed attempt.
  const effective = matches.filter(task => !task.parentTaskId || geminiTaskBlocksFollowUp(task)
    || !matches.some(parent => parent.taskId === task.parentTaskId));
  const heads = effective.filter(task => !effective.some(candidate => candidate.parentTaskId === task.taskId));
  if (heads.length > 1 || (matches.length > 0 && heads.length === 0)) {
    throw new WebAskRefusal("unknown_session", "Gemini Task session id is ambiguous; choose the exact task id", "session_lookup");
  }
  return heads[0];
}

/** Resolve the exact task in the selected profile; a session id is only an alias for its current record. */
function resolveTaskId(tasks: GeminiTaskAdapter, sessionId: string, profileSlot: number): string {
  const task = findTaskByIdentity(tasks.listTasks().filter(task => task.profileSlot === profileSlot), sessionId);
  if (!task) throw new CliRefusalError("Gemini Task was not found in profile " + profileSlot);
  return task.taskId;
}

export type WebTaskControlResult = ReturnType<typeof taskSummary> & { confirmed: boolean; steeringCount?: number; runtimeError?: string };

async function controlGeminiTask(adapter: GeminiTaskAdapter, taskId: string, operation: LiveControlOperation): Promise<WebTaskControlResult> {
  if (operation.command === "steer") {
    let task: GeminiTask;
    try {
      task = await adapter.steerTask(taskId, operation.instruction, operation.steeringId);
    } catch (error) {
      // Only the receipt for this dispatch can turn an exception into a
      // steering result. Never attribute an older failure to it.
      const saved = adapter.listTasks().find(candidate => candidate.taskId === taskId);
      if (!saved || saved.lastSteeringId !== operation.steeringId
        || (saved.lastSteeringStatus !== "unknown" && saved.lastSteeringStatus !== "not_submitted")) throw error;
      task = saved;
    }
    return { ...taskSummary(task), confirmed: task.lastSteeringStatus === "accepted", steeringCount: task.steeringCount };
  }
  const task = await adapter.cancelTask(taskId);
  return { ...taskSummary(task), confirmed: task.status === "cancelled" };
}

/** One explicit control operation on an existing recoverable task, never another submission. */
export async function runWebTaskControl(request: WebTaskControlRequest, createRuntime?: WebRuntimeFactory,
  recovery?: { readonly config: WebDelegationConfig; readonly archive: WebCommandArchive }) {
  if (!createRuntime) throw Error("Web broker runtime is required");
  const runtime = await createRuntime({ providerId: "gemini", mode: "task", profileSlot: request.profileSlot });
  let result: WebTaskControlResult | undefined;
  let runtimeError: string | undefined;
  try {
    if (runtime.provider.id !== "gemini" || !runtime.geminiTasks) throw new Error("Gemini Task runtime is unavailable");
    const adapter = runtime.geminiTasks;
    const taskId = resolveTaskId(adapter, request.sessionId, request.profileSlot);
    let recovered: Awaited<ReturnType<typeof executeGeminiTaskAsk>> | undefined;
    const saved = adapter.listTasks().find(task => task.taskId === taskId);
    if (request.command === "cancel" && recovery && (saved?.status === "running" || saved?.status === "waiting_approval")) {
      // The broker routed live owners to their existing control lease. Without
      // one, project the same read-only empty-stdin recovery into the archive
      // before attempting a Stop. A finished task must not be cancelled.
      recovered = await executeGeminiTaskAsk(adapter, {
        providerId: "gemini", mode: "task", profileSlot: request.profileSlot, sessionId: taskId, prompt: "",
      }, recovery.archive, async () => {}, recovery.config, false, undefined, undefined, true);
    }
    result = await controlGeminiTask(adapter, taskId, request.command === "steer"
      ? { command: "steer", instruction: request.instruction, steeringId: randomUUID() }
      : { command: "cancel" });
    if (request.command === "steer" && recovery && saved) {
      // An orphaned control has no ask observer to project the newly acquired
      // route. Repair only the owned existing turn; do not infer its outcome.
      try {
        const task = adapter.listTasks().find(candidate => candidate.taskId === taskId);
        const record = recovery.archive.read(saved.archiveSessionId ?? saved.sessionId ?? saved.taskId);
        if (task && record) syncTaskArchive(record, task, recovery.archive);
      } catch (error) {
        runtimeError = "Task transcript synchronization: " + (error instanceof Error ? error.message : String(error));
      }
    }
    if (recovered && recovered.result.turn.status !== result.status) {
      // A confirmed Stop changes the same Task after the initial recovery.
      // Project that transition through the existing resume path as well.
      await recovered.resume();
    }
  } finally {
    try { await runtime.close(); }
    catch (error) {
      // Do not erase a successful control receipt or mask an uncertain operation error.
      const detail = error instanceof Error ? error.message : String(error);
      runtimeError = runtimeError ? runtimeError + "; close: " + detail : detail;
    }
  }
  return { ...result!, ...(runtimeError !== undefined ? { runtimeError } : {}) };
}

export function loadWebDelegationConfig(paths: Pick<ProductPaths, "configRoot"> = resolveProductPaths()): WebDelegationConfig {
  return readWebDelegationConfig(join(paths.configRoot, "web-delegation.json"));
}

export function requireWebElectronMain(providerId: WebProviderId): void {
  if (!process.versions.electron || process.type !== "browser") {
    throw new Error("Web runtime is unavailable for " + providerId + " outside an Electron main process. "
      + "Run the regular tela web CLI to connect to its profile broker. "
      + "An installed CLI needs a supported Electron runtime entrypoint.");
  }
}

/** Login setup owns a distinct, interactive Electron invocation, not a Web job. */
export async function launchWebProfileSetup(executable: string, entrypoint: string, args: readonly string[]): Promise<number> {
  const child = spawn(executable, [entrypoint, ...args], { stdio: "inherit" });
  const interrupt = () => child.kill("SIGINT");
  const terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : 1)));
    });
  } finally { process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", terminate); }
}

function chatGptEffort(value: string | undefined): ChatGptWebEffort | undefined {
  if (value === undefined) return undefined;
  const effort = CHATGPT_WEB_EFFORTS.find(candidate => candidate === value);
  if (!effort) throw new CliRefusalError("ChatGPT --effort must be one of " + CHATGPT_WEB_EFFORTS.join(", "));
  return effort;
}

/** Adapt the production page-automation lease to Slice 4A's explicit semantic capability. */
export function withChatGptSurfaceDriver(host: BrowserHost): BrowserHost {
  return {
    async acquire(input) {
      const lease = await host.acquire(input);
      if (lease.capability(CHATGPT_SURFACE_DRIVER)) return lease;
      const page = lease.capability(BROWSER_PAGE_AUTOMATION);
      if (!page) {
        await host.release(lease.leaseId);
        throw new Error("ChatGPT browser surface does not expose page automation");
      }
      const driver = new ChatGptDomSurfaceDriver(page);
      return Object.freeze({
        ...lease,
        capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined {
          return capability.key === CHATGPT_SURFACE_DRIVER.key ? driver as T : lease.capability(capability);
        },
      });
    },
    release: id => host.release(id),
    close: () => host.close(),
  };
}

type RevealableHost = Awaited<ReturnType<typeof createElectronMainProcessBrowserHost>>;

export function approvalContinuation(host: BrowserHost, providerId: WebProviderId, progress = (message: string) => console.error(message), jobSignal?: AbortSignal): NonNullable<WebRuntime["continueAfterApproval"]> {
  return async (initial, resume) => {
    // Both production hosts are ControlledBrowserHosts. The session owns an
    // exact task ID; never reveal an unrelated profile window.
    const physical = host as Partial<RevealableHost>;
    if (!physical.listSurfaces || !physical.selectedSurfaceLease || !physical.revealSurface) {
      throw new Error("The browser runtime cannot reveal the pending approval");
    }
    const browserSessionId = initial.runtimeSessionId ?? initial.session.id;
    const taskId = providerId === "gemini" || providerId === "claude" ? providerId + "-web-" + browserSessionId : browserSessionId;
    const surfaces = physical.listSurfaces().filter(surface => surface.taskId === taskId);
    if (surfaces.length !== 1) throw new Error("The pending approval browser is not uniquely owned");
    const id = surfaces[0]!.id;
    const lease = physical.selectedSurfaceLease(id);
    const page = lease.capability(BROWSER_PAGE_AUTOMATION);
    if (!page) throw new Error("The pending approval browser cannot observe changes");
    // Work surfaces block owner input by default; the owner must be able to
    // answer the card in the revealed window. Protection resumes afterwards.
    const inspection = lease.capability(BROWSER_INSPECTION_INPUT);
    // Only Gemini Task has a durable submitted-turn checkpoint that can be
    // reopened after exit. Closing its manual approval view suspends local
    // observation, not the provider task or its pending authorization.
    const maySuspend = providerId === "gemini" && initial.taskId !== undefined
      && !!(initial.session.conversationUrl || initial.session.conversationId);
    const suspension = new AbortController();
    const signal = jobSignal ? AbortSignal.any([jobSignal, suspension.signal]) : suspension.signal;
    const detach = maySuspend
      ? lease.capability(BROWSER_USER_HIDE)?.onUserHide(() => suspension.abort()) : undefined;
    inspection?.setInteractive(true);
    let result = initial;
    try {
      await physical.revealSurface(id);
      progress(JSON.stringify({ status: "waiting_approval", sessionId: initial.session.id,
        ...(initial.taskId !== undefined ? { taskId: initial.taskId } : {}),
        turnId: initial.turn.id,
        ...(initial.turn.pendingApproval !== undefined ? { pendingApproval: initial.turn.pendingApproval } : {}),
        guidance: detach
          ? "Review the request in the opened browser, or close it to suspend observation. Resume the same Task with web ask --session."
          : "Review the request in the opened browser. The same turn will resume after your decision." }));
      while (result.turn.status === "waiting_approval" && !result.observationError) {
        signal.throwIfAborted();
        const revision = await page.mutationRevision(signal);
        result = await resume(signal);
        if (result.turn.status === "waiting_approval" && !result.observationError) await page.waitForDomMutation(revision, signal);
      }
      return result;
    } catch (error) {
      if (signal.aborted) return result;
      throw error;
    } finally {
      detach?.();
      inspection?.setInteractive(false);
    }
  };
}

/** One short preparation/input boundary per profile, never held during generation. */
export class ProfileInputGate {
  private tail: Promise<void> = Promise.resolve();
  private readonly context = new AsyncLocalStorage<{ active: boolean; preparations: Map<object, Promise<() => Promise<void>>> }>();

  async prepare(input: { acquire(): Promise<() => Promise<void>> } | undefined): Promise<void> {
    const owner = this.context.getStore();
    if (!input || !owner?.active) return;
    let prepared = owner.preparations.get(input);
    if (!prepared) {
      prepared = input.acquire();
      owner.preparations.set(input, prepared);
    }
    await prepared;
  }

  async run<T>(action: () => T | Promise<T>): Promise<T> {
    if (this.context.getStore()?.active) return action();
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => { release = resolve; });
    await waitOutsideRendererBudget(() => previous);
    const owner = { active: true, preparations: new Map<object, Promise<() => Promise<void>>>() };
    try { return await this.context.run(owner, action); }
    finally {
      owner.active = false;
      try {
        await Promise.allSettled([...owner.preparations.values()].map(async prepared => { await (await prepared)(); }));
      } finally { release(); }
    }
  }
}

const mutationMethods = new Set(["pointerMove", "pointerClick", "typeFocusedEditable", "insertFocusedText", "pressKey",
  "pressPrimaryShortcut", "clearFocusedEditable", "setFileInputFiles", "setFileChooserFiles"]);

export function jobHost(host: RevealableHost, gate: ProfileInputGate, signal?: AbortSignal): BrowserHost {
  const leases = new Map<string, BrowserSurfaceLease>();
  return {
    async acquire(input) {
      signal?.throwIfAborted();
      const lease = await host.acquire(input);
      leases.set(lease.leaseId, lease);
      const page = lease.capability(BROWSER_PAGE_AUTOMATION);
      const preparation = lease.capability(BROWSER_INPUT_PREPARATION);
      const guarded = page && new Proxy(page, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const signalIndex = key === "evaluate" || key === "setFileInputFiles" || key === "setFileChooserFiles" || key === "waitForReadOnlyTransition" ? 2
              : key === "clearFocusedEditable" || key === "mutationRevision" ? 0 : 1;
            const invoke = async () => {
              signal?.throwIfAborted();
              await gate.prepare(preparation);
              signal?.throwIfAborted();
              if (signal) {
                const own = args[signalIndex] as AbortSignal | undefined;
                args[signalIndex] = own ? AbortSignal.any([own, signal]) : signal;
              }
              return Reflect.apply(value, target, args);
            };
            return mutationMethods.has(String(key)) || (key === "evaluate" && args[3] !== undefined) ? gate.run(invoke) : invoke();
          };
        },
      }) as BrowserPageAutomation | undefined;
      return Object.freeze({ ...lease, capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined {
        return capability.key === BROWSER_PAGE_AUTOMATION.key ? guarded as T : lease.capability(capability);
      } });
    },
    async release(id) {
      if (!leases.has(id)) throw Error("Web job does not own this surface");
      await host.release(id); leases.delete(id);
    },
    async close() {
      await Promise.all([...leases.keys()].map(async id => { await host.release(id); leases.delete(id); }));
    },
  };
}

/** Hold the gate across model/connector preparation through accepted Send. */
export function serializeProviderPreparation<T extends WebDelegationProvider>(provider: T, gate: ProfileInputGate): T {
  const names = ["getCapabilities", "openSession", "discoverModels", "submitTurn", "steerTask", "steerTurn", "cancelTurn", "approvePendingToolCall", "renameCreatedConversation", "cleanupConversation"];
  return new Proxy(provider, {
    get(object, key) {
      const value = Reflect.get(object, key);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => names.includes(String(key))
        ? gate.run(() => Reflect.apply(value, object, args)) : Reflect.apply(value, object, args);
    },
  });
}

export function serializeWebPreparation(runtime: WebRuntime, gate: ProfileInputGate): WebRuntime {
  return { ...runtime, provider: serializeProviderPreparation(runtime.provider, gate) };
}

export function resolveWebProfile(providerId: WebProviderId, slot: number) {
  switch (providerId) {
    case "chatgpt": return { ...resolveChatGptTelaBrowserProfile({ slot }), entrypoint: CHATGPT_SAVED_CHAT_URL, partition: undefined };
    case "gemini": return new GeminiWebProfileManager().resolve(slot);
    case "claude": return resolveClaudeWebProfile({ slot });
    case "ai-studio": return resolveAiStudioWebProfile({ slot });
  }
}

export async function createProfileWebHost(providerId: WebProviderId, slot: number, mainRuntime: Pick<typeof import("electron"), "app" | "BrowserWindow"> & Partial<Pick<typeof import("electron"), "screen">>, timing?: InputTiming) {
  const profile = resolveWebProfile(providerId, slot);
  const { app, BrowserWindow } = mainRuntime;
  return createElectronMainProcessBrowserHost({
    profileId: profile.profileId, userDataDir: profile.userDataDir, ...(timing ? { timing } : {}),
    ...(profile.partition ? { partition: profile.partition } : {}),
    window: { title: "Tela " + providerId, width: 1280, height: 900, minWidth: 800, minHeight: 600 },
    loadRuntime: async () => ({ app, BrowserWindow, screen: mainRuntime.screen } as unknown as ElectronMainRuntimeLike),
  });
}

/** Explicit main-process composition; no automatic provider or executable fallback. */
export async function createElectronWebRuntime(
  request: WebRuntimeRequest,
  shared: { host: RevealableHost; input: ProfileInputGate; progress?: (message: string) => void; signal?: AbortSignal },
): Promise<WebRuntime> {
  requireWebElectronMain(request.providerId);
  if (request.providerId === "chatgpt" && request.mode !== "chat") {
    throw new CliRefusalError("ChatGPT independent Web runtime supports chat mode only");
  }
  const effort = request.providerId === "chatgpt" ? chatGptEffort(request.effort) : undefined;
  const physical = shared.host;
  const host = jobHost(physical, shared.input, shared.signal);
  if (request.providerId === "claude") {
    if (request.mode !== "chat" || request.effort !== undefined) throw new CliRefusalError("Claude supports chat mode, model and connector selection only");
    const profile = resolveClaudeWebProfile({ slot: request.profileSlot });
    ensureClaudeUserDataDirectory(profile);
    try {
      const provider = new ClaudeWebProvider({ browserHost: host, profileSlot: profile.slot, profileUserDataDir: profile.userDataDir,
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(request.connector !== undefined ? { connectorName: request.connector } : {}) });
      return { provider, continueAfterApproval: approvalContinuation(physical, "claude", shared?.progress, shared?.signal), close: () => host.close() };
    } catch (error) { await host.close(); throw error; }
  }
  if (request.providerId === "ai-studio") {
    if (request.mode !== "playground" || request.connector !== undefined || request.effort !== undefined) {
      throw new CliRefusalError("AI Studio supports playground mode and model selection only");
    }
    const profile = resolveAiStudioWebProfile({ slot: request.profileSlot });
    ensureAiStudioUserDataDirectory(profile);
    try {
      const provider = new AiStudioWebProvider({ browserHost: host, profileSlot: profile.slot, profileUserDataDir: profile.userDataDir,
        ...(request.model !== undefined ? { model: request.model } : {}) });
      return { provider, close: () => host.close() };
    } catch (error) { await host.close(); throw error; }
  }
  if (request.providerId === "gemini") {
    const profiles = new GeminiWebProfileManager();
    const profile = profiles.resolve(request.profileSlot);
    profiles.ensureUserDataDirectory(profile);
    try {
      const runtime = createGeminiWebRuntime({
        profile, browserHost: host,
        wrapProvider: (provider: GeminiWebChatProvider) => serializeProviderPreparation(provider, shared.input),
        approvalPolicy: request.approvalAutomation === "full_access" ? "always" : "off",
        ...(request.connector !== undefined ? { connectorName: request.connector } : {}),
        // Task creation supplies its selection explicitly; steering must not reopen its picker.
        ...(request.mode === "chat" && request.model ? { model: request.model } : {}),
        ...(request.mode === "chat" && request.effort ? { effort: request.effort } : {}),
      });
      return { provider: runtime.provider, geminiTasks: runtime.tasks,
        continueAfterApproval: approvalContinuation(physical, "gemini", shared?.progress, shared?.signal), close: () => runtime.close() };
    } catch (error) { await host.close(); throw error; }
  }
  const profile = resolveChatGptTelaBrowserProfile({ slot: request.profileSlot });
  if (!readChatGptTelaAccountBinding(profile)) {
    throw new CliRefusalError(profile.profileId + " has no verified account binding; complete ChatGPT profile setup first");
  }
  try {
    let accountFingerprint: string;
    const probeId = randomUUID();
    const probe = await host.acquire({ taskId: "chatgpt-tela-account-observation", epochId: probeId });
    try {
      await probe.navigate(CHATGPT_SAVED_CHAT_URL);
      const identity = await observeChatGptAccountIdentity(probe);
      assertChatGptTelaAccountBinding(profile, identity.accountFingerprint);
      accountFingerprint = identity.accountFingerprint;
    } finally { await host.release(probe.leaseId); }
    return {
      provider: new ChatGptWebDelegationAdapter({
        browserHost: withChatGptSurfaceDriver(host), profileSlot: profile.slot,
        profileUserDataDir: profile.userDataDir, accountFingerprint,
        approvalAutomationMode: request.approvalAutomation ?? "off",
        ...(request.replaceDraft === true ? { replaceDraft: true } : {}),
        ...(request.model !== undefined ? { modelId: request.model } : {}),
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        ...(request.connector !== undefined ? { connectorName: request.connector } : {}),
      }),
      continueAfterApproval: approvalContinuation(physical, "chatgpt", shared?.progress, shared?.signal),
      close: () => host.close(),
    };
  } catch (error) {
    await host.close();
    throw error;
  }
}

function orchestrator(runtime: WebRuntime, request: WebRuntimeRequest, options: WebExecutionOptions): WebDelegationOrchestrator {
  if (runtime.provider.id !== request.providerId) throw new Error("Web runtime returned a different provider");
  return new WebDelegationOrchestrator({
    manager: new WebDelegationManager([runtime.provider]), profileSlot: request.profileSlot,
    config: options.config, archive: options.archive, ...(options.onSessionOwner ? { onSessionOwner: options.onSessionOwner } : {}),
    ...(options.onSubmittedTurn ? { onSubmittedTurn: options.onSubmittedTurn } : {}), ...(options.eventDriven === undefined ? {} : { eventDriven: options.eventDriven }),
    ...(options.onActiveTurn ? {
      onActiveTurn: (identity, steer) => options.onActiveTurn!(identity, operation => steer({
        instruction: operation.instruction,
        operationId: operation.operationId,
      })),
    } : {}),
  });
}

export async function runWebModels(request: WebModelsRequest, options: WebExecutionOptions) {
  if (!options.createRuntime) throw Error("Web broker runtime is required");
  const runtime = await options.createRuntime(request);
  try {
    const models = await orchestrator(runtime, request, options).listModels(request);
    return { ...request, models };
  } finally { await runtime.close(); }
}

function cleanupSummary(candidate: ReturnType<typeof remoteCleanupCandidates>[number]) {
  return { sessionId: candidate.record.session.id, conversationId: candidate.record.session.conversationId!,
    lastActivityAt: candidate.lastActivityAt, reason: candidate.reason };
}

// Older Gemini archives retain input sizes while the Task store retains
// confirmed instructions. Join them read-only, preserving the archive CAS token.
function cleanupInputs(request: WebCleanupRequest, archive: WebCommandArchive,
  listTasks: (slot: number) => readonly GeminiTask[] = readWebTasks) {
  const originals = archive.list({ readOnly: true });
  if (request.providerId !== "gemini") return { records: originals, originals, protection: undefined };
  const tasks = listTasks(request.profileSlot);
  const byTurn = new Map(tasks.filter(task => task.steeringCount).map(task => [task.turn?.id, task]));
  const records = originals.map(record => {
    if (record.session.providerId !== "gemini" || record.session.mode !== "task") return record;
    const turns = record.turns.map(turn => {
      if (!turn.steeringInputBytes || turn.steeringProofs) return turn;
      const task = byTurn.get(turn.id);
      if (!task || !archiveOwnsTask(record, task) || task.steeringInputBytes !== turn.steeringInputBytes) return turn;
      const steeringProofs = taskSteeringProofs(task);
      return steeringProofs ? { ...turn, steeringProofs, steeringCount: task.steeringCount } : turn;
    });
    return turns.some((turn, i) => turn !== record.turns[i]) ? { ...record, turns } : record;
  });
  return { records, originals, protection: { isProtected: (record: ArchivedDelegationTranscript) => isGeminiTaskGroupProtected(record, tasks) } };
}

export function planWebCleanup(
  request: WebCleanupRequest,
  archive: WebCommandArchive,
  options?: { readonly listGeminiTasks?: (profileSlot: number) => readonly GeminiTask[]; readonly now?: () => number },
) {
  if (!isRemoteCleanupSupportedProvider(request.providerId)) {
    return { ...request, dryRun: true, limit: REMOTE_CLEANUP_LIMIT, supported: false as const, candidates: [] };
  }
  const { records, protection } = cleanupInputs(request, archive, options?.listGeminiTasks);
  const nowMs = (options?.now ?? Date.now)();
  const plan = partitionRemoteCleanupCandidates(records, request.providerId, request.profileSlot, nowMs, protection);
  const deferred = plan.deferred
    .map(item => ({ ...cleanupSummary(item), unprovenCount: item.unprovenCount, lastAttemptAt: item.lastAttemptAt, deferredUntil: item.deferredUntil }));
  const manualReview = plan.manualReview
    .map(item => ({ ...cleanupSummary(item), unprovenCount: item.unprovenCount, lastAttemptAt: item.lastAttemptAt, manualReviewAt: item.manualReviewAt }));
  return { ...request, dryRun: true, limit: REMOTE_CLEANUP_LIMIT,
    candidates: plan.candidates.map(cleanupSummary),
    ...(deferred.length ? { deferred } : {}),
    ...(manualReview.length ? { manualReview } : {}) };
}

/** Explicit and automatic cleanup share the same remote mutation boundary.
 * The broker reserves the entire profile; each candidate also gets a fresh
 * archive/alias check immediately before the adapter's consequential input. */
export async function runWebCleanup(request: WebCleanupRequest, options: WebExecutionOptions) {
  if (!isRemoteCleanupSupportedProvider(request.providerId)) {
    return { ...request, limit: REMOTE_CLEANUP_LIMIT, supported: false as const, results: [] };
  }
  const now = options.now ?? Date.now;
  const selectCandidates = () => {
    const { records, originals, protection } = cleanupInputs(request, options.archive, options.listGeminiTasks);
    return remoteCleanupCandidates(records, request.providerId, request.profileSlot, now(), protection)
      .map(candidate => ({ ...candidate, original: originals[records.indexOf(candidate.record)]! }));
  };
  const candidates = selectCandidates();
  const results: Array<ReturnType<typeof cleanupSummary> & { status: string; remoteOutcome?: string; manualReviewAt?: string }> = [];
  if (!candidates.length) return { ...request, limit: REMOTE_CLEANUP_LIMIT, results };
  if (!options.createRuntime) throw Error("Web broker runtime is required");
  const runtime = await options.createRuntime({ ...request, mode: "chat" });
  try {
    if (runtime.provider.id !== request.providerId) throw Error("Web runtime returned a different provider");
    if (!runtime.provider.cleanupConversation) return { ...request, limit: REMOTE_CLEANUP_LIMIT, supported: false as const, results: [] };
    for (const candidate of candidates) {
      options.signal?.throwIfAborted();
      let record = candidate.record;
      if (record !== candidate.original) {
        try { record = options.archive.save(record, candidate.original); }
        catch { results.push({ ...cleanupSummary(candidate), status: "archive_changed" }); continue; }
      }
      const stillCurrent = () => selectCandidates()
        .some(item => item.record.session.id === record.session.id && JSON.stringify(item.original) === JSON.stringify(record));
      if (!stillCurrent()) { results.push({ ...cleanupSummary(candidate), status: "archive_changed" }); continue; }
      try {
        const status = await runtime.provider.cleanupConversation(record, stillCurrent, options.signal);
        if (status === "deleted" || status === "already_missing" || status === "user_continued") {
          try {
            if (status === "user_continued") options.archive.release(record);
            else {
              const deleted = options.archive.markRemoteDeleted(record);
              if (record.session.providerId === "gemini") runtime.geminiTasks?.markRemoteDeleted(record, deleted.session.remoteDeletedAt!);
            }
          }
          catch { results.push({ ...cleanupSummary(candidate), status: "archive_changed", remoteOutcome: status }); continue; }
        }
        if (status === "unproven") {
          let updated;
          try { updated = options.archive.recordRemoteCleanupUnproven(record, now()); }
          catch { results.push({ ...cleanupSummary(candidate), status: "archive_changed", remoteOutcome: status }); continue; }
          results.push({ ...cleanupSummary(candidate), status,
            ...(updated.session.remoteCleanup?.manualReviewAt ? { manualReviewAt: updated.session.remoteCleanup.manualReviewAt } : {}) });
          continue;
        }
        results.push({ ...cleanupSummary(candidate), status });
      } catch {
        options.signal?.throwIfAborted();
        results.push({ ...cleanupSummary(candidate), status: "unproven" });
      }
    }
    return { ...request, limit: REMOTE_CLEANUP_LIMIT, results };
  } finally { await runtime.close(); }
}

function taskTurnId(task: GeminiTask): string {
  return task.turn?.id ?? (task.failure?.submissionState === "not_submitted" ? "not-submitted:" : "unconfirmed:") + task.taskId;
}

function archiveOwnsTask(record: ArchivedDelegationTranscript, task: GeminiTask): boolean {
  return record.session.providerId === "gemini" && record.session.mode === "task"
    && record.session.profileSlot === task.profileSlot
    && (record.session.accountFingerprint === undefined || task.accountFingerprint === undefined
      || record.session.accountFingerprint === task.accountFingerprint)
    && (record.session.conversationId !== undefined && task.conversationId !== undefined
      ? record.session.conversationId === task.conversationId
      : record.session.conversationUrl !== undefined
        ? record.session.conversationUrl === task.conversationUrl
        : record.session.conversationId === undefined)
    && (task.archiveSessionId === undefined || task.archiveSessionId === record.session.id)
    && (record.turns.some(turn => turn.id === taskTurnId(task) && turn.prompt === task.prompt)
      || (task.archiveSessionId === record.session.id && !record.turns.some(turn => turn.id === taskTurnId(task))));
}

type InheritedGeminiConnector = { readonly taskId: string; readonly connector: string };

function verifiedParentConnector(parent: GeminiTask, previous?: ArchivedDelegationTranscript): string | undefined {
  const connector = parent.turn?.selectedConnector?.trim();
  if (!connector || !hasGeminiTaskConversation(parent) || parent.accountFingerprint === undefined) return undefined;
  if (previous) {
    if (!archiveOwnsTask(previous, parent) || previous.session.accountFingerprint !== parent.accountFingerprint) return undefined;
    if (previous.session.conversationId !== undefined && parent.conversationId !== undefined
      && previous.session.conversationId !== parent.conversationId) return undefined;
    if (previous.session.conversationUrl !== undefined && parent.conversationUrl !== undefined
      && previous.session.conversationUrl !== parent.conversationUrl) return undefined;
  }
  return connector;
}

function resolveInheritedGeminiTaskConnector(
  tasks: readonly GeminiTask[],
  profileSlot: number,
  sessionId: string,
  archive: WebCommandArchive,
): InheritedGeminiConnector | undefined {
  const slotTasks = tasks.filter(candidate => candidate.profileSlot === profileSlot);
  const exact = archive.read(sessionId);
  const selected = findTaskByIdentity(slotTasks, sessionId, exact);
  if (!selected) return undefined;
  if (exact && !archiveOwnsTask(exact, selected)) {
    throw new WebAskRefusal("target_mismatch", "Archived session does not match the Gemini Task owner", "session_admission");
  }
  const records = exact ? [exact] : archive.list().filter(record => archiveOwnsTask(record, selected));
  if (records.length > 1) {
    throw new WebAskRefusal("unknown_session", "Gemini Task has ambiguous archived sessions", "session_lookup");
  }
  const previous = records[0];
  if (previous?.session.status === "closed") {
    throw new WebAskRefusal("session_closed", "Delegation conversation is closed", "session_admission");
  }
  if (selected.status !== "completed" && selected.status !== "running" && selected.status !== "waiting_approval") return undefined;
  if (slotTasks.some(candidate => candidate.parentTaskId === selected.taskId && geminiTaskBlocksFollowUp(candidate))) return undefined;
  const connector = verifiedParentConnector(selected, previous);
  return connector !== undefined ? { taskId: selected.taskId, connector } : undefined;
}

/** Repair only the matching persisted turn and missing route. A cached final
 * answer, later sibling turns and their session activity remain authoritative. */
function syncTaskArchive(record: ArchivedDelegationTranscript, task: GeminiTask, archive: WebCommandArchive): ArchivedDelegationTranscript {
  if (!archiveOwnsTask(record, task) || record.session.status === "closed") return record;
  const saved = record.turns.find(turn => turn.id === taskTurnId(task) && turn.prompt === task.prompt);
  if (!saved) return record;
  const { session } = record;
  const conversationId = session.conversationId ?? task.conversationId;
  const conversationUrl = session.conversationUrl ?? task.conversationUrl;
  const clearWarning = saved.error === GEMINI_TASK_RECOVERY_WARNING && hasGeminiTaskConversation(task);
  const steeringInputBytes = Math.max(saved.steeringInputBytes ?? 0, task.steeringInputBytes ?? 0);
  const updateBytes = steeringInputBytes > (saved.steeringInputBytes ?? 0);
  if (!clearWarning && !updateBytes && conversationId === session.conversationId && conversationUrl === session.conversationUrl) return record;
  const { error, ...rest } = saved;
  const turn = { ...rest, ...(!clearWarning && error !== undefined ? { error } : {}),
    ...(updateBytes ? { steeringInputBytes } : {}) };
  const turns = record.turns.map(item => item === saved ? turn : item);
  return archive.save({ session: { ...session,
    ...(conversationId !== undefined ? { conversationId } : {}), ...(conversationUrl !== undefined ? { conversationUrl } : {}),
    usage: cumulativeConversationUsage(turns, record) }, turns,
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(record.reasoningEffort !== undefined ? { reasoningEffort: record.reasoningEffort } : {}) });
}

function projectTaskTurn(task: GeminiTaskSnapshot, sessionId: string): DelegationTurn {
  const error = geminiTaskError(task);
  const steeringProofs = taskSteeringProofs(task);
  const connectorBodyFingerprint = task.failure === undefined && task.turn !== undefined
    ? geminiConnectorBodyFingerprint(task.turn.selectedConnector, task.prompt) : undefined;
  return { id: taskTurnId(task), sessionId,
    status: task.status === "starting" || task.status === "interrupted" ? "failed" : task.status,
    prompt: task.prompt, createdAt: task.turn?.createdAt ?? task.createdAt, updatedAt: task.updatedAt,
    ...(task.steeringInputBytes !== undefined ? { steeringInputBytes: task.steeringInputBytes } : {}),
    ...(steeringProofs ? { steeringProofs, steeringCount: task.steeringCount } : {}),
    ...(task.failure === undefined && task.turn !== undefined ? { submissionState: "submitted" as const } : {}),
    ...(connectorBodyFingerprint ? { connectorBodyFingerprint } : {}),
    ...(task.turn?.modelObservation ? { modelObservation: task.turn.modelObservation } : {}),
    ...(task.pendingApproval !== undefined ? { pendingApproval: task.pendingApproval } : {}),
    ...(task.status === "completed" && task.answer !== undefined ? { answer: task.answer } : {}), ...(error !== undefined ? { error } : {}),
    ...(task.failure ? { ...task.failure, failure: task.failure } : {}),
    ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : task.failure?.submissionState === "not_submitted" ? { completedAt: task.updatedAt } : {}) };
}

function applyTaskFallback(result: WebAskResult, config: WebDelegationConfig, archive: WebCommandArchive,
  mayAssessAutomaticTransition: boolean): WebAskResult {
  const failure = result.turn.failure;
  if (!failure?.quotaExhausted || failure.code !== "quota_exhausted") return result;
  const mode = config.fallback.mode;
  const action = mode === "ask-first" ? "user_approval_required" as const
    : failure.submissionState !== "not_submitted" ? "blocked_by_submission" as const
      : mayAssessAutomaticTransition ? "no_candidates" as const : "blocked_by_session_owner" as const;
  const fallback = Object.freeze({ mode, action, candidates: Object.freeze([] as WebProviderId[]) });
  const updatedFailure = Object.freeze({ ...failure, fallback });
  const turn: DelegationTurn = Object.freeze({ ...result.turn, ...updatedFailure, failure: updatedFailure, fallback });
  try {
    const turns = [...(result.transcript?.turns ?? []).filter(item => item.id !== turn.id), turn];
    const transcript = archive.save({ session: result.session, turns,
      ...(result.transcript?.model !== undefined ? { model: result.transcript.model } : {}),
      ...(result.transcript?.reasoningEffort !== undefined ? { reasoningEffort: result.transcript.reasoningEffort } : {}) });
    return { ...result, ...updatedFailure, failure: updatedFailure, fallback, turn, transcript };
  } catch (error) {
    return { ...result, ...updatedFailure, failure: updatedFailure, fallback, turn,
      archiveError: error instanceof Error ? error.message : String(error) };
  }
}

/** Use the Task adapter as the only submit/restore owner. The archive is a projection, not a second sender. */
async function executeGeminiTaskAsk(adapter: GeminiTaskAdapter, request: WebAskRequest, archive: WebCommandArchive,
  onActive: (taskId: string, sessionId: string) => Promise<void>, config: WebDelegationConfig, eventDriven = false, jobSignal?: AbortSignal,
  claimTask?: WebExecutionOptions["claimTask"], recoveryOnly = false, onSubmittedTurn?: WebExecutionOptions["onSubmittedTurn"],
  inheritedConnector?: InheritedGeminiConnector) {
  let task!: GeminiTaskSnapshot;
  let previous: ArchivedDelegationTranscript | undefined;
  let observationError: string | undefined;
  let parent: GeminiTask | undefined;
  let predecessor: DelegationSession | undefined;
  let rotationReason: string | undefined;
  if (request.sessionId !== undefined) {
    const exact = archive.read(request.sessionId);
    const tasks = adapter.listTasks().filter(candidate => candidate.profileSlot === request.profileSlot);
    const selected = findTaskByIdentity(tasks, request.sessionId, exact);
    if (!selected) throw new WebAskRefusal("unknown_session", "Gemini Task session is missing or ambiguous; choose an existing task id. No prompt was sent.", "session_lookup");
    task = selected;
    if (exact && !archiveOwnsTask(exact, task)) throw new WebAskRefusal("target_mismatch", "Archived session does not match the Gemini Task owner", "session_admission");
    const records = exact ? [exact] : archive.list().filter(record => archiveOwnsTask(record, task));
    if (records.length > 1) throw new WebAskRefusal("unknown_session", "Gemini Task has ambiguous archived sessions", "session_lookup");
    previous = records[0];
    if (!request.rotate && previous?.session.status === "closed") throw new WebAskRefusal("session_closed", "Delegation conversation is closed", "session_admission");
    if (request.rotate) {
      if (unresolvedGeminiTask(task)
        || tasks.some(candidate => candidate.taskId !== task.taskId && unresolvedGeminiTask(candidate)
          && (candidate.archiveSessionId !== undefined && candidate.archiveSessionId === (previous?.session.id ?? task.archiveSessionId)
            || previous !== undefined && archiveOwnsTask(previous, candidate)))
        || previous?.turns.some(unresolvedDelegationTurn)) {
        throw new WebAskRefusal("unresolved_turn", "Conversation has an unresolved Gemini Task; recover it before rotating", "session_admission");
      }
      predecessor = previous?.session ?? {
        id: task.archiveSessionId ?? task.sessionId ?? task.taskId, providerId: "gemini", mode: "task",
        profileSlot: task.profileSlot, status: "ready", createdAt: task.createdAt, updatedAt: task.updatedAt,
        ...(task.conversationId !== undefined ? { conversationId: task.conversationId } : {}),
        ...(task.conversationUrl !== undefined ? { conversationUrl: task.conversationUrl } : {}),
      };
      const reason = conversationPolicy(predecessor, previous?.turns ?? [], false, config.conversationPolicy.idleDays).reason;
      rotationReason = reason === "provider_context_limit" || reason === "idle_expired" ? reason : "caller_requested";
      previous = undefined;
    } else if (request.followUp) {
      // A persisted running/approval state may belong to an ask whose owner has
      // exited. The broker's live job/lease check runs before this point; with
      // no live owner, use the same read-only Task recovery as empty stdin.
      // A still-active provider turn remains ineligible for another Send.
      if (task.status === "starting" || task.status === "running" || task.status === "waiting_approval") {
        task = await adapter.restoreTask(task.taskId, true, previous) ?? task;
      }
      if (task.status === "starting" || task.status === "running" || task.status === "waiting_approval") {
        throw new WebAskRefusal("unresolved_turn", "Gemini Task is active; use web steer for new instructions", "session_admission");
      }
      if (task.status !== "completed" || !hasGeminiTaskConversation(task)) {
        throw new WebAskRefusal("conversation_unavailable", "Gemini Task follow-up requires a completed Task with a known conversation", "session_admission");
      }
      if (tasks.some(candidate => candidate.parentTaskId === task.taskId && geminiTaskBlocksFollowUp(candidate))) {
        throw new WebAskRefusal("unknown_session", "Gemini Task already has a follow-up; choose the latest Task", "session_admission");
      }
      // Recover a missing final answer before creating a new turn. The provider
      // can no longer attribute its latest answer to this parent after a send.
      const saved = previous?.turns.find(turn => turn.id === taskTurnId(task));
      if (previous && saved?.status === "completed" && saved.answer !== undefined) previous = syncTaskArchive(previous, task, archive);
      if (saved?.status !== "completed" || saved.answer === undefined) {
        const observed = task.status === "completed" && task.answer !== undefined
          ? task : await adapter.restoreTask(task.taskId, true, previous);
        if (observed?.status !== "completed" || observed.answer === undefined) {
          throw new WebAskRefusal("unresolved_turn", "Gemini Task final answer could not be recovered before follow-up", "observation");
        }
        task = observed;
        const id = previous?.session.id ?? task.archiveSessionId ?? task.sessionId ?? task.taskId;
        const session: DelegationSession = {
          ...(previous?.session ?? { id, providerId: "gemini", mode: "task", profileSlot: task.profileSlot,
            status: "ready", createdAt: task.createdAt, updatedAt: task.updatedAt }),
          ...(task.conversationId !== undefined ? { conversationId: task.conversationId } : {}),
          ...(task.conversationUrl !== undefined ? { conversationUrl: task.conversationUrl } : {}),
          ...(task.accountFingerprint !== undefined ? { accountFingerprint: task.accountFingerprint } : {}),
        };
        const turn = projectTaskTurn(observed, id);
        const turns = [...(previous?.turns ?? []).filter(item => item.id !== turn.id), turn];
        previous = archive.save({ session, turns,
          ...(task.model !== undefined ? { model: task.model } : {}),
          ...(task.reasoningEffort !== undefined ? { reasoningEffort: task.reasoningEffort } : {}) });
        await adapter.close();
      }
      parent = task;
      if (request.connector === undefined && request.noConnector !== true) {
        const expected = verifiedParentConnector(parent, previous);
        const expectedTaskId = expected !== undefined ? parent.taskId : undefined;
        if (expected !== inheritedConnector?.connector || expectedTaskId !== inheritedConnector?.taskId) {
          throw new WebAskRefusal(
            "target_mismatch",
            "Gemini Task follow-up connector state changed before submission; retry the follow-up. No prompt was sent.",
            "session_admission",
          );
        }
      }
    } else if (request.prompt.trim() && request.prompt !== task.prompt) {
      throw new WebAskRefusal("invalid_request", "Gemini Task resume only observes the original turn. Use web steer while active or --follow-up after completion.", "session_admission");
    }
  }
  if (request.sessionId === undefined || parent || request.rotate) {
    // Allocate the adapter's id before submission so even a thrown, durably recorded
    // failure can be returned without another createTask call.
    const taskId = randomUUID();
    const archiveSessionId = parent ? previous!.session.id : randomUUID();
    claimTask?.({ taskId, sessionId: archiveSessionId });
    try { task = await adapter.createTask({ taskId, prompt: request.prompt,
      archiveSessionId,
      ...(request.replaceDraft === true ? { replaceDraft: true } : {}),
      ...(parent ? { parentTaskId: parent.taskId } : {}),
      ...(predecessor ? { predecessorSessionId: predecessor.id, rotationReason: rotationReason ?? "caller_requested" } : {}),
      ...(request.replacesSessionId !== undefined ? { replacesSessionId: request.replacesSessionId } : {}),
      ...(request.callerReason !== undefined ? { callerReason: request.callerReason } : {}),
      ...(request.callerReasonNote !== undefined ? { callerReasonNote: request.callerReasonNote } : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}) }); }
    catch (error) {
      if (isExistingDraftError(error)) throw error;
      const saved = adapter.listTasks().find(record => record.taskId === taskId);
      if (!saved) throw error;
      task = saved;
      observationError = error instanceof Error ? error.message : String(error);
    }
  }

  // Keep the initial archive identity even if restoreTask opens a new browser lease.
  const sessionId = previous?.session.id ?? task.archiveSessionId ?? task.sessionId ?? task.taskId;
  let result: WebAskResult;
  const record = (): WebAskResult => {
    let session: DelegationSession = { ...previous?.session, id: sessionId, providerId: "gemini", mode: "task", profileSlot: task.profileSlot,
      status: task.sessionId === undefined ? "failed" : "ready", createdAt: previous?.session.createdAt ?? task.createdAt,
      updatedAt: task.updatedAt, lastActivityAt: task.updatedAt, kind: "saved",
      ownership: previous?.session.ownership ?? (task.archiveSessionId ? "created" : "unknown"),
      ...(task.predecessorSessionId !== undefined ? { predecessorSessionId: task.predecessorSessionId } : {}),
      ...(task.rotationReason !== undefined ? { rotationReason: task.rotationReason } : {}),
      ...(task.replacesSessionId !== undefined ? { replacesSessionId: task.replacesSessionId } : {}),
      ...(task.callerReason !== undefined ? { callerReason: task.callerReason } : {}),
      ...(task.callerReasonNote !== undefined ? { callerReasonNote: task.callerReasonNote } : {}),
      ...(task.conversationId !== undefined ? { conversationId: task.conversationId } : {}),
      ...(task.conversationUrl !== undefined ? { conversationUrl: task.conversationUrl } : {}),
      ...(task.accountFingerprint !== undefined ? { accountFingerprint: task.accountFingerprint } : {}) };
    const turn = projectTaskTurn(task, sessionId);
    const turns = [...(previous?.turns ?? [])];
    const index = turns.findIndex(item => item.id === turn.id);
    if (index === -1) turns.push(turn); else turns[index] = turn;
    const usage = cumulativeConversationUsage(turns, previous);
    const isContextLimit = turn.code === "context_limit" || turn.failure?.code === "context_limit";
    session = { ...session, usage,
      contextLimitObserved: isContextLimit || (previous?.session.contextLimitObserved === true && turn.submissionState !== "submitted"),
      ...(isContextLimit ? {
        contextLimitUsage: {
          ...usage,
          observedAt: turn.updatedAt,
          submissionState: turn.failure?.submissionState ?? turn.submissionState ?? "submitted",
        },
      } : previous?.session.contextLimitUsage ? { contextLimitUsage: previous.session.contextLimitUsage } : {}) };
    const webContext = isContextLimit || task.predecessorSessionId !== undefined ? Object.freeze({
      reused: task.predecessorSessionId !== undefined ? false : request.sessionId !== undefined && !request.rotate,
      rotated: task.predecessorSessionId !== undefined,
      requiresAttention: isContextLimit || task.rotationReason === "provider_context_limit",
      rotationReason: isContextLimit ? "provider_context_limit" : (task.rotationReason ?? null),
      ...(task.predecessorSessionId !== undefined ? { previousSessionId: task.predecessorSessionId } : {}),
      sessionId,
    }) : undefined;
    const base: WebAskResult = { session, turn, taskId: task.taskId,
      ...steeringSummary(task),
      ...(task.predecessorSessionId !== undefined ? { previousSessionId: task.predecessorSessionId } : {}),
      ...(webContext ? { webContext } : {}),
      conversationPolicy: conversationPolicy(session, turns, request.sessionId !== undefined && !request.rotate, config.conversationPolicy.idleDays),
      ...(turn.failure ? { ...turn.failure, failure: turn.failure,
        ...(turn.fallback ?? turn.failure.fallback ? { fallback: turn.fallback ?? turn.failure.fallback } : {}) } : {}),
      ...(turn.error !== undefined ? { error: turn.error } : {}),
      ...(task.parentTaskId !== undefined ? { parentTaskId: task.parentTaskId } : {}),
      ...(task.sessionId !== undefined && task.sessionId !== sessionId ? { runtimeSessionId: task.sessionId } : {}),
      ...(observationError !== undefined ? { observationError } : {}) };
    let saved: WebAskResult;
    try {
      const model = task.model ?? previous?.model;
      const reasoningEffort = task.reasoningEffort ?? previous?.reasoningEffort;
      saved = { ...base, transcript: archive.save({ session, turns,
        ...(model !== undefined ? { model } : {}), ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) }) };
    } catch (error) { saved = { ...base, archiveError: error instanceof Error ? error.message : String(error) }; }
    if (turn.submissionState === "submitted") onSubmittedTurn?.(saved);
    return saved;
  };
  const observe = async (signal?: AbortSignal): Promise<WebAskResult> => {
    signal = signal && jobSignal ? AbortSignal.any([signal, jobSignal]) : signal ?? jobSignal;
    try {
      for (;;) {
        if (signal?.aborted) return result;
        const recoveryRecord = result.transcript;
        const revision = eventDriven && task.status === "running" ? await adapter.taskRevision(task.taskId, recoveryRecord) : undefined;
        const observed = await adapter.getTask(task.taskId, false, recoveryRecord);
        if (!observed) throw new Error("Gemini Task disappeared during observation");
        task = observed;
        observationError = undefined;
        // The adapter already persists each observation. Refresh the transcript on
        // a status boundary, not on every running poll.
        if (task.status !== "running" || result.turn.status !== "running" || result.session.conversationId !== task.conversationId
          || result.session.conversationUrl !== task.conversationUrl || result.turn.error !== geminiTaskError(task)
          || result.turn.steeringInputBytes !== task.steeringInputBytes || result.lastSteeringStatus !== task.lastSteeringStatus
          || result.lastSteeringError !== steeringSummary(task).lastSteeringError || result.observationError) result = record();
        if (task.status !== "running") return result;
        if (eventDriven) { if (revision !== undefined) await adapter.waitForTaskChange(task.taskId, revision, signal, recoveryRecord); }
        else await delay(500, undefined, { signal }); // Snapshot-only injected fixtures.
      }
    } catch (error) {
      if (signal?.aborted) return result;
      observationError = error instanceof Error ? error.message : String(error);
      return result = record();
    }
  };
  // A verified saved final is sufficient for an exact resume; don't reopen it or
  // overwrite its answer with a later incomplete observation.
  const savedFinal = previous?.turns.find(turn => turn.id === task.turn?.id);
  if (previous && task.status === "completed" && savedFinal?.status === "completed" && savedFinal.answer !== undefined) {
    let archiveError: string | undefined;
    try { previous = syncTaskArchive(previous, task, archive); }
    catch (error) { archiveError = error instanceof Error ? error.message : String(error); }
    const turn = previous.turns.find(item => item.id === savedFinal.id)!;
    result = { session: previous.session, turn, transcript: previous, taskId: task.taskId,
      ...steeringSummary(task), ...(archiveError !== undefined ? { archiveError } : {}),
      conversationPolicy: conversationPolicy(previous.session, previous.turns, true, config.conversationPolicy.idleDays),
      ...(task.parentTaskId !== undefined ? { parentTaskId: task.parentTaskId } : {}) };
    return { result, resume: observe };
  }
  if (recoveryOnly) {
    // Identical ownership and transcript projection as an empty-stdin resume,
    // but one observation only: a genuine running Task must remain controllable
    // immediately instead of entering the long-lived ask observation loop.
    const observed = await adapter.restoreTask(task.taskId, true, previous);
    if (!observed) throw new Error("Gemini Task disappeared during read-only recovery");
    task = observed;
    result = record();
    return { result, resume: observe };
  }
  if (request.sessionId !== undefined && !request.followUp && !request.rotate && task.status === "running") {
    // The broker already excluded a live owner. A disconnected observer's
    // checkpoint is not permission to occupy the profile again indefinitely.
    try {
      const observed = await adapter.restoreTask(task.taskId, true, previous);
      if (!observed) throw new Error("Gemini Task disappeared during read-only recovery");
      task = observed;
      if (task.status === "running" || task.status === "waiting_approval") {
        observationError = "Gemini Task final answer is not yet proven; the submitted turn was not replayed";
      }
    } catch (error) { observationError = error instanceof Error ? error.message : String(error); }
    result = record();
    return { result, resume: observe };
  }
  result = record();
  if (!observationError && (task.status === "running" || task.status === "waiting_approval")) {
    await onActive(task.taskId, sessionId);
  }
  if (!observationError && (task.status === "running" || task.status === "waiting_approval" || task.status === "starting"
    || task.status === "completed")) result = await observe();
  return { result, resume: observe };
}

export async function runWebAsk(request: WebAskRequest, options: WebExecutionOptions): Promise<WebAskResult | WebExistingDraftResult> {
  validateCallerReason(request.callerReason, request.sessionId !== undefined && !request.rotate, request.callerReasonNote);
  if (request.connector !== undefined && !request.connector.trim()) {
    throw new WebAskRefusal("invalid_request", "--connector requires a value", "request_validation");
  }
  if (request.connector !== undefined && request.noConnector === true) {
    throw new WebAskRefusal("invalid_request", "--connector and --no-connector are mutually exclusive", "request_validation");
  }
  if (request.followUp && !request.prompt.trim()) {
    throw new WebAskRefusal("invalid_request", "Pass the prompt on standard input", "request_validation");
  }
  const { prompt, owner: _owner, sessionId, noAutoApproval, noConnector, callerReason: _callerReason, callerReasonNote: _note, ...selection } = request;
  if (selection.providerId === "chatgpt" && selection.mode === "chat"
    && sessionId !== undefined && !prompt.trim() && !request.rotate && !request.followUp) {
    const record = options.archive.read(sessionId);
    if (!record || record.session.providerId !== "chatgpt" || record.session.profileSlot !== selection.profileSlot
      || record.session.mode !== "chat") throw new WebAskRefusal("target_mismatch", "ChatGPT recovery session does not match the selected profile", "session_lookup");
    const pending = record.turns.filter(unresolvedDelegationTurn);
    // A live observer can prove the new author. The archived recovery proof
    // identifies only the original prompt, whose answer may now be stale.
    if (pending.length === 1 && hasSteeringActivity(pending[0]!)) {
      return { session: record.session, turn: pending[0]!, transcript: record,
        reconciliation: { state: "unconfirmed", reason: "steering_lineage_unconfirmed" } };
    }
    if (pending.length === 1 && !pending[0]!.chatGptRecovery?.conversationId) {
      return { session: record.session, turn: pending[0]!, transcript: record,
        reconciliation: { state: "unconfirmed", reason: "conversation_missing" } };
    }
  }
  const approvalAutomation = noAutoApproval ? "off" : options.config.approvalAutomation;
  if (!options.createRuntime) throw Error("Web broker runtime is required");
  const inheritedConnector = selection.providerId === "gemini"
    && selection.mode === "task"
    && request.followUp === true
    && !request.rotate
    && sessionId !== undefined
    && prompt.trim().length > 0
    && selection.connector === undefined
    && noConnector !== true
    ? resolveInheritedGeminiTaskConnector(
        (options.listGeminiTasks ?? readWebTasks)(selection.profileSlot),
        selection.profileSlot,
        sessionId,
        options.archive,
      )
    : undefined;
  const runtimeConnector = selection.connector ?? inheritedConnector?.connector;
  const runtime = await options.createRuntime({ ...selection,
    ...(runtimeConnector !== undefined ? { connector: runtimeConnector } : {}),
    ...(approvalAutomation === "full_access" ? { approvalAutomation } : {}) }).catch(error => {
      if (error instanceof WebAskRefusal || options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      throw new WebAskRefusal(error instanceof ProfileBrowserInUseError ? "broker_unavailable" : "provider_error",
        error instanceof Error ? error.message : String(error), "provider_open");
    });
  let result: WebAskResult | undefined;
  let existingDraftResult: WebExistingDraftResult | undefined;
  const refusal = (draft: ExistingDraftSummary, ownerSessionId = sessionId): WebExistingDraftResult => ({
    error: "existing_draft",
    providerId: selection.providerId,
    mode: selection.mode,
    profileSlot: selection.profileSlot,
    ...(ownerSessionId !== undefined ? { sessionId: ownerSessionId } : {}),
    submissionState: "not_submitted",
    draft,
    replaceDraftOption: "--replace-draft",
  });
  let runtimeError: string | undefined;
  let unregisterTask: (() => void) | undefined;
  try {
    if (selection.providerId === "chatgpt" && selection.mode === "chat"
      && sessionId !== undefined && !prompt.trim() && !request.rotate && !request.followUp) {
      const record = options.archive.read(sessionId);
      if (!record || record.session.providerId !== "chatgpt" || record.session.profileSlot !== selection.profileSlot
        || record.session.mode !== "chat") throw new WebAskRefusal("target_mismatch", "ChatGPT recovery session does not match the selected profile", "session_lookup");
      if (!runtime.provider.recoverArchivedTurn) throw new Error("ChatGPT read-only reconciliation is unavailable");
      let transcript = record;
      const recovered = await runtime.provider.recoverArchivedTurn(record, turn => {
        const turns = record.turns.map(item => item.id === turn.id ? turn : item);
        transcript = options.archive.save({ session: {
          ...record.session, ...(turn.chatGptRecovery?.conversationId ? {
            conversationId: turn.chatGptRecovery.conversationId,
          } : {}), updatedAt: turn.updatedAt, lastActivityAt: turn.updatedAt, usage: cumulativeConversationUsage(turns, record),
        }, turns,
          ...(record.model ? { model: record.model } : {}),
          ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}) });
      });
      emitDiagnosticEvent("chatgpt_tela_work", "web_archived_recovery_result", {
        turn_fingerprint: diagnosticFingerprint(recovered.turn.id),
        status: recovered.turn.status, reason_class: recovered.reason ?? "terminal_recovered",
      });
      result = { session: transcript.session, turn: recovered.turn, transcript,
        reconciliation: recovered.reason ? { state: "unconfirmed", reason: recovered.reason } : { state: "adopted" } };
    } else {
    let resume: (signal?: AbortSignal) => Promise<WebAskResult>;
    if (selection.providerId === "gemini" && selection.mode === "task") {
      if (runtime.provider.id !== "gemini") throw new Error("Web runtime returned a different provider");
      if (!runtime.geminiTasks) throw new Error("Gemini Task runtime is unavailable");
      const adapter = runtime.geminiTasks;
      const execution = await executeGeminiTaskAsk(adapter, request, options.archive, async (taskId, ownerSessionId) => {
        try {
          if (options.onActiveTask) unregisterTask = options.onActiveTask({ taskId, sessionId: ownerSessionId },
            operation => controlGeminiTask(adapter, taskId, operation));

        } catch (error) {
          runtimeError = "Live Task control: " + (error instanceof Error ? error.message : String(error));
        }
      }, options.config, options.eventDriven, options.signal, options.claimTask, false, options.onSubmittedTurn, inheritedConnector);
      result = applyTaskFallback(execution.result, options.config, options.archive,
        request.sessionId === undefined && request.followUp !== true);
      resume = execution.resume;
    } else {
      const execution = orchestrator(runtime, selection, options);
      result = await execution.ask({ providerId: selection.providerId, mode: selection.mode, profileSlot: selection.profileSlot,
        prompt, ...(options.signal ? { signal: options.signal } : {}), ...(sessionId !== undefined ? { sessionId } : {}),
        ...(request.replaceDraft === true ? { replaceDraft: true } : {}),
        ...(request.rotate ? { rotate: true } : {}), ...(request.replacesSessionId !== undefined ? { replacesSessionId: request.replacesSessionId } : {}),
        ...(request.callerReason !== undefined ? { callerReason: request.callerReason } : {}),
        ...(request.callerReasonNote !== undefined ? { callerReasonNote: request.callerReasonNote } : {}),
        ...(request.temporary ? { kind: "temporary" as const } : {}) });
      const pending = result;
      resume = signal => execution.waitForTurn(pending.session.id, pending.turn.id, signal);
    }
    if (result.turn.status === "failed" && result.turn.submissionState === "not_submitted") {
      const draft = runtime.provider.consumeExistingDraft?.();
      if (draft) {
        existingDraftResult = refusal(draft, result.session.id);
        result = undefined;
      }
    }
    if (result && result.turn.status === "waiting_approval" && !result.observationError && !options.signal?.aborted && runtime.continueAfterApproval) {
      const pending = result;
      try {
        result = await runtime.continueAfterApproval(pending, async signal => (result = await resume(signal)));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        runtimeError = runtimeError ? runtimeError + "; " + detail : detail;
      }
    }
    if (result) {
      const conversationId = result.transcript?.session.conversationId ?? result.session.conversationId;
      const conversationFingerprint = selection.providerId === "chatgpt" || selection.providerId === "gemini"
        ? historyConversationFingerprint(selection.providerId, conversationId)
        : undefined;
      const isContinuingFollowUp = selection.mode === "task"
        ? request.followUp === true && Boolean(prompt.trim())
        : Boolean(prompt.trim());
      const canRepairReusedTitle = selection.providerId === "gemini"
        && result.conversationPolicy?.reused === true
        && isContinuingFollowUp
        && result.transcript?.session.kind === "saved"
        && result.transcript.session.ownership === "created";
      const renameSkipReason =
        result.session.kind === "temporary" ? "temporary_chat"
        : result.turn.status !== "completed" ? "turn_not_completed"
        : !result.transcript ? "transcript_missing"
        : result.conversationPolicy?.reused === true && !canRepairReusedTitle ? "reused_conversation"
        : result.conversationPolicy?.reused !== true && result.conversationPolicy?.reused !== false ? "conversation_policy_unproven"
        : result.archiveError ? "archive_error"
        : result.observationError ? "observation_error"
        : !runtime.provider.renameCreatedConversation ? "provider_unsupported"
        : undefined;
      if (renameSkipReason) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_history_rename_skipped", {
          action: "rename",
          phase: "eligibility",
          provider_kind: selection.providerId,
          mode: selection.mode,
          skip_reason: renameSkipReason,
          status: result.turn.status,
          turn_fingerprint: diagnosticFingerprint(result.turn.id),
          ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
        });
      } else {
        // Best effort on an eligible Tela-created lease (first turn, or Gemini
        // follow-up prefix repair). A title/UI problem must never fail ask delivery.
        try { await runtime.provider.renameCreatedConversation!(result.transcript!); } catch (error) {
          emitDiagnosticEvent("chatgpt_tela_work", "web_history_mutation_unproven", {
            action: "rename", phase: "eligibility", provider_kind: selection.providerId, mode: selection.mode,
            reason_class: diagnosticFailureClass(error), turn_fingerprint: diagnosticFingerprint(result.turn.id),
            ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
          });
        }
      }
    }
    }
  } catch (error) {
    if (!isExistingDraftError(error)) throw error;
    existingDraftResult = refusal(error.draft);
  } finally {
    unregisterTask?.();
    try { await runtime.close(); }
    catch (error) {
      if (!result && !existingDraftResult) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      runtimeError = runtimeError ? runtimeError + "; close: " + detail : detail;
    }
  }
  if (existingDraftResult) {
    return { ...existingDraftResult, ...(runtimeError !== undefined ? { runtimeError } : {}) };
  }
  return { ...result!, ...(runtimeError !== undefined ? { runtimeError } : {}) };
}
