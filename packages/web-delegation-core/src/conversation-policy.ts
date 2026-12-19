import { createHash } from "node:crypto";
import type { DelegationSession, DelegationTurn, RemoteCleanupState, WebProviderId } from "./index";
import type { ArchivedDelegationTranscript } from "./transcript-archive";
import type { DelegationSubmissionState } from "./failure";

export const REMOTE_CLEANUP_COMPLETED_DAYS = 2;
export const REMOTE_CLEANUP_INCOMPLETE_DAYS = 7;
export const DEFAULT_CONVERSATION_IDLE_DAYS = REMOTE_CLEANUP_COMPLETED_DAYS;
const DAY_MS = 24 * 60 * 60 * 1000;

export type WebConversationKind = "saved" | "temporary";
export type WebConversationState = "active" | "reusable" | "expired" | "closed" | "unavailable";
export type MeasuredRotationReason = "provider_context_limit" | "context_budget_reached" | "idle_expired" | "conversation_unavailable";
export interface WebConversationUsage {
  readonly submittedTurns: number;
  readonly inputBytes: number;
  readonly outputBytes: number;
}

export interface WebContextLimitUsageObservation extends WebConversationUsage {
  readonly observedAt: string;
  readonly submissionState: DelegationSubmissionState;
}

export interface WebConversationPolicyResult {
  readonly reused: boolean;
  readonly reopenable: boolean;
  readonly state: WebConversationState;
  readonly rotationRecommended: boolean;
  readonly reason: "unresolved_turn" | "temporary_chat" | "closed" | MeasuredRotationReason | "ready";
  readonly nextAction: "recover_turn" | "start_new_conversation" | "reopen" | "continue";
  readonly usage: WebConversationUsage;
  readonly accountVerified: boolean;
}

export function unresolvedDelegationTurn(turn: DelegationTurn): boolean {
  return turn.status === "running" || turn.status === "waiting_approval"
    || turn.submissionState === "unconfirmed" || turn.failure?.submissionState === "unconfirmed"
    || (turn.status === "failed" && turn.completedAt === undefined && turn.submissionState !== "not_submitted" && turn.failure?.submissionState !== "not_submitted");
}

/** A conversation Tela observed at the provider, so an unresolved turn in it can still be recovered. */
export function hasRecoverableConversation(record: Pick<ArchivedDelegationTranscript, "session" | "turns">): boolean {
  return Boolean(record.session.conversationId || record.session.conversationUrl
    || record.turns.some(turn => turn.chatGptRecovery?.conversationId));
}

export function hasSteeringActivity(turn: DelegationTurn): boolean {
  return (turn.steeringInputBytes ?? 0) > 0 || (turn.steeringCount ?? 0) > 0
    || (turn.lastSteeringStatus !== undefined && turn.lastSteeringStatus !== "not_submitted");
}

export type SteeringProof = Pick<ConversationAuthorReceipt, "questionFingerprint" | "spacedFingerprint" | "connectorBodyFingerprint">;

export function steeringProof(instruction: string): SteeringProof {
  return { questionFingerprint: conversationBodyFingerprint(instruction),
    spacedFingerprint: conversationBodyFingerprint(compactConversationText(instruction)) };
}

function steeringBlocksCleanup(turn: DelegationTurn): boolean {
  if (!hasSteeringActivity(turn) && !turn.steeringProofs?.length) return false;
  return turn.lastSteeringStatus === "unknown" || turn.lastSteeringStatus === "pending"
    || !turn.steeringProofs?.length || turn.steeringProofs.length !== turn.steeringCount
    || turn.submissionState !== "submitted";
}

// One request can produce several user rows. Only the last owns the final answer.
export function cleanupAuthors(record: ArchivedDelegationTranscript) {
  const turns = new Map(record.turns.map(turn => [turn.id, turn]));
  return record.session.ownershipReceipt?.authors.flatMap(author => {
    const proofs = turns.get(author.turnId)?.steeringProofs ?? [];
    const rows: readonly (SteeringProof & Partial<ConversationAuthorReceipt>)[] = [author, ...proofs];
    return rows.map((proof, index) => ({
      ...proof, turnId: author.turnId, intermediate: index < proofs.length,
      answerFingerprint: index === proofs.length ? author.answerFingerprint : undefined,
    }));
  }) ?? [];
}

export function isAbandonedApprovalTurn(turn: DelegationTurn | undefined): boolean {
  return turn !== undefined && turn.status === "waiting_approval"
    && turn.submissionState === "submitted"
    && turn.failure?.submissionState !== "unconfirmed"
    && !steeringBlocksCleanup(turn);
}

