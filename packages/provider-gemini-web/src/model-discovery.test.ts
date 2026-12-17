import { expect, test } from "bun:test";
import type { BrowserPageAutomation } from "@tela/browser-host";
import { discoverGeminiModels, selectGeminiEffort, selectGeminiModel } from "./index";
import { geminiEffortPickerFixture, geminiPickerFixture, withGeminiDom } from "./dom-fixture";

function pickerPage(
  snapshots: readonly unknown[],
  trigger: { readonly candidateCount: number; readonly point?: { readonly x: number; readonly y: number } } =
    { candidateCount: 1, point: { x: 20, y: 30 } },
) {
  const remaining = [...snapshots];
  const clicks: { readonly x: number; readonly y: number }[] = [];
  const page = {
    async evaluate(source: string) {
      if (source.includes("observeGeminiModelPicker")) return remaining.shift();
      if (source.includes("findGeminiModelPickerTrigger")) return trigger;
      throw new Error("unexpected page evaluation");
    },
    async pointerClick(point: { readonly x: number; readonly y: number }) {
      clicks.push(point);
    },
  } as unknown as BrowserPageAutomation;
  return { page, clicks };
}

test("discovers runtime model labels and normalizes availability by execution mode", async () => {
  const { page } = pickerPage([{
    open: true,
    rows: [
      { selectionId: "auto", displayName: "자동 모드", available: true, locked: false, supportsAuto: true },
      { selectionId: "model-h", displayName: "4 Hydrogen", available: true, locked: false, supportsAuto: false },
      { selectionId: "model-n", displayName: "4 Neon", available: true, locked: false, supportsAuto: false },
      { selectionId: "model-c", displayName: "4 Carbon", available: false, locked: true, supportsAuto: false },
    ],
    reasoningEfforts: ["낮음", "보통", "높음"],
  }]);
  const models = await discoverGeminiModels(page, "task");
  expect(models).toEqual([
    {
      selectionId: "auto", displayName: "자동 모드", provider: "gemini", mode: "task",
      available: true, locked: false, supportsAuto: true, reasoningEfforts: ["낮음", "보통", "높음"],
    },
    {
      selectionId: "model-h", displayName: "4 Hydrogen", provider: "gemini", mode: "task",
      available: true, locked: false, supportsAuto: true, reasoningEfforts: ["낮음", "보통", "높음"],
    },
    {
      selectionId: "model-n", displayName: "4 Neon", provider: "gemini", mode: "task",
      available: true, locked: false, supportsAuto: true, reasoningEfforts: ["낮음", "보통", "높음"],
    },
    {
      selectionId: "model-c", displayName: "4 Carbon", provider: "gemini", mode: "task",
      available: false, locked: true, supportsAuto: true, reasoningEfforts: ["낮음", "보통", "높음"],
    },
  ]);
});

test("opens a closed model picker once before reading its live options", async () => {
  const { page, clicks } = pickerPage([
    { open: false, rows: [], reasoningEfforts: [] },
    { open: true, rows: [{ selectionId: "current", displayName: "Current model", available: true, locked: false, supportsAuto: false }], reasoningEfforts: [] },
  ]);
  const models = await discoverGeminiModels(page, "chat");
  expect(models[0]).toMatchObject({ selectionId: "current", mode: "chat", provider: "gemini" });
  expect(clicks).toEqual([{ x: 20, y: 30 }]);
});

test("fails closed when the model picker control or options are ambiguous", async () => {
  const ambiguousControl = pickerPage([{ open: false, rows: [], reasoningEfforts: [] }], { candidateCount: 2 });
  await expect(discoverGeminiModels(ambiguousControl.page, "chat")).rejects.toThrow("not uniquely identifiable");
  const emptyPicker = pickerPage([{ open: true, rows: [], reasoningEfforts: [] }]);
  await expect(discoverGeminiModels(emptyPicker.page, "chat")).rejects.toThrow("did not expose");
});

