import { expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { diagnosticContext, diagnosticFingerprint, emitDiagnosticEvent, isCliRefusalError, observeDiagnosticEvents, readDiagnosticTail, type StructuralDiagnosticEvent } from "@tela/core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { ComposerDraftStore, ControlledBrowserHost, BROWSER_PAGE_AUTOMATION, createComposerDraftOwner,
  type BrowserPageAutomation, type BrowserSurfaceLease } from "@tela/browser-host";
import { WebAskRefusal, classifyDelegationFailure, DelegationProviderFailureError, FileTranscriptArchive, parseWebDelegationConfig, readWebDelegationConfig, type DelegationSession,
  type DelegationTurn, type WebDelegationProvider } from "@tela/web-delegation-core";
import { GeminiTaskAdapter, historyConversationFingerprint, type GeminiTask, type GeminiTaskProvider } from "@tela/provider-gemini-web";
import { brokerRequestFingerprint, invokeProfileBroker, serveProfileBroker, waitForWebCapacityIdle, webCapacity, type BrokerRequest, type ProfileScope } from "./web-broker";
import { jobHost, ProfileInputGate, serializeWebPreparation, resolveWebProfile, type WebRuntimeRequest } from "./web-runtime";
import { runWebCommand, type WebAskCommandResult } from "./web-command";
import { withWebInspectionHint } from "./web-inspect";
import { webInspectionUrl } from "./web-inspection-window";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function profileFixture() {
  const root = mkdtempSync(join(tmpdir(), "tela-broker-fixture-"));
  const previous = process.env.TELA_PROFILE_ROOT;
  process.env.TELA_PROFILE_ROOT = root;
  return { root, cleanup() {
    if (previous === undefined) delete process.env.TELA_PROFILE_ROOT; else process.env.TELA_PROFILE_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  } };
}
const now = () => new Date().toISOString();
const enabledWebConfig = (extra: Record<string, unknown> = {}) => {
  const extraProviders = (extra.providers as Record<string, Record<string, unknown>> | undefined) ?? {};
  return parseWebDelegationConfig({
    ...extra,
    providers: { gemini: { enabled: true, ...(extraProviders.gemini ?? {}) }, "ai-studio": { enabled: true, ...(extraProviders["ai-studio"] ?? {}) } },
  });
};

function seedCleanupChat(archive: FileTranscriptArchive, n: number, profileSlot = 1) {
  const at = new Date(Date.now() - (3 + n) * 86400000).toISOString();
  const conversationId = "00000000-1111-2222-3333-" + n.toString().padStart(12, "0");
  const session: DelegationSession = { id: "cleanup-" + n, providerId: "gemini", profileSlot, mode: "chat", status: "ready", kind: "saved", ownership: "created",
    accountFingerprint: "a".repeat(64), conversationId, createdAt: at, updatedAt: at, lastActivityAt: at };
  return archive.save({ session, turns: [{ id: "first", sessionId: session.id, prompt: "question", answer: "answer",
    status: "completed", submissionState: "submitted", createdAt: at, updatedAt: at, completedAt: at }] });
}

test("cleanup owns the entire selected profile until remote verification and archive release finish", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const at = new Date(Date.now() - 8 * 86400000).toISOString();
  const conversationId = "00000000-1111-2222-3333-444444444444";
  const session: DelegationSession = { id: "owned", ...scope, mode: "chat", status: "ready", kind: "saved", ownership: "created",
    accountFingerprint: "a".repeat(64), conversationId, createdAt: at, updatedAt: at };
  archive.save({ session, turns: [{ id: "first", sessionId: session.id, prompt: "question", answer: "answer",
    status: "completed", submissionState: "submitted", createdAt: at, updatedAt: at, completedAt: at }] });
  const entered = deferred(), finish = deferred();
  const config = () => enabledWebConfig();
  const broker = await serveProfileBroker({ scope, archive, config, idleMilliseconds: 1000,
    runtime: () => async () => ({ provider: {
      id: "gemini", async getCapabilities() { throw Error("no model discovery"); },
      async openSession() { throw Error("no regular session"); }, async submitTurn() { throw Error("never submit"); },
      async observeTurn() { return undefined; }, async closeSession() {},
      async cleanupConversation(record, stillCurrent) {
        expect(record.session.id).toBe(session.id); expect(stillCurrent()).toBe(true);
        entered.resolve(); await finish.promise; return "deleted";
      },
    }, async close() {} }), close: async () => {} });
  const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, async () => { throw Error("unexpected broker start"); });
  const cleanup = invoke({ kind: "cleanup", request: scope });
  try {
    await entered.promise;
    expect(await invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "blocked" } })).toMatchObject({ error: "cleanup_active" });
    expect(await invoke({ kind: "inspect", request: scope })).toMatchObject({ error: "cleanup_active" });
    expect(await invoke({ kind: "cleanup", request: scope })).toMatchObject({ error: "cleanup_active" });
    expect((await webCapacity(config(), "gemini")).find(row => row.profileSlot === 1)).toMatchObject({ free: 0, cleanupActive: true });
    finish.resolve();
    expect(await cleanup).toMatchObject({ results: [{ sessionId: session.id, status: "deleted" }] });
    expect(archive.read(session.id)).toMatchObject({ session: { status: "closed", remoteDeletedAt: expect.any(String) }, turns: [{ prompt: "question", answer: "answer" }] });
  } finally { finish.resolve(); await Promise.allSettled([cleanup]); await broker.close(); f.cleanup(); }
});

test("automatic cleanup coalesces asks at idle retirement, waits for inspection, caps attempts and cannot alter ask results", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  for (let n = 1; n <= 7; n++) seedCleanupChat(archive, n);
  seedCleanupChat(archive, 8, 2);
  const started = [deferred(), deferred()], finish = [deferred(), deferred()];
  const enteredCleanup = deferred(), finishCleanup = deferred(), inspectionClosed = deferred();
  const attempted: string[] = [];
  let activeAsks = 0, inspectionOpen = false;
  const config = () => enabledWebConfig();
  const broker = await serveProfileBroker({ scope, archive, config, idleMilliseconds: 500,
    inspect: () => {
      inspectionOpen = true;
      return { ready: Promise.resolve(), closed: inspectionClosed.promise.then(() => { inspectionOpen = false; }), close: inspectionClosed.resolve };
    },
    runtime: () => async () => {
      let opened = false, turn: DelegationTurn;
      const provider: WebDelegationProvider = {
        id: "gemini", async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          opened = true; activeAsks++;
          return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", conversationId: randomUUID(), createdAt: now(), updatedAt: now() };
        },
        async submitTurn(session, input) {
          const i = Number(input.prompt);
          started[i]!.resolve(); await finish[i]!.promise;
          return turn = { id: randomUUID(), sessionId: session.id, prompt: input.prompt, answer: "answer " + i,
            status: "completed", submissionState: "submitted", createdAt: now(), updatedAt: now(), completedAt: now() };
        },
        async observeTurn() { return turn; }, async closeSession() {},
        async cleanupConversation(record, stillCurrent) {
          expect(activeAsks).toBe(0); expect(inspectionOpen).toBe(false); expect(stillCurrent()).toBe(true);
          attempted.push(record.session.id);
          if (attempted.length === 1) { enteredCleanup.resolve(); await finishCleanup.promise; }
          if (attempted.length === 2) throw Error("fixture cleanup failure");
          return "deleted";
        },
      };
      return { provider, async close() { if (opened) activeAsks--; } };
    }, close: async () => {} });
  const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, async () => { throw Error("unexpected broker start"); });
  const first = invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "0" } });
  let second: Promise<unknown> | undefined;
  try {
    await started[0]!.promise;
    second = invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "1" } });
    await started[1]!.promise;
    finish[0]!.resolve();
    expect(await first).toMatchObject({ turn: { status: "completed", answer: "answer 0" } });
    expect(attempted).toEqual([]);
    expect(await invoke({ kind: "cleanup", request: scope })).toMatchObject({ error: "delegation_active" });
    finish[1]!.resolve();
    expect(await second).toMatchObject({ turn: { status: "completed", answer: "answer 1" } });
    expect(await invoke({ kind: "inspect", request: scope })).toMatchObject({ status: "inspect_open" });
    expect(await invoke({ kind: "cleanup", request: scope })).toMatchObject({ error: "inspect_active" });
    expect(attempted).toEqual([]);
    inspectionClosed.resolve();
    await enteredCleanup.promise;
    expect(await invoke({ kind: "inspect", request: scope })).toMatchObject({ error: "cleanup_active" });
    expect(await invoke({ kind: "cleanup", request: scope })).toMatchObject({ error: "cleanup_active" });
    finishCleanup.resolve();
    await broker.closed;
    expect(attempted).toEqual([7, 6, 5, 4, 3].map(n => "cleanup-" + n));
    expect(archive.read("cleanup-7")?.session.remoteDeletedAt).toBeDefined();
    for (const n of [1, 2, 6, 8]) expect(archive.read("cleanup-" + n)?.session.remoteDeletedAt).toBeUndefined();
  } finally {
    finish.forEach(item => item.resolve()); inspectionClosed.resolve(); finishCleanup.resolve();
    await Promise.allSettled([first, ...(second ? [second] : [])]); await broker.close(); f.cleanup();
  }
}, 10000);

test("incoming ask preempts automatic cleanup on the same broker without recording unproven failure and reschedules cleanup", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  seedCleanupChat(archive, 1);
  const enteredCleanup = deferred();
  let cleanupCalls = 0;
  let deleteDispatched = false;
  let brokerCloses = 0;
  const config = () => enabledWebConfig();
  const broker = await serveProfileBroker({
    scope, archive, config, idleMilliseconds: 150,
    runtime: () => async () => {
      let turn: DelegationTurn;
      const provider: WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", conversationId: randomUUID(), createdAt: now(), updatedAt: now() };
        },
        async submitTurn(session, input) {
          return turn = { id: randomUUID(), sessionId: session.id, prompt: input.prompt, answer: "reply " + input.prompt,
            status: "completed", submissionState: "submitted", createdAt: now(), updatedAt: now(), completedAt: now() };
        },
        async observeTurn() { return turn; },
        async closeSession() {},
        async cleanupConversation(_record, _stillCurrent, signal) {
          cleanupCalls++;
          if (cleanupCalls === 1) {
            // Simulate delete confirm already dispatched, then aborted before verify_reopen finishes.
            deleteDispatched = true;
            enteredCleanup.resolve();
            await new Promise<void>(resolve => {
              if (signal?.aborted) { resolve(); return; }
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            return "unproven";
          }
          // Subsequent cleanup verifies already_missing without re-clicking delete.
          return deleteDispatched ? "already_missing" : "deleted";
        },
      };
      return { provider, async close() {} };
    },
    close: async () => { brokerCloses++; },
  });
  const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, async () => { throw Error("unexpected broker start"); });
  try {
    // Trigger initial ask so autoCleanupPending is set and idle retirement starts automaticCleanup.
    expect(await invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "first" } })).toMatchObject({ turn: { status: "completed", answer: "reply first" } });
    await enteredCleanup.promise;
    // Incoming ask preempts automaticCleanup on the same broker without closing it.
    const preemptingAsk = await invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "urgent" } });
    expect(preemptingAsk).toMatchObject({ turn: { status: "completed", answer: "reply urgent" } });
    expect(brokerCloses).toBe(0);
    // Interrupted conversation must not have unproven deferral recorded.
    expect(archive.read("cleanup-1")?.session.remoteCleanup).toBeUndefined();
    // After the new ask finishes, idle retirement runs cleanup again and confirms already_missing.
    await broker.closed;
    expect(cleanupCalls).toBe(2);
    expect(archive.read("cleanup-1")?.session.remoteDeletedAt).toBeDefined();
  } finally {
    await broker.close();
    f.cleanup();
  }
}, 10000);

for (const mode of ["manual", "auto"] as const) test("idle retirement respects live cleanup mode and tolerates automatic runtime failure: " + mode, async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  seedCleanupChat(archive, 1);
  let configuredMode: "manual" | "auto" = "auto";
  let runtimeCount = 0;
  const config = () => enabledWebConfig({ conversationPolicy: { cleanup: configuredMode } });
  const broker = await serveProfileBroker({ scope, archive, config, idleMilliseconds: 250,
    runtime: () => async () => {
      if (++runtimeCount > 1) throw Error("fixture automatic runtime unavailable");
      let turn: DelegationTurn;
      const provider: WebDelegationProvider = {
        id: "gemini", async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) { return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", conversationId: randomUUID(), createdAt: now(), updatedAt: now() }; },
        async submitTurn(session, input) {
          configuredMode = mode;
          return turn = { id: randomUUID(), sessionId: session.id, prompt: input.prompt, status: "completed", answer: "ok",
            submissionState: "submitted", createdAt: now(), updatedAt: now(), completedAt: now() };
        },
        async observeTurn() { return turn; }, async closeSession() {},
      };
      return { provider, async close() {} };
    }, close: async () => {} });
  try {
    const result = await invokeProfileBroker(scope, { kind: "ask", request: { ...scope, mode: "chat", prompt: "work" } }, async () => { throw Error("unexpected broker start"); });
    expect(result).toMatchObject({ turn: { status: "completed", answer: "ok" } });
    await broker.closed;
    expect(runtimeCount).toBe(mode === "manual" ? 1 : 2);
    expect(archive.read("cleanup-1")?.session.remoteDeletedAt).toBeUndefined();
  } finally { await broker.close(); f.cleanup(); }
});

test("inspect hint covers uncertain submissions, failed observation and manual approval", () => {
  const session = { id: "session", providerId: "ai-studio" as const, mode: "playground" as const, profileSlot: 2,
    status: "ready" as const, createdAt: now(), updatedAt: now() };
  const turn = { id: "turn", sessionId: session.id, prompt: "text", status: "completed" as const,
    createdAt: now(), updatedAt: now() };
  expect(withWebInspectionHint({ session, turn })).not.toHaveProperty("inspect");
  expect(withWebInspectionHint({ session, turn: { ...turn, status: "waiting_approval" } }).inspect)
    .toBe("tela web inspect --provider ai-studio --slot 2 --session session");
  expect(withWebInspectionHint({ session, turn: { ...turn, submissionState: "unconfirmed" } })).toHaveProperty("inspect");
  expect(withWebInspectionHint({ session, turn, observationError: "missing answer" })).toHaveProperty("inspect");
  expect(webInspectionUrl({ profileId: "test", entrypoint: "https://gemini.google.com/app" }, "https://gemini.google.com/app/abc#last"))
    .toBe("https://gemini.google.com/app/abc#last");
  expect(() => webInspectionUrl({ profileId: "test", entrypoint: "https://gemini.google.com/app" }, "https://evil.example/")).toThrow();
});

