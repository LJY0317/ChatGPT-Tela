import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileTranscriptArchive, WebDelegationManager, WebDelegationOrchestrator, conversationPolicy, conversationBodyFingerprint, parseWebDelegationConfig,
  type DelegationSession, type DelegationTurn, type ProviderModel, type WebDelegationProvider,
  type WebExecutionMode, type WebProviderId,
} from "./index";
import { classifyDelegationFailure, DelegationProviderFailureError } from "./failure";

const fixtureTime = Date.now();
const timestamp = new Date(fixtureTime).toISOString();
const finishedAt = new Date(fixtureTime + 1000).toISOString();

type Step = "running" | "waiting_approval" | "completed" | "failed" | Error
  | ((turn: DelegationTurn) => Promise<DelegationTurn>);

function provider(id: WebProviderId, prefix: string = id, exposeMetadata = true) {
  const modes: readonly WebExecutionMode[] = id === "chatgpt" ? ["chat"] : ["chat", "task"];
  const opens: { mode: WebExecutionMode; profileSlot: number; conversationId?: string }[] = [];
  const prompts: string[] = [];
  const closes: string[] = [];
  const discoveries: WebExecutionMode[] = [];
  const steps: Step[] = [];
  const states = new Map<string, { conversationId?: string; turns: Map<string, DelegationTurn> }>();
  let submitError: Error | undefined;
  let openError: ((input: { mode: WebExecutionMode; profileSlot: number; conversationId?: string }) => Error | undefined) | undefined;
  let submitErrorFn: ((session: DelegationSession, prompt: string) => Error | undefined) | undefined;
  let discoveryError: Error | undefined;
  const model = (mode: WebExecutionMode): ProviderModel => ({
    selectionId: id + "-model", displayName: "Observed model", provider: id, mode,
    available: true, locked: false, supportsAuto: false, reasoningEfforts: ["high"],
  });
  const adapter: WebDelegationProvider = {
    id,
    async getCapabilities() {
      return { modes, connectors: true, approvals: true, models: id === "chatgpt" ? [model("chat")] : [] };
    },
    async openSession(input) {
      opens.push(input);
      const err = openError?.(input);
      if (err) throw err;
      const session: DelegationSession = {
        id: prefix + "-session-" + opens.length, providerId: id, ...input,
        status: "ready", createdAt: timestamp, updatedAt: timestamp,
        ...(input.expectedAccountFingerprint ? { accountFingerprint: input.expectedAccountFingerprint } : {}),
      };
      states.set(session.id, { ...(input.conversationId ? { conversationId: input.conversationId } : {}), turns: new Map() });
      return session;
    },
    async submitTurn(session, input) {
      prompts.push(input.prompt);
      if (submitError) throw submitError;
      const err = submitErrorFn?.(session, input.prompt);
      if (err) throw err;
      const state = states.get(session.id)!;
      state.conversationId ??= session.id + "-conversation";
      const turn: DelegationTurn = {
        id: prefix + "-turn-" + prompts.length, sessionId: session.id, status: "running",
        prompt: input.prompt, createdAt: timestamp, updatedAt: timestamp,
      };
      state.turns.set(turn.id, turn);
      return turn;
    },
    async observeTurn(session, turnId) {
      const state = states.get(session.id)!;
      const previous = state.turns.get(turnId);
      if (!previous) return undefined;
      const step = steps.shift() ?? "completed";
      if (step instanceof Error) throw step;
      const turn: DelegationTurn = typeof step === "function" ? await step(previous) : {
        ...previous, status: step, updatedAt: finishedAt,
        ...(step === "completed" ? { answer: "  정확한 응답\n", completedAt: finishedAt } : {}),
        ...(step === "failed" ? { error: "provider failure", completedAt: finishedAt } : {}),
      };
      state.turns.set(turn.id, turn);
      return turn;
    },
    getConversationId(session) { return states.get(session.id)?.conversationId; },
    async closeSession(session) { closes.push(session.id); states.delete(session.id); },
    ...(id === "gemini" ? { async discoverModels(session: DelegationSession) {
      discoveries.push(session.mode);
      if (discoveryError) throw discoveryError;
      return [model(session.mode)];
    } } : {}),
    ...(exposeMetadata ? { getTranscript(session: DelegationSession) {
      const state = states.get(session.id)!;
      return {
        session: { ...session, ...(state.conversationId ? { conversationId: state.conversationId } : {}) },
        turns: [...state.turns.values()],
        ...(state.turns.size ? { model: model(session.mode), reasoningEffort: "high" } : {}),
      };
    } } : {}),
  };
  return { adapter, opens, prompts, closes, discoveries, steps,
    failSubmit(error?: Error) { submitError = error; },
    failOpenWhen(fn?: (input: { mode: WebExecutionMode; profileSlot: number; conversationId?: string }) => Error | undefined) { openError = fn; },
    failSubmitWhen(fn?: (session: DelegationSession, prompt: string) => Error | undefined) { submitErrorFn = fn; },
    failDiscovery(error: Error) { discoveryError = error; },
    changeConversation(sessionId: string, conversationId: string) { states.get(sessionId)!.conversationId = conversationId; },
  };
}

async function withArchive(run: (archive: FileTranscriptArchive) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "tela-orchestrator-"));
  try { await run(new FileTranscriptArchive({ directory: root })); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function enabledConfig(
  providers: readonly WebProviderId[] = ["chatgpt"],
  extra: Record<string, unknown> = {},
) {
  const extraProviders = (extra.providers as Record<string, Record<string, unknown>> | undefined) ?? {};
  const merged: Record<string, Record<string, unknown>> = {};
  for (const id of providers) merged[id] = { enabled: true, ...(extraProviders[id] ?? {}) };
  for (const [id, entry] of Object.entries(extraProviders)) if (!(id in merged)) merged[id] = entry;
  return parseWebDelegationConfig({ ...extra, providers: merged });
}

test("a pre-send checkpoint survives an uncertain ChatGPT receipt without being promoted to a submitted session", () => withArchive(async archive => {
  const base = provider("chatgpt");
  const checkpoint = { questionFingerprint: "z".repeat(43), baselineUserKeys: ["before"],
    baselineLineageAnchors: ["before-anchor"], baselineComplete: true,
    conversationId: "00000000-1111-2222-3333-444444444444" };
  const adapter: WebDelegationProvider = { ...base.adapter,
    async submitTurn(_session, input) {
      await input.onRecoveryCheckpoint?.((({ conversationId: _id, ...rest }) => rest)(checkpoint));
      await input.onRecoveryCheckpoint?.(checkpoint);
      throw new Error("acceptance receipt lost after send");
    },
  };
  const manager = new WebDelegationManager([adapter]);
  const result = await new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["chatgpt"]), pollIntervalMs: 1 }).ask({
    providerId: "chatgpt", prompt: "sensitive original prompt",
  });
  expect(result.turn).toMatchObject({ submissionState: "unconfirmed", status: "failed", chatGptRecovery: checkpoint });
  expect(result.session.conversationId).toBeUndefined();
  expect(archive.read(result.session.id)?.turns[0]?.chatGptRecovery).toEqual(checkpoint);
  expect(archive.read(result.session.id)?.turns).toHaveLength(1);
}));