test("selects Gemini models by live selection ID and a unique normalized label, and verifies after menu closure", async () => {
  await withGeminiDom(geminiPickerFixture, async page => {
    const id = "bard-mode-option-e6fa609c3fa255c0";
    expect(await selectGeminiModel(page, id, "task")).toMatchObject({
      selectionId: id, displayName: "Thinking Pro", mode: "task", available: true,
    });
    expect(await selectGeminiModel(page, "  THINKING   PRO ", "task")).toMatchObject({ selectionId: id });
    expect(await selectGeminiModel(page, "deep", "chat")).toMatchObject({
      selectionId: "bard-mode-option-deep", mode: "chat",
    });
    const result = await page.evaluate<undefined, unknown>(function () {
      return {
        clicks: document.body.dataset.optionClicks,
        selected: document.querySelector('[aria-checked="true"]')?.getAttribute("data-test-id"),
        menuClosed: (document.querySelector('[role="menu"]') as HTMLElement).hidden,
      };
    }.toString(), undefined);
    expect(result).toEqual({ clicks: "2", selected: "bard-mode-option-deep", menuClosed: true });
  });
}, 20_000);

test("rejects locked, disabled, ambiguous and obstructed real model options without selecting one", async () => {
  await withGeminiDom(geminiPickerFixture, async page => {
    await expect(selectGeminiModel(page, "Ultra", "chat")).rejects.toThrow("locked or unavailable");
    await expect(selectGeminiModel(page, "Unavailable", "chat")).rejects.toThrow("locked or unavailable");
    await expect(selectGeminiModel(page, "Thinking", "chat")).rejects.toThrow("not uniquely identifiable");
    await page.evaluate(function () {
      const target = document.querySelector('[data-test-id="bard-mode-option-deep"]')!;
      const rect = target.getBoundingClientRect();
      const cover = document.createElement("div");
      Object.assign(cover.style, { position: "fixed", top: rect.top + "px", left: rect.left + "px",
        width: rect.width + "px", height: rect.height + "px", zIndex: "9999", background: "white" });
      document.body.append(cover);
    }.toString(), undefined);
    await expect(selectGeminiModel(page, "deep", "chat")).rejects.toThrow("not a visible click target");
    expect(await page.evaluate<undefined, string | undefined>(function () { return document.body.dataset.optionClicks; }.toString(), undefined)).toBe("0");
  });
}, 20_000);

test("discovers the closed Korean thinking level submenu without mixing its options into the model catalog", async () => {
  await withGeminiDom(geminiEffortPickerFixture, async page => {
    const models = await discoverGeminiModels(page, "task");
    expect(models.map(model => [model.displayName, model.reasoningEfforts])).toEqual([
      ["Fast", ["낮음", "Medium", "높음"]],
      ["Pro", ["낮음", "Medium", "높음"]],
    ]);
    expect(await page.evaluate<undefined, { events: string[]; closed: boolean }>(function () {
      return { events: JSON.parse(document.body.dataset.pickerEvents!),
        closed: (document.getElementById("model-menu") as HTMLElement).hidden && (document.getElementById("effort-menu") as HTMLElement).hidden };
    }.toString(), undefined)).toEqual({ events: ["open-effort"], closed: true });
  });
}, 20_000);

test("discovers no effort choices when the submenu is absent or fails to open, preserving the model catalog", async () => {
  await withGeminiDom(geminiPickerFixture, async page => {
    const models = await discoverGeminiModels(page, "chat");
    expect(models.length).toBe(5);
    expect(models.every(model => model.reasoningEfforts?.length === 0)).toBe(true);
  });
  await withGeminiDom(geminiEffortPickerFixture, async page => {
    await page.evaluate(function () { document.body.dataset.brokenEffort = "true"; }.toString(), undefined);
    const models = await discoverGeminiModels(page, "chat");
    expect(models.map(model => [model.displayName, model.reasoningEfforts])).toEqual([["Fast", []], ["Pro", []]]);
    expect(await page.evaluate<undefined, boolean>(function () {
      return (document.getElementById("model-menu") as HTMLElement).hidden;
    }.toString(), undefined)).toBe(true);
  });
}, 20_000);

