import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_MAIN_FRAME_HTTP_STATUS, BROWSER_PAGE_AUTOMATION, ControlledBrowserHost } from "@tela/browser-host";
import { conversationBodyFingerprint, conversationPolicy, parseWebDelegationConfig, unresolvedDelegationTurn, DelegationProviderFailureError, FileTranscriptArchive, WebDelegationManager, WebDelegationOrchestrator, type DelegationTurn } from "@tela/web-delegation-core";
import type { ChatGptTurnObservation } from "./surface";
import {
  CHATGPT_SURFACE_DRIVER, ChatGptExistingDraftError, ChatGptSemanticProvider, ChatGptWebDelegationAdapter, chatGptWebFamilyKey, chatGptWebModelId,
  summarizeExistingDraft,
  type ChatGptContextLimitObservation, type ChatGptSurfaceDriver, type SemanticObservation,
  type WebApprovalWaitProjection, type WebTurnEvent, type ChatGptPromptHandle, type ChatGptPromptRequest,
} from "./index";

const conversationId = "00000000-1111-2222-3333-444444444444";
const otherConversation = "99999999-1111-2222-3333-444444444444";
const latestKey = chatGptWebFamilyKey("Latest");

test("archived ChatGPT recovery reads the final only, leaves uncertainty intact, and releases the profile", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-chatgpt-final-recovery-"));
  const accountFingerprint = "a".repeat(64);
  const now = new Date().toISOString();
  const url = "https://chatgpt.com/c/" + conversationId;
  const archive = new FileTranscriptArchive({ directory: root });
  const questionFingerprint = conversationBodyFingerprint("question");
  const session = { id: "saved-session", providerId: "chatgpt" as const, mode: "chat" as const,
    profileSlot: 1, kind: "saved" as const, status: "ready" as const, accountFingerprint, conversationId,
    createdAt: now, updatedAt: now };
  const original = { id: "saved-turn", sessionId: session.id, prompt: "question", status: "running" as const,
    submissionState: "submitted" as const, createdAt: now, updatedAt: now,
    chatGptRecovery: { conversationId, questionFingerprint, baselineUserKeys: [], baselineLineageAnchors: [], baselineComplete: true } };
  const record = archive.save({ session, turns: [original] });
  let phase: "thinking" | "complete" = "thinking";
  let opened = 0, closed = 0, observations = 0;
  const host = new ControlledBrowserHost(async () => {
    opened++;
    return {
      async navigate(value: string) { expect(value).toBe(url); }, async reveal() {}, async hide() {}, async close() { closed++; },
      capability<T>(capability: { key: symbol }): T | undefined {
        if (capability.key === CHATGPT_SURFACE_DRIVER.key) return { async observe() {
          observations++;
          return { url, revision: phase, composers: [], sendControls: [], turns: [
            { key: "user", role: "user", contentFingerprint: questionFingerprint },
            { key: "assistant", role: "assistant", parentUserTurnKey: "user", phase,
              ...(phase === "complete" ? { text: "final answer" } : {}) },
          ] };
        } } as T;
        if (capability.key === BROWSER_PAGE_AUTOMATION.key) return { evaluate: async () => ({ state: "signed-in",
          accountFingerprint, containerFingerprint: "c".repeat(64), accountStructure: "personal" }) } as T;
        return undefined;
      },
    };
  });
  const adapter = new ChatGptWebDelegationAdapter({ browserHost: host, profileSlot: 1, accountFingerprint });
  try {
    const save = (turn: typeof record.turns[number]) => { archive.save({ session, turns: [turn] }); };
    const incomplete = await adapter.recoverArchivedTurn(record, save);
    expect(incomplete).toMatchObject({ turn: original, reason: "answer_not_complete" });
    expect(host.activeSurfaceCount).toBe(0);
    expect(archive.read(session.id)?.turns[0]).toMatchObject(original);
    phase = "complete";
    const completed = await adapter.recoverArchivedTurn(record, save);
    expect(completed.turn).toMatchObject({ status: "completed", submissionState: "submitted", answer: "final answer" });
    expect(archive.read(session.id)?.turns[0]).toMatchObject({ status: "completed", answer: "final answer" });
    expect({ opened, closed, observations }).toEqual({ opened: 2, closed: 2, observations: 2 });
    expect(host.activeSurfaceCount).toBe(0);
  } finally { await host.close(); rmSync(root, { recursive: true, force: true }); }
});

