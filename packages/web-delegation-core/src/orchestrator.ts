import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CliRefusalError } from "@tela/core";
import { DEFAULT_WEB_DELEGATION_CONFIG, resolveWebDelegationTarget, type WebDelegationConfig } from "./config";
import { FileTranscriptArchive, type ArchivedDelegationTranscript } from "./transcript-archive";
import type { WebCallerReason, DelegationSession, DelegationSteeringOutcome, DelegationSteeringResult, DelegationSubmissionState, DelegationTurn, ProviderModel, WebDelegationManager, WebExecutionMode } from "./index";
import type { ArchivedWebProviderId, WebProviderId } from "./provider";
import { steeringProof, conversationPolicy, cumulativeConversationUsage, measuredRotationReason, unresolvedDelegationTurn,
  type MeasuredRotationReason, type WebConversationPolicyResult } from "./conversation-policy";
import { classifyDelegationFailure, DelegationProviderFailureError, type DelegationFailure, type DelegationFallback } from "./failure";
import { WebAskRefusal, recordWebAskFailure, requireActiveWebRecord, validateNewReason } from "./ask-refusal";
import { isExistingDraftError } from "./existing-draft";

export interface WebDelegationScope {
  readonly providerId?: WebProviderId;
  readonly mode?: WebExecutionMode;
  readonly profileSlot?: number;
}

export interface WebDelegationAskInput extends WebDelegationScope {
  readonly prompt: string;
  readonly replaceDraft?: boolean;
  readonly sessionId?: string;
  readonly conversationId?: string;
  readonly rotate?: boolean;
  readonly replacesSessionId?: string;
  readonly callerReasonNote?: string;
  readonly project?: string;
  /** Cancels waiting only, never resends or stops an accepted provider turn. */
  readonly signal?: AbortSignal;
}

export interface WebDelegationContextSummary {
  readonly reused: boolean;
  readonly rotated: boolean;
  readonly requiresAttention: boolean;
  readonly rotationReason: string | null;
  readonly previousSessionId?: string;
  readonly sessionId: string;
}

export interface WebDelegationAskResult {
  readonly session: DelegationSession;
  readonly turn: DelegationTurn;
  readonly runtimeSessionId?: string;
  readonly previousSessionId?: string;
  readonly webContext?: WebDelegationContextSummary;
  readonly conversationPolicy?: WebConversationPolicyResult;
  readonly transcript?: ArchivedDelegationTranscript<WebProviderId>;
  /** Preserve the actual provider result even when local persistence fails. */
  readonly archiveError?: string;
  /** The last proven turn remains available if observation fails or is interrupted. */
  readonly observationError?: string;
  readonly error?: string;
  readonly code?: DelegationFailure["code"];
  readonly quotaExhausted?: boolean;
  readonly remainingPercent?: number | null;
  readonly resetAt?: string | null;
  readonly submissionState?: DelegationFailure["submissionState"];
  readonly failure?: DelegationFailure;
  readonly fallback?: DelegationFallback;
}

export interface WebDelegationOrchestratorOptions {
  readonly manager: WebDelegationManager;
  readonly config?: WebDelegationConfig;
  readonly archive?: Pick<FileTranscriptArchive, "save" | "read" | "list" | "release">;
  /** Registered browser providers must belong to this profile. Use one manager per profile. */
  readonly profileSlot?: number;
  readonly pollIntervalMs?: number;
  readonly eventDriven?: boolean;
  readonly onSessionOwner?: (session: Pick<DelegationSession, "id" | "conversationId" | "conversationUrl">) => void;
  readonly onSubmittedTurn?: (result: WebDelegationAskResult) => void;
  readonly onRunningTurn?: (result: WebDelegationAskResult) => void;
  readonly onActiveTurn?: (
    identity: ActiveTurnIdentity,
    steer: (input: WebDelegationSteerInput) => Promise<WebDelegationSteerResult>,
    cancel: () => Promise<WebDelegationCancelResult>,
  ) => (() => void) | void;
}

export interface ActiveTurnIdentity {
  readonly sessionId: string;
  readonly runtimeSessionId?: string;
  readonly turnId: string;
  readonly providerId: WebProviderId;
  readonly mode: WebExecutionMode;
  readonly profileSlot: number;
}

export interface WebDelegationCancelResult {
  readonly status: "cancelled";
  readonly sessionId: string;
  readonly turnId: string;
  readonly providerStopConfirmed: boolean;
  readonly archiveError?: string;
}

export interface WebDelegationSteerInput {
  readonly instruction: string;
  readonly operationId: string;
}

export interface WebDelegationSteerResult {
  readonly sessionId: string;
  readonly turnId: string;
  readonly providerId: WebProviderId;
  readonly mode: WebExecutionMode;
  readonly profileSlot: number;
  readonly status: DelegationTurn["status"];
  readonly confirmed: boolean;
  readonly submissionState: DelegationSubmissionState;
  readonly steeringStatus: DelegationSteeringOutcome;
  readonly lastSteeringStatus: DelegationSteeringOutcome;
  readonly lastSteeringError?: string;
  readonly steeringCount: number;
  readonly steeringInputBytes: number;
  readonly updatedAt: string;
  readonly conversationId?: string;
  readonly conversationUrl?: string;
  readonly archiveError?: string;
}

interface SessionProgress {
  readonly turns: Map<string, DelegationTurn>;
  readonly runtimeSessionId: string;
  readonly logicalSession: DelegationSession;
  readonly previous: ArchivedDelegationTranscript<WebProviderId> | undefined;
  reused: boolean;
  dirty: boolean;
}