test("selects normalized effort labels in an unlabelled portal and verifies selection after menus close", async () => {
  const fixture = geminiEffortPickerFixture.replace('aria-controls="effort-menu" aria-expanded="false"', "")
    .replace("사고 수준<mat-icon>", "Thinking level<mat-icon>");
  await withGeminiDom(fixture, async page => {
    expect(await selectGeminiEffort(page, "  ＭＥＤＩＵＭ  ", "task")).toBe("Medium");
    expect(await selectGeminiEffort(page, "medium", "task")).toBe("Medium");
    await page.evaluate(function () { document.body.dataset.keepRoot = "true"; }.toString(), undefined);
    expect(await selectGeminiEffort(page, "높음", "chat")).toBe("높음");
    expect(await page.evaluate<undefined, { selections: string[]; selected: string | null | undefined; closed: boolean }>(function () {
      const events = JSON.parse(document.body.dataset.pickerEvents!) as string[];
      return { selections: events.filter(event => event.startsWith("effort:")),
        selected: document.querySelector('#effort-menu [aria-checked="true"]')?.getAttribute("data-value"),
        closed: (document.getElementById("model-menu") as HTMLElement).hidden && (document.getElementById("effort-menu") as HTMLElement).hidden };
    }.toString(), undefined)).toEqual({ selections: ["effort:medium", "effort:high"], selected: "high", closed: true });
  });
}, 20_000);

test("verifies effort in a linked submenu when the root menu is temporarily hidden", async () => {
  await withGeminiDom(geminiEffortPickerFixture.replace("사고 수준<mat-icon>", "Reasoning<mat-icon>"), async page => {
    await page.evaluate(function () { document.body.dataset.hideRoot = "true"; }.toString(), undefined);
    expect(await selectGeminiEffort(page, "높음", "task")).toBe("높음");
  });
}, 20_000);

test("rejects locked, disabled, ambiguous and unconfirmed effort selections without prompt input", async () => {
  await withGeminiDom(geminiEffortPickerFixture, async page => {
    await expect(selectGeminiEffort(page, "Ultra", "task")).rejects.toThrow("locked or unavailable");
    await expect(selectGeminiEffort(page, "Disabled", "task")).rejects.toThrow("locked or unavailable");
    await expect(selectGeminiEffort(page, "Duplicate", "task")).rejects.toThrow("not uniquely identifiable");
    await expect(selectGeminiEffort(page, "Med", "task")).rejects.toThrow("not uniquely identifiable");
    await page.evaluate(function () {
      (document.querySelector('#effort-menu [data-value="high"]') as HTMLElement).style.pointerEvents = "none";
    }.toString(), undefined);
    await expect(selectGeminiEffort(page, "높음", "task")).rejects.toThrow("not a visible click target");
    expect(await page.evaluate<undefined, string[]>(function () {
      return (JSON.parse(document.body.dataset.pickerEvents!) as string[]).filter(event => event.startsWith("effort:"));
    }.toString(), undefined)).toEqual([]);
    await page.evaluate(function () {
      (document.querySelector('#effort-menu [data-value="high"]') as HTMLElement).style.pointerEvents = "";
      document.body.dataset.ignoreEffort = "true";
    }.toString(), undefined);
    await expect(selectGeminiEffort(page, "높음", "task")).rejects.toThrow("could not be verified");
    expect(await page.evaluate<undefined, string[]>(function () {
      return (JSON.parse(document.body.dataset.pickerEvents!) as string[]).filter(event => event.startsWith("effort:"));
    }.toString(), undefined)).toEqual(["effort:high"]);
  });
}, 20_000);