test("archived remounted history recovers only the last proven terminal turn and admits a new explicit follow-up", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-chatgpt-remounted-recovery-"));
  const accountFingerprint = "a".repeat(64);
  const now = new Date().toISOString();
  const url = "https://chatgpt.com/c/" + conversationId;
  const archive = new FileTranscriptArchive({ directory: root });
  const session = { id: "remounted-session", providerId: "chatgpt" as const, mode: "chat" as const,
    profileSlot: 2, kind: "saved" as const, ownership: "created" as const, status: "ready" as const,
    accountFingerprint, conversationId, createdAt: now, updatedAt: now };
  const turns: DelegationTurn[] = Array.from({ length: 4 }, (_, i) => ({
    id: "archived-" + i, sessionId: session.id, prompt: "Fixture question " + i,
    status: i === 3 ? "running" : "completed", submissionState: "submitted",
    ...(i === 3 ? {} : { answer: "Fixture answer " + i, completedAt: now }),
    createdAt: now, updatedAt: now,
    chatGptRecovery: { conversationId, questionFingerprint: conversationBodyFingerprint("Fixture question " + i),
      baselineComplete: true, baselineUserKeys: Array.from({ length: i }, (_, n) => "old-user-" + n),
      baselineLineageAnchors: Array.from({ length: i }, (_, n) => "old-anchor-" + n) },
  }));
  const record = archive.save({ session, turns });
  expect(record.session.ownershipReceipt?.authors).toHaveLength(4);
  const failureDetail = "Message delivery timed out. Please try again.";
  const observed: ChatGptTurnObservation[] = turns.flatMap((turn, i) => [
    { key: "remounted-user-" + i, role: "user", lineageAnchor: "remounted-anchor-" + i,
      contentFingerprint: turn.chatGptRecovery!.questionFingerprint },
    { key: "remounted-assistant-" + i, role: "assistant", parentUserTurnKey: "remounted-user-" + i,
      lineageAnchor: "remounted-anchor-" + i, phase: i === 3 ? "failed" : "complete",
      ...(i === 3 ? { failureDetail } : { text: turn.answer! }) },
  ]);
  let surfaceTurns = observed, currentAccount = accountFingerprint, currentUrl = url;
  let queued = false, busy = false, draft = false, approval = false, updates = 0;
  const host = new ControlledBrowserHost(async () => ({
    async navigate(value: string) { expect(value).toBe(url); }, async reveal() {}, async hide() {}, async close() {},
    capability<T>(capability: { key: symbol }): T | undefined {
      if (capability.key === CHATGPT_SURFACE_DRIVER.key) return { async observe() {
        return { url: currentUrl, revision: "fixture", turns: surfaceTurns, sendControls: [],
          composers: [{ key: "composer", visible: true, editable: true, ownedByChatGptForm: true,
            textLength: draft ? 3 : 0, connectorFingerprints: [], attachmentNames: [] }],
          ...(queued ? { queuedMessages: [{ key: "queued", textLength: 4 }] } : {}),
          ...(busy ? { steeringControlProbe: { stopVisible: true } } : {}),
          ...(approval ? { approval: { cardCount: 1, revisionFingerprint: "new-card" } } : {}),
        };
      } } as T;
      if (capability.key === BROWSER_PAGE_AUTOMATION.key) return { evaluate: async () => ({ state: "signed-in",
        accountFingerprint: currentAccount, containerFingerprint: "c".repeat(64), accountStructure: "personal" }) } as T;
      return undefined;
    },
  }));
  const adapter = new ChatGptWebDelegationAdapter({ browserHost: host, profileSlot: 2, accountFingerprint });
  const save = (turn: DelegationTurn) => {
    updates++;
    archive.save({ session, turns: turns.map(item => item.id === turn.id ? turn : item) });
  };
  const checkBlocked = async (reason?: string) => {
    const result = await adapter.recoverArchivedTurn(record, save);
    expect(result.reason).toBeDefined();
    if (reason) expect(result.reason).toBe(reason);
    expect(result.turn).toEqual(turns[3]!);
    expect(updates).toBe(0);
    expect(host.activeSurfaceCount).toBe(0);
  };
  const lastAssistant = observed.at(-1)!;
  try {
    // The final user body alone does not distinguish a remount from an edit,
    // extra send, wrong account/route, active generation or a queued request.
    for (const variant of [
      observed.slice(2),
      [...observed.slice(0, 2), ...observed.slice(4, 6), ...observed.slice(2, 4), ...observed.slice(6)],
      observed.map((item, i) => i === 1 ? { ...item, text: "Edited earlier answer" } : item),
      observed.map((item, i) => i === 0 ? { ...item, contentFingerprint: turns[3]!.chatGptRecovery!.questionFingerprint } : item),
      [...observed, { key: "human", role: "user" as const, contentFingerprint: conversationBodyFingerprint("human instruction") }],
      [...observed, { ...lastAssistant, key: "second-response" }],
      [...observed.slice(0, -1), { ...lastAssistant, parentUserTurnKey: "remounted-user-2" }],
      [...observed.slice(0, -1), { ...lastAssistant, phase: "streaming" as const }],
      [...observed.slice(0, -1), { ...lastAssistant, phase: "complete" as const, text: "" }],
    ]) { surfaceTurns = variant; await checkBlocked(); }
    // A remounted baseline is distinguishable from a genuine extra request,
    // but an unequal nested author payload still cannot prove the last send.
    surfaceTurns = observed.map((item, i) => {
      if (i !== 6) return item;
      const { contentFingerprint: _fingerprint, ...ambiguous } = item;
      return { ...ambiguous, userPayloadReason: "ambiguous_author_root",
        candidateFingerprints: [conversationBodyFingerprint("Different outer payload"), conversationBodyFingerprint("Different inner payload")],
        userPayloadStructure: { rootCount: 2, nestedRoots: true, equivalentRoots: false, outerLength: 1713, innerLength: 31 },
        userPayloadProbe: { author_hidden_count: 1 } };
    });
    await checkBlocked("author_payload_ambiguous");
    surfaceTurns = observed.map((item, i) => i === 1 ? { ...item, text: "Edited earlier answer" } : item);
    await checkBlocked("archived_answer_mismatch");
    surfaceTurns = [...observed, { key: "foreign", role: "user", contentFingerprint: conversationBodyFingerprint("Another request") }];
    await checkBlocked("candidate_multiple");
    surfaceTurns = observed;
    currentAccount = "b".repeat(64); await checkBlocked(); currentAccount = accountFingerprint;
    currentUrl = "https://chatgpt.com/c/" + otherConversation; await checkBlocked(); currentUrl = url;
    queued = true; await checkBlocked(); queued = false;
    busy = true; await checkBlocked(); busy = false;
    draft = true; await checkBlocked(); draft = false;
    approval = true; await checkBlocked(); approval = false;

    // Both explicit terminal outcomes are supported without entering a live loop.
    surfaceTurns = [...observed.slice(0, -1), { ...lastAssistant, phase: "complete", text: "Recovered result" }];
    const completed = await adapter.recoverArchivedTurn(record, () => {});
    expect(completed.turn).toMatchObject({ status: "completed", answer: "Recovered result", submissionState: "submitted" });
    surfaceTurns = observed;
    const failed = await adapter.recoverArchivedTurn(record, save);
    expect(failed.turn).toMatchObject({ status: "failed", error: failureDetail, submissionState: "submitted",
      completedAt: expect.any(String), failure: { submissionState: "submitted", code: "provider_error" } });
    const settled = archive.read(session.id)!;
    expect(updates).toBe(1);
    expect(settled.turns.slice(0, 3)).toEqual(record.turns.slice(0, 3));
    expect(settled.turns.some(unresolvedDelegationTurn)).toBe(false);
    expect(conversationPolicy(settled.session, settled.turns).nextAction).toBe("continue");
    expect(host.activeSurfaceCount).toBe(0);

    // Reopen through the normal common admission path. Its only mock send is
    // the next explicit instruction, never the failed archived request.
    const f = fixture({ accountFingerprint });
    const manager = new WebDelegationManager([f.adapter]);
    let submitted!: () => void;
    const sent = new Promise<void>(resolve => { submitted = resolve; });
    const orchestrator = new WebDelegationOrchestrator({ manager, archive, profileSlot: 2,
      config: parseWebDelegationConfig({ providers: { chatgpt: { enabled: true } } }),
      pollIntervalMs: 1, onSubmittedTurn: () => submitted() });
    try {
      const next = orchestrator.ask({ sessionId: session.id, prompt: "Explicit next instruction", signal: AbortSignal.timeout(2000) });
      await Promise.race([sent, next.then(() => { throw new Error("Follow-up did not submit"); })]);
      expect(f.requests.map(request => request.prompt)).toEqual(["Explicit next instruction"]);
      expect(f.surfaces.some(surface => surface.url === url)).toBe(true);
      await f.event({ kind: "completed", providerTurnId: f.handles[0]!.providerTurnId, answer: "Next result" });
      expect(await next).toMatchObject({ session: { id: session.id, conversationId },
        turn: { status: "completed", answer: "Next result" } });
    } finally { await f.host.close(); }
  } finally { await host.close(); rmSync(root, { recursive: true, force: true }); }
});

