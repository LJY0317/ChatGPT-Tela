import { expect, test } from "bun:test";
import { presentChatResult } from "./chat-result-presentation";

const text = (result: ReturnType<typeof presentChatResult>) => JSON.parse((result.content[0] as { text: string }).text);

test("a large review reaches the model once and bounded, while the card gets the fuller diff", () => {
  const patch = "+changed line\n".repeat(200_000);
  const files = Array.from({ length: 500 }, (_, index) => ({ path: `f${index}`, additions: 1, removals: 0 }));
  const summary = { files: 500, additions: 500, removals: 0, complete: true };
  const result = presentChatResult("show_changes", { status: " M a\n?? b\n", patch, untracked: ["b"], summary, reviewRef: "r",
    reviewCheckpoint: { available: true, reviewRef: "r" }, instructionRevision: "abc",
    reviewDelta: { available: true, since: "last_shown", patch, files, summary } });
  const model = text(result);
  expect(JSON.stringify(result.content).length).toBeLessThan(60_000);
  expect(model).toMatchObject({ status: [" M a", "?? b"], instructionRevision: "abc", nextAction: expect.any(String),
    reviewDelta: { filesTotal: 500, patchTruncated: true, patchChars: patch.length } });
  expect(model.patch).toBeUndefined();
  const card = (result._meta as any)["tela/review"];
  expect(card.reviewDelta.files).toHaveLength(500);
  expect(card.reviewDelta.patch.length).toBeGreaterThan(model.reviewDelta.patch.length);
  expect(card.reviewDelta.patch.length).toBeLessThanOrEqual(1024 * 1024);
});

test("a review without a comparison still shows the live diff", () => {
  const model = text(presentChatResult("show_changes", { status: "", patch: "+one", summary: {},
    reviewDelta: { available: false, reason: "no baseline" } }));
  expect(model).toMatchObject({ patch: "+one", reviewDelta: { available: false } });
  expect(model.patchTruncated).toBeUndefined();
});

test("an image is returned as an image, and command results drop only internal records", () => {
  const image = presentChatResult("read", { path: "a.png", mimeType: "image/png", sizeBytes: 3, imageBase64: "AAAA" });
  expect(image.content[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });
  expect(text(image)).toEqual({ path: "a.png", mimeType: "image/png", sizeBytes: 3 });
  expect(text(presentChatResult("exec_command", { operationId: "o", serverInstanceId: "s", workspaceId: "w", updatedAt: "u",
    sessionId: 1, state: "exited", exitCode: 0, output: "hi" })))
    .toEqual({ operationId: "o", sessionId: 1, state: "exited", exitCode: 0, output: "hi" });
});
