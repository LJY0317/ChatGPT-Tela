import { expect, test } from "bun:test";
import { observeDiagnosticEvents, type StructuralDiagnosticEvent } from "@tela/core";
import type { BrowserPageAutomation } from "@tela/browser-host";
import { DelegationProviderFailureError, classifyDelegationFailure, webAskNextAction } from "@tela/web-delegation-core";
import { observeGeminiConnectorSelection, selectGeminiConnector } from "./index";
import { withGeminiDom } from "./dom-fixture";

function connectorPage(options: {
  readonly initialText?: string;
  readonly initiallySelected?: readonly string[];
  readonly suggestionCount?: number;
}) {
  let selected = [...(options.initiallySelected ?? [])];
  let focused = false;
  let text = options.initialText ?? "";
  const typed: string[] = [];
  const clicks: { readonly x: number; readonly y: number }[] = [];
  const page = {
    async evaluate(source: string) {
      if (source.includes("inspectGeminiComposer")) {
        return {
          count: 1,
          editable: true,
          focused,
          url: "https://gemini.google.com/",
          text,
          selectedConnectors: selected,
        };
      }
      if (source.includes("focusGeminiComposer")) {
        focused = true;
        return true;
      }
      if (source.includes("document.getAnimations()")) return 0;
      if (source.includes("findGeminiConnectorSuggestion")) {
        return {
          count: options.suggestionCount ?? 1,
          point: { x: 44, y: 55 },
        };
      }
      throw new Error("unexpected page evaluation");
    },
    async typeFocusedEditable(value: string) {
      typed.push(value);
      text = value;
    },
    async mutationRevision() { return 0; },
    async pointerClick(point: { readonly x: number; readonly y: number }, _signal?: AbortSignal, revalidate?: () => Promise<boolean>) {
      expect(await revalidate?.()).toBe(true);
      clicks.push(point);
      text = "";
      selected = ["Tela Remote"];
    },
  } as unknown as BrowserPageAutomation;
  return { page, typed, clicks };
}

test("selects and verifies the requested Gemini connector pill", async () => {
  const { page, typed, clicks } = connectorPage({});
  const result = await selectGeminiConnector(page, "@Tela Remote", () => {});
  expect(typed).toEqual(["@Tela"]);
  expect(clicks).toEqual([{ x: 44, y: 55 }]);
  expect(result.selectedConnectors).toEqual(["Tela Remote"]);
});

test("Gemini mention and chip diagnostics do not disclose the connector identity", async () => {
  const { page } = connectorPage({});
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
  try { await selectGeminiConnector(page, "Tela Remote", () => {}); }
  finally { stop?.(); }
  expect(events.map(row => row.stage)).toContain("web_connector_selection_verified");
  expect(events.find(row => row.stage === "web_connector_suggestion_observed")).toMatchObject({ suggestion_count: 1 });
  expect(JSON.stringify(events)).not.toContain("Tela Remote");
});

test("reuses an already selected connector without typing or clicking", async () => {
  const { page, typed, clicks } = connectorPage({ initiallySelected: ["Tela Remote"] });
  const result = await selectGeminiConnector(page, "Tela Remote", () => {});
  expect(result.selectedConnectors).toEqual(["Tela Remote"]);
  expect(typed).toEqual([]);
  expect(clicks).toEqual([]);
});

test("does not overwrite composer text or choose an ambiguous connector suggestion", async () => {
  const nonEmpty = connectorPage({ initialText: "unfinished prompt" });
  await expect(selectGeminiConnector(nonEmpty.page, "Tela Remote", () => {})).rejects.toThrow("empty composer");
  expect(nonEmpty.typed).toEqual([]);
  const ambiguous = connectorPage({ suggestionCount: 2 });
  const error = await selectGeminiConnector(ambiguous.page, "Tela Remote", () => {}).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DelegationProviderFailureError);
  const refusal = error as DelegationProviderFailureError;
  expect(refusal.failure.code).toBe("target_mismatch");
  expect(refusal.failure.submissionState).toBe("not_submitted");
  expect(webAskNextAction(refusal.failure.code, refusal.failure.submissionState)).toBe("correct_target");
  expect(ambiguous.clicks).toEqual([]);
});

test("rejects a different connector already selected in the composer", async () => {
  const { page, typed } = connectorPage({ initiallySelected: ["Other connector"] });
  await expect(selectGeminiConnector(page, "Tela Remote", () => {})).rejects.toThrow("different or ambiguous");
  expect(typed).toEqual([]);
});

