import { expect, spyOn, test } from "bun:test";
import { parseWebDelegationConfig } from "@tela/web-delegation-core";
import { runWebCli, runWebCommand, type WebCommandOptions } from "./web-command";

const answer = "Finding: ".concat("the retry path reuses the saved receipt. ".repeat(30));
const prompt = "Review the retry path and report only defects. ".repeat(12);
const stamp = "2026-12-22T00:00:00.000Z";
const session = { id: "s-1", providerId: "gemini", mode: "task", profileSlot: 1, conversationId: "c-1",
  conversationUrl: "https://gemini.google.com/app/c-1", status: "ready", createdAt: stamp, updatedAt: stamp };
const completed = { session, runtimeSessionId: "rt-1",
  turn: { id: "t-1", sessionId: "s-1", status: "completed", prompt, answer, submissionState: "submitted",
    modelObservation: { selectionId: "m", label: "Model" }, createdAt: stamp, updatedAt: stamp, completedAt: stamp },
  webContext: { reused: false, rotated: false, requiresAttention: false, rotationReason: null, sessionId: "s-1" },
  taskId: "task-1",
  transcript: { sessionId: "s-1", providerId: "gemini", mode: "task", profileSlot: 1, conversationId: "c-1",
    conversationUrl: "https://gemini.google.com/app/c-1", status: "ready", updatedAt: stamp, turnCount: 1,
    model: { selectionId: "m" }, reasoningEffort: "high", archivedAt: stamp } };

async function print(result: unknown, args: readonly string[] = [], listRunningCommands?: WebCommandOptions["listRunningCommands"],
  extra: Partial<WebCommandOptions> = {}) {
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation(value => { printed.push(String(value)); });
  const exit = process.exitCode;
  try { await runWebCli(["ask", "--provider", "gemini", ...args], { config: parseWebDelegationConfig({ providers: { gemini: { enabled: true } } }),
    ...(listRunningCommands ? { listRunningCommands } : {}), listPresentProfiles: () => [1], handlers: { ask: () => result } as never, readPrompt: async () => "p", ...extra }); }
  finally { log.mockRestore(); process.exitCode = exit ?? 0; }
  return printed.join("\n");
}

test("compact completed output is much smaller than the previous 3287-byte fixture output", async () => {
  expect(Buffer.byteLength(await print(completed))).toBeLessThan(1000);
});

test("completed ask is compact; answer only when requested", async () => {
  const compact = JSON.parse(await print(completed));
  expect(compact.turn.answer).toBeUndefined();
  expect(compact.turn.prompt).toBeUndefined();
  expect(compact.turn).toMatchObject({ id: "t-1", status: "completed", submissionState: "submitted", answerBytes: Buffer.byteLength(answer) });
  expect(compact.session).toEqual({ id: "s-1", profileSlot: 1, conversationId: "c-1", conversationUrl: session.conversationUrl });
  expect(compact.retrieve).toBe("tela web transcripts --session s-1 --turn t-1");
  const full = JSON.parse(await print(completed, ["--answer"]));
  expect(full.turn.answer).toBe(answer);
  expect(full.turn.prompt).toBeUndefined();
  expect(full.retrieve).toBeUndefined();
});

test("a result names the reason only when the caller's folder could not be added", async () => {
  const remoteConnectorBlocker = async () => undefined;
  const opened = JSON.parse(await print(completed, [], undefined, { remoteConnectorBlocker, openWorkspace: async path => ({ id: "w", path }) }));
  expect(opened).toMatchObject({ activity: { toolCalls: 0 } });
  expect(opened.toolAccess).toBeUndefined();
  const refused = { remoteConnectorBlocker, openWorkspace: async () => { throw new Error("Tela Remote is off"); } };
  expect(JSON.parse(await print(completed, [], undefined, refused)).toolAccess).toContain("Tela Remote is off");
  expect(JSON.parse(await print(completed, ["--no-connector"], undefined, refused)).toolAccess).toBeUndefined();
});

test("an answer without a saved transcript is never dropped", async () => {
  const { transcript, ...unsaved } = completed;
  for (const result of [unsaved, { ...completed, transcript: { ...transcript, turnCount: 0 } }]) {
    const shown = JSON.parse(await print(result));
    expect(shown.turn.answer).toBe(answer);
    expect(shown.retrieve).toBeUndefined();
  }
});

test("retrieval returns only the requested turn, not the conversation history", async () => {
  const record = { session, turns: [{ ...completed.turn, id: "t-0", answer: "older" }, completed.turn] };
  const options = { archive: { read: () => record } as never };
  expect(await runWebCommand(["transcripts", "--session", "s-1", "--turn", "t-1"], options))
    .toMatchObject({ sessionId: "s-1", turn: { id: "t-1", answer } });
  expect(JSON.stringify(await runWebCommand(["transcripts", "--session", "s-1", "--turn", "t-1"], options))).not.toContain("older");
  await expect(runWebCommand(["transcripts", "--session", "s-1", "--turn", "missing"], options)).rejects.toThrow("No saved turn");
  await expect(runWebCommand(["transcripts", "--turn", "t-1"], options)).rejects.toThrow("--turn requires --session");
});

test("attention and failure results stay fully visible", async () => {
  for (const extra of [{ webContext: { ...completed.webContext, requiresAttention: true } }, { archiveError: "disk" }, { observationError: "x" },
    { turn: { ...completed.turn, status: "waiting_approval" } }, { turn: { ...completed.turn, submissionState: "unconfirmed" } }]) {
    const shown = JSON.parse(await print({ ...completed, ...extra }));
    expect(shown.turn.answer).toBeDefined();
    expect(shown.turn.prompt).toBeDefined();
  }
});

test("a settled ask names only the commands started during it that still run", async () => {
  const listed = async () => [{ workspaceName: "older", startedAt: "2026-12-21T23:59:59.000Z", workspaceId: "w-1", operationId: "o-1" },
    { workspaceName: "wt-tests", startedAt: "2026-12-22T00:00:05.000Z", workspaceId: "w-2", operationId: "o-2" }];
  expect(JSON.parse(await print(completed, [], listed)).runningCommands.commands)
    .toEqual([{ folder: "wt-tests", startedAt: "2026-12-22T00:00:05.000Z", workspaceId: "w-2", operationId: "o-2" }]);
  expect(JSON.parse(await print(completed, [], async () => []))).not.toHaveProperty("runningCommands");
  expect(JSON.parse(await print(completed, [], async () => { throw Error("Chat is stopped"); }))).toMatchObject({ turn: { status: "completed" } });
});