test("inspect is mutually exclusive with jobs and unresolved archives, independent across slots, and releases on close", async () => {
  const f = profileFixture();
  const scope = { providerId: "ai-studio", profileSlot: 1 } as const;
  const second = { providerId: "ai-studio", profileSlot: 2 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const running = deferred();
  const finish = deferred();
  let finishDone = false;
  const complete = () => { finishDone = true; finish.resolve(); };
  const inspectionClosures: ReturnType<typeof deferred>[] = [];
  let opened = 0;
  const start = async () => { throw Error("Broker should already be running"); };
  const config = () => enabledWebConfig();
  const makeBroker = (owner: typeof scope | typeof second) => serveProfileBroker({
    scope: owner, config, archive,
    inspect: () => {
      opened++; const closed = deferred(); inspectionClosures.push(closed);
      return { ready: Promise.resolve(), closed: closed.promise, close: closed.resolve };
    },
    runtime: () => async () => {
      let session: DelegationSession;
      let turn: DelegationTurn;
      const provider: WebDelegationProvider = {
        id: "ai-studio", async getCapabilities() { return { modes: ["playground"], connectors: false, approvals: false, models: [] }; },
        async openSession(input) { session = { ...input, id: randomUUID(), providerId: "ai-studio", status: "ready",
          createdAt: now(), updatedAt: now() }; return session; },
        async submitTurn(_s, input) { turn = { id: randomUUID(), sessionId: session.id, prompt: input.prompt,
          status: "running", submissionState: "submitted", createdAt: now(), updatedAt: now() }; running.resolve(); return turn; },
        async turnRevision() { return 0; }, async waitForTurnChange() { await finish.promise; },
        async observeTurn() { return finishDone ? { ...turn, status: "completed", answer: "ok", completedAt: now() } : turn; },
        async closeSession() {},
      };
      return { provider, async close() {} };
    }, close: async () => {},
  });
  const broker = await makeBroker(scope);
  const other = await makeBroker(second);
  const invoke = (owner: typeof scope | typeof second, message: BrokerRequest) => invokeProfileBroker(owner, message, start);
  const inspect = (owner: typeof scope | typeof second) => invoke(owner, { kind: "inspect", request: owner });
  const ask = invoke(scope, { kind: "ask", request: { ...scope, mode: "playground", prompt: "active" } });
  try {
    await running.promise;
    expect(await inspect(scope)).toMatchObject({ error: "delegation_active", submissionState: "not_submitted",
      activeSessionId: expect.any(String), activeTurnId: expect.any(String) });
    expect(await invoke(scope, { kind: "inspect", request: { ...scope, close: true } })).toMatchObject({ error: "delegation_active", submissionState: "not_submitted" });
    expect(await broker.requestShutdown()).toBe(false);
    expect(opened).toBe(0);
    complete();
    expect((await ask as WebAskCommandResult).turn.status).toBe("completed");
    const record = archive.list().find(entry => entry.session.profileSlot === 1)!;
    archive.save({ session: { ...record.session, providerId: "ai-studio" }, turns: [{ ...record.turns[0]!, status: "failed", submissionState: "unconfirmed" }] });
    // An unconfirmed turn has no live observer, so it can be inspected.
    expect(await inspect(scope)).toMatchObject({ status: "inspect_open" });
    for (const kind of ["ask", "models", "control"] as const) {
      const message: BrokerRequest = kind === "ask" ? { kind, request: { ...scope, mode: "playground", prompt: "blocked" } }
        : kind === "models" ? { kind, request: { ...scope, mode: "playground" } }
          : { kind, request: { command: "cancel", profileSlot: 1, sessionId: "task" } };
      expect(await invoke(scope, message)).toMatchObject({ error: "inspect_active", submissionState: "not_submitted" });
    }
    expect(await inspect(second)).toMatchObject({ status: "inspect_open" });
    expect(opened).toBe(2);
    inspectionClosures[0]!.resolve();
    expect(await inspect(second)).toMatchObject({ error: "inspect_active" });
    expect(await inspect(scope)).toMatchObject({ status: "inspect_open" });
  } finally {
    complete(); inspectionClosures.forEach(item => item.resolve());
    await Promise.allSettled([ask]);
    await Promise.all([broker.close(), other.close()]);
    f.cleanup();
  }
}, 10000);

test("inspect --close waits for the selected window's storage release and never starts a broker", async () => {
  const f = profileFixture();
  const scope = { providerId: "ai-studio", profileSlot: 1 } as const;
  const config = () => enabledWebConfig();
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const closeRequested = deferred(), storageFlushed = deferred();
  const start = async () => { throw Error("close must not start a broker"); };
  const invoke = (close = false) => invokeProfileBroker(scope, { kind: "inspect", request: { ...scope, ...(close ? { close: true } : {}) } }, start);
  const absent = { status: "inspect_not_open", ...scope };
  let closing: Promise<unknown> | undefined;
  let broker: Awaited<ReturnType<typeof serveProfileBroker>> | undefined;
  try {
    expect(await invoke(true)).toEqual(absent);
    broker = await serveProfileBroker({
      scope, config, archive, idleMilliseconds: 1000,
      inspect: () => ({ ready: Promise.resolve(), closed: storageFlushed.promise, close: closeRequested.resolve }),
      runtime: () => async () => { throw Error("unexpected delegation"); }, close: async () => {},
    });
    expect(await invoke(true)).toEqual(absent);
    expect(await invoke()).toMatchObject({ status: "inspect_open", ...scope });
    let replied = false;
    closing = invoke(true).then(result => { replied = true; return result; });
    await closeRequested.promise;
    expect(replied).toBe(false);
    expect(await invoke()).toMatchObject({ error: "inspect_active" });
    storageFlushed.resolve();
    expect(await closing).toEqual({ status: "inspect_closed", ...scope });
    expect(await invoke(true)).toEqual(absent);
    expect(await broker.requestShutdown()).toBe(true);
    await broker.closed;
    expect(await invoke(true)).toEqual(absent);
  } finally {
    storageFlushed.resolve();
    await Promise.allSettled(closing ? [closing] : []);
    await broker?.close(); f.cleanup();
  }
});

test("one profile broker admits two jobs with isolated leases, drafts and approval policies; changes capacity live and retires on idle", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const path = join(f.root, "web-delegation.json");
  writeFileSync(path, JSON.stringify({ approvalAutomation: "full_access", providers: { gemini: { enabled: true } } }));
  const config = () => readWebDelegationConfig(path);
  mkdirSync(resolveWebProfile("gemini", 2).userDataDir, { recursive: true });
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const gate = new ProfileInputGate();
  const pages = new Map<string, { clicks: number; closed: boolean }>();
  const physical = new ControlledBrowserHost(async ({ leaseId }) => {
    const page = { clicks: 0, closed: false };
    pages.set(leaseId, page);
    const automation = { async pointerClick() { page.clicks++; } } as unknown as BrowserPageAutomation;
    return { async navigate() {}, async reveal() {}, async hide() {}, async close() { page.closed = true; },
      capability: <T>(cap: { key: symbol }) => cap.key === BROWSER_PAGE_AUTOMATION.key ? automation as T : undefined };
  });
  const prepared: string[] = [];
  const requestEvidence = new Map<string, string | undefined>();
  let preparing = false;
  type Job = { started: ReturnType<typeof deferred>; events: EventEmitter; revision: number; done: boolean; lease?: BrowserSurfaceLease; session?: DelegationSession; selection?: WebRuntimeRequest };
  const jobs = new Map<string, Job>();
  for (const prompt of ["A", "B", "C"]) jobs.set(prompt, { started: deferred(), events: new EventEmitter(), revision: 0, done: false });
  const finish = (prompt: string) => {
    const job = jobs.get(prompt)!; job.done = true; job.revision++; job.events.emit("change");
  };
  const broker = await serveProfileBroker({
    scope, config, archive, idleMilliseconds: 200,
    runtime: signal => async selection => {
      const owner = createComposerDraftOwner();
      const drafts = owner.run(() => new ComposerDraftStore(resolveWebProfile("gemini", 1).userDataDir));
      const host = jobHost(physical, gate, signal);
      let session: DelegationSession, lease: BrowserSurfaceLease, turn: DelegationTurn, job: Job;
      const provider: WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          const id = randomUUID();
          lease = await host.acquire({ taskId: id, epochId: id });
          session = { ...input, id, providerId: "gemini", status: "ready", createdAt: now(), updatedAt: now(), conversationId: "conversation-" + id };
          return session;
        },
        async submitTurn(_session, input) {
          requestEvidence.set(input.prompt, diagnosticContext().request_fingerprint);
          expect(preparing).toBe(false); preparing = true;
          job = jobs.get(input.prompt)!;
          job.lease = lease; job.session = session; job.selection = selection;
          // Two jobs start on the same URL; only another job's already sent
          // draft may be recovered, and the approval click targets its own lease.
          expect(drafts.pending("https://fixture.invalid/", "profile-prompts")
            .every(record => prepared.includes(record.text))).toBe(true);
          const draft = drafts.begin("https://fixture.invalid/", "prompt", input.prompt);
          await Promise.resolve();
          if (selection.approvalAutomation === "full_access") await lease.capability(BROWSER_PAGE_AUTOMATION)!.pointerClick({ x: 1, y: 1 });
          drafts.finish(draft);
          prepared.push(input.prompt); preparing = false;
          turn = { id: randomUUID(), sessionId: session.id, status: "running", prompt: input.prompt, submissionState: "submitted", createdAt: now(), updatedAt: now() };
          job.started.resolve();
          return turn;
        },
        async turnRevision() { return job.revision; },
        async waitForTurnChange(_session, _id, revision, signal) { if (job.revision === revision) await once(job.events, "change", { ...(signal ? { signal } : {}) }); },
        async observeTurn() { return job.done ? { ...turn, status: "completed", answer: "answer:" + turn.prompt, completedAt: now() } : turn; },
        async closeSession() { await host.release(lease.leaseId); },
      };
      return serializeWebPreparation({ provider, async close() { try { await host.close(); } finally { owner.release(); } } }, gate);
    },
    close: () => physical.close(),
  });
  const start = async () => { throw Error("unexpected second broker"); };
  const ask = (prompt: string, noAutoApproval = false) => invokeProfileBroker(scope, { kind: "ask", request: {
    ...scope, mode: "chat", prompt, model: prompt === "A" ? "model-a" : "model-b", noAutoApproval,
  } }, start) as Promise<WebAskCommandResult>;
  const pending: Promise<unknown>[] = [];
  try {
    const a = ask("A"); pending.push(a); await jobs.get("A")!.started.promise;
    expect(await invokeProfileBroker(scope, { kind: "cleanup", request: scope }, start)).toMatchObject({ error: "delegation_active", submissionState: "not_submitted" });
    const b = ask("B", true); pending.push(b); await jobs.get("B")!.started.promise;
    expect(physical.activeSurfaceCount).toBe(2);
    expect(prepared).toEqual(["A", "B"]);
    expect(requestEvidence.get("A")).toMatch(/^[a-f0-9]{24}$/);
    expect(requestEvidence.get("B")).toMatch(/^[a-f0-9]{24}$/);
    expect(requestEvidence.get("A")).not.toBe(requestEvidence.get("B"));
    expect(jobs.get("A")!.selection?.model).toBe("model-a");
    expect(jobs.get("B")!.selection?.model).toBe("model-b");
    expect(pages.get(jobs.get("A")!.lease!.leaseId)?.clicks).toBe(1);
    expect(pages.get(jobs.get("B")!.lease!.leaseId)?.clicks).toBe(0);
    const capacity = await runWebCommand(["capacity", "--provider", "gemini"], { paths: { configRoot: f.root } });
    expect(capacity).toMatchObject({ profiles: [
      { ...scope, active: 2, limit: 2, free: 0, brokerState: "running" },
      { providerId: "gemini", profileSlot: 2, active: 0, limit: 2, free: 2, brokerState: "stopped" },
    ] });
    expect(await ask("C")).toMatchObject({ error: "profile_capacity", ...scope, active: 2, limit: 2,
      submissionState: "not_submitted", alternatives: [{ providerId: "gemini", profileSlot: 2, free: 2 }] });
    await runWebCommand(["concurrency", "--provider", "gemini", "--slot", "1", "--set", "1"], { paths: { configRoot: f.root } });
    expect(await ask("C")).toMatchObject({ error: "profile_capacity", active: 2, limit: 1, submissionState: "not_submitted" });
    expect(physical.activeSurfaceCount).toBe(2);
    await runWebCommand(["concurrency", "--provider", "gemini", "--slot", "1", "--set", "3"], { paths: { configRoot: f.root } });
    const sessionId = archive.list().find(record => record.turns.some(turn => turn.prompt === "A"))!.session.id;
    expect(await invokeProfileBroker(scope, { kind: "ask", request: { ...scope, mode: "chat", prompt: "duplicate", sessionId } }, start))
      .toMatchObject({ error: "session_busy", submissionState: "not_submitted" });
    const c = ask("C"); pending.push(c); await jobs.get("C")!.started.promise;
    expect(physical.activeSurfaceCount).toBe(3);
    finish("A");
    const resultA = await a;
    expect(resultA.turn).toMatchObject({ status: "completed", answer: "answer:A" });
    expect(physical.activeSurfaceCount).toBe(2);
    expect(pages.get(jobs.get("A")!.lease!.leaseId)?.closed).toBe(true);
    expect(pages.get(jobs.get("B")!.lease!.leaseId)?.closed).toBe(false);
    finish("B"); finish("C");
    expect((await b).turn.answer).toBe("answer:B");
    expect((await c).turn.answer).toBe("answer:C");
    await broker.closed;
    expect(physical.activeSurfaceCount).toBe(0);
    expect((await webCapacity(config(), "gemini"))[0]).toMatchObject({ active: 0, limit: 3, brokerState: "stopped" });
    expect(archive.list().map(record => record.turns.at(-1)?.answer).sort()).toEqual(["answer:A", "answer:B", "answer:C"]);
  } finally {
    for (const prompt of jobs.keys()) finish(prompt);
    await Promise.allSettled(pending);
    await broker.close();
    f.cleanup();
  }
}, 10000);