interface ActiveTurnState {
  readonly logicalSessionId: string;
  readonly runtimeSessionId: string;
  readonly turnId: string;
  readonly prompt: string;
  readonly progress: SessionProgress;
  readonly settledWake: AbortController;
  readonly completedOperations: Map<string, { readonly fingerprint: string; readonly status: "accepted" | "queued" }>;
  readonly unknownOperations: Set<string>;
  readonly unknownFingerprints: Set<string>;
  settled: boolean;
  latestResult: WebDelegationAskResult;
  tail: Promise<void>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function steeringFingerprint(instruction: string): string {
  return createHash("sha256").update(instruction, "utf8").digest("hex");
}

function preserveSteeringMetadata(existing: DelegationTurn | undefined, observed: DelegationTurn): DelegationTurn {
  if (!existing) return observed;
  const steeringInputBytes = Math.max(existing.steeringInputBytes ?? 0, observed.steeringInputBytes ?? 0);
  const steeringCount = Math.max(existing.steeringCount ?? 0, observed.steeringCount ?? 0);
  const lastSteeringId = observed.lastSteeringId ?? existing.lastSteeringId;
  const lastSteeringFingerprint = observed.lastSteeringFingerprint ?? existing.lastSteeringFingerprint;
  const lastSteeringStatus = observed.lastSteeringStatus ?? existing.lastSteeringStatus;
  const lastSteeringError = observed.lastSteeringError !== undefined ? observed.lastSteeringError
    : observed.lastSteeringStatus === undefined ? existing.lastSteeringError : undefined;
  const lastSteeredAt = observed.lastSteeredAt ?? existing.lastSteeredAt;
  return {
    ...observed,
    ...(existing.steeringProofs ? { steeringProofs: existing.steeringProofs } : {}),
    ...(steeringInputBytes > 0 ? { steeringInputBytes } : {}),
    ...(steeringCount > 0 ? { steeringCount } : {}),
    ...(lastSteeringId !== undefined ? { lastSteeringId } : {}),
    ...(lastSteeringFingerprint !== undefined ? { lastSteeringFingerprint } : {}),
    ...(lastSteeringStatus !== undefined ? { lastSteeringStatus } : {}),
    ...(lastSteeringError !== undefined ? { lastSteeringError } : {}),
    ...(lastSteeredAt !== undefined ? { lastSteeredAt } : {}),
  };
}

function isContextLimitTurn(turn: DelegationTurn): boolean {
  return turn.code === "context_limit" || turn.failure?.code === "context_limit";
}

function providerRotationReason(code: DelegationFailure["code"] | undefined): MeasuredRotationReason | undefined {
  return code === "context_limit" ? "provider_context_limit"
    : code === "conversation_unavailable" ? "conversation_unavailable" : undefined;
}

function buildWebContext(session: DelegationSession, turn: DelegationTurn, reused: boolean): WebDelegationContextSummary | undefined {
  const failureReason = providerRotationReason(turn.failure?.code ?? turn.code);
  const rotated = session.predecessorSessionId !== undefined;
  if (!failureReason && !rotated) return undefined;
  const rotationReason = (rotated ? session.rotationReason : failureReason) ?? null;
  return Object.freeze({
    reused: rotated ? false : reused,
    rotated,
    requiresAttention: !!failureReason || (rotated && session.rotationReason !== "caller_requested"),
    rotationReason,
    ...(session.predecessorSessionId !== undefined ? { previousSessionId: session.predecessorSessionId } : {}),
    sessionId: session.id,
  });
}

function normalizeTurn(turn: DelegationTurn): DelegationTurn {
  if (turn.status !== "failed") return turn.submissionState ? turn : { ...turn, submissionState: "submitted" };
  const failure = turn.failure ?? classifyDelegationFailure({ ...(turn.error !== undefined ? { detail: turn.error } : {}),
    submissionState: turn.submissionState ?? "submitted",
    ...(turn.remainingPercent !== undefined ? { remainingPercent: turn.remainingPercent } : {}),
    ...(turn.resetAt !== undefined ? { resetAt: turn.resetAt } : {}) });
  return { ...turn, ...failure, failure };
}

function failureResultFields(turn: DelegationTurn) {
  if (!turn.failure) return turn.error !== undefined ? { error: turn.error } : {};
  const fallback = turn.fallback ?? turn.failure.fallback;
  return { ...turn.failure, failure: turn.failure, ...(turn.error !== undefined ? { error: turn.error } : {}),
    ...(fallback ? { fallback } : {}) };
}

/** Owns the submit/observe/archive sequence. Provider-specific browser behavior stays behind the manager. */
export class WebDelegationOrchestrator {
  private readonly manager: WebDelegationManager;
  private readonly config: WebDelegationConfig;
  private readonly archive: Pick<FileTranscriptArchive, "save" | "read" | "list" | "release">;
  private readonly profileSlot: number;
  private readonly pollIntervalMs: number;
  private readonly eventDriven: boolean;
  private readonly onSessionOwner: WebDelegationOrchestratorOptions["onSessionOwner"];
  private readonly onSubmittedTurn: WebDelegationOrchestratorOptions["onSubmittedTurn"];
  private readonly onActiveTurn: WebDelegationOrchestratorOptions["onActiveTurn"];
  private readonly onRunningTurn: WebDelegationOrchestratorOptions["onRunningTurn"];
  private readonly progress = new Map<string, SessionProgress>();
  private readonly runtimeSessions = new Map<string, string>();
  private readonly busySessions = new Set<string>();
  private readonly openingConversations = new Set<string>();
  private readonly activeTurns = new Map<string, ActiveTurnState>();

  constructor(options: WebDelegationOrchestratorOptions) {
    this.manager = options.manager;
    this.config = options.config ?? DEFAULT_WEB_DELEGATION_CONFIG;
    this.archive = options.archive ?? new FileTranscriptArchive();
    this.profileSlot = options.profileSlot ?? 1;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.eventDriven = options.eventDriven ?? false;
    this.onSessionOwner = options.onSessionOwner;
    this.onSubmittedTurn = options.onSubmittedTurn;
    this.onActiveTurn = options.onActiveTurn;
    this.onRunningTurn = options.onRunningTurn;
    if (!Number.isSafeInteger(this.profileSlot) || this.profileSlot < 1 || this.profileSlot > 99) {
      throw new Error("web delegation profile slot must be an integer from 1 to 99");
    }
    if (!Number.isSafeInteger(this.pollIntervalMs) || this.pollIntervalMs < 1) {
      throw new Error("web delegation observation interval must be a positive integer");
    }
  }

  async listModels(input: WebDelegationScope = {}): Promise<readonly ProviderModel[]> {
    return this.manager.discoverModels(this.scope(input));
  }

  listTranscripts(input: { readonly providerId?: ArchivedWebProviderId; readonly limit?: number } = {}): readonly ArchivedDelegationTranscript[] {
    const limit = input.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Transcript limit must be a positive integer");
    return this.archive.list().filter(record => input.providerId === undefined || record.session.providerId === input.providerId).slice(0, limit);
  }

  readTranscript(sessionId: string, providerId?: ArchivedWebProviderId): ArchivedDelegationTranscript | undefined {
    const record = this.archive.read(sessionId);
    return record && (providerId === undefined || record.session.providerId === providerId) ? record : undefined;
  }

  async ask(input: WebDelegationAskInput): Promise<WebDelegationAskResult> {
    validateNewReason(input.callerReasonNote, (input.sessionId !== undefined || input.conversationId !== undefined) && !input.rotate);
    return this.askInternal(input);
  }

