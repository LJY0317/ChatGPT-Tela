import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  buildAgyAskArgs,
  buildClaudeOpenArgs,
  buildCodexOpenUrl,
  normalizeAgyUsage,
  parseAgentConfig,
  parseAgyJson,
  parseAgyModelsTsv,
  resolveProviderId,
  runAgentCli,
  runSystemPtyAgentCommand,
  type AgentCommandResult,
  type AgentCommandSpec,
} from "./agent-command";
import { recordAgentConversation, readAgentConversations } from "./agent-cleanup";
import { CLI_VERSION_CHECK_INTERVAL_MS, needsNewerCli, newestCodexModel, type CliVersionReader } from "./agent-models";
import {
  openCodexAppServer,
  runCodexAppServerTurn,
  setCodexThreadTitleViaClient,
  type CodexAppServerClient,
  type CodexAppServerClientFactory,
  type CodexAppServerLaunchOptions,
  type CodexAppServerNotification,
  type CodexThread,
} from "./codex-app-server";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

interface FakeCodexRpcCall {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

function createFakeCodexFactory(options: {
  readonly threadId?: string;
  readonly response?: string;
  readonly existingName?: string | null;
  readonly preview?: string;
  readonly usage?: unknown;
  readonly hangTurn?: boolean;
  readonly titleError?: boolean;
  readonly archived?: boolean;
  readonly inUse?: boolean;
  readonly history?: Pick<CodexThread, "turns" | "path">;
  readonly models?: readonly { readonly model: string; readonly hidden?: boolean }[];
  readonly onLaunch?: (launch: CodexAppServerLaunchOptions) => void;
  readonly calls?: FakeCodexRpcCall[];
} = {}): CodexAppServerClientFactory {
  return async (launch) => {
    options.onLaunch?.(launch);
    const notifyListeners = new Set<(n: CodexAppServerNotification) => void>();
    const closeListeners = new Set<(info: { readonly exitCode: number | null; readonly stderr: string }) => void>();
    const threadId = options.threadId ?? "thr_fake_1";
    let archived = options.archived === true;
    const client: CodexAppServerClient = {
      async request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
        options.calls?.push({ method, ...(params ? { params } : {}) });
        if (method === "model/list") {
          // Two pages: the newest match may be on the second.
          const all = options.models ?? [];
          return (params?.cursor ? { data: all.slice(2), nextCursor: null } : { data: all.slice(0, 2), nextCursor: all.length > 2 ? "2" : null }) as T;
        }
        if (method === "account/rateLimits/read") {
          return { rateLimits: { limitId: "codex", primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1798200000 },
            secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: null }, rateLimitReachedType: "rate_limit_reached", planType: "pro" } } as T;
        }
        if (method === "thread/start") {
          return { thread: { id: threadId, name: options.existingName ?? null }, ...(params?.model ? { model: params.model } : {}) } as T;
        }
        if (method === "thread/unarchive") {
          if (!archived) throw new Error(`no archived rollout found for thread id ${threadId}`);
          archived = false;
          return {} as T;
        }
        if (method === "thread/resume") {
          if (options.inUse) throw new Error(`thread ${threadId} already has an active writer`);
          if (archived) throw new Error(`session ${threadId} is archived.`);
          return { thread: { id: String(params?.threadId ?? threadId), name: options.existingName ?? null, ...options.history } } as T;
        }
        if (method === "turn/start") {
          const tid = String(params?.threadId ?? threadId);
          const turnId = "turn_fake_1";
          if (!options.hangTurn) {
            queueMicrotask(() => {
              for (const fn of notifyListeners) fn({ method: "turn/started", params: { threadId: tid, turn: { id: turnId, status: "inProgress" } } });
              if (options.usage !== undefined) {
                for (const fn of notifyListeners) fn({ method: "thread/tokenUsage/updated", params: { threadId: tid, turnId, tokenUsage: options.usage } });
              }
              for (const fn of notifyListeners) fn({ method: "item/completed", params: { threadId: tid, turnId, item: { id: "item_1", type: "agentMessage", text: options.response ?? "ok" } } });
              for (const fn of notifyListeners) fn({ method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed", items: [] } } });
            });
          }
          return { turn: { id: turnId, status: "inProgress" } } as T;
        }
        if (method === "turn/interrupt") return {} as T;
        if (method === "thread/read") {
          if (options.titleError) throw new Error("read failed");
          return { thread: { id: String(params?.threadId ?? threadId), name: options.existingName ?? null, preview: options.preview ?? "" } } as T;
        }
        if (method === "thread/name/set") {
          if (options.titleError) throw new Error("name set failed");
          return {} as T;
        }
        throw new Error(`unexpected method: ${method}`);
      },
      notify() {},
      onNotification(listener) { notifyListeners.add(listener); return () => notifyListeners.delete(listener); },
      onClose(listener) { closeListeners.add(listener); return () => closeListeners.delete(listener); },
      async close() {},
    };
    return client;
  };
}