function proven<T>(value: T): SemanticObservation<T> {
  return { state: "proven", value, evidence: ["fixture"] };
}

function fixture(selection: { modelId?: string; reasoningEffort?: "high" | "xhigh" | "low";
  accountFingerprint?: string;
  families?: { key: string; label: string; availableEfforts: ("low" | "medium" | "high" | "xhigh")[] }[] } = {}) {
  const { families, ...chosen } = selection;
  const surfaces: { url: string; closed: boolean }[] = [];
  let surfaceContextLimit: ChatGptContextLimitObservation | undefined;
  let surfaceMissing = false;
  let surfaceTurns: readonly ChatGptTurnObservation[] = [];
  let observedAccount = selection.accountFingerprint;
  let capabilitiesObservation: SemanticObservation<{ readonly observed: ReadonlySet<string> }> | undefined;
  const host = new ControlledBrowserHost(async () => {
    const state = { url: "", closed: false };
    surfaces.push(state);
    const driver: Pick<ChatGptSurfaceDriver, "observe"> = { async observe() {
      return {
        url: state.url, revision: "1", composers: [], sendControls: [], turns: surfaceTurns,
        ...(surfaceContextLimit ? { contextLimit: surfaceContextLimit } : {}),
        ...(surfaceMissing ? { conversationUnavailable: true as const } : {}),
      };
    } };
    return {
      async navigate(url: string) { state.url = url; }, async reveal() {}, async hide() {},
      async close() { state.closed = true; },
      capability<T>(capability: { key: symbol }): T | undefined {
        if (capability.key === CHATGPT_SURFACE_DRIVER.key) return driver as T;
        if (capability.key === BROWSER_PAGE_AUTOMATION.key && observedAccount) return { evaluate: async () => ({ state: "signed-in",
          accountFingerprint: observedAccount, containerFingerprint: "c".repeat(64), accountStructure: "personal" }) } as T;
        return undefined;
      },
    };
  });
  const requests: ChatGptPromptRequest[] = [];
  const selections: { familyKey: string; effort: string }[] = [];
  const handles: ChatGptPromptHandle[] = [];
  let approval: WebApprovalWaitProjection | undefined;
  let sendError: Error | undefined;
  let eventReceiver: ((event: SemanticObservation<WebTurnEvent>) => void) | undefined;
  const adapter = new ChatGptWebDelegationAdapter({
    browserHost: host, profileSlot: 2, connectorName: "Tela Remote",
    ...chosen,
    discoverModels: async () => families ?? [{ key: latestKey, label: "Latest", availableEfforts: ["high", "xhigh"] }],
    selectModel: async (_surface, selection) => { selections.push(selection); },
    semanticProvider: {
      async observeCapabilities() { return capabilitiesObservation ?? proven({ observed: new Set(["composer"]) }); },
      async submitPrompt(surface, request) {
        requests.push(request);
        await request.beforeSend?.();
        if (sendError) throw sendError;
        const state = surfaces.find(item => !item.closed)!;
        const id = state.url.includes("/c/") ? state.url.split("/c/")[1]! : conversationId;
        state.url = "https://chatgpt.com/c/" + id;
        await request.onRecoveryProof?.({ conversationId: id, questionFingerprint: "proof", persistedChat: true });
        const handle = {
          sessionId: surface.taskId, turnId: request.turnId, providerTurnId: "provider-" + requests.length,
        };
        handles.push(handle);
        return proven(handle);
      },
      inspectApprovalWait() { return approval; },
      async waitForTurnEvent() {
        return new Promise<SemanticObservation<WebTurnEvent>>(resolve => { eventReceiver = resolve; });
      },
    },
  });
  return {
    host, adapter, surfaces, requests, selections, handles,
    setApproval(value: WebApprovalWaitProjection | undefined) { approval = value; },
    setContextLimit(next: ChatGptContextLimitObservation | undefined, capabilities?: SemanticObservation<{ readonly observed: ReadonlySet<string> }>) {
      surfaceContextLimit = next;
      capabilitiesObservation = capabilities;
    },
    setMissing(value: boolean) { surfaceMissing = value; },
    setTurns(value: readonly ChatGptTurnObservation[]) { surfaceTurns = value; },
    setAccount(value: string) { observedAccount = value; },
    failSend(error: Error) { sendError = error; },
    async event(event: WebTurnEvent) {
      if (!eventReceiver) throw new Error("No pending event wait");
      const receive = eventReceiver;
      eventReceiver = undefined;
      receive(proven(event));
      // The event pump settles the returned promise before the next observation.
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

test("common manager uses chat capabilities, exact prompt and verified model snapshot across turns", async () => {
  const f = fixture();
  const manager = new WebDelegationManager([f.adapter]);
  const caps = await manager.getCapabilities("chatgpt");
  expect(caps.modes).toEqual(["chat"]);
  expect(caps.models[0]).toMatchObject({ selectionId: chatGptWebModelId(latestKey), provider: "chatgpt", mode: "chat" });
  const session = await manager.createSession({ providerId: "chatgpt", mode: "chat", profileSlot: 2 });
  expect(f.selections).toEqual([]);
  const prompt = "  원문\nSecond line\n";
  const first = await manager.submitTurn(session.id, { prompt });
  expect(f.selections).toEqual([{ familyKey: latestKey, effort: "high" }]);
  expect(first.prompt).toBe(prompt);
  expect(first.status).toBe("running");
  expect(session.conversationId).toBe(conversationId);
  const request = f.requests[0]!;
  expect(request.prompt).toBe(prompt);
  expect(request.useConnector).toBe(true);
  expect(await manager.observeTurn(session.id, "unknown")).toBeUndefined();
  await expect(manager.submitTurn(session.id, { prompt: "parallel" })).rejects.toThrow("active turn");
  await expect(manager.closeSession(session.id)).rejects.toThrow("active");
  const providerTurnId = f.handles[0]!.providerTurnId;
  f.setApproval({ phase: "pending", elapsedMs: 5, unverifiedDispatchCount: 0, operationState: "waiting", automationPending: true });
  expect((await manager.observeTurn(session.id, first.id))?.status).toBe("running");
  f.setApproval({ phase: "pending", elapsedMs: 5, unverifiedDispatchCount: 0, operationState: "waiting" });
  await f.event({ kind: "progress", providerTurnId, summary: "Approval needed" });
  expect((await manager.observeTurn(session.id, first.id))?.status).toBe("waiting_approval");
  f.setApproval(undefined);
  await f.event({ kind: "continuing", providerTurnId });
  expect((await manager.observeTurn(session.id, first.id))?.status).toBe("running");
  await f.event({ kind: "completed", providerTurnId, answer: "**answer**" });
  expect(await manager.observeTurn(session.id, first.id)).toMatchObject({ status: "completed", answer: "**answer**" });
  const second = await manager.submitTurn(session.id, { prompt: "follow-up" });
  expect(f.selections).toEqual([{ familyKey: latestKey, effort: "high" }, { familyKey: latestKey, effort: "high" }]);
  expect(f.requests[1]).toMatchObject({ sessionId: session.id, turnId: second.id, prompt: "follow-up", useConnector: true });
  await f.event({ kind: "completed", providerTurnId: f.handles[1]!.providerTurnId, answer: "second answer" });
  const root = mkdtempSync(join(tmpdir(), "tela-chatgpt-adapter-"));
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    archive.save(f.adapter.getTranscript(session));
    expect(archive.read(session.id)).toMatchObject({
      session: { id: session.id, providerId: "chatgpt", mode: "chat", conversationId, profileSlot: 2 },
      model: { selectionId: chatGptWebModelId(latestKey), provider: "chatgpt", mode: "chat" },
      reasoningEffort: "high",
      turns: [{ id: first.id, prompt, answer: "**answer**" }, { id: second.id, answer: "second answer" }],
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
  await manager.closeSession(session.id);
  expect(f.host.activeSurfaceCount).toBe(0);
});

test("session identity, slot, mode and simultaneous ownership are checked before another send", async () => {
  const f = fixture();
  await expect(f.adapter.openSession({ mode: "task", profileSlot: 2 })).rejects.toThrow("only chat");
  await expect(f.adapter.openSession({ mode: "chat", profileSlot: 1 })).rejects.toThrow("different profile");
  await expect(f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId: "../other" })).rejects.toThrow("invalid");
  const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId });
  await expect(f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId })).rejects.toThrow("owned session");
  await expect(f.adapter.submitTurn({ ...session, id: "foreign" }, { prompt: "no" })).rejects.toThrow("not owned");
  await expect(f.adapter.observeTurn({ ...session, conversationId: otherConversation }, "unknown")).rejects.toThrow("not owned");
  f.surfaces.find(surface => !surface.closed)!.url = "https://chatgpt.com/c/" + otherConversation;
  expect(await f.adapter.submitTurn(session, { prompt: "no" })).toMatchObject({ status: "failed", error: "ChatGPT browser surface changed conversations" });
  expect(f.requests).toHaveLength(0);
  await f.adapter.closeSession(session);
  expect(f.host.activeSurfaceCount).toBe(0);
});