test("two Gemini Tasks route exact live controls, report uncertain steering separately, and resume a completed Task without Send", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const config = () => enabledWebConfig();
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const directory = join(f.root, "gemini-tasks", "Profile1");
  let sends = 0;
  const states = new Map<string, { ready: ReturnType<typeof deferred>; events: EventEmitter; revision: number; status: "running" | "completed" | "cancelled"; instructions: string[] }>();
  for (const prompt of ["one", "two"]) states.set(prompt, { ready: deferred(), events: new EventEmitter(), revision: 0, status: "running", instructions: [] });
  const changed = (prompt: string, status: "completed" | "cancelled") => {
    const state = states.get(prompt)!; state.status = status; state.revision++; state.events.emit("change");
  };
  const startBroker = () => serveProfileBroker({ scope, config, archive, idleMilliseconds: 200,
    runtime: () => async () => {
      let prompt: string, session: DelegationSession, turnId: string, createdAt: string;
      const steering: { prompt: string; steeringId: string; baselineUserCount: number; baselineAssistantCount: number }[] = [];
      const provider: GeminiTaskProvider & WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          session = { ...input, id: randomUUID(), providerId: "gemini", status: "ready", createdAt: now(), updatedAt: now() }; return session;
        },
        async submitTurn(_session, input) {
          sends++; prompt = input.prompt; turnId = randomUUID(); createdAt = now();
          return { id: turnId, sessionId: session.id, status: "running", prompt, createdAt, updatedAt: createdAt };
        },
        async turnRevision() { return states.get(prompt)!.revision; },
        async waitForTurnChange(_session, _id, revision, signal) {
          const state = states.get(prompt)!;
          if (state.revision === revision) await once(state.events, "change", { ...(signal ? { signal } : {}) });
        },
        async observeTurn() {
          const state = states.get(prompt)!; state.ready.resolve();
          return { id: turnId, sessionId: session.id, status: state.status, prompt, createdAt, updatedAt: now(),
            ...(state.status === "completed" ? { answer: "result:" + prompt, completedAt: now() } : {}) };
        },
        async closeSession() {},
        getConversationId() { return prompt && (prompt !== "one" || states.get(prompt)!.instructions.length > 0) ? "conversation-" + prompt : undefined; },
        getTurnCheckpoint() { return { id: turnId, prompt, createdAt, baselineUserCount: 0, baselineAssistantCount: 0, steering }; },
        restoreTurn() { throw Error("saved final must not reopen"); },
        async steerTask(_session, id, instruction, steeringId) {
          expect(id).toBe(turnId); states.get(prompt)!.instructions.push(instruction);
          if (instruction === "uncertain") throw Error("Gemini is no longer in Task mode");
          steering.push({ prompt: instruction, steeringId: steeringId!, baselineUserCount: 1, baselineAssistantCount: 1 });
        },
        async cancelTurn() { changed(prompt, "cancelled"); return true; },
        async approvePendingToolCall() { throw Error("unexpected approval"); },
        async observeApprovalProgress() { throw Error("unexpected approval"); },
      };
      const adapter = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
      return { provider, geminiTasks: adapter, close: () => adapter.close() };
    }, async close() {},
  });
  let broker = await startBroker();
  const start = async () => { throw Error("unexpected second broker"); };
  const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, start);
  const pending: Promise<unknown>[] = [];
  try {
    const a = invoke({ kind: "ask", request: { ...scope, mode: "task", prompt: "one" } }) as Promise<WebAskCommandResult>;
    const b = invoke({ kind: "ask", request: { ...scope, mode: "task", prompt: "two" } }) as Promise<WebAskCommandResult>;
    pending.push(a, b);
    await Promise.all([...states.values()].map(state => state.ready.promise));
    const tasks = (await runWebCommand(["tasks"])) as { tasks: { taskId: string; archiveSessionId: string }[] };
    const one = archive.list().find(record => record.turns.some(turn => turn.prompt === "one"))!.session.id;
    const two = archive.list().find(record => record.turns.some(turn => turn.prompt === "two"))!.session.id;
    expect(tasks.tasks).toHaveLength(2);
    const oneTask = tasks.tasks.find(task => task.archiveSessionId === one)!;
    const twoTask = tasks.tasks.find(task => task.archiveSessionId === two)!;
    expect(await invoke({ kind: "control", request: { command: "steer", profileSlot: 1, sessionId: oneTask.taskId, instruction: "only one" } }))
      .toMatchObject({ taskId: oneTask.taskId, confirmed: true, steeringCount: 1 });
    expect(await invoke({ kind: "control", request: { command: "steer", profileSlot: 1, sessionId: oneTask.taskId, instruction: "uncertain" } }))
      .toMatchObject({ taskId: oneTask.taskId, confirmed: false, status: "running", lastSteeringStatus: "unknown",
        lastSteeringError: "Gemini is no longer in Task mode", steeringCount: 1 });
    expect(await invoke({ kind: "control", request: { command: "cancel", profileSlot: 1, sessionId: two } }))
      .toMatchObject({ taskId: twoTask.taskId, confirmed: true, status: "cancelled" });
    expect((await b).turn.status).toBe("cancelled");
    expect(states.get("one")!.status).toBe("running");
    expect(states.get("one")!.instructions).toEqual(["only one", "uncertain"]);
    expect(states.get("two")!.instructions).toEqual([]);
    // An active job still holds the broker's original session/Task lease;
    // only an orphaned persisted Task may reopen for read-only reconciliation.
    expect(await invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId: oneTask.taskId,
      followUp: true, prompt: "must not submit" } })).toMatchObject({ error: "session_busy", submissionState: "not_submitted" });
    expect(sends).toBe(2);
    changed("one", "completed");
    const completed = await a;
    expect(completed).toMatchObject({ session: { conversationId: "conversation-one" }, turn: { status: "completed", answer: "result:one" },
      lastSteeringStatus: "unknown", lastSteeringError: "Gemini is no longer in Task mode" });
    expect(completed.turn.error).toBeUndefined();
    expect(archive.read(one)?.turns[0]?.error).toBeUndefined();
    expect(archive.read(one)?.session.conversationId).toBe("conversation-one");
    expect(archive.read(two)?.session.conversationId).toBe("conversation-two");
    await broker.closed;
    broker = await startBroker();
    const resumed = await invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId: one, prompt: "" } }) as WebAskCommandResult;
    expect(resumed.turn).toMatchObject({ status: "completed", answer: "result:one" });
    expect(resumed.lastSteeringStatus).toBe("unknown");
    expect(sends).toBe(2);
    // A new prompt without --follow-up is a usage refusal, not an unexpected failure.
    const refused = await invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId: one, prompt: "new work" } }).catch(error => error);
    expect(isCliRefusalError(refused)).toBe(true);
    expect(sends).toBe(2);
  } finally {
    changed("one", "completed"); changed("two", "cancelled");
    await Promise.allSettled(pending);
    await broker.close();
    f.cleanup();
  }
}, 10000);

test("a connected broker that loses its reply is never restarted or resent", async () => {
  const f = profileFixture();
  const scope: ProfileScope = { providerId: "ai-studio", profileSlot: 1 };
  const path = join(resolveWebProfile(scope.providerId, scope.profileSlot).userDataDir, "tela-web-broker-v1.json");
  mkdirSync(resolveWebProfile(scope.providerId, scope.profileSlot).userDataDir, { recursive: true });
  let received = 0, starts = 0;
  const server = createServer(incoming => { incoming.resume(); incoming.once("end", () => { received++; incoming.socket.destroy(); }); });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    writeFileSync(path, JSON.stringify({ version: 1, ...scope, pid: process.pid, port: (server.address() as { port: number }).port,
      token: "a".repeat(64), generation: randomUUID() }), { mode: 0o600 });
    const error = await invokeProfileBroker(scope, { kind: "ask", request: { ...scope, mode: "playground", prompt: "uncertain" } },
      async () => { starts++; }).catch(error => error);
    expect(error).toBeInstanceOf(WebAskRefusal);
    expect(error).toMatchObject({ code: "submission_unconfirmed", submissionState: "unconfirmed", stage: "broker_transport", message: expect.stringContaining("outcome is unknown") });
    expect({ received, starts }).toEqual({ received: 1, starts: 0 });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); f.cleanup(); }
});

test.each(["complete", "join", "before_submit", "deadline", "shutdown"] as const)(
  "Gemini broker owns the submitted Task across caller loss: %s", async scenario => {
    const f = profileFixture();
    const scope = { providerId: "gemini", profileSlot: 1 } as const;
    const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
    const directory = join(f.root, "gemini-tasks", "Profile1");
    const waiting = deferred(), detached = deferred(), aborted = deferred(), approval = deferred();
    const events = new EventEmitter();
    let revision = 0, sends = 0, restores = 0, readOnlyObservations = 0, renames = 0;
    let state: "running" | "waiting_approval" | "completed" = "running";
    let acceptedRequest: (() => void) | undefined;
    const changed = (next: typeof state) => { state = next; revision++; events.emit("change"); };
    const stop = observeDiagnosticEvents(event => {
      if (event.stage === "web_observer_detached") detached.resolve();
    });
    const config = () => {
      acceptedRequest?.();
      acceptedRequest = undefined;
      return enabledWebConfig({ conversationPolicy: { cleanup: "manual" } });
    };
    const startBroker = () => serveProfileBroker({ scope, archive, config, idleMilliseconds: 100,
      ...(scenario === "deadline" ? { detachedObservationMilliseconds: 25 } : {}),
      runtime: (signal, progress) => async () => {
        let turnId: string, prompt: string, createdAt: string;
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        const provider: GeminiTaskProvider & WebDelegationProvider = {
          id: "gemini",
          async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
          async openSession(input) {
            if (scenario === "before_submit") {
              waiting.resolve();
              await once(events, "never", { signal });
            }
            return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", createdAt: now(), updatedAt: now() };
          },
          async submitTurn(session, input) {
            signal.throwIfAborted();
            sends++; prompt = input.prompt; turnId = randomUUID(); createdAt = now();
            return { id: turnId, sessionId: session.id, status: "running", prompt, createdAt, updatedAt: createdAt };
          },
          async turnRevision() { return revision; },
          async waitForTurnChange(_session, _id, seen, owner) {
            waiting.resolve();
            if (seen === revision) await once(events, "change", { ...(owner ? { signal: owner } : {}) });
          },
          async observeTurn(session, id, readOnly?: boolean) {
            if (readOnly) readOnlyObservations++;
            return { id, sessionId: session.id, status: state, prompt, createdAt, updatedAt: now(),
              ...(state === "completed" ? { answer: "saved answer", completedAt: now() } : {}) };
          },
          getConversationId() { return "conversation-caller-loss"; },
          getTurnCheckpoint() { return { id: turnId, prompt, createdAt, baselineUserCount: 0, baselineAssistantCount: 0 }; },
          restoreTurn(_session, checkpoint) { restores++; ({ id: turnId, prompt, createdAt } = checkpoint); },
          async renameCreatedConversation() { renames++; },
          async closeSession() {},
          async steerTask() { throw Error("unexpected steering"); },
          async cancelTurn() { throw Error("unexpected cancel"); },
          async approvePendingToolCall() { throw Error("unexpected approval"); },
          async observeApprovalProgress() { throw Error("unexpected approval"); },
        };
        const adapter = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
        return { provider, geminiTasks: adapter, close: () => adapter.close(),
          async continueAfterApproval(_pending, resume) {
            approval.resolve();
            progress("fixture approval");
            await once(events, "change", { signal });
            return resume(signal);
          } };
      }, async close() {},
    });
    let broker = await startBroker();
    const start = async () => { throw Error("unexpected broker start"); };
    const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, start);
    const pending: Promise<unknown>[] = [];
    const sockets: ReturnType<typeof httpRequest>[] = [];
    // Use the actual HTTP IPC connection; destroying it reproduces a killed CLI.
    const rawAsk = (sessionId?: string) => {
      const descriptor = JSON.parse(readFileSync(join(resolveWebProfile("gemini", 1).userDataDir, "tela-web-broker-v1.json"), "utf8"));
      const body = JSON.stringify({ kind: "ask", request: { ...scope, mode: "task", prompt: sessionId ? "" : "work", ...(sessionId ? { sessionId } : {}) } });
      const socket = httpRequest({ host: "127.0.0.1", port: descriptor.port, path: "/web", method: "POST", agent: false,
        headers: { Authorization: "Bearer " + descriptor.token, "Content-Length": Buffer.byteLength(body) } }, response => response.resume());
      socket.on("error", () => {});
      sockets.push(socket);
      socket.end(body);
      return socket;
    };
    try {
      const caller = rawAsk();
      await waiting.promise;
      expect(await broker.requestShutdown()).toBe(false);
      caller.destroy();
      if (scenario === "before_submit") {
        await aborted.promise;
        await broker.closed;
        expect(sends).toBe(0);
        return;
      }
      await detached.promise;
      expect(sends).toBe(1);
      const saved = archive.list()[0]!;
      const sessionId = saved.session.id;
      expect(saved.turns[0]).toMatchObject({ status: "running", submissionState: "submitted" });
      const resume = () => invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId, prompt: "" } });
      if (scenario === "join") {
        const accepted = deferred(); acceptedRequest = accepted.resolve;
        const extra = rawAsk(sessionId);
        await accepted.promise;
        const joined = deferred(); acceptedRequest = joined.resolve;
        const result = resume(); pending.push(result);
        await joined.promise;
        extra.destroy();
        expect(await broker.requestShutdown()).toBe(false);
        changed("completed");
        expect(await result).toMatchObject({ session: { id: sessionId }, turn: { id: saved.turns[0]!.id, status: "completed", answer: "saved answer" } });
      } else if (scenario === "complete") {
        changed("waiting_approval");
        await approval.promise;
        expect(archive.read(sessionId)?.turns[0]?.status).toBe("waiting_approval");
        changed("completed");
      } else {
        if (scenario === "shutdown") expect(await broker.requestShutdown()).toBe(true);
        await aborted.promise;
        await broker.closed;
        expect(archive.read(sessionId)?.turns[0]).toMatchObject({ status: "running", submissionState: "submitted" });
        changed("completed");
        broker = await startBroker();
        expect(await resume()).toMatchObject({ turn: { id: saved.turns[0]!.id, status: "completed", answer: "saved answer" } });
        expect({ restores, readOnlyObservations }).toEqual({ restores: 1, readOnlyObservations: 0 });
      }
      await broker.closed;
      expect(archive.read(sessionId)?.turns[0]).toMatchObject({ id: saved.turns[0]!.id, status: "completed", answer: "saved answer" });
      expect(sends).toBe(1);
      // Each observation attempts the title once, including a detached one.
      expect(renames).toBe(scenario === "complete" || scenario === "join" ? 1 : 2);
    } finally {
      sockets.forEach(socket => socket.destroy());
      changed("completed");
      await Promise.allSettled(pending);
      await broker.close();
      stop?.();
      f.cleanup();
    }
  });