test("ask applies defaults, preserves exact content, and reuses the owning live session", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const gemini = provider("gemini");
  const manager = new WebDelegationManager([chatgpt.adapter, gemini.adapter]);
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["chatgpt"]), pollIntervalMs: 1 });
  const prompt = "  원문 질문\r\nsecond line\n";
  chatgpt.steps.push("running", "completed");
  const first = await orchestrator.ask({ prompt });
  expect(first.session).toMatchObject({ providerId: "chatgpt", mode: "chat", profileSlot: 1,
    conversationId: first.session.id + "-conversation", updatedAt: finishedAt });
  expect(first.turn).toMatchObject({ status: "completed", prompt, answer: "  정확한 응답\n" });
  expect(archive.read(first.session.id)).toEqual(first.transcript);
  expect(first.transcript).toMatchObject({ model: { provider: "chatgpt", mode: "chat", selectionId: "chatgpt-model" }, reasoningEffort: "high" });

  const changed = new WebDelegationOrchestrator({ manager, archive,
    config: enabledConfig(["chatgpt", "gemini"], { providers: { gemini: { mode: "task" } } }) });
  const second = await changed.ask({ sessionId: first.session.id, prompt: "follow-up" });
  expect(second.session.id).toBe(first.session.id);
  const third = await changed.ask({ providerId: "chatgpt", conversationId: first.session.conversationId!, prompt: "again" });
  expect(third.session.id).toBe(first.session.id);
  expect(chatgpt.opens).toHaveLength(1);
  expect(gemini.opens).toHaveLength(0);
  expect(chatgpt.prompts).toEqual([prompt, "follow-up", "again"]);
  expect(third.transcript?.turns.map(turn => turn.prompt)).toEqual(chatgpt.prompts);
  await expect(changed.ask({ sessionId: first.session.id, providerId: "gemini", prompt: "wrong owner" })).rejects.toThrow("session owner");
  await expect(changed.ask({ sessionId: first.session.id, conversationId: "foreign", prompt: "wrong conversation" })).rejects.toThrow("session owner");
  expect(chatgpt.prompts).toHaveLength(3);
}));

test("model discovery uses the selected enabled provider and releases its disposable session", () => withArchive(async archive => {
  const gemini = provider("gemini", "gemini", false);
  const chatgpt = provider("chatgpt");
  const manager = new WebDelegationManager([chatgpt.adapter, gemini.adapter]);
  const config = enabledConfig(["gemini"], { providers: { gemini: { mode: "task" } } });
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config, profileSlot: 2 });
  expect(await orchestrator.listModels()).toMatchObject([{ provider: "gemini", mode: "task" }]);
  expect(gemini.discoveries).toEqual(["task"]);
  expect(gemini.opens).toEqual([{ mode: "task", profileSlot: 2 }]);
  expect(gemini.closes).toHaveLength(1);
  expect(manager.listSessions()).toEqual([]);
  const both = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["chatgpt", "gemini"]), profileSlot: 2 });
  expect(await both.listModels({ providerId: "chatgpt" })).toMatchObject([{ provider: "chatgpt", mode: "chat" }]);
  expect(chatgpt.opens).toHaveLength(0);
  await expect(orchestrator.listModels({ profileSlot: 1 })).rejects.toThrow("different profile slot");
  await expect(both.listModels({ providerId: "chatgpt", mode: "task" })).rejects.toThrow("does not support task");
  gemini.failDiscovery(new Error("picker unavailable"));
  await expect(orchestrator.listModels()).rejects.toThrow("picker unavailable");
  expect(gemini.closes).toHaveLength(2);
  expect(chatgpt.prompts).toEqual([]);
  expect(orchestrator.listTranscripts()).toEqual([]);
  const answer = await orchestrator.ask({ prompt: "Gemini Task" });
  expect(answer.session).toMatchObject({ providerId: "gemini", mode: "task", profileSlot: 2,
    conversationId: answer.session.id + "-conversation" });
  // A catalog is not proof of the model actually used by a turn.
  expect(answer.transcript?.model).toBeUndefined();
  expect(answer.transcript?.reasoningEffort).toBeUndefined();
}));

test("approval returns the exact pending turn and resume observes it without another send", () => withArchive(async archive => {
  const gemini = provider("gemini");
  gemini.steps.push("waiting_approval", "running", "completed");
  const manager = new WebDelegationManager([gemini.adapter]);
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["gemini"]), pollIntervalMs: 1 });
  const pending = await orchestrator.ask({ providerId: "gemini", prompt: "requires approval" });
  expect(pending.turn.status).toBe("waiting_approval");
  expect(archive.read(pending.session.id)?.turns[0]?.status).toBe("waiting_approval");
  await expect(orchestrator.ask({ sessionId: pending.session.id, prompt: "duplicate" })).rejects.toThrow("unresolved turn");
  const final = await orchestrator.waitForTurn(pending.session.id, pending.turn.id);
  expect(final.turn).toMatchObject({ id: pending.turn.id, status: "completed" });
  expect(archive.read(pending.session.id)?.turns).toEqual([final.turn]);
  expect(gemini.prompts).toEqual(["requires approval"]);
}));

test("a conversation learned after opening cannot change its session ownership", () => withArchive(async archive => {
  const gemini = provider("gemini", "gemini", false);
  const manager = new WebDelegationManager([gemini.adapter]);
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["gemini"]) });
  const first = await orchestrator.ask({ providerId: "gemini", prompt: "original" });
  const conversationId = first.session.conversationId;
  gemini.changeConversation(first.session.id, "different-conversation");
  await expect(orchestrator.ask({ sessionId: first.session.id, prompt: "wrong conversation" }))
    .rejects.toThrow("changed the owned conversation identity");
  expect(archive.read(first.session.id)?.session.conversationId).toBe(conversationId);
  expect(gemini.prompts).toEqual(["original"]);
  expect((await manager.closeSession(first.session.id)).conversationId).toBe(conversationId);
}));

