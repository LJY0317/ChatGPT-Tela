import { ApplicationUpdateAdmissionError } from "@tela/product-lifecycle";
import { CliRefusalError, ProfileBrowserInUseError, diagnosticFingerprint, projectIdentity, emitDiagnosticEvent, readDiagnosticIncident, readDiagnosticTail } from "@tela/core";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebAskRefusal, classifyDelegationFailure, DelegationProviderFailureError, ExistingDraftError, FileTranscriptArchive, parseWebDelegationConfig, remoteCleanupReason, summarizeExistingDraft,
  type DelegationTurn, type WebDelegationProvider, type WebProviderId } from "@tela/web-delegation-core";
import { BROWSER_PAGE_AUTOMATION, BROWSER_USER_HIDE, BROWSER_INSPECTION_INPUT, ControlledBrowserHost, type BrowserPageAutomation, type BrowserSurfaceCapability } from "@tela/browser-host";
import { GeminiTaskAdapter, GeminiWebChatProvider, GEMINI_TASK_RECOVERY_WARNING, type GeminiTask, type GeminiTaskProvider } from "@tela/provider-gemini-web";
import type { ElectronWebContentsLike } from "@tela/electron-host";
import { ownRemoteConnectorName, looksLikePowerShellAsciiLoss, readStandardInput, runWebCli, WEB_USAGE, runWebCommand, type WebAskCommandResult, type WebAskRequest, type WebConnectRequest, type WebExistingDraftResult, type WebModelsRequest } from "./web-command";
import { invokeProfileBroker, serveProfileBroker, type BrokerRequest, type ProfileScope } from "./web-broker";
import { approvalContinuation, createElectronWebRuntime, createProfileWebHost, folderInstructions, ProfileInputGate, type WebRuntimeFactory, type WebRuntimeRequest } from "./web-runtime";
import { ignoreBrokenPipe, writeStreamIgnoringBrokenPipe } from "./web-runtime-output";
import { EventEmitter } from "node:events";

function enabledConfig(
  providers: readonly WebProviderId[] = ["gemini", "ai-studio"],
  extra: Record<string, unknown> = {},
) {
  const extraProviders = (extra.providers as Record<string, Record<string, unknown>> | undefined) ?? {};
  const merged: Record<string, Record<string, unknown>> = {};
  for (const id of providers) merged[id] = { enabled: true, ...(extraProviders[id] ?? {}) };
  for (const [id, entry] of Object.entries(extraProviders)) if (!(id in merged)) merged[id] = entry;
  return parseWebDelegationConfig({ ...extra, providers: merged });
}

