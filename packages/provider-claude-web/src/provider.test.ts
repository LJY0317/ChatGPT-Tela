import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ComposerDraftStore, BROWSER_PAGE_AUTOMATION, type BrowserHost, type BrowserPageAutomation, type BrowserSurfaceCapability } from "@tela/browser-host";
import { FileTranscriptArchive, parseWebDelegationConfig, WebDelegationManager, WebDelegationOrchestrator } from "@tela/web-delegation-core";
import { withGeminiDom } from "../../provider-gemini-web/src/dom-fixture";
import { CLAUDE_WEB_ENTRYPOINT, ClaudeWebProvider, inspectClaudeLogin, resolveClaudeWebProfile } from "./index";

const fixture = /* html */ `
<style>
  [hidden] { display: none !important; }
  .ProseMirror { width: 480px; min-height: 55px; border: 1px solid; white-space: pre-wrap; }
  [role="menu"] button { display: block; }
</style>
<button data-testid="model-selector-dropdown" data-model-id="sonnet" data-model-name="Sonnet" aria-controls="models">Sonnet</button>
<div role="menu" id="models" hidden>
  <button role="menuitemradio" data-model-id="sonnet" data-model-name="Sonnet">Sonnet</button>
  <button role="menuitemradio" data-model-id="opus" data-model-name="Opus">Opus</button>
  <button role="menuitemradio" data-model-id="locked" data-model-name="Locked" data-locked="true">Locked</button>
</div>
<button data-testid="tools-menu-trigger" aria-controls="tools">Search and tools</button>
<div role="menu" id="tools" hidden>
  <button role="menuitemcheckbox" data-connector-name="Tela Remote" aria-checked="false">Tela Remote</button>
  <button role="menuitemcheckbox" data-connector-name="Other" aria-checked="false">Other</button>
</div>
<main id="messages"></main>
<div role="textbox" class="ProseMirror" contenteditable="true"></div>
<button data-testid="send-button" aria-label="Send message" disabled>Send</button>
<script>
  const models = document.querySelector("#models");
  const model = document.querySelector("[data-testid='model-selector-dropdown']");
  const tools = document.querySelector("#tools");
  const connector = tools.querySelector("[data-connector-name='Tela Remote']");
  const composer = document.querySelector(".ProseMirror");
  const send = document.querySelector("[data-testid='send-button']");
  const messages = document.querySelector("#messages");
  document.body.dataset.sends = "0";
  document.body.dataset.grants = "0";
  document.body.dataset.connectorClicks = "0";
  model.onclick = () => models.hidden = !models.hidden;
  models.querySelectorAll("button").forEach(row => row.onclick = () => {
    if (!document.body.dataset.ignoreModel) {
      model.dataset.modelId = row.dataset.modelId;
      model.dataset.modelName = row.dataset.modelName;
      model.textContent = row.textContent;
    }
    models.hidden = true;
  });
  document.querySelector("[data-testid='tools-menu-trigger']").onclick = () => tools.hidden = !tools.hidden;
  connector.onclick = () => {
    document.body.dataset.connectorClicks = String(Number(document.body.dataset.connectorClicks) + 1);
    if (!document.body.dataset.ignoreConnector) connector.setAttribute("aria-checked", "true");
    tools.hidden = true;
  };
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") { models.hidden = true; tools.hidden = true; }
  });
  composer.oninput = () => {
    send.disabled = !composer.innerText.trim();
    document.body.dataset.modelWhenTyped = model.dataset.modelId;
    document.body.dataset.connectorWhenTyped = connector.getAttribute("aria-checked");
  };
  send.onclick = () => {
    document.body.dataset.sends = String(Number(document.body.dataset.sends) + 1);
    const user = document.createElement("div");
    user.dataset.testid = "user-message";
    user.innerText = composer.innerText;
    messages.append(user);
    composer.innerHTML = "";
    history.replaceState({}, "", "/chat/fixture-id");
    send.dataset.testid = "stop-button";
    send.setAttribute("aria-label", "Stop response");
    send.textContent = "Stop";
    const answer = document.createElement("div");
    answer.dataset.testid = "assistant-message";
    answer.setAttribute("aria-busy", "true");
    answer.innerHTML = '<div data-testid="thinking">Reasoning excluded</div><div data-testid="assistant-message-content">Partial</div>';
    messages.append(answer);
    window.showApproval = () => {
      const card = document.createElement("section");
      card.dataset.testid = "tool-permission";
      card.innerHTML = '<p>Tela Remote tool permission</p><button>Allow once</button><button>Deny</button>';
      answer.append(card);
      card.querySelector("button").onclick = () => {
        document.body.dataset.grants = String(Number(document.body.dataset.grants) + 1);
        card.dataset.state = "approved";
        card.innerHTML = '<button>Details</button>';
      };
    };
    window.finishFixture = () => {
      answer.setAttribute("aria-busy", "false");
      answer.querySelector("[data-testid='assistant-message-content']").innerHTML =
        'Final answer<br>Second line<button>Copy</button><span aria-hidden="true">Hidden</span><div data-testid="thinking">Hidden reasoning</div>';
      send.dataset.testid = "send-button";
      send.setAttribute("aria-label", "Send message");
      send.textContent = "Send";
      send.disabled = true;
    };
  };
</script>`;

