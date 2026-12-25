import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { formatDelegationConversationTitle, isRemoteCleanupSupportedProvider, parseWebDelegationConfig } from "@tela/web-delegation-core";
import {
  claudeAppSessionRoots,
  attachClaudeDesktopCleanupGuidance,
  claudeUserTurnsAfter,
  CLAUDE_DESKTOP_CLEANUP_INSTRUCTION,
  collectClaudeDesktopCleanupGuidance,
  isOfficialClaudeDesktopCaller,
  MAX_AGENT_CONVERSATION_RECORDS,
  MAX_DESKTOP_CLEANUP_GUIDANCE_CANDIDATES,
  planAgentCleanup,
  readAgentConversations,
  recordAgentConversation,
  runAgentCleanup,
  writeAgentConversations,
  type AgentConversationRecord,
} from "./agent-cleanup";
import { cleanUpAgentConversations, formatAgentConversationTitle, runAgentCli, type AgentCommandSpec } from "./agent-command";
import {
  CodexAppServerRpcError,
  type CodexAppServerClient,
  type CodexAppServerClientFactory,
  type CodexAppServerNotification,
  type CodexThread,
} from "./codex-app-server";
import { runWebCli, runWebCommand } from "./web-command";

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW = Date.parse("2026-12-22T00:00:00.000Z");

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeCodexJsonl(filePath: string, payload: Record<string, unknown>, mtimeMs: number): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify({ timestamp: new Date(mtimeMs).toISOString(), type: "session_meta", payload })}\n`, "utf8");
  const date = new Date(mtimeMs);
  utimesSync(filePath, date, date);
}

interface FakeCodexCleanupThread extends CodexThread {
  archived?: boolean;
  activeWriterOnArchive?: boolean;
  activeWriterOnDelete?: boolean;
}

function createFakeCodexCleanupFactory(state: {
  threads: Map<string, FakeCodexCleanupThread>;
  archivedCalls?: string[];
  deletedCalls?: string[];
  onArchive?: (threadId: string) => void;
  onDelete?: (threadId: string) => void;
  onAskStart?: (method: string, params?: Record<string, unknown>) => void;
  askThreadId?: string;
  askFail?: boolean;
  askResponse?: string;
}): CodexAppServerClientFactory {
  return async () => {
    const notifyListeners = new Set<(n: CodexAppServerNotification) => void>();
    const client: CodexAppServerClient = {
      async request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
        state.onAskStart?.(method, params);
        if (method === "thread/start") {
          if (state.askFail) throw new Error("boom");
          const id = state.askThreadId ?? "t-1";
          state.threads.set(id, { id, name: null, turns: [] });
          return { thread: { id, name: null } } as T;
        }
        if (method === "turn/start") {
          const tid = String(params?.threadId ?? "t-1");
          queueMicrotask(() => {
            for (const fn of notifyListeners) fn({ method: "item/completed", params: { threadId: tid, turnId: "turn-1", item: { id: "i1", type: "agentMessage", text: state.askResponse ?? "done" } } });
            for (const fn of notifyListeners) fn({ method: "turn/completed", params: { threadId: tid, turn: { id: "turn-1", status: "completed", items: [] } } });
          });
          return { turn: { id: "turn-1", status: "inProgress" } } as T;
        }
        if (method === "thread/name/set") {
          const t = state.threads.get(String(params?.threadId ?? ""));
          if (t) state.threads.set(t.id, { ...t, name: String(params?.name ?? "") });
          return {} as T;
        }
        if (method === "thread/read") {
          const tid = String(params?.threadId ?? "");
          const thread = state.threads.get(tid);
          if (!thread) throw new CodexAppServerRpcError(-32600, `thread not loaded: ${tid}`);
          return { thread } as T;
        }
        if (method === "thread/list") {
          const ids = Array.isArray(params?.includedThreadIds) ? (params.includedThreadIds as string[]) : [];
          const wantArchived = params?.archived === true;
          const data = ids
            .map(id => state.threads.get(id))
            .filter((t): t is FakeCodexCleanupThread => Boolean(t) && Boolean(t?.archived) === wantArchived);
          return { data, nextCursor: null, backwardsCursor: null } as T;
        }
        if (method === "thread/archive") {
          const tid = String(params?.threadId ?? "");
          const thread = state.threads.get(tid);
          if (!thread || thread.archived) throw new CodexAppServerRpcError(-32600, `no rollout found for thread id ${tid}`);
          if (thread.activeWriterOnArchive) throw new CodexAppServerRpcError(-32600, "thread already has an active writer");
          thread.archived = true;
          state.archivedCalls?.push(tid);
          state.onArchive?.(tid);
          return {} as T;
        }
        if (method === "thread/delete") {
          const tid = String(params?.threadId ?? "");
          const thread = state.threads.get(tid);
          if (!thread) throw new CodexAppServerRpcError(-32600, `thread not found: ${tid}`);
          if (thread.activeWriterOnDelete) throw new CodexAppServerRpcError(-32600, "thread already has an active writer");
          state.threads.delete(tid);
          state.deletedCalls?.push(tid);
          state.onDelete?.(tid);
          return {} as T;
        }
        throw new Error(`unexpected method: ${method}`);
      },
      notify() {},
      onNotification(listener) { notifyListeners.add(listener); return () => notifyListeners.delete(listener); },
      onClose() { return () => {}; },
      async close() {},
    };
    return client;
  };
}

test("CLI delegation metadata store records metadata only (no bodies) and enforces bounded retention", () => {
  const root = makeTempDir("tela-agent-store-");
  const storePath = join(root, "conversations-v1.json");
  try {
    const records: AgentConversationRecord[] = [];
    for (let i = 0; i < MAX_AGENT_CONVERSATION_RECORDS + 20; i++) {
      const ts = new Date(BASE_NOW - (600 - i) * 60_000).toISOString();
      records.push({
        id: `codex:default:sess-${i}`,
        provider: "codex",
        profile: "default",
        conversationId: `sess-${i}`,
        cwd: root,
        createdAt: ts,
        lastActivityAt: ts,
        status: "completed",
      });
    }
    writeAgentConversations(storePath, records);
    const loaded = readAgentConversations(storePath);
    expect(loaded).toHaveLength(MAX_AGENT_CONVERSATION_RECORDS);
    expect(loaded[0]?.conversationId).toBe("sess-20");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex 2-stage cleanup archives at 48h/7d (ignoring clicks/updatedAt), retries an active writer at the next pass, and deletes 7d after archive unless unarchived or user-continued", async () => {
  const root = makeTempDir("tela-codex-cleanup-");
  const codexHome = join(root, "codex-home");
  const storePath = join(root, "conversations-v1.json");
  const repoDir = join(root, "repo");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  try {
    const old3d = BASE_NOW - 3 * DAY_MS;
    const old8d = BASE_NOW - 8 * DAY_MS;
    const recent1h = BASE_NOW - 60 * 60 * 1000;

    const threads = new Map<string, FakeCodexCleanupThread>([
      // 1. Clicked-only conversation: updatedAt is 1h ago, but only userMessage turn was 3d ago -> eligible to archive!
      ["thr-clicked-only", {
        id: "thr-clicked-only",
        updatedAt: Math.floor(recent1h / 1000),
        turns: [{ id: "t1", status: "completed", startedAt: Math.floor(old3d / 1000), items: [{ type: "userMessage", startedAtMs: old3d }] }],
      }],
      // 2. User actually sent a new message 1h ago -> user_continued, must NOT archive.
      ["thr-user-replied", {
        id: "thr-user-replied",
        updatedAt: Math.floor(recent1h / 1000),
        turns: [
          { id: "t1", status: "completed", startedAt: Math.floor(old3d / 1000), items: [{ type: "userMessage", startedAtMs: old3d }] },
          { id: "t2", status: "completed", startedAt: Math.floor(recent1h / 1000), items: [{ type: "userMessage", startedAtMs: recent1h }] },
        ],
      }],
      // 3. Open in Codex Desktop (active writer -32600) -> retried at the next pass, NOT user_continued.
      ["thr-active-writer", {
        id: "thr-active-writer",
        updatedAt: Math.floor(old3d / 1000),
        activeWriterOnArchive: true,
        turns: [{ id: "t1", status: "completed", startedAt: Math.floor(old3d / 1000), items: [{ type: "userMessage", startedAtMs: old3d }] }],
      }],
      // The user archived it in the app before Tela did -> still tracked for the later deletion.
      ["thr-user-archived", {
        id: "thr-user-archived",
        archived: true,
        turns: [{ id: "t1", status: "completed", startedAt: Math.floor(old3d / 1000), items: [{ type: "userMessage", startedAtMs: old3d }] }],
      }],
      // 4. Untracked thread in Codex -> never touched.
      ["thr-untracked", {
        id: "thr-untracked",
        updatedAt: Math.floor(old8d / 1000),
        turns: [{ id: "t1", status: "completed", startedAt: Math.floor(old8d / 1000), items: [{ type: "userMessage", startedAtMs: old8d }] }],
      }],
    ]);

    recordAgentConversation(storePath, {
      provider: "codex", profile: "work", conversationId: "thr-clicked-only", cwd: repoDir, status: "completed", now: old3d,
    });
    recordAgentConversation(storePath, {
      provider: "codex", profile: "work", conversationId: "thr-user-replied", cwd: repoDir, status: "completed", now: old3d,
    });
    recordAgentConversation(storePath, {
      provider: "codex", profile: "work", conversationId: "thr-user-archived", cwd: repoDir, status: "completed", now: old3d,
    });
    recordAgentConversation(storePath, {
      provider: "codex", profile: "work", conversationId: "thr-active-writer", cwd: repoDir, status: "completed", now: old3d,
    });
    // Failed conversation only 3d old (<7d) -> not eligible yet.
    recordAgentConversation(storePath, {
      provider: "codex", profile: "work", conversationId: "thr-failed-3d", cwd: repoDir, status: "failed", now: old3d,
    });
    // Failed conversation 8d old (>=7d) missing from app-server -> already_missing.
    recordAgentConversation(storePath, {
      provider: "codex", profile: "work", conversationId: "thr-failed-8d", cwd: repoDir, status: "failed", now: old8d,
    });

    const profile = { provider: "codex" as const, id: "work", enabled: true, codexHome, isDefault: false, source: "configured" as const };
    const plan = planAgentCleanup({ conversationsPath: storePath, provider: "codex", profile, now: () => BASE_NOW });
    expect(plan.supported).toBe(true);
    expect(plan.candidates.map(c => c.conversationId)).toEqual([
      "thr-failed-8d",
      "thr-active-writer",
      "thr-clicked-only",
      "thr-user-archived",
      "thr-user-replied",
    ]);

    const archivedCalls: string[] = [];
    const deletedCalls: string[] = [];
    const stage1 = await runAgentCleanup({
      conversationsPath: storePath,
      provider: "codex",
      profile,
      now: () => BASE_NOW,
      runner: async () => { throw new Error("CLI runner must not be called for Codex cleanup"); },
      codexAppServer: createFakeCodexCleanupFactory({ threads, archivedCalls, deletedCalls }),
    });
    expect(stage1.results.map(r => [r.conversationId, r.status])).toEqual([
      ["thr-failed-8d", "already_missing"],
      ["thr-active-writer", "in_use"],
      ["thr-clicked-only", "archived"],
      ["thr-user-archived", "archived"],
      ["thr-user-replied", "user_continued"],
    ]);
    expect(archivedCalls).toEqual(["thr-clicked-only"]);
    expect(deletedCalls).toEqual([]);

    const afterStage1 = readAgentConversations(storePath);
    expect(afterStage1.find(r => r.conversationId === "thr-clicked-only")?.archivedAt).toBe(new Date(BASE_NOW).toISOString());
    expect(afterStage1.find(r => r.conversationId === "thr-clicked-only")?.deletedAt).toBeUndefined();
    expect(afterStage1.find(r => r.conversationId === "thr-active-writer")?.cleanup?.deferredUntil).toBeUndefined();
    expect(afterStage1.find(r => r.conversationId === "thr-active-writer")?.userContinuedAt).toBeUndefined();
    expect(afterStage1.find(r => r.conversationId === "thr-user-replied")?.userContinuedAt).toBeDefined();

    const retryOptions = {
      conversationsPath: storePath,
      now: () => BASE_NOW,
      runner: async () => { throw new Error("CLI runner must not be called for Codex cleanup"); },
      codexAppServer: createFakeCodexCleanupFactory({ threads }),
    };
    expect((await runAgentCleanup({ ...retryOptions, provider: "codex", profile })).results).toMatchObject([{ conversationId: "thr-active-writer", status: "in_use" }]);
    expect(planAgentCleanup({ ...retryOptions, provider: "codex", profile }).candidates.map(c => c.conversationId))
      .toEqual(["thr-active-writer"]);
    const configPath = join(root, "config.json");
    await runAgentCli(["profile", "set", "--provider", "codex", "--profile", "work", "--codex-home", codexHome],
      { configPath, writeStdout: () => {} });
    let manualOut = "";
    await runAgentCli(["cleanup", "--provider", "codex", "--profile", "work"],
      { ...retryOptions, configPath, writeStdout: text => { manualOut += text; } });
    expect(JSON.parse(manualOut).results).toMatchObject([{ conversationId: "thr-active-writer", status: "in_use" }]);
    expect(readAgentConversations(storePath).find(r => r.conversationId === "thr-active-writer")?.cleanup?.unprovenCount).toBe(0);

    // 3 days after archiving (< 7d): thr-clicked-only is NOT eligible for Stage 2 deletion yet.
    const planAtDay3 = planAgentCleanup({ conversationsPath: storePath, provider: "codex", profile, now: () => BASE_NOW + 3 * DAY_MS });
    expect(planAtDay3.candidates.map(c => c.conversationId)).not.toContain("thr-clicked-only");

    // Seed two more archived threads to test Stage 2 unarchive + active-writer deferral.
    threads.set("thr-unarchived", {
      id: "thr-unarchived",
      archived: false, // User unarchived it before Stage 2!
      turns: [{ id: "t1", status: "completed", startedAt: Math.floor(old3d / 1000), items: [{ type: "userMessage", startedAtMs: old3d }] }],
    });
    threads.set("thr-stage2-busy", {
      id: "thr-stage2-busy",
      archived: true,
      activeWriterOnDelete: true,
      turns: [{ id: "t1", status: "completed", startedAt: Math.floor(old3d / 1000), items: [{ type: "userMessage", startedAtMs: old3d }] }],
    });
    const seeded = readAgentConversations(storePath);
    writeAgentConversations(storePath, [
      ...seeded,
      {
        id: "codex:work:thr-unarchived",
        provider: "codex",
        profile: "work",
        conversationId: "thr-unarchived",
        cwd: repoDir,
        createdAt: new Date(old3d).toISOString(),
        lastActivityAt: new Date(old3d).toISOString(),
        status: "completed",
        archivedAt: new Date(BASE_NOW).toISOString(),
      },
      {
        id: "codex:work:thr-stage2-busy",
        provider: "codex",
        profile: "work",
        conversationId: "thr-stage2-busy",
        cwd: repoDir,
        createdAt: new Date(old3d).toISOString(),
        lastActivityAt: new Date(old3d).toISOString(),
        status: "completed",
        archivedAt: new Date(BASE_NOW).toISOString(),
      },
    ]);

    // 7 days after archiving: Stage 2 deletes thr-clicked-only, marks thr-unarchived as user_continued, defers thr-stage2-busy.
    const atDay7 = BASE_NOW + 7 * DAY_MS;
    const stage2 = await runAgentCleanup({
      conversationsPath: storePath,
      provider: "codex",
      profile,
      now: () => atDay7,
      runner: async () => { throw new Error("CLI runner must not be called"); },
      codexAppServer: createFakeCodexCleanupFactory({ threads, archivedCalls, deletedCalls }),
    });
    const stage2ById = Object.fromEntries(stage2.results.map(r => [r.conversationId, r.status]));
    expect(stage2ById["thr-clicked-only"]).toBe("deleted");
    expect(stage2ById["thr-unarchived"]).toBe("user_continued");
    expect(stage2ById["thr-stage2-busy"]).toBe("in_use");
    expect(deletedCalls).toEqual(["thr-clicked-only", "thr-user-archived"]);
    expect(threads.has("thr-clicked-only")).toBe(false);
    expect(threads.has("thr-untracked")).toBe(true);
    expect(readAgentConversations(storePath).find(r => r.conversationId === "thr-clicked-only")?.deletedAt).toBe(new Date(atDay7).toISOString());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude history yields only what the user typed after the last request, with the final answer", () => {
  const root = makeTempDir("tela-claude-user-turns-");
  try {
    const file = join(root, "projects", "p", "sess.jsonl");
    mkdirSync(join(file, ".."), { recursive: true });
    const line = (minutes: number, type: string, content: unknown, extra = {}) => JSON.stringify({ type, sessionId: "sess",
      timestamp: new Date(BASE_NOW + minutes * 60_000).toISOString(), message: { role: type, content }, ...extra });
    const text = (value: string) => [{ type: "text", text: value }];
    writeFileSync(file, [
      line(-1, "user", "delegated"), line(-1, "assistant", text("delegated answer")),
      line(1, "user", "<command-name>/model</command-name>"), line(1, "user", "reminder", { isMeta: true }),
      line(2, "user", text("mine")), line(3, "assistant", text("working")),
      line(3, "user", [{ type: "tool_result", content: "output" }]), line(3, "assistant", text("side"), { isSidechain: true }),
      line(4, "user", "<task-notification>done</task-notification>", { origin: { kind: "task-notification" } }), line(4, "assistant", text("final")),
      line(5, "user", "last"), "{broken",
    ].join("\n"));
    expect(claudeUserTurnsAfter("sess", BASE_NOW, root)).toEqual({ path: file, turns: [{ prompt: "mine", answer: "final" }, { prompt: "last" }] });
    expect(claudeUserTurnsAfter("absent", BASE_NOW, root)).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Claude cleanup trashes only the exact recorded session file, skips desktopOpened and user_continued, and never purges project folder", async () => {
  const root = makeTempDir("tela-claude-cleanup-");
  const claudeHome = join(root, "claude-home");
  const projectDir = join(claudeHome, "projects", "proj-a");
  const trashDir = join(root, "trash");
  const storePath = join(root, "conversations-v1.json");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(trashDir, { recursive: true });
  try {
    const old3d = BASE_NOW - 3 * DAY_MS;
    const recent1h = BASE_NOW - 60 * 60 * 1000;

    const eligibleFile = join(projectDir, "sess-eligible.jsonl");
    const desktopFile = join(projectDir, "sess-desktop.jsonl");
    const continuedFile = join(projectDir, "sess-continued.jsonl");
    const unrelatedFile = join(projectDir, "sess-user-own.jsonl");
    writeCodexJsonl(eligibleFile, { sessionId: "sess-eligible" }, old3d);
    writeCodexJsonl(desktopFile, { sessionId: "sess-desktop" }, old3d);
    writeFileSync(continuedFile, `${JSON.stringify({ type: "user", sessionId: "sess-continued", timestamp: new Date(recent1h).toISOString() })}\n`, "utf8");
    writeCodexJsonl(unrelatedFile, { sessionId: "sess-user-own" }, old3d);

    recordAgentConversation(storePath, {
      provider: "claude", profile: "default", conversationId: "sess-eligible", cwd: root, status: "completed", now: old3d,
    });
    recordAgentConversation(storePath, {
      provider: "claude", profile: "default", conversationId: "sess-desktop", cwd: root, status: "completed", desktopOpened: true, now: old3d,
    });
    recordAgentConversation(storePath, {
      provider: "claude", profile: "default", conversationId: "sess-continued", cwd: root, status: "completed", now: old3d,
    });

    const trashed: string[] = [];
    const profile = { provider: "claude" as const, id: "default", enabled: true, desktopOpen: false, isDefault: true, source: "configured" as const };
    const result = await runAgentCleanup({
      conversationsPath: storePath,
      provider: "claude",
      profile,
      claudeHome,
      now: () => BASE_NOW,
      runner: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      trashFile: filePath => {
        trashed.push(filePath);
        rmSync(filePath);
      },
    });
    expect(result.results.map(r => [r.conversationId, r.status])).toEqual([
      ["sess-continued", "user_continued"],
      ["sess-eligible", "deleted"],
    ]);
    expect(trashed).toEqual([eligibleFile]);
    expect(existsSync(eligibleFile)).toBe(false);
    expect(existsSync(desktopFile)).toBe(true);
    expect(existsSync(continuedFile)).toBe(true);
    expect(existsSync(unrelatedFile)).toBe(true);
    expect(existsSync(projectDir)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent ask runs post-ask auto cleanup without failing ask, respects manual mode, and marks antigravity unsupported", async () => {
  const root = makeTempDir("tela-agent-postask-");
  const configPath = join(root, "profiles-v1.json");
  const conversationsPath = join(root, "conversations-v1.json");
  const claudeHome = join(root, "claude-home");
  const projectDir = join(claudeHome, "projects", "proj-1");
  mkdirSync(projectDir, { recursive: true });
  try {
    const old3d = BASE_NOW - 3 * DAY_MS;
    const oldFile = join(projectDir, "sess-old.jsonl");
    writeCodexJsonl(oldFile, { sessionId: "sess-old" }, old3d);
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "sess-old", cwd: root, status: "completed", now: old3d,
    });

    let stdout = "";
    await runAgentCli(["profile", "set", "--provider", "claude", "--profile", "default", "--enabled", "true", "--desktop-open", "false"], {
      configPath, conversationsPath, writeStdout: () => {},
    });

    // Even if trashFile throws, ask succeeds (ok: true) and records the new conversation without prompt/answer bodies!
    await runAgentCli(["ask", "--provider", "claude", "--cwd", root], {
      configPath,
      conversationsPath,
      claudeHome,
      now: () => BASE_NOW,
      cleanupMode: "auto",
      readPrompt: async () => "Review the plan\nSECRET_PROMPT_TEXT",
      writeStdout: text => { stdout += text; },
      runner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "SECRET_ANSWER_TEXT", session_id: "sess-new" }),
        stderr: "",
        timedOut: false,
      }),
      interactiveRunner: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      trashFile: () => { throw new Error("trash failed"); },
    });
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, sessionId: "sess-new" });
    const rawStore = readFileSync(conversationsPath, "utf8");
    expect(rawStore).toContain("Review the plan");
    expect(rawStore).not.toContain("SECRET_PROMPT_TEXT");
    expect(rawStore).not.toContain("SECRET_ANSWER_TEXT");
    expect(readAgentConversations(conversationsPath).some(r => r.conversationId === "sess-new")).toBe(true);

    // Antigravity cleanup is explicitly unsupported.
    let agyOut = "";
    await runAgentCli(["cleanup", "--provider", "antigravity"], {
      configPath, conversationsPath, writeStdout: text => { agyOut += text; },
    });
    expect(JSON.parse(agyOut)).toMatchObject({ provider: "antigravity", supported: false, results: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isOfficialClaudeDesktopCaller accepts only official Claude Desktop GUI env and rejects CLI/SDK/delegated/unknown", () => {
  expect(isOfficialClaudeDesktopCaller({ CLAUDE_CODE_ENTRYPOINT: "claude-desktop" })).toBe(true);
  expect(isOfficialClaudeDesktopCaller({ CLAUDE_CODE_ENTRYPOINT: "CLAUDE-DESKTOP" })).toBe(true);
  expect(isOfficialClaudeDesktopCaller({ CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe(false);
  expect(isOfficialClaudeDesktopCaller({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli" })).toBe(false);
  expect(isOfficialClaudeDesktopCaller({ CLAUDE_CODE_ENTRYPOINT: "claude-vscode" })).toBe(false);
  expect(isOfficialClaudeDesktopCaller({})).toBe(false);
  expect(isOfficialClaudeDesktopCaller({ CLAUDE_CODE_ENTRYPOINT: "claude-desktop", TELA_DELEGATED_AGENT: "1" })).toBe(false);
});

test("Claude Desktop cleanup guidance enforces shared policy, worktree exclusion, already_missing reconciliation, 24h/7d cooldowns, and 25 cap", () => {
  const root = makeTempDir("tela-claude-desktop-guidance-");
  const conversationsPath = join(root, "conversations-v1.json");
  const claudeHome = join(root, "claude-home");
  const projectDir = join(claudeHome, "projects", "proj-1");
  const normalCwd = join(root, "repo-main");
  const worktreeCwd = join(root, "repo-wt");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(normalCwd, ".git"), { recursive: true });
  mkdirSync(worktreeCwd, { recursive: true });
  writeFileSync(join(worktreeCwd, ".git"), "gitdir: /tmp/main/.git/worktrees/feature-wt\n", "utf8");
  const desktopEnv = { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" };
  const writeClaudeSession = (id: string, mtimeMs: number, extra: Record<string, unknown> = {}) => {
    const filePath = join(projectDir, `${id}.jsonl`);
    writeFileSync(filePath, `${JSON.stringify({ type: "user", sessionId: id, timestamp: new Date(mtimeMs).toISOString(), ...extra })}\n`, "utf8");
    const date = new Date(mtimeMs);
    utimesSync(filePath, date, date);
  };
  try {
    const old3d = BASE_NOW - 3 * DAY_MS;
    const old8d = BASE_NOW - 8 * DAY_MS;
    const fresh1d = BASE_NOW - 1 * DAY_MS;

    // Eligible completed >48h
    writeClaudeSession("elig-completed", old3d, { customTitle: "[Tela Agent] Old Task" });
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "elig-completed", cwd: normalCwd, status: "completed", desktopOpened: true, now: old3d,
    });
    // Eligible failed >7d
    writeClaudeSession("elig-failed", old8d);
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "elig-failed", cwd: normalCwd, title: "[Tela Agent]", status: "failed", desktopOpened: true, now: old8d,
    });
    // Ineligible: failed only 3d (<7d)
    writeClaudeSession("inelig-failed-3d", old3d);
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "inelig-failed-3d", cwd: normalCwd, status: "failed", desktopOpened: true, now: old3d,
    });
    // Ineligible: fresh 1d
    writeClaudeSession("inelig-fresh", fresh1d);
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "inelig-fresh", cwd: normalCwd, status: "completed", desktopOpened: true, now: fresh1d,
    });
    // Ineligible: dedicated git worktree
    writeClaudeSession("inelig-worktree", old3d);
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "inelig-worktree", cwd: worktreeCwd, status: "completed", desktopOpened: true, now: old3d,
    });
    // Ineligible: user continued on disk after Tela recorded lastActivityAt
    writeClaudeSession("inelig-continued", BASE_NOW - 60_000);
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "inelig-continued", cwd: normalCwd, status: "completed", desktopOpened: true, now: old3d,
    });
    // Already deleted in Claude app (no file on disk) -> marked already_missing (deletedAt)
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "already-gone", cwd: normalCwd, status: "completed", desktopOpened: true, now: old3d,
    });
    // Ineligible: non-desktopOpened (handled by automatic local cleanup instead)
    writeClaudeSession("non-desktop", old3d);
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "non-desktop", cwd: normalCwd, status: "completed", desktopOpened: false, now: old3d,
    });

    // Non-desktop caller gets nothing and does not mutate cooldown.
    expect(collectClaudeDesktopCleanupGuidance({
      conversationsPath, claudeHome, env: { CLAUDE_CODE_ENTRYPOINT: "cli" }, now: () => BASE_NOW,
    })).toBeUndefined();

    // Official Claude Desktop caller gets the 2 eligible conversations, oldest first.
    const first = collectClaudeDesktopCleanupGuidance({
      conversationsPath, claudeHome, env: desktopEnv, now: () => BASE_NOW,
    });
    expect(first).toBeDefined();
    expect(first!.instruction).toBe(CLAUDE_DESKTOP_CLEANUP_INSTRUCTION);
    expect(first!.candidates.map(c => c.conversationId)).toEqual(["elig-failed", "elig-completed"]);
    expect(first!.candidates[1]?.title).toBe("[Tela Agent] Old Task");

    // Missing & user-continued records were reconciled in the same store.
    const afterFirst = readAgentConversations(conversationsPath);
    expect(afterFirst.find(r => r.conversationId === "already-gone")?.deletedAt).toBeDefined();
    expect(afterFirst.find(r => r.conversationId === "inelig-continued")?.userContinuedAt).toBeDefined();
    expect(afterFirst.find(r => r.conversationId === "elig-completed")?.lastGuidedAt).toBeDefined();

    // Within 24h global cooldown -> nothing returned.
    expect(collectClaudeDesktopCleanupGuidance({
      conversationsPath, claudeHome, env: desktopEnv, now: () => BASE_NOW + 12 * 60 * 60 * 1000,
    })).toBeUndefined();

    // After 24h (+2d), already-guided conversations stay suppressed for 7d while newly >48h conversation is surfaced.
    const after2d = collectClaudeDesktopCleanupGuidance({
      conversationsPath, claudeHome, env: desktopEnv, now: () => BASE_NOW + 2 * DAY_MS,
    });
    expect(after2d?.candidates.map(c => c.conversationId)).toEqual(["inelig-fresh"]);

    // After 7d (+8d), un-deleted conversations become eligible for guidance again.
    const after7d = collectClaudeDesktopCleanupGuidance({
      conversationsPath, claudeHome, env: desktopEnv, now: () => BASE_NOW + 8 * DAY_MS,
    });
    expect(after7d?.candidates.map(c => c.conversationId)).toContain("elig-completed");

    // Cap at 25 candidates per guidance payload.
    const capRoot = makeTempDir("tela-claude-desktop-cap-");
    const capStore = join(capRoot, "conversations-v1.json");
    const capClaude = join(capRoot, "claude-home");
    const capProj = join(capClaude, "projects", "p");
    mkdirSync(capProj, { recursive: true });
    try {
      for (let i = 0; i < 30; i++) {
        const id = `cap-${String(i).padStart(2, "0")}`;
        const ts = BASE_NOW - (40 - i) * DAY_MS;
        const fp = join(capProj, `${id}.jsonl`);
        writeFileSync(fp, `${JSON.stringify({ sessionId: id, timestamp: new Date(ts).toISOString() })}\n`, "utf8");
        utimesSync(fp, new Date(ts), new Date(ts));
        recordAgentConversation(capStore, {
          provider: "claude", profile: "default", conversationId: id, cwd: normalCwd, status: "completed", desktopOpened: true, now: ts,
        });
      }
      const capped = collectClaudeDesktopCleanupGuidance({
        conversationsPath: capStore, claudeHome: capClaude, env: desktopEnv, now: () => BASE_NOW,
      });
      expect(capped?.candidates).toHaveLength(MAX_DESKTOP_CLEANUP_GUIDANCE_CANDIDATES);
    } finally {
      rmSync(capRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shared attachment helper attaches guidance only to completed agent ask and web ask (initial and --session) payloads", async () => {
  const root = makeTempDir("tela-desktop-guidance-shared-");
  const configPath = join(root, "profiles-v1.json");
  const conversationsPath = join(root, "conversations-v1.json");
  const claudeHome = join(root, "claude-home");
  const projectDir = join(claudeHome, "projects", "proj-1");
  const normalCwd = join(root, "repo");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(normalCwd, ".git"), { recursive: true });
  const desktopEnv = { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" };
  const seedEligible = (id: string, offsetDays: number) => {
    const ts = BASE_NOW - offsetDays * DAY_MS;
    const fp = join(projectDir, `${id}.jsonl`);
    writeFileSync(fp, `${JSON.stringify({ sessionId: id, timestamp: new Date(ts).toISOString() })}\n`, "utf8");
    utimesSync(fp, new Date(ts), new Date(ts));
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: id, cwd: normalCwd, status: "completed", desktopOpened: true, now: ts,
    });
  };
  const priorExitCode = process.exitCode;
  try {
    seedEligible("desk-1", 3);

    // 1) Non-completed attachment must not attach or record timestamp.
    const notCompleted = attachClaudeDesktopCleanupGuidance({ ok: false }, {
      completed: false, conversationsPath, claudeHome, env: desktopEnv, now: () => BASE_NOW,
    });
    expect("claudeDesktopCleanup" in notCompleted).toBe(false);
    expect(readAgentConversations(conversationsPath).find(r => r.conversationId === "desk-1")?.lastGuidedAt).toBeUndefined();

    // 2) Failed agent ask does NOT attach guidance or burn cooldown.
    await runAgentCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], {
      configPath, conversationsPath, writeStdout: () => {},
    });
    let failedOut = "";
    await runAgentCli(["ask", "--provider", "codex", "--cwd", normalCwd], {
      configPath, conversationsPath, claudeHome, env: desktopEnv, now: () => BASE_NOW,
      readPrompt: async () => "hello",
      writeStdout: t => { failedOut += t; },
      codexAppServer: createFakeCodexCleanupFactory({ threads: new Map(), askFail: true }),
    });
    expect(JSON.parse(failedOut).claudeDesktopCleanup).toBeUndefined();
    expect(readAgentConversations(conversationsPath).find(r => r.conversationId === "desk-1")?.lastGuidedAt).toBeUndefined();

    // 3) Completed agent ask attaches guidance and records timestamp.
    let okOut = "";
    await runAgentCli(["ask", "--provider", "codex", "--cwd", normalCwd], {
      configPath, conversationsPath, claudeHome, env: desktopEnv, now: () => BASE_NOW,
      readPrompt: async () => "hello",
      writeStdout: t => { okOut += t; },
      codexAppServer: createFakeCodexCleanupFactory({ threads: new Map(), askThreadId: "t-1", askResponse: "done" }),
    });
    const parsedAgent = JSON.parse(okOut);
    expect(parsedAgent.claudeDesktopCleanup?.candidates).toHaveLength(1);
    expect(parsedAgent.claudeDesktopCleanup?.candidates[0]?.conversationId).toBe("desk-1");

    // 4) web ask (waiting_approval / running) does NOT attach guidance; completed --session retrieval DOES attach after 24h cooldown.
    seedEligible("desk-2", 4);
    const webConfig = {
      version: 1 as const,
      fallback: { mode: "ask-first" as const, providers: [] },
      approvalAutomation: "full_access" as const,
      conversationPolicy: { idleDays: 2, cleanup: "auto" as const },
      providers: {
        gemini: { enabled: true, mode: "task" as const, profiles: { 1: { enabled: true, concurrency: 2 } } },
        "ai-studio": { enabled: false, mode: "playground" as const, profiles: {} },
      },
    };
    const waitingRes = await runWebCommand(["ask", "--provider", "gemini", "--prompt", "hi"], {
      config: webConfig, conversationsPath, claudeHome, env: desktopEnv, now: () => BASE_NOW + 2 * DAY_MS,
      handlers: {
        ask: async () => ({
          session: { id: "s-1", providerId: "gemini", mode: "task", profileSlot: 1, status: "running", updatedAt: new Date(BASE_NOW).toISOString() },
          turn: { id: "turn-1", status: "waiting_approval", submissionState: "submitted" },
        }),
      },
    }) as Record<string, unknown>;
    expect(waitingRes.claudeDesktopCleanup).toBeUndefined();

    const resumedRes = await runWebCommand(["ask", "--provider", "gemini", "--mode", "task", "--session", "s-1"], {
      config: webConfig, conversationsPath, claudeHome, env: desktopEnv, now: () => BASE_NOW + 2 * DAY_MS,
      readPrompt: async () => "",
      handlers: {
        ask: async () => ({
          session: { id: "s-1", providerId: "gemini", mode: "task", profileSlot: 1, status: "completed", updatedAt: new Date(BASE_NOW).toISOString() },
          turn: { id: "turn-1", status: "completed", submissionState: "submitted", answer: "ready" },
        }),
      },
    }) as Record<string, unknown>;
    expect((resumedRes.claudeDesktopCleanup as { candidates?: Array<{ conversationId: string }> } | undefined)?.candidates?.map(c => c.conversationId)).toEqual(["desk-2"]);
  } finally {
    process.exitCode = priorExitCode ?? 0;
    rmSync(root, { recursive: true, force: true });
  }
});

test("web remote cleanup supports only gemini and shared title helper deduplicates prefixes, strips newlines, and truncates", () => {
  expect(isRemoteCleanupSupportedProvider("gemini")).toBe(true);
  expect(isRemoteCleanupSupportedProvider("claude")).toBe(false);
  expect(isRemoteCleanupSupportedProvider("ai-studio")).toBe(false);

  expect(formatDelegationConversationTitle("[Tela Agent] Already prefixed\nsecond line", { firstLineOnly: true }))
    .toBe("[Tela Agent] Already prefixed");
  expect(formatAgentConversationTitle("\n   First line   with   spaces\nSecond line")).toBe("[Tela Agent] First line with spaces");
  expect(formatAgentConversationTitle("   \n  ")).toBe("[Tela Agent]");
  const longTitle = formatAgentConversationTitle("a".repeat(80));
  expect(longTitle.startsWith("[Tela Agent] ")).toBe(true);
  expect(longTitle.endsWith("…")).toBe(true);
  expect(longTitle.length).toBeLessThanOrEqual("[Tela Agent] ".length + 40);
  expect(CLAUDE_DESKTOP_CLEANUP_INSTRUCTION).toContain("prefix");
});

test("runAgentCleanup updates per-item under file lock so concurrent recordAgentConversation writes are preserved", async () => {
  const root = makeTempDir("tela-agent-cleanup-concurrent-");
  const conversationsPath = join(root, "conversations-v1.json");
  const codexHome = join(root, "codex-home");
  mkdirSync(codexHome, { recursive: true });
  try {
    const oldTs = BASE_NOW - 3 * DAY_MS;
    const threads = new Map<string, FakeCodexCleanupThread>([
      ["thr-old", {
        id: "thr-old",
        turns: [{ id: "t1", status: "completed", startedAt: Math.floor(oldTs / 1000), items: [{ type: "userMessage", startedAtMs: oldTs }] }],
      }],
    ]);

    recordAgentConversation(conversationsPath, {
      provider: "codex", profile: "default", conversationId: "thr-old", cwd: root, status: "completed", now: oldTs,
    });

    const res = await runAgentCleanup({
      conversationsPath,
      provider: "codex",
      profile: { provider: "codex", id: "default", enabled: true, isDefault: true, source: "configured", codexHome },
      now: () => BASE_NOW,
      runner: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      codexAppServer: createFakeCodexCleanupFactory({
        threads,
        onArchive: () => {
          recordAgentConversation(conversationsPath, {
            provider: "codex", profile: "default", conversationId: "thr-concurrent", cwd: root, status: "completed", now: BASE_NOW,
          });
        },
      }),
    });
    expect(res.results.map(r => [r.conversationId, r.status])).toEqual([["thr-old", "archived"]]);
    const saved = readAgentConversations(conversationsPath);
    expect(saved.find(r => r.conversationId === "thr-old")?.archivedAt).toBeDefined();
    expect(saved.find(r => r.conversationId === "thr-concurrent")).toBeDefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude user_continued uses user message timestamps rather than file mtimeMs", async () => {
  const root = makeTempDir("tela-claude-mtime-");
  const conversationsPath = join(root, "conversations-v1.json");
  const claudeHome = join(root, "claude-home");
  const projectDir = join(claudeHome, "projects", "p1");
  mkdirSync(projectDir, { recursive: true });
  try {
    const oldTs = BASE_NOW - 3 * DAY_MS;
    const touchedOnly = join(projectDir, "c-touched.jsonl");
    writeFileSync(touchedOnly, [
      JSON.stringify({ type: "user", sessionId: "c-touched", timestamp: new Date(oldTs).toISOString() }),
      JSON.stringify({ type: "custom-title", customTitle: "[Tela Agent] Viewed", timestamp: new Date(BASE_NOW - 1000).toISOString() }),
    ].join("\n") + "\n", "utf8");
    // Touch mtime to "now" (e.g. opened in app) without adding a newer user message.
    utimesSync(touchedOnly, new Date(BASE_NOW), new Date(BASE_NOW));

    const userReplied = join(projectDir, "c-replied.jsonl");
    writeFileSync(userReplied, [
      JSON.stringify({ type: "user", sessionId: "c-replied", timestamp: new Date(oldTs).toISOString() }),
      JSON.stringify({ type: "user", sessionId: "c-replied", timestamp: new Date(BASE_NOW - 10_000).toISOString() }),
    ].join("\n") + "\n", "utf8");
    utimesSync(userReplied, new Date(oldTs), new Date(oldTs));

    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "c-touched", cwd: root, status: "completed", now: oldTs,
    });
    recordAgentConversation(conversationsPath, {
      provider: "claude", profile: "default", conversationId: "c-replied", cwd: root, status: "completed", now: oldTs,
    });

    const trashed: string[] = [];
    const res = await runAgentCleanup({
      conversationsPath,
      provider: "claude",
      profile: { provider: "claude", id: "default", enabled: true, isDefault: true, source: "configured" },
      claudeHome,
      now: () => BASE_NOW,
      runner: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      trashFile: fp => { trashed.push(fp); rmSync(fp, { force: true }); },
    });
    expect(res.results.map(r => [r.conversationId, r.status])).toEqual([
      ["c-replied", "user_continued"],
      ["c-touched", "deleted"],
    ]);
    expect(trashed).toEqual([touchedOnly]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent ask emits answer before post-ask cleanup and sets Codex/Claude titles for new conversations only", async () => {
  const root = makeTempDir("tela-agent-order-title-");
  const configPath = join(root, "profiles-v1.json");
  const conversationsPath = join(root, "conversations-v1.json");
  const priorExitCode = process.exitCode;
  try {
    await runAgentCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], { configPath, conversationsPath, writeStdout: () => {} });
    await runAgentCli(["profile", "set", "--provider", "claude", "--profile", "default", "--enabled", "true"], { configPath, conversationsPath, writeStdout: () => {} });

    const events: string[] = [];
    const threads = new Map<string, FakeCodexCleanupThread>();
    await runAgentCli(["ask", "--provider", "codex", "--cwd", root], {
      configPath, conversationsPath, now: () => BASE_NOW,
      readPrompt: async () => "Inspect build pipeline\nMore details",
      writeStdout: () => { events.push("emit"); },
      codexAppServer: createFakeCodexCleanupFactory({
        threads,
        askThreadId: "thr-new",
        askResponse: "ok",
        onAskStart: (method) => { events.push(`rpc:${method}`); },
      }),
    });
    expect(events).toEqual([
      "rpc:thread/start",
      "rpc:turn/start",
      "rpc:account/rateLimits/read",
      "emit",
      "rpc:thread/read",
      "rpc:thread/name/set",
    ]);
    expect(threads.get("thr-new")?.name).toBe("[Tela Agent] Inspect build pipeline");

    // Claude new ask passes formatted title via --name; --desktop --resume does not override --name.
    const claudeCalls: AgentCommandSpec[] = [];
    await runAgentCli(["ask", "--provider", "claude", "--cwd", root], {
      configPath, conversationsPath, now: () => BASE_NOW,
      readPrompt: async () => "Summarize release notes\nLine 2",
      writeStdout: () => {},
      runner: async spec => {
        claudeCalls.push(spec);
        return { exitCode: 0, stderr: "", timedOut: false, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "cl-1" }) };
      },
      interactiveRunner: async spec => {
        claudeCalls.push(spec);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    expect(claudeCalls[0]?.args).toContain("--name");
    expect(claudeCalls[0]?.args[claudeCalls[0]!.args.indexOf("--name") + 1]).toBe("[Tela Agent] Summarize release notes");
    expect(claudeCalls[1]?.args).toEqual(["--desktop", "--resume", "cl-1"]);
  } finally {
    process.exitCode = priorExitCode ?? 0;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a conversation deleted in the Claude app loses its leftover transcript and is not proposed again, unless it was used afterwards", async () => {
  const root = makeTempDir("tela-claude-app-deleted-");
  const claudeHome = join(root, "claude-home");
  const projectDir = join(claudeHome, "projects", "proj-a");
  const claudeAppSessions = join(root, "app-sessions");
  const markerDir = join(claudeAppSessions, "account", "organization");
  const storePath = join(root, "conversations-v1.json");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(markerDir, { recursive: true });
  try {
    const old3d = BASE_NOW - 3 * DAY_MS;
    for (const id of ["gone", "used-again", "kept"]) {
      writeCodexJsonl(join(projectDir, `${id}.jsonl`), { sessionId: id }, old3d);
      recordAgentConversation(storePath, { provider: "claude", profile: "default", conversationId: id, cwd: root, status: "completed", desktopOpened: true, now: old3d });
    }
    writeFileSync(join(markerDir, "deleted_gone"), "1");
    writeFileSync(join(markerDir, "deleted_used-again"), "1");
    writeFileSync(join(projectDir, "used-again.jsonl"), `${JSON.stringify({ type: "user", timestamp: new Date(Date.now() + DAY_MS).toISOString() })}\n`);

    const guidance = collectClaudeDesktopCleanupGuidance({ conversationsPath: storePath, claudeHome, claudeAppSessions,
      env: { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" }, now: () => BASE_NOW });
    expect(guidance?.candidates.map(c => c.conversationId)).toEqual(["kept"]);

    const trashed: string[] = [];
    const profile = { provider: "claude" as const, id: "default", enabled: true, isDefault: true, source: "configured" as const };
    const options = { conversationsPath: storePath, provider: "claude" as const, profile, claudeHome, claudeAppSessions, now: () => BASE_NOW,
      runner: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      trashFile: (file: string) => { trashed.push(file); rmSync(file); } };
    expect(planAgentCleanup(options).candidates).toMatchObject([{ conversationId: "gone", reason: "deleted_in_app" }]);
    // A transcript that could not be moved to the trash stays due.
    expect((await runAgentCleanup({ ...options, trashFile: () => {} })).results).toEqual([]);
    expect((await runAgentCleanup(options)).results).toMatchObject([{ conversationId: "gone", reason: "deleted_in_app", status: "deleted" }]);
    expect(trashed).toEqual([join(projectDir, "gone.jsonl")]);
    expect(existsSync(join(projectDir, "used-again.jsonl"))).toBe(true);
    expect((await runAgentCleanup(options)).results).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the packaged Windows Claude app's own data folder is searched for deletions", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-claude-roots-"));
  try {
    mkdirSync(join(root, "Local", "Claude-Data", "claude_package"), { recursive: true });
    const env = { APPDATA: join(root, "Roaming"), LOCALAPPDATA: join(root, "Local") };
    expect(claudeAppSessionRoots("win32", env)).toEqual([
      join(root, "Roaming", "Claude", "claude-code-sessions"),
      join(root, "Local", "Claude-Data", "claude_package", "claude-code-sessions"),
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("one use of Tela archives every due Codex chat, and the ChatGPT app's agent is given those the app holds open", async () => {
  const root = makeTempDir("tela-chatgpt-app-");
  const configPath = join(root, "profiles-v1.json");
  const conversationsPath = join(root, "conversations-v1.json");
  const priorExitCode = process.exitCode;
  try {
    await runAgentCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], { configPath, conversationsPath, writeStdout: () => {} });
    const threads = new Map<string, FakeCodexCleanupThread>();
    const seed = (id: string, held = false) => {
      const at = BASE_NOW - 3 * DAY_MS;
      threads.set(id, { id, ...(held ? { activeWriterOnArchive: true } : {}),
        turns: [{ id: "t", status: "completed", startedAt: Math.floor(at / 1000), items: [{ type: "userMessage", startedAtMs: at }] }] });
      recordAgentConversation(conversationsPath, { provider: "codex", profile: "default", conversationId: id, cwd: root, status: "completed", now: at });
    };
    for (let i = 0; i < 40; i++) seed(`free-${i}`);
    seed("held", true);
    const archivedCalls: string[] = [];
    const deps = { configPath, conversationsPath, claudeHome: join(root, "claude"), now: () => BASE_NOW, cleanupMode: "auto" as const,
      readPrompt: async () => "hello", codexAppServer: createFakeCodexCleanupFactory({ threads, archivedCalls, askThreadId: "new" }) };
    const ask = async (env: Record<string, string>) => {
      let out = "";
      await runAgentCli(["ask", "--provider", "codex", "--cwd", root, "--new", "check"], { ...deps, env, writeStdout: text => { out += text; } });
      return JSON.parse(out);
    };
    const app = { CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Codex Desktop" };
    const answered = await ask(app);
    expect(answered.chatGptAppCleanup.candidates.map((c: { conversationId: string }) => c.conversationId)).toEqual(["held"]);
    expect(archivedCalls).toHaveLength(40);
    // Only the app's own agent has the tool, so nobody else hears about it.
    expect((await ask({})).chatGptAppCleanup).toBeUndefined();
    expect((await ask({ ...app, TELA_DELEGATED_AGENT: "1" })).chatGptAppCleanup).toBeUndefined();
    // Once the app archived it, Tela records that and stops listing it.
    const held = threads.get("held")!;
    delete held.activeWriterOnArchive;
    held.archived = true;
    expect((await ask(app)).chatGptAppCleanup).toBeUndefined();
    expect(readAgentConversations(conversationsPath).find(r => r.conversationId === "held")?.archivedAt).toBeDefined();
    // A Gemini request does the same cleanup and gets the same list.
    seed("held-2", true);
    const printed: string[] = [];
    const log = console.log;
    console.log = (text: string) => { printed.push(text); };
    try {
      const at = new Date(BASE_NOW).toISOString();
      await runWebCli(["ask", "--provider", "gemini", "--new", "check", "--no-connector", "--prompt", "hi"], {
        config: parseWebDelegationConfig({ providers: { gemini: { enabled: true } } }), conversationsPath, claudeHome: deps.claudeHome, env: app, now: deps.now,
        cleanUpAgentConversations: () => cleanUpAgentConversations(deps),
        handlers: { ask: async () => ({ session: { id: "s", providerId: "gemini", mode: "task", profileSlot: 1, status: "ready", createdAt: at, updatedAt: at },
          turn: { id: "t", sessionId: "s", prompt: "hi", answer: "ok", status: "completed", submissionState: "submitted", createdAt: at, updatedAt: at } }) as never },
      });
    } finally { console.log = log; }
    expect(JSON.parse(printed.at(-1)!).chatGptAppCleanup.candidates).toMatchObject([{ conversationId: "held-2" }]);
  } finally {
    process.exitCode = priorExitCode ?? 0;
    rmSync(root, { recursive: true, force: true });
  }
});