test.each(["delivered", "unknown"] as const)("a browser that dies during a Gemini Task reconnects only when the request was delivered (%s)", async variant => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const path = join(resolveWebProfile("gemini", 1).userDataDir, "tela-web-broker-v1.json");
  const requests: { kind: string; request: Record<string, unknown> }[] = [], lines: string[] = [], servers: Server[] = [];
  const serve = async (generation: string, reply: (response: ServerResponse) => void) => {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; }).on("end", () => { requests.push(JSON.parse(body)); reply(response); });
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, ...scope, pid: process.pid, port: (server.address() as AddressInfo).port,
      token: "a".repeat(64), generation }), { mode: 0o600 });
  };
  try {
    await serve("first", response => {
      response.write(JSON.stringify({ progress: variant === "delivered" ? "submitted session_id=s-1 turn_id=t-1" : "opening" }) + "\n", () => {
        rmSync(path);
        response.destroy();
      });
    });
    let starts = 0;
    const asked = invokeProfileBroker(scope, { kind: "ask", request: { ...scope, mode: "task", prompt: "work", connector: "Tela Remote" } }, async () => {
      starts++;
      await serve("second", response => { response.end(JSON.stringify({ result: { answer: "done" } }) + "\n"); });
    }, line => { lines.push(line); });
    if (variant === "unknown") {
      await expect(asked).rejects.toMatchObject({ code: "submission_unconfirmed" });
      expect(starts).toBe(0);
      expect(requests).toHaveLength(1);
      return;
    }
    expect(await asked).toEqual({ answer: "done" });
    expect(starts).toBe(1);
    expect(requests[1]).toEqual({ kind: "ask", request: { ...scope, mode: "task", sessionId: "s-1", prompt: "" } });
    expect(lines.at(-1)).toContain("nothing is sent again");
  } finally {
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    f.cleanup();
  }
});

test.each(["cancel", "close"] as const)("Gemini Chat %s releases the exact live lease with no conversation ID", async command => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const config = () => enabledWebConfig({ providers: { gemini: { concurrency: 1 } }, conversationPolicy: { cleanup: "manual" } });
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const waiting = deferred(), observedGrowth = deferred();
  const changes = new EventEmitter();
  const createdAt = new Date(Date.now() - 5_000).toISOString();
  let revision = 0, sends = 0, cancellations = 0, releases = 0;
  let lastGrowthAt: string | undefined;
  const progress: string[] = [];
  const sessionId = "live-chat", turnId = "first-turn";
  const broker = await serveProfileBroker({ scope, config, archive, idleMilliseconds: 1000, silentAnswerMilliseconds: 0, quietNoticeMilliseconds: 30,
    runtime: () => async () => {
      const turn: DelegationTurn = { id: turnId, sessionId, prompt: "work", status: "running",
        submissionState: "submitted", answerProgress: {}, createdAt, updatedAt: createdAt };
      return { provider: {
        id: "gemini",
        async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) { return { ...input, id: sessionId, providerId: "gemini", status: "ready", createdAt, updatedAt: createdAt }; },
        async submitTurn() { sends++; return turn; },
        async observeTurn() { return lastGrowthAt ? { ...turn, answerProgress: { lastGrowthAt } } : turn; },
        async turnRevision() { return revision; },
        async waitForTurnChange(_session, _id, seen, signal) {
          if (seen !== revision) return;
          if (revision) observedGrowth.resolve();
          else waiting.resolve();
          await once(changes, "change", { signal });
        },
        async cancelTurn(session, id) {
          expect(session.id).toBe(sessionId);
          expect(session.conversationId).toBeUndefined();
          expect(id).toBe(turnId);
          cancellations++;
          return command === "cancel";
        },
        async closeSession() {},
      }, async close() { releases++; } };
    },
    async close() {},
  });
  const invoke = (target: ProfileScope, message: BrokerRequest) => invokeProfileBroker(target, message, async () => {
    throw Error("unexpected broker start");
  }, line => progress.push(line));
  const cli = (args: string[]) => runWebCommand(args, { config: config(), archive, broker: invoke, readPrompt: async () => "" });
  const ask = invoke(scope, { kind: "ask", request: { ...scope, mode: "chat", prompt: "work" } });
  void ask.catch(() => {});
  try {
    await waiting.promise;
    expect(await broker.requestShutdown()).toBe(false);
    expect(await invoke(scope, { kind: "status" })).toMatchObject({ active: 1 });
    expect(await cli(["ask", "--session", sessionId])).toMatchObject({
      turn: { id: turnId, status: "running", submissionState: "submitted" },
      answerActivity: { answerStarted: false, secondsSinceSubmission: expect.any(Number) }, nextAction: "wait",
    });
    expect(progress.some(line => line.includes("No answer text observed yet."))).toBe(true);
    expect(await cli(["sessions", "--brief"])).toMatchObject({
      sessions: [{ sessionId, state: "running", answerActivity: { answerStarted: false }, secondsSinceLastActivity: expect.any(Number) }],
    });
    await Bun.sleep(50);
    expect(progress.some(line => line.startsWith("No activity for") && line.includes(`web cancel --session ${sessionId}`))).toBe(true);
    expect(cancellations).toBe(0);
    expect(progress.some(line => line.includes("has not started answering") && line.includes(`web cancel --session ${sessionId}`))).toBe(true);
    lastGrowthAt = new Date(Date.now() - 2_000).toISOString();
    revision++;
    changes.emit("change");
    await observedGrowth.promise;
    expect(await cli(["transcripts", "--session", sessionId])).toMatchObject({
      transcripts: [{ answerActivity: { answerStarted: true, secondsSinceLastGrowth: expect.any(Number) } }],
    });
    expect(progress.some(line => line.includes("Answer text observed."))).toBe(true);
    expect(await cli([command, "--session", sessionId])).toMatchObject(command === "cancel"
      ? { sessionId, turnId, status: "cancelled", providerStopConfirmed: true }
      : { sessionId, status: "closed", providerStopConfirmed: false });
    expect(await invoke(scope, { kind: "status" })).toMatchObject({ active: 0 });
    expect(await ask).toMatchObject({ turn: { id: turnId, status: "cancelled", submissionState: "submitted" } });
    expect(archive.read(sessionId)?.turns[0]?.status).toBe("cancelled");
    if (command === "close") expect(archive.read(sessionId)?.turns[0]?.error).toContain("provider stop unconfirmed");
    expect({ sends, cancellations, releases }).toEqual({ sends: 1, cancellations: 1, releases: 1 });
    expect(await broker.requestShutdown()).toBe(true);
  } finally {
    await broker.close();
    await Promise.allSettled([ask]);
    f.cleanup();
  }
}, 8_000);