  private async askInternal(
    input: WebDelegationAskInput,
    autoRotationReason?: MeasuredRotationReason,
    autoRotatePredecessor?: DelegationSession,
  ): Promise<WebDelegationAskResult> {
    if (!input.prompt.trim()) throw new Error("delegation prompt must be non-empty");
    if (input.sessionId !== undefined && !input.sessionId.trim()) throw new Error("delegation session id must be non-empty");
    if (input.conversationId !== undefined && !input.conversationId.trim()) throw new Error("delegation conversation id must be non-empty");
    input.signal?.throwIfAborted();

    if (input.rotate && input.sessionId === undefined) throw new Error("--rotate requires --session");
    if (input.replacesSessionId !== undefined) {
      if (!input.replacesSessionId.trim()) throw new Error("replacesSessionId must be non-empty");
      if (input.sessionId !== undefined || input.rotate || input.conversationId !== undefined) {
        throw new Error("--replaces can only be used when starting a new saved conversation");
      }
      const replaced = this.archive.read(input.replacesSessionId);
      if (!replaced) throw new Error("Unknown delegation session: " + input.replacesSessionId);
      if (replaced.session.ownership !== "created" || replaced.session.remoteDeletedAt) throw new Error("--replaces requires a non-deleted Tela-created session");
    }
    const known = input.sessionId === undefined ? undefined
      : this.manager.getSession(this.runtimeSessions.get(input.sessionId) ?? input.sessionId);
    let session = known?.status === "ready" ? this.manager.getSessionSnapshot(known.id) : undefined;
    const saved = input.sessionId !== undefined ? this.archive.read(input.sessionId) : undefined;
    let archived = saved && requireActiveWebRecord(saved);
    if (input.sessionId !== undefined && !session && !archived && !autoRotatePredecessor) {
      throw new WebAskRefusal("unknown_session", "Unknown delegation session: " + input.sessionId, "session_lookup");
    }
    let owner = archived?.session ?? session ?? autoRotatePredecessor;
    const scope = this.scope(input, owner);
    if (owner && input.conversationId !== undefined && input.conversationId !== owner.conversationId) {
      throw new WebAskRefusal("target_mismatch", "Requested conversation does not match the session owner", "session_admission");
    }
    if (session && this.busySessions.has(session.id)) throw new WebAskRefusal("session_busy", "Delegation session already has an active request", "session_admission");
    if (session && this.progress.get(session.id)?.dirty) throw new WebAskRefusal("transcript_unsaved", "Session transcript is not saved; observe the previous turn to retry persistence", "session_admission");
    if (archived?.turns.some(unresolvedDelegationTurn)) throw new WebAskRefusal("unresolved_turn", "Archived session has an unresolved turn; recover that turn before submitting again", "session_admission");
    if (input.rotate && session && (this.busySessions.has(session.id)
      || [...(this.progress.get(session.id)?.turns.values() ?? [])].some(unresolvedDelegationTurn))) {
      throw new WebAskRefusal("unresolved_turn", "Conversation has an unresolved or active request; cannot rotate", "session_admission");
    }
    if (!input.rotate && owner?.status === "closed" && !owner.remoteDeletedAt) throw new WebAskRefusal("session_closed", "Delegation conversation is closed", "session_admission");
    const predecessor = input.rotate ? owner : undefined;
    const rotationReason = autoRotationReason ?? (predecessor
      ? measuredRotationReason(this.policy(predecessor, archived?.turns ?? [], false, input.prompt)) : undefined);
    if (input.rotate) { session = undefined; archived = undefined; }
    const conversationId = input.rotate ? undefined : owner?.conversationId ?? input.conversationId;
    const conversationUrl = input.rotate ? undefined : owner?.conversationUrl;
    if (archived && !conversationId && !conversationUrl) throw new WebAskRefusal("conversation_unavailable", "Archived session has no proven conversation to reopen", "session_admission");

    const sameScope = (candidate: DelegationSession<ArchivedWebProviderId>) => candidate.providerId === scope.providerId
      && candidate.mode === scope.mode && candidate.profileSlot === scope.profileSlot;
    if (!session && conversationId !== undefined) {
      const candidates = this.manager.listSessions().filter(candidate => candidate.status === "ready" && sameScope(candidate))
        .map(candidate => this.manager.getSessionSnapshot(candidate.id)).filter(candidate => candidate.conversationId === conversationId);
      if (candidates.length > 1) throw new WebAskRefusal("unknown_session", "Multiple owned sessions refer to this conversation; choose a session id", "session_lookup");
      session = candidates[0];
      if (session && this.busySessions.has(session.id)) throw new WebAskRefusal("session_busy", "Delegation session already has an active request", "session_admission");
      const records = this.archive.list().filter((record): record is ArchivedDelegationTranscript<WebProviderId> => sameScope(record.session) && record.session.conversationId === conversationId);
      if (records.some(record => record.turns.some(unresolvedDelegationTurn))) {
        throw new WebAskRefusal("unresolved_turn", "Conversation has an unresolved archived turn; recover that turn before submitting again", "session_admission");
      }
      if (!archived && records.length === 1) archived = records[0];
      if (!archived && records.length > 1) throw new WebAskRefusal("unknown_session", "Multiple archived sessions refer to this conversation; choose a session id", "session_lookup");
      if (archived?.session.status === "closed" && !archived.session.remoteDeletedAt) throw new WebAskRefusal("session_closed", "Delegation conversation is closed", "session_admission");
      owner ??= archived?.session;
    }
    // A fresh request for a known, settled conversation can rotate before any
    // provider send. Never use an unresolved intent or an unknown conversation
    // as a context estimate, and never rotate more than once per request.
    if (!input.rotate && archived && archived.session.kind === "saved") {
      const reason = measuredRotationReason(this.policy(archived.session, archived.turns, true, input.prompt));
      if (reason) {
        const { conversationId: _dropConversationId, ...restInput } = input;
        return this.askInternal({ ...restInput, sessionId: archived.session.id, rotate: true }, reason, archived.session);
      }
    }

    const openingKey = !session && (conversationId !== undefined || conversationUrl !== undefined)
      ? JSON.stringify([scope.providerId, scope.mode, scope.profileSlot, conversationId ?? conversationUrl]) : undefined;
    if (openingKey !== undefined) {
      if (this.openingConversations.has(openingKey)) throw new WebAskRefusal("session_busy", "Conversation already has an opening request", "session_admission");
      this.openingConversations.add(openingKey);
    }
    let lockedSessionId: string | undefined;
    let createdSessionId: string | undefined;
    let submissionStarted = false;
    let autoRotateFrom: { session: DelegationSession; reason: MeasuredRotationReason } | undefined;
    let finalResult: WebDelegationAskResult | undefined;
    try {
      // A reopened conversation receives a fresh browser lease, never a new
      // logical archive identity. Rotation intentionally creates a new identity.
      if (!session) {
        // A saved Gemini route can expose an editable composer before its
        // history hydrates. The archive provides a lower bound, not a new
        // conversation identity or permission to clear drafts.
        const accepted = !input.rotate && scope.providerId === "gemini" && archived
          ? archived.turns.filter(turn => turn.submissionState === "submitted"
            || (turn.submissionState === undefined && turn.status === "completed"))
          : undefined;
        const minimumHistory = accepted && (accepted.length > 0 || (archived?.session.ownership === "created"
          && archived.turns.every(turn => turn.submissionState === "not_submitted")))
          ? { userCount: accepted.length, assistantCount: accepted.filter(turn => turn.status === "completed").length }
          : undefined;
        try {
          session = await this.manager.createSession({ ...scope,
            ...(minimumHistory ? { minimumHistory } : {}),
            ...(input.replaceDraft === true ? { replaceDraft: true } : {}),
            ...(conversationId !== undefined ? { conversationId } : {}),
            ...(conversationUrl !== undefined ? { conversationUrl } : {}),
            ...(owner?.accountFingerprint ? { expectedAccountFingerprint: owner.accountFingerprint } : {}) });
          createdSessionId = session.id;
        } catch (error) {
          if (input.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
          if (error instanceof DelegationProviderFailureError && error.failure.submissionState === "not_submitted"
            && !input.rotate && owner) {
            const preOpen = this.recordPreOpenFailure(owner, archived, input.prompt, error);
            const reason = providerRotationReason(error.failure.code);
            if (reason && !autoRotationReason && !preOpen.archiveError) {
              recordWebAskFailure(input, error.failure.code, "provider_open", "not_submitted");
              autoRotateFrom = { session: preOpen.session, reason };
            } else {
              finalResult = preOpen;
            }
          } else {
            if (error instanceof WebAskRefusal || isExistingDraftError(error)) throw error;
            if (error instanceof DelegationProviderFailureError) {
              throw new WebAskRefusal(error.failure.code, error.message, "provider_open", error.failure.submissionState, undefined, error.failure.humanAction);
            }
            throw new WebAskRefusal("provider_error", message(error), "provider_open");
          }
        }
      }
      if (finalResult || autoRotateFrom) {
        // Pre-open failure handled cleanly without submitting.
      } else {
      const activeSession = session!;
      if (owner?.accountFingerprint !== undefined && activeSession.accountFingerprint !== owner.accountFingerprint) {
        throw new WebAskRefusal("target_mismatch", "Current provider account does not match the conversation owner", "provider_open");
      }
      this.lockSession(activeSession.id);
      lockedSessionId = activeSession.id;
      const progress = this.sessionProgress(activeSession, archived, { kind: "saved",
        ownership: archived?.session.ownership ?? (archived ? "unknown" : conversationId || conversationUrl ? "adopted" : "created"),
        ...(predecessor ? { predecessorSessionId: predecessor.id,
          rotationReason: rotationReason ?? "caller_requested" } : {}),
        ...(input.replacesSessionId !== undefined ? { replacesSessionId: input.replacesSessionId } : {}),
        ...(input.callerReasonNote !== undefined ? { callerReasonNote: input.callerReasonNote } : {}),
        ...(input.project !== undefined ? { project: input.project } : {}),
      });
      progress.reused = !input.rotate && (owner !== undefined || conversationId !== undefined || conversationUrl !== undefined);
      if ([...progress.turns.values()].some(unresolvedDelegationTurn)) throw new WebAskRefusal("unresolved_turn", "Session has an unresolved turn; observe that turn instead of submitting again", "session_admission");
      if (progress.dirty) throw new WebAskRefusal("transcript_unsaved", "Session transcript is not saved; observe the previous turn to retry persistence", "session_admission");
      input.signal?.throwIfAborted();

      // Inspect the exact reopened lease before persisting or sending a new
      // intent. A positive continuation releases only this unchanged archive
      // snapshot; lack of proof never authorizes release or remote deletion.
      if (progress.reused && archived?.session.ownership === "created" && archived.session.ownershipReceipt
        && await this.manager.inspectConversation(activeSession.id, archived) === "user_continued") {
        input.signal?.throwIfAborted();
        this.archive.release(archived);
        await this.manager.closeSession(activeSession.id);
        this.runtimeSessions.delete(archived.session.id);
        this.progress.delete(activeSession.id);
        createdSessionId = undefined;
        throw new WebAskRefusal("ownership_released", "Conversation was continued outside Tela; ownership released. No prompt was sent", "session_admission");
      }
      input.signal?.throwIfAborted();

      // Persist intent before entering a provider's submit method. A crash
      // before a receipt must never authorize resending to this conversation.
      const intentAt = new Date().toISOString();
      const intent: DelegationTurn = { id: "intent:" + randomUUID(), sessionId: progress.logicalSession.id,
        prompt: input.prompt, status: "running", submissionState: "unconfirmed",
        createdAt: intentAt, updatedAt: intentAt };
      const intentResult = this.record(activeSession, progress, intent);
      if (intentResult.archiveError) {
        progress.turns.delete(intent.id);
        progress.dirty = false;
        throw new WebAskRefusal("transcript_unsaved", "Submission intent could not be saved; no prompt was sent: " + intentResult.archiveError, "archive");
      }
      let turn: DelegationTurn;
      try {
        submissionStarted = true;
        turn = await this.manager.submitTurn(activeSession.id, { prompt: input.prompt,
          ...(input.replaceDraft === true ? { replaceDraft: true } : {}),
        });
        if (turn.prompt !== input.prompt || progress.turns.has(turn.id)) {
          throw new Error("Provider did not return a new turn with the exact submitted prompt");
        }
      } catch (error) {
        // Only an explicit adapter receipt can prove that the send did not happen.
        // A generic throw after entering submit remains unconfirmed and is never replayed.
        const now = new Date().toISOString();
        const detail = message(error);
        const failure = error instanceof DelegationProviderFailureError ? error.failure
          : classifyDelegationFailure({ detail, submissionState: isExistingDraftError(error) ? "not_submitted" : "unconfirmed" });
        turn = { id: failure.submissionState === "unconfirmed" ? "unconfirmed:" + randomUUID() : "failed:" + randomUUID(),
          sessionId: activeSession.id, status: "failed", prompt: input.prompt,
          error: failure.submissionState === "unconfirmed" ? "Submission outcome unconfirmed: " + detail : detail,
          ...failure, failure, createdAt: now, updatedAt: now,
          ...(failure.submissionState === "not_submitted" ? { completedAt: now } : {}) };
      }
      progress.turns.delete(intent.id);
      const result = this.record(activeSession, progress, turn);
      const settled = turn.status === "running" ? await this.waitForBoundary(result, progress, input.signal) : result;
      const reason = providerRotationReason(settled.turn.failure?.code ?? settled.turn.code);
      if (settled.turn.status === "failed" && reason && !settled.archiveError
        && settled.turn.failure?.submissionState === "not_submitted"
        && progress.reused && !autoRotationReason) {
        recordWebAskFailure(input, settled.turn.failure.code, "provider_submit", "not_submitted");
        autoRotateFrom = { session: settled.session, reason };
        if (createdSessionId !== undefined) {
          await this.manager.closeSession(createdSessionId);
          this.runtimeSessions.delete(settled.session.id);
          this.progress.delete(createdSessionId);
        }
      } else {
        finalResult = await this.applyFailurePolicy(settled, progress, createdSessionId !== undefined
          && input.sessionId === undefined && input.conversationId === undefined, input.signal);
      }
      }
    } catch (error) {
      if (createdSessionId !== undefined && !submissionStarted) {
        await this.manager.closeSession(createdSessionId);
        const logical = this.progress.get(createdSessionId)?.logicalSession.id;
        if (logical !== undefined) this.runtimeSessions.delete(logical);
        this.progress.delete(createdSessionId);
      }
      throw error;
    } finally {
      if (lockedSessionId !== undefined) this.busySessions.delete(lockedSessionId);
      if (openingKey !== undefined) this.openingConversations.delete(openingKey);
    }
    if (autoRotateFrom) {
      const { conversationId: _dropConversationId, ...restInput } = input;
      return this.askInternal({
        ...restInput,
        sessionId: autoRotateFrom.session.id,
        rotate: true,
      }, autoRotateFrom.reason, autoRotateFrom.session);
    }
    return finalResult!;
  }

  /** Resume observing the exact live turn after approval or an interrupted wait, without resubmission. */
  async waitForTurn(sessionId: string, turnId: string, signal?: AbortSignal): Promise<WebDelegationAskResult> {
    const runtimeSessionId = this.runtimeSessions.get(sessionId) ?? sessionId;
    const session = this.manager.getSessionSnapshot(runtimeSessionId);
    if (session.status !== "ready") throw new Error("Delegation session is not open");
    if (session.profileSlot !== this.profileSlot) throw new WebAskRefusal("target_mismatch", "Web delegation manager is bound to a different profile slot", "session_admission");
    this.lockSession(runtimeSessionId);
    try {
      const progress = this.sessionProgress(session);
      const turn = progress.turns.get(turnId);
      if (!turn) throw new Error("Turn is not owned by this delegation session");
      const result = this.record(session, progress, turn);
      if (turn.status === "waiting_approval" || turn.status === "running") {
        return await this.applyFailurePolicy(await this.waitForBoundary(result, progress, signal), progress, false, signal);
      }
      return await this.applyFailurePolicy(result, progress, false, signal);
    } finally { this.busySessions.delete(runtimeSessionId); }
  }

  /** Steer an exact currently-running turn on its live session lease, serialized with observation. */
  async steerTurn(sessionId: string, turnId: string, instruction: string, operationId: string = randomUUID()): Promise<WebDelegationSteerResult> {
    const active = [...this.activeTurns.values()].find(candidate =>
      candidate.turnId === turnId && (candidate.logicalSessionId === sessionId || candidate.runtimeSessionId === sessionId));
    if (!active) {
      throw new CliRefusalError("No active live turn is running for this session; steering was not submitted");
    }
    return this.steerActiveTurn(active, { instruction, operationId });
  }

  private async withTurnOperation<T>(active: ActiveTurnState, action: () => Promise<T>): Promise<T> {
    const previous = active.tail;
    let release!: () => void;
    active.tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await action(); }
    finally { release(); }
  }