test("explicit model and effort are honored and unavailable selections do not submit", async () => {
  const f = fixture({ modelId: chatGptWebModelId(latestKey), reasoningEffort: "high" });
  const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId });
  expect(f.adapter.getTranscript(session).model).toBeUndefined();
  const turn = await f.adapter.submitTurn(session, { prompt: "question" });
  expect(f.selections).toEqual([{ familyKey: latestKey, effort: "high" }]);
  await f.event({ kind: "completed", providerTurnId: f.handles[0]!.providerTurnId, answer: "answer" });
  expect((await f.adapter.observeTurn(session, turn.id))?.status).toBe("completed");
  expect(f.adapter.getTranscript(session).reasoningEffort).toBe("high");
  await f.adapter.closeSession(session);
  const unavailable = fixture({ reasoningEffort: "low" });
  await unavailable.adapter.getCapabilities();
  await expect(unavailable.adapter.openSession({ mode: "chat", profileSlot: 2 })).rejects.toThrow("effort is unavailable");
  expect(unavailable.requests).toHaveLength(0);
  expect(unavailable.host.activeSurfaceCount).toBe(0);
  const missing = fixture({ modelId: "unknown" });
  await expect(missing.adapter.openSession({ mode: "chat", profileSlot: 2 })).rejects.toThrow("model is unavailable");
  expect(missing.host.activeSurfaceCount).toBe(0);
});

test("provider failure and uncertain submission are distinct and cannot cause duplicate sends", async () => {
  const f = fixture();
  const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
  const turn = await f.adapter.submitTurn(session, { prompt: "first" });
  await f.event({ kind: "failed", providerTurnId: f.handles[0]!.providerTurnId, detail: "provider failed" });
  expect(await f.adapter.observeTurn(session, turn.id)).toMatchObject({ status: "failed", error: "provider failed", completedAt: expect.any(String) });
  await expect(f.adapter.submitTurn(session, { prompt: "again" })).rejects.toThrow("requires recovery");
  await f.adapter.closeSession(session);
  const next = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
  f.failSend(new Error("connection lost"));
  const uncertain = await f.adapter.submitTurn(next, { prompt: "uncertain" });
  expect(uncertain).toMatchObject({ status: "failed", error: "Submission outcome unconfirmed: connection lost" });
  expect(uncertain.completedAt).toBeUndefined();
  await expect(f.adapter.submitTurn(next, { prompt: "repeat" })).rejects.toThrow("requires recovery");
  expect(f.requests).toHaveLength(2);
  await f.adapter.closeSession(next);
});