test("live conversation steering routes only to the exact active lease without consuming concurrency or opening a new browser", async () => {
  const f = profileFixture();
  const scope = { providerId: "ai-studio", profileSlot: 1 } as const;
  const config = () => enabledWebConfig({ providers: { "ai-studio": { concurrency: 1 } } });
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  let sends = 0, runtimeStarts = 0, brokerStarts = 0;
  const ready = deferred();
  const events = new EventEmitter();
  let revision = 0;
  let status: "running" | "completed" = "running";
  const steered: string[] = [];
  const finish = () => { status = "completed"; revision++; events.emit("change"); };

  // When no broker is running, live conversation steering must refuse without starting a broker/browser.
  await expect(invokeProfileBroker(scope, {
    kind: "control",
    request: { command: "steer", providerId: "ai-studio", mode: "playground", profileSlot: 1, sessionId: "missing", instruction: "no browser" },
  }, async () => { brokerStarts++; throw Error("unexpected broker start"); })).rejects.toThrow("will not open a new browser");
  expect(brokerStarts).toBe(0);

  const broker = await serveProfileBroker({
    scope, config, archive, idleMilliseconds: 200,
    runtime: () => async () => {
      runtimeStarts++;
      let session!: DelegationSession;
      let turnId = "";
      const provider: WebDelegationProvider = {
        id: "ai-studio",
        async getCapabilities() { return { modes: ["playground"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          session = { ...input, id: randomUUID(), providerId: "ai-studio", conversationId: "ai-studio-live-conv", status: "ready", createdAt: now(), updatedAt: now() };
          return session;
        },
        async submitTurn(_session, input) {
          sends++;
          turnId = randomUUID();
          return { id: turnId, sessionId: session.id, status: "running", prompt: input.prompt, createdAt: now(), updatedAt: now() };
        },
        async turnRevision() { return revision; },
        async waitForTurnChange(_session, _id, known, signal) {
          if (revision === known) await once(events, "change", { ...(signal ? { signal } : {}) });
        },
        async observeTurn() {
          ready.resolve();
          return {
            id: turnId, sessionId: session.id, status, prompt: "write summary", createdAt: now(), updatedAt: now(),
            ...(status === "completed" ? { answer: "final steered summary", completedAt: now() } : {}),
          };
        },
        async steerTurn(_session, id, instruction) {
          expect(id).toBe(turnId);
          steered.push(instruction);
          if (instruction === "unknown-step") return { status: "unknown", error: "unconfirmed click" };
          return { status: "queued" };
        },
        async closeSession() {},
      };
      return { provider, async close() {} };
    },
    async close() {},
  });
  const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, async () => { brokerStarts++; throw Error("unexpected second broker"); });
  const pending: Promise<unknown>[] = [];
  try {
    const askPromise = invoke({ kind: "ask", request: { ...scope, mode: "playground", prompt: "write summary" } }) as Promise<WebAskCommandResult>;
    pending.push(askPromise);
    await ready.promise;
    const saved = archive.list()[0]!;
    // Concurrency limit is 1 and occupied by askPromise; a second ask hits profile_capacity...
    expect(await invoke({ kind: "ask", request: { ...scope, mode: "playground", prompt: "second ask" } }))
      .toMatchObject({ error: "profile_capacity", active: 1, limit: 1, submissionState: "not_submitted" });
    // ...while web steer routes through the existing lease without consuming concurrency!
    const steerResult = await runWebCommand(["steer", "--session", saved.session.id], {
      config: config(), archive, readPrompt: async () => "focus on risks",
      broker: (targetScope, message) => invokeProfileBroker(targetScope, message, async () => { brokerStarts++; throw Error("unexpected start"); }),
    });
    expect(steerResult).toMatchObject({
      sessionId: saved.session.id, providerId: "ai-studio", mode: "playground", profileSlot: 1,
      confirmed: true, steeringStatus: "queued", lastSteeringStatus: "queued",
      steeringCount: 1, steeringInputBytes: Buffer.byteLength("focus on risks", "utf8"),
    });
    const uncertainResult = await runWebCommand(["steer", "--session", saved.session.id, "--provider", "ai-studio"], {
      config: config(), archive, readPrompt: async () => "unknown-step",
      broker: (targetScope, message) => invokeProfileBroker(targetScope, message, async () => { brokerStarts++; throw Error("unexpected start"); }),
    });
    expect(uncertainResult).toMatchObject({
      sessionId: saved.session.id, confirmed: false, steeringStatus: "unknown",
      lastSteeringStatus: "unknown", lastSteeringError: "unconfirmed click", steeringCount: 1,
    });
    // Unknown instruction cannot be resent.
    await expect(runWebCommand(["steer", "--session", saved.session.id], {
      config: config(), archive, readPrompt: async () => "unknown-step",
      broker: (targetScope, message) => invokeProfileBroker(targetScope, message, async () => { brokerStarts++; throw Error("unexpected start"); }),
    })).rejects.toThrow("uncertain");
    // Different session id must not match the active lease.
    await expect(invoke({
      kind: "control",
      request: { command: "steer", providerId: "ai-studio", mode: "playground", profileSlot: 1, sessionId: "other-session", instruction: "wrong target" },
    })).rejects.toThrow("No active live turn");
    expect(steered).toEqual(["focus on risks", "unknown-step"]);
    expect(runtimeStarts).toBe(1);
    expect(brokerStarts).toBe(0);
    expect(sends).toBe(1);

    finish();
    const completed = await askPromise;
    expect(completed.turn).toMatchObject({
      status: "completed", answer: "final steered summary",
      steeringCount: 1, steeringInputBytes: Buffer.byteLength("focus on risks", "utf8"),
      lastSteeringStatus: "unknown", lastSteeringError: "unconfirmed click",
    });
  } finally {
    finish();
    await Promise.allSettled(pending);
    await broker.close();
    f.cleanup();
  }
}, 10000);

test("web capacity --wait-idle waits event-driven for active ask and automatic cleanup, respects --provider scope, and preserves normal capacity", async () => {
  const f = profileFixture();
  const chatScope = { providerId: "gemini", profileSlot: 1 } as const;
  const studioScope = { providerId: "ai-studio", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  seedCleanupChat(archive, 1);
  const config = () => enabledWebConfig();
  const askStarted = deferred(), finishAsk = deferred();
  const cleanupStarted = deferred(), finishCleanup = deferred();
  const studioFinish = deferred();
  let brokerStarts = 0;
  const chatBroker = await serveProfileBroker({
    scope: chatScope, archive, config, idleMilliseconds: 250,
    runtime: () => async () => {
      let turn: DelegationTurn;
      return {
        provider: {
          id: "gemini",
          async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
          async openSession(input) { return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", conversationId: randomUUID(), createdAt: now(), updatedAt: now() }; },
          async submitTurn(session, input) {
            askStarted.resolve(); await finishAsk.promise;
            return turn = { id: randomUUID(), sessionId: session.id, prompt: input.prompt, answer: "secret-answer-42",
              status: "completed", submissionState: "submitted", createdAt: now(), updatedAt: now(), completedAt: now() };
          },
          async observeTurn() { return turn; },
          async closeSession() {},
          async cleanupConversation() { cleanupStarted.resolve(); await finishCleanup.promise; return "deleted"; },
        },
        async close() {},
      };
    },
    close: async () => {},
  });
  const studioBroker = await serveProfileBroker({
    scope: studioScope, archive, config, idleMilliseconds: 250,
    runtime: () => async () => {
      let turn: DelegationTurn;
      return {
        provider: {
          id: "ai-studio",
          async getCapabilities() { return { modes: ["playground"], connectors: true, approvals: true, models: [] }; },
          async openSession(input) { return { ...input, id: randomUUID(), providerId: "ai-studio", status: "ready", conversationId: randomUUID(), createdAt: now(), updatedAt: now() }; },
          async submitTurn(session, input) {
            await studioFinish.promise;
            return turn = { id: randomUUID(), sessionId: session.id, prompt: input.prompt, answer: "studio-done",
              status: "completed", submissionState: "submitted", createdAt: now(), updatedAt: now(), completedAt: now() };
          },
          async observeTurn() { return turn; },
          async closeSession() {},
        },
        async close() {},
      };
    },
    close: async () => {},
  });
  const chatAsk = invokeProfileBroker(chatScope, { kind: "ask", request: { ...chatScope, mode: "chat", prompt: "secret-prompt-99" } },
    async () => { brokerStarts++; throw Error("unexpected broker start"); });
  const studioAsk = invokeProfileBroker(studioScope, { kind: "ask", request: { ...studioScope, mode: "playground", prompt: "other-work" } },
    async () => { brokerStarts++; throw Error("unexpected broker start"); });
  try {
    await askStarted.promise;
    // Normal capacity still reports running state immediately.
    expect(await runWebCommand(["capacity", "--provider", "gemini"], { config: config(), paths: { configRoot: f.root } }))
      .toMatchObject({ profiles: [{ ...chatScope, active: 1, brokerState: "running" }] });

    let chatIdleDone = false, allIdleDone = false;
    const waitChat = runWebCommand(["capacity", "--provider", "gemini", "--wait-idle"], { config: config(), paths: { configRoot: f.root } })
      .then(result => { chatIdleDone = true; return result; });
    const waitAll = runWebCommand(["capacity", "--wait-idle"], { config: config(), paths: { configRoot: f.root } })
      .then(result => { allIdleDone = true; return result; });

    finishAsk.resolve();
    expect(await chatAsk).toMatchObject({ turn: { status: "completed", answer: "secret-answer-42" } });
    await cleanupStarted.promise;
    // Still running automatic cleanup: neither waiter may resolve early.
    expect((await webCapacity(config(), "gemini"))[0]).toMatchObject({ cleanupActive: true, brokerState: "running" });
    expect(chatIdleDone).toBe(false);
    expect(allIdleDone).toBe(false);

    finishCleanup.resolve();
    const chatResult = await waitChat;
    expect(chatResult).toEqual({ profiles: [{ ...chatScope, active: 0, limit: 2, free: 2, brokerState: "stopped" }] });
    expect(JSON.stringify(chatResult)).not.toContain("secret-prompt-99");
    expect(JSON.stringify(chatResult)).not.toContain("secret-answer-42");
    // Unscoped wait still waits for the AI Studio broker.
    expect(allIdleDone).toBe(false);

    studioFinish.resolve();
    await studioAsk;
    const allResult = await waitAll;
    expect(allResult).toEqual({
      profiles: [
        { ...chatScope, active: 0, limit: 2, free: 2, brokerState: "stopped" },
        { ...studioScope, active: 0, limit: 2, free: 2, brokerState: "stopped" },
      ],
    });
    expect(brokerStarts).toBe(0);
  } finally {
    finishAsk.resolve(); finishCleanup.resolve(); studioFinish.resolve();
    await Promise.allSettled([chatAsk, studioAsk]);
    await Promise.all([chatBroker.close(), studioBroker.close()]);
    f.cleanup();
  }
}, 10000);

test("web capacity --wait-idle handles broker replacement, fails on unavailable status, and respects cancellation without interrupting active work", async () => {
  const f = profileFixture();
  const scope = { providerId: "ai-studio", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const config = () => enabledWebConfig();
  const noopRuntime = () => async () => ({
    provider: { id: "ai-studio" as const, async getCapabilities() { throw Error("unused"); }, async openSession() { throw Error("unused"); }, async submitTurn() { throw Error("unused"); }, async observeTurn() { return undefined; }, async closeSession() {} },
    async close() {},
  });
  let replacement: Awaited<ReturnType<typeof serveProfileBroker>> | undefined;
  const first = await serveProfileBroker({
    scope, archive, config, idleMilliseconds: 60_000, runtime: noopRuntime,
    close: async () => {
      replacement = await serveProfileBroker({ scope, archive, config, idleMilliseconds: 60_000, runtime: noopRuntime, close: async () => {} });
    },
  });
  try {
    // 1. Cancellation aborts immediately without returning idle or closing the active broker.
    const controller = new AbortController();
    const cancelled = runWebCommand(["capacity", "--provider", "ai-studio", "--wait-idle"], { config: config(), paths: { configRoot: f.root }, signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toThrow("Cancelled");
    expect((await webCapacity(config(), "ai-studio"))[0]).toMatchObject({ brokerState: "running" });

    // 2. Broker replacement: descriptor atomically replaced before first finishes closing; waiter must wait for replacement too.
    let done = false;
    const waitReplaced = runWebCommand(["capacity", "--provider", "ai-studio", "--wait-idle"], { config: config(), paths: { configRoot: f.root } })
      .then(result => { done = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(done).toBe(false);
    await first.close();
    expect(replacement).toBeDefined();
    expect(done).toBe(false);
    await replacement!.close();
    expect(await waitReplaced).toEqual({ profiles: [{ ...scope, active: 0, limit: 2, free: 2, brokerState: "stopped" }] });

    // 3. A live owner that no longer answers is retiring: wait for its endpoint to go.
    const endpoint = join(resolveWebProfile(scope.providerId, scope.profileSlot).userDataDir, "tela-web-broker-v1.json");
    const closedPort = createServer();
    await new Promise<void>(resolve => closedPort.listen(0, "127.0.0.1", resolve));
    const port = (closedPort.address() as { port: number }).port;
    await new Promise<void>(resolve => closedPort.close(() => resolve()));
    writeFileSync(endpoint, JSON.stringify({ version: 1, ...scope, pid: process.pid, port, token: "a".repeat(64), generation: "retiring" }), { mode: 0o600 });
    let retired = false;
    const waitRetiring = runWebCommand(["capacity", "--provider", "ai-studio", "--wait-idle"], { config: config(), paths: { configRoot: f.root } })
      .then(result => { retired = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(retired).toBe(false);
    rmSync(endpoint);
    expect(await waitRetiring).toEqual({ profiles: [{ ...scope, active: 0, limit: 2, free: 2, brokerState: "stopped" }] });

    // 4. A corrupt endpoint fails explicitly instead of misjudging idle.
    writeFileSync(endpoint, "{invalid", { mode: 0o600 });
    await expect(runWebCommand(["capacity", "--provider", "ai-studio", "--wait-idle"], { config: config(), paths: { configRoot: f.root } }))
      .rejects.toThrow("unavailable");
  } finally {
    await Promise.all([first.close(), replacement?.close()]);
    f.cleanup();
  }
}, 10000);

test("Gemini broker inherits parent connector on --follow-up, respects --no-connector, and rejects conflicting or ambiguous requests as not_submitted", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const config = () => enabledWebConfig({ conversationPolicy: { cleanup: "manual" } });
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const directory = join(f.root, "gemini-tasks", "Profile1");
  const accountFingerprint = "a".repeat(64);
  const runtimeConnectors: (string | undefined)[] = [];
  const checkpoints = new Map<string, NonNullable<GeminiTask["turn"]>>();
  let sends = 0;
  const broker = await serveProfileBroker({
    scope, config, archive, idleMilliseconds: 200,
    runtime: () => async request => {
      runtimeConnectors.push(request.connector);
      const provider: GeminiTaskProvider & WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          return {
            ...input,
            id: randomUUID(),
            providerId: "gemini",
            status: "ready",
            conversationId: input.conversationId ?? "broker-conv-1",
            conversationUrl: input.conversationUrl ?? "https://gemini.google.com/app/broker-conv-1",
            accountFingerprint,
            createdAt: now(),
            updatedAt: now(),
          };
        },
        async submitTurn(session, input) {
          sends++;
          const id = randomUUID();
          checkpoints.set(id, {
            id,
            prompt: input.prompt,
            createdAt: now(),
            baselineUserCount: sends - 1,
            baselineAssistantCount: sends - 1,
            ...(request.connector ? { selectedConnector: request.connector } : {}),
          });
          return { id, sessionId: session.id, status: "running", prompt: input.prompt, createdAt: now(), updatedAt: now() };
        },
        async turnRevision() { return 1; },
        async waitForTurnChange() {},
        async observeTurn(session, id) {
          const checkpoint = checkpoints.get(id)!;
          return {
            id, sessionId: session.id, status: "completed", prompt: checkpoint.prompt,
            answer: "ok:" + checkpoint.prompt, completedAt: now(), createdAt: now(), updatedAt: now(),
          };
        },
        async closeSession() {},
        getConversationId(session) { return session.conversationId; },
        getConversationUrl(session) { return session.conversationUrl; },
        getTurnCheckpoint(_session, id) { return checkpoints.get(id); },
        restoreTurn() {},
        async steerTask() { throw Error("unexpected steer"); },
        async cancelTurn() { throw Error("unexpected cancel"); },
        async approvePendingToolCall() { throw Error("unexpected approval"); },
        async observeApprovalProgress() { throw Error("unexpected approval"); },
      };
      const adapter = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
      return { provider, geminiTasks: adapter, close: () => adapter.close() };
    },
    async close() {},
  });
  const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, async () => { throw Error("unexpected second broker"); });
  try {
    const t1 = await invoke({ kind: "ask", request: { ...scope, mode: "task", prompt: "step 1", connector: "Tela Remote (Desk)" } }) as WebAskCommandResult;
    expect(runtimeConnectors).toEqual(["Tela Remote (Desk)"]);
    const t2 = await invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId: t1.session.id, followUp: true, prompt: "step 2" } }) as WebAskCommandResult;
    expect(runtimeConnectors).toEqual(["Tela Remote (Desk)", "Tela Remote (Desk)"]);
    expect(t2.parentTaskId).toBe(t1.taskId);
    const t3 = await invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId: t1.session.id, followUp: true, noConnector: true, prompt: "step 3" } }) as WebAskCommandResult;
    expect(runtimeConnectors).toEqual(["Tela Remote (Desk)", "Tela Remote (Desk)", undefined]);
    expect(t3.parentTaskId).toBe(t2.taskId);
    const t4 = await invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId: t1.session.id, followUp: true, prompt: "step 4" } }) as WebAskCommandResult;
    expect(runtimeConnectors).toEqual(["Tela Remote (Desk)", "Tela Remote (Desk)", undefined, undefined]);
    expect(t4.parentTaskId).toBe(t3.taskId);

    const conflict = await invoke({
      kind: "ask",
      request: { ...scope, mode: "task", sessionId: t1.session.id, followUp: true, connector: "Tela Remote (Desk)", noConnector: true, prompt: "conflict" },
    }).catch(error => error);
    expect(conflict).toBeInstanceOf(WebAskRefusal);
    expect(conflict).toMatchObject({ code: "invalid_request", submissionState: "not_submitted" });
    expect(runtimeConnectors).toHaveLength(4);

    const duplicateId = randomUUID();
    const latestRaw = JSON.parse(readFileSync(join(directory, t4.taskId! + ".json"), "utf8")) as GeminiTask;
    writeFileSync(join(directory, duplicateId + ".json"), JSON.stringify({ ...latestRaw, taskId: duplicateId }));
    const ambiguous = await invoke({
      kind: "ask",
      request: { ...scope, mode: "task", sessionId: t1.session.id, followUp: true, prompt: "ambiguous" },
    }).catch(error => error);
    expect(ambiguous).toBeInstanceOf(WebAskRefusal);
    expect(ambiguous).toMatchObject({ code: "unknown_session", submissionState: "not_submitted" });
    rmSync(join(directory, duplicateId + ".json"));

    // A follow-up to a conversation already known to be deleted opens no browser.
    const latest = archive.read(t1.session.id)!;
    archive.save({ session: { ...latest.session, conversationUnavailableObserved: true } as never, turns: latest.turns as never });
    const deleted = await invoke({
      kind: "ask",
      request: { ...scope, mode: "task", sessionId: t1.session.id, followUp: true, noConnector: true, prompt: "deleted" },
    }).catch(error => error);
    expect(deleted).toMatchObject({ code: "conversation_unavailable", submissionState: "not_submitted" });
    expect(sends).toBe(4);
  } finally {
    await broker.close();
    f.cleanup();
  }
}, 10000);

