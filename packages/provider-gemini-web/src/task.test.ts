import { expect, test } from "bun:test";
import { observeDiagnosticEvents, structuralDiagnosticEvent, type StructuralDiagnosticEvent } from "@tela/core";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DelegationSession, DelegationTurn } from "@tela/web-delegation-core";
import { DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSIONS, classifyDelegationFailure, DelegationProviderFailureError, ExistingDraftError, summarizeExistingDraft } from "@tela/web-delegation-core";
import type {
  GeminiApprovalDispatch,
  GeminiApprovalPolicy,
  GeminiApprovalProgress,
} from "./approval";
import {
  GeminiTaskAdapter,
  GEMINI_TASK_RECOVERY_WARNING,
  type GeminiTaskProvider,
} from "./task";
import type { GeminiTurnCheckpoint } from "./chat";

interface FakeTurn {
  readonly id: string;
  readonly prompt: string;
  status: DelegationTurn["status"];
  answer?: string;
  pendingApproval?: DelegationTurn["pendingApproval"];
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

interface FakeBackend {
  conversationId: string;
  conversationUrl?: string;
  opens: { readonly conversationId?: string; readonly conversationUrl?: string }[];
  readonly checkpoints: Map<string, GeminiTurnCheckpoint>;
  readonly turns: Map<string, FakeTurn>;
  readonly observeReadOnlyFlags: boolean[];
  steerCount: number;
  submitCount: number;
  cancelResult: boolean;
  failSubmit: boolean;
  preSubmitQuotaFailure: boolean;
  existingDraft?: boolean;
  failSteerBeforeSend?: boolean;
  failSteerAfterAccept: boolean;
}

function createBackend(): FakeBackend {
  return {
    conversationId: "gemini-task-conversation",
    opens: [],
    checkpoints: new Map(),
    turns: new Map(),
    observeReadOnlyFlags: [],
    steerCount: 0,
    submitCount: 0,
    cancelResult: true,
    failSubmit: false,
    preSubmitQuotaFailure: false,
    failSteerAfterAccept: false,
  };
}

class FakeGeminiProvider implements GeminiTaskProvider {
  constructor(private readonly backend: FakeBackend) {}