test("concurrent requests cannot submit twice to the same live conversation", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const manager = new WebDelegationManager([chatgpt.adapter]);
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["chatgpt"]) });
  let entered!: () => void;
  let release!: () => void;
  const observing = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  chatgpt.steps.push(async turn => {
    entered();
    await gate;
    return { ...turn, status: "completed", answer: "done", completedAt: finishedAt, updatedAt: finishedAt };
  });
  const first = orchestrator.ask({ conversationId: "existing", prompt: "first" });
  await observing;
  try {
    const session = manager.listSessions()[0]!;
    await expect(orchestrator.ask({ sessionId: session.id, prompt: "parallel" })).rejects.toThrow("active request");
    await expect(orchestrator.ask({ conversationId: "existing", prompt: "parallel" })).rejects.toThrow("active request");
    expect(chatgpt.prompts).toEqual(["first"]);
  } finally { release(); await first; }
}));

test("an archived session reopens its proven conversation with a fresh runtime identity", () => withArchive(async archive => {
  const old = provider("gemini", "old");
  const firstManager = new WebDelegationManager([old.adapter]);
  const firstOrchestrator = new WebDelegationOrchestrator({ manager: firstManager, archive, config: enabledConfig(["gemini"]) });
  const first = await firstOrchestrator.ask({ providerId: "gemini", mode: "task", prompt: "original" });
  await firstManager.closeSession(first.session.id);
  const reopened = provider("gemini", "new");
  const manager = new WebDelegationManager([reopened.adapter]);
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["gemini"]) });
  const next = await orchestrator.ask({ sessionId: first.session.id, prompt: "continue" });
  expect(next.session.id).toBe(first.session.id);
  expect(next.runtimeSessionId).not.toBe(first.session.id);
  expect(next.session.conversationId).toBe(first.session.conversationId);
  expect(reopened.opens[0]).toMatchObject({ mode: "task", conversationId: first.session.conversationId! });
  expect(archive.read(first.session.id)?.turns[0]?.prompt).toBe("original");
  expect(archive.read(next.session.id)?.turns.map(turn => turn.prompt)).toEqual(["original", "continue"]);
  await expect(orchestrator.ask({ sessionId: "missing", prompt: "do not create" })).rejects.toThrow("Unknown delegation session");
  reopened.steps.push("waiting_approval");
  const pending = await orchestrator.ask({ sessionId: next.session.id, prompt: "pending" });
  const restarted = new WebDelegationOrchestrator({ manager: new WebDelegationManager([provider("gemini", "restart").adapter]), archive, config: enabledConfig(["gemini"]) });
  await expect(restarted.ask({ sessionId: pending.session.id, prompt: "no replay" })).rejects.toThrow("unresolved");
  await expect(restarted.ask({ providerId: "gemini", mode: "task", conversationId: pending.session.conversationId!, prompt: "no replay" })).rejects.toThrow("unresolved");
}));

test("disabled or unavailable providers and execution failure never switch providers", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const gemini = provider("gemini");
  const manager = new WebDelegationManager([chatgpt.adapter, gemini.adapter]);
  const fresh = new WebDelegationOrchestrator({ manager, archive });
  await expect(fresh.ask({ prompt: "fresh" })).rejects.toThrow("No Web delegation providers are enabled");
  const disabled = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["chatgpt"], {
    providers: { gemini: { enabled: false } },
  }) });
  await expect(disabled.ask({ providerId: "gemini", prompt: "disabled" })).rejects.toThrow("gemini is disabled");
  await expect(disabled.listModels({ providerId: "gemini" })).rejects.toThrow("gemini is disabled");
  const multi = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["chatgpt", "gemini"]) });
  await expect(multi.ask({ prompt: "ambiguous" })).rejects.toThrow("Multiple Web delegation providers are enabled");
  const unavailable = new WebDelegationOrchestrator({ manager: new WebDelegationManager([gemini.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  await expect(unavailable.ask({ prompt: "missing ChatGPT" })).rejects.toThrow("not registered");
  gemini.steps.push("failed");
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["gemini"]) });
  const failed = await orchestrator.ask({ providerId: "gemini", prompt: "failed" });
  expect(failed.turn).toMatchObject({ status: "failed", error: "provider failure", completedAt: finishedAt });
  expect(archive.read(failed.session.id)?.turns).toEqual([failed.turn]);
  gemini.failSubmit(new Error("connection lost"));
  const uncertain = await orchestrator.ask({ providerId: "gemini", prompt: "uncertain", conversationId: "other" });
  expect(uncertain.turn).toMatchObject({ status: "failed", prompt: "uncertain", error: "Submission outcome unconfirmed: connection lost" });
  expect(uncertain.turn.completedAt).toBeUndefined();
  await expect(orchestrator.ask({ sessionId: uncertain.session.id, prompt: "do not retry" })).rejects.toThrow("unresolved turn");
  expect(chatgpt.prompts).toEqual([]);
  expect(gemini.prompts).toEqual(["failed", "uncertain"]);
  expect(disabled.listTranscripts({ providerId: "gemini", limit: 1 })).toHaveLength(1);
  expect(disabled.readTranscript(failed.session.id, "gemini")?.turns[0]?.status).toBe("failed");
  expect(disabled.readTranscript(failed.session.id, "chatgpt")).toBeUndefined();
}));

test("observation failure or aborted wait preserves the accepted turn for exact observation", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const manager = new WebDelegationManager([chatgpt.adapter]);
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["chatgpt"]), pollIntervalMs: 1 });
  chatgpt.steps.push(new Error("observation lost"));
  const first = await orchestrator.ask({ prompt: "question" });
  expect(first).toMatchObject({ turn: { status: "running" }, observationError: "observation lost" });
  expect(archive.read(first.session.id)?.turns[0]?.id).toBe(first.turn.id);
  const controller = new AbortController();
  chatgpt.steps.push(async turn => { controller.abort(new Error("stop waiting")); return turn; });
  const interrupted = await orchestrator.waitForTurn(first.session.id, first.turn.id, controller.signal);
  expect(interrupted.turn.status).toBe("running");
  expect(interrupted.observationError).toBeDefined();
  const completed = await orchestrator.waitForTurn(first.session.id, first.turn.id);
  expect(completed.turn.status).toBe("completed");
  expect(chatgpt.prompts).toEqual(["question"]);
}));

test("archive failure preserves the final result and can be repaired without submitting again", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  let fail = true;
  const orchestrator = new WebDelegationOrchestrator({
    manager: new WebDelegationManager([chatgpt.adapter]),
    config: enabledConfig(["chatgpt"]),
    archive: { read: id => archive.read(id), list: () => archive.list(), release: record => archive.release(record), save(input) {
      if (fail && !input.turns.some(turn => turn.id.startsWith("intent:"))) throw new Error("disk unavailable");
      return archive.save(input);
    } },
  });
  const result = await orchestrator.ask({ prompt: "preserve this" });
  expect(result).toMatchObject({ turn: { status: "completed", answer: "  정확한 응답\n" }, archiveError: "disk unavailable" });
  expect(result.transcript).toBeUndefined();
  await expect(orchestrator.ask({ sessionId: result.session.id, prompt: "next" })).rejects.toThrow("not saved");
  fail = false;
  const restored = await orchestrator.waitForTurn(result.session.id, result.turn.id);
  expect(restored.transcript?.turns).toEqual([result.turn]);
  expect(restored.archiveError).toBeUndefined();
  expect(chatgpt.prompts).toEqual(["preserve this"]);
}));