  private buildSteerResult(
    session: DelegationSession,
    turn: DelegationTurn,
    steeringStatus: DelegationSteeringOutcome,
    archiveError?: string,
  ): WebDelegationSteerResult {
    const submissionState: DelegationSubmissionState = steeringStatus === "accepted" || steeringStatus === "queued"
      ? "submitted"
      : steeringStatus === "not_submitted" ? "not_submitted" : "unconfirmed";
    return Object.freeze({
      sessionId: session.id,
      turnId: turn.id,
      providerId: session.providerId,
      mode: session.mode,
      profileSlot: session.profileSlot,
      status: turn.status,
      confirmed: steeringStatus === "accepted" || steeringStatus === "queued",
      submissionState,
      steeringStatus,
      lastSteeringStatus: steeringStatus,
      ...((steeringStatus === "unknown" || steeringStatus === "not_submitted") && turn.lastSteeringError !== undefined
        ? { lastSteeringError: turn.lastSteeringError } : {}),
      steeringCount: turn.steeringCount ?? 0,
      steeringInputBytes: turn.steeringInputBytes ?? 0,
      updatedAt: turn.updatedAt,
      ...(session.conversationId !== undefined ? { conversationId: session.conversationId } : {}),
      ...(session.conversationUrl !== undefined ? { conversationUrl: session.conversationUrl } : {}),
      ...(archiveError !== undefined ? { archiveError } : {}),
    });
  }

