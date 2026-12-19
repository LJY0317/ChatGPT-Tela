import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ComposerDraftStore, BROWSER_PAGE_AUTOMATION, type BrowserHost, type BrowserPageAutomation, type BrowserSurfaceCapability } from "@tela/browser-host";
import { FileTranscriptArchive, parseWebDelegationConfig, WebDelegationManager, WebDelegationOrchestrator } from "@tela/web-delegation-core";
import { withGeminiDom } from "../../provider-gemini-web/src/dom-fixture";
import { AI_STUDIO_WEB_ENTRYPOINT, AiStudioWebProvider, inspectAiStudioLogin, resolveAiStudioWebProfile } from "./index";

const fixture = `
<style>
  ms-chat-turn, ms-prompt-box, ms-run-button, ms-model-selector, ms-cmark-node, ms-thought-chunk { display: block; }
  ms-chat-turn { margin: 6px; }
  textarea { width: 500px; height: 70px; }
  [hidden] { display: none !important; }
</style>
<ms-model-selector>
  <button><span class="model-title">Flash</span><span data-test-id="model-name">gemini-flash</span></button>
</ms-model-selector>
<section id="picker" hidden>
  <button id="model-carousel-row-models/gemini-flash"><span class="model-title">Flash</span></button>
  <button id="model-carousel-row-models/gemini-pro"><span class="model-title">Pro</span></button>
  <button id="model-carousel-row-models/gemini-locked" disabled><span class="model-title">Locked</span></button>
</section>
<main id="messages"></main>
<ms-prompt-box>
  <textarea aria-label="Type something"></textarea>
  <ms-run-button><button aria-label="Run" disabled>Run</button></ms-run-button>
</ms-prompt-box>
<script>
  const picker = document.querySelector("#picker");
  const selected = document.querySelector("[data-test-id='model-name']");
  const name = document.querySelector("ms-model-selector .model-title");
  const composer = document.querySelector("textarea");
  const run = document.querySelector("ms-run-button button");
  const messages = document.querySelector("#messages");
  document.body.dataset.runs = "0";
  document.querySelector("ms-model-selector button").onclick = () => { picker.hidden = false; };
  for (const card of picker.querySelectorAll("button")) {
    card.onclick = () => {
      selected.textContent = card.id.split("/")[1];
      name.textContent = card.textContent;
      picker.hidden = true;
    };
  }
  composer.oninput = () => {
    run.disabled = !composer.value.trim();
    document.body.dataset.modelWhenTyped = selected.textContent;
  };
  run.onclick = () => {
    document.body.dataset.runs = String(Number(document.body.dataset.runs) + 1);
    const user = document.createElement("ms-chat-turn");
    user.dataset.turnRole = "User";
    user.innerHTML = "<ms-cmark-node></ms-cmark-node>";
    user.firstElementChild.style.whiteSpace = "pre-wrap";
    user.firstElementChild.textContent = composer.value;
    messages.append(user);
    composer.value = "";
    run.setAttribute("aria-label", "Stop");
    run.textContent = "Stop";
    history.replaceState({}, "", "/prompts/fixture-id");
    const model = document.createElement("ms-chat-turn");
    model.innerHTML = '<div class="chat-turn-container model"><ms-thought-chunk><ms-cmark-node>Reasoning excluded</ms-cmark-node></ms-thought-chunk><ms-response-chunk><ms-cmark-node id="answer">Partial</ms-cmark-node></ms-response-chunk></div>';
    model.setAttribute("aria-busy", "true");
    messages.append(model);
    window.finishFixture = () => {
      model.setAttribute("aria-busy", "false");
      model.querySelector("#answer").innerHTML = 'Final answer<br>Second line<button>Copy</button><span aria-hidden="true">Hidden</span>';
      run.setAttribute("aria-label", "Run");
      run.textContent = "Run";
      run.disabled = true;
    };
  };
</script>
`;

