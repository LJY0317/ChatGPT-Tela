import { expect, test, spyOn, setSystemTime } from "bun:test";
import { observeDiagnosticEvents, structuralDiagnosticEvent, type StructuralDiagnosticEvent } from "@tela/core";
import { APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS, WEB_ACCEPTANCE_OBSERVATION_TIMEOUT_MS, DelegationProviderFailureError, ExistingDraftError, WebAskRefusal, formatWebAskFailureMessage, summarizeExistingDraft, FileTranscriptArchive, conversationUsage, webAskNextAction, type DelegationTurn, type DelegationSession } from "@tela/web-delegation-core";
import { BROWSER_PAGE_AUTOMATION, BrowserPointerTargetChangedError, BrowserPageTransitionTimeoutError, ComposerDraftStore, observePageTransition, type BrowserHost, type BrowserPageAutomation, type BrowserSurfaceLease } from "@tela/browser-host";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GeminiTaskAdapter, GeminiWebChatProvider, selectGeminiConnector, type GeminiApprovalPolicy } from "./index";
import { geminiEffortComposerFixture, geminiPickerFixture, withGeminiDom } from "./dom-fixture";
import { geminiAccountFingerprintFromEmail } from "./history-ui";
import { GEMINI_WEB_ENTRYPOINT, classifyGeminiSurfaceOrigin, observeTaskCompletion, shiftedTaskAuthorContent, type GeminiWebChatProviderOptions } from "./chat";

const emptyHistory = { userCount: 0, assistantCount: 0 };

function pageSnapshot(input: {
  readonly mode?: "chat" | "task";
  readonly conversationId?: string | null;
  readonly url?: string;
  readonly explicitMode?: "chat" | "task";
  readonly composerText?: string;
  readonly composerFocused?: boolean;
  readonly users?: readonly string[];
  readonly assistants?: readonly { readonly text: string; readonly complete: boolean; readonly failed: boolean; readonly busy: boolean }[];
  readonly generating?: boolean;
  readonly pageError?: string;
  readonly selectedConnectors?: readonly string[];
}) {
  return {
    url: input.url ?? ("https://gemini.google.com/app/" + (input.conversationId ?? "conversation-1")),
    ...(input.conversationId === null ? {} : { conversationId: input.conversationId ?? "conversation-1" }),
    ...(input.mode ? { mode: input.mode } : { mode: "chat" as const }),
    ...(input.explicitMode ? { explicitMode: input.explicitMode } : {}),
    loginRequired: false,
    composerCount: 1,
    composerEditable: true,
    composerFocused: input.composerFocused ?? false,
    composerText: input.composerText ?? "",
    selectedConnectors: input.selectedConnectors ?? [],
    userMessages: input.users ?? [],
    assistantMessages: input.assistants ?? [],
    generating: input.generating ?? false,
    ...(input.pageError !== undefined ? { pageError: input.pageError } : {}),
  };
}

function providerHarness(snapshots: readonly unknown[], profileSlot = 1, approvalSnapshots: readonly unknown[] = [], approvalPolicy?: GeminiApprovalPolicy,
  fallbackSnapshot?: () => unknown) {
  const remaining = [...snapshots];
  const remainingApprovals = [...approvalSnapshots];
  const typed: string[] = [];
  const pressed: string[] = [];
  const clicked: { readonly x: number; readonly y: number }[] = [];
  const navigated: string[] = [];
  const released: string[] = [];
  const page = {
    async evaluate(source: string) {
      if (source.includes("observeGeminiPage")) {
        const snapshot = (remaining.shift() ?? fallbackSnapshot?.()) as object;
        const approval = source.includes("observeGeminiTurnPage") ? remainingApprovals.shift() : undefined;
        return { ...snapshot, approval: approval ?? { cards: [], activityFingerprint: "idle", generating: false, answerLength: 0 } };
      }
      if (source.includes("observeGeminiApproval")) {
        return remainingApprovals.shift() ?? { cards: [], activityFingerprint: "idle", generating: false, answerLength: 0 };
      }
      if (source.includes("focusGeminiComposer")) return { count: 1, focused: true, text: "" };
      if (source.includes("document.getAnimations()")) return 0;
      if (source.includes("findGeminiModeTarget")) return { count: 1, hit: true, point: { x: 20, y: 30 } };
      throw new Error("unexpected page evaluation");
    },
    async mutationRevision() { return 0; },
    async waitForDomMutation(revision: number) { return revision + 1; },
    async typeFocusedEditable(value: string) {
      typed.push(value);
    },
    async insertFocusedText(value: string) {
      typed.push(value);
    },
    async pressKey(value: string) {
      pressed.push(value);
    },
    async pointerClick(point: { readonly x: number; readonly y: number }, _signal?: AbortSignal, revalidate?: () => Promise<boolean>) {
      if (revalidate && !await revalidate()) throw new BrowserPointerTargetChangedError();
      clicked.push(point);
    },
  } as unknown as BrowserPageAutomation;
  const surface = {
    leaseId: "gemini-lease",
    async navigate(url: string) {
      navigated.push(url);
    },
    capability(key: unknown) { return key === BROWSER_PAGE_AUTOMATION ? page : undefined; },
  } as unknown as BrowserSurfaceLease;
  const host = {
    async acquire() {
      return surface;
    },
    async release(leaseId: string) {
      released.push(leaseId);
    },
  } as unknown as BrowserHost;
  const provider = new GeminiWebChatProvider({ browserHost: host, profileSlot, ...(approvalPolicy ? { approvalPolicy } : {}) });
  return { provider, page, typed, pressed, clicked, navigated, released };
}

test("opens and reuses a Gemini conversation in the requested mode", async () => {
  const harness = providerHarness([pageSnapshot({ mode: "chat", conversationId: "existing-1", users: ["Previous question"] })]);
  const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1, conversationId: "existing-1" });
  expect(session).toMatchObject({ providerId: "gemini", mode: "chat", conversationId: "existing-1" });
  expect(harness.navigated).toEqual(["https://gemini.google.com/app/existing-1"]);
  await harness.provider.closeSession(session);
  expect(harness.released).toEqual(["gemini-lease"]);
});

test("reopens the observed Task URL verbatim instead of inventing a mode-specific route", async () => {
  const url = "https://gemini.google.com/app/existing-1?task=retained#section";
  const harness = providerHarness([pageSnapshot({ mode: "chat", conversationId: "existing-1", url, users: ["Previous question"] })]);
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "existing-1", conversationUrl: url });
  expect(harness.navigated).toEqual([url]);
  expect(session).toMatchObject({ mode: "task", conversationId: "existing-1", conversationUrl: url });
  expect(harness.clicked).toEqual([]);
  await harness.provider.closeSession(session);
});

test("recorded Task mode does not override a contradictory explicit mode control", async () => {
  const url = "https://gemini.google.com/app/existing-1";
  const harness = providerHarness([pageSnapshot({ mode: "chat", explicitMode: "chat", conversationId: "existing-1", url, users: ["Previous question"] })]);
  await expect(harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "existing-1", conversationUrl: url }))
    .rejects.toMatchObject({ failure: { submissionState: "not_submitted" } });
  expect(harness.clicked).toEqual([]);
  expect(harness.released).toEqual(["gemini-lease"]);
});

test.each(["follow-up", "steer"] as const)("saved /app/ Task waits for target and history before %s, without changing mode or resending", async operation => {
  const url = "https://gemini.google.com/app/SENSITIVE_TASK_ROUTE";
  const conversationId = "SENSITIVE_TASK_ROUTE";
  const minimumHistory = { userCount: 1, assistantCount: 1 };
  const ready = pageSnapshot({ mode: "chat", url, conversationId, users: ["Previous private question"],
    assistants: [{ text: "Previous private answer", complete: true, failed: false, busy: false }] });
  const loading = pageSnapshot({ mode: "chat", explicitMode: "chat", url, conversationId });
  const landing = pageSnapshot({ mode: "chat", explicitMode: "chat", url: "https://gemini.google.com/app", conversationId: null });
  const ambiguous = { ...ready, mode: undefined, explicitModeAmbiguous: true };
  const harness = providerHarness([loading, loading, ready, landing, ambiguous, ready,
    { ...ready, composerText: "Follow-up", composerFocused: true },
    { ...ready, userMessages: [...ready.userMessages, "Follow-up"] }]);
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
  try {
    const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId, conversationUrl: url, minimumHistory });
    expect(session).toMatchObject({ mode: "task", conversationId, conversationUrl: url });
    expect(harness.typed).toEqual([]);
    if (operation === "steer") {
      harness.provider.restoreTurn(session, { id: "prior", prompt: ready.userMessages[0]!, createdAt: new Date().toISOString(),
        baselineUserCount: 0, baselineAssistantCount: 0 });
      await harness.provider.steerTask(session, "prior", "Follow-up");
    } else {
      expect(await harness.provider.submitTurn(session, { prompt: "Follow-up" })).toMatchObject({ submissionState: "submitted" });
    }
    expect(harness.navigated).toEqual([url]);
    expect(harness.clicked).toEqual([]);
    expect(harness.typed).toEqual(["Follow-up"]);
    expect(harness.pressed).toEqual(["ENTER"]);
    expect(events.find(row => row.stage === "web_composer_waiting" && row.reason_class === "mode_conflict_before_history"))
      .toMatchObject({ history_ready: false });
    expect(events.find(row => row.stage === "web_composer_waiting" && row.reason_class === "mode_ambiguous")).toBeDefined();
    expect(JSON.stringify(events)).not.toContain("SENSITIVE_TASK_ROUTE");
    expect(JSON.stringify(events)).not.toContain("private question");
    await harness.provider.closeSession(session);
  } finally { stop?.(); }
});

test("a mode conflict that survives history hydration refuses the saved Task before input", async () => {
  const url = "https://gemini.google.com/app/existing-1";
  const loading = pageSnapshot({ mode: "chat", explicitMode: "chat", conversationId: "existing-1", url });
  const ready = { ...loading, userMessages: ["Previous question"] };
  const harness = providerHarness([loading, loading, ready]);
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
  try {
    await expect(harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "existing-1", conversationUrl: url }))
      .rejects.toMatchObject({ message: "Gemini conversation mode does not match the requested mode (requested: task, observed: chat)", failure: { submissionState: "not_submitted" } });
    expect(harness.clicked).toEqual([]);
    expect(harness.typed).toEqual([]);
    expect(harness.pressed).toEqual([]);
    expect(harness.released).toEqual(["gemini-lease"]);
    expect(events.find(row => row.stage === "web_conversation_preparation_conflict")).toMatchObject({ reason_class: "explicit_mode_mismatch" });
  } finally { stop?.(); }
});

test.each(["landing", "account"] as const)("saved Task preparation survives a replaced %s document without input", async pending => {
  const url = "https://gemini.google.com/app/private-fixture";
  const ready = { ...pageSnapshot({ mode: "task", url, conversationId: "private-fixture", users: ["Private question"] }),
    accountEmail: "owner@example.com" };
  const initial = { ...ready, accountEmail: undefined, composerCount: 0, composerEditable: false,
    accountEvidence: { account_control_count: 1, visible_account_control_count: 0, account_candidate_count: 0 },
    ...(pending === "landing" ? { url: "https://gemini.google.com/app", conversationId: undefined, userMessages: [] } : {}) };
  const harness = providerHarness([initial, initial, ready]);
  let document = new AbortController();
  let replacements = 0;
  harness.page.waitForDomMutation = async () => {
    replacements++;
    const previous = document;
    document = new AbortController();
    previous.abort();
    throw new Error("old document replaced");
  };
  harness.page.waitForReadOnlyTransition = (inspect, options, owner) =>
    observePageTransition(harness.page, inspect, options, owner, { current: () => ({ pending: false, signal: document.signal }) });
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
  try {
    const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: url,
      conversationId: "private-fixture", expectedAccountFingerprint: geminiAccountFingerprintFromEmail(ready.accountEmail)! });
    expect(session).toMatchObject({ conversationUrl: url, conversationId: "private-fixture" });
    expect(replacements).toBe(1);
    expect(harness.navigated).toEqual([url]);
    expect(harness.clicked).toEqual([]);
    expect(harness.typed).toEqual([]);
    expect(harness.pressed).toEqual([]);
    const event = structuralDiagnosticEvent(events.find(row => row.stage === "web_composer_waiting"));
    expect(event).toMatchObject({ reason_class: pending === "landing" ? "conversation_unobserved" : "account_unobserved",
      route_class: pending === "landing" ? "app_landing" : "conversation", account_known: false,
      account_control_count: 1, visible_account_control_count: 0, account_candidate_count: 0 });
    expect(JSON.stringify(events)).not.toContain("private-fixture");
    expect(JSON.stringify(events)).not.toContain("owner@example.com");
    await harness.provider.closeSession(session);
  } finally { stop?.(); }
});

test.each(["landing", "account"] as const)("unresolved saved Task %s stays not_submitted at the readiness deadline", async pending => {
  const url = "https://gemini.google.com/app/private-fixture";
  const initial = pageSnapshot({ mode: "task",
    url: pending === "landing" ? "https://gemini.google.com/task" : url,
    conversationId: pending === "landing" ? null : "private-fixture", users: ["Earlier"] });
  const harness = providerHarness([initial]);
  harness.page.waitForReadOnlyTransition = async (inspect, _options, owner) => {
    expect(await inspect(harness.page, owner)).toBeUndefined();
    throw new BrowserPageTransitionTimeoutError();
  };
  await expect(harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "private-fixture", conversationUrl: url,
    expectedAccountFingerprint: "0".repeat(64) }))
    .rejects.toMatchObject({ message: "Gemini saved conversation target did not become ready before input (" +
      (pending === "landing" ? "conversation_unobserved" : "account_unobserved") + ")", failure: { submissionState: "not_submitted" } });
  expect(harness.navigated).toEqual([url]);
  expect(harness.clicked).toEqual([]);
  expect(harness.typed).toEqual([]);
  expect(harness.pressed).toEqual([]);
  expect(harness.released).toEqual(["gemini-lease"]);
});

test.each([
  ["deleted", 0, "owner@example.com", "conversation_unavailable"],
  ["still listed", 1, "owner@example.com", undefined],
  ["another account", 0, undefined, undefined],
] as const)("a saved Task that lands on the start page is reported as deleted only with proof (%s)", async (_name, linkCount, accountEmail, code) => {
  const url = "https://gemini.google.com/app/private-fixture";
  const landing = { ...pageSnapshot({ mode: "task", url: "https://gemini.google.com/app", conversationId: null, users: [] }),
    ...(accountEmail ? { accountEmail } : {}) };
  const harness = providerHarness([landing, landing]);
  const evaluate = harness.page.evaluate.bind(harness.page);
  harness.page.evaluate = (async (source: string, argument: unknown, signal?: AbortSignal) =>
    (argument as { stage?: string } | undefined)?.stage === "sidebarPresence" ? { linkCount } : evaluate(source, argument, signal)) as typeof harness.page.evaluate;
  harness.page.waitForReadOnlyTransition = async (inspect, _options, owner) => {
    expect(await inspect(harness.page, owner)).toBeUndefined();
    throw new BrowserPageTransitionTimeoutError();
  };
  const error = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "private-fixture", conversationUrl: url,
    expectedAccountFingerprint: geminiAccountFingerprintFromEmail("owner@example.com")! }).catch(value => value);
  expect(error.failure.submissionState).toBe("not_submitted");
  if (code) expect(error.failure.code).toBe(code);
  else expect(error.message).toContain("did not become ready before input (conversation_unobserved)");
  expect(harness.typed).toEqual([]);
  expect(harness.released).toEqual(["gemini-lease"]);
});

test("accepted steering stays with its original Task, persists immediately, and completes on the latest response after restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-steering-checkpoint-"));
  const url = "https://gemini.google.com/app/fixture";
  const response = (text: string) => ({ text, complete: true, failed: false, busy: false });
  const initial = pageSnapshot({ mode: "task", url, conversationId: "fixture", users: ["Earlier"], assistants: [response("Earlier answer")] });
  const root = { ...initial, userMessages: ["Earlier", "Original request"], generating: true };
  const withChoice = { ...root, userMessages: [...root.userMessages, "Allow once"],
    userMessageDetails: [{}, {}, { approvalChoice: true }],
    assistantMessages: [response("Earlier answer"), response("Approval segment"), response("Original answer")] };
  const first = { ...withChoice, userMessages: [...withChoice.userMessages, "First steer"] };
  const firstAnswered = { ...first, assistantMessages: [...first.assistantMessages, response("First answer")] };
  const second = { ...firstAnswered, userMessages: [...first.userMessages, "Second steer"] };
  const final = { ...second, generating: false, userMessages: [...second.userMessages, "Allow once"],
    userMessageDetails: [{}, {}, { approvalChoice: true }, {}, {}, { approvalChoice: true }],
    assistantMessages: [...second.assistantMessages, response("Second approval"), response("Final steered answer")] };
  const harness = providerHarness([initial, initial, { ...initial, composerText: "Original request", composerFocused: true }, root,
    withChoice, withChoice, { ...withChoice, composerText: "First steer", composerFocused: true }, first,
    firstAnswered, firstAnswered, { ...firstAnswered, composerText: "Second steer", composerFocused: true }, second]);
  const adapter = new GeminiTaskAdapter({ provider: harness.provider, profileSlot: 1, storageDirectory: directory });
  const firstId = "00000000-0000-4000-8000-000000000001";
  const secondId = "00000000-0000-4000-8000-000000000002";
  try {
    const task = await adapter.createTask({ prompt: "Original request" });
    expect(task.status).toBe("running");
    const one = await adapter.steerTask(task.taskId, "First steer", firstId);
    expect(one.turn?.steering).toEqual([{ prompt: "First steer", baselineUserCount: 3, baselineAssistantCount: 3, steeringId: firstId }]);
    const two = await adapter.steerTask(task.taskId, "Second steer", secondId);
    expect(two.turn?.id).toBe(task.turn!.id);
    expect(two.steeringCount).toBe(2);
    expect(adapter.listTasks()[0]?.turn?.steering).toEqual([
      { prompt: "First steer", baselineUserCount: 3, baselineAssistantCount: 3, steeringId: firstId },
      { prompt: "Second steer", baselineUserCount: 4, baselineAssistantCount: 4, steeringId: secondId },
    ]);
    expect(harness.typed).toEqual(["Original request", "First steer", "Second steer"]);
    expect(harness.pressed).toEqual(["ENTER", "ENTER", "ENTER"]);
    await adapter.close();

    const waiting = { ...second, generating: false }; // The earlier answer is complete but the second answer is not mounted.
    const restarted = providerHarness([waiting, waiting, final, final]);
    const reopened = new GeminiTaskAdapter({ provider: restarted.provider, profileSlot: 1, storageDirectory: directory });
    try {
      expect(await reopened.getTask(task.taskId)).toMatchObject({ status: "running", steeringCount: 2 });
      expect(await reopened.getTask(task.taskId)).toMatchObject({ status: "completed", answer: "Final steered answer", taskId: task.taskId });
      expect(await reopened.steerTask(task.taskId, "First steer", firstId)).toMatchObject({ status: "completed", steeringCount: 2 });
      expect(restarted.pressed).toEqual([]);
      expect(restarted.typed).toEqual([]);
    } finally { await reopened.close(); }
  } finally { await adapter.close(); rmSync(directory, { recursive: true, force: true }); }
});

test.each(["unrecorded", "intervening", "approval", "foreign", "legacy"] as const)("steered Task does not attribute an unrelated response (%s)", async scenario => {
  const url = "https://gemini.google.com/app/fixture";
  const response = (text: string) => ({ text, complete: true, failed: false, busy: false });
  const ready = pageSnapshot({ mode: "chat", url, conversationId: "fixture", users: ["Original", "Steer"],
    assistants: [response("Original answer"), response("Steered answer")] });
  const observed = scenario === "foreign" ? { ...ready, url: "https://gemini.google.com/app/other", conversationId: "other" }
    : scenario === "approval" ? { ...ready, userMessageDetails: [{}, { approvalChoice: true }] }
    : scenario === "intervening" ? { ...ready, userMessages: ["Original", "Unrelated", "Steer"] }
    : scenario === "unrecorded" ? { ...ready, userMessages: [...ready.userMessages, "Unrelated"], assistantMessages: [...ready.assistantMessages, response("Unrelated answer")] }
    : ready;
  const harness = providerHarness([ready, observed]);
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: url });
  harness.provider.restoreTurn(session, { id: "original", prompt: "Original", createdAt: new Date().toISOString(),
    baselineUserCount: 0, baselineAssistantCount: 0,
    ...(scenario === "legacy" ? {} : { steering: [{ prompt: "Steer", baselineUserCount: 1, baselineAssistantCount: 1 }] }) });
  const result = await harness.provider.observeTurn(session, "original");
  expect(result?.status).toBe(scenario === "foreign" ? "failed" : "running");
  expect(result?.answer).toBeUndefined();
  expect(harness.pressed).toEqual([]);
  await harness.provider.closeSession(session);
});

test("steering refuses unowned history before sending even if the original prompt is still visible", async () => {
  const url = "https://gemini.google.com/app/fixture";
  const ready = pageSnapshot({ mode: "chat", url, conversationId: "fixture", users: ["Original", "External message"] });
  const harness = providerHarness([ready, ready]);
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: url });
  harness.provider.restoreTurn(session, { id: "original", prompt: "Original", createdAt: new Date().toISOString(), baselineUserCount: 0, baselineAssistantCount: 0 });
  await expect(harness.provider.steerTask(session, "original", "New steer")).rejects.toMatchObject({ failure: { submissionState: "not_submitted" } });
  expect(harness.typed).toEqual([]);
  expect(harness.pressed).toEqual([]);
  await harness.provider.closeSession(session);
});

