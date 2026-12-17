import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ComposerDraftStore, clearOwnedTextDraft, createComposerDraftOwner, composerDraftFingerprintMatches, type TextComposerDraftView } from "./composer-draft";

test("draft ownership persists only the current route and never accepts a prefix or whitespace-folded text", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-draft-store-"));
  try {
    const route = "https://fixture.invalid/chat?taskId=one";
    const store = new ComposerDraftStore(directory);
    const record = store.begin(route, "prompt", "  first\r\nsecond");
    expect(store.pending(route)).toEqual([]);
    store.finish(record);
    const restarted = new ComposerDraftStore(directory);
    expect(restarted.pending(route)).toEqual([record]);
    expect(restarted.pending("https://fixture.invalid/chat?taskId=two")).toEqual([]);
    let view: TextComposerDraftView = { route, text: "  first\nsecond", editable: true, focused: true };
    let clears = 0;
    const read = async () => view;
    const clear = async () => { clears++; view = { ...view, text: "" }; };
    for (const text of ["first\nsecond", "  first", "  first\nsecond ", "  first\nsecond changed"]) {
      view = { ...view, text };
      expect(await clearOwnedTextDraft(record, view, v => v, read, clear)).toBeUndefined();
      expect(view.text).toBe(text);
    }
    view = { ...view, text: "  first\nsecond" };
    const changed = await clearOwnedTextDraft(record, view, v => v,
      async () => ({ ...view, route: "https://fixture.invalid/foreign" }), clear);
    expect(changed).toBeUndefined();
    expect(clears).toBe(0);
    expect(await clearOwnedTextDraft(record, view, v => v, read, clear)).toMatchObject({ text: "" });
    expect(clears).toBe(1);
    restarted.finish(record, true);
    expect(new ComposerDraftStore(directory).pending(route)).toEqual([]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("profile-wide recovery is opt-in and selects only same-origin prompt records, including accepted sends", () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-draft-profile-"));
  try {
    const route = "https://fixture.invalid/chat/one";
    const other = "https://fixture.invalid/chat/two";
    const store = new ComposerDraftStore(directory);
    const prompt = store.begin("https://fixture.invalid/", "prompt", "First\r\nsecond");
    const accepted = store.bindAcceptedRoute(prompt, route);
    store.finish(accepted);
    const mention = store.begin(route, "mention", "@Connector", "Connector");
    store.finish(mention);
    const foreign = store.begin("https://foreign.invalid/chat/one", "prompt", accepted.text);
    store.finish(foreign);

    const restarted = new ComposerDraftStore(directory);
    expect(restarted.pending(other)).toEqual([]);
    expect(restarted.pending(other, "profile-prompts")).toEqual([accepted]);
    expect(restarted.pending(route, "profile-prompts")).toEqual([accepted, mention]);
    expect(new ComposerDraftStore().pending(other, "profile-prompts")).toEqual([]);
    const digest = (text: string) => createHash("sha256").update(text).digest("base64url");
    const restored = "First\nsecond";
    expect(composerDraftFingerprintMatches(accepted, restored.length, digest(restored))).toBe(true);
    for (const changed of ["First\nseconD", "First", "First\nsecond "]) {
      expect(composerDraftFingerprintMatches(accepted, changed.length, digest(changed))).toBe(false);
    }
    const active = restarted.begin(other, "prompt", "Active");
    expect(restarted.pending(route, "profile-prompts")).toEqual([]);
    restarted.finish(active, true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("another live job's draft stays private through observation, then becomes recoverable on retirement", () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-draft-store-"));
  const first = createComposerDraftOwner(), second = createComposerDraftOwner();
  try {
    const route = "https://fixture.invalid/";
    const sender = first.run(() => new ComposerDraftStore(directory));
    const reader = second.run(() => new ComposerDraftStore(directory));
    const record = sender.begin(route, "prompt", "sent prompt");
    expect(reader.pending(route, "profile-prompts")).toEqual([]);
    sender.finish(record);
    // Finishing Send does not release the other job's surface ownership.
    expect(reader.pending(route, "profile-prompts")).toEqual([]);
    const witness = { length: record.text.length, fingerprint: createHash("sha256").update(record.text).digest("base64url") };
    expect(reader.pending(route, "profile-prompts", witness)).toEqual([]);
    const accepted = sender.bindAcceptedRoute(record, route + "c/accepted");
    expect(reader.pending(route, "profile-prompts", witness)).toEqual([accepted]);
    expect(reader.pending(route, "route", witness)).toEqual([]);
    expect(reader.pending(route + "c/other", "profile-prompts", witness)).toEqual([]);
    expect(reader.pending(route, "profile-prompts", { ...witness, length: witness.length + 1 })).toEqual([]);
    first.release();
    // Once the first owner has retired, its sent prompt is recoverable.
    expect(reader.pending(route, "profile-prompts").map(item => item.id)).toEqual([record.id]);
  } finally {
    first.release(); second.release();
    rmSync(directory, { recursive: true, force: true });
  }
});