  async openSession(input: { readonly mode: "task"; readonly profileSlot: number; readonly conversationId?: string; readonly conversationUrl?: string; readonly expectedAccountFingerprint?: string }): Promise<DelegationSession> {
    this.backend.opens.push(input);
    return Object.freeze({
      id: randomUUID(),
      providerId: "gemini",
      mode: input.mode,
      profileSlot: input.profileSlot,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.conversationUrl ? { conversationUrl: input.conversationUrl } : {}),
      ...(input.expectedAccountFingerprint ? { accountFingerprint: input.expectedAccountFingerprint } : {}),
      status: "ready",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  async submitTurn(session: DelegationSession, input: { readonly prompt: string }): Promise<DelegationTurn> {
    this.backend.submitCount++;
    if (this.backend.preSubmitQuotaFailure) throw new DelegationProviderFailureError("Usage limit reached: 0% remaining",
      classifyDelegationFailure({ detail: "Usage limit reached: 0% remaining", submissionState: "not_submitted" }));
    if (this.backend.existingDraft) throw new ExistingDraftError(summarizeExistingDraft("@Somebody draft"));
    if (this.backend.failSubmit) throw new Error("submission boundary became uncertain");
    const now = new Date().toISOString();
    const id = randomUUID();
    const checkpoint: GeminiTurnCheckpoint = Object.freeze({
      id,
      prompt: input.prompt,
      createdAt: now,
      baselineUserCount: 1,
      baselineAssistantCount: 0,
    });
    this.backend.checkpoints.set(id, checkpoint);
    this.backend.turns.set(id, { id, prompt: input.prompt, status: "running", createdAt: now, updatedAt: now });
    return Object.freeze({ id, sessionId: session.id, status: "running", prompt: input.prompt, createdAt: now, updatedAt: now });
  }

  async observeTurn(session: DelegationSession, turnId: string, readOnly = false): Promise<DelegationTurn | undefined> {
    this.backend.observeReadOnlyFlags.push(readOnly);
    const turn = this.backend.turns.get(turnId);
    if (!turn) return undefined;
    return Object.freeze({
      id: turn.id,
      sessionId: session.id,
      status: turn.status,
      prompt: turn.prompt,
      ...(turn.answer !== undefined ? { answer: turn.answer } : {}),
      ...(turn.pendingApproval ? { pendingApproval: turn.pendingApproval } : {}),
      ...(turn.error ? { error: turn.error } : {}),
      createdAt: turn.createdAt,
      updatedAt: turn.updatedAt,
      ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
    });
  }

  async closeSession(): Promise<void> {}

  getConversationId(): string | undefined {
    return this.backend.conversationId || undefined;
  }

  getConversationUrl(): string | undefined {
    return this.backend.conversationUrl;
  }

  getAccountFingerprint(): string | undefined {
    return "a".repeat(64);
  }

  getTurnCheckpoint(_session: DelegationSession, turnId: string): GeminiTurnCheckpoint | undefined {
    return this.backend.checkpoints.get(turnId);
  }

  restoreTurn(_session: DelegationSession, checkpoint: GeminiTurnCheckpoint): void {
    this.backend.checkpoints.set(checkpoint.id, checkpoint);
    if (!this.backend.turns.has(checkpoint.id)) {
      this.backend.turns.set(checkpoint.id, {
        id: checkpoint.id,
        prompt: checkpoint.prompt,
        status: "running",
        createdAt: checkpoint.createdAt,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  async steerTask(_session: DelegationSession, turnId: string, instruction: string, steeringId?: string): Promise<void> {
    if (this.backend.failSteerBeforeSend) {
      const detail = "Task composer unavailable";
      throw new DelegationProviderFailureError(detail, classifyDelegationFailure({ detail, submissionState: "not_submitted" }));
    }
    this.backend.steerCount++;
    if (this.backend.failSteerAfterAccept) throw new Error("steering acceptance could not be observed");
    const checkpoint = this.backend.checkpoints.get(turnId)!;
    const latest = checkpoint.steering?.at(-1) ?? checkpoint;
    this.backend.checkpoints.set(turnId, { ...checkpoint, steering: [...(checkpoint.steering ?? []), {
      prompt: instruction, baselineUserCount: latest.baselineUserCount + 1,
      baselineAssistantCount: latest.baselineAssistantCount + 1,
      ...(steeringId !== undefined ? { steeringId } : {}),
    }] });
  }

  async cancelTurn(_session: DelegationSession, turnId: string): Promise<boolean> {
    if (!this.backend.cancelResult) return false;
    const turn = this.backend.turns.get(turnId);
    if (turn) {
      turn.status = "cancelled";
      turn.updatedAt = new Date().toISOString();
      turn.completedAt = turn.updatedAt;
    }
    return true;
  }

  async approvePendingToolCall(_session: DelegationSession, _policy: GeminiApprovalPolicy): Promise<GeminiApprovalDispatch> {
    const turn = [...this.backend.turns.values()].at(-1);
    if (turn) {
      turn.status = "running";
      turn.updatedAt = new Date().toISOString();
    }
    return Object.freeze({
      phase: "dispatch_sent",
      cardFingerprint: "approval-card",
      activityFingerprint: "before-approval",
      answerLength: 0,
    });
  }

  async observeApprovalProgress(): Promise<GeminiApprovalProgress> {
    return Object.freeze({ phase: "task_progress", cardCount: 0, nextApprovalPending: false });
  }
}

function createAdapter(directory: string, backend: FakeBackend): GeminiTaskAdapter {
  return new GeminiTaskAdapter({
    provider: new FakeGeminiProvider(backend),
    profileSlot: 1,
    storageDirectory: directory,
  });
}

test("persists Task identity and restores the conversation and final result after a runtime restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-"));
  const backend = createBackend();
  try {
    const firstRuntime = createAdapter(directory, backend);
    const created = await firstRuntime.createTask({ prompt: "Inspect the project and summarize its structure" });
    expect(created.status).toBe("running");
    // Learned after the session opened without one.
    expect(created.accountFingerprint).toBe("a".repeat(64));
    expect(created.conversationId).toBe(backend.conversationId);
    expect(created.turn?.prompt).toBe("Inspect the project and summarize its structure");
    const turn = backend.turns.get(created.turn!.id)!;
    turn.status = "completed";
    turn.answer = "The project contains three main packages.";
    turn.updatedAt = new Date().toISOString();
    turn.completedAt = turn.updatedAt;
    await firstRuntime.close();

    const restartedRuntime = createAdapter(directory, backend);
    const restored = await restartedRuntime.restoreTask(created.taskId);
    expect(restored).toMatchObject({
      taskId: created.taskId,
      status: "completed",
      answer: "The project contains three main packages.",
    });
    expect(await restartedRuntime.getResult(created.taskId)).toBe("The project contains three main packages.");
    await restartedRuntime.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Task creation and observation emit recoverable structural stages without author text", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-diagnostic-"));
  const backend = createBackend();
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
  const adapter = createAdapter(directory, backend);
  try {
    const created = await adapter.createTask({ prompt: "PRIVATE_TASK_FIXTURE_PROMPT" });
    const turn = backend.turns.get(created.turn!.id)!;
    turn.status = "completed";
    turn.answer = "PRIVATE_TASK_FIXTURE_ANSWER";
    turn.updatedAt = new Date().toISOString();
    turn.completedAt = turn.updatedAt;
    expect(await adapter.getTask(created.taskId)).toMatchObject({ status: "completed" });
  } finally {
    stop?.(); await adapter.close(); rmSync(directory, { recursive: true, force: true });
  }
  for (const stage of ["web_task_created", "web_task_session_open_started", "web_task_session_opened",
    "web_task_submit_started", "web_task_running", "web_task_observed"]) {
    expect(events.some(event => event.stage === stage)).toBe(true);
  }
  for (const event of events) expect(structuralDiagnosticEvent(event)).toEqual(event);
  expect(JSON.stringify(events)).not.toContain("PRIVATE_TASK_FIXTURE_");
});

test("a late opaque conversation URL persists with completion and permits repeated follow-up", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-url-"));
  const backend = createBackend();
  backend.conversationId = "";
  const url = "https://gemini.google.com/tasks/provider-route?view=task";
  try {
    const adapter = createAdapter(directory, backend);
    const created = await adapter.createTask({ prompt: "First" });
    expect(created.conversationId).toBeUndefined();
    expect(created.conversationUrl).toBeUndefined();
    backend.conversationUrl = url;
    const first = backend.turns.get(created.turn!.id)!;
    first.status = "completed";
    first.answer = "First result";
    first.completedAt = new Date().toISOString();
    expect(await adapter.getTask(created.taskId)).toMatchObject({ status: "completed", conversationUrl: url, answer: "First result" });
    expect(adapter.listTasks()[0]?.error).toBeUndefined();
    await adapter.close();
    const reopened = createAdapter(directory, backend);
    expect(await reopened.restoreTask(created.taskId)).toMatchObject({ status: "completed", conversationUrl: url });
    expect(backend.opens.at(-1)).toMatchObject({ conversationUrl: url });
    await reopened.close();
    const next = createAdapter(directory, backend);
    const child = await next.createTask({ prompt: "Second", parentTaskId: created.taskId, archiveSessionId: created.sessionId! });
    expect(child).toMatchObject({ parentTaskId: created.taskId, conversationUrl: url });
    const second = backend.turns.get(child.turn!.id)!;
    second.status = "completed";
    second.answer = "Second result";
    second.completedAt = new Date().toISOString();
    await next.getTask(child.taskId);
    const third = await next.createTask({ prompt: "Third", parentTaskId: child.taskId, archiveSessionId: created.sessionId! });
    expect(third.conversationUrl).toBe(url);
    expect(backend.opens.slice(1).every(open => open.conversationUrl === url && open.conversationId === undefined)).toBe(true);
    expect(backend.submitCount).toBe(3);
    await next.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("an already completed legacy Task without a reopening locator is not downgraded", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-no-locator-"));
  const backend = createBackend();
  backend.conversationId = "";
  try {
    const adapter = createAdapter(directory, backend);
    const created = await adapter.createTask({ prompt: "First" });
    const turn = backend.turns.get(created.turn!.id)!;
    turn.status = "completed";
    turn.answer = "result";
    turn.completedAt = new Date().toISOString();
    await adapter.getTask(created.taskId);
    await adapter.close();
    const reopened = createAdapter(directory, backend);
    expect(await reopened.restoreTask(created.taskId)).toMatchObject({ status: "completed" });
    expect(reopened.listTasks()[0]?.status).toBe("completed");
    expect(backend.opens).toHaveLength(1);
    await expect(reopened.createTask({ prompt: "Second", parentTaskId: created.taskId, archiveSessionId: created.sessionId! }))
      .rejects.toThrow("known conversation");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("explicit recovery of a starting child with no persisted session permits follow-up without replay", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-pre-submit-recovery-"));
  const backend = createBackend();
  try {
    const adapter = createAdapter(directory, backend);
    const created = await adapter.createTask({ prompt: "First" });
    const turn = backend.turns.get(created.turn!.id)!;
    turn.status = "completed";
    turn.answer = "result";
    turn.completedAt = new Date().toISOString();
    await adapter.getTask(created.taskId);
    await adapter.close();
    const childId = randomUUID();
    const parent = JSON.parse(readFileSync(join(directory, created.taskId + ".json"), "utf8"));
    const starting = { ...parent, taskId: childId, parentTaskId: created.taskId, archiveSessionId: created.sessionId!,
      prompt: "Never sent", status: "starting", sessionId: undefined, turn: undefined, completedAt: undefined };
    writeFileSync(join(directory, childId + ".json"), JSON.stringify(starting));
    const reopened = createAdapter(directory, backend);
    expect(await reopened.restoreTask(childId)).toMatchObject({ status: "failed", failure: { submissionState: "not_submitted" } });
    expect(backend.submitCount).toBe(1);
    expect(await reopened.createTask({ prompt: "Explicit next", parentTaskId: created.taskId, archiveSessionId: created.sessionId! }))
      .toMatchObject({ status: "running", parentTaskId: created.taskId });
    expect(backend.submitCount).toBe(2);
    await reopened.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("steers a running Task without creating a second Task identity", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-steer-"));
  const backend = createBackend();
  try {
    const adapter = createAdapter(directory, backend);
    const created = await adapter.createTask({ prompt: "Analyze the implementation" });
    backend.failSteerAfterAccept = true;
    await expect(adapter.steerTask(created.taskId, "Inspect another issue")).rejects.toThrow("steering acceptance could not be observed");
    backend.failSteerAfterAccept = false;
    backend.failSteerBeforeSend = true;
    await expect(adapter.steerTask(created.taskId, "Prioritize the lifecycle and recovery risks")).rejects.toThrow("Task composer unavailable");
    expect(adapter.listTasks()[0]).toMatchObject({ status: "running", lastSteeringStatus: "not_submitted" });
    backend.failSteerBeforeSend = false;
    const steeringId = randomUUID();
    const steered = await adapter.steerTask(created.taskId, "Prioritize the lifecycle and recovery risks", steeringId);
    const retried = await adapter.steerTask(created.taskId, "Prioritize the lifecycle and recovery risks", steeringId);
    expect(steered.taskId).toBe(created.taskId);
    expect(steered.steeringCount).toBe(1);
    expect(retried.steeringCount).toBe(1);
    expect(steered.lastSteeringError).toBeUndefined();
    expect(adapter.listTasks()[0]?.lastSteeringError).toBeUndefined();
    expect(backend.steerCount).toBe(2);
    await adapter.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("does not resend a steering instruction after an uncertain acceptance", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-steer-uncertain-"));
  const backend = createBackend();
  backend.failSteerAfterAccept = true;
  backend.conversationId = "";
  try {
    const adapter = createAdapter(directory, backend);
    const created = await adapter.createTask({ prompt: "Analyze the implementation" });
    expect(created.error).toBe(GEMINI_TASK_RECOVERY_WARNING);
    const steeringId = randomUUID();
    await expect(adapter.steerTask(created.taskId, "Keep the analysis focused", steeringId))
      .rejects.toThrow("steering acceptance could not be observed");
    await expect(adapter.steerTask(created.taskId, "Keep the analysis focused", steeringId))
      .rejects.toThrow("instruction was not resent");
    await expect(adapter.steerTask(created.taskId, "Keep the analysis focused", randomUUID()))
      .rejects.toThrow("instruction was not resent");
    backend.conversationId = "late-owned-conversation";
    const turn = backend.turns.get(created.turn!.id)!;
    turn.status = "completed";
    turn.answer = "Original result";
    turn.completedAt = turn.updatedAt;
    const completed = await adapter.getTask(created.taskId);
    expect(completed).toMatchObject({ status: "completed", answer: "Original result", conversationId: backend.conversationId,
      lastSteeringStatus: "unknown", lastSteeringError: "steering acceptance could not be observed", steeringCount: 0 });
    expect(completed?.error).toBeUndefined();
    expect(adapter.listTasks()[0]?.error).toBeUndefined();
    expect(backend.steerCount).toBe(1);
    expect(backend.submitCount).toBe(1);
    await adapter.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("observes approval waits and returns to running after approval dispatch", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-approval-"));
  const backend = createBackend();
  try {
    const adapter = createAdapter(directory, backend);
    const created = await adapter.createTask({ prompt: "Read the project files" });
    const turn = backend.turns.get(created.turn!.id)!;
    turn.status = "waiting_approval";
    const waiting = await adapter.getTask(created.taskId);
    expect(waiting?.status).toBe("waiting_approval");
    const approved = await adapter.approveTask(created.taskId, "always");
    expect(approved.approval.phase).toBe("dispatch_sent");
    expect(approved.task.status).toBe("running");
    await adapter.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("does not persist completion without a final answer or while approval is pending", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-incomplete-"));
  const backend = createBackend();
  const adapter = createAdapter(directory, backend);
  try {
    const created = await adapter.createTask({ prompt: "Read the project files" });
    const turn = backend.turns.get(created.turn!.id)!;
    turn.status = "completed";
    turn.completedAt = new Date().toISOString();
    expect(await adapter.getTask(created.taskId)).toMatchObject({ status: "running" });
    expect(adapter.listTasks()[0]?.completedAt).toBeUndefined();
    turn.answer = "Approval card";
    turn.pendingApproval = { cardCount: 1, reason: "disabled", toolName: "read_file" };
    const waiting = await adapter.getTask(created.taskId);
    expect(waiting).toMatchObject({ status: "waiting_approval", pendingApproval: turn.pendingApproval });
    expect(waiting?.answer).toBeUndefined();
    expect(adapter.listTasks()[0]?.status).toBe("waiting_approval");
    delete turn.pendingApproval;
    turn.answer = "Actual result";
    expect(await adapter.getTask(created.taskId)).toMatchObject({ status: "completed", answer: "Actual result" });
  } finally { await adapter.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("records cancellation only after the provider confirms the stop", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-cancel-"));
  const backend = createBackend();
  try {
    const adapter = createAdapter(directory, backend);
    const created = await adapter.createTask({ prompt: "Run a long analysis" });
    const cancelled = await adapter.cancelTask(created.taskId);
    expect(cancelled.status).toBe("cancelled");
    await adapter.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("keeps a Task running when the provider cannot confirm cancellation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-cancel-pending-"));
  const backend = createBackend();
  backend.cancelResult = false;
  try {
    const adapter = createAdapter(directory, backend);
    const created = await adapter.createTask({ prompt: "Continue until the result is ready" });
    const stillRunning = await adapter.cancelTask(created.taskId);
    expect(stillRunning.status).toBe("running");
    await adapter.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cancelTask and steerTask observe strictly read-only so control operations never auto-approve pending cards", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-control-readonly-"));
  const backend = createBackend();
  backend.cancelResult = false;
  try {
    const adapter = createAdapter(directory, backend);
    const created = await adapter.createTask({ prompt: "Wait on approval" });
    const turn = backend.turns.get(created.turn!.id)!;
    turn.status = "waiting_approval";
    backend.observeReadOnlyFlags.length = 0;

    await expect(adapter.steerTask(created.taskId, "Adjust plan")).rejects.toThrow("can only be steered while it is running");
    const cancelled = await adapter.cancelTask(created.taskId);
    expect(cancelled.status).toBe("waiting_approval");
    expect(backend.observeReadOnlyFlags).toEqual([true, true, true]);
    await adapter.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("does not replay a submission whose acceptance outcome became uncertain", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-interrupted-"));
  const backend = createBackend();
  backend.failSubmit = true;
  try {
    const adapter = createAdapter(directory, backend);
    const taskId = randomUUID();
    const interrupted = await adapter.createTask({ prompt: "Do not duplicate this task", taskId });
    const retried = await adapter.createTask({ prompt: "Do not duplicate this task", taskId });
    const tasks = adapter.listTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.status).toBe("interrupted");
    expect(interrupted.taskId).toBe(taskId);
    expect(retried.status).toBe("interrupted");
    expect(backend.submitCount).toBe(1);
    expect((await adapter.restoreTask(tasks[0]!.taskId))?.status).toBe("interrupted");
    await adapter.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("records a confirmed pre-submit quota exhaustion separately from an uncertain send", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-quota-"));
  const backend = createBackend();
  backend.preSubmitQuotaFailure = true;
  try {
    const adapter = createAdapter(directory, backend);
    const task = await adapter.createTask({ prompt: "not sent" });
    expect(task).toMatchObject({ status: "failed", failure: { code: "quota_exhausted", quotaExhausted: true,
      remainingPercent: 0, submissionState: "not_submitted" } });
    expect(backend.submitCount).toBe(1);
    expect(adapter.listTasks()[0]).toMatchObject({ status: "failed", failure: { code: "quota_exhausted" } });
    await adapter.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("Task retention removes groups past 60 days, unresolved ones included, and keeps younger unresolved groups with their ancestors", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-task-retention-"));
  const backend = createBackend();
  const adapter = new GeminiTaskAdapter({ provider: new FakeGeminiProvider(backend), profileSlot: 2, storageDirectory: directory });
  try {
    const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const old = ago(65), recent = ago(55);
    const abandonedId = randomUUID();
    const doneId = randomUUID();
    const parentId = randomUUID();
    const activeId = randomUUID();
    const logical = randomUUID();
    const base = { version: 1, profileSlot: 2, mode: "task", prompt: "old question", steeringCount: 0, createdAt: old, updatedAt: old };
    writeFileSync(join(directory, doneId + ".json"), JSON.stringify({ ...base, taskId: doneId, status: "completed", completedAt: old }));
    writeFileSync(join(directory, parentId + ".json"), JSON.stringify({ ...base, taskId: parentId, archiveSessionId: logical, status: "completed", completedAt: old }));
    writeFileSync(join(directory, activeId + ".json"), JSON.stringify({ ...base, taskId: activeId, parentTaskId: parentId, archiveSessionId: logical, status: "interrupted", updatedAt: recent }));
    writeFileSync(join(directory, abandonedId + ".json"), JSON.stringify({ ...base, taskId: abandonedId, status: "running" }));
    await adapter.createTask({ prompt: "new question", archiveSessionId: randomUUID() });
    const ids = adapter.listTasks().map(task => task.taskId);
    expect(ids).not.toContain(doneId);
    expect(ids).not.toContain(abandonedId);
    expect(ids).toContain(parentId);
    expect(ids).toContain(activeId);
    expect(backend.submitCount).toBe(1);
  } finally { await adapter.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("an existing composer draft fails the Task as not submitted, not as an unknown submission", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-gemini-task-draft-"));
  const backend = createBackend();
  backend.existingDraft = true;
  try {
    const created = await createAdapter(directory, backend).createTask({ prompt: "question" });
    expect(created).toMatchObject({ status: "failed", failure: { submissionState: "not_submitted" } });
    expect(created.error).not.toContain("outcome is unknown");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("Task retention enforces the group count limit, evicting only the oldest settled group while protecting unresolved, current, and parent-child groups", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-task-count-limit-"));
  const backend = createBackend();
  const adapter = new GeminiTaskAdapter({ provider: new FakeGeminiProvider(backend), profileSlot: 2, storageDirectory: directory });
  try {
    const now = Date.now();
    const iso = (offsetMs: number) => new Date(now - offsetMs).toISOString();
    const unresolvedId = randomUUID();
    const oldestSettledId = randomUUID();
    const parentId = randomUUID();
    const childId = randomUUID();
    const pairSession = randomUUID();
    const writeRecord = (taskId: string, overrides: Record<string, unknown>, offsetMs: number) => {
      const at = iso(offsetMs);
      writeFileSync(join(directory, taskId + ".json"), JSON.stringify({
        version: 1, taskId, profileSlot: 2, mode: "task", prompt: "q", steeringCount: 0,
        status: "completed", createdAt: at, updatedAt: at, completedAt: at, ...overrides,
      }));
    };
    writeRecord(unresolvedId, { status: "interrupted", completedAt: undefined }, 10_000_000);
    writeRecord(oldestSettledId, {}, 9_000_000);
    writeRecord(parentId, { archiveSessionId: pairSession }, 8_000_000);
    writeRecord(childId, { parentTaskId: parentId, archiveSessionId: pairSession }, 7_999_000);
    for (let i = 3; i < DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSIONS; i++) {
      writeRecord(randomUUID(), {}, 7_000_000 - i * 1000);
    }
    const created = await adapter.createTask({ prompt: "new question", archiveSessionId: randomUUID() });
    const ids = new Set(adapter.listTasks().map(task => task.taskId));
    expect(ids.has(oldestSettledId)).toBe(false);
    expect(ids.has(unresolvedId)).toBe(true);
    expect(ids.has(parentId)).toBe(true);
    expect(ids.has(childId)).toBe(true);
    expect(ids.has(created.taskId)).toBe(true);
    expect(ids.size).toBe(DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSIONS + 1);
  } finally { await adapter.close(); rmSync(directory, { recursive: true, force: true }); }
}, 30_000); // Writes and scans 1,000 transcript files; slow on NTFS.

test("Task retention exhausts capacity when protected unresolved groups fill the count limit", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-task-count-exhausted-"));
  const backend = createBackend();
  const adapter = new GeminiTaskAdapter({ provider: new FakeGeminiProvider(backend), profileSlot: 2, storageDirectory: directory });
  try {
    const now = Date.now();
    const parentId = randomUUID();
    const childId = randomUUID();
    const pairSession = randomUUID();
    const writeUnresolved = (taskId: string, overrides: Record<string, unknown>, offsetMs: number) => {
      const at = new Date(now - offsetMs).toISOString();
      writeFileSync(join(directory, taskId + ".json"), JSON.stringify({
        version: 1, taskId, profileSlot: 2, mode: "task", prompt: "q", steeringCount: 0,
        status: "interrupted", createdAt: at, updatedAt: at, ...overrides,
      }));
    };
    writeUnresolved(parentId, { archiveSessionId: pairSession, status: "completed", completedAt: new Date(now - 9_000_000).toISOString() }, 9_000_000);
    writeUnresolved(childId, { parentTaskId: parentId, archiveSessionId: pairSession }, 8_999_000);
    for (let i = 1; i < DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSIONS; i++) {
      writeUnresolved(randomUUID(), {}, 8_000_000 - i * 1000);
    }
    await expect(adapter.createTask({ prompt: "overflow", archiveSessionId: randomUUID() }))
      .rejects.toThrow("Gemini Task retention capacity exhausted");
    expect(backend.submitCount).toBe(0);
  } finally { await adapter.close(); rmSync(directory, { recursive: true, force: true }); }
}, 30_000);