export function turnBlocksRemoteCleanup(turn: DelegationTurn, isLast: boolean): boolean {
  if (steeringBlocksCleanup(turn)) return true;
  if (!unresolvedDelegationTurn(turn)) return false;
  return !(isLast && isAbandonedApprovalTurn(turn));
}

/** Count only known submissions and observed output; this is not a context-window estimate. */
export function conversationUsage(turns: readonly DelegationTurn[]): WebConversationUsage {
  let submittedTurns = 0, inputBytes = 0, outputBytes = 0;
  for (const turn of turns) {
    if (turn.submissionState !== "not_submitted" && turn.submissionState !== "unconfirmed"
      && (turn.submissionState === "submitted" || turn.status === "completed" || turn.status === "running" || turn.status === "waiting_approval")) {
      submittedTurns++;
      inputBytes += Buffer.byteLength(turn.prompt, "utf8") + (turn.steeringInputBytes ?? 0);
      outputBytes += Buffer.byteLength(turn.answer ?? "", "utf8");
    }
  }
  return { submittedTurns, inputBytes, outputBytes };
}

/** Retained body history may be compacted without resetting cumulative usage. */
export function cumulativeConversationUsage(turns: readonly DelegationTurn[], previous?: ArchivedDelegationTranscript): WebConversationUsage {
  const next = conversationUsage(turns);
  if (!previous?.session.usage) return next;
  const retained = conversationUsage(previous.turns);
  const total = previous.session.usage;
  return {
    submittedTurns: Math.max(0, total.submittedTurns - retained.submittedTurns) + next.submittedTurns,
    inputBytes: Math.max(0, total.inputBytes - retained.inputBytes) + next.inputBytes,
    outputBytes: Math.max(0, total.outputBytes - retained.outputBytes) + next.outputBytes,
  };
}

export function conversationPolicy(session: DelegationSession, turns: readonly DelegationTurn[],
  reused = false, idleDays = DEFAULT_CONVERSATION_IDLE_DAYS, now = Date.now(),
  budget?: { readonly bytes: number; readonly nextPromptBytes?: number }): WebConversationPolicyResult {
  const usage = session.usage ?? conversationUsage(turns);
  const base = { reused, usage, accountVerified: session.accountFingerprint !== undefined };
  const reopenable = session.kind !== "temporary" && !!(session.conversationId || session.conversationUrl) && session.status !== "closed";
  if (turns.some(unresolvedDelegationTurn)) return { ...base, reopenable, state: "active",
    rotationRecommended: false, reason: "unresolved_turn", nextAction: "recover_turn" };
  if (session.kind === "temporary") return { ...base, reopenable: false, state: "closed",
    rotationRecommended: false, reason: "temporary_chat", nextAction: "start_new_conversation" };
  if (session.remoteDeletedAt) return { ...base, reopenable: false, state: "unavailable",
    rotationRecommended: true, reason: "conversation_unavailable", nextAction: "start_new_conversation" };
  if (session.status === "closed") return { ...base, reopenable: false, state: "closed",
    rotationRecommended: false, reason: "closed", nextAction: "start_new_conversation" };
  if (session.conversationUnavailableObserved || turns.at(-1)?.code === "conversation_unavailable"
    || turns.at(-1)?.failure?.code === "conversation_unavailable") return { ...base, reopenable: false, state: "unavailable",
    rotationRecommended: true, reason: "conversation_unavailable", nextAction: "start_new_conversation" };
  if (turns.at(-1)?.code === "context_limit" || turns.at(-1)?.failure?.code === "context_limit" || session.contextLimitObserved) {
    return { ...base, reopenable, state: reopenable ? "reusable" : "unavailable",
      rotationRecommended: true, reason: "provider_context_limit", nextAction: "start_new_conversation" };
  }
  if (!reopenable) return { ...base, reopenable, state: "unavailable", rotationRecommended: false,
    reason: "conversation_unavailable", nextAction: "start_new_conversation" };
  const cleanupDue = remoteCleanupReason({ session, turns }, now);
  if (cleanupDue || now - Date.parse(session.lastActivityAt ?? session.updatedAt) >= idleDays * DAY_MS) {
    return { ...base, reopenable: cleanupDue ? false : reopenable, state: "expired", rotationRecommended: true, reason: "idle_expired", nextAction: "start_new_conversation" };
  }
  // An explicitly calibrated soft byte budget is an estimate, not a token window.
  // Adopted/legacy history is incomplete, so it must not seed that estimate.
  if (budget && session.ownership === "created" && usage.submittedTurns > 0
    && usage.inputBytes + usage.outputBytes + (budget.nextPromptBytes ?? 0) >= budget.bytes) {
    return { ...base, reopenable, state: "reusable", rotationRecommended: true,
      reason: "context_budget_reached", nextAction: "start_new_conversation" };
  }
  return { ...base, reopenable, state: "reusable", rotationRecommended: false, reason: "ready", nextAction: "continue" };
}

