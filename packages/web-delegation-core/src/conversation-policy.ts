import { createHash } from "node:crypto";
import type { DelegationSession, DelegationTurn, RemoteCleanupState } from "./index";
import { isWebProviderId, type ArchivedWebProviderId } from "./provider";
import type { ArchivedDelegationTranscript } from "./transcript-archive";
import type { DelegationSubmissionState } from "./failure";

export const REMOTE_CLEANUP_COMPLETED_DAYS = 2;
export const REMOTE_CLEANUP_INCOMPLETE_DAYS = 7;
export const DEFAULT_CONVERSATION_IDLE_DAYS = REMOTE_CLEANUP_COMPLETED_DAYS;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DELEGATION_TITLE_PREFIX = "[Tela Agent] ";
export const DEFAULT_DELEGATION_TITLE = "[Tela Agent]";

export function hasDelegationTitlePrefix(title: string): boolean {
  return title.trimStart().startsWith(DELEGATION_TITLE_PREFIX) || title.trim() === DEFAULT_DELEGATION_TITLE;
}

function sliceUtf16CodeUnits(value: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return "";
  if (value.length <= maxCodeUnits) return value;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    let end = 0;
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { index, segment } of segmenter.segment(value)) {
      const next = index + segment.length;
      if (next > maxCodeUnits) break;
      end = next;
    }
    return value.slice(0, end);
  }
  const lastCode = value.charCodeAt(maxCodeUnits - 1);
  const nextCode = value.charCodeAt(maxCodeUnits);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF && nextCode >= 0xDC00 && nextCode <= 0xDFFF) {
    return value.slice(0, maxCodeUnits - 1);
  }
  return value.slice(0, maxCodeUnits);
}

/** Shared delegated conversation title formatter for Gemini, Codex, and Claude. */
export function formatDelegationConversationTitle(
  text: string,
  options?: {
    readonly maxLength?: number | undefined;
    readonly firstLineOnly?: boolean | undefined;
    readonly ellipsis?: boolean | undefined;
    readonly fallbackToPrefixOnly?: boolean | undefined;
    readonly rejectIfOverMaxLength?: boolean | undefined;
  },
): string | undefined {
  const singleLine = options?.firstLineOnly
    ? text.split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim()).find(Boolean) ?? ""
    : text.replace(/\r?\n+/g, " ");
  const trimmed = singleLine.trim();
  if (!trimmed) return options?.fallbackToPrefixOnly ? DEFAULT_DELEGATION_TITLE : undefined;
  const stripped = singleLine.trimStart().startsWith(DELEGATION_TITLE_PREFIX)
    ? singleLine.trimStart().slice(DELEGATION_TITLE_PREFIX.length)
    : trimmed === DEFAULT_DELEGATION_TITLE
      ? ""
      : singleLine;
  if (!stripped.trim()) return options?.fallbackToPrefixOnly ? DEFAULT_DELEGATION_TITLE : undefined;
  const combined = DELEGATION_TITLE_PREFIX + stripped;
  const maxLength = options?.maxLength;
  if (maxLength === undefined || maxLength < 0 || combined.length <= maxLength) return combined;
  if (options?.rejectIfOverMaxLength) return undefined;
  const ellipsis = options?.ellipsis ? "…" : "";
  const budget = Math.floor(maxLength) - DELEGATION_TITLE_PREFIX.length - ellipsis.length;
  if (!Number.isFinite(budget) || budget <= 0) return options?.fallbackToPrefixOnly ? DEFAULT_DELEGATION_TITLE : undefined;
  const body = sliceUtf16CodeUnits(stripped.trimStart(), budget).trimEnd();
  if (!body) return options?.fallbackToPrefixOnly ? DEFAULT_DELEGATION_TITLE : undefined;
  return DELEGATION_TITLE_PREFIX + body + ellipsis;
}

