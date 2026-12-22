import { randomUUID } from "node:crypto";
import { BROWSER_PAGE_AUTOMATION, waitForDomMutationOrRecheck, ComposerDraftStore, clearOwnedTextDraft, type ComposerDraftRecord, type BrowserHost, type BrowserPageAutomation, type BrowserSurfaceLease } from "@tela/browser-host";
import type { DelegationSession, DelegationTurn, ProviderModel, SaveDelegationTranscriptInput, SubmitDelegationTurnInput,
  WebDelegationProvider, WebExecutionMode, WebProviderCapabilities } from "@tela/web-delegation-core";
import { classifyDelegationFailure, DelegationProviderFailureError } from "@tela/web-delegation-core";
import { AI_STUDIO_WEB_ENTRYPOINT, aiStudioLoginGuidance } from "./profile";
import { inspectAiStudioPage, type AiStudioSnapshot } from "./dom";

interface TurnState {
  readonly baseline: number;
  turn: DelegationTurn;
  generatingObserved: boolean;
}

interface SessionState {
  readonly session: DelegationSession;
  readonly surface: BrowserSurfaceLease;
  readonly page: BrowserPageAutomation;
  readonly controller: AbortController;
  readonly turns: Map<string, TurnState>;
  conversationId?: string;
  model?: ProviderModel;
  submitting: boolean;
  uncertain: boolean;
}

export interface AiStudioWebProviderOptions {
  readonly browserHost: BrowserHost;
  readonly profileSlot: number;
  readonly profileUserDataDir?: string;
  readonly model?: string;
  readonly onActivity?: () => void;
}

function conversationUrl(id?: string): string {
  if (id === undefined) return AI_STUDIO_WEB_ENTRYPOINT;
  if (!id.trim() || id === "new_chat" || id === "." || id === ".." || id.length > 512 || /[\u0000-\u001f\u007f/]/.test(id)) {
    throw new Error("AI Studio conversation id is invalid");
  }
  return new URL("/prompts/" + encodeURIComponent(id), AI_STUDIO_WEB_ENTRYPOINT).href;
}

function normalizedPrompt(text: string): string {
  // Chromium's rendered text can normalize line endings and runs of whitespace.
  return text.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
}

export class AiStudioWebProvider implements WebDelegationProvider {
  readonly id = "ai-studio" as const;
  private readonly sessions = new Map<string, SessionState>();
  private readonly drafts: ComposerDraftStore;

  constructor(private readonly options: AiStudioWebProviderOptions) {
    this.drafts = new ComposerDraftStore(options.profileUserDataDir);
    if (!Number.isSafeInteger(options.profileSlot) || options.profileSlot < 1 || options.profileSlot > 99) {
      throw new Error("AI Studio profile slot must be an integer from 1 to 99");
    }
  }

  async getCapabilities(): Promise<WebProviderCapabilities> {
    return { modes: ["playground"], connectors: false, approvals: false, models: [] };
  }