test("ask-first returns explicit approval and available allowlisted candidates for a pre-submit zero-percent quota failure", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const gemini = provider("gemini");
  chatgpt.failSubmit(new DelegationProviderFailureError("Usage limit reached: 0% remaining",
    classifyDelegationFailure({ detail: "Usage limit reached: 0% remaining", submissionState: "not_submitted" })));
  const manager = new WebDelegationManager([chatgpt.adapter, gemini.adapter]);
  const config = enabledConfig(["chatgpt", "gemini"], { fallback: { mode: "ask-first", providers: ["gemini"] } });
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config });
  const result = await orchestrator.ask({ providerId: "chatgpt", prompt: "not sent" });
  expect(result).toMatchObject({ code: "quota_exhausted", quotaExhausted: true, remainingPercent: 0,
    resetAt: null, submissionState: "not_submitted", fallback: { mode: "ask-first",
      action: "user_approval_required", candidates: ["gemini"] } });
  expect(result.turn).toMatchObject({ code: "quota_exhausted", submissionState: "not_submitted" });
  expect(gemini.prompts).toEqual([]);
  expect(archive.read(result.session.id)?.turns[0]).toMatchObject({ code: "quota_exhausted",
    fallback: { action: "user_approval_required", candidates: ["gemini"] } });
}));

test("auto opt-in assesses a safe new-session transition but never silently changes the owner or resends", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const gemini = provider("gemini");
  chatgpt.failSubmit(new DelegationProviderFailureError("Quota exhausted: 0% remaining",
    classifyDelegationFailure({ detail: "Quota exhausted: 0% remaining", submissionState: "not_submitted" })));
  const manager = new WebDelegationManager([chatgpt.adapter, gemini.adapter]);
  const config = enabledConfig(["chatgpt", "gemini"], { fallback: { mode: "auto", providers: ["gemini"] } });
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config });
  const result = await orchestrator.ask({ providerId: "chatgpt", prompt: "not sent" });
  expect(result).toMatchObject({ session: { providerId: "chatgpt" }, submissionState: "not_submitted",
    fallback: { mode: "auto", action: "auto_failover_available", candidates: ["gemini"] } });
  expect(manager.listSessions().map(session => session.providerId)).toEqual(["chatgpt"]);
  expect(chatgpt.prompts).toEqual(["not sent"]);
  expect(gemini.prompts).toEqual([]);
}));

test("auto does not move an existing session owner to another provider", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const gemini = provider("gemini");
  const manager = new WebDelegationManager([chatgpt.adapter, gemini.adapter]);
  const config = enabledConfig(["chatgpt", "gemini"], { fallback: { mode: "auto", providers: ["gemini"] } });
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config });
  const first = await orchestrator.ask({ providerId: "chatgpt", prompt: "first" });
  chatgpt.failSubmit(new DelegationProviderFailureError("Quota exhausted: 0% remaining",
    classifyDelegationFailure({ detail: "Quota exhausted: 0% remaining", submissionState: "not_submitted" })));
  const second = await orchestrator.ask({ sessionId: first.session.id, prompt: "second" });
  expect(second).toMatchObject({ session: { id: first.session.id, providerId: "chatgpt" },
    fallback: { mode: "auto", action: "blocked_by_session_owner", candidates: ["gemini"] } });
  expect(manager.listSessions().map(session => session.id)).toEqual([first.session.id]);
  expect(gemini.prompts).toEqual([]);
}));

test("auto never considers an unconfirmed or already-submitted quota turn safe to resend", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const gemini = provider("gemini");
  const manager = new WebDelegationManager([chatgpt.adapter, gemini.adapter]);
  const config = enabledConfig(["chatgpt", "gemini"], { fallback: { mode: "auto", providers: ["gemini"] } });
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config, pollIntervalMs: 1 });
  chatgpt.failSubmit(new Error("Quota exhausted: 0% remaining; submission outcome unknown"));
  const uncertain = await orchestrator.ask({ providerId: "chatgpt", prompt: "possibly sent" });
  expect(uncertain).toMatchObject({ code: "submission_unconfirmed", submissionState: "unconfirmed",
    fallback: { action: "blocked_by_submission", candidates: ["gemini"] } });
  expect(gemini.prompts).toEqual([]);

  chatgpt.failSubmit();
  chatgpt.steps.push(async turn => ({ ...turn, status: "failed", error: "Usage limit reached: 0% remaining",
    ...classifyDelegationFailure({ detail: "Usage limit reached: 0% remaining", submissionState: "submitted" }),
    completedAt: finishedAt, updatedAt: finishedAt }));
  const submitted = await orchestrator.ask({ providerId: "chatgpt", prompt: "already sent" });
  expect(submitted).toMatchObject({ code: "quota_exhausted", submissionState: "submitted",
    fallback: { action: "blocked_by_submission", candidates: ["gemini"] } });
  expect(gemini.prompts).toEqual([]);
}));

test("rotation uses only the supplied prompt, creates a new identity and links its predecessor", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const orchestrator = new WebDelegationOrchestrator({ manager: new WebDelegationManager([chatgpt.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const first = await orchestrator.ask({ prompt: "original" });
  const second = await orchestrator.ask({ sessionId: first.session.id, rotate: true, callerReason: "new_topic", callerReasonNote: "Independent check", prompt: "new context" });
  expect(second.session.id).not.toBe(first.session.id);
  expect(second.session.predecessorSessionId).toBe(first.session.id);
  expect(second.session.rotationReason).toBe("caller_requested");
  expect(second.session.callerReason).toBe("new_topic");
  expect(archive.read(second.session.id)?.session.callerReasonNote).toBe("Independent check");
  expect(archive.read(second.session.id)?.session.callerReason).toBe("new_topic");
  expect(second.session.replacesSessionId).toBeUndefined();
  expect(second.conversationPolicy?.reused).toBe(false);
  expect(chatgpt.prompts).toEqual(["original", "new context"]);
  expect(archive.read(first.session.id)?.turns[0]?.prompt).toBe("original");
}));

test("settled sessions reuse below a configured budget and rotate before submission when the next prompt reaches it", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const manager = new WebDelegationManager([chatgpt.adapter]);
  const first = await new WebDelegationOrchestrator({ manager, archive, config: enabledConfig(["chatgpt"]) }).ask({ prompt: "first" });
  const usage = first.session.usage!;
  const threshold = usage.inputBytes + usage.outputBytes + 100;
  const config = enabledConfig(["chatgpt"], { providers: { chatgpt: { contextBudgetBytes: threshold } } });
  const orchestrator = new WebDelegationOrchestrator({ manager, archive, config });
  const second = await orchestrator.ask({ sessionId: first.session.id, prompt: "small" });
  expect(second.session.id).toBe(first.session.id);
  expect(second.conversationPolicy?.reused).toBe(true);
  const rotated = await orchestrator.ask({ sessionId: first.session.id, prompt: "x".repeat(100) });
  expect(rotated.session).toMatchObject({ predecessorSessionId: first.session.id, rotationReason: "context_budget_reached" });
  expect(rotated.webContext).toMatchObject({ rotated: true, rotationReason: "context_budget_reached", requiresAttention: true });
  expect(chatgpt.prompts).toEqual(["first", "small", "x".repeat(100)]);
  expect(chatgpt.opens).toHaveLength(2);
}));