function harness(page: BrowserPageAutomation, selection: { model?: string; connectorName?: string; profileUserDataDir?: string } = {}) {
  const navigations: string[] = [];
  const released: string[] = [];
  const tasks: string[] = [];
  const host: BrowserHost = {
    async acquire(input) {
      tasks.push(input.taskId);
      return { ...input, leaseId: "fixture-lease", async navigate(url) { navigations.push(url); },
        async reveal() {}, async hide() {},
        capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined {
          return capability.key === BROWSER_PAGE_AUTOMATION.key ? page as T : undefined;
        } };
    },
    async release(id) { released.push(id); },
    async close() {},
  };
  return { provider: new ClaudeWebProvider({ browserHost: host, profileSlot: 2, ...selection }), navigations, released, tasks };
}

const scope = { providerId: "claude", mode: "chat", profileSlot: 2 } as const;
const conversationUrl = "https://claude.ai/chat/fixture-id";

async function finish(page: BrowserPageAutomation) {
  await page.evaluate<undefined, void>(function () {
    (window as unknown as { finishFixture(): void }).finishFixture();
  }.toString(), undefined);
}

test("Claude uses isolated persistent profiles and checks session cookie names only", async () => {
  const first = resolveClaudeWebProfile({ slot: 1, profileRoot: "/tmp/profiles" });
  const second = resolveClaudeWebProfile({ slot: 2, profileRoot: "/tmp/profiles" });
  expect(first.profileId).toBe("Profile1-Claude-Tela");
  expect(first.userDataDir).toBe(resolve("/tmp/profiles", "Claude-Profile1"));
  expect(first.partition).not.toBe(second.partition);
  expect(first.partition).toBe(resolveClaudeWebProfile({ slot: 1 }).partition);
  expect(() => resolveClaudeWebProfile({ slot: 0 })).toThrow("slot");
  expect(await inspectClaudeLogin({ cookies: { async get(filter) {
    expect(filter.url).toBe(CLAUDE_WEB_ENTRYPOINT);
    return [{ name: "sessionKey" }];
  } } })).toBe("signed_in");
  expect(await inspectClaudeLogin({ cookies: { async get() { return [{ name: "other" }]; } } })).toBe("signed_out");
  expect(await inspectClaudeLogin({ cookies: { async get() { throw new Error("unavailable"); } } })).toBe("unknown");
});

