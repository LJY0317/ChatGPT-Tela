import { randomUUID } from "node:crypto";
import { BROWSER_PAGE_AUTOMATION, waitForDomMutationOrRecheck, ComposerDraftStore, clearOwnedTextDraft, type ComposerDraftRecord, type BrowserHost, type BrowserPageAutomation, type BrowserSurfaceLease } from "@tela/browser-host";
import type { DelegationSession, DelegationTurn, ProviderModel, SaveDelegationTranscriptInput, SubmitDelegationTurnInput,
  WebDelegationProvider, WebExecutionMode, WebProviderCapabilities } from "@tela/web-delegation-core";
import { CLAUDE_WEB_ENTRYPOINT, claudeLoginGuidance } from "./profile";
import { inspectClaudePage, type ClaudeSnapshot } from "./dom";

type Message = ClaudeSnapshot["messages"][number];

interface TurnState {
  readonly baseline: readonly Message[];
  turn: DelegationTurn;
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

export interface ClaudeWebProviderOptions {
  readonly browserHost: BrowserHost;
  readonly profileSlot: number;
  readonly profileUserDataDir?: string;
  readonly model?: string;
  readonly connectorName?: string;
}

function conversationUrl(id?: string): string {
  if (id === undefined) return CLAUDE_WEB_ENTRYPOINT;
  if (!id.trim() || id === "." || id === ".." || id.length > 512 || /[\u0000-\u001f\u007f/]/.test(id)) {
    throw new Error("Claude conversation id is invalid");
  }
  return new URL("/chat/" + encodeURIComponent(id), CLAUDE_WEB_ENTRYPOINT).href;
}

function normalizedText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
}

function samePrefix(snapshot: ClaudeSnapshot, baseline: readonly Message[]): boolean {
  return baseline.every((message, index) => snapshot.messages[index]?.role === message.role
    && normalizedText(snapshot.messages[index]!.text) === normalizedText(message.text));
}

export class ClaudeWebProvider implements WebDelegationProvider {
  readonly id = "claude" as const;
  private readonly sessions = new Map<string, SessionState>();
  private readonly drafts: ComposerDraftStore;

  constructor(private readonly options: ClaudeWebProviderOptions) {
    this.drafts = new ComposerDraftStore(options.profileUserDataDir);
    if (!Number.isSafeInteger(options.profileSlot) || options.profileSlot < 1 || options.profileSlot > 99) {
      throw new Error("Claude profile slot must be an integer from 1 to 99");
    }
  }

  async getCapabilities(): Promise<WebProviderCapabilities> {
    return { modes: ["chat"], connectors: true, approvals: true, models: [] };
  }

