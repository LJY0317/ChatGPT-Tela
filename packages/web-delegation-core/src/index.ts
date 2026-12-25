import type { SaveDelegationTranscriptInput } from "./transcript-archive";

export * from "./provider";
import type { ArchivedWebProviderId, WebProviderId } from "./provider";

export type WebExecutionMode = "chat" | "task" | "playground";

export * from "./transcript-archive";
export * from "./config";
export * from "./orchestrator";
export * from "./failure";
export * from "./ask-refusal";
export * from "./caller-reason";
import type { WebCallerReason } from "./caller-reason";
export * from "./existing-draft";
export * from "./user-turns";
import type { ExistingDraftSummary } from "./existing-draft";
export * from "./conversation-policy";
import type { WebContextLimitUsageObservation, WebConversationKind, WebConversationUsage } from "./conversation-policy";

export type DelegationStatus =
  | "ready"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "closed";

export type DelegationSteeringOutcome =
  | "not_submitted"
  | "queued"
  | "accepted"
  | "unknown";

export type DelegationSteeringStatus = "pending" | DelegationSteeringOutcome;

export interface DelegationSteeringResult {
  readonly status: DelegationSteeringOutcome;
  readonly error?: string | undefined;
}

export interface ProviderModel<P extends ArchivedWebProviderId = WebProviderId> {
  /** Provider-owned picker value, independent of the mutable display label. */
  readonly selectionId: string;
  readonly displayName: string;
  readonly provider: P;
  readonly mode: WebExecutionMode;
  readonly available: boolean;
  readonly locked: boolean;
  readonly supportsAuto: boolean;
  readonly reasoningEfforts?: readonly string[];
}

export interface WebProviderCapabilities {
  readonly modes: readonly WebExecutionMode[];
  readonly connectors: boolean;
  readonly approvals: boolean;
  readonly models: readonly ProviderModel[];
}

export interface RemoteCleanupState {
  readonly unprovenCount: number;
  readonly lastAttemptAt: string;
  readonly activityAt: string;
  readonly deferredUntil?: string;
  readonly manualReviewAt?: string;
}