export type DelegationCleanupStatus = "archived" | "deleted" | "already_missing" | "user_continued" | "in_use" | "unproven";
export type DelegationCleanupMode = "auto" | "manual";
export type DelegationCleanupReason =
  | "completed_2_days"
  | "replaced_2_days"
  | "waiting_approval_7_days"
  | "failed_or_unknown_7_days"
  | "archived_7_days"
  | "deleted_in_app";

export interface DelegationCleanupTarget {
  readonly id: string;
  readonly conversationId?: string | undefined;
  readonly lastActivityAt: string;
  readonly completed: boolean;
  readonly waitingApproval?: boolean | undefined;
  readonly replacedCompletedAt?: number | undefined;
  readonly blocked?: boolean | undefined;
  readonly archivedAt?: string | undefined;
  readonly deletedAt?: string | undefined;
  readonly cleanup?: RemoteCleanupState | undefined;
}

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
  readonly reason: "unresolved_turn" | "temporary_chat" | "provider_retired" | "closed" | MeasuredRotationReason | "ready";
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
export function hasRecoverableConversation(record: Pick<ArchivedDelegationTranscript, "session">): boolean {
  return Boolean(record.session.conversationId || record.session.conversationUrl);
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

function turnBlocksRemoteCleanup(turn: DelegationTurn, isLast: boolean): boolean {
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

export function conversationPolicy(session: DelegationSession<ArchivedWebProviderId>, turns: readonly DelegationTurn[],
  reused = false, idleDays = DEFAULT_CONVERSATION_IDLE_DAYS, now = Date.now(),
  budget?: { readonly bytes: number; readonly nextPromptBytes?: number }): WebConversationPolicyResult {
  const usage = session.usage ?? conversationUsage(turns);
  const base = { reused, usage, accountVerified: session.accountFingerprint !== undefined };
  if (!isWebProviderId(session.providerId)) return { ...base, reopenable: false, state: "unavailable",
    rotationRecommended: false, reason: "provider_retired", nextAction: "start_new_conversation" };
  const reopenable = session.kind !== "temporary" && !!(session.conversationId || session.conversationUrl) && session.status !== "closed";
  // Nothing is left to recover in a deleted conversation, even from an unresolved turn.
  if (session.remoteDeletedAt) return { ...base, reopenable: false, state: "unavailable",
    rotationRecommended: true, reason: "conversation_unavailable", nextAction: "start_new_conversation" };
  if (turns.some(unresolvedDelegationTurn)) return { ...base, reopenable, state: "active",
    rotationRecommended: false, reason: "unresolved_turn", nextAction: "recover_turn" };
  if (session.kind === "temporary") return { ...base, reopenable: false, state: "closed",
    rotationRecommended: false, reason: "temporary_chat", nextAction: "start_new_conversation" };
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
  const lastUsedMs = Math.max(Date.parse(session.lastActivityAt ?? session.updatedAt),
    session.userContinuedAt ? Date.parse(session.userContinuedAt) : 0);
  if (cleanupDue || now - lastUsedMs >= idleDays * DAY_MS) {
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
/** Web pages only: many deletions in a row can bring up a human check. Local cleanup has no limit. */
export const REMOTE_CLEANUP_LIMIT = 5;
export const REMOTE_CLEANUP_UNPROVEN_DEFER_MS = 1 * DAY_MS;
export const REMOTE_CLEANUP_MAX_UNPROVEN_ATTEMPTS = 3;

export function isDelegationCleanupSupportedProvider(providerId: string): boolean {
  return providerId === "gemini" || providerId === "codex" || providerId === "claude";
}

export function isRemoteCleanupSupportedProvider(providerId: ArchivedWebProviderId): boolean {
  return providerId === "gemini";
}

function validGeminiConversationId(value: string): boolean {
  return value.trim().length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f/]/.test(value);
}

function validCleanupSession(session: DelegationSession<ArchivedWebProviderId>): boolean {
  if (session.kind !== "saved" || session.ownership !== "created"
    || !session.accountFingerprint || !/^[0-9a-f]{64}$/.test(session.accountFingerprint)
    || !session.conversationId) return false;
  return isRemoteCleanupSupportedProvider(session.providerId)
    && (session.mode === "chat" || session.mode === "task") && validGeminiConversationId(session.conversationId);
}

/** After this long without activity an uncertain outcome no longer protects a
 * conversation. The provider page still decides whether it may be deleted. */
export function unresolvedCleanupExpired(lastActivityAt: string, now = Date.now()): boolean {
  return now - Date.parse(lastActivityAt) >= REMOTE_CLEANUP_INCOMPLETE_DAYS * DAY_MS;
}

/** Archive evidence is only an admission filter. Remote mutations also need
 * exact account/route/author proof in the provider's live document. */
export function hasRemoteCleanupReceipt(record: Pick<ArchivedDelegationTranscript, "session" | "turns">, now = Date.now()): boolean {
  const { session, turns } = record;
  if (session.remoteDeletedAt || !validCleanupSession(session)) return false;
  const receipt = session.ownershipReceipt;
  const uncertain = turns.some((turn, index) => turnBlocksRemoteCleanup(turn, index === turns.length - 1))
    || receipt?.authors.some(a => a.steered && !turns.some(t => t.id === a.turnId && t.steeringProofs?.length));
  if (uncertain && !unresolvedCleanupExpired(session.lastActivityAt ?? session.updatedAt, now)) return false;
  return hasOwnershipReceipt(record);
}

/** Tela wrote every recorded request of this conversation, whether or not their answers were seen. */
export function hasOwnershipReceipt({ session }: Pick<ArchivedDelegationTranscript, "session">): boolean {
  const receipt = session.ownershipReceipt;
  return !session.remoteDeletedAt && validCleanupSession(session) && receipt?.version === 1
    && receipt.conversationId === session.conversationId && receipt.accountFingerprint === session.accountFingerprint
    && receipt.authors.length > 0 && receipt.authors.length === session.usage?.submittedTurns;
}

function recoveredAnswerAt(record: Pick<ArchivedDelegationTranscript, "session" | "turns">): number | undefined {
  const completed = record.turns.find(turn => turn.author !== "user" && turn.status === "completed" && turn.answer !== undefined);
  if (completed) return Date.parse(completed.completedAt ?? completed.updatedAt);
  if (record.turns.length === 0 && record.session.lastSettledOutcome === "completed") {
    return Date.parse(record.session.lastActivityAt ?? record.session.updatedAt);
  }
  return undefined;
}

/** Shared provider-agnostic cleanup timing policy used by both Web and CLI delegations. */
export function delegationCleanupReason(
  target: DelegationCleanupTarget,
  now = Date.now(),
): DelegationCleanupReason | undefined {
  if (target.deletedAt || target.blocked || !target.conversationId?.trim()) return undefined;
  if (target.archivedAt !== undefined) {
    const archivedMs = Date.parse(target.archivedAt);
    if (!Number.isFinite(archivedMs)) return undefined;
    return now - archivedMs >= REMOTE_CLEANUP_INCOMPLETE_DAYS * DAY_MS ? "archived_7_days" : undefined;
  }
  const lastActivityMs = Date.parse(target.lastActivityAt);
  if (!Number.isFinite(lastActivityMs)) return undefined;
  if (target.completed) {
    return now - lastActivityMs >= REMOTE_CLEANUP_COMPLETED_DAYS * DAY_MS ? "completed_2_days" : undefined;
  }
  if (target.replacedCompletedAt !== undefined
    && now - Math.max(target.replacedCompletedAt, lastActivityMs) >= REMOTE_CLEANUP_COMPLETED_DAYS * DAY_MS) {
    return "replaced_2_days";
  }
  if (now - lastActivityMs >= REMOTE_CLEANUP_INCOMPLETE_DAYS * DAY_MS) {
    return target.waitingApproval ? "waiting_approval_7_days" : "failed_or_unknown_7_days";
  }
  return undefined;
}

export function nextDelegationCleanupDeferral(
  previous: RemoteCleanupState | undefined,
  activityAt: string,
  now = Date.now(),
): RemoteCleanupState {
  const active = activeRemoteCleanup({ ...(previous ? { remoteCleanup: previous } : {}), lastActivityAt: activityAt, updatedAt: activityAt });
  const unprovenCount = (active?.unprovenCount ?? 0) + 1;
  const lastAttemptAt = new Date(now).toISOString();
  const deferredUntil = new Date(now + REMOTE_CLEANUP_UNPROVEN_DEFER_MS).toISOString();
  return { unprovenCount, lastAttemptAt, activityAt, deferredUntil };
}

export function partitionDelegationCleanupCandidates<T extends DelegationCleanupTarget>(
  entries: readonly T[],
  now = Date.now(),
  mode: DelegationCleanupMode = "auto",
  limit = REMOTE_CLEANUP_LIMIT,
) {
  const active: Array<{ readonly item: T; readonly reason: DelegationCleanupReason; readonly lastActivityAt: string; readonly lastAttemptAt: string }> = [];
  const deferred: Array<{ readonly item: T; readonly reason: DelegationCleanupReason; readonly lastActivityAt: string; readonly unprovenCount: number; readonly lastAttemptAt: string; readonly deferredUntil: string }> = [];
  for (const item of entries) {
    const reason = delegationCleanupReason(item, now);
    if (!reason) continue;
    const cleanup = activeRemoteCleanup({ ...(item.cleanup ? { remoteCleanup: item.cleanup } : {}), lastActivityAt: item.lastActivityAt, updatedAt: item.lastActivityAt });
    const deferredUntilMs = cleanup?.deferredUntil !== undefined
      ? Date.parse(cleanup.deferredUntil)
      : cleanup?.manualReviewAt !== undefined
        ? Date.parse(cleanup.lastAttemptAt) + REMOTE_CLEANUP_UNPROVEN_DEFER_MS
        : undefined;
    if (mode === "auto" && cleanup && deferredUntilMs !== undefined && Number.isFinite(deferredUntilMs) && now < deferredUntilMs) {
      deferred.push({ item, reason, lastActivityAt: item.lastActivityAt, unprovenCount: cleanup.unprovenCount, lastAttemptAt: cleanup.lastAttemptAt, deferredUntil: cleanup.deferredUntil ?? new Date(deferredUntilMs).toISOString() });
    } else {
      active.push({ item, reason, lastActivityAt: item.lastActivityAt, lastAttemptAt: cleanup?.lastAttemptAt ?? "" });
    }
  }
  active.sort((a, b) => a.lastAttemptAt.localeCompare(b.lastAttemptAt)
    || a.lastActivityAt.localeCompare(b.lastActivityAt)
    || a.item.id.localeCompare(b.item.id));
  deferred.sort((a, b) => a.deferredUntil.localeCompare(b.deferredUntil)
    || a.item.id.localeCompare(b.item.id));
  return {
    candidates: active.slice(0, limit).map(({ item, reason, lastActivityAt }) => ({ item, reason, lastActivityAt })),
    deferred,
  };
}

/** Independent of the per-invocation cap and the configurable idle threshold.
 * Even a custom longer idle window must not reopen a cleanup-due conversation. */
export function remoteCleanupReason(
  record: Pick<ArchivedDelegationTranscript, "session" | "turns">,
  now = Date.now(),
  records?: readonly ArchivedDelegationTranscript[],
) {
  if (record.session.userContinuedAt || !hasRemoteCleanupReceipt(record, now)) return;
  const { session, turns } = record;
  const lastActivityAt = session.lastActivityAt ?? session.updatedAt;
  const lastActivityMs = Date.parse(lastActivityAt);
  const waitingApproval = isAbandonedApprovalTurn(turns.at(-1));
  const uncertain = turns.some((turn, index) => turnBlocksRemoteCleanup(turn, index === turns.length - 1));
  const completed = !waitingApproval && !uncertain && (turns.at(-1)?.status ?? session.lastSettledOutcome) === "completed";
  let replacedCompletedAt: number | undefined;
  if (!completed && records) {
    for (const other of records) {
      if (other.session.id === session.id || other.session.replacesSessionId !== session.id) continue;
      if (lastActivityMs > Date.parse(other.session.createdAt)) continue;
      const completedAt = recoveredAnswerAt(other);
      if (completedAt !== undefined) {
        replacedCompletedAt = replacedCompletedAt === undefined ? completedAt : Math.min(replacedCompletedAt, completedAt);
      }
    }
  }
  return delegationCleanupReason({
    id: session.id,
    conversationId: session.conversationId,
    lastActivityAt,
    completed,
    waitingApproval,
    replacedCompletedAt,
  }, now);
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

interface RemoteCleanupCandidateOptions {
  readonly mode?: DelegationCleanupMode;
  readonly isProtected?: (record: ArchivedDelegationTranscript) => boolean;
}

function eligibleRemoteCleanupRecords(
  records: readonly ArchivedDelegationTranscript[],
  providerId: ArchivedWebProviderId,
  slot: number,
  now = Date.now(),
  options?: RemoteCleanupCandidateOptions,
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
        || (url !== undefined && other.session.conversationUrl === url)))) return [];
    const lastActivityAt = session.lastActivityAt ?? session.updatedAt;
    return [{ record, reason, lastActivityAt }];
  });
}

