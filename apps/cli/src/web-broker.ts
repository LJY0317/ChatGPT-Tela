import { WebAskRefusal, type DelegationHumanAction, type DelegationSubmissionState, type WebAskFailureStage } from "@tela/web-delegation-core";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { CliRefusalError, diagnosticFailureClass, diagnosticFingerprint, emitDiagnosticEvent, isCliRefusalError, ProfileBrowserInUseError, quietNotice, watchQuiet, withDiagnosticContext, type QuietWatch } from "@tela/core";
import {
  isRemoteCleanupSupportedProvider, isWebProfileEnabled, REMOTE_CLEANUP_LIMIT, resolveWebDelegationTarget, WEB_PROVIDER_IDS,
  webConcurrency, type WebDelegationConfig, type WebProviderId,
} from "@tela/web-delegation-core";
import type { WebAskRequest, WebCleanupRequest, WebInspectRequest, WebModelsRequest } from "./web-command";
import { findSavedWebTask, isWebExistingDraftResult, resolveWebProfile, runWebAsk, runWebCleanup, runWebModels, runWebTaskControl, type WebAskResult, type WebExecutionOptions, type WebExistingDraftResult, type WebTaskControlRequest } from "./web-runtime";
import type { LiveControlOperation } from "./web-runtime";
import { withWebInspectionHint } from "./web-inspect";
import { webInspectionUrl, type WebInspectionOpenOptions, type WebInspectionWindow } from "./web-inspection-window";
import {
  activateVerificationGate,
  buildHumanActionWaitingResult,
  cancelQueuedVerificationRequest,
  clearVerificationGate,
  enqueueVerificationRequest,
  findQueuedVerificationBySession,
  hasInteractiveDisplay,
  humanActionFromAskResult,
  humanActionFromError,
  humanActionWindowCopy,
  isVerifiedInspectionUrl,
  readVerificationGate,
  setVerificationUserClosedWindow,
  updateQueuedVerificationStatus,
} from "./web-verification-gate";
import type { App } from "electron";

export type ProfileScope = { providerId: WebProviderId; profileSlot: number };
export type BrokerRequest = { kind: "ask"; request: WebAskRequest }
  | { kind: "models"; request: WebModelsRequest }
  | { kind: "control"; request: WebTaskControlRequest }
  | { kind: "inspect"; request: WebInspectRequest }
  | { kind: "cleanup"; request: WebCleanupRequest }
  | { kind: "status"; owner?: string; includeSubmittedSessions?: true };
type Installation = { installId: string; version: string };
type Descriptor = ProfileScope & { installation?: Installation; version: 1; pid: number; port: number; token: string; generation: string };
type Capacity = ProfileScope & {
  active: number | null;
  ownerActive?: number | null;
  limit: number;
  free: number | null;
  brokerState: "running" | "stopped" | "unavailable";
  inspectActive?: boolean;
  cleanupActive?: boolean;
};

const WEB_OWNER_MAX_LENGTH = 128;

/** Validate an explicit caller/task owner scope used solely to distinguish an
 * owner's active delegated jobs from total shared profile activity. */
export function normalizeWebOwner(raw: string | undefined, source: "--owner" | "TELA_WEB_OWNER" = "--owner"): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) {
    if (source === "TELA_WEB_OWNER") return undefined;
    throw new CliRefusalError("--owner requires a non-empty value");
  }
  if (value.length > WEB_OWNER_MAX_LENGTH || /[\p{Cc}]/u.test(value)) {
    throw new CliRefusalError(`${source} must be a single printable line of at most ${WEB_OWNER_MAX_LENGTH} characters`);
  }
  return value;
}
type ActiveControl = NonNullable<WebExecutionOptions["onActiveTask"]> extends
  (identity: infer I, control: infer C) => () => void ? { identity: I; control: C } : never;
type ActiveTurnCallbacks = Parameters<NonNullable<WebExecutionOptions["onActiveTurn"]>>;
type ActiveTurnControl = { identity: ActiveTurnCallbacks[0]; steer: ActiveTurnCallbacks[1]; cancel: ActiveTurnCallbacks[2]; ask: AskJob };

function isLiveOnlyControl(message: BrokerRequest): boolean {
  return message.kind === "control"
    && !((message.request.providerId ?? "gemini") === "gemini" && (message.request.mode ?? "task") === "task");
}

export function isReadOnlyAskObservation(
  request: Pick<WebAskRequest, "providerId" | "mode" | "sessionId" | "prompt" | "followUp" | "rotate">,
): boolean {
  if (request.sessionId === undefined || request.followUp || request.rotate) return false;
  return request.providerId === "gemini" && (request.mode === "task" || (request.mode === "chat" && !request.prompt.trim()));
}

export function presentWebProfileSlots(providerId: WebProviderId): number[] {
  return Array.from({ length: 99 }, (_, i) => i + 1)
    .filter(slot => existsSync(resolveWebProfile(providerId, slot).userDataDir));
}
type AskJob = {
  mode: WebAskRequest["mode"];
  kind: string;
  queuedSessionId?: string;
  requestFingerprint: string;
  controller: AbortController;
  listeners: Set<(line: string) => void>;
  receipt?: { sessionId: string; runtimeSessionId?: string; taskId?: string; turnId: string; status: string; submittedAt: string };
  runningTurn?: WebAskResult;
  result?: Promise<unknown>;
  detachedTimer?: ReturnType<typeof setTimeout>;
  silentTimer?: ReturnType<typeof setTimeout>;
  quiet?: QuietWatch;
};

const FINGERPRINT = /^[a-f0-9]{24}$/;
const brokerRequestFingerprints = new WeakMap<object, string>();

/** Attach a broker request fingerprint out-of-band without altering the serialized CLI JSON result. */
export function attachBrokerRequestFingerprint(value: unknown, fingerprint: string | undefined): void {
  if (value && typeof value === "object" && fingerprint && FINGERPRINT.test(fingerprint)) {
    brokerRequestFingerprints.set(value, fingerprint);
  }
}

/** Read an out-of-band broker request fingerprint associated with a returned broker result. */
export function brokerRequestFingerprint(value: unknown): string | undefined {
  return value && typeof value === "object" ? brokerRequestFingerprints.get(value) : undefined;
}

function askRequestKind(request: Pick<WebAskRequest, "sessionId" | "rotate" | "followUp" | "prompt">): string {
  if (!request.sessionId) return "new";
  if (request.rotate) return "rotate";
  if (request.followUp) return "follow_up";
  return request.prompt.trim() === "" ? "observe" : "continue";
}

function submittedReceiptLine(receipt: NonNullable<AskJob["receipt"]>, scope: ProfileScope): string {
  const line = `submitted session_id=${receipt.sessionId} turn_id=${receipt.turnId}${receipt.taskId ? ` task_id=${receipt.taskId}` : ""} at=${receipt.submittedAt}`;
  return scope.providerId !== "gemini" ? line
    : `${line}\nStopping this command does not stop Gemini. To cancel the work: tela web cancel --session ${receipt.sessionId} --slot ${scope.profileSlot}`;
}

function chatAnswerActivity(ask: AskJob) {
  const growth = ask.runningTurn?.turn.answerProgress;
  if (!growth || !ask.receipt) return undefined;
  const elapsed = (since: string) => Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 1_000));
  return growth.lastGrowthAt
    ? { answerStarted: true, secondsSinceLastGrowth: elapsed(growth.lastGrowthAt) }
    : { answerStarted: false, secondsSinceSubmission: elapsed(ask.receipt.submittedAt) };
}

type AnswerActivity = NonNullable<ReturnType<typeof chatAnswerActivity>>;
export type RunningActivity = { readonly answerActivity?: AnswerActivity; readonly secondsSinceLastActivity?: number };

function chatProgressLine(ask: AskJob): string | undefined {
  const activity = chatAnswerActivity(ask);
  if (!activity) return undefined;
  return activity.answerStarted
    ? `Submission confirmed. Answer text observed. Last growth ${activity.secondsSinceLastGrowth}s ago.`
    : `Submission confirmed. No answer text observed yet. Elapsed ${activity.secondsSinceSubmission}s.`;
}