test.each(["mode", "conversation", "account"] as const)("a saved Task refuses %s conflicts during submission preparation", async conflict => {
  const url = "https://gemini.google.com/app/existing-1";
  const ready = { ...pageSnapshot({ mode: "chat", conversationId: "existing-1", url, users: ["Previous question"] }), accountEmail: "owner@example.com" };
  const changed = conflict === "mode" ? { ...ready, explicitMode: "chat" }
    : conflict === "conversation" ? { ...ready, conversationId: "other", url: "https://gemini.google.com/app/other" }
    : { ...ready, accountEmail: "other@example.com" };
  const harness = providerHarness([ready, changed]);
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "existing-1", conversationUrl: url });
  await expect(harness.provider.submitTurn(session, { prompt: "Follow-up" })).rejects.toMatchObject({ failure: { submissionState: "not_submitted" } });
  expect(harness.clicked).toEqual([]);
  expect(harness.typed).toEqual([]);
  expect(harness.pressed).toEqual([]);
  await harness.provider.closeSession(session);
});

test("persists an opaque Task URL first observed at completion and reopens it without an ID", async () => {
  const home = pageSnapshot({ mode: "task", conversationId: null, url: "https://gemini.google.com/task" });
  const url = "https://gemini.google.com/tasks/opaque-provider-route?source=task";
  const completed = pageSnapshot({ mode: "task", conversationId: null, url, users: ["question"],
    assistants: [{ text: "result", complete: true, failed: false, busy: false }] });
  const harness = providerHarness([home, home, { ...home, composerText: "question", composerFocused: true },
    { ...home, userMessages: ["question"] }, completed]);
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 1 });
  const turn = await harness.provider.submitTurn(session, { prompt: "question" });
  expect(harness.provider.getConversationUrl(session)).toBeUndefined();
  expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "completed", answer: "result" });
  expect(harness.provider.getConversationUrl(session)).toBe(url);
  expect(harness.provider.getConversationId(session)).toBeUndefined();
  await harness.provider.closeSession(session);
  const restarted = providerHarness([completed]);
  const reopened = await restarted.provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: url });
  expect(reopened.conversationUrl).toBe(url);
  expect(restarted.navigated).toEqual([url]);
  expect(restarted.pressed).toEqual([]);
  await restarted.provider.closeSession(reopened);
});

test("an unowned connector chip, with or without body text, blocks all input", async () => {
  for (const composerText of ["", "leftover"]) {
    const ready = pageSnapshot({ mode: "chat", conversationId: "existing-1", users: ["Previous question"], selectedConnectors: ["DevSpace"], composerText });
    const harness = providerHarness([ready, ready]);
    const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1, conversationId: "existing-1" });
    await expect(harness.provider.submitTurn(session, { prompt: "question" })).rejects.toBeInstanceOf(ExistingDraftError);
    expect(harness.provider.consumeExistingDraft()).toEqual(summarizeExistingDraft(composerText ? "@DevSpace leftover" : "@DevSpace"));
    expect(harness.typed).toEqual([]);
    expect(harness.pressed).toEqual([]);
    await harness.provider.closeSession(session);
  }
});

test("a loaded page whose composer shell is still initializing waits for the editable composer", async () => {
  const url = "https://gemini.google.com/task/hydrating";
  const hydrating = { ...pageSnapshot({ mode: "task", url }), composerCount: 0, composerEditable: false, composerHydrating: true };
  const harness = providerHarness([hydrating, hydrating, pageSnapshot({ mode: "task", url })]);
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: url, minimumHistory: emptyHistory });
  expect(harness.pressed).toEqual([]);
  await harness.provider.closeSession(session);
});

test("an unrecognized composerless page fails before a DOM mutation wait or input", async () => {
  const url = "https://gemini.google.com/task/missing";
  const harness = providerHarness([{ ...pageSnapshot({ mode: "task", url }), composerCount: 0, composerEditable: false }]);
  await expect(harness.provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: url }))
    .rejects.toMatchObject({ message: "Gemini page has no recognizable composer; cannot open conversation", failure: { submissionState: "not_submitted" } });
  expect(harness.pressed).toEqual([]);
  expect(harness.released).toEqual(["gemini-lease"]);
});

test("foreign or redirected opaque URLs are not treated as the saved conversation", async () => {
  const url = "https://gemini.google.com/tasks/known";
  const harness = providerHarness([pageSnapshot({ mode: "task", conversationId: null, url: "https://gemini.google.com/tasks/different" })]);
  await expect(harness.provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: "https://example.com/tasks/known" }))
    .rejects.toMatchObject({ failure: { submissionState: "not_submitted" } });
  expect(harness.navigated).toEqual([]);
  await expect(harness.provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: url }))
    .rejects.toThrow("different conversation URL");
  expect(harness.navigated).toEqual([url]);
  expect(harness.pressed).toEqual([]);
});

test("does not silently change the mode of an existing conversation", async () => {
  const harness = providerHarness([pageSnapshot({ mode: "chat", conversationId: "existing-chat" })]);
  await expect(harness.provider.openSession({
    mode: "task", profileSlot: 1, conversationId: "existing-chat",
  })).rejects.toThrow("mode does not match");
  expect(harness.clicked).toEqual([]);
  expect(harness.released).toEqual(["gemini-lease"]);
});

test("switches the page into Task mode before returning a ready session", async () => {
  const harness = providerHarness([
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "task" }),
  ], 2);
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 2 });
  expect(session.mode).toBe("task");
  expect(harness.clicked).toEqual([{ x: 20, y: 30 }]);
});

test("sends the exact prompt once and returns only a completed assistant response", async () => {
  const harness = providerHarness([
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat", composerText: "원문 질문\n둘째 줄", composerFocused: true }),
    pageSnapshot({ mode: "chat", users: ["원문 질문\n둘째 줄"] }),
    pageSnapshot({ mode: "chat", users: ["원문 질문\n둘째 줄"] }),
    pageSnapshot({
      mode: "chat",
      users: ["원문 질문\n둘째 줄"],
      assistants: [{ text: "답변 전문\n다음 줄", complete: true, failed: false, busy: false }],
    }),
  ]);
  const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1 });
  const turn = await harness.provider.submitTurn(session, { prompt: "원문 질문\n둘째 줄" });
  expect(turn).toMatchObject({ status: "running", prompt: "원문 질문\n둘째 줄" });
  expect(harness.typed).toEqual(["원문 질문\n둘째 줄"]);
  expect(harness.pressed).toEqual(["ENTER"]);
  expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "running" });
  expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({
    status: "completed",
    prompt: "원문 질문\n둘째 줄",
    answer: "답변 전문\n다음 줄",
  });
});

test("Gemini Chat stops the exact first turn on the landing route and observes answer growth", async () => {
  const initial = pageSnapshot({ mode: "chat", conversationId: null, url: "https://gemini.google.com/app" });
  const accepted = { ...initial, userMessages: ["Original"], generating: true, stopControlCount: 1, stopControlPoint: { x: 5, y: 10 } };
  const partial = { ...accepted, assistantMessages: [{ text: "Partial", complete: false, failed: false, busy: true }] };
  const stopped = { ...partial, generating: false, stopControlCount: 0 };
  const harness = providerHarness([initial, initial, { ...initial, composerText: "Original", composerFocused: true },
    accepted, accepted, partial, partial, partial, stopped]);
  const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1 });
  try {
    const turn = await harness.provider.submitTurn(session, { prompt: "Original" });
    expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ answerProgress: {} });
    expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ answerProgress: { lastGrowthAt: expect.any(String) } });
    expect(await harness.provider.cancelTurn(session, turn.id)).toBe(true);
    expect(harness.clicked).toEqual([{ x: 5, y: 10 }]);
    expect(harness.provider.getConversationId(session)).toBeUndefined();
  } finally { await harness.provider.closeSession(session); }
});

test.each(["accepted", "no-send", "external-input", "account", "settled-before-click", "unknown", "edited-draft", "account-after-input"] as const)(
  "Gemini Chat native steering preserves the original turn (%s)", async scenario => {
    const owner = { accountEmail: "owner@example.com" };
    const initial = { ...pageSnapshot({ mode: "chat", ...(scenario === "no-send"
      ? { conversationId: null, url: "https://gemini.google.com/app" } : {}) }), ...owner };
    const partial = { text: "Original partial", complete: false, failed: false, busy: true };
    const original = { ...initial, userMessages: ["Original"], assistantMessages: [partial], generating: true,
      stopControlCount: 1, nativeSendCount: 0 };
    const ready = { ...original, composerFocused: true };
    const typedStop = { ...ready, composerText: "Extra" };
    // Stop has been replaced by Send, but the original response is still busy.
    const typedSend = { ...typedStop, stopControlCount: 0, nativeSendCount: 1, nativeSendPoint: { x: 50, y: 60 } };
    const accepted = { ...original, userMessages: ["Original", "Extra"] };
    const final = { ...accepted, generating: false, assistantMessages: [
      { ...partial, text: "Original final", complete: true, busy: false },
      { ...partial, text: "Steered final", complete: true, busy: false },
    ] };
    const pre = scenario === "external-input" ? { ...original, userMessages: ["Original", "Other"] }
      : scenario === "account" ? { ...original, accountEmail: "other@example.com" } : original;
    const snapshots = [initial, initial, { ...initial, composerText: "Original", composerFocused: true }, original, pre];
    const originalFinal = { ...original, stopControlCount: 0, generating: false,
      assistantMessages: [{ ...partial, text: "Original final", complete: true, busy: false }] };
    const settled = { ...typedSend, generating: false, assistantMessages: originalFinal.assistantMessages };
    let tail = scenario === "settled-before-click" ? settled
      : scenario === "edited-draft" ? { ...typedStop, composerText: "Extra edited" }
      : scenario === "account-after-input" ? { ...typedStop, accountEmail: "other@example.com" } : typedStop;
    if (scenario !== "external-input" && scenario !== "account") {
      snapshots.push(ready);
      if (scenario === "accepted") {
        snapshots.push(typedStop, typedStop, typedStop, typedSend, typedSend);
        snapshots.push(accepted, { ...accepted, generating: false,
        assistantMessages: [{ ...partial, complete: true, busy: false }] }, final);
      } else if (scenario === "unknown") {
        snapshots.push(typedSend, typedSend, { ...accepted, pageError: "Provider observation lost" });
      } else if (scenario === "settled-before-click") {
        snapshots.push(typedSend, settled);
      } else {
        snapshots.push(typedStop);
      }
    }
    const harness = providerHarness(snapshots, 1, [], undefined, () => tail);
    let clears = 0;
    let waits = 0;
    harness.page.clearFocusedEditable = async () => {
      clears++;
      tail = { ...tail, composerText: "" };
    };
    harness.page.waitForDomMutation = async (revision, signal) => {
      waits++;
      if (scenario === "no-send") {
        // The real shared UI deadline must expire with Stop still visible.
        await new Promise<void>((_, reject) => {
          signal!.throwIfAborted();
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        });
      }
      return revision + 1;
    };
    const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1 });
    try {
      const turn = await harness.provider.submitTurn(session, { prompt: "Original" });
      const result = await harness.provider.steerTurn(session, turn.id, "Extra", "operation");
      expect(result.status).toBe(scenario === "accepted" ? "accepted" : scenario === "unknown" ? "unknown" : "not_submitted");
      expect(harness.pressed).toEqual(["ENTER"]);
      expect(harness.clicked).toEqual(scenario === "accepted" || scenario === "unknown" ? [{ x: 50, y: 60 }] : []);
      expect(harness.typed).toEqual(scenario === "external-input" || scenario === "account" ? ["Original"] : ["Original", "Extra"]);
      expect(clears).toBe(scenario === "no-send" || scenario === "settled-before-click" ? 1 : 0);
      if (scenario === "no-send") {
        expect(result.error).toContain("native Send did not become");
        expect(waits).toBeGreaterThan(0);
        expect(tail.composerText).toBe("");
        expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "running" });
        tail = originalFinal;
        expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "completed", answer: "Original final" });
      }
      if (scenario === "edited-draft") expect(tail.composerText).toBe("Extra edited");
      if (scenario === "accepted" || scenario === "unknown") {
        expect((await harness.provider.steerTurn(session, turn.id, "Extra", "operation")).status).toBe(result.status);
        expect(harness.typed).toEqual(["Original", "Extra"]);
        expect(harness.clicked).toHaveLength(1);
      }
      if (scenario === "accepted") {
        expect(waits).toBeGreaterThan(0);
        expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "running", prompt: "Original" });
        expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "completed", prompt: "Original", answer: "Steered final" });
      }
    } finally { await harness.provider.closeSession(session); }
  }, 12_000);

test("Gemini session, prompt, Send and acceptance diagnostics contain only structural evidence", async () => {
  const prompt = "SENSITIVE_FIXTURE_PROMPT_123";
  const url = "https://gemini.google.com/app/SENSITIVE_FIXTURE_ROUTE";
  const ready = pageSnapshot({ mode: "chat", conversationId: "SENSITIVE_FIXTURE_ROUTE", url });
  const harness = providerHarness([
    ready, ready,
    pageSnapshot({ ...ready, composerText: prompt, composerFocused: true }),
    pageSnapshot({ ...ready, users: [prompt] }),
  ]);
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
  try {
    const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1 });
    await harness.provider.submitTurn(session, { prompt });
    await harness.provider.closeSession(session);
  } finally { stop?.(); }
  const stages = events.map(row => row.stage);
  for (const stage of ["web_session_open_started", "web_navigation_started", "web_composer_ready",
    "web_turn_preparation_observed", "web_prompt_insert_observed", "web_send_activation_dispatched",
    "web_acceptance_verified", "web_turn_submitted"]) expect(stages).toContain(stage);
  for (const row of events) expect(structuralDiagnosticEvent(row)).toEqual(row);
  const serialized = JSON.stringify(events);
  expect(serialized).not.toContain(prompt);
  expect(serialized).not.toContain("SENSITIVE_FIXTURE_ROUTE");
  expect(serialized).not.toContain("https://");
});

test("does not submit when composer readback differs from the original prompt", async () => {
  const harness = providerHarness([
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat", composerText: "rewritten prompt", composerFocused: true }),
  ]);
  const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1 });
  await expect(harness.provider.submitTurn(session, { prompt: "original prompt" }))
    .rejects.toThrow("exact prompt text");
  expect(harness.pressed).toEqual([]);
});

test("keeps observing the same conversation after the page DOM is replaced", async () => {
  const harness = providerHarness([
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat", composerText: "question", composerFocused: true }),
    pageSnapshot({ mode: "chat", users: ["question"] }),
    pageSnapshot({ mode: "chat", users: ["question"], assistants: [] }),
    pageSnapshot({
      mode: "chat",
      users: ["question"],
      assistants: [{ text: "answer after rerender", complete: true, failed: false, busy: false }],
    }),
  ]);
  const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1 });
  const turn = await harness.provider.submitTurn(session, { prompt: "question" });
  expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "running" });
  expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({
    status: "completed",
    answer: "answer after rerender",
  });
});

test("maps an observed zero-percent quota failure after acceptance as submitted", async () => {
  const harness = providerHarness([
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat", composerText: "question", composerFocused: true }),
    pageSnapshot({ mode: "chat", users: ["question"] }),
    pageSnapshot({ mode: "chat", users: ["question"], assistants: [
      { text: "Usage limit reached: 0% remaining", complete: true, failed: true, busy: false },
    ] }),
  ]);
  const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1 });
  const turn = await harness.provider.submitTurn(session, { prompt: "question" });
  expect(turn.submissionState).toBe("submitted");
  expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "failed", code: "quota_exhausted",
    quotaExhausted: true, remainingPercent: 0, submissionState: "submitted" });
  expect(harness.pressed).toEqual(["ENTER"]);
});

test("maps a confirmed pre-submit quota error without treating the prompt as sent", async () => {
  const harness = providerHarness([
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat", pageError: "Usage limit reached: 0% remaining" }),
  ]);
  const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1 });
  await expect(harness.provider.submitTurn(session, { prompt: "not sent" })).rejects.toMatchObject({
    failure: { code: "quota_exhausted", quotaExhausted: true, remainingPercent: 0, submissionState: "not_submitted" },
  });
  expect(harness.pressed).toEqual([]);
});

test("reports a Gemini tool approval card as a waiting-approval turn", async () => {
  const approvalCard = {
    fingerprintSeed: "approval",
    deny: { count: 1, point: { x: 10, y: 20 } },
    allow: { count: 1, point: { x: 30, y: 40 } },
    allowOnce: { count: 1, point: { x: 50, y: 60 } },
    allowConversation: { count: 1, point: { x: 70, y: 80 } },
    alwaysAllowCount: 0,
    unknownCount: 0,
  };
  const harness = providerHarness([
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat" }),
    pageSnapshot({ mode: "chat", composerText: "question", composerFocused: true }),
    pageSnapshot({ mode: "chat", users: ["question"] }),
    pageSnapshot({ mode: "chat", users: ["question"] }),
  ], 1, [{ cards: [approvalCard], activityFingerprint: "before", generating: false, answerLength: 0 }]);
  const session = await harness.provider.openSession({ mode: "chat", profileSlot: 1 });
  const turn = await harness.provider.submitTurn(session, { prompt: "question" });
  expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "waiting_approval" });
});

test.each(["off", "always"] as const)("Task approval policy %s never reports the card body as a final answer", async policy => {
  const card = { fingerprintSeed: "unique-tool-request", connectorName: "Tela Remote", toolName: "read_file",
    deny: { count: 1 }, allow: { count: 0 },
    allowOnce: { count: 1, point: { x: 50, y: 60 } },
    allowConversation: { count: 0 }, alwaysAllowCount: 1,
    alwaysAllow: { count: 1, point: { x: 90, y: 100 } }, unknownCount: 0 };
  const waiting = pageSnapshot({ mode: "task", users: ["question"], assistants: [
    { text: "Allow this tool?", complete: true, failed: false, busy: false },
  ] });
  const final = pageSnapshot({ mode: "task", users: ["question"], assistants: [
    { text: "Actual task result", complete: true, failed: false, busy: false },
  ] });
  const pending = { cards: [card], activityFingerprint: "approval", generating: false, answerLength: 16 };
  const absent = { cards: [], activityFingerprint: "after", generating: false, answerLength: 16 };
  const harness = providerHarness([
    pageSnapshot({ mode: "task" }), pageSnapshot({ mode: "task" }),
    pageSnapshot({ mode: "task", composerText: "question", composerFocused: true }),
    pageSnapshot({ mode: "task", users: ["question"] }),
    waiting, waiting, ...(policy === "always" ? [waiting, waiting] : []), waiting, final,
  ], 1, policy === "always" ? [pending, pending, pending, pending, pending, absent, absent] : [pending, pending, absent, absent], policy);
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 1 });
  const turn = await harness.provider.submitTurn(session, { prompt: "question" });
  const first = await harness.provider.observeTurn(session, turn.id);
  if (policy === "off") {
    expect(first).toMatchObject({ status: "waiting_approval", pendingApproval: { cardCount: 1,
      connectorName: "Tela Remote", toolName: "read_file", reason: "disabled" } });
    expect(harness.clicked).toEqual([]);
  } else {
    expect(first?.status).toBe("running");
    expect(harness.clicked).toEqual([{ x: 90, y: 100 }]);
  }
  expect(first?.answer).toBeUndefined();
  if (policy === "always") {
    expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "running" });
  }
  const deadline = Date.now() + APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS;
  const clock = spyOn(Date, "now").mockImplementation(() => deadline);
  try {
    expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "waiting_approval", pendingApproval: {
      reason: policy === "off" ? "disabled" : "dispatch_unconfirmed",
    } });
  } finally { clock.mockRestore(); }
  expect(harness.clicked).toHaveLength(policy === "off" ? 0 : 1);
  expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "running" });
  expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "completed", answer: "Actual task result" });
  expect(harness.pressed).toEqual(["ENTER"]);
});

test("an unreachable Task approval is left to the owner without another click attempt", async () => {
  const card = { fingerprintSeed: "covered", toolName: "exec command", deny: { count: 1 }, allow: { count: 0 }, allowOnce: { count: 0 },
    allowConversation: { count: 0 }, alwaysAllowCount: 1, alwaysAllow: { count: 1 }, unknownCount: 0 };
  const pending = { cards: [card], activityFingerprint: "approval", generating: false, answerLength: 0 };
  const waiting = pageSnapshot({ mode: "task", users: ["question"] });
  const harness = providerHarness([
    pageSnapshot({ mode: "task" }), pageSnapshot({ mode: "task" }),
    pageSnapshot({ mode: "task", composerText: "question", composerFocused: true }),
    waiting, waiting, waiting, waiting,
  ], 1, [pending, pending, pending, pending], "always");
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.stage === "web_approval_pending") events.push(row); });
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 1 });
  const turn = await harness.provider.submitTurn(session, { prompt: "question" });
  try {
    expect(await harness.provider.observeTurn(session, turn.id))
      .toMatchObject({ status: "waiting_approval", pendingApproval: { reason: "ambiguous" } });
    expect(events).toHaveLength(1);
    expect(harness.clicked).toEqual([]);
    expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "waiting_approval" });
    expect(harness.clicked).toEqual([]);
  } finally { stop?.(); }
});

test("a Task approval that becomes reachable later is not automatically retried", async () => {
  const card = (reachable: boolean) => ({ fingerprintSeed: "below-the-fold", toolName: "exec command",
    deny: { count: 1 }, allow: { count: 0 }, allowOnce: { count: 1 }, allowConversation: { count: 0 },
    alwaysAllowCount: 1, alwaysAllow: { count: 1, ...(reachable ? { point: { x: 90, y: 100 } } : {}) }, unknownCount: 0 });
  const pending = (reachable: boolean) => ({ cards: [card(reachable)], activityFingerprint: "approval", generating: false, answerLength: 0 });
  const waiting = pageSnapshot({ mode: "task", users: ["question"] });
  const harness = providerHarness([
    pageSnapshot({ mode: "task" }), pageSnapshot({ mode: "task" }),
    pageSnapshot({ mode: "task", composerText: "question", composerFocused: true }),
    waiting, waiting, waiting, waiting, waiting, waiting,
  ], 1, [pending(false), pending(false), pending(true), pending(true), pending(true)], "always");
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.stage === "web_approval_pending") events.push(row); });
  try {
    const session = await harness.provider.openSession({ mode: "task", profileSlot: 1 });
    const turn = await harness.provider.submitTurn(session, { prompt: "question" });
    expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "waiting_approval" });
    expect(harness.clicked).toEqual([]);
    expect(events).toHaveLength(1);
    expect(await harness.provider.observeTurn(session, turn.id)).toMatchObject({ status: "waiting_approval" });
    expect(harness.clicked).toEqual([]);
  } finally { stop?.(); }
});