  private async steerActiveTurn(active: ActiveTurnState, input: WebDelegationSteerInput): Promise<WebDelegationSteerResult> {
    if (!input.instruction.trim()) throw new CliRefusalError("Pass the steering instruction on standard input");
    if (!input.operationId.trim()) throw new CliRefusalError("Steering operation id must be non-empty");
    return this.withTurnOperation(active, async () => {
      if (active.settled) {
        throw new CliRefusalError("Delegation turn is no longer running; steering was not submitted");
      }
      const runtimeSession = this.manager.getSessionSnapshot(active.runtimeSessionId);
      if (runtimeSession.status !== "ready") {
        active.settled = true;
        throw new CliRefusalError("Delegation session is no longer open; steering was not submitted");
      }
      if (!this.manager.supportsSteerTurn(active.runtimeSessionId)) {
        throw new CliRefusalError(`${runtimeSession.providerId} (${runtimeSession.mode}) does not support live turn steering`);
      }
      const fingerprint = steeringFingerprint(input.instruction);
      const prior = active.progress.turns.get(active.turnId);
      if (!prior || prior.prompt !== active.prompt) {
        throw new CliRefusalError("Active turn is no longer owned by this session; steering was not submitted");
      }
      if (prior.lastSteeringStatus === "pending") {
        throw new CliRefusalError("A steering instruction is already in progress or its outcome is uncertain; instruction was not resent");
      }
      const priorCompleted = active.completedOperations.get(input.operationId);
      if (priorCompleted) {
        if (priorCompleted.fingerprint !== fingerprint) {
          throw new CliRefusalError("Steering operation id is already bound to a different instruction");
        }
        return this.buildSteerResult(active.latestResult.session, prior, priorCompleted.status);
      }
      if (prior.lastSteeringId === input.operationId) {
        if (prior.lastSteeringFingerprint !== fingerprint) {
          throw new CliRefusalError("Steering operation id is already bound to a different instruction");
        }
        if (prior.lastSteeringStatus === "accepted" || prior.lastSteeringStatus === "queued") {
          return this.buildSteerResult(active.latestResult.session, prior, prior.lastSteeringStatus);
        }
        if (prior.lastSteeringStatus === "unknown") {
          throw new CliRefusalError("Steering outcome is uncertain; instruction was not resent");
        }
      }
      if (active.unknownOperations.has(input.operationId)
        || active.unknownFingerprints.has(fingerprint)
        || (prior.lastSteeringFingerprint === fingerprint && prior.lastSteeringStatus === "unknown")) {
        throw new CliRefusalError("Steering outcome is uncertain; instruction was not resent");
      }
      const observedRaw = await this.manager.observeTurn(active.runtimeSessionId, active.turnId);
      if (!observedRaw || observedRaw.prompt !== active.prompt) {
        throw new CliRefusalError("Provider could not observe the exact active turn; steering was not submitted");
      }
      const current = normalizeTurn({ ...preserveSteeringMetadata(prior, observedRaw), sessionId: active.progress.logicalSession.id });
      if (current.status !== "running") {
        active.settled = true;
        active.latestResult = this.record(active.latestResult.session, active.progress, current);
        active.settledWake.abort();
        throw new CliRefusalError(`Delegation turn can only be steered while it is running (current status: ${current.status})`);
      }
      const steeredAt = new Date().toISOString();
      const { lastSteeringError: _previousSteeringError, ...baseTurn } = current;
      const pendingTurn: DelegationTurn = {
        ...baseTurn,
        lastSteeringId: input.operationId,
        lastSteeringFingerprint: fingerprint,
        lastSteeringStatus: "pending",
        lastSteeredAt: steeredAt,
        updatedAt: steeredAt,
      };
      const pendingSaved = this.record(active.latestResult.session, active.progress, pendingTurn);
      if (pendingSaved.archiveError) {
        active.progress.turns.set(active.turnId, current);
        active.progress.dirty = false;
        throw new CliRefusalError("Steering state could not be saved; instruction was not sent: " + pendingSaved.archiveError);
      }
      active.latestResult = pendingSaved;
      let outcome: DelegationSteeringResult;
      try {
        outcome = await this.manager.steerTurn(active.runtimeSessionId, active.turnId, input.instruction, input.operationId);
      } catch (error) {
        const detail = message(error);
        outcome = isExistingDraftError(error)
          || (error instanceof DelegationProviderFailureError && error.failure.submissionState === "not_submitted")
          ? { status: "not_submitted", error: detail }
          : { status: "unknown", error: detail };
      }
      const applied = outcome.status === "accepted" || outcome.status === "queued";
      if (applied) {
        active.completedOperations.set(input.operationId, { fingerprint, status: outcome.status as "accepted" | "queued" });
      } else if (outcome.status === "unknown") {
        active.unknownOperations.add(input.operationId);
        active.unknownFingerprints.add(fingerprint);
      }
      const steeringCount = (current.steeringCount ?? 0) + (applied ? 1 : 0);
      const steeringInputBytes = (current.steeringInputBytes ?? 0) + (applied ? Buffer.byteLength(input.instruction, "utf8") : 0);
      const finishedAt = new Date().toISOString();
      const updatedTurn: DelegationTurn = {
        ...pendingTurn,
        ...(applied ? { steeringProofs: [...(current.steeringProofs ?? []), steeringProof(input.instruction)] } : {}),
        ...(steeringCount > 0 ? { steeringCount } : {}),
        ...(steeringInputBytes > 0 ? { steeringInputBytes } : {}),
        lastSteeringStatus: outcome.status,
        ...(outcome.error !== undefined ? { lastSteeringError: outcome.error } : {}),
        updatedAt: finishedAt,
      };
      const saved = this.record(active.latestResult.session, active.progress, updatedTurn);
      active.latestResult = saved;
      return this.buildSteerResult(saved.session, saved.turn, outcome.status, saved.archiveError);
    });
  }

