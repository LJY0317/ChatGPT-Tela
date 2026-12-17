import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { conversationBodyFingerprint, FileTranscriptArchive, parseWebDelegationConfig, type DelegationSession, type DelegationTurn } from "@tela/web-delegation-core";
import { runWebCommand } from "./web-command";
import type { WebRuntimeFactory } from "./web-runtime";
import { GeminiTaskAdapter, type GeminiTask } from "@tela/provider-gemini-web";

const DAY = 86400000;
const accountFingerprint = "a".repeat(64);
const config = parseWebDelegationConfig({ providers: { chatgpt: { enabled: true }, gemini: { enabled: true } } });
function seed(archive: FileTranscriptArchive, n: number, age: number, status: DelegationTurn["status"] = "completed",
  overrides: Partial<DelegationSession> = {}) {
  const at = new Date(Date.now() - age * DAY - 1000).toISOString();
  const conversationId = "00000000-1111-2222-3333-" + n.toString().padStart(12, "0");
  const session: DelegationSession = { id: "session-" + n, providerId: "chatgpt", mode: "chat", profileSlot: 2,
    kind: "saved", ownership: "created", status: "ready", accountFingerprint, conversationId,
    createdAt: at, updatedAt: at, lastActivityAt: at, ...overrides };
  const turn: DelegationTurn = { id: "first", sessionId: session.id, status, prompt: "private prompt", createdAt: at, updatedAt: at,
    submissionState: status === "running" ? "unconfirmed" : "submitted",
    ...(status === "completed" ? { answer: "private answer", completedAt: at } : status === "failed" ? { error: "failed", completedAt: at } : {}),
    chatGptRecovery: { questionFingerprint: conversationBodyFingerprint("private prompt"), baselineUserKeys: [],
      baselineLineageAnchors: [], baselineComplete: true, conversationId: session.conversationId! } };
  return archive.save({ session, turns: [turn] });
}

