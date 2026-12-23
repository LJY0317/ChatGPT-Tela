import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileTranscriptArchive,
  conversationBodyFingerprint,
  cumulativeConversationUsage,
  recordUserTurns,
  userTurnsBefore,
  remoteCleanupReason,
  remoteCleanupCandidates,
  partitionRemoteCleanupCandidates,
  type SaveDelegationTranscriptInput,
} from "./index";
import type { DelegationSession, DelegationTurn, ProviderModel } from "./index";
import { classifyDelegationFailure } from "./failure";

function makeSession(id: string, now = "2026-12-08T00:00:00.000Z"): DelegationSession {
  return {
    id,
    providerId: "gemini",
    mode: "task",
    profileSlot: 2,
    conversationId: "task-" + id,
    status: "ready",
    createdAt: now,
    updatedAt: now,
  };
}

function makeTurn(
  sessionId: string,
  id: string,
  prompt: string,
  answer: string,
  now = "2026-12-08T00:00:00.000Z",
): DelegationTurn {
  return {
    id,
    sessionId,
    status: "completed",
    prompt,
    answer,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  };
}

function makeInput(sessionId: string, prompt = "question", answer = "answer"): SaveDelegationTranscriptInput {
  const session = makeSession(sessionId);
  return {
    session,
    turns: [makeTurn(session.id, "turn-1", prompt, answer)],
    model: {
      selectionId: "model-id",
      displayName: "Dynamic model name",
      provider: "gemini",
      mode: "task",
      available: true,
      locked: false,
      supportsAuto: true,
      reasoningEfforts: ["낮음", "보통", "높음"],
    } satisfies ProviderModel,
    reasoningEffort: "높음",
  };
}