test("web capacity --owner distinguishes ownerActive from shared total active without adding per-owner limits or leaking other owners", async () => {
  const f = profileFixture();
  const chatScope = { providerId: "gemini", profileSlot: 1 } as const;
  const studioScope = { providerId: "ai-studio", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const config = () => enabledWebConfig({ providers: { gemini: { concurrency: 2 }, "ai-studio": { concurrency: 2 } } });
  // Ensure an AI Studio slot 1 directory exists as a stopped profile alongside the running Gemini broker.
  mkdirSync(resolveWebProfile(studioScope.providerId, studioScope.profileSlot).userDataDir, { recursive: true });
  const startedA = deferred(), finishA = deferred();
  const startedB = deferred(), finishB = deferred();
  const startedB2 = deferred(), finishB2 = deferred();
  const broker = await serveProfileBroker({
    scope: chatScope, archive, config, idleMilliseconds: 60_000,
    runtime: () => async () => {
      let turn: DelegationTurn;
      return {
        provider: {
          id: "gemini",
          async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
          async openSession(input) { return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", conversationId: randomUUID(), createdAt: now(), updatedAt: now() }; },
          async submitTurn(session, input) {
            if (input.prompt === "task-a") { startedA.resolve(); await finishA.promise; }
            else if (input.prompt === "task-b") { startedB.resolve(); await finishB.promise; }
            else if (input.prompt === "task-b2") { startedB2.resolve(); await finishB2.promise; }
            return turn = { id: randomUUID(), sessionId: session.id, prompt: input.prompt, answer: "done",
              status: "completed", submissionState: "submitted", createdAt: now(), updatedAt: now(), completedAt: now() };
          },
          async observeTurn() { return turn; },
          async closeSession() {},
        },
        async close() {},
      };
    },
    close: async () => {},
  });
  const invoke = (message: BrokerRequest) => invokeProfileBroker(chatScope, message, async () => { throw Error("unexpected broker start"); });
  const askA = invoke({ kind: "ask", request: { ...chatScope, mode: "chat", owner: "owner-alpha", prompt: "task-a" } });
  const askB = invoke({ kind: "ask", request: { ...chatScope, mode: "chat", owner: "owner-beta", prompt: "task-b" } });
  let askB2: Promise<unknown> | undefined;
  try {
    await Promise.all([startedA.promise, startedB.promise]);

    // Unscoped capacity keeps its existing schema with no owner fields.
    const unscoped = await runWebCommand(["capacity"], { config: config(), paths: { configRoot: f.root } }) as Record<string, unknown>;
    expect(unscoped).not.toHaveProperty("owner");
    expect(unscoped).not.toHaveProperty("ownerActive");
    expect(unscoped).toEqual({
      profiles: [
        { ...chatScope, active: 2, limit: 2, free: 0, brokerState: "running" },
        { ...studioScope, active: 0, limit: 2, free: 2, brokerState: "stopped" },
      ],
    });

    // Owner-scoped capacity separates ownerActive from shared total active and never leaks other owners' IDs.
    const alpha = await runWebCommand(["capacity", "--owner", "owner-alpha"], { config: config(), paths: { configRoot: f.root } });
    expect(alpha).toEqual({
      owner: "owner-alpha",
      active: 2,
      ownerActive: 1,
      profiles: [
        { ...chatScope, active: 2, ownerActive: 1, limit: 2, free: 0, brokerState: "running" },
        { ...studioScope, active: 0, ownerActive: 0, limit: 2, free: 2, brokerState: "stopped" },
      ],
    });
    expect(JSON.stringify(alpha)).not.toContain("owner-beta");

    const gamma = await runWebCommand(["capacity", "--provider", "gemini", "--owner", "owner-gamma"], { config: config(), paths: { configRoot: f.root } });
    expect(gamma).toEqual({
      owner: "owner-gamma",
      active: 2,
      ownerActive: 0,
      profiles: [
        { ...chatScope, active: 2, ownerActive: 0, limit: 2, free: 0, brokerState: "running" },
      ],
    });
    expect(JSON.stringify(gamma)).not.toContain("owner-alpha");
    expect(JSON.stringify(gamma)).not.toContain("owner-beta");

    // Shared limit rejects a 3rd ask regardless of owner and reports ownerActive alongside shared active.
    const fullForGamma = await invoke({ kind: "ask", request: { ...chatScope, mode: "chat", owner: "owner-gamma", prompt: "task-c" } });
    expect(fullForGamma).toMatchObject({
      error: "profile_capacity", ...chatScope, active: 2, owner: "owner-gamma", ownerActive: 0, limit: 2, submissionState: "not_submitted",
    });

    // When owner-alpha completes, owner-alpha drops to 0 while shared active remains 1 (owner-beta).
    finishA.resolve();
    await askA;
    const afterAlpha = await runWebCommand(["capacity", "--provider", "gemini", "--owner", "owner-alpha"], { config: config(), paths: { configRoot: f.root } });
    expect(afterAlpha).toEqual({
      owner: "owner-alpha",
      active: 1,
      ownerActive: 0,
      profiles: [
        { ...chatScope, active: 1, ownerActive: 0, limit: 2, free: 1, brokerState: "running" },
      ],
    });

    // The same owner can occupy both shared slots concurrently (no per-owner limit).
    askB2 = invoke({ kind: "ask", request: { ...chatScope, mode: "chat", owner: "owner-beta", prompt: "task-b2" } });
    await startedB2.promise;
    expect(await runWebCommand(["capacity", "--provider", "gemini", "--owner", "owner-beta"], { config: config(), paths: { configRoot: f.root } })).toEqual({
      owner: "owner-beta",
      active: 2,
      ownerActive: 2,
      profiles: [
        { ...chatScope, active: 2, ownerActive: 2, limit: 2, free: 0, brokerState: "running" },
      ],
    });
    finishB2.resolve();
    await askB2;

    // Unavailable broker fails closed with null ownerActive and top-level null totals.
    writeFileSync(join(resolveWebProfile(studioScope.providerId, studioScope.profileSlot).userDataDir, "tela-web-broker-v1.json"), "{invalid", { mode: 0o600 });
    const withUnavailable = await runWebCommand(["capacity", "--owner", "owner-beta"], { config: config(), paths: { configRoot: f.root } });
    expect(withUnavailable).toEqual({
      owner: "owner-beta",
      active: null,
      ownerActive: null,
      profiles: [
        { ...chatScope, active: 1, ownerActive: 1, limit: 2, free: 1, brokerState: "running" },
        { ...studioScope, active: null, ownerActive: null, limit: 2, free: null, brokerState: "unavailable" },
      ],
    });

    finishB.resolve();
    await askB;
  } finally {
    finishA.resolve(); finishB.resolve(); finishB2.resolve();
    await Promise.allSettled([askA, askB, ...(askB2 ? [askB2] : [])]);
    await broker.close();
    f.cleanup();
  }
}, 10000);

test("web-runtime records structured rename eligibility skips and unexpected rename errors correlated by request and conversation fingerprints", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const config = () => parseWebDelegationConfig({ providers: { gemini: { enabled: true } }, conversationPolicy: { cleanup: "manual" } });
  let activeConvId = "";
  const convFp = (cid = activeConvId) => historyConversationFingerprint("gemini", cid)!;
  let turnStatus: DelegationTurn["status"] = "completed";
  let supportsRename = true;
  let throwOnRename = false;
  let renameCalls = 0;
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(event => events.push(event));
  const broker = await serveProfileBroker({
    scope, archive, config, idleMilliseconds: 1000,
    runtime: () => async () => {
      let turn: DelegationTurn;
      const provider: WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", conversationId: input.conversationId ?? activeConvId,
            kind: "saved", createdAt: now(), updatedAt: now() };
        },
        async submitTurn(session, input) {
          return turn = { id: randomUUID(), sessionId: session.id, prompt: input.prompt,
            ...(turnStatus === "completed" ? { answer: "done", completedAt: now() } : { error: "failed turn" }),
            status: turnStatus, submissionState: "submitted", createdAt: now(), updatedAt: now() };
        },
        async observeTurn() { return turn; },
        async closeSession() {},
        ...(supportsRename ? {
          async renameCreatedConversation() {
            renameCalls++;
            if (throwOnRename) throw new DOMException("Unexpected rename timeout", "TimeoutError");
          },
        } : {}),
      };
      return { provider, async close() {} };
    },
    close: async () => {},
  });
  const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, async () => { throw Error("unexpected broker start"); });
  try {
    // 1. Non-completed Tela-created turn still attempts rename instead of skipping on turn_not_completed.
    events.length = 0;
    renameCalls = 0;
    activeConvId = "11111111-1111-4111-8111-111111111111";
    turnStatus = "failed";
    await invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "secret failed prompt" } });
    expect(renameCalls).toBe(1);
    expect(events.filter(e => e.stage === "web_history_rename_skipped")).toHaveLength(0);

    turnStatus = "completed";
    // 2. Provider without renameCreatedConversation skips with provider_unsupported.
    events.length = 0;
    activeConvId = "33333333-1111-4111-8111-111111111111";
    supportsRename = false;
    await invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "secret unsupported prompt" } });
    expect(events.find(e => e.stage === "web_history_rename_skipped")).toMatchObject({
      phase: "eligibility", skip_reason: "provider_unsupported", conversation_fingerprint: convFp(),
    });

    // 3. Unexpected throw in renameCreatedConversation never fails ask and emits web_history_mutation_unproven.
    events.length = 0;
    activeConvId = "44444444-1111-4111-8111-111111111111";
    supportsRename = true;
    throwOnRename = true;
    const res = await invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "secret throwing prompt" } });
    expect(res).toMatchObject({ turn: { status: "completed", answer: "done" } });
    expect(events.find(e => e.stage === "web_history_mutation_unproven")).toMatchObject({
      action: "rename", phase: "eligibility", provider_kind: "gemini", reason_class: "timeout", conversation_fingerprint: convFp(),
    });
    expect(JSON.stringify(events)).not.toContain("secret");
    expect(JSON.stringify(events)).not.toContain("111111111111");
  } finally { stop?.(); await broker.close(); f.cleanup(); }
}, 10000);

test("web-runtime admits eligible Tela-created Gemini follow-ups for missing-prefix repair without failing ask delivery or touching non-created conversations", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const config = () => parseWebDelegationConfig({ providers: { gemini: { enabled: true } }, conversationPolicy: { cleanup: "manual" } });
  const convId = "0123456789abcdef";
  const convFp = historyConversationFingerprint("gemini", convId)!;
  let renameCalls = 0;
  let throwOnRepair = false;
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(event => events.push(event));
  const broker = await serveProfileBroker({
    scope, archive, config, idleMilliseconds: 1000,
    runtime: () => async () => {
      let turn: DelegationTurn;
      const provider: WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["chat"], connectors: false, approvals: false, models: [] }; },
        async openSession(input) {
          return {
            ...input, id: randomUUID(), providerId: "gemini", status: "ready",
            conversationId: input.conversationId ?? convId,
            kind: "saved", createdAt: now(), updatedAt: now(),
          };
        },
        async submitTurn(session, input) {
          return turn = {
            id: randomUUID(), sessionId: session.id, prompt: input.prompt,
            answer: "done", completedAt: now(),
            status: "completed", submissionState: "submitted", createdAt: now(), updatedAt: now(),
          };
        },
        async observeTurn() { return turn; },
        async closeSession() {},
        async renameCreatedConversation() {
          renameCalls++;
          if (throwOnRepair) throw new DOMException("Unexpected repair failure", "TimeoutError");
        },
      };
      return { provider, async close() {} };
    },
    close: async () => {},
  });
  const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, async () => { throw Error("unexpected broker start"); });
  try {
    // 1. First turn + eligible Tela-created Gemini follow-up both reach renameCreatedConversation.
    const first = await invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "turn one" } }) as { session: { id: string } };
    expect(renameCalls).toBe(1);
    events.length = 0;
    const second = await invoke({ kind: "ask", request: { ...scope, mode: "chat", sessionId: first.session.id, followUp: true, prompt: "turn two" } });
    expect(second).toMatchObject({ turn: { status: "completed", answer: "done" } });
    expect(renameCalls).toBe(2);
    expect(events.filter(e => e.stage === "web_history_rename_skipped")).toHaveLength(0);

    // 2. Unexpected error during follow-up repair never fails ask delivery.
    events.length = 0;
    throwOnRepair = true;
    const third = await invoke({ kind: "ask", request: { ...scope, mode: "chat", sessionId: first.session.id, followUp: true, prompt: "turn three" } });
    expect(third).toMatchObject({ turn: { status: "completed", answer: "done" } });
    expect(renameCalls).toBe(3);
    expect(events.find(e => e.stage === "web_history_mutation_unproven")).toMatchObject({
      action: "rename", phase: "eligibility", provider_kind: "gemini", reason_class: "timeout", conversation_fingerprint: convFp,
    });
    throwOnRepair = false;

    // 3. Reused Gemini conversation whose ownership is not "created" is skipped without invoking renameCreatedConversation.
    const saved = archive.read(first.session.id)!;
    const adopted = archive.save({
      session: { ...saved.session, providerId: "gemini", id: "adopted-gemini-session", ownership: "adopted" },
      turns: saved.turns.map(t => ({ ...t, sessionId: "adopted-gemini-session" })),
    });
    events.length = 0;
    await invoke({ kind: "ask", request: { ...scope, mode: "chat", sessionId: adopted.session.id, followUp: true, prompt: "turn on adopted" } });
    expect(renameCalls).toBe(3);
    expect(events.find(e => e.stage === "web_history_rename_skipped")).toMatchObject({
      phase: "eligibility", provider_kind: "gemini", skip_reason: "reused_conversation", conversation_fingerprint: convFp,
    });
  } finally { stop?.(); await broker.close(); f.cleanup(); }
}, 10000);