  private scope(input: WebDelegationScope, owner?: DelegationSession) {
    if (owner && (input.providerId !== undefined && input.providerId !== owner.providerId
      || input.mode !== undefined && input.mode !== owner.mode
      || input.profileSlot !== undefined && input.profileSlot !== owner.profileSlot)) {
      throw new WebAskRefusal("target_mismatch", "Requested provider, mode or profile does not match the session owner", "session_admission");
    }
    const providerId = owner?.providerId ?? input.providerId;
    const mode = owner?.mode ?? input.mode;
    const profileSlot = owner?.profileSlot ?? input.profileSlot ?? this.profileSlot;
    if (profileSlot !== this.profileSlot) throw new WebAskRefusal("target_mismatch", "Web delegation manager is bound to a different profile slot", "session_admission");
    return { ...resolveWebDelegationTarget(this.config, {
      ...(providerId !== undefined ? { providerId } : {}), ...(mode !== undefined ? { mode } : {}), profileSlot,
    }), profileSlot };
  }

  private policy(session: DelegationSession, turns: readonly DelegationTurn[], reused: boolean, prompt = "") {
    const bytes = this.config.providers[session.providerId].contextBudgetBytes;
    return conversationPolicy(session, turns, reused, this.config.conversationPolicy.idleDays, Date.now(),
      bytes === undefined ? undefined : { bytes, nextPromptBytes: Buffer.byteLength(prompt, "utf8") });
  }

  private lockSession(sessionId: string): void {
    if (this.busySessions.has(sessionId)) throw new WebAskRefusal("session_busy", "Delegation session already has an active request", "session_admission");
    this.busySessions.add(sessionId);
  }