function harness(page: BrowserPageAutomation, model?: string, profileUserDataDir?: string) {
  const navigations: string[] = [];
  const released: string[] = [];
  const host: BrowserHost = {
    async acquire(input) {
      return { ...input, leaseId: "fixture-lease", async navigate(url) { navigations.push(url); },
        async reveal() {}, async hide() {},
        capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined {
          return capability.key === BROWSER_PAGE_AUTOMATION.key ? page as T : undefined;
        } };
    },
    async release(id) { released.push(id); },
    async close() {},
  };
  return { provider: new AiStudioWebProvider({ browserHost: host, profileSlot: 2, ...(profileUserDataDir ? { profileUserDataDir } : {}), ...(model ? { model } : {}) }),
    navigations, released };
}

const scope = { providerId: "ai-studio", mode: "playground", profileSlot: 2 } as const;

test("AI Studio profiles use separate persistent partitions and inspect only Google cookie names", async () => {
  const first = resolveAiStudioWebProfile({ slot: 1, profileRoot: "/tmp/profiles" });
  const second = resolveAiStudioWebProfile({ slot: 2, profileRoot: "/tmp/profiles" });
  expect(first.userDataDir).toBe(resolve("/tmp/profiles", "AI-Studio-Profile1"));
  expect(first.partition).not.toBe(second.partition);
  expect(first.partition).toBe(resolveAiStudioWebProfile({ slot: 1 }).partition);
  expect(await inspectAiStudioLogin({ cookies: { async get(filter) {
    expect(filter.url).toBe(AI_STUDIO_WEB_ENTRYPOINT);
    return [{ name: "__Secure-1PSID" }];
  } } })).toBe("signed_in");
  expect(await inspectAiStudioLogin({ cookies: { async get() { return [{ name: "NID" }]; } } })).toBe("signed_out");
  expect(await inspectAiStudioLogin({ cookies: { async get() { throw new Error("unavailable"); } } })).toBe("unknown");
});

test("discovers live model IDs and unavailable choices in an isolated Chromium DOM", async () => {
  await withGeminiDom(fixture, async page => {
    const { provider, navigations, released } = harness(page);
    const manager = new WebDelegationManager([provider]);
    expect(await manager.discoverModels(scope)).toEqual([
      { selectionId: "gemini-flash", displayName: "Flash", provider: "ai-studio", mode: "playground", available: true, locked: false, supportsAuto: false },
      { selectionId: "gemini-pro", displayName: "Pro", provider: "ai-studio", mode: "playground", available: true, locked: false, supportsAuto: false },
      { selectionId: "gemini-locked", displayName: "Locked", provider: "ai-studio", mode: "playground", available: false, locked: false, supportsAuto: false },
    ]);
    expect(navigations).toEqual([AI_STUDIO_WEB_ENTRYPOINT]);
    expect(released).toEqual(["fixture-lease"]);
  }, AI_STUDIO_WEB_ENTRYPOINT);
}, 20_000);

test("verifies model before typing, submits once, extracts only the new final answer and archives ownership", async () => {
  await withGeminiDom(fixture, async page => {
    const { provider, navigations } = harness(page, "gemini-pro");
    const manager = new WebDelegationManager([provider]);
    const session = await manager.createSession({ ...scope, conversationId: "fixture-id" });
    expect(navigations).toEqual(["https://aistudio.google.com/prompts/fixture-id"]);
    const prompt = "Question\nSecond line";
    const turn = await manager.submitTurn(session.id, { prompt });
    expect(turn.status).toBe("running");
    expect(await manager.observeTurn(session.id, turn.id)).toMatchObject({ status: "running" });
    await page.evaluate<undefined, void>(function () {
      (window as unknown as { finishFixture(): void }).finishFixture();
    }.toString(), undefined);
    const completed = await manager.observeTurn(session.id, turn.id);
    expect(completed).toMatchObject({ status: "completed", prompt, answer: "Final answer\nSecond line" });
    expect(await page.evaluate<undefined, unknown>(function () {
      return { runs: document.body.dataset.runs, model: document.body.dataset.modelWhenTyped };
    }.toString(), undefined)).toEqual({ runs: "1", model: "gemini-pro" });
    const directory = mkdtempSync(join(tmpdir(), "tela-ai-studio-archive-"));
    try {
      const archive = new FileTranscriptArchive({ directory });
      const transcript = manager.getTranscriptSnapshot(session.id)!;
      archive.save(transcript);
      expect(archive.read(session.id)).toMatchObject({ session: { providerId: "ai-studio", mode: "playground", conversationId: "fixture-id" },
        model: { selectionId: "gemini-pro" }, turns: [completed] });
    } finally { rmSync(directory, { recursive: true, force: true }); }
    await manager.closeSession(session.id);
  }, "https://aistudio.google.com/prompts/fixture-id");
}, 20_000);