test("two-day idle expiration rotates before opening the old route, while unresolved sessions cannot rotate", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const old = new Date(Date.now() - 2 * 86400000 - 1000).toISOString();
  const session: DelegationSession = { id: "old", providerId: "chatgpt", mode: "chat", profileSlot: 1,
    conversationId: "old-conversation", kind: "saved", ownership: "created", status: "ready", createdAt: old, updatedAt: old };
  archive.save({ session, turns: [] });
  const pending = { ...session, id: "pending", conversationId: "pending-conversation" };
  archive.save({ session: pending, turns: [{ id: "intent", sessionId: pending.id, status: "waiting_approval",
    submissionState: "unconfirmed", prompt: "possibly sent", createdAt: old, updatedAt: old }] });
  const orchestrator = new WebDelegationOrchestrator({ manager: new WebDelegationManager([chatgpt.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  await expect(orchestrator.ask({ sessionId: pending.id, prompt: "next" })).rejects.toThrow("unresolved");
  await expect(orchestrator.ask({ sessionId: pending.id, rotate: true, prompt: "next" })).rejects.toThrow("unresolved");
  const result = await orchestrator.ask({ sessionId: session.id, prompt: "next" });
  expect(result.session).toMatchObject({ predecessorSessionId: session.id, rotationReason: "idle_expired" });
  expect(chatgpt.opens).toEqual([{ mode: "chat", profileSlot: 1 }]);
  expect(chatgpt.prompts).toEqual(["next"]);
}));

test("cleanup-due and verified remotely deleted sessions rotate even with a longer custom idle window", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const at = new Date(Date.now() - 2 * 86400000 - 1000).toISOString();
  const session: DelegationSession = { id: "due", providerId: "chatgpt", mode: "chat", profileSlot: 1,
    conversationId: "00000000-1111-2222-3333-444444444444", kind: "saved", ownership: "created", status: "ready",
    accountFingerprint: "a".repeat(64), createdAt: at, updatedAt: at, lastActivityAt: at };
  const record = archive.save({ session, turns: [{ id: "turn", sessionId: session.id, status: "completed",
    submissionState: "submitted", prompt: "old question", answer: "old answer", createdAt: at, updatedAt: at, completedAt: at,
    chatGptRecovery: { conversationId: session.conversationId!, questionFingerprint: conversationBodyFingerprint("old question"),
      baselineComplete: true, baselineUserKeys: [], baselineLineageAnchors: [] } }] });
  const config = enabledConfig(["chatgpt"], { conversationPolicy: { idleDays: 15, cleanup: "manual" } });
  expect(conversationPolicy(record.session, record.turns, true, config.conversationPolicy.idleDays)).toMatchObject({ state: "expired", reopenable: false, rotationRecommended: true });
  const orchestrator = new WebDelegationOrchestrator({ manager: new WebDelegationManager([chatgpt.adapter]), archive, config });
  const rotated = await orchestrator.ask({ sessionId: session.id, prompt: "new question" });
  expect(rotated.session).toMatchObject({ predecessorSessionId: session.id, rotationReason: "idle_expired" });
  const deleted = archive.markRemoteDeleted(record);
  expect(conversationPolicy(deleted.session, deleted.turns)).toMatchObject({ state: "unavailable", reopenable: false, rotationRecommended: true });
  const next = await orchestrator.ask({ sessionId: session.id, prompt: "after deletion" });
  expect(next.session).toMatchObject({ predecessorSessionId: session.id, rotationReason: "conversation_unavailable" });
  expect(chatgpt.opens).toHaveLength(2);
  expect(chatgpt.opens.every(input => input.conversationId === undefined)).toBe(true);
  expect(chatgpt.prompts).toEqual(["new question", "after deletion"]);
  expect(archive.read(session.id)?.turns).toEqual(record.turns);
}));