test("foreign events cannot become finals; independent follow-up does not require a retained-context proof", async () => {
  const f = fixture();
  const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
  const turn = await f.adapter.submitTurn(session, { prompt: "first" });
  await f.event({ kind: "completed", providerTurnId: "wrong", answer: "foreign answer" });
  expect(await f.adapter.observeTurn(session, turn.id)).toMatchObject({ status: "failed", error: expect.stringContaining("another turn") });
  expect((await f.adapter.observeTurn(session, turn.id))?.answer).toBeUndefined();
  await f.adapter.closeSession(session);
  const next = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
  const second = await f.adapter.submitTurn(next, { prompt: "question" });
  await f.event({ kind: "completed", providerTurnId: f.handles[1]!.providerTurnId, answer: "exact", retainedContext: "unavailable" });
  expect(await f.adapter.observeTurn(next, second.id)).toMatchObject({ status: "completed", answer: "exact" });
  const following = await f.adapter.submitTurn(next, { prompt: "follow-up" });
  expect(f.requests.at(-1)?.prompt).toBe("follow-up");
  await f.event({ kind: "completed", providerTurnId: f.handles.at(-1)!.providerTurnId, answer: "next answer" });
  expect(await f.adapter.observeTurn(next, following.id)).toMatchObject({ status: "completed", answer: "next answer" });
  await f.adapter.closeSession(next);
});

test("projects a provider-observed zero-percent quota failure as submitted and non-retryable", async () => {
  const f = fixture();
  const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
  const turn = await f.adapter.submitTurn(session, { prompt: "question" });
  await f.event({ kind: "failed", providerTurnId: f.handles[0]!.providerTurnId,
    detail: "Usage limit reached: 0% remaining" });
  expect(await f.adapter.observeTurn(session, turn.id)).toMatchObject({ status: "failed", code: "quota_exhausted",
    quotaExhausted: true, remainingPercent: 0, submissionState: "submitted",
    failure: { code: "quota_exhausted", quotaExhausted: true, submissionState: "submitted" } });
  expect(f.requests).toHaveLength(1);
  await f.adapter.closeSession(session);
});

test("Temporary Chat navigates the explicit temporary URL and cannot send a follow-up", async () => {
  const f = fixture();
  try {
    const manager = new WebDelegationManager([f.adapter]);
    const session = await manager.createSession({ providerId: "chatgpt", mode: "chat", profileSlot: 2, kind: "temporary" });
    expect(f.surfaces.find(surface => !surface.closed)?.url).toBe("https://chatgpt.com/?temporary-chat=true");
    const turn = await manager.submitTurn(session.id, { prompt: "temporary" });
    await f.event({ kind: "completed", providerTurnId: f.handles[0]!.providerTurnId, answer: "done" });
    expect((await manager.observeTurn(session.id, turn.id))?.status).toBe("completed");
    expect(session.conversationId).toBeUndefined();
    await expect(manager.submitTurn(session.id, { prompt: "do not send" })).rejects.toThrow("one-shot");
    expect(f.requests).toHaveLength(1);
    await manager.closeSession(session.id);
  } finally { await f.host.close(); }
});

test("classifies pre-submit context_limit on reopen as not_submitted and post-submit structural context_limit as submitted", async () => {
  const f = fixture();
  try {
    await f.adapter.getCapabilities();
    f.setContextLimit(
      {
        observed: true,
        composerUnavailable: true,
        errorRegionPresent: true,
        newChatActionPresent: true,
        detail: "이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.",
      },
      { state: "probable", value: { observed: new Set() }, reason: "composer_unavailable", evidence: ["no composer"] },
    );
    let preSubmitError: unknown;
    try {
      await f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId });
    } catch (error) {
      preSubmitError = error;
    }
    expect(preSubmitError).toBeInstanceOf(DelegationProviderFailureError);
    expect((preSubmitError as DelegationProviderFailureError).failure).toMatchObject({
      code: "context_limit",
      submissionState: "not_submitted",
    });

    f.setContextLimit(undefined, undefined);
    const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
    const turn = await f.adapter.submitTurn(session, { prompt: "question" });
    await f.event({
      kind: "failed",
      providerTurnId: f.handles[0]!.providerTurnId,
      detail: "이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.",
      failureCode: "context_limit",
    });
    expect(await f.adapter.observeTurn(session, turn.id)).toMatchObject({
      status: "failed",
      code: "context_limit",
      submissionState: "submitted",
      failure: { code: "context_limit", submissionState: "submitted" },
    });
    await f.adapter.closeSession(session);
  } finally { await f.host.close(); }
});

test("saved-chat missing evidence is a not-submitted failure on the exact requested route", async () => {
  const f = fixture();
  try {
    f.setMissing(true);
    await expect(f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId })).rejects.toMatchObject({
      failure: { code: "conversation_unavailable", submissionState: "not_submitted" },
    });
    expect(f.requests).toHaveLength(0);
    expect(f.host.activeSurfaceCount).toBe(0);
  } finally { await f.host.close(); }
});