test("an uncertain Run dispatch is archived and never replayed", async () => {
  await withGeminiDom(fixture, async page => {
    let clearCalls = 0;
    const uncertainPage: BrowserPageAutomation = { ...page, async clearFocusedEditable(signal) { clearCalls++; await page.clearFocusedEditable(signal); }, async pointerClick(point, signal) {
      await page.pointerClick(point, signal);
      throw new Error("dispatch acknowledgement lost");
    } };
    const { provider } = harness(uncertainPage);
    const manager = new WebDelegationManager([provider]);
    const directory = mkdtempSync(join(tmpdir(), "tela-ai-studio-uncertain-"));
    try {
      const archive = new FileTranscriptArchive({ directory });
      const orchestrator = new WebDelegationOrchestrator({
        manager, archive, profileSlot: 2,
        config: parseWebDelegationConfig({ providers: { "ai-studio": { enabled: true } } }),
      });
      const result = await orchestrator.ask({ ...scope, conversationId: "fixture-id", prompt: "Question" });
      expect(result.turn).toMatchObject({ status: "failed", error: "Submission outcome unconfirmed: dispatch acknowledgement lost" });
      expect(result.turn.completedAt).toBeUndefined();
      expect(archive.read(result.session.id)?.turns).toEqual([result.turn]);
      await expect(orchestrator.ask({ sessionId: result.session.id, prompt: "Question" })).rejects.toThrow("unresolved");
      await expect(provider.submitTurn(result.session, { prompt: "Question" })).rejects.toThrow("do not resend");
      expect(await page.evaluate<undefined, string | undefined>(function () { return document.body.dataset.runs; }.toString(), undefined)).toBe("1");
      expect(clearCalls).toBe(0);
      await manager.closeSession(result.session.id);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, "https://aistudio.google.com/prompts/fixture-id");
}, 20_000);

test("a signed-out Playground rejects with profile-specific setup guidance and releases its lease", async () => {
  await withGeminiDom("<button>Sign in</button>", async page => {
    const { provider, released } = harness(page);
    await expect(provider.openSession(scope)).rejects.toThrow("tela web connect --provider ai-studio --slot 2");
    expect(released).toEqual(["fixture-lease"]);
  }, "https://accounts.google.com/");
}, 20_000);

test("handles live AI Studio icon-text Run button, cookie banner, multi-line prompt, and model permission error", async () => {
  const liveVariant = `
<style>
  ms-chat-turn, ms-prompt-box, ms-run-button, ms-model-selector { display: block; }
  textarea { width: 500px; height: 70px; }
  .glue-cookie-notification-bar.visible { position: fixed; inset: 0; z-index: 100; background: #fff; }
</style>
<div class="glue-cookie-notification-bar visible">
  <button class="glue-cookie-notification-bar__reject">나중에</button>
</div>
<ms-model-selector>
  <button class="model-selector-card"><span class="title">Gemini 4 Hydrogen</span><span data-test-id="model-name">gemini-4-hydrogen</span></button>
</ms-model-selector>
<main id="messages"></main>
<ms-prompt-box>
  <textarea aria-label="Enter a prompt"></textarea>
  <ms-run-button><button disabled>Run <span class="material-symbols-outlined">keyboard_command_key</span><span class="material-symbols-outlined">keyboard_return</span></button></ms-run-button>
</ms-prompt-box>
<script>
  const bar = document.querySelector(".glue-cookie-notification-bar");
  document.querySelector(".glue-cookie-notification-bar__reject").onclick = () => bar.classList.remove("visible");
  const composer = document.querySelector("textarea");
  const run = document.querySelector("ms-run-button button");
  const messages = document.querySelector("#messages");
  composer.oninput = () => { run.disabled = !composer.value.trim(); };
  run.onclick = () => {
    const user = document.createElement("ms-chat-turn");
    user.className = "user-turn";
    user.innerHTML = '<div class="chat-turn-container user"><div class="actions-container"><button>edit</button></div><div class="turn-content"></div></div>';
    user.querySelector(".turn-content").textContent = composer.value;
    messages.append(user);
    composer.value = "";
    const model = document.createElement("ms-chat-turn");
    model.className = "agent-turn";
    model.innerHTML = '<div class="chat-turn-container model"><div class="turn-content">권한이 거부되었습니다. 계정 권한 및 프로젝트 설정을 확인하세요.</div></div>';
    messages.append(model);
  };
</script>`;
  await withGeminiDom(liveVariant, async page => {
    const { provider } = harness(page, "gemini-4-hydrogen");
    const session = await provider.openSession(scope);
    const turn = await provider.submitTurn(session, { prompt: "Line 1\nLine 2" });
    const observed = await provider.observeTurn(session, turn.id);
    expect(observed).toMatchObject({ status: "failed", code: "permission_denied", submissionState: "submitted" });
    expect(observed?.error).toContain("AI Studio reported permission denied");
    expect(observed?.answer).toBeUndefined();
    await provider.closeSession(session);
  }, "https://aistudio.google.com/prompts/new_chat");
}, 20_000);

test.each([
  ["권한이 거부되었습니다. HTTP 403", "permission_denied"],
  ["Too many requests. HTTP 429", "rate_limited"],
  ["Usage limit reached: 0% remaining", "quota_exhausted"],
] as const)("classifies AI Studio response evidence without conflating %s", async (detail, code) => {
  const pageHtml = `
<style>ms-chat-turn,ms-prompt-box,ms-run-button{display:block}textarea{width:400px;height:60px}</style>
<main id="messages"></main>
<ms-prompt-box><textarea aria-label="Enter a prompt"></textarea><ms-run-button><button disabled>Run</button></ms-run-button></ms-prompt-box>
<script>
const composer=document.querySelector("textarea"),run=document.querySelector("ms-run-button button"),messages=document.querySelector("#messages");
composer.oninput=()=>run.disabled=!composer.value.trim();
run.onclick=()=>{const user=document.createElement("ms-chat-turn");user.className="user-turn";user.innerHTML='<div class="chat-turn-container user"><div class="turn-content"></div></div>';user.querySelector(".turn-content").textContent=composer.value;messages.append(user);composer.value="";
const model=document.createElement("ms-chat-turn");model.className="agent-turn";model.innerHTML='<div class="chat-turn-container model"><div class="turn-content"><div role="alert"></div></div></div>';model.querySelector('[role="alert"]').textContent=${JSON.stringify(detail)};messages.append(model);};
</script>`;
  await withGeminiDom(pageHtml, async page => {
    const { provider } = harness(page);
    const session = await provider.openSession(scope);
    const turn = await provider.submitTurn(session, { prompt: "question" });
    const observed = await provider.observeTurn(session, turn.id);
    expect(observed).toMatchObject({ status: "failed", code, submissionState: "submitted" });
    expect(observed?.quotaExhausted).toBe(code === "quota_exhausted");
    await provider.closeSession(session);
  }, "https://aistudio.google.com/prompts/new_chat");
}, 20_000);

test("AI Studio submits multiline prompts longer than 512 characters via insertFocusedText", async () => {
  await withGeminiDom(fixture, async page => {
    const guardedPage: BrowserPageAutomation = {
      ...page,
      async typeFocusedEditable() {
        throw new Error("typeFocusedEditable must not be used for prompt body insertion");
      },
    };
    const { provider } = harness(guardedPage);
    const manager = new WebDelegationManager([provider]);
    const session = await manager.createSession({ ...scope, conversationId: "fixture-id" });
    const prompt = "Line 1\n" + "c".repeat(600) + "\nLine 3";
    const turn = await manager.submitTurn(session.id, { prompt });
    expect(turn.status).toBe("running");
    await guardedPage.evaluate<undefined, void>(function () {
      (window as unknown as { finishFixture(): void }).finishFixture();
    }.toString(), undefined);
    expect(await manager.observeTurn(session.id, turn.id)).toMatchObject({
      status: "completed",
      prompt,
      answer: "Final answer\nSecond line",
    });
    await manager.closeSession(session.id);
  }, "https://aistudio.google.com/prompts/fixture-id");
}, 20_000);


test("AI Studio cleans only a recorded pre-dispatch draft and reopens it after a failed cleanup", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-owned-draft-"));
  const url = "https://aistudio.google.com/prompts/fixture-id";
  try {
    await withGeminiDom(fixture, async page => {
      const editorText = () => page.evaluate<undefined, string>(function () {
        const editor = document.querySelector("textarea")!;
        return (editor as HTMLTextAreaElement).value;
      }.toString(), undefined);
      const setText = (text: string) => page.evaluate<string, void>(function (text: string) {
        const editor = document.querySelector("textarea")!;
        (editor as HTMLTextAreaElement).value = text;
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }.toString(), text);
      let cleanupUnavailable = false;
      let clears = 0;
      const guarded: BrowserPageAutomation = {
        ...page,
        async insertFocusedText(text, signal) {
          expect(new ComposerDraftStore(directory).pending(url)[0]?.text).toBe(text);
          await page.insertFocusedText(text, signal);
          throw new Error("insertion acknowledgement lost");
        },
        async clearFocusedEditable(signal) {
          if (cleanupUnavailable) throw new Error("renderer lost during cleanup");
          clears++;
          await page.clearFocusedEditable(signal);
        },
      };
      const { provider } = harness(guarded, undefined, directory);
      const session = await provider.openSession({ ...scope, conversationId: "fixture-id" });
      await expect(provider.submitTurn(session, { prompt: "Owned prompt" })).rejects.toThrow("insertion acknowledgement lost");
      expect(await editorText()).toBe("");
      expect(clears).toBe(1);
      expect(new ComposerDraftStore(directory).pending(url)).toEqual([]);
      cleanupUnavailable = true;
      await expect(provider.submitTurn(session, { prompt: "Retained prompt" })).rejects.toThrow("insertion acknowledgement lost");
      expect(await editorText()).toBe("Retained prompt");
      expect(new ComposerDraftStore(directory).pending(url)[0]?.text).toBe("Retained prompt");
      await provider.closeSession(session);

      // A later provider instance may recover only the same exact persisted draft.
      await setText("Retained prompt edited by the user");
      const { provider: restarted } = harness(page, undefined, directory);
      const reopened = await restarted.openSession({ ...scope, conversationId: "fixture-id" });
      await expect(restarted.submitTurn(reopened, { prompt: "Next question" })).rejects.toThrow("not empty");
      expect(await editorText()).toBe("Retained prompt edited by the user");
      await setText("Retained prompt");
      const turn = await restarted.submitTurn(reopened, { prompt: "Next question" });
      expect(turn.status).toBe("running");
      expect(await page.evaluate<undefined, string | undefined>(function () {
        return document.body.dataset.runs;
      }.toString(), undefined)).toBe("1");
      await restarted.closeSession(reopened);
    }, url);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);
