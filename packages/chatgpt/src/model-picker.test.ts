import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { diagnosticFingerprint, observeDiagnosticEvents, structuralDiagnosticEvent } from "@tela/core";
import { runInNewContext } from "node:vm";
import {
  ChatGptWebModelPickerControlUnavailableError,
  chatGptWebFamilyKey,
  chatGptWebModelId,
  discoverChatGptWebModelFamilies,
  parseChatGptWebModelId,
  selectChatGptWebModel,
} from "./model-picker";
import { BROWSER_PAGE_AUTOMATION, BrowserPointerTargetChangedError, type BrowserPageAutomation, type BrowserSurfaceLease } from "@tela/browser-host";
import { modelPickerDomFixture } from "./fixtures/model-picker-dom";

function pickerSurface(page: BrowserPageAutomation): BrowserSurfaceLease {
  return { leaseId: "fixture-picker-lease", taskId: "fixture-picker-task", epochId: "fixture-picker-epoch",
    capability: (key: unknown) => key === BROWSER_PAGE_AUTOMATION ? page : undefined } as BrowserSurfaceLease;
}

for (const disabledBy of ["native", "aria"] as const) {
  test(`model discovery waits for a mounted ${disabledBy}-disabled control before activation`, async () => {
    let disabled = true, observations = 0, activations = 0;
    class Element {
      constructor(readonly kind: string) {}
      get disabled() { return this.kind === "control" && disabledBy === "native" && disabled; }
      getClientRects() { return [{}]; }
      getBoundingClientRect() { return { left: 0, top: 0, width: 10, height: 10 }; }
      getAttribute(name: string) { return this.kind === "control" && name === "aria-disabled"
        && disabledBy === "aria" ? String(disabled) : null; }
      closest() { return form; }
      querySelector() { return null; }
      querySelectorAll() { return this.kind === "form" ? [control] : []; }
      contains(element: unknown) { return element === this; }
    }
    const form = new Element("form"), composer = new Element("composer"), control = new Element("control");
    const page: BrowserPageAutomation = {
      async evaluate(source) {
        if (source.includes("chatgpt-tela-model-picker-activate-v1")) {
          activations++;
          throw Error(disabled ? "activated disabled control" : "enabled control reached");
        }
        const snapshot = runInNewContext(`(${source})()`, {
          HTMLElement: Element,
          getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
          document: {
            querySelectorAll: (selector: string) => selector.includes("prompt-textarea") ? [composer]
              : selector.includes("button[") ? [control] : [],
            getElementById: () => null, elementFromPoint: () => control,
            hasFocus: () => false, hidden: false, readyState: "complete", activeElement: null,
          },
        });
        if (++observations === 2) disabled = false;
        return snapshot;
      },
      async pressKey() { throw Error("unexpected keypress"); }, async pointerMove() {}, async pointerClick() { throw Error("unexpected pointer"); },
      async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    await expect(selectChatGptWebModel(pickerSurface(page), { familyKey: chatGptWebFamilyKey("Fixture"), effort: "low" }))
      .rejects.toThrow("enabled control reached");
    expect(observations).toBe(3);
    expect(activations).toBe(1);
  });
}

describe("ChatGPT Web model route identity", () => {
  test("a dismissed menu that reopens simple does not falsely prove advanced preference", async () => {
    let opened = true, advanced = false, pointerActivations = 0;
    const page: BrowserPageAutomation = {
      async evaluate(source, argument) {
        if (source.includes("chatgpt-tela-model-picker-activate-v1")) {
          const action = argument as { target: string; method: string };
          if (action.method === "trusted-target") return { ok: true, point: { x: 10, y: 20 } } as never;
          if (action.target === "advanced") opened = false; // dismissed, preference NOT committed
          return { ok: true } as never;
        }
        return { controlCount: 1, controlOpen: opened, menuCount: opened ? 1 : 0,
          view: opened ? advanced ? "advanced" : "simple" : undefined,
          advancedPoint: opened && !advanced ? { x: 10, y: 20 } : undefined,
          families: opened && advanced ? [{ label: "Fixture", checked: true, disabled: false }] : [],
          slider: opened ? { min: 0, max: 0, value: 0, power: false, ticks: [{ locked: false, selected: true }] } : undefined,
        } as never;
      },
      async pressKey(key) { opened = key === "Enter"; },
      async pointerMove() {},
      async pointerClick(_point, _signal, revalidate) {
        expect(await revalidate?.()).toBe(true); pointerActivations++; advanced = true; opened = false;
      },
      async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    const surface = pickerSurface(page);
    await selectChatGptWebModel(surface, { familyKey: chatGptWebFamilyKey("Fixture"), effort: "low" });
    expect(pointerActivations).toBe(1);
    expect(opened).toBe(false);
    const row = readFileSync(process.env.TELA_DIAGNOSTIC_FILE!, "utf8").trim().split("\n")
      .map(line => structuralDiagnosticEvent(JSON.parse(line))).filter(event => event?.stage === "web_model_selected").at(-1);
    expect(row).toMatchObject({provider_kind:"web",effort:"low",family_fingerprint:diagnosticFingerprint(chatGptWebFamilyKey("Fixture")),family_readback_proven:true,effort_readback_proven:true});
  });
  test("only one visible composer with a missing model control qualifies for a bounded preparation recovery", () => {
    const candidate = new ChatGptWebModelPickerControlUnavailableError();
    expect(candidate.code).toBe("tela_web_model_picker_control_unavailable");
    expect(candidate.message).not.toMatch(/login|account|sign.in/i);
  });
  test("missing family produces a semantic catalog fault without selecting a replacement", async () => {
    let activations = 0;
    const page: BrowserPageAutomation = {
      async evaluate(source) {
        if (source.includes("chatgpt-tela-model-picker-activate-v1")) activations++;
        return { controlCount: 1, controlOpen: true, menuCount: 1, view: "advanced",
          families: [{ label: "New fixture family", checked: true, disabled: false }],
          slider: { min: 0, max: 0, value: 0, power: false,
            ticks: [{ locked: false, selected: true }] } } as never;
      },
      async pressKey() {}, async pointerMove() {}, async pointerClick() { throw new Error("unexpected selection"); },
      async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    const surface = pickerSurface(page);
    await expect(selectChatGptWebModel(surface, { familyKey: chatGptWebFamilyKey("Old fixture family"), effort: "low" }))
      .rejects.toMatchObject({ code: "tela_web_model_unavailable", unavailable: "family" });
    expect(activations).toBe(0);
  });
  test("the selected family can become disabled while another family remains available before final readback", async () => {
    let locked = false, activations = 0;
    const page: BrowserPageAutomation = {
      async evaluate(source) {
        if (source.includes("chatgpt-tela-model-picker-activate-v1")) activations++;
        return { controlCount: 1, controlOpen: true, menuCount: 1, view: "advanced",
          families: [{ label: "Fixture", checked: true, disabled: locked },
            { label: "Alternative", checked: false, disabled: false }],
          slider: { min: 0, max: 0, value: 0, power: false, ticks: [{ locked: false, selected: true }] } } as never;
      },
      async pressKey(key) { if (key === "Escape") locked = true; },
      async pointerMove() {},
      async pointerClick() { throw Error("unexpected model change"); },
      async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    await expect(selectChatGptWebModel(pickerSurface(page), {
      familyKey: chatGptWebFamilyKey("Fixture"), effort: "low",
    })).rejects.toMatchObject({ code: "tela_web_model_unavailable", unavailable: "family" });
    expect(activations).toBe(0);
  });
  test("the selected effort can become locked before final model readback", async () => {
    let locked = false;
    let modelActivations = 0;
    const page: BrowserPageAutomation = {
      async evaluate(source) {
        if (source.includes("chatgpt-tela-model-picker-activate-v1")) modelActivations++;
        return { controlCount: 1, controlOpen: true, menuCount: 1, view: "advanced",
          families: [{ label: "Fixture", checked: true, disabled: false }],
          slider: { min: 0, max: 0, value: 0, power: true, ticks: [{ locked, selected: true }] } } as never;
      },
      async pressKey(key) { if (key === "Escape") locked = true; },
      async pointerMove() {},
      async pointerClick() { throw new Error("unexpected selection"); },
      async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    await expect(selectChatGptWebModel(pickerSurface(page), {
      familyKey: chatGptWebFamilyKey("Fixture"), effort: "low",
    })).rejects.toMatchObject({ code: "tela_web_model_unavailable", unavailable: "effort" });
    expect(modelActivations).toBe(0);
  });
  test("a committed effort reads back from the inert slider of the hidden simple view", async () => {
    const page: BrowserPageAutomation = {
      async evaluate() {
        return { controlCount: 1, controlOpen: true, menuCount: 1, view: "advanced",
          families: [{ label: "Fixture", checked: true, disabled: false }],
          slider: { min: 0, max: 1, value: 1, power: false, ticks: [{ locked: null, selected: true }, { locked: null, selected: true }] } } as never;
      },
      async pressKey() {},
      async pointerMove() {},
      async pointerClick() { throw new Error("unexpected selection"); },
      async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    await selectChatGptWebModel(pickerSurface(page), { familyKey: chatGptWebFamilyKey("Fixture"), effort: "medium" });
  });
  test("reads back a committed advanced view after the picker dismisses during transition", async () => {
    let opened = true;
    let advanced = false;
    let advancedActivations = 0;
    const page: BrowserPageAutomation = {
      async evaluate(source, argument) {
        if (source.includes("chatgpt-tela-model-picker-activate-v1")) {
          const action = argument as { target: string; method: string };
          if (action.target === "advanced") {
            advancedActivations++;
            advanced = true;
            opened = false;
          }
          return { ok: true } as never;
        }
        return {
          controlCount: 1, controlOpen: opened, menuCount: opened ? 1 : 0,
          view: opened ? (advanced ? "advanced" : "simple") : undefined,
          families: opened && advanced ? [{ label: "Fixture", checked: true, disabled: false }] : [],
          slider: opened ? { min: 0, max: 0, value: 0, power: false,
            ticks: [{ locked: false, selected: true }] } : undefined,
        } as never;
      },
      async pressKey(key) { opened = key === "Enter"; },
      async pointerMove() {},
      async pointerClick() { throw new Error("unexpected pointer fallback"); },
      async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    const surface = pickerSurface(page);
    await selectChatGptWebModel(surface, { familyKey: chatGptWebFamilyKey("Fixture"), effort: "low" });
    expect(advancedActivations).toBe(1);
    expect(opened).toBe(false);
  });
  test("requires native activation and advanced readback when a DOM toggle click has no effect", async () => {
    let opened = true;
    let advanced = false;
    let advancedActivations = 0;
    let pointerActivations = 0;
    const page: BrowserPageAutomation = {
      async evaluate(source, argument) {
        if (source.includes("chatgpt-tela-model-picker-activate-v1")) {
          const action = argument as { target: string; method: string };
          if (action.method === "trusted-target") return { ok: true, point: { x: 10, y: 20 } } as never;
          if (action.target === "advanced") {
            advancedActivations++;
            // DOM dispatch succeeds but the application ignores it.
          }
          return { ok: true } as never;
        }
        return {
          controlCount: 1, controlOpen: opened, menuCount: opened ? 1 : 0,
          view: opened ? (advanced ? "advanced" : "simple") : undefined,
          advancedPoint: opened && !advanced ? { x: 10, y: 20 } : undefined,
          families: opened && advanced ? [{ label: "Fixture", checked: true, disabled: false }] : [],
          slider: opened ? { min: 0, max: 0, value: 0, power: false,
            ticks: [{ locked: false, selected: true }] } : undefined,
        } as never;
      },
      async pressKey(key) { opened = key === "Enter"; },
      async pointerMove() {},
      async pointerClick(point, _signal, revalidate) {
        expect(await revalidate?.()).toBe(true);
        expect(point).toEqual({ x: 10, y: 20 });
        pointerActivations++; advanced = true; opened = false;
      },
      async typeFocusedEditable() {}, async clearFocusedEditable() {},
      async insertFocusedText() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    const surface = pickerSurface(page);
    await selectChatGptWebModel(surface, { familyKey: chatGptWebFamilyKey("Fixture"), effort: "low" });
    expect(advancedActivations).toBe(1);
    expect(pointerActivations).toBe(1);
    expect(opened).toBe(false);
  });
  test("derives one stable opaque family identity from the visible label", () => {
    const first = chatGptWebFamilyKey("  GPT 5.6   Sol ");
    const second = chatGptWebFamilyKey("GPT 5.6 Sol");
    expect(first).toBe(second);
    expect(first).toMatch(/^[a-f0-9]{20}$/);
    expect(chatGptWebModelId(first)).toBe(`chatgpt-tela-web/family/${first}`);
    expect(parseChatGptWebModelId(chatGptWebModelId(first))).toEqual({ familyKey: first });
  });

  test("Latest and 최신 retain the original English family key", () => {
    expect(chatGptWebFamilyKey("Latest")).toBe("c4d2292bdcb759d08613");
    expect(chatGptWebFamilyKey(" 최신 ")).toBe(chatGptWebFamilyKey("Latest"));
    expect(chatGptWebFamilyKey("Older")).not.toBe(chatGptWebFamilyKey("Latest"));
    expect(chatGptWebFamilyKey("GPT-6.2")).toBe(chatGptWebFamilyKey("6.2"));
    expect(chatGptWebFamilyKey("GPT-6")).toBe(chatGptWebFamilyKey("6"));
    expect(chatGptWebFamilyKey("GPT-6.2")).not.toBe(chatGptWebFamilyKey("Latest"));
  });

  test("native model ids remain outside the Web route namespace and malformed Web ids fail closed", () => {
    expect(parseChatGptWebModelId("gpt-native-model")).toBeUndefined();
    expect(() => parseChatGptWebModelId("chatgpt-tela-web/family/not-a-key")).toThrow("malformed");
  });
});

for (const locale of ["ko", "en"] as const) {
  test(`split-view DOM catalog and xhigh readback (${locale})`, async () => {
    const fixture = modelPickerDomFixture(locale);
    const surface = pickerSurface(fixture.page);
    const catalog = await discoverChatGptWebModelFamilies(surface);
    expect(catalog.map(family => family.label)).toEqual(fixture.labels.filter(label => label !== "Pro"));
    expect(catalog.every(family => family.availableEfforts.includes("xhigh"))).toBe(true);
    expect(fixture.events.some(event => event === "view:simple")).toBe(true);
    expect(fixture.events.some(event => event === "family:Pro")).toBe(false);
    expect(fixture.state.family).toBe(fixture.labels[0]!);
    expect(fixture.state.effort).toBe(3);
    // Another selection and a lower effort must both be corrected before send.
    fixture.state.family = fixture.labels[1]!;
    fixture.state.effort = 0;
    await selectChatGptWebModel(surface, { familyKey: chatGptWebFamilyKey("Latest"), effort: "xhigh" });
    expect(fixture.state.family).toBe(fixture.labels[0]!);
    expect(fixture.state.effort).toBe(3);
    expect(fixture.state.open).toBe(false);
  });
}


test.each([
  { state: "unchanged", initialFamily: "Fixture", initialEffort: 0, expectedFamilyActions: 0, expectedEffortActions: 0 },
  { state: "human-changed", initialFamily: "Alternative", initialEffort: 1, expectedFamilyActions: 1, expectedEffortActions: 1 },
])("a closed composer requires live model readback after interactive reveal: $state", async scenario => {
  // Both cases assume the same cached route, surface and document generation.
  // The closed composer alone cannot establish whether a person changed its applied selection.
  let family = scenario.initialFamily, effort: number = scenario.initialEffort, open = false;
  let pickerOpens = 0, familyActions = 0, effortActions = 0;
  let closedReadback: { controlCount: number; controlOpen: boolean; menuCount: number;
    families: readonly unknown[]; slider?: unknown } | undefined;
  const page: BrowserPageAutomation = {
    async evaluate(source, argument) {
      if (source.includes("chatgpt-tela-model-picker-activate-v1")) {
        const action = argument as { target: string; index?: number };
        if (action.target === "family") { familyActions++; family = "Fixture"; }
        if (action.target === "effort") { effortActions++; effort = action.index!; }
        return { ok: true } as never;
      }
      const snapshot = {
        controlCount: 1, controlOpen: open, menuCount: open ? 1 : 0,
        view: open ? "advanced" : undefined,
        families: open ? [
          { label: "Fixture", checked: family === "Fixture", disabled: false },
          { label: "Alternative", checked: family === "Alternative", disabled: false },
        ] : [],
        slider: open ? { min: 0, max: 1, value: effort, power: true,
          ticks: [{ locked: false, selected: effort === 0 }, { locked: false, selected: effort === 1 }] } : undefined,
      };
      if (!open && !closedReadback) closedReadback = snapshot;
      return snapshot as never;
    },
    async pressKey(key) {
      if (key === "Enter") { open = true; pickerOpens++; }
      if (key === "Escape") open = false;
    },
    async pointerMove() {},
    async pointerClick() { throw Error("no pointer fallback expected"); },
    async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
    async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
  };
  await selectChatGptWebModel(pickerSurface(page), {
    familyKey: chatGptWebFamilyKey("Fixture"), effort: "low",
  });
  expect(closedReadback).toMatchObject({
    controlCount: 1, controlOpen: false, menuCount: 0, families: [], slider: undefined,
  });
  expect(pickerOpens).toBeGreaterThan(0);
  expect({ family, effort, open }).toEqual({ family: "Fixture", effort: 0, open: false });
  expect(familyActions).toBe(scenario.expectedFamilyActions);
  expect(effortActions).toBe(scenario.expectedEffortActions);
});

for (const labels of [
  ["Latest", "Latest", "Latest", "최신"],
  ["최신", "최신", "최신", "Latest"],
]) test(`four consecutive selections survive a locale switch: ${labels.join(" → ")}`, async () => {
  let opened = true;
  let value = 0;
  let effortClicks = 0;
  let label = labels[0]!;
  const page: BrowserPageAutomation = {
    async evaluate(source, argument) {
      if (source.includes("chatgpt-tela-model-picker-activate-v1")) {
        const action = argument as { target: string; index?: number };
        if (action.target === "effort") { effortClicks++; value = action.index!; }
        return { ok: true } as never;
      }
      return { controlCount: 1, controlOpen: opened, menuCount: opened ? 1 : 0,
        view: opened ? "advanced" : undefined,
        families: opened ? [{ label, checked: true, disabled: false }] : [],
        slider: opened ? { min: 0, max: 1, value, power: true,
          ticks: [{ locked: false, selected: value === 0 }, { locked: false, selected: value === 1 }] } : undefined,
      } as never;
    },
    async pressKey(key) { if (key === "Escape") opened = false; if (key === "Enter") opened = true; },
    async pointerMove() {},
    async pointerClick() { throw new Error("no geometry must not cause a pointer click"); },
    async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
    async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
  };
  const surface = pickerSurface(page);
  for (const [index, nextLabel] of labels.entries()) {
    label = nextLabel;
    const effort = index % 2 === 0 ? "medium" : "low";
    await selectChatGptWebModel(surface, { familyKey: chatGptWebFamilyKey("Latest"), effort });
    expect(value).toBe(effort === "medium" ? 1 : 0);
    expect(opened).toBe(false);
  }
  expect(effortClicks).toBe(4);
});


test("duplicate visible composers cannot select even a unique model control", async () => {
  const controller = new AbortController();
  let activations = 0;
  let observedComposerCount = 0;
  class Element {
    getClientRects() { return [{}]; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 10, height: 10 }; }
    getAttribute() { return null; }
    closest() { return form; }
    querySelectorAll() { return [control]; }
  }
  const control = new Element(); const form = new Element();
  const composers = [new Element(), new Element()];
  const page: BrowserPageAutomation = {
    async evaluate(source) {
      if (source.includes("chatgpt-tela-model-picker-activate-v1")) {
        activations++; throw new Error("unexpected ambiguous activation");
      }
      const result = runInNewContext(`(${source})()`, {
        HTMLElement: Element,
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        document: {
          querySelectorAll: (selector: string) => selector.includes("prompt-textarea") ? composers
            : selector.includes("button[") ? [control] : [],
          getElementById: () => null,
        },
      });
      observedComposerCount = result.structure.composerCount;
      controller.abort(new Error("composer-observation-stopped"));
      return result;
    },
    async pressKey() { throw new Error("unexpected ambiguous keypress"); },
    async pointerMove() {},
    async pointerClick() { throw new Error("unexpected ambiguous pointer"); },
    async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
    async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
  };
  const surface = pickerSurface(page);
  await expect(selectChatGptWebModel(surface, { familyKey: chatGptWebFamilyKey("Fixture"), effort: "low" }, controller.signal))
    .rejects.toThrow("composer-observation-stopped");
  expect(observedComposerCount).toBe(2);
  expect(activations).toBe(0);
});

for (const scenario of [
  { name: "opacity exclusion", selectorMatches: true },
  { name: "selector mismatch", selectorMatches: false },
]) test(`missing picker diagnostics distinguish ${scenario.name} from absent menu candidates`, async () => {
  const observed: Record<string, number | boolean> [] = [];
  class Element {
    constructor(readonly kind: string) {}
    getClientRects() { return [{}]; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 10, height: 10 }; }
    getAttribute() { return null; }
    closest() { return form; }
    querySelectorAll(selector: string) {
      if (this.kind !== "form") return [];
      if (selector.includes('data-tone')) return scenario.selectorMatches ? [control] : [];
      if (selector.includes('aria-haspopup')) return [control];
      return [];
    }
  }
  const form = new Element("form"), composer = new Element("composer"), control = new Element("control");
  const page: BrowserPageAutomation = {
    async evaluate(source) {
      const result = runInNewContext(`(${source})()`, {
        HTMLElement: Element,
        getComputedStyle: (element: Element) => ({ display: "block", visibility: "visible",
          opacity: element === control && scenario.selectorMatches ? "0" : "1" }),
        document: {
          querySelectorAll: (selector: string) => selector.includes("prompt-textarea") ? [composer]
            : selector.includes('data-tone') && scenario.selectorMatches ? [control] : [],
          getElementById: () => null, elementFromPoint: () => null,
          hidden: true, readyState: "complete", hasFocus: () => false, activeElement: null,
        },
      }) as { diagnostic: Record<string, number | boolean> };
      observed.push(result.diagnostic);
      throw Error("fixture observation captured");
    },
    async pressKey() {}, async pointerMove() {}, async pointerClick() {}, async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
    async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
  };
  await expect(selectChatGptWebModel(pickerSurface(page), { familyKey: chatGptWebFamilyKey("Fixture"), effort: "low" }))
    .rejects.toThrow("fixture observation captured");
  expect(observed[0]).toMatchObject({ probe_available: true,
    raw_global_control_count: scenario.selectorMatches ? 1 : 0,
    raw_form_control_count: scenario.selectorMatches ? 1 : 0,
    global_excluded_opacity: scenario.selectorMatches ? 1 : 0,
    form_excluded_opacity: scenario.selectorMatches ? 1 : 0,
    generic_form_menu_candidate_count: 1 });
});

for (const scenario of [
  { name: "omitted aria-hidden", hidden: null, visible: true, count: 1, expected: true },
  { name: "explicit exposed", hidden: "false", visible: true, count: 1, expected: true },
  { name: "explicit hidden", hidden: "true", visible: true, count: 1, expected: false },
  { name: "not rendered", hidden: null, visible: false, count: 1, expected: false },
  { name: "ambiguous exposed", hidden: null, visible: true, count: 2, expected: false },
]) {
  test(`advanced toggle uses actual visibility: ${scenario.name}`, async () => {
    let clicks = 0; let activationOk = false;
    class Element {
      constructor(readonly kind: string) {}
      getClientRects() { return this.kind === "toggle" && !scenario.visible ? [] : [{}]; }
      getBoundingClientRect() { return { left: 0, top: 0, width: 10, height: 10 }; }
      getAttribute(name: string) { return this.kind === "control" && name === "aria-controls" ? "owned-menu"
        : this.kind === "toggle" && name === "aria-hidden" ? scenario.hidden : null; }
      closest() { return form; }
      querySelectorAll(selector: string) { return selector.includes("data-model-picker-view-toggle")
        ? Array.from({ length: scenario.count }, () => toggle) : this.kind === "form" ? [control] : []; }
      click() { clicks++; }
    }
    const form = new Element("form"), control = new Element("control"), toggle = new Element("toggle"), menu = new Element("menu");
    const page: BrowserPageAutomation = {
      async evaluate(source, argument) {
        if (!source.includes("chatgpt-tela-model-picker-activate-v1")) return {
          controlCount: 1, controlOpen: true, menuCount: 1, view: "simple", families: [],
        } as never;
        const result = runInNewContext(`(${source})(input)`, {
          input: argument, HTMLElement: Element,
          getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
          document: { querySelectorAll: () => [new Element("composer")], getElementById: () => menu },
        });
        activationOk = result.ok;
        throw new Error("fixture stopped after real activation predicate");
      },
      async pressKey() {}, async pointerMove() {}, async pointerClick() { throw Error("unexpected fallback"); },
      async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    const surface = pickerSurface(page);
    await expect(selectChatGptWebModel(surface, { familyKey: chatGptWebFamilyKey("Fixture"), effort: "low" })).rejects.toThrow();
    expect(activationOk).toBe(scenario.expected); expect(clicks).toBe(scenario.expected ? 1 : 0);
  });
}

// Exercise the actual renderer observation, rather than returning a fabricated snapshot.
for (const scenario of [
  { name: "open menu with transparent presentation", open: true, rendered: true, disabled: false, expected: 1 },
  { name: "closed retained menu", open: false, rendered: true, disabled: false, expected: 0 },
  { name: "open control without rendered menu", open: true, rendered: false, disabled: false, expected: 0 },
  { name: "owned open menu with a disabled trigger", open: true, rendered: true, disabled: true, expected: 1 },
]) {
  test(`picker uses owned open state: ${scenario.name}`, async () => {
    let observation: { menuCount: number; controlOpen: boolean; controlCount: number } | undefined;
    let activations = 0;
    class Element {
      isConnected = true;
      constructor(readonly kind: string) {}
      get disabled() { return this.kind === "control" && scenario.disabled; }
      getClientRects() { return this.kind === "menu" && !scenario.rendered ? [] : [{}]; }
      getBoundingClientRect() { return { left: 0, top: 0, width: 10, height: 10 }; }
      getAttribute(name: string) {
        if (this.kind !== "control") return null;
        if (name === "aria-controls") return "fixture-menu";
        if (name === "aria-expanded") return String(scenario.open);
        return null;
      }
      closest() { return form; }
      querySelector() { return null; }
      querySelectorAll() { return this.kind === "form" ? [control] : []; }
      contains(element: unknown) { return element === this; }
    }
    const composer = new Element("composer"), form = new Element("form");
    const control = new Element("control"), menu = new Element("menu");
    const page: BrowserPageAutomation = {
      async evaluate(source) {
        if (source.includes("chatgpt-tela-model-picker-activate-v1")) { activations++; throw Error("unexpected activation"); }
        observation = runInNewContext(`(${source})()`, {
          HTMLElement: Element,
          getComputedStyle: (element: Element) => ({
            display: element.kind === "menu" && !scenario.rendered ? "none" : "block",
            visibility: "visible", opacity: element.kind === "menu" ? "0" : "1",
          }),
          document: {
            querySelectorAll: (selector: string) => selector.includes("prompt-textarea") ? [composer]
              : selector.includes("button[") ? [control] : [],
            getElementById: () => menu, elementFromPoint: () => control,
            hasFocus: () => false, hidden: true, readyState: "complete", activeElement: control,
          },
        });
        throw Error("fixture observation complete");
      },
      async pressKey() { activations++; }, async pointerMove() {}, async pointerClick() { activations++; },
      async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
      async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
    };
    const surface = pickerSurface(page);
    await expect(selectChatGptWebModel(surface, { familyKey: chatGptWebFamilyKey("Fixture"), effort: "low" }))
      .rejects.toThrow("fixture observation complete");
    expect(observation).toMatchObject({ menuCount: scenario.expected, controlOpen: scenario.open, controlCount: 1 });
    expect(activations).toBe(0);
  });
}


test("delayed native effort click re-finds the requested tick when another tick occupies its old point", async () => {
  const fixture = modelPickerDomFixture("en");
  fixture.state.effort = 3;
  fixture.moveTicksBeforeClick();
  await selectChatGptWebModel(pickerSurface(fixture.page), { familyKey: chatGptWebFamilyKey("Latest"), effort: "low" });
  expect(fixture.state.effort).toBe(0);
  expect(fixture.events.filter(event => event.startsWith("effort:"))).toEqual(["effort:0"]);
});

test.each(["locate-refused", "dispatch-refused", "post-dispatch-error", "aborted"] as const)(
  "trusted effort pointer preserves the existing fallback boundary (%s)", async scenario => {
    const fixture = modelPickerDomFixture("en");
    const { page } = fixture;
    const controller = new AbortController();
    const error = new Error("fixture input transport failed after click");
    const evaluate = page.evaluate.bind(page);
    const pointerClick = page.pointerClick.bind(page);
    let nativeAttempts = 0;
    let domEffortClicks = 0;
    if (scenario === "locate-refused") fixture.coverFirstTick();
    page.evaluate = async (source, input, signal) => {
      const action = input as { target?: string; method?: string } | undefined;
      if (source.includes("chatgpt-tela-model-picker-activate-v1") && action?.target === "effort") {
        if (action.method === "click") domEffortClicks++;
      }
      return evaluate(source, input, signal);
    };
    page.pointerClick = async (point, signal, revalidate) => {
      nativeAttempts++;
      if (scenario === "dispatch-refused") throw new BrowserPointerTargetChangedError();
      if (scenario === "aborted") {
        controller.abort(error);
        signal?.throwIfAborted();
      }
      await pointerClick(point, signal, revalidate);
      if (scenario === "post-dispatch-error") throw error;
    };
    const reasons: unknown[] = [];
    const stop = observeDiagnosticEvents(row => {
      if (row.stage === "web_model_picker_action_failed" && row.kind === "trusted_pointer") reasons.push(row.reason_class);
    });
    try {
      const selection = selectChatGptWebModel(pickerSurface(page), { familyKey: chatGptWebFamilyKey("Latest"), effort: "low" }, controller.signal);
      if (scenario === "post-dispatch-error" || scenario === "aborted") {
        await expect(selection).rejects.toBe(error);
        expect(nativeAttempts).toBe(1);
        expect(domEffortClicks).toBe(0);
        expect(fixture.events.filter(event => event.startsWith("effort:"))).toEqual(scenario === "post-dispatch-error" ? ["effort:0"] : []);
      } else {
        await selection;
        expect(nativeAttempts).toBe(scenario === "locate-refused" ? 0 : 3);
        expect(domEffortClicks).toBe(1);
        expect(fixture.state.effort).toBe(0);
        expect(fixture.events.filter(event => event.startsWith("effort:"))).toEqual(["effort:0"]);
      }
      if (scenario === "locate-refused") expect(reasons).toEqual(["different-action"]);
    } finally { stop?.(); }
  });

test("a covered, unresponsive list toggle returns to reasoning through the selected model only", async () => {
  const fixture = modelPickerDomFixture("ko");
  fixture.coverListToggle();
  const surface = { surfaceId: "covered-list-toggle", leaseId: "covered-list-toggle", connected: true,
    async currentUrl() { return "https://chatgpt.com/c/fixture"; }, async navigate() {},
    capability(key: unknown) { return key === BROWSER_PAGE_AUTOMATION ? fixture.page : undefined; } } as any;
  const latest = chatGptWebFamilyKey("최신");
  fixture.state.effort = 1;
  await selectChatGptWebModel(surface, { familyKey: latest, effort: "xhigh" });
  expect(fixture.state).toMatchObject({ family: "최신", effort: 3 });
  expect(fixture.events.filter(event => event.startsWith("family:") && event !== "family:최신")).toEqual([]);

  const catalog = await discoverChatGptWebModelFamilies(surface);
  expect(catalog.map(row => row.label)).toEqual(["최신", "6", "GPT-5.6"]);
  expect(catalog.every(row => row.availableEfforts.includes("xhigh"))).toBe(true);
  expect(fixture.state).toMatchObject({ family: "최신", effort: 3 });
}, 20_000);

test("Latest High verifies the active level and never accepts Pro at the same slider position", async () => {
  for (const label of ["High", "Pro", "Extra High"]) {
    const fixture = modelPickerDomFixture("ko", label);
    fixture.state.effort = 2;
    const run = selectChatGptWebModel(pickerSurface(fixture.page), { familyKey: chatGptWebFamilyKey("Latest"), effort: "high" });
    if (label === "High") await run;
    else await expect(run).rejects.toThrow("unavailable");
    expect(fixture.events.filter(event => event.startsWith("family:"))).toEqual([]);
  }
});
