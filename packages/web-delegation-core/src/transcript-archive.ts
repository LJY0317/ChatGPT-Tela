import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PRODUCT_IDENTIFIERS, readTelaEnv } from "@tela/core";
import { isWebCallerReason, isWebCallerReasonNote } from "./caller-reason";
import type { ChatGptTurnRecovery, DelegationSession, DelegationTurn, ProviderModel, RemoteCleanupState } from "./index";
import { isWebProviderId, isWebExecutionMode } from "./config";
import {
  unresolvedDelegationTurn, hasRecoverableConversation, isAbandonedApprovalTurn, conversationUsage, conversationOwnershipReceipt,
  hasRemoteCleanupReceipt, isRemoteCleanupSupportedProvider, activeRemoteCleanup,
  MAX_CONVERSATION_AUTHOR_RECEIPTS, REMOTE_CLEANUP_MAX_UNPROVEN_ATTEMPTS, REMOTE_CLEANUP_UNPROVEN_DEFER_MS,
} from "./conversation-policy";
import { isDelegationFailure, isDelegationFallback, isDelegationFailureCode, isDelegationSubmissionState } from "./failure";

const ARCHIVE_OWNER = "tela-web-delegation-transcripts-v1";
const ARCHIVE_SCHEMA_VERSION = 1;
const ARCHIVE_FILE_PATTERN = /^transcript_[a-f0-9]{32}\.json$/;

export const DEFAULT_TRANSCRIPT_ARCHIVE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_TRANSCRIPT_ARCHIVE_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSION_BYTES = 2 * 1024 * 1024;
export const DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSIONS = 1000;
export const DEFAULT_TRANSCRIPT_ARCHIVE_MAX_TURNS = 256;
const RELEASED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface ArchivedDelegationTranscript {
  readonly owner: typeof ARCHIVE_OWNER;
  readonly schemaVersion: typeof ARCHIVE_SCHEMA_VERSION;
  readonly session: DelegationSession;
  readonly model?: ProviderModel;
  readonly reasoningEffort?: string;
  readonly turns: readonly DelegationTurn[];
  readonly archivedAt: string;
}

export interface SaveDelegationTranscriptInput {
  readonly session: DelegationSession;
  readonly turns: readonly DelegationTurn[];
  readonly model?: ProviderModel;
  readonly reasoningEffort?: string;
}

export interface TranscriptArchiveOptions {
  readonly directory?: string;
  readonly homeDirectory?: string;
  readonly platform?: NodeJS.Platform;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly maxAgeMs?: number;
  readonly maxBytes?: number;
  readonly maxSessionBytes?: number;
  readonly maxSessions?: number;
  readonly maxTurnsPerSession?: number;
  readonly now?: () => number;
}

interface ArchiveEntry {
  readonly fileName: string;
  readonly path: string;
  readonly bytes: number;
  readonly record: ArchivedDelegationTranscript;
}

function archiveDirectory(options: TranscriptArchiveOptions): string {
  const home = resolve(options.homeDirectory ?? homedir());
  const environment = options.environment ?? process.env;
  const explicit = options.directory ?? readTelaEnv(environment, "TRANSCRIPT_ARCHIVE_DIR");
  if (explicit?.trim()) {
    const value = explicit.trim();
    return resolve(value.startsWith("~/") ? join(home, value.slice(2)) : value);
  }
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", PRODUCT_IDENTIFIERS.dataDirectory, "web-delegation", "transcripts");
  }
  if (platform === "win32") {
    const appData = environment.APPDATA?.trim();
    const root = appData ? resolve(appData) : join(home, "AppData", "Roaming");
    return join(root, PRODUCT_IDENTIFIERS.dataDirectory, "web-delegation", "transcripts");
  }
  const xdg = environment.XDG_DATA_HOME?.trim();
  const root = xdg ? resolve(xdg) : join(home, ".local", "share");
  return join(root, PRODUCT_IDENTIFIERS.xdgDirectory, "web-delegation", "transcripts");
}

function sessionFileName(sessionId: string): string {
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return "transcript_" + digest + ".json";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{43}$/.test(value);
}

function validConnectorLengths(value: Record<string, unknown>): boolean {
  return [value.connectorNameLength, value.connectorQuestionLength].every(length =>
    length === undefined || typeof length === "number" && Number.isSafeInteger(length) && length >= 0);
}

function validTurnModelObservation(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.source !== "pre_send_ui" && value.source !== "unobserved") return false;
  for (const key of ["requested", "observed", "observedSelectionId"] as const) {
    if (value[key] !== undefined && (typeof value[key] !== "string" || !value[key].trim() || value[key].length > 512)) {
      return false;
    }
  }
  if (value.observedAt !== undefined && !validDate(value.observedAt)) return false;
  if (value.source === "unobserved" && (value.observed !== undefined || value.observedSelectionId !== undefined)) return false;
  return true;
}

