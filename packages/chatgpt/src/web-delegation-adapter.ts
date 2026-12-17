import { WebAskRefusal } from "@tela/web-delegation-core";
import { EventEmitter, once } from "node:events";
import { randomUUID } from "node:crypto";
import { BROWSER_MAIN_FRAME_HTTP_STATUS, BROWSER_PAGE_AUTOMATION, waitForDomMutationOrRecheck, type BrowserHost, type BrowserSurfaceLease } from "@tela/browser-host";
import { emitDiagnosticEvent } from "@tela/core";
import {
  classifyDelegationFailure,
  DelegationProviderFailureError,
  hasRemoteCleanupReceipt,
} from "@tela/web-delegation-core";
import type {
  ArchivedDelegationTranscript, DelegationSession, DelegationTurn, ProviderModel, SaveDelegationTranscriptInput,
  SubmitDelegationTurnInput, WebDelegationProvider, WebExecutionMode, WebProviderCapabilities, WebConversationKind,
} from "@tela/web-delegation-core";
import { requireProven, type ChatGptPromptProvider, type ChatGptPromptHandle, type ChatGptPromptRequest } from "./index";
import {
  ChatGptSemanticProvider,
  clearApprovedExistingDraft,
  readExistingDraftError,
  type ChatGptSemanticProviderOptions,
} from "./semantic-provider";
import {
  chatGptWebFamilyKey, chatGptWebModelId, discoverChatGptWebModelFamilies, selectChatGptWebModel,
  type ChatGptWebEffort, type ChatGptWebModelFamily,
} from "./model-picker";
import { canonicalChatGptConversationId, CHATGPT_SAVED_CHAT_URL, CHATGPT_TEMPORARY_CHAT_URL, isChatGptTemporaryChatUrl } from "./session";
import {
  CHATGPT_SURFACE_DRIVER,
  isChatGptExistingDraftError,
  type ChatGptExistingDraftSummary,
  type ChatGptSurfaceSnapshot,
} from "./surface";
import { observeChatGptAccountIdentity } from "./account-identity";
import { hasSteeringActivity, unresolvedDelegationTurn } from "@tela/web-delegation-core";
import { expectedConversationAuthors, inspectChatGptConversationDetail, type AuthorMismatchDiagnostic, type ChatGptOwnershipInspection, type ChatGptOwnershipReason } from "./conversation-ownership";
import { describeHistoryEntry, HistoryRenameFence, hasAgentHistoryPrefix, historyConversationFingerprint, historyFailureCode, historyPrefixState, mutateChatGptHistory, observeChatGptHistoryPrefix, observeChatGptHistoryTitle, waitForChatGptHistoryTitle, type ObservedHistoryPrefix } from "./history-ui";

export interface ChatGptWebDelegationAdapterOptions {
  /** Host must be owned by this exact profile slot. */
  readonly browserHost: BrowserHost;
  readonly profileSlot: number;
  readonly accountFingerprint?: string;
  readonly modelId?: string;
  readonly reasoningEffort?: ChatGptWebEffort;
  readonly connectorName?: string;
  readonly profileUserDataDir?: string;
  readonly approvalAutomationMode?: ChatGptSemanticProviderOptions["approvalAutomationMode"];
  readonly approvalAutomationDelayMs?: number;
  /** Explicit per-call opt-in to clear an existing composer draft before sending. */
  readonly replaceDraft?: boolean;
  readonly semanticProvider?: ChatGptPromptProvider;
  readonly discoverModels?: typeof discoverChatGptWebModelFamilies;
  readonly selectModel?: typeof selectChatGptWebModel;
}

interface OwnedSession {
  readonly session: DelegationSession;
  readonly surface: BrowserSurfaceLease;
  readonly controller: AbortController;
  readonly model: ProviderModel;
  readonly reasoningEffort: ChatGptWebEffort;
  readonly familyKey: string;
  readonly turns: Map<string, DelegationTurn>;
  readonly changes: EventEmitter;
  revision: number;
  conversationId: string | undefined;
  activeTurn: string | undefined;
  activeHandle: ChatGptPromptHandle | undefined;
  blocked: boolean;
  closing: boolean;
  modelVerified: boolean;
  readonly createdHere: boolean;
  renameFence?: HistoryRenameFence;
}

function modelSnapshot(family: ChatGptWebModelFamily): ProviderModel {
  return Object.freeze({
    selectionId: chatGptWebModelId(family.key), displayName: family.label,
    provider: "chatgpt", mode: "chat", available: true, locked: false,
    supportsAuto: false, reasoningEfforts: Object.freeze([...family.availableEfforts]),
  });
}

/** Bridges the existing semantic execution boundary; no DOM selection or approval logic here. */
export class ChatGptWebDelegationAdapter implements WebDelegationProvider {
  readonly id = "chatgpt" as const;
  readonly supportedModes = ["chat"] as const;
  private readonly semantic: NonNullable<ChatGptWebDelegationAdapterOptions["semanticProvider"]>;
  private readonly sessions = new Map<string, OwnedSession>();
  private readonly conversationOwners = new Map<string, string>();
  private catalog: readonly ChatGptWebModelFamily[] | undefined;
  private discovery: Promise<readonly ChatGptWebModelFamily[]> | undefined;
  private lastExistingDraft: ChatGptExistingDraftSummary | undefined;

  constructor(private readonly options: ChatGptWebDelegationAdapterOptions) {
    if (!Number.isSafeInteger(options.profileSlot) || options.profileSlot < 1 || options.profileSlot > 99) {
      throw new Error("ChatGPT profile slot must be an integer from 1 to 99");
    }
    this.semantic = options.semanticProvider ?? new ChatGptSemanticProvider({
      ...(options.profileUserDataDir !== undefined ? { profileUserDataDir: options.profileUserDataDir } : {}),
      ...(options.connectorName !== undefined ? { connectorName: options.connectorName } : {}),
      ...(options.approvalAutomationMode !== undefined ? { approvalAutomationMode: options.approvalAutomationMode } : {}),
      ...(options.approvalAutomationDelayMs !== undefined ? { approvalAutomationDelayMs: options.approvalAutomationDelayMs } : {}),
    });
  }