export function measuredRotationReason(policy: WebConversationPolicyResult): MeasuredRotationReason | undefined {
  if (!policy.rotationRecommended) return;
  if (policy.reason === "provider_context_limit" || policy.reason === "context_budget_reached"
    || policy.reason === "idle_expired" || policy.reason === "conversation_unavailable") return policy.reason;
}

export interface ConversationAuthorReceipt {
  readonly turnId: string;
  readonly questionFingerprint: string;
  readonly presentationFingerprint?: string;
  readonly spacedFingerprint?: string;
  /** Full sent author body, including the proven selected connector name. */
  readonly connectorBodyFingerprint?: string;
  /** Lengths only; diagnostic evidence, not ownership authority. */
  readonly connectorNameLength?: number;
  readonly connectorQuestionLength?: number;
  readonly answerFingerprint?: string;
  readonly steered?: boolean;
}

export interface ConversationOwnershipReceipt {
  readonly version: 1;
  readonly conversationId: string;
  readonly accountFingerprint: string;
  readonly authors: readonly ConversationAuthorReceipt[];
}

export const MAX_CONVERSATION_AUTHOR_RECEIPTS = 256;
export const REMOTE_CLEANUP_LIMIT = 5;
export const REMOTE_CLEANUP_UNPROVEN_DEFER_MS = 1 * DAY_MS;
export const REMOTE_CLEANUP_MAX_UNPROVEN_ATTEMPTS = 3;

export function isRemoteCleanupSupportedProvider(providerId: WebProviderId): boolean {
  return providerId === "chatgpt" || providerId === "gemini";
}

function validGeminiConversationId(value: string): boolean {
  return value.trim().length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f/]/.test(value);
}

function validCleanupSession(session: DelegationSession): boolean {
  if (session.kind !== "saved" || session.ownership !== "created"
    || !session.accountFingerprint || !/^[0-9a-f]{64}$/.test(session.accountFingerprint)
    || !session.conversationId) return false;
  if (session.providerId === "chatgpt") {
    return session.mode === "chat"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session.conversationId);
  }
  if (session.providerId === "gemini") {
    return (session.mode === "chat" || session.mode === "task") && validGeminiConversationId(session.conversationId);
  }
  return false;
}

/** Archive evidence is only an admission filter. Remote mutations also need
 * exact account/route/author proof in the provider's live document. */
export function hasRemoteCleanupReceipt(record: Pick<ArchivedDelegationTranscript, "session" | "turns">): boolean {
  const { session, turns } = record;
  if (session.remoteDeletedAt || !validCleanupSession(session)
    || turns.some((turn, index) => turnBlocksRemoteCleanup(turn, index === turns.length - 1))) return false;
  const receipt = session.ownershipReceipt;
  if (!receipt || receipt.version !== 1
    || receipt.authors.some(a => a.steered && !turns.some(t => t.id === a.turnId && t.steeringProofs?.length))
    || receipt.conversationId !== session.conversationId || receipt.accountFingerprint !== session.accountFingerprint
    || receipt.authors.length === 0 || receipt.authors.length !== session.usage?.submittedTurns) return false;
  return true;
}

function recoveredAnswerAt(record: Pick<ArchivedDelegationTranscript, "session" | "turns">): number | undefined {
  const completed = record.turns.find(turn => turn.status === "completed" && turn.answer !== undefined);
  if (completed) return Date.parse(completed.completedAt ?? completed.updatedAt);
  if (record.turns.length === 0 && record.session.lastSettledOutcome === "completed") {
    return Date.parse(record.session.lastActivityAt ?? record.session.updatedAt);
  }
  return undefined;
}

/** Independent of the per-invocation cap and the configurable idle threshold.
 * Even a custom longer idle window must not reopen a cleanup-due conversation. */