  async openSession(input: { readonly mode: WebExecutionMode; readonly profileSlot: number; readonly conversationId?: string }): Promise<DelegationSession> {
    if (input.mode !== "playground") throw new Error("AI Studio supports playground mode only");
    if (input.profileSlot !== this.options.profileSlot) throw new Error("AI Studio browser host is bound to a different profile slot");
    const url = conversationUrl(input.conversationId);
    const id = randomUUID();
    const controller = new AbortController();
    const surface = await this.options.browserHost.acquire({ taskId: "ai-studio-web-" + id, epochId: id });
    try {
      const page = surface.capability(BROWSER_PAGE_AUTOMATION);
      if (!page) throw new Error("AI Studio browser surface does not expose page automation");
      await surface.navigate(url);
      let snapshot = await this.wait(page, controller.signal, current => current.playground && current.composerEditable
        && current.composerCount === 1 && current.runCount === 1, "AI Studio Playground composer is unavailable");
      if (snapshot.error) {
        const detail = snapshot.errorDetail ?? "AI Studio reported an error before submission";
        throw new DelegationProviderFailureError(detail, classifyDelegationFailure({ detail, submissionState: "not_submitted" }));
      }
      if (input.conversationId !== undefined ? snapshot.conversationId !== input.conversationId
        : snapshot.messages.length !== 0) {
        throw new Error("AI Studio opened a different conversation than requested");
      }
      if (snapshot.composerText && !snapshot.generating) {
        snapshot = await this.recoverDraft(page, snapshot, controller.signal);
      }
      if (input.conversationId === undefined && snapshot.composerText !== "") {
        throw new Error("AI Studio composer is not empty and idle");
      }
      const now = new Date().toISOString();
      const session: DelegationSession = Object.freeze({ id, providerId: this.id, mode: input.mode, profileSlot: input.profileSlot,
        ...(snapshot.conversationId ? { conversationId: snapshot.conversationId } : {}), status: "ready", createdAt: now, updatedAt: now });
      this.sessions.set(id, { session, surface, page, controller, turns: new Map(),
        ...(snapshot.conversationId ? { conversationId: snapshot.conversationId } : {}), submitting: false, uncertain: false });
      return session;
    } catch (error) {
      controller.abort(error);
      await this.options.browserHost.release(surface.leaseId);
      throw error;
    }
  }

  async discoverModels(session: DelegationSession): Promise<readonly ProviderModel[]> {
    const state = this.requireSession(session);
    const catalog = await this.openModelPicker(state);
    return catalog.models.map(row => row.model);
  }