test("cleanup dry-run is local and read-only, uses the 2/7-day boundaries and refuses unresolved, adopted and aliased chats", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-cleanup-plan-"));
  try {
    const archive = new FileTranscriptArchive({ directory: join(root, "archive") });
    const runtime: WebRuntimeFactory = async () => { throw Error("dry-run must not create Electron"); };
    const dry = () => runWebCommand(["cleanup", "--provider", "chatgpt", "--slot", "2", "--dry-run"], { archive, createRuntime: runtime, config });
    expect(await dry()).toMatchObject({ dryRun: true, candidates: [] });
    expect(existsSync(archive.directory)).toBe(false);
    const complete = seed(archive, 1, 2);
    const failed = seed(archive, 2, 7, "failed");
    seed(archive, 3, 1);
    seed(archive, 4, 6, "failed");
    seed(archive, 5, 45, "running");
    seed(archive, 6, 40, "completed", { ownership: "adopted" });
    seed(archive, 7, 40, "completed", { profileSlot: 3 });
    const alias = seed(archive, 8, 15);
    seed(archive, 9, 1, "running", { conversationId: alias.session.conversationId! });
    seed(archive, 10, 40, "completed", { ownership: "unknown" });
    const before = readdirSync(archive.directory).sort().map(name => [name, readFileSync(join(archive.directory, name)).toString("base64")]);
    const result = await dry();
    expect(result).toEqual({ providerId: "chatgpt", profileSlot: 2, dryRun: true, limit: 5, candidates: [
      { sessionId: failed.session.id, conversationId: failed.session.conversationId, lastActivityAt: failed.session.lastActivityAt, reason: "failed_or_unknown_7_days" },
      { sessionId: complete.session.id, conversationId: complete.session.conversationId, lastActivityAt: complete.session.lastActivityAt, reason: "completed_2_days" },
    ] });
    expect(readdirSync(archive.directory).sort().map(name => [name, readFileSync(join(archive.directory, name)).toString("base64")])).toEqual(before);
    expect(JSON.stringify(result)).not.toContain("private");
    await expect(runWebCommand(["cleanup", "--dry-run"], { archive, config })).rejects.toThrow("web cleanup requires --provider");
    for (const unsupported of ["claude", "ai-studio"] as const) {
      expect(await runWebCommand(["cleanup", "--provider", unsupported, "--slot", "2", "--dry-run"], { archive, createRuntime: runtime, config }))
        .toEqual({ providerId: unsupported, profileSlot: 2, dryRun: true, limit: 5, supported: false, candidates: [] });
      expect(await runWebCommand(["cleanup", "--provider", unsupported, "--slot", "2"], { archive, createRuntime: runtime, config }))
        .toEqual({ providerId: unsupported, profileSlot: 2, limit: 5, supported: false, results: [] });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("explicit cleanup caps attempts, retains transcripts on verified remote absence, releases human continuations, and preserves unproven records", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-cleanup-run-"));
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    for (let n = 1; n <= 7; n++) seed(archive, n, 20 - n);
    const called: string[] = [];
    const statuses = ["deleted", "already_missing", "user_continued", "unproven", "unproven"] as const;
    let closed = 0;
    const createRuntime: WebRuntimeFactory = async request => ({ provider: {
      id: "chatgpt", async getCapabilities() { throw Error("no model discovery"); },
      async openSession() { throw Error("no regular session"); }, async submitTurn() { throw Error("never submit"); },
      async observeTurn() { return undefined; }, async closeSession() {},
      async cleanupConversation(record, stillCurrent) {
        expect(request).toEqual({ providerId: "chatgpt", mode: "chat", profileSlot: 2 });
        expect(stillCurrent()).toBe(true);
        called.push(record.session.id);
        return statuses[called.length - 1]!;
      },
    }, async close() { closed++; } });
    const result = await runWebCommand(["cleanup", "--provider", "chatgpt", "--slot", "2"], { archive, createRuntime, config });
    expect(result).toMatchObject({ limit: 5, results: statuses.map((status, i) => ({ sessionId: "session-" + (i + 1), status })) });
    expect(called).toEqual([1, 2, 3, 4, 5].map(n => "session-" + n));
    expect(closed).toBe(1);
    for (const n of [1, 2]) expect(archive.read("session-" + n)).toMatchObject({ session: { ownership: "created", status: "closed", remoteDeletedAt: expect.any(String), conversationUnavailableObserved: true }, turns: [{ prompt: "private prompt", answer: "private answer" }] });
    expect(archive.read("session-3")).toMatchObject({ session: { ownership: "released", status: "closed" }, turns: [] });
    for (const n of [4, 5, 6, 7]) expect(archive.read("session-" + n)?.session.ownership).toBe("created");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("gemini cleanup protects any follow-up task group with a running, waiting_approval, or uncertain task", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-cleanup-gemini-task-"));
  try {
    const archive = new FileTranscriptArchive({ directory: join(root, "archive") });
    const oldAt = new Date(Date.now() - 10 * DAY).toISOString();
    const makeGemini = (id: string, conversationId: string, mode: "chat" | "task" = "task") => archive.save({
      session: {
        id,
        providerId: "gemini",
        mode,
        profileSlot: 2,
        kind: "saved",
        ownership: "created",
        status: "ready",
        accountFingerprint,
        conversationId,
        conversationUrl: `https://gemini.google.com/app/${conversationId}`,
        createdAt: oldAt,
        updatedAt: oldAt,
        lastActivityAt: oldAt,
      },
      turns: [{
        id: "first",
        sessionId: id,
        status: "completed",
        submissionState: "submitted",
        prompt: "prompt",
        answer: "answer",
        createdAt: oldAt,
        updatedAt: oldAt,
        completedAt: oldAt,
      }],
    });
    const activeGroup = makeGemini("g-active", "aaaa1111bbbb2222");
    const settledGroup = makeGemini("g-settled", "cccc3333dddd4444");
    const tasks: GeminiTask[] = [
      { version: 1, taskId: "t-root", status: "completed", mode: "task", prompt: "p", profileSlot: 2, steeringCount: 0, archiveSessionId: activeGroup.session.id, conversationId: "aaaa1111bbbb2222", conversationUrl: activeGroup.session.conversationUrl!, createdAt: oldAt, updatedAt: oldAt },
      { version: 1, taskId: "t-child", parentTaskId: "t-root", status: "running", mode: "task", prompt: "follow-up", profileSlot: 2, steeringCount: 0, createdAt: oldAt, updatedAt: oldAt },
      { version: 1, taskId: "t-settled-root", status: "completed", mode: "task", prompt: "p2", profileSlot: 2, steeringCount: 0, archiveSessionId: settledGroup.session.id, conversationId: "cccc3333dddd4444", conversationUrl: settledGroup.session.conversationUrl!, createdAt: oldAt, updatedAt: oldAt },
      { version: 1, taskId: "t-settled-child", parentTaskId: "t-settled-root", status: "failed", mode: "task", prompt: "p2-follow", profileSlot: 2, steeringCount: 0, createdAt: oldAt, updatedAt: oldAt, completedAt: oldAt },
    ];
    const runtime: WebRuntimeFactory = async () => { throw Error("dry-run must not create Electron"); };
    const plan = await runWebCommand(["cleanup", "--provider", "gemini", "--slot", "2", "--dry-run"], { archive, createRuntime: runtime, config, listGeminiTasks: () => tasks });
    expect(plan).toMatchObject({ providerId: "gemini", profileSlot: 2, dryRun: true, limit: 5, candidates: [{ sessionId: "g-settled", conversationId: "cccc3333dddd4444", reason: "completed_2_days" }] });
    const before = archive.save({ session: settledGroup.session, turns: [{ ...settledGroup.turns[0]!, steeringInputBytes: 4 }] });
    const task = { ...tasks[2]!, prompt: "prompt", accountFingerprint, steeringInputBytes: 4, steeringCount: 1,
      lastSteeringStatus: "accepted" as const, turn: { id: "first", prompt: "prompt", createdAt: oldAt,
        baselineUserCount: 0, baselineAssistantCount: 0, steering: [{ prompt: "more", baselineUserCount: 1, baselineAssistantCount: 1,
          steeringId: "11111111-2222-4333-8444-555555555555" }] } };
    const args = ["cleanup", "--provider", "gemini", "--slot", "2"];
    const dry = (candidate: GeminiTask) => runWebCommand([...args, "--dry-run"], { archive, createRuntime: runtime, config,
      listGeminiTasks: () => [tasks[0]!, tasks[1]!, candidate] });
    expect(await dry({ ...task, steeringCount: 2 })).toMatchObject({ candidates: [] });
    expect(await dry({ ...task, lastSteeringStatus: "unknown" })).toMatchObject({ candidates: [] });
    expect(await dry(task)).toMatchObject({ candidates: [{ sessionId: "g-settled" }] });
    expect(archive.read(before.session.id)).toEqual(before);
    const createRuntime: WebRuntimeFactory = async () => ({ provider: {
      id: "gemini", async getCapabilities() { throw Error(); }, async openSession() { throw Error(); },
      async submitTurn() { throw Error(); }, async observeTurn() { return undefined; }, async closeSession() {},
      async cleanupConversation(record, current) {
        expect(current()).toBe(true);
        expect(record.turns[0]?.steeringProofs?.[0]?.questionFingerprint).toBe(conversationBodyFingerprint("more"));
        return "already_missing";
      },
    }, async close() {} });
    await runWebCommand(args, { archive, config, createRuntime, listGeminiTasks: () => [tasks[0]!, tasks[1]!, task] });
    expect(archive.read(before.session.id)?.session.remoteDeletedAt).toBeDefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("confirmed remote deletion cancels an abandoned waiting_approval turn and its Gemini Task, while unproven leaves both untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-cleanup-cancel-task-"));
  try {
    const archive = new FileTranscriptArchive({ directory: join(root, "archive") });
    const oldAt = new Date(Date.now() - 8 * DAY).toISOString();
    const convId = "eeee5555ffff6666";
    const convUrl = `https://gemini.google.com/app/${convId}`;
    const taskId = "11111111-2222-4333-8444-555555555555";
    const turnId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const taskDir = join(root, "gemini-tasks", "Profile2");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(taskDir, { recursive: true });
    const waitingTask: GeminiTask = {
      version: 1, taskId, archiveSessionId: "g-wait", profileSlot: 2, mode: "task",
      conversationId: convId, conversationUrl: convUrl, accountFingerprint, prompt: "wait prompt",
      status: "waiting_approval", pendingApproval: { cardCount: 1, reason: "disabled" },
      steeringCount: 0, createdAt: oldAt, updatedAt: oldAt,
    };
    writeFileSync(join(taskDir, taskId + ".json"), JSON.stringify(waitingTask) + "\n");
    const adapter = new GeminiTaskAdapter({ provider: {} as never, profileSlot: 2, storageDirectory: taskDir });
    archive.save({
      session: { id: "g-wait", providerId: "gemini", mode: "task", profileSlot: 2, kind: "saved", ownership: "created",
        status: "ready", accountFingerprint, conversationId: convId, conversationUrl: convUrl,
        createdAt: oldAt, updatedAt: oldAt, lastActivityAt: oldAt },
      turns: [{ id: turnId, sessionId: "g-wait", status: "waiting_approval", submissionState: "submitted",
        prompt: "wait prompt", pendingApproval: { cardCount: 1, reason: "disabled" }, createdAt: oldAt, updatedAt: oldAt }],
    });
    let outcome: "unproven" | "deleted" = "unproven";
    const createRuntime: WebRuntimeFactory = async () => ({
      provider: {
        id: "gemini", async getCapabilities() { throw Error("unused"); }, async openSession() { throw Error("unused"); },
        async submitTurn() { throw Error("unused"); }, async observeTurn() { return undefined; }, async closeSession() {},
        async cleanupConversation() { return outcome; },
      },
      geminiTasks: adapter,
      async close() {},
    });
    let now = Date.now();
    await runWebCommand(["cleanup", "--provider", "gemini", "--slot", "2"], { archive, createRuntime, config, listGeminiTasks: () => adapter.listTasks(), now: () => now });
    expect(archive.read("g-wait")?.turns[0]?.status).toBe("waiting_approval");
    expect(adapter.listTasks()[0]?.status).toBe("waiting_approval");
    // Immediately retrying while deferred skips g-wait.
    outcome = "deleted";
    await runWebCommand(["cleanup", "--provider", "gemini", "--slot", "2"], { archive, createRuntime, config, listGeminiTasks: () => adapter.listTasks(), now: () => now });
    expect(archive.read("g-wait")?.turns[0]?.status).toBe("waiting_approval");
    // After deferral expires, confirmed deletion succeeds.
    now += DAY;
    await runWebCommand(["cleanup", "--provider", "gemini", "--slot", "2"], { archive, createRuntime, config, listGeminiTasks: () => adapter.listTasks(), now: () => now });
    expect(archive.read("g-wait")).toMatchObject({ session: { status: "closed", remoteDeletedAt: expect.any(String) }, turns: [{ id: turnId, status: "cancelled", completedAt: expect.any(String) }] });
    expect(adapter.listTasks()[0]).toMatchObject({ taskId, status: "cancelled", completedAt: expect.any(String) });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cleanup defers unproven candidates across restarts, surfaces deferred/manualReview in dry-run and sessions, and does not count exceptions or aborts as unproven", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-cleanup-fairness-cli-"));
  try {
    const dir = join(root, "archive");
    let now = Date.now();
    let archive = new FileTranscriptArchive({ directory: dir, now: () => now });
    for (let i = 1; i <= 7; i++) seed(archive, i, 10 - i * 0.1, "completed");
    let behavior: (sessionId: string) => Promise<"deleted" | "unproven"> = async sessionId =>
      Number(sessionId.slice("session-".length)) <= 5 ? "unproven" : "deleted";
    const createRuntime: WebRuntimeFactory = async () => ({
      provider: {
        id: "chatgpt", async getCapabilities() { throw Error("unused"); }, async openSession() { throw Error("unused"); },
        async submitTurn() { throw Error("unused"); }, async observeTurn() { return undefined; }, async closeSession() {},
        async cleanupConversation(record) { return behavior(record.session.id); },
      },
      async close() {},
    });
    // Pass 1: oldest 5 (session-1..5) return unproven and are deferred.
    const pass1 = await runWebCommand(["cleanup", "--provider", "chatgpt", "--slot", "2"], { archive, createRuntime, config, now: () => now }) as { results: Array<{ sessionId: string; status: string }> };
    expect(pass1.results.map(r => [r.sessionId, r.status])).toEqual([
      ["session-1", "unproven"], ["session-2", "unproven"], ["session-3", "unproven"], ["session-4", "unproven"], ["session-5", "unproven"],
    ]);

    // Restart: dry-run shows deferred + trailing candidates (6, 7) without mutating files.
    archive = new FileTranscriptArchive({ directory: dir, now: () => now });
    const dryRun1 = await runWebCommand(["cleanup", "--provider", "chatgpt", "--slot", "2", "--dry-run"], { archive, config, now: () => now }) as {
      candidates: Array<{ sessionId: string }>; deferred?: Array<{ sessionId: string; unprovenCount: number }>;
    };
    expect(dryRun1.candidates.map(c => c.sessionId)).toEqual(["session-6", "session-7"]);
    expect(dryRun1.deferred?.map(d => [d.sessionId, d.unprovenCount])).toEqual([
      ["session-1", 1], ["session-2", 1], ["session-3", 1], ["session-4", 1], ["session-5", 1],
    ]);
    const brief1 = await runWebCommand(["sessions", "--provider", "chatgpt", "--slot", "2", "--brief"], { archive, config, now: () => now }) as {
      sessions: Array<{ sessionId: string; cleanupStatus?: string }>;
    };
    expect(brief1.sessions.find(s => s.sessionId === "session-1")?.cleanupStatus).toBe("deferred");

    // Pass 2: advances to session-6 and session-7 and deletes them.
    const pass2 = await runWebCommand(["cleanup", "--provider", "chatgpt", "--slot", "2"], { archive, createRuntime, config, now: () => now }) as { results: Array<{ sessionId: string; status: string }> };
    expect(pass2.results.map(r => [r.sessionId, r.status])).toEqual([["session-6", "deleted"], ["session-7", "deleted"]]);

    // Drive session-1..5 to manualReviewAt after 2 more deferral windows (3 unproven total).
    behavior = async () => "unproven";
    now += DAY;
    await runWebCommand(["cleanup", "--provider", "chatgpt", "--slot", "2"], { archive, createRuntime, config, now: () => now });
    now += DAY;
    const pass4 = await runWebCommand(["cleanup", "--provider", "chatgpt", "--slot", "2"], { archive, createRuntime, config, now: () => now }) as {
      results: Array<{ sessionId: string; status: string; manualReviewAt?: string }>;
    };
    expect(pass4.results.every(r => r.status === "unproven" && typeof r.manualReviewAt === "string")).toBe(true);

    // Manual-review records are excluded from candidates (no infinite loop) and surfaced in dry-run + sessions --brief.
    now += 5 * DAY;
    const dryRun2 = await runWebCommand(["cleanup", "--provider", "chatgpt", "--slot", "2", "--dry-run"], { archive, config, now: () => now }) as {
      candidates: Array<{ sessionId: string }>; manualReview?: Array<{ sessionId: string; unprovenCount: number }>;
    };
    expect(dryRun2.candidates).toEqual([]);
    expect(dryRun2.manualReview?.map(m => [m.sessionId, m.unprovenCount])).toEqual([
      ["session-1", 3], ["session-2", 3], ["session-3", 3], ["session-4", 3], ["session-5", 3],
    ]);
    const brief2 = await runWebCommand(["sessions", "--provider", "chatgpt", "--slot", "2", "--brief"], { archive, config, now: () => now }) as {
      sessions: Array<{ sessionId: string; cleanupStatus?: string }>;
    };
    expect(brief2.sessions.find(s => s.sessionId === "session-1")?.cleanupStatus).toBe("manual_review");

    // Thrown runtime errors or aborts must NOT increment unprovenCount.
    seed(archive, 8, 5, "completed");
    behavior = async () => { throw new Error("transient browser error"); };
    const errPass = await runWebCommand(["cleanup", "--provider", "chatgpt", "--slot", "2"], { archive, createRuntime, config, now: () => now });
    expect(errPass).toMatchObject({
      results: [{ sessionId: "session-8", conversationId: "00000000-1111-2222-3333-000000000008", reason: "completed_2_days", status: "unproven" }],
    });
    expect(archive.read("session-8")?.session.remoteCleanup).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