test("uses the real Quill editor instead of its zero-width clipboard and searches only the first mention token", async () => {
  await withGeminiDom(`
    <style>
      .ql-clipboard { position: absolute; width: 0; height: 20px; overflow: hidden; }
      .ql-editor { min-height: 30px; width: 400px; border: 1px solid; white-space: pre-wrap; }
    </style>
    <rich-textarea>
      <div class="ql-clipboard" contenteditable="true"></div>
      <div class="ql-editor" contenteditable="true"><p><br></p></div>
    </rich-textarea>
    <button role="option" hidden>Tela Remote</button>
    <script>
      const editor = document.querySelector(".ql-editor");
      const option = document.querySelector('[role="option"]');
      editor.addEventListener("input", () => {
        document.body.dataset.query = editor.textContent;
        option.hidden = editor.textContent !== "@Tela";
      });
      option.addEventListener("click", () => {
        editor.innerHTML = "<p><strong>@Tela Remote</strong> </p>";
        option.hidden = true;
        editor.focus();
      });
    </script>`, async page => {
    const blank = await page.evaluate(function () {
      const editor = document.querySelector(".ql-editor") as HTMLElement;
      return { innerText: editor.innerText, textContent: editor.textContent,
        clipboardWidth: document.querySelector(".ql-clipboard")!.getBoundingClientRect().width };
    }.toString(), undefined);
    expect(blank).toEqual({ innerText: "\n", textContent: "", clipboardWidth: 0 });
    expect(await observeGeminiConnectorSelection(page)).toMatchObject({ count: 1, text: "", selectedConnectors: [] });
    expect(await selectGeminiConnector(page, "Tela Remote", () => {})).toMatchObject({ text: "", selectedConnectors: ["Tela Remote"] });
    expect(await page.evaluate<undefined, string | undefined>(function () { return document.body.dataset.query; }.toString(), undefined)).toBe("@Tela");
    expect(await selectGeminiConnector(page, "Tela Remote", () => {})).toMatchObject({ text: "", selectedConnectors: ["Tela Remote"] });
    expect(await page.evaluate<undefined, string | undefined>(function () {
      return document.querySelector(".ql-editor")?.innerHTML;
    }.toString(), undefined)).toBe("<p><strong>@Tela Remote</strong> </p>");
  });
}, 20_000);

test("counts a nested suggestion action and a nested mention chip once", async () => {
  await withGeminiDom(`
    <style>
      rich-textarea, [role="option"] { display: block; }
      .ql-editor { width: 400px; min-height: 30px; border: 1px solid; }
      [hidden] { display: none !important; }
    </style>
    <rich-textarea><div class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea>
    <div role="option" data-connector-name="Tela Remote" hidden>
      <button class="at-mentions-v2-item" data-connector-name="Tela Remote">Tela Remote</button>
    </div>
    <script>
      const editor = document.querySelector('.ql-editor');
      const option = document.querySelector('[role="option"]');
      editor.addEventListener('input', () => { option.hidden = editor.textContent !== '@Tela'; });
      option.querySelector('button').addEventListener('click', () => {
        editor.innerHTML = '<p><span contenteditable="false" data-connector-name="Tela Remote"><strong>@Tela Remote</strong></span> </p>';
        option.hidden = true;
        editor.focus();
      });
    </script>`, async page => {
    expect(await selectGeminiConnector(page, "Tela Remote", () => {})).toMatchObject({
      selectedConnectors: ["Tela Remote"], text: "",
    });
    expect(await observeGeminiConnectorSelection(page)).toMatchObject({
      selectedConnectors: ["Tela Remote"], text: "",
    });
  });
}, 20_000);