test("Claude discovers the live model catalog and releases its isolated lease", async () => {
  await withGeminiDom(fixture, async page => {
    const { provider, navigations, released } = harness(page);
    const manager = new WebDelegationManager([provider]);
    expect(await manager.discoverModels(scope)).toEqual([
      { selectionId: "sonnet", displayName: "Sonnet", provider: "claude", mode: "chat", available: true, locked: false, supportsAuto: false },
      { selectionId: "opus", displayName: "Opus", provider: "claude", mode: "chat", available: true, locked: false, supportsAuto: false },
      { selectionId: "locked", displayName: "Locked", provider: "claude", mode: "chat", available: false, locked: true, supportsAuto: false },
    ]);
    expect(navigations).toEqual([CLAUDE_WEB_ENTRYPOINT]);
    expect(released).toEqual(["fixture-lease"]);
  }, CLAUDE_WEB_ENTRYPOINT);
}, 20_000);

test("Claude verifies the model and connector before typing, leaves approval to the user, and archives only the answer", async () => {
  await withGeminiDom(fixture, async page => {
    const { provider, navigations, tasks } = harness(page, { model: "Opus", connectorName: "Tela Remote" });
    const manager = new WebDelegationManager([provider]);
    const session = await manager.createSession(scope);
    expect(navigations).toEqual([CLAUDE_WEB_ENTRYPOINT]);
    expect(tasks).toEqual(["claude-web-" + session.id]);
    const prompt = "Question\nSecond line";
    const turn = await manager.submitTurn(session.id, { prompt });
    expect(turn.status).toBe("running");
    await page.evaluate<undefined, void>(function () {
      (window as unknown as { showApproval(): void }).showApproval();
    }.toString(), undefined);
    expect(await manager.observeTurn(session.id, turn.id)).toMatchObject({ status: "waiting_approval" });
    await expect(manager.submitTurn(session.id, { prompt: "Again" })).rejects.toThrow("do not resend");
    const before = await page.evaluate<undefined, unknown>(function () {
      return { sends: document.body.dataset.sends, model: document.body.dataset.modelWhenTyped,
        connector: document.body.dataset.connectorWhenTyped, grants: document.body.dataset.grants, clicks: document.body.dataset.connectorClicks };
    }.toString(), undefined);
    expect(before).toEqual({ sends: "1", model: "opus", connector: "true", grants: "0", clicks: "1" });
    await page.evaluate<undefined, void>(function () {
      document.querySelector<HTMLElement>("[data-testid='tool-permission'] button")!.click();
    }.toString(), undefined);
    expect(await manager.observeTurn(session.id, turn.id)).toMatchObject({ status: "running" });
    await finish(page);
    const completed = await manager.observeTurn(session.id, turn.id);
    expect(completed).toMatchObject({ status: "completed", prompt, answer: "Final answer\nSecond line" });
    const directory = mkdtempSync(join(tmpdir(), "tela-claude-archive-"));
    try {
      const archive = new FileTranscriptArchive({ directory });
      archive.save(manager.getTranscriptSnapshot(session.id)!);
      expect(archive.read(session.id)).toMatchObject({ session: { providerId: "claude", mode: "chat", conversationId: "fixture-id" },
        model: { selectionId: "opus" }, turns: [completed] });
      await manager.closeSession(session.id);
      const resumed = harness(page, { model: "opus", connectorName: "Tela Remote" });
      const manager2 = new WebDelegationManager([resumed.provider]);
      const orchestrator = new WebDelegationOrchestrator({
        manager: manager2, archive, profileSlot: 2, pollIntervalMs: 10,
        config: parseWebDelegationConfig({ providers: { claude: { enabled: true } } }),
      });
      // A new runtime reopens the same conversation from the archive and
      // submits a distinct follow-up. The previous result remains archived.
      const resultPromise = orchestrator.ask({ sessionId: session.id, prompt: "Follow-up" });
      // Wait for the new user message in the fixture, then finish that turn.
      for (let i = 0; i < 200; i++) {
        if (await page.evaluate<undefined, string | undefined>(function () { return document.body.dataset.sends; }.toString(), undefined) === "2") break;
        await Bun.sleep(10);
      }
      await finish(page);
      const result = await resultPromise;
      expect(resumed.navigations).toEqual([conversationUrl]);
      expect(result.turn).toMatchObject({ status: "completed", prompt: "Follow-up", answer: "Final answer\nSecond line" });
      expect(result.session.conversationId).toBe("fixture-id");
      expect(result.session.id).toBe(session.id);
      expect(result.runtimeSessionId).toBeDefined();
      expect(result.runtimeSessionId).not.toBe(session.id);
      expect(archive.read(session.id)?.turns).toEqual([completed!, result.turn]);
      await manager2.closeSession(result.runtimeSessionId!);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, CLAUDE_WEB_ENTRYPOINT);
}, 30_000);

test("missing or locked models fail before any prompt is typed or sent", async () => {
  for (const requested of ["unknown", "locked"]) {
    await withGeminiDom(fixture, async page => {
      const { provider } = harness(page, { model: requested });
      const session = await provider.openSession(scope);
      await expect(provider.submitTurn(session, { prompt: "Question" })).rejects.toThrow("missing, ambiguous or unavailable");
      expect(await page.evaluate<undefined, unknown>(function () {
        return { sends: document.body.dataset.sends, model: document.body.dataset.modelWhenTyped };
      }.toString(), undefined)).toEqual({ sends: "0" });
      await provider.closeSession(session);
    }, CLAUDE_WEB_ENTRYPOINT);
  }
}, 20_000);

test("a selected model that changes during connector selection fails before typing", async () => {
  await withGeminiDom(fixture, async page => {
    await page.evaluate<undefined, void>(function () {
      document.querySelector("[data-connector-name='Tela Remote']")!.addEventListener("click", () => {
        const model = document.querySelector<HTMLElement>("[data-testid='model-selector-dropdown']")!;
        model.dataset.modelId = "sonnet";
        model.dataset.modelName = "Sonnet";
        model.textContent = "Sonnet";
      });
    }.toString(), undefined);
    const { provider } = harness(page, { model: "opus", connectorName: "Tela Remote" });
    const session = await provider.openSession(scope);
    await expect(provider.submitTurn(session, { prompt: "Question" })).rejects.toThrow("selected model changed before submission");
    expect(await page.evaluate<undefined, unknown>(function () {
      return { sends: document.body.dataset.sends, model: document.body.dataset.modelWhenTyped };
    }.toString(), undefined)).toEqual({ sends: "0" });
    await provider.closeSession(session);
  }, CLAUDE_WEB_ENTRYPOINT);
}, 20_000);

test("an unverifiable connector never types or sends the prompt", async () => {
  await withGeminiDom(fixture, async page => {
    await page.evaluate<undefined, void>(function () { document.body.dataset.ignoreConnector = "true"; }.toString(), undefined);
    const { provider } = harness(page, { connectorName: "Tela Remote" });
    const session = await provider.openSession(scope);
    await expect(provider.submitTurn(session, { prompt: "Question" })).rejects.toThrow("connector selection was not verified");
    expect(await page.evaluate<undefined, unknown>(function () {
      return { sends: document.body.dataset.sends, model: document.body.dataset.modelWhenTyped, clicks: document.body.dataset.connectorClicks };
    }.toString(), undefined)).toEqual({ sends: "0", clicks: "1" });
    await provider.closeSession(session);
  }, CLAUDE_WEB_ENTRYPOINT);
}, 20_000);

test("an uncertain Send dispatch is archived and never replayed", async () => {
  await withGeminiDom(fixture, async page => {
    let clearCalls = 0;
    const uncertainPage: BrowserPageAutomation = { ...page, async clearFocusedEditable(signal) { clearCalls++; await page.clearFocusedEditable(signal); }, async pointerClick(point, signal) {
      const isSend = await page.evaluate<typeof point, boolean>(function ({ x, y }: { x: number; y: number }) {
        return Boolean(document.elementFromPoint(x, y)?.closest("[data-testid='send-button']"));
      }.toString(), point, signal);
      await page.pointerClick(point, signal);
      if (isSend) throw new Error("dispatch acknowledgement lost");
    } };
    const { provider } = harness(uncertainPage);
    const manager = new WebDelegationManager([provider]);
    const directory = mkdtempSync(join(tmpdir(), "tela-claude-uncertain-"));
    try {
      const archive = new FileTranscriptArchive({ directory });
      const orchestrator = new WebDelegationOrchestrator({
        manager, archive, profileSlot: 2,
        config: parseWebDelegationConfig({ providers: { claude: { enabled: true } } }),
      });
      const result = await orchestrator.ask({ ...scope, conversationId: "fixture-id", prompt: "Question" });
      expect(result.turn).toMatchObject({ status: "failed", error: "Submission outcome unconfirmed: dispatch acknowledgement lost" });
      expect(result.turn.completedAt).toBeUndefined();
      expect(archive.read(result.session.id)?.turns).toEqual([result.turn]);
      await expect(orchestrator.ask({ sessionId: result.session.id, prompt: "Question" })).rejects.toThrow("unresolved");
      await expect(provider.submitTurn(result.session, { prompt: "Question" })).rejects.toThrow("do not resend");
      expect(await page.evaluate<undefined, string | undefined>(function () { return document.body.dataset.sends; }.toString(), undefined)).toBe("1");
      expect(clearCalls).toBe(0);
      await manager.closeSession(result.session.id);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, conversationUrl);
}, 20_000);

test("a signed-out Claude page gives profile-specific setup guidance and releases its lease", async () => {
  await withGeminiDom("<button>Log in</button>", async page => {
    const { provider, released } = harness(page);
    await expect(provider.openSession(scope)).rejects.toThrow("tela web connect --provider claude --slot 2");
    expect(released).toEqual(["fixture-lease"]);
  }, "https://claude.ai/login");
}, 20_000);

test("Claude submits multiline prompts longer than 512 characters via insertFocusedText", async () => {
  await withGeminiDom(fixture, async page => {
    const guardedPage: BrowserPageAutomation = {
      ...page,
      async typeFocusedEditable() {
        throw new Error("typeFocusedEditable must not be used for prompt body insertion");
      },
    };
    const { provider } = harness(guardedPage);
    const manager = new WebDelegationManager([provider]);
    const session = await manager.createSession(scope);
    const prompt = "First line\n" + "b".repeat(600) + "\nThird line";
    const turn = await manager.submitTurn(session.id, { prompt });
    expect(turn.status).toBe("running");
    await finish(guardedPage);
    expect(await manager.observeTurn(session.id, turn.id)).toMatchObject({
      status: "completed",
      prompt,
      answer: "Final answer\nSecond line",
    });
    await manager.closeSession(session.id);
  }, CLAUDE_WEB_ENTRYPOINT);
}, 20_000);


test("Claude cleans only a recorded pre-dispatch draft and reopens it after a failed cleanup", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-owned-draft-"));
  const url = conversationUrl;
  try {
    await withGeminiDom(fixture, async page => {
      const editorText = () => page.evaluate<undefined, string>(function () {
        const editor = document.querySelector(".ProseMirror")!;
        return editor.textContent === "" ? "" : (editor as HTMLElement).innerText;
      }.toString(), undefined);
      const setText = (text: string) => page.evaluate<string, void>(function (text: string) {
        const editor = document.querySelector(".ProseMirror")!;
        (editor as HTMLElement).innerText = text;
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
      const { provider } = harness(guarded, { profileUserDataDir: directory });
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
      const { provider: restarted } = harness(page, { profileUserDataDir: directory });
      const reopened = await restarted.openSession({ ...scope, conversationId: "fixture-id" });
      await expect(restarted.submitTurn(reopened, { prompt: "Next question" })).rejects.toThrow("not empty");
      expect(await editorText()).toBe("Retained prompt edited by the user");
      await setText("Retained prompt");
      const turn = await restarted.submitTurn(reopened, { prompt: "Next question" });
      expect(turn.status).toBe("running");
      expect(await page.evaluate<undefined, string | undefined>(function () {
        return document.body.dataset.sends;
      }.toString(), undefined)).toBe("1");
      await restarted.closeSession(reopened);
    }, url);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 20_000);