export function partitionRemoteCleanupCandidates(
  records: readonly ArchivedDelegationTranscript[],
  providerId: ArchivedWebProviderId,
  slot: number,
  now = Date.now(),
  options?: RemoteCleanupCandidateOptions,
) {
  const eligible = eligibleRemoteCleanupRecords(records, providerId, slot, now, options);
  const partitioned = partitionDelegationCleanupCandidates(eligible.map(entry => ({
    id: entry.record.session.id,
    conversationId: entry.record.session.conversationId,
    lastActivityAt: entry.lastActivityAt,
    completed: entry.reason === "completed_2_days",
    waitingApproval: entry.reason === "waiting_approval_7_days",
    replacedCompletedAt: entry.reason === "replaced_2_days" ? 0 : undefined,
    cleanup: entry.record.session.remoteCleanup,
    record: entry.record,
    reasonOverride: entry.reason,
  })), now, options?.mode);
  return {
    candidates: partitioned.candidates.map(({ item, lastActivityAt }) => ({ record: item.record, reason: item.reasonOverride, lastActivityAt })),
    deferred: partitioned.deferred.map(({ item, lastActivityAt, unprovenCount, lastAttemptAt, deferredUntil }) => ({
      record: item.record, reason: item.reasonOverride, lastActivityAt, unprovenCount, lastAttemptAt, deferredUntil,
    })),
  };
}

