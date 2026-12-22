import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  buildAgyAskArgs,
  buildClaudeOpenArgs,
  buildCodexAskArgs,
  buildCodexOpenUrl,
  normalizeAgyUsage,
  parseAgentConfig,
  parseAgyJson,
  parseAgyModelsTsv,
  parseCodexJsonl,
  resolveProviderId,
  runAgentCli,
  type AgentCommandResult,
  type AgentCommandSpec,
} from "./agent-command";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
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
      runner: async spec => {
        calls.push(spec);
        if (options.runner) return options.runner(spec);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
      ...(options.interactiveRunner ? {
        interactiveRunner: async spec => {
          interactiveCalls.push(spec);
          return options.interactiveRunner!(spec);
        },
      } : {}),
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
      executable: "claude", args: ["-p", "--output-format", "json", "--dangerously-skip-permissions"], stdin: "answer",
    });
    expect(JSON.parse(ask.stdout)).toMatchObject({ ok: true, sessionId: "session", response: "answer" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fixed argv builders run each CLI with full access and no approval prompts", () => {
  const codexFresh = buildCodexAskArgs({ cwd: "/repo", model: "gpt-5" });
  expect(codexFresh).toEqual([
    "exec",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "--dangerously-bypass-approvals-and-sandbox",
    "--json",
    "--cd",
    "/repo",
    "--model",
    "gpt-5",
    "-",
  ]);

  const codexResume = buildCodexAskArgs({ cwd: "/repo", model: "gpt-5", sessionId: "thread-123" });
  expect(codexResume).toEqual([
    "exec",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "--dangerously-bypass-approvals-and-sandbox",
    "--json",
    "--cd",
    "/repo",
    "--model",
    "gpt-5",
    "resume",
    "thread-123",
    "-",
  ]);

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

test("parses codex JSONL events and agy headless JSON", () => {
  const jsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_abc" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "pong" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } }),
  ].join("\n");
  expect(parseCodexJsonl(jsonl)).toEqual({
    threadId: "thr_abc",
    response: "pong",
    turnCompleted: true,
    usage: { input_tokens: 10, output_tokens: 2 },
    eventCount: 4,
  });

  expect(() => parseCodexJsonl("not-json")).toThrow(/non-JSONL line/);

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

test("profile set/list/alias, isolated CODEX_HOME, and defaultModel work end-to-end with fake runner", async () => {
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

    const askRes = await captureCli([
      "ask",
      "--provider", "codex",
      "--profile", "w",
      "--cwd", repoDir,
    ], {
      configPath,
      prompt: "reply ok",
      runner: async () => ({
        exitCode: 0,
        timedOut: false,
        stderr: "",
        stdout: [
          JSON.stringify({ type: "thread.started", thread_id: "thr_work_1" }),
          JSON.stringify({ type: "turn.started" }),
          JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n"),
      }),
    });
    expect(askRes.exitCode).toBe(0);
    expect(askRes.calls).toHaveLength(1);
    expect(askRes.calls[0]?.executable).toBe("codex");
    expect(askRes.calls[0]?.cwd).toBe(repoDir);
    expect(askRes.calls[0]?.env).toEqual({ CODEX_HOME: codexHome });
    expect(askRes.calls[0]?.stdin).toBe("reply ok");
    expect(askRes.calls[0]?.args).toEqual([
      "exec",
      "--ignore-user-config",
        "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "--json",
      "--cd",
      repoDir,
      "--model",
      "gpt-5-codex",
      "-",
    ]);
    const askJson = JSON.parse(askRes.stdout);
    expect(askJson).toMatchObject({
      ok: true,
      provider: "codex",
      profile: "work",
      sessionId: "thr_work_1",
      response: "ok",
      turnCompleted: true,
      exitCode: 0,
    });

    const rmRes = await captureCli(["profile", "remove", "--provider", "codex", "--profile", "work"], { configPath });
    expect(JSON.parse(rmRes.stdout)).toMatchObject({ ok: true, removed: true });

    const modelsCodex = await captureCli(["models", "--provider", "codex"], { configPath });
    expect(JSON.parse(modelsCodex.stdout)).toMatchObject({ ok: true, supported: false, provider: "codex", models: [] });
    const usageCodex = await captureCli(["usage", "--provider", "codex"], { configPath });
    expect(JSON.parse(usageCodex.stdout)).toMatchObject({ ok: true, supported: false, provider: "codex" });
    expect(modelsCodex.calls).toHaveLength(0);
    expect(usageCodex.calls).toHaveLength(0);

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

  const codexOk = () => ({
    exitCode: 0,
    timedOut: false,
    stderr: "",
    stdout: [
      JSON.stringify({ type: "thread.started", thread_id: "thr_effort_1" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n"),
  });
  const claudeOk = () => ({
    exitCode: 0,
    timedOut: false,
    stderr: "",
    stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "sess_effort_1" }),
  });

  try {
    expect(buildCodexAskArgs({ cwd: "/repo", effort: "low" })).toEqual([
      "exec",
      "--ignore-user-config",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "--json",
      "--cd",
      "/repo",
      "-c",
      'model_reasoning_effort="low"',
      "-",
    ]);
    expect(buildCodexAskArgs({ cwd: "/repo", effort: "low", sessionId: "thr_1" })).toEqual([
      "exec",
      "--ignore-user-config",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "--json",
      "--cd",
      "/repo",
      "-c",
      'model_reasoning_effort="low"',
      "resume",
      "thr_1",
      "-",
    ]);

    await captureCli(["profile", "set", "--provider", "codex", "--profile", "default", "--enabled", "true"], { configPath });
    await captureCli(["profile", "set", "--provider", "claude", "--profile", "default", "--enabled", "true"], { configPath });
    await captureCli(["profile", "set", "--provider", "antigravity", "--profile", "default", "--enabled", "true"], { configPath });

    const codexFresh = await captureCli(
      ["ask", "--provider", "codex", "--cwd", repoDir, "--effort", "low"],
      { configPath, prompt: "hi", runner: async () => codexOk() },
    );
    expect(codexFresh.calls[0]?.args).toEqual([
      "exec", "--ignore-user-config", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox",
      "--json", "--cd", repoDir, "-c", 'model_reasoning_effort="low"', "-",
    ]);
    expect(JSON.parse(codexFresh.stdout)).toMatchObject({ ok: true, effort: "low", sessionId: "thr_effort_1" });

    const codexResume = await captureCli(
      ["ask", "--provider", "codex", "--cwd", repoDir, "--effort", "medium", "--session", "thr_effort_1"],
      { configPath, prompt: "next", runner: async () => codexOk() },
    );
    expect(codexResume.calls[0]?.args).toEqual([
      "exec", "--ignore-user-config", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox",
      "--json", "--cd", repoDir, "-c", 'model_reasoning_effort="medium"', "resume", "thr_effort_1", "-",
    ]);
    expect(JSON.parse(codexResume.stdout)).toMatchObject({ ok: true, effort: "medium", sessionId: "thr_effort_1" });

    const codexOmitted = await captureCli(
      ["ask", "--provider", "codex", "--cwd", repoDir],
      { configPath, prompt: "hi", runner: async () => codexOk() },
    );
    expect(codexOmitted.calls[0]?.args).not.toContain("-c");
    expect("effort" in JSON.parse(codexOmitted.stdout)).toBe(false);

    const claudeFresh = await captureCli(
      ["ask", "--provider", "claude", "--cwd", repoDir, "--effort", "low"],
      { configPath, prompt: "hi", runner: async () => claudeOk() },
    );
    expect(claudeFresh.calls[0]?.args).toEqual([
      "-p", "--output-format", "json", "--dangerously-skip-permissions", "--effort", "low",
    ]);
    expect(JSON.parse(claudeFresh.stdout)).toMatchObject({ ok: true, effort: "low", sessionId: "sess_effort_1" });

    const claudeResume = await captureCli(
      ["ask", "--provider", "claude", "--cwd", repoDir, "--effort", "low", "--session", "sess_effort_1"],
      { configPath, prompt: "next", runner: async () => claudeOk() },
    );
    expect(claudeResume.calls[0]?.args).toEqual([
      "-p", "--output-format", "json", "--dangerously-skip-permissions", "--effort", "low", "--resume", "sess_effort_1",
    ]);
    expect(JSON.parse(claudeResume.stdout)).toMatchObject({ ok: true, effort: "low", sessionId: "sess_effort_1" });

    const claudeOmitted = await captureCli(
      ["ask", "--provider", "claude", "--cwd", repoDir],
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

    const claudeNonTty = await captureCli(
      ["open", "--provider", "claude", "--session", "sess_xyz_1", "--cwd", repoDir],
      { configPath, platform: "darwin", isInteractive: false },
    );
    expect(claudeNonTty.exitCode).toBe(1);
    expect(claudeNonTty.calls).toHaveLength(0);
    expect(claudeNonTty.interactiveCalls).toHaveLength(0);
    expect(JSON.parse(claudeNonTty.stdout)).toMatchObject({
      ok: false,
      launched: false,
      reason: "tty_required",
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