test("reopened ChatGPT lease proves an external continuation only against the full owned author and answer sequence", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-chatgpt-ownership-"));
  const accountFingerprint = "a".repeat(64);
  const f = fixture({ accountFingerprint });
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    const at = new Date().toISOString();
    const session = { id: "created", providerId: "chatgpt", mode: "chat", profileSlot: 2, conversationId,
      accountFingerprint, status: "ready", kind: "saved", ownership: "created", createdAt: at, updatedAt: at } as const;
    const record = archive.save({ session, turns: [{ id: "first", sessionId: session.id, prompt: "question", answer: "answer",
      status: "completed", submissionState: "submitted", createdAt: at, updatedAt: at, completedAt: at,
      chatGptRecovery: { questionFingerprint: conversationBodyFingerprint("question"), baselineUserKeys: [],
        baselineLineageAnchors: [], baselineComplete: true, conversationId } }] });
    const active = await f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId, expectedAccountFingerprint: accountFingerprint });
    const owned = [{ key: "user:1", role: "user", contentFingerprint: conversationBodyFingerprint("question") },
      { key: "assistant:1", role: "assistant", parentUserTurnKey: "user:1", phase: "complete", text: "answer" }] as const;
    const external = { key: "user:2", role: "user", contentFingerprint: conversationBodyFingerprint("human follow-up") } as const;
    f.setTurns(owned);
    expect(await f.adapter.inspectConversation(active, record)).toBe("owned");
    f.setTurns([...owned, external]);
    expect(await f.adapter.inspectConversation(active, record)).toBe("user_continued");
    f.setTurns([external]);
    expect(await f.adapter.inspectConversation(active, record)).toBe("unproven");
    f.setTurns([owned[0], { ...owned[1], text: "changed" }, external]);
    expect(await f.adapter.inspectConversation(active, record)).toBe("unproven");
    f.setTurns([...owned, external]);
    f.setAccount("b".repeat(64));
    await expect(f.adapter.inspectConversation(active, record)).rejects.toThrow("account does not match");
    expect(f.requests).toHaveLength(0);
    expect(f.host.activeSurfaceCount).toBe(1);
    await f.adapter.closeSession(active);
  } finally { await f.host.close(); rmSync(root, { recursive: true, force: true }); }
});

test("without Latest an advertised Default or numbered model cannot be substituted", async () => {
  const f = fixture({ families: ["기본", "GPT-6", "Pro"].map(label => ({
    key: chatGptWebFamilyKey(label), label, availableEfforts: ["high"] })) });
  await f.adapter.getCapabilities();
  await expect(f.adapter.openSession({ mode: "chat", profileSlot: 2 })).rejects.toThrow("model is unavailable");
  expect(f.selections).toEqual([]);
});

test("Latest takes priority over numbered versions and must support High", async () => {
  const f = fixture({ families: [
    { key: chatGptWebFamilyKey("GPT-9.1"), label: "GPT-9.1", availableEfforts: ["high", "xhigh"] },
    { key: latestKey, label: "최신", availableEfforts: ["high", "xhigh"] },
  ] });
  await f.adapter.getCapabilities();
  const manager = new WebDelegationManager([f.adapter]);
  const session = await manager.createSession({ providerId: "chatgpt", mode: "chat", profileSlot: 2 });
  await manager.submitTurn(session.id, { prompt: "x" });
  expect(f.selections).toEqual([{ familyKey: latestKey, effort: "high" }]);

  const unsupported = fixture({ families: [{ key: latestKey, label: "최신", availableEfforts: ["xhigh"] }] });
  await unsupported.adapter.getCapabilities();
  await expect(unsupported.adapter.openSession({ mode: "chat", profileSlot: 2 })).rejects.toThrow("effort is unavailable");
});

test("openSession refuses an existing composer draft with structured preview and clears only when replaceDraft is enabled", async () => {
  let draftText = "실수로 입력한 미완성 한글";
  let clearCalls = 0;
  const requests: ChatGptPromptRequest[] = [];
  const host = new ControlledBrowserHost(async () => {
    let url = "https://chatgpt.com/";
    const driver: ChatGptSurfaceDriver = {
      async observe() {
        return {
          url,
          revision: `rev:${draftText.length}`,
          composers: [{
            key: "composer:primary",
            visible: true,
            editable: true,
            ownedByChatGptForm: true,
            textLength: draftText.length,
            connectorFingerprints: [],
            attachmentNames: [],
          }],
          sendControls: [],
          turns: [],
        };
      },
      async dismissTransientUi() {},
      async inspectComposerDraft(_key, maxChars) {
        return draftText.length ? summarizeExistingDraft(draftText, maxChars) : undefined;
      },
      async clearComposerText() {
        clearCalls += 1;
        draftText = "";
      },
      async replaceComposerText(_key, text) {
        draftText = text;
      },
      async appendComposerText() {},
      async selectConnector() {},
      async activateSend() {},
      async waitForChange() { return this.observe(); },
    };
    return {
      async navigate(next) { url = next; },
      async reveal() {},
      async hide() {},
      async close() {},
      capability(cap) { return cap.key === CHATGPT_SURFACE_DRIVER.key ? driver as never : undefined; },
    };
  });
  const semantic = {
    async observeCapabilities() {
      return draftText.length > 0
        ? { state: "probable" as const, value: { observed: new Set(["composer"]) }, reason: "composer_existing_draft" as const, evidence: ["draft"] }
        : proven({ observed: new Set(["composer"]) });
    },
    async submitPrompt(_surface: unknown, request: ChatGptPromptRequest) {
      requests.push(request);
      return proven({ sessionId: request.sessionId, turnId: request.turnId, providerTurnId: "pt-1" });
    },
    async waitForTurnEvent() {
      return proven<WebTurnEvent>({ kind: "completed", providerTurnId: "pt-1", answer: "done" });
    },
  };
  const common = {
    browserHost: host,
    profileSlot: 2,
    semanticProvider: semantic,
    discoverModels: async () => [{ key: latestKey, label: "Latest", availableEfforts: ["high", "xhigh"] as const }],
    selectModel: async () => {},
  };
  try {
    const defaultAdapter = new ChatGptWebDelegationAdapter(common);
    let refused: unknown;
    try {
      await defaultAdapter.openSession({ mode: "chat", profileSlot: 2, conversationId });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ChatGptExistingDraftError);
    expect((refused as ChatGptExistingDraftError).draft).toEqual({
      length: draftText.length,
      preview: draftText,
      truncated: false,
    });
    expect(clearCalls).toBe(0);
    expect(draftText.length).toBeGreaterThan(0);

    const optedInAdapter = new ChatGptWebDelegationAdapter({ ...common, replaceDraft: true });
    const session = await optedInAdapter.openSession({ mode: "chat", profileSlot: 2, conversationId });
    expect(clearCalls).toBe(1);
    expect(draftText).toBe("");
    const turn = await optedInAdapter.submitTurn(session, { prompt: "follow up" });
    expect(requests[0]?.replaceDraft).toBe(true);
    expect(turn.status).toBe("running");
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((await optedInAdapter.observeTurn(session, turn.id))?.status).toBe("completed");
    await optedInAdapter.closeSession(session);
  } finally {
    await host.close();
  }
});