test("rejects a session request for a different profile than the bound browser host", async () => {
  const harness = providerHarness([pageSnapshot({ mode: "chat" })], 1);
  await expect(harness.provider.openSession({ mode: "chat", profileSlot: 2 }))
    .rejects.toThrow("bound to a different profile slot");
});

function realDomProvider(page: BrowserPageAutomation, model?: string, effort?: string,
  draftOptions?: Pick<GeminiWebChatProviderOptions, "profileUserDataDir" | "connectorName" | "approvalPolicy" | "listTranscripts">) {
  const navigated: string[] = [];
  const surface = {
    leaseId: "gemini-dom-fixture",
    async navigate(url: string) { navigated.push(url); },
    capability(key: unknown) { return key === BROWSER_PAGE_AUTOMATION ? page : undefined; },
  } as unknown as BrowserSurfaceLease;
  const host = {
    async acquire() { return surface; },
    async release() {},
  } as unknown as BrowserHost;
  return {
    provider: new GeminiWebChatProvider({ browserHost: host, profileSlot: 1, ...draftOptions,
      ...(model ? { model } : {}), ...(effort ? { effort } : {}) }),
    navigated,
  };
}

const quillFixture = `
<style>
  rich-textarea, model-response, message-content, user-query { display: block; }
  .ql-clipboard { position: absolute; width: 0; height: 20px; overflow: hidden; }
  .ql-editor { min-height: 30px; width: 400px; border: 1px solid; white-space: pre-wrap; }
  .cdk-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
<rich-textarea>
  <div class="ql-clipboard" contenteditable="true"></div>
  <div class="ql-editor" contenteditable="true"><p><br></p></div>
</rich-textarea>`;