function validConversationReceipt(value: unknown, session: Record<string, unknown>): boolean {
  if (!isRecord(value) || value.version !== 1 || !isWebProviderId(session.providerId) || !isRemoteCleanupSupportedProvider(session.providerId) || session.ownership !== "created"
    || typeof value.conversationId !== "string" || value.conversationId !== session.conversationId
    || typeof value.accountFingerprint !== "string" || value.accountFingerprint !== session.accountFingerprint
    || !Array.isArray(value.authors) || value.authors.length < 1 || value.authors.length > MAX_CONVERSATION_AUTHOR_RECEIPTS) return false;
  const ids = new Set<string>();
  return value.authors.every(author => {
    if (!isRecord(author) || typeof author.turnId !== "string" || !author.turnId.length || author.turnId.length > 256
      || (author.steered !== undefined && typeof author.steered !== "boolean")
      || ids.has(author.turnId) || !validFingerprint(author.questionFingerprint) || !validConnectorLengths(author)
      || [author.presentationFingerprint, author.spacedFingerprint, author.connectorBodyFingerprint, author.answerFingerprint].some(v => v !== undefined && !validFingerprint(v))) return false;
    ids.add(author.turnId);
    return true;
  });
}

function validRemoteCleanupState(value: unknown): value is RemoteCleanupState {
  if (!isRecord(value) || typeof value.unprovenCount !== "number"
    || !Number.isSafeInteger(value.unprovenCount) || value.unprovenCount < 1
    || !validDate(value.lastAttemptAt) || !validDate(value.activityAt)
    || (value.deferredUntil !== undefined && !validDate(value.deferredUntil))
    || (value.manualReviewAt !== undefined && !validDate(value.manualReviewAt))) return false;
  if (value.manualReviewAt !== undefined) {
    return value.unprovenCount >= REMOTE_CLEANUP_MAX_UNPROVEN_ATTEMPTS && value.deferredUntil === undefined;
  }
  return value.unprovenCount < REMOTE_CLEANUP_MAX_UNPROVEN_ATTEMPTS && value.deferredUntil !== undefined;
}

function validRecovery(value: unknown): value is ChatGptTurnRecovery {
  if (!isRecord(value) || typeof value.questionFingerprint !== "string"
    || !/^[a-zA-Z0-9_-]{43}$/.test(value.questionFingerprint)
    || value.presentationFingerprint !== undefined && (typeof value.presentationFingerprint !== "string"
      || !/^[a-zA-Z0-9_-]{43}$/.test(value.presentationFingerprint))
    || value.spacedFingerprint !== undefined && (typeof value.spacedFingerprint !== "string"
      || !/^[a-zA-Z0-9_-]{43}$/.test(value.spacedFingerprint))
    || value.connectorBodyFingerprint !== undefined && !validFingerprint(value.connectorBodyFingerprint)
    || !validConnectorLengths(value)
    || typeof value.baselineComplete !== "boolean"
    || value.conversationId !== undefined && (typeof value.conversationId !== "string"
      || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.conversationId))) return false;
  const fields = [value.baselineUserKeys, value.baselineLineageAnchors,
    value.preSubmitApprovalCardFingerprints ?? [], value.preSubmitApprovalRevisions ?? []];
  return fields.every(field => Array.isArray(field) && field.length <= 256
    && field.every(item => typeof item === "string" && item.length > 0 && item.length <= 256))
    && Buffer.byteLength(JSON.stringify(value), "utf8") <= 64 * 1024;
}