function emitBrokerAskOutcome(
  scope: ProfileScope,
  request: WebAskRequest,
  ask: AskJob,
  askResult: WebAskResult | WebExistingDraftResult,
): void {
  const base = {
    provider_kind: scope.providerId,
    profile_slot: scope.profileSlot,
    mode: request.mode,
    kind: ask.kind,
    receipt_emitted: Boolean(ask.receipt),
  };
  if (isWebExistingDraftResult(askResult)) {
    emitDiagnosticEvent("tela_work", "web_ask_outcome", {
      ...base,
      ...(askResult.sessionId ? { delegation_fingerprint: diagnosticFingerprint(askResult.sessionId) } : {}),
      outcome: "pre_send_refusal",
      status: "refused",
      state: "not_submitted",
      submitted: false,
      reason_class: "existing_draft",
      archive_error: false,
      observation_error: false,
      runtime_error: Boolean(askResult.runtimeError),
    });
    return;
  }
  const submissionState: DelegationSubmissionState =
    askResult.turn.failure?.submissionState
    ?? askResult.turn.submissionState
    ?? (ask.receipt || askResult.turn.status === "completed" || askResult.turn.status === "cancelled" || askResult.turn.status === "waiting_approval"
      ? "submitted" : "unconfirmed");
  const submitted = submissionState === "submitted";
  const archiveError = Boolean(askResult.archiveError);
  const observationError = Boolean(askResult.observationError);
  const runtimeError = Boolean(askResult.runtimeError);
  const reasonCode = askResult.turn.failure?.code ?? askResult.failure?.code ?? askResult.turn.code;
  const outcome =
    submissionState === "not_submitted" ? "pre_send_refusal"
    : archiveError ? "archive_failed"
    : submitted && (observationError || runtimeError) ? "submitted_observer_error"
    : submissionState === "unconfirmed" ? "submission_unconfirmed"
    : askResult.turn.status === "completed" ? "completed"
    : askResult.turn.status === "waiting_approval" ? "waiting_approval"
    : askResult.turn.status === "cancelled" ? "cancelled"
    : askResult.turn.status === "failed" ? "provider_failed"
    : "observation_stopped";
  const failureStage: WebAskFailureStage | undefined =
    submissionState === "not_submitted" ? (askResult.session.status === "failed" ? "provider_open" : "provider_submit")
    : archiveError ? "archive"
    : observationError ? "observation"
    : runtimeError ? "runtime"
    : submissionState === "unconfirmed" ? "provider_submit"
    : undefined;
  const reasonClass =
    reasonCode
    ?? (archiveError ? "transcript_unsaved"
      : observationError || runtimeError ? "request_failed"
      : submissionState === "unconfirmed" ? "submission_unconfirmed"
      : askResult.turn.status === "failed" ? "provider_error"
      : undefined);
  const taskId = askResult.taskId ?? ask.receipt?.taskId;
  emitDiagnosticEvent("tela_work", "web_ask_outcome", {
    ...base,
    delegation_fingerprint: diagnosticFingerprint(askResult.session.id),
    turn_fingerprint: diagnosticFingerprint(askResult.turn.id),
    ...(taskId ? { task_fingerprint: diagnosticFingerprint(taskId) } : {}),
    outcome,
    status: askResult.turn.status,
    state: submissionState,
    submitted,
    archive_error: archiveError,
    observation_error: observationError,
    runtime_error: runtimeError,
    ...(failureStage ? { failure_stage: failureStage } : {}),
    ...(reasonClass ? { reason_class: reasonClass } : {}),
  });
}

function emitBrokerAskThrownOutcome(
  scope: ProfileScope,
  request: WebAskRequest,
  ask: AskJob,
  owner: { sessionId?: string; taskId?: string } | undefined,
  signalAborted: boolean,
  error: unknown,
): void {
  const sessionId = ask.receipt?.sessionId ?? owner?.sessionId ?? request.sessionId;
  const turnId = ask.receipt?.turnId;
  const taskId = ask.receipt?.taskId ?? owner?.taskId;
  const aborted = signalAborted || (error instanceof Error && error.name === "AbortError");
  const refusal = error instanceof WebAskRefusal ? error : undefined;
  const submissionState = ask.receipt ? "submitted" : refusal?.submissionState ?? "unconfirmed";
  const submitted = submissionState === "submitted";
  const outcome =
    submissionState === "not_submitted" ? "pre_send_refusal"
    : refusal?.stage === "archive" ? "archive_failed"
    : submitted ? "submitted_observer_error"
    : "submission_unconfirmed";
  const failureStage: WebAskFailureStage = refusal
    ? refusal.stage
    : submitted ? "observation" : "runtime";
  const reasonClass = refusal
    ? refusal.code
    : aborted ? "aborted" : diagnosticFailureClass(error);
  emitDiagnosticEvent("tela_work", "web_ask_outcome", {
    provider_kind: scope.providerId,
    profile_slot: scope.profileSlot,
    mode: request.mode,
    kind: ask.kind,
    receipt_emitted: Boolean(ask.receipt),
    ...(sessionId ? { delegation_fingerprint: diagnosticFingerprint(sessionId) } : {}),
    ...(turnId ? { turn_fingerprint: diagnosticFingerprint(turnId) } : {}),
    ...(taskId ? { task_fingerprint: diagnosticFingerprint(taskId) } : {}),
    outcome,
    status: refusal ? "refused" : aborted ? "aborted" : "failed",
    state: submissionState,
    submitted,
    archive_error: failureStage === "archive",
    observation_error: failureStage === "observation",
    runtime_error: !refusal && !aborted,
    failure_stage: failureStage,
    reason_class: reasonClass,
  });
}

/** Observe existing brokers only. An unavailable broker never proves that a turn is live. */
export async function runningWebSessions(scopes: readonly ProfileScope[]): Promise<ReadonlyMap<string, RunningActivity>> {
  const unique = new Map(scopes.map(scope => [`${scope.providerId}:${scope.profileSlot}`, scope]));
  const observations = await Promise.allSettled([...unique.values()].map(async scope => {
    const descriptor = readDescriptor(scope);
    const result = descriptor && (await send(descriptor, { kind: "status", includeSubmittedSessions: true }))?.result;
    if (!result || typeof result !== "object" || !("submittedSessions" in result)
      || !Array.isArray(result.submittedSessions)) return [];
    const activities = "answerActivity" in result ? result.answerActivity as Record<string, AnswerActivity> : undefined;
    const seconds = "secondsSinceLastActivity" in result ? result.secondsSinceLastActivity as Record<string, number> : undefined;
    return result.submittedSessions.filter((id): id is string => typeof id === "string")
      .map(id => [id, { ...(activities?.[id] ? { answerActivity: activities[id] } : {}),
        ...(seconds?.[id] !== undefined ? { secondsSinceLastActivity: seconds[id] } : {}) }] as const);
  }));
  return new Map(observations.flatMap(item => item.status === "fulfilled" ? item.value : []));
}

const providers = WEB_PROVIDER_IDS;
const descriptorName = "tela-web-broker-v1.json";
const idleMs = 3000;
const BROKER_RECONNECT_LIMIT = 3;
// Generation and human approval have no general provider deadline. Bound only
// unattended observation, not the lifetime of a connected caller's turn.
const detachedObservationMs = 60 * 60 * 1000;
function descriptorPath(scope: ProfileScope): string {
  return join(resolveWebProfile(scope.providerId, scope.profileSlot).userDataDir, descriptorName);
}
function readDescriptor(scope: ProfileScope): Descriptor | undefined {
  const path = descriptorPath(scope);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096
    || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) throw Error("Unsafe Web broker endpoint");
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const d = JSON.parse(raw) as Descriptor;
  if (d.version !== 1 || d.providerId !== scope.providerId || d.profileSlot !== scope.profileSlot
    || !Number.isSafeInteger(d.pid) || d.pid < 1 || !Number.isSafeInteger(d.port) || d.port < 1 || d.port > 65535
    || !/^[a-f0-9]{64}$/.test(d.token) || typeof d.generation !== "string"
    || (d.installation !== undefined && (typeof d.installation.installId !== "string" || typeof d.installation.version !== "string"))) throw Error("Invalid Web broker endpoint");
  try { process.kill(d.pid, 0); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return undefined;
    throw error;
  }
  return d;
}

function send(d: Descriptor, message: BrokerRequest, progress?: (message: string) => void): Promise<{ result: unknown } | undefined> {
  const body = JSON.stringify(message);
  return new Promise((resolve, reject) => {
    let connected = false;
    const uncertain = (detail?: string, requestFingerprint?: string) => {
      const description = "Web broker request outcome is unknown; no request was resent. Inspect saved sessions and Tasks.";
      const text = detail ? detail + ". " + description : description;
      return message.kind === "ask" ? new WebAskRefusal("submission_unconfirmed", text, "broker_transport", "unconfirmed", requestFingerprint) : Error(text);
    };
    const req = httpRequest({ host: "127.0.0.1", port: d.port, method: "POST", path: "/web",
      agent: false, headers: { Authorization: "Bearer " + d.token, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, res => {
      connected = true;
      let pending = "", final = false;
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        pending += chunk;
        for (;;) {
          const end = pending.indexOf("\n");
          if (end < 0) break;
          const line = pending.slice(0, end); pending = pending.slice(end + 1);
          try {
            const value = JSON.parse(line);
            const fp = typeof value.requestFingerprint === "string" && FINGERPRINT.test(value.requestFingerprint)
              ? value.requestFingerprint : undefined;
            if (typeof value.progress === "string") progress?.(value.progress);
            else if ("result" in value) {
              final = true;
              attachBrokerRequestFingerprint(value.result, fp);
              resolve({ result: value.result });
            }
            else if (typeof value.error === "string") {
              final = true;
              reject(value.askRefusal ? new WebAskRefusal(value.askRefusal.code, value.error, value.askRefusal.stage, value.askRefusal.submissionState, fp, value.askRefusal.humanAction)
                : message.kind === "ask" ? uncertain(value.error, fp)
                  : value.refusal === true ? new CliRefusalError(value.error) : Error(value.error));
            }
          } catch (error) { reject(uncertain(error instanceof Error ? error.message : String(error))); }
        }
      });
      res.on("end", () => { if (!final) reject(uncertain()); });
      res.on("error", error => reject(uncertain(error.message)));
      res.on("aborted", () => reject(uncertain()));
    });
    req.on("socket", socket => {
      if (socket.connecting) socket.once("connect", () => { connected = true; });
      else connected = true;
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (!connected && error.code === "ECONNREFUSED") resolve(undefined);
      else reject(connected ? uncertain(error.message) : error);
    });
    // Status is a read-only query; do not wait indefinitely on a hung owner.
    if (message.kind === "status") req.setTimeout(1500, () => req.destroy());
    req.end(body);
  });
}

