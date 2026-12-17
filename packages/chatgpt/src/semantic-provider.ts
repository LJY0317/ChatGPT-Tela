import { WebObservationUnproven, WebSubmissionUnproven, webProviderFailureReason, type WebSubmissionProofReason } from "@tela/core";
import { authorFingerprint, matchChatGptAuthor, assistantFor, baselineUserLineageKeys, promoteSteeringUserTurn, resolveAssistantLineage, type PendingSteeringProof, type TurnOwnership, type AssistantLineageResolution } from "./turn-ownership";
import { comparableAuthorText, spacedAuthorText, connectorAuthorText } from "./author-comparison";
import { createHash } from "node:crypto";
import { APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS, WEB_ACCEPTANCE_OBSERVATION_TIMEOUT_MS, conversationBodyFingerprint, hasSteeringActivity, unresolvedDelegationTurn, type ChatGptTurnRecovery } from "@tela/web-delegation-core";
import {
  BROWSER_PAGE_AUTOMATION,
  BROWSER_INPUT_OWNERSHIP,
  BROWSER_DOCUMENT_LIFETIME,
  BROWSER_NETWORK_POSTS,
  captureBrowserDiagnosticEvidence,
  captureBrowserDiagnosticCheckpoint,
  waitForUiRecheck,
  type BrowserSurfaceLease,
  type BrowserNetworkPostWindow,
} from "@tela/browser-host";
import { capturePrivateDiagnosticValue, diagnosticFingerprint, emitDiagnosticEvent, withDiagnosticContext } from "@tela/core";
import { ComposerDraftStore, composerDraftRoute, composerDraftFingerprintMatches, type ComposerDraftRecord } from "@tela/browser-host";
import { ChatGptDomSurfaceDriver } from "./dom-driver";
import { decideChatGptApproval, type ChatGptApprovalAutomationMode } from "./approval-policy";
import { ChatGptApprovalObservation, approvalPreparationFailure, approvalObservationSummary, type ApprovalObservationTransition } from "./approval-observation";
import {
  CHATGPT_SURFACE_DRIVER,
  CHATGPT_EXISTING_DRAFT_PREVIEW_MAX_CHARS,
  ChatGptExistingDraftError,
  type ChatGptComposerObservation,
  type ChatGptExistingDraftSummary,
  type ChatGptSendObservation,
  type ChatGptSurfaceDriver,
  type ChatGptSurfaceSnapshot,
  type ChatGptTurnObservation,
} from "./surface";
import type {
  ChatGptCapabilities,
  SemanticObservation,
  WebRecoveryProof,
  ChatGptPromptRequest,
  ChatGptPromptHandle,
  ChatGptPromptProvider,
  ChatGptSteerRequest,
  ChatGptSteerResult,
  ChatGptReconcileRequest, ChatGptReconcileResult, ChatGptReconcileReason,
  WebTurnEvent,
  WebApprovalWaitProjection,
  SemanticObservationReason,
} from "./index";
import { canonicalChatGptConversationId, isChatGptTemporaryChatUrl, isChatGptProvisionalConversationUrl } from "./session";
import { observeChatGptAccountIdentity } from "./account-identity";

interface TurnIdentity {
  readonly taskId: string;
  readonly turnId: string;
  readonly epochId: string;
}
interface AcceptedTurnHandle extends TurnIdentity {
  readonly providerTurnId: string;
}
interface PreparedTurn extends TurnIdentity {
  readonly text: string;
  readonly useConnector: boolean;
  readonly replaceDraft?: boolean;
  readonly wire: { readonly composerBytes: number; readonly contextBytes: number; readonly protocolBytes: number };
  readonly diagnosticLineage: NonNullable<TurnOwnership["diagnosticLineage"]>;
  readonly beforePrepare?: ChatGptPromptRequest["beforePrepare"];
  readonly beforeSend?: ChatGptPromptRequest["beforeSend"];
  readonly onRecoveryProof?: ChatGptPromptRequest["onRecoveryProof"];
  readonly onRecoveryCheckpoint?: ChatGptPromptRequest["onRecoveryCheckpoint"];
}

const RECOVERY_BASELINE_LIMIT = 256;
function boundedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].slice(0, RECOVERY_BASELINE_LIMIT);
}

/** An accepted conversation POST must begin AFTER this send activation, on the
 * owned surface, and receive exactly one successful SSE response. An auxiliary
 * provider API POST (including title generation) can never satisfy the proof.
 * These are transport facts only: they do not identify an assistant answer. */
export function chatGptNetworkSendAccepted(
  observation: ReturnType<BrowserNetworkPostWindow["snapshot"]>, activationMs: number,
): boolean {
  return acceptedPost(observation, activationMs, "conversationPost");
}

export function acceptedPost(
  observation: ReturnType<BrowserNetworkPostWindow["snapshot"]>, activationMs: number,
  kind: "conversationPost" | "steeringPost",
): boolean {
  if (observation.overflowed || !Number.isFinite(activationMs)) return false;
  const sent = observation.events.filter(event => event.stage === "sent"
    && event[kind] && event.timestampMs >= activationMs);
  if (sent.length !== 1) return false;
  // A second response without a matching SendHeaders event is still evidence
  // of competing conversation traffic, not a reason to guess ownership.
  if (observation.events.some(event => (event.conversationPost || event.steeringPost) && event.timestampMs >= activationMs
    && event.requestId !== sent[0]!.requestId)) return false;
  const response = observation.events.filter(event => event.stage === "response"
    && event.requestId === sent[0]!.requestId && event.timestampMs >= sent[0]!.timestampMs);
  return response.length === 1 && response[0]![kind] === true
    && (kind === "steeringPost" || response[0]!.streamCandidate)
    && response[0]!.httpStatus !== undefined && response[0]!.httpStatus >= 200 && response[0]!.httpStatus < 300;
}

/** A read-only reconciliation may admit one new exact author/assistant pair,
 * but a remounted baseline or an unknown parent can never be guessed. */
export function reconcileChatGptSnapshot(snapshot: ChatGptSurfaceSnapshot, recovery: ChatGptTurnRecovery):
  | { readonly state: "adopted"; readonly user: ChatGptTurnObservation; readonly assistant: ChatGptTurnObservation }
  | { readonly state: "unconfirmed"; readonly reason: Exclude<ChatGptReconcileResult, { state: "adopted" }>["reason"] } {
  if (!recovery.conversationId) return { state: "unconfirmed", reason: "conversation_missing" };
  if (canonicalChatGptConversationId(snapshot.url) !== recovery.conversationId)
    return { state: "unconfirmed", reason: "conversation_mismatch" };
  if (!recovery.baselineComplete) return { state: "unconfirmed", reason: "baseline_incomplete" };
  const keys = new Set(recovery.baselineUserKeys), anchors = new Set(recovery.baselineLineageAnchors);
  const users = snapshot.turns.filter(item => item.role === "user"
    && !keys.has(item.key) && (!item.lineageAnchor || !anchors.has(item.lineageAnchor)));
  if (!users.length) return { state: "unconfirmed", reason: "candidate_missing" };
  if (users.length !== 1) return { state: "unconfirmed", reason: "candidate_multiple" };
  const user = users[0]!;
  if (!matchChatGptAuthor(user, recovery))
    return { state: "unconfirmed", reason: "fingerprint_mismatch" };
  const assistants = assistantFor(snapshot, user.key);
  if (!assistants.length) return { state: "unconfirmed", reason: "assistant_missing" };
  if (assistants.length !== 1) return { state: "unconfirmed", reason: "assistant_multiple" };
  const assistant = assistants[0]!;
  if (user.lineageAnchor && assistant.lineageAnchor !== user.lineageAnchor)
    return { state: "unconfirmed", reason: "assistant_anchor_mismatch" };
  if (snapshot.turns.some(item => item.role === "assistant" && item.parentUserTurnKey
    && item.parentUserTurnKey !== user.key && !keys.has(item.parentUserTurnKey)))
    return { state: "unconfirmed", reason: "assistant_parent_ambiguous" };
  return { state: "adopted", user, assistant };
}

/** A reload can replace every baseline key and anchor. Only the complete
 * archived author/answer sequence can then distinguish a remount from another
 * request. This witness is never used by live acceptance or steering. */
function reconcileArchivedHistory(snapshot: ChatGptSurfaceSnapshot, request: ChatGptReconcileRequest):
  ReturnType<typeof reconcileChatGptSnapshot> | undefined {
  const block = (reason: ChatGptReconcileReason) => ({ state: "unconfirmed" as const, reason });
  const record = request.archivedHistory;
  const recovery = request.recovery;
  if (!request.finalOnly || !record) return;
  if (record.session.id !== request.sessionId
    || record.session.providerId !== "chatgpt" || record.session.mode !== "chat"
    || record.session.kind !== "saved" || record.session.status !== "ready"
    || record.session.historyTruncated || record.session.remoteDeletedAt
    || !record.session.accountFingerprint || !recovery.conversationId
    || record.session.conversationId !== recovery.conversationId
    || canonicalChatGptConversationId(snapshot.url) !== recovery.conversationId || !recovery.baselineComplete)
    return block("archived_history_incomplete");
  const turns = record.turns.filter(turn => turn.submissionState !== "not_submitted");
  const latest = turns.at(-1);
  if (!latest || latest.id !== request.turnId || record.turns.at(-1) !== latest
    || latest.chatGptRecovery?.questionFingerprint !== recovery.questionFingerprint
    || !unresolvedDelegationTurn(latest) || turns.some(hasSteeringActivity)
    || turns.length < 2 || recovery.baselineUserKeys.length !== turns.length - 1)
    return block("archived_history_incomplete");
  const users = snapshot.turns.filter(turn => turn.role === "user");
  if (users.length > turns.length || new Set(snapshot.turns.map(turn => turn.key)).size !== snapshot.turns.length)
    return block("candidate_multiple");
  if (users.length < turns.length) return block("archived_history_incomplete");
  if (snapshot.turns.length < turns.length * 2) return block("assistant_missing");
  if (snapshot.turns.length > turns.length * 2) return block("assistant_multiple");
  const anchors = users.flatMap(user => user.lineageAnchor ? [user.lineageAnchor] : []);
  if (new Set(anchors).size !== anchors.length) return block("candidate_multiple");
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    const proof = turn.chatGptRecovery;
    const user = snapshot.turns[i * 2]!;
    const assistant = snapshot.turns[i * 2 + 1]!;
    if (!proof?.baselineComplete || proof.conversationId !== recovery.conversationId
      || proof.baselineUserKeys.length !== i) return block("archived_history_incomplete");
    if (users.filter(candidate => matchChatGptAuthor(candidate, proof)).length > 1) return block("candidate_multiple");
    if (!matchChatGptAuthor(user, proof)) return block(i < turns.length - 1 ? "archived_author_mismatch"
      : user.userPayloadReason === "ambiguous_author_root" ? "author_payload_ambiguous" : "fingerprint_mismatch");
    if (assistant.role !== "assistant" || assistant.parentUserTurnKey !== user.key) return block("assistant_parent_ambiguous");
    if (user.lineageAnchor && assistant.lineageAnchor !== user.lineageAnchor) return block("assistant_anchor_mismatch");
    if (i < turns.length - 1) {
      if (turn.submissionState !== "submitted" || unresolvedDelegationTurn(turn)) return block("archived_history_incomplete");
      if (turn.status === "completed" && turn.answer !== undefined) {
        if (!isCompletedAssistantTurn(assistant)
          || conversationBodyFingerprint(assistant.text!) !== conversationBodyFingerprint(turn.answer))
          return block("archived_answer_mismatch");
      } else if (turn.status !== "failed" || !turn.completedAt || !turn.error
        || assistant.phase !== "failed" || assistant.failureDetail !== turn.error) return block("archived_answer_mismatch");
    } else {
      if (recovery.baselineUserKeys.includes(user.key)
        || (user.lineageAnchor && recovery.baselineLineageAnchors.includes(user.lineageAnchor))) return block("candidate_missing");
      if (!matchChatGptAuthor(user, recovery)) return block("fingerprint_mismatch");
      return { state: "adopted", user, assistant };
    }
  }
}

function mapObservation<T, U>(observation: SemanticObservation<T>, map: (value: T) => U): SemanticObservation<U> {
  return observation.state === "ambiguous"
    ? { ...observation, candidates: observation.candidates.map(map) }
    : { ...observation, value: map(observation.value) };
}

interface TrackedTurn extends TurnOwnership {
  readonly handle: AcceptedTurnHandle;
  /** Transport acceptance is not yet proof of a specific user/assistant pair. */
  readonly networkAccepted?: boolean;
  readonly onRecoveryProof?: ChatGptPromptRequest["onRecoveryProof"];
  recoveryProofPublished?: true;
  readonly priorCompletedUserKeys: ReadonlySet<string>;
  acceptedAuthor: ChatGptTurnObservation;
  draftRecord?: ComposerDraftRecord;
  readonly surfaceLeaseId: string;
  readonly preSubmitApprovalRevisions?: ReadonlySet<string>;
  readonly preSubmitApprovalCardFingerprints?: ReadonlySet<string>;
  readonly preSubmitContextLimitObserved?: boolean;
  preSubmitStandaloneErrorDetail?: string;
  revision: string;
  readonly deliveryWaitTimeoutMs: number;
  deliveryWaitDeadline?: { expiresAt: number; waitMs: number };
  completionMismatchSignature?: string;
  pendingCompletion?: true;
  waitState?: string;
  deferredCompletionEvidence?: Set<string>;
  waitSnapshotCount?: number;
  lastWaitSnapshotAt?: number;
  publicProgress?: string;
  missingPublicProgressCaptured?: boolean;
  titleOnlyPublicProgressCaptured?: boolean;
  unmappedPublicProgressCaptured?: boolean;
  approvalProgress?: string;
  approvalPendingCaptured?: boolean;
  automaticApprovalPreparing?: boolean;
  approvalDispatchTimedOutKey?: string;
  readonly approvalFailureCaptured: Map<string, { readonly revisionFingerprint: string; readonly reason: string }>;
  readonly approvalObservation: ChatGptApprovalObservation;
  observeAgain?: boolean;
  readonly operationAbort: AbortController;
  readonly manualStopSignal?: AbortSignal;
  steeringInFlight?: "preparing" | "activating";
  steeringSettled?: { readonly promise: Promise<void>; readonly resolve: () => void };
  readonly steeringOperations: Map<string, { readonly fingerprint: string; readonly result: ChatGptSteerResult }>;
  retirement?: Promise<void>;
}

function observeProviderFailure(detail: string | undefined, snapshot: ChatGptSurfaceSnapshot,
  tracked: TrackedTurn, phase: "direct" | "post_tool_handoff" | "pending_final"): void {
  // Keep only shape evidence when the provider's rendered error differs from its
  // underlying failure. The renderer does not expose the provider's internal cause.
  const normalized = detail?.trim().toLowerCase() ?? "";
  const matched = snapshot.turns.filter(item => item.role === "assistant"
    && item.parentUserTurnKey === tracked.userTurnKey);
  emitDiagnosticEvent("chatgpt_tela_work", "web_provider_failure_detail_classified", {
    ...tracked.diagnosticLineage,
    phase, assistant_phase: "failed",
    ...(matched.length === 1 ? { assistant_fingerprint: diagnosticFingerprint(matched[0]!.key) } : {}),
    reason_class: webProviderFailureReason(detail),
    detail_chars: detail?.length ?? 0,
    detail_available: !!detail,
    contains_length_term: /\b(long|length|large|limit)\b/.test(normalized),
    contains_submission_term: /\b(message|submitted|prompt)\b/.test(normalized),
    matched_assistant_count: matched.length,
    matched_failed_count: matched.filter(item => item.phase === "failed").length,
    matched_complete_count: matched.filter(item => item.phase === "complete").length,
    unmatched_assistant_count: snapshot.turns.filter(item => item.role === "assistant"
      && item.parentUserTurnKey !== tracked.userTurnKey).length,
    approval_card_count: snapshot.approval?.cardCount ?? 0,
    approval_pending: !!pendingApproval(snapshot, tracked)?.cardCount,
    pending_final_preserved: tracked.pendingCompletion === true,
    provider_internal_cause_available: false,
  });
}

function logApprovalTransition(transition: ApprovalObservationTransition | undefined): void {
  if (!transition) return;
  emitDiagnosticEvent("chatgpt_tela_work", "approval_wait_transition", {
    phase: transition.phase, elapsed_ms: transition.elapsedMs,
    ...(transition.cardFingerprint ? { card_fingerprint: transition.cardFingerprint } : {}),
  });
}

function approvalAutomationPending(mode: ChatGptApprovalAutomationMode, tracked: TrackedTurn): boolean {
  const phase = tracked.approvalObservation.phase;
  return mode !== "off" && phase !== undefined
    && (phase === "card_cleared" || tracked.approvalObservation.unverifiedDispatchCount > 0);
}

export interface ChatGptSemanticProviderOptions {
  /** Exact ChatGPT connector display identity to attach only when a Web turn owns a tool bridge. */
  readonly connectorName?: string;
  readonly profileUserDataDir?: string;
  /** Optional local approval policy. Disabled by default. */
  readonly approvalAutomationMode?: ChatGptApprovalAutomationMode;
  /** Optional bounded delay before inspecting the current one-shot approval card. */
  readonly approvalAutomationDelayMs?: number;
  /** Require the first send on each leased surface to start in a fresh Temporary Chat. */
  /** Explicit owner opt-in; only fresh saved chats and this surface's own conversation. */
  /** Bound only unproductive response delivery, not model generation or the whole Goal. */
  readonly deliveryWaitTimeoutMs?: number;
  /** Optional bounded settle wait for native steering controls after composer fill. */
  readonly steeringSettleTimeoutMs?: number;
  /** Optional bounded acceptance wait after native steering activation. */
  readonly steeringAcceptanceTimeoutMs?: number;
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

/** Abort is a settlement boundary even when an adapter fails to observe its signal. */
async function waitOwned<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return work();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([work(), cancelled]); }
  finally { signal.removeEventListener("abort", abort); }
}

function evidence(...parts: string[]): readonly string[] {
  return Object.freeze(parts);
}

/**
 * Pure ellipsis / loading-dot placeholders observed during streaming transitions.
 * Never rejects real short answers such as "OK", "예", "42", or ".".
 */
export function isTransientPlaceholderAnswer(text: string | undefined): boolean {
  const trimmed = text?.trim() ?? "";
  return trimmed.length > 0 && /^(?:\.{3,}|…+)$/.test(trimmed);
}

/**
 * Single completion-evidence check shared by live waiting, reconciliation, and recovery.
 * Defers empty bodies, active stop/streaming/busy signals, and ellipsis-only bodies
 * that still carry animation or fallback-shell evidence; never rejects normal short
 * answers or a settled authored ellipsis answer.
 */
