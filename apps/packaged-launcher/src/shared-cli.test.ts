import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { runSharedPackagedCommand } from "./shared-cli";
import { runUninstallCli } from "../../cli/src/uninstall-command";
import { runWebCli } from "../../cli/src/web-command";
import { FileTranscriptArchive, parseWebDelegationConfig } from "@tela/web-delegation-core";

test("only the full edition dispatches the optional Web handler", async () => {
  const calls: (readonly string[])[] = [];
  const web = async (args: readonly string[]) => { calls.push(args); };
  const commands = [["--help"], ["tasks", "--slot", "2"], ["steer", "--session", "id"], ["cancel", "--session", "id"],
    ["config"], ["disable", "--provider", "gemini"], ["approval", "--set", "off"],
    ["ask", "--provider", "gemini", "--session", "id", "--follow-up"],
    ["connect", "--provider", "chatgpt"],
    ["connect", "--provider", "gemini"],
    ["connect", "--provider", "ai-studio", "--slot", "2"],
    ["models", "--provider", "ai-studio", "--slot", "2"],
    ["ask", "--provider", "ai-studio", "--model", "gemini-pro"],
    ["transcripts", "--provider", "ai-studio"], ["connect", "--provider", "claude", "--slot", "2"],
    ["models", "--provider", "claude", "--slot", "2"], ["ask", "--provider", "claude", "--connector", "Tela Remote"],
    ["transcripts", "--provider", "claude"], ["transcripts", "--full"]];
  for (const args of commands) {
    expect(await runSharedPackagedCommand(["web", ...args], "full", { web })).toBe(true);
    await expect(runSharedPackagedCommand(["web", ...args], "chat", { web })).rejects.toThrow("not included");
  }
  expect(calls).toEqual(commands);
});

test("only the full edition dispatches the optional agent handler", async () => {
  const calls: (readonly string[])[] = [];
  const agent = async (args: readonly string[]) => { calls.push(args); };
  const commands = [["--help"], ["auth", "--provider", "codex"], ["usage", "--provider", "antigravity"]];
  for (const args of commands) {
    expect(await runSharedPackagedCommand(["agent", ...args], "full", { agent })).toBe(true);
    await expect(runSharedPackagedCommand(["agent", ...args], "chat", { agent })).rejects.toThrow("not included");
  }
  expect(calls).toEqual(commands);
});