  async openSession(input: { readonly mode: WebExecutionMode; readonly profileSlot: number; readonly conversationId?: string }): Promise<DelegationSession> {
    if (input.mode !== "chat") throw new Error("Claude supports chat mode only");
    if (input.profileSlot !== this.options.profileSlot) throw new Error("Claude browser host is bound to a different profile slot");
    const url = conversationUrl(input.conversationId);
    const id = randomUUID();
    const controller = new AbortController();
    const surface = await this.options.browserHost.acquire({ taskId: "claude-web-" + id, epochId: id });
    try {
      const page = surface.capability(BROWSER_PAGE_AUTOMATION);
      if (!page) throw new Error("Claude browser surface does not expose page automation");
      await surface.navigate(url);
      let snapshot = await this.wait(page, controller.signal, current => current.chat && current.composerEditable
        && current.composerCount === 1 && !current.generating && !current.approvalPending, "Claude chat composer is unavailable");
      if (input.conversationId !== undefined ? snapshot.conversationId !== input.conversationId
        : snapshot.conversationId !== undefined || snapshot.messages.length !== 0) {
        throw new Error("Claude opened a different conversation than requested");
      }
      if (snapshot.composerText && !snapshot.generating && !snapshot.approvalPending) {
        snapshot = await this.recoverDraft(page, snapshot, controller.signal);
      }
      if (input.conversationId === undefined && snapshot.composerText !== "") {
        throw new Error("Claude composer is not empty and idle");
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
    if (!input.prompt.trim()) throw new Error("Claude prompt must be non-empty");
    if (state.submitting || state.uncertain || [...state.turns.values()].some(({ turn }) =>
      turn.status === "running" || turn.status === "waiting_approval")) {
      throw new Error("Claude session has an unresolved turn; do not resend");
    }
    state.submitting = true;
    const signal = state.controller.signal;
    let draft: ComposerDraftRecord | undefined;
    let cleared = false;
    let dispatchStarted = false;
    try {
      this.requireIdle(await this.recoverDraft(state.page, await this.read(state), signal));
      await this.selectModel(state, this.options.model);
      if (this.options.connectorName !== undefined) await this.selectConnector(state, this.options.connectorName);
      const snapshot = await this.read(state);
      this.requireIdle(snapshot);
      if (!state.model || !this.modelMatches(snapshot, state.model)) throw new Error("Claude selected model changed before submission");
      const baseline = snapshot.messages;
      const focused = await inspectClaudePage(state.page, signal, { focus: true });
      this.check(state, focused);
      this.requireIdle(focused);
      if (!focused.composerFocused || focused.messages.length !== baseline.length || !samePrefix(focused, baseline)) {
        throw new Error("Claude composer focus could not be verified");
      }
      draft = this.drafts.begin(focused.url, "prompt", input.prompt);
      await state.page.insertFocusedText(input.prompt, signal);
      const ready = await this.wait(state.page, signal, current => {
        this.check(state, current);
        return current.composerFocused && normalizedText(current.composerText) === normalizedText(input.prompt)
          && !current.generating && !current.approvalPending && !current.modelMenuOpen && !current.connectorMenuOpen
          && current.messages.length === baseline.length && samePrefix(current, baseline) && this.modelMatches(current, state.model!)
          && current.sendCount === 1 && Boolean(current.sendPoint);
      }, "Claude could not verify the exact prompt and Send control");
      // Dispatch is consequential. An error at or after this boundary leaves
      // the turn unresolved for the common orchestrator, with no replay.
      dispatchStarted = true;
      state.uncertain = true;
      await state.page.pointerClick(ready.sendPoint!, signal);
      const accepted = await this.wait(state.page, signal, current => {
        this.check(state, current);
        const message = current.messages[baseline.length];
        return Boolean(current.conversationId) && samePrefix(current, baseline)
          && message?.role === "user" && normalizedText(message.text) === normalizedText(input.prompt)
          && !normalizedText(current.composerText);
      }, "Claude prompt acceptance is unconfirmed; do not resend");
      state.conversationId ??= accepted.conversationId!;
      draft = this.drafts.bindAcceptedRoute(draft, accepted.url);
      const now = new Date().toISOString();
      const turn: DelegationTurn = Object.freeze({ id: randomUUID(), sessionId: session.id, status: "running",
        prompt: input.prompt, createdAt: now, updatedAt: now });
      state.turns.set(turn.id, { turn, baseline });
      state.uncertain = false;
      return turn;
    } catch (error) {
      if (draft && !dispatchStarted && !signal.aborted) {
        try { cleared = Boolean(await this.clearDraft(state.page, draft, await inspectClaudePage(state.page, signal), signal)); }
        catch { /* Preserve the recovery record and the original failure. */ }
      }
      throw error;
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
  }

  async observeTurn(session: DelegationSession, turnId: string): Promise<DelegationTurn | undefined> {
    const state = this.requireSession(session);
    const current = state.turns.get(turnId);
    if (!current || (current.turn.status !== "running" && current.turn.status !== "waiting_approval")) return current?.turn;
    const snapshot = await this.read(state);
    const user = snapshot.messages[current.baseline.length];
    if (!samePrefix(snapshot, current.baseline) || user?.role !== "user"
      || normalizedText(user.text) !== normalizedText(current.turn.prompt)) {
      throw new Error("Claude turn ownership became ambiguous");
    }
    const response = snapshot.messages[current.baseline.length + 1];
    if (snapshot.messages.length > current.baseline.length + 2 || response?.role === "user") {
      throw new Error("Claude turn ownership became ambiguous");
    }
    const now = new Date().toISOString();
    if (snapshot.approvalPending) {
      // The full runtime reveals the exact leased browser for a human decision.
      // This adapter never dispatches approval clicks.
      if (current.turn.status !== "waiting_approval") {
        current.turn = Object.freeze({ ...current.turn, status: "waiting_approval", updatedAt: now });
      }
      return current.turn;
    }
    if (current.turn.status === "waiting_approval") {
      current.turn = Object.freeze({ ...current.turn, status: "running", updatedAt: now });
    }
    if (response?.role !== "assistant") return current.turn;
    if (response.failure) {
      current.turn = Object.freeze({ ...current.turn, status: "failed", error: "Claude reported a model error",
        updatedAt: now, completedAt: now });
    } else if (!snapshot.generating && !response.busy && response.complete && response.text.trim()) {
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
    if (!state || session.providerId !== this.id || session.mode !== "chat" || session.profileSlot !== state.session.profileSlot) {
      throw new Error("Claude delegation session is not owned by this provider");
    }
    return state;
  }

  private check(state: SessionState, snapshot: ClaudeSnapshot): void {
    if (snapshot.loginRequired) throw new Error(claudeLoginGuidance(this.options.profileSlot));
    if (!snapshot.chat) throw new Error("Claude left the owned chat page");
    if (state.conversationId && snapshot.conversationId !== state.conversationId) throw new Error("Claude conversation changed");
    if (snapshot.conversationId && !state.conversationId && !state.uncertain) {
      throw new Error("Claude opened an unexpected conversation before submission");
    }
    if (snapshot.error) throw new Error("Claude reported an error");
  }

  private async read(state: SessionState): Promise<ClaudeSnapshot> {
    const snapshot = await inspectClaudePage(state.page, state.controller.signal);
    this.check(state, snapshot);
    return snapshot;
  }

  private async clearDraft(page: BrowserPageAutomation, record: ComposerDraftRecord,
    snapshot: ClaudeSnapshot, signal: AbortSignal): Promise<ClaudeSnapshot | undefined> {
    return clearOwnedTextDraft(record, snapshot, current => ({
      route: current.url, text: current.composerText, focused: current.composerFocused,
      editable: current.composerCount === 1 && current.composerEditable && !current.generating && !current.approvalPending,
    }), focus => inspectClaudePage(page, signal, { focus }), () => page.clearFocusedEditable(signal));
  }

  private async recoverDraft(page: BrowserPageAutomation, snapshot: ClaudeSnapshot, signal: AbortSignal): Promise<ClaudeSnapshot> {
    if (!snapshot.composerText || snapshot.generating) return snapshot;
    return await this.drafts.recover(snapshot.url, record => this.clearDraft(page, record, snapshot, signal)) ?? snapshot;
  }

  private requireIdle(snapshot: ClaudeSnapshot): void {
    if (snapshot.generating || snapshot.approvalPending || snapshot.modelMenuOpen || snapshot.connectorMenuOpen
      || snapshot.composerCount !== 1 || !snapshot.composerEditable || snapshot.composerText !== "" || snapshot.sendCount > 1) {
      throw new Error("Claude composer is not empty and idle");
    }
  }

  private async openModelPicker(state: SessionState): Promise<ClaudeSnapshot> {
    const snapshot = await this.read(state);
    if (snapshot.modelMenuOpen && snapshot.models.length) return snapshot;
    if (!snapshot.modelTrigger) throw new Error("Claude model picker is not uniquely identifiable");
    const signal = state.controller.signal;
    if (!snapshot.modelMenuOpen) await state.page.pointerClick(snapshot.modelTrigger, signal);
    return this.wait(state.page, signal, current => {
      this.check(state, current);
      return current.modelMenuOpen && current.models.length > 0;
    }, "Claude model catalog is unavailable");
  }

  private modelMatches(snapshot: ClaudeSnapshot, model: ProviderModel): boolean {
    return snapshot.selectedModelId !== undefined
      ? snapshot.selectedModelId === model.selectionId
        && (snapshot.selectedModelName === undefined || snapshot.selectedModelName === model.displayName)
      : snapshot.selectedModelName === model.displayName;
  }

  private async selectModel(state: SessionState, requested?: string): Promise<void> {
    const signal = state.controller.signal;
    const catalog = await this.openModelPicker(state);
    const matches = catalog.models.filter(({ model }) => requested === undefined ? this.modelMatches(catalog, model)
      : model.selectionId === requested || model.displayName === requested);
    if (matches.length !== 1 || !matches[0]!.model.available || matches[0]!.model.locked) {
      throw new Error("Claude model is missing, ambiguous or unavailable: " + (requested ?? "current model"));
    }
    const model = matches[0]!.model;
    if (catalog.models.filter(row => row.model.displayName === model.displayName).length !== 1
      || catalog.models.filter(row => row.model.selectionId === model.selectionId).length !== 1) {
      throw new Error("Claude model identity is ambiguous");
    }
    if (!this.modelMatches(catalog, model)) {
      const selection = await inspectClaudePage(state.page, signal, { modelId: model.selectionId });
      this.check(state, selection);
      const rows = selection.models.filter(row => row.model.selectionId === model.selectionId);
      if (rows.length !== 1 || !rows[0]!.point || !rows[0]!.model.available || rows[0]!.model.locked) {
        throw new Error("Claude model selection target is not uniquely identifiable");
      }
      await state.page.pointerClick(rows[0]!.point, signal);
    }
    const verified = await this.wait(state.page, signal, current => {
      this.check(state, current);
      return this.modelMatches(current, model);
    }, "Claude model selection was not verified");
    if (verified.modelMenuOpen) {
      await state.page.pressKey("Escape", signal);
      await this.wait(state.page, signal, current => {
        this.check(state, current);
        return !current.modelMenuOpen && this.modelMatches(current, model);
      }, "Claude model menu did not close");
    }
    state.model = model;
  }

  private async openConnectorMenu(state: SessionState): Promise<ClaudeSnapshot> {
    const snapshot = await this.read(state);
    if (snapshot.connectorMenuOpen) return snapshot;
    if (!snapshot.connectorTrigger) throw new Error("Claude connector picker is not uniquely identifiable");
    const signal = state.controller.signal;
    await state.page.pointerClick(snapshot.connectorTrigger, signal);
    return this.wait(state.page, signal, current => {
      this.check(state, current);
      return current.connectorMenuOpen;
    }, "Claude connector menu is unavailable");
  }

  private async selectConnector(state: SessionState, name: string): Promise<void> {
    const signal = state.controller.signal;
    const rowFor = (snapshot: ClaudeSnapshot) => {
      const rows = snapshot.connectors.filter(row => row.name === name);
      if (rows.length !== 1 || rows[0]!.selected === undefined) {
        throw new Error("Claude connector selection is missing, ambiguous or unverifiable: " + name);
      }
      return rows[0]!;
    };
    const menu = await this.openConnectorMenu(state);
    if (!rowFor(menu).selected) {
      const target = await inspectClaudePage(state.page, signal, { connectorName: name });
      this.check(state, target);
      const row = rowFor(target);
      if (!row.selected) {
        if (!row.point) throw new Error("Claude connector selection is unavailable: " + name);
        await state.page.pointerClick(row.point, signal);
        await this.wait(state.page, signal, current => {
          this.check(state, current);
          return !current.connectorMenuOpen || current.connectors.some(row => row.name === name && row.selected === true);
        }, "Claude connector selection was not verified");
      }
    }
    const verified = await this.openConnectorMenu(state);
    if (!rowFor(verified).selected) throw new Error("Claude connector selection was not verified");
    await state.page.pressKey("Escape", signal);
    await this.wait(state.page, signal, current => {
      this.check(state, current);
      return !current.connectorMenuOpen;
    }, "Claude connector menu did not close");
  }

  private async wait(page: BrowserPageAutomation, owner: AbortSignal, condition: (snapshot: ClaudeSnapshot) => boolean,
    unavailable: string): Promise<ClaudeSnapshot> {
    const deadline = AbortSignal.timeout(30_000);
    const signal = AbortSignal.any([owner, deadline]);
    try {
      for (;;) {
        const revision = await page.mutationRevision(signal);
        const snapshot = await inspectClaudePage(page, signal);
        if (snapshot.loginRequired) throw new Error(claudeLoginGuidance(this.options.profileSlot));
        if (condition(snapshot)) return snapshot;
        if (snapshot.error) throw new Error("Claude reported an error");
        await waitForDomMutationOrRecheck(page, revision, signal);
      }
    } catch (error) {
      if (deadline.aborted && !owner.aborted) throw new Error(unavailable, { cause: error });
      throw error;
    }
  }
}