  async getCapabilities(): Promise<WebProviderCapabilities> {
    return { modes: this.supportedModes, connectors: true, approvals: true,
      models: (await this.discoverFamilies()).map(modelSnapshot) };
  }

  private async discoverFamilies(): Promise<readonly ChatGptWebModelFamily[]> {
    if (!this.discovery) {
      this.discovery = (async () => {
        const id = randomUUID();
        const surface = await this.options.browserHost.acquire({ taskId: "chatgpt-models-" + id, epochId: id });
        try {
          await surface.navigate(CHATGPT_SAVED_CHAT_URL);
          const capabilities = await this.semantic.observeCapabilities(surface);
          const isExistingDraft = capabilities.state === "probable"
            && (capabilities.reason === "composer_existing_draft" || capabilities.reason === "composer_draft_not_settled");
          if (!isExistingDraft) requireProven(capabilities);
          const families = await (this.options.discoverModels ?? discoverChatGptWebModelFamilies)(surface);
          this.catalog = families;
          return families;
        } finally { await this.options.browserHost.release(surface.leaseId); }
      })();
    }
    const pending = this.discovery;
    try { return await pending; }
    finally { if (this.discovery === pending) this.discovery = undefined; }
  }

  async openSession(input: { readonly mode: WebExecutionMode; readonly profileSlot: number; readonly conversationId?: string; readonly kind?: WebConversationKind;
    readonly expectedAccountFingerprint?: string }): Promise<DelegationSession> {
    if (input.mode !== "chat") throw new Error("ChatGPT web delegation supports only chat mode");
    if (input.profileSlot !== this.options.profileSlot) throw new Error("ChatGPT browser host is bound to a different profile slot");
    if (input.expectedAccountFingerprint !== undefined && input.expectedAccountFingerprint !== this.options.accountFingerprint) {
      throw new WebAskRefusal("target_mismatch", "Current provider account does not match the conversation owner", "provider_open");
    }
    const id = randomUUID();
    const conversationId = input.conversationId;
    const temporary = input.kind === "temporary";
    if (temporary && conversationId !== undefined) throw new Error("Temporary Chat cannot reopen a conversation");
    const url = temporary ? CHATGPT_TEMPORARY_CHAT_URL
      : conversationId === undefined ? CHATGPT_SAVED_CHAT_URL : CHATGPT_SAVED_CHAT_URL + "c/" + conversationId;
    if (conversationId !== undefined && canonicalChatGptConversationId(url) !== conversationId) {
      throw new Error("ChatGPT conversation id is invalid");
    }
    // A normal ask selects and verifies the requested family on its own surface.
    // Enumerating the catalog would temporarily switch to unrelated models.
    const effort = this.options.reasoningEffort ?? "high";
    const latest = chatGptWebFamilyKey("Latest");
    const catalog = this.catalog ?? (this.options.modelId !== undefined ? await this.discoverFamilies() : undefined);
    const family = catalog
      ? catalog.find(candidate => chatGptWebModelId(candidate.key) === (this.options.modelId ?? chatGptWebModelId(latest)))
      : { key: latest, label: "Latest", availableEfforts: [effort] };
    if (!family) throw new Error("Requested ChatGPT model is unavailable; choose an advertised model");
    if (!family.availableEfforts.includes(effort)) throw new Error("Requested ChatGPT reasoning effort is unavailable");
    if (conversationId !== undefined) this.claimConversation(conversationId, id);
    let surface: BrowserSurfaceLease | undefined;
    const controller = new AbortController();
    try {
      surface = await this.options.browserHost.acquire({ taskId: id, epochId: id });
      try { await surface.navigate(url); }
      catch (error) { if (!conversationId || !this.isConversationHttpMissing(surface, conversationId)) throw error; }
      await this.assertRoute(surface, conversationId, controller.signal, temporary);
      let capabilities = await this.semantic.observeCapabilities(surface, controller.signal);
      const initialRouteSnapshot = await this.assertRoute(surface, conversationId, controller.signal, temporary);
      if (capabilities.state !== "proven") {
        const driver = surface.capability(CHATGPT_SURFACE_DRIVER);
        const snapshot = initialRouteSnapshot;
        if (snapshot?.contextLimit?.observed) {
          const detail = snapshot.contextLimit.detail ?? "ChatGPT conversation reached its maximum length";
          throw new DelegationProviderFailureError(detail, classifyDelegationFailure({
            code: "context_limit",
            detail,
            submissionState: "not_submitted",
          }));
        }
        if (capabilities.state === "probable"
          && (capabilities.reason === "composer_existing_draft" || capabilities.reason === "composer_draft_not_settled")) {
          const ready = snapshot?.composers.filter(item => item.visible && item.editable && item.ownedByChatGptForm) ?? [];
          const composer = ready.length === 1 ? ready[0]! : undefined;
          if (driver && snapshot && composer && composer.textLength > 0) {
            if (this.options.replaceDraft === true) {
              await clearApprovedExistingDraft(driver, snapshot, controller.signal);
              capabilities = await this.semantic.observeCapabilities(surface, controller.signal);
              await this.assertRoute(surface, conversationId, controller.signal, temporary);
            } else {
              throw await readExistingDraftError(driver, composer, controller.signal);
            }
          }
        }
        if (capabilities.state !== "proven") requireProven(capabilities);
      }
      const now = new Date().toISOString();
      // The common manager keeps this exact handle. Its conversation identity can
      // become known after the first accepted send, without changing session ID.
      const session: DelegationSession = Object.freeze({
        id, providerId: this.id, mode: "chat" as const, profileSlot: input.profileSlot,
        get conversationId() { return state.conversationId; },
        ...(temporary ? { kind: "temporary" as const } : {}),
        ...(this.options.accountFingerprint !== undefined ? { accountFingerprint: this.options.accountFingerprint } : {}),
        status: "ready" as const, createdAt: now,
        get updatedAt() { return [...state.turns.values()].at(-1)?.updatedAt ?? now; },
      }) as DelegationSession;
      const state: OwnedSession = {
        session, surface, controller, model: modelSnapshot(family), reasoningEffort: effort, familyKey: family.key,
        turns: new Map(), changes: new EventEmitter(), revision: 0, conversationId, activeTurn: undefined,
        activeHandle: undefined,
        blocked: false, closing: false, modelVerified: false,
        createdHere: !temporary && conversationId === undefined,
      };
      this.sessions.set(id, state);
      if (conversationId !== undefined) {
        await this.observeReopenedHistoryPrefix(surface, conversationId, controller.signal);
      }
      return session;
    } catch (error) {
      controller.abort(error);
      try { if (surface) await this.options.browserHost.release(surface.leaseId); }
      finally { if (conversationId !== undefined) this.releaseConversation(conversationId, id); }
      throw error;
    }
  }