test("Gemini defaults to Task, and only a new Chat prompt warns that it may go unanswered", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-chat-notice-"));
  const errors: string[] = [];
  const modes: string[] = [];
  const stderr = spyOn(process.stderr, "write").mockImplementation(((value: unknown) => { errors.push(String(value)); return true; }) as typeof process.stderr.write);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const options = { archive: new FileTranscriptArchive({ directory: root }), config: enabledConfig(["gemini"]),
      readPrompt: async () => "question", listPresentProfiles: () => [1],
      handlers: { ask: async (request: WebAskRequest) => { modes.push(request.mode); return {}; } } };
    await runWebCli(["ask"], options);
    expect(errors.join("")).not.toContain("chat mode");
    await runWebCli(["ask", "--mode", "chat"], options);
    expect(modes).toEqual(["task", "chat"]);
    expect(errors.filter(line => line.includes("Gemini chat mode is unreliable"))).toHaveLength(1);
    expect(await runWebCommand(["--help"], options)).toContain("Omit --mode: Gemini uses task mode");
  } finally {
    stderr.mockRestore();
    log.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

test("web help describes each command without reading config or executing a runtime", async () => {
  const options = { paths: { configRoot: "/nonexistent" }, handlers: {
    ask() { throw new Error("unexpected ask"); },
    models() { throw new Error("unexpected models"); },
    connect() { throw new Error("unexpected connect"); },
  } };
  const help = await runWebCommand(["--help"], options);
  expect(help).toContain("web connect --provider gemini|ai-studio [--slot N]");
  expect(help).not.toContain("web profile setup");
  expect(help).not.toContain("tela setup");
  expect(help).toContain("web inspect --provider");
  expect(help).toContain("web models");
  expect(help).toContain("web ask");
  expect(help).toContain("web transcripts");
  expect(help).toContain("web tasks [--slot N]");
  expect(help).toContain("web steer --session ID [--slot N]");
  expect(help).toContain("web steer --session ID [--slot N] [--provider gemini|ai-studio]");
  expect(help).toContain("web cancel --session ID [--slot N]");
  expect(help).toContain("web config");
  expect(help).toContain("web disable --provider");
  expect(help).toContain("web approval [--set off|full_access]");
  expect(await runWebCommand(["steer", "--help"], options)).toContain("--prompt TEXT|--prompt-file PATH");
  expect(help).toContain("a fresh install has none enabled");
  expect(help).toContain("For Codex and Claude use tela agent ask");
  expect(help).toContain("Never resend work whose delivery is uncertain");
  for (const usage of WEB_USAGE) {
    const details = String(await runWebCommand([usage.split(" ")[1]!, "--help"], options));
    expect(details.startsWith(`Usage: tela ${usage}\n\n`)).toBe(true);
    expect(details).not.toContain("undefined");
  }
  expect(await runWebCommand(["connect", "--help"], options)).toContain("connect Tela Remote MCP in Gemini web");
  expect(await runWebCommand(["ask", "--help"], options)).toContain("--session ID");
  expect(await runWebCommand(["connect", "--help"], options)).toContain("Usage: tela web connect --provider gemini|ai-studio [--slot N]");
  expect(await runWebCommand(["inspect", "--help"], options)).toContain("--session ID|--close");
});

test("inspect requires an explicit provider and slot, never reads prompt or creates a delegation", async () => {
  const calls: unknown[] = [];
  const options = { handlers: { inspect: (request: unknown) => { calls.push(request); return { status: "inspect_open" }; } } };
  expect(await runWebCommand(["inspect", "--provider", "ai-studio", "--slot", "3", "--session", "conversation"], options))
    .toEqual({ status: "inspect_open" });
  expect(calls).toEqual([{ providerId: "ai-studio", profileSlot: 3, sessionId: "conversation" }]);
  await expect(runWebCommand(["inspect", "--slot", "3"], options)).rejects.toThrow("requires --provider");
  await expect(runWebCommand(["inspect", "--provider", "ai-studio"], options)).rejects.toThrow("requires --provider and --slot");
  await expect(runWebCommand(["inspect", "--provider", "ai-studio", "--slot", "3", "--session", "conversation", "--close"], options)).rejects.toThrow("cannot be combined");
  await runWebCommand(["inspect", "--provider", "ai-studio", "--slot", "3", "--close"], options);
  expect(calls).toEqual([{ providerId: "ai-studio", profileSlot: 3, sessionId: "conversation" }, { providerId: "ai-studio", profileSlot: 3, close: true }]);
});

test("web ask continues a conversation the user wrote in, records it and tells the caller", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-user-turns-"));
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    const now = new Date().toISOString();
    const conversationId = "00000000-1111-2222-3333-444444444444";
    const session = { id: "created", providerId: "gemini", mode: "chat", profileSlot: 2, kind: "saved", ownership: "created",
      status: "ready", conversationId, accountFingerprint: "a".repeat(64), createdAt: now, updatedAt: now } as const;
    archive.save({ session, turns: [{ id: "first", sessionId: session.id, prompt: "question", answer: "answer", status: "completed",
      submissionState: "submitted", createdAt: now, updatedAt: now, completedAt: now }] });
    const createRuntime: WebRuntimeFactory = async () => ({ provider: {
      id: "gemini", getCapabilities: async () => ({ modes: ["chat"], connectors: true, approvals: true, models: [] }),
      openSession: async () => ({ ...session, id: "runtime" }),
      inspectConversation: async (_active, record) => record.turns.length === 1
        ? { state: "user_continued", userTurns: [{ prompt: "my own question", answer: "x".repeat(5000) }, { prompt: "unanswered" }] } : { state: "owned" },
      submitTurn: async (active, input) => {
        // Recorded before anything is sent.
        expect(archive.read(session.id)?.turns.map(turn => turn.author)).toEqual([undefined, "user", "user", undefined]);
        return { id: "second", sessionId: active.id, prompt: input.prompt, answer: "done", status: "completed", submissionState: "submitted",
          createdAt: now, updatedAt: now, completedAt: now };
      },
      observeTurn: async () => undefined, closeSession: async () => {},
    }, close: async () => {} });
    const options = { archive, createRuntime, config: enabledConfig(["gemini"]), readPrompt: async () => "new request" };
    const result = await runWebCommand(["ask", "--session", session.id], options) as WebAskCommandResult;
    expect(result).toMatchObject({ turn: { status: "completed", answer: "done" }, userTurns: { count: 2,
      message: expect.stringContaining("can still be continued"), fullText: "tela web transcripts --session created",
      turns: [{ prompt: "my own question", answer: expect.stringMatching(/^x+…$/) }, { prompt: "unanswered" }] } });
    const saved = archive.read(session.id)!;
    expect(saved.turns.map(turn => turn.prompt)).toEqual(["question", "my own question", "unanswered", "new request"]);
    expect(saved.session.ownershipReceipt?.authors).toHaveLength(saved.session.usage!.submittedTurns);
    expect(remoteCleanupReason(saved, Date.now() + 3 * 86_400_000)).toBe("completed_2_days");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Web approval automation defaults to full_access, preserves explicit off, and --no-auto-approval overrides per invocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-approval-config-"));
  const selections: WebRuntimeRequest[] = [];
  const stop = new Error("runtime selection captured");
  const options = {
    paths: { configRoot: root },
    archive: new FileTranscriptArchive({ directory: join(root, "transcripts") }),
    createRuntime: async (selection: WebRuntimeRequest): Promise<never> => { selections.push(selection); throw stop; },
    readPrompt: async () => "question",
  };
  try {
    const args = ["ask", "--provider", "ai-studio"];
    writeFileSync(join(root, "web-delegation.json"), JSON.stringify({ providers: { "ai-studio": { enabled: true }, gemini: { enabled: true } } }));
    await expect(runWebCommand(args, options)).rejects.toThrow(stop.message);
    expect(selections.at(-1)?.approvalAutomation).toBe("full_access");
    await expect(runWebCommand(["ask", "--provider", "gemini"], options)).rejects.toThrow(stop.message);
    expect(selections.at(-1)).toMatchObject({ providerId: "gemini", mode: "task", approvalAutomation: "full_access" });
    await expect(runWebCommand([...args, "--no-auto-approval"], options)).rejects.toThrow(stop.message);
    expect(selections.at(-1)?.approvalAutomation ?? "off").toBe("off");
    writeFileSync(join(root, "web-delegation.json"), JSON.stringify({
      approvalAutomation: "off",
      providers: { "ai-studio": { enabled: true }, gemini: { enabled: true } },
    }));
    await expect(runWebCommand(args, options)).rejects.toThrow(stop.message);
    expect(selections.at(-1)?.approvalAutomation ?? "off").toBe("off");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("web connect routes both providers with default slot 1 and optional --slot", async () => {
  const requests: WebConnectRequest[] = [];
  const options = { config: parseWebDelegationConfig({}), handlers: {
    connect(request: WebConnectRequest) { requests.push(request); return { connected: true }; },
  } };
  expect(await runWebCommand(["connect", "--provider", "gemini"], options)).toEqual({ connected: true });
  expect(await runWebCommand(["connect", "--provider", "ai-studio", "--slot", "2"], options)).toEqual({ connected: true });
  expect(requests).toEqual([
    { providerId: "gemini", profileSlot: 1 },
    { providerId: "ai-studio", profileSlot: 2 },
  ]);
  await expect(runWebCommand(["connect"], options)).rejects.toThrow("web connect requires --provider");
  await expect(runWebCommand(["profile", "setup", "--provider", "gemini", "--slot", "1"], options)).rejects.toThrow("Unknown web command");
  expect(requests).toHaveLength(2);
});

test("default web connect executes the existing package script with default slot 1 or explicit slot", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-setup-"));
  try {
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: {
      "gemini:profile:setup": 'bun -e "0" && bun run setup.ts',
    } }));
    writeFileSync(join(root, "setup.ts"), 'await Bun.write("args.json", JSON.stringify(process.argv.slice(2)));');
    const options = { repoRoot: root, config: parseWebDelegationConfig({}) };
    await runWebCommand(["connect", "--provider", "gemini"], options);
    expect(JSON.parse(readFileSync(join(root, "args.json"), "utf8"))).toEqual(["--provider", "gemini", "--slot", "1"]);
    await runWebCommand(["connect", "--provider", "gemini", "--slot", "2"], options);
    expect(JSON.parse(readFileSync(join(root, "args.json"), "utf8"))).toEqual(["--provider", "gemini", "--slot", "2"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("AI Studio commands preserve Playground scope and reject Task-only options", async () => {
  const calls: unknown[] = [];
  const config = enabledConfig(["ai-studio"]);
  const options = { config, readPrompt: async () => "question", handlers: {
    connect(request: WebConnectRequest) { calls.push(request); },
    models(request: WebModelsRequest) { calls.push(request); },
    ask(request: WebAskRequest) { calls.push(request); },
  } };
  await runWebCommand(["connect", "--provider", "ai-studio", "--slot", "2"], options);
  await runWebCommand(["models", "--provider", "ai-studio", "--slot", "2"], options);
  await runWebCommand(["ask", "--slot", "2", "--model", "gemini-pro"], options);
  expect(calls).toEqual([
    { providerId: "ai-studio", profileSlot: 2 },
    { providerId: "ai-studio", mode: "playground", profileSlot: 2 },
    { providerId: "ai-studio", mode: "playground", profileSlot: 2, model: "gemini-pro", prompt: "question", project: projectIdentity(process.cwd()) },
  ]);
  await expect(runWebCommand(["ask", "--mode", "task"], options)).rejects.toThrow("does not support");
  await expect(runWebCommand(["ask", "--effort", "high"], options)).rejects.toThrow("does not support");
  await expect(runWebCommand(["ask", "--connector", "Tela Remote"], options)).rejects.toThrow("does not support");
  await expect(runWebCommand(["ask", "--session", "id", "--follow-up"], options)).rejects.toThrow("only for Gemini Task");
  const directory = mkdtempSync(join(tmpdir(), "tela-ai-studio-cli-"));
  try {
    const archive = new FileTranscriptArchive({ directory });
    const now = new Date().toISOString();
    archive.save({ session: { id: "studio", providerId: "ai-studio", mode: "playground", profileSlot: 2,
      conversationId: "prompt-id", status: "ready", createdAt: now, updatedAt: now }, turns: [] });
    expect(await runWebCommand(["transcripts", "--provider", "ai-studio"], { archive })).toMatchObject({
      transcripts: [{ sessionId: "studio", providerId: "ai-studio", mode: "playground", turnCount: 0 }],
    });
    expect(await runWebCommand(["transcripts", "--provider", "gemini"], { archive })).toEqual({ transcripts: [] });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("web models preserves provider, profile and configured or explicit mode", async () => {
  const requests: WebModelsRequest[] = [];
  const options = { config: enabledConfig(["ai-studio", "gemini"], { providers: { gemini: { mode: "task" } } }), handlers: {
    models(request: WebModelsRequest) { requests.push(request); return { models: ["provider-model"] }; },
  } };
  expect(await runWebCommand(["models", "--provider", "gemini", "--slot", "2"], options)).toEqual({ models: ["provider-model"] });
  await runWebCommand(["models", "--provider", "ai-studio", "--slot", "1", "--mode", "playground"], options);
  expect(requests).toEqual([
    { providerId: "gemini", profileSlot: 2, mode: "task" },
    { providerId: "ai-studio", profileSlot: 1, mode: "playground" },
  ]);
  await expect(runWebCommand(["models", "--slot", "1"], options)).rejects.toThrow("--provider");
  await expect(runWebCommand(["models", "--provider", "gemini"], options)).rejects.toThrow("--slot");
});

test("web ask resolves 0, 1, or multiple enabled providers and forwards explicit session and selection without changing prompt text", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-cli-"));
  try {
    const requests: WebAskRequest[] = [];
    const prompt = "  question\nsecond line\n";
    const options = { paths: { configRoot: root }, readPrompt: async () => prompt, handlers: {
      ask(request: WebAskRequest) { requests.push(request); return { answer: "ok" }; },
    } };
    await expect(runWebCommand(["ask"], options)).rejects.toThrow("No Web delegation providers are enabled");
    writeFileSync(join(root, "web-delegation.json"), JSON.stringify({ providers: { "ai-studio": { enabled: true } } }));
    expect(await runWebCommand(["ask"], options)).toEqual({ answer: "ok" });
    writeFileSync(join(root, "web-delegation.json"), JSON.stringify({ providers: { gemini: { enabled: true } } }));
    await runWebCommand(["ask"], options);
    writeFileSync(join(root, "web-delegation.json"), JSON.stringify({ providers: { "ai-studio": { enabled: true }, gemini: { enabled: true } } }));
    await expect(runWebCommand(["ask"], options)).rejects.toThrow("Multiple Web delegation providers are enabled");
    await runWebCommand(["ask", "--provider", "gemini", "--mode", "chat", "--slot", "3", "--session", "session-1",
      "--model", "model-1", "--effort", "high", "--connector", "DevSpace"], options);
    expect(requests).toEqual([
      { providerId: "ai-studio", mode: "playground", profileSlot: 1, prompt, project: projectIdentity(process.cwd()) },
      { providerId: "gemini", mode: "task", profileSlot: 1, prompt, project: projectIdentity(process.cwd()) },
      { providerId: "gemini", mode: "chat", profileSlot: 3, prompt, sessionId: "session-1",
        model: "model-1", effort: "high", connector: "DevSpace" },
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("web ask refuses before sending when Tailscale blocks this device's Remote connector", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-remote-cli-"));
  try {
    writeFileSync(join(root, "web-delegation.json"), JSON.stringify({ providers: { gemini: { enabled: true } } }));
    const requests: WebAskRequest[] = [];
    let checks = 0, blocked: string | undefined = "Tailscale is running but this device is offline from the tailnet";
    const now = new Date().toISOString();
    const ownRemote = ownRemoteConnectorName("Tela Remote", { configRoot: root });
    const makeTask = (taskId: string, selectedConnector?: string): GeminiTask => ({
      version: 1, taskId, sessionId: taskId, profileSlot: 1, mode: "task", prompt: "first", status: "completed", steeringCount: 0, createdAt: now, updatedAt: now,
      turn: { id: "t1", prompt: "first", createdAt: now, baselineUserCount: 0, baselineAssistantCount: 0,
        ...(selectedConnector ? { selectedConnector } : {}) },
    });
    const savedTasks = [makeTask("s-remote", ownRemote), makeTask("s-plain"), makeTask("s-other", "DevSpace")];
    const options = { paths: { configRoot: root }, readPrompt: async () => "question", handlers: {
      ask(request: WebAskRequest) { requests.push(request); return { answer: "ok" }; },
    }, listGeminiTasks: () => savedTasks, remoteConnectorBlocker: async () => { checks++; return blocked; } };
    const refusal = await runWebCommand(["ask", "--connector", "Tela Remote"], options).catch((error: unknown) => error as WebAskRefusal);
    expect(refusal).toBeInstanceOf(WebAskRefusal);
    expect(refusal).toMatchObject({ code: "remote_unavailable", submissionState: "not_submitted" });
    expect(String((refusal as WebAskRefusal).message)).toContain("tailscale up");
    await expect(runWebCommand(["ask", "--session", "s-remote", "--follow-up"], options)).rejects.toThrow("Nothing was sent");
    expect(requests).toEqual([]);
    await runWebCommand(["ask"], options);
    await runWebCommand(["ask", "--connector", "DevSpace"], options);
    await runWebCommand(["ask", "--session", "s-plain", "--follow-up"], options);
    await runWebCommand(["ask", "--session", "s-other", "--follow-up"], options);
    expect(checks).toBe(2);
    blocked = undefined;
    await runWebCommand(["ask", "--connector", "Tela Remote"], options);
    expect(requests).toHaveLength(5);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Gemini Task web ask exposes structured pre-submit quota failure and ask-first fallback in its transcript", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-quota-cli-"));
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  let submits = 0, closes = 0;
  const provider: GeminiTaskProvider = {
    async openSession(input) {
      const now = new Date().toISOString();
      return { id: randomUUID(), providerId: "gemini", mode: "task", profileSlot: input.profileSlot,
        status: "ready", createdAt: now, updatedAt: now };
    },
    async submitTurn() {
      submits++;
      throw new DelegationProviderFailureError("Usage limit reached: 0% remaining",
        classifyDelegationFailure({ detail: "Usage limit reached: 0% remaining", submissionState: "not_submitted" }));
    },
    async observeTurn() { return undefined; },
    async closeSession() { closes++; },
    getConversationId() { return undefined; },
    getTurnCheckpoint() { return undefined; },
    restoreTurn() {},
    async steerTask() {},
    async cancelTurn() { return false; },
    async approvePendingToolCall() { throw new Error("unexpected approval"); },
    async observeApprovalProgress() { throw new Error("unexpected approval observation"); },
  };
  const config = enabledConfig(["gemini"], { fallback: { mode: "ask-first", providers: ["ai-studio"] } });
  const createRuntime: WebRuntimeFactory = async request => {
    const tasks = new GeminiTaskAdapter({ provider, profileSlot: request.profileSlot, storageDirectory: join(root, "tasks") });
    return { provider: { id: "gemini" } as WebDelegationProvider, geminiTasks: tasks, close: () => tasks.close() };
  };
  try {
    const result = await runWebCommand(["ask", "--provider", "gemini", "--slot", "2"],
      { config, archive, createRuntime, readPrompt: async () => "not sent" }) as WebAskCommandResult;
    expect(result).toMatchObject({ code: "quota_exhausted", quotaExhausted: true, remainingPercent: 0,
      submissionState: "not_submitted", fallback: { mode: "ask-first", action: "user_approval_required", candidates: [] },
      turn: { status: "failed", code: "quota_exhausted", submissionState: "not_submitted" } });
    expect(archive.read(result.session.id)?.turns[0]).toMatchObject({ code: "quota_exhausted",
      fallback: { action: "user_approval_required" } });
    expect(submits).toBe(1);
    expect(closes).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("web rejects invalid input before invoking handlers or reading stdin", async () => {
  let reads = 0;
  let calls = 0;
  const options = { config: enabledConfig(["ai-studio"]), readPrompt: async () => { reads++; return "question"; },
    handlers: { ask() { calls++; }, models() { calls++; }, profileSetup() { calls++; } } };
  for (const args of [
    ["bogus"], ["profile", "bogus"], ["ask", "--provider", "auto"], ["ask", "--mode", "work"],
    ["ask", "--slot", "0"], ["ask", "--slot", "100"], ["ask", "--model"], ["ask", "--connector", " "],
    ["ask", "--provider", "gemini", "--provider", "ai-studio"], ["ask", "--unknown", "x"], ["ask", "extra"],
    ["ask", "--follow-up"], ["ask", "--provider", "ai-studio", "--session", "id", "--follow-up"],
    ["ask", "--provider", "gemini", "--mode", "chat", "--session", "id", "--follow-up"],
    ["ask", "--session", "id", "--follow-up", "--follow-up"], ["models", "--follow-up"],
    ["transcripts", "--limit", "0"], ["transcripts", "--limit", "1.5"], ["models", "--provider", "gemini", "--slot", "2", "--session", "id"],
  ]) {
    await expect(runWebCommand(args, options)).rejects.toThrow();
  }
  expect(reads).toBe(0);
  expect(calls).toBe(0);
  await expect(runWebCommand(["ask"], { ...options, readPrompt: async () => " \n" })).rejects.toThrow("standard input");
  expect(calls).toBe(0);
});

test("disabled and failing providers never dispatch to a substitute", async () => {
  const requests: WebProviderId[] = [];
  const handlers = { ask(request: WebAskRequest) { requests.push(request.providerId); throw new Error("runtime failed"); } };
  const config = enabledConfig(["ai-studio"], { providers: { gemini: { enabled: false } } });
  await expect(runWebCommand(["ask", "--provider", "gemini"], { config, handlers })).rejects.toThrow("gemini is disabled");
  expect(requests).toEqual([]);
  await expect(runWebCommand(["ask", "--provider", "ai-studio"], { config, handlers, readPrompt: async () => "question" })).rejects.toThrow("runtime failed");
  expect(requests).toEqual(["ai-studio"]);
  await expect(runWebCommand(["ask"], { config: enabledConfig(["ai-studio"]) })).rejects.toThrow("Web broker is unavailable");
  await expect(runWebCommand(["models", "--provider", "gemini", "--slot", "1"], { config: enabledConfig(["gemini"]) })).rejects.toThrow("Web broker is unavailable");
});

test("Gemini --model and --effort reach the production Electron composition before prompt typing", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-gemini-model-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  const oldElectron = Object.getOwnPropertyDescriptor(process.versions, "electron");
  const oldType = Object.getOwnPropertyDescriptor(process, "type");
  const model = "bard-mode-option-e6fa609c3fa255c0";
  const effort = "높음";
  const row = { selectionId: model, displayName: "Thinking Pro",
    available: true, locked: false, supportsAuto: false, checked: true };
  const requests: WebRuntimeRequest[] = [];
  const events: string[] = [];
  class FixtureWindow {
    private url = "";
    private composer = "";
    private submitted = "";
    private menuOpen = true;
    private effortMenuOpen = false;
    private selectedEffort = "low";
    private destroyed = false;
    readonly webContents = {
      isDestroyed: () => this.destroyed,
      executeJavaScript: async (code: string) => {
        if (code.includes("tela.pointerHit")) return true;
        if (code.includes("observeGeminiPage")) return {
          url: this.url, ...(this.submitted ? { conversationId: "fixture" } : {}),
          mode: "task", loginRequired: false, composerCount: 1, composerEditable: true,
          composerFocused: true, composerText: this.composer, selectedConnectors: [],
          userMessages: this.submitted ? [this.submitted] : [],
          assistantMessages: this.submitted ? [{ text: "answer", complete: true, failed: false, busy: false }] : [],
          generating: false,
          approval: { cards: [], activityFingerprint: "idle", generating: false, answerLength: 6 },
        };
        if (code.includes("findGeminiModelPickerTrigger")) return { candidateCount: 1, point: { x: 1, y: 1 } };
        if (code.includes("observeGeminiModelPicker")) {
          if (code.includes(JSON.stringify(JSON.stringify(model)))) events.push("model");
          if (!this.menuOpen) return { open: false, rows: [], reasoningEfforts: [] };
          const low = { selectionId: "low", displayName: "낮음",
            available: true, locked: false, supportsAuto: false, checked: this.selectedEffort === "low" };
          const high = { ...low, selectionId: "high", displayName: effort, checked: this.selectedEffort === "high" };
          const locked = { ...low, selectionId: "locked", displayName: "Ultra", available: false, locked: true, checked: false };
          const requestsLabel = (label: string) => code.includes(JSON.stringify(JSON.stringify({ effort: label, opened: true })));
          const target = this.effortMenuOpen && requestsLabel(effort) ? { row: high, point: { x: 3, y: 1 } }
            : this.effortMenuOpen && requestsLabel("Ultra") ? { row: locked } : undefined;
          if (target) events.push("effort:" + target.row.displayName);
          return { open: true, rows: [row], reasoningEfforts: [low.displayName, high.displayName],
            matchCount: 1, target: { row },
            effort: { controlCount: 1, controlPoint: { x: 2, y: 1 }, open: this.effortMenuOpen,
              rows: this.effortMenuOpen ? [low, high, locked] : [],
              ...(target ? { matchCount: 1, target } : {}) },
          };
        }
        if (code.includes("focusGeminiComposer")) return { count: 1, focused: true, text: "" };
        if (code.includes("tela-focused-insert-text-v1")) {
          events.push("insert");
          const match = code.match(/JSON\.parse\(([\s\S]+)\)\)\)$/);
          const parsed = match ? JSON.parse(JSON.parse(match[1]!)) as { text?: string } : undefined;
          this.composer += parsed?.text ?? "";
          return undefined;
        }
        if (code.includes("observeGeminiApproval")) return { cards: [], activityFingerprint: "idle", generating: false, answerLength: 6 };
        throw new Error("Unexpected Gemini evaluation");
      },
      sendInputEvent: (input: Parameters<NonNullable<ElectronWebContentsLike["sendInputEvent"]>>[0]) => {
        if (input.type === "mouseUp") {
          if (input.x === 1) this.menuOpen = true;
          if (input.x === 2) this.effortMenuOpen = true;
          if (input.x === 3) { this.selectedEffort = "high"; events.push("select:high"); }
        }
        if (input.type === "keyDown" && input.keyCode === "Escape") {
          if (this.effortMenuOpen) this.effortMenuOpen = false;
          else this.menuOpen = false;
        }
        if (input.type === "char") { events.push("type"); this.composer += input.keyCode; }
        if (input.type === "keyDown" && input.keyCode === "ENTER") {
          this.submitted = this.composer;
          this.composer = "";
          this.url = "https://gemini.google.com/task/fixture";
        }
      },
    };
    async loadURL(url: string) { this.url = url; }
    show() {}
    hide() {}
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  const mainRuntime = {
    app: { setPath() {}, isReady: () => false, async whenReady() {},
      requestSingleInstanceLock: () => true, commandLine: { appendSwitch() {} } },
    BrowserWindow: FixtureWindow,
  } as unknown as Pick<typeof import("electron"), "app" | "BrowserWindow">;
  try {
    process.env.TELA_PROFILE_ROOT = root;
    Object.defineProperty(process.versions, "electron", { value: "fixture", configurable: true });
    Object.defineProperty(process, "type", { value: "browser", configurable: true });
    const shared = { host: await createProfileWebHost("gemini", 1, mainRuntime, { wait: async () => {} }), input: new ProfileInputGate() };
    await expect(createElectronWebRuntime({ providerId: "ai-studio", mode: "playground", profileSlot: 1, effort }, shared))
      .rejects.toThrow("AI Studio supports playground mode and model selection only");
    const options = {
      config: enabledConfig(["gemini"]),
      archive: new FileTranscriptArchive({ directory: join(root, "transcripts") }),
      readPrompt: async () => "q",
      createRuntime: (request: WebRuntimeRequest) => { requests.push(request); return createElectronWebRuntime(request, shared); },
    };
    const result = await runWebCommand(["ask", "--provider", "gemini", "--model", model, "--effort", effort], options) as WebAskCommandResult;
    expect(requests).toEqual([{ providerId: "gemini", mode: "task", profileSlot: 1, model, effort, approvalAutomation: "full_access" }]);
    expect(events).toEqual(["model", "model", "effort:" + effort, "select:high", "insert"]);
    expect(result.turn).toMatchObject({ status: "completed", prompt: "q", answer: "answer" });
    expect(result.transcript).toMatchObject({ model: { selectionId: model }, reasoningEffort: effort });
    expect(result.taskId).toBeDefined();
    events.length = 0;
    // The finished conversation belongs to this project, so an unspecified request must choose first.
    const requested = requests.length;
    expect(await runWebCommand(["ask", "--provider", "gemini"], options)).toMatchObject({
      error: "conversation_choice_required", submissionState: "not_submitted",
      message: expect.stringContaining(`--session ${result.session.id} --follow-up`),
      conversations: [{ continueWith: `--session ${result.session.id} --follow-up`, subject: "q", turnCount: 1 }],
    });
    expect(requests).toHaveLength(requested);
    expect(result.session).not.toHaveProperty("project");
    const rejected = await runWebCommand(["ask", "--provider", "gemini", "--effort", "Ultra", "--new", "Other effort"], options) as WebAskCommandResult;
    expect(requests.at(-1)).toEqual({ providerId: "gemini", mode: "task", profileSlot: 1, effort: "Ultra", approvalAutomation: "full_access" });
    expect(rejected.turn.status).toBe("failed");
    expect(rejected.turn.error).toContain("Gemini thinking level is locked or unavailable");
    expect(events).toEqual(["effort:Ultra"]);
  } finally {
    if (oldElectron) Object.defineProperty(process.versions, "electron", oldElectron);
    else Reflect.deleteProperty(process.versions, "electron");
    if (oldType) Object.defineProperty(process, "type", oldType);
    else Reflect.deleteProperty(process, "type");
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
    else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

const taskId = "12345678-1234-4123-8123-123456789abc";
const otherTaskId = "12345678-1234-4123-8123-123456789abd";
const turnId = "12345678-1234-4123-8123-123456789abe";
const taskTime = "2026-12-08T00:00:00.000Z";
function taskFixture(overrides: Partial<GeminiTask> = {}): GeminiTask {
  return { version: 1, taskId, profileSlot: 2, mode: "task", sessionId: "saved-session", conversationId: "saved-conversation",
    prompt: "private prompt", status: "running", steeringCount: 0, createdAt: taskTime, updatedAt: taskTime,
    turn: { id: turnId, prompt: "private prompt", createdAt: taskTime, baselineUserCount: 0, baselineAssistantCount: 0 }, ...overrides };
}
function writeTask(root: string, task: GeminiTask): string {
  const directory = join(root, "gemini-tasks", "Profile" + task.profileSlot);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, task.taskId + ".json"), JSON.stringify(task));
  return directory;
}

test("web tasks reads only the selected profile's existing metadata, newest update first, without Electron", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-tasks-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  try {
    process.env.TELA_PROFILE_ROOT = root;
    const first = taskFixture();
    const second = taskFixture({ taskId: otherTaskId, sessionId: "second", status: "completed", updatedAt: "2026-12-08T00:01:00.000Z" });
    writeTask(root, first); writeTask(root, second);
    writeTask(root, taskFixture({ profileSlot: 1, sessionId: "first-profile" }));
    const options = { config: parseWebDelegationConfig({ providers: { gemini: { enabled: false } } }),
      createRuntime: async () => { throw new Error("unexpected runtime"); }, readPrompt: async () => { throw new Error("unexpected stdin"); } };
    const result = await runWebCommand(["tasks", "--slot", "2"], options);
    expect(result).toEqual({ tasks: [second, first].map(task => ({ taskId: task.taskId, profileSlot: 2,
      sessionId: task.sessionId, conversationId: task.conversationId, status: task.status, updatedAt: task.updatedAt })) });
    expect(await runWebCommand(["tasks"], options)).toMatchObject({ tasks: [{ profileSlot: 1, sessionId: "first-profile" }] });
    expect(await runWebCommand(["tasks", "--slot", "3"], options)).toEqual({ tasks: [] });
    expect(await runWebCommand(["tasks", "--slot", "2", "--limit", "1"], options)).toMatchObject({ tasks: [{ taskId: otherTaskId }] });
    expect(((await runWebCommand(["tasks", "--slot", "2", "--running"], options)) as { tasks: { status: string }[] }).tasks
      .every(task => task.status !== "completed")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private prompt");
  } finally {
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
    else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test("web task controls reject invalid flags, missing identity, disabled Gemini and empty stdin before runtime creation", async () => {
  let reads = 0, launches = 0;
  const options = { config: enabledConfig(["gemini"]),
    createRuntime: async () => { launches++; throw new Error("unexpected runtime"); },
    readPrompt: async () => { reads++; return " \n"; } };
  for (const args of [["tasks", "--slot", "0"], ["tasks", "--provider", "gemini"], ["steer"], ["cancel"],
    ["steer", "--session", " "], ["cancel", "--session", "id", "--slot", "100"],
    ["steer", "--session", "id", "--session", "another"], ["cancel", "--session", "id", "--mode", "chat"]]) {
    await expect(runWebCommand(args, options)).rejects.toThrow();
  }
  await expect(runWebCommand(["steer", "--session", "id"], { ...options,
    config: parseWebDelegationConfig({ providers: { gemini: { enabled: false } } }) })).rejects.toThrow("gemini is disabled");
  expect(reads).toBe(0);
  await expect(runWebCommand(["steer", "--session", "id"], options)).rejects.toThrow("standard input");
  expect(reads).toBe(1);
  expect(launches).toBe(0);
});

test("web steer and cancel use the real Task adapter to recover the exact existing turn, never resubmit or retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-task-controls-"));
  try {
    const original = taskFixture();
    const directory = writeTask(root, original);
    const requests: WebRuntimeRequest[] = [];
    const instructions: string[] = [];
    let restores = 0, closed = 0, stopCalls = 0, launches = 0;
    let stopConfirmed = false, steeringNotSubmitted = false, steeringUncertain = false;
    let savedTurn = original.turn!;
    const provider: GeminiTaskProvider & WebDelegationProvider = {
      id: "gemini",
      async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
      async openSession(input) {
        expect(input).toEqual({ mode: "task", profileSlot: 2, conversationId: "saved-conversation",
          minimumHistory: { userCount: (savedTurn.steering?.at(-1) ?? savedTurn).baselineUserCount + 1, assistantCount: 0 } });
        return { ...input, id: "restored-session-" + launches, providerId: "gemini", status: "ready", createdAt: taskTime, updatedAt: taskTime };
      },
      async submitTurn() { throw new Error("unexpected task submission"); },
      async observeTurn(session, id) {
        expect(id).toBe(turnId);
        return { id, sessionId: session.id, status: "running", prompt: original.prompt, createdAt: taskTime, updatedAt: taskTime };
      },
      async closeSession() { closed++; },
      getConversationId() { return "saved-conversation"; },
      getTurnCheckpoint() { return savedTurn; },
      restoreTurn(_session, checkpoint) { expect(checkpoint).toEqual(savedTurn); restores++; },
      async steerTask(_session, id, instruction, steeringId) {
        expect(id).toBe(turnId); instructions.push(instruction);
        if (steeringNotSubmitted) throw new DelegationProviderFailureError("composer busy",
          classifyDelegationFailure({ code: "provider_error", detail: "composer busy", submissionState: "not_submitted" }));
        if (steeringUncertain) throw new Error("steering acceptance could not be observed");
        savedTurn = { ...savedTurn, steering: [{ prompt: instruction, steeringId: steeringId!, baselineUserCount: 1, baselineAssistantCount: 1 }] };
      },
      async cancelTurn(_session, id) { expect(id).toBe(turnId); stopCalls++; return stopConfirmed; },
      async approvePendingToolCall() { throw new Error("unexpected approval"); },
      async observeApprovalProgress() { throw new Error("unexpected approval observation"); },
    };
    const createRuntime: WebRuntimeFactory = async request => {
      requests.push(request); launches++;
      const adapter = new GeminiTaskAdapter({ provider, profileSlot: 2, storageDirectory: directory });
      return { provider, geminiTasks: adapter, close: () => adapter.close() };
    };
    const instruction = "  precise instruction\nsecond line\n";
    const options = { config: enabledConfig(["gemini", "ai-studio"], { providers: { gemini: { mode: "chat" } } }), createRuntime,
      readPrompt: async () => instruction };
    await expect(runWebCommand(["cancel", "--session", "missing", "--slot", "2"], options)).rejects.toThrow("not found");
    await expect(runWebCommand(["cancel", "--session", taskId, "--slot", "1"], options)).rejects.toThrow("not found");
    writeTask(root, taskFixture({ taskId: otherTaskId }));
    await expect(runWebCommand(["steer", "--session", "saved-session", "--slot", "2"], options)).rejects.toThrow("ambiguous");
    expect(restores).toBe(0); expect(stopCalls).toBe(0); expect(instructions).toEqual([]);
    const steered = await runWebCommand(["steer", "--session", taskId, "--slot", "2"], options);
    expect(steered).toMatchObject({ taskId, status: "running", confirmed: true, submissionState: "submitted", steeringCount: 1, lastSteeringStatus: "accepted" });
    expect(instructions).toEqual([instruction]);
    const currentSessionId = JSON.parse(readFileSync(join(directory, taskId + ".json"), "utf8")).sessionId as string;
    steeringNotSubmitted = true;
    expect(await runWebCommand(["steer", "--session", currentSessionId, "--slot", "2"], options)).toMatchObject({
      taskId, status: "running", confirmed: false, submissionState: "not_submitted", lastSteeringStatus: "not_submitted", lastSteeringError: "composer busy" });
    steeringNotSubmitted = false;
    steeringUncertain = true;
    const nextSessionId = JSON.parse(readFileSync(join(directory, taskId + ".json"), "utf8")).sessionId as string;
    expect(await runWebCommand(["steer", "--session", nextSessionId, "--slot", "2"], options)).toMatchObject({
      taskId, status: "running", confirmed: false, submissionState: "unconfirmed", lastSteeringStatus: "unknown", lastSteeringError: "steering acceptance could not be observed" });
    expect(instructions).toEqual([instruction, instruction, instruction]);
    expect(JSON.parse(readFileSync(join(directory, taskId + ".json"), "utf8"))).toMatchObject({ lastSteeringStatus: "unknown", steeringCount: 1 });
    expect(await runWebCommand(["cancel", "--session", taskId, "--slot", "2"], options)).toMatchObject({ taskId, status: "running", confirmed: false });
    stopConfirmed = true;
    expect(await runWebCommand(["cancel", "--session", taskId, "--slot", "2"], options)).toMatchObject({ taskId, status: "cancelled", confirmed: true });
    expect(await runWebCommand(["cancel", "--session", taskId, "--slot", "2"], options)).toMatchObject({ taskId, status: "cancelled", confirmed: true });
    expect(stopCalls).toBe(2);
    expect(restores).toBe(5); expect(closed).toBe(5);
    expect(requests.every(request => request.providerId === "gemini" && request.mode === "task")).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cached Gemini Task final repairs late conversation identity and only its stale recovery warning without reopening", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-task-late-id-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  const archive = new FileTranscriptArchive({ directory: join(root, "archive") });
  const logical = "logical-task";
  const later = "2026-12-08T01:00:00.000Z";
  try {
    process.env.TELA_PROFILE_ROOT = root;
    const task = taskFixture({ archiveSessionId: logical, status: "completed", completedAt: taskTime,
      lastSteeringStatus: "unknown", lastSteeringError: "Gemini is no longer in Task mode" });
    const directory = writeTask(root, task);
    const parentTurn: DelegationTurn = { id: turnId, sessionId: logical, prompt: task.prompt, status: "completed",
      answer: "saved answer", error: GEMINI_TASK_RECOVERY_WARNING, createdAt: taskTime, updatedAt: taskTime, completedAt: taskTime };
    const sibling: DelegationTurn = { ...parentTurn, id: "other-turn", prompt: "other prompt", answer: "other answer",
      error: "unrelated error", updatedAt: later, completedAt: later };
    const record = archive.save({ session: { id: logical, providerId: "gemini", mode: "task", profileSlot: 2, status: "ready",
      createdAt: taskTime, updatedAt: later, lastActivityAt: later }, turns: [parentTurn, sibling] });
    const unrelated = archive.save({ session: { ...record.session, id: "unrelated" },
      turns: [{ ...parentTurn, sessionId: "unrelated" }] });
    const createRuntime: WebRuntimeFactory = async request => {
      const adapter = new GeminiTaskAdapter({ provider: {} as GeminiTaskProvider, profileSlot: request.profileSlot, storageDirectory: directory });
      return { provider: { id: "gemini" } as WebDelegationProvider, geminiTasks: adapter, close: () => adapter.close() };
    };
    const options = { archive, createRuntime, config: enabledConfig(["gemini"]), readPrompt: async () => "" };
    const result = await runWebCommand(["ask", "--session", taskId, "--slot", "2"], options) as WebAskCommandResult;
    expect(result).toMatchObject({ taskId, lastSteeringStatus: "unknown", lastSteeringError: "Gemini is no longer in Task mode",
      turn: { status: "completed", answer: "saved answer" }, session: { conversationId: task.conversationId } });
    expect(result.error).toBeUndefined();
    expect(result.turn.error).toBeUndefined();
    const repaired = archive.read(logical)!;
    expect(repaired.session).toMatchObject({ conversationId: task.conversationId, updatedAt: later, lastActivityAt: later });
    expect(repaired.turns[0]?.error).toBeUndefined();
    expect(repaired.turns[1]).toEqual(record.turns[1]!);
    expect(archive.read("unrelated")).toEqual(unrelated);
    const again = await runWebCommand(["ask", "--session", taskId, "--slot", "2"], options) as WebAskCommandResult;
    expect(again.turn).toEqual(result.turn);
    expect(archive.read(logical)).toEqual(repaired);
  } finally {
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
    else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test("web transcripts reads the existing archive, applies provider filtering before limit, and resolves exact sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-archive-"));
  try {
    let now = Date.parse("2026-12-08T00:00:00Z");
    const archive = new FileTranscriptArchive({ directory: root, now: () => now });
    const save = (id: string, providerId: WebProviderId) => {
      const timestamp = new Date(now++).toISOString();
      return archive.save({
        session: { id, providerId, mode: providerId === "ai-studio" ? "playground" : "chat", profileSlot: 1, status: "ready", createdAt: timestamp, updatedAt: timestamp },
        turns: [{ id: "turn-" + id, sessionId: id, status: "completed", prompt: "question " + id,
          answer: "answer " + id, createdAt: timestamp, updatedAt: timestamp, completedAt: timestamp }],
      });
    };
    const older = save("gemini-old", "gemini");
    const newer = save("gemini-new", "gemini");
    const latest = save("ai-studio-new", "ai-studio");
    const options = { archive, config: parseWebDelegationConfig({ providers: { gemini: { enabled: false } } }) };
    const listing = await runWebCommand(["transcripts"], options);
    expect(listing).toMatchObject({ transcripts: [
      { sessionId: latest.session.id, providerId: "ai-studio", turnCount: 1, updatedAt: latest.session.updatedAt },
      { sessionId: newer.session.id, providerId: "gemini", turnCount: 1 },
      { sessionId: older.session.id, providerId: "gemini", turnCount: 1 },
    ] });
    expect(JSON.stringify(listing)).not.toContain('"turns"');
    expect(JSON.stringify(listing)).not.toContain("answer ai-studio-new");
    expect(await runWebCommand(["transcripts", "--full"], options)).toEqual({ transcripts: [latest, newer, older] });
    expect(await runWebCommand(["transcripts", "--provider", "gemini", "--limit", "1"], options))
      .toMatchObject({ transcripts: [{ sessionId: newer.session.id, turnCount: 1 }] });
    expect(await runWebCommand(["transcripts", "--full", "--provider", "gemini", "--limit", "1"], options)).toEqual({ transcripts: [newer] });
    expect(await runWebCommand(["transcripts", "--session", older.session.id], options)).toEqual({ transcripts: [older] });
    expect(await runWebCommand(["transcripts", "--session", older.session.id, "--provider", "ai-studio"], options)).toEqual({ transcripts: [] });
    expect(await runWebCommand(["transcripts", "--session", "missing"], options)).toEqual({ transcripts: [] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("saved ChatGPT and Claude conversations stay readable while every acting command refuses them before anything runs", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-retired-"));
  try {
    const at = new Date().toISOString();
    const directory = join(root, "transcripts");
    const archive = new FileTranscriptArchive({ directory });
    const conversationId = "00000000-1111-2222-3333-444444444444";
    archive.save({ session: { id: "active", providerId: "gemini", mode: "chat", profileSlot: 1, status: "ready", createdAt: at, updatedAt: at }, turns: [] });
    // Records exactly as the removed ChatGPT and Claude web providers left them on disk.
    const seed = (session: Record<string, unknown>, turn: Record<string, unknown>) => {
      const id = String(session.id);
      const path = join(directory, "transcript_" + createHash("sha256").update(id).digest("hex").slice(0, 32) + ".json");
      const text = JSON.stringify({ owner: "tela-web-delegation-transcripts-v1", schemaVersion: 1, archivedAt: at,
        session: { mode: "chat", profileSlot: 2, status: "ready", createdAt: at, updatedAt: at, ...session },
        turns: [{ sessionId: id, createdAt: at, updatedAt: at, ...turn }] }, null, 2) + "\n";
      writeFileSync(path, text, { mode: 0o600 });
      return { path, text };
    };
    const files = [
      seed({ id: "old-saved", providerId: "chatgpt", kind: "saved", ownership: "created", conversationId, accountFingerprint: "a".repeat(64) },
        { id: "t1", status: "failed", submissionState: "unconfirmed", prompt: "unresolved question",
          chatGptRecovery: { questionFingerprint: "a".repeat(43), baselineUserKeys: [], baselineLineageAnchors: [], baselineComplete: true, conversationId } }),
      seed({ id: "old-temporary", providerId: "chatgpt", kind: "temporary" },
        { id: "t2", status: "completed", submissionState: "submitted", prompt: "temporary question", answer: "temporary answer", completedAt: at }),
      seed({ id: "old-claude", providerId: "claude", conversationId: "claude-chat" },
        { id: "t3", status: "completed", submissionState: "submitted", prompt: "claude question", answer: "claude answer", completedAt: at }),
    ];
    const configPath = join(root, "web-delegation.json");
    const config = JSON.stringify({ providers: { chatgpt: { enabled: true, conversationKind: "temporary" }, claude: { enabled: true }, gemini: { enabled: true } } });
    writeFileSync(configPath, config);
    const touched: string[] = [];
    const touch = (name: string) => () => { touched.push(name); throw new Error("unexpected " + name); };
    const options = { paths: { configRoot: root }, archive, listPresentProfiles: () => [1, 2], readPrompt: touch("stdin"), createRuntime: touch("runtime"),
      broker: touch("broker"), handlers: { connect: touch("connect"), inspect: touch("inspect"), models: touch("models") } };

    expect(await runWebCommand(["sessions", "--provider", "chatgpt"], options)).toMatchObject({ sessions: expect.arrayContaining([
      expect.objectContaining({ sessionId: "old-saved", conversationPolicy: expect.objectContaining({ reopenable: false, reason: "provider_retired" }) }),
      expect.objectContaining({ sessionId: "old-temporary" }),
    ]) });
    expect(await runWebCommand(["sessions", "--brief", "--provider", "claude", "--slot", "2"], options))
      .toMatchObject({ sessions: [{ sessionId: "old-claude", firstPromptPreview: "claude question", reopenable: false }] });
    expect((await runWebCommand(["sessions"], options) as { sessions: unknown[] }).sessions).toHaveLength(4);
    expect((await runWebCommand(["transcripts", "--provider", "chatgpt"], options) as { transcripts: unknown[] }).transcripts).toHaveLength(2);
    for (const [index, id] of ["old-saved", "old-temporary", "old-claude"].entries()) {
      expect(await runWebCommand(["transcripts", "--session", id, "--full"], options)).toEqual({ transcripts: [JSON.parse(files[index]!.text)] });
    }
    expect(await runWebCommand(["transcripts", "--session", "old-claude", "--turn", "t3"], options)).toMatchObject({ sessionId: "old-claude", turn: { answer: "claude answer" } });

    for (const [provider, id, replacement] of [["chatgpt", "old-saved", "codex"], ["claude", "old-claude", "claude"]] as const) {
      const p = ["--provider", provider], session = ["--session", id];
      for (const args of [
        ["ask", ...p], ["ask", ...p, ...session], ["ask", ...session], ["ask", ...session, "--rotate"],
        ["connect", ...p], ["inspect", ...p, "--slot", "2"], ["models", ...p, "--slot", "2"], ["capacity", ...p], ["cleanup", ...p, "--slot", "2"],
        ["concurrency", ...p, "--set", "3"], ["profiles", ...p], ["enable", ...p], ["disable", ...p],
        ["steer", ...session, ...p], ["steer", ...session], ["cancel", ...session], ["close", ...session],
      ]) {
        await expect(runWebCommand(args, options), args.join(" ")).rejects.toThrow(
          "web delegation was removed; nothing was sent. Use tela agent ask --provider " + replacement
            + " --cwd <project folder> instead, with the prompt on stdin or in --prompt.");
      }
    }
    expect(touched).toEqual([]);
    for (const { path, text } of files) expect(readFileSync(path, "utf8")).toBe(text);
    expect(readFileSync(configPath, "utf8")).toBe(config);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI persists Gemini Task and transcript together, resumes the exact approval turn, and preserves AI Studio follow-up", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-cli-integration-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  const modelId = "studio-model";
  const conversationId = "00000000-1111-2222-3333-444444444444";
  const geminiConversationId = "gemini-task-1";
  const requests: WebRuntimeRequest[] = [];
  const resumed: string[] = [];
  const prompts: string[] = [];
  const hosts: ControlledBrowserHost[] = [];
  let approvals = 0;
  let deferApproval = true;
  let geminiSubmitted = "";
  const createRuntime: WebRuntimeFactory = async request => {
    requests.push(request);
    if (request.providerId === "gemini") {
      let approved = false;
      const host = new ControlledBrowserHost(async () => {
        let url = "", composerText = "";
        const users: string[] = [];
        const page = {
          async evaluate(source: string) {
            if (source.includes("observeGeminiPage")) return {
              url, ...(users.length ? { conversationId: geminiConversationId } : {}),
              mode: request.mode, loginRequired: false, composerCount: 1, composerEditable: true,
              composerFocused: true, composerText, selectedConnectors: [], userMessages: [...users],
              assistantMessages: approved ? [{ text: "Gemini answer", complete: true, failed: false, busy: false }] : [],
              generating: false,
              approval: {
                cards: approved ? [] : [{
                  fingerprintSeed: "approval", deny: { count: 1 }, allow: { count: 1 },
                  allowOnce: { count: 1 }, allowConversation: { count: 0 }, alwaysAllowCount: 0, unknownCount: 0,
                }],
                activityFingerprint: "fixture", generating: false, answerLength: approved ? 13 : 0,
              },
            };
            if (source.includes("focusGeminiComposer")) return { count: 1, focused: true, text: "" };
            if (source.includes("observeGeminiModelPicker")) return {
              open: true, rows: [{ selectionId: "gemini-model", displayName: "Gemini Model", available: true, locked: false, supportsAuto: true }],
              reasoningEfforts: [],
            };
            if (source.includes("observeGeminiApproval")) return {
              cards: approved ? [] : [{
                fingerprintSeed: "approval", deny: { count: 1 }, allow: { count: 1 },
                allowOnce: { count: 1 }, allowConversation: { count: 0 }, alwaysAllowCount: 0, unknownCount: 0,
              }],
              activityFingerprint: "fixture", generating: false, answerLength: approved ? 13 : 0,
            };
            throw new Error("Unexpected Gemini page evaluation");
          },
          async typeFocusedEditable(text: string) { composerText = text; },
          async insertFocusedText(text: string) { composerText = text; },
          async pressKey(key: string) {
            expect(key).toBe("ENTER");
            prompts.push(composerText);
            users.push(composerText);
            composerText = "";
            url = "https://gemini.google.com/task/" + geminiConversationId;
          },
        } as unknown as BrowserPageAutomation;
        return {
          async navigate(value: string) {
            url = value;
            if (value.endsWith("/task/" + geminiConversationId)) users.push(geminiSubmitted);
          },
          async reveal() {}, async hide() {}, async close() {},
          capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined {
            return capability.key === BROWSER_PAGE_AUTOMATION.key ? page as T : undefined;
          },
        };
      });
      hosts.push(host);
      const provider = new GeminiWebChatProvider({ browserHost: host, profileSlot: request.profileSlot });
      const tasks = new GeminiTaskAdapter({ provider, profileSlot: request.profileSlot, storageDirectory: join(root, "gemini-tasks", "Profile" + request.profileSlot) });
      return {
        provider, geminiTasks: tasks,
        async continueAfterApproval(pending, resume) {
          expect(pending.turn.status).toBe("waiting_approval");
          expect(archive.read(pending.session.id)?.turns[0]?.status).toBe("waiting_approval");
          expect(tasks.listTasks()[0]).toMatchObject({ taskId: pending.taskId, status: "waiting_approval" });
          if (deferApproval) return pending;
          approvals++;
          approved = true;
          return resume();
        },
        async close() { await tasks.close(); await host.close(); },
      };
    }
    const now = new Date().toISOString();
    const model = { selectionId: modelId, displayName: "Studio Model", provider: "ai-studio", mode: "playground",
      available: true, locked: false, supportsAuto: false } as const;
    let turns: DelegationTurn[] = [];
    const provider: WebDelegationProvider = {
      id: "ai-studio",
      async getCapabilities() { return { modes: ["playground"], connectors: false, approvals: false, models: [model] }; },
      getTranscript(session) { return { session, turns, model }; },
      async openSession(input) {
        if (input.conversationId) resumed.push(input.conversationId);
        return { ...input, id: randomUUID(), providerId: "ai-studio", status: "ready", createdAt: now, updatedAt: now };
      },
      async submitTurn(session, input) {
        prompts.push(input.prompt);
        (session as { conversationId?: string }).conversationId = conversationId;
        turns = [{ id: randomUUID(), sessionId: session.id, prompt: input.prompt, answer: "Studio answer", status: "completed",
          submissionState: "submitted", createdAt: now, updatedAt: now, completedAt: now }];
        return turns[0]!;
      },
      async observeTurn() { return undefined; },
      async closeSession() {},
    };
    return { provider, close: async () => {} };
  };
  let prompt = "  Studio 원문\r\nnext line\n";
  const options = { paths: { configRoot: root }, archive, createRuntime, readPrompt: async () => prompt };
  try {
    process.env.TELA_PROFILE_ROOT = root;
    writeFileSync(join(root, "web-delegation.json"), JSON.stringify({ providers: { "ai-studio": { enabled: true } } }));
    expect(await runWebCommand(["models", "--provider", "ai-studio", "--slot", "2"], options))
      .toMatchObject({ providerId: "ai-studio", models: [{ selectionId: modelId, provider: "ai-studio" }] });
    const first = await runWebCommand(["ask", "--slot", "2", "--model", modelId], options) as WebAskCommandResult;
    expect(first.session).toMatchObject({ providerId: "ai-studio", conversationId, profileSlot: 2 });
    expect(first.turn).toMatchObject({ prompt, answer: "Studio answer", status: "completed" });
    expect(first.transcript).toMatchObject({ model: { selectionId: modelId } });
    expect(first.transcript).toMatchObject({ sessionId: first.session.id, turnCount: 1 });
    expect(first.transcript).not.toHaveProperty("turns");
    expect(await runWebCommand(["transcripts", "--session", first.session.id], { archive })).toEqual({ transcripts: [archive.read(first.session.id)] });

    writeFileSync(join(root, "web-delegation.json"), JSON.stringify({ providers: { "ai-studio": { enabled: true }, gemini: { enabled: true, mode: "task" } } }));
    prompt = "  follow-up\n";
    const followUp = await runWebCommand(["ask", "--session", first.session.id], options) as WebAskCommandResult;
    expect(await runWebCommand(["sessions", "--brief", "--slot", "2"], options)).toMatchObject({
      sessions: [{ firstPromptPreview: "Studio 원문 next line", latestPromptPreview: "follow-up", nextAction: "continue" }],
    });
    expect(followUp.session).toMatchObject({ providerId: "ai-studio", conversationId, profileSlot: 2 });
    expect(followUp.session.id).toBe(first.session.id);
    expect(followUp.runtimeSessionId).not.toBe(first.session.id);
    expect(requests.at(-1)).toMatchObject({ providerId: "ai-studio", profileSlot: 2, model: modelId });
    expect(resumed).toEqual([conversationId]);
    const count = requests.length;
    await expect(runWebCommand(["ask", "--session", first.session.id, "--provider", "gemini"], options)).rejects.toThrow("session owner");
    expect(requests).toHaveLength(count);

    expect(await runWebCommand(["models", "--provider", "gemini", "--slot", "1"], options))
      .toMatchObject({ providerId: "gemini", mode: "task", models: [{ selectionId: "gemini-model", mode: "task" }] });
    prompt = "  Gemini 원문\n";
    const pending = await runWebCommand(["ask", "--provider", "gemini"], options) as WebAskCommandResult;
    expect(pending.turn).toMatchObject({ prompt, status: "waiting_approval" });
    expect(pending.taskId).toBeDefined();
    expect(await runWebCommand(["tasks", "--slot", "1"], options)).toMatchObject({ tasks: [{ taskId: pending.taskId,
      archiveSessionId: pending.session.id, status: "waiting_approval", conversationId: geminiConversationId }] });
    expect(await runWebCommand(["transcripts", "--session", pending.session.id], { archive })).toEqual({ transcripts: [archive.read(pending.session.id)] });
    geminiSubmitted = prompt;
    prompt = "different instruction";
    await expect(runWebCommand(["ask", "--session", pending.session.id], options)).rejects.toThrow("resume only observes");
    deferApproval = false;
    prompt = "";
    const gemini = await runWebCommand(["ask", "--session", pending.session.id], options) as WebAskCommandResult;
    expect(gemini.session).toMatchObject({ providerId: "gemini", mode: "task", conversationId: geminiConversationId, profileSlot: 1 });
    expect(gemini.session.id).toBe(pending.session.id);
    expect(gemini.taskId).toBe(pending.taskId);
    expect(gemini.runtimeSessionId).toBeDefined();
    expect(gemini.runtimeSessionId).not.toBe(pending.session.id);
    expect(gemini.turn).toMatchObject({ id: pending.turn.id, prompt: geminiSubmitted, answer: "Gemini answer", status: "completed" });
    expect(await runWebCommand(["tasks", "--slot", "1"], options)).toMatchObject({ tasks: [{ taskId: gemini.taskId,
      sessionId: gemini.runtimeSessionId, status: "completed", conversationId: geminiConversationId }] });
    expect(gemini.transcript?.model).toBeUndefined();
    expect(await runWebCommand(["transcripts", "--provider", "gemini"], { archive })).toEqual({ transcripts: [gemini.transcript] });
    const saved = await runWebCommand(["ask", "--session", gemini.taskId!, "--slot", "1"], options) as WebAskCommandResult;
    expect(saved.transcript).toEqual(gemini.transcript);
    expect(saved.turn).toEqual(gemini.turn);
    expect(prompts).toEqual(["  Studio 원문\r\nnext line\n", "  follow-up\n", "  Gemini 원문\n"]);
    expect(approvals).toBe(1);
    expect(hosts.every(host => host.activeSurfaceCount === 0)).toBe(true);
  } finally {
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
    else process.env.TELA_PROFILE_ROOT = oldRoot;
    await Promise.all(hosts.map(host => host.close())); rmSync(root, { recursive: true, force: true });
  }
});

test("uncertain Gemini Task submission survives transcript failure and exact resume never sends again", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-task-uncertain-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  let submissions = 0, opens = 0, closes = 0;
  let failSave = true;
  const provider: GeminiTaskProvider & WebDelegationProvider = {
    id: "gemini",
    async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
    async openSession(input) {
      opens++;
      return { ...input, id: "uncertain-session", providerId: "gemini", status: "ready", createdAt: taskTime, updatedAt: taskTime };
    },
    async submitTurn() { submissions++; throw new Error("send outcome unconfirmed"); },
    async observeTurn() { throw new Error("unexpected observation"); },
    async closeSession() { closes++; },
    getConversationId() { return undefined; },
    getTurnCheckpoint() { return undefined; },
    restoreTurn() { throw new Error("unexpected restore"); },
    async steerTask() { throw new Error("unexpected steering"); },
    async cancelTurn() { throw new Error("unexpected cancellation"); },
    async approvePendingToolCall() { throw new Error("unexpected approval"); },
    async observeApprovalProgress() { throw new Error("unexpected approval observation"); },
  };
  const createRuntime: WebRuntimeFactory = async request => {
    const adapter = new GeminiTaskAdapter({ provider, profileSlot: request.profileSlot,
      storageDirectory: join(root, "gemini-tasks", "Profile" + request.profileSlot) });
    return { provider, geminiTasks: adapter, close: () => adapter.close() };
  };
  const options = { config: enabledConfig(["gemini"]), createRuntime, readPrompt: async () => "exact prompt",
    archive: { read: archive.read.bind(archive), list: archive.list.bind(archive), markUserContinued: archive.markUserContinued.bind(archive), markRemoteDeleted: archive.markRemoteDeleted.bind(archive), recordRemoteCleanupUnproven: archive.recordRemoteCleanupUnproven.bind(archive), save(input: Parameters<typeof archive.save>[0]) {
      if (failSave) throw new Error("archive unavailable");
      return archive.save(input);
    } } };
  try {
    process.env.TELA_PROFILE_ROOT = root;
    const first = await runWebCommand(["ask", "--provider", "gemini"], options) as WebAskCommandResult;
    expect(first).toMatchObject({ archiveError: "archive unavailable", turn: { status: "failed", prompt: "exact prompt" } });
    expect(first.turn.error).toContain("Task submission outcome is unknown");
    expect(first.turn.completedAt).toBeUndefined();
    expect(first.taskId).toBeDefined();
    expect(await runWebCommand(["tasks"], options)).toMatchObject({ tasks: [{ taskId: first.taskId, status: "interrupted" }] });
    expect(archive.list()).toEqual([]);
    failSave = false;
    const recovered = await runWebCommand(["ask", "--session", first.taskId!], options) as WebAskCommandResult;
    expect(recovered.turn).toEqual(first.turn);
    expect(recovered.taskId).toBe(first.taskId);
    expect(recovered.transcript).toMatchObject({ sessionId: first.session.id, turnCount: 1 });
    expect(await runWebCommand(["transcripts", "--session", first.session.id], options)).toEqual({ transcripts: [archive.read(first.session.id)] });
    const again = await runWebCommand(["ask", "--session", first.session.id], options) as WebAskCommandResult;
    expect(again.turn).toEqual(first.turn);
    expect(archive.list()).toHaveLength(1);
    expect({ opens, submissions, closes }).toEqual({ opens: 1, submissions: 1, closes: 1 });
  } finally {
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
    else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["id_and_url", "url_only"] as const)("completed Gemini Task follow-ups (%s) retain one transcript and never replay an uncertain successor", async identity => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-follow-up-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  const conversationId = identity === "id_and_url" ? "owned-task-conversation" : undefined;
  const conversationUrl = "https://gemini.google.com/tasks/owned-task-route?view=task";
  const checkpoints = new Map<string, NonNullable<GeminiTask["turn"]>>();
  const prompts: string[] = [];
  const opens: unknown[] = [];
  let prompt = "first assignment";
  let status: "completed" | "waiting_approval" = "waiting_approval";
  let uncertain = false;
  let failOpen = false;
  let userTurns: { prompt: string; answer: string }[] = [];
  const provider: GeminiTaskProvider & WebDelegationProvider = {
    id: "gemini",
    async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
    async inspectConversation() { return userTurns.length ? { state: "user_continued", userTurns } : { state: "owned" }; },
    async openSession(input) {
      opens.push(input);
      if (failOpen) throw new Error("Gemini page not found (404)");
      return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", createdAt: taskTime, updatedAt: taskTime };
    },
    async submitTurn(session, input) {
      prompts.push(input.prompt);
      if (prompts.length > 1) {
        expect(session.conversationId).toBe(conversationId);
        expect(session.conversationUrl).toBe(conversationUrl);
        expect(input).toMatchObject({ requireIdle: true });
      }
      if (uncertain) throw new Error("acceptance unknown");
      const id = randomUUID();
      checkpoints.set(id, { id, prompt: input.prompt, createdAt: taskTime,
        baselineUserCount: prompts.length - 1, baselineAssistantCount: prompts.length - 1 });
      return { id, sessionId: session.id, prompt: input.prompt, status: "running", createdAt: taskTime, updatedAt: taskTime };
    },
    async observeTurn(session, id) {
      const checkpoint = checkpoints.get(id)!;
      return { id, sessionId: session.id, prompt: checkpoint.prompt, status,
        ...(status === "completed" ? { answer: "answer to " + checkpoint.prompt, completedAt: taskTime } : {}),
        createdAt: taskTime, updatedAt: taskTime };
    },
    async closeSession() {},
    getConversationId() { return conversationId; },
    getConversationUrl() { return conversationUrl; },
    getTurnCheckpoint(_session, id) { return checkpoints.get(id); },
    restoreTurn() {},
    async steerTask() { throw new Error("unexpected steer"); },
    async cancelTurn() { throw new Error("unexpected cancel"); },
    async approvePendingToolCall() { throw new Error("unexpected approval"); },
    async observeApprovalProgress() { throw new Error("unexpected approval observation"); },
  };
  const createRuntime: WebRuntimeFactory = async request => {
    const adapter = new GeminiTaskAdapter({ provider, profileSlot: request.profileSlot,
      storageDirectory: join(root, "gemini-tasks", "Profile" + request.profileSlot) });
    return { provider, geminiTasks: adapter, close: () => adapter.close() };
  };
  const options = { config: enabledConfig(["gemini"]), archive, createRuntime, readPrompt: async () => prompt };
  const follow = (id: string) => runWebCommand(["ask", "--provider", "gemini", "--slot", "2", "--session", id, "--follow-up"], options) as Promise<WebAskCommandResult>;
  try {
    process.env.TELA_PROFILE_ROOT = root;
    const first = await runWebCommand(["ask", "--provider", "gemini", "--slot", "2"], options) as WebAskCommandResult;
    expect(first.turn.status).toBe("waiting_approval");
    expect(first.session.conversationUrl).toBe(conversationUrl);
    prompt = "second assignment";
    expect(await follow(first.taskId!).catch(error => error)).toMatchObject({ code: "unresolved_turn", submissionState: "not_submitted", message: expect.stringContaining("web steer") });
    expect(prompts).toEqual(["first assignment"]);
    status = "completed";
    // An agent's standard input may never close, so waiting must not read it.
    const completed = await runWebCommand(["ask", "--session", first.session.id, "--wait"],
      { ...options, readPrompt: () => new Promise<string>(() => {}) }) as WebAskCommandResult;
    expect(completed.turn.answer).toBe("answer to first assignment");
    for (const args of [["--wait"], ["--session", first.session.id, "--wait", "--prompt", "x"], ["--session", first.session.id, "--wait", "--follow-up"]]) {
      await expect(runWebCommand(["ask", "--provider", "gemini", ...args], options)).rejects.toThrow("--wait requires --session");
    }
    prompt = "second assignment";
    userTurns = [{ prompt: "my question", answer: "its answer" }];
    const second = await follow(first.taskId!);
    userTurns = [];
    expect(second.userTurns).toMatchObject({ count: 1, turns: [{ prompt: "my question", answer: "its answer" }] });
    expect(second.taskId).not.toBe(first.taskId);
    expect(second.parentTaskId).toBe(first.taskId);
    expect(second.session.id).toBe(first.session.id);
    expect(second.session.conversationId).toBe(conversationId);
    expect(second.turn.answer).toBe("answer to second assignment");
    expect(second.transcript).toMatchObject({ sessionId: first.session.id, conversationUrl, turnCount: 3 });
    expect(second.session.conversationUrl).toBe(conversationUrl);
    expect(second.transcript).not.toHaveProperty("turns");
    expect(JSON.stringify(second)).not.toContain("answer to first assignment");
    expect(archive.read(first.session.id)?.turns.map(turn => turn.answer)).toEqual(["answer to first assignment", "its answer", "answer to second assignment"]);
    expect(opens.at(-1)).toEqual({ mode: "task", profileSlot: 2, ...(conversationId ? { conversationId } : {}), conversationUrl,
      minimumHistory: { userCount: 1, assistantCount: 1 } });
    expect(await runWebCommand(["tasks", "--slot", "2"], options)).toMatchObject({ tasks: expect.arrayContaining([
      expect.objectContaining({ taskId: second.taskId, parentTaskId: first.taskId, archiveSessionId: first.session.id }),
    ]) });
    await expect(follow(first.taskId!)).rejects.toThrow("latest Task");
    prompt = "";
    const original = await runWebCommand(["ask", "--session", first.taskId!, "--slot", "2"], options) as WebAskCommandResult;
    expect(original.turn).toEqual(completed.turn);
    expect(original.transcript?.turnCount).toBe(3);
    await expect(follow(second.taskId!)).rejects.toThrow("standard input");
    prompt = "not sent because reopen failed";
    failOpen = true;
    const rejected = await follow(first.session.id);
    expect(rejected.turn).toMatchObject({ status: "failed", submissionState: "not_submitted" });
    expect(rejected.parentTaskId).toBe(second.taskId);
    expect(opens.at(-1)).toMatchObject({ minimumHistory: { userCount: 2, assistantCount: 2 } });
    expect(prompts).toEqual(["first assignment", "second assignment"]);
    failOpen = false;
    prompt = "third assignment";
    uncertain = true;
    const third = await follow(first.session.id);
    expect(third.parentTaskId).toBe(second.taskId);
    expect(third.turn.error).toContain("unknown");
    expect(third.transcript?.turnCount).toBe(5);
    expect(await follow(first.session.id).catch(error => error)).toMatchObject({ code: "conversation_unavailable", submissionState: "not_submitted", message: expect.stringContaining("completed Task") });
    prompt = "";
    const resumed = await runWebCommand(["ask", "--session", first.session.id], options) as WebAskCommandResult;
    expect(resumed.taskId).toBe(third.taskId);
    expect(resumed.transcript?.turnCount).toBe(5);
    expect(prompts).toEqual(["first assignment", "second assignment", "third assignment"]);
    expect(archive.list()).toHaveLength(1);
  } finally {
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
    else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["follow_up", "cancel", "still_running", "cancel_running", "resume_complete", "resume_running"] as const)("orphaned running Gemini Task handles %s via read-only recovery without replay", async command => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-orphan-recovery-"));
  const logicalSession = "stale-logical-session";
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  const parent = taskFixture({ archiveSessionId: logicalSession, status: "running" });
  const directory = writeTask(root, parent);
  archive.save({ session: { id: logicalSession, providerId: "gemini", mode: "task", profileSlot: 2, status: "ready",
    conversationId: "saved-conversation", createdAt: taskTime, updatedAt: taskTime },
    turns: [{ id: turnId, sessionId: logicalSession, status: "running", prompt: parent.prompt, createdAt: taskTime, updatedAt: taskTime }] });
  let sends = 0, cancels = 0, restores = 0, closes = 0, observations = 0;
  const successorId = otherTaskId;
  const provider: GeminiTaskProvider & WebDelegationProvider = {
    id: "gemini",
    async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
    async openSession(input) {
      expect(input).toMatchObject({ mode: "task", profileSlot: 2, conversationId: "saved-conversation" });
      return { ...input, id: randomUUID(), providerId: "gemini", status: "ready", createdAt: taskTime, updatedAt: taskTime };
    },
    async submitTurn(session, input) {
      sends++;
      expect(input).toMatchObject({ prompt: "next assignment", requireIdle: true });
      return { id: successorId, sessionId: session.id, status: "running", prompt: input.prompt, createdAt: taskTime, updatedAt: taskTime };
    },
    async observeTurn(session, id, readOnly?: boolean) {
      if (id === turnId) {
        if (!command.startsWith("resume")) expect(readOnly).toBe(true);
      }
      const running = (command === "still_running" || command === "cancel_running" || command === "resume_running" && ++observations < 3) && id === turnId && cancels === 0;
      const cancelled = command === "cancel_running" && id === turnId && cancels > 0;
      return { id, sessionId: session.id, status: cancelled ? "cancelled" : running ? "running" : "completed",
        prompt: id === turnId ? parent.prompt : "next assignment",
        ...(!running ? { answer: id === turnId ? "recovered original answer" : "successor answer",
          completedAt: taskTime } : {}), createdAt: taskTime, updatedAt: taskTime };
    },
    async closeSession() { closes++; },
    getConversationId() { return "saved-conversation"; },
    getTurnCheckpoint(_session, id) { return id === turnId ? parent.turn : {
      id: successorId, prompt: "next assignment", createdAt: taskTime, baselineUserCount: 1, baselineAssistantCount: 1,
    }; },
    restoreTurn(_session, checkpoint) { expect(checkpoint.id).toBe(turnId); restores++; },
    async steerTask() { throw Error("unexpected steering"); },
    async cancelTurn() { cancels++; return true; },
    async approvePendingToolCall() { throw Error("unexpected approval"); },
    async observeApprovalProgress() { throw Error("unexpected approval observation"); },
  };
  const options = { archive, config: enabledConfig(["gemini"]), readPrompt: async () => "next assignment",
    createRuntime: async (request: WebRuntimeRequest) => {
      expect(request).toMatchObject({ providerId: "gemini", mode: "task", profileSlot: 2 });
      const adapter = new GeminiTaskAdapter({ provider, profileSlot: 2, storageDirectory: directory });
      return { provider, geminiTasks: adapter, close: () => adapter.close() };
    } };
  try {
    if (command === "resume_complete" || command === "resume_running") {
      const result = await runWebCommand(["ask", "--provider", "gemini", "--slot", "2", "--session", logicalSession],
        { ...options, readPrompt: async () => "" }) as WebAskCommandResult;
      expect({ sends, cancels, restores, closes }).toEqual({ sends: 0, cancels: 0, restores: 1, closes: 1 });
      expect(result.turn).toMatchObject({ status: "completed", answer: "recovered original answer" });
      expect(archive.read(logicalSession)?.turns[0]).toMatchObject({ id: turnId, status: "completed", answer: "recovered original answer" });
      return;
    }
    if (command === "still_running") {
      await expect(runWebCommand(["ask", "--provider", "gemini", "--slot", "2", "--session", logicalSession, "--follow-up"], options))
        .rejects.toThrow("use web steer");
      expect({ sends, cancels }).toEqual({ sends: 0, cancels: 0 });
      expect(archive.read(logicalSession)?.turns[0]).toMatchObject({ id: turnId, status: "running" });
      expect(restores).toBeGreaterThan(0);
      return;
    }
    if (command === "cancel_running") {
      expect(await runWebCommand(["cancel", "--session", logicalSession, "--slot", "2"], options))
        .toMatchObject({ taskId, status: "cancelled", confirmed: true });
      expect({ sends, cancels }).toEqual({ sends: 0, cancels: 1 });
      expect(archive.read(logicalSession)?.turns[0]).toMatchObject({ id: turnId, status: "cancelled" });
      expect(restores).toBeGreaterThan(0);
      return;
    }
    if (command === "follow_up") {
      const result = await runWebCommand(["ask", "--provider", "gemini", "--slot", "2", "--session", logicalSession, "--follow-up"], options) as WebAskCommandResult;
      expect(result).toMatchObject({ parentTaskId: taskId, turn: { status: "completed", answer: "successor answer" } });
      expect(sends).toBe(1);
    } else {
      expect(await runWebCommand(["cancel", "--session", logicalSession, "--slot", "2"], options))
        .toMatchObject({ taskId, status: "completed", confirmed: false });
      expect({ sends, cancels }).toEqual({ sends: 0, cancels: 0 });
    }
    expect(restores).toBeGreaterThan(0);
    expect(archive.read(logicalSession)?.turns[0]).toMatchObject({
      id: turnId, status: "completed", answer: "recovered original answer",
    });
    expect(JSON.parse(readFileSync(join(directory, taskId + ".json"), "utf8")))
      .toMatchObject({ status: "completed", turn: { id: turnId } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("closing a recoverable Gemini Task approval view ends the local wait without replaying or cancelling the Task", async () => {
  let userHide: (() => void) | undefined;
  let closed = 0;
  const interactive: boolean[] = [];
  let observations = 0;
  const page = {
    async mutationRevision() { return 0; },
    async waitForDomMutation(_revision: number, signal: AbortSignal) {
      userHide?.();
      signal.throwIfAborted();
      throw new Error("expected suspension");
    },
  } as unknown as BrowserPageAutomation;
  const host = new ControlledBrowserHost(async () => ({
    async navigate() {}, async reveal() {}, async hide() {}, async close() { closed++; },
    capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined {
      if (capability.key === BROWSER_PAGE_AUTOMATION.key) return page as T;
      if (capability.key === BROWSER_USER_HIDE.key) return { onUserHide(observer: () => void) {
        userHide = observer; return () => { userHide = undefined; };
      } } as T;
      if (capability.key === BROWSER_INSPECTION_INPUT.key) return { setInteractive(value: boolean) { interactive.push(value); } } as T;
      return undefined;
    },
  }));
  await host.acquire({ taskId: "gemini-web-session", epochId: "epoch" });
  const now = new Date().toISOString();
  const pending = {
    taskId: "task", session: { id: "session", providerId: "gemini" as const, mode: "task" as const,
      profileSlot: 1, conversationUrl: "https://gemini.google.com/task/fixture", status: "ready" as const, createdAt: now, updatedAt: now },
    turn: { id: "turn", sessionId: "session", prompt: "q", status: "waiting_approval" as const, createdAt: now, updatedAt: now },
  };
  try {
    expect(await approvalContinuation(host, "gemini") (pending, async () => { observations++; return pending; })).toEqual(pending);
    expect(observations).toBe(1);
    expect(interactive).toEqual([true, false]);
    expect(userHide).toBeUndefined();
  } finally { await host.close(); }
  expect(closed).toBe(1);
});

test("web runtime output helpers ignore EPIPE without hiding other stream errors", async () => {
  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  const other = Object.assign(new Error("no space left"), { code: "ENOSPC" });

  const emitter = new EventEmitter();
  ignoreBrokenPipe(emitter);
  expect(() => emitter.emit("error", epipe)).not.toThrow();
  expect(() => emitter.emit("error", other)).toThrow("no space left");

  expect(await writeStreamIgnoringBrokenPipe({
    write(_chunk, callback) { callback?.(null); return true; },
  }, "ok\n")).toBe(true);

  expect(await writeStreamIgnoringBrokenPipe({
    write(_chunk, callback) { callback?.(epipe); return false; },
  }, "closed\n")).toBe(false);

  expect(await writeStreamIgnoringBrokenPipe({
    write() { throw epipe; },
  }, "sync-closed\n")).toBe(false);

  await expect(writeStreamIgnoringBrokenPipe({
    write(_chunk, callback) { callback?.(other); return false; },
  }, "fail\n")).rejects.toThrow("no space left");

  await expect(writeStreamIgnoringBrokenPipe({
    write() { throw other; },
  }, "sync-fail\n")).rejects.toThrow("no space left");
});

test("web sessions and close are local, filter owners, expose idle state, and refuse unresolved closure", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-session-lifecycle-"));
  try {
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000 - 1000).toISOString();
    const archive = new FileTranscriptArchive({ directory: root });
    const session = { id: "saved", providerId: "gemini", mode: "chat", profileSlot: 2, conversationId: "owned", status: "ready", kind: "saved", createdAt: old, updatedAt: old } as const;
    archive.save({ session, turns: [] });
    archive.save({ session: { ...session, id: "pending", conversationId: "pending", createdAt: now, updatedAt: now },
      turns: [{ id: "intent", sessionId: "pending", prompt: "waiting", status: "running", submissionState: "unconfirmed", createdAt: now, updatedAt: now }] });
    const options = { config: enabledConfig(["gemini"]), archive,
      createRuntime: async (): Promise<never> => { throw new Error("unexpected browser runtime"); },
      readPrompt: async () => "do not send" };
    expect(await runWebCommand(["sessions", "--provider", "gemini", "--slot", "2"], options)).toMatchObject({ sessions: expect.arrayContaining([
      expect.objectContaining({ sessionId: "saved", conversationPolicy: expect.objectContaining({ state: "expired", rotationRecommended: true }) }),
      expect.objectContaining({ sessionId: "pending", conversationPolicy: expect.objectContaining({ state: "active" }) }),
    ]) });
    const brief = await runWebCommand(["sessions", "--brief", "--limit", "1"], options);
    expect(brief).toMatchObject({ sessions: [{ sessionId: "pending", firstPromptPreview: "waiting", nextAction: "recover_turn" }] });
    expect(JSON.stringify(brief)).not.toContain("latestPromptPreview");
    await expect(runWebCommand(["sessions", "--brief", "--limit", "0"], options)).rejects.toThrow("--limit");
    expect(await runWebCommand(["sessions", "--slot", "3"], options)).toEqual({ sessions: [] });
    await expect(runWebCommand(["close", "--session", "pending"], options)).rejects.toThrow("unresolved");
    // A submitted turn whose conversation the provider never showed cannot be
    // recovered, so closing settles it as failed instead of refusing forever.
    const { conversationId: _owned, ...unseen } = session;
    archive.save({ session: { ...unseen, id: "lost", providerId: "gemini", createdAt: now, updatedAt: now },
      turns: [{ id: "sent", sessionId: "lost", prompt: "sent once", status: "running", submissionState: "submitted", createdAt: now, updatedAt: now }] });
    expect(await runWebCommand(["close", "--session", "lost"], options)).toMatchObject({ conversationPolicy: { state: "closed" } });
    expect(archive.read("lost")?.turns[0]).toMatchObject({ status: "failed", submissionState: "submitted", completedAt: expect.any(String) });
    // A Chat whose broker died keeps its observed conversation, so later cleanup can still delete it.
    archive.save({ session: { ...session, id: "orphan", conversationId: "orphaned", createdAt: now, updatedAt: now },
      turns: [{ id: "asked", sessionId: "orphan", prompt: "never answered", status: "running", submissionState: "submitted", createdAt: now, updatedAt: now }] });
    expect(await runWebCommand(["close", "--session", "orphan"], { ...options, broker: async () => ({ status: "not_running" }) }))
      .toMatchObject({ conversationPolicy: { state: "closed" } });
    expect(archive.read("orphan")).toMatchObject({ session: { conversationId: "orphaned" }, turns: [{ status: "cancelled", submissionState: "submitted" }] });
    expect(await runWebCommand(["close", "--session", "saved"], options)).toMatchObject({ conversationPolicy: { state: "closed", reopenable: false } });
    await expect(runWebCommand(["ask", "--session", "saved"], options)).rejects.toThrow("closed");
    expect(archive.read("saved")?.session.conversationId).toBe("owned");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("web ask returns structured existing_draft result by default and allows explicit --replace-draft opt-in", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-existing-draft-cli-"));
  const help = await runWebCommand(["ask", "--help"], { paths: { configRoot: "/nonexistent" } });
  expect(help).toContain("--replace-draft");
  expect(help).toContain("existing_draft");

  const config = enabledConfig(["gemini", "ai-studio"]);
  const archive = new FileTranscriptArchive({ directory: root });
  const seenRequests: WebRuntimeRequest[] = [];
  let draftText = "실수로 친 초안 " + "ㅎ".repeat(90);
  const conversationId = "11111111-2222-3333-4444-555555555555";
  const now = new Date().toISOString();
  archive.save({
    session: { id: "sess-draft", providerId: "gemini", mode: "chat", profileSlot: 1, conversationId, status: "ready", createdAt: now, updatedAt: now },
    turns: [{ id: "t0", sessionId: "sess-draft", status: "completed", prompt: "prior", answer: "ok", submissionState: "submitted", createdAt: now, updatedAt: now, completedAt: now }],
  });
  const createRuntime: WebRuntimeFactory = async request => {
    seenRequests.push(request);
    const provider: WebDelegationProvider = {
      id: "gemini",
      async getCapabilities() {
        return { modes: ["chat"], connectors: true, approvals: true, models: [] };
      },
      async openSession() {
        if (draftText.length > 0 && request.replaceDraft !== true) {
          throw new ExistingDraftError(summarizeExistingDraft(draftText));
        }
        if (request.replaceDraft === true) draftText = "";
        return { id: "runtime-1", providerId: "gemini", mode: "chat", profileSlot: 1, conversationId, status: "ready", createdAt: now, updatedAt: now };
      },
      async submitTurn(session, input) {
        return { id: "t1", sessionId: session.id, status: "completed", prompt: input.prompt, answer: "replaced-and-sent", submissionState: "submitted", createdAt: now, updatedAt: now, completedAt: now };
      },
      async observeTurn() { return undefined; },
      async closeSession() {},
    };
    return { provider, close: async () => {} };
  };
  try {
    await expect(runWebCommand(["ask", "--provider", "ai-studio", "--replace-draft"], {
      config, archive, createRuntime, readPrompt: async () => "hi",
    })).rejects.toThrow("--replace-draft is supported only for Gemini Chat/Task");
    await expect(runWebCommand(["ask", "--session", "sess-draft", "--replace-draft"], {
      config, archive, createRuntime, readPrompt: async () => "   ",
    })).rejects.toThrow("--replace-draft requires a prompt on standard input");

    const printed: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((value?: unknown) => { printed.push(String(value)); });
    const previousExitCode = process.exitCode;
    const previousDiagnosticFile = process.env.TELA_DIAGNOSTIC_FILE;
    process.env.TELA_DIAGNOSTIC_FILE = join(root, "web.diagnostics.jsonl");
    process.exitCode = undefined;
    try {
      await runWebCli(["ask", "--session", "sess-draft"], {
        config, archive, createRuntime, readPrompt: async () => "next prompt",
      });
      expect(Number(process.exitCode)).toBe(1);
    } finally {
      process.exitCode = previousExitCode ?? 0;
      if (previousDiagnosticFile === undefined) delete process.env.TELA_DIAGNOSTIC_FILE; else process.env.TELA_DIAGNOSTIC_FILE = previousDiagnosticFile;
      await new Promise<void>(resolve => setImmediate(resolve));
      logSpy.mockRestore();
    }
    const refused = JSON.parse(printed.at(-1)!) as WebExistingDraftResult;
    expect(refused).toEqual({
      error: "existing_draft",
      providerId: "gemini",
      mode: "chat",
      profileSlot: 1,
      sessionId: "sess-draft",
      submissionState: "not_submitted",
      draft: summarizeExistingDraft(draftText),
      replaceDraftOption: "--replace-draft",
      nextAction: "resolve_draft",
      diagnosticRef: expect.any(String),
    });
    expect(Array.from(refused.draft.preview).length).toBe(80);
    expect(archive.read("sess-draft")?.turns).toHaveLength(1);
    expect(seenRequests.at(-1)?.replaceDraft).toBeUndefined();

    const succeeded = await runWebCommand(["ask", "--session", "sess-draft", "--replace-draft"], {
      config, archive, createRuntime, readPrompt: async () => "next prompt",
    }) as WebAskCommandResult;
    expect(seenRequests.at(-1)?.replaceDraft).toBe(true);
    expect(draftText).toBe("");
    expect(succeeded.turn.status).toBe("completed");
    expect(succeeded.turn.answer).toBe("replaced-and-sent");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["chat", "task"] as const)("Gemini %s ask exposes a pre-mode existing_draft and forwards replacement consent", async mode => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-pre-mode-draft-"));
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  let composerText = "@Tela";
  let selectedMode = mode === "task" ? "chat" : "task";
  let clears = 0, clicks = 0, sends = 0;
  const users: string[] = [];
  const createRuntime: WebRuntimeFactory = async request => {
    let url = "https://gemini.google.com/";
    const page = {
      async evaluate(source: string) {
        if (source.includes("observeGeminiPage")) return {
          url, mode: selectedMode, loginRequired: false, composerCount: 1, composerEditable: true,
          composerFocused: true, composerText, selectedConnectors: [], userMessages: [...users],
          assistantMessages: sends ? [{ text: "Done", complete: true, failed: false, busy: false }] : [],
          generating: false, approval: { cards: [], activityFingerprint: "idle", generating: false, answerLength: 0 },
        };
        if (source.includes("focusGeminiComposer")) return { count: 1, focused: true, text: composerText };
        if (source.includes("document.getAnimations()")) return 0;
        if (source.includes("findGeminiModeTarget")) return { count: 1, point: { x: 20, y: 30 }, hit: true };
        throw Error("Unexpected Gemini evaluation");
      },
      async mutationRevision() { return 0; },
      async clearFocusedEditable() { clears++; composerText = ""; },
      async pointerClick(_point: unknown, _signal: unknown, revalidate: () => Promise<boolean>) {
        expect(await revalidate()).toBe(true);
        clicks++; selectedMode = mode;
      },
      async insertFocusedText(text: string) { composerText = text; },
      async pressKey(key: string) {
        expect(key).toBe("ENTER");
        sends++; users.push(composerText); composerText = "";
        url = "https://gemini.google.com/" + (mode === "task" ? "task" : "app") + "/fixture";
      },
    } as unknown as BrowserPageAutomation;
    const host = new ControlledBrowserHost(async () => ({
      async navigate(value: string) { url = value; },
      async reveal() {}, async hide() {}, async close() {},
      capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined {
        return capability.key === BROWSER_PAGE_AUTOMATION.key ? page as T : undefined;
      },
    }));
    const provider = new GeminiWebChatProvider({ browserHost: host, profileSlot: request.profileSlot });
    const tasks = new GeminiTaskAdapter({ provider, profileSlot: request.profileSlot, storageDirectory: join(root, "tasks") });
    return { provider, geminiTasks: tasks, close: () => tasks.close() };
  };
  const options = { config: enabledConfig(["gemini"]), archive, createRuntime, readPrompt: async () => "Question" };
  const args = ["ask", "--provider", "gemini", "--mode", mode];
  try {
    expect(await runWebCommand(args, options)).toMatchObject({
      error: "existing_draft", submissionState: "not_submitted", draft: { preview: "@Tela", length: 5, truncated: false },
      replaceDraftOption: "--replace-draft",
    });
    expect([clears, clicks, sends, composerText]).toEqual([0, 0, 0, "@Tela"]);
    const result = await runWebCommand([...args, "--replace-draft"], options) as WebAskCommandResult;
    expect(result.turn).toMatchObject({ submissionState: "submitted", status: "completed", answer: "Done" });
    expect([clears, clicks, sends]).toEqual([1, 1, 1]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the canonical Tela Remote name selects this device's own Remote connector only", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const configRoot = mkdtempSync(joinPath(tmpdir(), "tela-connector-"));
  writeFileSync(joinPath(configRoot, "preferences-v1.json"), JSON.stringify({ version: 1, mcpDeviceName: "Desk" }));
  expect(ownRemoteConnectorName("Tela Remote", { configRoot })).toBe("Tela Remote (Desk)");
  expect(ownRemoteConnectorName("Tela Remote (Other)", { configRoot })).toBe("Tela Remote (Other)");
  expect(ownRemoteConnectorName("DevSpace", { configRoot })).toBe("DevSpace");
  expect(ownRemoteConnectorName(undefined, { configRoot })).toBeUndefined();
  rmSync(configRoot, { recursive: true, force: true });
});

test("--replaces rejects invalid flag combinations or ineligible sessions and preserves replacesSessionId through Gemini Task", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-replaces-"));
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  const config = enabledConfig(["gemini"]);
  const now = new Date().toISOString();
  try {
    const oldCreated = archive.save({
      session: { id: "old-created", providerId: "gemini", mode: "chat", profileSlot: 1, kind: "saved", ownership: "created",
        status: "ready", conversationId: "00000000-1111-2222-3333-444444444444", accountFingerprint: "a".repeat(64),
        createdAt: now, updatedAt: now, lastActivityAt: now },
      turns: [{ id: "t1", sessionId: "old-created", status: "failed", submissionState: "submitted", prompt: "old", error: "boom",
        createdAt: now, updatedAt: now, completedAt: now }],
    });
    archive.save({
      session: { id: "old-adopted", providerId: "gemini", mode: "chat", profileSlot: 1, kind: "saved", ownership: "adopted",
        status: "ready", conversationId: "00000000-1111-2222-3333-555555555555", createdAt: now, updatedAt: now },
      turns: [{ id: "t2", sessionId: "old-adopted", status: "completed", prompt: "p", answer: "a", createdAt: now, updatedAt: now, completedAt: now }],
    });
    const options = { config, archive, readPrompt: async () => "retry prompt" };
    await expect(runWebCommand(["ask", "--replaces", "old-created", "--session", "old-created"], options)).rejects.toThrow("--replaces");
    await expect(runWebCommand(["ask", "--replaces", "old-created", "--session", "old-created", "--rotate"], options)).rejects.toThrow("--replaces");
    await expect(runWebCommand(["ask", "--replaces", "missing-session"], options)).rejects.toThrow("Unknown delegation session");
    await expect(runWebCommand(["ask", "--replaces", "old-adopted"], options)).rejects.toThrow("Tela-created");

    const turnId = "22222222-3333-4444-8555-666666666666";
    const provider: GeminiTaskProvider & WebDelegationProvider = {
      id: "gemini",
      async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
      async openSession(input) { return { ...input, id: "rt-1", providerId: "gemini", status: "ready", conversationId: "abcd1234", accountFingerprint: "b".repeat(64), createdAt: now, updatedAt: now }; },
      async submitTurn(session, input) { return { id: turnId, sessionId: session.id, status: "completed", submissionState: "submitted", prompt: input.prompt, answer: "done", createdAt: now, updatedAt: now, completedAt: now }; },
      async observeTurn(session) { return { id: turnId, sessionId: session.id, status: "completed", submissionState: "submitted", prompt: "retry prompt", answer: "done", createdAt: now, updatedAt: now, completedAt: now }; },
      async closeSession() {},
      getConversationId() { return "abcd1234"; },
      getAccountEmail() { return "owner@example.com"; },
      getTurnCheckpoint() { return { id: turnId, prompt: "retry prompt", createdAt: now, baselineUserCount: 0, baselineAssistantCount: 0 }; },
      restoreTurn() {}, async steerTask() {}, async cancelTurn() { return false; },
      async approvePendingToolCall() { throw Error("unused"); }, async observeApprovalProgress() { throw Error("unused"); },
    };
    const taskAdapter = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: join(root, "gemini-tasks", "Profile1") });
    const createRuntime: WebRuntimeFactory = async () => ({ provider, geminiTasks: taskAdapter, close: () => taskAdapter.close() });
    const result = await runWebCommand(["ask", "--provider", "gemini", "--replaces", oldCreated.session.id, "--new", "Old chat unavailable"], { ...options, createRuntime }) as WebAskCommandResult;
    expect(result.session.replacesSessionId).toBe(oldCreated.session.id);
    expect(archive.read(result.session.id)?.session.replacesSessionId).toBe(oldCreated.session.id);
    expect(taskAdapter.listTasks()[0]?.replacesSessionId).toBe(oldCreated.session.id);
    expect(JSON.stringify(result)).not.toContain("Old chat unavailable");
    expect(archive.read(result.session.id)?.session.callerReasonNote).toBe("Old chat unavailable");
    // The profile list reads the account from here; the answer itself does not repeat it.
    expect(archive.read(result.session.id)?.session.accountEmail).toBe("owner@example.com");
    expect(JSON.stringify(await runWebCommand(["sessions", "--brief"], options))).toContain("Old chat unavailable");
    expect(JSON.stringify(await runWebCommand(["sessions"], options))).not.toContain("Old chat unavailable");
    await expect(runWebCommand(["ask", "--reason-note", "why"], options)).rejects.toThrow("replaced by --new");
    await expect(runWebCommand(["ask", "--new", "two\nlines"], options)).rejects.toThrow("--new requires");
    expect(archive.read(oldCreated.session.id)).toEqual(oldCreated);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ask refusal JSON preserves the session and records only structural continuation evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-continuation-test-"));
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  const priorFile = process.env.TELA_DIAGNOSTIC_FILE;
  const priorExit = process.exitCode;
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation(value => { printed.push(String(value)); });
  process.env.TELA_DIAGNOSTIC_FILE = join(root, "web.diagnostics.jsonl");
  try {
    const now = new Date().toISOString();
    const original = archive.save({ session: { id: "private-logical-id", providerId: "gemini", mode: "chat", profileSlot: 1,
      status: "ready", createdAt: now, updatedAt: now }, turns: [] });
    const options = { archive, config: enabledConfig(["gemini"]), readPrompt: async () => "private prompt",
      broker: async () => { throw new ApplicationUpdateAdmissionError(); } };
    await runWebCli(["ask", "--session", original.session.id], options);
    const update = JSON.parse(printed.at(-1)!);
    expect(update).toMatchObject({ error: "application_update_in_progress", message: expect.stringContaining("Nothing was sent"), submissionState: "not_submitted", nextAction: "retry_request" });
    expect(Number(process.exitCode)).toBe(1);
    expect(archive.read(original.session.id)).toEqual(original);
    expect(typeof update.diagnosticRef).toBe("string");
    const incident = readDiagnosticIncident(join(root, "diagnostics"), update.diagnosticRef);
    expect(incident).toMatchObject({ failure: { scope_fingerprint: diagnosticFingerprint(original.session.id), kind: "continue", reason_class: "application_update_in_progress", failure_stage: "broker_start", status: "not_submitted" } });
    expect(JSON.stringify(incident)).not.toContain(original.session.id);
    expect(JSON.stringify(incident)).not.toContain("private prompt");
    for (const error of [
      new CliRefusalError("installed Web broker version does not match the package"),
      new CliRefusalError("packaged launcher requires an installed ownership manifest"),
      new ProfileBrowserInUseError("Profile login setup is still using the browser"),
      new Error("Cannot read broker endpoint"),
    ]) {
      await runWebCli(["ask", "--session", original.session.id], {
        ...options, broker: async () => { throw error; },
      });
      expect(JSON.parse(printed.at(-1)!)).toMatchObject({
        error: "broker_unavailable",
        message: `${error.message}. Nothing was sent. Send the same request again.`,
        submissionState: "not_submitted",
        nextAction: "retry_request",
      });
    }
    // Both provider-open refusals and failed turns use the same public advice,
    // without weakening recovery for a sent or uncertain turn.
    for (const submissionState of ["not_submitted", "submitted", "unconfirmed"] as const) {
      const failure = classifyDelegationFailure({ code: "provider_error", submissionState });
      const expected = { error: "provider_error", submissionState,
        nextAction: submissionState === "not_submitted" ? "retry_once" : "recover_turn" };
      await runWebCli(["ask", "--session", original.session.id], {
        ...options, broker: async () => { throw new WebAskRefusal("provider_error", "Picker unavailable", "provider_open", submissionState); },
      });
      expect(JSON.parse(printed.at(-1)!)).toMatchObject(expected);
      await runWebCli(["ask", "--session", original.session.id], {
        ...options, broker: async () => ({ error: "Picker unavailable", failure }),
      });
      expect(JSON.parse(printed.at(-1)!)).toMatchObject({ ...expected, error: failure.code });
    }
    const uncertain = new WebAskRefusal("submission_unconfirmed", "Connection lost after dispatch", "broker_transport", "unconfirmed");
    await runWebCli(["ask", "--session", original.session.id], { ...options, broker: async () => { throw uncertain; } });
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ error: uncertain.code,
      message: `${uncertain.message}. Delivery is unconfirmed; do not resend. Inspect web sessions or transcripts before sending again.`,
      submissionState: "unconfirmed", nextAction: "recover_turn" });
    expect(archive.read(original.session.id)).toEqual(original);
    await runWebCli(["ask", "--session", "missing"], options);
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ error: "unknown_session", submissionState: "not_submitted", nextAction: "select_session" });
    await expect(runWebCommand(["ask", "--session", original.session.id, "--new", "Other topic"], options)).rejects.toThrow("cannot be combined with --session");
    process.env.TELA_DIAGNOSTIC_FILE = "invalid-relative-path";
    await runWebCli(["ask", "--session", original.session.id], options);
    expect(JSON.parse(printed.at(-1)!)).not.toHaveProperty("diagnosticRef");
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ error: "application_update_in_progress", nextAction: "retry_request" });
  } finally {
    log.mockRestore(); process.exitCode = priorExit ?? 0;
    if (priorFile === undefined) delete process.env.TELA_DIAGNOSTIC_FILE; else process.env.TELA_DIAGNOSTIC_FILE = priorFile;
    await new Promise<void>(resolve => setImmediate(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("web steer resolves saved non-task sessions by provider, mode and slot, supports --provider, and never falls back to Gemini Task", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-steer-route-"));
  try {
    const archive = new FileTranscriptArchive({ directory: join(root, "archive") });
    const now = "2026-12-13T10:00:00.000Z";
    archive.save({
      session: { id: "studio-s1", providerId: "ai-studio", mode: "playground", profileSlot: 3, conversationId: "c-1", status: "ready", createdAt: now, updatedAt: now },
      turns: [{ id: "t-1", sessionId: "studio-s1", status: "running", prompt: "hello", submissionState: "submitted", createdAt: now, updatedAt: now }],
    });
    archive.save({
      session: { id: "gemini-chat-s1", providerId: "gemini", mode: "chat", profileSlot: 2, conversationId: "g-1", status: "ready", createdAt: now, updatedAt: now },
      turns: [{ id: "t-2", sessionId: "gemini-chat-s1", status: "running", prompt: "hi", submissionState: "submitted", createdAt: now, updatedAt: now }],
    });
    const brokerCalls: { scope: unknown; request: unknown }[] = [];
    let runtimeCalls = 0;
    const options = {
      config: enabledConfig(["gemini", "ai-studio"]),
      archive,
      readPrompt: async () => "steer now",
      createRuntime: async () => { runtimeCalls++; throw new Error("unexpected runtime"); },
      broker: async (scope: unknown, request: unknown) => {
        brokerCalls.push({ scope, request });
        return { confirmed: true, steeringStatus: "accepted" };
      },
    };
    // Automatically selects provider, mode, and slot from saved archive without requiring --provider/--slot.
    await runWebCommand(["steer", "--session", "studio-s1"], options);
    expect(brokerCalls.at(-1)).toEqual({
      scope: { providerId: "ai-studio", profileSlot: 3 },
      request: { kind: "control", request: { command: "steer", providerId: "ai-studio", mode: "playground", profileSlot: 3, sessionId: "studio-s1", instruction: "steer now" } },
    });
    // Gemini chat session routes as mode "chat", never as Gemini Task.
    await runWebCommand(["steer", "--session", "gemini-chat-s1"], options);
    expect(brokerCalls.at(-1)).toEqual({
      scope: { providerId: "gemini", profileSlot: 2 },
      request: { kind: "control", request: { command: "steer", providerId: "gemini", mode: "chat", profileSlot: 2, sessionId: "gemini-chat-s1", instruction: "steer now" } },
    });
    // Explicit --provider works when session is not yet in archive.
    await runWebCommand(["steer", "--session", "live-studio-id", "--provider", "ai-studio", "--slot", "2"], options);
    expect(brokerCalls.at(-1)).toEqual({
      scope: { providerId: "ai-studio", profileSlot: 2 },
      request: { kind: "control", request: { command: "steer", providerId: "ai-studio", mode: "playground", profileSlot: 2, sessionId: "live-studio-id", instruction: "steer now" } },
    });
    // Mismatched --provider or --slot is rejected.
    await expect(runWebCommand(["steer", "--session", "studio-s1", "--provider", "gemini"], options)).rejects.toThrow("does not match");
    await expect(runWebCommand(["steer", "--session", "studio-s1", "--slot", "1"], options)).rejects.toThrow("does not match");
    // Disabled provider is rejected before reading stdin.
    let readCount = 0;
    await expect(runWebCommand(["steer", "--session", "studio-s1"], {
      ...options,
      config: parseWebDelegationConfig({ providers: { "ai-studio": { enabled: false } } }),
      readPrompt: async () => { readCount++; return "steer"; },
    })).rejects.toThrow("ai-studio is disabled");
    expect(readCount).toBe(0);
    // Without a broker, non-task sessions refuse instead of falling back to Gemini Task runtime.
    await expect(runWebCommand(["steer", "--session", "gemini-chat-s1"], {
      config: enabledConfig(["gemini"]), archive, readPrompt: async () => "steer",
      createRuntime: async () => { runtimeCalls++; throw new Error("unexpected runtime"); },
    })).rejects.toThrow("No active live turn");
    expect(runtimeCalls).toBe(0);
    // Cancellation resolves the Gemini owner from the archive and rejects --provider.
    await runWebCommand(["cancel", "--session", "gemini-chat-s1"], options);
    expect(brokerCalls.at(-1)).toEqual({
      scope: { providerId: "gemini", profileSlot: 2 },
      request: { kind: "control", request: { command: "cancel", mode: "chat", profileSlot: 2, sessionId: "gemini-chat-s1" } },
    });
    await expect(runWebCommand(["cancel", "--session", "studio-s1", "--provider", "ai-studio"], options)).rejects.toThrow("Unknown web option");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("--attach reads pictures in the caller's process and refuses anything else before asking", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-attach-"));
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("body")]);
    writeFileSync(join(root, "one.png"), png);
    writeFileSync(join(root, "two.txt"), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(join(root, "notes.png"), "text");
    writeFileSync(join(root, "big.png"), Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]));
    const asks: WebAskRequest[] = [];
    let prompt = "look";
    const options = { cwd: root, config: enabledConfig(["gemini", "ai-studio"]), readPrompt: async () => prompt,
      handlers: { ask: (request: WebAskRequest) => { asks.push(request); return { ok: true }; } } };
    const ask = (...args: string[]) => runWebCommand(["ask", "--provider", "gemini", ...args], options);
    await ask("--attach", "one.png", "--attach", join(root, "two.txt"));
    expect(asks[0]?.attachments).toEqual([
      { name: "one.png", mimeType: "image/png", base64: png.toString("base64") },
      { name: "two.txt", mimeType: "image/jpeg", base64: "/9j/4A==" },
    ]);
    await expect(ask("--attach", "notes.png")).rejects.toThrow("only PNG, JPEG, GIF and WebP");
    await expect(ask("--attach", "missing.png")).rejects.toThrow("Cannot attach missing.png");
    await expect(ask("--attach", "big.png")).rejects.toThrow("10 MiB");
    await expect(ask(...Array.from({ length: 11 }, () => ["--attach", "one.png"]).flat())).rejects.toThrow("up to 10");
    await expect(runWebCommand(["ask", "--provider", "ai-studio", "--attach", "one.png"], options)).rejects.toThrow("only for Gemini");
    const controls: unknown[] = [];
    await runWebCommand(["steer", "--session", "running-task", "--attach", "one.png"], { ...options,
      archive: { read: () => undefined } as unknown as FileTranscriptArchive,
      broker: async (_scope, message) => { controls.push(message); return { ok: true }; } });
    expect(controls).toEqual([{ kind: "control", request: { command: "steer", sessionId: "running-task", profileSlot: 1,
      instruction: "look", attachments: [{ name: "one.png", mimeType: "image/png", base64: png.toString("base64") }] } }]);
    prompt = "";
    await expect(ask("--session", "s1", "--attach", "one.png")).rejects.toThrow("requires a prompt");
    expect(asks).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("--cwd opens the folder first, selects Tela Remote and refuses what cannot use it", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-cwd-"));
  try {
    mkdirSync(join(root, "game"));
    const asks: WebAskRequest[] = [], opened: string[] = [];
    let refuse = false;
    const options = { cwd: root, paths: { configRoot: root }, config: enabledConfig(["gemini", "ai-studio"]), readPrompt: async () => "build it",
      openWorkspace: async (path: string) => { if (refuse) throw new Error("outside approved roots"); opened.push(path); return { id: "chatws_1", path }; },
      handlers: { ask: (request: WebAskRequest) => { asks.push(request); return { ok: true }; } } };
    const ask = (...args: string[]) => runWebCommand(["ask", "--provider", "gemini", ...args], options);
    await ask("--cwd", "game");
    expect(opened).toEqual([join(root, "game")]);
    expect(asks[0]).toMatchObject({ prompt: "build it", connector: ownRemoteConnectorName("Tela Remote", { configRoot: root }), workspace: { id: "chatws_1", path: join(root, "game") } });
    await expect(ask("--cwd", "missing")).rejects.toThrow("not a folder");
    await expect(ask("--cwd", "game", "--connector", "DevSpace")).rejects.toThrow("remove --connector");
    await expect(ask("--cwd", "game", "--no-connector")).rejects.toThrow("remove --no-connector");
    await expect(ask("--cwd", "game", "--mode", "chat")).rejects.toThrow("only for Gemini Task");
    await expect(runWebCommand(["ask", "--provider", "ai-studio", "--cwd", "game"], options)).rejects.toThrow("only for Gemini Task");
    refuse = true;
    await expect(ask("--cwd", "game")).rejects.toThrow("tela chat allow-root");
    expect(asks).toHaveLength(1);
    const text = folderInstructions({ id: "chatws_1", path: "/game" }, taskId);
    expect(text).toContain(`open_workspace with path "chatws_1~${taskId}"`);
    expect(text).toContain(`tela web steer --session ${taskId} --attach`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a new Gemini Task gets the caller's folder by default and still goes out as text without it", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-default-folder-"));
  try {
    const asks: WebAskRequest[] = [], reasons: string[] = [];
    let blocked: string | undefined, refuse = false;
    const options = { cwd: root, paths: { configRoot: root }, config: enabledConfig(["gemini", "ai-studio"]), readPrompt: async () => "hi",
      remoteConnectorBlocker: async () => blocked, onTextOnly: (reason: string) => { reasons.push(reason); },
      openWorkspace: async (path: string) => { if (refuse) throw new Error("outside approved roots"); return { id: "chatws_1", path }; },
      handlers: { ask: (request: WebAskRequest) => { asks.push(request); return { ok: true }; } } };
    const ask = async (...args: string[]) => { await runWebCommand(["ask", "--provider", "gemini", ...args], options); return asks.at(-1)!; };
    const workspace = { id: "chatws_1", path: root, optional: true as const };
    expect((await ask()).workspace).toEqual(workspace);
    expect((await ask("--session", "s1", "--rotate")).workspace).toEqual(workspace);
    expect(folderInstructions(workspace, taskId)).toContain("If this needs files or commands");
    for (const args of [["--no-connector"], ["--connector", "DevSpace"], ["--mode", "chat"], ["--session", "s1", "--follow-up"]]) {
      expect((await ask(...args)).workspace).toBeUndefined();
    }
    await runWebCommand(["ask", "--provider", "ai-studio"], options);
    expect(asks.at(-1)?.workspace).toBeUndefined();
    expect(reasons).toEqual([]);
    refuse = true;
    expect(await ask()).not.toHaveProperty("connector");
    refuse = false; blocked = "Tailscale is stopped";
    expect(await ask()).not.toHaveProperty("workspace");
    expect(asks.at(-1)).not.toHaveProperty("connector");
    expect(reasons).toEqual([expect.stringContaining("outside approved roots"), "Tailscale is stopped"]);
    await expect(ask("--cwd", ".")).rejects.toThrow("Tailscale is stopped");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("--no-connector parses cleanly, rejects conflicts with --connector, and rejects AI Studio", async () => {
  const asks: WebAskRequest[] = [];
  const options = {
    config: enabledConfig(["gemini", "ai-studio"]),
    readPrompt: async () => "follow-up prompt",
    handlers: {
      ask: (request: WebAskRequest) => {
        asks.push(request);
        return { ok: true };
      },
    },
  };
  expect(await runWebCommand(["ask", "--help"], options)).toContain("--connector NAME|--no-connector");
  await runWebCommand(["ask", "--provider", "gemini", "--session", "s1", "--follow-up", "--no-connector"], options);
  expect(asks.at(-1)).toMatchObject({ providerId: "gemini", mode: "task", sessionId: "s1", followUp: true, noConnector: true });
  expect(asks.at(-1)?.connector).toBeUndefined();
  await expect(runWebCommand(["ask", "--provider", "gemini", "--session", "s1", "--follow-up", "--connector", "DevSpace", "--no-connector"], options))
    .rejects.toThrow("mutually exclusive");
  await expect(runWebCommand(["ask", "--connector", "DevSpace", "--no-connector"], options))
    .rejects.toThrow("mutually exclusive");
  await expect(runWebCommand(["ask", "--provider", "gemini", "--no-connector", "--no-connector"], options))
    .rejects.toThrow("only once");
  await expect(runWebCommand(["ask", "--provider", "ai-studio", "--no-connector"], options))
    .rejects.toThrow("does not support");
});

test("Gemini Task --follow-up inherits only the immediate confirmed parent connector on the same account/slot/conversation and enforces strict opt-out and boundaries", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-connector-follow-up-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  const accountA = "a".repeat(64);
  const accountB = "b".repeat(64);
  const now = "2026-12-15T10:00:00.000Z";
  const runtimeConnectors: (string | undefined)[] = [];
  const checkpoints = new Map<string, NonNullable<GeminiTask["turn"]>>();
  const conversationByTurn = new Map<string, string>();
  let nextConversationNumber = 0;
  let prompt = "first turn";
  let activeAccount: string | undefined = accountA;
  let activeStatus: "completed" | "failed" = "completed";
  let sends = 0;
  const createRuntime: WebRuntimeFactory = async request => {
    runtimeConnectors.push(request.connector);
    const provider: GeminiTaskProvider & WebDelegationProvider = {
      id: "gemini",
      async getCapabilities() { return { modes: ["task"], connectors: true, approvals: true, models: [] }; },
      async openSession(input) {
        const conversationId = input.conversationId ?? `conv-${++nextConversationNumber}`;
        if (input.expectedAccountFingerprint && activeAccount && input.expectedAccountFingerprint !== activeAccount) {
          throw new WebAskRefusal("target_mismatch", "Current provider account does not match the conversation owner", "provider_open");
        }
        return {
          ...input,
          id: randomUUID(),
          providerId: "gemini",
          status: "ready",
          conversationId,
          conversationUrl: "https://gemini.google.com/app/" + conversationId,
          ...(activeAccount ? { accountFingerprint: activeAccount } : {}),
          createdAt: now,
          updatedAt: now,
        };
      },
      async submitTurn(session, input) {
        sends++;
        const id = randomUUID();
        conversationByTurn.set(id, session.conversationId!);
        checkpoints.set(id, {
          id,
          prompt: input.prompt,
          createdAt: now,
          baselineUserCount: sends - 1,
          baselineAssistantCount: sends - 1,
          ...(request.connector ? { selectedConnector: request.connector } : {}),
        });
        return { id, sessionId: session.id, prompt: input.prompt, status: "running", createdAt: now, updatedAt: now };
      },
      async observeTurn(session, id) {
        const checkpoint = checkpoints.get(id)!;
        return {
          id,
          sessionId: session.id,
          prompt: checkpoint.prompt,
          status: activeStatus,
          ...(activeStatus === "completed" ? { answer: "ok:" + checkpoint.prompt, completedAt: now } : { error: "provider failed" }),
          createdAt: now,
          updatedAt: now,
        };
      },
      async closeSession() {},
      getConversationId(session) { return session.conversationId; },
      getConversationUrl(session) { return session.conversationUrl; },
      getTurnCheckpoint(_session, id) { return checkpoints.get(id); },
      restoreTurn() {},
      async steerTask() { throw new Error("unexpected steer"); },
      async cancelTurn() { throw new Error("unexpected cancel"); },
      async approvePendingToolCall() { throw new Error("unexpected approval"); },
      async observeApprovalProgress() { throw new Error("unexpected approval observation"); },
    };
    const adapter = new GeminiTaskAdapter({
      provider,
      profileSlot: request.profileSlot,
      storageDirectory: join(root, "gemini-tasks", "Profile" + request.profileSlot),
    });
    return { provider, geminiTasks: adapter, close: () => adapter.close() };
  };
  const options = { config: enabledConfig(["gemini"]), archive, createRuntime, readPrompt: async () => prompt };
  try {
    process.env.TELA_PROFILE_ROOT = root;
    // 1. First turn with explicit --connector confirms task.turn.selectedConnector.
    const t1 = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--connector", "Tela Remote (Desk)"], options) as WebAskCommandResult;
    expect(runtimeConnectors.at(-1)).toBe("Tela Remote (Desk)");
    // 2. Follow-up omitting --connector inherits immediate confirmed parent's connector.
    prompt = "second turn";
    const t2 = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", t1.session.id, "--follow-up"], options) as WebAskCommandResult;
    expect(runtimeConnectors.at(-1)).toBe("Tela Remote (Desk)");
    expect(t2.parentTaskId).toBe(t1.taskId);
    // 3. Explicit --connector overrides inherited connector.
    prompt = "third turn";
    const t3 = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", t1.session.id, "--follow-up", "--connector", "OtherTool"], options) as WebAskCommandResult;
    expect(runtimeConnectors.at(-1)).toBe("OtherTool");
    expect(t3.parentTaskId).toBe(t2.taskId);
    // 4. Subsequent omitted follow-up inherits only immediate parent's connector ("OtherTool"), not Turn 1's.
    prompt = "fourth turn";
    const t4 = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", t1.session.id, "--follow-up"], options) as WebAskCommandResult;
    expect(runtimeConnectors.at(-1)).toBe("OtherTool");
    expect(t4.parentTaskId).toBe(t3.taskId);
    // 5. Explicit --no-connector clears inheritance.
    prompt = "fifth turn";
    const t5 = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", t1.session.id, "--follow-up", "--no-connector"], options) as WebAskCommandResult;
    expect(runtimeConnectors.at(-1)).toBeUndefined();
    expect(t5.parentTaskId).toBe(t4.taskId);
    // 6. Next omitted follow-up must NOT resurrect older historical connectors.
    prompt = "sixth turn";
    const t6 = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", t1.session.id, "--follow-up"], options) as WebAskCommandResult;
    expect(runtimeConnectors.at(-1)).toBeUndefined();
    expect(t6.parentTaskId).toBe(t5.taskId);

    // Seed a fresh conversation with confirmed connector for boundary checks.
    prompt = "anchored turn";
    const anchored = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--connector", "Tela Remote (Desk)"], options) as WebAskCommandResult;
    expect(runtimeConnectors.at(-1)).toBe("Tela Remote (Desk)");

    // Different conversation in the same slot/account does not inherit from anchored.
    prompt = "other conv turn 1";
    const otherConv = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1"], options) as WebAskCommandResult;
    expect(runtimeConnectors.at(-1)).toBeUndefined();
    prompt = "other conv turn 2";
    await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", otherConv.session.id, "--follow-up"], options);
    expect(runtimeConnectors.at(-1)).toBeUndefined();

    // Different slot is refused before opening runtime.
    const beforeSlotCount = runtimeConnectors.length;
    prompt = "wrong slot";
    expect(await runWebCommand(["ask", "--provider", "gemini", "--slot", "2", "--session", anchored.session.id, "--follow-up"], options).catch(e => e))
      .toMatchObject({ code: "target_mismatch", submissionState: "not_submitted" });
    expect(runtimeConnectors.length).toBe(beforeSlotCount);

    // Rotation (--rotate) starts a new conversation without inheriting connector.
    prompt = "rotated prompt";
    await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", anchored.session.id, "--rotate"], options);
    expect(runtimeConnectors.at(-1)).toBeUndefined();

    // Brand-new request (no --session) does not inherit connector.
    prompt = "fresh prompt";
    await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--new", "Fresh"], options);
    expect(runtimeConnectors.at(-1)).toBeUndefined();

    // Replacement retry (--replaces) does not inherit connector.
    prompt = "replacement prompt";
    await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--replaces", anchored.session.id], options);
    expect(runtimeConnectors.at(-1)).toBeUndefined();

    // Read-only observation (empty stdin) does not inherit connector or send.
    const sendsBeforeObserve = sends;
    prompt = "";
    await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", anchored.session.id], options);
    expect(runtimeConnectors.at(-1)).toBeUndefined();
    expect(sends).toBe(sendsBeforeObserve);

    // Failed task (submitted failure) cannot be followed up and does not inherit connector.
    activeStatus = "failed";
    prompt = "will fail";
    const failedTask = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--new", "Fails", "--connector", "Tela Remote (Desk)"], options) as WebAskCommandResult;
    expect(failedTask.turn.status).toBe("failed");
    activeStatus = "completed";
    const sendsBeforeFailedFollow = sends;
    prompt = "follow failed";
    expect(await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", failedTask.taskId!, "--follow-up"], options).catch(e => e))
      .toMatchObject({ code: "conversation_unavailable", submissionState: "not_submitted" });
    expect(runtimeConnectors.at(-1)).toBeUndefined();
    expect(sends).toBe(sendsBeforeFailedFollow);

    // Unverified/missing accountFingerprint on parent does NOT auto-inherit connector.
    activeAccount = undefined;
    prompt = "unverified account turn";
    const unverified = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--connector", "Tela Remote (Desk)"], options) as WebAskCommandResult;
    expect(runtimeConnectors.at(-1)).toBe("Tela Remote (Desk)");
    prompt = "unverified follow-up";
    await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", unverified.session.id, "--follow-up"], options);
    expect(runtimeConnectors.at(-1)).toBeUndefined();

    // Mismatched live account refuses before submission and does not send.
    activeAccount = accountB;
    const sendsBeforeMismatch = sends;
    prompt = "wrong live account";
    const mismatched = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", anchored.session.id, "--follow-up"], options) as WebAskCommandResult;
    expect(mismatched.turn).toMatchObject({
      status: "failed",
      submissionState: "not_submitted",
      error: expect.stringContaining("account"),
    });
    expect(sends).toBe(sendsBeforeMismatch);

    // Stale pre-check vs authoritative adapter task state refuses not_submitted instead of sending without tool.
    activeAccount = accountA;
    const sendsBeforeStale = sends;
    prompt = "stale check";
    expect(await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", anchored.session.id, "--follow-up"], {
      ...options,
      listGeminiTasks: () => [],
    }).catch(e => e)).toMatchObject({ code: "target_mismatch", submissionState: "not_submitted" });
    expect(sends).toBe(sendsBeforeStale);

    // Ambiguous session (two sibling heads in same archiveSessionId) refuses before submission.
    const taskDir = join(root, "gemini-tasks", "Profile1");
    const siblingId = randomUUID();
    const anchoredRaw = JSON.parse(readFileSync(join(taskDir, anchored.taskId! + ".json"), "utf8")) as GeminiTask;
    writeFileSync(join(taskDir, siblingId + ".json"), JSON.stringify({ ...anchoredRaw, taskId: siblingId }));
    const sendsBeforeAmbiguous = sends;
    prompt = "ambiguous follow-up";
    expect(await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", anchored.session.id, "--follow-up"], options).catch(e => e))
      .toMatchObject({ code: "unknown_session", submissionState: "not_submitted" });
    expect(sends).toBe(sendsBeforeAmbiguous);
  } finally {
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
    else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Gemini Task --follow-up invokes the real connector selector on inherited tool and refuses not_submitted if unavailable", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-real-connector-follow-up-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
  const connector = "Tela Remote (Desk)";
  const users: string[] = [];
  const assistants: { text: string; complete: boolean; failed: boolean; busy: boolean }[] = [];
  const observedConnectorsAtSend: string[][] = [];
  let connectorAvailable = true;
  let connectorSelectorCalls = 0;
  let promptInserts = 0;
  let enterPresses = 0;
  let prompt = "first task";
  const createRuntime: WebRuntimeFactory = async request => {
    let url = "https://gemini.google.com/app";
    let composerText = "";
    let selectedConnectors: string[] = [];
    const page = {
      async evaluate(source: string) {
        if (source.includes("observeGeminiPage")) return {
          url, conversationId: url.endsWith("/task-conn-1") ? "task-conn-1" : undefined,
          mode: "task", explicitMode: "task", loginRequired: false,
          accountEmail: "owner@example.com",
          composerCount: 1, composerEditable: true, composerFocused: true, composerText,
          selectedConnectors: [...selectedConnectors],
          userMessages: [...users], assistantMessages: [...assistants], generating: false,
          approval: { cards: [], activityFingerprint: "idle", generating: false, answerLength: 0 },
        };
        if (source.includes("inspectGeminiComposer")) return {
          url, count: 1, editable: true, focused: true,
          text: selectedConnectors.length ? composerText.trim() : composerText, rawText: composerText,
          selectedConnectors: [...selectedConnectors],
        };
        if (source.includes("focusGeminiComposer")) {
          return source.includes("count:") ? { count: 1, focused: true, text: selectedConnectors.length ? composerText.trim() : composerText } : true;
        }
        if (source.includes("observeGeminiApproval")) return { cardCount: 0, cards: [] };
        if (source.includes("findGeminiConnectorSuggestion")) {
          connectorSelectorCalls++;
          if (!connectorAvailable) return { count: 2, reasonClass: "ambiguous" };
          return { count: 1, hit: true, point: { x: 40, y: 50 }, reasonClass: "ready" };
        }
        if (source.includes("document.getAnimations()")) return 0;
        throw Error("Unexpected Gemini evaluation: " + source.slice(0, 80));
      },
      async mutationRevision() { return 0; },
      async waitForDomMutation() {},
      async clearFocusedEditable() { composerText = ""; selectedConnectors = []; },
      async typeFocusedEditable(text: string) { composerText = text; },
      async pointerClick(_point: unknown, _signal: unknown, revalidate?: () => Promise<boolean>) {
        if (revalidate) expect(await revalidate()).toBe(true);
        composerText = " ";
        selectedConnectors = [connector];
      },
      async insertFocusedText(text: string) {
        promptInserts++;
        composerText = (selectedConnectors.length ? " " : "") + text;
      },
      async pressKey(key: string) {
        expect(key).toBe("ENTER");
        enterPresses++;
        url = "https://gemini.google.com/app/task-conn-1";
        observedConnectorsAtSend.push([...selectedConnectors]);
        users.push((selectedConnectors.length ? "@" + selectedConnectors[0] + " " : "") + composerText.trim());
        assistants.push({ text: "done " + users.length, complete: true, failed: false, busy: false });
        composerText = "";
        selectedConnectors = [];
      },
    } as unknown as BrowserPageAutomation;
    const host = new ControlledBrowserHost(async () => ({
      async navigate(value: string) { url = value; },
      async reveal() {}, async hide() {}, async close() {},
      capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined {
        return capability.key === BROWSER_PAGE_AUTOMATION.key ? page as T : undefined;
      },
    }));
    const provider = new GeminiWebChatProvider({
      browserHost: host,
      profileSlot: request.profileSlot,
      ...(request.connector ? { connectorName: request.connector } : {}),
    });
    const tasks = new GeminiTaskAdapter({
      provider,
      profileSlot: request.profileSlot,
      storageDirectory: join(root, "gemini-tasks", "Profile" + request.profileSlot),
    });
    return { provider, geminiTasks: tasks, close: () => tasks.close() };
  };
  const options = { config: enabledConfig(["gemini"]), archive, createRuntime, readPrompt: async () => prompt };
  try {
    process.env.TELA_PROFILE_ROOT = root;
    const first = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--connector", connector], options) as WebAskCommandResult;
    expect(first.turn.status).toBe("completed");
    expect(observedConnectorsAtSend).toEqual([[connector]]);
    const firstTask = JSON.parse(readFileSync(join(root, "gemini-tasks", "Profile1", first.taskId! + ".json"), "utf8")) as GeminiTask;
    expect(firstTask.turn?.selectedConnector).toBe(connector);

    // When the inherited connector cannot be selected, fail not_submitted and NEVER send without the tool.
    connectorAvailable = false;
    prompt = "must not send without tool";
    const selectorCallsBeforeFailure = connectorSelectorCalls;
    const insertsBeforeFailure = promptInserts;
    const entersBeforeFailure = enterPresses;
    const blocked = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", first.session.id, "--follow-up"], options) as WebAskCommandResult;
    expect(blocked.turn).toMatchObject({
      status: "failed",
      submissionState: "not_submitted",
      code: "target_mismatch",
      error: expect.stringContaining("Connector"),
    });
    expect(connectorSelectorCalls).toBeGreaterThan(selectorCallsBeforeFailure);
    expect(promptInserts).toBe(insertsBeforeFailure);
    expect(enterPresses).toBe(entersBeforeFailure);

    // When selectable again, omitted --follow-up selects and submits WITH the inherited connector.
    connectorAvailable = true;
    prompt = "second task with inherited tool";
    const selectorCallsBeforeSecond = connectorSelectorCalls;
    const second = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", first.session.id, "--follow-up"], options) as WebAskCommandResult;
    expect(second.turn).toMatchObject({ status: "completed" });
    expect(connectorSelectorCalls).toBeGreaterThan(selectorCallsBeforeSecond);
    expect(observedConnectorsAtSend).toEqual([[connector], [connector]]);
    const secondTask = JSON.parse(readFileSync(join(root, "gemini-tasks", "Profile1", second.taskId! + ".json"), "utf8")) as GeminiTask;
    expect(secondTask.turn?.selectedConnector).toBe(connector);

    // Explicit --no-connector sends without calling connector selection, and clears subsequent inheritance.
    prompt = "third task without tool";
    const selectorCallsBeforeOptOut = connectorSelectorCalls;
    const third = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", first.session.id, "--follow-up", "--no-connector"], options) as WebAskCommandResult;
    expect(third.turn.status).toBe("completed");
    expect(connectorSelectorCalls).toBe(selectorCallsBeforeOptOut);
    expect(observedConnectorsAtSend).toEqual([[connector], [connector], []]);
    const thirdTask = JSON.parse(readFileSync(join(root, "gemini-tasks", "Profile1", third.taskId! + ".json"), "utf8")) as GeminiTask;
    expect(thirdTask.turn?.selectedConnector).toBeUndefined();

    prompt = "fourth task stays without tool";
    const fourth = await runWebCommand(["ask", "--provider", "gemini", "--slot", "1", "--session", first.session.id, "--follow-up"], options) as WebAskCommandResult;
    expect(fourth.turn.status).toBe("completed");
    expect(connectorSelectorCalls).toBe(selectorCallsBeforeOptOut);
    expect(observedConnectorsAtSend).toEqual([[connector], [connector], [], []]);
  } finally {
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
    else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test("web ask and web capacity validate --owner, respect TELA_WEB_OWNER on ask only, and reject --owner with --wait-idle", async () => {
  const previousOwner = process.env.TELA_WEB_OWNER;
  const calls: WebAskRequest[] = [];
  const options = {
    config: enabledConfig(["ai-studio"]),
    readPrompt: async () => "question",
    handlers: { ask(request: WebAskRequest) { calls.push(request); return { ok: true }; } },
  };
  try {
    delete process.env.TELA_WEB_OWNER;
    await runWebCommand(["ask", "--owner", "  agent-1  "], options);
    expect(calls.at(-1)?.owner).toBe("agent-1");

    process.env.TELA_WEB_OWNER = "env-owner-2";
    await runWebCommand(["ask"], options);
    expect(calls.at(-1)?.owner).toBe("env-owner-2");
    await runWebCommand(["ask", "--owner", "explicit-3"], options);
    expect(calls.at(-1)?.owner).toBe("explicit-3");

    // TELA_WEB_OWNER must not silently alter unscoped web capacity output.
    const cap = await runWebCommand(["capacity", "--provider", "ai-studio"], { config: parseWebDelegationConfig({}) }) as Record<string, unknown>;
    expect(cap).not.toHaveProperty("owner");
    expect(cap).not.toHaveProperty("ownerActive");

    await expect(runWebCommand(["capacity", "--owner", "agent-1", "--wait-idle"], { config: parseWebDelegationConfig({}) }))
      .rejects.toThrow("cannot be combined with --wait-idle");
    await expect(runWebCommand(["ask", "--owner", "bad\nowner"], options)).rejects.toThrow("single printable line");
    await expect(runWebCommand(["capacity", "--owner", "a".repeat(129)], { config: parseWebDelegationConfig({}) }))
      .rejects.toThrow("at most 128 characters");
    expect(await runWebCommand(["capacity", "--help"], options)).toContain("--owner ID");
  } finally {
    if (previousOwner === undefined) delete process.env.TELA_WEB_OWNER;
    else process.env.TELA_WEB_OWNER = previousOwner;
  }
});

test("web config, disable, and approval manage onboarding state while preserving explicit off, concurrency, and existing session owners", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-onboarding-cli-"));
  try {
    const paths = { configRoot: root };
    const initial = await runWebCommand(["config"], { paths }) as {
      approvalAutomation: string;
      enabledProviders: string[];
      providers: Record<string, { enabled: boolean; concurrency: number }>;
    };
    expect(initial.approvalAutomation).toBe("full_access");
    expect(initial.enabledProviders).toEqual([]);
    expect(initial.providers.gemini).toMatchObject({ enabled: false, concurrency: 2 });
    expect(initial.providers["ai-studio"]).toMatchObject({ enabled: false, concurrency: 2 });
    expect(await runWebCommand(["approval"], { paths })).toEqual({ approvalAutomation: "full_access" });

    expect(await runWebCommand(["approval", "--set", "off"], { paths })).toEqual({ approvalAutomation: "off" });
    await runWebCommand(["concurrency", "--provider", "gemini", "--slot", "2", "--set", "4"], { paths });
    writeFileSync(join(root, "web-delegation.json"), JSON.stringify({
      approvalAutomation: "off",
      providers: {
        "ai-studio": { enabled: true },
        gemini: { enabled: true, profileConcurrency: { "2": 4 } },
      },
    }));
    const disabled = await runWebCommand(["disable", "--provider", "ai-studio"], { paths });
    expect(disabled).toEqual({ providerId: "ai-studio", enabled: false, enabledProviders: ["gemini"] });
    const afterDisable = await runWebCommand(["config"], { paths }) as {
      approvalAutomation: string;
      enabledProviders: string[];
      providers: Record<string, { enabled: boolean; concurrency: number; profileConcurrency?: Record<string, number> }>;
    };
    expect(afterDisable.approvalAutomation).toBe("off");
    expect(afterDisable.enabledProviders).toEqual(["gemini"]);
    expect(afterDisable.providers.gemini?.profileConcurrency).toEqual({ "2": 4 });

    const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
    const now = new Date().toISOString();
    archive.save({
      session: { id: "studio-owned", providerId: "ai-studio", mode: "playground", profileSlot: 1,
        conversationId: "conv-1", status: "ready", createdAt: now, updatedAt: now },
      turns: [],
    });
    let runtimeStarts = 0;
    await expect(runWebCommand(["ask", "--session", "studio-owned"], {
      paths, archive, readPrompt: async () => "continue",
      createRuntime: async () => { runtimeStarts++; throw new Error("unexpected runtime"); },
    })).rejects.toThrow("ai-studio is disabled");
    expect(runtimeStarts).toBe(0);

    await expect(runWebCommand(["disable"], { paths })).rejects.toThrow("requires --provider");
    await expect(runWebCommand(["approval", "--set", "always"], { paths })).rejects.toThrow("off or full_access");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an already-enabled provider is not automatically disabled when login is required", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-auth-keep-enabled-"));
  try {
    const configPath = join(root, "web-delegation.json");
    writeFileSync(configPath, JSON.stringify({ approvalAutomation: "off", providers: { "ai-studio": { enabled: true } } }));
    const archive = new FileTranscriptArchive({ directory: join(root, "transcripts") });
    const createRuntime: WebRuntimeFactory = async () => ({
      provider: {
        id: "ai-studio",
        async getCapabilities() { return { modes: ["playground"], connectors: false, approvals: false, models: [] }; },
        async openSession() {
          throw new DelegationProviderFailureError("Google sign-in required",
            classifyDelegationFailure({ code: "authentication_required", detail: "Google sign-in required", submissionState: "not_submitted" }));
        },
        async submitTurn() { throw new Error("never submit"); },
        async observeTurn() { return undefined; },
        async closeSession() {},
      },
      async close() {},
    });
    const error = await runWebCommand(["ask", "--provider", "ai-studio"], {
      paths: { configRoot: root }, archive, createRuntime, readPrompt: async () => "hello",
    }).catch(e => e);
    expect(error).toMatchObject({ code: "authentication_required", submissionState: "not_submitted" });
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
      approvalAutomation: "off",
      providers: { "ai-studio": { enabled: true } },
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("per-profile disable/enable, aliases, single-eligible slot selection, and off-profile local reads work end-to-end", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-profile-controls-cli-"));
  try {
    const paths = { configRoot: root };
    const configPath = join(root, "web-delegation.json");
    writeFileSync(configPath, JSON.stringify({
      approvalAutomation: "off",
      providers: {
        "ai-studio": { enabled: true, profileConcurrency: { "2": 4 } },
        gemini: { enabled: true },
      },
    }));
    const presentByProvider: Record<WebProviderId, number[]> = {
      "ai-studio": [1, 2],
      gemini: [1, 2],
    };
    const listPresentProfiles = (provider: WebProviderId) => presentByProvider[provider];

    // Fresh unconnected provider/slot cannot be enabled without connect.
    await expect(runWebCommand(["enable", "--provider", "ai-studio"], { paths, listPresentProfiles: () => [] }))
      .rejects.toThrow("tela web connect --provider ai-studio");
    await expect(runWebCommand(["enable", "--provider", "ai-studio", "--slot", "5"], { paths, listPresentProfiles }))
      .rejects.toThrow("tela web connect --provider ai-studio --slot 5");

    // Set alias and disable AI Studio slot 2 independently while slot 1 stays usable.
    const labeled = await runWebCommand(["profiles", "--provider", "ai-studio", "--slot", "2", "--set-alias", "Work"], { paths, listPresentProfiles });
    expect(labeled).toMatchObject({ providerId: "ai-studio", profileSlot: 2, alias: "Work", present: true, enabled: true, effectiveState: "enabled", concurrency: 4 });
    const disabled2 = await runWebCommand(["disable", "--profile", "work"], { paths, listPresentProfiles });
    expect(disabled2).toEqual({
      providerId: "ai-studio", profileSlot: 2, alias: "Work",
      providerEnabled: true, profileEnabled: false, enabled: false, effectiveState: "disabled_by_profile",
    });

    // Listing profiles and web config reflect isolated per-profile state without mutating concurrency.
    const listed = await runWebCommand(["profiles", "--provider", "ai-studio"], { paths, listPresentProfiles }) as { profiles: unknown[] };
    expect(listed.profiles).toEqual([
      { providerId: "ai-studio", profileSlot: 1, present: true, providerEnabled: true, enabled: true, effectiveState: "enabled", concurrency: 2 },
      { providerId: "ai-studio", profileSlot: 2, alias: "Work", present: true, providerEnabled: true, profileEnabled: false, enabled: false, effectiveState: "disabled_by_profile", concurrency: 4 },
    ]);
    // A profile shows the account its latest conversation used.
    const record = (accountEmail: string, updatedAt: string) => ({ session: { providerId: "ai-studio", profileSlot: 2, accountEmail, updatedAt }, turns: [] });
    const accounts = { list: () => [record("old@example.com", "2026-01-01T00:00:00Z"), record("new@example.com", "2026-01-02T00:00:00Z")] };
    expect(await runWebCommand(["profiles", "--provider", "ai-studio"], { paths, listPresentProfiles, archive: accounts as never }))
      .toMatchObject({ profiles: [{ profileSlot: 1 }, { profileSlot: 2, account: "new@example.com" }] });
    const cfg = await runWebCommand(["config"], { paths }) as { providers: Record<string, { profiles?: unknown }> };
    expect(cfg.providers["ai-studio"]?.profiles).toEqual({ "2": { alias: "Work", enabled: false } });

    // New ask targeting disabled slot 2 (by --slot or --profile) is refused without invoking runtime.
    let askCalls: WebAskRequest[] = [];
    const handlers = { ask: (req: WebAskRequest) => { askCalls.push(req); return { ok: true }; } };
    await expect(runWebCommand(["ask", "--provider", "ai-studio", "--slot", "2"], { paths, listPresentProfiles, handlers, readPrompt: async () => "hi" }))
      .rejects.toThrow('ai-studio slot 2 ("Work") is disabled');
    await expect(runWebCommand(["ask", "--profile", "Work"], { paths, listPresentProfiles, handlers, readPrompt: async () => "hi" }))
      .rejects.toThrow('ai-studio slot 2 ("Work") is disabled');
    await expect(runWebCommand(["ask", "--provider", "ai-studio", "--slot", "1", "--profile", "Work"], { paths, listPresentProfiles, handlers, readPrompt: async () => "hi" }))
      .rejects.toThrow("cannot be combined");
    expect(askCalls).toHaveLength(0);

    // Slot 1 remains usable, and omitted slot selects sole eligible slot 1 automatically.
    await runWebCommand(["ask", "--provider", "ai-studio"], { paths, listPresentProfiles, handlers, readPrompt: async () => "hi" });
    expect(askCalls.at(-1)?.profileSlot).toBe(1);

    // If slot 1 is turned off and slot 2 is turned on, omitted slot naturally selects sole eligible slot 2.
    await runWebCommand(["enable", "--provider", "ai-studio", "--slot", "2"], { paths, listPresentProfiles });
    await runWebCommand(["disable", "--provider", "ai-studio", "--slot", "1"], { paths, listPresentProfiles });
    await runWebCommand(["ask", "--provider", "ai-studio"], { paths, listPresentProfiles, handlers, readPrompt: async () => "hi" });
    expect(askCalls.at(-1)?.profileSlot).toBe(2);

    // If multiple slots are enabled while slot 1 is off, omitted slot refuses clearly.
    presentByProvider["ai-studio"] = [1, 2, 3];
    await expect(runWebCommand(["ask", "--provider", "ai-studio"], { paths, listPresentProfiles, handlers, readPrompt: async () => "hi" }))
      .rejects.toThrow("Multiple ai-studio profiles are enabled");
    await runWebCommand(["ask", "--profile", "Work"], { paths, listPresentProfiles, handlers, readPrompt: async () => "hi" });
    expect(askCalls.at(-1)?.profileSlot).toBe(2);

    // Disabling provider master then safely re-enabling preserves per-profile off override on slot 1.
    await runWebCommand(["disable", "--provider", "ai-studio"], { paths, listPresentProfiles });
    const reEnabledProvider = await runWebCommand(["enable", "--provider", "ai-studio"], { paths, listPresentProfiles });
    expect(reEnabledProvider).toEqual({ providerId: "ai-studio", enabled: true, enabledProviders: ["gemini", "ai-studio"] });
    await expect(runWebCommand(["ask", "--provider", "ai-studio", "--slot", "1"], { paths, listPresentProfiles, handlers, readPrompt: async () => "hi" }))
      .rejects.toThrow("ai-studio slot 1 is disabled");

    // Off profile keeps existing accepted work (Gemini Task observation/cancel)
    // and local reads obtainable, while refusing new turns/follow-ups and verifying session ownership first.
    const archive = new FileTranscriptArchive({ directory: join(root, "archive") });
    const now = new Date().toISOString();
    archive.save({
      session: { id: "studio-slot1-session", providerId: "ai-studio", mode: "playground", profileSlot: 1, status: "ready", conversationId: "prompt-1", createdAt: now, updatedAt: now },
      turns: [{ id: "studio-turn", sessionId: "studio-slot1-session", prompt: "orig", answer: "ok", status: "completed", submissionState: "submitted", createdAt: now, updatedAt: now, completedAt: now }],
    });
    let runtimeCalls = 0;
    const createRuntime: WebRuntimeFactory = async () => { runtimeCalls++; throw new Error("unexpected runtime"); };
    // Wrong slot on existing session fails target_mismatch BEFORE opening remote.
    await expect(runWebCommand(["ask", "--session", "studio-slot1-session", "--slot", "2"], {
      paths, archive, listPresentProfiles, createRuntime, readPrompt: async () => "",
    })).rejects.toThrow("does not match the session owner");
    expect(runtimeCalls).toBe(0);
    // Non-empty new turn on disabled slot 1 is refused BEFORE opening remote.
    await expect(runWebCommand(["ask", "--session", "studio-slot1-session"], {
      paths, archive, listPresentProfiles, createRuntime, readPrompt: async () => "new turn",
    })).rejects.toThrow("ai-studio slot 1 is disabled");
    expect(runtimeCalls).toBe(0);
    // Disabled Gemini profile still permits web cancel and archived reads.
    await runWebCommand(["disable", "--provider", "gemini", "--slot", "2"], { paths, listPresentProfiles });
    const brokerCalls: unknown[] = [];
    const cancelled = await runWebCommand(["cancel", "--provider", "gemini"].slice(0, 1).concat(["--session", "gem-task", "--slot", "2"]), {
      paths, archive, listPresentProfiles, broker: async (scope, req) => { brokerCalls.push({ scope, req }); return { cancelled: true }; },
    });
    expect(cancelled).toEqual({ cancelled: true });
    expect(brokerCalls).toEqual([{ scope: { providerId: "gemini", profileSlot: 2 }, req: { kind: "control", request: { command: "cancel", sessionId: "gem-task", profileSlot: 2 } } }]);
    expect(await runWebCommand(["transcripts", "--provider", "ai-studio"], { paths, archive })).toMatchObject({ transcripts: [{ sessionId: "studio-slot1-session" }] });
    expect(await runWebCommand(["sessions", "--provider", "ai-studio", "--slot", "1"], { paths, archive })).toMatchObject({ sessions: [{ sessionId: "studio-slot1-session" }] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fresh pre-send provider-open and provider-submit failures record correlated diagnosticRef while preserving CLI contracts", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-presend-incident-test-"));
  const priorRoot = process.env.TELA_PROFILE_ROOT;
  const priorFile = process.env.TELA_DIAGNOSTIC_FILE;
  const priorExit = process.exitCode;
  const diagPath = join(root, "web.diagnostics.jsonl");
  process.env.TELA_PROFILE_ROOT = root;
  process.env.TELA_DIAGNOSTIC_FILE = diagPath;
  const archive = new FileTranscriptArchive({ directory: join(root, "archive") });
  const taskDir = join(root, "gemini-tasks", "Profile1");
  const scope: ProfileScope = { providerId: "gemini", profileSlot: 1 };
  const printed: string[] = [];
  const progressLines: string[] = [];
  let taskOpenAttempt = 0;
  const log = spyOn(console, "log").mockImplementation(value => { printed.push(String(value)); });
  const broker = await serveProfileBroker({
    scope,
    archive,
    config: () => enabledConfig(["gemini"]),
    idleMilliseconds: 1000,
    runtime: () => async (selection) => {
      const now = new Date().toISOString();
      let sessionId = randomUUID();
      const provider: GeminiTaskProvider & WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["task", "chat"], connectors: true, approvals: true, models: [] }; },
        async openSession(input) {
          emitDiagnosticEvent("tela_work", "web_composer_waiting", { provider_kind: "gemini", status: "waiting" });
          if (selection.mode === "task") {
            taskOpenAttempt += 1;
            if (taskOpenAttempt === 2) {
              const message = "Google human verification is required in the Gemini browser profile (https://www.google.com). Run `tela web inspect --provider gemini --slot 1`, complete the check manually, close that window, and try again manually.";
              throw new DelegationProviderFailureError(message, classifyDelegationFailure({ code: "authentication_required", detail: message, submissionState: "not_submitted", humanAction: "verification" }));
            }
            throw new DelegationProviderFailureError("composer origin transient", classifyDelegationFailure({ code: "provider_error", submissionState: "not_submitted" }));
          }
          return { ...input, id: sessionId, providerId: "gemini", status: "ready", createdAt: now, updatedAt: now };
        },
        async submitTurn() {
          throw new DelegationProviderFailureError("sign in required before submit", classifyDelegationFailure({ code: "authentication_required", submissionState: "not_submitted" }));
        },
        async observeTurn() { return undefined; },
        async closeSession() {},
        getConversationId() { return undefined; },
        getTurnCheckpoint() { return undefined; },
        restoreTurn() {},
        async steerTask() {},
        async cancelTurn() { return false; },
        async approvePendingToolCall() { throw new Error("unused"); },
        async observeApprovalProgress() { throw new Error("unused"); },
      };
      const adapter = new GeminiTaskAdapter({ provider, profileSlot: 1, storageDirectory: taskDir });
      return { provider, geminiTasks: adapter, close: () => adapter.close() };
    },
    close: async () => {},
  });
  const callBroker = (target: ProfileScope, request: BrokerRequest) =>
    invokeProfileBroker(target, request, async () => { throw new Error("unexpected broker start"); }, line => progressLines.push(line));
  const baseOptions = {
    archive,
    config: enabledConfig(["gemini"]),
    readPrompt: async () => "private-presend-prompt",
    broker: callBroker,
  };
  try {
    // 1) Fresh Gemini Task openSession failure (returned failed Task result) -> correlated web_ask_presend_failed at provider_open.
    await runWebCli(["ask", "--provider", "gemini"], baseOptions);
    const taskOut = JSON.parse(printed.at(-1)!);
    expect(Number(process.exitCode)).toBe(1);
    expect(taskOut).toMatchObject({ error: "provider_error", submissionState: "not_submitted", nextAction: "retry_once" });
    expect(typeof taskOut.diagnosticRef).toBe("string");
    expect(taskOut).not.toHaveProperty("requestFingerprint");
    expect(progressLines).toHaveLength(0);
    const taskIncident = readDiagnosticIncident(join(root, "diagnostics"), taskOut.diagnosticRef);
    expect(taskIncident).toMatchObject({
      failure: {
        stage: "web_ask_presend_failed",
        scope_fingerprint: diagnosticFingerprint("gemini:1"),
        provider_kind: "gemini", profile_slot: 1, mode: "task", kind: "new",
        failure_stage: "provider_open", reason_class: "provider_error", status: "not_submitted",
      },
    });
    const taskReqFp = (taskIncident as { failure?: { request_fingerprint?: string } } | undefined)?.failure?.request_fingerprint;
    expect(taskReqFp).toMatch(/^[a-f0-9]{24}$/);
    const persisted = readDiagnosticTail(diagPath).events;
    expect(persisted.filter(e => e.request_fingerprint === taskReqFp && e.stage === "web_ask_outcome")).toEqual([
      expect.objectContaining({ outcome: "pre_send_refusal", failure_stage: "provider_open", reason_class: "provider_error", state: "not_submitted", submitted: false }),
    ]);
    expect(persisted.filter(e => e.request_fingerprint === taskReqFp && e.stage === "web_composer_waiting")).toHaveLength(1);
    expect(persisted.filter(e => e.request_fingerprint === taskReqFp && e.stage === "web_ask_submitted_receipt")).toHaveLength(0);
    expect(JSON.stringify(taskIncident)).not.toContain("private-presend-prompt");

    // 2) Fresh Gemini Chat submitTurn failure -> correlated web_ask_presend_failed at provider_submit.
    await runWebCli(["ask", "--provider", "gemini", "--mode", "chat"], baseOptions);
    const chatOut = JSON.parse(printed.at(-1)!);
    expect(chatOut).toMatchObject({ error: "authentication_required", submissionState: "not_submitted", nextAction: "correct_target" });
    expect(typeof chatOut.diagnosticRef).toBe("string");
    const chatIncident = readDiagnosticIncident(join(root, "diagnostics"), chatOut.diagnosticRef);
    expect(chatIncident).toMatchObject({
      failure: {
        stage: "web_ask_presend_failed",
        scope_fingerprint: diagnosticFingerprint("gemini:1"),
        provider_kind: "gemini", profile_slot: 1, mode: "chat", kind: "new",
        failure_stage: "provider_submit", reason_class: "authentication_required", status: "not_submitted",
      },
    });
    const chatReqFp = (chatIncident as { failure?: { request_fingerprint?: string } } | undefined)?.failure?.request_fingerprint;
    expect(chatReqFp).toMatch(/^[a-f0-9]{24}$/);
    expect(chatReqFp).not.toBe(taskReqFp);
    expect(readDiagnosticTail(diagPath).events.filter(e => e.request_fingerprint === chatReqFp && e.stage === "web_ask_outcome")).toEqual([
      expect.objectContaining({ outcome: "pre_send_refusal", failure_stage: "provider_submit", reason_class: "authentication_required", state: "not_submitted", submitted: false }),
    ]);

    // 2b) Fresh Gemini Task human verification queues the unsubmitted request and preserves inspect guidance without retry_once.
    await runWebCli(["ask", "--provider", "gemini"], baseOptions);
    const verifyOut = JSON.parse(printed.at(-1)!);
    expect(verifyOut).toMatchObject({
      status: "waiting_verification",
      queued: true,
      submissionState: "queued",
      inspectCommand: "tela web inspect --provider gemini --slot 1",
    });
    expect(typeof verifyOut.queueId).toBe("string");
    expect(typeof verifyOut.userMessage).toBe("string");
    expect(verifyOut.agentGuidance).toMatchObject({ doNotResend: true, reopenCommand: "tela web inspect --provider gemini --slot 1" });
    expect(verifyOut.message).not.toContain("Send the same request again once.");

    // 3) Fresh non-provider refusals must NOT create web_ask_presend_failed incidents.
    for (const err of [
      new ApplicationUpdateAdmissionError(),
      new ProfileBrowserInUseError("Profile browser busy"),
    ]) {
      await runWebCli(["ask", "--provider", "gemini"], { ...baseOptions, broker: async () => { throw err; } });
      expect(JSON.parse(printed.at(-1)!)).not.toHaveProperty("diagnosticRef");
    }
    await runWebCli(["ask", "--provider", "gemini"], {
      ...baseOptions,
      broker: async () => ({ error: "existing_draft", providerId: "gemini", mode: "task", profileSlot: 1, submissionState: "not_submitted", draft: { excerpt: "draft", length: 5 }, replaceDraftOption: "--replace-draft" }),
    });
    expect(JSON.parse(printed.at(-1)!)).not.toHaveProperty("diagnosticRef");
    await runWebCli(["ask", "--provider", "gemini"], {
      ...baseOptions,
      broker: async () => ({ error: "profile_capacity", providerId: "gemini", profileSlot: 1, active: 2, limit: 2, submissionState: "not_submitted", alternatives: [] }),
    });
    expect(JSON.parse(printed.at(-1)!)).not.toHaveProperty("diagnosticRef");
  } finally {
    log.mockRestore();
    process.exitCode = priorExit ?? 0;
    if (priorRoot === undefined) delete process.env.TELA_PROFILE_ROOT; else process.env.TELA_PROFILE_ROOT = priorRoot;
    if (priorFile === undefined) delete process.env.TELA_DIAGNOSTIC_FILE; else process.env.TELA_DIAGNOSTIC_FILE = priorFile;
    await broker.close();
    await new Promise<void>(resolve => setImmediate(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test("web ask and steer support --prompt and --prompt-file without reading stdin, strip BOM/CRLF, and guard win32 ?? stdin", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-web-prompt-flags-"));
  try {
    const config = enabledConfig(["gemini"]);
    const seen: string[] = [];
    let stdinRead = false;
    const base = {
      config,
      readPrompt: async () => { stdinRead = true; return "from stdin"; },
      handlers: {
        ask: async (request: { readonly prompt: string }) => { seen.push(request.prompt); return { ok: true, prompt: request.prompt }; },
      },
    };

    // --prompt accepts Korean, "--"-prefixed values, and normalizes CRLF without reading stdin.
    await runWebCommand(["ask", "--provider", "gemini", "--prompt", "--한글\r\n두번째 줄"], base);
    expect(seen.at(-1)).toBe("--한글\n두번째 줄");
    expect(stdinRead).toBe(false);

    // --prompt value "-h" or "--help" is treated as prompt text, not CLI help.
    await runWebCommand(["ask", "--provider", "gemini", "--prompt", "--help"], base);
    expect(seen.at(-1)).toBe("--help");

    // --prompt-file strips UTF-8 BOM and normalizes CRLF without reading stdin.
    const promptFile = join(root, "prompt.txt");
    writeFileSync(promptFile, "\uFEFF안녕하세요\r\n줄바꿈\r끝", "utf8");
    await runWebCommand(["ask", "--provider", "gemini", "--prompt-file", promptFile], base);
    expect(seen.at(-1)).toBe("안녕하세요\n줄바꿈\n끝");
    expect(stdinRead).toBe(false);

    // Mutual exclusivity and empty/whitespace-only refusal.
    await expect(runWebCommand(["ask", "--provider", "gemini", "--prompt", "hi", "--prompt-file", promptFile], base))
      .rejects.toMatchObject({ code: "invalid_request", submissionState: "not_submitted" });
    await expect(runWebCommand(["ask", "--provider", "gemini", "--prompt", "   "], base))
      .rejects.toThrow("--prompt requires a value");
    const emptyFile = join(root, "empty.txt");
    writeFileSync(emptyFile, "\uFEFF   \r\n", "utf8");
    await expect(runWebCommand(["ask", "--provider", "gemini", "--prompt-file", emptyFile], base))
      .rejects.toMatchObject({ code: "invalid_request", submissionState: "not_submitted" });

    // web steer accepts --prompt and --prompt-file without reading stdin.
    const steerSeen: string[] = [];
    const steerBroker = async (_scope: unknown, request: { readonly kind: string; readonly request?: { readonly instruction?: string } }) => {
      if (request.kind === "control" && request.request?.instruction) steerSeen.push(request.request.instruction);
      return { ok: true };
    };
    await runWebCommand(["steer", "--session", "s1", "--prompt", "방향 수정"], {
      config, broker: steerBroker as never, readPrompt: async () => { stdinRead = true; return ""; },
    });
    await runWebCommand(["steer", "--session", "s1", "--prompt-file", promptFile], {
      config, broker: steerBroker as never, readPrompt: async () => { stdinRead = true; return ""; },
    });
    expect(steerSeen).toEqual(["방향 수정", "안녕하세요\n줄바꿈\n끝"]);
    expect(stdinRead).toBe(false);

    // win32 piped stdin guard: 26-sample table (L1-L13 refused, L14 + G1-G12 allowed).
    const samples: ReadonlyArray<readonly [string, string, boolean]> = [
      ["L1", "?????, ?? ?? ????", true],
      ["L2", "????", true],
      ["L3", "?? ??", true],
      ["L4", "?? ?", true],
      ["L5", "Tela Remote ??? C:\\x\\package.json ?? name ? ??", true],
      ["L6", "C:\\repo\\app.ts ?? const x = a ?? b; ????", true],
      ["L7", "? ?? ????:\n```ts\nconst x = a ?? b;\nconst y = z ??= 1;\n```", true],
      ["L8", "README.md ??", true],
      ["L9", "?? src/index.ts ?? bug", true],
      ["L10", "???????????????", true],
      ["L11", "package.json ? name ????", true],
      ["L12", "??????????", true],
      ["L13", "?? src/index.ts ?? bug", true],
      ["L14", "foo ?? bar", false],
      ["G1", "const x = a ?? b;", false],
      ["G2", "x ??= y", false],
      ["G3", "const a = x ?? 1;\nconst b = y ?? 2;\nconst c = z ?? \"default\";", false],
      ["G4", "string name = input ?? \"guest\";\nlist ??= new List<string>();", false],
      ["G5", "what??", false],
      ["G6", "Wait, really???", false],
      ["G7", "Explain what a ?? b does in TypeScript vs a || b.", false],
      ["G8", "Review this snippet:\n```ts\nconst x = a ?? b;\n// ??? what is this\nx ??= 1;\n```", false],
      ["G9", "Why does `a ?? b` differ from `a || b`?", false],
      ["G10", "Match files like report_????-??-??.csv", false],
      ["G11", "Check https://example.com/search?q=foo&lang=en", false],
      ["G12", "이 코드에서 const x = a ?? b; 설명해줘", false],
    ];
    for (const [id, text, shouldRefuse] of samples) {
      expect(looksLikePowerShellAsciiLoss(text), id).toBe(shouldRefuse);
      const run = runWebCommand(["ask", "--provider", "gemini"], {
        ...base, platform: "win32", readPrompt: async () => text,
      });
      if (shouldRefuse) {
        await expect(run, id).rejects.toMatchObject({
          code: "invalid_request",
          stage: "request_validation",
          submissionState: "not_submitted",
          message: expect.stringContaining("--prompt"),
        });
      } else {
        await run;
        expect(seen.at(-1), id).toBe(text);
      }
    }

    // Non-win32 stdin, win32 --prompt, and win32 regular-file stdin bypass the pipe guard.
    await runWebCommand(["ask", "--provider", "gemini"], {
      ...base, platform: "darwin", readPrompt: async () => "?? ????",
    });
    expect(seen.at(-1)).toBe("?? ????");
    await runWebCommand(["ask", "--provider", "gemini", "--prompt", "?? ????"], {
      ...base, platform: "win32",
    });
    expect(seen.at(-1)).toBe("?? ????");
    await runWebCommand(["ask", "--provider", "gemini"], {
      ...base, platform: "win32", stdinIsFile: true, readPrompt: async () => "?? ????",
    });
    expect(seen.at(-1)).toBe("?? ????");

    // readStandardInput strips leading UTF-8 BOM and normalizes CRLF.
    const bomStream = (async function* () {
      yield Buffer.from("\uFEFF안녕하세요\r\n", "utf8");
      yield Buffer.from("줄바꿈\r끝", "utf8");
    })();
    expect(await readStandardInput(bomStream)).toBe("안녕하세요\n줄바꿈\n끝");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runWebCli preserves observed observationError/archiveError and appends sent-state and next-action", async () => {
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation(value => { printed.push(String(value)); });
  const priorExit = process.exitCode;
  try {
    await runWebCli(["ask", "--provider", "gemini", "--prompt", "hello"], {
      config: enabledConfig(["gemini"]),
      archive: { read: () => undefined, list: () => [] } as unknown as FileTranscriptArchive,
      broker: async () => ({
        observationError: "Gemini tab closed during answer stream",
        turn: { id: "t1", sessionId: "s1", status: "running", prompt: "hello", submissionState: "submitted", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z" },
      }),
    });
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({
      error: "request_failed",
      submissionState: "submitted",
      nextAction: "recover_turn",
      message: "Gemini tab closed during answer stream. The prompt was already sent; do not resend. Inspect web sessions or transcripts before sending again.",
    });
  } finally {
    log.mockRestore();
    process.exitCode = priorExit ?? 0;
  }
});

test("runWebCli includes official --wait-idle command in cleanup_active guidance", async () => {
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation(value => { printed.push(String(value)); });
  const priorExit = process.exitCode;
  try {
    await runWebCli(["ask", "--provider", "gemini", "--prompt", "hello"], {
      config: enabledConfig(["gemini"]),
      archive: { read: () => undefined, list: () => [] } as unknown as FileTranscriptArchive,
      broker: async () => ({
        error: "cleanup_active",
        providerId: "gemini",
        submissionState: "not_submitted",
      }),
    });
    const parsed = JSON.parse(printed.at(-1)!);
    expect(parsed).toMatchObject({
      error: "cleanup_active",
      submissionState: "not_submitted",
      nextAction: "wait",
    });
    expect(parsed.message).toContain("tela web capacity --provider gemini --wait-idle");
  } finally {
    log.mockRestore();
    process.exitCode = priorExit ?? 0;
  }
});