test("packaged Web controls forward parsed requests to the broker while help stays local", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-shared-cli-"));
  const previousDiagnosticFile = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = join(root, "web.diagnostics.jsonl");
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  const launched: unknown[] = [];
  const output: string[] = [];
  const log = spyOn(console, "log").mockImplementation(value => { output.push(String(value)); });
  const enabledAll = parseWebDelegationConfig({ providers: {
    chatgpt: { enabled: true }, gemini: { enabled: true }, "ai-studio": { enabled: true }, claude: { enabled: true },
  } });
  const web = (args: readonly string[]) => runWebCli(args, { archive, config: enabledAll, readPrompt: async () => "exact prompt", broker: async (_scope, message) => { launched.push(message); return { ok: true }; } });
  try {
    expect(await runSharedPackagedCommand(["web", "--help"], "full", { web })).toBe(true);
    expect(output.join("\n")).toContain("web tasks [--slot N]");
    expect(output.join("\n")).toContain("web steer --session ID");
    expect(output.join("\n")).toContain("web cancel --session ID");
    const commands = [["steer", "--session", "id", "--slot", "2"], ["cancel", "--session", "id"],
      ["ask", "--provider", "gemini"], ["models", "--provider", "ai-studio", "--slot", "2"],
      ["ask", "--provider", "ai-studio", "--model", "gemini-pro"], ["models", "--provider", "claude", "--slot", "2"]];
    for (const args of commands) expect(await runSharedPackagedCommand(["web", ...args], "full", { web })).toBe(true);
    expect(launched).toEqual([
      { kind: "control", request: { command: "steer", sessionId: "id", profileSlot: 2, instruction: "exact prompt" } },
      { kind: "control", request: { command: "cancel", sessionId: "id", profileSlot: 1 } },
      { kind: "ask", request: { providerId: "gemini", profileSlot: 1, mode: "task", prompt: "exact prompt" } },
      { kind: "models", request: { providerId: "ai-studio", profileSlot: 2, mode: "playground" } },
      { kind: "ask", request: { providerId: "ai-studio", profileSlot: 1, mode: "playground", model: "gemini-pro", prompt: "exact prompt" } },
      { kind: "models", request: { providerId: "claude", profileSlot: 2, mode: "chat" } },
    ]);
  } finally {
    log.mockRestore();
    if (previousDiagnosticFile === undefined) delete process.env.TELA_DIAGNOSTIC_FILE; else process.env.TELA_DIAGNOSTIC_FILE = previousDiagnosticFile;
    await new Promise<void>(resolve => setImmediate(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("both packaged editions preserve uninstall JSON and signal incomplete removal", async () => {
  const cases = [
    { args: ["--apply"], result: { applied: false, status: "uninstall-blocked", failedCount: 1 }, code: 1 },
    { args: ["--apply"], result: { applied: true, failedCount: 1 }, code: 1 },
    { args: ["--dry-run"], result: { dryRun: true, status: "uninstall-incomplete" }, code: 1 },
    { args: ["--apply"], result: { applied: false, failedCount: 0 }, code: 1 },
    { args: ["--apply", "--remove-data"], result: { applied: true, failedCount: 0, manifestRemoved: false }, code: 1 },
    { args: ["--apply"], result: { applied: true, failedCount: 0, preservedCount: 2, manifestRemoved: false }, code: 0 },
    { args: ["--apply", "--remove-data"], result: { applied: true, failedCount: 0, manifestRemoved: true }, code: 0 },
    { args: ["--apply"], result: { status: "not-installed-by-manifest", destructiveActions: 0 }, code: 0 },
    { args: ["--dry-run"], result: { dryRun: true, removableCount: 2 }, code: 0 },
  ];
  const originalExitCode = process.exitCode;
  for (const edition of ["chat", "full", "source"] as const) {
    for (const { args, result, code } of cases) {
      const output: string[] = [];
      const write = spyOn(process.stdout, "write").mockImplementation((chunk) => {
        output.push(String(chunk));
        return true;
      });
      try {
        process.exitCode = 0;
        if (edition === "source") await runUninstallCli(["uninstall", ...args], {}, async () => result);
        else expect(await runSharedPackagedCommand(["uninstall", ...args], edition, {
          uninstall: async () => result,
        })).toBe(true);
        expect(process.exitCode).toBe(code);
      } finally {
        write.mockRestore();
        process.exitCode = originalExitCode;
      }
      expect(JSON.parse(output.join(""))).toEqual(result);
    }
  }
});

test("uninstall rejects ambiguous or misspelled options before invoking removal", async () => {
  const uninstall = async () => { throw Error("unexpected removal"); };
  for (const args of [["--apply", "--remove-dtaa"], ["--apply", "--apply"], ["--dry-run", "--apply"], [], ["--apply", "--help"]]) {
    await expect(runUninstallCli(["uninstall", ...args], {}, uninstall)).rejects.toThrow(/unknown uninstall argument|exactly one/);
  }
});

test("both full and chat editions dispatch the shared bug command", async () => {
  const calls: Array<{ args: readonly string[]; edition: string }> = [];
  const bug = async (args: readonly string[], edition: "chat" | "full") => { calls.push({ args, edition }); };
  expect(await runSharedPackagedCommand(["bug", "list", "--status", "all"], "full", { bug })).toBe(true);
  expect(await runSharedPackagedCommand(["bug", "--help"], "chat", { bug })).toBe(true);
  expect(calls).toEqual([
    { args: ["list", "--status", "all"], edition: "full" },
    { args: ["--help"], edition: "chat" },
  ]);
});