  async submitTurn(session: DelegationSession, input: SubmitDelegationTurnInput): Promise<DelegationTurn> {
    const state = this.requireSession(session);
    if (!input.prompt.trim()) throw new Error("AI Studio prompt must be non-empty");
    if (state.submitting || state.uncertain || [...state.turns.values()].some(turn => turn.turn.status === "running")) {
      throw new Error("AI Studio session has an unresolved turn; do not resend");
    }
    state.submitting = true;
    const signal = state.controller.signal;
    let draft: ComposerDraftRecord | undefined;
    let cleared = false;
    let dispatchStarted = false;
    try {
      let snapshot = await this.recoverDraft(state.page, await this.read(state), signal);
      this.requireIdle(snapshot);
      if (this.options.model !== undefined) {
        await this.selectModel(state, this.options.model);
        snapshot = await this.read(state);
        this.requireIdle(snapshot);
      } else if (snapshot.selectedModelId) {
        state.model = { selectionId: snapshot.selectedModelId, displayName: snapshot.selectedModelName ?? snapshot.selectedModelId,
          provider: this.id, mode: "playground", available: true, locked: false, supportsAuto: false };
      }
      const baseline = snapshot.messages.length;
      const focused = await inspectAiStudioPage(state.page, signal, { focus: true });
      this.check(state, focused);
      if (!focused.composerFocused || focused.composerText || focused.messages.length !== baseline || focused.generating) {
        throw new Error("AI Studio composer focus could not be verified");
      }
      draft = this.drafts.begin(focused.url, "prompt", input.prompt);
      await state.page.insertFocusedText(input.prompt, signal);
      snapshot = await this.wait(state.page, signal, current => {
        this.check(state, current);
        return current.composerFocused && normalizedPrompt(current.composerText) === normalizedPrompt(input.prompt)
          && !current.generating && current.messages.length === baseline
          && current.runCount === 1 && Boolean(current.runPoint);
      }, "AI Studio could not verify the exact prompt and Run control");
      if (!snapshot.runPoint) {
        throw new Error("AI Studio could not verify the exact prompt and Run control");
      }
      // Fence the consequential input before dispatch. Any exception after this point
      // leaves an unresolved submission and the orchestrator archives it without replay.
      dispatchStarted = true;
      state.uncertain = true;
      await state.page.pointerClick(snapshot.runPoint, signal);
      const accepted = await this.wait(state.page, signal, current => {
        this.check(state, current);
        const message = current.messages[baseline];
        return message?.role === "user" && normalizedPrompt(message.text) === normalizedPrompt(input.prompt)
          && current.composerText === "";
      }, "AI Studio prompt acceptance is unconfirmed; do not resend");
      draft = this.drafts.bindAcceptedRoute(draft, accepted.url);
      const now = new Date().toISOString();
      const turn: DelegationTurn = Object.freeze({ id: randomUUID(), sessionId: session.id, status: "running",
        prompt: input.prompt, submissionState: "submitted", createdAt: now, updatedAt: now });
      state.turns.set(turn.id, { turn, baseline, generatingObserved: accepted.generating });
      state.uncertain = false;
      return turn;
    } catch (error) {
      if (draft && !dispatchStarted && !signal.aborted) {
        try { cleared = Boolean(await this.clearDraft(state.page, draft, await inspectAiStudioPage(state.page, signal), signal)); }
        catch { /* Preserve the recovery record and the original failure. */ }
      }
      if (error instanceof DelegationProviderFailureError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new DelegationProviderFailureError(detail, classifyDelegationFailure({ detail,
        submissionState: state.uncertain ? "unconfirmed" : "not_submitted" }));
    } finally {
      try { if (draft) this.drafts.finish(draft, cleared); }
      finally { state.submitting = false; }
    }
  }

  async turnRevision(session: DelegationSession, _turnId: string): Promise<number> {
    const state = this.requireSession(session);
    return state.page.mutationRevision(state.controller.signal);
  }

  async waitForTurnChange(session: DelegationSession, turnId: string, revision: number, signal?: AbortSignal): Promise<void> {
    const state = this.requireSession(session);
    const owner = signal ? AbortSignal.any([signal, state.controller.signal]) : state.controller.signal;
    await state.page.waitForDomMutation(revision, owner);
    this.options.onActivity?.();
  }

  async observeTurn(session: DelegationSession, turnId: string): Promise<DelegationTurn | undefined> {
    const state = this.requireSession(session);
    const current = state.turns.get(turnId);
    if (!current || current.turn.status !== "running") return current?.turn;
    const snapshot = await this.read(state);
    if (snapshot.loginRequired) {
      const detail = "Google login is required in the AI Studio browser profile";
      const failure = classifyDelegationFailure({ detail, submissionState: "submitted" });
      current.turn = Object.freeze({ ...current.turn, status: "failed", error: detail, ...failure, failure,
        updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() });
      return current.turn;
    }
    const user = snapshot.messages[current.baseline];
    if (user?.role !== "user" || normalizedPrompt(user.text) !== normalizedPrompt(current.turn.prompt)) return current.turn;
    const response = snapshot.messages[current.baseline + 1];
    if (snapshot.messages.length > current.baseline + 2) throw new Error("AI Studio turn ownership became ambiguous");
    current.generatingObserved ||= snapshot.generating;
    if (response?.role !== "assistant") return current.turn;
    const now = new Date().toISOString();
    if (snapshot.error) {
      const detail = snapshot.errorDetail ?? "AI Studio reported an error while processing the submitted turn";
      const failure = classifyDelegationFailure({ detail, submissionState: "submitted" });
      current.turn = Object.freeze({ ...current.turn, status: "failed", error: detail, ...failure, failure,
        updatedAt: now, completedAt: now });
      return current.turn;
    }
    if (response.failure) {
      const failure = classifyDelegationFailure({ detail: response.text, submissionState: "submitted" });
      current.turn = Object.freeze({ ...current.turn, status: "failed",
        error: failure.code === "permission_denied"
          ? "AI Studio reported permission denied. Check account access and project settings in the same AI Studio profile."
          : response.failure === "quota_exhausted" ? "AI Studio quota is exhausted"
            : response.failure === "rate_limited" ? "AI Studio is temporarily rate limited"
              : "AI Studio reported a model error",
        ...failure, failure,
        updatedAt: now, completedAt: now });
    } else if (!snapshot.generating && !response.busy && snapshot.runCount === 1 && response.text.trim()
      && (response.complete || current.generatingObserved)) {
      current.turn = Object.freeze({ ...current.turn, status: "completed", answer: response.text, updatedAt: now, completedAt: now });
    }
    return current.turn;
  }

  getConversationId(session: DelegationSession): string | undefined {
    return this.requireSession(session).conversationId;
  }

  getTranscript(session: DelegationSession): SaveDelegationTranscriptInput {
    const state = this.requireSession(session);
    return { session: { ...state.session, ...(state.conversationId ? { conversationId: state.conversationId } : {}) },
      turns: [...state.turns.values()].map(value => value.turn), ...(state.model ? { model: state.model } : {}) };
  }

  async closeSession(session: DelegationSession): Promise<void> {
    const state = this.requireSession(session);
    state.controller.abort();
    this.sessions.delete(session.id);
    await this.options.browserHost.release(state.surface.leaseId);
  }

  private requireSession(session: DelegationSession): SessionState {
    const state = this.sessions.get(session.id);
    if (!state || session.providerId !== this.id || session.mode !== "playground" || session.profileSlot !== state.session.profileSlot) {
      throw new Error("AI Studio delegation session is not owned by this provider");
    }
    return state;
  }

  private check(state: SessionState, snapshot: AiStudioSnapshot): void {
    const submissionState = state.uncertain ? "unconfirmed"
      : [...state.turns.values()].some(turn => turn.turn.status === "running") ? "submitted" : "not_submitted";
    if (snapshot.loginRequired && ![...state.turns.values()].some(turn => turn.turn.status === "running")) {
      const detail = aiStudioLoginGuidance(this.options.profileSlot);
      throw new DelegationProviderFailureError(detail, classifyDelegationFailure({ detail, submissionState }));
    }
    if (!snapshot.playground) throw new Error("AI Studio left the owned Playground page");
    if (state.conversationId && snapshot.conversationId !== state.conversationId) throw new Error("AI Studio conversation changed");
    if (snapshot.conversationId) state.conversationId = snapshot.conversationId;
    if (snapshot.error && ![...state.turns.values()].some(turn => turn.turn.status === "running")) {
      const detail = snapshot.errorDetail ?? "AI Studio reported an error before submission";
      throw new DelegationProviderFailureError(detail, classifyDelegationFailure({ detail, submissionState }));
    }
  }

  private async read(state: SessionState): Promise<AiStudioSnapshot> {
    const snapshot = await inspectAiStudioPage(state.page, state.controller.signal);
    this.check(state, snapshot);
    return snapshot;
  }

  private async clearDraft(page: BrowserPageAutomation, record: ComposerDraftRecord,
    snapshot: AiStudioSnapshot, signal: AbortSignal): Promise<AiStudioSnapshot | undefined> {
    return clearOwnedTextDraft(record, snapshot, current => ({
      route: current.url, text: current.composerText, focused: current.composerFocused,
      editable: current.composerCount === 1 && current.composerEditable && !current.generating,
    }), focus => inspectAiStudioPage(page, signal, { focus }), () => page.clearFocusedEditable(signal));
  }

  private async recoverDraft(page: BrowserPageAutomation, snapshot: AiStudioSnapshot, signal: AbortSignal): Promise<AiStudioSnapshot> {
    if (!snapshot.composerText || snapshot.generating) return snapshot;
    return await this.drafts.recover(snapshot.url, record => this.clearDraft(page, record, snapshot, signal)) ?? snapshot;
  }

  private requireIdle(snapshot: AiStudioSnapshot): void {
    if (snapshot.generating || snapshot.composerCount !== 1 || !snapshot.composerEditable || snapshot.composerText !== ""
      || snapshot.runCount !== 1) throw new Error("AI Studio composer is not empty and idle");
  }

  private async openModelPicker(state: SessionState): Promise<AiStudioSnapshot> {
    const signal = state.controller.signal;
    const snapshot = await inspectAiStudioPage(state.page, signal, { scrollModelTrigger: true });
    this.check(state, snapshot);
    if (snapshot.models.length > 0) return snapshot;
    if (!snapshot.modelTrigger) throw new Error("AI Studio model picker is not uniquely identifiable");
    await state.page.pointerClick(snapshot.modelTrigger, signal);
    return this.wait(state.page, signal, current => {
      this.check(state, current);
      return current.models.length > 0;
    }, "AI Studio model catalog is unavailable");
  }

  private async selectModel(state: SessionState, requested: string): Promise<void> {
    const initial = await this.read(state);
    if (initial.selectedModelId === requested || (initial.selectedModelId && initial.selectedModelName === requested)) {
      state.model = {
        selectionId: initial.selectedModelId,
        displayName: initial.selectedModelName ?? initial.selectedModelId,
        provider: this.id,
        mode: "playground",
        available: true,
        locked: false,
        supportsAuto: false,
      };
      return;
    }
    const catalog = await this.openModelPicker(state);
    const matches = catalog.models.filter(row => row.model.selectionId === requested || row.model.displayName === requested);
    if (matches.length !== 1 || !matches[0]!.model.available || matches[0]!.model.locked) {
      throw new Error("AI Studio model is missing, ambiguous or unavailable: " + requested);
    }
    const model = matches[0]!.model;
    const signal = state.controller.signal;
    const deadline = AbortSignal.timeout(5_000);
    const combined = AbortSignal.any([signal, deadline]);
    let targetPoint: { readonly x: number; readonly y: number } | undefined;
    try {
      for (;;) {
        const revision = await state.page.mutationRevision(combined);
        const snapshot = await inspectAiStudioPage(state.page, combined, { modelId: model.selectionId });
        this.check(state, snapshot);
        const rows = snapshot.models.filter(row => row.model.selectionId === model.selectionId);
        if (rows.length !== 1) throw new Error("AI Studio model selection target is not uniquely identifiable");
        if (rows[0]!.point) {
          targetPoint = rows[0]!.point;
          break;
        }
        await waitForDomMutationOrRecheck(state.page, revision, combined);
      }
    } catch (error) {
      if (deadline.aborted && !signal.aborted) {
        throw new Error("AI Studio model selection target is not uniquely identifiable", { cause: error });
      }
      throw error;
    }
    await state.page.pointerClick(targetPoint, signal);
    await this.wait(state.page, signal, current => {
      this.check(state, current);
      return current.selectedModelId === model.selectionId && current.models.length === 0;
    }, "AI Studio model selection was not verified");
    state.model = model;
  }

  private async wait(page: BrowserPageAutomation, owner: AbortSignal, condition: (snapshot: AiStudioSnapshot) => boolean,
    unavailable: string): Promise<AiStudioSnapshot> {
    // Bound an unobservable UI transition without retrying any mutating input.
    const deadline = AbortSignal.timeout(30_000);
    const signal = AbortSignal.any([owner, deadline]);
    try {
      for (;;) {
        const revision = await page.mutationRevision(signal);
        const snapshot = await inspectAiStudioPage(page, signal);
        if (snapshot.loginRequired) throw new Error(aiStudioLoginGuidance(this.options.profileSlot));
        if (condition(snapshot)) return snapshot;
        if (snapshot.error) throw new Error("AI Studio reported an error");
        await waitForDomMutationOrRecheck(page, revision, signal);
      }
    } catch (error) {
      if (deadline.aborted && !owner.aborted) throw new Error(unavailable, { cause: error });
      throw error;
    }
  }
}