test.each([
  { kind: "duplicates", html: '<div role="option" data-connector-name="Tela Remote"><button role="option">Tela Remote</button></div><button role="option" aria-disabled="true">Tela Remote</button>',
    stage: "web_connector_suggestion_rejected", evidence: { suggestion_count: 2, matched_count: 3, disabled_candidate_count: 1, reason_class: "suggestion_ambiguous" } },
  { kind: "absent", html: '<button role="option">Private other connector</button>',
    stage: "web_connector_suggestion_timeout", evidence: { suggestion_count: 0, matched_count: 0, reason_class: "missing" } },
  { kind: "label disagreement", html: '<button role="option" aria-label="Tela Remote private suffix">Tela Remote</button><button role="option" hidden>Tela Remote</button>',
    stage: "web_connector_suggestion_timeout", evidence: { suggestion_count: 0, option_count: 2, visible_count: 1, matched_count: 0, hidden_candidate_count: 1,
      partial_match_count: 1, alternate_match_count: 1, reason_class: "missing" } },
  { kind: "disabled", html: '<div aria-disabled="true"><button role="option">Tela Remote</button></div>',
    stage: "web_connector_suggestion_timeout", evidence: { suggestion_count: 1, matched_count: 1, disabled_candidate_count: 1, reason_class: "disabled" } },
  { kind: "conflicting child", html: '<div role="option" data-connector-name="Tela Remote"><button role="option">Private other connector</button></div>',
    stage: "web_connector_suggestion_timeout", evidence: { suggestion_count: 1, matched_count: 1, reason_class: "conflicting_target" } },
])("Gemini suggestion diagnostics preserve the refusal boundary ($kind)", async ({ html, stage, evidence }) => {
  await withGeminiDom(`
    <style>
      .editor { min-height: 40px; width: 300px; border: 1px solid; }
      #suggestions [role="option"] { display: block; box-sizing: border-box; width: 200px; height: 35px; }
      [hidden] { display: none !important; }
    </style>
    <rich-textarea><div class="editor" contenteditable="true"></div></rich-textarea>
    <div id="suggestions" hidden>${html}</div>
    <script>
      const editor = document.querySelector(".editor");
      const menu = document.getElementById("suggestions");
      editor.addEventListener("input", () => { menu.hidden = editor.textContent !== "@Tela"; });
      menu.addEventListener("click", () => { editor.innerHTML = "<strong>@Tela Remote</strong>"; menu.hidden = true; });
    </script>`, async page => {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
    let clicks = 0;
    const guarded: BrowserPageAutomation = { ...page,
      async pointerClick(point, signal, revalidate) {
        clicks++;
        await page.pointerClick(point, signal, revalidate);
      },
    };
    try {
      const error = await selectGeminiConnector(guarded, "Tela Remote", () => {}).catch((e: unknown) => e);
      // A hidden exact match is still loading, not a wrong connector name.
      const absent = evidence.reason_class === "missing" && !("hidden_candidate_count" in evidence);
      if (absent || evidence.reason_class === "suggestion_ambiguous") {
        expect(error).toBeInstanceOf(DelegationProviderFailureError);
        const refusal = error as DelegationProviderFailureError;
        expect(refusal.failure.code).toBe("target_mismatch");
        expect(refusal.failure.submissionState).toBe("not_submitted");
        expect(webAskNextAction(refusal.failure.code, refusal.failure.submissionState)).toBe("correct_target");
        if (absent) {
          expect(refusal.message).toContain("not found in the Gemini web connector list");
          expect(refusal.message).toContain("Local connectors");
        }
      } else {
        expect(error).not.toBeInstanceOf(DelegationProviderFailureError);
        const failure = classifyDelegationFailure({ detail: error instanceof Error ? error.message : String(error), submissionState: "not_submitted" });
        expect(failure.submissionState).toBe("not_submitted");
        expect(webAskNextAction(failure.code, failure.submissionState)).toBe("retry_once");
      }
      expect(clicks).toBe(0);
      expect(events.find(row => row.stage === stage)).toMatchObject({ ...evidence, hit: false });
      expect(JSON.stringify(events)).not.toContain("Tela Remote");
      expect(JSON.stringify(events)).not.toContain("Private other connector");
      expect(JSON.stringify(events)).not.toContain("private suffix");
    } finally { stop?.(); }
  });
}, 20_000);

test("a mention padded with invisible format characters keeps its connector name", async () => {
  await withGeminiDom(`
    <style> rich-textarea { display: block; } .ql-editor { min-height: 30px; width: 400px; border: 1px solid; } </style>
    <rich-textarea><div class="ql-editor" contenteditable="true"><p><strong>​@DevSpace​</strong> </p></div></rich-textarea>`,
  async page => {
    expect(await observeGeminiConnectorSelection(page)).toMatchObject({ count: 1, text: "", selectedConnectors: ["DevSpace"] });
  });
}, 20_000);