/** A live session always has an active provider; only an archived one may name a retired provider. */
export interface DelegationSession<P extends ArchivedWebProviderId = WebProviderId> {
  readonly id: string;
  readonly providerId: P;
  readonly mode: WebExecutionMode;
  readonly profileSlot: number;
  readonly conversationId?: string;
  /** Provider-observed reopening URL, not a route constructed from an ID. */
  readonly conversationUrl?: string;
  readonly status: "ready" | "closed" | "failed";
  /** Stable conversation metadata; physical adapters may omit it. */
  readonly kind?: WebConversationKind;
  readonly ownership?: "created" | "adopted" | "unknown" | "released";
  readonly releasedAt?: string;
  /** The user wrote last, seen at this time. Tela keeps the conversation until it sends there again. */
  readonly userContinuedAt?: string;
  /** Verified remote absence; local transcript keeps its independent lifetime. */
  readonly remoteDeletedAt?: string;
  /** Persisted remote cleanup deferral / manual-review state for fair profile rotation. */
  readonly remoteCleanup?: RemoteCleanupState;
  /** Compact creation and author receipts, independent of retained transcript bodies. */
  readonly ownershipReceipt?: import("./conversation-policy").ConversationOwnershipReceipt;
  /** Last settled work outcome, retained across body compaction. */
  readonly lastSettledOutcome?: "completed" | "failed" | "cancelled";
  readonly accountFingerprint?: string;
  /** Shown to the owner only; accountFingerprint decides ownership. */
  readonly accountEmail?: string;
  readonly predecessorSessionId?: string;
  readonly rotationReason?: string;
  readonly replacesSessionId?: string;
  /** Only in records from before a new conversation carried a free-form reason. */
  readonly callerReason?: WebCallerReason;
  /** Why the caller chose a new conversation. */
  readonly callerReasonNote?: string;
  /** Local repository or folder of the caller. Never leaves this computer. */
  readonly project?: string;
  readonly lastActivityAt?: string;
  readonly usage?: WebConversationUsage;
  readonly contextLimitObserved?: boolean;
  readonly conversationUnavailableObserved?: boolean;
  /** Confirmed server-side persistence of the `[Tela Agent]` history prefix. */
  readonly historyPrefixConfirmedAt?: string;
  readonly contextLimitUsage?: WebContextLimitUsageObservation;
  readonly historyTruncated?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Observation budget after an automatic approval dispatch; never authorizes a second click. */
export const APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS = 30_000;

/** Observation budget for proving a sent prompt was accepted; expiry ends as
 * submission_unconfirmed and never authorizes a resend. */
export const WEB_ACCEPTANCE_OBSERVATION_TIMEOUT_MS = 30_000;

export interface DelegationPendingApproval {
  readonly cardCount: number;
  readonly connectorName?: string;
  readonly toolName?: string;
  readonly reason: "disabled" | "ambiguous" | "unrecognized" | "dispatch_unconfirmed";
}

/** Pre-send UI model observation recorded per turn. Request model is distinct
 * from observed; absence means unknown and never proves backend execution. */
export interface TurnModelObservation {
  readonly requested?: string;
  readonly observed?: string;
  readonly observedSelectionId?: string;
  readonly observedAt?: string;
  readonly source: "pre_send_ui" | "unobserved";
}

export interface DelegationTurn {
  readonly id: string;
  readonly sessionId: string;
  /** Absent for requests that Tela sent. */
  readonly author?: "user";
  readonly status: Exclude<DelegationStatus, "ready" | "closed">;
  readonly prompt: string;
  readonly steeringInputBytes?: number;
  readonly steeringCount?: number;
  readonly steeringProofs?: readonly import("./conversation-policy").SteeringProof[];
  readonly lastSteeringId?: string;
  readonly lastSteeringFingerprint?: string;
  readonly lastSteeringStatus?: DelegationSteeringStatus;
  readonly lastSteeringError?: string;
  readonly lastSteeredAt?: string;
  readonly answer?: string;
  /** Observed answer growth for a submitted turn. An empty object means no answer text has appeared. */
  readonly answerProgress?: { readonly lastGrowthAt?: string };
  readonly pendingApproval?: DelegationPendingApproval;
  readonly error?: string;
  readonly code?: import("./failure").DelegationFailureCode;
  readonly quotaExhausted?: boolean;
  readonly remainingPercent?: number | null;
  readonly resetAt?: string | null;
  readonly submissionState?: import("./failure").DelegationSubmissionState;
  readonly connectorBodyFingerprint?: string;
  readonly modelObservation?: TurnModelObservation;
  readonly failure?: import("./failure").DelegationFailure;
  readonly fallback?: import("./failure").DelegationFallback;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}

/** Lower bounds from a previously accepted turn; zero is valid for a known empty conversation. */
export interface DelegationHistoryMinimum {
  readonly userCount: number;
  readonly assistantCount: number;
}

export interface CreateDelegationSessionInput {
  readonly providerId: WebProviderId;
  readonly mode: WebExecutionMode;
  readonly profileSlot: number;
  readonly conversationId?: string;
  readonly conversationUrl?: string;
  readonly minimumHistory?: DelegationHistoryMinimum;
  /** Expected archived account, when known; adapters must not act on another account. */
  readonly expectedAccountFingerprint?: string;
  /** Consent to replace a draft before a new-session mode transition. */
  readonly replaceDraft?: boolean;
}

export interface SubmitDelegationTurnInput {
  readonly prompt: string;
  /** Explicit owner consent for this submission only. */
  readonly replaceDraft?: boolean;
}

/** `user_continued` lists what the user added after the last recorded turn, oldest first. */
export type ConversationInspection =
  | { readonly state: "owned" | "unproven" }
  | { readonly state: "user_continued"; readonly userTurns: readonly import("./user-turns").UserConversationTurn[] };

export interface WebDelegationProvider {
  readonly id: WebProviderId;
  /** Static modes avoid probing every model merely to open a session. */
  readonly supportedModes?: WebProviderCapabilities["modes"];
  getCapabilities(): Promise<WebProviderCapabilities>;
  openSession(input: Omit<CreateDelegationSessionInput, "providerId">): Promise<DelegationSession>;
  submitTurn(session: DelegationSession, input: SubmitDelegationTurnInput): Promise<DelegationTurn>;
  /** Read once, after a proven pre-submit refusal; never persisted in the transcript. */
  consumeExistingDraft?(): ExistingDraftSummary | undefined;
  observeTurn(session: DelegationSession, turnId: string): Promise<DelegationTurn | undefined>;
  cancelTurn?(session: DelegationSession, turnId: string): Promise<boolean>;
  /** Optional live steering on the exact active turn via the provider's native composer. */
  steerTurn?(
    session: DelegationSession,
    turnId: string,
    instruction: string,
    operationId: string,
  ): Promise<{ readonly status: DelegationSteeringOutcome; readonly error?: string | undefined }>;
  turnRevision?(session: DelegationSession, turnId: string): Promise<number>;
  waitForTurnChange?(session: DelegationSession, turnId: string, revision: number, signal?: AbortSignal): Promise<void>;
  closeSession(session: DelegationSession): Promise<void>;
  /** Optional live discovery for providers whose model picker requires a session. */
  discoverModels?(session: DelegationSession): Promise<readonly ProviderModel[]>;
  /** A provider may learn the canonical conversation identity after opening a session. */
  getConversationId?(session: DelegationSession): string | undefined;
  getConversationUrl?(session: DelegationSession): string | undefined;
  getAccountFingerprint?(session: DelegationSession): string | undefined;
  getAccountEmail?(session: DelegationSession): string | undefined;
  /** Only provider-verified execution metadata belongs in this snapshot. */
  getTranscript?(session: DelegationSession): SaveDelegationTranscriptInput;
  /** Read-only, positive proof that the owner has continued a created conversation. */
  inspectConversation?(session: DelegationSession, record: import("./transcript-archive").ArchivedDelegationTranscript): Promise<ConversationInspection>;
  renameCreatedConversation?(record: import("./transcript-archive").ArchivedDelegationTranscript): Promise<"confirmed" | "rejected" | "unknown" | void>;
  /** Opportunistically repair pending `[Tela Agent]` prefixes on an already-open surface. Never opens a new window. */
  repairPendingHistoryPrefixes?(
    records: readonly import("./transcript-archive").ArchivedDelegationTranscript[],
    onConfirmed: (record: import("./transcript-archive").ArchivedDelegationTranscript) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  cleanupConversation?(record: import("./transcript-archive").ArchivedDelegationTranscript,
    stillCurrent: () => boolean, signal?: AbortSignal): Promise<"deleted" | "already_missing" | "user_continued" | "unproven">;
  /** Optional batch scope so cleanup reuses one browser surface across candidates. */
  runWithSharedCleanupSurface?(fn: () => Promise<void>, signal?: AbortSignal): Promise<void>;
}

/** Provider registry and session ownership for optional web delegation runtimes. */
export class WebDelegationManager {
  private readonly providers = new Map<WebProviderId, WebDelegationProvider>();
  private readonly sessions = new Map<string, DelegationSession>();
  private readonly conversationIds = new Map<string, string>();