test("verified remote deletion preserves local plaintext and original retention age, while cleanup deadlines are shorter than local retention", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-remote-local-retention-"));
  const day = 86400000;
  const start = Date.parse("2026-12-08T00:00:00.000Z");
  let now = start;
  const at = new Date(start).toISOString();
  const archive = new FileTranscriptArchive({ directory: root, now: () => now });
  try {
    const session: DelegationSession = { ...makeSession("owned", at), providerId: "gemini", mode: "chat", kind: "saved", ownership: "created",
      accountFingerprint: "a".repeat(64), conversationId: "00000000-1111-2222-3333-444444444444", lastActivityAt: at };
    const turn: DelegationTurn = { ...makeTurn(session.id, "first", "question", "answer", at), submissionState: "submitted" };
    const record = archive.save({ session, turns: [turn] });
    expect(remoteCleanupReason(record, start + 2 * day - 1)).toBeUndefined();
    expect(remoteCleanupReason(record, start + 2 * day)).toBe("completed_2_days");
    const incomplete = { ...record, turns: [{ ...turn, status: "failed" as const }] };
    expect(remoteCleanupReason(incomplete, start + 7 * day - 1)).toBeUndefined();
    expect(remoteCleanupReason(incomplete, start + 7 * day)).toBe("failed_or_unknown_7_days");
    const cancelled = { ...record, turns: [{ ...turn, status: "cancelled" as const }] };
    expect(remoteCleanupReason(cancelled, start + 7 * day - 1)).toBeUndefined();
    expect(remoteCleanupReason(cancelled, start + 7 * day)).toBe("failed_or_unknown_7_days");
    expect(remoteCleanupReason({ ...record, turns: [{ ...turn, status: "running" }] }, start + 7 * day - 1)).toBeUndefined();
    expect(remoteCleanupReason({ ...record, turns: [{ ...turn, submissionState: "unconfirmed" }] }, start + 7 * day - 1)).toBeUndefined();
    const { completedAt: _completedAt, ...turnWithoutCompletedAt } = turn;
    expect(remoteCleanupReason({ ...record, turns: [{ ...turnWithoutCompletedAt, status: "failed" }] }, start + 7 * day - 1)).toBeUndefined();
    expect(remoteCleanupReason({ ...record, turns: [{ ...turn, steeringInputBytes: 12 }] }, start + 7 * day - 1)).toBeUndefined();
    const steered = { ...turn, steeringInputBytes: 12, steeringCount: 1, lastSteeringStatus: "accepted" as const,
      steeringProofs: [{ questionFingerprint: "A".repeat(43) }] };
    expect(remoteCleanupReason({ ...record, turns: [steered] }, start + 2 * day - 1)).toBeUndefined();
    expect(remoteCleanupReason({ ...record, turns: [steered] }, start + 2 * day)).toBe("completed_2_days");
    for (const status of ["waiting_approval", "failed", "cancelled"] as const) {
      const pending = { ...record, turns: [{ ...steered, status }] };
      expect(remoteCleanupReason(pending, start + 7 * day - 1)).toBeUndefined();
      expect(remoteCleanupReason(pending, start + 7 * day)).toBe(status === "waiting_approval" ? "waiting_approval_7_days" : "failed_or_unknown_7_days");
    }
    for (const lastSteeringStatus of ["unknown", "pending"] as const)
      expect(remoteCleanupReason({ ...record, turns: [{ ...steered, lastSteeringStatus }] }, start + 7 * day - 1)).toBeUndefined();
    now = start + 7 * day;
    expect(archive.read(session.id)?.turns).toEqual([turn]);
    const deleted = archive.markRemoteDeleted(record);
    expect(deleted.session).toMatchObject({ remoteDeletedAt: new Date(now).toISOString(), lastActivityAt: at, updatedAt: at, status: "closed" });
    expect(deleted.archivedAt).toBe(record.archivedAt);
    expect(deleted.turns).toEqual([turn]);
    expect(remoteCleanupCandidates(archive.list({ readOnly: true }), "gemini", 2, now)).toEqual([]);
    expect(() => archive.save(record)).toThrow("remotely deleted");
    expect(() => archive.markRemoteDeleted(record)).toThrow("changed");
    const geminiSession: DelegationSession = {
      ...makeSession("gemini-owned", at),
      providerId: "gemini",
      mode: "chat",
      kind: "saved",
      ownership: "created",
      accountFingerprint: "b".repeat(64),
      conversationId: "0123456789abcdef",
      conversationUrl: "https://gemini.google.com/app/0123456789abcdef",
      lastActivityAt: at,
    };
    const geminiTurn: DelegationTurn = { ...makeTurn(geminiSession.id, "g-first", "gemini question", "gemini answer", at), submissionState: "submitted" };
    const geminiRecord = archive.save({ session: geminiSession, turns: [geminiTurn] });
    expect(geminiRecord.session.ownershipReceipt?.conversationId).toBe("0123456789abcdef");
    expect(remoteCleanupCandidates(archive.list({ readOnly: true }), "gemini", 2, start + 2 * day).map(c => c.record.session.id)).toEqual(["gemini-owned"]);
    expect(remoteCleanupCandidates(archive.list({ readOnly: true }), "claude", 2, start + 30 * day)).toEqual([]);
    now = start + 30 * day - 1;
    expect(archive.read(session.id)?.turns).toEqual([turn]);
    now = start + 30 * day + 1;
    expect(archive.read(session.id)).toMatchObject({ session: { remoteDeletedAt: deleted.session.remoteDeletedAt!, historyTruncated: true }, turns: [] });
    now = start + 60 * day + 1;
    expect(archive.read(session.id)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("stores full multi-turn transcripts with provider, mode, model and reasoning snapshots", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-transcript-"));
  try {
    let now = Date.parse("2026-12-08T00:00:00.000Z");
    const archive = new FileTranscriptArchive({ directory: join(root, "archive"), now: () => now });
    const input = makeInput("session-1", "원문 질문\n두 번째 줄", "응답 전문");
    const secondTurn = makeTurn("session-1", "turn-2", "후속 질문", "후속 응답");
    const saved = archive.save({ ...input, turns: [...input.turns, secondTurn] });
    const restored = archive.read("session-1");
    expect(restored).toEqual(saved);
    expect(restored?.session).toMatchObject({ providerId: "gemini", mode: "task", conversationId: "task-session-1" });
    expect(restored?.model).toMatchObject({ selectionId: "model-id", displayName: "Dynamic model name" });
    expect(restored?.reasoningEffort).toBe("높음");
    expect(restored?.turns.map(turn => [turn.prompt, turn.answer])).toEqual([
      ["원문 질문\n두 번째 줄", "응답 전문"],
      ["후속 질문", "후속 응답"],
    ]);
    const directoryStat = statSync(archive.directory);
    const transcriptName = readdirSync(archive.directory).find(name => name.startsWith("transcript_"));
    expect(transcriptName).toBeDefined();
    if (process.platform !== "win32") {
      expect(directoryStat.mode & 0o777).toBe(0o700);
      expect(statSync(join(archive.directory, transcriptName!)).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(join(archive.directory, transcriptName!), "utf8")).toContain("원문 질문");
    now += 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("expires old transcripts and enforces a total byte budget", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-transcript-retention-"));
  try {
    let now = Date.parse("2026-12-08T00:00:00.000Z");
    const directory = join(root, "archive");
    const archive = new FileTranscriptArchive({
      directory,
      maxAgeMs: 1000,
      maxBytes: 1600,
      maxSessionBytes: 1200,
      now: () => now,
    });
    archive.save(makeInput("session-old", "old prompt", "old answer"));
    now += 100;
    archive.save(makeInput("session-new", "new prompt", "new answer"));
    expect(archive.list().map(record => record.session.id)).toContain("session-new");
    now += 2000;
    expect(archive.prune()).toMatchObject({ removed: 2, retainedBytes: 0 });
    expect(archive.list()).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hides and removes expired records when they are read", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-transcript-expired-read-"));
  try {
    let now = Date.parse("2026-12-08T00:00:00.000Z");
    const archive = new FileTranscriptArchive({
      directory: join(root, "archive"),
      maxAgeMs: 100,
      now: () => now,
    });
    archive.save(makeInput("session-expired"));
    now += 101;
    expect(archive.read("session-expired")).toBeUndefined();
    expect(archive.list()).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("evicts the oldest record when the aggregate archive budget is reached", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-transcript-budget-"));
  try {
    let now = Date.parse("2026-12-08T00:00:00.000Z");
    const archive = new FileTranscriptArchive({
      directory: join(root, "archive"),
      maxAgeMs: 60_000,
      maxBytes: 900,
      maxSessionBytes: 800,
      now: () => now,
    });
    archive.save(makeInput("session-first"));
    now += 1;
    archive.save(makeInput("session-second"));
    expect(archive.list().map(record => record.session.id)).toEqual(["session-second"]);
    expect(archive.read("session-first")).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a symlink as the archive directory", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-transcript-symlink-"));
  try {
    const target = join(root, "target");
    const link = join(root, "link");
    const archive = new FileTranscriptArchive({ directory: link });
    symlinkSync(target, link);
    expect(() => archive.save(makeInput("session-1"))).toThrow("real directory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("persists structured quota failure and fallback policy", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-transcript-failure-"));
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    const session = makeSession("quota-session");
    const fallback = { mode: "ask-first" as const, action: "user_approval_required" as const, candidates: ["gemini" as const] };
    const failure = { ...classifyDelegationFailure({ detail: "Usage limit reached: 0% remaining", submissionState: "not_submitted" }), fallback };
    const turn: DelegationTurn = { id: "quota-turn", sessionId: session.id, status: "failed", prompt: "question",
      error: "Usage limit reached", ...failure, failure, fallback,
      createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z", completedAt: "2026-12-08T00:00:00.000Z" };
    const saved = archive.save({ session, turns: [turn] });
    expect(archive.read(session.id)).toEqual(saved);
    expect(archive.read(session.id)?.turns[0]).toMatchObject({ code: "quota_exhausted", quotaExhausted: true,
      remainingPercent: 0, submissionState: "not_submitted", fallback });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("managed sessions compact settled history but preserve identity, and unresolved recovery lasts the full 60 days", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-lifecycle-"));
  try {
    const at = "2026-12-08T00:00:00.000Z";
    const day = 24 * 60 * 60 * 1000;
    let now = Date.parse(at);
    const archive = new FileTranscriptArchive({ directory: root, now: () => now });
    const settled = makeInput("settled", "question", "answer");
    const protectedInput = makeInput("protected");
    archive.save({ ...settled, session: { ...settled.session, kind: "saved", lastActivityAt: at } });
    archive.save({ ...protectedInput, session: { ...protectedInput.session, kind: "saved" },
      turns: [{ id: "intent:1", sessionId: "protected", status: "running", prompt: "pending", submissionState: "unconfirmed", createdAt: at, updatedAt: at }] });
    now += 31 * day;
    expect(archive.read("settled")).toMatchObject({ session: { id: "settled", historyTruncated: true,
      usage: { submittedTurns: 1, inputBytes: 8, outputBytes: 6 } }, turns: [] });
    expect(archive.read("protected")?.turns[0]?.prompt).toBe("pending");
    now += 29 * day;
    expect(archive.read("protected")?.turns[0]?.submissionState).toBe("unconfirmed");
    now += day;
    expect(archive.read("settled")).toBeUndefined();
    expect(archive.read("protected")).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("archive capacity blocks a new intent rather than evicting protected recovery", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-protected-"));
  try {
    const now = Date.parse("2026-12-08T00:00:00.000Z");
    const archive = new FileTranscriptArchive({ directory: root, now: () => now, maxBytes: 3000, maxSessionBytes: 2200 });
    const input = (id: string): SaveDelegationTranscriptInput => {
      const session = makeSession(id);
      return { session: { ...session, kind: "saved" },
        turns: [{ id: "intent", sessionId: id, status: "running", prompt: "x".repeat(1300),
          submissionState: "unconfirmed", createdAt: session.createdAt, updatedAt: session.updatedAt }] };
    };
    archive.save(input("one"));
    expect(() => archive.save(input("two"))).toThrow("protected recovery");
    expect(archive.read("one")?.turns[0]?.prompt.length).toBe(1300);
    expect(archive.read("two")).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("one retention policy enforces record and turn counts without evicting unresolved evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-count-retention-"));
  try {
    let now = Date.parse("2026-12-08T00:00:00.000Z");
    const archive = new FileTranscriptArchive({ directory: root, now: () => now, maxSessions: 2, maxTurnsPerSession: 1 });
    const pending = makeInput("pending");
    archive.save({ ...pending, session: { ...pending.session, kind: "saved" },
      turns: [{ ...pending.turns[0]!, status: "waiting_approval", submissionState: "unconfirmed" }] });
    now++;
    archive.save(makeInput("old"));
    now++;
    const newest = makeInput("new");
    const saved = archive.save({ ...newest, session: { ...newest.session, kind: "saved" },
      turns: [...newest.turns, makeTurn("new", "second", "q2", "a2")] });
    expect(saved.turns.map(turn => turn.id)).toEqual(["second"]);
    expect(saved.session.usage?.submittedTurns).toBe(2);
    expect(archive.list().map(record => record.session.id)).toEqual(["new", "pending"]);
    const tighter = new FileTranscriptArchive({ directory: root, now: () => now, maxSessions: 1 });
    expect(tighter.list().map(record => record.session.id)).toEqual(["pending"]);
    expect(() => tighter.save(makeInput("blocked"))).toThrow("protected recovery");
    expect(() => tighter.markUserContinued(tighter.read("pending")!)).toThrow("settled creation receipt");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("creation receipts survive body compaction; a user continuation is compare-and-swap, keeps the record and ends with the next sent request", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-ownership-retention-"));
  try {
    let now = Date.parse("2026-12-08T00:00:00.000Z");
    const at = new Date(now).toISOString();
    const archive = new FileTranscriptArchive({ directory: root, now: () => now, maxTurnsPerSession: 1 });
    const session: DelegationSession = { ...makeSession("created", at), providerId: "gemini", mode: "chat", kind: "saved", ownership: "created",
      accountFingerprint: "a".repeat(64), conversationId: "00000000-1111-2222-3333-444444444444" };
    const first: DelegationTurn = { ...makeTurn(session.id, "first", "private question", "private answer", at), submissionState: "submitted" };
    const a = archive.save({ session, turns: [first] });
    now++;
    const second: DelegationTurn = { ...first, id: "second", prompt: "follow up", answer: "reply" };
    const b = archive.save({ session, turns: [first, second] });
    expect(b.turns).toEqual([second]);
    expect(b.session.ownershipReceipt?.authors.map(author => author.turnId)).toEqual(["first", "second"]);
    expect(b.session.usage?.submittedTurns).toBe(2);
    expect(() => archive.markUserContinued(a)).toThrow("changed");
    const day = 86400000;
    expect(remoteCleanupReason(b, now + 3 * day)).toBe("completed_2_days");
    const kept = archive.markUserContinued(b);
    expect(kept.turns).toEqual([second]);
    expect(remoteCleanupReason(kept, now + 30 * day)).toBeUndefined();
    const own = recordUserTurns(session.id, [{ prompt: "mine", answer: "yours" }], at);
    const failed: DelegationTurn = { ...first, id: "failed", status: "failed", submissionState: "not_submitted" };
    const wide = new FileTranscriptArchive({ directory: root, now: () => now });
    const save = (previous: typeof kept, turns: DelegationTurn[]) =>
      wide.save({ session: { ...previous.session, usage: cumulativeConversationUsage(turns, previous) } as DelegationSession, turns });
    const withOwn = save(kept, [second, ...own, failed]);
    expect(withOwn.session.userContinuedAt).toBe(kept.session.userContinuedAt!);
    expect(withOwn.session.ownershipReceipt?.authors).toHaveLength(3);
    const third: DelegationTurn = { ...first, id: "third" };
    const reused = save(withOwn, [second, ...own, failed, third]);
    expect(reused.session.userContinuedAt).toBeUndefined();
    expect(remoteCleanupReason(reused, now + 3 * day)).toBe("completed_2_days");
    expect(userTurnsBefore(reused.turns, "third").map(turn => turn.prompt)).toEqual(["mine"]);
    expect(userTurnsBefore(reused.turns, "second")).toEqual([]);
    now += 31 * 86400000;
    const compact = archive.read(session.id)!;
    expect(compact.turns).toEqual([]);
    expect(compact.session.ownershipReceipt).toEqual(reused.session.ownershipReceipt);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ownership receipt is created at confirmed submission without answer, omitted when unconfirmed, and filled on completion", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-submit-receipt-"));
  const at = "2026-12-08T00:00:00.000Z";
  const archive = new FileTranscriptArchive({ directory: root, now: () => Date.parse(at) });
  try {
    const geminiSession: DelegationSession = {
      ...makeSession("gm-sub", at), providerId: "gemini", mode: "task", kind: "saved", ownership: "created",
      accountFingerprint: "b".repeat(64), conversationId: "0123456789abcdef", lastActivityAt: at,
    };
    const unconfirmed = archive.save({ session: geminiSession, turns: [{
      id: "g1", sessionId: geminiSession.id, status: "running", prompt: "g-ask", submissionState: "unconfirmed", createdAt: at, updatedAt: at,
    }] });
    expect(unconfirmed.session.ownershipReceipt).toBeUndefined();
    const gmWaiting = archive.save({ session: geminiSession, turns: [{
      id: "g1", sessionId: geminiSession.id, status: "waiting_approval", prompt: "g-ask", submissionState: "submitted",
      pendingApproval: { cardCount: 1, reason: "disabled" }, createdAt: at, updatedAt: at,
    }] });
    expect(gmWaiting.session.ownershipReceipt?.authors[0]).toMatchObject({
      turnId: "g1", questionFingerprint: conversationBodyFingerprint("g-ask"),
    });
    expect(gmWaiting.session.ownershipReceipt?.authors[0]?.answerFingerprint).toBeUndefined();
    const completed = archive.save({ session: geminiSession, turns: [{
      id: "g1", sessionId: geminiSession.id, status: "completed", prompt: "g-ask", answer: "done", submissionState: "submitted",
      createdAt: at, updatedAt: at, completedAt: at,
    }] });
    expect(completed.session.ownershipReceipt?.authors[0]?.answerFingerprint).toBe(conversationBodyFingerprint("done"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cleanup rules cover abandoned waiting_approval (7d), replaced sessions (2d after later of new answer and old activity), invalidation, and unrecovered replacement", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-cleanup-rules-"));
  const day = 86400000;
  const t0 = Date.parse("2026-12-01T00:00:00.000Z");
  let now = t0;
  const archive = new FileTranscriptArchive({ directory: root, now: () => now });
  try {
    const at0 = new Date(t0).toISOString();
    const oldWaiting = archive.save({
      session: { ...makeSession("old-wait", at0), providerId: "gemini", mode: "task", kind: "saved", ownership: "created",
        accountFingerprint: "b".repeat(64), conversationId: "aaaa1111bbbb2222", lastActivityAt: at0 },
      turns: [{ id: "w1", sessionId: "old-wait", status: "waiting_approval", submissionState: "submitted",
        prompt: "p", pendingApproval: { cardCount: 1, reason: "disabled" }, createdAt: at0, updatedAt: at0 }],
    });
    expect(remoteCleanupReason(oldWaiting, t0 + 7 * day - 1)).toBeUndefined();
    expect(remoteCleanupReason(oldWaiting, t0 + 7 * day)).toBe("waiting_approval_7_days");

    // Unrecovered replacement does not accelerate cleanup.
    const atNewCreated = new Date(t0 + 60_000).toISOString();
    const unrecovered = archive.save({
      session: { ...makeSession("rep-unrecovered", atNewCreated), providerId: "ai-studio", mode: "playground", kind: "saved", ownership: "created",
        accountFingerprint: "a".repeat(64), conversationId: "00000000-1111-2222-3333-444444444444", replacesSessionId: oldWaiting.session.id, lastActivityAt: atNewCreated },
      turns: [{ id: "r1", sessionId: "rep-unrecovered", status: "running", submissionState: "submitted", prompt: "p", createdAt: atNewCreated, updatedAt: atNewCreated }],
    });
    expect(remoteCleanupReason(oldWaiting, t0 + 3 * day, [oldWaiting, unrecovered])).toBeUndefined();

    // Cross-provider recovered replacement accelerates cleanup to 2 days after max(newCompletedAt, oldLastActivityAt).
    const completedMs = t0 + 3600_000;
    const atCompleted = new Date(completedMs).toISOString();
    const recovered = archive.save({
      session: { ...unrecovered.session, lastActivityAt: atCompleted, updatedAt: atCompleted },
      turns: [{ id: "r1", sessionId: "rep-unrecovered", status: "completed", submissionState: "submitted", prompt: "p", answer: "ok",
        createdAt: atNewCreated, updatedAt: atCompleted, completedAt: atCompleted }],
    });
    expect(remoteCleanupReason(oldWaiting, completedMs + 2 * day - 1, [oldWaiting, recovered])).toBeUndefined();
    expect(remoteCleanupReason(oldWaiting, completedMs + 2 * day, [oldWaiting, recovered])).toBe("replaced_2_days");
    expect(remoteCleanupCandidates([oldWaiting, recovered], "gemini", 2, completedMs + 2 * day).map(c => [c.record.session.id, c.reason]))
      .toEqual([["old-wait", "replaced_2_days"]]);

    // Later activity on the old session invalidates replacement (falls back to 7d rule).
    const laterOld = { ...oldWaiting, session: { ...oldWaiting.session, lastActivityAt: new Date(t0 + 120_000).toISOString() } };
    expect(remoteCleanupReason(laterOld, completedMs + 2 * day, [laterOld, recovered])).toBeUndefined();

    // markRemoteDeleted settles abandoned waiting_approval turn to cancelled.
    now = completedMs + 2 * day;
    const deleted = archive.markRemoteDeleted(oldWaiting);
    expect(deleted.session).toMatchObject({ status: "closed", remoteDeletedAt: new Date(now).toISOString(), lastSettledOutcome: "cancelled" });
    expect(deleted.turns[0]).toMatchObject({ id: "w1", status: "cancelled", completedAt: new Date(now).toISOString() });
    expect(deleted.turns[0]?.pendingApproval).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an unresolved turn protects a conversation for 7 days and its local record for 60", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-unresolved-deadline-"));
  const day = 86400000;
  const t0 = Date.parse("2026-12-01T00:00:00.000Z");
  let now = t0;
  const archive = new FileTranscriptArchive({ directory: root, now: () => now });
  const at = new Date(t0).toISOString();
  const save = (id: string, conversationId: string, turn: Partial<DelegationTurn>) => archive.save({
    session: { ...makeSession(id, at), providerId: "gemini", mode: "task", kind: "saved", ownership: "created",
      accountFingerprint: "b".repeat(64), conversationId, lastActivityAt: at },
    turns: [{ id: id + "-turn", sessionId: id, status: "running", submissionState: "submitted", prompt: "p", createdAt: at, updatedAt: at, ...turn }],
  });
  try {
    const running = save("running", "aaaa1111bbbb2222", {});
    const uncertain = save("uncertain", "cccc1111bbbb2222", { status: "completed", answer: "a", completedAt: at, steeringInputBytes: 4, lastSteeringStatus: "unknown" });
    save("kept", "dddd1111bbbb2222", {});
    for (const record of [running, uncertain]) {
      expect(remoteCleanupReason(record, t0 + 7 * day - 1)).toBeUndefined();
      expect(remoteCleanupReason(record, t0 + 7 * day)).toBe("failed_or_unknown_7_days");
    }
    now = t0 + 7 * day - 1;
    expect(() => archive.markRemoteDeleted(running)).toThrow("settled creation receipt");
    expect(() => archive.markUserContinued(running)).toThrow("settled creation receipt");
    now = t0 + 7 * day;
    expect(archive.markRemoteDeleted(running)).toMatchObject({ session: { status: "closed", lastSettledOutcome: "cancelled" }, turns: [{ status: "cancelled" }] });
    now = t0 + 60 * day;
    archive.prune();
    expect(archive.read("kept")).toBeDefined();
    now = t0 + 60 * day + 1;
    archive.prune();
    expect(archive.read("kept")).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("remote cleanup deferral rotates fairly across restarts and clears on new activity", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-cleanup-fairness-"));
  const day = 86400000;
  const t0 = Date.parse("2026-12-01T00:00:00.000Z");
  let now = t0 + 10 * day;
  const archive = new FileTranscriptArchive({ directory: root, now: () => now });
  try {
    const records = Array.from({ length: 7 }, (_, idx) => {
      const at = new Date(t0 + idx * 60_000).toISOString();
      const conversationId = `00000000-1111-2222-3333-${String(idx).padStart(12, "0")}`;
      return archive.save({
        session: { ...makeSession("s" + idx, at), providerId: "gemini", mode: "chat", kind: "saved", ownership: "created",
          accountFingerprint: "a".repeat(64), conversationId, lastActivityAt: at },
        turns: [{ id: "t1", sessionId: "s" + idx, status: "completed", submissionState: "submitted", prompt: "p", answer: "ok",
          createdAt: at, updatedAt: at, completedAt: at }],
      });
    });

    // Pass 1 picks oldest 5 (s0..s4). Record unproven on s0..s4.
    expect(partitionRemoteCleanupCandidates(archive.list({ readOnly: true }), "gemini", 2, now).candidates.map(c => c.record.session.id))
      .toEqual(["s0", "s1", "s2", "s3", "s4"]);
    for (const r of records.slice(0, 5)) archive.recordRemoteCleanupUnproven(r, now);

    // Reload archive (simulates restart): s0..s4 are deferred, so s5..s6 advance.
    const reloaded = new FileTranscriptArchive({ directory: root, now: () => now });
    const plan1 = partitionRemoteCleanupCandidates(reloaded.list({ readOnly: true }), "gemini", 2, now);
    expect(plan1.candidates.map(c => c.record.session.id)).toEqual(["s5", "s6"]);
    expect(plan1.deferred.map(d => d.record.session.id)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    // Timestamp & turns remain untouched by deferral persistence.
    expect(reloaded.read("s0")?.session.lastActivityAt).toBe(records[0]!.session.lastActivityAt);

    // After deferral expires (1 day), never-attempted s5/s6 or older-attempted rotate fairly; simulate 2 more unproven on s0.
    now += day;
    const s0After1 = reloaded.read("s0")!;
    expect(partitionRemoteCleanupCandidates(reloaded.list({ readOnly: true }), "gemini", 2, now).candidates[0]?.record.session.id).toBe("s5");
    reloaded.recordRemoteCleanupUnproven(s0After1, now);
    now += day;
    const s0After2 = reloaded.read("s0")!;
    const s0Manual = reloaded.recordRemoteCleanupUnproven(s0After2, now);
    expect(s0Manual.session.remoteCleanup).toMatchObject({
      unprovenCount: 3,
      deferredUntil: new Date(now + day).toISOString(),
    });

    // After the cooldown interval passes, s0 returns to candidates instead of being permanently excluded.
    now += 10 * day;
    const planAfterCooldown = partitionRemoteCleanupCandidates(reloaded.list({ readOnly: true }), "gemini", 2, now);
    expect(planAfterCooldown.deferred).toEqual([]);
    expect(planAfterCooldown.candidates.map(c => c.record.session.id)).toHaveLength(5);

    // Valid new activity on ready session s0 invalidates stale deferral/manual-review state.
    const newActivityAt = new Date(now).toISOString();
    const resumed = reloaded.save({
      session: { ...s0Manual.session, providerId: "gemini", updatedAt: newActivityAt, lastActivityAt: newActivityAt },
      turns: [...s0Manual.turns, { id: "t2", sessionId: "s0", status: "completed", submissionState: "submitted", prompt: "new", answer: "done",
        createdAt: newActivityAt, updatedAt: newActivityAt, completedAt: newActivityAt }],
    });
    expect(resumed.session.remoteCleanup).toBeUndefined();
    now += 2 * day;
    expect(partitionRemoteCleanupCandidates(reloaded.list({ readOnly: true }), "gemini", 2, now).deferred).toEqual([]);

    // Metadata-only save (e.g. web close) on s1 preserves remoteCleanup, and confirmed remote deletion clears it.
    const s1 = reloaded.read("s1")!;
    expect(s1.session.remoteCleanup).toBeDefined();
    const closedS1 = reloaded.save({ session: { ...s1.session, providerId: "gemini", status: "closed" }, turns: s1.turns });
    expect(closedS1.session.remoteCleanup).toEqual(s1.session.remoteCleanup);
    const deletedS1 = reloaded.markRemoteDeleted(closedS1);
    expect(deletedS1.session.remoteCleanup).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("transcript archive persists and validates per-turn modelObservation without fabricating observed from requested", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-model-obs-"));
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    const now = "2026-12-18T00:00:00.000Z";
    const session: DelegationSession = {
      id: "s-model",
      providerId: "gemini",
      mode: "task",
      profileSlot: 1,
      status: "ready",
      createdAt: now,
      updatedAt: now,
    };
    archive.save({
      session,
      turns: [
        {
          id: "t1",
          sessionId: "s-model",
          status: "completed",
          prompt: "first",
          answer: "ok",
          modelObservation: {
            requested: "requested-id",
            observed: "Observed UI Label",
            observedSelectionId: "picker-id-1",
            observedAt: now,
            source: "pre_send_ui",
          },
          createdAt: now,
          updatedAt: now,
          completedAt: now,
        },
        {
          id: "t2",
          sessionId: "s-model",
          status: "completed",
          prompt: "second",
          answer: "ok",
          modelObservation: { requested: "requested-id", source: "unobserved" },
          createdAt: now,
          updatedAt: now,
          completedAt: now,
        },
      ],
    });
    const loaded = archive.read("s-model")!;
    expect(loaded.turns[0]?.modelObservation).toEqual({
      requested: "requested-id",
      observed: "Observed UI Label",
      observedSelectionId: "picker-id-1",
      observedAt: now,
      source: "pre_send_ui",
    });
    expect(loaded.turns[1]?.modelObservation).toEqual({
      requested: "requested-id",
      source: "unobserved",
    });
    expect(() => archive.save({
      session,
      turns: [{
        id: "t3",
        sessionId: "s-model",
        status: "completed",
        prompt: "bad",
        modelObservation: { observed: "fake", source: "unobserved" },
        createdAt: now,
        updatedAt: now,
      }],
    })).toThrow(/turn is invalid/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