function capacityScopes(config: WebDelegationConfig, provider?: WebProviderId): ProfileScope[] {
  return (provider ? [provider] : providers).flatMap(providerId =>
    Array.from({ length: 99 }, (_, i) => ({ providerId, profileSlot: i + 1 }))
      .filter(scope => existsSync(resolveWebProfile(scope.providerId, scope.profileSlot).userDataDir)
        || Object.hasOwn(config.providers[providerId].profileConcurrency ?? {}, String(scope.profileSlot))));
}

export async function webCapacity(config: WebDelegationConfig, provider?: WebProviderId, owner?: string): Promise<Capacity[]> {
  const requestedOwner = normalizeWebOwner(owner);
  const scopes = capacityScopes(config, provider);
  return Promise.all(scopes.map(async scope => {
    const limit = webConcurrency(config, scope.providerId, scope.profileSlot);
    try {
      const d = readDescriptor(scope);
      if (d) {
        const reply = await send(d, { kind: "status", ...(requestedOwner !== undefined ? { owner: requestedOwner } : {}) });
        if (reply && typeof reply.result === "object" && reply.result !== null && "active" in reply.result
          && typeof reply.result.active === "number") {
          const active = reply.result.active;
          const ownerActive: number | null = "ownerActive" in reply.result && typeof reply.result.ownerActive === "number"
            ? reply.result.ownerActive : null;
          const inspectActive = "inspectActive" in reply.result && reply.result.inspectActive === true;
          const cleanupActive = "cleanupActive" in reply.result && reply.result.cleanupActive === true;
          return { ...scope, active, ...(requestedOwner !== undefined ? { ownerActive } : {}),
            limit, free: inspectActive || cleanupActive ? 0 : Math.max(0, limit - active),
            ...(inspectActive ? { inspectActive } : {}), ...(cleanupActive ? { cleanupActive } : {}), brokerState: "running" as const };
        }
        return { ...scope, active: null, ...(requestedOwner !== undefined ? { ownerActive: null } : {}), limit, free: null, brokerState: "unavailable" as const };
      }
      return { ...scope, active: 0, ...(requestedOwner !== undefined ? { ownerActive: 0 } : {}), limit, free: limit, brokerState: "stopped" as const };
    } catch { return { ...scope, active: null, ...(requestedOwner !== undefined ? { ownerActive: null } : {}), limit, free: null, brokerState: "unavailable" as const }; }
  }));
}

/** Event-driven wait until every broker in the webCapacity scope has exited.
 * Watches descriptor removal/replacement without starting brokers or polling. */
export async function waitForWebCapacityIdle(
  config: WebDelegationConfig,
  provider?: WebProviderId,
  signal?: AbortSignal,
): Promise<Capacity[]> {
  const abortError = () => isCliRefusalError(signal?.reason)
    ? signal.reason
    : new CliRefusalError("Cancelled while waiting for Web brokers to become idle");
  const checkAborted = () => { if (signal?.aborted) throw abortError(); };
  checkAborted();
  const watchers = new Map<string, FSWatcher>();
  let changeEpoch = 0;
  let watchError: Error | undefined;
  let notifyChange: (() => void) | undefined;
  const wake = () => {
    changeEpoch++;
    const resolve = notifyChange;
    notifyChange = undefined;
    resolve?.();
  };
  const ensureWatch = (dir: string, filter?: (name: string | null) => boolean) => {
    if (watchers.has(dir) || !existsSync(dir)) return;
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, (_event, filename) => {
        const name = typeof filename === "string" ? filename : null;
        if (!filter || filter(name)) wake();
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { wake(); return; }
      throw error;
    }
    watcher.on("error", error => {
      watchError ??= error instanceof Error ? error : Error(String(error));
      wake();
    });
    watchers.set(dir, watcher);
  };
  try {
    for (;;) {
      checkAborted();
      if (watchError) throw watchError;
      const beforeEpoch = changeEpoch;
      for (const providerId of provider ? [provider] : providers) {
        ensureWatch(dirname(resolveWebProfile(providerId, 1).userDataDir));
      }
      for (const scope of capacityScopes(config, provider)) {
        ensureWatch(resolveWebProfile(scope.providerId, scope.profileSlot).userDataDir,
          name => !name || name === descriptorName);
      }
      const profiles = await webCapacity(config, provider);
      checkAborted();
      if (watchError) throw watchError;
      if (changeEpoch !== beforeEpoch) continue;
      if (profiles.some(row => {
        const dir = resolveWebProfile(row.providerId, row.profileSlot).userDataDir;
        return !watchers.has(dir) && existsSync(dir);
      })) continue;
      // A live broker that does not answer is retiring (its server closes before
      // its descriptor is removed) or hung; wait for its descriptor to change.
      // Only an endpoint that cannot be read is refused.
      const unavailable = profiles.filter(row => {
        if (row.brokerState !== "unavailable") return false;
        try { readDescriptor(row); return false; } catch { return true; }
      });
      if (unavailable.length > 0) {
        const list = unavailable.map(row => `${row.providerId} profile ${row.profileSlot}`).join(", ");
        throw new CliRefusalError(`Cannot verify idle state: Web broker status is unavailable (${list})`);
      }
      if (profiles.every(row => row.brokerState === "stopped")) return profiles;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) { reject(abortError()); return; }
        if (watchError) { reject(watchError); return; }
        if (changeEpoch !== beforeEpoch) { resolve(); return; }
        const onAbort = () => { notifyChange = undefined; reject(abortError()); };
        notifyChange = () => { signal?.removeEventListener("abort", onAbort); if (watchError) reject(watchError); else resolve(); };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  } finally {
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
  }
}

/** Gemini keeps working when Tela's browser dies. Once the request is known to be
 * delivered, reopen its conversation and wait for the answer; never send it again. */
async function sendUntilSettled(first: Descriptor, scope: ProfileScope, message: BrokerRequest,
  start: (scope: ProfileScope) => Promise<void>, progress: (line: string) => void, compatible: (d: Descriptor) => void) {
  let sessionId: string | undefined;
  const watch = (line: string) => { sessionId = /^submitted session_id=(\S+)/.exec(line)?.[1] ?? sessionId; progress(line); };
  for (let broker = first, next = message, left = BROKER_RECONNECT_LIMIT; ; left--) {
    try { return await send(broker, next, watch); }
    catch (error) {
      const lost = error instanceof WebAskRefusal && error.stage === "broker_transport" && readDescriptor(scope)?.generation !== broker.generation;
      if (!lost || !sessionId || left <= 0 || message.kind !== "ask" || scope.providerId !== "gemini" || message.request.mode !== "task") throw error;
      progress(`Tela's browser stopped, but Gemini already has the request. Reconnecting to session_id=${sessionId}; nothing is sent again.`);
      const { providerId, mode, profileSlot, noAutoApproval } = message.request;
      next = { kind: "ask", request: { providerId, mode, profileSlot, sessionId, prompt: "", ...(noAutoApproval ? { noAutoApproval } : {}) } };
      await start(scope);
      const reopened = readDescriptor(scope);
      if (!reopened) throw error;
      compatible(reopened);
      broker = reopened;
    }
  }
}

export async function invokeProfileBroker(scope: ProfileScope, message: BrokerRequest,
  start: (scope: ProfileScope) => Promise<void>, progress = (line: string) => console.error(line), installation?: Installation): Promise<unknown> {
  const compatible = (d: Descriptor) => {
    if (d.installation?.installId !== installation?.installId || d.installation?.version !== installation?.version)
      throw new WebAskRefusal("broker_unavailable", "Web profile is owned by a different runtime build; finish its work before connecting", "broker_start");
  };
  const current = readDescriptor(scope);
  if (current) {
    compatible(current);
    const reply = await sendUntilSettled(current, scope, message, start, progress, compatible);
    if (reply) return reply.result;
  }
  // Closing an absent inspection is a successful no-op, never a startup.
  if (message.kind === "inspect" && message.request.close) return { status: "inspect_not_open", providerId: scope.providerId, profileSlot: scope.profileSlot };
  if (message.kind === "control" && message.request.command === "cancel" && message.request.liveOnly) return { status: "not_running" };
  // Live conversation steering never opens a new browser or falls back to another Task.
  if (isLiveOnlyControl(message)) {
    throw new CliRefusalError("No active live turn is running for this session; the control will not open a new browser");
  }
  // Only a missing endpoint or proven pre-connect refusal authorizes startup.
  await start(scope);
  const d = readDescriptor(scope);
  if (!d) throw new ProfileBrowserInUseError(`${scope.providerId} profile ${scope.profileSlot} is busy with a running delegation or login setup; try again when it finishes.`);
  compatible(d);
  const reply = await sendUntilSettled(d, scope, message, start, progress, compatible);
  if (!reply) throw Error("Web broker closed before accepting this request");
  return reply.result;
}

function waitForEndpoint(scope: ProfileScope, previousGeneration?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const path = descriptorPath(scope);
    const finish = (error?: Error) => { clearTimeout(timer); watcher.close(); error ? reject(error) : resolve(); };
    const check = () => { try { const current = readDescriptor(scope); if (current && current.generation !== previousGeneration) finish(); } catch (error) { finish(error as Error); } };
    const watcher = watch(dirname(path), check);
    const timer = setTimeout(() => finish(new ProfileBrowserInUseError(`${scope.providerId} profile ${scope.profileSlot} is busy with a running delegation or login setup; try again when it finishes.`)), 4000);
    check();
  });
}

/** The detached process is owned by the profile, not the first CLI. The startup
 * pipe only reports readiness; no prompts or job results pass through it. */