export function remoteCleanupCandidates(
  records: readonly ArchivedDelegationTranscript[],
  providerId: ArchivedWebProviderId,
  slot: number,
  now = Date.now(),
  options?: RemoteCleanupCandidateOptions,
) {
  return partitionRemoteCleanupCandidates(records, providerId, slot, now, options).candidates;
}

export function compactConversationText(text: string): string {
  return text.normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, "");
}

export function conversationBodyFingerprint(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

/** Record submitted author fingerprints at submission time; fill answerFingerprint on completion. */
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
    const connectorBodyFingerprint = turn.connectorBodyFingerprint ?? authors.get(turn.id)?.connectorBodyFingerprint;
    authors.set(turn.id, {
      turnId: turn.id,
      questionFingerprint: conversationBodyFingerprint(turn.prompt),
      spacedFingerprint: conversationBodyFingerprint(compactConversationText(turn.prompt)),
      ...(connectorBodyFingerprint ? { connectorBodyFingerprint } : {}),
      ...answer,
    });
    if (authors.size > MAX_CONVERSATION_AUTHOR_RECEIPTS) return;
  }
  if (!authors.size) return;
  return { version: 1, conversationId: session.conversationId!, accountFingerprint: session.accountFingerprint!, authors: [...authors.values()] };
}