function validateTranscript(value: unknown): ArchivedDelegationTranscript {
  if (!isRecord(value) || value.owner !== ARCHIVE_OWNER || value.schemaVersion !== ARCHIVE_SCHEMA_VERSION
    || !isRecord(value.session) || !Array.isArray(value.turns) || !validDate(value.archivedAt)) {
    throw new Error("delegation transcript archive record is invalid");
  }
  const session = value.session as unknown as DelegationSession;
  if (typeof session.id !== "string" || !session.id.trim()
    || !isWebProviderId(session.providerId) || !isWebExecutionMode(session.mode)
    || (session.providerId === "ai-studio") !== (session.mode === "playground")
    || (session.providerId === "claude" && session.mode !== "chat")
    || !Number.isSafeInteger(session.profileSlot) || session.profileSlot < 1 || session.profileSlot > 99
    || !["ready", "closed", "failed"].includes(session.status)
    || !validDate(session.createdAt) || !validDate(session.updatedAt)
    || (session.conversationId !== undefined && (typeof session.conversationId !== "string" || !session.conversationId.trim()))
    || (session.conversationUrl !== undefined && (typeof session.conversationUrl !== "string" || !session.conversationUrl.trim()))
    || (session.kind !== undefined && session.kind !== "saved" && session.kind !== "temporary")
    || (session.kind === "temporary" && session.providerId !== "chatgpt")
    || (session.ownership !== undefined && !["created", "adopted", "unknown", "released"].includes(session.ownership))
    || (session.releasedAt !== undefined && !validDate(session.releasedAt))
    || (session.remoteDeletedAt !== undefined && (!validDate(session.remoteDeletedAt)
      || session.ownership !== "created" || session.kind !== "saved" || session.status !== "closed" || session.conversationUnavailableObserved !== true))
    || (session.ownership === "released" && (session.status !== "closed" || !validDate(session.releasedAt) || value.turns.length !== 0))
    || (session.remoteCleanup !== undefined && !validRemoteCleanupState(session.remoteCleanup))
    || (session.ownershipReceipt !== undefined && !validConversationReceipt(session.ownershipReceipt, value.session))
    || (session.lastSettledOutcome !== undefined && !["completed", "failed", "cancelled"].includes(session.lastSettledOutcome))
    || (session.accountFingerprint !== undefined && (typeof session.accountFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(session.accountFingerprint)))
    || (session.predecessorSessionId !== undefined && (typeof session.predecessorSessionId !== "string" || !session.predecessorSessionId.trim() || session.predecessorSessionId === session.id))
    || (session.rotationReason !== undefined && typeof session.rotationReason !== "string")
    || (session.callerReason !== undefined && !isWebCallerReason(session.callerReason))
    || (session.callerReasonNote !== undefined && (!session.callerReason || !isWebCallerReasonNote(session.callerReasonNote)))
    || (session.replacesSessionId !== undefined && (typeof session.replacesSessionId !== "string" || !session.replacesSessionId.trim() || session.replacesSessionId === session.id))
    || (session.lastActivityAt !== undefined && !validDate(session.lastActivityAt))
    || (session.contextLimitObserved !== undefined && typeof session.contextLimitObserved !== "boolean")
    || (session.conversationUnavailableObserved !== undefined && typeof session.conversationUnavailableObserved !== "boolean")
    || (session.contextLimitUsage !== undefined && (!isRecord(session.contextLimitUsage)
      || !validDate(session.contextLimitUsage.observedAt)
      || !isDelegationSubmissionState(session.contextLimitUsage.submissionState)
      || [session.contextLimitUsage.submittedTurns, session.contextLimitUsage.inputBytes, session.contextLimitUsage.outputBytes]
        .some(value => typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)))
    || (session.historyTruncated !== undefined && typeof session.historyTruncated !== "boolean")
    || (session.usage !== undefined && (!isRecord(session.usage) || [session.usage.submittedTurns, session.usage.inputBytes, session.usage.outputBytes]
      .some(value => typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)))) {
    throw new Error("delegation transcript archive session is invalid");
  }
  for (const item of value.turns) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim()
      || item.sessionId !== session.id || !["running", "waiting_approval", "completed", "failed", "cancelled"].includes(String(item.status))
      || typeof item.prompt !== "string" || !validDate(item.createdAt) || !validDate(item.updatedAt)
      || (item.steeringInputBytes !== undefined && (typeof item.steeringInputBytes !== "number" || !Number.isSafeInteger(item.steeringInputBytes) || item.steeringInputBytes < 0))
      || (item.steeringProofs !== undefined && (!Array.isArray(item.steeringProofs)
        || !item.steeringProofs.every(proof => isRecord(proof) && validFingerprint(proof.questionFingerprint)
          && [proof.spacedFingerprint, proof.connectorBodyFingerprint].every(v => v === undefined || validFingerprint(v)))))
      || (item.steeringCount !== undefined && (typeof item.steeringCount !== "number" || !Number.isSafeInteger(item.steeringCount) || item.steeringCount < 0))
      || (item.lastSteeringId !== undefined && (typeof item.lastSteeringId !== "string" || !item.lastSteeringId.trim() || item.lastSteeringId.length > 256))
      || (item.lastSteeringFingerprint !== undefined && (typeof item.lastSteeringFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(item.lastSteeringFingerprint)))
      || (item.lastSteeringStatus !== undefined && !["pending", "not_submitted", "queued", "accepted", "unknown"].includes(String(item.lastSteeringStatus)))
      || (item.lastSteeringError !== undefined && typeof item.lastSteeringError !== "string")
      || (item.lastSteeredAt !== undefined && !validDate(item.lastSteeredAt))
      || (item.answer !== undefined && typeof item.answer !== "string")
      || (item.error !== undefined && typeof item.error !== "string")
      || (item.code !== undefined && !isDelegationFailureCode(item.code))
      || (item.quotaExhausted !== undefined && typeof item.quotaExhausted !== "boolean")
      || (item.remainingPercent !== undefined && item.remainingPercent !== null
        && (typeof item.remainingPercent !== "number" || !Number.isFinite(item.remainingPercent) || item.remainingPercent < 0 || item.remainingPercent > 100))
      || (item.resetAt !== undefined && item.resetAt !== null && !validDate(item.resetAt))
      || (item.submissionState !== undefined && !isDelegationSubmissionState(item.submissionState))
      || (item.connectorBodyFingerprint !== undefined && !validFingerprint(item.connectorBodyFingerprint))
      || (item.modelObservation !== undefined && !validTurnModelObservation(item.modelObservation))
      || (item.chatGptRecovery !== undefined && (session.providerId !== "chatgpt" || !validRecovery(item.chatGptRecovery)))
      || (item.failure !== undefined && !isDelegationFailure(item.failure))
      || (item.fallback !== undefined && !isDelegationFallback(item.fallback))
      || (item.completedAt !== undefined && !validDate(item.completedAt))) {
      throw new Error("delegation transcript archive turn is invalid");
    }
  }
  if (value.model !== undefined) {
    if (!isRecord(value.model) || typeof value.model.selectionId !== "string"
      || typeof value.model.displayName !== "string" || value.model.provider !== session.providerId
      || value.model.mode !== session.mode || typeof value.model.available !== "boolean"
      || typeof value.model.locked !== "boolean" || typeof value.model.supportsAuto !== "boolean"
      || (value.model.reasoningEfforts !== undefined && (!Array.isArray(value.model.reasoningEfforts)
        || value.model.reasoningEfforts.some(effort => typeof effort !== "string")))) {
      throw new Error("delegation transcript archive model snapshot is invalid");
    }
  }
  if (value.reasoningEffort !== undefined && typeof value.reasoningEffort !== "string") {
    throw new Error("delegation transcript archive reasoning snapshot is invalid");
  }
  return value as unknown as ArchivedDelegationTranscript;
}