  private sessionProgress(session: DelegationSession, previous?: ArchivedDelegationTranscript<WebProviderId>,
    options: Pick<DelegationSession, "kind" | "ownership" | "predecessorSessionId" | "rotationReason" | "replacesSessionId" | "callerReasonNote" | "project"> = {}): SessionProgress {
    let progress = this.progress.get(session.id);
    if (!progress) {
      const saved = previous ?? this.archive.read(session.id);
      const archived = saved && requireActiveWebRecord(saved);
      if (archived && (archived.session.providerId !== session.providerId || archived.session.mode !== session.mode
        || archived.session.profileSlot !== session.profileSlot
        || archived.session.conversationId !== undefined && archived.session.conversationId !== session.conversationId
        || archived.session.accountFingerprint !== undefined && archived.session.accountFingerprint !== session.accountFingerprint)) {
        throw new WebAskRefusal("target_mismatch", "Archived transcript has mismatched session ownership", "session_admission");
      }
      const logicalSession: DelegationSession = { ...session, ...options, ...archived?.session,
        kind: options.kind ?? archived?.session.kind ?? session.kind ?? "saved",
        ownership: archived?.session.ownership ?? options.ownership ?? "unknown",
        ...(session.accountFingerprint !== undefined ? { accountFingerprint: session.accountFingerprint } : {}) };
      this.onSessionOwner?.(logicalSession);
      const turns = archived?.turns ?? this.manager.getTranscriptSnapshot(session.id)?.turns ?? [];
      progress = { turns: new Map(turns.map(turn => [turn.id, turn])), logicalSession,
        runtimeSessionId: session.id, previous: archived, reused: !!archived, dirty: false };
      this.progress.set(session.id, progress);
      this.runtimeSessions.set(logicalSession.id, session.id);
    }
    return progress;
  }