const movingSuggestionFixture = `
<style>
  .editor { width: 350px; min-height: 40px; border: 1px solid; }
  #suggestions { position: relative; }
  #suggestions button { display: block; width: 200px; height: 35px; }
  [hidden] { display: none !important; }
</style>
<rich-textarea><div class="editor" contenteditable="true"></div></rich-textarea>
<div id="suggestions" hidden><button role="option" id="wanted">Tela Remote</button>
  <button role="option" id="other">Wrong connector</button></div>
<script>
  const editor = document.querySelector(".editor");
  const menu = document.getElementById("suggestions");
  const counts = document.body.dataset;
  counts.wanted = counts.wrong = "0";
  editor.addEventListener("input", () => { menu.hidden = editor.textContent !== "@Tela"; });
  menu.addEventListener("click", event => {
    if (event.target.id !== "wanted") { counts.wrong = String(Number(counts.wrong) + 1); return; }
    counts.wanted = String(Number(counts.wanted) + 1);
    if (counts.behavior === "miss" && counts.wanted === "1") return;
    if (counts.behavior === "changed") { editor.textContent = "@Tela user text"; return; }
    editor.innerHTML = "<strong>@Tela Remote</strong>";
    menu.hidden = true;
  });
</script>`;

test("Gemini revalidates the same suggestion element and its point after recommendation re-layout", async () => {
  await withGeminiDom(movingSuggestionFixture, async page => {
    let attempts = 0;
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_gemini") events.push(row); });
    const moving: BrowserPageAutomation = { ...page,
      async pointerClick(point, signal, revalidate) {
        if (++attempts === 1) {
          // Replace the node without moving its coordinates or changing its label.
          await page.evaluate(function () {
            const option = document.getElementById("wanted")!;
            option.replaceWith(option.cloneNode(true));
          }.toString(), undefined, signal);
        } else if (attempts === 2) {
          // Move the matching row, leaving the wrong row at its old point.
          await page.evaluate(function () {
            const menu = document.getElementById("suggestions")!;
            menu.append(document.getElementById("wanted")!);
          }.toString(), undefined, signal);
        }
        await page.pointerClick(point, signal, revalidate);
      },
    };
    try {
      expect(await selectGeminiConnector(moving, "Tela Remote", () => {})).toMatchObject({ selectedConnectors: ["Tela Remote"] });
      expect(attempts).toBe(3);
      expect(await page.evaluate<undefined, { wanted: string; wrong: string }>("() => ({wanted: document.body.dataset.wanted, wrong: document.body.dataset.wrong})", undefined))
        .toEqual({ wanted: "1", wrong: "0" });
      expect(events.filter(row => row.stage === "web_connector_suggestion_observed" && row.phase === "recheck")
        .map(row => row.reason_class)).toEqual(["target_changed", "point_changed"]);
    } finally { stop?.(); }
  });
}, 20_000);

test.each(["miss", "changed"] as const)("Gemini retries a dispatched suggestion click only for the unchanged mention (%s)", async behavior => {
  await withGeminiDom(movingSuggestionFixture, async page => {
    await page.evaluate("(behavior) => { document.body.dataset.behavior = behavior; }", behavior);
    const result = selectGeminiConnector(page, "Tela Remote", () => {});
    if (behavior === "miss") await expect(result).resolves.toMatchObject({ selectedConnectors: ["Tela Remote"] });
    else await expect(result).rejects.toThrow("selection could not be verified");
    expect(await page.evaluate<undefined, { wanted: string; wrong: string }>("() => ({wanted: document.body.dataset.wanted, wrong: document.body.dataset.wrong})", undefined))
      .toEqual({ wanted: behavior === "miss" ? "2" : "1", wrong: "0" });
  });
}, 20_000);

test("a connector name matches Gemini's label with punctuation read as spaces, still as an exact name", async () => {
  await withGeminiDom(`
<style> .editor { width: 350px; min-height: 40px; border: 1px solid; } #suggestions button { display: block; width: 260px; height: 35px; } [hidden] { display: none !important; } </style>
<rich-textarea><div class="editor" contenteditable="true"></div></rich-textarea>
<div id="suggestions" hidden><button role="option" id="other">Tela Remote HOST</button>
  <button role="option" id="wanted">Tela Remote HOST 1</button></div>
<script>
  const editor = document.querySelector(".editor"), menu = document.getElementById("suggestions");
  editor.addEventListener("input", () => { menu.hidden = editor.textContent !== "@Tela"; });
  menu.addEventListener("click", event => {
    document.body.dataset.clicked = event.target.id;
    editor.innerHTML = "<strong>@" + event.target.textContent + "</strong>";
    menu.hidden = true;
  });
</script>`, async page => {
    expect(await selectGeminiConnector(page, "Tela Remote (HOST-1)", () => {}))
      .toMatchObject({ selectedConnectors: ["Tela Remote HOST 1"] });
    expect(await page.evaluate<undefined, string>("() => document.body.dataset.clicked", undefined)).toBe("wanted");
  });
}, 20_000);