export function isCompletedAssistantTurn(assistant: ChatGptTurnObservation | undefined): assistant is ChatGptTurnObservation {
  if (!assistant || assistant.phase !== "complete") return false;
  if (assistant.progressProbe?.stopVisible || assistant.progressProbe?.streamingActive) return false;
  if (!assistant.text?.trim()) return false;
  if (isTransientPlaceholderAnswer(assistant.text)
    && (assistant.progressProbe?.answerBodyAnimated || assistant.bodyStructure?.source === "role_fallback")) {
    return false;
  }
  return true;
}

/** Both representations belong to the same lineage-checked assistant body. */
function completedAnswerBody(assistant: ChatGptTurnObservation) {
  return {
    answer: assistant.text ?? "",
    ...(assistant.plainBodyText !== undefined ? { plainAnswer: assistant.plainBodyText } : {}),
  };
}

/** A persisted receipt never inherits the old document's causal shortcut.
 * Require a unique exact author and its final descendant in the current page. */
export function exactRecoveryAnswer(snapshot: ChatGptSurfaceSnapshot, proof: WebRecoveryProof): string | undefined {
  if (canonicalChatGptConversationId(snapshot.url) !== proof.conversationId) return;
  if (snapshot.approval?.cardCount || snapshot.approvalCards?.some(card => card.cardCount)) return;
  const users = snapshot.turns.filter(turn => turn.role === "user");
  const matching = users.filter(turn => matchChatGptAuthor(turn, proof) !== undefined);
  if (matching.length !== 1 || matching[0] !== users.at(-1)) return;
  const user = matching[0]!;
  if (users.filter(turn => turn.key === user.key).length !== 1) return;
  const assistants = assistantFor(snapshot, user.key);
  const assistant = assistants[0];
  if (assistants.length !== 1 || !assistant || snapshot.turns.at(-1) !== assistant
    || !isCompletedAssistantTurn(assistant)
    || user.lineageAnchor && assistant.lineageAnchor && user.lineageAnchor !== assistant.lineageAnchor) return;
  return assistant.text;
}

function routeKind(url: string): "home" | "conversation" | "auth" | "workspace" | "other" | "invalid" {
  try {
    const pathname = new URL(url).pathname;
    if (pathname === "/" || pathname === "") return "home";
    if (pathname.startsWith("/c/")) return "conversation";
    if (pathname.startsWith("/auth/")) return "auth";
    if (pathname.startsWith("/g/")) return "workspace";
    return "other";
  } catch {
    return "invalid";
  }
}

function surfaceDiagnostic(stage: string, snapshot: ChatGptSurfaceSnapshot, extra: Readonly<Record<string, number | boolean | string>> = {}): void {
  emitDiagnosticEvent("chatgpt_tela_surface", stage, {
    route_kind: routeKind(snapshot.url),
    composer_count: snapshot.composers.length,
    ready_composer_count: readyComposers(snapshot).length,
    send_count: snapshot.sendControls.length,
    turn_count: snapshot.turns.length,
    ...extra,
  });
}

function acceptanceProofReason(reason: string | undefined): WebSubmissionProofReason {
  return reason && ["author_root_missing", "ambiguous_author_root", "author_payload_empty", "author_payload_budget"].includes(reason)
    ? reason as WebSubmissionProofReason : "author_payload_unavailable";
}

/** Validate even injected drivers; no unknown strings or content enter diagnostics. */
function acceptanceStructure(turn: ChatGptTurnObservation | undefined) {
  const witness = turn?.userPayloadStructure;
  return witness && Number.isSafeInteger(witness.rootCount) && witness.rootCount >= 0 ? {
    author_root_count: Math.min(witness.rootCount, 65),
    ...(typeof witness.nestedRoots === "boolean" ? { author_roots_nested: witness.nestedRoots } : {}),
    ...(Number.isSafeInteger(witness.outerLength) && witness.outerLength! >= 0 && witness.outerLength! <= 1_048_576 ? { author_outer_length: witness.outerLength! } : {}),
    ...(Number.isSafeInteger(witness.innerLength) && witness.innerLength! >= 0 && witness.innerLength! <= 1_048_576 ? { author_inner_length: witness.innerLength! } : {}),
    ...(typeof witness.equivalentRoots === "boolean" ? { author_roots_equivalent: witness.equivalentRoots } : {}),
  } : {};
}

function driverFor(surface: BrowserSurfaceLease): ChatGptSurfaceDriver {
  const driver = surface.capability(CHATGPT_SURFACE_DRIVER);
  if (driver) return driver;
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  if (page) return new ChatGptDomSurfaceDriver(page);
  throw new Error("browser surface does not expose ChatGPT or page automation capability");
}

function readyComposers(snapshot: ChatGptSurfaceSnapshot): readonly ChatGptComposerObservation[] {
  return snapshot.composers.filter(composer => (
    composer.visible && composer.editable && composer.ownedByChatGptForm
  ));
}

function exactComposer(snapshot: ChatGptSurfaceSnapshot): ChatGptComposerObservation {
  const composers = readyComposers(snapshot);
  if (composers.length !== 1) {
    throw new Error(`ChatGPT semantic surface requires exactly one ready composer; observed ${composers.length}`);
  }
  return composers[0]!;
}

function composerAttachmentNames(composer: ChatGptComposerObservation): readonly string[] {
  // Older fixture/provider snapshots predate attachment observation; normalize them as empty at
  // this semantic boundary while production DOM snapshots always provide the explicit field.
  return composer.attachmentNames ?? [];
}

function exactSend(snapshot: ChatGptSurfaceSnapshot, composerKey: string) {
  const controls = snapshot.sendControls.filter(control => (
    control.semantic === "send"
    && control.composerKey === composerKey
    && control.visible
  ));
  if (controls.length !== 1) {
    throw new Error(`ChatGPT semantic surface requires exactly one send control; observed ${controls.length}`);
  }
  return controls[0]!;
}

function visibleSends(snapshot: ChatGptSurfaceSnapshot, composerKey: string) {
  return snapshot.sendControls.filter(control => (
    control.semantic === "send" && control.composerKey === composerKey && control.visible
  ));
}

function visibleSteeringControls(snapshot: ChatGptSurfaceSnapshot, composerKey: string): readonly ChatGptSendObservation[] {
  return snapshot.sendControls.filter(control => (
    (control.semantic === "send" || control.semantic === "queue")
    && control.composerKey === composerKey
    && control.visible
  ));
}

function steeringControlDiagnostics(snapshot: ChatGptSurfaceSnapshot, composerKey: string): Readonly<Record<string, number | boolean>> {
  const visibleControls = visibleSteeringControls(snapshot, composerKey);
  const probe = snapshot.steeringControlProbe;
  return {
    visible_send_count: visibleControls.filter(control => control.semantic === "send").length,
    visible_queue_count: visibleControls.filter(control => control.semantic === "queue").length,
    enabled_control_count: visibleControls.filter(control => control.enabled).length,
    ...(probe ? {
      form_button_count: probe.formButtonCount,
      visible_button_count: probe.visibleButtonCount,
      enabled_button_count: probe.enabledButtonCount,
      stop_visible: probe.stopVisible,
      disabled_send_or_queue_count: probe.disabledSendOrQueueCount,
    } : {}),
  };
}

const CHATGPT_READINESS_TIMEOUT_MS = WEB_ACCEPTANCE_OBSERVATION_TIMEOUT_MS;
const CHATGPT_COMPOSER_SETTLE_TIMEOUT_MS = 5_000;
function timeoutSignal(caller: AbortSignal | undefined, timeoutMs: number): {
  readonly combined: AbortSignal;
  readonly timeout: AbortSignal;
} {
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    combined: caller ? AbortSignal.any([caller, timeout]) : timeout,
    timeout,
  };
}

/** Bounded composer preparation can become ready on a presentation-only change.
 * Keep the ongoing response observer event-driven. */
async function waitForComposerChange(driver: ChatGptSurfaceDriver, revision: string,
  signal: AbortSignal): Promise<ChatGptSurfaceSnapshot> {
  return await waitForUiRecheck(owner => driver.waitForChange(revision, owner), signal)
    ?? await driver.observe(signal);
}

async function waitForHydratedComposer(
  driver: ChatGptSurfaceDriver,
  callerSignal?: AbortSignal,
): Promise<{ readonly snapshot: ChatGptSurfaceSnapshot; readonly timedOut: boolean; readonly routeChanged: boolean }> {
  const deadline = timeoutSignal(callerSignal, CHATGPT_READINESS_TIMEOUT_MS);
  let snapshot = await driver.observe(deadline.combined);
  const initialRoute = composerDraftRoute(snapshot.url);
  while (readyComposers(snapshot).length === 0
    && !snapshot.contextLimit?.observed
    && !snapshot.conversationUnavailable
    && !snapshot.unavailableConversationId
    && composerDraftRoute(snapshot.url) === initialRoute) {
    try {
      snapshot = await waitForComposerChange(driver, snapshot.revision, deadline.combined);
    } catch (error) {
      if (callerSignal?.aborted) throw error;
      if (deadline.timeout.aborted) {
        surfaceDiagnostic("composer_hydration_timeout", snapshot, { timed_out: true });
        return { snapshot, timedOut: true, routeChanged: composerDraftRoute(snapshot.url) !== initialRoute };
      }
      throw error;
    }
  }
  return { snapshot, timedOut: false, routeChanged: composerDraftRoute(snapshot.url) !== initialRoute };
}

async function waitForSettledEmptyComposer(
  driver: ChatGptSurfaceDriver,
  initial: ChatGptSurfaceSnapshot,
  callerSignal?: AbortSignal,
): Promise<{ readonly snapshot: ChatGptSurfaceSnapshot; readonly timedOut: boolean }> {
  const deadline = timeoutSignal(callerSignal, CHATGPT_COMPOSER_SETTLE_TIMEOUT_MS);
  let snapshot = initial;
  for (;;) {
    const composers = readyComposers(snapshot);
    if (composers.length !== 1
      || composers[0]?.textLength === 0
      || (composers[0]?.textLength ?? 0) > 1) {
      return { snapshot, timedOut: false };
    }
    try {
      snapshot = await waitForComposerChange(driver, snapshot.revision, deadline.combined);
    } catch (error) {
      if (callerSignal?.aborted) throw error;
      if (deadline.timeout.aborted) {
        surfaceDiagnostic("composer_settle_timeout", snapshot, { timed_out: true });
        return { snapshot, timedOut: true };
      }
      throw error;
    }
  }
}

async function restoreEmptyComposer(
  driver: ChatGptSurfaceDriver,
  composerKey: string,
  route?: string,
): Promise<void> {
  if (route !== undefined && composerDraftRoute((await driver.observe()).url) !== route) {
    throw new Error("ChatGPT composer cleanup left the original conversation; owned draft retained");
  }
  await driver.clearComposerText(composerKey, undefined, route);
  const deadline = timeoutSignal(undefined, CHATGPT_COMPOSER_SETTLE_TIMEOUT_MS);
  let snapshot = await driver.observe(deadline.combined);
  for (;;) {
    if (route !== undefined && composerDraftRoute(snapshot.url) !== route) {
      throw new Error("ChatGPT composer cleanup left the original conversation; owned draft retained");
    }
    const composers = readyComposers(snapshot);
    if (composers.length === 1
      && composers[0]?.key === composerKey
      && composers[0]?.textLength === 0
      && composers[0]?.connectorFingerprints.length === 0
      && composerAttachmentNames(composers[0]!).length === 0) return;
    const current = composers.find(composer => composer.key === composerKey);
    if (current
      && current.textLength === 0
      && current.connectorFingerprints.length === 0
      && composerAttachmentNames(current).length > 0) {
      emitDiagnosticEvent("chatgpt_tela_readiness", "composer_cleanup_blocked_by_attachment", {
        attachment_count: composerAttachmentNames(current).length,
      });
      throw new Error(
        "ChatGPT composer contains an existing attachment; Tela preserved it instead of guessing ownership",
      );
    }
    if (composers.length > 1) {
      throw new Error("ChatGPT composer cleanup found multiple active composers");
    }
    try {
      snapshot = await waitForComposerChange(driver, snapshot.revision, deadline.combined);
    } catch (error) {
      if (deadline.timeout.aborted) {
        const current = readyComposers(snapshot).find(composer => composer.key === composerKey);
        emitDiagnosticEvent("chatgpt_tela_readiness", "composer_cleanup_timeout", {
          ready_composer_count: readyComposers(snapshot).length,
          text_length: current?.textLength ?? -1,
          connector_count: current?.connectorFingerprints.length ?? -1,
          attachment_count: current ? composerAttachmentNames(current).length : -1,
        });
        throw new Error("ChatGPT composer cleanup could not restore the empty composer", { cause: error });
      }
      throw error;
    }
  }
}

export async function readExistingDraftError(
  driver: ChatGptSurfaceDriver,
  composer: ChatGptComposerObservation,
  signal?: AbortSignal,
): Promise<ChatGptExistingDraftError> {
  const inspected = await driver.inspectComposerDraft?.(
    composer.key,
    CHATGPT_EXISTING_DRAFT_PREVIEW_MAX_CHARS,
    signal,
  ).catch(() => undefined);
  const summary: ChatGptExistingDraftSummary = inspected && inspected.length > 0
    ? inspected
    : Object.freeze({ length: composer.textLength, preview: "", truncated: composer.textLength > 0 });
  return new ChatGptExistingDraftError(summary);
}

/** Explicitly opted-in per-call draft replacement; never called unless the owner consented. */
export async function clearApprovedExistingDraft(
  driver: ChatGptSurfaceDriver,
  snapshot: ChatGptSurfaceSnapshot,
  signal?: AbortSignal,
): Promise<ChatGptSurfaceSnapshot> {
  const route = composerDraftRoute(snapshot.url);
  const composer = exactComposer(snapshot);
  if (composer.textLength === 0) return snapshot;
  if (composerAttachmentNames(composer).length > 0) {
    throw new Error("ChatGPT composer contains an existing attachment; Tela preserved it instead of guessing ownership");
  }
  await driver.clearComposerText(composer.key, signal, route);
  const after = await driver.observe(signal);
  if (composerDraftRoute(after.url) !== route) {
    throw new Error("ChatGPT composer cleanup left the original conversation; owned draft retained");
  }
  const current = exactComposer(after);
  if (current.key !== composer.key || current.textLength !== 0) {
    throw new Error("ChatGPT existing composer draft could not be cleared");
  }
  return after;
}

function assistantFingerprint(assistant: ChatGptTurnObservation | undefined): string {
  if (!assistant) return fingerprint("null");
  const { publicProgress: _presentation, progressProbe: _diagnostic, ...state } = assistant;
  return fingerprint(JSON.stringify(state));
}

function approvalAssistantVersion(assistant: ChatGptTurnObservation | undefined): string {
  // Renderer rekeys, timers and action controls are not substantive task progress.
  return fingerprint(JSON.stringify([assistant?.text ?? "", assistant?.publicProgress ?? []]));
}

/** Structural failure/transition evidence only; raw renderer keys, text and URLs stay private. */
async function recordDeferredCompletion(surface: BrowserSurfaceLease, tracked: TrackedTurn,
  snapshot: ChatGptSurfaceSnapshot, reason: "identity_pending" | "approval_pending" | "multiple_assistants"): Promise<void> {
  const completed = snapshot.turns.filter(turn => turn.role === "assistant" && turn.phase === "complete"
    && (reason !== "identity_pending" ? turn.parentUserTurnKey === tracked.userTurnKey
      : !turn.parentUserTurnKey || !tracked.baselineUserLineageKeys.has(turn.parentUserTurnKey)));
  // The first identity loss is evidence even if no assistant has completed yet.
  // A later completed answer gets its own structural receipt without another raw capture.
  const firstPending = reason === "identity_pending"
    && !tracked.deferredCompletionEvidence?.has("identity_pending_entry");
  const firstCompletion = completed.length > 0 && !tracked.deferredCompletionEvidence?.has(reason);
  if (!firstPending && !firstCompletion) return;
  const recorded = tracked.deferredCompletionEvidence ??= new Set<string>();
  if (firstPending) recorded.add("identity_pending_entry");
  if (firstCompletion) recorded.add(reason);
  try {
    await withDiagnosticContext({
      scope_fingerprint: diagnosticFingerprint(tracked.handle.taskId),
      operation_fingerprint: diagnosticFingerprint([tracked.handle.taskId, tracked.handle.turnId,
        tracked.handle.epochId].join("\n")),
      turn_fingerprint: diagnosticFingerprint(tracked.handle.turnId),
    }, async () => {
      if (firstPending) emitDiagnosticEvent("chatgpt_tela_work", "web_identity_pending_capture", {
        ...turnObservationFields(snapshot, tracked), reason_class: "identity_pending",
        current_authority_proven: false,
      });
      if (firstCompletion) emitDiagnosticEvent("chatgpt_tela_work", reason === "identity_pending"
        ? "web_completed_answer_deferred_anomaly" : "web_completed_answer_deferred", {
        ...turnObservationFields(snapshot, tracked),
        ...(completed.length === 1 ? retainedBoundaryFields(completed[0]) : {}),
        reason_class: reason, assistant_phase: "complete", assistant_count: completed.length,
        matched_assistant_count: completed.filter(turn => turn.parentUserTurnKey === tracked.userTurnKey).length,
        approval_card_count: snapshot.approval?.cardCount ?? 0,
        ...(snapshot.approval?.cardFingerprint ? { card_fingerprint: snapshot.approval.cardFingerprint } : {}),
        // A visible card has surface scope; its owner is not proven by the assistant lineage.
        current_authority_proven: false,
      });
      // Capture each distinct boundary once, sharing one snapshot if they coincide.
      // Neither snapshot authorizes delivery.
      await captureBrowserDiagnosticCheckpoint(surface, firstCompletion ? "completion_deferred" : "identity_pending");
    });
  } catch { /* Evidence collection cannot change delivery or task execution. */ }
}

/** Positive activity is distinct from an unresolved ownership observation. */
function visibleTurnActivity(snapshot: ChatGptSurfaceSnapshot, tracked: TrackedTurn): boolean {
  return !!(pendingApproval(snapshot, tracked)?.cardCount
    || snapshot.turns.some(turn => turn.role === "assistant"
      && (turn.phase === "streaming" || turn.phase === "tool-wait" || turn.progressProbe?.stopVisible)));
}

/** A final in a different keyed group is not proof that the accepted author
 * owns it. Record the exact predicate inputs, not its prose or raw DOM keys. */