test("reopening a conversation that redirects to home or another chat blocks before reading or clearing wrong-target drafts", async () => {
  const homeDraft = "홈 화면의 사용자 초안";
  for (const scenario of [
    { name: "home redirect", targetUrl: "https://chatgpt.com/", delayed: false, expectedError: /redirected to home/i },
    { name: "other conversation redirect", targetUrl: "https://chatgpt.com/c/" + otherConversation, delayed: false, expectedError: /changed conversations/i },
    { name: "delayed SPA redirect to home during hydration", targetUrl: "https://chatgpt.com/", delayed: true, expectedError: /redirected to home/i },
  ]) {
    let draftText = homeDraft;
    let inspectCalls = 0;
    let clearCalls = 0;
    let url = "https://chatgpt.com/";
    const host = new ControlledBrowserHost(async () => {
      const driver: ChatGptSurfaceDriver = {
        async observe() {
          return {
            url,
            revision: `rev:${url}:${draftText.length}`,
            composers: [{
              key: "composer:primary",
              visible: true,
              editable: true,
              ownedByChatGptForm: true,
              textLength: draftText.length,
              connectorFingerprints: [],
              attachmentNames: [],
            }],
            sendControls: [],
            turns: [],
          };
        },
        async dismissTransientUi() {},
        async inspectComposerDraft(_key, maxChars) {
          inspectCalls += 1;
          return summarizeExistingDraft(draftText, maxChars);
        },
        async clearComposerText() {
          clearCalls += 1;
          draftText = "";
        },
        async replaceComposerText(_key, text) { draftText = text; },
        async appendComposerText() {},
        async selectConnector() {},
        async activateSend() {},
        async waitForChange() { return this.observe(); },
      };
      return {
        async navigate(next) { url = scenario.delayed ? next : scenario.targetUrl; },
        async reveal() {},
        async hide() {},
        async close() {},
        capability(cap) { return cap.key === CHATGPT_SURFACE_DRIVER.key ? driver as never : undefined; },
      };
    });
    const semantic = {
      async observeCapabilities() {
        if (scenario.delayed) url = scenario.targetUrl;
        return { state: "probable" as const, value: { observed: new Set(["composer"]) }, reason: "composer_existing_draft" as const, evidence: ["draft"] };
      },
      async submitPrompt() { throw new Error("submitPrompt must not run on wrong route"); },
      async waitForTurnEvent() { throw new Error("waitForTurnEvent must not run on wrong route"); },
    };
    try {
      for (const replaceDraft of [false, true]) {
        const adapter = new ChatGptWebDelegationAdapter({
          browserHost: host, profileSlot: 2, replaceDraft, semanticProvider: semantic,
          discoverModels: async () => [{ key: latestKey, label: "Latest", availableEfforts: ["high", "xhigh"] as const }],
          selectModel: async () => {},
        });
        let caught: unknown;
        try {
          await adapter.openSession({ mode: "chat", profileSlot: 2, conversationId });
        } catch (error) {
          caught = error;
        }
        expect(caught, scenario.name).toBeInstanceOf(Error);
        expect(caught, scenario.name).not.toBeInstanceOf(ChatGptExistingDraftError);
        expect(caught, scenario.name).not.toBeInstanceOf(DelegationProviderFailureError);
        expect((caught as Error).message, scenario.name).toMatch(scenario.expectedError);
        expect(inspectCalls, scenario.name).toBe(0);
        expect(clearCalls, scenario.name).toBe(0);
        expect(draftText, scenario.name).toBe(homeDraft);
        expect(host.activeSurfaceCount, scenario.name).toBe(0);
      }
    } finally {
      await host.close();
    }
  }
});

test("distinguishes explicit absence signals (named toast or HTTP 404) from unproven home redirects without touching home drafts", async () => {
  const homeDraft = "홈 화면의 초안";
  const expectedUrl = "https://chatgpt.com/c/" + conversationId;
  for (const mode of ["named_toast", "http_404", "wrong_id_toast"] as const) {
    let draftText = homeDraft;
    let clearCalls = 0;
    const host = new ControlledBrowserHost(async () => {
      const driver: ChatGptSurfaceDriver = {
        async observe() {
          return {
            url: "https://chatgpt.com/",
            revision: `rev:${mode}:${draftText.length}`,
            composers: [{
              key: "composer:primary", visible: true, editable: true, ownedByChatGptForm: true,
              textLength: draftText.length, connectorFingerprints: [], attachmentNames: [],
            }],
            sendControls: [],
            turns: [],
            ...(mode === "named_toast" ? { unavailableConversationId: conversationId } : {}),
            ...(mode === "wrong_id_toast" ? { unavailableConversationId: otherConversation } : {}),
          };
        },
        async dismissTransientUi() {},
        async clearComposerText() { clearCalls += 1; draftText = ""; },
        async replaceComposerText(_key, text) { draftText = text; },
        async appendComposerText() {},
        async selectConnector() {},
        async activateSend() {},
        async waitForChange() { return this.observe(); },
      };
      return {
        async navigate(next) { if (mode === "http_404" && next === expectedUrl) throw new Error("HTTP 404"); },
        async reveal() {},
        async hide() {},
        async close() {},
        capability<T>(cap: { key: symbol }): T | undefined {
          if (cap.key === CHATGPT_SURFACE_DRIVER.key) return driver as T;
          if (cap.key === BROWSER_MAIN_FRAME_HTTP_STATUS.key) {
            return { current: () => mode === "http_404" ? { url: expectedUrl, status: 404 } : undefined } as T;
          }
          return undefined;
        },
      };
    });
    const adapter = new ChatGptWebDelegationAdapter({
      browserHost: host, profileSlot: 2, replaceDraft: true,
      discoverModels: async () => [{ key: latestKey, label: "Latest", availableEfforts: ["high", "xhigh"] as const }],
      selectModel: async () => {},
    });
    try {
      let caught: unknown;
      try { await adapter.openSession({ mode: "chat", profileSlot: 2, conversationId }); }
      catch (error) { caught = error; }
      if (mode === "wrong_id_toast") {
        expect(caught).not.toBeInstanceOf(DelegationProviderFailureError);
        expect((caught as Error).message).toMatch(/redirected to home/i);
      } else {
        expect(caught).toBeInstanceOf(DelegationProviderFailureError);
        expect((caught as DelegationProviderFailureError).failure).toMatchObject({
          code: "conversation_unavailable", submissionState: "not_submitted",
        });
      }
      expect(clearCalls).toBe(0);
      expect(draftText).toBe(homeDraft);
      expect(host.activeSurfaceCount).toBe(0);
    } finally {
      await host.close();
    }
  }
});