  private recordPreOpenFailure(
    owner: DelegationSession,
    previous: ArchivedDelegationTranscript<WebProviderId> | undefined,
    prompt: string,
    error: DelegationProviderFailureError,
  ): WebDelegationAskResult {
    const now = new Date().toISOString();
    const turn: DelegationTurn = Object.freeze({
      id: "failed:" + randomUUID(),
      sessionId: owner.id,
      status: "failed",
      prompt,
      error: error.message,
      ...error.failure,
      failure: error.failure,
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    const turns = [...(previous?.turns ?? []), turn];
    const usage = cumulativeConversationUsage(turns, previous);
    const isContextLimit = isContextLimitTurn(turn);
    let session: DelegationSession = {
      ...owner,
      updatedAt: now,
      lastActivityAt: now,
      usage,
      contextLimitObserved: isContextLimit || owner.contextLimitObserved === true,
      ...(error.failure.code === "conversation_unavailable" || owner.conversationUnavailableObserved
        ? { conversationUnavailableObserved: true } : {}),
      ...(isContextLimit ? {
        contextLimitUsage: { ...usage, observedAt: now, submissionState: error.failure.submissionState },
      } : owner.contextLimitUsage ? { contextLimitUsage: owner.contextLimitUsage } : {}),
    };
    const build = () => {
      const webContext = buildWebContext(session, turn, true);
      return {
        session,
        turn,
        ...(session.predecessorSessionId !== undefined ? { previousSessionId: session.predecessorSessionId } : {}),
        ...(webContext ? { webContext } : {}),
        conversationPolicy: this.policy(session, turns, true),
        ...failureResultFields(turn),
      };
    };
    try {
      const transcript = this.archive.save({
        session,
        turns,
        ...(previous?.model ? { model: previous.model } : {}),
        ...(previous?.reasoningEffort !== undefined ? { reasoningEffort: previous.reasoningEffort } : {}),
      });
      session = transcript.session;
      return { ...build(), transcript };
    } catch (archiveError) {
      return { ...build(), archiveError: message(archiveError) };
    }
  }

  private record(session: DelegationSession, progress: SessionProgress, turn: DelegationTurn): WebDelegationAskResult {
    turn = normalizeTurn({ ...turn, sessionId: progress.logicalSession.id });
    progress.turns.set(turn.id, turn);
    const turns = [...progress.turns.values()];
    const base = progress.logicalSession;
    const usage = cumulativeConversationUsage(turns, progress.previous);
    const isContextLimit = isContextLimitTurn(turn);
    // Return and persist the logical ID; only manager/provider calls use the
    // runtime ID, including the approval and observation paths.
    session = { ...base, updatedAt: turn.updatedAt, lastActivityAt: turn.updatedAt,
      usage,
      contextLimitObserved: isContextLimit
        || (base.contextLimitObserved === true && turn.submissionState !== "submitted"),
      ...(providerRotationReason(turn.failure?.code ?? turn.code) === "conversation_unavailable" || base.conversationUnavailableObserved
        ? { conversationUnavailableObserved: true } : {}),
      ...(isContextLimit ? {
        contextLimitUsage: {
          ...usage,
          observedAt: turn.updatedAt,
          submissionState: turn.failure?.submissionState ?? turn.submissionState ?? "submitted",
        },
      } : base.contextLimitUsage ? { contextLimitUsage: base.contextLimitUsage } : {}) };
    const result = () => {
      const webContext = buildWebContext(session, turn, progress.reused);
      return { session, turn,
        ...(progress.runtimeSessionId !== session.id ? { runtimeSessionId: progress.runtimeSessionId } : {}),
        ...(session.predecessorSessionId !== undefined ? { previousSessionId: session.predecessorSessionId } : {}),
        ...(webContext ? { webContext } : {}),
        conversationPolicy: this.policy(session, turns, progress.reused),
        ...failureResultFields(turn) };
    };
    let saved: WebDelegationAskResult;
    try {
      const current = this.manager.getSessionSnapshot(progress.runtimeSessionId);
      session = { ...session, ...(current.conversationId !== undefined ? { conversationId: current.conversationId } : {}),
        ...(current.conversationUrl !== undefined ? { conversationUrl: current.conversationUrl } : {}),
        ...(current.accountFingerprint !== undefined ? { accountFingerprint: current.accountFingerprint } : {}) };
      this.onSessionOwner?.(session);
      const metadata = this.manager.getTranscriptSnapshot(progress.runtimeSessionId);
      const model = metadata?.model ?? progress.previous?.model;
      const reasoningEffort = metadata?.reasoningEffort ?? progress.previous?.reasoningEffort;
      const transcript = this.archive.save({ session, turns, ...(model ? { model } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) });
      session = transcript.session;
      progress.dirty = false;
      saved = { ...result(), transcript };
    } catch (error) {
      progress.dirty = true;
      saved = { ...result(), archiveError: message(error) };
    }
    if (turn.submissionState === "submitted") this.onSubmittedTurn?.(saved);
    return saved;
  }

  private async applyFailurePolicy(result: WebDelegationAskResult, progress: SessionProgress,
    mayAssessAutomaticTransition: boolean, signal?: AbortSignal): Promise<WebDelegationAskResult> {
    const turn = normalizeTurn(result.turn);
    if (!turn.failure?.quotaExhausted) return result;
    const candidates: WebProviderId[] = [];
    for (const providerId of this.config.fallback.providers) {
      signal?.throwIfAborted();
      if (providerId === result.session.providerId || !this.config.providers[providerId].enabled
        || !this.manager.listProviders().includes(providerId)) continue;
      try {
        const models = await this.manager.discoverModels({ providerId, mode: this.config.providers[providerId].mode,
          profileSlot: this.profileSlot });
        if (models.some(model => model.available && !model.locked)) candidates.push(providerId);
      } catch { /* An unavailable provider is not an eligible candidate. */ }
    }
    const mode = this.config.fallback.mode;
    const action: DelegationFallback["action"] = mode === "ask-first"
      ? "user_approval_required"
      : turn.failure.submissionState !== "not_submitted" ? "blocked_by_submission"
        : !mayAssessAutomaticTransition ? "blocked_by_session_owner"
          : candidates.length ? "auto_failover_available" : "no_candidates";
    const fallback: DelegationFallback = Object.freeze({ mode, action, candidates: Object.freeze(candidates) });
    const failure: DelegationFailure = Object.freeze({ ...turn.failure, fallback });
    const updated: DelegationTurn = Object.freeze({ ...turn, ...failure, failure, fallback,
      updatedAt: new Date().toISOString() });
    const saved = this.record(result.session, progress, updated);
    return { ...saved, ...failure, failure, fallback };
  }

  private async waitForBoundary(initial: WebDelegationAskResult, progress: SessionProgress, signal?: AbortSignal): Promise<WebDelegationAskResult> {
    const activeKey = progress.logicalSession.id + "\0" + initial.turn.id;
    const active: ActiveTurnState = {
      logicalSessionId: progress.logicalSession.id,
      runtimeSessionId: progress.runtimeSessionId,
      turnId: initial.turn.id,
      prompt: initial.turn.prompt,
      progress,
      settledWake: new AbortController(),
      completedOperations: new Map(),
      unknownOperations: new Set(),
      unknownFingerprints: new Set(),
      settled: false,
      latestResult: initial,
      tail: Promise.resolve(),
    };
    let unregister: (() => void) | undefined;
    const registerActive = () => {
      if (this.activeTurns.has(activeKey)) return;
      this.activeTurns.set(activeKey, active);
      const detach = this.onActiveTurn?.({
        sessionId: progress.logicalSession.id,
        ...(progress.runtimeSessionId !== progress.logicalSession.id ? { runtimeSessionId: progress.runtimeSessionId } : {}),
        turnId: initial.turn.id,
        providerId: progress.logicalSession.providerId,
        mode: progress.logicalSession.mode,
        profileSlot: progress.logicalSession.profileSlot,
      }, input => this.steerActiveTurn(active, input), () => this.withTurnOperation(active, async () => {
        const prior = active.latestResult.turn;
        if (active.settled || prior.status !== "running" || prior.submissionState !== "submitted") {
          throw new CliRefusalError("No submitted live turn is available to cancel");
        }
        // A provider can lose its Stop control while the broker still owns the lease.
        // Always release the exact local turn, with separate evidence of a remote stop.
        let providerStopConfirmed = false;
        try {
          providerStopConfirmed = await this.manager.cancelTurn(active.runtimeSessionId, active.turnId);
        } catch { /* The result below reports that the provider stop is unconfirmed. */ }
        const now = new Date().toISOString();
        active.latestResult = this.record(active.latestResult.session, progress, {
          ...prior, status: "cancelled", updatedAt: now, completedAt: now,
          ...(!providerStopConfirmed ? { error: "Local observation cancelled; provider stop unconfirmed" } : {}),
        });
        active.settled = true;
        active.settledWake.abort();
        return { status: "cancelled", sessionId: progress.logicalSession.id, turnId: active.turnId, providerStopConfirmed,
          ...(active.latestResult.archiveError ? { archiveError: active.latestResult.archiveError } : {}) };
      }));
      if (typeof detach === "function") unregister = detach;
    };
    if (initial.turn.status === "running") registerActive();
    try {
      for (;;) {
        signal?.throwIfAborted();
        const step = await this.withTurnOperation(active, async () => {
          if (active.settled) return { done: true as const, result: active.latestResult };
          const revision = this.eventDriven ? await this.manager.turnRevision(progress.runtimeSessionId, active.turnId) : undefined;
          const observed = await this.manager.observeTurn(progress.runtimeSessionId, active.turnId);
          if (!observed || observed.prompt !== initial.turn.prompt) throw new Error("Provider could not observe the exact submitted turn");
          const turn = preserveSteeringMetadata(progress.turns.get(active.turnId), observed);
          // The provider can assign the conversation long before it answers. Save it then,
          // so an interrupted observation still leaves a conversation to recover or delete.
          const identified = active.latestResult.session.conversationId === undefined
            && this.manager.getSessionSnapshot(progress.runtimeSessionId).conversationId !== undefined;
          if (identified || turn.status !== active.latestResult.turn.status || turn.status !== "running") {
            active.latestResult = this.record(active.latestResult.session, progress, turn);
          } else {
            const current = normalizeTurn({ ...turn, sessionId: progress.logicalSession.id });
            progress.turns.set(current.id, current);
            active.latestResult = { ...active.latestResult, turn: current, ...failureResultFields(current) };
          }
          if (turn.status !== "running") {
            active.settled = true;
            return { done: true as const, result: active.latestResult };
          }
          registerActive();
          this.onRunningTurn?.(active.latestResult);
          return { done: false as const, revision, turnId: turn.id };
        });
        if (step.done) return step.result;
        const waitSignal = signal ? AbortSignal.any([signal, active.settledWake.signal]) : active.settledWake.signal;
        if (step.revision !== undefined) await this.manager.waitForTurnChange(progress.runtimeSessionId, step.turnId, step.revision, waitSignal);
        else await delay(this.pollIntervalMs, undefined, { signal: waitSignal }); // Snapshot-only injected fixtures.
      }
    } catch (error) {
      if (active.settledWake.signal.aborted && !signal?.aborted && active.settled) {
        return active.latestResult;
      }
      return await this.withTurnOperation(active, async () => {
        active.settled = true;
        const latestTurn = progress.turns.get(active.turnId) ?? active.latestResult.turn;
        return { ...this.record(active.latestResult.session, progress, latestTurn), observationError: message(error) };
      });
    } finally {
      unregister?.();
      await this.withTurnOperation(active, async () => { active.settled = true; });
      this.activeTurns.delete(activeKey);
    }
  }
}