  constructor(providers: readonly WebDelegationProvider[] = []) {
    for (const provider of providers) this.registerProvider(provider);
  }

  registerProvider(provider: WebDelegationProvider): void {
    if (this.providers.has(provider.id)) {
      throw new Error(`web delegation provider is already registered: ${provider.id}`);
    }
    this.providers.set(provider.id, provider);
  }

  listProviders(): readonly WebProviderId[] {
    return Object.freeze([...this.providers.keys()]);
  }

  async getCapabilities(providerId: WebProviderId): Promise<WebProviderCapabilities> {
    return this.requireProvider(providerId).getCapabilities();
  }

  async discoverModels(input: Omit<CreateDelegationSessionInput, "conversationId">): Promise<readonly ProviderModel[]> {
    const provider = this.requireProvider(input.providerId);
    let models: readonly ProviderModel[];
    if (provider.discoverModels) {
      const session = await this.createSession(input);
      try { models = await provider.discoverModels(session); }
      finally {
        await this.closeSession(session.id);
        this.sessions.delete(session.id);
      }
    } else {
      validateProfileSlot(input.profileSlot);
      const capabilities = await provider.getCapabilities();
      if (!capabilities.modes.includes(input.mode)) throw new Error(`${provider.id} does not support ${input.mode} mode`);
      models = capabilities.models;
    }
    if (models.some(model => model.provider !== provider.id)) throw new Error("Model catalog contains a different provider");
    return Object.freeze(models.filter(model => model.mode === input.mode));
  }