function recordCompletionMismatch(snapshot: ChatGptSurfaceSnapshot, tracked: TrackedTurn,
  lineage: AssistantLineageResolution): void {
  const matched = lineage.assistants.length === 1 ? lineage.assistants[0] : undefined;
  const assistants = snapshot.turns.filter(item => item.role === "assistant");
  const foreignFinals = assistants.filter(item => item.phase === "complete" && !lineage.assistants.includes(item)
    && item.parentUserTurnKey && !tracked.baselineUserLineageKeys.has(item.parentUserTurnKey));
  if (lineage.identityPending || lineage.ambiguous || matched?.phase !== "thinking" || foreignFinals.length === 0) {
    delete tracked.completionMismatchSignature;
    return;
  }
  const latest = assistants.at(-1)!;
  const users = new Set(snapshot.turns.filter(item => item.role === "user").map(item => item.key));
  const fields = {
    assistant_phase: matched.phase,
    assistant_fingerprint: diagnosticFingerprint(matched.key),
    parent_key_fingerprint: diagnosticFingerprint(tracked.userTurnKey),
    latest_assistant_fingerprint: diagnosticFingerprint(latest.key),
    ...(latest.parentUserTurnKey ? { latest_parent_fingerprint: diagnosticFingerprint(latest.parentUserTurnKey) } : {}),
    latest_assistant_matches: latest === matched,
    latest_assistant_complete: latest.phase === "complete",
    latest_parent_present: !!latest.parentUserTurnKey && users.has(latest.parentUserTurnKey),
    latest_parent_in_baseline: !!latest.parentUserTurnKey && tracked.baselineUserLineageKeys.has(latest.parentUserTurnKey),
    unmatched_new_complete_count: foreignFinals.length,
    unmatched_new_complete_parent_present_count: foreignFinals.filter(item => users.has(item.parentUserTurnKey!)).length,
    matched_probe_available: !!matched.completionProbe,
    ...(matched.completionProbe ? {
      matched_body_present: matched.completionProbe.bodyPresent,
      matched_completion_candidate_count: matched.completionProbe.candidateCount,
      matched_visible_completion_candidate_count: matched.completionProbe.visibleCandidateCount,
      matched_eligible_completion_candidate_count: matched.completionProbe.eligibleCandidateCount,
      matched_visible_eligible_completion_count: matched.completionProbe.visibleEligibleCount,
      matched_nested_group_count: matched.completionProbe.nestedGroupCount,
      matched_inside_keyed_group: matched.completionProbe.insideKeyedGroup,
    } : {}),
    ...(latest.completionProbe ? {
      latest_nested_group_count: latest.completionProbe.nestedGroupCount,
      latest_inside_keyed_group: latest.completionProbe.insideKeyedGroup,
    } : {}),
  };
  const signature = JSON.stringify(fields);
  if (tracked.completionMismatchSignature === signature) return;
  tracked.completionMismatchSignature = signature;
  emitDiagnosticEvent("chatgpt_tela_work", "web_completion_lineage_mismatch", {
    ...tracked.diagnosticLineage, ...fields,
  });
}

/** A single deadline only while response identity/delivery is unresolved.
 * Provider generation and approvals suspend it; DOM noise does not renew it.
 */
function deliveryLineage(snapshot: ChatGptSurfaceSnapshot, tracked: TrackedTurn) {
  const lineage = resolveAssistantLineage(snapshot, tracked);
  recordCompletionMismatch(snapshot, tracked, lineage);
  const active = visibleTurnActivity(snapshot, tracked);
  const assistant = lineage.assistants.length === 1 ? lineage.assistants[0] : undefined;
  const steeringUnresolved = (tracked.pendingSteerings?.length ?? 0) > 0
    || (tracked.uncertainSteerings?.length ?? 0) > 0;
  const steeringPending = steeringUnresolved || tracked.steeringInFlight === "activating";
  const terminal = !lineage.identityPending && !lineage.ambiguous && assistant
    && (assistant.phase === "failed" || isCompletedAssistantTurn(assistant))
    && !steeringPending;
  const blocked = !active && !terminal;
  if (!blocked) {
    if (tracked.deliveryWaitDeadline !== undefined) emitDiagnosticEvent("chatgpt_tela_work", "web_delivery_wait_resumed", {
      ...tracked.diagnosticLineage, deadline_ms: tracked.deliveryWaitDeadline.waitMs,
    });
    delete tracked.deliveryWaitDeadline;
  } else {
    // Give a displayed final the same time to recover ownership proof as initial
    // acceptance. This only changes the observation deadline, never delivery authority.
    const completionDeferred = lineage.identityPending && snapshot.turns.some(turn =>
      turn.role === "assistant" && turn.phase === "complete" && turn.text?.trim()
      && turn.parentUserTurnKey && !tracked.baselineUserLineageKeys.has(turn.parentUserTurnKey));
    const steeringCompletionDeferred = steeringUnresolved && assistant?.phase === "complete";
    const now = Date.now();
    const waitMs = completionDeferred || steeringCompletionDeferred
      ? Math.min(tracked.deliveryWaitTimeoutMs, CHATGPT_READINESS_TIMEOUT_MS)
      : tracked.deliveryWaitTimeoutMs;
    const expiresAt = now + waitMs;
    if (expiresAt < (tracked.deliveryWaitDeadline?.expiresAt ?? Infinity)) {
      tracked.deliveryWaitDeadline = { expiresAt, waitMs };
      emitDiagnosticEvent("chatgpt_tela_work", "web_delivery_wait_started", {
        ...tracked.diagnosticLineage, deadline_ms: waitMs,
        reason_class: steeringCompletionDeferred ? "steering_unresolved"
          : completionDeferred ? "completion_deferred"
          : lineage.identityPending ? "identity_pending" : assistant ? "response_unsettled" : "assistant_missing",
      });
    }
    if (tracked.deliveryWaitDeadline && now >= tracked.deliveryWaitDeadline.expiresAt) {
      emitDiagnosticEvent("chatgpt_tela_work", "web_delivery_wait_timeout", {
        ...tracked.diagnosticLineage, deadline_ms: tracked.deliveryWaitDeadline.waitMs,
        ...turnObservationFields(snapshot, tracked),
        remote_outcome: "unknown", retryable: false,
      });
      throw new WebObservationUnproven("response_wait_timeout");
    }
  }
  return lineage;
}

async function waitForDeliveryChange(driver: ChatGptSurfaceDriver, tracked: TrackedTurn,
  revision: string, signal?: AbortSignal, deadline = tracked.deliveryWaitDeadline): Promise<ChatGptSurfaceSnapshot> {
  if (!deadline) return driver.waitForChange(revision, signal);
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const changed = driver.waitForChange(revision, AbortSignal.any([abort.signal, ...(signal ? [signal] : [])]));
    const snapshot = await Promise.race([changed, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, deadline.expiresAt - Date.now()));
      timer.unref?.();
    })]);
    signal?.throwIfAborted();
    if (snapshot) return snapshot;

    abort.abort();
    // Recheck completion races once, with a bound of its own so a hung renderer cannot
    // make the response-delivery deadline unbounded again.
    const observationAbort = new AbortController();
    const observationSignal = AbortSignal.any([observationAbort.signal, ...(signal ? [signal] : [])]);
    let observationTimer: ReturnType<typeof setTimeout> | undefined;
    const unavailable = { unavailable: true as const };
    const finalObservation = driver.observe(observationSignal).then(value => ({ value }), () => unavailable);
    const timeout = new Promise<typeof unavailable>(resolve => {
      observationTimer = setTimeout(() => { observationAbort.abort(); resolve(unavailable); }, 5_000);
      observationTimer.unref?.();
    });
    try {
      const result = await waitOwned(signal, () => Promise.race([finalObservation, timeout]));
      signal?.throwIfAborted();
      if (!("value" in result)) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_delivery_wait_timeout", {
          ...tracked.diagnosticLineage, deadline_ms: deadline.waitMs,
          final_observation: "unavailable", remote_outcome: "unknown", retryable: false,
        });
        throw new WebObservationUnproven("response_wait_timeout");
      }
      return result.value;
    } finally {
      if (observationTimer) clearTimeout(observationTimer);
      observationAbort.abort();
    }
  } finally {
    if (timer) clearTimeout(timer);
    abort.abort(); // Only this DOM waiter; never the browser or a tool process.
  }
}

async function waitForLineage(
  surface: BrowserSurfaceLease, driver: ChatGptSurfaceDriver, tracked: TrackedTurn, signal?: AbortSignal,
): Promise<{ snapshot: ChatGptSurfaceSnapshot; lineage: AssistantLineageResolution }> {
  let snapshot = await driver.observe(signal);
  for (;;) {
    signal?.throwIfAborted();
    const lineage = deliveryLineage(snapshot, tracked);
    if (!lineage.identityPending) return { snapshot, lineage };
    await recordDeferredCompletion(surface, tracked, snapshot, "identity_pending");
    snapshot = await waitForDeliveryChange(driver, tracked, snapshot.revision, signal);
  }
}

function turnObservationFields(snapshot: ChatGptSurfaceSnapshot, tracked: TrackedTurn) {
  const assistants = snapshot.turns.filter(item => item.role === "assistant");
  const matched = assistants.filter(item => item.parentUserTurnKey === tracked.userTurnKey);
  return {
    turn_count: snapshot.turns.length,
    assistant_count: assistants.length,
    matched_assistant_count: matched.length,
    parentless_assistant_count: assistants.filter(item => !item.parentUserTurnKey).length,
    new_lineage_assistant_count: assistants.filter(item => item.parentUserTurnKey
      && !tracked.baselineUserLineageKeys.has(item.parentUserTurnKey)).length,
    complete_assistant_count: assistants.filter(item => item.phase === "complete").length,
    failed_assistant_count: assistants.filter(item => item.phase === "failed").length,
    accepted_user_present: snapshot.turns.some(item => item.role === "user" && item.key === tracked.userTurnKey),
    approval_card_count: snapshot.approval?.cardCount ?? 0,
    ready_composer_count: readyComposers(snapshot).length,
    wait_snapshot_count: tracked.waitSnapshotCount ?? 0,
    public_progress_part_count: matched.reduce((count, item) => count + (item.publicProgress?.length ?? 0), 0),
    ...(tracked.lastWaitSnapshotAt === undefined ? {} : { last_wait_snapshot_age_ms: Math.max(0, Date.now() - tracked.lastWaitSnapshotAt) }),
  };
}

/** The owned browser turn has actually returned a completed final to its caller. */
function reportWebFinalObserved(tracked: TrackedTurn, assistant?: ChatGptTurnObservation): void {
  const structure = assistant?.bodyStructure;
  emitDiagnosticEvent("chatgpt_tela_work", "web_turn_final_observed", {
    scope_fingerprint: diagnosticFingerprint(tracked.handle.taskId),
    turn_fingerprint: diagnosticFingerprint(tracked.handle.turnId),
    operation_fingerprint: diagnosticFingerprint([tracked.handle.taskId, tracked.handle.turnId,
      tracked.handle.epochId].join("\n")),
    assistant_phase: "complete",
    ...(assistant ? {
      answer_characters: assistant.text?.length ?? 0,
      plain_body_available: assistant.plainBodyText !== undefined,
      stop_visible: assistant.progressProbe?.stopVisible ?? false,
      assistant_body_animated: assistant.progressProbe?.answerBodyAnimated === true,
      assistant_streaming_active: assistant.progressProbe?.streamingActive === true,
      ...(structure ? { body_role_fallback: structure.source === "role_fallback", body_block_count: structure.blockCount,
        body_visible_blocks: structure.visibleBlockCount } : {}),
      ...(assistant.completionProbe ? {
        completion_visible_eligible_count: assistant.completionProbe.visibleEligibleCount } : {}),
    } : {}),
  });
}

function retainedBoundaryFields(assistant: ChatGptTurnObservation | undefined) {
  const structure = assistant?.bodyStructure;
  return {
    ...(assistant?.key ? { assistant_key_fingerprint: diagnosticFingerprint(assistant.key) } : {}),
    ...(assistant?.parentUserTurnKey ? { parent_key_fingerprint: diagnosticFingerprint(assistant.parentUserTurnKey) } : {}),
    assistant_phase: assistant?.phase ?? "absent",
    stop_visible: assistant?.progressProbe?.stopVisible ?? false,
    semantic_digest_fingerprint: assistant?.bodyProof?.digest ?? "unavailable",
    ...(structure ? {
      body_source: structure.source, body_root_candidates: structure.rootCandidateCount,
      body_visible_roots: structure.visibleRootCount, body_selected_index: structure.selectedRootIndex,
      body_selected_visible: structure.selectedRootVisible, body_block_count: structure.blockCount,
      body_visible_blocks: structure.visibleBlockCount,
      ...(structure.rootFingerprint ? { body_root_fingerprint: structure.rootFingerprint } : {}),
      ...(structure.blockFingerprint ? { body_blocks_fingerprint: structure.blockFingerprint } : {}),
      ...(structure.semanticPartCount !== undefined ? { semantic_part_count: structure.semanticPartCount } : {}),
    } : {}),
  };
}

/** Existing cards retain their identity across control and text revisions. */
function pendingApprovals(snapshot: ChatGptSurfaceSnapshot, tracked: TrackedTurn): readonly NonNullable<ChatGptSurfaceSnapshot["approval"]>[] {
  const cards = snapshot.approvalCards ?? (snapshot.approval ? [snapshot.approval] : []);
  return cards.filter(card => card.cardFingerprint
    ? !tracked.preSubmitApprovalCardFingerprints?.has(card.cardFingerprint)
    : !tracked.preSubmitApprovalRevisions?.has(card.revisionFingerprint));
}

function pendingApproval(snapshot: ChatGptSurfaceSnapshot, tracked: TrackedTurn): ChatGptSurfaceSnapshot["approval"] {
  const cards = pendingApprovals(snapshot, tracked);
  // An attempted or obstructed card cannot starve an independent unattempted card.
  return cards.find(card => card.cardFingerprint
    && !tracked.approvalObservation.wasDispatched(card.cardFingerprint)
    && tracked.approvalFailureCaptured.get(card.cardFingerprint)?.revisionFingerprint !== card.revisionFingerprint) ?? cards[0];
}

/** Pending decisions outrank presentation completion; failure always remains terminal. */
/**
 * First structural ChatGPT provider. It consumes sanitized semantic snapshots/actions supplied by a
 * browser driver and keeps DOM selectors out of runtime/core. Structural proof predicates are exact;
 * no score or arbitrary confidence threshold authorizes submit, acceptance, continuation, or final.
 */