export function remoteCleanupReason(
  record: Pick<ArchivedDelegationTranscript, "session" | "turns">,
  now = Date.now(),
  records?: readonly ArchivedDelegationTranscript[],
) {
  if (!hasRemoteCleanupReceipt(record)) return;
  const { session, turns } = record;
  const lastActivityMs = Date.parse(session.lastActivityAt ?? session.updatedAt);
  const waitingApproval = isAbandonedApprovalTurn(turns.at(-1));
  const completed = !waitingApproval && (turns.at(-1)?.status ?? session.lastSettledOutcome) === "completed";
  if (completed) {
    return now - lastActivityMs >= REMOTE_CLEANUP_COMPLETED_DAYS * DAY_MS ? "completed_2_days" as const : undefined;
  }
  if (records) {
    for (const other of records) {
      if (other.session.id === session.id || other.session.replacesSessionId !== session.id) continue;
      if (lastActivityMs > Date.parse(other.session.createdAt)) continue;
      const completedAt = recoveredAnswerAt(other);
      if (completedAt !== undefined && now - Math.max(completedAt, lastActivityMs) >= REMOTE_CLEANUP_COMPLETED_DAYS * DAY_MS) {
        return "replaced_2_days" as const;
      }
    }
  }
  if (now - lastActivityMs >= REMOTE_CLEANUP_INCOMPLETE_DAYS * DAY_MS) {
    return waitingApproval ? "waiting_approval_7_days" as const : "failed_or_unknown_7_days" as const;
  }
  return undefined;
}

/** Invalidate stale deferral/manual-review state when newer session activity has occurred. */
export function activeRemoteCleanup(
  session: Pick<DelegationSession, "remoteCleanup" | "lastActivityAt" | "updatedAt">,
): RemoteCleanupState | undefined {
  const cleanup = session.remoteCleanup;
  if (!cleanup) return undefined;
  const activityMs = Date.parse(session.lastActivityAt ?? session.updatedAt);
  const cleanupActivityMs = Date.parse(cleanup.activityAt);
  if (!Number.isFinite(activityMs) || !Number.isFinite(cleanupActivityMs) || activityMs > cleanupActivityMs) {
    return undefined;
  }
  return cleanup;
}

function eligibleRemoteCleanupRecords(
  records: readonly ArchivedDelegationTranscript[],
  providerId: WebProviderId,
  slot: number,
  now = Date.now(),
  options?: { readonly isProtected?: (record: ArchivedDelegationTranscript) => boolean },
) {
  if (!isRemoteCleanupSupportedProvider(providerId)) return [];
  return records.flatMap(record => {
    const { session } = record;
    if (session.providerId !== providerId || session.profileSlot !== slot) return [];
    const reason = remoteCleanupReason(record, now, records);
    if (!reason || options?.isProtected?.(record)) return [];
    // Another archive identity (including another slot or released record)
    // for the same route is not authority to delete it.
    const id = session.conversationId!.toLowerCase();
    const url = session.conversationUrl;
    if (records.some(other => other.session.id !== session.id && other.session.providerId === providerId
      && (other.session.conversationId?.toLowerCase() === id
        || (url !== undefined && other.session.conversationUrl === url)
        || other.turns.some(turn => turn.chatGptRecovery?.conversationId?.toLowerCase() === id)))) return [];
    const lastActivityAt = session.lastActivityAt ?? session.updatedAt;
    return [{ record, reason, lastActivityAt }];
  });
}

export function partitionRemoteCleanupCandidates(
  records: readonly ArchivedDelegationTranscript[],
  providerId: WebProviderId,
  slot: number,
  now = Date.now(),
  options?: { readonly isProtected?: (record: ArchivedDelegationTranscript) => boolean },
) {
  type Eligible = ReturnType<typeof eligibleRemoteCleanupRecords>[number];
  const active: Array<Eligible & { readonly lastAttemptAt: string }> = [];
  const deferred: Array<Eligible & { readonly unprovenCount: number; readonly lastAttemptAt: string; readonly deferredUntil: string }> = [];
  const manualReview: Array<Eligible & { readonly unprovenCount: number; readonly lastAttemptAt: string; readonly manualReviewAt: string }> = [];
  for (const entry of eligibleRemoteCleanupRecords(records, providerId, slot, now, options)) {
    const cleanup = activeRemoteCleanup(entry.record.session);
    if (cleanup?.manualReviewAt !== undefined) {
      manualReview.push({ ...entry, unprovenCount: cleanup.unprovenCount, lastAttemptAt: cleanup.lastAttemptAt, manualReviewAt: cleanup.manualReviewAt });
    } else if (cleanup?.deferredUntil !== undefined && now < Date.parse(cleanup.deferredUntil)) {
      deferred.push({ ...entry, unprovenCount: cleanup.unprovenCount, lastAttemptAt: cleanup.lastAttemptAt, deferredUntil: cleanup.deferredUntil });
    } else {
      active.push({ ...entry, lastAttemptAt: cleanup?.lastAttemptAt ?? "" });
    }
  }
  active.sort((a, b) => a.lastAttemptAt.localeCompare(b.lastAttemptAt)
    || a.lastActivityAt.localeCompare(b.lastActivityAt)
    || a.record.session.id.localeCompare(b.record.session.id));
  deferred.sort((a, b) => a.deferredUntil.localeCompare(b.deferredUntil)
    || a.record.session.id.localeCompare(b.record.session.id));
  manualReview.sort((a, b) => a.lastActivityAt.localeCompare(b.lastActivityAt)
    || a.record.session.id.localeCompare(b.record.session.id));
  return {
    candidates: active.slice(0, REMOTE_CLEANUP_LIMIT).map(({ record, reason, lastActivityAt }) => ({ record, reason, lastActivityAt })),
    deferred,
    manualReview,
  };
}