test.each(["submitted", "unconfirmed", "edited"] as const)("a %s prompt restored on Gemini's landing page", async scenario => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-restored-prompt-"));
  try {
    const archive = new FileTranscriptArchive({ directory });
    const now = new Date().toISOString();
    archive.save({
      session: { id: "sent", providerId: "gemini", mode: "chat", profileSlot: 1, status: "ready", createdAt: now, updatedAt: now },
      turns: [{ id: "turn", sessionId: "sent", prompt: "Archived prompt", status: "running",
        submissionState: scenario === "unconfirmed" ? "unconfirmed" : "submitted", createdAt: now, updatedAt: now }],
    });
    await withGeminiDom(quillFixture + '<button aria-pressed="true">Chat</button>', async page => {
      const text = scenario === "edited" ? "Archived prompt!" : "Archived prompt";
      await page.evaluate(`text => { document.querySelector(".ql-editor").textContent = text; }`, text);
      const { provider } = realDomProvider(page, undefined, undefined, { listTranscripts: () => archive.list({ readOnly: true }) });
      const opened = provider.openSession({ mode: "chat", profileSlot: 1 });
      if (scenario === "submitted") {
        const session = await opened;
        await provider.closeSession(session);
      } else await expect(opened).rejects.toBeInstanceOf(ExistingDraftError);
      expect(await page.evaluate<undefined, string>('() => document.querySelector(".ql-editor").textContent', undefined))
        .toBe(scenario === "submitted" ? "" : text);
    }, GEMINI_WEB_ENTRYPOINT);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

test("waits for both the Task mode and a recreated composer after transient removal", async () => {
  await withGeminiDom(quillFixture + `
    <button id="chat" aria-pressed="true">Chat</button>
    <button id="task" aria-pressed="false" onclick="this.dataset.clicked = 'true'">Task</button>
  `, async page => {
    let revisions = 0;
    let waits = 0;
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
    const transitionPage: BrowserPageAutomation = {
      ...page,
      async mutationRevision(signal) {
        const revision = await page.mutationRevision(signal);
        if (await page.evaluate("() => document.getElementById('task')?.dataset.clicked === 'true'", undefined, signal) && ++revisions === 1) {
          // Remove the composer between the post-click inspection and recheck.
          await page.evaluate(function () {
            if (document.getElementById("task")?.dataset.clicked !== "true") throw new Error("Task was not clicked");
            document.querySelector("rich-textarea")!.remove();
            document.getElementById("chat")!.setAttribute("aria-pressed", "false");
          }.toString(), undefined, signal);
        }
        return revision;
      },
      async waitForDomMutation(revision, signal) {
        // The first wait sees the removal; the next inspection and recheck
        // still have no composer. Then restore the composer before Task settles.
        if (++waits === 2) {
          await page.evaluate(function () {
            const editor = document.createElement("div");
            editor.setAttribute("role", "textbox");
            editor.setAttribute("contenteditable", "true");
            editor.style.minHeight = "30px";
            document.body.append(editor);
          }.toString(), undefined, signal);
        } else if (waits === 3) {
          await page.evaluate(function () {
            document.getElementById("task")!.setAttribute("aria-pressed", "true");
          }.toString(), undefined, signal);
        }
        return page.waitForDomMutation(revision, signal);
      },
    };
    const { provider } = realDomProvider(transitionPage);
    try {
      const session = await provider.openSession({ mode: "task", profileSlot: 1 });
      expect(session).toMatchObject({ mode: "task", status: "ready" });
      expect(waits).toBe(3);
      const waiting = events.filter(row => row.stage === "web_composer_waiting");
      expect(waiting.map(row => [row.composer_count, row.mode_matches])).toEqual([[1, false], [0, false], [1, false]]);
      expect(events.find(row => row.stage === "web_composer_ready" && row.mode === "task"))
        .toMatchObject({ composer_count: 1, wait_count: 3 });
      await provider.closeSession(session);
    } finally { stop?.(); }
  }, "https://gemini.google.com/");
}, 10_000);

test("an unrecognized Task mode transition times out with payload-free candidate evidence", async () => {
  await withGeminiDom(quillFixture + `
    <button id="chat" aria-pressed="true">Chat</button>
    <button id="task" aria-pressed="false">Task</button>
    <script>
      document.getElementById("task").addEventListener("click", () => {
        document.querySelector("rich-textarea").remove();
        document.getElementById("chat").setAttribute("aria-pressed", "false");
        document.getElementById("task").remove();
        document.body.insertAdjacentHTML("beforeend", '<div role="tab" aria-selected="true" aria-label="SENSITIVE_MODE_LABEL">Task</div>' +
          '<div role="textbox" contenteditable="plaintext-only" aria-label="SENSITIVE_EDITOR_LABEL">SENSITIVE_DRAFT</div>');
      });
    </script>
  `, async page => {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
    try {
      const { provider } = realDomProvider(page);
      await expect(provider.openSession({ mode: "task", profileSlot: 1 }))
        .rejects.toMatchObject({ message: "Gemini page has no recognizable composer; cannot open conversation", failure: { submissionState: "not_submitted" } });
      expect(events.find(row => row.stage === "web_composer_transition_timeout")).toMatchObject({
        mode: "task", composer_count: 0, composer_editable: false, mode_matches: false, route_segment_class: 1,
        composer_candidate_count: 1, composer_candidate_textbox_count: 1, composer_candidate_editable_count: 1,
        composer_candidate_plaintext_count: 1, mode_button_recognized_count: 0,
        mode_tab_selected_count: 1, mode_tab_selected_label_max_chars: "SENSITIVE_MODE_LABEL".length,
      });
      expect(JSON.stringify(events)).not.toContain("SENSITIVE_");
    } finally { stop?.(); }
  }, "https://gemini.google.com/");
}, 10_000);

test("Gemini Task observes once while unrelated DOM animations churn, then immediately observes completion", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-idle-observation-"));
  try {
    await withGeminiDom(quillFixture + `
      <main></main><div id="decorative-spinner"></div>
      <script>
        const editor = document.querySelector('.ql-editor');
        editor.addEventListener('keydown', event => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          const user = document.createElement('user-query');
          user.textContent = editor.textContent;
          document.querySelector('main').append(user);
          editor.innerHTML = '<p><br></p>';
          const response = document.createElement('model-response');
          response.setAttribute('aria-busy', 'true');
          response.innerHTML = '<message-content><p>Working</p></message-content>';
          document.querySelector('main').append(response);
          let frame = 0;
          const interval = setInterval(() => {
            document.querySelector('#decorative-spinner').setAttribute('data-frame', String(++frame));
            // Streaming/progress DOM is busy-state noise, not a Task transition.
            response.querySelector('message-content p').textContent = 'Working ' + frame;
            response.querySelector('message-content p').className = 'frame-' + frame;
          }, 2);
          setTimeout(() => {
            clearInterval(interval);
            response.setAttribute('aria-busy', 'false');
            response.innerHTML = '<message-content><p>Task answer</p></message-content><button aria-label="Copy">Copy</button>';
          }, 160);
        });
      </script>`, async page => {
      const { provider } = realDomProvider(page);
      const tasks = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
      try {
        const created = await tasks.createTask({ prompt: "Question" });
        expect(created.status).toBe("running");
        let observations = 0;
        let observed = created;
        const started = Date.now();
        do {
          const revision = await tasks.taskRevision(created.taskId);
          observed = (await tasks.getTask(created.taskId))!;
          observations++;
          if (observed.status === "running") await tasks.waitForTaskChange(created.taskId, revision!);
        } while (observed.status === "running" && observations < 40);
        expect(observed).toMatchObject({ status: "completed", answer: "Task answer" });
        expect(Date.now() - started).toBeGreaterThanOrEqual(100);
        expect(observations).toBe(2);
      } finally { await tasks.close(); }
    }, "https://gemini.google.com/task/fixture");
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

test("Gemini Task wakes on a newly visible approval card without waiting for response completion", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-approval-wakeup-"));
  try {
    await withGeminiDom(quillFixture + `
      <main></main><div id="decorative-spinner"></div>
      <script>
        const editor = document.querySelector('.ql-editor');
        editor.addEventListener('keydown', event => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          const user = document.createElement('user-query');
          user.textContent = editor.textContent;
          document.querySelector('main').append(user);
          editor.innerHTML = '<p><br></p>';
          const response = document.createElement('model-response');
          response.setAttribute('aria-busy', 'true');
          response.innerHTML = '<message-content><p>Working</p></message-content>';
          document.querySelector('main').append(response);
          let frame = 0;
          const interval = setInterval(() => {
            document.querySelector('#decorative-spinner').setAttribute('data-frame', String(++frame));
            response.querySelector('message-content p').textContent = 'Working ' + frame;
          }, 2);
          setTimeout(() => {
            clearInterval(interval);
            response.insertAdjacentHTML('beforeend',
              '<section data-approval-card data-connector-name="Example Connector" data-tool-name="read_file">'
              + '<div role="group">Allow this tool?</div>'
              + '<div role="group"><button>Deny</button><button>Allow once</button></div></section>');
          }, 160);
        });
      </script>`, async page => {
      const { provider } = realDomProvider(page);
      const tasks = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
      try {
        const created = await tasks.createTask({ prompt: "Question" });
        expect(created.status).toBe("running");
        const revision = await tasks.taskRevision(created.taskId);
        const running = await tasks.getTask(created.taskId);
        expect(running?.status).toBe("running");
        const started = Date.now();
        await tasks.waitForTaskChange(created.taskId, revision!);
        const pending = await tasks.getTask(created.taskId);
        expect(pending).toMatchObject({ status: "waiting_approval", pendingApproval: {
          cardCount: 1, reason: "disabled", connectorName: "Example Connector", toolName: "read_file",
        } });
        expect(Date.now() - started).toBeLessThan(1500);
        expect(await page.evaluate<undefined, string>(function () {
          return document.querySelector('model-response')?.getAttribute('aria-busy') || '';
        }.toString(), undefined)).toBe("true");
      } finally { await tasks.close(); }
    }, "https://gemini.google.com/task/fixture");
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

test.each(["off", "always", "once-fallback"] as const)("Task approval in a generic wrapper never becomes a completed answer (%s)", async policy => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-consent-"));
  try {
    await withGeminiDom(quillFixture + `
      <main></main>
      <script>
        const editor = document.querySelector('.ql-editor');
        const main = document.querySelector('main');
        editor.addEventListener('keydown', event => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          const user = document.createElement('user-query');
          user.textContent = editor.textContent;
          main.append(user);
          editor.innerHTML = '<p><br></p>';
          main.insertAdjacentHTML('beforeend',
            '<div id="request" data-connector-name="DevSpace">'
            + '<model-response data-state="completed"><message-content>'
            + '<p>Gemini가 exec command을(를) 사용하도록 허용하시겠습니까?</p>'
            + '</message-content></model-response>'
            + '<div id="choices"><button>허용 안 함</button><button id="once">한 번 허용</button>'
            + (${JSON.stringify(policy)} === 'once-fallback' ? '' : '<button id="always">항상 허용</button>')
            + '</div></div>');
          for (const button of document.querySelectorAll('#choices button')) {
            button.addEventListener('click', () => {
              document.body.dataset.approved = button.id;
              document.querySelector('#choices').remove();
            });
          }
        });
      </script>`, async page => {
      const { provider } = realDomProvider(page, undefined, undefined, { approvalPolicy: policy === "off" ? "off" : "always" });
      const tasks = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
      try {
        const created = await tasks.createTask({ prompt: "Question" });
        expect(created.status).toBe("running");
        const pending = await tasks.getTask(created.taskId);
        expect(pending?.answer).toBeUndefined();
        if (policy === "off") {
          expect(pending).toMatchObject({ status: "waiting_approval", pendingApproval: {
            cardCount: 1, reason: "disabled", connectorName: "DevSpace", toolName: "exec command",
          } });
          expect(tasks.listTasks()[0]?.status).toBe("waiting_approval");
          await page.evaluate('() => document.querySelector("#once").click()', undefined);
        } else {
          expect(pending?.status).toBe("running");
          expect(await page.evaluate<undefined, string>('() => document.body.dataset.approved', undefined))
            .toBe(policy === "always" ? "always" : "once");
        }
        const cleared = await tasks.getTask(created.taskId);
        expect(cleared?.status).toBe("running");
        expect(cleared?.answer).toBeUndefined();
        await page.evaluate(function () {
          document.querySelector("main")!.insertAdjacentHTML("beforeend",
            '<model-response data-state="completed"><message-content>Actual result</message-content></model-response>');
        }.toString(), undefined);
        expect(await tasks.getTask(created.taskId)).toMatchObject({ status: "completed", answer: "Actual result" });
        expect(tasks.listTasks()[0]?.status).toBe("completed");
      } finally { await tasks.close(); }
    }, "https://gemini.google.com/task/fixture");
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

// Live Gemini Task DOM, 2026-12-12: each pressed choice is posted as a user message
// (screen-reader heading, usually with a clipped copy, then the body) and the next response follows it.
// The answered card stays in its own response with disabled choices.
test.each([["항상 허용", true], ["항상 허용", false], ["다른 질문", true], ["항상 허용 말고 중단해줘", true]] as const)(
  "a Task keeps its turn only across recorded approval choices (%s, heading repeats body: %s)", async (added, repeats) => {
  await withGeminiDom(quillFixture + `
    <main></main>
    <script>
      const editor = document.querySelector('.ql-editor');
      const main = document.querySelector('main');
      const say = text => main.insertAdjacentHTML('beforeend', '<user-query><span class="cdk-visually-hidden">말씀하신 내용' + (${repeats} ? ' ' + text.slice(0, 50) : '') + '</span>'
        + '<div>' + text + '</div><button>복사</button></user-query>');
      const ask = () => {
        main.insertAdjacentHTML('beforeend', '<model-response data-state="completed"><message-content>'
          + '<div class="card"><p>Gemini가 exec command을(를) 사용하도록 허용하시겠습니까?</p>'
          + '<button>허용 안 함</button><button>한 번 허용</button><button class="always">항상 허용</button></div>'
          + '</message-content></model-response>');
        [...document.querySelectorAll('.always')].at(-1).addEventListener('click', event => {
          const clicks = Number(document.body.dataset.clicks || 0) + 1;
          document.body.dataset.clicks = clicks;
          for (const button of event.target.closest('.card').querySelectorAll('button')) button.disabled = true;
          say(clicks === 1 ? ${JSON.stringify(added)} : '항상 허용');
          if (clicks === 1) ask();
        });
      };
      editor.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        say(editor.textContent);
        editor.innerHTML = '<p><br></p>';
        ask();
      });
    </script>`, async page => {
    const { provider } = realDomProvider(page, undefined, undefined, { approvalPolicy: "always" });
    const session = await provider.openSession({ mode: "task", profileSlot: 1 });
    const turn = await provider.submitTurn(session, { prompt: "Question" });
    const clicks = () => page.evaluate<undefined, string>('() => document.body.dataset.clicks', undefined);
    await provider.observeTurn(session, turn.id);
    expect(await clicks()).toBe("1");
    const second = await provider.observeTurn(session, turn.id);
    if (added !== "항상 허용") {
      expect(second?.status).not.toBe("completed");
      expect(await clicks()).toBe("1");
      return;
    }
    expect(await clicks()).toBe("2");
    // The earlier segment is finished text, but the answer has not started yet.
    expect((await provider.observeTurn(session, turn.id))?.status).toBe("running");
    expect((await provider.observeTurn(session, turn.id))?.status).toBe("running");
    await page.evaluate(function () {
      document.querySelector("main")!.insertAdjacentHTML("beforeend",
        '<model-response data-state="completed"><message-content>Actual result</message-content></model-response>');
    }.toString(), undefined);
    expect(await provider.observeTurn(session, turn.id)).toMatchObject({ status: "completed", answer: "Actual result" });
  }, "https://gemini.google.com/task/fixture");
}, 20_000);

test.each(["move", "remount", "foreign", "account", "card", "choice", "unknown", "unknown-restart", "legacy", "manual"] as const)(
  "Task approval rechecks an exactly accepted live author during viewport movement (%s)", async scenario => {
  await withGeminiDom(quillFixture + `
    <button aria-label="Google Account: owner@example.test" id="account">Account</button>
    <main><user-query id="old">Earlier question</user-query>
      <model-response id="old-response" data-state="completed">Earlier answer</model-response></main>
    <script>
      const editor = document.querySelector('.ql-editor');
      editor.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        document.querySelector('main').insertAdjacentHTML('beforeend',
          '<user-query id="accepted"><div>' + editor.textContent + '</div></user-query>'
          + '<model-response data-state="completed"><section data-approval-card id="card">'
          + '<p>Allow Gemini to use exec command?</p><button>Deny</button><button>Allow once</button>'
          + '<button id="allow">Always allow</button></section></model-response>');
        editor.innerHTML = '<p><br></p>';
        document.querySelector('#allow').addEventListener('click', () => {
          document.body.dataset.clicks = String(Number(document.body.dataset.clicks || 0) + 1);
        });
      });
    </script>`, async page => {
    const move = () => page.evaluate(function (variant: string) {
      document.querySelector('#old')?.remove();
      document.querySelector('#old-response')?.remove();
      const card = document.querySelector<HTMLElement>('#card')!;
      card.style.marginTop = '110px';
      const author = document.querySelector('#accepted')!;
      if (variant === 'remount') author.replaceWith(author.cloneNode(true));
      if (variant === 'foreign') author.insertAdjacentHTML('afterend', '<user-query>Unrelated question</user-query>');
      if (variant === 'account') document.querySelector('#account')?.remove();
      if (variant === 'card') card.replaceWith(card.cloneNode(true));
      if (variant === 'choice') card.insertAdjacentHTML('beforeend', '<button>Always allow</button>');
      if (variant === 'manual') {
        const next = card.closest('model-response')!.cloneNode(true) as Element;
        card.id = 'prior-card';
        document.querySelector('main')!.insertAdjacentHTML('beforeend', '<user-query>Always allow</user-query>');
        document.querySelector('main')!.append(next);
        next.querySelector('#allow')!.addEventListener('click', () => {
          document.body.dataset.clicks = String(Number(document.body.dataset.clicks || 0) + 1);
        });
      }
    }.toString(), scenario);
    let pointerCalls = 0;
    const paced: BrowserPageAutomation = {
      ...page,
      async pointerClick(point, signal, revalidate) {
        if (++pointerCalls === 1 && scenario !== "unknown" && scenario !== "unknown-restart"
          && scenario !== "manual" && scenario !== "legacy") await move();
        await page.pointerClick(point, signal, revalidate);
        if (scenario === "unknown" || scenario === "unknown-restart") throw new Error("Fixture lost the click receipt");
      },
    };
    const { provider } = realDomProvider(paced, undefined, undefined, { approvalPolicy: "always" });
    const url = "https://gemini.google.com/task/fixture";
    const target = { mode: "task" as const, profileSlot: 1, conversationId: "fixture", conversationUrl: url };
    let session = await provider.openSession(target);
    try {
      const turn = await provider.submitTurn(session, { prompt: "Question" });
      const restore = async () => {
        const checkpoint = provider.getTurnCheckpoint(session, turn.id)!;
        await provider.closeSession(session);
        session = await provider.openSession(target);
        provider.restoreTurn(session, checkpoint);
      };
      if (scenario === "manual" || scenario === "legacy") await move();
      if (scenario === "legacy") await restore();
      const first = await provider.observeTurn(session, turn.id);
      const clicks = () => page.evaluate<undefined, number>('() => Number(document.body.dataset.clicks || 0)', undefined);
      if (scenario === "move") {
        expect(first?.status).toBe("running");
        expect(pointerCalls).toBe(2); // first cancelled before input, second remeasured
        expect(await clicks()).toBe(1);
      } else if (scenario === "manual") {
        expect(first?.status).toBe("running");
        expect(pointerCalls).toBe(1);
        expect(await clicks()).toBe(1);
      } else if (scenario === "legacy") {
        expect(first).toMatchObject({ status: "waiting_approval", pendingApproval: { reason: "ambiguous" } });
        expect(pointerCalls).toBe(0);
      } else if (scenario === "unknown" || scenario === "unknown-restart") {
        expect(first).toMatchObject({ status: "waiting_approval", pendingApproval: { reason: "dispatch_unconfirmed" } });
        expect(await clicks()).toBe(1);
        if (scenario === "unknown") await move();
        // Even a replacement card with a different DOM ID/body in the same
        // author segment cannot prove a new request after uncertain input.
        await page.evaluate(function () {
          const card = document.querySelector('#card')!;
          const replacement = card.cloneNode(true) as Element;
          replacement.id = 'replacement';
          replacement.querySelector('p')!.textContent = 'Allow Gemini to use another tool?';
          card.replaceWith(replacement);
        }.toString(), undefined);
        if (scenario === "unknown-restart") await restore();
        expect(await provider.observeTurn(session, turn.id)).toMatchObject({ status: "waiting_approval" });
        expect(await clicks()).toBe(1);
        expect(pointerCalls).toBe(1);
      } else {
        expect(first?.status).toBe("waiting_approval");
        expect(pointerCalls).toBe(1);
        expect(await clicks()).toBe(0);
      }
      expect(provider.getTurnCheckpoint(session, turn.id)?.baselineUserCount).toBe(1);
    } finally { await provider.closeSession(session); }
  }, "https://gemini.google.com/task/fixture");
}, 20_000);

test("Task final structured answer excludes a retained approval card in the same response", async () => {
  await withGeminiDom(quillFixture + `
    <main></main>
    <script>
      const editor = document.querySelector('.ql-editor');
      editor.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        const user = document.createElement('user-query');
        user.textContent = editor.textContent;
        document.querySelector('main').append(user);
        editor.innerHTML = '<p><br></p>';
        document.querySelector('main').insertAdjacentHTML('beforeend',
          '<model-response data-state="completed"><structured-content-container class="model-response-text" style="display:block">'
          + '<section data-approval-card><p>Allow this tool?</p><button>Deny</button><button>Allow once</button></section>'
          + '</structured-content-container></model-response>');
      });
    </script>`, async page => {
    const { provider } = realDomProvider(page);
    const session = await provider.openSession({ mode: "task", profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
    try {
      const turn = await provider.submitTurn(session, { prompt: "Question" });
      expect(await provider.observeTurn(session, turn.id)).toMatchObject({ status: "waiting_approval" });
      await page.evaluate(function () {
        document.querySelectorAll("[data-approval-card] button").forEach(button => button.remove());
        document.querySelector("structured-content-container")!.insertAdjacentHTML("beforeend", "<p>Actual result</p>");
      }.toString(), undefined);
      expect(await provider.observeTurn(session, turn.id)).toMatchObject({ status: "completed", answer: "Actual result" });
    } finally { await provider.closeSession(session); }
  }, "https://gemini.google.com/task/fixture");
}, 20_000);

test("Google 404 without an alert or composer fails reopening immediately", async () => {
  const url = "https://gemini.google.com/task/missing";
  await withGeminiDom("<title>Error 404</title><h1>404. That's an error.</h1><p>The requested URL was not found on this server.</p>", async page => {
    const { provider, navigated } = realDomProvider(page);
    await expect(provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: url }))
      .rejects.toMatchObject({ message: "Gemini page not found (404)", failure: { submissionState: "not_submitted" } });
    expect(navigated).toEqual([url]);
  }, url);
}, 10_000);

test("a working conversation whose title mentions 404 opens normally", async () => {
  const url = "https://gemini.google.com/app/fixture";
  await withGeminiDom("<title>404 오류 디버깅 - Gemini</title>" + quillFixture + "<main><user-query>HTTP 404 page not found 원인 정리</user-query></main>", async page => {
    const { provider } = realDomProvider(page);
    const session = await provider.openSession({ mode: "chat", profileSlot: 1, conversationUrl: url });
    await provider.closeSession(session);
  }, url);
}, 10_000);

test.each([
  ["Korean missing-URL page without a 404 code", "<title>Google</title><h1>요청하신 URL을 서버에서 찾을 수 없습니다</h1>"],
  ["404 page with an unrelated text field", "<title>Error 404 (Not Found)!!1</title><h1>Page not found</h1><textarea>Search</textarea>"],
])("Google %s is rejected as not_submitted before opening a Task", async (_name, html) => {
  const url = "https://gemini.google.com/task/missing";
  await withGeminiDom(html, async page => {
    const { provider, navigated } = realDomProvider(page);
    await expect(provider.openSession({ mode: "task", profileSlot: 1, conversationUrl: url }))
      .rejects.toMatchObject({ message: "Gemini page not found (404)", failure: { submissionState: "not_submitted" } });
    expect(navigated).toEqual([url]);
  }, url);
}, 10_000);

test("recognizes existing Chat and Task routes without mode controls in the real DOM", async () => {
  for (const mode of ["chat", "task"] as const) {
    const url = "https://gemini.google.com/" + (mode === "chat" ? "app" : "task") + "/fixture";
    await withGeminiDom(quillFixture, async page => {
      const { provider, navigated } = realDomProvider(page);
      const session = await provider.openSession({ mode, profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
      expect(session).toMatchObject({ mode, conversationId: "fixture" });
      expect(navigated).toEqual([url]);
      await provider.closeSession(session);
    }, url);
  }
}, 20_000);

test("selects per-turn or default model before typing and extracts only real response content", async () => {
  await withGeminiDom(quillFixture + geminiPickerFixture + `
    <main></main>
    <script>
      const editor = document.querySelector(".ql-editor");
      const main = document.querySelector("main");
      editor.addEventListener("input", () => {
        document.body.dataset.modelWhenTyped = document.querySelector('[aria-checked="true"]').getAttribute("data-test-id");
      });
      editor.addEventListener("keydown", event => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        const user = document.createElement("user-query");
        user.textContent = editor.textContent;
        main.append(user);
        editor.innerHTML = "<p><br></p>";
        const response = document.createElement("model-response");
        response.setAttribute("aria-busy", "false");
        response.innerHTML = main.querySelectorAll("model-response").length === 0
          ? '<div>Task status: completed</div><h2 class="cdk-visually-hidden">Gemini response</h2>'
            + '<message-content><h3 class="cdk-visually-hidden">Hidden heading</h3>'
            + '<p>Hello <span aria-hidden="true">not answer</span>world<br>Next line</p>'
            + '<p>Second paragraph</p></message-content>'
            + '<message-content hidden>Hidden response</message-content>'
          : 'Legacy response';
        main.append(response);
      });
    </script>`, async page => {
    const { provider } = realDomProvider(page, "Fast");
    const session = await provider.openSession({ mode: "task", profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
    const first = await provider.submitTurn(session, { prompt: "Question", model: "Thinking Pro" });
    expect(await page.evaluate<undefined, string | undefined>(function () { return document.body.dataset.modelWhenTyped; }.toString(), undefined))
      .toBe("bard-mode-option-e6fa609c3fa255c0");
    expect(await provider.observeTurn(session, first.id)).toMatchObject({
      status: "completed", answer: "Hello world\nNext line\n\nSecond paragraph",
    });
    const second = await provider.submitTurn(session, { prompt: "Another question" });
    expect(await page.evaluate<undefined, string | undefined>(function () { return document.body.dataset.modelWhenTyped; }.toString(), undefined))
      .toBe("bard-mode-option-fast");
    expect(await provider.observeTurn(session, second.id)).toMatchObject({ status: "completed", answer: "Legacy response" });
    await provider.closeSession(session);
  }, "https://gemini.google.com/task/fixture");
}, 20_000);

test.each(["nested_message_content", "structured_body"] as const)(
  "Task answer excludes visible thinking content and selects the final %s", async layout => {
  await withGeminiDom(quillFixture + `
    <main></main>
    <script>
      const editor = document.querySelector('.ql-editor');
      editor.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        const user = document.createElement('user-query');
        user.textContent = editor.textContent;
        document.querySelector('main').append(user);
        editor.innerHTML = '<p><br></p>';
        const response = document.createElement('model-response');
        response.setAttribute('aria-busy', 'false');
        response.innerHTML = '<div class="response-content">'
          + '<thinking-overlay><message-content><p>1. Draft section</p>'
          + '<p>Wait — remember the rule: Never use horizontal rules (---)!</p></message-content></thinking-overlay>'
          + '<structured-content-container class="model-response-text">'
          + (${JSON.stringify(layout)} === 'nested_message_content' ? '<message-content>' : '')
          + '<h2>1. Final section</h2><p>Only the final answer.</p>'
          + (${JSON.stringify(layout)} === 'nested_message_content' ? '</message-content>' : '')
          + '</structured-content-container></div>';
        document.querySelector('main').append(response);
      });
    </script>`, async page => {
    const { provider } = realDomProvider(page);
    const session = await provider.openSession({ mode: 'task', profileSlot: 1, conversationId: 'fixture', minimumHistory: emptyHistory });
    try {
      const turn = await provider.submitTurn(session, { prompt: 'Review architecture' });
      const result = await provider.observeTurn(session, turn.id);
      expect(result).toMatchObject({ status: 'completed', answer: '## 1. Final section\n\nOnly the final answer.' });
      expect(result?.answer).not.toContain('Wait —');
      expect(result?.answer).not.toContain('Draft section');
    } finally { await provider.closeSession(session); }
  }, 'https://gemini.google.com/task/fixture');
}, 20_000);

test("Task answer preserves table headers, cell boundaries, rows and nested lists as Markdown", async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tela-gemini-answer-table-'));
  try {
  await withGeminiDom(quillFixture + `
    <main></main>
    <script>
      const editor = document.querySelector('.ql-editor');
      editor.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        const user = document.createElement('user-query');
        user.textContent = editor.textContent;
        document.querySelector('main').append(user);
        editor.innerHTML = '<p><br></p>';
        const response = document.createElement('model-response');
        response.setAttribute('aria-busy', 'false');
        response.innerHTML = '<message-content><h2>Options</h2>'
          + '<table><thead><tr><th>방식</th><th>신뢰성</th><th>유지보수 비용</th></tr></thead>'
          + '<tbody><tr><td>현재 방식</td><td>낮음</td><td>높음</td></tr>'
          + '<tr><td>공식 API</td><td>높음</td><td>낮음 | 중간</td></tr></tbody></table>'
          + '<p>세부 항목:</p><ul><li>첫 항목<ul><li>하위 항목</li></ul></li><li>둘째 항목</li></ul>'
          + '</message-content>';
        document.querySelector('main').append(response);
      });
    </script>`, async page => {
    const { provider } = realDomProvider(page);
    const tasks = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
    try {
      const task = await tasks.createTask({ prompt: 'Compare options' });
      const result = await tasks.getTask(task.taskId);
      expect(result?.status).toBe('completed');
      expect(result?.answer).toContain('| 방식 | 신뢰성 | 유지보수 비용 |\n| --- | --- | --- |');
      expect(result?.answer).toContain('| 현재 방식 | 낮음 | 높음 |\n| 공식 API | 높음 | 낮음 \\| 중간 |');
      expect(result?.answer).toContain('- 첫 항목\n  - 하위 항목\n- 둘째 항목');
    } finally { await tasks.close(); }
  }, 'https://gemini.google.com/task/fixture');
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

test.each(["chat", "task"] as const)("Gemini %s refuses an unowned strong mention and replaces it only with consent", async mode => {
  await withGeminiDom(quillFixture.replace("<p><br></p>", "<p><strong>@OtherTool</strong></p>") + `
    <button role="option" hidden>DevSpace</button><main></main>
    <script>
      const editor = document.querySelector(".ql-editor");
      const option = document.querySelector('[role="option"]');
      editor.addEventListener("input", () => { option.hidden = editor.textContent !== "@DevSpace"; });
      option.addEventListener("click", () => {
        editor.innerHTML = '<p><strong>@DevSpace</strong> </p>';
        option.hidden = true;
        editor.focus();
        window.getSelection().collapse(editor.firstChild.lastChild, 1);
      });
      editor.addEventListener("keydown", event => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        const user = document.createElement("user-query");
        user.textContent = editor.textContent;
        document.querySelector("main").append(user);
        editor.innerHTML = "<p><br></p>";
      });
    </script>`, async page => {
    let clears = 0;
    const input: string[] = [];
    const guarded: BrowserPageAutomation = { ...page,
      async clearFocusedEditable(signal) { clears++; await page.clearFocusedEditable(signal); },
      async typeFocusedEditable(text, signal) { input.push(text); await page.typeFocusedEditable(text, signal); },
      async insertFocusedText(text, signal) { input.push(text); await page.insertFocusedText(text, signal); },
      async pressKey(key, signal) { input.push(key); await page.pressKey(key, signal); },
    };
    const { provider } = realDomProvider(guarded, undefined, undefined, { connectorName: "DevSpace" });
    const session = await provider.openSession({ mode, profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
    const read = () => page.evaluate<undefined, string>(function () {
      return document.querySelector(".ql-editor")!.textContent!;
    }.toString(), undefined);
    try {
      await expect(provider.submitTurn(session, { prompt: "Question" })).rejects.toBeInstanceOf(ExistingDraftError);
      expect(provider.consumeExistingDraft()).toEqual({ length: 10, preview: "@OtherTool", truncated: false });
      expect(await read()).toBe("@OtherTool");
      expect(input).toEqual([]);
      expect(clears).toBe(0);
      const turn = await provider.submitTurn(session, { prompt: "Question", replaceDraft: true });
      expect(turn.status).toBe("running");
      expect(clears).toBe(1);
      expect(input).toEqual(["@DevSpace", "Question", "ENTER"]);
      expect(await page.evaluate<undefined, string | undefined>(function () {
        return document.querySelector("user-query")?.textContent?.replace(/\u00a0/g, " ");
      }.toString(), undefined)).toBe("@DevSpace Question");
      await page.evaluate(function () {
        document.querySelector(".ql-editor")!.innerHTML = "<p><strong>@DevSpace</strong> user text</p>";
      }.toString(), undefined);
      await expect(provider.submitTurn(session, { prompt: "Another" })).rejects.toBeInstanceOf(ExistingDraftError);
      expect(clears).toBe(1);
      expect(input).toEqual(["@DevSpace", "Question", "ENTER"]);
    } finally { await provider.closeSession(session); }
  }, "https://gemini.google.com/" + (mode === "task" ? "task" : "app") + "/fixture");
}, 20_000);

test("Gemini never sends when authorized clearing leaves a structured mention behind", async () => {
  await withGeminiDom(quillFixture.replace("<p><br></p>",
    '<p><span contenteditable="false" data-connector-name="Tela Remote"><strong>@Tela Remote</strong></span> </p>'), async page => {
    let clears = 0;
    const guarded: BrowserPageAutomation = { ...page,
      async clearFocusedEditable() { clears++; },
      async insertFocusedText() { throw new Error("unexpected input"); },
      async typeFocusedEditable() { throw new Error("unexpected input"); },
      async pressKey() { throw new Error("unexpected send"); },
    };
    const { provider } = realDomProvider(guarded);
    const session = await provider.openSession({ mode: "chat", profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
    try {
      await expect(provider.submitTurn(session, { prompt: "Question", replaceDraft: true })).rejects.toThrow("could not be cleared");
      expect(clears).toBe(1);
      expect(await page.evaluate<undefined, string>(function () {
        return document.querySelector(".ql-editor")!.textContent!;
      }.toString(), undefined)).toContain("@Tela Remote");
    } finally { await provider.closeSession(session); }
  });
}, 20_000);

test("selects model then per-turn effort or default effort before entering the prompt", async () => {
  await withGeminiDom(geminiEffortComposerFixture, async page => {
    const { provider } = realDomProvider(page, "Pro", "낮음");
    const session = await provider.openSession({ mode: "task", profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
    const typedSelection = () => page.evaluate(function () {
      return {
        model: document.body.dataset.modelWhenTyped,
        effort: document.body.dataset.effortWhenTyped,
        closed: document.body.dataset.menuClosedWhenTyped,
      };
    }.toString(), undefined);
    const first = await provider.submitTurn(session, { prompt: "Question", effort: "높음" });
    expect(await typedSelection()).toEqual({ model: "bard-mode-option-pro", effort: "high", closed: "true" });
    expect(await provider.observeTurn(session, first.id)).toMatchObject({ status: "completed", answer: "answer" });
    const events = await page.evaluate<undefined, string[]>(function () {
      return JSON.parse(document.body.dataset.pickerEvents!);
    }.toString(), undefined);
    expect(events.filter(event => event.startsWith("model:") || event.startsWith("effort:")))
      .toEqual(["model:bard-mode-option-pro", "effort:high"]);
    const second = await provider.submitTurn(session, { prompt: "Second question" });
    expect(await typedSelection()).toEqual({ model: "bard-mode-option-pro", effort: "low", closed: "true" });
    expect(await provider.observeTurn(session, second.id)).toMatchObject({ status: "completed", answer: "answer" });
    await expect(provider.submitTurn(session, { prompt: "Do not send", effort: "Duplicate" }))
      .rejects.toThrow("not uniquely identifiable");
    expect(await page.evaluate<undefined, number>(function () {
      return document.querySelectorAll("user-query").length;
    }.toString(), undefined)).toBe(2);
    await provider.closeSession(session);
  }, "https://gemini.google.com/task/fixture");
}, 20_000);

test("submits multiline prompts longer than 512 characters through insertFocusedText without key-by-key typing", async () => {
  await withGeminiDom(quillFixture + `
    <main></main>
    <script>
      const editor = document.querySelector(".ql-editor");
      const main = document.querySelector("main");
      editor.addEventListener("keydown", event => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        const user = document.createElement("user-query");
        user.style.whiteSpace = "pre-wrap";
        user.textContent = Array.from(editor.querySelectorAll("p")).map(p => p.textContent).join("\\n");
        main.append(user);
        editor.innerHTML = "<p><br></p>";
        const response = document.createElement("model-response");
        response.setAttribute("aria-busy", "false");
        response.innerHTML = '<message-content><p>Long multiline answer</p></message-content>';
        main.append(response);
      });
    </script>`, async page => {
    const guardedPage: BrowserPageAutomation = {
      ...page,
      async typeFocusedEditable() {
        throw new Error("typeFocusedEditable must not be used for prompt body insertion");
      },
    };
    const { provider } = realDomProvider(guardedPage);
    const session = await provider.openSession({ mode: "chat", profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
    const prompt = "Line 1: summary\n\n" + "x".repeat(600) + "\nLine 3: done";
    const turn = await provider.submitTurn(session, { prompt });
    expect(turn.status).toBe("running");
    expect(await provider.observeTurn(session, turn.id)).toMatchObject({
      status: "completed",
      prompt,
      answer: "Long multiline answer",
    });
    await provider.closeSession(session);
  }, "https://gemini.google.com/app/fixture");
}, 20_000);

test.each(["collapsed_preview", "full_hidden_body"] as const)(
  "long Korean Task author text is verified from %s and remains owned during observation", async layout => {
    const prompt = "배터리 보호회로 설계 검증에서 확인할 항목과 재현 절차를 상세하게 설명해 주세요. ".repeat(64);
    expect(Buffer.byteLength(prompt, "utf8")).toBeGreaterThan(4199);
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
    try {
      await withGeminiDom(quillFixture + `
        <main><user-query>Earlier unrelated user turn</user-query></main>
        <script>
          const editor = document.querySelector('.ql-editor');
          editor.addEventListener('keydown', event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            const original = editor.textContent;
            const user = document.createElement('user-query');
            const preview = document.createElement('span');
            preview.textContent = original.slice(0, 180) + '…';
            user.append(preview);
            if (${JSON.stringify(layout)} === 'full_hidden_body') {
              const hidden = document.createElement('span');
              hidden.hidden = true;
              hidden.textContent = original;
              user.append(hidden);
            }
            const more = document.createElement('button');
            more.setAttribute('aria-expanded', 'false');
            more.textContent = '더보기';
            user.append(more);
            document.querySelector('main').append(user);
            editor.innerHTML = '<p><br></p>';
            const answer = document.createElement('model-response');
            answer.setAttribute('aria-busy', 'false');
            answer.innerHTML = '<message-content>검토 완료</message-content>';
            document.querySelector('main').append(answer);
          });
        </script>`, async page => {
        const { provider } = realDomProvider(page);
        const session = await provider.openSession({ mode: "task", profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
        try {
          const turn = await provider.submitTurn(session, { prompt });
          expect(turn).toMatchObject({ status: "running", submissionState: "submitted" });
          expect(await provider.observeTurn(session, turn.id)).toMatchObject({ status: "completed", answer: "검토 완료" });
        } finally { await provider.closeSession(session); }
      }, "https://gemini.google.com/task/fixture");
    } finally { stop?.(); }
    expect(events.find(row => row.stage === "web_acceptance_verified")?.reason_class)
      .toBe(layout === "collapsed_preview" ? "collapsed_prefix" : "exact");
    expect(JSON.stringify(events)).not.toContain(prompt);
  }, 20_000,
);

test("a multi-line prompt rendered one block per line behind a hidden label is accepted", async () => {
  // Gemini renders each prompt line as its own block and prefixes a visually
  // hidden author label, so neither textContent nor innerText equals the
  // prompt character for character; only whitespace and the label differ.
  const prompt = "연결 확인용입니다.\n숫자 7 만 답하세요.\n\n- 목록 항목";
  await withGeminiDom(quillFixture + `
    <main></main>
    <script>
      const editor = document.querySelector('.ql-editor');
      editor.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        const lines = Array.from(editor.querySelectorAll('p')).map(line => line.textContent);
        const user = document.createElement('user-query');
        const label = document.createElement('span');
        label.className = 'cdk-visually-hidden';
        label.textContent = 'You said';
        user.append(label);
        for (const text of lines) {
          const line = document.createElement('p');
          line.className = 'query-text-line';
          line.textContent = text;
          user.append(line);
        }
        document.querySelector('main').append(user);
        editor.innerHTML = '<p><br></p>';
        const answer = document.createElement('model-response');
        answer.setAttribute('aria-busy', 'false');
        answer.innerHTML = '<message-content>7</message-content>';
        document.querySelector('main').append(answer);
      });
    </script>`, async page => {
    const { provider } = realDomProvider(page);
    const session = await provider.openSession({ mode: "task", profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
    try {
      const turn = await provider.submitTurn(session, { prompt });
      expect(turn).toMatchObject({ status: "running", submissionState: "submitted" });
      expect(await provider.observeTurn(session, turn.id)).toMatchObject({ status: "completed", answer: "7" });
    } finally { await provider.closeSession(session); }
  }, "https://gemini.google.com/task/fixture");
}, 20_000);

async function withShortAcceptanceDeadline<T>(run: () => Promise<T>): Promise<T> {
  const original = AbortSignal.timeout.bind(AbortSignal);
  const deadline = spyOn(AbortSignal, "timeout").mockImplementation(ms =>
    original(ms === WEB_ACCEPTANCE_OBSERVATION_TIMEOUT_MS ? 90 : ms));
  try { return await run(); }
  finally { deadline.mockRestore(); }
}

test.each(["different_prefix", "multiple_new_users"] as const)(
  "post-Send acceptance refuses %s even if one user shares a long prefix", async scenario => {
    const prompt = "이 요청을 수락했는지 반드시 확인해 주세요. ".repeat(35);
    await withGeminiDom(quillFixture + `
      <main></main><script>
        document.querySelector('.ql-editor').addEventListener('keydown', event => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          const editor = event.currentTarget;
          const user = document.createElement('user-query');
          const label = document.createElement('span');
          label.textContent = ${JSON.stringify(scenario)} === 'different_prefix'
            ? '다른 사용자가 작성한 글은 우리 프롬프트가 아닙니다…'
            : editor.textContent.slice(0, 160) + '…';
          user.append(label);
          const more = document.createElement('button');
          more.setAttribute('aria-expanded', 'false');
          more.textContent = '더보기';
          user.append(more);
          document.querySelector('main').append(user);
          if (${JSON.stringify(scenario)} === 'multiple_new_users') {
            const another = document.createElement('user-query');
            another.textContent = editor.textContent;
            document.querySelector('main').append(another);
          }
          editor.innerHTML = '<p><br></p>';
        });
      </script>`, async page => {
      const { provider } = realDomProvider(page);
      const session = await provider.openSession({ mode: "task", profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
      try {
        await withShortAcceptanceDeadline(async () => {
          await expect(provider.submitTurn(session, { prompt })).rejects.toMatchObject({
            failure: { code: "submission_unconfirmed", submissionState: "unconfirmed" },
          });
        });
        expect(await page.evaluate<undefined, number>(function () {
          return document.querySelectorAll('user-query').length;
        }.toString(), undefined)).toBe(scenario === "multiple_new_users" ? 2 : 1);
      } finally { await provider.closeSession(session); }
    }, "https://gemini.google.com/task/fixture");
  }, 20_000,
);

test("acceptance deadline persists submission_unconfirmed and recovery never resends", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-accept-timeout-"));
  try {
    await withGeminiDom(quillFixture + `
      <main></main><script>
        document.querySelector('.ql-editor').addEventListener('keydown', event => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          document.body.dataset.sendCount = String(Number(document.body.dataset.sendCount || 0) + 1);
          event.currentTarget.innerHTML = '<p><br></p>';
        });
      </script>`, async page => {
      const { provider } = realDomProvider(page);
      const tasks = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
      try {
        const saved = await withShortAcceptanceDeadline(() => tasks.createTask({ prompt: "끝까지 수락 근거가 보이지 않는 질문" }));
        expect(saved).toMatchObject({ status: "interrupted", failure: {
          code: "submission_unconfirmed", submissionState: "unconfirmed",
        } });
        expect(await tasks.restoreTask(saved.taskId)).toMatchObject({ status: "interrupted", taskId: saved.taskId });
        expect(await page.evaluate<undefined, string>(function () {
          return document.body.dataset.sendCount || '0';
        }.toString(), undefined)).toBe('1');
      } finally { await tasks.close(); }
    }, "https://gemini.google.com/task/fixture");
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

test("Gemini Task recovers the exact persisted connector mention and does not overwrite user text", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-owned-draft-"));
  const url = "https://gemini.google.com/task/fixture";
  const options = { profileUserDataDir: directory, connectorName: "DevSpace" };
  try {
    await withGeminiDom(quillFixture + `
      <button role="option" hidden>DevSpace</button><main></main>
      <script>
        const editor = document.querySelector(".ql-editor");
        const option = document.querySelector('[role="option"]');
        const main = document.querySelector("main");
        editor.addEventListener("input", () => { option.hidden = editor.textContent !== "@DevSpace"; });
        option.addEventListener("click", () => {
          editor.innerHTML = '<p><strong>@DevSpace</strong> </p>';
          option.hidden = true;
          editor.focus();
          const selection = window.getSelection();
          selection.collapse(editor.firstChild.lastChild, 1);
        });
        editor.addEventListener("keydown", event => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          const body = editor.cloneNode(true);
          body.querySelectorAll("strong").forEach(chip => chip.remove());
          const user = document.createElement("user-query");
          user.textContent = body.textContent.trim();
          main.append(user);
          editor.innerHTML = "<p><br></p>";
          const response = document.createElement("model-response");
          response.setAttribute("aria-busy", "false");
          response.innerHTML = "<message-content>Task done</message-content>";
          main.append(response);
        });
      </script>`, async page => {
      const read = () => page.evaluate<undefined, string>(function () {
        return document.querySelector(".ql-editor")!.textContent!;
      }.toString(), undefined);
      const setText = (text: string) => page.evaluate<string, void>(function (text: string) {
        const editor = document.querySelector(".ql-editor")!;
        editor.textContent = text;
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }.toString(), text);
      let cleanupUnavailable = false;
      let clears = 0;
      const guarded: BrowserPageAutomation = { ...page,
        async typeFocusedEditable(text, signal) {
          expect(new ComposerDraftStore(directory).pending(url)[0]?.text).toBe("@DevSpace");
          await page.typeFocusedEditable(text, signal);
          throw new Error("connector typing acknowledgement lost");
        },
        async clearFocusedEditable(signal) {
          if (cleanupUnavailable) throw new Error("renderer unavailable");
          clears++;
          await page.clearFocusedEditable(signal);
        },
      };
      const { provider } = realDomProvider(guarded, undefined, undefined, options);
      const request = { mode: "task" as const, profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory };
      const session = await provider.openSession(request);
      await expect(provider.submitTurn(session, { prompt: "First" })).rejects.toThrow("connector typing acknowledgement lost");
      expect(await read()).toBe("");
      expect(clears).toBe(1);
      expect(new ComposerDraftStore(directory).pending(url)).toMatchObject([{ kind: "mention", text: "@DevSpace" }]);
      cleanupUnavailable = true;
      await expect(provider.submitTurn(session, { prompt: "First" })).rejects.toThrow("connector typing acknowledgement lost");
      expect(await read()).toBe("@DevSpace");
      expect(new ComposerDraftStore(directory).pending(url)[0]?.text).toBe("@DevSpace");
      await provider.closeSession(session);

      await setText("@DevSpace user draft");
      const { provider: restarted } = realDomProvider(page, undefined, undefined, options);
      const reopened = await restarted.openSession(request);
      await expect(restarted.submitTurn(reopened, { prompt: "Second" })).rejects.toBeInstanceOf(ExistingDraftError);
      expect(await read()).toBe("@DevSpace user draft");
      await setText("@DevSpace");
      const turn = await restarted.submitTurn(reopened, { prompt: "Second" });
      expect(await restarted.observeTurn(reopened, turn.id)).toMatchObject({ status: "completed", answer: "Task done" });
      expect(new ComposerDraftStore(directory).pending(url)).toEqual([]);
      await setText("@DevSpace");
      await expect(restarted.submitTurn(reopened, { prompt: "Do not overwrite" })).rejects.toBeInstanceOf(ExistingDraftError);
      expect(await read()).toBe("@DevSpace");
      expect(await page.evaluate<undefined, number>(function () {
        return document.querySelectorAll("user-query").length;
      }.toString(), undefined)).toBe(1);
      await restarted.closeSession(reopened);
    }, url);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

test.each(["owned_chip", "user_added_text"] as const)(
  "pre-send connector failure cleans %s only when its entire draft is Tela-owned", async scenario => {
    const directory = mkdtempSync(join(tmpdir(), "tela-gemini-mention-clean-"));
    const url = "https://gemini.google.com/task/fixture";
    try {
      await withGeminiDom(quillFixture + `
        <button role="option" hidden>DevSpace</button><main></main>
        <script>
          const editor = document.querySelector('.ql-editor');
          const option = document.querySelector('[role="option"]');
          editor.addEventListener('input', () => { option.hidden = editor.textContent !== '@DevSpace'; });
          option.addEventListener('click', () => {
            editor.innerHTML = '<p><strong>@DevSpace</strong> </p>';
            option.hidden = true;
            editor.focus();
          });
        </script>`, async page => {
        let focusCalls = 0;
        let clears = 0;
        let sends = 0;
        const guarded: BrowserPageAutomation = { ...page,
          async evaluate(source, args, signal) {
            if (source.includes('focusGeminiComposer') && ++focusCalls === 2) {
              if (scenario === "user_added_text") {
                await page.evaluate(function () {
                  document.querySelector('.ql-editor p')!.append('user note');
                }.toString(), undefined);
              }
              throw new Error('pre-send prompt focus unavailable');
            }
            return page.evaluate(source, args, signal);
          },
          async clearFocusedEditable(signal) { clears++; await page.clearFocusedEditable(signal); },
          async pressKey(key, signal) { sends++; await page.pressKey(key, signal); },
        };
        const { provider } = realDomProvider(guarded, undefined, undefined,
          { profileUserDataDir: directory, connectorName: 'DevSpace' });
        const session = await provider.openSession({ mode: 'task', profileSlot: 1, conversationId: 'fixture', minimumHistory: emptyHistory });
        try {
          await expect(provider.submitTurn(session, { prompt: 'Question' }))
            .rejects.toThrow('pre-send prompt focus unavailable');
          const state = await page.evaluate<undefined, { text: string; chips: number }>(function () {
            const editor = document.querySelector('.ql-editor')!;
            return { text: editor.textContent, chips: editor.querySelectorAll('strong').length };
          }.toString(), undefined);
          if (scenario === "owned_chip") {
            expect(state).toEqual({ text: '', chips: 0 });
            expect(clears).toBe(1);
            expect(new ComposerDraftStore(directory).pending(url)).toMatchObject([{ kind: "mention", text: "@DevSpace" }]);
          } else {
            expect(state.text).toContain('user note');
            expect(state.chips).toBe(1);
            expect(clears).toBe(0);
            expect(new ComposerDraftStore(directory).pending(url)).toMatchObject([{ kind: 'mention', text: '@DevSpace' }]);
          }
          expect(sends).toBe(0);
        } finally { await provider.closeSession(session); }
      }, url);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 20_000,
);

test.each(["owned_prompt", "user_edited_prompt"] as const)(
  "pre-send %s only cleans the exact Tela-owned prompt and mention", async scenario => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-prompt-clean-"));
  const url = "https://gemini.google.com/task/fixture";
  try {
    await withGeminiDom(quillFixture + `
      <button role="option" hidden>DevSpace</button><main></main>
      <script>
        const editor = document.querySelector('.ql-editor');
        const option = document.querySelector('[role="option"]');
        editor.addEventListener('input', () => { option.hidden = editor.textContent !== '@DevSpace'; });
        option.addEventListener('click', () => {
          editor.innerHTML = '<p><strong>@DevSpace</strong> </p>';
          option.hidden = true;
          editor.focus();
          const selection = window.getSelection();
          selection.collapse(editor.firstChild.lastChild, 1);
        });
      </script>`, async page => {
      let clears = 0;
      let sends = 0;
      const guarded: BrowserPageAutomation = { ...page,
        async insertFocusedText(text, signal) {
          await page.insertFocusedText(text, signal);
          if (scenario === "user_edited_prompt") {
            await page.evaluate(function () {
              document.querySelector('.ql-editor p')!.append(' user note');
            }.toString(), undefined);
          }
          throw new Error('pre-send prompt insertion acknowledgement lost');
        },
        async clearFocusedEditable(signal) { clears++; await page.clearFocusedEditable(signal); },
        async pressKey(key, signal) { sends++; await page.pressKey(key, signal); },
      };
      const { provider } = realDomProvider(guarded, undefined, undefined,
        { profileUserDataDir: directory, connectorName: 'DevSpace' });
      const session = await provider.openSession({ mode: 'task', profileSlot: 1, conversationId: 'fixture', minimumHistory: emptyHistory });
      try {
        await expect(provider.submitTurn(session, { prompt: 'Review the document' }))
          .rejects.toThrow('pre-send prompt insertion acknowledgement lost');
        const editor = await page.evaluate<undefined, { text: string; chips: number }>(function () {
          const editor = document.querySelector('.ql-editor')!;
          return { text: editor.textContent, chips: editor.querySelectorAll('strong').length };
        }.toString(), undefined);
        if (scenario === "owned_prompt") {
          expect(editor).toEqual({ text: '', chips: 0 });
          expect(clears).toBeGreaterThan(0);
          expect(new ComposerDraftStore(directory).pending(url).map(record => record.kind).sort()).toEqual(["mention", "prompt"]);
        } else {
          expect(editor.text).toContain('user note');
          expect(editor.chips).toBe(1);
          expect(clears).toBe(0);
          expect(new ComposerDraftStore(directory).pending(url).map(record => record.kind).sort())
            .toEqual(['mention', 'prompt']);
        }
        expect(sends).toBe(0);
      } finally { await provider.closeSession(session); }
    }, url);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

test("a failed connector mention restored as a chip is cleared on the next provider without a connector", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-chip-recover-"));
  const url = "https://gemini.google.com/task/fixture";
  try {
    await withGeminiDom(quillFixture + `
      <button role="option" hidden>DevSpace</button><main></main>
      <script>
        const editor = document.querySelector('.ql-editor');
        const option = document.querySelector('[role="option"]');
        editor.addEventListener('input', () => { option.hidden = editor.textContent !== '@DevSpace'; });
        option.addEventListener('click', () => {
          editor.innerHTML = '<p><strong>@DevSpace</strong> </p>';
          option.hidden = true;
          editor.focus();
        });
        editor.addEventListener('keydown', event => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          const user = document.createElement('user-query');
          user.textContent = editor.textContent;
          document.querySelector('main').append(user);
          editor.innerHTML = '<p><br></p>';
        });
      </script>`, async page => {
      let focusCount = 0;
      const unavailable: BrowserPageAutomation = { ...page,
        async evaluate(source, args, signal) {
          if (source.includes('focusGeminiComposer') && ++focusCount === 2) throw new Error('pre-send failure');
          return page.evaluate(source, args, signal);
        },
        async clearFocusedEditable() { throw new Error('renderer was unavailable'); },
      };
      const request = { mode: 'task' as const, profileSlot: 1, conversationId: 'fixture', minimumHistory: emptyHistory };
      const { provider: failed } = realDomProvider(unavailable, undefined, undefined,
        { profileUserDataDir: directory, connectorName: 'DevSpace' });
      const first = await failed.openSession(request);
      await expect(failed.submitTurn(first, { prompt: 'Not sent' })).rejects.toThrow('pre-send failure');
      await failed.closeSession(first);
      expect(new ComposerDraftStore(directory).pending(url)).toMatchObject([{ kind: 'mention', text: '@DevSpace' }]);
      let recoveryClears = 0;
      const recoverable: BrowserPageAutomation = { ...page,
        async clearFocusedEditable(signal) { recoveryClears++; await page.clearFocusedEditable(signal); },
      };
      const { provider: restarted } = realDomProvider(recoverable, undefined, undefined,
        { profileUserDataDir: directory });
      const next = await restarted.openSession(request);
      try {
        await restarted.submitTurn(next, { prompt: 'Fresh question' });
        expect(recoveryClears).toBe(1);
        expect(await page.evaluate<undefined, string | undefined>(function () {
          return document.querySelector('user-query')?.textContent;
        }.toString(), undefined)).toBe('Fresh question');
        expect(new ComposerDraftStore(directory).pending(url).some(record => record.kind === 'mention'))
          .toBe(false);
      } finally { await restarted.closeSession(next); }
    }, url);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

test("Gemini never clears a draft after Enter may have submitted it", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-uncertain-draft-"));
  const url = "https://gemini.google.com/app/fixture";
  try {
    await withGeminiDom(quillFixture, async page => {
      let dispatches = 0;
      let clears = 0;
      const uncertain: BrowserPageAutomation = { ...page,
        async pressKey(key) {
          expect(key).toBe("ENTER");
          dispatches++;
          throw new Error("dispatch acknowledgement lost");
        },
        async clearFocusedEditable(signal) {
          clears++;
          await page.clearFocusedEditable(signal);
        },
      };
      const { provider } = realDomProvider(uncertain, undefined, undefined, { profileUserDataDir: directory });
      const session = await provider.openSession({ mode: "chat", profileSlot: 1, conversationId: "fixture", minimumHistory: emptyHistory });
      await expect(provider.submitTurn(session, { prompt: "Possible submission" })).rejects.toThrow("dispatch acknowledgement lost");
      expect(dispatches).toBe(1);
      expect(clears).toBe(0);
      expect(new ComposerDraftStore(directory).pending(url)[0]?.text).toBe("Possible submission");
      await provider.closeSession(session);
    }, url);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);

const geminiRestoredMentionFixture = quillFixture + `
<style>
  #mode-controls { position: absolute; left: 20px; top: 90px; }
  #mentions { position: absolute; left: 10px; top: 80px; width: 300px; height: 90px; background: white; z-index: 10; }
  #mentions button { display: block; width: 100%; height: 38px; }
  [hidden] { display: none !important; }
</style>
<div id="mode-controls"><button id="chat" aria-pressed="true">Chat</button>
  <button id="task" aria-pressed="false">Task</button></div>
<div id="mentions" hidden><button role="option">Tela Remote</button></div>
<main></main>
<script>
  const editor = document.querySelector(".ql-editor");
  const menu = document.getElementById("mentions");
  const task = document.getElementById("task");
  const counts = document.body.dataset;
  counts.modeClicks = counts.connectorClicks = "0";
  editor.addEventListener("input", () => {
    if (editor.textContent === "@Tela") menu.hidden = false;
    else setTimeout(() => { if (editor.textContent !== "@Tela") menu.hidden = true; }, 150);
  });
  // The recommendation overlay initially covers the actual Task button,
  // including the period immediately after clearing the editor.
  task.addEventListener("click", () => {
    counts.modeClicks = String(Number(counts.modeClicks) + 1);
    document.getElementById("chat").setAttribute("aria-pressed", "false");
    task.setAttribute("aria-pressed", "true");
  });
  menu.querySelector("button").addEventListener("click", () => {
    counts.connectorClicks = String(Number(counts.connectorClicks) + 1);
    editor.innerHTML = "<p><strong>@Tela Remote</strong> </p>";
    menu.hidden = true;
    editor.focus();
    window.getSelection().collapse(editor.firstChild.lastChild, 1);
  });
  editor.addEventListener("keydown", event => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const user = document.createElement("user-query");
    user.textContent = editor.textContent;
    document.querySelector("main").append(user);
    editor.innerHTML = "<p><br></p>";
  });
</script>`;

test.each(["restored", "unowned"] as const)(
  "a %s mention covering the new Task mode is resolved before any mode or connector click", async scenario => {
    const directory = mkdtempSync(join(tmpdir(), "tela-gemini-leftover-"));
    const url = "https://gemini.google.com/";
    const options = { profileUserDataDir: directory, connectorName: "Tela Remote" };
    try {
      await withGeminiDom(geminiRestoredMentionFixture, async page => {
        const read = () => page.evaluate<undefined, { text: string; covered: boolean; modeClicks: number; connectorClicks: number }>(function () {
          const task = document.getElementById("task")!;
          const rect = task.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
          return { text: document.querySelector(".ql-editor")!.textContent!,
            covered: !task.contains(hit), modeClicks: Number(document.body.dataset.modeClicks),
            connectorClicks: Number(document.body.dataset.connectorClicks) };
        }.toString(), undefined);
        if (scenario === "restored") {
          const { provider: first } = realDomProvider({ ...page,
            async typeFocusedEditable(text, signal) {
              await page.typeFocusedEditable(text, signal);
              throw new Error("lost mention typing acknowledgement");
            },
          }, undefined, undefined, options);
          const session = await first.openSession({ mode: "chat", profileSlot: 1 });
          await expect(first.submitTurn(session, { prompt: "Not sent" })).rejects.toThrow("lost mention typing acknowledgement");
          expect((await read()).text).toBe("");
          expect(new ComposerDraftStore(directory).pending(url)).toMatchObject([{ kind: "mention", text: "@Tela" }]);
          await first.closeSession(session);
        }
        // Simulate a provider-restored saved draft or independently authored text.
        await page.evaluate(function () {
          const editor = document.querySelector(".ql-editor")!;
          editor.textContent = "@Tela";
          editor.dispatchEvent(new Event("input", { bubbles: true }));
        }.toString(), undefined);
        expect(await read()).toEqual({ text: "@Tela", covered: true, modeClicks: 0, connectorClicks: 0 });
        let clears = 0;
        let modeWaits = 0;
        let modeAttempts = 0;
        const guarded: BrowserPageAutomation = { ...page,
          async clearFocusedEditable(signal) { clears++; await page.clearFocusedEditable(signal); },
          async waitForDomMutation(revision, signal) { modeWaits++; return page.waitForDomMutation(revision, signal); },
          async pointerClick(point, signal, revalidate) {
            if ((await read()).modeClicks === 0 && ++modeAttempts === 1) {
              // Re-layout between measurement and the trusted click. The old
              // coordinates no longer hit Task; no click should be dispatched.
              await page.evaluate("() => { document.getElementById('task').style.marginLeft = '80px'; }", undefined, signal);
            }
            await page.pointerClick(point, signal, revalidate);
          },
        };
        const { provider } = realDomProvider(guarded, undefined, undefined, options);
        const request = { mode: "task" as const, profileSlot: 1 };
        if (scenario === "unowned") {
          await expect(provider.openSession(request)).rejects.toBeInstanceOf(ExistingDraftError);
          expect(await read()).toEqual({ text: "@Tela", covered: true, modeClicks: 0, connectorClicks: 0 });
          expect(clears).toBe(0);
        }
        const session = await provider.openSession({ ...request, ...(scenario === "unowned" ? { replaceDraft: true } : {}) });
        try {
          expect(clears).toBe(1);
          expect(modeWaits).toBeGreaterThan(0);
          expect(modeAttempts).toBe(2);
          expect(await read()).toEqual({ text: "", covered: false, modeClicks: 1, connectorClicks: 0 });
          const turn = await provider.submitTurn(session, { prompt: "New question" });
          expect(turn.submissionState).toBe("submitted");
          expect(await read()).toEqual({ text: "", covered: false, modeClicks: 1, connectorClicks: 1 });
          expect(new ComposerDraftStore(directory).pending(url)).toEqual([]);
        } finally { await provider.closeSession(session); }
      }, url);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 20_000,
);


// A CSSOM rule change does not mutate the DOM or start an animation. Arm it
// only after the production code has observed the hidden target and begun
// waiting, so a slow test-machine startup cannot accidentally hide the race.
test.each(["mode-reveal", "mode-hidden", "connector-reveal", "connector-hidden"] as const)(
  "Gemini CSS-only target visibility: %s", async scenario => {
  const kind = scenario.startsWith("mode") ? "mode" : "connector";
  const reveals = scenario.endsWith("reveal");
  const connector = "Private Connector Fixture";
  const label = kind === "mode" ? "Task" : connector;
  await withGeminiDom(quillFixture + `
    <style id="reveal-style">#delayed-target { opacity: 0; }</style>
    <button id="chat" aria-pressed="true">Chat</button>
    <button id="delayed-target" ${kind === "mode" ? 'aria-pressed="false"' : 'role="option"'}>${label}</button>
    <script>
      document.getElementById("delayed-target").addEventListener("click", event => {
        const target = event.currentTarget;
        if (target.getAttribute("role") === "option") {
          document.querySelector(".ql-editor").innerHTML = "<p><strong>@" + target.textContent + "</strong> </p>";
          target.hidden = true;
        } else {
          document.getElementById("chat").setAttribute("aria-pressed", "false");
          target.setAttribute("aria-pressed", "true");
        }
      });
    </script>
  `, async page => {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
    let initialRevision: number | undefined;
    let clicks = 0;
    const guarded: BrowserPageAutomation = {
      ...page,
      async waitForDomMutation(revision, signal) {
        if (initialRevision === undefined) {
          initialRevision = revision;
          await page.evaluate(function (show: boolean) {
            const style = document.getElementById("reveal-style") as HTMLStyleElement;
            if (show) setTimeout(() => {
              (style.sheet!.cssRules[0] as CSSStyleRule).style.opacity = "1";
            }, 2_200);
          }.toString(), reveals, signal);
        }
        return page.waitForDomMutation(revision, signal);
      },
      async pointerClick(point, signal, check) {
        // Neither a DOM revision nor an initial finite animation woke the
        // observer. The target became visible while the DOM was unchanged.
        expect(initialRevision).toBeDefined();
        expect(await page.mutationRevision(signal)).toBe(initialRevision!);
        expect(await page.evaluate<undefined, string>(
          "() => getComputedStyle(document.getElementById('delayed-target')).opacity", undefined, signal)).toBe("1");
        clicks++;
        await page.pointerClick(point, signal, check);
      },
    };
    const observedStage = kind === "mode" ? "web_mode_target_observed" : "web_connector_suggestion_observed";
    const timeoutStage = kind === "mode" ? "web_mode_target_timeout" : "web_connector_suggestion_timeout";
    try {
      const { provider } = realDomProvider(guarded);
      const operation = kind === "mode"
        ? provider.openSession({ mode: "task", profileSlot: 1 })
        : selectGeminiConnector(guarded, connector, () => {});
      if (reveals) {
        const result = await operation;
        if ("id" in result) {
          expect(result).toMatchObject({ mode: "task", status: "ready" });
          await provider.closeSession(result);
        } else expect(result).toMatchObject({ selectedConnectors: [connector] });
        expect(clicks).toBe(1);
        expect(events.filter(event => event.stage === timeoutStage)).toHaveLength(0);
      } else {
        await expect(operation).rejects.toThrow(kind === "mode"
          ? "Gemini mode control for task is not uniquely identifiable or is covered (visible: 0, hidden: 1, covered: false)"
          : "Gemini connector suggestion could not be activated");
        expect(clicks).toBe(0);
        expect(await page.mutationRevision()).toBe(initialRevision!);
        const timeouts = events.filter(event => event.stage === timeoutStage);
        expect(timeouts).toHaveLength(1);
        expect(timeouts[0]).toMatchObject({ target_count: 0, hidden_candidate_count: 1, hit: false });
        expect(Number(timeouts[0]!.observation_count)).toBeGreaterThanOrEqual(2);
      }
      expect(events.find(event => event.stage === observedStage)).toMatchObject({
        [kind === "mode" ? "target_count" : "suggestion_count"]: 0, hidden_candidate_count: 1, hit: false,
      });
      expect(JSON.stringify(events)).not.toContain(connector);
    } finally { stop?.(); }
  }, "https://gemini.google.com/");
}, 10_000);

// A saved route has an editable composer even before either prior turn is
// mounted. The second message shell also must contain a real body.
test.each(["late", "missing"] as const)("reopened Gemini waits for recorded history before input (%s)", async scenario => {
  const url = "https://gemini.google.com/task/fixture";
  await withGeminiDom(quillFixture + `
    <button role="option" hidden>Tela Remote</button><main></main>
    <script>
      const editor = document.querySelector(".ql-editor");
      const option = document.querySelector('[role="option"]');
      editor.addEventListener("input", () => { option.hidden = editor.textContent !== "@Tela"; });
      option.addEventListener("click", () => {
        editor.innerHTML = "<p><strong>@Tela Remote</strong> </p>";
        option.hidden = true;
        editor.focus();
        window.getSelection().collapse(editor.firstChild.lastChild, 1);
      });
      editor.addEventListener("keydown", event => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        const user = document.createElement("user-query");
        user.textContent = editor.textContent;
        document.querySelector("main").append(user);
        editor.innerHTML = "<p><br></p>";
      });
    </script>
  `, async page => {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
    const inputs: string[] = [];
    let armed = false;
    let waits = 0;
    const guarded: BrowserPageAutomation = { ...page,
      async waitForDomMutation(revision, signal) {
        waits++;
        if (!armed) {
          armed = true;
          await page.evaluate(function (reveal: boolean) {
            const main = document.querySelector("main")!;
            main.innerHTML = "<user-query>First private question</user-query><model-response>First private answer</model-response>"
              + '<user-query style="min-height:20px"></user-query><model-response style="min-height:20px"></model-response>';
            if (reveal) setTimeout(() => {
              main.querySelector("user-query:last-of-type")!.textContent = "Second private question";
              main.querySelector("model-response:last-of-type")!.textContent = "Second private answer";
            }, 300);
          }.toString(), scenario === "late", signal);
        }
        return page.waitForDomMutation(revision, signal);
      },
      async typeFocusedEditable(text, signal) {
        expect(await page.evaluate<undefined, string[]>("() => [...document.querySelectorAll('main user-query, main model-response')].map(node => node.textContent)", undefined))
          .toEqual(["First private question", "First private answer", "Second private question", "Second private answer"]);
        inputs.push(text);
        await page.typeFocusedEditable(text, signal);
      },
      async pointerClick(point, signal, check) { inputs.push("click"); await page.pointerClick(point, signal, check); },
      async clearFocusedEditable(signal) { inputs.push("clear"); await page.clearFocusedEditable(signal); },
      async insertFocusedText(text, signal) { inputs.push(text); await page.insertFocusedText(text, signal); },
      async pressKey(key, signal) { inputs.push(key); await page.pressKey(key, signal); },
    };
    const { provider } = realDomProvider(guarded, undefined, undefined, { connectorName: "Tela Remote" });
    const request = { mode: "task" as const, profileSlot: 1, conversationId: "fixture",
      minimumHistory: { userCount: 2, assistantCount: 2 } };
    try {
      if (scenario === "missing") {
        await expect(provider.openSession(request)).rejects.toMatchObject({
          message: "Gemini saved conversation history did not become ready before input",
          failure: { submissionState: "not_submitted" },
        });
        expect(inputs).toEqual([]);
        expect(events.find(row => row.stage === "web_composer_transition_timeout"))
          .toMatchObject({ user_count: 2, assistant_count: 2, minimum_user_count: 2, minimum_assistant_count: 2 });
      } else {
        const session = await provider.openSession(request);
        expect(inputs).toEqual([]);
        expect(events.find(row => row.stage === "web_composer_ready")).toMatchObject({ user_count: 2, assistant_count: 2, history_ready: true });
        // History can disappear again between opening and the actual submit.
        await page.evaluate("() => { document.querySelector('main').replaceChildren(); }", undefined);
        armed = false;
        const turn = await provider.submitTurn(session, { prompt: "Follow-up" });
        expect(turn.submissionState).toBe("submitted");
        expect(provider.getTurnCheckpoint(session, turn.id)).toMatchObject({ baselineUserCount: 2, baselineAssistantCount: 2 });
        expect(inputs).toEqual(["@Tela", "click", "Follow-up", "ENTER"]);
        await provider.closeSession(session);
      }
      expect(waits).toBeGreaterThan(0);
      expect(events.find(row => row.stage === "web_composer_waiting")).toMatchObject({ user_count: 0, history_ready: false });
      expect(JSON.stringify(events)).not.toContain("private question");
      expect(JSON.stringify(events)).not.toContain("private answer");
    } finally { stop?.(); }
  }, url);
}, 45_000); // "missing" waits out the whole saved-history budget.

test("a partial connector mention fails before suggestion waiting and cannot authorize later prefix cleanup", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-partial-mention-"));
  const url = "https://gemini.google.com/task/fixture";
  const options = { profileUserDataDir: directory, connectorName: "Tela Remote" };
  try {
    await withGeminiDom(quillFixture + "<main><user-query>Previous question</user-query><model-response>Previous answer</model-response></main>", async page => {
      const events: StructuralDiagnosticEvent[] = [];
      const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
      let typed = 0, clears = 0, waits = 0, suggestions = 0;
      const guarded: BrowserPageAutomation = { ...page,
        async typeFocusedEditable(text, signal) {
          typed++;
          expect(text).toBe("@Tela");
          await page.typeFocusedEditable(text.slice(0, 1), signal);
        },
        async clearFocusedEditable(signal) { clears++; await page.clearFocusedEditable(signal); },
        async waitForDomMutation(revision, signal) { waits++; return page.waitForDomMutation(revision, signal); },
        async evaluate(source, argument, signal) {
          if (source.includes("findGeminiConnectorSuggestion")) suggestions++;
          return page.evaluate(source, argument, signal);
        },
        async insertFocusedText() { throw Error("unexpected prompt input"); },
        async pressKey() { throw Error("unexpected send"); },
      };
      const request = { mode: "task" as const, profileSlot: 1, conversationId: "fixture" };
      const read = () => page.evaluate<undefined, string>("() => document.querySelector('.ql-editor').textContent", undefined);
      try {
        const { provider } = realDomProvider(guarded, undefined, undefined, options);
        const session = await provider.openSession(request);
        await expect(provider.submitTurn(session, { prompt: "Follow-up" })).rejects.toMatchObject({
          message: "Gemini connector mention input could not be verified (prefix); no suggestion was selected",
          failure: { submissionState: "not_submitted" },
        });
        expect(await read()).toBe("@");
        expect(new ComposerDraftStore(directory).pending(url)).toMatchObject([{ kind: "mention", text: "@Tela" }]);
        expect(events.find(row => row.stage === "web_connector_mention_observed")).toMatchObject({ observed_chars: 1, reason_class: "prefix" });
        expect(events.some(row => row.stage === "web_connector_suggestion_inspection_started")).toBe(false);
        await provider.closeSession(session);

        // Across calls, the same one-character draft could be the user's own.
        await page.evaluate("() => { document.querySelector('.ql-editor').textContent = '@'; }", undefined);
        const { provider: restarted } = realDomProvider(guarded, undefined, undefined, options);
        const reopened = await restarted.openSession(request);
        await expect(restarted.submitTurn(reopened, { prompt: "Another follow-up" })).rejects.toBeInstanceOf(ExistingDraftError);
        expect(restarted.consumeExistingDraft()).toEqual(summarizeExistingDraft("@"));
        expect(await read()).toBe("@");
        expect({ typed, clears, waits, suggestions }).toEqual({ typed: 1, clears: 0, waits: 0, suggestions: 0 });
        await restarted.closeSession(reopened);
        expect(JSON.stringify(events)).not.toContain("Tela Remote");
      } finally { stop?.(); }
    }, url);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 15_000);

test("openSession preserves target_mismatch WebAskRefusal when the signed-in Gemini account differs", async () => {
  const { provider, released } = providerHarness([
    { ...pageSnapshot({ mode: "chat", conversationId: "conversation-1", users: ["q1"] }), accountEmail: "other@example.com" },
  ]);
  const error = await provider.openSession({
    mode: "chat",
    profileSlot: 1,
    conversationId: "conversation-1",
    expectedAccountFingerprint: "0".repeat(64),
  }).catch(caught => caught);
  expect(error).toBeInstanceOf(WebAskRefusal);
  expect(error).toMatchObject({
    code: "target_mismatch", stage: "provider_open", submissionState: "not_submitted",
  });
  expect(released).toEqual(["gemini-lease"]);
});

test("observeTurn and steerTask record first content-free mismatch boundary without approval cards and keep strict ownership", async () => {
  const url = "https://gemini.google.com/app/long-task-23";
  const completed = { text: "Private final answer", complete: true, failed: false, busy: false };
  const windowed = pageSnapshot({
    mode: "task", url, conversationId: "long-task-23",
    users: ["Turn 21", "Turn 22", "Secret Turn 23 prompt"],
    assistants: [completed, completed, completed],
    generating: false,
  });
  const ownedButIncomplete = pageSnapshot({
    mode: "task", url, conversationId: "long-task-23",
    users: ["Secret Turn 23 prompt"],
    assistants: [{ text: "Partial text", complete: false, failed: false, busy: false }],
    generating: false,
  });
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
  try {
    // 1. Unmatched history (e.g. windowed DOM with baselineUserCount=22) stays running, refuses steering, and logs once.
    const harness = providerHarness([windowed, windowed, windowed, windowed]);
    const session = await harness.provider.openSession({
      mode: "task", profileSlot: 1, conversationId: "long-task-23", conversationUrl: url,
    });
    harness.provider.restoreTurn(session, {
      id: "00000000-0000-4000-8000-000000000023",
      prompt: "Secret Turn 23 prompt",
      createdAt: new Date().toISOString(),
      baselineUserCount: 22,
      baselineAssistantCount: 22,
    });
    expect(await harness.provider.observeTurn(session, "00000000-0000-4000-8000-000000000023"))
      .toMatchObject({ status: "running" });
    expect(await harness.provider.observeTurn(session, "00000000-0000-4000-8000-000000000023"))
      .toMatchObject({ status: "running" });
    await expect(harness.provider.steerTask(session, "00000000-0000-4000-8000-000000000023", "Private steer"))
      .rejects.toMatchObject({
        message: "Gemini Task steering requires the original owned conversation history",
        failure: { submissionState: "not_submitted" },
      });
    expect(harness.typed).toEqual([]);
    expect(harness.pressed).toEqual([]);
    await harness.provider.closeSession(session);

    // 2. Owned prompt with !generating and incomplete/missing response logs response mismatch once.
    const respHarness = providerHarness([ownedButIncomplete, ownedButIncomplete, ownedButIncomplete]);
    const respSession = await respHarness.provider.openSession({
      mode: "task", profileSlot: 1, conversationId: "long-task-23", conversationUrl: url,
    });
    respHarness.provider.restoreTurn(respSession, {
      id: "00000000-0000-4000-8000-000000000024",
      prompt: "Secret Turn 23 prompt",
      createdAt: new Date().toISOString(),
      baselineUserCount: 0,
      baselineAssistantCount: 0,
    });
    expect(await respHarness.provider.observeTurn(respSession, "00000000-0000-4000-8000-000000000024"))
      .toMatchObject({ status: "running" });
    expect(await respHarness.provider.observeTurn(respSession, "00000000-0000-4000-8000-000000000024"))
      .toMatchObject({ status: "running" });
    await respHarness.provider.closeSession(respSession);

    expect(events.filter(row => row.stage === "web_turn_ownership_unmatched")).toEqual([
      expect.objectContaining({
        owns_turn: false, user_count: 3, baseline_user_count: 22, matching_user_count: 1,
        assistant_count: 3, baseline_assistant_count: 22, generating: false, last_assistant_complete: true,
      }),
    ]);
    expect(events.filter(row => row.stage === "web_steering_history_unmatched")).toEqual([
      expect.objectContaining({ user_count: 3, baseline_user_count: 22, matching_user_count: 1, assistant_count: 3 }),
    ]);
    expect(events.filter(row => row.stage === "web_turn_response_unmatched")).toEqual([
      expect.objectContaining({
        owns_turn: true, user_count: 1, assistant_count: 1, response_baseline: 0,
        response_present: true, response_complete: false, generating: false,
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain("Secret Turn 23 prompt");
    expect(JSON.stringify(events)).not.toContain("Private final answer");
    expect(JSON.stringify(events)).not.toContain("Partial text");
  } finally { stop?.(); }
});

test("ownership mismatch diagnostics emit once while generating and once after settling with later non-approval count", async () => {
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => {
    if (row.event === "chatgpt_tela_gemini" && row.stage === "web_turn_ownership_unmatched") events.push(row);
  });
  const url = "https://gemini.google.com/task/unmatched-after-consent";
  try {
    const generating = { ...pageSnapshot({
      mode: "task", url, conversationId: "unmatched-after-consent",
      users: ["Earlier", "Turn prompt", ""],
      assistants: [{ text: "Earlier answer", complete: true, failed: false, busy: false }, { text: "", complete: false, failed: false, busy: false }, { text: "", complete: false, failed: false, busy: false }],
      generating: true,
    }), stopControlCount: 1, userMessageDetails: [
      { content: "Earlier", collapsed: false },
      { content: "Turn prompt", collapsed: false },
      { content: "", collapsed: false, textLengths: [] },
    ] };
    const settled = { ...pageSnapshot({
      mode: "task", url, conversationId: "unmatched-after-consent",
      users: ["Earlier", "Turn prompt", "unrecognized choice"],
      assistants: [{ text: "Earlier answer", complete: true, failed: false, busy: false }, { text: "", complete: true, failed: false, busy: false }, { text: "Final answer", complete: true, failed: false, busy: false }],
      generating: false,
    }), userMessageDetails: [
      { content: "Earlier", collapsed: false },
      { content: "Turn prompt", collapsed: false },
      { content: "unrecognized choice", collapsed: false, textLengths: [19] },
    ] };
    let current = settled;
    const harness = providerHarness([], 1, [], undefined, () => current);
    const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "unmatched-after-consent", conversationUrl: url });
    harness.provider.restoreTurn(session, {
      id: "00000000-0000-4000-8000-000000000099", prompt: "Turn prompt",
      createdAt: new Date().toISOString(), baselineUserCount: 1, baselineAssistantCount: 1,
    });
    current = generating;
    expect(await harness.provider.observeTurn(session, "00000000-0000-4000-8000-000000000099")).toMatchObject({ status: "running" });
    expect(await harness.provider.observeTurn(session, "00000000-0000-4000-8000-000000000099")).toMatchObject({ status: "running" });
    current = settled;
    expect(await harness.provider.observeTurn(session, "00000000-0000-4000-8000-000000000099")).toMatchObject({ status: "running" });
    expect(await harness.provider.observeTurn(session, "00000000-0000-4000-8000-000000000099")).toMatchObject({ status: "running" });
    await harness.provider.closeSession(session);
    expect(events).toEqual([
      expect.objectContaining({ owns_turn: false, generating: true, approval_choice_count: 0, later_non_approval_count: 1 }),
      expect.objectContaining({ owns_turn: false, generating: false, approval_choice_count: 0, later_non_approval_count: 1 }),
    ]);
  } finally { stop?.(); }
});

test.each(["verified", "steered", "old steer tail", "wrong old steer answer", "gap after old steer", "wrong steer", "missing steer", "later after steer", "prior controls missing", "prior busy", "prior failed", "missing receipt", "duplicate", "forged prompt", "forged prior answer", "unpaired", "foreign account", "missing account", "foreign route", "later user", "incomplete", "latest legacy action only", "latest busy", "approval body",
  "decorated authors", "literal connector prefix", "wrong connector", "double prefix", "extra suffix", "missing heading proof", "decorated duplicate",
  "adjacent prior control", "wrong adjacent prior control answer",
  "leading approval choice", "leading approval single turn", "leading approval forged prior", "expanded history"] as const)(
  "shifted Task completion is observation-only and requires unique archived lineage (%s)", async variant => {
    const directory = mkdtempSync(join(tmpdir(), "tela-shifted-task-"));
    const accountEmail = "fixture@example.com";
    const accountFingerprint = geminiAccountFingerprintFromEmail(accountEmail)!;
    const conversationId = "long-task-fixture";
    const url = "https://gemini.google.com/app/" + conversationId;
    const now = new Date().toISOString();
    const archiveSession: DelegationSession = { id: "archive-fixture", providerId: "gemini", mode: "task", profileSlot: 1,
      kind: "saved", ownership: "created", status: "ready", accountFingerprint, conversationId, conversationUrl: url, createdAt: now, updatedAt: now };
    const connector = "Fixture Connector";
    const prior = variant === "literal connector prefix" ? "@" + connector + " Private earlier question" : "Private earlier question";
    const prompt = "Private final question";
    const answer = "Private final answer";
    const decorated = ["decorated authors", "literal connector prefix", "wrong connector", "double prefix", "extra suffix", "missing heading proof", "decorated duplicate"].includes(variant);
    const steered = variant.includes("steer");
    const instruction = "Additional instruction";
    const checkpoint = { id: "final-turn", prompt, createdAt: now,
      ...(steered ? { steering: [{ prompt: instruction, baselineUserCount: 23, baselineAssistantCount: 23,
        steeringId: "8fe9b0e2-60d6-4e89-81ee-4258fe298189" }] } : {}),
      baselineUserCount: variant === "expanded history" ? 1 : 22,
      baselineAssistantCount: variant === "expanded history" ? 0 : 22,
      ...(decorated ? { selectedConnector: connector } : {}) };
    const archived = (id: string, question: string, result?: string): DelegationTurn => ({
      id, sessionId: archiveSession.id, prompt: question, submissionState: "submitted",
      status: result ? "completed" : "running", createdAt: now, updatedAt: now,
      ...(result ? { answer: result, completedAt: now } : {}),
    });
    const done = (text: string) => ({ text, complete: true, failed: false, busy: false });
    const users = [prior, prompt];
    const assistants = [done("Verified previous answer"), done(answer)] as (ReturnType<typeof done> & {
      taskCompletion?: { marker: boolean; action: boolean; scopedAction: boolean };
    })[];
    if (steered && variant !== "missing steer") {
      users.push(variant === "wrong steer" ? "Quoting " + instruction : instruction);
      assistants.splice(1, 0, done("Intermediate text"));
      if (variant === "later after steer") { users.push("Foreign request"); assistants.push(done("Foreign answer")); }
    }
    if (variant === "prior controls missing") assistants[0] = { ...assistants[0]!, complete: false };
    if (variant === "prior busy") assistants[0] = { ...assistants[0]!, complete: false, busy: true };
    if (variant === "prior failed") assistants[0] = { ...assistants[0]!, complete: false, failed: true };
    if (variant === "forged prompt") users[1] = "Unrelated text quoting " + prompt;
    if (variant === "forged prior answer") assistants[0] = done("Unverified answer");
    if (variant === "later user") { users.push("Unrelated new request"); assistants.push(done("Unrelated answer")); }
    if (variant === "incomplete") assistants[1] = { ...assistants[1]!, complete: false };
    if (variant === "latest legacy action only") assistants[1] = { ...assistants[1]!,
      taskCompletion: { marker: false, action: false, scopedAction: false } };
    if (variant === "latest busy") assistants[1] = { ...assistants[1]!, busy: true };
    if (variant.includes("old steer")) {
      users.unshift("Earlier steering", "Earlier second steering");
      assistants.unshift(done("Earlier partial"), done(variant === "wrong old steer answer" ? "Foreign answer" : "Earlier answer"));
      if (variant === "gap after old steer") { users.splice(3, 0, "Foreign question"); assistants.splice(3, 0, done("Foreign answer")); }
    }
    if (variant.includes("adjacent prior control")) {
      users.splice(1, 0, "Earlier instruction");
      assistants[0] = done("Earlier partial");
      assistants.splice(1, 0, done(variant === "adjacent prior control" ? "Verified previous answer" : "Foreign answer"));
    }
    if (variant === "expanded history") {
      users.unshift("Earlier distinct request");
      assistants.unshift(done("Earlier answer"));
    }
    if (variant.startsWith("leading approval")) {
      if (variant === "leading approval single turn") { users.shift(); assistants.shift(); }
      if (variant === "leading approval forged prior") assistants[0] = done("Unverified answer");
      users.unshift("Allow once");
      assistants.unshift(done("Earlier approval answer"));
    }
    const details = users.map((content, i) => {
      if (variant.startsWith("leading approval") && i === 0) return { content, collapsed: false, approvalChoice: true };
      if (!decorated || (variant === "literal connector prefix" && i === 0)) return { content, collapsed: false };
      const prefix = variant === "wrong connector" && i === 0 ? "@Other Connector " : "@" + connector + " ";
      const body = prefix + (variant === "double prefix" && i === 0 ? prefix : "") + content
        + (variant === "extra suffix" && i === 0 ? " unverified suffix" : "");
      return { content: "Fixture screen-reader heading " + body, collapsed: false,
        ...(variant === "missing heading proof" && i === 0 ? {} : { recoveryContent: body }) };
    });
    const base = { ...pageSnapshot({ mode: "task", url, conversationId, users, assistants }),
      accountEmail, historyPaired: variant !== "unpaired", userMessageDetails: details };
    const shifted = { ...base,
      ...(variant === "foreign account" ? { accountEmail: "other@example.com" } : variant === "missing account" ? { accountEmail: undefined } : {}),
      ...(variant === "foreign route" ? { conversationId: "foreign-task", url: "https://gemini.google.com/app/foreign-task" } : {}),
    };
    const harness = providerHarness([base], 1, [], undefined, () => shifted);
    try {
      const archive = new FileTranscriptArchive({ directory });
      const turns = [
        { ...archived("older-turn", variant === "duplicate" || variant === "decorated duplicate" ? prompt : "Earlier distinct request", "Earlier answer"),
          ...(variant.includes("old steer") ? { steeringInputBytes: 10 } : {}) },
        { ...archived("prior-turn", prior, "Verified previous answer"),
          ...(variant.includes("adjacent prior control") ? { steeringInputBytes: 10 } : {}) },
        { ...archived(checkpoint.id, prompt), ...(steered ? { steeringInputBytes: Buffer.byteLength(instruction) } : {}) },
      ];
      const record = archive.save({ session: { ...archiveSession, usage: conversationUsage(turns) }, turns });
      expect(record.session.ownershipReceipt?.authors).toHaveLength(3);
      const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId, conversationUrl: url,
        expectedAccountFingerprint: accountFingerprint });
      try {
        harness.provider.restoreTurn(session, { ...checkpoint,
          ...(variant === "approval body" ? { approvalBodyFingerprint: new Bun.CryptoHasher("sha256").update(answer).digest("hex") } : {}) });
        const recovered = await harness.provider.observeTurn(session, checkpoint.id, true, variant === "missing receipt" ? undefined : record);
        if (variant === "verified" || variant === "steered" || variant === "old steer tail" || variant === "adjacent prior control" || variant === "prior controls missing" || variant === "decorated authors" || variant === "literal connector prefix" || variant === "leading approval choice" || variant === "expanded history") {
          expect(recovered).toMatchObject({ status: "completed", answer });
          expect(harness.provider.getTurnCheckpoint(session, checkpoint.id)).toMatchObject(checkpoint);
          expect(await harness.provider.observeTurn(session, checkpoint.id, true)).toMatchObject({ status: "running" });
          await expect(harness.provider.steerTask(session, checkpoint.id, "New instruction")).rejects.toMatchObject({
            failure: { submissionState: "not_submitted" },
          });
          expect(await harness.provider.cancelTurn(session, checkpoint.id)).toBe(false);
        } else {
          expect(recovered?.status).not.toBe("completed");
          expect(recovered?.answer).toBeUndefined();
        }
        expect(harness.typed).toEqual([]);
        expect(harness.pressed).toEqual([]);
        expect(harness.clicked).toEqual([]);
      } finally { await harness.provider.closeSession(session); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

test("Task completion controls must belong to the response, not its answer content or another turn", async () => {
  // Minimal in-memory DOM for the structural observer; no browser or profile.
  class E {
    parentElement: E | null = null;
    children: E[] = [];
    constructor(readonly tag: string, readonly attrs: Record<string, string> = {}, readonly ownText = "") {}
    get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join(""); }
    get id() { return this.attrs.id ?? ""; }
    getAttribute(name: string) { return this.attrs[name] ?? null; }
    append(child: E) { child.parentElement = this; this.children.push(child); return child; }
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this); this.parentElement = null; }
    get root(): E { return this.parentElement?.root ?? this; }
    get ownerDocument() { return { body: this.root, querySelectorAll: (selector: string) => this.root.querySelectorAll(selector) }; }
    descendants(): E[] { return this.children.flatMap(child => [child, ...child.descendants()]); }
    contains(other: E) { return this === other || this.descendants().includes(other); }
    matches(selector: string): boolean {
      return selector.split(",").some(value => {
        value = value.trim();
        if (value === ":disabled") return "disabled" in this.attrs;
        if (value.startsWith("[")) {
          const [, key, expected] = /^\[([^=\]]+)(?:="([^"]+)")?\]$/.exec(value) ?? [];
          return !!key && key in this.attrs && (expected === undefined || this.attrs[key] === expected);
        }
        const [tag, ...classes] = value.split(".");
        return (!tag || tag === this.tag) && classes.every(cls => (this.attrs.class ?? "").split(" ").includes(cls));
      });
    }
    querySelectorAll(selector: string) { return this.descendants().filter(child => child.matches(selector)); }
    closest(selector: string): E | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
    compareDocumentPosition(other: E) { const order = [this.root, ...this.root.descendants()]; return order.indexOf(other) > order.indexOf(this) ? 4 : 2; }
  }
  const element = (node: E) => node as unknown as Element;
  const run = (variant: string) => {
    const body = new E("body");
    const main = body.append(new E("main"));
    const user = main.append(new E("user-query"));
    const region = main.append(new E("section"));
    const response = region.append(new E("model-response", { id: "answer", ...(variant === "marker" ? { "data-state": "completed" } : {}) }));
    const responseBody = variant.startsWith("footer ") ? response.append(new E("div")).append(new E("response-container"))
      .append(new E("div", { class: "response-container" })) : response;
    const answer = responseBody.append(new E("message-content"));
    const prior = main.append(new E("model-response"));
    const card = response.append(new E("section"));
    const btn = (parent: E, label = "Copy", attrs: Record<string, string> = {}) =>
      parent.append(new E("button", { "aria-label": label, ...attrs }));
    const toolbar = (attrs: Record<string, string>) => region.append(new E("div", { role: "toolbar", ...attrs }));
    // The provider's observed role-less footer: wrappers and actual button
    // components, with Korean or arbitrary localized labels.
    const footerGroup = (parent: E, footer = true) => {
      const group = (footer ? parent.append(new E("div", { class: "response-container-footer" })) : parent)
        .append(new E("message-actions"));
      const row = group.append(new E("div")).append(new E("div"));
      const locale = variant === "footer other locale";
      btn(row.append(new E("thumb-up-button")).append(new E("gem-icon-button")), locale ? "Bien" : "대답이 마음에 들어요");
      if (variant !== "footer missing feedback") {
        btn(row.append(new E("thumb-down-button")).append(new E("gem-icon-button")), locale ? "Mal" : "대답이 마음에 들지 않아요");
      }
      btn(row.append(new E("copy-button")).append(new E("gem-icon-button")), locale ? "Copiar" : "복사",
        variant === "footer disabled" ? { "aria-disabled": "true" } : variant === "footer hidden" ? { hidden: "" } : {});
      return group;
    };
    if (variant.startsWith("footer ")) {
      switch (variant) {
        case "footer code": footerGroup(answer.append(new E("pre"))); break;
        case "footer approval": footerGroup(card.append(new E("response-container"))); break;
        case "footer foreign": footerGroup(prior.append(new E("response-container"))); break;
        case "footer nested foreign": footerGroup(responseBody.append(new E("model-response")).append(new E("response-container"))); break;
        case "footer no container": footerGroup(response); break;
        case "footer no footer": footerGroup(responseBody, false); break;
        case "footer before body": {
          footerGroup(responseBody);
          responseBody.children.reverse();
          break;
        }
        case "footer duplicate": footerGroup(responseBody); footerGroup(responseBody); break;
        default: footerGroup(responseBody); break;
      }
    }
    switch (variant) {
      case "inside": btn(response); break;
      case "scoped": btn(toolbar({ "aria-label": "Response actions" })); break;
      case "linked": btn(toolbar({ "aria-controls": "answer" })); break;
      case "unassociated": btn(toolbar({ "aria-label": "General actions" })); break;
      case "foreign": btn(prior, "Copy response"); break;
      case "shared": region.append(new E("model-response")); btn(toolbar({ "aria-label": "Response actions" })); break;
      case "hidden foreign": region.append(new E("model-response", { hidden: "" })); btn(toolbar({ "aria-label": "Response actions" })); break;
      case "duplicate id": prior.attrs.id = "answer"; btn(toolbar({ "aria-controls": "answer" })); break;
      case "ambiguous": btn(toolbar({ "aria-label": "Response actions" })); btn(toolbar({ "aria-label": "Response actions" })); break;
      case "code": btn(answer.append(new E("pre")), "Copy response"); break;
      case "copy code": btn(response, "Copy code"); break;
      case "unscoped copy": btn(response.append(new E("div"))); break;
      case "thought": btn(response.append(new E("thinking-overlay")), "Copy response"); break;
      case "approval": btn(card, "Copy response"); break;
      case "disabled": btn(response, "Copy response", { "aria-disabled": "true" }); break;
      case "hidden": btn(response, "Copy response", { hidden: "" }); break;
    }
    return observeTaskCompletion(element(response), [element(answer)], element(main), [element(user)],
      [element(response), element(prior)], undefined, [element(card)], () => true);
  };
  expect(run("marker")).toEqual({ marker: true, action: false, scopedAction: false });
  expect(run("inside")).toEqual({ marker: false, action: true, scopedAction: false });
  for (const variant of ["scoped", "linked"]) expect(run(variant)).toEqual({ marker: false, action: false, scopedAction: true });
  for (const variant of ["unassociated", "foreign", "shared", "hidden foreign", "duplicate id", "ambiguous",
    "code", "copy code", "unscoped copy", "thought", "approval", "disabled", "hidden"]) {
    expect(run(variant)).toEqual({ marker: false, action: false, scopedAction: false });
  }
  for (const variant of ["footer korean", "footer other locale"]) {
    expect(run(variant)).toEqual({ marker: false, action: true, scopedAction: false });
  }
  for (const variant of ["footer missing feedback", "footer disabled", "footer hidden", "footer code", "footer approval",
    "footer foreign", "footer nested foreign", "footer no container", "footer no footer", "footer before body", "footer duplicate"]) {
    expect(run(variant)).toEqual({ marker: false, action: false, scopedAction: false });
  }
  for (const variant of ["exact structure", "ordinary hidden text", "wrong parent", "duplicate heading", "missing line"]) {
    const copy = new E("user-query");
    const query = copy.append(new E("div", { class: variant === "wrong parent" ? "other" : "query-text" }));
    const classes = variant === "ordinary hidden text" ? "cdk-visually-hidden" : "cdk-visually-hidden screen-reader-user-query-label";
    query.append(new E("h5", { class: classes }, "Fixture heading"));
    if (variant === "duplicate heading") query.append(new E("h5", { class: classes }, "Another heading"));
    query.append(new E("p", { class: variant === "missing line" ? "other" : "query-text-line" }, "@Fixture Connector Fixture question"));
    const original = copy.textContent;
    expect(shiftedTaskAuthorContent(element(copy))).toBe(variant === "exact structure" ? "@Fixture Connector Fixture question" : undefined);
    if (variant !== "exact structure") expect(copy.textContent).toBe(original);
  }

  // Strict 1/1 Task observation: the exact eight-character fixture answer
  // is insufficient until the owned footer is observed. Activity and approval
  // still take precedence even with that footer.
  const card = { fingerprintSeed: "fixture-approval", deny: { count: 1 }, allow: { count: 1 },
    allowOnce: { count: 0 }, allowConversation: { count: 0 }, alwaysAllowCount: 0, unknownCount: 0 };
  for (const variant of ["missing", "active", "busy", "approval", "complete"] as const) {
    const answer = { text: "a1b2c3d4", complete: false, failed: false, busy: variant === "busy",
      taskCompletion: run(variant === "missing" ? "footer missing feedback" : "footer korean") };
    const snapshot = { ...pageSnapshot({ mode: "task", users: ["Fixture request"], assistants: [answer],
      generating: variant === "active" }), historyPaired: true, stopControlCount: variant === "active" ? 1 : 0,
      userMessageDetails: [{ content: "Fixture request", collapsed: false }] };
    const harness = providerHarness([snapshot], 1, variant === "approval"
      ? [{ cards: [card], activityFingerprint: "fixture", generating: false, answerLength: 8 }] : [], "off", () => snapshot);
    const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "conversation-1" });
    try {
      const id = "footer-fixture";
      harness.provider.restoreTurn(session, { id, prompt: "Fixture request", createdAt: new Date().toISOString(),
        baselineUserCount: 0, baselineAssistantCount: 0 });
      const observed = await harness.provider.observeTurn(session, id, true);
      if (variant === "complete") expect(observed).toMatchObject({ status: "completed", answer: "a1b2c3d4" });
      else {
        expect(observed?.status).toBe(variant === "approval" ? "waiting_approval" : "running");
        expect(observed?.answer).toBeUndefined();
      }
      expect(harness.clicked).toEqual([]);
      expect(harness.pressed).toEqual([]);
      expect(harness.typed).toEqual([]);
    } finally { await harness.provider.closeSession(session); }
  }
});

test("Task 11 to 10 history shift waits for explicit latest completion and logs only changes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-shifted-completion-"));
  const accountEmail = "fixture@example.com";
  const accountFingerprint = geminiAccountFingerprintFromEmail(accountEmail)!;
  const conversationId = "shifted-completion-fixture";
  const url = "https://gemini.google.com/app/" + conversationId;
  const now = new Date().toISOString();
  const archiveSession: DelegationSession = { id: "fixture", providerId: "gemini", mode: "task", profileSlot: 1,
    kind: "saved", ownership: "created", status: "ready", accountFingerprint, conversationId, conversationUrl: url, createdAt: now, updatedAt: now };
  const turns: DelegationTurn[] = Array.from({ length: 11 }, (_, i) => ({
    id: "fixture-" + i, sessionId: archiveSession.id, prompt: "Fixture question " + i,
    submissionState: "submitted", status: i === 10 ? "running" : "completed",
    ...(i === 10 ? {} : { answer: "Fixture answer " + i, completedAt: now }), createdAt: now, updatedAt: now,
  }));
  const latest = turns.at(-1)!;
  const done = (text: string, complete = true) => ({ text, complete, busy: false, failed: false });
  const users = turns.map(turn => turn.prompt);
  const full = { ...pageSnapshot({ mode: "task", url, conversationId, users,
    assistants: turns.map(turn => done(turn.answer ?? "", !!turn.answer)) }),
    accountEmail, historyPaired: true, userMessageDetails: users.map(content => ({ content, collapsed: false })) };
  const answer = "x".repeat(2090);
  const connector = "Fixture Connector";
  const shifted = { ...full, userMessages: users.slice(1), userMessageDetails: users.slice(1).map(content => ({
    content: "Fixture screen-reader heading @" + connector + " " + content, collapsed: false,
    recoveryContent: "@" + connector + " " + content,
  })),
    assistantMessages: [...turns.slice(1, -1).map(turn => done(turn.answer!, false)),
      { ...done(answer, false), taskCompletion: { marker: false, action: false, scopedAction: false } }] };
  const final = { ...shifted, assistantMessages: [...shifted.assistantMessages.slice(0, -1),
    { ...done(answer, false), taskCompletion: { marker: false, action: false, scopedAction: true } }] };
  let snapshot = full, waits = 0;
  const harness = providerHarness([full], 1, [], undefined, () => snapshot);
  harness.page.waitForDomMutation = async revision => { snapshot = ++waits === 1 ? shifted : final; return revision + 1; };
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini" && row.stage === "web_turn_task_completion_evidence") events.push(row); });
  try {
    const record = new FileTranscriptArchive({ directory }).save({ session: { ...archiveSession, usage: conversationUsage(turns) }, turns });
    const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId, conversationUrl: url,
      expectedAccountFingerprint: accountFingerprint });
    try {
      harness.provider.restoreTurn(session, { id: latest.id, prompt: latest.prompt, createdAt: now, baselineUserCount: 10, baselineAssistantCount: 10,
        selectedConnector: connector });
      const revision = await harness.provider.turnRevision(session, latest.id, record);
      expect(await harness.provider.turnRevision(session, latest.id, record)).toBe(revision);
      await harness.provider.waitForTurnChange(session, latest.id, revision, AbortSignal.timeout(1000), record);
      expect(waits).toBe(2);
      expect(await harness.provider.observeTurn(session, latest.id, true, record)).toMatchObject({ status: "completed", answer });
      expect(events.map(row => row.reason_class)).toEqual(["response_empty", "response_incomplete", "reconciled"]);
      expect(events[1]).toMatchObject({ phase: "shifted", recovery_record_known: true, history_paired: true, response_complete: false });
      expect(events[2]).toMatchObject({ completion_scoped_action: true, response_complete: true });
      expect(JSON.stringify(events)).not.toContain("Fixture question");
      expect(JSON.stringify(events)).not.toContain(answer);
      expect(harness.typed).toEqual([]);
      expect(harness.pressed).toEqual([]);
      expect(harness.clicked).toEqual([]);
    } finally { await harness.provider.closeSession(session); }
  } finally { stop?.(); rmSync(directory, { recursive: true, force: true }); }
});

test("shifted Task recovery matches collapsed prompts whose full body lives in hiddenContents and rejects altered hidden text", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-shifted-hidden-"));
  const now = new Date().toISOString();
  const url = "https://gemini.google.com/app/shifted-hidden-1";
  const conversationId = "shifted-hidden-1";
  const accountEmail = "owner@example.com";
  const accountFingerprint = geminiAccountFingerprintFromEmail(accountEmail)!;
  const archiveSession = {
    id: "00000000-0000-4000-8000-000000000211", providerId: "gemini" as const, mode: "task" as const, profileSlot: 1,
    status: "ready" as const, kind: "saved" as const, ownership: "created" as const, conversationId, conversationUrl: url,
    accountFingerprint, createdAt: now, updatedAt: now,
  };
  const turns: DelegationTurn[] = Array.from({ length: 11 }, (_, i) => ({
    id: "fixture-hidden-" + i, sessionId: archiveSession.id, prompt: "Long collapsed prompt body " + i + " " + "z".repeat(80),
    submissionState: "submitted", status: i === 10 ? "running" : "completed",
    ...(i === 10 ? {} : { answer: "Fixture answer " + i, completedAt: now }), createdAt: now, updatedAt: now,
  }));
  const latest = turns.at(-1)!;
  const done = (text: string, complete = true) => ({ text, complete, busy: false, failed: false });
  const users = turns.map(turn => turn.prompt);
  const answer = "Recovered shifted answer after collapsed prompts";
  const connector = "Fixture Connector";
  const shifted = {
    ...pageSnapshot({ mode: "task", url, conversationId, users: users.slice(1).map((_, i) => "Preview " + i),
      assistants: turns.slice(1).map(turn => done(turn.answer ?? answer, false)) }),
    accountEmail, historyPaired: true,
    userMessageDetails: users.slice(1).map((content, i) => ({
      content: "Preview " + i, collapsed: true, hiddenContents: ["@" + connector + " " + content],
    })),
    assistantMessages: [...turns.slice(1, -1).map(turn => done(turn.answer!, false)),
      { ...done(answer, false), taskCompletion: { marker: false, action: false, scopedAction: true } }],
  };
  const altered = {
    ...shifted,
    userMessageDetails: shifted.userMessageDetails.map((detail, i) => i === 0
      ? { ...detail, hiddenContents: ["@" + connector + " Altered prompt"] } : detail),
  };
  try {
    const record = new FileTranscriptArchive({ directory }).save({ session: { ...archiveSession, usage: conversationUsage(turns) }, turns });
    for (const [snapshot, expectedStatus] of [[shifted, "completed"], [altered, "running"]] as const) {
      const harness = providerHarness([snapshot], 1, [], undefined, () => snapshot);
      const session = await harness.provider.openSession({ mode: "task", profileSlot: 1, conversationId, conversationUrl: url, expectedAccountFingerprint: accountFingerprint });
      try {
        harness.provider.restoreTurn(session, { id: latest.id, prompt: latest.prompt, createdAt: now, baselineUserCount: 10, baselineAssistantCount: 10, selectedConnector: connector });
        const observed = await harness.provider.observeTurn(session, latest.id, true, record);
        expect(observed?.status).toBe(expectedStatus);
        if (expectedStatus === "completed") expect(observed?.answer).toBe(answer);
      } finally { await harness.provider.closeSession(session); }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("cancelTurn verifies owned conversation history before clicking and on confirmation", async () => {
  const url = "https://gemini.google.com/app/cancel-23";
  const point = { x: 42, y: 58 };
  const baseRunning = {
    ...pageSnapshot({
      mode: "task", url, conversationId: "cancel-23",
      users: ["Earlier turn", "Secret owned prompt"], generating: true,
    }),
    accountEmail: "owner@example.com",
    stopControlCount: 1,
    stopControlPoint: point,
  };
  const stopped = { ...baseRunning, generating: false, stopControlCount: 0, stopControlPoint: undefined };
  const checkpoint = {
    id: "00000000-0000-4000-8000-000000000025",
    prompt: "Secret owned prompt",
    createdAt: new Date().toISOString(),
    baselineUserCount: 1,
    baselineAssistantCount: 1,
  };

  // 1. Normal owned turn: clicks Stop after revalidation and confirms cancellation.
  const ok = providerHarness([baseRunning, baseRunning, baseRunning, stopped]);
  const okSession = await ok.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "cancel-23", conversationUrl: url });
  ok.provider.restoreTurn(okSession, checkpoint);
  expect(await ok.provider.cancelTurn(okSession, checkpoint.id)).toBe(true);
  expect(ok.clicked).toEqual([point]);
  await ok.provider.closeSession(okSession);

  // 2. Unowned conversation, wrong account, or external user tail refuses to click Stop.
  const blockedCases = [
    { ...baseRunning, url: "https://gemini.google.com/app/other", conversationId: "other" },
    { ...baseRunning, accountEmail: "other@example.com" },
    { ...baseRunning, userMessages: ["Earlier turn", "Secret owned prompt", "External user message"] },
    { ...baseRunning, userMessages: ["Secret owned prompt"] },
    { ...baseRunning, loginRequired: true },
  ];
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
  try {
    for (const bad of blockedCases) {
      const blocked = providerHarness([baseRunning, bad]);
      const session = await blocked.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "cancel-23", conversationUrl: url });
      blocked.provider.restoreTurn(session, checkpoint);
      expect(await blocked.provider.cancelTurn(session, checkpoint.id)).toBe(false);
      expect(blocked.clicked).toEqual([]);
      await blocked.provider.closeSession(session);
    }
    expect(events.filter(row => row.stage === "web_cancel_unavailable" && row.owns_turn === false).length).toBe(blockedCases.length);
    expect(JSON.stringify(events)).not.toContain("Secret owned prompt");
    expect(JSON.stringify(events)).not.toContain("External user message");
  } finally { stop?.(); }

  // 3. Ownership lost right before click (revalidation) prevents clicking Stop.
  const moved = providerHarness([baseRunning, baseRunning, { ...baseRunning, conversationId: "other", url: "https://gemini.google.com/app/other" }]);
  const movedSession = await moved.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "cancel-23", conversationUrl: url });
  moved.provider.restoreTurn(movedSession, checkpoint);
  expect(await moved.provider.cancelTurn(movedSession, checkpoint.id)).toBe(false);
  expect(moved.clicked).toEqual([]);
  await moved.provider.closeSession(movedSession);

  // 4. Ownership lost after clicking Stop must not falsely confirm cancellation.
  const drifted = providerHarness([baseRunning, baseRunning, baseRunning, { ...stopped, conversationId: "other", url: "https://gemini.google.com/app/other" }]);
  const driftedSession = await drifted.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "cancel-23", conversationUrl: url });
  drifted.provider.restoreTurn(driftedSession, checkpoint);
  expect(await drifted.provider.cancelTurn(driftedSession, checkpoint.id)).toBe(false);
  expect(drifted.clicked).toEqual([point]);
  await drifted.provider.closeSession(driftedSession);
});

test("classifyGeminiSurfaceOrigin distinguishes transient unobserved URLs from genuinely foreign origins", () => {
  expect(classifyGeminiSurfaceOrigin("https://gemini.google.com/app/abc")).toEqual({
    kind: "valid", origin: "https://gemini.google.com", surface: "gemini",
  });
  expect(classifyGeminiSurfaceOrigin(undefined)).toEqual({
    kind: "transient", reason: "url_missing", surface: "unknown",
  });
  expect(classifyGeminiSurfaceOrigin("")).toEqual({
    kind: "transient", reason: "url_missing", surface: "unknown",
  });
  expect(classifyGeminiSurfaceOrigin("about:blank")).toEqual({
    kind: "transient", reason: "url_blank", surface: "unknown",
  });
  expect(classifyGeminiSurfaceOrigin("not a url")).toEqual({
    kind: "transient", reason: "url_invalid", surface: "unknown",
  });
  expect(classifyGeminiSurfaceOrigin("chrome://newtab")).toEqual({
    kind: "transient", reason: "url_non_http", surface: "unknown",
  });
  expect(classifyGeminiSurfaceOrigin("https://accounts.google.com/signin?email=secret@example.com")).toEqual({
    kind: "foreign", observedOrigin: "https://accounts.google.com", surface: "sign_in",
  });
  expect(classifyGeminiSurfaceOrigin("https://consent.google.com/ml?continue=secret")).toEqual({
    kind: "foreign", observedOrigin: "https://consent.google.com", surface: "consent",
  });
  expect(classifyGeminiSurfaceOrigin("https://evil.example/app?token=123")).toEqual({
    kind: "foreign", observedOrigin: "https://evil.example", surface: "foreign",
  });
  expect(classifyGeminiSurfaceOrigin("http://gemini.google.com/app")).toEqual({
    kind: "foreign", observedOrigin: "http://gemini.google.com", surface: "foreign",
  });
  expect(classifyGeminiSurfaceOrigin("https://user:pass@gemini.google.com/app")).toEqual({
    kind: "foreign", observedOrigin: "https://gemini.google.com", surface: "foreign",
  });
  expect(classifyGeminiSurfaceOrigin("https://www.google.com/sorry/index?continue=https://gemini.google.com/app&q=secret")).toEqual({
    kind: "foreign", observedOrigin: "https://www.google.com", surface: "verification",
  });
  expect(classifyGeminiSurfaceOrigin("https://www.google.com/sorry")).toEqual({
    kind: "foreign", observedOrigin: "https://www.google.com", surface: "verification",
  });
  expect(classifyGeminiSurfaceOrigin("https://www.google.com/")).toEqual({
    kind: "foreign", observedOrigin: "https://www.google.com", surface: "foreign",
  });
  expect(classifyGeminiSurfaceOrigin("https://www.google.com/search?q=gemini")).toEqual({
    kind: "foreign", observedOrigin: "https://www.google.com", surface: "foreign",
  });
  expect(classifyGeminiSurfaceOrigin("https://www.google.com/sorry-other")).toEqual({
    kind: "foreign", observedOrigin: "https://www.google.com", surface: "foreign",
  });
  expect(classifyGeminiSurfaceOrigin("http://www.google.com/sorry/index")).toEqual({
    kind: "foreign", observedOrigin: "http://www.google.com", surface: "foreign",
  });
  expect(classifyGeminiSurfaceOrigin("https://www.google.com:8443/sorry/index")).toEqual({
    kind: "foreign", observedOrigin: "https://www.google.com:8443", surface: "foreign",
  });
  expect(classifyGeminiSurfaceOrigin("https://user:pass@www.google.com/sorry/index")).toEqual({
    kind: "foreign", observedOrigin: "https://www.google.com", surface: "foreign",
  });
});

test("openSession waits through transient blank URL before settling on Gemini and rejects foreign sign-in with sanitized origin", async () => {
  const transient = providerHarness([
    { ...pageSnapshot({ url: "about:blank", mode: "task" }), composerCount: 0, composerEditable: false },
    pageSnapshot({ url: "https://gemini.google.com/", mode: "task" }),
  ]);
  const session = await transient.provider.openSession({ mode: "task", profileSlot: 1 });
  expect(session.providerId).toBe("gemini");
  await transient.provider.closeSession(session);

  const foreign = providerHarness([
    pageSnapshot({ url: "https://accounts.google.com/v3/signin/identifier?Email=secret@example.com", mode: "task" }),
  ]);
  await expect(foreign.provider.openSession({ mode: "task", profileSlot: 1 }))
    .rejects.toThrow("Google login is required in the Gemini browser profile (https://accounts.google.com)");
});

test("openSession classifies verified Google /sorry challenge as not_submitted authentication_required with inspect guidance and payload-free diagnostics", async () => {
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(event => { events.push(event); });
  try {
    const challenge = providerHarness([
      pageSnapshot({ url: "https://www.google.com/sorry/index?continue=https://gemini.google.com/app&q=secret_token", mode: "task" }),
    ]);
    let caught: unknown;
    try {
      await challenge.provider.openSession({ mode: "task", profileSlot: 1 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DelegationProviderFailureError);
    const failureError = caught as DelegationProviderFailureError;
    expect(failureError.failure).toMatchObject({ code: "authentication_required", submissionState: "not_submitted" });
    const nextAction = webAskNextAction(failureError.failure.code, failureError.failure.submissionState);
    expect(nextAction).toBe("correct_target");
    expect(formatWebAskFailureMessage(failureError.message, failureError.failure.submissionState, nextAction))
      .toContain("tela web inspect --provider gemini --slot 1");
    expect(failureError.message).not.toContain("secret_token");
    expect(failureError.message).not.toContain("/sorry");
    const conflict = events.find(event => event.stage === "web_conversation_preparation_conflict");
    expect(conflict).toBeDefined();
    const projected = conflict ? structuralDiagnosticEvent(conflict) : undefined;
    expect(projected?.stage).toBe("web_conversation_preparation_conflict");
    expect(projected).toMatchObject({
      mode: "task",
      reason_class: "verification_origin",
    });
    expect(JSON.stringify(projected)).not.toContain("secret_token");
    expect(JSON.stringify(projected)).not.toContain("/sorry");
  } finally {
    stop?.();
  }
});

test("openSession includes inspect guidance when Gemini opens a foreign non-verification origin", async () => {
  const foreign = providerHarness([
    pageSnapshot({ url: "https://www.google.com/", mode: "task" }),
  ]);
  await expect(foreign.provider.openSession({ mode: "task", profileSlot: 1 }))
    .rejects.toThrow("Gemini opened a different provider origin (https://www.google.com, surface: foreign). Run `tela web inspect --provider gemini --slot 1` to inspect the browser profile before retrying.");
});

test("settled unproven Task does not promote 0/0->1/1 mismatch, wakes turnRevision, and recovers on matching resume", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-stale-observer-"));
  const now = new Date().toISOString();
  const conversationId = "stale-observer-1";
  const url = new URL("app/" + conversationId, GEMINI_WEB_ENTRYPOINT).href;
  const accountEmail = "owner@example.com";
  const accountFingerprint = geminiAccountFingerprintFromEmail(accountEmail)!;
  const turnId = "00000000-0000-4000-8000-000000000301";
  const prompt = "Original task prompt";
  const answer = "Verified final answer";
  const archiveSession: DelegationSession = {
    id: "00000000-0000-4000-8000-000000000300", providerId: "gemini", mode: "task", profileSlot: 1,
    status: "ready", kind: "saved", ownership: "created", conversationId, conversationUrl: url,
    accountFingerprint, createdAt: now, updatedAt: now,
  };
  const turns: DelegationTurn[] = [{
    id: turnId, sessionId: archiveSession.id, prompt, submissionState: "submitted", status: "running",
    createdAt: now, updatedAt: now,
  }];
  const record = new FileTranscriptArchive({ directory }).save({
    session: { ...archiveSession, usage: conversationUsage(turns) }, turns,
  });
  const emptyGenerating = {
    ...pageSnapshot({ mode: "task", url, conversationId, users: [], assistants: [], generating: true }),
    accountEmail, historyPaired: true, stopControlCount: 1, userMessageDetails: [] as { content: string; collapsed: boolean }[],
  };
  const emptySettled = { ...emptyGenerating, generating: false, stopControlCount: 0 };
  const mismatchedOneToOne = {
    ...pageSnapshot({
      mode: "task", url, conversationId,
      users: ["Unrelated prompt"],
      assistants: [{ text: "Unrelated answer", complete: true, busy: false, failed: false }],
      generating: false,
    }),
    accountEmail, historyPaired: true, stopControlCount: 0,
    userMessageDetails: [{ content: "Unrelated prompt", collapsed: false }],
  };
  const matchingCompleted = {
    ...pageSnapshot({
      mode: "task", url, conversationId,
      users: [prompt],
      assistants: [{ text: answer, complete: true, busy: false, failed: false }],
      generating: false,
    }),
    assistantMessages: [{ text: answer, complete: true, busy: false, failed: false, taskCompletion: { marker: true, action: false, scopedAction: false } }],
    accountEmail, historyPaired: true, stopControlCount: 0,
    userMessageDetails: [{ content: prompt, collapsed: false }],
  };
  let current: typeof emptyGenerating | typeof matchingCompleted = emptyGenerating;
  const harness = providerHarness([emptyGenerating], 1, [], undefined, () => current);
  try {
    const session = await harness.provider.openSession({
      mode: "task", profileSlot: 1, conversationId, conversationUrl: url, expectedAccountFingerprint: accountFingerprint, minimumHistory: { userCount: 0, assistantCount: 0 },
    });
    try {
      harness.provider.restoreTurn(session, { id: turnId, prompt, createdAt: now, baselineUserCount: 0, baselineAssistantCount: 0 });
      // 1) While generating=true on 0/0, keep observing (no unconfirmedReason).
      expect(await harness.provider.observeTurn(session, turnId, false, record)).toMatchObject({ status: "running", submissionState: "submitted" });
      expect(harness.provider.getObservationUnconfirmedReason(session, turnId)).toBeUndefined();
      const generatingRev = await harness.provider.turnRevision(session, turnId, record);

      // 2) Once generating=false on 0/0, keep status=running (never guess completed/failed), record history_shape, and wake turnRevision.
      current = emptySettled;
      expect(await harness.provider.observeTurn(session, turnId, false, record)).toMatchObject({ status: "running", submissionState: "submitted" });
      expect(harness.provider.getObservationUnconfirmedReason(session, turnId)).toBeUndefined();
      const settledRev = await harness.provider.turnRevision(session, turnId, record);
      expect(settledRev).not.toBe(generatingRev);

      // A generating rerender restarts confirmation; only a sustained settled state is reported.
      setSystemTime(Date.now() + 29_000);
      current = emptyGenerating;
      await harness.provider.observeTurn(session, turnId, false, record);
      current = emptySettled;
      await harness.provider.observeTurn(session, turnId, false, record);
      setSystemTime(Date.now() + 29_000);
      await harness.provider.observeTurn(session, turnId, false, record);
      expect(harness.provider.getObservationUnconfirmedReason(session, turnId)).toBeUndefined();
      setSystemTime(Date.now() + 2_000);
      expect(await harness.provider.turnRevision(session, turnId, record)).not.toBe(settledRev);
      // The confirmation deadline returns the wait without any DOM change.
      await harness.provider.waitForTurnChange(session, turnId, settledRev, undefined, record);
      expect(harness.provider.getObservationUnconfirmedReason(session, turnId)).toBe("history_shape");

      // 3) 0/0 -> 1/1 with mismatched prompt must NOT promote to completed.
      current = mismatchedOneToOne;
      expect(await harness.provider.observeTurn(session, turnId, true, record)).toMatchObject({ status: "running", submissionState: "submitted" });
      expect(harness.provider.getObservationUnconfirmedReason(session, turnId)).toBe("history_shape");

      // 4) Read-only resume once matching prompt and completed response appear recovers the answer.
      current = matchingCompleted;
      expect(await harness.provider.observeTurn(session, turnId, true, record)).toMatchObject({ status: "completed", answer });
      expect(harness.provider.getObservationUnconfirmedReason(session, turnId)).toBeUndefined();
      expect(harness.typed).toEqual([]);
      expect(harness.pressed).toEqual([]);
      expect(harness.clicked).toEqual([]);
    } finally { await harness.provider.closeSession(session); }
  } finally { setSystemTime(); rmSync(directory, { recursive: true, force: true }); }
});

test("live Task steering succeeds on third steer when earlier prompt is collapsed in DOM, and rejects mismatched conversationId or inactive turn", async () => {
  const url = "https://gemini.google.com/app/live-steer-collapsed";
  const initialReady = pageSnapshot({ mode: "task", url, conversationId: "live-steer-collapsed", users: [], assistants: [], generating: false });
  const afterInitial = pageSnapshot({ mode: "task", url, conversationId: "live-steer-collapsed", users: ["Original prompt"], assistants: [{ text: "", complete: false, failed: false, busy: true }], generating: true });
  const afterSteer1 = pageSnapshot({ mode: "task", url, conversationId: "live-steer-collapsed", users: ["Original prompt", "Steer 1"], assistants: [{ text: "", complete: false, failed: false, busy: true }], generating: true });
  const afterSteer2 = pageSnapshot({ mode: "task", url, conversationId: "live-steer-collapsed", users: ["Original prompt", "Steer 1", "Steer 2"], assistants: [{ text: "", complete: false, failed: false, busy: true }], generating: true });
  // Third steer observes earlier prompt collapsed with 0 shared text while generating=true on the same conversationId.
  const collapsedBeforeSteer3 = {
    ...pageSnapshot({ mode: "task", url, conversationId: "live-steer-collapsed", users: ["", "Steer 1", "Steer 2"], assistants: [{ text: "", complete: false, failed: false, busy: true }], generating: true }),
    userMessageDetails: [
      { content: "", collapsed: true },
      { content: "Steer 1", collapsed: false },
      { content: "Steer 2", collapsed: false },
    ],
  };
  const collapsedAfterSteer3 = {
    ...pageSnapshot({ mode: "task", url, conversationId: "live-steer-collapsed", users: ["", "Steer 1", "Steer 2", "Steer 3"], assistants: [{ text: "", complete: false, failed: false, busy: true }], generating: true }),
    userMessageDetails: [
      { content: "", collapsed: true },
      { content: "Steer 1", collapsed: false },
      { content: "Steer 2", collapsed: false },
      { content: "Steer 3", collapsed: false },
    ],
  };
  const afterSecondTurn = pageSnapshot({
    mode: "task", url, conversationId: "live-steer-collapsed",
    users: ["", "Steer 1", "Steer 2", "Steer 3", "Follow-up turn"],
    assistants: [{ text: "Done", complete: true, failed: false, busy: false }, { text: "", complete: false, failed: false, busy: true }],
    generating: true,
  });
  let current = initialReady;
  let typedAtLastPress = 0;
  const harness = providerHarness([initialReady], 1, [], undefined, () => {
    if (harness.pressed.length === 1 && current === initialReady) { current = afterInitial; typedAtLastPress = harness.typed.length; }
    else if (harness.pressed.length === 2 && current === afterInitial) { current = afterSteer1; typedAtLastPress = harness.typed.length; }
    else if (harness.pressed.length === 3 && current === afterSteer1) { current = afterSteer2; typedAtLastPress = harness.typed.length; }
    else if (harness.pressed.length === 4 && current === collapsedBeforeSteer3) { current = collapsedAfterSteer3; typedAtLastPress = harness.typed.length; }
    else if (harness.pressed.length === 5) { current = afterSecondTurn; typedAtLastPress = harness.typed.length; }
    const composerText = harness.typed.length > typedAtLastPress ? harness.typed.at(-1)! : "";
    return { ...current, composerText, composerFocused: true };
  });
  const session = await harness.provider.openSession({ mode: "task", profileSlot: 1 });
  try {
    const turn = await harness.provider.submitTurn(session, { prompt: "Original prompt" });
    await harness.provider.steerTask(session, turn.id, "Steer 1");
    await harness.provider.steerTask(session, turn.id, "Steer 2");
    current = collapsedBeforeSteer3;
    await harness.provider.steerTask(session, turn.id, "Steer 3");
    expect(harness.typed).toContain("Steer 3");

    // Steering an older (inactive) turn after a new turn is submitted must be rejected without typing.
    current = { ...collapsedAfterSteer3, generating: false };
    const turn2 = await harness.provider.submitTurn(session, { prompt: "Follow-up turn" });
    expect(turn2.id).not.toBe(turn.id);
    current = afterSecondTurn;
    const typedBefore = harness.typed.length;
    await expect(harness.provider.steerTask(session, turn.id, "Stale steer")).rejects.toMatchObject({
      message: "Gemini Task steering requires the original owned conversation history",
      failure: { submissionState: "not_submitted" },
    });
    expect(harness.typed).not.toContain("Stale steer");
    expect(harness.typed.length).toBe(typedBefore);
  } finally {
    await harness.provider.closeSession(session);
  }
});