export class FileTranscriptArchive {
  readonly directory: string;
  readonly maxAgeMs: number;
  readonly maxBytes: number;
  readonly maxSessionBytes: number;
  readonly maxSessions: number;
  readonly maxTurnsPerSession: number;
  private readonly now: () => number;

  constructor(options: TranscriptArchiveOptions = {}) {
    this.directory = archiveDirectory(options);
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_TRANSCRIPT_ARCHIVE_RETENTION_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_TRANSCRIPT_ARCHIVE_MAX_BYTES;
    this.maxSessionBytes = options.maxSessionBytes ?? DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSION_BYTES;
    this.maxSessions = options.maxSessions ?? DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSIONS;
    this.maxTurnsPerSession = options.maxTurnsPerSession ?? DEFAULT_TRANSCRIPT_ARCHIVE_MAX_TURNS;
    this.now = options.now ?? Date.now;
    if (!Number.isSafeInteger(this.maxAgeMs) || this.maxAgeMs < 1
      || !Number.isSafeInteger(this.maxBytes) || this.maxBytes < 1
      || !Number.isSafeInteger(this.maxSessionBytes) || this.maxSessionBytes < 1
      || !Number.isSafeInteger(this.maxSessions) || this.maxSessions < 1
      || !Number.isSafeInteger(this.maxTurnsPerSession) || this.maxTurnsPerSession < 1
      || this.maxSessionBytes > this.maxBytes) {
      throw new Error("delegation transcript archive limits are invalid");
    }
  }