export function remoteCleanupCandidates(
  records: readonly ArchivedDelegationTranscript[],
  providerId: WebProviderId,
  slot: number,
  now = Date.now(),
  options?: { readonly isProtected?: (record: ArchivedDelegationTranscript) => boolean },
) {
  return partitionRemoteCleanupCandidates(records, providerId, slot, now, options).candidates;
}

export function compactConversationText(text: string): string {
  return text.normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, "");
}

export function conversationBodyFingerprint(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

/** Record submitted author fingerprints at submission time; fill answerFingerprint on completion.
 * ChatGPT additionally requires a proven empty first-send baseline and matching conversation ID. */
export function conversationOwnershipReceipt(session: DelegationSession, turns: readonly DelegationTurn[],
  previous?: ConversationOwnershipReceipt): ConversationOwnershipReceipt | undefined {
  if (!validCleanupSession(session)) return;
  if (!previous && session.historyTruncated) return;
  if (previous && (previous.accountFingerprint !== session.accountFingerprint || previous.conversationId !== session.conversationId)) return;
  const authors = new Map((previous?.authors ?? []).map(author => [author.turnId, author]));
  for (const turn of turns) {
    if (turn.submissionState !== "submitted" || turn.failure?.submissionState === "unconfirmed" || turn.failure?.submissionState === "not_submitted") continue;
    const answer = {
      ...(hasSteeringActivity(turn) ? { steered: true } : {}),
      ...(turn.status === "completed" && turn.answer !== undefined ? { answerFingerprint: conversationBodyFingerprint(turn.answer) } : {}),
    };
    if (session.providerId === "chatgpt") {
      const proof = turn.chatGptRecovery;
      if (!proof?.baselineComplete || proof.conversationId !== session.conversationId) {
        // An active turn may still be proving its route; keep earlier authors.
        if (unresolvedDelegationTurn(turn)) continue;
        return;
      }
      if (!authors.size && (proof.baselineUserKeys.length || proof.baselineLineageAnchors.length)) return;
      authors.set(turn.id, {
        turnId: turn.id, questionFingerprint: proof.questionFingerprint,
        ...(proof.presentationFingerprint ? { presentationFingerprint: proof.presentationFingerprint } : {}),
        ...(proof.spacedFingerprint ? { spacedFingerprint: proof.spacedFingerprint } : {}),
        ...(proof.connectorBodyFingerprint ? { connectorBodyFingerprint: proof.connectorBodyFingerprint } : {}),
        ...(proof.connectorNameLength !== undefined ? { connectorNameLength: proof.connectorNameLength } : {}),
        ...(proof.connectorQuestionLength !== undefined ? { connectorQuestionLength: proof.connectorQuestionLength } : {}),
        ...answer,
      });
    } else {
      const connectorBodyFingerprint = turn.connectorBodyFingerprint ?? authors.get(turn.id)?.connectorBodyFingerprint;
      authors.set(turn.id, {
        turnId: turn.id,
        questionFingerprint: conversationBodyFingerprint(turn.prompt),
        spacedFingerprint: conversationBodyFingerprint(compactConversationText(turn.prompt)),
        ...(connectorBodyFingerprint ? { connectorBodyFingerprint } : {}),
        ...answer,
      });
    }
    if (authors.size > MAX_CONVERSATION_AUTHOR_RECEIPTS) return;
  }
  if (!authors.size) return;
  return { version: 1, conversationId: session.conversationId!, accountFingerprint: session.accountFingerprint!, authors: [...authors.values()] };
}