  /** Best-effort single-shot prefix observation on verified natural reopen only.
   * Never throws or alters open/ask behavior. */
  private async observeReopenedHistoryPrefix(surface: BrowserSurfaceLease, conversationId: string, signal: AbortSignal): Promise<void> {
    const conversationFingerprint = historyConversationFingerprint("chatgpt", conversationId);
    if (!conversationFingerprint) return;
    let prefix: ObservedHistoryPrefix = { state: "unobserved", linkCount: 0 };
    const timeout = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const bounded = AbortSignal.any([signal, timeout.signal]);
      const probe = observeChatGptHistoryPrefix(surface, conversationId, bounded);
      probe.catch(() => undefined);
      prefix = await Promise.race([
        probe,
        new Promise<ObservedHistoryPrefix>(resolve => {
          timer = setTimeout(() => { timeout.abort(); resolve({ state: "unobserved", linkCount: 0 }); }, 1000);
        }),
      ]);
    } catch {
      // Best-effort diagnostic only: never fail or alter session reopen / ask.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    emitDiagnosticEvent("chatgpt_tela_work", "web_history_prefix_observed", {
      observation_context: "follow_up_reopen",
      prefix_state: prefix.state,
      link_count: prefix.linkCount,
      ...(prefix.titleLength !== undefined ? { title_length: prefix.titleLength } : {}),
      conversation_fingerprint: conversationFingerprint,
    });
  }

  async submitTurn(session: DelegationSession, input: SubmitDelegationTurnInput): Promise<DelegationTurn> {
    const state = this.requireSession(session);
    if (!input.prompt.trim()) throw new Error("ChatGPT prompt must be non-empty");
    if (state.activeTurn) throw new Error("ChatGPT session already has an active turn");
    if (session.kind === "temporary" && state.turns.size) throw new Error("Temporary Chat is a one-shot session");
    if (state.blocked) throw new Error("ChatGPT session requires recovery before another submission");
    this.lastExistingDraft = undefined;
    const id = randomUUID();
    state.activeTurn = id;
    const now = new Date().toISOString();
    let turn: DelegationTurn = Object.freeze({
      id, sessionId: session.id, status: "running", prompt: input.prompt, createdAt: now, updatedAt: now,
      submissionState: "not_submitted",
    });
    state.turns.set(id, turn);
    let intent = false;
    try {
      await this.assertRoute(state.surface, state.conversationId, state.controller.signal, session.kind === "temporary");
      await this.assertNotContextLimited(state.surface, state.controller.signal);
      await (this.options.selectModel ?? selectChatGptWebModel)(state.surface,
        { familyKey: state.familyKey, effort: state.reasoningEffort }, state.controller.signal);
      state.modelVerified = true;
      await this.assertRoute(state.surface, state.conversationId, state.controller.signal, session.kind === "temporary");
      const request: ChatGptPromptRequest = {
        sessionId: session.id, turnId: id, prompt: input.prompt,
        ...(this.options.connectorName !== undefined ? { useConnector: true as const } : {}),
        ...(input.replaceDraft === true || this.options.replaceDraft === true ? { replaceDraft: true } : {}),
        beforePrepare: async () => {
          await this.assertRoute(state.surface, state.conversationId, state.controller.signal, session.kind === "temporary");
          await this.assertNotContextLimited(state.surface, state.controller.signal);
        },
        beforeSend: async () => {
          await this.assertRoute(state.surface, state.conversationId, state.controller.signal, session.kind === "temporary");
          await this.assertNotContextLimited(state.surface, state.controller.signal);
          intent = true;
          return async () => { intent = false; };
        },
        onRecoveryProof: async proof => {
          if (session.kind === "temporary") return;
          if (state.conversationId !== undefined && state.conversationId !== proof.conversationId) {
            throw new Error("ChatGPT accepted turn belongs to a different conversation");
          }
          if (canonicalChatGptConversationId(CHATGPT_SAVED_CHAT_URL + "c/" + proof.conversationId) !== proof.conversationId) {
            throw new Error("ChatGPT recovery conversation id is invalid");
          }
          this.claimConversation(proof.conversationId, session.id);
          state.conversationId = proof.conversationId;
          // A new chat usually gets its canonical route only after acceptance;
          // its submission record must name the conversation it created.
          const current = state.turns.get(id);
          if (current?.chatGptRecovery && current.chatGptRecovery.conversationId === undefined) {
            turn = this.updateTurn(state, current, {
              chatGptRecovery: { ...current.chatGptRecovery, conversationId: proof.conversationId } });
          }
        },
        ...(input.onRecoveryCheckpoint ? { onRecoveryCheckpoint: async checkpoint => {
          turn = this.updateTurn(state, turn, { chatGptRecovery: checkpoint });
          await input.onRecoveryCheckpoint!(checkpoint);
        } } : {}),
      };
      if (state.createdHere && state.turns.size === 1 && this.options.accountFingerprint) {
        state.renameFence = new HistoryRenameFence(state.surface, state.controller.signal);
      }
      const handle = requireProven(await this.semantic.submitPrompt(state.surface, request, state.controller.signal));
      if (handle.sessionId !== session.id || handle.turnId !== id || !handle.providerTurnId.trim()) {
        throw new Error("ChatGPT returned a turn handle with mismatched ownership");
      }
      turn = this.updateTurn(state, turn, { submissionState: "submitted" });
      state.activeHandle = handle;
      void this.consumeEvents(state, turn, handle);
      return turn;
    } catch (error) {
      delete state.renameFence;
      state.activeTurn = undefined;
      state.activeHandle = undefined;
      // A failed observation after activation is not permission to send again.
      state.blocked = intent;
      if (!intent && isChatGptExistingDraftError(error)) {
        this.lastExistingDraft = error.draft;
      }
      const detail = errorMessage(error);
      const failure = !intent && error instanceof DelegationProviderFailureError
        ? error.failure
        : classifyDelegationFailure({ detail, submissionState: intent ? "unconfirmed" : "not_submitted" });
      return this.updateTurn(state, turn, {
        status: "failed", error: (intent ? "Submission outcome unconfirmed: " : "") + detail,
        ...failure, failure,
        ...(!intent ? { completedAt: new Date().toISOString() } : {}),
      });
    }
  }

  async steerTurn(
    session: DelegationSession,
    turnId: string,
    instruction: string,
    operationId: string,
  ): Promise<{ status: "not_submitted" | "queued" | "accepted" | "unknown"; error?: string }> {
    if (!instruction.trim()) {
      return { status: "not_submitted", error: "ChatGPT steering instruction must be non-empty" };
    }
    if (!operationId.trim()) {
      return { status: "not_submitted", error: "ChatGPT steering operationId must be non-empty" };
    }
    let state: OwnedSession;
    try {
      state = this.requireSession(session);
    } catch (error) {
      return { status: "not_submitted", error: errorMessage(error) };
    }
    if (state.blocked) {
      return { status: "not_submitted", error: "ChatGPT session requires recovery before steering" };
    }
    if (state.activeTurn !== turnId || !state.activeHandle || state.activeHandle.turnId !== turnId) {
      return { status: "not_submitted", error: "ChatGPT steering requires an active matching turn in this session" };
    }
    const activeTurn = state.turns.get(turnId);
    if (!activeTurn || (activeTurn.status !== "running" && activeTurn.status !== "waiting_approval")) {
      return { status: "not_submitted", error: "ChatGPT turn is not currently running" };
    }
    if (!this.semantic.steerPrompt) {
      return { status: "not_submitted", error: "ChatGPT semantic provider does not support steering" };
    }
    const verifyOwnership = async (): Promise<void> => {
      if (state.closing || state.activeTurn !== turnId || !state.activeHandle) {
        throw new Error("ChatGPT active turn ended before steering");
      }
      // A just-submitted chat can already be at /c/local-chatgpt:… .
      // Before canonical proof, the semantic owner checks the accepted route and author.
      if (!state.createdHere || state.conversationId !== undefined) {
        await this.assertRoute(state.surface, state.conversationId, state.controller.signal, session.kind === "temporary");
      }
      if (this.options.accountFingerprint !== undefined && state.surface.capability(BROWSER_PAGE_AUTOMATION)) {
        const identity = await observeChatGptAccountIdentity(state.surface, state.controller.signal);
        if (identity.accountFingerprint !== this.options.accountFingerprint) {
          throw new Error("Current provider account does not match the ChatGPT session owner");
        }
      }
    };
    try {
      await verifyOwnership();
    } catch (error) {
      return { status: "not_submitted", error: errorMessage(error) };
    }
    const result = await this.semantic.steerPrompt(state.surface, state.activeHandle, {
      sessionId: session.id,
      turnId,
      instruction,
      operationId,
      beforeSend: async () => { await verifyOwnership(); },
    }, state.controller.signal);
    if (result.status === "accepted" || result.status === "queued") {
      const current = state.turns.get(turnId);
      if (current && state.activeTurn === turnId) {
        this.updateTurn(state, current, {
          steeringInputBytes: (current.steeringInputBytes ?? 0) + Buffer.byteLength(instruction, "utf8"),
        });
      }
    }
    return result;
  }

  /** Reopens only a recorded remote conversation. No capabilities, composer,
   * model picker, connector selection or submit method runs on this path. */
  async recoverArchivedTurn(record: ArchivedDelegationTranscript,
    onUpdate: (turn: DelegationTurn) => void | Promise<void>): Promise<{ turn: DelegationTurn; reason?: string }> {
    if (record.session.providerId !== this.id || record.session.mode !== "chat"
      || record.session.profileSlot !== this.options.profileSlot || record.session.kind === "temporary"
      || record.session.status !== "ready") throw new Error("ChatGPT recovery session ownership is invalid");
    const pending = record.turns.filter(unresolvedDelegationTurn);
    if (pending.length !== 1) throw new Error("ChatGPT recovery requires exactly one unresolved archived turn");
    let turn = pending[0]!;
    if (record.turns.at(-1) !== turn || record.session.remoteDeletedAt) return { turn, reason: "turn_blocked" };
    const recovery = turn.chatGptRecovery;
    if (!recovery?.conversationId) return { turn, reason: "conversation_missing" };
    if (hasSteeringActivity(turn)) return { turn, reason: "steering_lineage_unconfirmed" };
    if ([...this.sessions.values()].some(state => state.conversationId === recovery.conversationId && state.activeTurn))
      return { turn, reason: "turn_blocked" };
    if (canonicalChatGptConversationId(CHATGPT_SAVED_CHAT_URL + "c/" + recovery.conversationId) !== recovery.conversationId
      || record.session.conversationId && record.session.conversationId !== recovery.conversationId)
      return { turn, reason: "conversation_mismatch" };
    if (!recovery.baselineComplete) return { turn, reason: "baseline_incomplete" };
    if (!this.semantic.reconcilePrompt) return { turn, reason: "reconciliation_unavailable" };
    let surface: BrowserSurfaceLease;
    try { surface = await this.options.browserHost.acquire({ taskId: record.session.id, epochId: record.session.id }); }
    catch { return { turn, reason: "browser_unavailable" }; }
    const controller = new AbortController();
    try {
      let identity: Awaited<ReturnType<typeof observeChatGptAccountIdentity>>;
      try {
        await surface.navigate(CHATGPT_SAVED_CHAT_URL + "c/" + recovery.conversationId);
        identity = await observeChatGptAccountIdentity(surface, controller.signal);
      } catch { return { turn, reason: "observation_unavailable" }; }
      if (!record.session.accountFingerprint || identity.accountFingerprint !== record.session.accountFingerprint
        || this.options.accountFingerprint !== record.session.accountFingerprint)
        return { turn, reason: "account_unconfirmed" };
      let adoption: Awaited<ReturnType<NonNullable<ChatGptPromptProvider["reconcilePrompt"]>>>;
      try {
        adoption = await this.semantic.reconcilePrompt(surface, {
          sessionId: record.session.id, turnId: turn.id, recovery, finalOnly: true, archivedHistory: record,
        }, controller.signal);
      } catch { return { turn, reason: "observation_unavailable" }; }
      if (adoption.state !== "adopted") return { turn, reason: adoption.reason };
      const event = adoption.terminal;
      if (!event) return { turn, reason: "answer_not_complete" };
      if (event.providerTurnId !== adoption.handle.providerTurnId)
        throw new Error("Recovered ChatGPT event belongs to another user turn");
      { const { error: _error, code: _code, failure: _failure, fallback: _fallback,
          pendingApproval: _approval, answer: _answer, completedAt: _completedAt,
          quotaExhausted: _quota, remainingPercent: _remaining, resetAt: _reset, ...adopted } = turn;
        turn = { ...adopted, status: "running", submissionState: "submitted", updatedAt: new Date().toISOString() }; }
      if (event.kind === "completed") {
        turn = { ...turn, status: "completed", answer: event.answer,
          completedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      } else {
        const failure = classifyDelegationFailure({ detail: event.detail, submissionState: "submitted",
          ...(event.failureCode ? { code: event.failureCode } : {}) });
        turn = { ...turn, status: "failed", error: event.detail, ...failure, failure,
          completedAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      }
      await onUpdate(turn);
      return { turn };
    } finally {
      controller.abort();
      await this.options.browserHost.release(surface.leaseId);
    }
  }

  private async inspectConversationDetail(active: DelegationSession, record: ArchivedDelegationTranscript): Promise<ChatGptOwnershipInspection> {
    const state = this.requireSession(active);
    const { session } = record;
    if (session.providerId !== this.id || session.mode !== "chat" || session.profileSlot !== this.options.profileSlot
      || session.kind !== "saved" || session.ownership !== "created" || !session.ownershipReceipt
      || !session.conversationId) return { state: "unproven", reason: "receipt_invalid" };
    if (!session.accountFingerprint || session.accountFingerprint !== this.options.accountFingerprint)
      return { state: "unproven", reason: "account_mismatch" };
    if (state.conversationId !== session.conversationId) return { state: "unproven", reason: "route_mismatch" };
    if (state.activeTurn || record.turns.some(unresolvedDelegationTurn)) return { state: "unproven", reason: "turn_blocked" };
    const surface = state.surface;
    const signal = state.controller.signal;
    let identity: Awaited<ReturnType<typeof observeChatGptAccountIdentity>>;
    try {
      identity = await observeChatGptAccountIdentity(surface, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      return { state: "unproven", reason: "observation_failed" };
    }
    if (identity.accountFingerprint !== session.accountFingerprint) throw new WebAskRefusal("target_mismatch", "Current provider account does not match the conversation owner", "provider_open");
    try {
      const driver = surface.capability(CHATGPT_SURFACE_DRIVER);
      if (!driver) return { state: "unproven", reason: "observation_failed" };
      return inspectChatGptConversationDetail(record, await driver.observe(signal, undefined, expectedConversationAuthors(record)), identity.accountFingerprint);
    } catch (error) {
      if (signal.aborted) throw error;
      // No positive proof: keep the receipt, never release or delete.
      return { state: "unproven", reason: "observation_failed" };
    }
  }

  async inspectConversation(active: DelegationSession, record: ArchivedDelegationTranscript): Promise<"owned" | "user_continued" | "unproven"> {
    return (await this.inspectConversationDetail(active, record)).state;
  }

  /** One best-effort prefix attempt on the original completed first-turn lease. */
  async renameCreatedConversation(record: ArchivedDelegationTranscript): Promise<void> {
    const id = record.session.conversationId;
    const conversationFingerprint = historyConversationFingerprint("chatgpt", id);
    const skip = (skipReason: string, extra: Record<string, string | number | boolean> = {}) => {
      emitDiagnosticEvent("chatgpt_tela_work", "web_history_rename_skipped", {
        action: "rename", phase: "eligibility", skip_reason: skipReason,
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
        ...extra,
      });
    };
    if (record.session.providerId !== this.id) { skip("provider_mismatch"); return; }
    if (record.session.kind === "temporary") { skip("temporary_chat"); return; }
    if (record.session.usage?.submittedTurns !== 1 || record.turns.length !== 1) { skip("not_first_turn"); return; }
    if (record.turns[0]?.status !== "completed") { skip("turn_not_completed", { status: record.turns[0]?.status ?? "unknown" }); return; }
    if (!hasRemoteCleanupReceipt(record) || !id) { skip("receipt_missing"); return; }
    // Archive identity may differ from the provider lease identity.
    const byConversation = [...this.sessions.values()].filter(s => s.conversationId === id);
    if (byConversation.length === 0) { skip("lease_missing"); return; }
    const createdHere = byConversation.filter(s => s.createdHere);
    if (createdHere.length === 0) { skip("lease_not_created_here"); return; }
    const open = createdHere.filter(s => !s.closing);
    if (open.length === 0) { skip("lease_closing"); return; }
    const matchingTurn = open.filter(s => s.turns.size === 1 && !s.activeTurn
      && s.turns.get(record.turns[0]!.id)?.status === "completed");
    if (matchingTurn.length === 0) { skip("lease_turn_mismatch"); return; }
    const matches = matchingTurn.filter(s => s.renameFence);
    if (matches.length === 0) { skip("fence_missing"); return; }
    if (matches.length > 1) { skip("lease_ambiguous", { lease_count: matches.length }); return; }
    const state = matches[0]!;
    const fence = state.renameFence;
    delete state.renameFence;
    if (!fence) { skip("fence_missing"); return; }
    const signal = AbortSignal.any([state.controller.signal, AbortSignal.timeout(20000)]);
    const fencedSignal = fence.inputSignal ? AbortSignal.any([signal, fence.inputSignal]) : signal;
    try {
      if (!fence.intact()) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_history_mutation_unproven", {
          action: "rename", phase: "title", reason_class: "input_ownership_unproven",
          ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
        });
        return;
      }
      const title = await waitForChatGptHistoryTitle(state.surface, id, () => fence.intact(), fencedSignal, true);
      if (!title) return;
      if (hasAgentHistoryPrefix(title)) {
        skip("already_prefixed", { phase: "title", prefix_state: "present", title_length: title.length });
        return;
      }
      let ownershipDiag: { reason?: ChatGptOwnershipReason; authorDiagnostic?: AuthorMismatchDiagnostic } | undefined;
      await mutateChatGptHistory(state.surface, id, "rename", title, async () => {
        if (!fence.intact()) return false;
        ownershipDiag = undefined;
        try {
          const result = await this.inspectConversationDetail(state.session, record);
          if (result.reason) ownershipDiag = { reason: result.reason, ...(result.state === "unproven" && result.authorDiagnostic ? { authorDiagnostic: result.authorDiagnostic } : {}) };
          return result.state === "owned" && fence.intact();
        } catch (error) {
          if (error instanceof WebAskRefusal && error.code === "target_mismatch") ownershipDiag = { reason: "account_mismatch" };
          throw error;
        }
      }, fencedSignal, () => ownershipDiag);
    } catch (error) {
      emitDiagnosticEvent("chatgpt_tela_work", "web_history_mutation_unproven", {
        action: "rename", phase: "title", reason_class: historyFailureCode(error),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
    }
  }

  /** Maintenance deliberately bypasses model discovery, composer preparation,
   * and submit/recovery. The caller holds an exclusive profile broker job. */
  async cleanupConversation(record: ArchivedDelegationTranscript, stillCurrent: () => boolean,
    signal?: AbortSignal): Promise<"deleted" | "already_missing" | "user_continued" | "unproven"> {
    const { session } = record;
    const id = session.conversationId;
    if (!hasRemoteCleanupReceipt(record) || session.providerId !== this.id || session.profileSlot !== this.options.profileSlot
      || session.accountFingerprint !== this.options.accountFingerprint || !id
      || canonicalChatGptConversationId(CHATGPT_SAVED_CHAT_URL + "c/" + id) !== id
      || this.conversationOwners.has(id.toLowerCase()) || !stillCurrent()) return "unproven";
    const url = CHATGPT_SAVED_CHAT_URL + "c/" + id;
    const leaseId = randomUUID();
    const ownerSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(45000)]);
    const conversationFingerprint = historyConversationFingerprint("chatgpt", id);
    const surface = await this.options.browserHost.acquire({ taskId: "chatgpt-cleanup-" + leaseId, epochId: leaseId });
    let phase = "observe_target";
    let ownershipDiag: { reason?: ChatGptOwnershipReason; authorDiagnostic?: AuthorMismatchDiagnostic } | undefined;
    const unproven = (reason = ownershipDiag?.reason) => {
      emitDiagnosticEvent("chatgpt_tela_work", "web_history_cleanup_unproven", {
        phase,
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
        ...(reason ? { ownership_reason: reason } : {}),
        ...(reason === "author_mismatch" ? ownershipDiag?.authorDiagnostic : {}),
      });
      return "unproven" as const;
    };
    try {
      const page = surface.capability(BROWSER_PAGE_AUTOMATION);
      const driver = surface.capability(CHATGPT_SURFACE_DRIVER);
      if (!driver) return unproven("observation_failed");
      const httpMissing = () => this.isConversationHttpMissing(surface, id);
      const navigate = async () => {
        ownerSignal.throwIfAborted();
        try { await surface.navigate(url); }
        catch (error) { if (!httpMissing()) throw error; }
      };
      const observe = async (): Promise<"owned" | "user_continued" | "missing" | "unproven"> => {
        ownershipDiag = undefined;
        if (!stillCurrent() || ownerSignal.aborted) { ownershipDiag = { reason: "observation_failed" }; return "unproven"; }
        const identity = await observeChatGptAccountIdentity(surface, ownerSignal);
        if (identity.accountFingerprint !== session.accountFingerprint) { ownershipDiag = { reason: "account_mismatch" }; return "unproven"; }
        const snapshot = await driver.observe(ownerSignal, undefined, expectedConversationAuthors(record));
        const observedId = canonicalChatGptConversationId(snapshot.url);
        const namedUnavailable = snapshot.unavailableConversationId?.toLowerCase() === id.toLowerCase();
        const noConversationContent = snapshot.turns.length === 0
          && !snapshot.approval?.cardCount && !snapshot.approvalCards?.some(card => card.cardCount);
        const emptyComposer = !snapshot.composers.some(composer => composer.textLength || composer.attachmentNames.length || composer.connectorFingerprints.length);
        if (observedId !== id) {
          if (noConversationContent && (namedUnavailable || httpMissing())) return "missing";
          ownershipDiag = { reason: "route_mismatch" };
          return "unproven";
        }
        if (snapshot.conversationUnavailable || namedUnavailable || httpMissing()) {
          const empty = noConversationContent && emptyComposer;
          if (!empty) ownershipDiag = { reason: "observation_failed" };
          return empty ? "missing" : "unproven";
        }
        const inspected = inspectChatGptConversationDetail(record, snapshot, identity.accountFingerprint);
        if (inspected.reason) ownershipDiag = { reason: inspected.reason, ...(inspected.state === "unproven" && inspected.authorDiagnostic ? { authorDiagnostic: inspected.authorDiagnostic } : {}) };
        return inspected.state;
      };
      // The conversation turns, sidebar and redirected not-found toast render
      // asynchronously after navigation completes.
      const rendered = async <T>(read: () => Promise<T | undefined>, timeoutMs = 10000): Promise<T | undefined> => {
        if (!page) return read();
        const deadline = AbortSignal.any([ownerSignal, AbortSignal.timeout(timeoutMs)]);
        while (stillCurrent() && !deadline.aborted) {
          const revision = await page.mutationRevision(deadline);
          const value = await read();
          if (value !== undefined) return value;
          try { await waitForDomMutationOrRecheck(page, revision, deadline); } catch { return undefined; }
        }
        return undefined;
      };
      const conversation = () => rendered(async () => {
        const state = await observe();
        return state === "unproven" ? undefined : state;
      });
      await navigate();
      const before = await conversation() ?? "unproven";
      if (before === "missing") return "already_missing";
      if (before !== "owned") return before === "user_continued" ? before : unproven();
      phase = "observe_history_title";
      ownershipDiag = undefined;
      const title = await rendered(() => observeChatGptHistoryTitle(surface, id, ownerSignal), 5000);
      emitDiagnosticEvent("chatgpt_tela_work", "web_history_prefix_observed", {
        observation_context: "cleanup_reopen",
        prefix_state: historyPrefixState(title),
        link_count: title ? 1 : 0,
        ...(title ? { title_length: title.length } : {}),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      if (!title) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_history_structure", await describeHistoryEntry(surface, id, ownerSignal));
        return unproven();
      }
      phase = "dispatch_delete";
      ownershipDiag = undefined;
      const dispatched = await mutateChatGptHistory(surface, id, "delete", title,
        async () => await observe() === "owned", ownerSignal, () => ownershipDiag);
      if (!dispatched) return unproven();
      // A click or disappearance from the sidebar is not a deletion receipt.
      // Navigate away and reopen the same exact route; no second Delete click.
      phase = "verify_reopen";
      ownershipDiag = undefined;
      await surface.navigate(CHATGPT_SAVED_CHAT_URL);
      await navigate();
      return await conversation() === "missing" ? "deleted" : unproven();
    } catch {
      return unproven(ownershipDiag?.reason ?? "observation_failed");
    } finally {
      await this.options.browserHost.release(surface.leaseId);
    }
  }

  async turnRevision(session: DelegationSession, _turnId: string): Promise<number> {
    return this.requireSession(session).revision;
  }

  async waitForTurnChange(session: DelegationSession, _turnId: string, revision: number, signal?: AbortSignal): Promise<void> {
    const state = this.requireSession(session);
    if (state.revision !== revision) return;
    const owner = signal ? AbortSignal.any([signal, state.controller.signal]) : state.controller.signal;
    await once(state.changes, "change", { signal: owner });
  }

  async observeTurn(session: DelegationSession, turnId: string): Promise<DelegationTurn | undefined> {
    const state = this.requireSession(session);
    const turn = state.turns.get(turnId);
    if (!turn || state.activeTurn !== turnId) return turn;
    return this.projectApproval(state, turn);
  }

  /** Exact session/turn snapshots for FileTranscriptArchive.save; the caller owns retention. */
  getTranscript(session: DelegationSession): SaveDelegationTranscriptInput {
    const state = this.requireSession(session);
    return Object.freeze({
      session: Object.freeze({ ...state.session }),
      ...(state.modelVerified ? { model: state.model, reasoningEffort: state.reasoningEffort } : {}),
      turns: Object.freeze([...state.turns.values()]),
    });
  }

  async closeSession(session: DelegationSession): Promise<void> {
    const state = this.requireSession(session);
    if (state.activeTurn) throw new Error("Finish or recover the active ChatGPT turn before closing its session");
    state.closing = true;
    state.controller.abort();
    try {
      await this.options.browserHost.release(state.surface.leaseId);
      this.sessions.delete(session.id);
      if (state.conversationId !== undefined) this.releaseConversation(state.conversationId, session.id);
    } catch (error) {
      state.closing = false;
      throw error;
    }
  }

  consumeExistingDraft(): ChatGptExistingDraftSummary | undefined {
    const draft = this.lastExistingDraft;
    this.lastExistingDraft = undefined;
    return draft;
  }

  private async consumeEvents(state: OwnedSession, turn: DelegationTurn, handle: ChatGptPromptHandle): Promise<void> {
    try {
      while (true) {
        const event = requireProven(await this.semantic.waitForTurnEvent(state.surface, handle, state.controller.signal));
        if (event.providerTurnId !== handle.providerTurnId) throw new Error("ChatGPT event belongs to another turn");
        if (event.kind === "completed" || event.kind === "failed") {
          if (event.kind === "failed") delete state.renameFence;
          this.updateTurn(state, turn, event.kind === "completed"
            ? { status: "completed", answer: event.answer, completedAt: new Date().toISOString() }
            : (() => {
              const failure = classifyDelegationFailure({
                ...(event.failureCode ? { code: event.failureCode } : {}),
                ...(event.detail !== undefined ? { detail: event.detail } : {}),
                submissionState: "submitted" });
              return { status: "failed" as const, error: event.detail, ...failure, failure,
                completedAt: new Date().toISOString() };
            })());
          // Independent follow-up needs a settled turn and the same saved
          // conversation, not a Native retained-context reconstruction proof.
          state.blocked = event.kind !== "completed" || state.conversationId === undefined;
          return;
        }
        this.projectApproval(state, state.turns.get(turn.id)!);
      }
    } catch (error) {
      delete state.renameFence;
      state.blocked = true;
      const detail = errorMessage(error);
      const failure = classifyDelegationFailure({ detail, submissionState: "submitted" });
      this.updateTurn(state, turn, { status: "failed", error: "Turn observation failed: " + detail,
        ...failure, failure });
    } finally {
      state.activeTurn = undefined;
      state.activeHandle = undefined;
    }
  }

  private projectApproval(state: OwnedSession, turn: DelegationTurn): DelegationTurn {
    const approval = this.semantic.inspectApprovalWait?.(state.surface);
    const status = approval?.operationState === "waiting" && !approval.automationPending && approval.phase !== "task_progress" ? "waiting_approval" : "running";
    return turn.status === status ? turn : this.updateTurn(state, turn, { status });
  }

  private updateTurn(state: OwnedSession, turn: DelegationTurn, changes: Partial<DelegationTurn>): DelegationTurn {
    // Submission, its proof and turn events update one turn concurrently.
    const updated = Object.freeze({ ...turn, ...state.turns.get(turn.id), ...changes, updatedAt: new Date().toISOString() });
    state.turns.set(turn.id, updated);
    state.revision++;
    state.changes.emit("change");
    return updated;
  }

  private requireSession(session: DelegationSession): OwnedSession {
    const state = this.sessions.get(session.id);
    if (!state || state.closing || session.providerId !== this.id || session.mode !== "chat"
      || session.profileSlot !== this.options.profileSlot || session.status !== "ready"
      || session.conversationId !== state.conversationId) {
      throw new Error("ChatGPT delegation session is not owned by this adapter");
    }
    return state;
  }

  private claimConversation(conversationId: string, sessionId: string): void {
    const key = conversationId.toLowerCase();
    const owner = this.conversationOwners.get(key);
    if (owner !== undefined && owner !== sessionId) throw new Error("ChatGPT conversation already has an owned session");
    this.conversationOwners.set(key, sessionId);
  }

  private releaseConversation(conversationId: string, sessionId: string): void {
    const key = conversationId.toLowerCase();
    if (this.conversationOwners.get(key) === sessionId) this.conversationOwners.delete(key);
  }

  private isConversationHttpMissing(surface: BrowserSurfaceLease, conversationId: string): boolean {
    const expectedUrl = CHATGPT_SAVED_CHAT_URL + "c/" + conversationId;
    const response = surface.capability(BROWSER_MAIN_FRAME_HTTP_STATUS)?.current();
    return response?.url === expectedUrl && response.status === 404;
  }

  private async assertRoute(surface: BrowserSurfaceLease, conversationId: string | undefined, signal: AbortSignal, temporary = false): Promise<ChatGptSurfaceSnapshot> {
    const driver = surface.capability(CHATGPT_SURFACE_DRIVER);
    if (!driver) throw new Error("ChatGPT browser surface does not expose its semantic driver");
    const snapshot = await driver.observe(signal);
    const route = new URL(snapshot.url);
    const observedConversationId = canonicalChatGptConversationId(snapshot.url);
    if (conversationId) {
      const httpMissing = this.isConversationHttpMissing(surface, conversationId);
      const namedUnavailable = snapshot.unavailableConversationId?.toLowerCase() === conversationId.toLowerCase();
      const noConversationContent = snapshot.turns.length === 0
        && !snapshot.approval?.cardCount
        && !snapshot.approvalCards?.some(card => card.cardCount);
      const exactUnavailable = observedConversationId === conversationId
        && noConversationContent
        && (snapshot.conversationUnavailable === true || namedUnavailable || httpMissing);
      const redirectedUnavailable = observedConversationId !== conversationId
        && (namedUnavailable || httpMissing);
      if (exactUnavailable || redirectedUnavailable) {
        throw new DelegationProviderFailureError("ChatGPT saved conversation not found", classifyDelegationFailure({
          code: "conversation_unavailable", submissionState: "not_submitted",
        }));
      }
    }
    if (temporary ? !isChatGptTemporaryChatUrl(snapshot.url) : conversationId === undefined
      ? route.href !== CHATGPT_SAVED_CHAT_URL
      : observedConversationId !== conversationId) {
      if (conversationId !== undefined && route.origin === "https://chatgpt.com" && route.pathname === "/") {
        throw new Error("ChatGPT browser surface redirected to home instead of the requested conversation; absence is unconfirmed");
      }
      throw new Error("ChatGPT browser surface changed conversations");
    }
    return snapshot;
  }

  private async assertNotContextLimited(surface: BrowserSurfaceLease, signal: AbortSignal): Promise<void> {
    const driver = surface.capability(CHATGPT_SURFACE_DRIVER);
    if (!driver) return;
    const snapshot = await driver.observe(signal);
    if (snapshot.contextLimit?.observed) {
      const detail = snapshot.contextLimit.detail ?? "ChatGPT conversation reached its maximum length";
      throw new DelegationProviderFailureError(detail, classifyDelegationFailure({
        code: "context_limit",
        detail,
        submissionState: "not_submitted",
      }));
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