test("submitTurn blocks via beforePrepare when surface redirects to home with a draft before clearing or typing", async () => {
  let url = "https://chatgpt.com/c/" + conversationId;
  let draftText = "";
  let clearCalls = 0;
  let replaceCalls = 0;
  let sendCalls = 0;
  const host = new ControlledBrowserHost(async () => {
    const driver: ChatGptSurfaceDriver = {
      async observe() {
        return {
          url,
          revision: `rev:${url}:${draftText.length}`,
          composers: [{
            key: "composer:primary", visible: true, editable: true, ownedByChatGptForm: true,
            textLength: draftText.length, connectorFingerprints: [], attachmentNames: [],
          }],
          sendControls: [{ key: "send:primary", composerKey: "composer:primary", visible: true, enabled: true, semantic: "send" }],
          turns: [],
        };
      },
      async dismissTransientUi() {},
      async clearComposerText() { clearCalls += 1; draftText = ""; },
      async replaceComposerText(_key, text) { replaceCalls += 1; draftText = text; },
      async appendComposerText() {},
      async selectConnector() {},
      async activateSend() { sendCalls += 1; },
      async waitForChange() { return this.observe(); },
    };
    return {
      async navigate(next) { url = next; },
      async reveal() {},
      async hide() {},
      async close() {},
      capability(cap) { return cap.key === CHATGPT_SURFACE_DRIVER.key ? driver as never : undefined; },
    };
  });
  const adapter = new ChatGptWebDelegationAdapter({
    browserHost: host, profileSlot: 2, replaceDraft: true,
    semanticProvider: new ChatGptSemanticProvider(),
    discoverModels: async () => [{ key: latestKey, label: "Latest", availableEfforts: ["high", "xhigh"] as const }],
    selectModel: async () => {
      url = "https://chatgpt.com/";
      draftText = "홈 화면의 초안";
    },
  });
  try {
    const session = await adapter.openSession({ mode: "chat", profileSlot: 2, conversationId });
    const turn = await adapter.submitTurn(session, { prompt: "follow-up", replaceDraft: true });
    expect(turn).toMatchObject({ status: "failed", code: "provider_error", submissionState: "not_submitted" });
    expect(turn.error).toMatch(/redirected to home/i);
    expect(clearCalls).toBe(0);
    expect(replaceCalls).toBe(0);
    expect(sendCalls).toBe(0);
    expect(draftText).toBe("홈 화면의 초안");
    await adapter.closeSession(session);
  } finally {
    await host.close();
  }
});

test("live message delivery timeout wakes up immediately, notifies failure with submitted preserved, and allows explicit follow-up on the existing session", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-chatgpt-timeout-followup-"));
  const f = fixture();
  const archive = new FileTranscriptArchive({ directory: root });
  const notified: Array<{ status: string; submissionState: string | undefined; error: string | undefined }> = [];
  try {
    const manager = new WebDelegationManager([f.adapter]);
    const orchestrator = new WebDelegationOrchestrator({
      manager,
      archive,
      config: parseWebDelegationConfig({ providers: { chatgpt: { enabled: true } } }),
      profileSlot: 2,
      eventDriven: true,
      onSubmittedTurn: saved => {
        notified.push({
          status: saved.turn.status,
          submissionState: saved.turn.submissionState,
          error: saved.turn.error,
        });
      },
    });
    const detail = "메시지 전송 시간이 초과되었습니다. 다시 시도하세요.";
    const askPromise = orchestrator.ask({ providerId: "chatgpt", mode: "chat", prompt: "first question" });
    while (f.handles.length === 0) await new Promise(resolve => setTimeout(resolve, 1));
    await new Promise(resolve => setTimeout(resolve, 1));
    await f.event({ kind: "failed", providerTurnId: f.handles[0]!.providerTurnId, detail });
    const first = await askPromise;
    expect(first.turn).toMatchObject({
      status: "failed",
      submissionState: "submitted",
      error: detail,
      completedAt: expect.any(String),
      failure: { code: "provider_error", quotaExhausted: false, submissionState: "submitted" },
    });
    expect(notified.at(-1)).toEqual({ status: "failed", submissionState: "submitted", error: detail });
    expect(f.requests).toHaveLength(1);

    // Close the failed runtime lease and explicitly follow up on the existing archived session.
    await manager.closeSession(first.session.id);
    const followUpOrchestrator = new WebDelegationOrchestrator({
      manager,
      archive,
      config: parseWebDelegationConfig({ providers: { chatgpt: { enabled: true } } }),
      profileSlot: 2,
      eventDriven: true,
    });
    const followUpPromise = followUpOrchestrator.ask({
      sessionId: first.session.id,
      prompt: "explicit follow-up",
    });
    while (f.handles.length < 2) await new Promise(resolve => setTimeout(resolve, 1));
    await new Promise(resolve => setTimeout(resolve, 1));
    await f.event({ kind: "completed", providerTurnId: f.handles[1]!.providerTurnId, answer: "follow-up answer" });
    const second = await followUpPromise;
    expect(second.session.id).toBe(first.session.id);
    expect(second.session.conversationId).toBe(first.session.conversationId);
    expect(second.turn).toMatchObject({ status: "completed", submissionState: "submitted", answer: "follow-up answer" });
    expect(f.requests).toHaveLength(2);
    await manager.closeSession(second.runtimeSessionId ?? second.session.id);
  } finally {
    await f.host.close();
    rmSync(root, { recursive: true, force: true });
  }
});