test("explicit missing-conversation evidence rotates once without sending to the missing route", () => withArchive(async archive => {
  const first = provider("chatgpt");
  const seed = await new WebDelegationOrchestrator({ manager: new WebDelegationManager([first.adapter]), archive, config: enabledConfig(["chatgpt"]) }).ask({ prompt: "seed" });
  const reopened = provider("chatgpt", "reopened");
  reopened.failOpenWhen(input => input.conversationId === seed.session.conversationId
    ? new DelegationProviderFailureError("conversation not found", classifyDelegationFailure({ code: "conversation_unavailable", submissionState: "not_submitted" }))
    : undefined);
  const orchestrator = new WebDelegationOrchestrator({ manager: new WebDelegationManager([reopened.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const result = await orchestrator.ask({ sessionId: seed.session.id, prompt: "new" });
  expect(result.session).toMatchObject({ predecessorSessionId: seed.session.id, rotationReason: "conversation_unavailable" });
  expect(result.webContext).toMatchObject({ rotationReason: "conversation_unavailable", rotated: true });
  expect(archive.read(seed.session.id)?.session.conversationUnavailableObserved).toBe(true);
  expect(reopened.prompts).toEqual(["new"]);
  expect(reopened.opens).toHaveLength(2);
}));

test("unproven home redirect on reopen refuses pre-submit without marking conversation unavailable or deleted, while explicit absence preserves code without an owner", () => withArchive(async archive => {
  const first = provider("chatgpt");
  const seed = await new WebDelegationOrchestrator({ manager: new WebDelegationManager([first.adapter]), archive, config: enabledConfig(["chatgpt"]) }).ask({ prompt: "seed" });
  const redirected = provider("chatgpt", "redirected");
  redirected.failOpenWhen(input => input.conversationId === seed.session.conversationId
    ? new Error("ChatGPT browser surface redirected to home instead of the requested conversation; absence is unconfirmed")
    : undefined);
  const orchestrator = new WebDelegationOrchestrator({ manager: new WebDelegationManager([redirected.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const refusal = await orchestrator.ask({ sessionId: seed.session.id, prompt: "follow-up" }).catch(error => error);
  expect(refusal).toMatchObject({ code: "provider_error", stage: "provider_open", submissionState: "not_submitted" });
  const stored = archive.read(seed.session.id);
  expect(stored?.session.conversationUnavailableObserved).toBeUndefined();
  expect(stored?.session.remoteDeletedAt).toBeUndefined();
  expect(stored?.session.status).toBe("ready");
  expect(redirected.opens).toHaveLength(1);
  expect(redirected.prompts).toEqual([]);

  const unownedMissing = provider("chatgpt", "unowned");
  unownedMissing.failOpenWhen(() => new DelegationProviderFailureError("ChatGPT saved conversation not found",
    classifyDelegationFailure({ code: "conversation_unavailable", submissionState: "not_submitted" })));
  const directRefusal = await new WebDelegationOrchestrator({ manager: new WebDelegationManager([unownedMissing.adapter]), archive, config: enabledConfig(["chatgpt"]) })
    .ask({ conversationId: "00000000-1111-2222-3333-444444444444", prompt: "direct" }).catch(error => error);
  expect(directRefusal).toMatchObject({ code: "conversation_unavailable", stage: "provider_open", submissionState: "not_submitted" });
}));

test("a failure to persist submission intent never submits the prompt", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const orchestrator = new WebDelegationOrchestrator({
    manager: new WebDelegationManager([chatgpt.adapter]),
    config: enabledConfig(["chatgpt"]),
    archive: { read: id => archive.read(id), list: () => archive.list(), release: record => archive.release(record), save() { throw new Error("disk unavailable"); } },
  });
  await expect(orchestrator.ask({ prompt: "do not send" })).rejects.toThrow("no prompt was sent");
  expect(chatgpt.prompts).toEqual([]);
}));

test("explicit provider context limit recommends rotation but never replays", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  chatgpt.failSubmit(new DelegationProviderFailureError("maximum context length exceeded",
    classifyDelegationFailure({ detail: "maximum context length exceeded", submissionState: "not_submitted" })));
  const result = await new WebDelegationOrchestrator({ manager: new WebDelegationManager([chatgpt.adapter]), archive, config: enabledConfig(["chatgpt"]) }).ask({ prompt: "limit" });
  expect(result.conversationPolicy).toMatchObject({ reason: "provider_context_limit", rotationRecommended: true, usage: { submittedTurns: 0 } });
  expect(chatgpt.prompts).toEqual(["limit"]);
}));

test("proven not_submitted context_limit on a reused session records observed usage and auto-rotates once to a new conversation", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const orchestrator = new WebDelegationOrchestrator({ manager: new WebDelegationManager([chatgpt.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const first = await orchestrator.ask({ prompt: "first prompt" });
  expect(first.turn.status).toBe("completed");
  const expectedInputBytes = Buffer.byteLength("first prompt", "utf8");
  const expectedOutputBytes = Buffer.byteLength("  정확한 응답\n", "utf8");

  // Next reused turn fails before submission with structural context_limit
  chatgpt.failSubmitWhen(session => session.id === first.session.id
    ? new DelegationProviderFailureError("이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.",
      classifyDelegationFailure({ code: "context_limit", detail: "이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.", submissionState: "not_submitted" }))
    : undefined);
  const rotated = await orchestrator.ask({ sessionId: first.session.id, prompt: "second prompt" });
  expect(rotated.turn.status).toBe("completed");
  expect(rotated.session.id).not.toBe(first.session.id);
  expect(rotated.session.predecessorSessionId).toBe(first.session.id);
  expect(rotated.session.rotationReason).toBe("provider_context_limit");
  expect(rotated.previousSessionId).toBe(first.session.id);
  expect(rotated.webContext).toMatchObject({
    reused: false,
    rotated: true,
    requiresAttention: true,
    rotationReason: "provider_context_limit",
    previousSessionId: first.session.id,
    sessionId: rotated.session.id,
  });
  // Sent once to old (rejected pre-submit) and once to new conversation
  expect(chatgpt.prompts).toEqual(["first prompt", "second prompt", "second prompt"]);
  const oldRecord = archive.read(first.session.id)!;
  expect(oldRecord.session.contextLimitObserved).toBe(true);
  expect(oldRecord.session.contextLimitUsage).toMatchObject({
    submittedTurns: 1,
    inputBytes: expectedInputBytes,
    outputBytes: expectedOutputBytes,
    submissionState: "not_submitted",
  });
  expect(conversationPolicy(oldRecord.session, oldRecord.turns)).toMatchObject({
    rotationRecommended: true,
    reason: "provider_context_limit",
    nextAction: "start_new_conversation",
  });
}));

test("pre-open not_submitted context_limit on a reopened archived session records usage and auto-rotates once", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const firstOrch = new WebDelegationOrchestrator({ manager: new WebDelegationManager([chatgpt.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const first = await firstOrch.ask({ prompt: "seed turn" });
  await firstOrch.ask({ sessionId: first.session.id, prompt: "turn two" });

  // New orchestrator reopens archived session; openSession detects context_limit before submission
  const reopened = provider("chatgpt", "reopened");
  reopened.failOpenWhen(input => input.conversationId === first.session.conversationId
    ? new DelegationProviderFailureError("You've reached the maximum length for this conversation",
      classifyDelegationFailure({ code: "context_limit", detail: "You've reached the maximum length for this conversation", submissionState: "not_submitted" }))
    : undefined);
  const secondOrch = new WebDelegationOrchestrator({ manager: new WebDelegationManager([reopened.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const result = await secondOrch.ask({ sessionId: first.session.id, prompt: "after limit" });
  expect(result.turn.status).toBe("completed");
  expect(result.previousSessionId).toBe(first.session.id);
  expect(result.session.id).not.toBe(first.session.id);
  expect(result.session.predecessorSessionId).toBe(first.session.id);
  expect(result.webContext).toMatchObject({
    reused: false,
    rotated: true,
    requiresAttention: true,
    rotationReason: "provider_context_limit",
    previousSessionId: first.session.id,
    sessionId: result.session.id,
  });
  expect(reopened.prompts).toEqual(["after limit"]);
  const oldRecord = archive.read(first.session.id)!;
  expect(oldRecord.session.contextLimitObserved).toBe(true);
  expect(oldRecord.session.contextLimitUsage).toMatchObject({
    submittedTurns: 2,
    submissionState: "not_submitted",
  });
}));

test("submitted or unconfirmed context_limit never auto-rotates or resends", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const orchestrator = new WebDelegationOrchestrator({ manager: new WebDelegationManager([chatgpt.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const first = await orchestrator.ask({ prompt: "first" });

  // Case 1: submitted context_limit -> no resend, records contextLimitObserved + usage + webContext
  chatgpt.steps.push(async turn => ({
    ...turn, status: "failed", error: "이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.",
    ...classifyDelegationFailure({ code: "context_limit", detail: "이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.", submissionState: "submitted" }),
    failure: classifyDelegationFailure({ code: "context_limit", detail: "이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.", submissionState: "submitted" }),
    completedAt: finishedAt, updatedAt: finishedAt,
  }));
  const submitted = await orchestrator.ask({ sessionId: first.session.id, prompt: "already sent" });
  expect(submitted.code).toBe("context_limit");
  expect(submitted.submissionState).toBe("submitted");
  expect(submitted.session.id).toBe(first.session.id);
  expect(submitted.webContext).toMatchObject({
    reused: true,
    rotated: false,
    requiresAttention: true,
    rotationReason: "provider_context_limit",
    sessionId: first.session.id,
  });
  expect(submitted.conversationPolicy).toMatchObject({
    rotationRecommended: true,
    reason: "provider_context_limit",
    nextAction: "start_new_conversation",
  });
  expect(archive.read(first.session.id)?.session.contextLimitUsage).toMatchObject({
    submittedTurns: 2,
    submissionState: "submitted",
  });
  expect(chatgpt.prompts).toEqual(["first", "already sent"]);

  // Case 2: unconfirmed submission -> never resends, stays submission_unconfirmed
  const other = provider("chatgpt", "uncertain");
  const orch2 = new WebDelegationOrchestrator({ manager: new WebDelegationManager([other.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const s2 = await orch2.ask({ prompt: "ok" });
  other.failSubmit(new Error("이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다."));
  const unconfirmed = await orch2.ask({ sessionId: s2.session.id, prompt: "maybe sent" });
  expect(unconfirmed.code).toBe("submission_unconfirmed");
  expect(unconfirmed.submissionState).toBe("unconfirmed");
  expect(unconfirmed.session.id).toBe(s2.session.id);
  expect(other.prompts).toEqual(["ok", "maybe sent"]);
}));

test("not_submitted context_limit auto-rotates at most once and stops if the new conversation also hits context_limit", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const orchestrator = new WebDelegationOrchestrator({ manager: new WebDelegationManager([chatgpt.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const first = await orchestrator.ask({ prompt: "first" });
  chatgpt.failSubmit(new DelegationProviderFailureError("Max length reached",
    classifyDelegationFailure({ code: "context_limit", detail: "Max length reached", submissionState: "not_submitted" })));
  const result = await orchestrator.ask({ sessionId: first.session.id, prompt: "second" });
  expect(result.code).toBe("context_limit");
  expect(result.submissionState).toBe("not_submitted");
  expect(result.session.id).not.toBe(first.session.id);
  expect(result.previousSessionId).toBe(first.session.id);
  expect(result.session.contextLimitObserved).toBe(true);
  expect(result.webContext).toMatchObject({
    reused: false,
    rotated: true,
    requiresAttention: true,
    rotationReason: "provider_context_limit",
    previousSessionId: first.session.id,
    sessionId: result.session.id,
  });
  expect(result.conversationPolicy).toMatchObject({
    rotationRecommended: true,
    reason: "provider_context_limit",
    nextAction: "start_new_conversation",
  });
  // Original failed once pre-submit, then rotated conversation failed once pre-submit (no further retries)
  expect(chatgpt.prompts).toEqual(["first", "second", "second"]);
}));

test("opening cancellation preserves the original error instead of classifying a provider failure", () => withArchive(async archive => {
  const chatgpt = provider("chatgpt");
  const orchestrator = new WebDelegationOrchestrator({ manager: new WebDelegationManager([chatgpt.adapter]), archive, config: enabledConfig(["chatgpt"]) });
  const abort = new DOMException("cancelled during opening", "AbortError");
  chatgpt.failOpenWhen(() => abort);
  expect(await orchestrator.ask({ prompt: "not sent" }).catch(error => error)).toBe(abort);
  const controller = new AbortController();
  const reason = new Error("cancelled by caller");
  chatgpt.failOpenWhen(() => { controller.abort(reason); return reason; });
  expect(await orchestrator.ask({ prompt: "not sent", signal: controller.signal }).catch(error => error)).toBe(reason);
  expect(chatgpt.prompts).toEqual([]);
  expect(archive.list()).toEqual([]);
}));

test("live turn steering serializes observation and control, records pending/outcomes/bytes, blocks duplicate unknown retries, and handles end-of-turn races", () => withArchive(async archive => {
  const startedAt = "2026-12-13T10:00:00.000Z";
  let inFlight = 0;
  let maxConcurrency = 0;
  const trace: string[] = [];
  const steerCalls: { sessionId: string; turnId: string; instruction: string; operationId: string }[] = [];
  let turnStatus: "running" | "completed" = "running";
  let revision = 0;
  let wake: (() => void) | undefined;
  let readyResolve!: () => void;
  const ready = new Promise<void>(resolve => { readyResolve = resolve; });
  const bump = () => { revision++; wake?.(); wake = undefined; };

  // Structural provider implementation without importing any dedicated steering type.
  const adapter: WebDelegationProvider = {
    id: "chatgpt",
    async getCapabilities() { return { modes: ["chat"], connectors: true, approvals: true, models: [] }; },
    async openSession(input) {
      return { ...input, id: "live-session", providerId: "chatgpt", conversationId: "conv-live", status: "ready", createdAt: startedAt, updatedAt: startedAt };
    },
    async submitTurn(session, input) {
      return { id: "turn-live", sessionId: session.id, status: "running", prompt: input.prompt, createdAt: startedAt, updatedAt: startedAt };
    },
    async turnRevision() { return revision; },
    async waitForTurnChange(_session, _turnId, known, signal) {
      if (revision !== known) return;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { wake = undefined; reject(signal?.reason ?? new DOMException("aborted", "AbortError")); };
        signal?.addEventListener("abort", onAbort, { once: true });
        wake = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
      });
    },
    async observeTurn(session, turnId) {
      inFlight++; maxConcurrency = Math.max(maxConcurrency, inFlight);
      trace.push("observe:start");
      await new Promise(resolve => setTimeout(resolve, 10));
      readyResolve();
      trace.push("observe:end");
      inFlight--;
      return {
        id: turnId, sessionId: session.id, status: turnStatus, prompt: "initial task",
        createdAt: startedAt, updatedAt: finishedAt,
        ...(turnStatus === "completed" ? { answer: "final steered answer", completedAt: finishedAt } : {}),
      };
    },
    async steerTurn(session, turnId, instruction, operationId) {
      inFlight++; maxConcurrency = Math.max(maxConcurrency, inFlight);
      trace.push("steer:start:" + instruction);
      // Pending state must already be persisted before provider.steerTurn runs.
      expect(archive.read(session.id)?.turns[0]?.lastSteeringStatus).toBe("pending");
      steerCalls.push({ sessionId: session.id, turnId, instruction, operationId });
      await new Promise(resolve => setTimeout(resolve, 10));
      trace.push("steer:end:" + instruction);
      inFlight--;
      if (instruction === "queue-me") return { status: "queued" };
      if (instruction === "accept-me") return { status: "accepted" };
      if (instruction === "not-sent") return { status: "not_submitted", error: "composer busy" };
      if (instruction === "uncertain-throw") throw new Error("disconnect after click");
      return { status: "unknown", error: "unconfirmed delivery" };
    },
    async closeSession() {},
  };

  const orchestrator = new WebDelegationOrchestrator({
    manager: new WebDelegationManager([adapter]),
    archive,
    config: enabledConfig(["chatgpt"]),
    eventDriven: true,
  });
  const askPromise = orchestrator.ask({ prompt: "initial task" });
  await ready;

  // Trigger concurrent observation wakeup while steering to verify serialization.
  bump();
  const queued = await orchestrator.steerTurn("live-session", "turn-live", "queue-me", "op-1");
  expect(queued).toMatchObject({
    sessionId: "live-session", turnId: "turn-live", providerId: "chatgpt", mode: "chat",
    confirmed: true, steeringStatus: "queued", lastSteeringStatus: "queued",
    steeringCount: 1, steeringInputBytes: Buffer.byteLength("queue-me", "utf8"),
  });
  // Idempotent retry with same operationId + instruction returns without re-calling provider.
  const idempotent = await orchestrator.steerTurn("live-session", "turn-live", "queue-me", "op-1");
  expect(idempotent).toMatchObject({ confirmed: true, steeringStatus: "queued", steeringCount: 1 });
  expect(steerCalls).toHaveLength(1);

  const accepted = await orchestrator.steerTurn("live-session", "turn-live", "accept-me", "op-2");
  expect(accepted).toMatchObject({
    confirmed: true, steeringStatus: "accepted", lastSteeringStatus: "accepted",
    steeringCount: 2,
    steeringInputBytes: Buffer.byteLength("queue-me", "utf8") + Buffer.byteLength("accept-me", "utf8"),
  });

  expect(archive.read("live-session")?.turns[0]?.steeringProofs).toHaveLength(2);
  const notSubmitted = await orchestrator.steerTurn("live-session", "turn-live", "not-sent", "op-3");
  expect(notSubmitted).toMatchObject({
    confirmed: false, steeringStatus: "not_submitted", lastSteeringStatus: "not_submitted",
    lastSteeringError: "composer busy", steeringCount: 2,
  });

  const uncertain = await orchestrator.steerTurn("live-session", "turn-live", "uncertain-throw", "op-4");
  expect(uncertain).toMatchObject({
    confirmed: false, steeringStatus: "unknown", lastSteeringStatus: "unknown",
    lastSteeringError: "disconnect after click", steeringCount: 2,
  });
  // Duplicate retry of an unknown instruction is refused even with a new operationId.
  await expect(orchestrator.steerTurn("live-session", "turn-live", "uncertain-throw", "op-5")).rejects.toThrow("uncertain");
  await expect(orchestrator.steerTurn("live-session", "turn-live", "uncertain-throw", "op-4")).rejects.toThrow("uncertain");
  expect(steerCalls).toHaveLength(4);

  // End-of-turn race: turn completes before steer runs -> refuses without calling provider.steerTurn
  // and preserves prior steering metadata on the completed turn.
  turnStatus = "completed";
  await expect(orchestrator.steerTurn("live-session", "turn-live", "too-late", "op-6")).rejects.toThrow("while it is running");
  expect(steerCalls).toHaveLength(4);

  const completed = await askPromise;
  expect(completed.turn).toMatchObject({
    id: "turn-live", status: "completed", answer: "final steered answer",
    steeringCount: 2,
    steeringInputBytes: Buffer.byteLength("queue-me", "utf8") + Buffer.byteLength("accept-me", "utf8"),
    lastSteeringStatus: "unknown", lastSteeringError: "disconnect after click",
  });
  expect(maxConcurrency).toBe(1);
  const saved = archive.read("live-session")!;
  expect(saved.session.usage?.inputBytes).toBe(
    Buffer.byteLength("initial task", "utf8") + Buffer.byteLength("queue-me", "utf8") + Buffer.byteLength("accept-me", "utf8"),
  );
}));

test("live turn steering refuses unsupported providers cleanly without mutating the running turn", () => withArchive(async archive => {
  const startedAt = "2026-12-13T10:00:00.000Z";
  let turnStatus: "running" | "completed" = "running";
  let revision = 0;
  let wake: (() => void) | undefined;
  let readyResolve!: () => void;
  const ready = new Promise<void>(resolve => { readyResolve = resolve; });
  const adapter: WebDelegationProvider = {
    id: "ai-studio",
    async getCapabilities() { return { modes: ["playground"], connectors: false, approvals: false, models: [] }; },
    async openSession(input) {
      return { ...input, id: "unsupported-session", providerId: "ai-studio", status: "ready", createdAt: startedAt, updatedAt: startedAt };
    },
    async submitTurn(session, input) {
      return { id: "turn-1", sessionId: session.id, status: "running", prompt: input.prompt, createdAt: startedAt, updatedAt: startedAt };
    },
    async turnRevision() { return revision; },
    async waitForTurnChange(_session, _turnId, known, signal) {
      if (revision !== known) return;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { wake = undefined; reject(signal?.reason ?? new DOMException("aborted", "AbortError")); };
        signal?.addEventListener("abort", onAbort, { once: true });
        wake = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
      });
    },
    async observeTurn(session, turnId) {
      readyResolve();
      return {
        id: turnId, sessionId: session.id, status: turnStatus, prompt: "hello",
        createdAt: startedAt, updatedAt: finishedAt,
        ...(turnStatus === "completed" ? { answer: "done", completedAt: finishedAt } : {}),
      };
    },
    async closeSession() {},
  };
  const orchestrator = new WebDelegationOrchestrator({
    manager: new WebDelegationManager([adapter]),
    archive,
    config: enabledConfig(["ai-studio"]),
    eventDriven: true,
  });
  const askPromise = orchestrator.ask({ providerId: "ai-studio", mode: "playground", prompt: "hello" });
  await ready;
  await expect(orchestrator.steerTurn("unsupported-session", "turn-1", "steer", "op-1")).rejects.toThrow("does not support live turn steering");
  expect(archive.read("unsupported-session")?.turns[0]?.lastSteeringStatus).toBeUndefined();
  turnStatus = "completed";
  revision++;
  wake?.();
  const completed = await askPromise;
  expect(completed.turn).toMatchObject({ status: "completed", answer: "done" });
  expect(completed.turn.lastSteeringStatus).toBeUndefined();
}));