async function captureCli(
  args: readonly string[],
  options: {
    configPath: string;
    prompt?: string;
    platform?: NodeJS.Platform;
    isInteractive?: boolean;
    runner?: (spec: AgentCommandSpec) => Promise<AgentCommandResult>;
    interactiveRunner?: (spec: AgentCommandSpec) => Promise<AgentCommandResult>;
    codexAppServer?: CodexAppServerClientFactory;
    cliVersions?: CliVersionReader;
    now?: () => number;
    quietNoticeMs?: number;
    writeProgress?: (text: string) => void;
    claudeHome?: string;
    claudeAppSessions?: string;
  },
): Promise<{ stdout: string; exitCode: number | undefined; calls: AgentCommandSpec[]; interactiveCalls: AgentCommandSpec[] }> {
  const calls: AgentCommandSpec[] = [];
  const interactiveCalls: AgentCommandSpec[] = [];
  let stdout = "";
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await runAgentCli(args, {
      configPath: options.configPath,
      writeStdout: text => { stdout += text; },
      readPrompt: async () => options.prompt ?? "",
      cwdFallback: () => "/tmp",
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.isInteractive !== undefined ? { isInteractive: options.isInteractive } : {}),
      ...(options.codexAppServer ? { codexAppServer: options.codexAppServer } : {}),
      ...(options.cliVersions ? { cliVersions: options.cliVersions } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.quietNoticeMs ? { quietNoticeMs: options.quietNoticeMs } : {}),
      ...(options.writeProgress ? { writeProgress: options.writeProgress } : {}),
      ...(options.claudeHome ? { claudeHome: options.claudeHome } : {}),
      ...(options.claudeAppSessions ? { claudeAppSessions: options.claudeAppSessions } : {}),
      runner: async spec => {
        calls.push(spec);
        if (options.runner) return options.runner(spec);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
      interactiveRunner: async spec => {
        interactiveCalls.push(spec);
        if (options.interactiveRunner) return options.interactiveRunner(spec);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    const exitCode = typeof process.exitCode === "number" ? process.exitCode : undefined;
    return { stdout, exitCode, calls, interactiveCalls };
  } finally {
    process.exitCode = previousExitCode;
  }
}

test("provider validation allows the three built-in CLI adapters", () => {
  expect(resolveProviderId("codex")).toBe("codex");
  expect(resolveProviderId("Codex")).toBe("codex");
  expect(resolveProviderId("antigravity")).toBe("antigravity");
  expect(resolveProviderId("agy")).toBe("antigravity");
  expect(() => resolveProviderId("custom-bin")).toThrow(/unsupported agent provider/);
  expect(resolveProviderId("claude")).toBe("claude");
});

test("config parser rejects arbitrary executable fields and fake antigravity profiles", () => {
  expect(() => parseAgentConfig({ version: 1, executable: "/usr/bin/env" })).toThrow(/forbidden config field/);
  expect(() => parseAgentConfig({
    version: 1,
    profiles: { codex: { work: { command: "bash", codexHome: "/tmp/codex" } } },
  })).toThrow(/forbidden config field/);
  expect(() => parseAgentConfig({
    version: 1,
    profiles: { antigravity: { slot2: { alias: "second" } } },
  })).toThrow(/native keyring "default" profile/);
  expect(() => parseAgentConfig({
    version: 1,
    profiles: { antigravity: { default: { codexHome: "/tmp/nope" } } },
  })).toThrow(/codexHome is only supported for provider "codex"/);
  expect(() => parseAgentConfig({
    version: 1,
    defaults: { antigravity: "secondary" },
  })).toThrow(/native keyring "default" profile/);
  expect(() => parseAgentConfig({
    version: 1,
    profiles: { codex: { work: { codexHome: "relative/path" } } },
  })).toThrow(/must be an absolute path/);
});

test("Claude Code uses native auth and a plan-mode terminal result", async () => {
  const root = makeTempDir("tela-agent-claude-");
  const configPath = join(root, "profiles-v1.json");
  try {
    const auth = await captureCli(["auth", "--provider", "claude"], {
      configPath, runner: async () => ({ exitCode: 0, stdout: '{"loggedIn":true}', stderr: "", timedOut: false }),
    });
    expect(auth.calls[0]).toMatchObject({ executable: "claude", args: ["auth", "status"] });
    await captureCli(["profile", "set", "--provider", "claude", "--profile", "default", "--enabled", "true"], { configPath });
    const ask = await captureCli(["ask", "--provider", "claude", "--cwd", root], {
      configPath, prompt: "answer",
      runner: async () => ({ exitCode: 0, stdout: '{"type":"result","subtype":"success","is_error":false,"result":"answer","session_id":"session"}', stderr: "", timedOut: false }),
    });
    expect(ask.calls[0]).toMatchObject({
      executable: "claude", args: ["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--model", "opus", "--name", "[Tela Agent] answer", "--session-id", expect.stringMatching(/^[0-9a-f-]{36}$/)], stdin: "answer",
    });
    expect(JSON.parse(ask.stdout)).toMatchObject({ ok: true, sessionId: "session", response: "answer" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fixed argv builders run each CLI with full access and no approval prompts", () => {
  const agyAsk = buildAgyAskArgs({ prompt: "hello", model: "gemini-4-hydrogen-low", sessionId: "conv-9" });
  expect(agyAsk).toEqual([
    "--print",
    "hello",
    "--output-format",
    "json",
    "--dangerously-skip-permissions",
    "--disable-slash-commands",
    "--model",
    "gemini-4-hydrogen-low",
    "--conversation",
    "conv-9",
  ]);

});

test("parses agy TSV models output and ignores headers/blank lines", () => {
  const sample = [
    "ID\tName",
    "gemini-4-hydrogen-low\tGemini 4 Hydrogen Low",
    "",
    "claude-sonnet-5-5-low\tClaude Sonnet 5.5 Low",
  ].join("\n");
  expect(parseAgyModelsTsv(sample)).toEqual([
    { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen Low" },
    { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 Low" },
  ]);
});

test("normalizes agy usage --json preserving arbitrary group and bucket identity", () => {
  const sample = JSON.stringify({
    status: "SUCCESS",
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gem-5h",
                name: "5h Window",
                window: "5h",
                remaining_fraction: 0.75,
                reset_time: "2026-12-18T05:00:00Z",
              },
              {
                id: "gem-weekly",
                name: "Weekly",
                window: "weekly",
                remaining_fraction: 0.5,
                reset_time: "2026-12-24T00:00:00Z",
              },
            ],
          },
          {
            name: "Future Provider Group Alpha",
            buckets: [
              {
                id: "alpha-custom",
                name: "Custom Rolling",
                window: "12h",
                remainingFraction: 0.9,
                resetTime: "2026-12-18T12:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });
  expect(normalizeAgyUsage(sample)).toEqual({
    status: "SUCCESS",
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          {
            id: "gem-5h",
            name: "5h Window",
            window: "5h",
            remainingFraction: 0.75,
            resetTime: "2026-12-18T05:00:00Z",
          },
          {
            id: "gem-weekly",
            name: "Weekly",
            window: "weekly",
            remainingFraction: 0.5,
            resetTime: "2026-12-24T00:00:00Z",
          },
        ],
      },
      {
        name: "Future Provider Group Alpha",
        buckets: [
          {
            id: "alpha-custom",
            name: "Custom Rolling",
            window: "12h",
            remainingFraction: 0.9,
            resetTime: "2026-12-18T12:00:00Z",
          },
        ],
      },
    ],
  });

  expect(() => normalizeAgyUsage("plain text quota summary")).toThrow(/invalid JSON/);
  expect(() => normalizeAgyUsage(JSON.stringify({ status: "SUCCESS", command: {} }))).toThrow(/command\.data\.groups/);
});

test("parses agy headless JSON", () => {
  expect(parseAgyJson(JSON.stringify({
    status: "SUCCESS",
    response: "hello back",
    conversation_id: "conv_123",
  }))).toEqual({
    status: "SUCCESS",
    response: "hello back",
    conversationId: "conv_123",
  });
});

test("profile set/list/alias, isolated CODEX_HOME, and defaultModel work end-to-end with fake codex app-server", async () => {
  const root = makeTempDir("tela-agent-test-");
  const configPath = join(root, "agent", "profiles-v1.json");
  const codexHome = join(root, "codex-work");
  const repoDir = join(root, "repo");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(root, "not-a-dir"), "file");

  try {
    const setRes = await captureCli([
      "profile", "set",
      "--provider", "codex",
      "--profile", "work",
      "--enabled", "true",
      "--alias", "w",
      "--codex-home", codexHome,
      "--default-model", "gpt-5-codex",
      "--make-default",
    ], { configPath });
    expect(setRes.exitCode).toBe(0);
    const setJson = JSON.parse(setRes.stdout);
    expect(setJson.ok).toBe(true);
    expect(setJson.profile).toEqual({
      provider: "codex",
      id: "work",
      enabled: true,
      alias: "w",
      defaultModel: "gpt-5-codex",
      codexHome,
      isDefault: true,
      source: "configured",
    });

    const listRes = await captureCli(["profiles", "--provider", "codex"], { configPath });
    const listJson = JSON.parse(listRes.stdout);
    expect(listJson.profiles.map((p: { id: string }) => p.id)).toEqual(["default", "work"]);

    const rpcCalls: FakeCodexRpcCall[] = [];
    let launchedWith: CodexAppServerLaunchOptions | undefined;
    const askRes = await captureCli([
      "ask",
      "--provider", "codex",
      "--profile", "w",
      "--cwd", repoDir,
    ], {
      configPath,
      prompt: "reply ok",
      codexAppServer: createFakeCodexFactory({
        threadId: "thr_work_1",
        response: "ok",
        usage: { total: { totalTokens: 42 } },
        calls: rpcCalls,
        onLaunch: launch => { launchedWith = launch; },
      }),
    });
    expect(askRes.exitCode).toBe(0);
    expect(askRes.calls).toHaveLength(0);
    expect(launchedWith).toMatchObject({ cwd: repoDir, codexHome });
    expect(rpcCalls.map(c => c.method)).toEqual([
      "thread/start",
      "turn/start",
      "account/rateLimits/read",
      "thread/read",
      "thread/name/set",
    ]);
    expect(rpcCalls[0]?.params).toMatchObject({
      cwd: repoDir,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      model: "gpt-5-codex",
    });
    expect(rpcCalls[4]?.params).toEqual({ threadId: "thr_work_1", name: "[Tela Agent] reply ok" });
    const askJson = JSON.parse(askRes.stdout);
    expect(askJson).toMatchObject({
      ok: true,
      provider: "codex",
      profile: "work",
      sessionId: "thr_work_1",
      response: "ok",
      turnCompleted: true,
      usage: { total: { totalTokens: 42 } },
      exitCode: 0,
    });

    const rmRes = await captureCli(["profile", "remove", "--provider", "codex", "--profile", "work"], { configPath });
    expect(JSON.parse(rmRes.stdout)).toMatchObject({ ok: true, removed: true });

    const codexAppServer = createFakeCodexFactory({ models: [{ model: "gpt-6.2-sol" }, { model: "old", hidden: true }, { model: "gpt-6.1-terra" }] });
    const modelsCodex = await captureCli(["models", "--provider", "codex"], { configPath, codexAppServer });
    expect(JSON.parse(modelsCodex.stdout)).toMatchObject({ ok: true, supported: true, models: [{ id: "gpt-6.2-sol" }, { id: "gpt-6.1-terra" }] });
    const limits = [{ limit: "codex", reached: "rate_limit_reached", windows: [
      { hours: 5, usedPercent: 23, resetsAt: new Date(1798200000 * 1000).toISOString() }, { hours: 168, usedPercent: 100 }] }];
    const usageCodex = await captureCli(["usage", "--provider", "codex"], { configPath, codexAppServer });
    expect(JSON.parse(usageCodex.stdout)).toEqual({ ok: true, supported: true, provider: "codex", profile: "default", limits });
    expect(askJson.usageLimits).toEqual(limits);

    await expect(captureCli([
      "ask",
      "--provider", "codex",
      "--cwd", join(root, "not-a-dir"),
    ], { configPath, prompt: "hi" })).rejects.toThrow(/must be a directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agy auth, models, usage, and ask forward exact arguments and surface failures", async () => {
  const root = makeTempDir("tela-agent-agy-");
  const configPath = join(root, "agent", "profiles-v1.json");
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });

  try {
    const authRes = await captureCli(["auth", "--provider", "antigravity"], {
      configPath,
      runner: async () => ({ exitCode: 0, stdout: "logged in", stderr: "", timedOut: false }),
    });
    expect(authRes.calls[0]?.executable).toBe("agy");
    expect(authRes.calls[0]?.args).toEqual(["login", "--status"]);
    expect(JSON.parse(authRes.stdout)).toMatchObject({ ok: true, provider: "antigravity", authenticated: true });

    const modelsRes = await captureCli(["models", "--provider", "agy"], {
      configPath,
      runner: async () => ({
        exitCode: 0,
        stdout: "gemini-4-hydrogen-low\tGemini 4 Hydrogen Low\n",
        stderr: "",
        timedOut: false,
      }),
    });
    expect(modelsRes.calls[0]?.args).toEqual(["models"]);
    expect(JSON.parse(modelsRes.stdout)).toMatchObject({
      ok: true,
      supported: true,
      provider: "antigravity",
      models: [{ id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen Low" }],
    });

    const usageRes = await captureCli(["usage", "--provider", "antigravity"], {
      configPath,
      runner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            data: {
              groups: [{
                name: "Claude and GPT models",
                buckets: [{
                  id: "cg-5h",
                  name: "5h",
                  window: "5h",
                  remaining_fraction: 0.4,
                  reset_time: "2026-12-18T06:00:00Z",
                }],
              }],
            },
          },
        }),
        stderr: "",
        timedOut: false,
      }),
    });
    expect(usageRes.calls[0]?.args).toEqual(["usage", "--json"]);
    expect(JSON.parse(usageRes.stdout)).toMatchObject({
      ok: true,
      supported: true,
      status: "SUCCESS",
      groups: [{
        name: "Claude and GPT models",
        buckets: [{ id: "cg-5h", window: "5h", remainingFraction: 0.4 }],
      }],
    });

    const askArgs = ["ask", "--provider", "antigravity", "--cwd", repoDir];
    await expect(captureCli(askArgs, { configPath, prompt: "ping" })).rejects.toThrow(/Enable antigravity profile/);
    await captureCli(["profile", "set", "--provider", "antigravity", "--profile", "default", "--enabled", "true"], { configPath });
    const askFail = await captureCli([
      "ask",
      "--provider", "antigravity",
      "--cwd", repoDir,
      "--model", "gemini-4-hydrogen-low",
    ], {
      configPath,
      prompt: "ping",
      runner: async () => ({ exitCode: 2, stdout: "", stderr: "auth expired", timedOut: false }),
    });
    expect(askFail.exitCode).toBe(1);
    expect(askFail.calls[0]?.executable).toBe("agy");
    expect(askFail.calls[0]?.cwd).toBe(repoDir);
    expect(askFail.calls[0]?.args).toEqual([
      "--print",
      "ping",
      "--output-format",
      "json",
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      "--model",
      "gemini-4-hydrogen-low",
    ]);
    expect(JSON.parse(askFail.stdout)).toMatchObject({
      ok: false,
      provider: "antigravity",
      exitCode: 2,
      error: "auth expired",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ask --effort forwards verified flags for Codex and Claude (fresh/resume), preserves omission, and refuses agy", async () => {
  const root = makeTempDir("tela-agent-effort-");
  const configPath = join(root, "agent", "profiles-v1.json");
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });

  const claudeOk = () => ({
    exitCode: 0,
    timedOut: false,
    stderr: "",
    stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "sess_effort_1" }),
  });

  try {
    await captureCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], { configPath });
    await captureCli(["profile", "set", "--provider", "claude", "--profile", "default", "--enabled", "true"], { configPath });
    await captureCli(["profile", "set", "--provider", "antigravity", "--profile", "default", "--enabled", "true"], { configPath });

    const freshCalls: FakeCodexRpcCall[] = [];
    const codexFresh = await captureCli(
      ["ask", "--provider", "codex", "--cwd", repoDir, "--effort", "low"],
      { configPath, prompt: "hi", codexAppServer: createFakeCodexFactory({ threadId: "thr_effort_1", calls: freshCalls }) },
    );
    expect(freshCalls[0]?.method).toBe("thread/start");
    expect(freshCalls[1]).toMatchObject({ method: "turn/start", params: { effort: "low", approvalPolicy: "never" } });
    expect(JSON.parse(codexFresh.stdout)).toMatchObject({ ok: true, effort: "low", sessionId: "thr_effort_1" });

    // A continued conversation that already has its prefix is not renamed.
    const resumeCalls: FakeCodexRpcCall[] = [];
    const codexResume = await captureCli(
      ["ask", "--provider", "codex", "--cwd", repoDir, "--effort", "medium", "--session", "thr_effort_1"],
      { configPath, prompt: "next", codexAppServer: createFakeCodexFactory({ threadId: "thr_effort_1", existingName: "[Tela Agent] hi", calls: resumeCalls }) },
    );
    expect(resumeCalls.map(c => c.method)).toEqual(["thread/resume", "turn/start", "account/rateLimits/read", "thread/read"]);
    expect(resumeCalls[0]?.params).toMatchObject({
      threadId: "thr_effort_1",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
    expect(resumeCalls[1]).toMatchObject({ method: "turn/start", params: { threadId: "thr_effort_1", effort: "medium" } });
    expect(JSON.parse(codexResume.stdout)).toMatchObject({ ok: true, effort: "medium", sessionId: "thr_effort_1" });

    // A conversation that cleanup archived is restored before continuing, and submitted once.
    const archivedCalls: FakeCodexRpcCall[] = [];
    const codexArchived = await captureCli(
      ["ask", "--provider", "codex", "--cwd", repoDir, "--session", "thr_effort_1"],
      { configPath, prompt: "next", codexAppServer: createFakeCodexFactory({ threadId: "thr_effort_1", existingName: "[Tela Agent] hi", calls: archivedCalls, archived: true }) },
    );
    expect(archivedCalls.map(c => c.method)).toEqual(["thread/resume", "thread/unarchive", "thread/resume", "turn/start", "account/rateLimits/read", "thread/read"]);
    expect(JSON.parse(codexArchived.stdout)).toMatchObject({ ok: true, sessionId: "thr_effort_1" });

    const omittedCalls: FakeCodexRpcCall[] = [];
    const codexOmitted = await captureCli(
      ["ask", "--provider", "codex", "--cwd", repoDir, "--new", "defaults"],
      { configPath, prompt: "hi", codexAppServer: createFakeCodexFactory({ threadId: "thr_effort_1", calls: omittedCalls }) },
    );
    expect("effort" in (omittedCalls[1]?.params ?? {})).toBe(false);
    expect("effort" in JSON.parse(codexOmitted.stdout)).toBe(false);

    const claudeFresh = await captureCli(
      ["ask", "--provider", "claude", "--cwd", repoDir, "--effort", "low"],
      { configPath, prompt: "hi", runner: async () => claudeOk() },
    );
    expect(claudeFresh.calls[0]?.args).toEqual([
      "-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--model", "opus", "--name", "[Tela Agent] hi", "--effort", "low",
      "--session-id", expect.any(String),
    ]);
    expect(JSON.parse(claudeFresh.stdout)).toMatchObject({ ok: true, effort: "low", sessionId: "sess_effort_1" });

    const claudeResume = await captureCli(
      ["ask", "--provider", "claude", "--cwd", repoDir, "--effort", "low", "--session", "sess_effort_1"],
      { configPath, prompt: "next", runner: async () => claudeOk() },
    );
    expect(claudeResume.calls[0]?.args).toEqual([
      "-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--effort", "low", "--resume", "sess_effort_1",
    ]);
    expect(JSON.parse(claudeResume.stdout)).toMatchObject({ ok: true, effort: "low", sessionId: "sess_effort_1" });

    const claudeOmitted = await captureCli(
      ["ask", "--provider", "claude", "--cwd", repoDir, "--new", "defaults"],
      { configPath, prompt: "hi", runner: async () => claudeOk() },
    );
    expect(claudeOmitted.calls[0]?.args).not.toContain("--effort");
    expect("effort" in JSON.parse(claudeOmitted.stdout)).toBe(false);

    const agyCalls: AgentCommandSpec[] = [];
    await expect(captureCli(
      ["ask", "--provider", "antigravity", "--cwd", repoDir, "--effort", "low"],
      {
        configPath,
        prompt: "hi",
        runner: async spec => {
          agyCalls.push(spec);
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        },
      },
    )).rejects.toThrow(/tela agent models/);
    expect(agyCalls).toHaveLength(0);

    await expect(captureCli(
      ["ask", "--provider", "codex", "--cwd", repoDir, "--effort", "bad value"],
      { configPath, prompt: "hi" },
    )).rejects.toThrow(/invalid --effort value/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent open uses official Codex URL and Claude --desktop --resume handoffs with safe validation", async () => {
  const root = makeTempDir("tela-agent-open-");
  const configPath = join(root, "agent", "profiles-v1.json");
  const repoDir = join(root, "repo");
  const codexHome = join(root, "codex-work");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  try {
    expect(buildCodexOpenUrl("thr_abc-123")).toBe("codex://threads/thr_abc-123");
    expect(buildClaudeOpenArgs("sess_xyz_1")).toEqual(["--desktop", "--resume", "sess_xyz_1"]);
    expect(() => buildCodexOpenUrl("../evil?x=1")).toThrow(/invalid --session value/);
    expect(() => buildClaudeOpenArgs("bad session")).toThrow(/invalid --session value/);

    await captureCli([
      "profile", "set", "--provider", "codex", "--profile", "work", "--codex-home", codexHome,
    ], { configPath });

    const codexMac = await captureCli(
      ["open", "--provider", "codex", "--profile", "work", "--session", "thr_abc-123", "--cwd", repoDir],
      { configPath, platform: "darwin" },
    );
    expect(codexMac.exitCode).toBe(0);
    expect(codexMac.calls).toHaveLength(1);
    expect(codexMac.calls[0]).toMatchObject({
      provider: "codex",
      executable: "open",
      args: ["codex://threads/thr_abc-123"],
      cwd: repoDir,
    });
    expect(codexMac.calls[0]?.env).toBeUndefined();
    expect(JSON.parse(codexMac.stdout)).toMatchObject({
      ok: true,
      launched: true,
      provider: "codex",
      profile: "work",
      sessionId: "thr_abc-123",
      cwd: repoDir,
      handoff: { mode: "url", url: "codex://threads/thr_abc-123" },
      note: expect.stringContaining("CODEX_HOME"),
      exitCode: 0,
    });

    const codexLinux = await captureCli(
      ["open", "--provider", "codex", "--session", "thr_abc-123", "--cwd", repoDir],
      { configPath, platform: "linux" },
    );
    expect(codexLinux.calls[0]).toMatchObject({
      executable: "xdg-open",
      args: ["codex://threads/thr_abc-123"],
      cwd: repoDir,
    });

    const codexWin = await captureCli(
      ["open", "--provider", "codex", "--session", "thr_abc-123", "--cwd", repoDir],
      { configPath, platform: "win32" },
    );
    expect(codexWin.calls[0]).toMatchObject({
      executable: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", "codex://threads/thr_abc-123"],
      cwd: repoDir,
    });

    await expect(captureCli(
      ["open", "--provider", "codex", "--session", "thr_abc-123", "--cwd", repoDir],
      { configPath, platform: "freebsd" },
    )).rejects.toThrow(/codex:\/\/threads\/thr_abc-123/);

    // Non-interactive shell attaches a PTY automatically instead of refusing with tty_required.
    const claudeNonTty = await captureCli(
      ["open", "--provider", "claude", "--session", "sess_xyz_1", "--cwd", repoDir],
      { configPath, platform: "darwin", isInteractive: false },
    );
    expect(claudeNonTty.exitCode).toBe(0);
    expect(claudeNonTty.calls).toHaveLength(0);
    expect(claudeNonTty.interactiveCalls).toHaveLength(1);
    expect(claudeNonTty.interactiveCalls[0]).toMatchObject({
      provider: "claude",
      executable: "claude",
      args: ["--desktop", "--resume", "sess_xyz_1"],
      cwd: repoDir,
    });
    expect(JSON.parse(claudeNonTty.stdout)).toMatchObject({
      ok: true,
      launched: true,
      provider: "claude",
      sessionId: "sess_xyz_1",
      cwd: repoDir,
      handoff: {
        mode: "cli",
        executable: "claude",
        args: ["--desktop", "--resume", "sess_xyz_1"],
        manualCommand: "claude --desktop --resume sess_xyz_1",
      },
    });

    // Only when PTY is genuinely unavailable does open guide with the manual command.
    const claudeNoPty = await captureCli(
      ["open", "--provider", "claude", "--session", "sess_xyz_1", "--cwd", repoDir],
      {
        configPath,
        platform: "win32",
        isInteractive: false,
        interactiveRunner: async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: false, spawnError: "PTY unavailable", ptyUnavailable: true }),
      },
    );
    expect(claudeNoPty.exitCode).toBe(1);
    expect(JSON.parse(claudeNoPty.stdout)).toMatchObject({
      ok: false,
      launched: false,
      reason: "pty_unavailable",
      handoff: { manualCommand: "claude --desktop --resume sess_xyz_1" },
    });

    const claudeOpen = await captureCli(
      ["open", "--provider", "claude", "--session", "sess_xyz_1", "--cwd", repoDir],
      {
        configPath,
        platform: "darwin",
        isInteractive: true,
        interactiveRunner: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
      },
    );
    expect(claudeOpen.exitCode).toBe(0);
    expect(claudeOpen.calls).toHaveLength(0);
    expect(claudeOpen.interactiveCalls).toHaveLength(1);
    expect(claudeOpen.interactiveCalls[0]).toMatchObject({
      provider: "claude",
      executable: "claude",
      args: ["--desktop", "--resume", "sess_xyz_1"],
      cwd: repoDir,
    });
    expect(JSON.parse(claudeOpen.stdout)).toMatchObject({
      ok: true,
      launched: true,
      provider: "claude",
      profile: "default",
      sessionId: "sess_xyz_1",
      cwd: repoDir,
      handoff: {
        mode: "cli",
        executable: "claude",
        args: ["--desktop", "--resume", "sess_xyz_1"],
        manualCommand: "claude --desktop --resume sess_xyz_1",
      },
      exitCode: 0,
    });

    const agyCalls: AgentCommandSpec[] = [];
    await expect(captureCli(
      ["open", "--provider", "antigravity", "--session", "conv_1"],
      {
        configPath,
        platform: "darwin",
        runner: async spec => {
          agyCalls.push(spec);
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        },
      },
    )).rejects.toThrow(/codex, claude/);
    expect(agyCalls).toHaveLength(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runSystemPtyAgentCommand attaches a real PTY in non-interactive environments", async () => {
  if (process.platform === "win32") return;
  const result = await runSystemPtyAgentCommand({
    provider: "claude",
    executable: "/bin/sh" as AgentCommandSpec["executable"],
    args: ["-c", "test -t 0 && test -t 1 && echo PTY_OK"],
    cwd: tmpdir(),
    timeoutMs: 10_000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("PTY_OK");
});

test("Claude ask opens Claude Desktop by default, respects config/CLI toggles, and stays ok on open failure", async () => {
  const root = makeTempDir("tela-agent-claude-desktop-");
  const configPath = join(root, "profiles-v1.json");
  const claudeOk = () => ({
    exitCode: 0,
    stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "sess_desk_1" }),
    stderr: "",
    timedOut: false,
  });
  try {
    await captureCli(["profile", "set", "--provider", "claude", "--profile", "default", "--enabled", "true"], { configPath });

    // Default: auto-opens in Claude Desktop via PTY runner.
    const defaultAsk = await captureCli(["ask", "--provider", "claude", "--cwd", root, "--new", "desktop check"], {
      configPath, prompt: "hello", runner: async () => claudeOk(),
    });
    expect(defaultAsk.exitCode).toBe(0);
    expect(defaultAsk.interactiveCalls).toHaveLength(1);
    expect(defaultAsk.interactiveCalls[0]).toMatchObject({
      provider: "claude", executable: "claude", args: ["--desktop", "--resume", "sess_desk_1"], cwd: root,
    });
    expect(JSON.parse(defaultAsk.stdout)).toMatchObject({
      ok: true,
      sessionId: "sess_desk_1",
      desktopOpen: { attempted: true, opened: true, manualCommand: "claude --desktop --resume sess_desk_1" },
    });

    // Desktop open failure keeps ask ok=true and provides manual command guidance.
    const failedOpen = await captureCli(["ask", "--provider", "claude", "--cwd", root, "--new", "desktop check"], {
      configPath, prompt: "hello", runner: async () => claudeOk(),
      interactiveRunner: async () => ({ exitCode: 1, stdout: "", stderr: "app unavailable", timedOut: false }),
    });
    expect(failedOpen.exitCode).toBe(0);
    expect(JSON.parse(failedOpen.stdout)).toMatchObject({
      ok: true,
      sessionId: "sess_desk_1",
      desktopOpen: { attempted: true, opened: false, manualCommand: "claude --desktop --resume sess_desk_1", error: "app unavailable" },
    });

    // Already open in the app: a plain note instead of the raw terminal error.
    const alreadyOpen = await captureCli(["ask", "--provider", "claude", "--cwd", root, "--session", "sess_desk_1"], {
      configPath, prompt: "next", runner: async () => claudeOk(),
      interactiveRunner: async () => ({ exitCode: 1, stdout: "\u001b[31mSession sess_desk_1 is open in another terminal. Run /desktop there instead.\u001b[0m", stderr: "", timedOut: false }),
    });
    const alreadyOpenResult = JSON.parse(alreadyOpen.stdout);
    expect(alreadyOpenResult).toMatchObject({ ok: true, desktopOpen: { opened: false, reason: "already_open", note: expect.stringContaining("reload the app") } });
    expect("error" in alreadyOpenResult.desktopOpen).toBe(false);

    // --no-desktop-open disables per-call.
    const flagDisabled = await captureCli(["ask", "--provider", "claude", "--cwd", root, "--new", "desktop check", "--no-desktop-open"], {
      configPath, prompt: "hello", runner: async () => claudeOk(),
    });
    expect(flagDisabled.interactiveCalls).toHaveLength(0);
    expect(JSON.parse(flagDisabled.stdout)).toMatchObject({
      ok: true,
      desktopOpen: { attempted: false, opened: false, manualCommand: "claude --desktop --resume sess_desk_1" },
    });

    // Config toggle disables by default, and --desktop-open re-enables per-call.
    await captureCli(["profile", "set", "--provider", "claude", "--profile", "default", "--desktop-open", "false"], { configPath });
    const cfgDisabled = await captureCli(["ask", "--provider", "claude", "--cwd", root, "--new", "desktop check"], {
      configPath, prompt: "hello", runner: async () => claudeOk(),
    });
    expect(cfgDisabled.interactiveCalls).toHaveLength(0);
    const flagEnabled = await captureCli(["ask", "--provider", "claude", "--cwd", root, "--new", "desktop check", "--desktop-open"], {
      configPath, prompt: "hello", runner: async () => claudeOk(),
    });
    expect(flagEnabled.interactiveCalls).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("codex app-server stdio client handles server-initiated approval/input requests without hanging and prefixes existing titles", async () => {
  const root = makeTempDir("tela-codex-stdio-");
  const fakeServerScript = join(root, "fake-codex-app-server.ts");
  writeFileSync(fakeServerScript, `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n");
let pendingTurn: { threadId: string; turnId: string } | undefined;
let approvalReplied = false;
let inputReplied = false;
let currentName = "Auto generated title";

rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === 9001) { approvalReplied = msg.result?.decision === "accept"; checkFinish(); return; }
  if (msg.id === 9002) { inputReplied = Boolean(msg.error); checkFinish(); return; }
  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex" } }); return; }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start") { send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_stdio_1", name: null } } }); return; }
  if (msg.method === "turn/start") {
    pendingTurn = { threadId: msg.params.threadId, turnId: "turn_stdio_1" };
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_stdio_1", status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: pendingTurn.threadId, turn: { id: "turn_stdio_1", status: "inProgress" } } });
    send({ jsonrpc: "2.0", id: 9001, method: "item/commandExecution/requestApproval", params: { command: "ls" } });
    send({ jsonrpc: "2.0", id: 9002, method: "item/tool/requestUserInput", params: { prompt: "confirm?" } });
    return;
  }
  if (msg.method === "thread/read") { send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId, name: currentName } } }); return; }
  if (msg.method === "thread/name/set") { currentName = msg.params.name; send({ jsonrpc: "2.0", id: msg.id, result: {} }); return; }
});

function checkFinish() {
  if (!pendingTurn || !approvalReplied || !inputReplied) return;
  send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: pendingTurn.threadId, turnId: pendingTurn.turnId, item: { id: "m1", type: "agentMessage", text: "stdio ok" } } });
  send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: pendingTurn.threadId, turn: { id: pendingTurn.turnId, status: "completed", items: [] } } });
  pendingTurn = undefined;
}
`, "utf8");

  try {
    const client = await openCodexAppServer({
      cwd: root,
      command: [process.execPath, fakeServerScript],
      timeoutMs: 10_000,
    });
    try {
      const turn = await runCodexAppServerTurn(client, {
        prompt: "Test prompt",
        cwd: root,
        requestTimeoutMs: 10_000,
      });
      expect(turn).toMatchObject({
        ok: true,
        threadId: "thr_stdio_1",
        response: "stdio ok",
        turnCompleted: true,
        timedOut: false,
        submissionUncertain: false,
      });
      // Existing non-empty thread.name is prefixed idempotently instead of overwritten with prompt text.
      const firstTitle = await setCodexThreadTitleViaClient(client, "thr_stdio_1", "Test prompt");
      expect(firstTitle).toBe("set");
      const readAfter = await client.request<{ thread: { name: string } }>("thread/read", { threadId: "thr_stdio_1", includeTurns: false });
      expect(readAfter.thread.name).toBe("[Tela Agent] Auto generated title");
      const secondTitle = await setCodexThreadTitleViaClient(client, "thr_stdio_1", "Test prompt");
      expect(secondTitle).toBe("already_named");
    } finally {
      await client.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an ask has no time limit and says when the work has gone quiet", async () => {
  const root = makeTempDir("tela-agent-quiet-");
  const configPath = join(root, "profiles-v1.json");
  try {
    for (const provider of ["codex", "claude"]) {
      await captureCli(["profile", "set", "--provider", provider, "--profile", "default", "--enabled", "true"], { configPath });
      await expect(captureCli(["ask", "--provider", provider, "--cwd", root, "--timeout-ms", "1000"], { configPath, prompt: "hi" }))
        .rejects.toThrow("no time limit");
    }
    const progress: string[] = [];
    const quiet = Promise.withResolvers<void>();
    const event = JSON.stringify({ type: "assistant", session_id: "s", message: { content: [{ type: "tool_use" }] } });
    const ask = await captureCli(["ask", "--provider", "claude", "--cwd", root], { configPath, prompt: "long work", quietNoticeMs: 20,
      writeProgress: line => { progress.push(line); quiet.resolve(); },
      runner: async spec => {
        spec.onLine?.(event);
        await quiet.promise;
        return claudeDone("done", spec);
      } });
    expect(ask.calls[0]).not.toHaveProperty("timeoutMs");
    expect(progress[0]).toContain("last: a tool call");
    expect(progress[0]).toContain("has not stopped the work");
    expect(JSON.parse(ask.stdout)).toMatchObject({ ok: true, response: "done" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function claudeDone(result: string, spec: AgentCommandSpec): AgentCommandResult {
  const id = spec.args[spec.args.indexOf(spec.args.includes("--resume") ? "--resume" : "--session-id") + 1];
  return { exitCode: 0, stderr: "", timedOut: false, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result, session_id: id }) };
}

test("an interrupted Claude conversation stays known, is protected while it works, and can be continued", async () => {
  const root = makeTempDir("tela-agent-interrupted-");
  const configPath = join(root, "profiles-v1.json");
  const conversationsPath = join(root, "conversations-v1.json");
  try {
    await captureCli(["profile", "set", "--provider", "claude", "--profile", "default", "--enabled", "true"], { configPath });
    let during: ReturnType<typeof readAgentConversations> = [];
    let busy: Record<string, unknown> = {};
    const stopped = await captureCli(["ask", "--provider", "claude", "--cwd", root], { configPath, prompt: "Plan the change\nprivate body",
      runner: async spec => {
        const id = spec.args[spec.args.indexOf("--session-id") + 1]!;
        spec.onStart?.(process.pid);
        spec.onLine?.(JSON.stringify({ type: "system", session_id: id }));
        during = readAgentConversations(conversationsPath);
        busy = JSON.parse((await captureCli(["ask", "--provider", "claude", "--cwd", root, "--session", id], { configPath, prompt: "more" })).stdout);
        return { exitCode: 143, stdout: "", stderr: "stopped", timedOut: false };
      } });
    expect(during).toMatchObject([{ status: "running", subject: "Plan the change", turnCount: 1, ownerPid: process.pid }]);
    expect(busy).toMatchObject({ ok: false, error: "session_busy", submissionState: "not_submitted" });
    const id = during[0]!.conversationId;
    expect(JSON.parse(stopped.stdout)).toMatchObject({ ok: false, sessionId: id, nextAction: { command: expect.stringContaining(`--session '${id}'`) } });

    // Its Tela process may also vanish without recording the end.
    const store = JSON.parse(readFileSync(conversationsPath, "utf8"));
    Object.assign(store.conversations[0], { status: "running", ownerPid: 2 ** 30 });
    writeFileSync(conversationsPath, JSON.stringify(store));
    expect(readAgentConversations(conversationsPath)).toMatchObject([{ conversationId: id, status: "failed" }]);
    const continued = await captureCli(["ask", "--provider", "claude", "--cwd", root, "--session", id], { configPath, prompt: "go on",
      runner: async spec => { spec.onLine?.(JSON.stringify({ type: "system", session_id: id })); return claudeDone("ok", spec); } });
    expect(continued.calls[0]?.args).toContain("--resume");
    expect(readAgentConversations(conversationsPath)).toMatchObject([{ status: "completed", turnCount: 2, subject: "Plan the change" }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Codex gets a missing title prefix after a later turn, but a conversation the user made is neither renamed nor cleaned", async () => {
  const root = makeTempDir("tela-agent-title-");
  const configPath = join(root, "profiles-v1.json");
  const conversationsPath = join(root, "conversations-v1.json");
  try {
    await captureCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], { configPath });
    recordAgentConversation(conversationsPath, { provider: "codex", profile: "default", conversationId: "thr_cut", cwd: root,
      status: "running", ownerPid: 2 ** 30, request: { prompt: "First request" } });
    const later = Date.now() + 30 * 24 * 60 * 60_000;
    for (const [id, name] of [["thr_cut", "[Tela Agent] First request"], ["thr_user", undefined]] as const) {
      const calls: FakeCodexRpcCall[] = [];
      for (let turn = 0; turn < 2; turn++) {
        await captureCli(["ask", "--provider", "codex", "--cwd", root, "--session", id], { configPath, prompt: "go on",
          codexAppServer: createFakeCodexFactory({ threadId: id, preview: "First request", calls }) });
      }
      expect(calls.find(c => c.method === "thread/name/set")?.params?.name).toBe(name);
    }
    const plan = JSON.parse((await captureCli(["cleanup", "--provider", "codex", "--dry-run"], { configPath, now: () => later })).stdout);
    expect(plan.candidates.map((item: { conversationId: string }) => item.conversationId)).toEqual(["thr_cut"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("continuing after the user wrote in the conversation reports what was added and makes it due for cleanup again", async () => {
  const root = makeTempDir("tela-agent-user-turns-");
  const configPath = join(root, "profiles-v1.json");
  const conversationsPath = join(root, "conversations-v1.json");
  let at = Date.parse("2026-12-22T00:00:00.000Z");
  const day = 24 * 60 * 60_000;
  try {
    const user = (text: string) => ({ type: "userMessage", content: [{ type: "text", text }] });
    const history = { path: "/history/thr.jsonl", turns: [
      { id: "1", status: "completed", startedAt: at / 1000 - 60, items: [user("Build it"), { type: "agentMessage", text: "built" }] },
      { id: "2", status: "completed", startedAt: at / 1000 + 600, items: [user("my change"), { type: "agentMessage", text: "working" }, { type: "agentMessage", text: "changed" }] },
    ] };
    await captureCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], { configPath });
    recordAgentConversation(conversationsPath, { provider: "codex", profile: "default", conversationId: "thr", cwd: root, status: "completed", now: at });
    const store = JSON.parse(readFileSync(conversationsPath, "utf8"));
    store.conversations[0].userContinuedAt = new Date(at + 2 * day).toISOString();
    writeFileSync(conversationsPath, JSON.stringify(store));
    at += 3 * day;
    const ask = async (...extra: string[]) => JSON.parse((await captureCli(["ask", "--provider", "codex", "--cwd", root, ...extra],
      { configPath, prompt: "go on", now: () => at, codexAppServer: createFakeCodexFactory({ threadId: "thr", history }) })).stdout);
    expect(await ask()).toMatchObject({ error: "conversation_choice_required", conversations: [{ continueWith: "--session thr", userContinued: true }] });
    expect(await ask("--session", "thr")).toMatchObject({ ok: true, userTurns: { count: 1, turns: [{ prompt: "my change", answer: "changed" }] } });
    expect(await ask("--session", "thr")).not.toHaveProperty("userTurns");
    const plan = JSON.parse((await captureCli(["cleanup", "--provider", "codex", "--dry-run"], { configPath, now: () => at + 3 * day })).stdout);
    expect(plan.candidates).toMatchObject([{ conversationId: "thr" }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("continuing a conversation the user deleted says to start a new one and stops offering it", async () => {
  const root = makeTempDir("tela-agent-gone-");
  const configPath = join(root, "profiles-v1.json");
  const conversationsPath = join(root, "conversations-v1.json");
  const claudeHome = join(root, "claude"), claudeAppSessions = join(root, "app"), markers = join(claudeAppSessions, "account", "organization");
  const gone = { ok: false, submissionState: "not_submitted", error: "conversation_unavailable", message: expect.stringContaining("--new") };
  const seed = (provider: "codex" | "claude", conversationId: string) =>
    recordAgentConversation(conversationsPath, { provider, profile: "default", conversationId, cwd: root, status: "completed" });
  const state = (id: string) => readAgentConversations(conversationsPath).find(record => record.conversationId === id);
  try {
    for (const provider of ["codex", "claude"]) {
      await captureCli(["profile", "set", "--provider", provider, "--profile", "default", "--enabled", "true"], { configPath });
    }
    // Codex: the thread list decides, not the wording of the resume failure.
    for (const listed of [false, true]) {
      const id = listed ? "thr_kept" : "thr_gone";
      seed("codex", id);
      const base = createFakeCodexFactory({ threadId: id });
      const result = JSON.parse((await captureCli(["ask", "--provider", "codex", "--cwd", root, "--session", id], { configPath, prompt: "go on",
        codexAppServer: async options => {
          const client = await base(options);
          return Object.assign(Object.create(client), { request: async (method: string, params: unknown, timeoutMs?: number) => {
            if (method === "thread/resume" || method === "thread/unarchive") throw new Error("resume failed");
            if (method === "thread/list") return { data: listed ? [{ id }] : [] };
            return client.request(method, params as never, timeoutMs);
          } });
        } })).stdout);
      if (listed) expect(result).toMatchObject({ ok: false, error: "resume failed" });
      else expect(result).toMatchObject(gone);
      expect(state(id)?.deletedAt).toEqual(listed ? undefined : expect.any(String));
    }

    // Claude: the CLI reports a missing conversation in its only event.
    seed("claude", "sess_gone");
    const missing = JSON.parse((await captureCli(["ask", "--provider", "claude", "--cwd", root, "--session", "sess_gone"], { configPath, prompt: "go on",
      claudeHome, claudeAppSessions, runner: async spec => {
        const line = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "sess_gone",
          errors: ["No conversation found"], startup_failure_reason: "resume_target_not_found" });
        spec.onLine?.(line);
        return { exitCode: 1, stdout: line, stderr: "", timedOut: false };
      } })).stdout);
    expect(missing).toMatchObject(gone);
    expect(missing).not.toHaveProperty("nextAction");
    expect(state("sess_gone")?.deletedAt).toEqual(expect.any(String));

    // Deleted in the app: the transcript is still there, but nothing is sent or offered.
    seed("claude", "sess_app");
    mkdirSync(markers, { recursive: true });
    writeFileSync(join(markers, "deleted_sess_app"), "1");
    const options = { configPath, prompt: "go on", claudeHome, claudeAppSessions };
    const refused = await captureCli(["ask", "--provider", "claude", "--cwd", root, "--session", "sess_app"], options);
    expect(JSON.parse(refused.stdout)).toMatchObject(gone);
    expect(refused.calls).toEqual([]);
    const fresh = await captureCli(["ask", "--provider", "claude", "--cwd", root, "--no-desktop-open"], { ...options, runner: async spec => claudeDone("ok", spec) });
    expect(JSON.parse(fresh.stdout)).toMatchObject({ ok: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an ask without a choice lists this project's recent conversations and sends nothing", async () => {
  const root = makeTempDir("tela-agent-choice-");
  const configPath = join(root, "profiles-v1.json");
  const [repo, other, worktree] = ["repo", "other", "worktree"].map(name => join(root, name)) as [string, string, string];
  mkdirSync(join(repo, ".git", "worktrees", "w"), { recursive: true });
  mkdirSync(join(repo, "src"));
  mkdirSync(other);
  mkdirSync(worktree);
  writeFileSync(join(repo, ".git", "worktrees", "w", "commondir"), "../..\n");
  writeFileSync(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "w")}\n`);
  let at = Date.parse("2026-12-22T00:00:00.000Z");
  let started = 0;
  const ask = async (cwd: string, ...extra: string[]) => JSON.parse((await captureCli(["ask", "--provider", "codex", "--cwd", cwd, ...extra],
    { configPath, prompt: "Build it", now: () => at, codexAppServer: createFakeCodexFactory({ threadId: `thr_${++started}` }) })).stdout);
  try {
    await captureCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], { configPath });
    expect(await ask(repo)).toMatchObject({ ok: true, sessionId: "thr_1" });
    at += 60 * 60_000;
    for (const cwd of [join(repo, "src"), worktree]) {
      expect(await ask(cwd)).toMatchObject({ ok: false, error: "conversation_choice_required", submissionState: "not_submitted",
        message: expect.stringContaining('"Build it": --session thr_1'),
        conversations: [{ continueWith: "--session thr_1", subject: "Build it", turnCount: 1, minutesSinceLastActivity: 60 }] });
    }
    expect(await ask(other)).toMatchObject({ ok: true });
    expect(await ask(repo, "--new", "Independent review")).toMatchObject({ ok: true, sessionId: "thr_5" });
    const sessions = JSON.parse((await captureCli(["sessions", "--cwd", repo], { configPath, now: () => at })).stdout).sessions;
    expect(sessions.map((item: { sessionId: string }) => item.sessionId)).toEqual(["thr_5", "thr_1"]);
    expect(sessions[0]).toMatchObject({ newReason: "Independent review", state: "completed" });
    await expect(ask(repo, "--new", "x", "--session", "thr_1")).rejects.toThrow("mutually exclusive");
    await expect(ask(repo, "--new", "two\nlines")).rejects.toThrow("--new requires");
    at += 3 * 24 * 60 * 60_000;
    expect(await ask(repo)).toMatchObject({ ok: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a model family resolves to its newest listed version", () => {
  const ids = ["gpt-6.9-astra", "gpt-6.2-sol", "gpt-6.10-sol", "gpt-6-sol", "gpt-solar"];
  expect(newestCodexModel(ids, "sol")).toBe("gpt-6.10-sol");
  expect(newestCodexModel(ids, "Astra")).toBe("gpt-6.9-astra");
  expect(newestCodexModel(ids, "luna")).toBeUndefined();
});

test("profile family and effort defaults apply to new conversations only and the used model is reported", async () => {
  const root = makeTempDir("tela-agent-family-");
  const configPath = join(root, "profiles-v1.json");
  const promptFile = join(root, "prompt.md");
  writeFileSync(promptFile, "from file");
  const models = [{ model: "gpt-6.3-astra" }, { model: "gpt-6.2-sol" }, { model: "gpt-6.4-sol", hidden: true }, { model: "gpt-6.3-sol" }];
  try {
    await captureCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true",
      "--default-model", "sol", "--default-effort", "medium"], { configPath });
    await captureCli(["profile", "set", "--provider", "claude", "--profile", "default", "--enabled", "true"], { configPath });

    const fresh: FakeCodexRpcCall[] = [];
    const first = await captureCli(["ask", "--provider", "codex", "--cwd", root, "--prompt-file", promptFile],
      { configPath, codexAppServer: createFakeCodexFactory({ calls: fresh, models }) });
    expect(fresh.find(c => c.method === "thread/start")?.params).toMatchObject({ model: "gpt-6.3-sol" });
    expect(fresh.find(c => c.method === "turn/start")?.params).toMatchObject({ model: "gpt-6.3-sol", effort: "medium", input: [{ text: "from file" }] });
    expect(JSON.parse(first.stdout)).toMatchObject({ ok: true, model: "gpt-6.3-sol", requestedModel: "sol", effort: "medium" });

    const resumed: FakeCodexRpcCall[] = [];
    await captureCli(["ask", "--provider", "codex", "--cwd", root, "--session", "thr_fake_1"],
      { configPath, prompt: "next", codexAppServer: createFakeCodexFactory({ existingName: "[Tela Agent] from file", calls: resumed, models }) });
    expect(resumed.map(c => c.method)).toEqual(["thread/resume", "turn/start", "account/rateLimits/read", "thread/read"]);
    expect(resumed.some(c => c.params && ("model" in c.params || "effort" in c.params))).toBe(false);

    const missing: FakeCodexRpcCall[] = [];
    const refused = await captureCli(["ask", "--provider", "codex", "--cwd", root, "--model", "luna", "--new", "other model"],
      { configPath, prompt: "hi", codexAppServer: createFakeCodexFactory({ calls: missing, models }) });
    expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("Nothing was sent") });
    expect(missing.some(c => c.method === "thread/start")).toBe(false);

    const claude = await captureCli(["ask", "--provider", "claude", "--cwd", root], { configPath, prompt: "hi",
      runner: async () => ({ exitCode: 0, stderr: "", timedOut: false, stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false,
        result: "ok", session_id: "s", modelUsage: { "claude-haiku-5-5": { outputTokens: 90 }, "claude-opus-5-6": { outputTokens: 4 } } }) }) });
    expect(JSON.parse(claude.stdout)).toMatchObject({ model: "claude-opus-5-6", requestedModel: "opus", usedModels: ["claude-haiku-5-5", "claude-opus-5-6"] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an outdated CLI is mentioned at most once a week, immediately when it blocks the model, and never fails the ask", async () => {
  const root = makeTempDir("tela-agent-version-");
  const configPath = join(root, "profiles-v1.json");
  let now = Date.parse("2026-12-22T00:00:00.000Z"), reads = 0;
  const versions: CliVersionReader = async () => { reads += 1; return { installed: "0.172.0", latest: "0.179.0" }; };
  const ask = async (cliVersions: CliVersionReader, factory = createFakeCodexFactory()) => JSON.parse((await captureCli(
    ["ask", "--provider", "codex", "--cwd", root, "--new", "version check"], { configPath, prompt: "hi", now: () => now, cliVersions, codexAppServer: factory })).stdout);
  try {
    await captureCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], { configPath });
    const offline = await ask(async () => { throw new Error("offline"); });
    expect(offline.ok).toBe(true);
    expect("cliUpdate" in offline).toBe(false);
    expect(await ask(versions)).toMatchObject({ ok: true, cliUpdate: { installed: "0.172.0", latest: "0.179.0", command: "codex update" } });
    now += CLI_VERSION_CHECK_INTERVAL_MS - 1;
    expect("cliUpdate" in await ask(versions)).toBe(false);
    expect(reads).toBe(1);
    expect(await ask(versions, async () => { throw new Error("The 'gpt-7-sol' model requires a newer version of Codex. Please upgrade."); }))
      .toMatchObject({ ok: false, cliUpdate: { latest: "0.179.0" } });
    now += CLI_VERSION_CHECK_INTERVAL_MS;
    expect("cliUpdate" in await ask(async () => ({ installed: "0.180.0", latest: "0.179.0" }))).toBe(false);
    expect(needsNewerCli("model is not supported when using Codex with a ChatGPT account")).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a Codex conversation held by the app reports that nothing was sent and keeps its record", async () => {
  const root = makeTempDir("tela-codex-in-use-");
  const configPath = join(root, "profiles-v1.json");
  try {
    await captureCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], { configPath });
    await captureCli(["ask", "--provider", "codex", "--cwd", root], { configPath, prompt: "hi", now: () => 1_000_000, codexAppServer: createFakeCodexFactory() });
    const before = readAgentConversations(join(root, "conversations-v1.json"));
    const calls: FakeCodexRpcCall[] = [];
    const refused = await captureCli(["ask", "--provider", "codex", "--cwd", root, "--session", "thr_fake_1"],
      { configPath, prompt: "next", now: () => 2_000_000, codexAppServer: createFakeCodexFactory({ inUse: true, calls }) });
    expect(refused.exitCode).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, sessionId: "thr_fake_1",
      nextAction: { command: expect.stringContaining("--session"), note: expect.stringContaining("Nothing was sent") } });
    expect(calls.some(call => call.method === "turn/start")).toBe(false);
    expect(before).toMatchObject([{ status: "completed" }]);
    expect(readAgentConversations(join(root, "conversations-v1.json"))).toEqual(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