test("broker admission rejects a disabled provider cleanly as not_submitted without starting a runtime", async () => {
  const f = profileFixture();
  const scope = { providerId: "ai-studio", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  let runtimeCalls = 0;
  const broker = await serveProfileBroker({
    scope,
    config: () => parseWebDelegationConfig({}),
    archive,
    idleMilliseconds: 1000,
    runtime: () => async () => {
      runtimeCalls++;
      throw Error("disabled provider must not start a runtime");
    },
    close: async () => {},
  });
  try {
    const error = await invokeProfileBroker(scope, { kind: "ask", request: { ...scope, mode: "playground", prompt: "blocked" } },
      async () => { throw Error("unexpected broker start"); }).catch(e => e);
    expect(error).toBeInstanceOf(WebAskRefusal);
    expect(error).toMatchObject({ code: "invalid_request", stage: "broker_admission", submissionState: "not_submitted" });
    expect(runtimeCalls).toBe(0);
  } finally { await broker.close(); f.cleanup(); }
});

test("live broker enforces per-profile disable for new asks, cleanup, and alternatives while preserving the live job", async () => {
  const f = profileFixture();
  const slot1 = { providerId: "gemini", profileSlot: 1 } as const;
  const slot2 = { providerId: "gemini", profileSlot: 2 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  mkdirSync(resolveWebProfile("gemini", 2).userDataDir, { recursive: true });
  seedCleanupChat(archive, 1, 2);
  let slot2Enabled = true;
  const liveConfig = () => parseWebDelegationConfig({
    providers: {
      gemini: {
        enabled: true,
        concurrency: 1,
        profiles: { "2": { enabled: slot2Enabled, alias: "Work" } },
      },
      "ai-studio": { enabled: false },
    },
  });
  const started = deferred(), finish = deferred();
  let cleanupCalls = 0;
  let runtimeCalls = 0;
  let broker2Revision = 0;
  let broker2Done = false;
  const broker2 = await serveProfileBroker({
    scope: slot2,
    archive,
    config: liveConfig,
    idleMilliseconds: 80,
    runtime: () => async () => {
      runtimeCalls++;
      const sessionId = "live-slot2-session";
      return {
        provider: {
          id: "gemini",
          async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
          async openSession(input) {
            return { ...input, id: sessionId, providerId: "gemini", status: "ready", conversationId: randomUUID(), createdAt: now(), updatedAt: now() };
          },
          async submitTurn(session, input) {
            started.resolve();
            return { id: "live-turn", sessionId: session.id, prompt: input.prompt, status: "running", submissionState: "submitted", createdAt: now(), updatedAt: now() };
          },
          async turnRevision() { return broker2Revision; },
          async waitForTurnChange(_session, _id, seen) {
            if (seen === broker2Revision) await finish.promise;
          },
          async observeTurn(session, id) {
            return broker2Done
              ? { id, sessionId: session.id, prompt: "in-flight", answer: "completed-in-flight", status: "completed", submissionState: "submitted", createdAt: now(), updatedAt: now(), completedAt: now() }
              : { id, sessionId: session.id, prompt: "in-flight", status: "running", submissionState: "submitted", createdAt: now(), updatedAt: now() };
          },
          async closeSession() {},
          async cleanupConversation() { cleanupCalls++; return "deleted"; },
        },
        async close() {},
      };
    },
    close: async () => {},
  });
  const broker1 = await serveProfileBroker({
    scope: slot1,
    archive,
    config: liveConfig,
    idleMilliseconds: 1000,
    runtime: () => async () => ({
      provider: {
        id: "gemini",
        async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) { return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", conversationId: randomUUID(), createdAt: now(), updatedAt: now() }; },
        async submitTurn(session, input) {
          await finish.promise;
          return { id: randomUUID(), sessionId: session.id, prompt: input.prompt, answer: "slot1-ok", status: "completed", submissionState: "submitted", createdAt: now(), updatedAt: now(), completedAt: now() };
        },
        async observeTurn() { return undefined; },
        async closeSession() {},
      },
      async close() {},
    }),
    close: async () => {},
  });
  const invoke = (scope: ProfileScope, message: BrokerRequest, progress?: (line: string) => void) =>
    invokeProfileBroker(scope, message, async () => { throw Error("unexpected broker start"); }, progress);
  try {
    // Start an accepted job on slot 2, then toggle slot 2 off live while it is running.
    const accepted = deferred();
    let receipt = "";
    const inFlight = invoke(slot2, { kind: "ask", request: { ...slot2, mode: "chat", prompt: "in-flight" } }, line => {
      if (line.startsWith("submitted ")) { receipt = line; accepted.resolve(); }
    });
    await started.promise;
    await accepted.promise;
    expect(receipt).toContain("session_id=live-slot2-session turn_id=live-turn");
    const options = { archive, config: liveConfig() };
    expect(await runWebCommand(["sessions", "--provider", "gemini", "--slot", "2", "--brief", "--limit", "1"], options))
      .toMatchObject({ sessions: [{ sessionId: "live-slot2-session", state: "running", nextAction: "wait" }] });
    expect(await runWebCommand(["transcripts", "--session", "live-slot2-session"], options))
      .toMatchObject({ transcripts: [{ session: { status: "running" }, nextAction: "wait" }] });
    slot2Enabled = false;

    // A new ask on disabled slot 2 is rejected at broker admission without starting another runtime.
    const rejected = await invoke(slot2, { kind: "ask", request: { ...slot2, mode: "chat", prompt: "blocked-new" } }).catch(e => e);
    expect(rejected).toBeInstanceOf(WebAskRefusal);
    expect(rejected).toMatchObject({ code: "invalid_request", stage: "broker_admission", submissionState: "not_submitted" });
    expect((rejected as Error).message).toContain('gemini slot 2 ("Work") is disabled');
    expect(runtimeCalls).toBe(1);

    // Slot 1 hits capacity=1 and MUST NOT list disabled slot 2 in alternatives.
    const slot1Busy = invoke(slot1, { kind: "ask", request: { ...slot1, mode: "chat", prompt: "slot1-job" } });
    await new Promise(resolve => setTimeout(resolve, 25));
    const cap = await invoke(slot1, { kind: "ask", request: { ...slot1, mode: "chat", prompt: "slot1-second" } });
    expect(cap).toMatchObject({ error: "profile_capacity", profileSlot: 1, alternatives: [] });

    broker2Done = true; broker2Revision++; finish.resolve();
    expect(await inFlight).toMatchObject({ turn: { status: "completed", answer: "completed-in-flight" } });
    expect(await slot1Busy).toMatchObject({ turn: { status: "completed", answer: "slot1-ok" } });

    // Wait for broker2 idle retirement: automatic cleanup MUST NOT run on disabled slot 2.
    await broker2.closed;
    expect(cleanupCalls).toBe(0);
  } finally { broker2Done = true; broker2Revision++; finish.resolve(); await broker1.close(); await broker2.close(); f.cleanup(); }
});

test("live broker allows joining and cancel while refusing steer on a disabled Gemini profile", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 2 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const taskDir = join(f.root, "gemini-tasks", "Profile2");
  const started = deferred();
  const events = new EventEmitter();
  let slot2Enabled = true;
  let cancelCalls = 0;
  let revision = 0;
  let turnStatus: "running" | "cancelled" = "running";
  const broker = await serveProfileBroker({
    scope,
    archive,
    config: () => parseWebDelegationConfig({
      providers: { gemini: { enabled: true, profiles: { "2": { enabled: slot2Enabled, alias: "Secondary" } } } },
    }),
    idleMilliseconds: 1000,
    runtime: () => async () => {
      let session: DelegationSession;
      let turnId: string = randomUUID();
      let createdAt = now();
      const steering: { prompt: string; steeringId: string; baselineUserCount: number; baselineAssistantCount: number }[] = [];
      const provider: GeminiTaskProvider & WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          session = { ...input, id: randomUUID(), providerId: "gemini", status: "ready", createdAt: now(), updatedAt: now() };
          return session;
        },
        async submitTurn(_session, input) {
          turnId = randomUUID(); createdAt = now();
          return { id: turnId, sessionId: session.id, prompt: input.prompt, status: "running", submissionState: "submitted", createdAt, updatedAt: createdAt };
        },
        async turnRevision() { return revision; },
        async waitForTurnChange(_session, _id, seen, signal) {
          if (seen === revision) await once(events, "change", { ...(signal ? { signal } : {}) });
        },
        async observeTurn() {
          started.resolve();
          return { id: turnId, sessionId: session.id, prompt: "run task", status: turnStatus, submissionState: "submitted", createdAt, updatedAt: now(), ...(turnStatus === "cancelled" ? { completedAt: now() } : {}) };
        },
        getConversationId() { return "conversation-slot2"; },
        getTurnCheckpoint() { return { id: turnId, prompt: "run task", createdAt, baselineUserCount: 0, baselineAssistantCount: 0, steering }; },
        restoreTurn(_session, checkpoint) { ({ id: turnId, createdAt } = checkpoint); },
        async steerTask() { throw Error("steerTask must not run on disabled profile"); },
        async cancelTurn() {
          cancelCalls++;
          turnStatus = "cancelled";
          revision++;
          events.emit("change");
          return true;
        },
        async approvePendingToolCall() { throw Error("unexpected approval"); },
        async observeApprovalProgress() { throw Error("unexpected approval"); },
        async closeSession() {},
      };
      const adapter = new GeminiTaskAdapter({ provider, profileSlot: 2, storageDirectory: taskDir });
      return { provider, geminiTasks: adapter, close: () => adapter.close() };
    },
    close: async () => {},
  });
  const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, async () => { throw Error("unexpected broker start"); });
  try {
    const askPromise = invoke({ kind: "ask", request: { ...scope, mode: "task", prompt: "run task" } });
    await started.promise;
    const sessionId = archive.list()[0]!.session.id;
    slot2Enabled = false;

    const steerErr = await invoke({
      kind: "control",
      request: { command: "steer", providerId: "gemini", mode: "task", profileSlot: 2, sessionId, instruction: "do more" },
    }).catch(e => e);
    expect(isCliRefusalError(steerErr)).toBe(true);
    expect((steerErr as Error).message).toContain('gemini slot 2 ("Secondary") is disabled');

    // Empty-stdin observation on the accepted Task still joins the live job while its slot is disabled.
    const joined = invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId, prompt: "" } });
    const cancelResult = await invoke({
      kind: "control",
      request: { command: "cancel", providerId: "gemini", mode: "task", profileSlot: 2, sessionId },
    });
    expect(cancelResult).toMatchObject({ status: "cancelled", confirmed: true, profileSlot: 2 });
    expect(cancelCalls).toBe(1);
    expect(await askPromise).toMatchObject({ turn: { status: "cancelled" } });
    expect(await joined).toMatchObject({ turn: { status: "cancelled" } });
  } finally { turnStatus = "cancelled"; revision++; events.emit("change"); await broker.close(); f.cleanup(); }
});

test("broker correlates submitted receipt and final outcome once per ask across observations, joins, and failure classes", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const priorDiag = process.env.TELA_DIAGNOSTIC_FILE;
  const diagPath = join(f.root, "web.diagnostics.jsonl");
  process.env.TELA_DIAGNOSTIC_FILE = diagPath;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const taskDir = join(f.root, "gemini-tasks", "Profile1");
  const seen: StructuralDiagnosticEvent[] = [];
  const stopObserving = observeDiagnosticEvents(event => { seen.push(event); });
  const firstObserved = deferred();
  const secondObserved = deferred();
  const finishCompleted = deferred();
  const events = new EventEmitter();
  let revision = 0;
  let observeCalls = 0;
  let taskCompleted = false;
  let failArchiveSave = false;
  const originalSave = archive.save.bind(archive);
  archive.save = ((record) => {
    if (failArchiveSave) throw new Error("disk full on transcript save");
    return originalSave(record);
  }) as typeof archive.save;

  const broker = await serveProfileBroker({
    scope,
    archive,
    config: () => parseWebDelegationConfig({ providers: { gemini: { enabled: true } } }),
    idleMilliseconds: 1000,
    runtime: () => async (selection) => {
      let session: DelegationSession;
      let turnId: string = randomUUID();
      let createdAt = now();
      let prompt = "";
      const provider: GeminiTaskProvider & WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["task", "chat"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          emitDiagnosticEvent("tela_work", "web_composer_waiting", {
            provider_kind: "gemini", status: "waiting",
          });
          if (selection.model === "fail-open") {
            throw new DelegationProviderFailureError("composer unavailable", classifyDelegationFailure({ code: "provider_error", submissionState: "not_submitted" }));
          }
          session = { ...input, id: randomUUID(), providerId: "gemini", status: "ready", createdAt: now(), updatedAt: now() };
          return session;
        },
        async submitTurn(_session, input) {
          prompt = input.prompt;
          turnId = randomUUID();
          createdAt = now();
          return { id: turnId, sessionId: session.id, prompt, status: "running", submissionState: "submitted", createdAt, updatedAt: createdAt };
        },
        async turnRevision() { return revision; },
        async waitForTurnChange(_session, _id, rev, signal) {
          if (rev === revision) await once(events, "change", { ...(signal ? { signal } : {}) });
        },
        async observeTurn() {
          if (prompt === "secret-observer-fail") throw new Error("observer disconnected");
          if (prompt === "secret-archive-fail") {
            failArchiveSave = true;
            return { id: turnId, sessionId: session.id, prompt, status: "completed", submissionState: "submitted", answer: "secret-archive-answer", createdAt, updatedAt: now(), completedAt: now() };
          }
          observeCalls++;
          if (observeCalls === 1) firstObserved.resolve();
          if (observeCalls === 2) secondObserved.resolve();
          return {
            id: turnId, sessionId: session.id, prompt,
            status: taskCompleted ? "completed" : "running",
            submissionState: "submitted",
            ...(taskCompleted ? { answer: "secret-completed-answer", completedAt: now() } : {}),
            createdAt, updatedAt: now(),
          };
        },
        getConversationId() { return "conv-secret-id"; },
        getTurnCheckpoint() { return { id: turnId, prompt, createdAt, baselineUserCount: 0, baselineAssistantCount: 0, steering: [] }; },
        restoreTurn(_session, checkpoint) { ({ id: turnId, createdAt } = checkpoint); },
        async steerTask() {},
        async cancelTurn() { return false; },
        async approvePendingToolCall() { throw new Error("unused"); },
        async observeApprovalProgress() { throw new Error("unused"); },
        async closeSession() {},
      };
      const adapter = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: taskDir });
      return { provider, geminiTasks: adapter, close: () => adapter.close() };
    },
    close: async () => {},
  });
  const invoke = (message: BrokerRequest, progress?: (line: string) => void) =>
    invokeProfileBroker(scope, message, async () => { throw new Error("unexpected broker start"); }, progress);
  const scopeFp = diagnosticFingerprint("gemini:1");
  try {
    // 1) Completed Gemini Task with multiple observations + live joiner -> 1 receipt, 1 outcome, shared request_fingerprint.
    const ownerProgress: string[] = [];
    const joinProgress: string[] = [];
    const joinReceipt = deferred();
    const completedPromise = invoke({ kind: "ask", request: { ...scope, mode: "task", prompt: "secret-completed-prompt" } }, line => ownerProgress.push(line)) as Promise<WebAskCommandResult>;
    await firstObserved.promise;
    const sessionId = archive.list()[0]!.session.id;
    const joinedPromise = invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId, prompt: "" } }, line => {
      joinProgress.push(line);
      if (line.startsWith("submitted ")) joinReceipt.resolve();
    }) as Promise<WebAskCommandResult>;
    await joinReceipt.promise;
    revision++; events.emit("change");
    await secondObserved.promise;
    taskCompleted = true; revision++; events.emit("change");
    const completed = await completedPromise;
    const joined = await joinedPromise;
    expect(ownerProgress.filter(line => line.startsWith("submitted "))).toHaveLength(1);
    expect(joinProgress.filter(line => line.startsWith("submitted "))).toHaveLength(1);
    const completedFp = brokerRequestFingerprint(completed);
    expect(completedFp).toMatch(/^[a-f0-9]{24}$/);
    expect(brokerRequestFingerprint(joined)).toBe(completedFp);
    expect(JSON.stringify(completed)).not.toContain("requestFingerprint");

    // 2) Pre-send refusal on provider_open (Chat mode throws WebAskRefusal) -> 0 receipts, 1 outcome.
    const refused = await invoke({ kind: "ask", request: { ...scope, mode: "chat", model: "fail-open", prompt: "secret-refused-prompt" } }).catch(e => e);
    expect(refused).toBeInstanceOf(WebAskRefusal);
    const refusedFp = (refused as WebAskRefusal).requestFingerprint;
    expect(refusedFp).toMatch(/^[a-f0-9]{24}$/);

    // 3) Confirmed submission with observer error -> 1 receipt, 1 submitted_observer_error outcome.
    const observerFailed = await invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "secret-observer-fail" } }) as WebAskCommandResult;
    const observerFp = brokerRequestFingerprint(observerFailed);
    expect(observerFp).toMatch(/^[a-f0-9]{24}$/);

    // 4) Confirmed submission with archive failure -> 1 receipt, 1 archive_failed outcome.
    const archiveFailed = await invoke({ kind: "ask", request: { ...scope, mode: "chat", prompt: "secret-archive-fail" } }) as WebAskCommandResult;
    const archiveFp = brokerRequestFingerprint(archiveFailed);
    expect(archiveFp).toMatch(/^[a-f0-9]{24}$/);

    const persisted = readDiagnosticTail(diagPath).events;
    const byReq = (fp: string) => persisted.filter(event => event.request_fingerprint === fp);

    expect(byReq(completedFp!).filter(e => e.stage === "web_composer_waiting")).toHaveLength(1);
    expect(byReq(completedFp!).filter(e => e.stage === "web_ask_submitted_receipt")).toEqual([expect.objectContaining({
      event: "tela_work", stage: "web_ask_submitted_receipt", scope_fingerprint: scopeFp,
      provider_kind: "gemini", profile_slot: 1, mode: "task", kind: "new",
      delegation_fingerprint: diagnosticFingerprint(completed.session.id),
      turn_fingerprint: diagnosticFingerprint(completed.turn.id),
      task_fingerprint: diagnosticFingerprint(completed.taskId!),
      status: "running", state: "submitted", submitted: true, archive_error: false,
    })]);
    expect(byReq(completedFp!).filter(e => e.stage === "web_ask_outcome")).toEqual([expect.objectContaining({
      event: "tela_work", stage: "web_ask_outcome", scope_fingerprint: scopeFp,
      provider_kind: "gemini", profile_slot: 1, mode: "task", kind: "new",
      delegation_fingerprint: diagnosticFingerprint(completed.session.id),
      turn_fingerprint: diagnosticFingerprint(completed.turn.id),
      task_fingerprint: diagnosticFingerprint(completed.taskId!),
      outcome: "completed", status: "completed", state: "submitted", submitted: true,
      receipt_emitted: true, archive_error: false, observation_error: false, runtime_error: false,
    })]);

    expect(byReq(refusedFp!).filter(e => e.stage === "web_ask_submitted_receipt")).toHaveLength(0);
    expect(byReq(refusedFp!).filter(e => e.stage === "web_ask_outcome")).toEqual([expect.objectContaining({
      stage: "web_ask_outcome", scope_fingerprint: scopeFp, provider_kind: "gemini", profile_slot: 1, mode: "chat", kind: "new",
      outcome: "pre_send_refusal", status: "refused", state: "not_submitted", submitted: false,
      receipt_emitted: false, failure_stage: "provider_open", reason_class: "provider_error",
    })]);

    expect(byReq(observerFp!).filter(e => e.stage === "web_ask_submitted_receipt")).toHaveLength(1);
    expect(byReq(observerFp!).filter(e => e.stage === "web_ask_outcome")).toEqual([expect.objectContaining({
      stage: "web_ask_outcome", scope_fingerprint: scopeFp, outcome: "submitted_observer_error",
      state: "submitted", submitted: true, receipt_emitted: true, observation_error: true, archive_error: false,
      failure_stage: "observation",
    })]);

    expect(byReq(archiveFp!).filter(e => e.stage === "web_ask_submitted_receipt")).toHaveLength(1);
    expect(byReq(archiveFp!).filter(e => e.stage === "web_ask_outcome")).toEqual([expect.objectContaining({
      stage: "web_ask_outcome", scope_fingerprint: scopeFp, outcome: "archive_failed",
      state: "submitted", submitted: true, receipt_emitted: true, archive_error: true,
      failure_stage: "archive", reason_class: "transcript_unsaved",
    })]);

    const rawLog = readFileSync(diagPath, "utf8");
    for (const secret of ["secret-completed-prompt", "secret-completed-answer", "secret-refused-prompt", "secret-observer-fail", "secret-archive-fail", "secret-archive-answer", "conv-secret-id", completed.session.id, completed.turn.id, completed.taskId!]) {
      expect(rawLog).not.toContain(secret);
    }
    expect(seen.length).toBeGreaterThan(0);
  } finally {
    failArchiveSave = false;
    taskCompleted = true; revision++; events.emit("change"); finishCompleted.resolve();
    stopObserving?.();
    if (priorDiag === undefined) delete process.env.TELA_DIAGNOSTIC_FILE; else process.env.TELA_DIAGNOSTIC_FILE = priorDiag;
    await broker.close();
    f.cleanup();
  }
});