export async function startProfileBroker(executable: string, entrypoint: string, scope: ProfileScope, installed?: Installation, cwd?: string) {
  mkdirSync(dirname(descriptorPath(scope)), { recursive: true, mode: 0o700 });
  const prior = readDescriptor(scope);
  if (prior && await send(prior, { kind: "status" })) return;
  const args = [entrypoint, "broker", scope.providerId, String(scope.profileSlot),
    ...(installed ? [installed.installId, installed.version] : [])];
  // Hosts stop a command together with its descendants. A shell that exits at once
  // leaves the broker without this CLI as a parent, so work of other callers survives.
  const windows = process.platform === "win32";
  const [command, commandArgs] = windows
    ? [process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"start "" /b ${[executable, ...args].map(value => `"${value}"`).join(" ")}"`]]
    : ["/bin/sh", ["-c", '"$@" &', "sh", executable, ...args]];
  const child = spawn(command, commandArgs, {
    ...(cwd ? { cwd } : {}), detached: !windows, stdio: ["ignore", "pipe", "ignore"],
    // A shell without a console would not pass the startup pipe on.
    windowsHide: true, windowsVerbatimArguments: windows,
  });
  let output = "";
  try {
    const ready = await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Web broker startup timed out")), 20000);
      const finish = (result: boolean, error?: Error) => { clearTimeout(timer); error ? reject(error) : resolve(result); };
      child.once("error", error => finish(false, error));
      // "close" follows stdout, so any status line above is read first. A broker
      // that dies without one crashed during startup: it is not a busy profile.
      child.once("close", () => finish(false, Error("Web browser runtime exited during startup")));
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
        // Electron on Windows can write a blank line (or CRLF) to a piped
        // stdout before the runtime's own status; the status is the first
        // non-blank line.
        output = (output + chunk).replace(/^\s+/, "");
        const end = output.indexOf("\n");
        if (end < 0) return;
        const line = output.slice(0, end).trimEnd();
        if (line === "ready") finish(true);
        else if (line === "busy") finish(false);
        else if (line.startsWith("refusal:")) finish(false, new CliRefusalError(line.slice("refusal:".length)));
        else finish(false, Error(line));
      });
    });
    if (!ready) await waitForEndpoint(scope, prior?.generation);
  } finally { child.stdout?.destroy(); child.unref(); }
}

export async function startSourceProfileBroker(repoRoot: string, scope: ProfileScope) {
  const cli = join(repoRoot, "apps", "cli");
  const electron = createRequire(join(cli, "package.json"))("electron") as string;
  const temporary = mkdtempSync(join(tmpdir(), "tela-web-broker-"));
  try {
    const output = join(temporary, "main.cjs");
    const build = spawnSync(process.execPath, ["build", join(cli, "src", "web-runtime-main.ts"), "--target=node", "--format=cjs",
      "--external", "electron", "--outfile=" + output], { cwd: repoRoot, encoding: "utf8" });
    if (build.error || build.status !== 0) throw Error("Web broker build failed: " + (build.stderr || build.error?.message));
    await startProfileBroker(electron, output, scope, undefined, repoRoot);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

function authorized(header: string | undefined, token: string): boolean {
  const expected = Buffer.from("Bearer " + token), actual = Buffer.from(header ?? "");
  return actual.length === expected.length && timingSafeEqual(expected, actual);
}

export interface ProfileBrokerOptions {
  scope: ProfileScope;
  installation?: Installation;
  config: () => WebDelegationConfig;
  archive: WebExecutionOptions["archive"];
  runtime: (signal: AbortSignal, progress: (line: string) => void, onActivity?: () => void) => NonNullable<WebExecutionOptions["createRuntime"]>;
  /** A separate, human-only visible window; not a BrowserHost delegation lease. */
  inspect?: (url: string, options?: WebInspectionOpenOptions) => Pick<WebInspectionWindow, "ready" | "closed" | "close" | "lastUrl">;
  close: () => Promise<void>;
  idleMilliseconds?: number;
  /** In-process test clock override; not a user configuration setting. */
  detachedObservationMilliseconds?: number;
  /** In-process test clock override; not a user configuration setting. */
  silentAnswerMilliseconds?: number;
  quietNoticeMilliseconds?: number;
}

/** Called only by the owner of the existing Electron profile singleton lock. */
export async function serveProfileBroker(options: ProfileBrokerOptions): Promise<{ closed: Promise<void>; close: () => Promise<void>; requestShutdown: () => Promise<boolean> }> {
  const { scope, archive } = options;
  const token = randomBytes(32).toString("hex");
  const generation = randomUUID();
  const jobs = new Map<string, { keys: Set<string>; owner?: string; ask?: AskJob }>();
  const countOwnerActive = (owner: string) => [...jobs.values()].filter(job => job.owner === owner).length;
  const liveOwners = new Map<string, { sessionId?: string; taskId?: string }>();
  const controls = new Map<string, ActiveControl>();
  const turnControls = new Map<string, ActiveTurnControl>();
  let inspecting = false;
  let inspectionIsHumanAction = false;
  let cleaning = false;
  let autoCleanupPending = false;
  let automaticCleanup: { controller: AbortController; done: Promise<void> } | undefined;
  let preempting = 0;
  let inspection: ReturnType<NonNullable<ProfileBrokerOptions["inspect"]>> | undefined;
  let verificationFlush: Promise<void> | undefined;
  const openVerificationGate = (action: DelegationHumanAction = "verification") => {
    const { state, newlyActivated } = activateVerificationGate(scope, action);
    if (newlyActivated) {
      emitDiagnosticEvent("tela_work", "web_verification_gate_opened", {
        provider_kind: scope.providerId,
        profile_slot: scope.profileSlot,
      });
    }
    return state;
  };
  const launchHumanActionWindow = (action: DelegationHumanAction): { readonly windowOpened: boolean; readonly userClosed: boolean } => {
    if (inspection) return { windowOpened: true, userClosed: false };
    const gate = readVerificationGate(scope);
    if (gate.userClosedWindow) return { windowOpened: false, userClosed: true };
    if (!options.inspect || !hasInteractiveDisplay() || closing) return { windowOpened: false, userClosed: false };
    const profile = resolveWebProfile(scope.providerId, scope.profileSlot);
    const copy = humanActionWindowCopy(action);
    let autoClosed = false;
    let sawNonVerifiedOrLoaded = false;
    try {
      const window = options.inspect(profile.entrypoint, {
        title: copy.title,
        notice: copy.notice,
        onUrlChange(navUrl: string) {
          if (inspection !== window || autoClosed) return;
          if (!isVerifiedInspectionUrl(navUrl, profile.entrypoint)) {
            sawNonVerifiedOrLoaded = true;
            return;
          }
          if (!sawNonVerifiedOrLoaded) return;
          autoClosed = true;
          window.close();
        },
      });
      inspection = window;
      inspecting = true;
      inspectionIsHumanAction = true;
      clearTimeout(idle);
      const release = () => {
        if (inspection !== window) return;
        inspecting = false;
        inspectionIsHumanAction = false;
        inspection = undefined;
        const currentGate = readVerificationGate(scope);
        if (currentGate.active) {
          const observedUrl = window.lastUrl?.();
          const verified = autoClosed
            || isVerifiedInspectionUrl(observedUrl, profile.entrypoint);
          if (verified) {
            clearVerificationGate(scope);
            emitDiagnosticEvent("tela_work", "web_verification_gate_cleared", {
              provider_kind: scope.providerId, profile_slot: scope.profileSlot,
            });
            flushVerificationQueue();
          } else {
            setVerificationUserClosedWindow(scope, true);
          }
        }
        scheduleIdle();
      };
      void window.closed.then(release, () => { release(); });
      void window.ready.catch(() => { release(); });
      return { windowOpened: true, userClosed: false };
    } catch {
      return { windowOpened: false, userClosed: false };
    }
  };
  const queueForVerification = (request: WebAskRequest, action: DelegationHumanAction = "verification") => {
    const { state, entry, newlyActivated } = enqueueVerificationRequest(scope, request, action);
    if (newlyActivated) {
      emitDiagnosticEvent("tela_work", "web_verification_gate_opened", {
        provider_kind: scope.providerId,
        profile_slot: scope.profileSlot,
      });
    }
    const { windowOpened, userClosed } = launchHumanActionWindow(action);
    return buildHumanActionWaitingResult({
      scope, entry, state, action, windowOpened, windowClosedByUser: userClosed,
    });
  };
  let runAdmittedAsk!: (
    askRequest: WebAskRequest,
    opts: {
      readonly config: WebDelegationConfig;
      readonly limit: number;
      readonly write: (value: unknown) => void;
      readonly controller: AbortController;
      readonly setDisconnect?: (fn: () => void) => void;
      readonly fromQueueId?: string;
      readonly queuedSessionId?: string;
    },
  ) => Promise<{ readonly result: unknown; readonly requestFingerprint?: string }>;
  const flushVerificationQueue = () => {
    if (verificationFlush || closing || inspecting) return;
    const pending = readVerificationGate(scope).queue.filter(item => item.status === "queued");
    if (!pending.length) return;
    const flushController = new AbortController();
    verificationFlush = (async () => {
      try {
        for (const item of pending) {
          if (closing || inspecting || readVerificationGate(scope).active) break;
          const current = readVerificationGate(scope).queue.find(q => q.queueId === item.queueId);
          if (!current || current.status !== "queued") continue;
          updateQueuedVerificationStatus(scope, item.queueId, "running");
          try {
            const config = options.config();
            const limit = webConcurrency(config, scope.providerId, scope.profileSlot);
            const { result } = await runAdmittedAsk(item.request, {
              config, limit, write: () => {}, controller: flushController,
              fromQueueId: item.queueId, queuedSessionId: item.sessionId,
            });
            if (result && typeof result === "object" && (result as Record<string, unknown>).status === "waiting_verification") {
              break;
            }
            const resolvedSessionId = result && typeof result === "object" && "session" in result
              ? (result as { session?: { id?: string } }).session?.id : undefined;
            updateQueuedVerificationStatus(scope, item.queueId, "completed", undefined, Date.now(), resolvedSessionId);
          } catch (error) {
            const action = humanActionFromError(error);
            if (action) {
              updateQueuedVerificationStatus(scope, item.queueId, "queued");
              openVerificationGate(action);
              launchHumanActionWindow(action);
              break;
            }
            updateQueuedVerificationStatus(scope, item.queueId, "failed", error instanceof Error ? error.message : String(error));
          }
        }
      } finally {
        verificationFlush = undefined;
        scheduleIdle();
      }
    })();
  };
  const closeInspection = async () => {
    const window = inspection;
    if (!window) return false;
    window.close();
    await window.closed;
    return true;
  };
  let idle: ReturnType<typeof setTimeout> | undefined, closing = false;
  let done!: () => void, failed!: (error: unknown) => void;
  const closed = new Promise<void>((resolve, reject) => { done = resolve; failed = reject; });
  let descriptor: Descriptor;
  const path = descriptorPath(scope);
  const stopDetached = (ask: AskJob, reason: "deadline" | "shutdown") => {
    if (ask.controller.signal.aborted) return;
    emitDiagnosticEvent("tela_work", "web_detached_observation_stopped", {
      reason_class: reason, ...(ask.receipt ? { turn_fingerprint: diagnosticFingerprint(ask.receipt.turnId) } : {}),
    });
    ask.controller.abort();
  };
  const clearDetachedTimer = (ask: AskJob) => { clearTimeout(ask.detachedTimer); delete ask.detachedTimer; };
  const subscribe = (ask: AskJob, listener: (line: string) => void) => {
    clearDetachedTimer(ask);
    ask.listeners.add(listener);
    return () => {
      if (!ask.listeners.delete(listener) || ask.listeners.size || ask.controller.signal.aborted) return;
      if (!ask.receipt) { ask.controller.abort(); return; }
      emitDiagnosticEvent("tela_work", "web_observer_detached", {
        turn_fingerprint: diagnosticFingerprint(ask.receipt.turnId), status: ask.receipt.status,
      });
      ask.detachedTimer = setTimeout(() => stopDetached(ask, "deadline"), options.detachedObservationMilliseconds ?? detachedObservationMs);
    };
  };
  const close = async () => {
    if (closing) return closed;
    closing = true; clearTimeout(idle);
    try {
      if (automaticCleanup) {
        automaticCleanup.controller.abort();
        await automaticCleanup.done;
      }
      const detached = [...jobs.values()].flatMap(job => job.ask && !job.ask.listeners.size ? [job.ask] : []);
      for (const ask of detached) stopDetached(ask, "shutdown");
      await Promise.allSettled(detached.map(ask => ask.result));
      // Close first so even an in-flight inspection navigation can settle.
      await closeInspection();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await options.close();
      if (readDescriptor(scope)?.generation === generation) rmSync(path, { force: true });
      done();
    } catch (error) { failed(error); throw error; }
  };
  const retire = async () => {
    if (jobs.size || inspecting || cleaning || closing || verificationFlush) return;
    if (autoCleanupPending && isRemoteCleanupSupportedProvider(scope.providerId) && !readVerificationGate(scope).active) {
      autoCleanupPending = false;
      try {
        // Read the live setting at retirement, not the earlier ask's snapshot.
        const config = options.config();
        if (config.conversationPolicy.cleanup === "auto" && isWebProfileEnabled(config, scope.providerId, scope.profileSlot)) {
          cleaning = true;
          const controller = new AbortController();
          const done = (async () => {
            try {
              await withDiagnosticContext({ scope_fingerprint: diagnosticFingerprint(scope.providerId + ":" + scope.profileSlot) }, async () => {
                const result = await runWebCleanup({ providerId: scope.providerId, profileSlot: scope.profileSlot }, {
                  config, archive, signal: controller.signal, createRuntime: options.runtime(controller.signal, () => {}),
                });
                emitDiagnosticEvent("tela_work", "web_automatic_cleanup_finished", {
                  attempted: result.results.length, verified_missing: result.results.filter(item => item.status === "deleted" || item.status === "already_missing").length,
                  user_continued: result.results.filter(item => item.status === "user_continued").length,
                });
              });
            } catch (error) {
              const action = humanActionFromError(error);
              if (action) {
                openVerificationGate(action);
              }
              if (!controller.signal.aborted) emitDiagnosticEvent("tela_work", "web_automatic_cleanup_failed", {});
            }
          })();
          automaticCleanup = { controller, done };
          await done;
        }
      } catch { emitDiagnosticEvent("tela_work", "web_automatic_cleanup_failed", {}); }
      finally { automaticCleanup = undefined; cleaning = false; }
    }
    if (!jobs.size && !inspecting && !closing && !preempting && !verificationFlush) await close();
  };
  const scheduleIdle = () => {
    clearTimeout(idle);
    if (!jobs.size && !inspecting && !cleaning && !closing && !preempting && !verificationFlush) idle = setTimeout(() => { void retire().catch(() => {}); }, options.idleMilliseconds ?? idleMs);
  };
  const aliases = (sessionId: string | undefined): Set<string> => {
    const keys = new Set<string>();
    if (sessionId === undefined) return keys;
    keys.add(sessionId);
    const record = archive.read(sessionId);
    if (record) {
      if (record.session.providerId !== scope.providerId || record.session.profileSlot !== scope.profileSlot) throw new WebAskRefusal("target_mismatch", "Session belongs to another profile", "broker_admission");
      if (record.session.conversationId) keys.add("conversation:" + record.session.conversationId);
      if (record.session.conversationUrl) keys.add("url:" + record.session.conversationUrl);
    }
    if (scope.providerId === "gemini") {
      const task = findSavedWebTask(scope.profileSlot, sessionId, record);
      if (task) for (const key of [task.taskId, task.archiveSessionId, task.sessionId,
        task.conversationId && "conversation:" + task.conversationId, task.conversationUrl && "url:" + task.conversationUrl]) if (key) keys.add(key);
    }
    return keys;
  };
  runAdmittedAsk = async (askRequest, opts) => {
    const { config, limit, write, controller, setDisconnect, fromQueueId, queuedSessionId } = opts;
    let askOwner: string | undefined;
    if (askRequest.owner !== undefined) {
      try { askOwner = normalizeWebOwner(askRequest.owner); }
      catch (error) { throw new WebAskRefusal("invalid_request", error instanceof Error ? error.message : String(error), "broker_admission"); }
    }
    if (jobs.size >= limit) {
      const active = jobs.size;
      write({ progress: `capacity_full provider=${scope.providerId} slot=${scope.profileSlot} active=${active}/${limit} not_submitted` });
      const ownerActive = askOwner !== undefined ? countOwnerActive(askOwner) : undefined;
      const alternatives = (await webCapacity(config, scope.providerId, askOwner))
        .filter(row => row.profileSlot !== scope.profileSlot && isWebProfileEnabled(config, row.providerId, row.profileSlot) && (row.free ?? 0) > 0);
      return {
        result: {
          error: "profile_capacity", ...scope, active,
          ...(askOwner !== undefined ? { owner: askOwner, ownerActive } : {}),
          limit, submissionState: "not_submitted", alternatives,
        },
      };
    }
    const keys = aliases(askRequest.sessionId);
    if (queuedSessionId) keys.add(queuedSessionId);
    if ([...jobs.values()].some(owned => [...keys].some(key => owned.keys.has(key)))) {
      return { result: { error: "session_busy", ...scope, submissionState: "not_submitted" } };
    }
    clearTimeout(idle);
    const jobId = randomUUID();
    const requestFingerprint = diagnosticFingerprint(jobId);
    const ask: AskJob = {
      mode: askRequest.mode,
      kind: askRequestKind(askRequest),
      requestFingerprint,
      ...(queuedSessionId ? { queuedSessionId } : {}),
      controller,
      listeners: new Set(),
    };
    jobs.set(jobId, { keys, ...(askOwner !== undefined ? { owner: askOwner } : {}), ask });
    setDisconnect?.(subscribe(ask, line => write({ progress: line })));
    liveOwners.set(jobId, {});
    const claim = (aliasesToAdd: (string | undefined)[]) => {
      for (const key of aliasesToAdd) {
        if (!key) continue;
        if ([...jobs.entries()].some(([id, owned]) => id !== jobId && owned.keys.has(key))) throw new WebAskRefusal("session_busy", "Conversation is already owned by another Web job", "broker_admission");
        keys.add(key);
      }
    };
    const execution: WebExecutionOptions = {
      config, archive, eventDriven: true, signal: controller.signal,
      createRuntime: options.runtime(controller.signal, line => {
        for (const listener of ask.listeners) listener(line);
      }, () => ask.quiet?.active()),
      onSubmittedTurn(result) {
        if (ask.receipt?.turnId === result.turn.id) return;
        ask.quiet?.stop();
        ask.quiet = watchQuiet((ms, last) => {
          const line = quietNotice(ms, last, `Keep waiting, look at it with: tela web inspect --provider ${scope.providerId} --slot ${scope.profileSlot} --session ${result.session.id}, or stop it with: tela web cancel --session ${result.session.id}`);
          for (const listener of ask.listeners) listener(line);
        }, options.quietNoticeMilliseconds);
        ask.receipt = {
          sessionId: result.session.id, turnId: result.turn.id, status: result.turn.status, submittedAt: result.turn.updatedAt,
          ...(result.runtimeSessionId ? { runtimeSessionId: result.runtimeSessionId } : {}),
          ...(result.taskId ? { taskId: result.taskId } : {}),
        };
        emitDiagnosticEvent("tela_work", "web_ask_submitted_receipt", {
          provider_kind: scope.providerId, profile_slot: scope.profileSlot,
          mode: ask.mode, kind: ask.kind,
          delegation_fingerprint: diagnosticFingerprint(ask.receipt.sessionId),
          turn_fingerprint: diagnosticFingerprint(ask.receipt.turnId),
          ...(ask.receipt.taskId ? { task_fingerprint: diagnosticFingerprint(ask.receipt.taskId) } : {}),
          status: ask.receipt.status, state: "submitted", submitted: true,
          archive_error: Boolean(result.archiveError),
        });
        for (const listener of ask.listeners) listener(submittedReceiptLine(ask.receipt, scope));
        if (ask.mode === "chat" && result.turn.status === "running") {
          ask.runningTurn = result;
          const line = chatProgressLine(ask);
          if (line) for (const listener of ask.listeners) listener(line);
          ask.silentTimer = setTimeout(() => {
            if (!ask.runningTurn || ask.runningTurn.turn.answerProgress?.lastGrowthAt) return;
            const line = `${chatProgressLine(ask)} Gemini accepted the prompt but has not started answering. Keep waiting, or cancel with: tela web cancel --session ${ask.receipt!.sessionId}`;
            for (const listener of ask.listeners) listener(line);
          }, options.silentAnswerMilliseconds ?? 60_000);
        }
      },
      onRunningTurn(result) {
        if (ask.mode !== "chat") return;
        const started = Boolean(ask.runningTurn?.turn.answerProgress?.lastGrowthAt);
        ask.runningTurn = result;
        if (!started && result.turn.answerProgress?.lastGrowthAt) {
          const line = chatProgressLine(ask);
          if (line) for (const listener of ask.listeners) listener(line);
        }
      },
      onSessionOwner(session) {
        liveOwners.get(jobId)!.sessionId = session.id;
        claim([session.id, session.conversationId && "conversation:" + session.conversationId,
          session.conversationUrl && "url:" + session.conversationUrl]);
      },
      claimTask(identity) { claim([identity.taskId, identity.sessionId]); },
      onActiveTask(identity, control) {
        liveOwners.get(jobId)!.taskId = identity.taskId;
        claim([...aliases(identity.taskId), identity.taskId, identity.sessionId]);
        controls.set(identity.taskId, { identity, control });
        return () => { controls.delete(identity.taskId); };
      },
      onActiveTurn(identity, steer, cancel) {
        const key = jobId + ":" + identity.turnId;
        turnControls.set(key, { identity, steer, cancel, ask });
        return () => { turnControls.delete(key); delete ask.runningTurn; clearTimeout(ask.silentTimer); };
      },
    };
    let clearedGateAfterSuccess = false;
    const resultPromise = withDiagnosticContext({
      request_fingerprint: requestFingerprint,
      scope_fingerprint: diagnosticFingerprint(scope.providerId + ":" + scope.profileSlot),
    }, async () => {
      if (isRemoteCleanupSupportedProvider(scope.providerId)) autoCleanupPending = true;
      try {
        const askResult = await runWebAsk(askRequest, execution);
        const action = humanActionFromAskResult(askResult);
        if (action) {
          emitBrokerAskOutcome(scope, askRequest, ask, askResult);
          if (fromQueueId) {
            updateQueuedVerificationStatus(scope, fromQueueId, "queued");
            const state = openVerificationGate(action);
            const { windowOpened, userClosed } = launchHumanActionWindow(action);
            const entry = state.queue.find(q => q.queueId === fromQueueId)!;
            return buildHumanActionWaitingResult({ scope, entry, state, action, windowOpened, windowClosedByUser: userClosed });
          }
          return queueForVerification(askRequest, action);
        }
        if (!fromQueueId && readVerificationGate(scope).active) {
          clearedGateAfterSuccess = true;
        }
        if (isWebExistingDraftResult(askResult)) {
          emitBrokerAskOutcome(scope, askRequest, ask, askResult);
          return askResult;
        }
        const { transcript, ...rest } = askResult;
        const result = {
          ...withWebInspectionHint(rest),
          ...(transcript ? {
            transcript: {
              sessionId: transcript.session.id, providerId: transcript.session.providerId, mode: transcript.session.mode,
              profileSlot: transcript.session.profileSlot, conversationId: transcript.session.conversationId, conversationUrl: transcript.session.conversationUrl,
              status: transcript.session.status, updatedAt: transcript.session.updatedAt, turnCount: transcript.turns.length,
              model: transcript.model, reasoningEffort: transcript.reasoningEffort,
              ...(transcript.session.callerReason !== undefined ? { callerReason: transcript.session.callerReason } : {}),
              archivedAt: transcript.archivedAt,
            },
          } : {}),
        };
        emitBrokerAskOutcome(scope, askRequest, ask, askResult);
        return result;
      } catch (error) {
        const action = humanActionFromError(error);
        if (action && !ask.receipt) {
          if (fromQueueId) {
            updateQueuedVerificationStatus(scope, fromQueueId, "queued");
            const state = openVerificationGate(action);
            const { windowOpened, userClosed } = launchHumanActionWindow(action);
            const entry = state.queue.find(q => q.queueId === fromQueueId)!;
            return buildHumanActionWaitingResult({ scope, entry, state, action, windowOpened, windowClosedByUser: userClosed });
          }
          return queueForVerification(askRequest, action);
        }
        emitBrokerAskThrownOutcome(scope, askRequest, ask, liveOwners.get(jobId), controller.signal.aborted, error);
        if (error instanceof WebAskRefusal && !error.requestFingerprint) {
          throw new WebAskRefusal(error.code, error.message, error.stage, error.submissionState, requestFingerprint, error.humanAction);
        }
        throw error;
      }
    });
    ask.result = resultPromise;
    try {
      return { result: await resultPromise, requestFingerprint };
    } finally {
      clearDetachedTimer(ask);
      ask.quiet?.stop();
      ask.listeners.clear();
      jobs.delete(jobId);
      liveOwners.delete(jobId);
      if (clearedGateAfterSuccess) {
        if (inspection && inspectionIsHumanAction) {
          const activeWindow = inspection;
          inspection = undefined;
          inspecting = false;
          inspectionIsHumanAction = false;
          activeWindow.close();
        }
        clearVerificationGate(scope);
        emitDiagnosticEvent("tela_work", "web_verification_gate_cleared", {
          provider_kind: scope.providerId, profile_slot: scope.profileSlot,
        });
        flushVerificationQueue();
      }
      scheduleIdle();
    }
  };
  const server = createServer(async (incoming, response) => {
    response.setHeader("Content-Type", "application/x-ndjson");
    const write = (value: unknown) => { if (!response.destroyed && !response.writableEnded) response.write(JSON.stringify(value) + "\n"); };
    const end = (value: unknown) => { write(value); if (!response.destroyed) response.end(); };
    if (incoming.method !== "POST" || incoming.url !== "/web" || !authorized(incoming.headers.authorization, token)) {
      incoming.resume(); response.statusCode = 403; end({ error: "Web broker authentication failed" }); return;
    }
    let jobId: string | undefined;
    let requestFingerprint: string | undefined;
    let preempted = false;
    const controller = new AbortController();
    let disconnect = () => controller.abort();
    response.once("close", () => { if (!response.writableEnded) disconnect(); });
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of incoming) {
        const buffer = Buffer.from(chunk); bytes += buffer.length;
        if (bytes > 16 * 1024 * 1024) throw Error("Web request exceeds local IPC capacity");
        chunks.push(buffer);
      }
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as BrokerRequest;
      const config = options.config();
      const limit = webConcurrency(config, scope.providerId, scope.profileSlot);
      if (message.kind === "status") {
        const requestedOwner = normalizeWebOwner(message.owner);
        const gate = readVerificationGate(scope);
        const queuedVerificationCount = gate.queue.filter(item => item.status === "queued").length;
        end({ result: { ...scope, active: jobs.size,
          ...(requestedOwner !== undefined ? { ownerActive: countOwnerActive(requestedOwner) } : {}),
          inspectActive: inspecting, ...(cleaning ? { cleanupActive: true } : {}), limit,
          ...(gate.active ? { verificationPaused: true } : {}),
          ...(queuedVerificationCount > 0 ? { queuedVerificationCount } : {}),
          ...(message.includeSubmittedSessions ? { submittedSessions: [...jobs.values()].flatMap(({ ask }) =>
            !ask || ask.controller.signal.aborted || !ask.receipt
              ? [] : [ask.receipt.turnId, ...(ask.receipt.taskId ? [ask.receipt.taskId] : [])]),
            secondsSinceLastActivity: Object.fromEntries([...jobs.values()].flatMap(({ ask }) => {
              if (!ask?.receipt || !ask.quiet) return [];
              const seconds = Math.max(0, Math.floor((Date.now() - ask.quiet.lastActivityAt) / 1_000));
              return [ask.receipt.turnId, ...(ask.receipt.taskId ? [ask.receipt.taskId] : [])].map(id => [id, seconds]);
            })),
            answerActivity: Object.fromEntries([...turnControls.values()].flatMap(({ identity, ask }) => {
              const activity = chatAnswerActivity(ask);
              return activity ? [[identity.turnId, activity]] : [];
            })) } : {}) } });
        return;
      }
      if (closing) throw new WebAskRefusal("broker_unavailable", "Web broker is closing; request was not submitted", "broker_admission");
      controller.signal.throwIfAborted();
      if (cleaning && message.kind === "ask" && automaticCleanup) {
        preempted = true;
        preempting++;
        autoCleanupPending = true;
        const active = automaticCleanup;
        active.controller.abort();
        await active.done;
        if (closing) throw new WebAskRefusal("broker_unavailable", "Web broker is closing; request was not submitted", "broker_admission");
        controller.signal.throwIfAborted();
      }
      if (inspecting && !(message.kind === "inspect" && message.request.close)
        && !(inspectionIsHumanAction && (message.kind === "ask" || message.kind === "models" || message.kind === "inspect" || message.kind === "cleanup"
          || (message.kind === "control" && message.request.command === "cancel")))) {
        end({ result: { error: "inspect_active", ...scope, submissionState: "not_submitted" } }); return;
      }
      if (cleaning) { end({ result: { error: "cleanup_active", ...scope, submissionState: "not_submitted" } }); return; }
      if (!["ask", "models", "control", "inspect", "cleanup"].includes(message.kind)) throw Error("Unknown Web broker operation");
      const request = message.request;
      const controlProvider = message.kind === "control" ? (message.request.providerId ?? "gemini") : undefined;
      const controlMode = message.kind === "control" ? (message.request.mode ?? "task") : undefined;
      if (message.kind === "control" && message.request.command === "cancel" && cancelQueuedVerificationRequest(scope, message.request.sessionId)) {
        end({ result: { ok: true, status: "cancelled", queueId: message.request.sessionId, sessionId: message.request.sessionId, submissionState: "not_submitted" } });
        return;
      }
      if (request.profileSlot !== scope.profileSlot
        || ("providerId" in request && request.providerId !== undefined && request.providerId !== scope.providerId)
        || (controlProvider !== undefined && controlProvider !== scope.providerId)
        || (message.kind === "control" && message.request.command === "cancel" && scope.providerId !== "gemini")) {
        throw new WebAskRefusal("target_mismatch", "Web broker profile does not match", "broker_admission");
      }
      let askOwner: string | undefined;
      if (message.kind === "ask") {
        if (message.request.owner !== undefined) {
          try { askOwner = normalizeWebOwner(message.request.owner); }
          catch (error) { throw new WebAskRefusal("invalid_request", error instanceof Error ? error.message : String(error), "broker_admission"); }
        }
        if (message.request.connector !== undefined && !message.request.connector.trim()) {
          throw new WebAskRefusal("invalid_request", "--connector requires a value", "broker_admission");
        }
        if (message.request.connector !== undefined && message.request.noConnector === true) {
          throw new WebAskRefusal("invalid_request", "--connector and --no-connector are mutually exclusive", "broker_admission");
        }
        if (scope.providerId === "ai-studio"
          && (message.request.connector !== undefined || message.request.noConnector === true || message.request.effort !== undefined)) {
          throw new WebAskRefusal("invalid_request", "AI Studio Playground does not support --effort or --connector", "broker_admission");
        }
      }
      if (message.kind === "cleanup") {
        if (!isRemoteCleanupSupportedProvider(scope.providerId)) {
          end({ result: { ...message.request, limit: REMOTE_CLEANUP_LIMIT, supported: false, results: [] } });
          return;
        }
        const gate = readVerificationGate(scope);
        if (gate.active) {
          end({ result: { error: "verification_required", ...scope, submissionState: "not_submitted", inspectCommand: gate.inspectCommand } });
          return;
        }
        try {
          resolveWebDelegationTarget(config, { providerId: scope.providerId, mode: "chat", profileSlot: scope.profileSlot });
        } catch (error) {
          throw new CliRefusalError(error instanceof Error ? error.message : String(error));
        }
        if (jobs.size) { end({ result: { error: "delegation_active", ...scope, active: jobs.size, submissionState: "not_submitted" } }); return; }
        // Reserve the whole profile synchronously until the last verification
        // and archive update. No ask or inspection can overlap maintenance.
        clearTimeout(idle);
        autoCleanupPending = false; // Explicit pass satisfies any pending idle pass.
        cleaning = true;
        jobId = randomUUID(); jobs.set(jobId, { keys: new Set() });
        try {
          const result = await runWebCleanup(message.request, { config, archive, signal: controller.signal,
            createRuntime: options.runtime(controller.signal, line => write({ progress: line })) }, "manual");
          end({ result });
        } catch (error) {
          const action = humanActionFromError(error);
          if (action) {
            const opened = openVerificationGate(action);
            end({ result: { error: "verification_required", ...scope, submissionState: "not_submitted", inspectCommand: opened.inspectCommand } });
            return;
          }
          throw error;
        } finally { cleaning = false; }
        return;
      }
      if (message.kind === "inspect") {
        const activeJobId = jobs.keys().next().value;
        const owner = liveOwners.values().next().value;
        if (jobs.size) {
          const turnId = owner?.sessionId && archive.read(owner.sessionId)?.turns.at(-1)?.id;
          end({ result: { error: "delegation_active", ...scope, submissionState: "not_submitted", active: jobs.size,
            ...(activeJobId ? { activeJobId } : {}),
            ...(owner?.sessionId ? { activeSessionId: owner.sessionId } : {}),
            ...(turnId ? { activeTurnId: turnId } : {}),
            ...(owner?.taskId ? { activeTaskId: owner.taskId } : {}) } }); return;
        }
        if (message.request.close) {
          if (message.request.sessionId !== undefined) throw new CliRefusalError("web inspect --close cannot be combined with --session");
          const didClose = await closeInspection();
          end({ result: { status: didClose ? "inspect_closed" : "inspect_not_open", ...scope } });
          return;
        }
        if (inspection && inspectionIsHumanAction && !message.request.sessionId) {
          end({ result: { status: "inspect_open", ...scope, url: resolveWebProfile(scope.providerId, scope.profileSlot).entrypoint } });
          return;
        }
        setVerificationUserClosedWindow(scope, false);
        // An unresolved (e.g. unconfirmed) turn has no live observer; inspecting it is
        // the point. Its result is still adopted only through read-only reconcile.
        const selection = message.request;
        const record = selection.sessionId ? archive.read(selection.sessionId) : undefined;
        const savedTask = selection.sessionId && scope.providerId === "gemini" && !record?.session.conversationUrl
          ? findSavedWebTask(scope.profileSlot, selection.sessionId) : undefined;
        if (selection.sessionId && !record && !savedTask) throw new CliRefusalError("Unknown delegation session: " + selection.sessionId);
        if (record && (record.session.providerId !== scope.providerId || record.session.profileSlot !== scope.profileSlot))
          throw new CliRefusalError("Inspection session belongs to another profile");
        const observedUrl = record?.session.conversationUrl ?? savedTask?.conversationUrl;
        if (selection.sessionId && !observedUrl) throw new CliRefusalError("Inspection session has no provider-observed URL");
        const url = webInspectionUrl(resolveWebProfile(scope.providerId, scope.profileSlot), observedUrl);
        if (!options.inspect) throw new CliRefusalError("Web inspection window is unavailable");
        inspecting = true; clearTimeout(idle);
        inspectionIsHumanAction = false;
        try {
          const window = options.inspect(url);
          inspection = window;
          const release = () => {
            if (inspection !== window) return;
            inspecting = false; inspection = undefined;
            inspectionIsHumanAction = false;
            const gate = readVerificationGate(scope);
            if (gate.active) {
              const observedUrl = window.lastUrl?.();
              const verified = observedUrl === undefined
                || isVerifiedInspectionUrl(observedUrl, resolveWebProfile(scope.providerId, scope.profileSlot).entrypoint);
              if (verified) {
                clearVerificationGate(scope);
                emitDiagnosticEvent("tela_work", "web_verification_gate_cleared", {
                  provider_kind: scope.providerId, profile_slot: scope.profileSlot,
                });
                flushVerificationQueue();
              }
            }
            scheduleIdle();
          };
          void window.closed.then(release, error => {
            release();
            failed(error);
            void close().catch(() => {});
          });
          await window.ready;
          if (inspection !== window || closing) throw Error("Inspection window was closed before navigation completed");
          end({ result: { status: "inspect_open", ...scope, url,
            ...(selection.sessionId ? { sessionId: selection.sessionId } : {}) } });
        } catch (error) {
          if (!inspection) { inspecting = false; scheduleIdle(); }
          throw error;
        }
        return;
      }
      const keys = aliases("sessionId" in request ? request.sessionId : undefined);
      const isControlCancel = message.kind === "control" && message.request.command === "cancel";
      const isReadOnlyObservation = message.kind === "ask" && isReadOnlyAskObservation(message.request);
      if (!isControlCancel && !isReadOnlyObservation) {
        try {
          resolveWebDelegationTarget(config, {
            providerId: scope.providerId,
            mode: message.kind === "control" ? controlMode! : message.request.mode,
            profileSlot: scope.profileSlot,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (message.kind === "ask") throw new WebAskRefusal("invalid_request", detail, "broker_admission");
          throw new CliRefusalError(detail);
        }
      }
      if (message.kind === "control") {
        if (scope.providerId === "gemini" && controlMode === "task") {
          const active = [...controls.values()].find(item => keys.has(item.identity.taskId) || keys.has(item.identity.sessionId));
          if (active) {
            const operation: LiveControlOperation = message.request.command === "steer"
              ? { command: "steer", instruction: message.request.instruction, steeringId: randomUUID(),
                ...(message.request.attachments ? { attachments: message.request.attachments } : {}) } : { command: "cancel" };
            end({ result: await active.control(operation) }); return;
          }
        } else {
          const operation = message.request;
          const matches = [...turnControls.values()].filter(item =>
            item.identity.mode === controlMode
            && (item.identity.sessionId === operation.sessionId || item.identity.runtimeSessionId === operation.sessionId));
          if (matches.length === 0) {
            if (operation.command === "cancel" && operation.liveOnly) {
              if ([...jobs.values()].some(job => [...keys].some(key => job.keys.has(key)))) {
                throw new CliRefusalError("The session still owns a browser job that is settling; retry close after it releases");
              }
              end({ result: { status: "not_running" } }); return;
            }
            throw new CliRefusalError("No active live turn is running for session " + operation.sessionId);
          }
          if (matches.length > 1) {
            throw new CliRefusalError("Multiple active live turns match session " + message.request.sessionId);
          }
          const active = matches[0]!;
          if (operation.command === "cancel") {
            if (operation.turnId !== undefined && operation.turnId !== active.identity.turnId) {
              throw new CliRefusalError("The live turn changed while closing its session");
            }
            const result = await active.cancel();
            const finished = await active.ask.result as WebAskResult | undefined;
            end({ result: { ...result, ...(finished?.runtimeError ? { runtimeError: finished.runtimeError } : {}) } });
          } else {
            end({ result: await active.steer({ instruction: operation.instruction, operationId: randomUUID() }) });
          }
          return;
        }
      }
      if (message.kind === "ask" && message.request.sessionId !== undefined && !message.request.prompt.trim()
        && !message.request.followUp && !message.request.rotate) {
        const { sessionId, mode } = message.request;
        // A saved Task ID selects that exact attempt, not a newer follow-up
        // sharing its conversation. Join only the live receipt's identities.
        const active = [...jobs.values()].map(job => job.ask).find(ask => ask?.mode === mode && !ask.controller.signal.aborted
          && (ask.queuedSessionId === sessionId
            || (ask.receipt && [ask.receipt.sessionId, ask.receipt.taskId, ask.receipt.runtimeSessionId].includes(sessionId))));
        if (active?.result) {
          if (mode === "chat" && active.runningTurn) {
            const { transcript: _transcript, ...result } = active.runningTurn;
            const line = chatProgressLine(active);
            if (line) write({ progress: line });
            end({ result: { ...withWebInspectionHint(result), answerActivity: chatAnswerActivity(active), nextAction: "wait" },
              requestFingerprint: active.requestFingerprint });
            return;
          }
          disconnect = subscribe(active, line => write({ progress: line }));
          if (active.receipt) write({ progress: submittedReceiptLine(active.receipt, scope) });
          requestFingerprint = active.requestFingerprint;
          try { end({ result: await active.result, requestFingerprint: active.requestFingerprint }); }
          finally { disconnect(); }
          return;
        }
        const queued = findQueuedVerificationBySession(scope, sessionId);
        if (queued) {
          if (queued.status === "queued") {
            const gate = readVerificationGate(scope);
            const action = gate.action ?? "verification";
            end({ result: buildHumanActionWaitingResult({
              scope, entry: queued, state: gate, action,
              windowOpened: Boolean(inspection),
              windowClosedByUser: gate.userClosedWindow === true,
            }) });
            return;
          }
          if (queued.status === "completed" && queued.resolvedSessionId) {
            const saved = archive.read(queued.resolvedSessionId);
            if (saved && saved.turns.length > 0) {
              end({ result: { session: saved.session, turn: saved.turns.at(-1)! } });
              return;
            }
          }
          if (queued.status === "running") {
            throw new WebAskRefusal("submission_unconfirmed",
              `Queued request (${sessionId}) was in flight before restart and was not resent; outcome is unknown. Check saved sessions or recover the Task before retrying.`,
              "broker_admission", "unconfirmed");
          }
          if (queued.status === "cancelled") {
            throw new WebAskRefusal("invalid_request", `Queued request (${sessionId}) was cancelled; nothing was sent.`, "broker_admission", "not_submitted");
          }
          throw new WebAskRefusal("provider_error", queued.error ?? `Queued request (${sessionId}) failed; nothing was sent.`, "broker_admission", "not_submitted");
        }
        if (!(scope.providerId === "gemini" && mode === "task")) {
          // Refused before any provider input: report it as not submitted.
          throw new WebAskRefusal("invalid_request", "No live delegation to resume for this session; nothing was sent. "
            + "Read its saved answers with web transcripts --session " + sessionId + " --full, or pass a prompt to send a new turn", "broker_admission");
        }
      }
      if (message.kind === "ask") {
        const out = await runAdmittedAsk(message.request, {
          config, limit, write, controller, setDisconnect: fn => { disconnect = fn; },
        });
        requestFingerprint = out.requestFingerprint;
        end({ result: out.result, ...(out.requestFingerprint ? { requestFingerprint: out.requestFingerprint } : {}) });
        return;
      }
      if (jobs.size >= limit) {
        const active = jobs.size;
        const ownerActive = askOwner !== undefined ? countOwnerActive(askOwner) : undefined;
        const alternatives = (await webCapacity(config, scope.providerId, askOwner))
          .filter(row => row.profileSlot !== scope.profileSlot && isWebProfileEnabled(config, row.providerId, row.profileSlot) && (row.free ?? 0) > 0);
        end({ result: { error: "profile_capacity", ...scope, active,
          ...(askOwner !== undefined ? { owner: askOwner, ownerActive } : {}),
          limit, submissionState: "not_submitted", alternatives } });
        return;
      }
      if ([...jobs.values()].some(owned => [...keys].some(key => owned.keys.has(key)))) {
        end({ result: { error: "session_busy", ...scope, submissionState: "not_submitted" } }); return;
      }
      // Reserve synchronously before any browser preparation.
      clearTimeout(idle);
      jobId = randomUUID();
      requestFingerprint = diagnosticFingerprint(jobId);
      jobs.set(jobId, { keys, ...(askOwner !== undefined ? { owner: askOwner } : {}) });
      liveOwners.set(jobId, {});
      const execution: WebExecutionOptions = { config, archive, eventDriven: true, signal: controller.signal,
        createRuntime: options.runtime(controller.signal, line => write({ progress: line })) };
      const resultPromise = withDiagnosticContext({ request_fingerprint: requestFingerprint,
        scope_fingerprint: diagnosticFingerprint(scope.providerId + ":" + scope.profileSlot) }, async () => {
        if (message.kind === "models") return runWebModels(message.request, execution);
        return runWebTaskControl(message.request, execution.createRuntime, { config, archive });
      });
      end({ result: await resultPromise, ...(requestFingerprint ? { requestFingerprint } : {}) });
    } catch (error) { const fp = requestFingerprint ?? (error instanceof WebAskRefusal ? error.requestFingerprint : undefined); end({ error: error instanceof Error ? error.message : String(error), ...(isCliRefusalError(error) ? { refusal: true } : {}), ...(error instanceof WebAskRefusal ? { askRefusal: { code: error.code, stage: error.stage, submissionState: error.submissionState, ...(error.humanAction ? { humanAction: error.humanAction } : {}) } } : {}), ...(fp ? { requestFingerprint: fp } : {}) }); }
    finally {
      if (preempted) {
        preempting--;
        if (!jobId) scheduleIdle();
      }
      if (jobId) {
        const ask = jobs.get(jobId)?.ask;
        if (ask) { clearDetachedTimer(ask); ask.listeners.clear(); }
        jobs.delete(jobId); liveOwners.delete(jobId); scheduleIdle();
      }
    }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  descriptor = { version: 1, ...scope, ...(options.installation ? { installation: options.installation } : {}), pid: process.pid, token, generation, port: (server.address() as AddressInfo).port };
  const temporary = path + ".tmp-" + generation;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify(descriptor), { mode: 0o600, flag: "wx" }); renameSync(temporary, path);
  } catch (error) { server.close(); await options.close(); throw error; }
  finally { rmSync(temporary, { force: true }); }
  scheduleIdle();
  const startupGate = readVerificationGate(scope);
  if (!startupGate.active && startupGate.queue.some(item => item.status === "queued")) {
    flushVerificationQueue();
  }
  return { closed, close, async requestShutdown() {
    if (cleaning || preempting || [...jobs.values()].some(job => !job.ask || job.ask.listeners.size)) return false;
    await close();
    return true;
  } };
}

/** Electron converts SIGTERM into before-quit on macOS. Keep the veto only
 * while the broker owns work, then leave through normal Electron shutdown. */
export function bindProfileBrokerShutdown(app: Pick<App, "on" | "removeListener">,
  broker: Pick<Awaited<ReturnType<typeof serveProfileBroker>>, "requestShutdown">): () => void {
  const request = () => { void broker.requestShutdown().catch(() => { /* broker.closed reports the failure */ }); };
  const beforeQuit = (event: Electron.Event) => { event.preventDefault(); request(); };
  app.on("before-quit", beforeQuit);
  process.on("SIGTERM", request);
  return () => { app.removeListener("before-quit", beforeQuit); process.removeListener("SIGTERM", request); };
}