  async createSession(input: CreateDelegationSessionInput): Promise<DelegationSession> {
    validateProfileSlot(input.profileSlot);

    const provider = this.requireProvider(input.providerId);
    if (input.conversationId !== undefined && !input.conversationId.trim()) {
      throw new Error("web delegation conversation id must be non-empty");
    }
    const modes = provider.supportedModes ?? (await provider.getCapabilities()).modes;
    if (!modes.includes(input.mode)) {
      throw new Error(`${input.providerId} does not support ${input.mode} mode`);
    }

    const session = await provider.openSession({
      mode: input.mode,
      profileSlot: input.profileSlot,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.conversationUrl ? { conversationUrl: input.conversationUrl } : {}),
      ...(input.minimumHistory ? { minimumHistory: input.minimumHistory } : {}),
      ...(input.expectedAccountFingerprint ? { expectedAccountFingerprint: input.expectedAccountFingerprint } : {}),
      ...(input.replaceDraft === true ? { replaceDraft: true } : {}),
    });
    if (session.providerId !== provider.id || session.mode !== input.mode || session.profileSlot !== input.profileSlot) {
      throw new Error(`${provider.id} returned a session with mismatched ownership`);
    }
    if (session.status !== "ready") throw new Error(`${provider.id} returned a session that is not ready`);
    if (input.conversationId !== undefined && session.conversationId !== input.conversationId) {
      throw new Error(provider.id + " returned a session for a different conversation");
    }
    if (input.conversationId === undefined && input.conversationUrl !== undefined && session.conversationUrl !== input.conversationUrl) {
      throw new Error(provider.id + " returned a session for a different conversation URL");
    }
    if (!session.id.trim() || this.sessions.has(session.id)) {
      throw new Error(`${provider.id} returned an invalid or duplicate session id`);
    }
    this.sessions.set(session.id, session);
    if (session.conversationId !== undefined) this.conversationIds.set(session.id, session.conversationId);
    return session;
  }

  async submitTurn(sessionId: string, input: SubmitDelegationTurnInput): Promise<DelegationTurn> {
    const session = this.requireOpenSession(sessionId);
    if (!input.prompt.trim()) throw new Error("delegation prompt must be non-empty");
    const turn = await this.requireProvider(session.providerId).submitTurn(session, input);
    if (turn.sessionId !== session.id || !turn.id.trim()) {
      throw new Error(`${session.providerId} returned a turn with mismatched session ownership`);
    }
    return turn;
  }

  async turnRevision(sessionId: string, turnId: string): Promise<number> {
    const session = this.requireOpenSession(sessionId);
    const provider = this.requireProvider(session.providerId);
    if (!provider.turnRevision) throw Error("Provider does not expose event-driven observation");
    return provider.turnRevision(session, turnId);
  }

  async waitForTurnChange(sessionId: string, turnId: string, revision: number, signal?: AbortSignal): Promise<void> {
    const session = this.requireOpenSession(sessionId);
    const provider = this.requireProvider(session.providerId);
    if (!provider.waitForTurnChange) throw Error("Provider does not expose event-driven observation");
    await provider.waitForTurnChange(session, turnId, revision, signal);
  }

  async observeTurn(sessionId: string, turnId: string): Promise<DelegationTurn | undefined> {
    const session = this.requireOpenSession(sessionId);
    const turn = await this.requireProvider(session.providerId).observeTurn(session, turnId);
    if (turn && (turn.sessionId !== session.id || turn.id !== turnId)) {
      throw new Error(`${session.providerId} returned an observation for a different turn`);
    }
    return turn;
  }

  async cancelTurn(sessionId: string, turnId: string): Promise<boolean> {
    const session = this.requireOpenSession(sessionId);
    const provider = this.requireProvider(session.providerId);
    if (!provider.cancelTurn) throw new Error(`${session.providerId} (${session.mode}) does not support live turn cancellation`);
    return provider.cancelTurn(session, turnId);
  }

  supportsSteerTurn(sessionId: string): boolean {
    const session = this.requireOpenSession(sessionId);
    return typeof this.requireProvider(session.providerId).steerTurn === "function";
  }

  async steerTurn(sessionId: string, turnId: string, instruction: string, operationId: string): Promise<DelegationSteeringResult> {
    const session = this.requireOpenSession(sessionId);
    if (!turnId.trim()) throw new Error("delegation turn id must be non-empty");
    if (!instruction.trim()) throw new Error("delegation steering instruction must be non-empty");
    if (!operationId.trim()) throw new Error("delegation steering operation id must be non-empty");
    const provider = this.requireProvider(session.providerId);
    if (!provider.steerTurn) {
      throw new Error(`${session.providerId} (${session.mode}) does not support live turn steering`);
    }
    const result = await provider.steerTurn(session, turnId, instruction, operationId);
    if (!result || typeof result !== "object"
      || !["not_submitted", "queued", "accepted", "unknown"].includes(String(result.status))
      || (result.error !== undefined && typeof result.error !== "string")) {
      return { status: "unknown", error: `${session.providerId} returned an invalid steering outcome` };
    }
    return result.error !== undefined ? { status: result.status, error: result.error } : { status: result.status };
  }