test.each(["attached", "detached"] as const)(
  "settled unproven Gemini Task releases local observer (%s), drops active to 0 for wait-idle, and recovers on read-only resume",
  async callerMode => {
    const f = profileFixture();
    const scope = { providerId: "gemini", profileSlot: 1 } as const;
    const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
    const directory = join(f.root, "gemini-tasks", "Profile1");
    const waiting = deferred(), detached = deferred();
    const events = new EventEmitter();
    let revision = 0, sends = 0, cancels = 0, restores = 0, readOnlyObservations = 0;
    let status: "running" | "completed" = "running";
    let unconfirmedReason: string | undefined;
    const emitChange = () => { revision++; events.emit("change"); };
    const stop = observeDiagnosticEvents(event => {
      if (event.stage === "web_observer_detached") detached.resolve();
    });
    const config = () => enabledWebConfig({ conversationPolicy: { cleanup: "manual" } });
    const startBroker = () => serveProfileBroker({
      scope, archive, config, idleMilliseconds: 60, detachedObservationMilliseconds: 60_000,
      runtime: () => async () => {
        let turnId: string, prompt: string, createdAt: string;
        const provider: GeminiTaskProvider & WebDelegationProvider = {
          id: "gemini",
          async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
          async openSession(input) {
            return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", createdAt: now(), updatedAt: now() };
          },
          async submitTurn(session, input) {
            sends++; prompt = input.prompt; turnId = randomUUID(); createdAt = now();
            return { id: turnId, sessionId: session.id, status: "running", submissionState: "submitted", prompt, createdAt, updatedAt: createdAt };
          },
          async turnRevision() { return revision; },
          async waitForTurnChange(_session, _id, seen, owner) {
            waiting.resolve();
            if (seen === revision) await once(events, "change", { ...(owner ? { signal: owner } : {}) });
          },
          async observeTurn(session, id, readOnly?: boolean) {
            if (readOnly) readOnlyObservations++;
            return {
              id, sessionId: session.id, status, submissionState: "submitted", prompt, createdAt, updatedAt: now(),
              ...(status === "completed" ? { answer: "recovered final answer", completedAt: now() } : {}),
            };
          },
          getObservationUnconfirmedReason() { return status === "running" ? unconfirmedReason : undefined; },
          getConversationId() { return "conv-stale-observer"; },
          getTurnCheckpoint() { return { id: turnId, prompt, createdAt, baselineUserCount: 0, baselineAssistantCount: 0 }; },
          restoreTurn(_session, checkpoint) { restores++; ({ id: turnId, prompt, createdAt } = checkpoint); },
          async closeSession() {},
          async steerTask() { throw Error("unexpected steering"); },
          async cancelTurn() { cancels++; return true; },
          async approvePendingToolCall() { throw Error("unexpected approval"); },
          async observeApprovalProgress() { throw Error("unexpected approval"); },
        };
        const adapter = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
        return { provider, geminiTasks: adapter, close: () => adapter.close() };
      },
      async close() {},
    });
    let broker = await startBroker();
    const start = async () => { throw Error("unexpected broker start"); };
    const invoke = (message: BrokerRequest) => invokeProfileBroker(scope, message, start);
    const sockets: ReturnType<typeof httpRequest>[] = [];
    try {
      let attachedPromise: Promise<unknown> | undefined;
      if (callerMode === "attached") {
        attachedPromise = invoke({ kind: "ask", request: { ...scope, mode: "task", prompt: "original task prompt" } });
      } else {
        const descriptor = JSON.parse(readFileSync(join(resolveWebProfile("gemini", 1).userDataDir, "tela-web-broker-v1.json"), "utf8"));
        const body = JSON.stringify({ kind: "ask", request: { ...scope, mode: "task", prompt: "original task prompt" } });
        const socket = httpRequest({
          host: "127.0.0.1", port: descriptor.port, path: "/web", method: "POST", agent: false,
          headers: { Authorization: "Bearer " + descriptor.token, "Content-Length": Buffer.byteLength(body) },
        }, response => response.resume());
        socket.on("error", () => {});
        sockets.push(socket);
        socket.end(body);
      }
      await waiting.promise;
      expect((await webCapacity(config(), "gemini")).find(row => row.profileSlot === 1)?.active).toBe(1);
      if (callerMode === "detached") {
        sockets[0]!.destroy();
        await detached.promise;
      }
      const saved = archive.list()[0]!;
      const sessionId = saved.session.id;

      // Start wait-idle while observer is still active; release should unblock it without waiting 60s.
      const waitIdle = waitForWebCapacityIdle(config(), "gemini", AbortSignal.timeout(5000));
      unconfirmedReason = "history_shape";
      emitChange();
      if (attachedPromise) {
        const released = await attachedPromise as WebAskCommandResult & { reconciliation?: { state: string; reason?: string } };
        expect(released.turn).toMatchObject({ status: "running", submissionState: "submitted" });
        expect(released.reconciliation).toEqual({ state: "unconfirmed", reason: "history_shape" });
        expect(released.observationError).toContain("history_shape");
        expect(released.observationError).toContain(`--session ${sessionId}`);
      }
      const idleProfiles = await waitIdle;
      expect(idleProfiles.every(row => row.brokerState === "stopped" && row.active === 0)).toBe(true);
      await broker.closed;
      expect(sends).toBe(1);
      expect(cancels).toBe(0);
      expect(archive.read(sessionId)?.turns[0]).toMatchObject({ status: "running", submissionState: "submitted" });

      // Later read-only resume with the same --session recovers the matching completed answer without resending.
      unconfirmedReason = undefined;
      status = "completed";
      broker = await startBroker();
      const resumed = await invoke({ kind: "ask", request: { ...scope, mode: "task", sessionId, prompt: "" } }) as WebAskCommandResult;
      expect(resumed.turn).toMatchObject({ id: saved.turns[0]!.id, status: "completed", answer: "recovered final answer" });
      expect(sends).toBe(1);
      expect(cancels).toBe(0);
      expect({ restores, readOnlyObservations }).toEqual({ restores: 1, readOnlyObservations: 0 });
    } finally {
      sockets.forEach(socket => socket.destroy());
      status = "completed"; emitChange();
      await broker.close();
      stop?.();
      f.cleanup();
    }
  },
  10000,
);

test("sending, approval, and generating Gemini Tasks remain protected from stale-observer release", async () => {
  const f = profileFixture();
  const scope = { providerId: "gemini", profileSlot: 1 } as const;
  const archive = new FileTranscriptArchive({ directory: join(f.root, "archive") });
  const directory = join(f.root, "gemini-tasks", "Profile1");
  const submitEntered = deferred(), releaseSubmit = deferred(), generatingEntered = deferred(), approvalEntered = deferred();
  const events = new EventEmitter();
  let revision = 0, sends = 0;
  let status: "running" | "waiting_approval" | "completed" = "running";
  const emitChange = () => { revision++; events.emit("change"); };
  const config = () => enabledWebConfig({ conversationPolicy: { cleanup: "manual" } });
  const broker = await serveProfileBroker({
    scope, archive, config, idleMilliseconds: 60,
    runtime: signal => async () => {
      let turnId: string, prompt: string, createdAt: string;
      const provider: GeminiTaskProvider & WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", createdAt: now(), updatedAt: now() };
        },
        async submitTurn(session, input) {
          submitEntered.resolve();
          await releaseSubmit.promise;
          sends++; prompt = input.prompt; turnId = randomUUID(); createdAt = now();
          return { id: turnId, sessionId: session.id, status: "running", submissionState: "submitted", prompt, createdAt, updatedAt: createdAt };
        },
        async turnRevision() { return revision; },
        async waitForTurnChange(_session, _id, seen, owner) {
          generatingEntered.resolve();
          if (seen === revision) await once(events, "change", { ...(owner ? { signal: owner } : {}) });
        },
        async observeTurn(session, id) {
          return {
            id, sessionId: session.id, status, submissionState: "submitted", prompt, createdAt, updatedAt: now(),
            ...(status === "waiting_approval" ? { pendingApproval: { cardCount: 1, reason: "disabled" as const } } : {}),
            ...(status === "completed" ? { answer: "protected final answer", completedAt: now() } : {}),
          };
        },
        getObservationUnconfirmedReason() { return undefined; },
        getConversationId() { return "conv-protected"; },
        getTurnCheckpoint() { return { id: turnId, prompt, createdAt, baselineUserCount: 0, baselineAssistantCount: 0 }; },
        restoreTurn(_session, checkpoint) { ({ id: turnId, prompt, createdAt } = checkpoint); },
        async closeSession() {},
        async steerTask() { throw Error("unexpected steering"); },
        async cancelTurn() { throw Error("unexpected cancel"); },
        async approvePendingToolCall() { throw Error("unexpected approval"); },
        async observeApprovalProgress() { throw Error("unexpected approval"); },
      };
      const adapter = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: directory });
      return {
        provider, geminiTasks: adapter, close: () => adapter.close(),
        async continueAfterApproval(_pending, resume) {
          approvalEntered.resolve();
          await once(events, "change", { signal });
          return resume(signal);
        },
      };
    },
    async close() {},
  });
  try {
    const askPromise = invokeProfileBroker(scope, { kind: "ask", request: { ...scope, mode: "task", prompt: "protected work" } },
      async () => { throw Error("unexpected broker start"); });
    // 1) Protected while sending.
    await submitEntered.promise;
    expect((await webCapacity(config(), "gemini")).find(row => row.profileSlot === 1)?.active).toBe(1);
    releaseSubmit.resolve();

    // 2) Protected while actively generating.
    await generatingEntered.promise;
    expect((await webCapacity(config(), "gemini")).find(row => row.profileSlot === 1)?.active).toBe(1);

    // 3) Protected while waiting for approval.
    status = "waiting_approval";
    emitChange();
    await approvalEntered.promise;
    expect((await webCapacity(config(), "gemini")).find(row => row.profileSlot === 1)?.active).toBe(1);

    // 4) Completes cleanly once approval finishes.
    status = "completed";
    emitChange();
    const completed = await askPromise as WebAskCommandResult;
    expect(completed.turn).toMatchObject({ status: "completed", answer: "protected final answer" });
    expect(sends).toBe(1);
  } finally {
    releaseSubmit.resolve();
    status = "completed"; emitChange();
    await broker.close();
    f.cleanup();
  }
});