export class ChatGptSemanticProvider implements ChatGptPromptProvider {
  // One active turn per owned surface. Retiring a surface also releases cancelled
  // observation state, without treating a child event-wait cancellation as turn retirement.
  readonly #turns = new WeakMap<BrowserSurfaceLease, TrackedTurn>();
  readonly #connectorName: string | undefined;
  readonly #composerDrafts: ComposerDraftStore;
  readonly #approvalAutomationMode: ChatGptApprovalAutomationMode;
  readonly #approvalAutomationDelayMs: number;
  readonly #deliveryWaitTimeoutMs: number;
  readonly #steeringSettleTimeoutMs: number;
  readonly #steeringAcceptanceTimeoutMs: number;
  readonly #completedBySurface = new WeakMap<BrowserSurfaceLease, {
    completedUserKeys: ReadonlySet<string>;
    conversationRoute: string;
    documentGeneration: number | undefined;
  }>();

  #commitAnswer(surface: BrowserSurfaceLease, tracked: TrackedTurn, assistant: ChatGptTurnObservation) {
    this.#bindTrackedDraft(tracked);
    const completedUserKeys = new Set(tracked.priorCompletedUserKeys);
    if (tracked.acceptedLineageAnchor && tracked.userTurnKey === `user:anchor:${tracked.acceptedLineageAnchor}`)
      completedUserKeys.add(tracked.userTurnKey);
    this.#completedBySurface.set(surface, { completedUserKeys,
      conversationRoute: tracked.conversationRoute, documentGeneration: tracked.acceptedDocumentGeneration });
    return completedAnswerBody(assistant);
  }

  constructor(options: ChatGptSemanticProviderOptions = {}) {
    const connectorName = options.connectorName?.trim();
    if (connectorName !== undefined
      && (!connectorName || connectorName.length > 128 || /[\u0000\r\n]/.test(connectorName))) {
      throw new Error("ChatGPT connector identity must be 1-128 visible single-line characters");
    }
    this.#connectorName = connectorName;
    this.#composerDrafts = new ComposerDraftStore(options.profileUserDataDir);
    this.#approvalAutomationMode = options.approvalAutomationMode ?? "off";
    const approvalDelayMs = options.approvalAutomationDelayMs ?? 0;
    if (!Number.isSafeInteger(approvalDelayMs) || approvalDelayMs < 0 || approvalDelayMs > 15_000) {
      throw new Error("ChatGPT approval automation delay must be 0-15000ms");
    }
    this.#approvalAutomationDelayMs = approvalDelayMs;
    this.#deliveryWaitTimeoutMs = options.deliveryWaitTimeoutMs ?? 4 * 60 * 60 * 1000;
    if (!Number.isSafeInteger(this.#deliveryWaitTimeoutMs) || this.#deliveryWaitTimeoutMs < 1) {
      throw new Error("response delivery wait must be a positive millisecond duration");
    }
    this.#steeringSettleTimeoutMs = options.steeringSettleTimeoutMs ?? CHATGPT_COMPOSER_SETTLE_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.#steeringSettleTimeoutMs) || this.#steeringSettleTimeoutMs < 1) {
      throw new Error("steering settle wait must be a positive millisecond duration");
    }
    this.#steeringAcceptanceTimeoutMs = options.steeringAcceptanceTimeoutMs ?? CHATGPT_READINESS_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.#steeringAcceptanceTimeoutMs) || this.#steeringAcceptanceTimeoutMs < 1) {
      throw new Error("steering acceptance wait must be a positive millisecond duration");
    }
  }

  /** No composer, send, connector, draft cleanup or model-selection methods are used. */
  async reconcilePrompt(surface: BrowserSurfaceLease, request: ChatGptReconcileRequest,
    signal?: AbortSignal): Promise<ChatGptReconcileResult> {
    const snapshot = await driverFor(surface).observe(signal);
    const original = reconcileChatGptSnapshot(snapshot, request.recovery);
    const matched = original.state === "unconfirmed"
      && (original.reason === "candidate_multiple" || original.reason === "assistant_parent_ambiguous")
      ? reconcileArchivedHistory(snapshot, request) ?? original : original;
    if (matched.state !== "adopted") return matched;
    const { user } = matched;
    const handle = { taskId: request.sessionId, turnId: request.turnId,
      epochId: request.sessionId, providerTurnId: user.key };
    const recovery = request.recovery;
    if (request.finalOnly) {
      const assistant = matched.assistant;
      if (snapshot.turns.filter(turn => turn.role === "user").at(-1) !== user
        || snapshot.turns.at(-1) !== assistant) return { state: "unconfirmed", reason: "assistant_parent_ambiguous" };
      // Input readiness is not terminal evidence. In particular a provider
      // failure notice cannot settle a still-active or externally edited turn.
      if (this.#turns.has(surface) || snapshot.conversationUnavailable
        || snapshot.queuedMessages?.length || snapshot.steeringControlProbe?.stopVisible
        || snapshot.composers.some(composer => composer.textLength || composer.attachmentNames.length || composer.connectorFingerprints.length)
        || snapshot.turns.some(turn => turn.role === "assistant" && (turn.phase === "thinking"
          || turn.phase === "streaming" || turn.phase === "tool-wait"
          || turn.progressProbe?.stopVisible || turn.progressProbe?.streamingActive))) {
        return { state: "unconfirmed", reason: "answer_not_complete" };
      }
      const cards = snapshot.approvalCards ?? (snapshot.approval ? [snapshot.approval] : []);
      if (cards.some(card => card.cardCount && !(card.cardFingerprint
        ? recovery.preSubmitApprovalCardFingerprints?.includes(card.cardFingerprint)
        : recovery.preSubmitApprovalRevisions?.includes(card.revisionFingerprint)))) {
        return { state: "unconfirmed", reason: "approval_pending" };
      }
      const terminal = assistant.phase === "failed" ? {
        kind: "failed" as const, providerTurnId: user.key,
        detail: assistant.failureDetail ?? "ChatGPT turn failed",
        ...(assistant.failureCode ? { failureCode: assistant.failureCode } : {}),
      } : isCompletedAssistantTurn(assistant) ? {
        kind: "completed" as const, providerTurnId: user.key, ...completedAnswerBody(assistant),
      } : undefined;
      if (!terminal) return { state: "unconfirmed", reason: "answer_not_complete" };
      return { state: "adopted", handle: { sessionId: request.sessionId, turnId: request.turnId,
        providerTurnId: user.key }, terminal };
    }
    const baselineAnchors = new Set(recovery.baselineLineageAnchors);
    const observedBaseline = snapshot.turns.filter(turn => turn.role === "user"
      && !!turn.lineageAnchor && baselineAnchors.has(turn.lineageAnchor)).map(turn => turn.key);
    const baselineKeys = new Set([...recovery.baselineUserKeys, ...observedBaseline]);
    this.#turns.set(surface, {
      handle, surfaceLeaseId: surface.leaseId, revision: snapshot.revision, observeAgain: true,
      priorCompletedUserKeys: baselineKeys, acceptedAuthor: user,
      userTurnKey: user.key, acceptedUserFingerprint: recovery.questionFingerprint,
      ...(recovery.presentationFingerprint ? { acceptedPresentationFingerprint: recovery.presentationFingerprint } : {}),
      ...(recovery.spacedFingerprint ? { acceptedSpacedFingerprint: recovery.spacedFingerprint } : {}),
      ...(recovery.connectorBodyFingerprint ? { acceptedConnectorBodyFingerprint: recovery.connectorBodyFingerprint } : {}),
      ...(user.lineageAnchor ? { acceptedLineageAnchor: user.lineageAnchor } : {}),
      conversationRoute: new URL(snapshot.url).origin + new URL(snapshot.url).pathname,
      baselineUserLineageKeys: baselineKeys,
      baselineLineageAnchors: baselineAnchors,
      preSubmitApprovalCardFingerprints: new Set(recovery.preSubmitApprovalCardFingerprints ?? []),
      preSubmitApprovalRevisions: new Set(recovery.preSubmitApprovalRevisions ?? []),
      diagnosticLineage: { operation_fingerprint: diagnosticFingerprint([request.sessionId, request.turnId].join("\n")) },
      deliveryWaitTimeoutMs: this.#deliveryWaitTimeoutMs,
      approvalFailureCaptured: new Map(), approvalObservation: new ChatGptApprovalObservation(),
      operationAbort: new AbortController(),
      steeringOperations: new Map(),
    });
    return { state: "adopted", handle: { sessionId: request.sessionId,
      turnId: request.turnId, providerTurnId: user.key } };
  }

  async #settledComposer(driver: ChatGptSurfaceDriver, snapshot: ChatGptSurfaceSnapshot, signal?: AbortSignal) {
    const recovered = await driver.recoverOwnedComposerDraft?.(snapshot, this.#composerDrafts, signal);
    const settled = await waitForSettledEmptyComposer(driver, recovered ?? snapshot, signal);
    if (!recovered && settled.snapshot.revision !== snapshot.revision) {
      const later = await driver.recoverOwnedComposerDraft?.(settled.snapshot, this.#composerDrafts, signal);
      if (later) return { snapshot: later, timedOut: false };
    }
    return settled;
  }

  async observeCapabilities(
    surface: BrowserSurfaceLease,
    signal?: AbortSignal,
  ): Promise<SemanticObservation<ChatGptCapabilities>> {
    const driver = driverFor(surface);
    const hydrated = await waitForHydratedComposer(driver, signal);
    if (hydrated.routeChanged) {
      return {
        state: "probable",
        value: { observed: new Set<string>() },
        reason: "composer_unavailable",
        evidence: evidence("surface route changed during composer hydration"),
      };
    }
    const settled = await this.#settledComposer(driver, hydrated.snapshot, signal);
    const snapshot = settled.snapshot;
    const composers = readyComposers(snapshot);
    if (composers.length === 0) {
      return {
        state: "probable",
        value: { observed: new Set<string>() },
        reason: hydrated.timedOut ? "composer_readiness_deadline" : "composer_unavailable",
        evidence: evidence(
          hydrated.timedOut
            ? "no visible editable ChatGPT-owned composer before readiness deadline"
            : "no visible editable ChatGPT-owned composer",
        ),
      };
    }
    if (composers.length > 1) {
      return {
        state: "ambiguous",
        candidates: Object.freeze(composers.map(composer => ({
          observed: new Set([`composer:${composer.key}`]),
        }))),
        reason: "composer_multiple",
        evidence: evidence("multiple visible editable ChatGPT-owned composers"),
      };
    }
    const composer = composers[0]!;
    if (composer.textLength !== 0) {
      emitDiagnosticEvent("chatgpt_tela_readiness", "existing_draft", {
        text_length: composer.textLength,
        connector_count: composer.connectorFingerprints.length,
        settle_timed_out: settled.timedOut,
      });
      return {
        state: "probable",
        value: { observed: new Set(["composer"]) },
        reason: settled.timedOut ? "composer_draft_not_settled" : "composer_existing_draft",
        evidence: evidence(
          settled.timedOut
            ? "composer retained a non-empty draft after hydration settle deadline"
            : "composer contains an existing draft",
        ),
      };
    }
    if (composer.connectorFingerprints.length !== 0) {
      emitDiagnosticEvent("chatgpt_tela_readiness", "retained_connector", {
        text_length: composer.textLength,
        connector_count: composer.connectorFingerprints.length,
      });
      return {
        state: "probable",
        value: { observed: new Set(["composer"]) },
        reason: "composer_connector_retained",
        evidence: evidence("composer retains a selected connector from prior browser state"),
      };
    }
    const sends = visibleSends(snapshot, composer.key);
    // The empty-composer send button can appear only after typing. Readiness
    // must not mutate the user's draft; submitTurn checks actual send admission.
    return {
      state: "proven",
      value: { observed: new Set(sends.length === 1 ? ["composer", "send"] : ["composer"]) },
      evidence: evidence("one empty ChatGPT-owned composer; send is checked after payload fill"),
    };
  }

  async submitPrompt(
    surface: BrowserSurfaceLease,
    request: ChatGptPromptRequest,
    signal?: AbortSignal,
  ): Promise<SemanticObservation<ChatGptPromptHandle>> {
    if (!request.prompt.trim()) throw new Error("ChatGPT prompt must be non-empty");
    if (surface.taskId !== request.sessionId || surface.epochId !== request.sessionId) {
      throw new Error("ChatGPT prompt belongs to a different browser session");
    }
    const text = request.prompt;
    const bytes = Buffer.byteLength(text, "utf8");
    const operation = diagnosticFingerprint([request.sessionId, request.turnId, request.sessionId].join("\n"));
    emitDiagnosticEvent("chatgpt_tela_work", "browser_message_prepared", {
      operation_fingerprint: operation,
      message_fingerprint: diagnosticFingerprint(fingerprint(text)),
      kind: "inline", message_chars: text.length,
      composer_wire_bytes: bytes, context_wire_bytes: 0, protocol_wire_bytes: 0,
      attachment_count: 0,
    });
    const observation = await this.#submitPreparedTurn(surface, {
      taskId: request.sessionId, turnId: request.turnId, epochId: request.sessionId,
      text, useConnector: request.useConnector === true,
      ...(request.replaceDraft === true ? { replaceDraft: true } : {}),
      wire: { composerBytes: bytes, contextBytes: 0, protocolBytes: 0 },
      diagnosticLineage: { operation_fingerprint: operation },
      ...(request.beforePrepare ? { beforePrepare: request.beforePrepare } : {}),
      ...(request.beforeSend ? { beforeSend: request.beforeSend } : {}),
      ...(request.onRecoveryProof ? { onRecoveryProof: request.onRecoveryProof } : {}),
      ...(request.onRecoveryCheckpoint ? { onRecoveryCheckpoint: request.onRecoveryCheckpoint } : {}),
    }, signal);
    return mapObservation(observation, handle => ({
      sessionId: handle.taskId, turnId: handle.turnId, providerTurnId: handle.providerTurnId,
    }));
  }

  async #submitPreparedTurn(
    surface: BrowserSurfaceLease,
    request: PreparedTurn,
    signal?: AbortSignal,
  ): Promise<SemanticObservation<AcceptedTurnHandle>> {
    const { text, useConnector: usesConnector, wire } = request;
    const driver = driverFor(surface);
    const hydrated = await waitForHydratedComposer(driver, signal);
    await request.beforePrepare?.();
    const settled = await this.#settledComposer(driver, hydrated.snapshot, signal);
    let baseline = settled.snapshot;
    if (baseline.revision !== hydrated.snapshot.revision) {
      await request.beforePrepare?.();
    }
    let composer = exactComposer(baseline);
    if (composer.textLength !== 0) {
      if (request.replaceDraft === true) {
        baseline = await clearApprovedExistingDraft(driver, baseline, signal);
        composer = exactComposer(baseline);
      } else {
        throw await readExistingDraftError(driver, composer, signal);
      }
    }
    if (composerAttachmentNames(composer).length !== 0) {
      throw new Error("ChatGPT semantic submit refuses a retained composer attachment");
    }
    const connectorName = this.#connectorName;
    const expectedConnectorFingerprint = connectorName ? fingerprint(connectorName) : undefined;
    if (!usesConnector && composer.connectorFingerprints.length !== 0) {
      throw new Error("tool-free ChatGPT semantic submit refuses a selected connector");
    }
    if (usesConnector && !connectorName) {
      throw new Error("ChatGPT connector submission requires an explicit connector identity");
    }
    let cleanupAttempted = false;
    let cleanupComplete = false;
    let draftRecord: ComposerDraftRecord | undefined;
    const preparationRoute = composerDraftRoute(baseline.url);
    let sendActivationAttempted = false;
    let withdrawSendIntent: void | (() => Promise<void>) = undefined;
    const cleanupPreparedComposer = async (): Promise<void> => {
      if (cleanupAttempted) return;
      cleanupAttempted = true;
      if (inputUnchanged && !inputUnchanged()) {
        throw new Error("ChatGPT composer input ownership changed; owned draft retained");
      }
      const current = await driver.observe();
      const observed = exactComposer(current);
      if (composerDraftRoute(current.url) !== preparationRoute || observed.key !== composer.key) {
        throw new Error("ChatGPT composer cleanup left the original conversation; owned draft retained");
      }
      if (!draftRecord && driver.recoverOwnedComposerDraft) {
        const recovered = await driver.recoverOwnedComposerDraft(current, this.#composerDrafts, undefined, "route");
        cleanupComplete = Boolean(recovered) || (!observed.textLength && !observed.connectorFingerprints.length);
        return;
      }
      if (draftRecord && driver.clearOwnedComposerDraft) {
        if (!await driver.clearOwnedComposerDraft(current, draftRecord)) {
          emitDiagnosticEvent("chatgpt_tela_work", "composer_cleanup_unproven");
          return;
        }
      } else {
        // Non-DOM semantic drivers still require the same exact text evidence.
        if (observed.textLength && (!draftRecord || !composerDraftFingerprintMatches(draftRecord, observed.textLength, observed.textFingerprint))) {
          emitDiagnosticEvent("chatgpt_tela_work", "composer_cleanup_unproven");
          return;
        }
        if (observed.connectorFingerprints.some(value => value !== expectedConnectorFingerprint)
          || observed.connectorFingerprints.length > 1) throw new Error("ChatGPT composer connector ownership changed");
        if (observed.textLength || observed.connectorFingerprints.length) {
          await restoreEmptyComposer(driver, composer.key, preparationRoute);
        } else if (composerAttachmentNames(observed).length) {
          throw new Error("ChatGPT composer contains an existing attachment; Tela preserved it instead of guessing ownership");
        }
      }
      cleanupComplete = true;
    };
    const probableBeforeSend = async (
      revision: string,
      reason: SemanticObservationReason,
      detail: string,
    ): Promise<SemanticObservation<AcceptedTurnHandle>> => {
      await cleanupPreparedComposer();
      return {
        state: "probable",
        value: {
          taskId: request.taskId,
          turnId: request.turnId,
          epochId: request.epochId,
          providerTurnId: `unaccepted:${revision}`,
        },
        reason,
        evidence: evidence(detail),
      };
    };

    let filled: ChatGptSurfaceSnapshot;
    let baselineTurnKeys: Set<string>;
    let preSubmitUserLineageKeys: ReadonlySet<string>;
    let preSubmitLineageAnchors: ReadonlySet<string> = new Set();
    let priorCompletedUserKeys: ReadonlySet<string> = new Set();
    let networkWindow: BrowserNetworkPostWindow | undefined;
    let sendActivationMs = Number.NaN;
    const expectedFingerprint = fingerprint(text);
    const presentationFingerprint = fingerprint(comparableAuthorText(text));
    const spacedFingerprint = fingerprint(spacedAuthorText(text));
    let recoveryCheckpoint: ChatGptTurnRecovery | undefined;
    let connectorBodyFingerprint: string | undefined;
    let connectorProof: Pick<ChatGptTurnRecovery, "connectorBodyFingerprint" | "connectorNameLength" | "connectorQuestionLength"> = {};
    const publishCheckpoint = async (snapshot: ChatGptSurfaceSnapshot) => {
      if (!request.onRecoveryCheckpoint || !recoveryCheckpoint) return;
      const conversationId = canonicalChatGptConversationId(snapshot.url);
      if (conversationId && !isChatGptProvisionalConversationUrl(snapshot.url)
        && recoveryCheckpoint.conversationId !== conversationId) {
        recoveryCheckpoint = { ...recoveryCheckpoint, conversationId };
        await request.onRecoveryCheckpoint(recoveryCheckpoint);
      }
    };
    const inputOwner = surface.capability(BROWSER_INPUT_OWNERSHIP);
    const documentLifetime = surface.capability(BROWSER_DOCUMENT_LIFETIME);
    const diagnosticBoundary: NonNullable<TurnOwnership["diagnosticBoundary"]> = () => {
      const document = documentLifetime?.current();
      const input = inputOwner?.current();
      const observation = inputOwner?.observationCurrent?.();
      return {
        documentGeneration: document?.generation ?? -1,
        documentRevoked: document?.signal.aborted ?? false,
        inputRevision: input?.revision ?? -1,
        inputAvailable: input?.available ?? false,
        inputRevoked: input?.signal.aborted ?? false,
        observationRevision: observation?.revision ?? -1,
        observationPending: observation?.pending ?? false,
        observationSource: observation ? "inspection_input" : "unavailable",
      };
    };
    // Capture before consequential input, never infer exclusivity from missing support.
    const documentBaseline = documentLifetime?.current();
    const inputBaseline = inputOwner?.current();
    const observationBaseline = inputOwner?.observationCurrent?.();
    const manualStopSignal = inputOwner?.manualStopCurrent?.();
    const observationInputState = observationBaseline?.available && !observationBaseline.pending
      ? (): "unchanged" | "pending" | "changed" => {
        const now = inputOwner!.observationCurrent!();
        if (!now.available || now.revision !== observationBaseline.revision) return "changed";
        return now.pending ? "pending" : "unchanged";
      } : undefined;
    const inputUnchanged = inputBaseline?.available && inputBaseline.signal && !inputBaseline.signal.aborted && Number.isSafeInteger(inputBaseline.revision)
      ? () => {
        const now = inputOwner!.current();
        return now.available && now.revision === inputBaseline.revision && !inputBaseline.signal.aborted;
      } : undefined;
    const assertCausalInputUnchanged = inputUnchanged
      ? () => {
        if (!inputUnchanged()) {
          const now = inputOwner!.current();
          emitDiagnosticEvent("chatgpt_tela_work", "web_submission_input_revoked", {
            host_available: now.available, revision_matches: now.revision === inputBaseline!.revision,
            input_aborted: inputBaseline!.signal.aborted,
          });
          throw new WebSubmissionUnproven("author_payload_unavailable");
        }
      } : undefined;
    if (assertCausalInputUnchanged) signal = signal
      ? AbortSignal.any([signal, inputBaseline!.signal]) : inputBaseline!.signal;
    if (manualStopSignal) signal = AbortSignal.any([...(signal ? [signal] : []), manualStopSignal]);
    try {
      let preparedBaseline = baseline;
      if (usesConnector) {
        const selected = composer.connectorFingerprints;
        if (selected.length > 1) throw new Error("ChatGPT composer has multiple selected connectors");
        if (selected.length === 1 && selected[0] !== expectedConnectorFingerprint) {
          throw new Error("ChatGPT composer has a different selected connector");
        }
        if (selected.length === 0) {
          const selectionOwned = inputUnchanged && documentBaseline && documentLifetime
            ? () => inputUnchanged() && !documentBaseline.signal.aborted
              && documentLifetime.current().generation === documentBaseline.generation
              && (!observationInputState || observationInputState() === "unchanged")
            : undefined;
          const selectionSignal = selectionOwned && documentBaseline
            ? AbortSignal.any([...(signal ? [signal] : []), documentBaseline.signal]) : signal;
          try { await driver.selectConnector(composer.key, connectorName!, selectionSignal, this.#composerDrafts, selectionOwned); }
          catch (error) {
            if (driver.recoverOwnedComposerDraft) cleanupAttempted = true;
            throw error;
          }
          preparedBaseline = await driver.observe(signal);
          composer = exactComposer(preparedBaseline);
        }
        if (composer.textLength !== 0
          || composer.connectorFingerprints.length !== 1
          || composer.connectorFingerprints[0] !== expectedConnectorFingerprint) {
          throw new Error("ChatGPT connector selection was not structurally proven");
        }
      }
      connectorBodyFingerprint = usesConnector ? fingerprint(connectorAuthorText(connectorName! + text)) : undefined;
      connectorProof = connectorBodyFingerprint ? { connectorBodyFingerprint, connectorNameLength: connectorName!.length, connectorQuestionLength: text.length } : {};
      const baselineSends = visibleSends(preparedBaseline, composer.key);
      if (baselineSends.length > 1) {
        throw new Error(`ChatGPT semantic surface requires at most one baseline send control; observed ${baselineSends.length}`);
      }
      const baselineSendKey = baselineSends[0]?.key;
      baselineTurnKeys = new Set(preparedBaseline.turns.map(turn => turn.key));
      const prior = this.#completedBySurface.get(surface);
      const baselineRoute = new URL(preparedBaseline.url);
      if (prior && documentBaseline && !documentBaseline.signal.aborted
        && prior.documentGeneration === documentBaseline.generation
        && prior.conversationRoute === baselineRoute.origin + baselineRoute.pathname) {
        priorCompletedUserKeys = prior.completedUserKeys;
      }
      for (const key of priorCompletedUserKeys) baselineTurnKeys.add(key);
      preSubmitUserLineageKeys = new Set([...baselineUserLineageKeys(preparedBaseline), ...priorCompletedUserKeys]);

      const baselineUsers = preparedBaseline.turns.filter(turn => turn.role === "user");
      const baselineKeys = [...preSubmitUserLineageKeys];
      const baselineAnchors = baselineUsers.flatMap(turn => turn.lineageAnchor ? [turn.lineageAnchor] : []);
      preSubmitLineageAnchors = new Set(baselineAnchors);
      const cards = preparedBaseline.approvalCards ?? (preparedBaseline.approval ? [preparedBaseline.approval] : []);
      const cardFingerprints = cards.flatMap(card => card.cardFingerprint ? [card.cardFingerprint] : []);
      const cardRevisions = cards.map(card => card.revisionFingerprint);
      const baselineConversationId = canonicalChatGptConversationId(preparedBaseline.url);
      let checkpoint: ChatGptTurnRecovery = {
        questionFingerprint: expectedFingerprint,
        presentationFingerprint,
        spacedFingerprint,
        ...connectorProof,
        baselineUserKeys: boundedUnique(baselineKeys.filter(key => key.length <= 256)),
        baselineLineageAnchors: boundedUnique(baselineAnchors.filter(anchor => anchor.length <= 256)),
        baselineComplete: baselineKeys.length <= RECOVERY_BASELINE_LIMIT && baselineAnchors.length <= RECOVERY_BASELINE_LIMIT
          && cardFingerprints.length <= RECOVERY_BASELINE_LIMIT && cardRevisions.length <= RECOVERY_BASELINE_LIMIT
          && [...baselineKeys, ...baselineAnchors, ...cardFingerprints, ...cardRevisions]
            .every(value => value.length > 0 && value.length <= 256),
        preSubmitApprovalCardFingerprints: boundedUnique(cardFingerprints),
        preSubmitApprovalRevisions: boundedUnique(cardRevisions),
        ...(baselineConversationId ? { conversationId: baselineConversationId } : {}),
      };
      if (Buffer.byteLength(JSON.stringify(checkpoint), "utf8") > 64 * 1024) {
        // Too much evidence is an unprovable baseline, never an excuse to
        // persist an unbounded record or silently discard individual keys.
        checkpoint = { questionFingerprint: expectedFingerprint, presentationFingerprint, spacedFingerprint, ...connectorProof, baselineUserKeys: [],
          baselineLineageAnchors: [], baselineComplete: false,
          ...(baselineConversationId ? { conversationId: baselineConversationId } : {}) };
      }
      recoveryCheckpoint = checkpoint;
      await request.onRecoveryCheckpoint?.(checkpoint);

      draftRecord = this.#composerDrafts.begin(composerDraftRoute(preparedBaseline.url), "prompt", text,
        usesConnector ? connectorName : undefined);
      if (usesConnector) {
        await driver.appendComposerText(composer.key, ` ${text}`, signal);
      } else {
        await driver.replaceComposerText(composer.key, text, signal);
      }
      const settle = timeoutSignal(signal, CHATGPT_COMPOSER_SETTLE_TIMEOUT_MS);
      filled = await driver.observe(settle.combined);
      const reportReadbackMismatch = (observed?: ChatGptComposerObservation) => {
        emitDiagnosticEvent("chatgpt_tela_work", "composer_readback_unproven", {
          expected_chars: text.length,
          observed_chars: observed?.textLength ?? -1,
          has_connector_chip: (observed?.connectorFingerprints.length ?? 0) > 0,
        });
      };
      let sendAfterFill: ReturnType<typeof exactSend> | undefined;
      for (;;) {
        const filledComposers = readyComposers(filled);
        if (filledComposers.length > 1) {
          throw new Error(`ChatGPT semantic surface requires exactly one ready composer after fill; observed ${filledComposers.length}`);
        }
        const filledComposer = filledComposers.length === 1 ? filledComposers[0]! : undefined;
        const exactReadback = filledComposer?.key === composer.key
          && filledComposer.textFingerprint === expectedFingerprint
          && filledComposer.textLength === text.length;
        const connectorPreserved = !usesConnector
          || (filledComposer?.connectorFingerprints.length === 1
            && filledComposer.connectorFingerprints[0] === expectedConnectorFingerprint);
        if (filledComposer?.key === composer.key && filledComposer.textLength > 0 && !exactReadback) {
          reportReadbackMismatch(filledComposer);
          return await probableBeforeSend(
            filled.revision,
            "composer_readback_unproven",
            "composer readback did not prove the exact prepared payload",
          );
        }
        if (exactReadback && !connectorPreserved) {
          throw new Error("ChatGPT connector selection was lost while attaching the exact payload");
        }
        const sendsAfterFill = exactReadback && connectorPreserved ? visibleSends(filled, composer.key) : [];
        if (sendsAfterFill.length > 1) {
          throw new Error(`ChatGPT semantic surface requires exactly one send control after fill; observed ${sendsAfterFill.length}`);
        }
        if (exactReadback && sendsAfterFill.length === 1 && sendsAfterFill[0]!.enabled) {
          sendAfterFill = sendsAfterFill[0]!;
          break;
        }
        try {
          filled = await waitForComposerChange(driver, filled.revision, settle.combined);
        } catch (error) {
          if (signal?.aborted) throw error;
          if (settle.timeout.aborted) {
            if (!exactReadback) reportReadbackMismatch(filledComposer?.key === composer.key ? filledComposer : undefined);
            return await probableBeforeSend(
              filled.revision,
              exactReadback ? "send_control_unavailable" : "composer_readback_unproven",
              exactReadback
                ? "send control was not uniquely enabled after exact composer readback before submit deadline"
                : "composer readback did not prove the exact prepared payload before submit deadline",
            );
          }
          throw error;
        }
      }
      if (baselineSendKey && sendAfterFill.key !== baselineSendKey) {
        return await probableBeforeSend(
          filled.revision,
          "send_control_identity_changed",
          "send control identity changed after exact composer readback",
        );
      }
      // From this point activation itself may have submitted the message. Mark the boundary before
      // calling the driver so an exception can never authorize cleanup or implicit retry.
      signal?.throwIfAborted();
      await captureBrowserDiagnosticCheckpoint(surface, "before_submit");
      signal?.throwIfAborted();
      assertCausalInputUnchanged?.();
      const bridgeComposer = filled.composers.find(item => item.key === composer.key);
      emitDiagnosticEvent("chatgpt_tela_work", "web_tool_bridge_prepared", {
        bridge_attached: false,
        tool_backend: usesConnector ? "tela-chat" : "none",
        connector_count: bridgeComposer?.connectorFingerprints.length ?? 0,
        expected_connector_present: !!expectedConnectorFingerprint && bridgeComposer?.connectorFingerprints.includes(expectedConnectorFingerprint) === true,
        context_header_attached: false,
        remote_tool_visibility_observed: false,
      });
      if (request.beforeSend) {
        withdrawSendIntent = await request.beforeSend();
        signal?.throwIfAborted();
        assertCausalInputUnchanged?.();
      }
      // Subscribe to the existing passive webRequest listener before dispatch,
      // never retrospectively attributing an earlier request to this send.
      networkWindow = surface.capability(BROWSER_NETWORK_POSTS)?.begin();
      sendActivationMs = Date.now();
      sendActivationAttempted = true;
      emitDiagnosticEvent("chatgpt_tela_work", "web_send_activation_started", { phase: "turn", composer_wire_bytes:wire.composerBytes,
        context_wire_bytes:wire.contextBytes,protocol_wire_bytes:wire.protocolBytes });
      try {
        await driver.activateSend(sendAfterFill.key, signal, preSubmitUserLineageKeys.size === 0);
        emitDiagnosticEvent("chatgpt_tela_work", "web_send_activation_settled", { phase: "turn", remote_terminal_proven: false });
      } catch (error) {
        networkWindow?.close();
        throw error;
      }
    } catch (error) {
      if (!sendActivationAttempted && withdrawSendIntent) {
        try { await withdrawSendIntent(); }
        catch {
          emitDiagnosticEvent("chatgpt_tela_work", "web_send_intent_withdrawal_failed", { phase: "before_activation" });
        }
      }
      if (!sendActivationAttempted && !cleanupAttempted) {
        try {
          await cleanupPreparedComposer();
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            "ChatGPT pre-submit preparation failed and composer cleanup was incomplete",
          );
        }
      }
      throw error;
    } finally {
      if (!sendActivationAttempted) networkWindow?.close();
      // The durable record precedes typing, survives uncertain/accepted sends,
      // and is retired only when an owned pre-send cleanup proved empty.
      if (draftRecord) this.#composerDrafts.finish(draftRecord, cleanupComplete);
    }

    // Send activation may already have succeeded. Bound only the local receipt
    // observation; expiry cannot authorize another send or adopt an unbound answer.
    const acceptance = timeoutSignal(signal, CHATGPT_READINESS_TIMEOUT_MS);
    let snapshot = filled;
    let acceptancePendingRecorded = false;
    let firstProofReason: WebSubmissionProofReason | undefined;
    let lastWitness = "", witnessCount = 0;
    let pendingCausalUser: ChatGptTurnObservation | undefined;
    // Once the send emptied the owned composer, ChatGPT may refill a remounted
    // composer from its own draft cache after a new chat hydrates to /c/<id>.
    // That refill does not undo the send, so consumption is latched.
    let composerConsumedObserved = false;
    let lastNetworkRevision = 0;
    const nextAcceptanceSnapshot = async (revision: string) => {
      acceptance.combined.throwIfAborted();
      let snapshot: ChatGptSurfaceSnapshot;
      if (!networkWindow) snapshot = await driver.waitForChange(revision, acceptance.combined);
      else {
        // An SSE response can arrive without another DOM mutation after
        // hydration. Wake the same acceptance loop from either existing source.
        const current = networkWindow.snapshot();
        if (current.revision !== lastNetworkRevision) {
          lastNetworkRevision = current.revision;
          snapshot = await driver.observe(acceptance.combined);
        } else {
          const waiter = new AbortController();
          const waitSignal = AbortSignal.any([acceptance.combined, waiter.signal]);
          try {
            const change = await Promise.race([
              driver.waitForChange(revision, waitSignal).then(value => ({ value })),
              networkWindow.waitForChange(lastNetworkRevision, waitSignal).then(() => ({ network: true as const })),
            ]);
            snapshot = "value" in change ? change.value : await driver.observe(acceptance.combined);
            lastNetworkRevision = networkWindow.snapshot().revision;
          } finally { waiter.abort(); }
        }
      }
      await publishCheckpoint(snapshot);
      acceptance.combined.throwIfAborted();
      return snapshot;
    };
    try {
      snapshot = await nextAcceptanceSnapshot(filled.revision);
      for (;;) {
        assertCausalInputUnchanged?.();
        let newUserTurns = snapshot.turns.filter(turn => (
          turn.role === "user" && !baselineTurnKeys.has(turn.key)
        ));
        const renderedNewUserCount = newUserTurns.length;
        // Virtualization may unmount the user before its paired assistant mounts.
        // Carry evidence, never authority: only the same unique logical parent may
        // finish this receipt, under the unchanged host input boundary.
        const conflictingCausalUser = !!pendingCausalUser
          && newUserTurns.some(turn => turn.lineageAnchor !== pendingCausalUser!.lineageAnchor);
        if (!newUserTurns.length && pendingCausalUser && snapshot.turns.some(turn => turn.role === "assistant"
          && turn.parentUserTurnKey === pendingCausalUser!.key && turn.lineageAnchor === pendingCausalUser!.lineageAnchor)) {
          newUserTurns = [pendingCausalUser];
        }
        const candidate = newUserTurns.length === 1 ? newUserTurns[0] : undefined;
        const authorMatch = matchChatGptAuthor(candidate, { questionFingerprint: expectedFingerprint,
          presentationFingerprint, spacedFingerprint, ...connectorProof });
        const observedFingerprint = authorFingerprint(candidate, expectedFingerprint);
        const beforeRoute = new URL(filled.url), afterRoute = new URL(snapshot.url);
        const sameRoute = beforeRoute.origin + beforeRoute.pathname === afterRoute.origin + afterRoute.pathname;
        const canonicalHydration = beforeRoute.origin === afterRoute.origin
          && (beforeRoute.pathname === "/" || isChatGptProvisionalConversationUrl(filled.url))
          && /^\/c\/[^/]+$/.test(afterRoute.pathname)
          && (!isChatGptProvisionalConversationUrl(snapshot.url) || beforeRoute.pathname === "/");
        const pairedAssistants = candidate ? snapshot.turns.filter(turn => turn.role === "assistant"
          && turn.parentUserTurnKey === candidate.key) : [];
        const newAssistantParents = new Set(snapshot.turns.flatMap(turn => turn.role === "assistant"
          && turn.parentUserTurnKey && !preSubmitUserLineageKeys.has(turn.parentUserTurnKey) ? [turn.parentUserTurnKey] : []));
        const ownedComposers = snapshot.composers.filter(item => item.key === composer.key);
        // Composer keys are positional, so a hydration that remounts a second
        // composer renames the one Tela filled. After a canonical hydration the
        // submitted draft is consumed when no composer on the page holds text.
        composerConsumedObserved ||= canonicalHydration
          ? snapshot.composers.length > 0 && snapshot.composers.every(item => item.textLength === 0)
          : ownedComposers.length === 1 && ownedComposers[0]!.textLength === 0;
        const composerConsumed = composerConsumedObserved;
        const networkReceipt = !!networkWindow && composerConsumed
          && (sameRoute && !!canonicalChatGptConversationId(filled.url)
            || canonicalHydration && !!canonicalChatGptConversationId(snapshot.url))
          && chatGptNetworkSendAccepted(networkWindow.snapshot(), sendActivationMs);
        if (conflictingCausalUser && !networkReceipt) {
          throw new WebSubmissionUnproven("author_payload_unavailable");
        }
        if (conflictingCausalUser) pendingCausalUser = undefined;
        // Causality is independent of whether the initial renderer happens to expose
        // the body. Preserve the stronger host fence for readable submissions too;
        // a later preview expansion cannot replace the submitted composer identity.
        const causalReceipt = !!assertCausalInputUnchanged
          && !!candidate?.lineageAnchor && !filled.turns.some(turn => turn.lineageAnchor === candidate.lineageAnchor)
          && composerConsumed && (sameRoute || canonicalHydration) && pairedAssistants.length === 1
          && newAssistantParents.size === 1
          && pairedAssistants[0]!.lineageAnchor === candidate.lineageAnchor;
        if (causalReceipt) assertCausalInputUnchanged!();
        if (candidate?.lineageAnchor && !preSubmitLineageAnchors.has(candidate.lineageAnchor)
          && !preSubmitUserLineageKeys.has(candidate.key)
          && assertCausalInputUnchanged && composerConsumed
          && !filled.turns.some(turn => turn.lineageAnchor === candidate.lineageAnchor) && (sameRoute || canonicalHydration)) {
          pendingCausalUser = candidate;
        }
        const reason = candidate ? acceptanceProofReason(candidate.userPayloadReason) : "new_author_unavailable";
        const fields = { reason_class: reason, user_count: renderedNewUserCount,
          carried_user_witness: renderedNewUserCount === 0 && newUserTurns.length === 1,
          logical_anchor_present: candidate?.lineageAnchor !== undefined,
          expected_payload_matches: authorMatch !== undefined,
          author_match_kind: authorMatch ?? "unconfirmed",
          causal_receipt: causalReceipt, composer_consumed: composerConsumed,
          composer_count: snapshot.composers.length, owned_composer_text_present: (ownedComposers[0]?.textLength ?? 0) > 0,
          canonical_hydration: canonicalHydration,
          input_boundary_available: assertCausalInputUnchanged !== undefined,
          paired_assistant_count: pairedAssistants.length,
          paired_anchor_matches: !!candidate?.lineageAnchor && pairedAssistants.length === 1
            && pairedAssistants[0]!.lineageAnchor === candidate.lineageAnchor,
          route_matches: new URL(snapshot.url).origin + new URL(snapshot.url).pathname === new URL(filled.url).origin + new URL(filled.url).pathname,
          ...acceptanceStructure(candidate) };
        const witness = JSON.stringify(fields);
        if (lastWitness !== witness && witnessCount < 16) {
          lastWitness = witness; witnessCount++;
          emitDiagnosticEvent("chatgpt_tela_work", "web_turn_acceptance_observed", { ...fields, witness_count: witnessCount });
        }
        if (newUserTurns.length > 1 && !networkReceipt) {
          // Count stable keys and logical lineage separately. A renderer remount can
          // change a pre-existing turn's key and make one send look like two sends.
          // This receipt is diagnostic only: no ambiguous submission is adopted.
          const baselineUsers = filled.turns.filter(turn => turn.role === "user");
          const currentUsers = snapshot.turns.filter(turn => turn.role === "user");
          const baselineAnchors = new Set(baselineUsers.flatMap(turn => turn.lineageAnchor ? [turn.lineageAnchor] : []));
          emitDiagnosticEvent("chatgpt_tela_work", "web_submission_multiple_users_observed", {
            reason_class: "submission_user_turns_multiple",
            baseline_user_count: baselineUsers.length,
            current_user_count: currentUsers.length,
            candidate_count: newUserTurns.length,
            retained_baseline_anchor_count: currentUsers.filter(turn => !!turn.lineageAnchor && baselineAnchors.has(turn.lineageAnchor)).length,
            candidate_baseline_anchor_count: newUserTurns.filter(turn => !!turn.lineageAnchor && baselineAnchors.has(turn.lineageAnchor)).length,
            candidate_distinct_anchor_count: new Set(newUserTurns.flatMap(turn => turn.lineageAnchor ? [turn.lineageAnchor] : [])).size,
            candidate_missing_anchor_count: newUserTurns.filter(turn => !turn.lineageAnchor).length,
          });
          return {
            state: "ambiguous",
            candidates: Object.freeze(newUserTurns.map(turn => ({
              taskId: request.taskId,
              turnId: request.turnId,
              epochId: request.epochId,
              providerTurnId: turn.key,
            }))),
            reason: "submission_user_turns_multiple",
            evidence: evidence("multiple new user turns appeared after one exact send activation"),
          };
        }
        if (newUserTurns.length === 1 && ((authorMatch !== undefined && composerConsumed
          && (sameRoute || canonicalHydration)) || causalReceipt) || networkReceipt) {
          // Network acceptance proves only submission. A renderer parent may
          // still be absent; keep a provisional handle until the original
          // author/assistant lineage is independently established.
          const observedAuthor = newUserTurns.length === 1 && !conflictingCausalUser ? newUserTurns[0] : undefined;
          const uniqueNetworkAuthor = observedAuthor?.lineageAnchor
            && !preSubmitLineageAnchors.has(observedAuthor.lineageAnchor)
            && !preSubmitUserLineageKeys.has(observedAuthor.key);
          const userTurn = (networkReceipt && !uniqueNetworkAuthor ? undefined : observedAuthor)
            ?? pendingCausalUser
            ?? { key: `network-pending:${request.turnId}`, role: "user" as const };
          const networkBoundAuthor = networkReceipt && !!userTurn.lineageAnchor
            && !preSubmitUserLineageKeys.has(userTurn.key) && !!assertCausalInputUnchanged;
          const acceptedCausalReceipt = causalReceipt || networkBoundAuthor;
          const acceptedFingerprint = expectedFingerprint;
          const handle = Object.freeze({
            taskId: request.taskId,
            turnId: request.turnId,
            epochId: request.epochId,
            providerTurnId: userTurn.key,
          });
          acceptance.combined.throwIfAborted();
          await captureBrowserDiagnosticCheckpoint(surface, "turn_accepted");
          if (causalReceipt) assertCausalInputUnchanged!();
          const acceptedBoundary = diagnosticBoundary();
          if (draftRecord && (sameRoute || canonicalHydration) && acceptedFingerprint === expectedFingerprint) {
            draftRecord = this.#bindAcceptedDraft(draftRecord, composerDraftRoute(snapshot.url));
          } else {
            // Neither an unrelated route nor a different author can inherit this record.
            draftRecord = undefined;
          }
          const leaseFingerprint = diagnosticFingerprint(surface.leaseId);
          this.#turns.set(surface, {
            handle,
            ...(request.onRecoveryProof ? { onRecoveryProof: request.onRecoveryProof } : {}),
            priorCompletedUserKeys,
            acceptedAuthor: userTurn,
            ...(draftRecord ? { draftRecord } : {}),
            surfaceLeaseId: surface.leaseId,
            deliveryWaitTimeoutMs: this.#deliveryWaitTimeoutMs,
            userTurnKey: userTurn.key,
            acceptedUserFingerprint: acceptedFingerprint,
            acceptedPresentationFingerprint: presentationFingerprint,
            acceptedSpacedFingerprint: spacedFingerprint,
            ...(connectorBodyFingerprint ? { acceptedConnectorBodyFingerprint: connectorBodyFingerprint } : {}),
            ...(inputUnchanged ? { inputUnchanged } : {}),
            ...(observationInputState ? { observationInputState } : {}),
            diagnosticBoundary,
            diagnosticLeaseFingerprint: leaseFingerprint,
            acceptedDocumentGeneration: acceptedBoundary.documentGeneration,
            acceptedInputRevision: acceptedBoundary.inputRevision,
            acceptedObservationRevision: acceptedBoundary.observationRevision,
            acceptedObservationSource: acceptedBoundary.observationSource,
            acceptedUserCharacters: text.length,
            diagnosticLineage: request.diagnosticLineage,
            ...(networkReceipt ? { networkAccepted: true } : {}),
            ...(acceptedCausalReceipt ? { causalReceipt: true } : {}),
            ...(userTurn.lineageAnchor ? { acceptedLineageAnchor: userTurn.lineageAnchor } : {}),
            conversationRoute: new URL(snapshot.url).origin + new URL(snapshot.url).pathname,
            baselineUserLineageKeys: preSubmitUserLineageKeys,
            baselineLineageAnchors: preSubmitLineageAnchors,
            revision: snapshot.revision,
            observeAgain: true,
            preSubmitApprovalRevisions: new Set((filled.approvalCards ?? (filled.approval ? [filled.approval] : []))
              .map(card => card.revisionFingerprint)),
            preSubmitApprovalCardFingerprints: new Set((filled.approvalCards ?? (filled.approval ? [filled.approval] : []))
              .flatMap(card => card.cardFingerprint ? [card.cardFingerprint] : [])),
            preSubmitContextLimitObserved: Boolean(filled.contextLimit?.observed),
            ...(filled.standaloneError?.observed ? { preSubmitStandaloneErrorDetail: filled.standaloneError.detail } : {}),
            approvalFailureCaptured: new Map(),
            approvalObservation: new ChatGptApprovalObservation(),
            operationAbort: new AbortController(),
            steeringOperations: new Map(),
            ...(manualStopSignal ? { manualStopSignal } : {}),
          });
          if (!networkReceipt) await this.#publishRecoveryProof(this.#turns.get(surface)!);
          const acceptedRoute = new URL(snapshot.url);
          emitDiagnosticEvent("chatgpt_tela_work", "web_turn_identity_accepted", {
            operation_fingerprint: diagnosticFingerprint([request.taskId, request.turnId,
              request.epochId].join("\n")),
            epoch_fingerprint: diagnosticFingerprint(request.epochId),
            lease_fingerprint: leaseFingerprint,
            accepted_document_generation: acceptedBoundary.documentGeneration,
            document_generation: acceptedBoundary.documentGeneration,
            document_revoked: acceptedBoundary.documentRevoked,
            accepted_input_revision: acceptedBoundary.inputRevision,
            input_revision: acceptedBoundary.inputRevision,
            input_available: acceptedBoundary.inputAvailable,
            input_revoked: acceptedBoundary.inputRevoked,
            accepted_observation_revision: acceptedBoundary.observationRevision,
            observation_revision: acceptedBoundary.observationRevision,
            observation_pending: acceptedBoundary.observationPending,
            observation_source: acceptedBoundary.observationSource,
            route_kind: acceptedRoute.pathname === "/" ? "initial"
              : isChatGptProvisionalConversationUrl(snapshot.url) ? "provisional"
              : /^\/c\/[^/]+$/.test(acceptedRoute.pathname) ? "conversation" : "other",
            user_count: snapshot.turns.filter(turn => turn.role === "user").length,
            baseline_lineage_count: preSubmitUserLineageKeys.size,
            preexisting_approval_card_count: filled.approval?.cardCount ?? 0,
            accepted_fingerprint_matches: authorMatch !== undefined,
            author_match_kind: networkReceipt ? "network" : authorMatch ?? "causal",
            causal_receipt: acceptedCausalReceipt,
            network_receipt: networkReceipt,
            remote_acceptance_proven: true,
            remote_terminal_proven: false,
            logical_anchor_present: userTurn.lineageAnchor !== undefined,
            ...acceptanceStructure(userTurn),
          });
          return {
            state: "proven",
            value: handle,
            evidence: evidence(
              networkReceipt ? "one owned post-activation conversation POST received a 2xx event stream after composer consumption"
              : causalReceipt ? "exact composer and one send consumed into a unique new logical user and assistant under unchanged owned input"
              : authorMatch === "exact"
                ? "one new stable user turn acknowledges the exact submitted payload fingerprint"
                : "one new stable user turn acknowledges the full rendered author payload comparison",
            ),
          };
        }
        if (newUserTurns.length === 1 && !acceptancePendingRecorded) {
          acceptancePendingRecorded = true;
          firstProofReason = acceptanceProofReason(newUserTurns[0]!.userPayloadReason);
          emitDiagnosticEvent("chatgpt_tela_work", "web_turn_acceptance_pending", {
            reason_class: acceptanceProofReason(newUserTurns[0]!.userPayloadReason), user_count: 1,
            ...acceptanceStructure(newUserTurns[0]),
            logical_anchor_present: newUserTurns[0]!.lineageAnchor !== undefined,
          });
        }
        snapshot = await nextAcceptanceSnapshot(snapshot.revision);
      }
    } catch (error) {
      if (signal?.aborted || !acceptance.timeout.aborted) throw error;
      // The deadline is not negative evidence. Try the same strict read-only
      // uniqueness/fingerprint/assistant test before leaving this owned surface.
      const checkpoint = recoveryCheckpoint;
      if (checkpoint?.conversationId) {
        const recovered = await this.reconcilePrompt(surface, {
          sessionId: request.taskId, turnId: request.turnId, recovery: checkpoint,
        }, signal);
        if (recovered.state === "adopted") {
          await request.onRecoveryProof?.({ conversationId: checkpoint.conversationId,
            questionFingerprint: expectedFingerprint, presentationFingerprint, spacedFingerprint, ...connectorProof, persistedChat: true });
          if (draftRecord) this.#bindAcceptedDraft(draftRecord, new URL("/c/" + checkpoint.conversationId, preparationRoute).href);
          return { state: "proven", value: { ...recovered.handle, taskId: request.taskId,
            epochId: request.epochId }, evidence: evidence("exact post-deadline reconciliation of one new user and assistant") };
        }
      }
      const users = snapshot.turns.filter(turn => turn.role === "user" && !baselineTurnKeys.has(turn.key));
      emitDiagnosticEvent("chatgpt_tela_work", "web_turn_acceptance_timeout", {
        reason_class: users.length === 1 ? acceptanceProofReason(users[0]!.userPayloadReason) : "new_author_unavailable",
        ...(firstProofReason ? { first_reason_class: firstProofReason } : {}),
        witness_count: witnessCount,
        user_count: users.length, accepted: false, remote_terminal_proven: false,
        ...acceptanceStructure(users.length === 1 ? users[0] : undefined),
        assistant_complete_observed: snapshot.turns.some(turn => turn.role === "assistant" && turn.phase === "complete"),
      });
      throw new WebSubmissionUnproven(firstProofReason ?? (users.length === 1
        ? acceptanceProofReason(users[0]!.userPayloadReason) : "new_author_unavailable"));
    } finally {
      networkWindow?.close();
    }
  }

  async steerPrompt(
    surface: BrowserSurfaceLease,
    turn: ChatGptPromptHandle,
    request: ChatGptSteerRequest,
    signal?: AbortSignal,
  ): Promise<ChatGptSteerResult> {
    if (!request.instruction.trim()) {
      return { status: "not_submitted", error: "ChatGPT steering instruction must be non-empty" };
    }
    if (!request.operationId.trim()) {
      return { status: "not_submitted", error: "ChatGPT steering operationId must be non-empty" };
    }
    if (surface.taskId !== request.sessionId || surface.epochId !== request.sessionId
      || turn.sessionId !== request.sessionId || turn.turnId !== request.turnId) {
      return { status: "not_submitted", error: "ChatGPT steering request does not match the active session or turn" };
    }
    let tracked: TrackedTurn;
    try {
      tracked = this.#tracked(surface, turn);
    } catch (error) {
      return { status: "not_submitted", error: error instanceof Error ? error.message : String(error) };
    }
    const text = request.instruction;
    const expectedFingerprint = fingerprint(text);
    const existingOp = tracked.steeringOperations.get(request.operationId);
    if (existingOp) {
      if (existingOp.fingerprint !== expectedFingerprint) {
        return { status: "not_submitted", error: "ChatGPT steering operationId is already bound to a different instruction" };
      }
      return existingOp.result;
    }
    if (tracked.steeringInFlight) {
      return { status: "not_submitted", error: "ChatGPT turn already has a steering operation in progress" };
    }
    if ((tracked.pendingSteerings?.length ?? 0) > 0 || (tracked.uncertainSteerings?.length ?? 0) > 0) {
      return { status: "not_submitted", error: "ChatGPT turn already has a pending or uncertain steering instruction" };
    }
    if (tracked.navigationSuspended || tracked.pendingConversationRoute) {
      return { status: "not_submitted", error: "ChatGPT conversation route is not currently owned for steering" };
    }

    const presentationFingerprint = fingerprint(comparableAuthorText(text));
    const spacedFingerprint = fingerprint(spacedAuthorText(text));
    const proof: PendingSteeringProof = {
      operationId: request.operationId,
      questionFingerprint: expectedFingerprint,
      presentationFingerprint,
      spacedFingerprint,
      characters: text.length,
    };
    const driver = driverFor(surface);
    const inputOwner = surface.capability(BROWSER_INPUT_OWNERSHIP);
    const documentLifetime = surface.capability(BROWSER_DOCUMENT_LIFETIME);
    const docBaseline = documentLifetime?.current();
    const inputBaseline = inputOwner?.current();
    const steerInputUnchanged = inputBaseline?.available && inputBaseline.signal && !inputBaseline.signal.aborted
      && Number.isSafeInteger(inputBaseline.revision)
      ? () => {
        const now = inputOwner!.current();
        return now.available && now.revision === inputBaseline.revision && !inputBaseline.signal.aborted;
      } : undefined;
    const steerDocumentUnchanged = docBaseline
      ? () => {
        const now = documentLifetime!.current();
        return !docBaseline.signal.aborted && now.generation === docBaseline.generation
          && (tracked.acceptedDocumentGeneration === undefined || tracked.acceptedDocumentGeneration < 0
            || now.generation === tracked.acceptedDocumentGeneration);
      } : undefined;
    const stillTrackedActive = () => this.#turns.get(surface) === tracked
      && !tracked.operationAbort.signal.aborted && !tracked.manualStopSignal?.aborted
      && !tracked.navigationSuspended && !tracked.pendingConversationRoute;
    const routeOwned = (url: string): boolean => {
      try {
        const current = new URL(url);
        const expected = new URL(tracked.conversationRoute);
        const currentPath = current.origin + current.pathname;
        if (currentPath === tracked.conversationRoute) return true;
        return current.origin === expected.origin
          && (expected.pathname === "/" || isChatGptProvisionalConversationUrl(expected.href))
          && /^\/c\/[^/]+$/.test(current.pathname) && !isChatGptProvisionalConversationUrl(current.href);
      } catch { return false; }
    };
    const turnStillRunning = (snapshot: ChatGptSurfaceSnapshot): boolean => {
      const latest = snapshot.turns.filter(item => item.role === "user").at(-1);
      if (!latest || latest.key !== tracked.userTurnKey) return false;
      const assistants = assistantFor(snapshot, latest.key);
      return assistants.length <= 1 && !assistants.some(item => item.phase === "complete" || item.phase === "failed");
    };

    const abortSignals: AbortSignal[] = [tracked.operationAbort.signal];
    if (signal) abortSignals.push(signal);
    if (tracked.manualStopSignal) abortSignals.push(tracked.manualStopSignal);
    if (inputBaseline?.available && inputBaseline.signal) abortSignals.push(inputBaseline.signal);
    const steerSignal = AbortSignal.any(abortSignals);

    tracked.steeringInFlight = "preparing";
    let draftRecord: ComposerDraftRecord | undefined;
    let preparationRoute: string | undefined;
    let composerKey: string | undefined;
    let cleanupAttempted = false;
    let cleanupComplete = false;
    let sendActivationAttempted = false;
    let withdrawSendIntent: void | (() => Promise<void>) = undefined;
    let networkWindow: BrowserNetworkPostWindow | undefined;
    let sendActivationMs = Number.NaN;
    let controlSemantic: "send" | "queue" | undefined;

    const cleanupOwnedSteerDraft = async (): Promise<void> => {
      if (cleanupAttempted || !draftRecord || !preparationRoute || !composerKey) return;
      cleanupAttempted = true;
      if (steerInputUnchanged && !steerInputUnchanged()) {
        emitDiagnosticEvent("chatgpt_tela_work", "composer_cleanup_unproven", { phase: "steer", reason_class: "input_changed" });
        return;
      }
      if (steerDocumentUnchanged && !steerDocumentUnchanged()) {
        emitDiagnosticEvent("chatgpt_tela_work", "composer_cleanup_unproven", { phase: "steer", reason_class: "document_changed" });
        return;
      }
      const current = await driver.observe();
      const composers = readyComposers(current);
      if (composerDraftRoute(current.url) !== preparationRoute || composers.length !== 1 || composers[0]!.key !== composerKey) {
        emitDiagnosticEvent("chatgpt_tela_work", "composer_cleanup_unproven", { phase: "steer", reason_class: "route_or_composer_changed" });
        return;
      }
      const observed = composers[0]!;
      if (observed.textLength === 0) {
        cleanupComplete = true;
        return;
      }
      if (driver.clearOwnedComposerDraft) {
        if (await driver.clearOwnedComposerDraft(current, draftRecord)) {
          cleanupComplete = true;
          return;
        }
        emitDiagnosticEvent("chatgpt_tela_work", "composer_cleanup_unproven", { phase: "steer", reason_class: "draft_mismatch" });
        return;
      }
      if (!composerDraftFingerprintMatches(draftRecord, observed.textLength, observed.textFingerprint)
        || observed.connectorFingerprints.length > 0 || composerAttachmentNames(observed).length > 0) {
        emitDiagnosticEvent("chatgpt_tela_work", "composer_cleanup_unproven", { phase: "steer", reason_class: "draft_mismatch" });
        return;
      }
      await restoreEmptyComposer(driver, composerKey, preparationRoute);
      cleanupComplete = true;
    };

    const recordResult = (result: ChatGptSteerResult): ChatGptSteerResult => {
      tracked.steeringOperations.set(request.operationId, { fingerprint: expectedFingerprint, result });
      return result;
    };

    try {
      if (steerSignal.aborted || !stillTrackedActive()) {
        return recordResult({ status: "not_submitted", error: "Active ChatGPT turn is no longer running" });
      }
      if (steerDocumentUnchanged && !steerDocumentUnchanged()) {
        return recordResult({ status: "not_submitted", error: "ChatGPT document ownership changed before steering" });
      }
      const baseline = await waitOwned(steerSignal, () => driver.observe(steerSignal));
      if (!stillTrackedActive() || !routeOwned(baseline.url)) {
        return recordResult({ status: "not_submitted", error: "ChatGPT conversation route or active turn ownership changed before steering" });
      }
      if (!turnStillRunning(baseline)) {
        return recordResult({ status: "not_submitted", error: "Active ChatGPT turn already settled before steering" });
      }
      const composers = readyComposers(baseline);
      if (composers.length !== 1) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_steering_composer_unavailable", {
          ...tracked.diagnosticLineage,
          ready_composer_count: composers.length,
          composer_count: baseline.composers.length,
        });
        return recordResult({ status: "not_submitted", error: `ChatGPT steering requires one ready composer; observed ${composers.length}` });
      }
      const composer = composers[0]!;
      if (composer.textLength !== 0) {
        return recordResult({ status: "not_submitted", error: "ChatGPT composer contains an existing draft; steering refused without overwriting it" });
      }
      if (composerAttachmentNames(composer).length !== 0) {
        return recordResult({ status: "not_submitted", error: "ChatGPT composer contains an existing attachment" });
      }
      if (composer.connectorFingerprints.length !== 0) {
        return recordResult({ status: "not_submitted", error: "ChatGPT composer retains an unexpected connector" });
      }

      // Do not require a Send/Queue control before typing: while ChatGPT is
      // generating, only Stop may be visible until text enters the composer.
      composerKey = composer.key;
      preparationRoute = composerDraftRoute(baseline.url);
      const baselineUserKeys = new Set(baseline.turns.filter(item => item.role === "user").map(item => item.key));
      const baselineAnchors = new Set(baseline.turns.flatMap(item => item.role === "user" && item.lineageAnchor ? [item.lineageAnchor] : []));
      const baselineQueuedKeys = new Set((baseline.queuedMessages ?? []).map(item => item.key));

      draftRecord = this.#composerDrafts.begin(preparationRoute, "prompt", text);
      await waitOwned(steerSignal, () => driver.replaceComposerText(composer.key, text, steerSignal));

      const settle = timeoutSignal(steerSignal, this.#steeringSettleTimeoutMs);
      let filled = await waitOwned(settle.combined, () => driver.observe(settle.combined));
      let sendAfterFill: ChatGptSendObservation | undefined;
      for (;;) {
        if (!stillTrackedActive() || !routeOwned(filled.url) || (steerDocumentUnchanged && !steerDocumentUnchanged())) {
          await cleanupOwnedSteerDraft().catch(() => {});
          return recordResult({ status: "not_submitted", error: "Active ChatGPT turn or route changed while preparing steering instruction" });
        }
        if (!turnStillRunning(filled)) {
          await cleanupOwnedSteerDraft().catch(() => {});
          return recordResult({ status: "not_submitted", error: "Active ChatGPT turn settled while preparing steering instruction" });
        }
        const filledComposers = readyComposers(filled);
        if (filledComposers.length > 1) {
          await cleanupOwnedSteerDraft().catch(() => {});
          return recordResult({ status: "not_submitted", error: "Multiple ChatGPT composers appeared while preparing steering instruction" });
        }
        const filledComposer = filledComposers.length === 1 ? filledComposers[0]! : undefined;
        const exactReadback = filledComposer?.key === composer.key
          && filledComposer.textLength === text.length
          && filledComposer.textFingerprint === expectedFingerprint
          && composerAttachmentNames(filledComposer).length === 0
          && filledComposer.connectorFingerprints.length === 0;
        if (filledComposer?.key === composer.key && filledComposer.textLength > 0 && !exactReadback) {
          await cleanupOwnedSteerDraft().catch(() => {});
          return recordResult({ status: "not_submitted", error: "ChatGPT composer readback did not match the steering instruction" });
        }
        const controls = exactReadback ? visibleSteeringControls(filled, composer.key) : [];
        if (controls.length > 1) {
          emitDiagnosticEvent("chatgpt_tela_work", "web_steering_control_unavailable", {
            ...tracked.diagnosticLineage,
            reason_class: "multiple_controls",
            ...steeringControlDiagnostics(filled, composer.key),
          });
          await cleanupOwnedSteerDraft().catch(() => {});
          return recordResult({ status: "not_submitted", error: "Multiple native ChatGPT send/queue controls observed after typing" });
        }
        if (exactReadback && controls.length === 1 && controls[0]!.enabled) {
          sendAfterFill = controls[0]!;
          break;
        }
        try {
          filled = await waitForComposerChange(driver, filled.revision, settle.combined);
        } catch (error) {
          if (settle.timeout.aborted && !steerSignal.aborted) {
            emitDiagnosticEvent("chatgpt_tela_work", "web_steering_control_unavailable", {
              ...tracked.diagnosticLineage,
              reason_class: exactReadback ? "send_or_queue_unavailable" : "composer_readback_unproven",
              ...steeringControlDiagnostics(filled, composer.key),
            });
            await cleanupOwnedSteerDraft().catch(() => {});
            return recordResult({
              status: "not_submitted",
              error: exactReadback
                ? "Native ChatGPT send/queue control did not become available after typing"
                : "ChatGPT composer readback did not settle before steering deadline",
            });
          }
          throw error;
        }
      }

      if (steerSignal.aborted || !stillTrackedActive() || !routeOwned(filled.url)
        || (steerInputUnchanged && !steerInputUnchanged()) || (steerDocumentUnchanged && !steerDocumentUnchanged())
        || !turnStillRunning(filled)) {
        await cleanupOwnedSteerDraft().catch(() => {});
        return recordResult({ status: "not_submitted", error: "ChatGPT steering ownership changed before activation" });
      }
      if (request.beforeSend) {
        withdrawSendIntent = await request.beforeSend();
        if (steerSignal.aborted || !stillTrackedActive()
          || (steerInputUnchanged && !steerInputUnchanged()) || (steerDocumentUnchanged && !steerDocumentUnchanged())) {
          await withdrawSendIntent?.().catch(() => {});
          withdrawSendIntent = undefined;
          await cleanupOwnedSteerDraft().catch(() => {});
          return recordResult({ status: "not_submitted", error: "ChatGPT steering ownership changed before activation" });
        }
      }
      // Re-verify live route, active turn, exact composer draft, and exact native control
      // immediately before clicking Send/Queue after async beforeSend checks complete.
      const preClick = await waitOwned(steerSignal, () => driver.observe(steerSignal));
      const preClickComposers = readyComposers(preClick);
      const preClickComposer = preClickComposers.length === 1 ? preClickComposers[0]! : undefined;
      const preClickReadback = preClickComposer?.key === composer.key
        && preClickComposer.textLength === text.length
        && preClickComposer.textFingerprint === expectedFingerprint
        && composerAttachmentNames(preClickComposer).length === 0
        && preClickComposer.connectorFingerprints.length === 0;
      const preClickControls = preClickReadback ? visibleSteeringControls(preClick, composer.key) : [];
      const preClickControlValid = preClickControls.length === 1
        && preClickControls[0]!.key === sendAfterFill.key
        && preClickControls[0]!.semantic === sendAfterFill.semantic
        && preClickControls[0]!.enabled;
      if (steerSignal.aborted || !stillTrackedActive() || !routeOwned(preClick.url)
        || (steerInputUnchanged && !steerInputUnchanged()) || (steerDocumentUnchanged && !steerDocumentUnchanged())
        || !turnStillRunning(preClick) || !preClickReadback || !preClickControlValid) {
        await withdrawSendIntent?.().catch(() => {});
        withdrawSendIntent = undefined;
        await cleanupOwnedSteerDraft().catch(() => {});
        return recordResult({ status: "not_submitted", error: "ChatGPT turn, composer, or send control changed before activation" });
      }
      filled = preClick;

      // Enter the activation critical section: hold turn completion until
      // native acceptance, queue registration, or uncertainty is determined.
      let resolveSettled!: () => void;
      const settledPromise = new Promise<void>(resolve => { resolveSettled = resolve; });
      tracked.steeringInFlight = "activating";
      tracked.steeringSettled = { promise: settledPromise, resolve: resolveSettled };
      controlSemantic = sendAfterFill.semantic;
      networkWindow = surface.capability(BROWSER_NETWORK_POSTS)?.begin();
      sendActivationMs = Date.now();
      sendActivationAttempted = true;
      emitDiagnosticEvent("chatgpt_tela_work", "web_send_activation_started", {
        ...tracked.diagnosticLineage,
        phase: "steer",
        control_semantic: sendAfterFill.semantic,
        composer_wire_bytes: Buffer.byteLength(text, "utf8"),
      });
      await driver.activateSend(sendAfterFill.key, steerSignal, false);
      emitDiagnosticEvent("chatgpt_tela_work", "web_send_activation_settled", {
        ...tracked.diagnosticLineage,
        phase: "steer",
        control_semantic: sendAfterFill.semantic,
        remote_terminal_proven: false,
      });

      const acceptance = timeoutSignal(steerSignal, this.#steeringAcceptanceTimeoutMs);
      let snapshot = filled;
      let composerConsumedObserved = false;
      let lastNetworkRevision = 0;
      const nextSnapshot = async (revision: string): Promise<ChatGptSurfaceSnapshot> => {
        acceptance.combined.throwIfAborted();
        if (!networkWindow) return driver.waitForChange(revision, acceptance.combined);
        const currentNet = networkWindow.snapshot();
        if (currentNet.revision !== lastNetworkRevision) {
          lastNetworkRevision = currentNet.revision;
          return driver.observe(acceptance.combined);
        }
        const waiter = new AbortController();
        const waitSignal = AbortSignal.any([acceptance.combined, waiter.signal]);
        try {
          const change = await Promise.race([
            driver.waitForChange(revision, waitSignal).then(value => ({ value })),
            networkWindow.waitForChange(lastNetworkRevision, waitSignal).then(() => ({ network: true as const })),
          ]);
          const next = "value" in change ? change.value : await driver.observe(acceptance.combined);
          lastNetworkRevision = networkWindow.snapshot().revision;
          return next;
        } finally { waiter.abort(); }
      };

      try {
        snapshot = await nextSnapshot(filled.revision);
        for (;;) {
          const sameRoute = routeOwned(snapshot.url);
          const ownedComposers = snapshot.composers.filter(item => item.key === composer.key);
          composerConsumedObserved ||= ownedComposers.length === 1 && ownedComposers[0]!.textLength === 0;
          const newUsers = snapshot.turns.filter(item => item.role === "user"
            && !baselineUserKeys.has(item.key)
            && (!item.lineageAnchor || !baselineAnchors.has(item.lineageAnchor)));
          if (newUsers.length === 1 && sameRoute) {
            const candidate = newUsers[0]!;
            const authorMatch = matchChatGptAuthor(candidate, proof);
            const pairedAssistants = assistantFor(snapshot, candidate.key);
            const causalReceipt = steerInputUnchanged?.() === true
              && !!candidate.lineageAnchor && !baselineAnchors.has(candidate.lineageAnchor)
              && composerConsumedObserved && pairedAssistants.length === 1
              && pairedAssistants[0]!.lineageAnchor === candidate.lineageAnchor;
            if (authorMatch !== undefined && composerConsumedObserved) {
              promoteSteeringUserTurn(tracked, candidate, proof, causalReceipt);
              tracked.acceptedAuthor = candidate;
              delete tracked.publicProgress;
              delete tracked.waitState;
              delete tracked.approvalProgress;
              delete tracked.deliveryWaitDeadline;
              tracked.revision = snapshot.revision;
              tracked.observeAgain = true;
              if (draftRecord) draftRecord = this.#bindAcceptedDraft(draftRecord, composerDraftRoute(snapshot.url));
              emitDiagnosticEvent("chatgpt_tela_work", "web_steering_accepted", {
                ...tracked.diagnosticLineage,
                control_semantic: sendAfterFill.semantic,
                proof_kind: authorMatch,
              });
              return recordResult({ status: "accepted" });
            }
          }

          const newQueued = (snapshot.queuedMessages ?? []).filter(item => !baselineQueuedKeys.has(item.key));
          const matchedQueued = newQueued.filter(item => item.textFingerprint === expectedFingerprint
            || item.presentationFingerprint === presentationFingerprint
            || item.spacedFingerprint === spacedFingerprint);
          if (composerConsumedObserved && sameRoute && newQueued.length === 1 && matchedQueued.length === 1) {
            (tracked.pendingSteerings ??= []).push(proof);
            tracked.observeAgain = true;
            if (draftRecord) draftRecord = this.#bindAcceptedDraft(draftRecord, composerDraftRoute(snapshot.url));
            emitDiagnosticEvent("chatgpt_tela_work", "web_steering_queued", {
              ...tracked.diagnosticLineage,
              control_semantic: sendAfterFill.semantic,
              proof_kind: "fingerprint",
              queued_count: newQueued.length,
            });
            return recordResult({ status: "queued" });
          }

          const posts = networkWindow?.snapshot();
          const inline = posts && acceptedPost(posts, sendActivationMs, "steeringPost");
          if (posts && composerConsumedObserved && sameRoute && (inline || chatGptNetworkSendAccepted(posts, sendActivationMs))) {
            // Native steer_turn continues the original answer. Only a new
            // conversation stream requires a later matching user turn.
            if (!inline) (tracked.pendingSteerings ??= []).push(proof);
            tracked.observeAgain = true;
            if (draftRecord) draftRecord = this.#bindAcceptedDraft(draftRecord, composerDraftRoute(snapshot.url));
            emitDiagnosticEvent("chatgpt_tela_work", "web_steering_accepted", {
              ...tracked.diagnosticLineage,
              control_semantic: sendAfterFill.semantic,
              proof_kind: inline ? "inline" : "network",
            });
            return recordResult({ status: "accepted" });
          }

          snapshot = await nextSnapshot(snapshot.revision);
        }
      } catch (error) {
        if (acceptance.timeout.aborted && !steerSignal.aborted) {
          const newUsers = snapshot.turns.filter(item => item.role === "user" && !baselineUserKeys.has(item.key));
          const newQueued = (snapshot.queuedMessages ?? []).filter(item => !baselineQueuedKeys.has(item.key));
          emitDiagnosticEvent("chatgpt_tela_work", "web_steering_outcome_unknown", {
            ...tracked.diagnosticLineage,
            control_semantic: sendAfterFill.semantic,
            composer_consumed: composerConsumedObserved,
            new_user_count: newUsers.length,
            new_queued_count: newQueued.length,
            ...steeringControlDiagnostics(snapshot, composer.key),
          });
          (tracked.uncertainSteerings ??= []).push({ ...proof, uncertain: true });
          return recordResult({ status: "unknown", error: "ChatGPT steering submission outcome could not be confirmed" });
        }
        throw error;
      }
    } catch (error) {
      if (!sendActivationAttempted) {
        await withdrawSendIntent?.().catch(() => {});
        await cleanupOwnedSteerDraft().catch(() => {});
        return recordResult({ status: "not_submitted", error: error instanceof Error ? error.message : String(error) });
      }
      emitDiagnosticEvent("chatgpt_tela_work", "web_steering_outcome_unknown", {
        ...tracked.diagnosticLineage,
        ...(controlSemantic ? { control_semantic: controlSemantic } : {}),
        reason_class: steerSignal.aborted ? "aborted_after_activation" : "error_after_activation",
      });
      (tracked.uncertainSteerings ??= []).push({ ...proof, uncertain: true });
      return recordResult({ status: "unknown", error: error instanceof Error ? error.message : String(error) });
    } finally {
      networkWindow?.close();
      if (draftRecord) this.#composerDrafts.finish(draftRecord, cleanupComplete);
      delete tracked.steeringInFlight;
      const settled = tracked.steeringSettled;
      delete tracked.steeringSettled;
      settled?.resolve();
    }
  }

  inspectApprovalWait(surface: BrowserSurfaceLease): WebApprovalWaitProjection | undefined {
    const tracked = this.#turns.get(surface);
    if (!tracked || tracked.surfaceLeaseId !== surface.leaseId) return;
    const elapsedMs = tracked.approvalObservation.pendingElapsedMs(Date.now());
    const phase = tracked.approvalObservation.phase;
    if (elapsedMs === undefined || phase === undefined) return;
    return Object.freeze({ phase, elapsedMs,
      unverifiedDispatchCount: tracked.approvalObservation.unverifiedDispatchCount,
      ...(tracked.automaticApprovalPreparing || (approvalAutomationPending(this.#approvalAutomationMode, tracked)
        && elapsedMs < APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS)
        ? { automationPending: true } : {}),
      operationState: tracked.operationAbort.signal.aborted || tracked.retirement ? "stopping" : "waiting" });
  }

  #retireTurn(surface: BrowserSurfaceLease, tracked: TrackedTurn): void {
    if (this.#turns.get(surface) === tracked) this.#turns.delete(surface);
  }

  #observeApproval(surface: BrowserSurfaceLease, tracked: TrackedTurn, snapshot: ChatGptSurfaceSnapshot,
    assistant: ChatGptTurnObservation | undefined): void {
    logApprovalTransition(tracked.approvalObservation.recordInputReceipt(snapshot.approvalInputReceipt, Date.now()));
    const transition = tracked.approvalObservation.observe(pendingApproval(snapshot, tracked), approvalAssistantVersion(assistant),
      assistant !== undefined && assistant.phase !== "failed", Date.now());
    logApprovalTransition(transition);
  }

  #bindAcceptedDraft(record: ComposerDraftRecord, route: string): ComposerDraftRecord {
    try { return this.#composerDrafts.bindAcceptedRoute(record, route); }
    catch {
      emitDiagnosticEvent("chatgpt_tela_readiness", "accepted_draft_route_persist_failed");
      return record;
    }
  }

  #bindTrackedDraft(tracked: TrackedTurn): void {
    if (tracked.draftRecord && !tracked.navigationSuspended && !tracked.pendingConversationRoute
      && canonicalChatGptConversationId(tracked.conversationRoute)) {
      tracked.draftRecord = this.#bindAcceptedDraft(tracked.draftRecord, tracked.conversationRoute);
    }
  }

  async #publishRecoveryProof(tracked: TrackedTurn): Promise<void> {
    this.#bindTrackedDraft(tracked);
    if (!tracked.onRecoveryProof || tracked.recoveryProofPublished) return;
    const conversationId = canonicalChatGptConversationId(tracked.conversationRoute);
    if (!conversationId || tracked.navigationSuspended || tracked.pendingConversationRoute) return;
    await tracked.onRecoveryProof({ conversationId, questionFingerprint: tracked.acceptedUserFingerprint,
      ...(tracked.acceptedPresentationFingerprint ? { presentationFingerprint: tracked.acceptedPresentationFingerprint } : {}),
      ...(tracked.acceptedSpacedFingerprint ? { spacedFingerprint: tracked.acceptedSpacedFingerprint } : {}),
      ...(tracked.acceptedConnectorBodyFingerprint ? { connectorBodyFingerprint: tracked.acceptedConnectorBodyFingerprint } : {}),
      persistedChat: true });
    tracked.recoveryProofPublished = true;
  }

  async readRecoveryAnswer(surface: BrowserSurfaceLease, proof: WebRecoveryProof,
    accountFingerprint: string, signal: AbortSignal, reopen: boolean): Promise<string | undefined> {
    const url = "https://chatgpt.com/c/" + proof.conversationId;
    if (canonicalChatGptConversationId(url) !== proof.conversationId
      || !/^[a-zA-Z0-9_-]{43}$/.test(proof.questionFingerprint)
      || proof.presentationFingerprint !== undefined && !/^[a-zA-Z0-9_-]{43}$/.test(proof.presentationFingerprint)
      || proof.spacedFingerprint !== undefined && !/^[a-zA-Z0-9_-]{43}$/.test(proof.spacedFingerprint)
      || proof.connectorBodyFingerprint !== undefined && !/^[a-zA-Z0-9_-]{43}$/.test(proof.connectorBodyFingerprint)) return;
    const accountMatches = async () =>
      (await observeChatGptAccountIdentity(surface, signal)).accountFingerprint === accountFingerprint;
    if (!await accountMatches()) return;
    if (reopen) {
      if (!proof.persistedChat) return;
      signal.throwIfAborted();
      await surface.navigate(url);
    }
    const document = surface.capability(BROWSER_DOCUMENT_LIFETIME)?.current();
    const observationSignal = document ? AbortSignal.any([signal, document.signal]) : signal;
    observationSignal.throwIfAborted();
    const snapshot = await driverFor(surface).observe(observationSignal);
    const answer = exactRecoveryAnswer(snapshot, proof);
    if (!answer || !await accountMatches()) return;
    observationSignal.throwIfAborted();
    // The account probe is an asynchronous read. Re-prove the same exchange
    // after it, rather than returning a snapshot from before a navigation.
    const current = await driverFor(surface).observe(observationSignal);
    observationSignal.throwIfAborted();
    return exactRecoveryAnswer(current, proof) === answer ? answer : undefined;
  }

  async waitForTurnEvent(
    surface: BrowserSurfaceLease,
    turn: ChatGptPromptHandle,
    signal?: AbortSignal,
  ): Promise<SemanticObservation<WebTurnEvent>> {
    signal?.throwIfAborted();
    const tracked = this.#tracked(surface, turn);
    signal = AbortSignal.any([...(signal ? [signal] : []), tracked.operationAbort.signal,
      ...(tracked.manualStopSignal ? [tracked.manualStopSignal] : [])]);
    const driver = driverFor(surface);

    for (;;) {
      const approvalElapsedMs = approvalAutomationPending(this.#approvalAutomationMode, tracked)
        ? tracked.approvalObservation.pendingElapsedMs(Date.now()) : undefined;
      const approvalTimeoutKey = tracked.approvalObservation.cardFingerprint ?? "";
      const approvalWakeMs = approvalElapsedMs !== undefined
        && tracked.approvalDispatchTimedOutKey !== approvalTimeoutKey
        ? Math.max(0, APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS - approvalElapsedMs) : undefined;
      const snapshot = await waitOwned(signal, async () => {
        if (tracked.observeAgain || approvalWakeMs === 0) return driver.observe(signal);
        if (approvalWakeMs === undefined) return waitForDeliveryChange(driver, tracked, tracked.revision, signal);
        return await waitForUiRecheck(
          owner => waitForDeliveryChange(driver, tracked, tracked.revision, owner),
          signal,
          approvalWakeMs,
        ) ?? await driver.observe(signal);
      });
      signal?.throwIfAborted();
      this.#tracked(surface, turn);
      tracked.observeAgain = false;
      tracked.revision = snapshot.revision;
      tracked.waitSnapshotCount = Math.min((tracked.waitSnapshotCount ?? 0) + 1, Number.MAX_SAFE_INTEGER);
      tracked.lastWaitSnapshotAt = Date.now();
      if (tracked.steeringInFlight === "activating" && tracked.steeringSettled) {
        await waitOwned(signal, () => tracked.steeringSettled!.promise);
        tracked.observeAgain = true;
        continue;
      }
      const previousUserTurnKey = tracked.userTurnKey;
      const lineage = deliveryLineage(snapshot, tracked);
      if (tracked.userTurnKey !== previousUserTurnKey) {
        delete tracked.publicProgress;
        delete tracked.waitState;
        delete tracked.approvalProgress;
        delete tracked.approvalDispatchTimedOutKey;
        delete tracked.deliveryWaitDeadline;
      }
      if (!lineage.identityPending && !lineage.ambiguous
        && (!tracked.networkAccepted || lineage.assistants.length === 1)) await this.#publishRecoveryProof(tracked);
      signal.throwIfAborted();
      if (lineage.identityPending) {
        await recordDeferredCompletion(surface, tracked, snapshot, "identity_pending");
        continue;
      }
      const assistants = lineage.assistants;
      if (lineage.ambiguous || assistants.length > 1) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_lineage_branch_anomaly", {
          ...tracked.diagnosticLineage, ...turnObservationFields(snapshot, tracked),
          reason_class: lineage.ambiguous ? "lineage_ambiguous" : "multiple_assistant_descendants",
          matched_complete_count: assistants.filter(item => item.phase === "complete").length,
          matched_failed_count: assistants.filter(item => item.phase === "failed").length,
        });
        await recordDeferredCompletion(surface, tracked, snapshot, "multiple_assistants");
      }
      if (lineage.ambiguous) {
        return {
          state: "ambiguous",
          candidates: Object.freeze(assistants.map(() => ({
            kind: "continuing" as const,
            providerTurnId: tracked.handle.providerTurnId,
          }))),
          reason: "assistant_lineages_multiple",
          evidence: evidence("multiple new assistant lineages appeared after one accepted ChatGPT turn"),
        };
      }
      if (assistants.length > 1) {
        return {
          state: "ambiguous",
          candidates: Object.freeze(assistants.map(() => ({
            kind: "continuing" as const,
            providerTurnId: tracked.handle.providerTurnId,
          }))),
          reason: "assistant_descendants_multiple",
          evidence: evidence("multiple assistant descendants for one accepted user turn"),
        };
      }
      const assistant = assistants[0];
      if (assistant?.phase === "failed") {
        signal?.throwIfAborted();
        const failureCode = assistant.failureCode ?? (snapshot.contextLimit?.observed ? "context_limit" : undefined);
        const detail = assistant.failureDetail ?? snapshot.contextLimit?.detail ?? "ChatGPT turn failed";
        observeProviderFailure(detail, snapshot, tracked, "direct");
        this.#retireTurn(surface, tracked);
        return {
          state: "proven",
          value: { kind: "failed", providerTurnId: tracked.handle.providerTurnId, detail,
            ...(failureCode ? { failureCode } : {}) },
          evidence: evidence("one assistant descendant reached failed state"),
        };
      }
      const observedApproval = pendingApproval(snapshot, tracked);
      if (snapshot.contextLimit?.observed && !tracked.preSubmitContextLimitObserved
        && assistant?.phase !== "streaming" && assistant?.phase !== "complete" && !observedApproval?.cardCount) {
        signal?.throwIfAborted();
        const detail = snapshot.contextLimit.detail ?? "ChatGPT conversation reached its maximum length";
        observeProviderFailure(detail, snapshot, tracked, "direct");
        this.#retireTurn(surface, tracked);
        return {
          state: "proven",
          value: { kind: "failed", providerTurnId: tracked.handle.providerTurnId, detail, failureCode: "context_limit" },
          evidence: evidence("provider context limit observed after turn submission"),
        };
      }
      if (tracked.preSubmitStandaloneErrorDetail !== undefined
        && (!snapshot.standaloneError?.observed
          || assistant?.phase === "streaming"
          || snapshot.standaloneError.detail !== tracked.preSubmitStandaloneErrorDetail)) {
        delete tracked.preSubmitStandaloneErrorDetail;
      }
      const latestUserTurn = [...snapshot.turns].reverse().find(item => item.role === "user");
      if (snapshot.standaloneError?.observed
        && tracked.preSubmitStandaloneErrorDetail === undefined
        && latestUserTurn?.key === tracked.userTurnKey
        && assistant?.phase !== "streaming" && assistant?.phase !== "complete" && !observedApproval?.cardCount) {
        signal?.throwIfAborted();
        const detail = snapshot.standaloneError.detail || "ChatGPT turn failed";
        observeProviderFailure(detail, snapshot, tracked, "direct");
        this.#retireTurn(surface, tracked);
        return {
          state: "proven",
          value: { kind: "failed", providerTurnId: tracked.handle.providerTurnId, detail },
          evidence: evidence("provider standalone error banner observed for latest turn"),
        };
      }
      const waitState = JSON.stringify([assistant?.phase ?? "absent", observedApproval ?? null]);
      const approvalChoice = observedApproval
        ? decideChatGptApproval(this.#approvalAutomationMode, observedApproval) : undefined;
      const canPrepareApproval = !!observedApproval?.cardCount && !!observedApproval.cardFingerprint
        && !tracked.approvalObservation.wasDispatched(observedApproval.cardFingerprint)
        && tracked.approvalFailureCaptured.get(observedApproval.cardFingerprint)?.revisionFingerprint !== observedApproval.revisionFingerprint
        && !!driver.processApprovalCard && approvalChoice !== undefined && approvalChoice.action !== "none";
      tracked.automaticApprovalPreparing = canPrepareApproval;
      this.#observeApproval(surface, tracked, snapshot, assistant);
      if (observedApproval?.cardCount && !tracked.approvalPendingCaptured) {
        tracked.approvalPendingCaptured = true;
        await waitOwned(signal, () => captureBrowserDiagnosticCheckpoint(surface, "approval_pending"));
        signal?.throwIfAborted();
      }
      if (tracked.waitState !== waitState) {
        tracked.waitState = waitState;
        emitDiagnosticEvent("chatgpt_tela_work", "web_turn_observed", {
          ...turnObservationFields(snapshot, tracked),
          assistant_phase: assistant?.phase ?? "absent",
          approval_card_count: snapshot.approval?.cardCount ?? 0,
          approval_preexisting_card_count: (snapshot.approvalCards ?? (snapshot.approval ? [snapshot.approval] : []))
            .filter(card => card.cardFingerprint
              ? tracked.preSubmitApprovalCardFingerprints?.has(card.cardFingerprint)
              : tracked.preSubmitApprovalRevisions?.has(card.revisionFingerprint)).length,
          approval_selected_card_index: observedApproval && snapshot.approvalCards
            ? snapshot.approvalCards.indexOf(observedApproval) : -1,
          approval_mode: this.#approvalAutomationMode,
          ...(snapshot.approval ? { deny_count: snapshot.approval.denyCount, allow_count: snapshot.approval.allowCount,
            allow_once_count: snapshot.approval.allowOnceCount, always_allow_count: snapshot.approval.alwaysAllowCount,
            unknown_count: snapshot.approval.unknownCount } : {}),
        });
        if (observedApproval?.cardCount && this.#approvalAutomationMode !== "off"
          && approvalChoice?.action === "none") {
          emitDiagnosticEvent("chatgpt_tela_work", "approval_card_anomaly", {
            reason_class: approvalChoice.reason, approval_card_count: observedApproval.cardCount,
          });
          await waitOwned(signal, () => captureBrowserDiagnosticEvidence(surface, "approval_anomaly"));
        }
      }
      let preparationFailure: string | undefined;
      if (canPrepareApproval && observedApproval?.cardFingerprint) {
        signal?.throwIfAborted();
        let action: Awaited<ReturnType<NonNullable<ChatGptSurfaceDriver["processApprovalCard"]>>>;
        try {
          action = await waitOwned(signal, () => driver.processApprovalCard!(this.#approvalAutomationMode, signal,
            this.#approvalAutomationDelayMs, { cardFingerprint: observedApproval.cardFingerprint!,
              revisionFingerprint: observedApproval.revisionFingerprint,
              ...(snapshot.approvalCards ? { index: snapshot.approvalCards.indexOf(observedApproval) } : {}) }));
        } finally { tracked.automaticApprovalPreparing = false; }
        signal?.throwIfAborted();
        this.#tracked(surface, turn);
        if (action.status === "dispatched" || action.reason === "already_activated") {
          const card = action.status === "dispatched" ? action.cardFingerprint : observedApproval.cardFingerprint;
          logApprovalTransition(tracked.approvalObservation.dispatched(card, Date.now(),
            action.status === "dispatched" ? action.revisionFingerprint : undefined));
        } else {
          const failure = approvalPreparationFailure(action.reason);
          preparationFailure = failure.summary;
          const previous = tracked.approvalFailureCaptured.get(observedApproval.cardFingerprint);
          if (previous?.revisionFingerprint !== observedApproval.revisionFingerprint || previous.reason !== action.reason) {
            tracked.approvalFailureCaptured.set(observedApproval.cardFingerprint,
              { revisionFingerprint: observedApproval.revisionFingerprint, reason: action.reason });
            emitDiagnosticEvent("chatgpt_tela_work", "approval_preparation_failed", {
              ...tracked.diagnosticLineage,
              reason_class: failure.reasonClass,
              approval_mode: this.#approvalAutomationMode,
              approval_card_count: observedApproval.cardCount,
              card_fingerprint: diagnosticFingerprint(observedApproval.cardFingerprint),
            });
            await waitOwned(signal, () => captureBrowserDiagnosticEvidence(surface, "approval_preparation_failed"));
          }
        }
      }
      signal?.throwIfAborted();
      const approvalPhase = tracked.approvalObservation.phase;
      const currentApprovalKey = tracked.approvalObservation.cardFingerprint ?? "";
      if (!approvalAutomationPending(this.#approvalAutomationMode, tracked)
        || (tracked.approvalDispatchTimedOutKey !== undefined && tracked.approvalDispatchTimedOutKey !== currentApprovalKey)) {
        delete tracked.approvalDispatchTimedOutKey;
      }
      const pendingElapsedMs = approvalAutomationPending(this.#approvalAutomationMode, tracked)
        ? tracked.approvalObservation.pendingElapsedMs(Date.now()) : undefined;
      const approvalDispatchTimedOut = pendingElapsedMs !== undefined
        && pendingElapsedMs >= APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS;
      if (approvalDispatchTimedOut && tracked.approvalDispatchTimedOutKey !== currentApprovalKey) {
        tracked.approvalDispatchTimedOutKey = currentApprovalKey;
        emitDiagnosticEvent("chatgpt_tela_work", "approval_dispatch_timeout", {
          ...tracked.diagnosticLineage,
          ...(approvalPhase ? { phase: approvalPhase } : {}),
          approval_mode: this.#approvalAutomationMode,
          elapsed_ms: pendingElapsedMs,
          unverified_dispatch_count: tracked.approvalObservation.unverifiedDispatchCount,
          ...(tracked.approvalObservation.cardFingerprint
            ? { card_fingerprint: tracked.approvalObservation.cardFingerprint } : {}),
        });
        await waitOwned(signal, () => captureBrowserDiagnosticEvidence(surface, "approval_anomaly"));
        signal?.throwIfAborted();
      }
      const approvalProgress = preparationFailure
        ?? (approvalDispatchTimedOut
          ? "Automatic approval was not confirmed in time. Review the current card in the owned browser; the accepted request will not be resent."
          : approvalPhase ? approvalObservationSummary(approvalPhase) : "");
      if (approvalProgress && tracked.approvalProgress !== approvalProgress) {
        tracked.approvalProgress = approvalProgress;
        tracked.observeAgain = true;
        return { state: "proven", value: { kind: "progress", providerTurnId: tracked.handle.providerTurnId,
          summary: approvalProgress }, evidence: evidence("owned Web approval state observed") };
      }
      const publicProgress = assistant?.publicProgress?.join("\n\n");
      if (assistant?.phase === "streaming" && assistant.progressProbe?.titleCount
        && assistant.progressProbe.descriptionCount === 0 && !tracked.titleOnlyPublicProgressCaptured) {
        tracked.titleOnlyPublicProgressCaptured = true;
        emitDiagnosticEvent("chatgpt_tela_work", "web_public_progress_title_only", {
          assistant_phase: assistant.phase, title_count: assistant.progressProbe.titleCount,
          description_count: 0,
        });
        await waitOwned(signal, () => captureBrowserDiagnosticCheckpoint(surface, "progress_description_missing"));
      }
      if (assistant?.phase === "streaming" && assistant.progressProbe?.descriptionCount === 0
        && assistant.progressProbe.unmappedVisibleProsePresent && !tracked.unmappedPublicProgressCaptured) {
        tracked.unmappedPublicProgressCaptured = true;
        emitDiagnosticEvent("chatgpt_tela_work", "web_public_progress_unmapped_prose", {
          assistant_phase: assistant.phase, description_count: 0, visible_prose_observed: true,
        });
        await waitOwned(signal, () => captureBrowserDiagnosticCheckpoint(surface, "progress_prose_unmapped"));
      }
      if (!publicProgress && assistant?.phase === "streaming" && !tracked.missingPublicProgressCaptured) {
        tracked.missingPublicProgressCaptured = true;
        emitDiagnosticEvent("chatgpt_tela_work", "web_public_progress_missing", {
          assistant_phase: assistant.phase, matched_assistant_count: lineage.assistants.length,
        });
        await waitOwned(signal, () => captureBrowserDiagnosticCheckpoint(surface, "surface_anomaly"));
      }
      signal?.throwIfAborted();
      if (publicProgress && publicProgress.length <= 16384 && tracked.publicProgress !== publicProgress) {
        // The DOM contains the accumulated public status rows. Forward only newly
        // appended rows; otherwise each snapshot repeats earlier progress in a
        // fresh SSE summary. An edited row is still sent verbatim.
        const previous = tracked.publicProgress;
        const appended = previous && publicProgress.startsWith(previous + "\n\n")
          ? publicProgress.slice(previous.length + 2) : publicProgress;
        tracked.publicProgress = publicProgress;
        emitDiagnosticEvent("chatgpt_tela_work", "web_public_progress_ready", {
          progress_characters: publicProgress.length, public_progress_part_count: assistant?.publicProgress?.length ?? 0,
          assistant_phase: assistant?.phase ?? "unknown",
        });
        tracked.observeAgain = true;
        return { state: "proven", value: { kind: "progress", providerTurnId: tracked.handle.providerTurnId,
          summary: appended }, evidence: evidence("public progress from the proven assistant lineage") };
      }
      // Pending authority decisions dominate display completion controls. Never commit a
      // progress message or clear a tool continuation while its approval remains unresolved.
      if (observedApproval?.cardCount) {
        await recordDeferredCompletion(surface, tracked, snapshot, "approval_pending");
        continue;
      }
      if (isCompletedAssistantTurn(assistant)) {
        signal?.throwIfAborted();
        if (tracked.steeringInFlight === "activating" && tracked.steeringSettled) {
          await waitOwned(signal, () => tracked.steeringSettled!.promise);
          tracked.observeAgain = true;
          continue;
        }
        if ((tracked.pendingSteerings?.length ?? 0) > 0 || (tracked.uncertainSteerings?.length ?? 0) > 0) {
          // A queued/network-accepted or uncertain steering instruction is still unresolved;
          // never mistake the prior answer for the steered instruction's final answer.
          // deliveryWaitDeadline bounds this wait and fails closed with response_wait_timeout.
          continue;
        }
        const answer = this.#commitAnswer(surface, tracked, assistant);
        this.#retireTurn(surface, tracked);
        reportWebFinalObserved(tracked, assistant);
        return {
          state: "proven",
          value: {
            kind: "completed",
            providerTurnId: tracked.handle.providerTurnId,
            ...answer,
          },
          evidence: evidence("one assistant descendant reached complete state"),
        };
      }
    }
  }

  #tracked(surface: BrowserSurfaceLease, turn: ChatGptPromptHandle, allowRetired = false): TrackedTurn {
    const tracked = this.#turns.get(surface);
    const identity: TurnIdentity = { taskId: turn.sessionId, turnId: turn.turnId, epochId: turn.sessionId };
    if (!tracked || tracked.surfaceLeaseId !== surface.leaseId
      || tracked.handle.providerTurnId !== turn.providerTurnId
      || tracked.handle.taskId !== identity.taskId
      || tracked.handle.turnId !== identity.turnId
      || tracked.handle.epochId !== identity.epochId) {
      throw new Error("ChatGPT turn handle is not bound to this browser surface and turn");
    }
    if (!allowRetired) {
      tracked.operationAbort.signal.throwIfAborted();
      tracked.manualStopSignal?.throwIfAborted();
    }
    return tracked;
  }
}