  async closeSession(sessionId: string): Promise<DelegationSession> {
    const session = this.requireSession(sessionId);
    if (session.status === "closed") return session;
    const conversationId = this.conversationIds.get(sessionId) ?? session.conversationId;
    await this.requireProvider(session.providerId).closeSession(session);
    const closed: DelegationSession = Object.freeze({
      ...session, ...(conversationId !== undefined ? { conversationId } : {}),
      status: "closed", updatedAt: new Date().toISOString(),
    });
    this.sessions.set(sessionId, closed);
    this.conversationIds.delete(sessionId);
    return closed;
  }

  getSession(sessionId: string): DelegationSession | undefined {
    return this.sessions.get(sessionId);
  }

  listSessions(): readonly DelegationSession[] {
    return Object.freeze([...this.sessions.values()]);
  }

  getSessionSnapshot(sessionId: string): DelegationSession {
    const session = this.requireSession(sessionId);
    const observed = session.status === "ready"
      ? this.requireProvider(session.providerId).getConversationId?.(session) : undefined;
    const known = this.conversationIds.get(sessionId);
    const conversationId = known ?? session.conversationId ?? observed;
    if (session.conversationId !== undefined && session.conversationId !== conversationId
      || observed !== undefined && observed !== conversationId) {
      throw new Error("Provider changed the owned conversation identity");
    }
    if (conversationId !== undefined) {
      if (!conversationId.trim()) throw new Error("Provider returned an empty conversation identity");
      if (session.status === "ready") this.conversationIds.set(sessionId, conversationId);
    }
    const conversationUrl = session.status === "ready" ? this.requireProvider(session.providerId).getConversationUrl?.(session) ?? session.conversationUrl : session.conversationUrl;
    const accountFingerprint = session.accountFingerprint
      ?? (session.status === "ready" ? this.requireProvider(session.providerId).getAccountFingerprint?.(session) : undefined);
    const accountEmail = session.accountEmail
      ?? (session.status === "ready" ? this.requireProvider(session.providerId).getAccountEmail?.(session) : undefined);
    return Object.freeze({ ...session, ...(conversationId !== undefined ? { conversationId } : {}),
      ...(conversationUrl !== undefined ? { conversationUrl } : {}),
      ...(accountFingerprint !== undefined ? { accountFingerprint } : {}),
      ...(accountEmail !== undefined ? { accountEmail } : {}) });
  }

  getTranscriptSnapshot(sessionId: string): SaveDelegationTranscriptInput | undefined {
    const session = this.requireOpenSession(sessionId);
    const snapshot = this.requireProvider(session.providerId).getTranscript?.(session);
    if (snapshot && (snapshot.session.id !== session.id || snapshot.session.providerId !== session.providerId
      || snapshot.session.mode !== session.mode || snapshot.session.profileSlot !== session.profileSlot
      || snapshot.session.conversationId !== this.getSessionSnapshot(sessionId).conversationId
      || snapshot.turns.some(turn => turn.sessionId !== session.id))) {
      throw new Error("Provider transcript snapshot has mismatched session ownership");
    }
    return snapshot;
  }

  async inspectConversation(sessionId: string, record: import("./transcript-archive").ArchivedDelegationTranscript) {
    const session = this.requireOpenSession(sessionId);
    const owner = record.session;
    if (session.providerId !== owner.providerId || session.mode !== owner.mode || session.profileSlot !== owner.profileSlot
      || session.conversationId !== owner.conversationId || this.getSessionSnapshot(sessionId).accountFingerprint !== owner.accountFingerprint) {
      throw new Error("Conversation inspection has mismatched ownership");
    }
    return await this.requireProvider(session.providerId).inspectConversation?.(session, record) ?? { state: "unproven" as const };
  }

  private requireProvider(providerId: WebProviderId): WebDelegationProvider {
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error(`web delegation provider is not registered: ${providerId}`);
    return provider;
  }

  private requireSession(sessionId: string): DelegationSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`web delegation session is not owned by this manager: ${sessionId}`);
    return session;
  }

  private requireOpenSession(sessionId: string): DelegationSession {
    const session = this.requireSession(sessionId);
    if (session.status !== "ready") throw new Error(`web delegation session is ${session.status}: ${sessionId}`);
    return session;
  }
}

function validateProfileSlot(slot: number): void {
  if (!Number.isSafeInteger(slot) || slot < 1 || slot > 99) {
    throw new Error("web delegation profile slot must be an integer from 1 to 99");
  }
}