  private withWriter<T>(action: () => T): T {
    this.ensureDirectory();
    const db = new DatabaseSync(join(this.directory, ".writer.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      try { return action(); }
      finally { db.exec("ROLLBACK"); }
    } finally { db.close(); }
  }

  save(input: SaveDelegationTranscriptInput, expected?: ArchivedDelegationTranscript): ArchivedDelegationTranscript {
    return this.withWriter(() => this.saveOwned(input, expected));
  }

  /** Replace exactly the observed, settled created record with a short-lived,
   * payload-free tombstone. A stale observation must not release a newer turn. */
  release(expected: ArchivedDelegationTranscript): ArchivedDelegationTranscript {
    return this.withWriter(() => {
      const entry = this.readEntry(sessionFileName(expected.session.id));
      if (!entry || JSON.stringify(entry.record) !== JSON.stringify(expected)
        || entry.record.session.ownership !== "created" || entry.record.session.remoteDeletedAt || entry.record.turns.some(unresolvedDelegationTurn)) {
        throw new Error("Conversation changed or has unresolved turns; cannot release ownership");
      }
      const { id, providerId, mode, profileSlot, conversationId, conversationUrl, accountFingerprint, createdAt } = entry.record.session;
      const releasedAt = new Date(this.now()).toISOString();
      const record: ArchivedDelegationTranscript = {
        owner: ARCHIVE_OWNER, schemaVersion: ARCHIVE_SCHEMA_VERSION, archivedAt: releasedAt, turns: [],
        session: { id, providerId, mode, profileSlot, ...(conversationId ? { conversationId } : {}),
          ...(conversationUrl ? { conversationUrl } : {}), ...(accountFingerprint ? { accountFingerprint } : {}),
          kind: "saved", ownership: "released", status: "closed", createdAt, updatedAt: releasedAt, releasedAt,
          ...(entry.record.session.callerReason !== undefined ? { callerReason: entry.record.session.callerReason } : {}) },
      };
      validateTranscript(record);
      this.writeEntry(entry.path, record);
      return Object.freeze(record);
    });
  }

  /** CAS after verified remote absence. Unlike human continuation, this must
   * not discard local plaintext or extend its original retention deadline. */
  markRemoteDeleted(expected: ArchivedDelegationTranscript): ArchivedDelegationTranscript {
    return this.withWriter(() => {
      const entry = this.readEntry(sessionFileName(expected.session.id));
      if (!entry || JSON.stringify(entry.record) !== JSON.stringify(expected) || !hasRemoteCleanupReceipt(entry.record)) {
        throw new Error("Conversation changed or has no settled creation receipt; cannot record remote deletion");
      }
      const deletedAt = new Date(this.now()).toISOString();
      const hadWaitingApproval = isAbandonedApprovalTurn(entry.record.turns.at(-1));
      const turns = hadWaitingApproval
        ? entry.record.turns.map((turn, index) => {
            if (index !== entry.record.turns.length - 1) return turn;
            const { pendingApproval: _pendingApproval, ...rest } = turn;
            return { ...rest, status: "cancelled" as const, updatedAt: deletedAt, completedAt: deletedAt };
          })
        : entry.record.turns;
      const { remoteCleanup: _remoteCleanup, ...restSession } = entry.record.session;
      const record: ArchivedDelegationTranscript = { ...entry.record, turns, session: { ...restSession,
        status: "closed", conversationUnavailableObserved: true, remoteDeletedAt: deletedAt,
        ...(hadWaitingApproval ? { lastSettledOutcome: "cancelled" as const } : {}) } };
      validateTranscript(record);
      this.writeEntry(entry.path, record);
      return Object.freeze(record);
    });
  }

  /** Persist bounded remote-cleanup deferral/manual-review state without altering
   * session activity timestamps, transcript bodies, or retention deadlines. */
  recordRemoteCleanupUnproven(expected: ArchivedDelegationTranscript, nowMs = this.now()): ArchivedDelegationTranscript {
    return this.withWriter(() => {
      const entry = this.readEntry(sessionFileName(expected.session.id));
      if (!entry || JSON.stringify(entry.record) !== JSON.stringify(expected) || !hasRemoteCleanupReceipt(entry.record)) {
        throw new Error("Conversation changed or has no settled creation receipt; cannot record remote cleanup state");
      }
      const nowIso = new Date(nowMs).toISOString();
      const prev = activeRemoteCleanup(entry.record.session);
      const unprovenCount = (prev?.unprovenCount ?? 0) + 1;
      const activityAt = entry.record.session.lastActivityAt ?? entry.record.session.updatedAt;
      const manualReview = unprovenCount >= REMOTE_CLEANUP_MAX_UNPROVEN_ATTEMPTS;
      const remoteCleanup: RemoteCleanupState = {
        unprovenCount,
        lastAttemptAt: nowIso,
        activityAt,
        ...(manualReview
          ? { manualReviewAt: nowIso }
          : { deferredUntil: new Date(nowMs + REMOTE_CLEANUP_UNPROVEN_DEFER_MS).toISOString() }),
      };
      const record: ArchivedDelegationTranscript = { ...entry.record, session: { ...entry.record.session, remoteCleanup } };
      validateTranscript(record);
      this.writeEntry(entry.path, record);
      return Object.freeze(record);
    });
  }

  private saveOwned(input: SaveDelegationTranscriptInput, expected?: ArchivedDelegationTranscript): ArchivedDelegationTranscript {
    if (input.turns.some(turn => turn.sessionId !== input.session.id)) {
      throw new Error("delegation transcript contains a turn from another session");
    }
    this.ensureDirectory();
    const fileName = sessionFileName(input.session.id);
    const destination = join(this.directory, fileName);
    const existing = this.readEntry(fileName);
    if (expected && JSON.stringify(existing?.record) !== JSON.stringify(expected)) throw Error("Delegation transcript changed before save");
    if (existing?.record.session.remoteDeletedAt || input.session.remoteDeletedAt) throw new Error("Delegation conversation was remotely deleted");
    if (existing?.record.session.ownership === "released" || input.session.ownership === "released") {
      throw new Error("Delegation conversation ownership has been released");
    }
    if (existing && (existing.record.session.providerId !== input.session.providerId
      || existing.record.session.mode !== input.session.mode || existing.record.session.profileSlot !== input.session.profileSlot
      || existing.record.session.ownership !== undefined && existing.record.session.ownership !== input.session.ownership
      || existing.record.session.conversationId !== undefined && input.session.conversationId !== existing.record.session.conversationId
      || existing.record.session.conversationUrl !== undefined && existing.record.session.conversationId === undefined && input.session.conversationUrl !== existing.record.session.conversationUrl
      || existing.record.session.accountFingerprint !== undefined && input.session.accountFingerprint !== existing.record.session.accountFingerprint)) {
      throw new Error("delegation transcript session ownership changed");
    }
    if (existing?.record.session.status === "closed" && input.session.status !== "closed") {
      throw new Error("delegation conversation is closed");
    }
    // Closing settles every turn first; only a turn the provider never showed
    // Tela a conversation for may be settled that way, since nothing can recover it.
    if (input.session.status === "closed" && (input.turns.some(unresolvedDelegationTurn)
      || existing?.record.turns.some(unresolvedDelegationTurn) && hasRecoverableConversation(existing.record))) {
      throw new Error("Conversation has an unresolved turn; recover it before closing");
    }
    const { ownershipReceipt: _ownershipReceipt, lastSettledOutcome: _outcome, remoteCleanup: _remoteCleanup, ...session } = input.session;
    const last = input.turns.at(-1);
    const outcome = last && !unresolvedDelegationTurn(last) && (last.status === "completed" || last.status === "failed" || last.status === "cancelled")
      ? last.status : existing?.record.session.lastSettledOutcome;
    const existingCleanup = existing ? activeRemoteCleanup(existing.record.session) : undefined;
    const nextActivityMs = Date.parse(session.lastActivityAt ?? session.updatedAt);
    const prevCleanupActivityMs = existingCleanup ? Date.parse(existingCleanup.activityAt) : NaN;
    const keepCleanup = existingCleanup !== undefined && Number.isFinite(nextActivityMs) && Number.isFinite(prevCleanupActivityMs)
      && nextActivityMs <= prevCleanupActivityMs && input.turns.length <= existing!.record.turns.length
      && !input.turns.some(unresolvedDelegationTurn);
    const candidateSession = { ...session, ...(existing?.record.session.historyTruncated ? { historyTruncated: true } : {}) };
    const receipt = conversationOwnershipReceipt(candidateSession, input.turns, existing?.record.session.ownershipReceipt);
    let record: ArchivedDelegationTranscript = {
      owner: ARCHIVE_OWNER, schemaVersion: ARCHIVE_SCHEMA_VERSION, session: { ...session,
        ...(existing?.record.session.historyTruncated ? { historyTruncated: true } : {}),
        ...(keepCleanup ? { remoteCleanup: existingCleanup } : {}),
        ...(receipt ? { ownershipReceipt: receipt } : {}),
        ...(receipt && outcome ? { lastSettledOutcome: outcome } : {}) },
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      turns: [...input.turns], archivedAt: new Date(this.now()).toISOString(),
    };
    // Managed conversations retain cumulative measurements and identity even
    // when old completed bodies have to leave the per-session budget.
    if (record.session.kind !== undefined) {
      record = { ...record, session: { ...record.session, usage: record.session.usage ?? conversationUsage(record.turns) } };
      record = this.fitSession(record);
    }
    validateTranscript(record);
    const bytes = this.bytes(record);
    const settling = existing?.record.turns.some(unresolvedDelegationTurn) === true
      && !record.turns.some(unresolvedDelegationTurn);
    if (this.overSessionLimit(record, bytes) && !settling) {
      throw new Error("delegation transcript exceeds the per-session archive limit; protected recovery records were retained");
    }
    // The same age/count/byte policy handles reads, pruning and admission.
    // Reserve the replacement's space instead of counting its old file twice.
    const { retainedBytes, retainedSessions } = this.pruneOwned(fileName, bytes);
    if ((retainedBytes > this.maxBytes || retainedSessions > this.maxSessions) && !settling) {
      throw new Error("delegation archive capacity is exhausted by protected recovery records; recover them before starting another turn");
    }
    this.writeEntry(destination, record);
    return Object.freeze(record);
  }

  read(sessionId: string): ArchivedDelegationTranscript | undefined {
    if (!sessionId.trim()) throw new Error("delegation transcript session id must be non-empty");
    return this.withWriter(() => {
      this.pruneOwned();
      const entry = this.readEntry(sessionFileName(sessionId));
      return entry?.record.session.id === sessionId ? entry.record : undefined;
    });
  }

  list(options: { readonly readOnly?: boolean } = {}): readonly ArchivedDelegationTranscript[] {
    const records = () => Object.freeze(this.readEntries(options.readOnly === true)
      .sort((left, right) => Date.parse(right.record.archivedAt) - Date.parse(left.record.archivedAt))
      .map(entry => entry.record));
    if (options.readOnly) {
      // Cleanup planning and its final checks must not prune or create files.
      // Entries are atomically replaced; archive release still uses the writer CAS.
      if (!existsSync(this.directory)) return [];
      const stat = lstatSync(this.directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("delegation transcript archive directory must be a real directory");
      if (!existsSync(join(this.directory, "ownership.json"))) return [];
      this.assertOwnershipMarker();
      return records();
    }
    return this.withWriter(() => {
      this.pruneOwned();
      return records();
    });
  }

  prune(excludeFile?: string): { readonly removed: number; readonly retainedBytes: number } {
    return this.withWriter(() => {
      const { removed, retainedBytes } = this.pruneOwned(excludeFile);
      return Object.freeze({ removed, retainedBytes });
    });
  }

  private pruneOwned(excludeFile?: string, replacementBytes?: number): { readonly removed: number; readonly retainedBytes: number; readonly retainedSessions: number } {
    this.ensureDirectory();
    const entries = this.readEntries();
    let removed = 0;
    let retainedBytes = replacementBytes ?? 0;
    let retainedSessions = replacementBytes === undefined ? 0 : 1;
    const candidates: ArchiveEntry[] = [];
    for (const entry of entries) {
      if (entry.fileName === excludeFile && replacementBytes !== undefined) continue;
      if (entry.fileName === excludeFile || entry.record.turns.some(unresolvedDelegationTurn)) {
        retainedBytes += entry.bytes;
        retainedSessions++;
        continue;
      }
      const current = this.readEntry(entry.fileName);
      if (!current || JSON.stringify(current.record) !== JSON.stringify(entry.record)) {
        if (current) { retainedBytes += current.bytes; retainedSessions++; }
        continue;
      }
      const managed = entry.record.session.kind !== undefined;
      const age = this.now() - Date.parse(managed
        ? entry.record.session.lastActivityAt ?? entry.record.session.updatedAt : entry.record.archivedAt);
      // Managed records retain compact identity metadata for a second
      // retention period. Reads do not extend either deadline.
      if (age > (entry.record.session.ownership === "released" ? Math.min(this.maxAgeMs, RELEASED_RETENTION_MS) : this.maxAgeMs * (managed ? 2 : 1))) {
        rmSync(entry.path, { force: true });
        removed++;
        continue;
      }
      const record = managed && age > this.maxAgeMs ? this.compact(entry.record) ?? entry.record
        : this.overSessionLimit(entry.record, entry.bytes) ? this.fitSession(entry.record) : entry.record;
      const bytes = record === entry.record ? entry.bytes : this.bytes(record);
      if (this.overSessionLimit(record, bytes)) {
        rmSync(entry.path, { force: true });
        removed++;
        continue;
      }
      if (record !== entry.record) this.writeEntry(entry.path, record);
      retainedBytes += bytes;
      retainedSessions++;
      candidates.push(record === entry.record ? entry : { ...entry, record, bytes });
    }
    // Prefer keeping the newest records under pressure; never evict unresolved.
    if (retainedBytes > this.maxBytes || retainedSessions > this.maxSessions) {
      candidates.sort((a, b) => Date.parse(a.record.archivedAt) - Date.parse(b.record.archivedAt));
      for (const entry of candidates) {
        if (retainedBytes <= this.maxBytes) break;
        const current = this.readEntry(entry.fileName);
        if (!current || JSON.stringify(current.record) !== JSON.stringify(entry.record)) continue;
        const compact = this.compact(current.record);
        if (compact && this.bytes(compact) < entry.bytes) {
          this.writeEntry(entry.path, compact);
          retainedBytes -= entry.bytes - this.bytes(compact);
        }
      }
      for (const entry of candidates) {
        if (retainedBytes <= this.maxBytes && retainedSessions <= this.maxSessions) break;
        const current = this.readEntry(entry.fileName);
        if (!current || current.record.turns.some(unresolvedDelegationTurn)) continue;
        rmSync(current.path, { force: true });
        retainedBytes -= current.bytes;
        retainedSessions--;
        removed++;
      }
    }
    return Object.freeze({ removed, retainedBytes, retainedSessions });
  }

  private overSessionLimit(record: ArchivedDelegationTranscript, bytes = this.bytes(record)): boolean {
    return bytes > this.maxSessionBytes || record.turns.length > this.maxTurnsPerSession;
  }

  private fitSession(record: ArchivedDelegationTranscript): ArchivedDelegationTranscript {
    if (record.session.kind === undefined) return record;
    while (this.overSessionLimit(record)) {
      const index = record.turns.findIndex(turn => !unresolvedDelegationTurn(turn));
      if (index === -1) break;
      record = { ...record, session: { ...record.session, historyTruncated: true,
        usage: record.session.usage ?? conversationUsage(record.turns) }, turns: record.turns.filter((_, i) => i !== index) };
    }
    return record;
  }

  private compact(record: ArchivedDelegationTranscript): ArchivedDelegationTranscript | undefined {
    if (record.session.kind === undefined || !record.turns.length || record.turns.some(unresolvedDelegationTurn)) return undefined;
    const last = record.turns.at(-1)?.status;
    const outcome = last === "completed" || last === "failed" || last === "cancelled" ? last : record.session.lastSettledOutcome;
    const { callerReasonNote: _note, ...session } = record.session;
    return { ...record, session: { ...session, historyTruncated: true,
      ...(record.session.ownershipReceipt && outcome ? { lastSettledOutcome: outcome } : {}),
      usage: record.session.usage ?? conversationUsage(record.turns) }, turns: [] };
  }

  private bytes(record: ArchivedDelegationTranscript): number {
    return Buffer.byteLength(JSON.stringify(record) + "\n", "utf8");
  }

  private writeEntry(destination: string, record: ArchivedDelegationTranscript): void {
    const temporary = destination + ".tmp-" + randomUUID();
    try {
      writeFileSync(temporary, JSON.stringify(record) + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, destination);
    } finally { rmSync(temporary, { force: true }); }
  }

  private ensureDirectory(): void {
    try {
      const existing = lstatSync(this.directory);
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new Error("delegation transcript archive directory must be a real directory");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const created = lstatSync(this.directory);
      if (!created.isDirectory() || created.isSymbolicLink()) {
        throw new Error("delegation transcript archive directory must be a real directory");
      }
    }
    chmodSync(this.directory, 0o700);
    const marker = join(this.directory, "ownership.json");
    if (existsSync(marker)) {
      this.assertOwnershipMarker();
      return;
    }
    writeFileSync(marker, JSON.stringify({ owner: ARCHIVE_OWNER, schemaVersion: ARCHIVE_SCHEMA_VERSION }) + "\n", {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  }

  private assertOwnershipMarker(): void {
    const marker = join(this.directory, "ownership.json");
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("delegation transcript archive ownership marker is unsafe");
    const value: unknown = JSON.parse(readFileSync(marker, "utf8"));
    if (!isRecord(value) || value.owner !== ARCHIVE_OWNER || value.schemaVersion !== ARCHIVE_SCHEMA_VERSION) {
      throw new Error("delegation transcript archive ownership mismatch");
    }
  }

  private readEntry(fileName: string): ArchiveEntry | undefined {
    const path = join(this.directory, fileName);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
      const record = validateTranscript(JSON.parse(readFileSync(path, "utf8")));
      if (sessionFileName(record.session.id) !== fileName) return undefined;
      // Previously protected records must remain readable if limits change.
      return { fileName, path, bytes: stat.size, record };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private readEntries(strict = false): ArchiveEntry[] {
    return readdirSync(this.directory).filter(fileName => ARCHIVE_FILE_PATTERN.test(fileName)).flatMap(fileName => {
      try {
        const entry = this.readEntry(fileName);
        if (!entry && strict && existsSync(join(this.directory, fileName))) throw new Error("Unproven archive record blocks cleanup");
        return entry ? [entry] : [];
      } catch (error) { if (strict) throw error; return []; }
    });
  }
}
