import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, test } from "bun:test";
import { diagnosticFingerprint, structuralDiagnosticEvent, observeDiagnosticEvents, withDiagnosticContext } from "@tela/core";
import {
  BROWSER_PAGE_AUTOMATION,
  BrowserPointerTargetChangedError,
  ControlledBrowserHost,
  type BrowserPageAutomation,
} from "@tela/browser-host";
import {
  CHATGPT_CURRENT_COMPOSER_SELECTOR,
  ChatGptDomSurfaceDriver,
} from "./dom-driver";
import { authorFingerprint } from "./turn-ownership";
import { matchChatGptAuthor } from "./turn-ownership";
import { comparableAuthorText, spacedAuthorText, connectorAuthorText } from "./author-comparison";
import { FileTranscriptArchive } from "@tela/web-delegation-core";
import { inspectChatGptConversationDetail } from "./conversation-ownership";
import { reconcileChatGptSnapshot } from "./semantic-provider";
import { ChatGptSemanticProvider } from "./semantic-provider";
import { ComposerDraftStore, createComposerDraftOwner } from "@tela/browser-host";
import { chatGptWebFamilyKey, chatGptWebModelId } from "./index";

type RawSnapshot = {
  url: string;
  composers: Array<{
    key: string;
    visible: boolean;
    editable: boolean;
    ownedByChatGptForm: boolean;
    text: string;
    connectorNames: string[];
    attachmentNames?: string[];
  }>;
  sendControls: Array<{
    key: string;
    composerKey: string;
    visible: boolean;
    enabled: boolean;
    semantic: "send";
  }>;
  turns: Array<Record<string, unknown>>;
};

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

class FakePage implements BrowserPageAutomation {
  raw: RawSnapshot = {
    url: "https://chatgpt.com/",
    composers: [{
      key: "composer:primary",
      visible: true,
      editable: true,
      ownedByChatGptForm: true,
      text: "draft secret",
      connectorNames: [],
    }],
    sendControls: [{
      key: "send:composer:primary",
      composerKey: "composer:primary",
      visible: true,
      enabled: true,
      semantic: "send",
    }],
    turns: [{
      key: "user:t1",
      role: "user",
      contentText: "private user content",
    }],
  };
  approval = {cardCount:0,denyCount:0,allowCount:0,allowOnceCount:0,alwaysAllowCount:0,unknownCount:0,cardKey:null as string|null,proofKey:null as string|null};
  readonly mutations: Array<() => void> = [];
  readonly actions: string[] = [];
  lastObserveSource = "";
  pendingConnectorName: string | undefined;
  forceMentionFailure = false;
  forceAddContextObservationFailure = false;
  addContextMenuOpen = false;
  addContextHighlightedIndex = 0;
  addContextTargetIndex = 2;
  addContextConnectorName: string | undefined;
  #mutationRevision = 0;

  async evaluate<Argument, Result>(source: string, argument: Argument): Promise<Result> {
    if (source.includes('const cards =') && source.includes('tool-approval-card')) return structuredClone(this.approval) as Result;
    if (source.includes("function observeChatGptSurface(")) {
      this.lastObserveSource = source;
      return structuredClone(this.raw) as Result;
    }
    if (source.includes("ChatGPT composer rejected plain-text insertion")) {
      const input = argument as { composerKey: string; text: string };
      this.actions.push(`fill:${input.composerKey}`);
      this.raw = {
        ...this.raw,
        composers: this.raw.composers.map(composer => composer.key === input.composerKey
          ? { ...composer, text: input.text }
          : composer),
      };
      return undefined as Result;
    }
    if (source.includes("ChatGPT composer rejected appended plain text")) {
      const input = argument as { composerKey: string; text: string };
      this.actions.push(`append:${input.composerKey}`);
      const normalized = input.text.startsWith(" ") ? input.text.slice(1) : input.text;
      this.raw = {
        ...this.raw,
        composers: this.raw.composers.map(composer => composer.key === input.composerKey
          ? { ...composer, text: normalized }
          : composer),
      };
      return undefined as Result;
    }
    if (source.includes("ChatGPT connector selection refuses a non-empty composer")) {
      const input = argument as { composerKey: string; connectorName: string };
      const composer = this.raw.composers.find(item => item.key === input.composerKey);
      const url = new URL(this.raw.url);
      const route = url.origin + url.pathname;
      if (composer?.connectorNames[0] === input.connectorName) return { state: "selected", route } as Result;
      if (composer?.text) throw new Error("fixture connector preparation requires an empty composer");
      this.actions.push(`connector-focus:${input.connectorName}`);
      return { state: "ready", route } as Result;
    }
    if (source.includes("ChatGPT connector target lookup timed out")) {
      const input = argument as { connectorName: string };
      if (this.pendingConnectorName !== input.connectorName) {
        throw new Error("fixture connector query was not typed before lookup");
      }
      if (this.forceMentionFailure) throw new Error("fixture mention lookup unavailable");
      return { x: 25, y: 40 } as Result;
    }
    if (source.includes("sameComposer: document.telaConnectorSelectionComposer")) {
      const composer = this.raw.composers[0];
      const url = new URL(this.raw.url);
      return (composer && url.origin + url.pathname === (argument as { route: string }).route
        ? { sameComposer: true, text: composer.text, names: composer.connectorNames, attachments: !!composer.attachmentNames?.length,
          rawChars: composer.text.length + composer.connectorNames.reduce((n, name) => n + name.length + 1, 0) } : null) as Result;
    }
    if (source.includes("ChatGPT connector failure structure v1")) {
      const url = new URL(this.raw.url);
      return { routeMatches: url.origin + url.pathname === (argument as { route: string }).route,
        composerCount: this.raw.composers.length, addContextCount: 1, menuCount: 0,
        dialogCount: 0, listboxCount: 0, candidateRowCount: 0 } as Result;
    }
    if (source.includes("ChatGPT add-context control is not unique")) {
      return { x: 10, y: 20 } as Result;
    }
    if (source.includes("ChatGPT add-context menu exposed no recognized connector path")) {
      if (this.forceAddContextObservationFailure) throw new Error("fixture menu structure was unavailable");
      const input = argument as { connectorName: string; preparePointerFor?: string };
      if (!this.addContextMenuOpen) throw new Error("fixture add-context menu is closed");
      this.addContextConnectorName = input.connectorName;
      return {
        kind: "connector",
        ...(input.preparePointerFor ? { point: { x: 75, y: 80 } } : {}),
        rowCount: 3,
        targetIndex: this.addContextTargetIndex,
        highlighted: this.addContextHighlightedIndex === this.addContextTargetIndex,
        highlightedIndex: this.addContextHighlightedIndex,
        categoryShapes: [],
        genericAttributeShapes: [],
      } as Result;
    }
    if (source.includes("ChatGPT connector activation timed out")) {
      const input = argument as { composerKey: string; connectorName: string; route: string };
      const composer = this.raw.composers.find(item => item.key === input.composerKey);
      const url = new URL(this.raw.url);
      if (url.origin + url.pathname !== input.route || composer?.connectorNames[0] !== input.connectorName) {
        throw new Error("fixture connector was not activated");
      }
      return undefined as Result;
    }
    if (source.includes("send.click()")) {
      const input = argument as { controlKey: string };
      this.actions.push(`send:${input.controlKey}`);
      return undefined as Result;
    }
    if (source.includes("composer.focus();") && source.includes("connector selection left the original conversation")) {
      const input = argument as { composerKey?: string; route?: string; ownedDraft?: { text: string; connectorName?: string } };
      const url = new URL(this.raw.url);
      if (input.composerKey !== "composer:primary" || input.route !== undefined && url.origin + url.pathname !== input.route) {
        throw new Error("ChatGPT current composer is not uniquely addressable");
      }
      const composer = this.raw.composers[0]!;
      if (input.ownedDraft && (composer.text !== input.ownedDraft.text
        || composer.connectorNames.join("\n") !== (input.ownedDraft.connectorName ?? ""))) {
        throw new Error("ChatGPT composer draft ownership changed before cleanup");
      }
      return undefined as Result;
    }
    throw new Error("unexpected fixture page operation");
  }

  async pointerMove() {}
  async pointerClick(point: { readonly x: number; readonly y: number }, _signal?: AbortSignal, revalidate?: () => Promise<boolean>): Promise<void> {
    if (revalidate && !await revalidate()) throw new BrowserPointerTargetChangedError();
    this.actions.push(`pointer:${point.x},${point.y}`);
    if (point.x === 10 && point.y === 20) {
      this.addContextMenuOpen = true;
      return;
    }
    const connectorName = this.pendingConnectorName;
    if (!connectorName) throw new Error("fixture has no pending connector target");
    this.raw = {
      ...this.raw,
      composers: this.raw.composers.map(composer => composer.key === "composer:primary"
        ? { ...composer, text: "", connectorNames: [connectorName] }
        : composer),
    };
    this.pendingConnectorName = undefined;
  }

  async typeFocusedEditable(text: string): Promise<void> {
    this.actions.push(`type:${text}`);
    if (!text.startsWith("@") || text.length < 2) throw new Error("fixture expected one connector mention query");
    const connectorName = text.slice(1);
    this.pendingConnectorName = connectorName;
    this.raw = {
      ...this.raw,
      composers: this.raw.composers.map(composer => composer.key === "composer:primary"
        ? { ...composer, text }
        : composer),
    };
  }

  async insertFocusedText(text: string): Promise<void> {
    this.actions.push(`insert:${text}`);
    this.raw = {
      ...this.raw,
      composers: this.raw.composers.map(composer => composer.key === "composer:primary"
        ? { ...composer, text: composer.text + text }
        : composer),
    };
  }

  async pressKey(keyCode: string): Promise<void> {
    this.actions.push(`key:${keyCode}`);
    if (keyCode === "Escape") {
      this.addContextMenuOpen = false;
      return;
    }
    if (this.addContextMenuOpen && keyCode === "ArrowDown") {
      this.addContextHighlightedIndex = (this.addContextHighlightedIndex + 1) % 3;
      return;
    }
    if (this.addContextMenuOpen && keyCode === "Enter"
      && this.addContextHighlightedIndex === this.addContextTargetIndex
      && this.addContextConnectorName) {
      const connectorName = this.addContextConnectorName;
      this.raw = {
        ...this.raw,
        composers: this.raw.composers.map(composer => composer.key === "composer:primary"
          ? { ...composer, text: "", connectorNames: [connectorName] }
          : composer),
      };
      this.pendingConnectorName = undefined;
      this.addContextMenuOpen = false;
    }
  }

  async clearFocusedEditable(): Promise<void> {
    this.actions.push("clear-focused");
    this.raw = {
      ...this.raw,
      composers: this.raw.composers.map(composer => ({ ...composer, text: "", connectorNames: [] })),
    };
  }

  async mutationRevision(): Promise<number> {
    return this.#mutationRevision;
  }

  async waitForDomMutation(afterRevision: number): Promise<number> {
    if (this.#mutationRevision > afterRevision) return this.#mutationRevision;
    const mutation = this.mutations.shift();
    if (!mutation) throw new Error("fixture has no queued DOM mutation");
    mutation();
    this.#mutationRevision += 1;
    return this.#mutationRevision;
  }
}

test.each([false, true])("independent Web sends only exact author text on initial and later turns (connector=%s)", async useConnector => {
  const directory = mkdtempSync(join(tmpdir(), "tela-direct-web-prompt-"));
  const page = new FakePage();
  page.raw.composers[0]!.text = "";
  page.raw.turns = [];
  const conversationId = "00000000-1111-2222-3333-444444444444";
  const canonical = "https://chatgpt.com/c/" + conversationId;
  const sessionId = "direct-web-session";
  const prompts = ["  원문\nSecond line\n", "follow-up", "follow-up"];
  const submittedTexts: string[] = [];
  const proofs: import("./index").WebRecoveryProof[] = [];
  const checkpoints: import("@tela/web-delegation-core").ChatGptTurnRecovery[] = [];
  const names = useConnector ? ["DevSpace", "Tela Remote (Fixture-MacBook)", undefined] : [undefined, undefined, undefined];
  const host = new ControlledBrowserHost(async () => ({
    async navigate() {}, async reveal() {}, async hide() {}, async close() {},
    capability(capability) { return capability === BROWSER_PAGE_AUTOMATION ? page as never : undefined; },
  }));
  try {
    const lease = await host.acquire({ taskId: sessionId, epochId: sessionId });
    for (const [index, prompt] of prompts.entries()) {
      const name = names[index];
      const provider = new ChatGptSemanticProvider({ profileUserDataDir: directory, ...(name ? { connectorName: name } : {}) });
      const n = index + 1;
      const anchor = "direct-" + n;
      const userKey = "user:anchor:" + digest(anchor);
      page.mutations.push(() => {
        const text = page.raw.composers[0]!.text;
        submittedTexts.push(text);
        expect(text).toBe(prompt);
        expect(page.raw.composers[0]!.connectorNames).toEqual(name ? [name] : []);
        const route = page.raw.url;
        expect(new ComposerDraftStore(directory).pending(route).some(record => record.text === text)).toBe(true);
        page.raw.url = canonical;
        page.raw.composers[0]!.text = "";
        page.raw.composers[0]!.connectorNames = [];
        page.raw.turns.push(
          { key: "user:direct-" + n, role: "user", lineageAnchor: anchor, contentText: name ? name + " " + text : text,
            userPayloadReason: "author_payload", userPayloadStructure: { rootCount: 1 } },
          { key: "assistant:direct-" + n, role: "assistant", lineageAnchor: anchor, parentUserTurnKey: "user:direct-" + n,
            phase: "complete", text: "answer " + n },
        );
      });
      const submitted = await provider.submitPrompt(lease, {
        sessionId, turnId: "turn-" + n, prompt,
        ...(name ? { useConnector: true as const } : {}),
        onRecoveryProof: async proof => { proofs.push(proof); },
        onRecoveryCheckpoint: async checkpoint => { checkpoints.push(checkpoint); },
      });
      expect(submitted.state).toBe("proven");
      if (submitted.state !== "proven") throw Error("direct prompt was not proven");
      expect(submitted.value).toEqual({ sessionId, turnId: "turn-" + n, providerTurnId: userKey });
      const completed = await provider.waitForTurnEvent(lease, submitted.value);
      expect(completed).toMatchObject({ state: "proven", value: { kind: "completed",
        providerTurnId: userKey, answer: "answer " + n } });
    }
    expect(submittedTexts).toEqual(prompts);
    expect(submittedTexts.map(text => [text.length, Buffer.byteLength(text, "utf8")])).toEqual([[17, 21], [9, 9], [9, 9]]);
    expect(proofs.map(({ conversationId, questionFingerprint }) => ({ conversationId, questionFingerprint })))
      .toEqual(prompts.map(prompt => ({ conversationId, questionFingerprint: digest(prompt) })));
    const expectedConnectors = prompts.map((prompt, i) => names[i] ? digest(connectorAuthorText(names[i]! + prompt)) : undefined);
    expect(proofs.map(proof => proof.connectorBodyFingerprint)).toEqual(expectedConnectors);
    const finalCheckpoints = [0, 1, 2].map(i => checkpoints.filter(checkpoint => checkpoint.baselineUserKeys.length === i).at(-1)!);
    expect(finalCheckpoints.map(checkpoint => checkpoint.connectorBodyFingerprint)).toEqual(expectedConnectors);
    expect(finalCheckpoints.map(checkpoint => checkpoint.connectorNameLength)).toEqual(names.map(name => name?.length));
    expect(finalCheckpoints.map(checkpoint => checkpoint.connectorQuestionLength)).toEqual(names.map((name, i) => name ? prompts[i]!.length : undefined));
    const account = "a".repeat(64), at = new Date().toISOString();
    const archiveDir = join(directory, "transcripts");
    const archive = new FileTranscriptArchive({ directory: archiveDir });
    archive.save({ session: { id: sessionId, providerId: "chatgpt", mode: "chat", profileSlot: 1,
      kind: "saved", ownership: "created", status: "ready", accountFingerprint: account, conversationId, createdAt: at, updatedAt: at },
      turns: prompts.map((prompt, i) => ({ id: "turn-" + (i + 1), sessionId, status: "completed", submissionState: "submitted", prompt,
        answer: "answer " + (i + 1), createdAt: at, updatedAt: at, completedAt: at, chatGptRecovery: finalCheckpoints[i]! })) });
    const restored = new FileTranscriptArchive({ directory: archiveDir }).read(sessionId)!;
    expect(restored.session.ownershipReceipt?.authors.map(author => author.connectorBodyFingerprint)).toEqual(expectedConnectors);
    expect(inspectChatGptConversationDetail(restored, await new ChatGptDomSurfaceDriver(page).observe(), account)).toEqual({ state: "owned" });
    expect(page.actions.filter(action => action.startsWith("send:"))).toHaveLength(3);
  } finally {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("independent ChatGPT clears a profile-restored prompt and submits only the new question", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-chatgpt-profile-draft-"));
  const page = new FakePage();
  const previousRoute = "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111";
  const currentRoute = "https://chatgpt.com/c/22222222-2222-4222-8222-222222222222";
  const sessionId = "profile-restored-draft";
  const store = new ComposerDraftStore(directory);
  const record = store.begin("https://chatgpt.com/", "prompt", "Previous\r\nquestion", "Tela Remote");
  store.finish(store.bindAcceptedRoute(record, previousRoute));
  page.raw.url = currentRoute;
  page.raw.turns = [];
  const host = new ControlledBrowserHost(async () => ({
    async navigate() {}, async reveal() {}, async hide() {}, async close() {},
    capability(capability) { return capability === BROWSER_PAGE_AUTOMATION ? page as never : undefined; },
  }));
  try {
    const lease = await host.acquire({ taskId: sessionId, epochId: sessionId });
    const provider = new ChatGptSemanticProvider({ profileUserDataDir: directory });
    const driver = new ChatGptDomSurfaceDriver(page);
    // A matching chip alone is insufficient across routes.
    page.raw.composers[0]!.text = "";
    page.raw.composers[0]!.connectorNames = ["Tela Remote"];
    expect(await driver.recoverOwnedComposerDraft(await driver.observe(), new ComposerDraftStore(directory))).toBeUndefined();
    expect(page.raw.composers[0]!.connectorNames).toEqual(["Tela Remote"]);
    page.raw.composers[0]!.connectorNames = [];

    const next = { sessionId, turnId: "next", prompt: "New question" };
    page.raw.composers[0]!.text = "Previous\nquestioN";
    await expect(provider.submitPrompt(lease, next)).rejects.toThrow("non-empty composer draft");
    expect(page.raw.composers[0]!.text).toBe("Previous\nquestioN");
    expect(page.actions.filter(action => action.startsWith("send:") || action === "clear-focused")).toEqual([]);

    // The DOM reader represents CRLF as LF. The exact restored body is owned
    // despite the different conversation and absent original connector chip.
    page.raw.composers[0]!.text = "Previous\nquestion";
    page.mutations.push(() => {
      expect(page.raw.composers[0]!.text).toBe(next.prompt);
      page.raw.composers[0]!.text = "";
      page.raw.turns = [
        { key: "user:new", role: "user", contentText: next.prompt },
        { key: "assistant:new", role: "assistant", parentUserTurnKey: "user:new", phase: "complete", text: "New answer" },
      ];
    });
    const result = await provider.submitPrompt(lease, next);
    expect(result).toMatchObject({ state: "proven", value: { providerTurnId: "user:new" } });
    if (result.state !== "proven") throw new Error("fixture send not proven");
    expect(await provider.waitForTurnEvent(lease, result.value)).toMatchObject({ state: "proven",
      value: { kind: "completed", answer: "New answer" } });
    expect(page.actions.filter(action => action === "clear-focused")).toHaveLength(1);
    expect(page.actions.filter(action => action.startsWith("send:"))).toHaveLength(1);
    expect(store.pending(previousRoute)[0]?.text).toBe(record.text);
  } finally {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("two live ChatGPT jobs submit on separate new-chat surfaces despite a restored accepted prompt", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-chatgpt-concurrent-draft-"));
  const owners = [createComposerDraftOwner(), createComposerDraftOwner()];
  const pages = [new FakePage(), new FakePage()];
  const providers = owners.map(owner => owner.run(() => new ChatGptSemanticProvider({ profileUserDataDir: directory })));
  const host = new ControlledBrowserHost(async ({ taskId }) => ({
    async navigate() {}, async reveal() {}, async hide() {}, async close() {},
    capability(capability) { return capability === BROWSER_PAGE_AUTOMATION ? pages[Number(taskId)] as never : undefined; },
  }));
  try {
    const leases = await Promise.all(pages.map((_, i) => host.acquire({ taskId: String(i), epochId: String(i) })));
    const prompts = ["first question", "second question"];
    pages.forEach(page => { page.raw.composers[0]!.text = ""; page.raw.turns = []; });
    for (let i = 0; i < 2; i++) {
      const page = pages[i]!;
      if (i === 1) {
        page.raw.composers[0]!.text = prompts[0]! + " edited";
        expect((await providers[i]!.observeCapabilities(leases[i]!)).state).toBe("probable");
        expect(page.raw.composers[0]!.text).toBe(prompts[0]! + " edited");
        page.raw.composers[0]!.text = prompts[0]!;
      }
      page.mutations.push(() => {
        expect(page.raw.composers[0]!.text).toBe(prompts[i]!);
        page.raw.url = "https://chatgpt.com/c/11111111-1111-4111-8111-11111111111" + i;
        page.raw.composers[0]!.text = "";
        page.raw.turns = [{ key: "user:" + i, role: "user", contentText: prompts[i] }];
      });
      const result = await providers[i]!.submitPrompt(leases[i]!, { sessionId: String(i), turnId: "turn-" + i, prompt: prompts[i]! });
      expect(result.state).toBe("proven");
      expect(page.actions.filter(action => action.startsWith("send:"))).toHaveLength(1);
    }
    expect(pages[0]!.actions.filter(action => action === "clear-focused")).toHaveLength(0);
    expect(pages[1]!.actions.filter(action => action === "clear-focused")).toHaveLength(1);
  } finally {
    await host.close();
    owners.forEach(owner => owner.release());
    rmSync(directory, { recursive: true, force: true });
  }
});

test("independent ChatGPT cleans an exact pre-send draft but preserves it after uncertain Send", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tela-chatgpt-draft-boundary-"));
  const page = new FakePage();
  page.raw.composers[0]!.text = "";
  page.raw.turns = [];
  const sessionId = "direct-draft-session";
  const host = new ControlledBrowserHost(async () => ({
    async navigate() {}, async reveal() {}, async hide() {}, async close() {},
    capability(capability) { return capability === BROWSER_PAGE_AUTOMATION ? page as never : undefined; },
  }));
  try {
    const lease = await host.acquire({ taskId: sessionId, epochId: sessionId });
    const provider = new ChatGptSemanticProvider({ profileUserDataDir: directory });
    await expect(provider.submitPrompt(lease, { sessionId, turnId: "first", prompt: "Owned prompt",
      beforeSend: async () => { throw new Error("intent persistence failed"); } })).rejects.toThrow("intent persistence failed");
    expect(page.raw.composers[0]!.text).toBe("");
    expect(page.actions.filter(action => action === "clear-focused")).toHaveLength(1);
    expect(new ComposerDraftStore(directory).pending(page.raw.url)).toEqual([]);

    const originalEvaluate = page.evaluate.bind(page);
    page.evaluate = async <Argument, Result>(source: string, argument: Argument): Promise<Result> => {
      if (source.includes("send.click()")) throw new Error("dispatch acknowledgement lost");
      return originalEvaluate<Argument, Result>(source, argument);
    };
    await expect(provider.submitPrompt(lease, { sessionId, turnId: "second", prompt: "Possible submission" }))
      .rejects.toThrow("dispatch acknowledgement lost");
    expect(page.raw.composers[0]!.text).toBe("Possible submission");
    expect(page.actions.filter(action => action === "clear-focused")).toHaveLength(1);
    expect(new ComposerDraftStore(directory).pending(page.raw.url)[0]?.text).toBe("Possible submission");
  } finally {
    await host.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("independent Web cannot adopt an unrelated visible author merely because one new turn appeared", async () => {
  const page = new FakePage();
  page.raw.composers[0]!.text = "";
  page.raw.turns = [];
  const sessionId = "direct-web-session";
  const host = new ControlledBrowserHost(async () => ({
    async navigate() {}, async reveal() {}, async hide() {}, async close() {},
    capability(capability) { return capability === BROWSER_PAGE_AUTOMATION ? page as never : undefined; },
  }));
  try {
    const lease = await host.acquire({ taskId: sessionId, epochId: sessionId });
    let accepted = false;
    page.mutations.push(() => {
      page.raw.url = "https://chatgpt.com/c/00000000-1111-2222-3333-444444444444";
      page.raw.composers[0]!.text = "";
      page.raw.turns.push({ key: "user:foreign", role: "user", contentText: "unrelated text" },
        { key: "assistant:foreign", role: "assistant", parentUserTurnKey: "user:foreign", phase: "complete", text: "foreign answer" });
    });
    const provider = new ChatGptSemanticProvider();
    const outcome = await provider.submitPrompt(lease, { sessionId, turnId: "turn-1", prompt: "expected text",
      onRecoveryProof: async () => { accepted = true; } }).catch(() => undefined);
    expect(outcome?.state).not.toBe("proven");
    expect(accepted).toBe(false);
    expect(page.actions.filter(action => action.startsWith("send:"))).toHaveLength(1);
  } finally { await host.close(); }
});

// Execute the actual renderer script against a synthetic DOM capability fixture.
// No captured conversation text or real DOM is a test input.
class FixtureElement {
  readonly nodeType = 1;
  get tagName() { return this.attributes["data-fixture-tag"] ?? "DIV"; }
  title = "ChatGPT";
  textContent = "";
  innerText = "";
  get children() { return this.childNodes.filter((node): node is FixtureElement => node instanceof FixtureElement); }
  get firstElementChild() { return this.children[0] ?? null; }
  childNodes: Array<FixtureElement | { nodeType?: number; textContent: string }> = [];
  disabled = false;
  isConnected = true;
  scrollIntoView() {}
  checkVisibility() { return true; }
  contains(element: unknown) { return element === this; }
  constructor(readonly attributes: Record<string, string> = {}, readonly selectors: Record<string, FixtureElement[]> = {}) {}
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  hasAttribute(name: string) { return this.getAttribute(name) !== null; }
  querySelectorAll(selector: string): FixtureElement[] {
    return [...new Set(selector.split(/,\s*/).flatMap(part => this.selectors[part] ?? []))];
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  getClientRects() { return [{}]; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 20, height: 20 }; }
  closest(_selector?: string) { return this.selectors.form?.[0] ?? null; }
  cloneNode() { return this; }
}

class RendererFixturePage extends FakePage {
  readonly rendererState: Record<string | symbol, unknown> = {};
  animationFrame: (callback: () => void) => void = callback => callback();
  hitTest: () => FixtureElement | null | undefined = () => this.document.querySelectorAll('[data-codex-approval-surface="true"]')[0]
    ?.querySelectorAll("button").find(b => b.textContent.startsWith("Allow once"));
  constructor(readonly document: FixtureElement) { super(); }
  override async evaluate<Argument, Result>(source: string, argument: Argument): Promise<Result> {
    if (source.includes("function observeChatGptSurface(") || source.includes("const cards =") || source.includes("const slot = Symbol.for(") || source.includes("current.origin + current.pathname !== expected.route")) {
      return runInNewContext(`(${source})(argument)`, Object.assign(this.rendererState, {
        argument, innerWidth: 800, innerHeight: 600, requestAnimationFrame: (callback: () => void) => this.animationFrame(callback),
        document: Object.assign(this.document, { documentElement: this.document, elementFromPoint: this.hitTest, baseURI: "https://chatgpt.com/" }), URL, HTMLElement: FixtureElement, HTMLButtonElement: FixtureElement,
        getComputedStyle: (element: FixtureElement) => ({ display: element.getAttribute("data-fixture-display") ?? "block", visibility: element.getAttribute("data-fixture-visibility") ?? "visible", opacity: element.getAttribute("data-fixture-opacity") ?? "1", pointerEvents: element.getAttribute("data-fixture-pointer-events") ?? "auto", overflowY: element.getAttribute("data-fixture-overflow-y") ?? "visible" }),
        location: new URL(this.raw.url), crypto: { randomUUID: () => "synthetic-card", subtle: crypto.subtle },
      })) as Result;
    }
    return super.evaluate(source, argument);
  }
}

describe("current ChatGPT DOM surface driver", () => {
  test.each(["owned","different route","revoked scope","occluded","duplicate","disabled"] as const)(
    "owned conversation Stop does not need a rendered assistant: %s", async scenario => {
      const stop=new FixtureElement({"data-testid":"stop-button"});
      stop.disabled=scenario==="disabled";
      const form=new FixtureElement({},{"[data-testid=\"stop-button\"]":scenario==="duplicate"?[stop,new FixtureElement()]:[stop]});
      const composer=new FixtureElement();
      composer.closest=selector=>selector?.startsWith("form")?form:null;
      const root=new FixtureElement({},{"[data-testid=\"prompt-textarea\"]":[composer]});
      const page=new RendererFixturePage(root);
      page.raw.url="https://chatgpt.com/c/owned";
      page.hitTest=()=>scenario==="occluded"?root:stop;
      let clicks=0,scopeOwned=true;
      const evaluate=page.evaluate.bind(page);
      page.evaluate=async<Argument,Result>(source:string,argument:Argument):Promise<Result>=>{
        const result=await evaluate<Argument,Result>(source,argument);
        if(scenario==="revoked scope")scopeOwned=false;
        return result;
      };
      page.pointerClick=async()=>{clicks++;form.selectors['[data-testid="stop-button"]']=[];};
      const driver=new ChatGptDomSurfaceDriver(page);
      const target={route:scenario==="different route"?"https://chatgpt.com/c/other":page.raw.url,
        operationKey:"exact-operation",scopeStillOwned:()=>scopeOwned};
      const result=await driver.stopOwnedConversation(target);
      expect(result.status).toBe(scenario==="owned"?"stopped":scenario==="different route"||scenario==="revoked scope"?"ownership_changed":"unavailable");
      expect(clicks).toBe(scenario==="owned"?1:0);
      await driver.stopOwnedConversation(target);
      expect(clicks).toBe(scenario==="owned"?1:0);
    });
  test("latest exchange viewport distinguishes visible, clipped, offscreen and replaced groups", async () => {
    class Box extends FixtureElement {
      parentElement?: Box;
      constructor(attributes: Record<string, string>, public box: { left: number; top: number; width: number; height: number }, children: Box[] = []) {
        super(attributes);
        this.childNodes = children;
        for (const child of children) child.parentElement = this;
      }
      override getClientRects() { return [this.box]; }
      override getBoundingClientRect() { return this.box; }
      override contains(element: unknown): boolean { return element === this || this.children.some(child => child.contains(element)); }
    }
    const makeGroup = () => {
      const user = new Box({}, { left: 300, top: 100, width: 300, height: 60 });
      const answer = new Box({}, { left: 100, top: 180, width: 500, height: 240 });
      const progress = new Box({}, { left: 100, top: 160, width: 200, height: 20 });
      const group = new Box({ 'data-turn-key': 'current' }, { left: 80, top: 100, width: 540, height: 320 }, [user, progress, answer]);
      group.selectors['[data-user-message-bubble]'] = [user];
      group.selectors['[data-markdown-text-style="assistant-message"]'] = [answer];
      group.selectors['[data-streaming-response-status]'] = [progress];
      return { group, user, answer, progress };
    };
    const current = makeGroup();
    const root = new Box({}, { left: 0, top: 0, width: 800, height: 600 }, [current.group]);
    root.selectors['[data-turn-key]'] = [current.group];
    const page = new RendererFixturePage(root);
    page.hitTest = () => root.selectors['[data-turn-key]']?.at(-1);
    const driver = new ChatGptDomSurfaceDriver(page);
    const visible = await driver.readLatestExchangeViewport();
    expect(visible).toMatchObject({ coverage: 'visible', region: { x: 100, y: 100, width: 500, height: 320, viewportWidth: 800, viewportHeight: 600 } });
    expect(await driver.readLatestExchangeViewport()).toEqual(visible);
    const replacement = makeGroup();
    replacement.group.parentElement = root;
    root.childNodes = [replacement.group];
    root.selectors['[data-turn-key]'] = [replacement.group];
    expect(await driver.readLatestExchangeViewport()).not.toEqual(visible);
    for (const node of [replacement.user, replacement.answer, replacement.progress]) node.box.top -= 200;
    expect(await driver.readLatestExchangeViewport()).toMatchObject({ coverage: 'partial', region: { x: 100, y: 0, width: 500, height: 220 } });
    for (const node of [replacement.user, replacement.answer, replacement.progress]) node.box.top += 900;
    expect(await driver.readLatestExchangeViewport()).toEqual({ coverage: 'outside-viewport' });
    root.selectors['[data-turn-key]'] = [];
    expect(await driver.readLatestExchangeViewport()).toEqual({ coverage: 'unconfirmed' });
  });
  test("visible conversation reads rendered authored text independently of settlement", async () => {
    class Node extends FixtureElement {
      parentElement?: Node;
      constructor(attributes: Record<string, string> = {}, children: (Node | string)[] = []) {
        super(attributes);
        this.childNodes = children.map(child => {
          if (typeof child === 'string') return { nodeType: 3, textContent: child };
          child.parentElement = this; return child;
        });
      }
      override contains(element: unknown): boolean {
        return element === this || this.children.some(child => child.contains(element));
      }
    }
    const oldUser = new Node({}, ['Earlier question']);
    const oldAnswer = new Node({}, ['Earlier answer']);
    const old = new Node({ 'data-turn-key': 'old' }, [oldUser, oldAnswer]);
    old.selectors['[data-user-message-bubble]'] = [oldUser];
    old.selectors['[data-markdown-text-style="assistant-message"]'] = [oldAnswer];
    const folded = new Node({ 'data-fixture-tag': 'DETAILS' }, ['FOLDED SECRET']);
    const hidden = new Node({ 'data-fixture-display': 'none' }, ['HIDDEN SECRET']);
    const approval = new Node({ 'data-testid': 'tool-approval-card' }, ['APPROVAL SECRET']);
    const draft = new Node({ contenteditable: 'true' }, ['DRAFT SECRET']);
    const user = new Node({}, ['New question', folded]);
    const progress = new Node({}, ['TOOL PROGRESS SECRET']);
    const answer = new Node({}, ['Streaming answer', hidden, approval, draft]);
    const current = new Node({ 'data-turn-key': 'current' }, [user, progress, answer]);
    current.selectors['[data-user-message-bubble]'] = [user];
    current.selectors['[data-streaming-response-status]'] = [progress];
    current.selectors['[data-markdown-text-style="assistant-message"]'] = [progress, answer];
    const root = new Node({}, [old, current]);
    root.selectors['[data-turn-key]'] = [old, current];
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(root));
    const observation = await driver.readVisibleConversation(64, 8);
    expect(observation).toMatchObject({ latest: { question: { text: 'New question' }, answer: { text: 'Streaming answer' }, pairing: 'paired' }, answer: { text: 'Streaming answer', complete: false, truncated: false },
      conversation: { messages: [
        { role: 'user', text: 'Earlier question', truncated: false },
        { role: 'assistant', text: 'Earlier answer', truncated: false },
        { role: 'user', text: 'New question', truncated: false },
        { role: 'assistant', text: 'Streaming answer', truncated: false },
      ], truncated: false, partial: true } });
    const bounded = await driver.readVisibleConversation(9, 2);
    expect(bounded).toMatchObject({ answer: { text: 'Streaming', complete: false, truncated: true },
      conversation: { messages: [{ role: 'assistant', text: 'Streaming', truncated: true }], truncated: true, partial: true } });
    const exact = await driver.readVisibleConversation(16, 1);
    expect(exact?.answer).toEqual({ text: 'Streaming answer', complete: false, truncated: false });
    const copy = new Node();
    current.selectors['button[data-testid="copy-turn-action-button"]'] = [copy];
    expect((await driver.readVisibleConversation(64, 8))?.answer?.complete).toBe(true);
    current.selectors['[data-message-error]'] = [new Node({}, ['Provider failure'])];
    expect((await driver.readVisibleConversation(64, 8))?.answer?.complete).toBe(false);
    delete current.selectors['[data-message-error]'];
    answer.attributes['data-fixture-display'] = 'none';
    const unobserved = await driver.readVisibleConversation(64, 8);
    expect(unobserved?.answer).toBeUndefined();
    expect(unobserved?.conversation.partial).toBe(true);
    root.selectors['[data-turn-key]'] = [];
    expect(await driver.readVisibleConversation(64, 8)).toBeNull();
  });
  test("empty visible excerpts preserve only witnessed authored-body limits", async () => {
    const answer = new FixtureElement();
    answer.childNodes = [{ nodeType: 3, textContent: "SYNTHETIC_HIDDEN_BODY" }];
    const group = new FixtureElement({ 'data-turn-key': 'fixture' }, {
      '[data-markdown-text-style="assistant-message"]': [answer],
    });
    const root = new FixtureElement({}, { '[data-turn-key]': [group] });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(root));
    const read = () => driver.readVisibleConversation(128, 8);
    const empty = {
      latest: { pairing: 'unconfirmed' as const },
      signals: { stopVisible: false, progress: [], errors: [] },
      conversation: { messages: [], truncated: false, partial: true },
    };
    answer.attributes['data-fixture-display'] = 'none';
    expect(await read()).toEqual({ ...empty, partialReasons: ['presentation_limited'] });
    delete answer.attributes['data-fixture-display'];
    answer.getClientRects = () => [];
    expect(await read()).toEqual({ ...empty, partialReasons: ['no_rendered_bounds'] });
    answer.getClientRects = () => [{}];
    answer.childNodes = [];
    expect(await read()).toEqual({ ...empty, partialReasons: ['body_extraction_limited'] });
    answer.childNodes = [{ nodeType: 3, textContent: "Visible fixture" }];
    const visible = await read();
    expect(visible?.assistantBodyObserved).toBe(true);
    expect(visible?.conversation.messages).toEqual([{ role: 'assistant', text: 'Visible fixture', truncated: false }]);
    expect(visible?.partialReasons).toBeUndefined();
    group.selectors['[data-markdown-text-style="assistant-message"]'] = [];
    group.selectors['[data-streaming-response-status]'] = [new FixtureElement()];
    expect(await read()).toEqual(empty); // Status-only structure supplies no authored-body cause.
    root.selectors['[data-turn-key]'] = [];
    expect(await read()).toBeNull(); // No DOM witness does not prove an empty conversation.
  });
  test("visible tab activity uses public controls and reports only the latest scoped status", async () => {
    const user = new FixtureElement();
    user.childNodes = [{ nodeType: 3, textContent: "Fixture question" }];
    const status = new FixtureElement();
    status.childNodes = [{ nodeType: 3, textContent: "PRIVATE_PROGRESS_FIXTURE" }];
    const answer = new FixtureElement();
    const error = new FixtureElement({ role: "alert" });
    error.childNodes = [{ nodeType: 3, textContent: "PRIVATE_ERROR_FIXTURE" }];
    const stop = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    const copy = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    const form = new FixtureElement({}, { '[data-testid="stop-button"]': [] });
    const composer = new FixtureElement({ contenteditable: "true" }, { form: [form] });
    const old = new FixtureElement({ "data-turn-key": "old" }, {
      '[data-streaming-response-status]': [status],
      '[role="alert"]': [error],
    });
    const current = new FixtureElement({ "data-turn-key": "current" }, {
      '[data-user-message-bubble]': [user],
    });
    const root = new FixtureElement({}, {
      '[data-turn-key]': [old, current],
      '#prompt-textarea': [composer],
    });
    const page = new RendererFixturePage(root);
    const driver = new ChatGptDomSurfaceDriver(page);
    const read = async () => {
      const observation = await driver.readVisibleConversation(128, 8);
      expect(JSON.stringify(observation)).not.toContain("PRIVATE_PROGRESS_FIXTURE");
      return observation;
    };

    expect(await read()).toMatchObject({ signals: { errors: [], stopVisible: false } }); // Historical error ignored.
    form.selectors['[data-testid="stop-button"]'] = [stop];
    const stopOnly = await read();
    expect(stopOnly?.activity).toBeUndefined(); // Stop alone, no current assistant evidence.
    expect(stopOnly?.signals.stopVisible).toBe(true);
    expect(stopOnly?.assistantBodyObserved).toBeUndefined();
    current.selectors['[data-streaming-response-status]'] = [status];
    expect(await read()).toMatchObject({ activity: "generating", conversation: { partial: true } });
    expect((await read())?.answer).toBeUndefined();
    status.attributes.hidden = "";
    expect((await read())?.activity).toBeUndefined();
    delete status.attributes.hidden;
    form.selectors['[data-testid="stop-button"]'] = [stop, new FixtureElement()];
    expect((await read())?.activity).toBeUndefined(); // Ambiguous controls.
    form.selectors['[data-testid="stop-button"]'] = [stop];
    root.selectors['[data-turn-key]'] = [old, new FixtureElement({ "data-turn-key": "current" }), current];
    expect((await read())?.activity).toBeUndefined(); // Ambiguous keyed turn.
    root.selectors['[data-turn-key]'] = [old, current];
    answer.childNodes = [{ nodeType: 3, textContent: "Visible answer" }];
    current.selectors['[data-markdown-text-style="assistant-message"]'] = [answer];
    expect(await read()).toMatchObject({ activity: "generating", answer: { text: "Visible answer", complete: false } });
    form.selectors['[data-testid="stop-button"]'] = [];
    current.selectors['button[data-testid="copy-turn-action-button"]'] = [copy];
    expect(await read()).toMatchObject({ answer: { text: "Visible answer", complete: true } });
    expect((await read())?.activity).toBeUndefined(); // Historical progress still in DOM.
    delete current.selectors['button[data-testid="copy-turn-action-button"]'];
    delete current.selectors['[data-markdown-text-style="assistant-message"]'];
    current.selectors['[role="alert"]'] = [error];
    expect(await read()).toMatchObject({ activity: "error", signals: { errors: ["PRIVATE_ERROR_FIXTURE"] }, conversation: { partial: true } });
    expect((await read())?.answer).toBeUndefined();
    error.attributes["aria-hidden"] = "true";
    expect((await read())?.activity).toBeUndefined();
    delete error.attributes["aria-hidden"];
    status.contains = node => node === status || node === error;
    expect((await read())?.activity).toBeUndefined(); // An alert in a progress branch is not an error.
  });

  test("visible Stop survives when neither question nor assistant body is readable", async () => {
    const stop = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    const form = new FixtureElement({}, { '[data-testid="stop-button"]': [stop] });
    const composer = new FixtureElement({ contenteditable: "true" }, { form: [form] });
    const root = new FixtureElement({}, { '[data-turn-key]': [], '#prompt-textarea': [composer] });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(root));
    const read = () => driver.readVisibleConversation(128, 8);
    const expected = {
      latest: { pairing: "unconfirmed" as const },
      signals: { stopVisible: true, progress: [], errors: [] },
      conversation: { messages: [], truncated: false, partial: true },
    };
    expect(await read()).toEqual(expected);
    stop.attributes["data-fixture-display"] = "none";
    expect(await read()).toBeNull();
    delete stop.attributes["data-fixture-display"];

    const user = new FixtureElement({ "data-fixture-display": "none" });
    user.childNodes = [{ nodeType: 3, textContent: "HIDDEN_FIXTURE_QUESTION" }];
    const current = new FixtureElement({ "data-turn-key": "current" }, { '[data-user-message-bubble]': [user] });
    root.selectors['[data-turn-key]'] = [current];
    expect(await read()).toEqual({ ...expected, partialReasons: ["presentation_limited"] });
    const oldError = new FixtureElement({ "data-message-error": "" });
    oldError.childNodes = [{ nodeType: 3, textContent: "Historical provider failure" }];
    const old = new FixtureElement({ "data-turn-key": "old" }, { '[data-message-error]': [oldError] });
    root.selectors['[data-turn-key]'] = [old, current];
    const observation = await read();
    expect(observation).toMatchObject(expected);
    expect(observation?.activity).toBeUndefined();
    expect(observation?.answer).toBeUndefined();
    expect(observation?.assistantBodyObserved).toBeUndefined();
    expect(JSON.stringify(observation)).not.toContain("HIDDEN_FIXTURE_QUESTION");
    expect(JSON.stringify(observation)).not.toContain("Historical provider failure");
  });

  test("visible snapshots keep historical completion separate from a new turn and a continuing turn's error", async () => {
    const node = (text: string, attributes: Record<string, string> = {}) => {
      const result = new FixtureElement(attributes);
      result.childNodes = [{ nodeType: 3, textContent: text }];
      return result;
    };
    const oldAnswer = node("Completed earlier answer");
    const user = node("New question");
    const progress = node("PRIVATE_PROGRESS_FIXTURE");
    const answer = node("Current answer");
    const copy = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    const stop = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    const form = new FixtureElement({}, { '[data-testid="stop-button"]': [] });
    const composer = new FixtureElement({ contenteditable: "true" }, { form: [form] });
    const old = new FixtureElement({ "data-turn-key": "old" }, {
      '[data-markdown-text-style="assistant-message"]': [oldAnswer],
      'button[data-testid="copy-turn-action-button"]': [copy],
    });
    const current = new FixtureElement({ "data-turn-key": "current" }, {
      '[data-user-message-bubble]': [user],
    });
    const root = new FixtureElement({}, {
      '[data-turn-key]': [old],
      '#prompt-textarea': [composer],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(root));
    const read = () => driver.readVisibleConversation(128, 8);
    expect(await read()).toMatchObject({ answer: { text: "Completed earlier answer", complete: true }, conversation: { partial: false } });
    root.selectors['[data-turn-key]'] = [old, current];
    expect(await read()).toMatchObject({ latest: { question: { text: "New question" }, pairing: "missing" },
      answer: { text: "Completed earlier answer", complete: true }, conversation: { partial: true } });
    expect((await read())?.latest.answer).toBeUndefined();
    expect((await read())?.assistantBodyObserved).toBe(true); // Historical prose is not attributed to the new question.
    form.selectors['[data-testid="stop-button"]'] = [stop];
    const started = await read();
    expect(started).toMatchObject({ answer: { text: "Completed earlier answer", complete: true }, conversation: { partial: true } });
    expect(started?.activity).toBeUndefined();

    current.selectors['[data-streaming-response-status]'] = [progress];
    const publicLabel = node("Testing the external stop command", { "data-fixture-tag": "BUTTON" });
    const row = new FixtureElement({}, { 'button[aria-expanded]': [publicLabel] });
    progress.selectors['[data-item-anchor]'] = [row];
    const error = node("Message delivery timed out", { "data-message-error": "" });
    current.selectors['[data-message-error]'] = [error];
    const continuing = await read();
    expect(continuing).toMatchObject({ activity: "generating", conversation: { partial: true } });
    expect(continuing?.answer).toBeUndefined();
    expect(continuing?.signals).toEqual({
      stopVisible: true, progress: ["Testing the external stop command"], errors: ["Message delivery timed out"],
    });
    expect(JSON.stringify(continuing)).not.toContain("PRIVATE_PROGRESS_FIXTURE");
    current.selectors['[data-markdown-text-style="assistant-message"]'] = [answer];
    expect(await read()).toMatchObject({ activity: "generating", answer: { text: "Current answer", complete: false } });

    form.selectors['[data-testid="stop-button"]'] = [];
    expect(await read()).toMatchObject({ activity: "error", answer: { text: "Current answer", complete: false } });
    const folded = new FixtureElement({ "data-fixture-tag": "DETAILS" });
    Object.assign(error, { parentElement: folded });
    current.selectors['button[data-testid="copy-turn-action-button"]'] = [copy];
    const settled = await read();
    expect(settled).toMatchObject({ answer: { text: "Current answer", complete: true }, conversation: { partial: false } });
    expect(settled?.activity).toBeUndefined();
    const currentError = node("PRIVATE_VISIBLE_ERROR", { "data-message-error": "" });
    current.selectors['[data-message-error]'] = [error, currentError];
    expect(await read()).toMatchObject({ activity: "error", answer: { text: "Current answer", complete: false } });
  });

  test.each(["same group", "wrong author", "changed group key"] as const)(
    "first canonical Stop witness compares a transient author after it disappears: %s", async scenario => {
    const user = new FixtureElement(); user.innerText = user.textContent = "synthetic request";
    user.selectors['[data-search-result-target]'] = [user];
    const assistant = new FixtureElement(); assistant.textContent = "response";
    const group = new FixtureElement({ "data-turn-key": "provisional" }, { '[data-user-message-bubble]': [user] });
    const send = Object.assign(new FixtureElement({ "data-testid": "send-button" }), { click() {} });
    const form = new FixtureElement({}, { button: [send, new FixtureElement({ "data-testid": "stop-button", type: "submit" }), new FixtureElement({ "aria-label": "Remove queued message", type: "submit" })] });
    const editor = new FixtureElement({ contenteditable: "true" });
    editor.closest = () => form;
    const root = new FixtureElement({}, { '[data-turn-key]': [group], '[data-testid="prompt-textarea"]': [editor] });
    const page = new RendererFixturePage(root);
    page.hitTest = () => send;
    let onMutation!: () => void;
    let disconnected = false;
    Object.assign(page.rendererState, {
      MutationObserver: class {
        constructor(fn: () => void) { onMutation = fn; }
        observe() {}
        disconnect() { disconnected = true; }
      },
      TextEncoder, btoa, setTimeout: () => 1, clearTimeout: () => {},
    });
    const driver = new ChatGptDomSurfaceDriver(page);
    await driver.activateSend("send:composer:primary", undefined, true);
    const accepted = (await driver.observe()).turns[0]!;
    expect(accepted.contentFingerprint).toBe(digest("synthetic request"));
    (page.rendererState.location as URL) = new URL("https://chatgpt.com/c/canonical");
    page.raw.url = "https://chatgpt.com/c/canonical";
    group.attributes["data-turn-key"] = "canonical";
    group.selectors['[data-markdown-text-style="assistant-message"]'] = [assistant];
    if (scenario === "wrong author") user.innerText = user.textContent = "different request";
    onMutation();
    group.selectors['[data-user-message-bubble]'] = [];
    if (scenario === "changed group key") group.attributes["data-turn-key"] = "another-response";
    const stop = await new ChatGptDomSurfaceDriver(page).observe(undefined, accepted);
    expect(stop.canonicalStopPair).toEqual({
      canonicalObservedAt: expect.any(Number), matchedAt: scenario === "same group" ? expect.any(Number) : null,
    });
    expect(stop.turns.some(turn => turn.role === "user")).toBe(false);
    expect(disconnected).toBe(scenario === "same group");
  });
  test.each([false, true])("marker siblings expose only unique public progress, ambiguous=%s", async ambiguous => {
    const label=new FixtureElement({id:'public-label'}); label.innerText='Reviewing changes';
    const button=new FixtureElement({'aria-expanded':'true','aria-labelledby':'public-label'});
    const description=new FixtureElement(); description.childNodes=[{nodeType:3,textContent:'Checking the current patch.'}];
    const shell=new FixtureElement({}, {'button[aria-expanded][aria-labelledby]':[button],'[id]':[label]});
    shell.childNodes=[button,label,description];
    const body=new FixtureElement({'data-markdown-text-style':'assistant-message'}); body.innerText='FINAL_EXCLUDED';
    const group=new FixtureElement({'data-turn-key':'owned'}, {'[data-markdown-text-style="assistant-message"]':[body]});
    const marker=Object.assign(new FixtureElement(),{parentElement:group});
    group.selectors['[data-chatgpt-agent-turn-start]']=[marker];
    group.childNodes=[marker,shell,body,...(ambiguous?[shell]:[])];
    group.contains=node=>node===group||group.childNodes.includes(node as FixtureElement);
    const driver=new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, {'[data-turn-key]':[group]})));
    const turns=(await driver.observe()).turns;
    expect(turns.find(t=>t.role==='assistant')?.publicProgress??[]).toEqual(ambiguous?[]:['Reviewing changes\n\nChecking the current patch.']);
    expect(JSON.stringify(turns.find(t=>t.role==='assistant')?.publicProgress??[])).not.toContain('FINAL_EXCLUDED');
  });
  test.each(['visible','hidden','duplicate','answer','unlinked'])("public status only follows a unique visible linked region inside its owned turn: %s", async mode => {
    const label=new FixtureElement({id:'label'});label.innerText='Thinking';
    const button=new FixtureElement({'aria-expanded':'true','aria-labelledby':'label',...(mode==='unlinked'?{}:{'aria-controls':'details'})});
    const shell=new FixtureElement({}, {'button[aria-expanded][aria-labelledby]':[button],'[id]':[label]});
    shell.childNodes=[button,label];
    const marker=Object.assign(new FixtureElement(),{parentElement:shell});
    const region=new FixtureElement({id:'details',...(mode==='hidden'?{hidden:''}:{}),...(mode==='answer'?{'data-markdown-text-style':'assistant-message'}:{})});
    region.childNodes=[{nodeType:3,textContent:'Visible public status.'}];
    const group=new FixtureElement({'data-turn-key':'owned'}, {'p':[region],'[data-chatgpt-agent-turn-start]':[marker],'[id]':mode==='duplicate'?[region,new FixtureElement({id:'details'})]:[region],
      ...(mode==='answer'?{'[data-markdown-text-style="assistant-message"]':[region]}:{})});
    group.contains=node=>[group,shell,region].includes(node as FixtureElement);
    const driver=new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, {'[data-turn-key]':[group]})));
    const assistant=(await driver.observe()).turns.find(t=>t.role==='assistant');
    const parts=assistant?.publicProgress??[];
    expect(parts).toEqual(mode==='visible'?['Thinking\n\nVisible public status.']:['Thinking']);
    expect(assistant?.progressProbe).toMatchObject({titleCount:1,descriptionCount:mode==='visible'?1:0});
    if(mode==='unlinked')expect(assistant?.progressProbe?.unmappedVisibleProsePresent).toBe(true);
  });
  test("manual consent classifier releases only a current observed card, including warnings, without auto activation", async () => {
    const allow=new FixtureElement({'data-fixture-tag':'BUTTON'});allow.textContent='Allow once';
    const deny=new FixtureElement({'data-fixture-tag':'BUTTON'});deny.textContent='Deny';
    const disclosure=new FixtureElement({'data-fixture-tag':'BUTTON','aria-haspopup':'dialog'});disclosure.textContent='See details';
    const card=new FixtureElement({}, {button:[deny,allow,disclosure]});
    card.textContent=card.innerText='Suspicious Instruction. The tool description prescribes or suppresses the classifier risk label or approval outcome.';
    card.contains=node=>node===allow||node===deny||node===disclosure;
    allow.closest=(selector?:string)=>selector==='button,[role="button"]'?allow:null;
    deny.closest=(selector?:string)=>selector==='button,[role="button"]'?deny:null;
    disclosure.closest=(selector?:string)=>selector==='button,[role="button"]'?disclosure:null;
    const page=new RendererFixturePage(new FixtureElement({}, {'[data-codex-approval-surface="true"]':[card]}));
    const driver=new ChatGptDomSurfaceDriver(page);
    const snapshot=await driver.observe();
    const registry=page.rendererState[Symbol.for('chatgpt-tela.approval-observations.v1')] as {manualInputTarget:(node:unknown)=>boolean};
    expect(registry.manualInputTarget(allow)).toBe(true);
    expect(registry.manualInputTarget(deny)).toBe(true);
    expect(registry.manualInputTarget(disclosure)).toBe(true);
    disclosure.disabled=true;expect(registry.manualInputTarget(disclosure)).toBe(false);disclosure.disabled=false;
    disclosure.attributes['aria-haspopup']='menu';expect(registry.manualInputTarget(disclosure)).toBe(false);
    disclosure.attributes['aria-haspopup']='dialog';
    disclosure.textContent='Unknown action';expect(registry.manualInputTarget(disclosure)).toBe(false);disclosure.textContent='See details';
    expect(registry.manualInputTarget(new FixtureElement())).toBe(false);
    await expect(driver.processApprovalCard('off')).resolves.toMatchObject({status:'none'});
    expect(page.actions).toEqual([]);
    card.textContent='Replaced request';expect(registry.manualInputTarget(allow)).toBe(false);
    await driver.observe();expect(registry.manualInputTarget(allow)).toBe(true);
    allow.disabled=true;expect(registry.manualInputTarget(allow)).toBe(false);
  });
  test("a human approval-options menu preserves input identity only through a uniquely linked visible portal", async () => {
    const deny = new FixtureElement({ 'data-fixture-tag': 'BUTTON' }); deny.textContent = 'Deny';
    const allow = new FixtureElement({ 'data-fixture-tag': 'BUTTON' }); allow.textContent = 'Allow once';
    const disclosure = new FixtureElement({ 'data-fixture-tag': 'BUTTON', 'id': 'approval-trigger',
      'aria-haspopup': 'menu', 'aria-controls': 'approval-options-menu', 'aria-expanded': 'false' });
    disclosure.textContent = 'Approval options';
    const portal = new FixtureElement({ 'id': 'approval-options-menu', 'role': 'menu' });
    const scoped = new FixtureElement({ 'role': 'menuitem' });
    scoped.textContent = 'Allow ChatGPT Tela for this conversation';
    const foreign = new FixtureElement({ 'role': 'menuitem' });
    foreign.textContent = 'Unrelated UI action';
    const card = new FixtureElement({}, { button: [deny, allow, disclosure] });
    card.textContent = 'Owned request: opaque local test data';
    card.contains = value => [deny, allow, disclosure].includes(value as FixtureElement);
    portal.contains = value => value === scoped || value === foreign;
    const controlSelector = 'button,[role="button"]';
    const itemSelector = '[role="menuitem"]';
    disclosure.closest = (selector?: string) => selector === controlSelector ? disclosure : null;
    scoped.closest = (selector?: string) => selector === itemSelector ? scoped : selector === '[role="menu"]' ? portal : null;
    foreign.closest = (selector?: string) => selector === itemSelector ? foreign : selector === '[role="menu"]' ? portal : null;
    const root = new FixtureElement({}, {
      '[data-codex-approval-surface="true"]': [card],
      '[role="menu"]': [portal],
    });
    const page = new RendererFixturePage(root);
    const driver = new ChatGptDomSurfaceDriver(page);
    await driver.observe();
    const registry = page.rendererState[Symbol.for('chatgpt-tela.approval-observations.v1')] as {
      manualInputTarget: (node: unknown) => boolean;
    };
    expect(registry.manualInputTarget(disclosure)).toBe(true);
    expect(registry.manualInputTarget(scoped)).toBe(false); // menu is not opened yet
    disclosure.attributes['aria-expanded'] = 'true';
    expect(registry.manualInputTarget(scoped)).toBe(true);
    expect(registry.manualInputTarget(foreign)).toBe(false);
    portal.attributes['id'] = 'unrelated-menu';
    expect(registry.manualInputTarget(scoped)).toBe(false);
    portal.attributes['id'] = 'approval-options-menu';
    root.selectors['[role="menu"]']!.push(new FixtureElement({ role: 'menu' }));
    expect(registry.manualInputTarget(scoped)).toBe(false);
    root.selectors['[role="menu"]']!.pop();
    scoped.disabled = true;
    expect(registry.manualInputTarget(scoped)).toBe(false);
    scoped.disabled = false;
    card.textContent = 'Replaced request';
    expect(registry.manualInputTarget(scoped)).toBe(false);
    await driver.observe();
    expect(registry.manualInputTarget(scoped)).toBe(true);
    const otherCard = new FixtureElement();
    root.selectors['[data-codex-approval-surface="true"]']!.push(otherCard);
    expect(registry.manualInputTarget(scoped)).toBe(true);
    expect(page.actions).toEqual([]); // Classification is passive; no approvals were dispatched.
  });
  test.each(["ordinary", "provider warning"] as const)(
    "a native-button portal permits human but not unreviewed %s approval", async scenario => {
    const deny = new FixtureElement({ "data-fixture-tag": "BUTTON" }); deny.textContent = "Deny";
    const once = new FixtureElement({ "data-fixture-tag": "BUTTON" }); once.textContent = "Allow once";
    const disclosure = new FixtureElement({ "data-fixture-tag": "BUTTON", "aria-haspopup": "menu",
      "aria-controls": "linked-approval", "aria-expanded": "true" });
    disclosure.textContent = "Approval options";
    const scoped = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    scoped.textContent = "Allow ChatGPT Tela for this conversation";
    const foreign = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    foreign.textContent = "Approve unrelated workflow";
    const menu = new FixtureElement({ role: "menu", id: "linked-approval" }, {
      button: [scoped, foreign],
    });
    menu.contains = value => value === scoped || value === foreign;
    const card = new FixtureElement({}, { button: [deny, once, disclosure] });
    card.textContent = scenario === "provider warning"
      ? "Suspicious Instruction: private fixture warning requires human review"
      : "Fixture-owned read-only task";
    card.contains = value => [deny, once, disclosure].includes(value as FixtureElement);
    for (const item of [scoped, foreign]) item.closest = (selector?: string) =>
      selector === "button,[role=\"button\"]" ? item : selector === '[role="menu"]' ? menu : null;
    const root = new FixtureElement({}, {
      '[data-codex-approval-surface="true"]': [card], '[role="menu"]': [menu],
    });
    const page = new RendererFixturePage(root);
    const driver = new ChatGptDomSurfaceDriver(page);
    const observed = await driver.observe();
    if (scenario === "provider warning") {
      expect(await driver.processApprovalCard("off"))
        .toMatchObject({ status: "none", reason: "disabled" });
    }
    const registry = page.rendererState[Symbol.for("chatgpt-tela.approval-observations.v1")] as {
      manualInputTarget(node: unknown): boolean;
    };
    expect(registry.manualInputTarget(scoped)).toBe(true);
    expect(registry.manualInputTarget(foreign)).toBe(false);
    scoped.disabled = true; expect(registry.manualInputTarget(scoped)).toBe(false);
    scoped.disabled = false;
    disclosure.attributes["aria-expanded"] = "false";
    expect(registry.manualInputTarget(scoped)).toBe(false);
    disclosure.attributes["aria-expanded"] = "true";
    menu.attributes.id = "unlinked-menu";
    expect(registry.manualInputTarget(scoped)).toBe(false);
    menu.attributes.id = "linked-approval";
    root.selectors['[role="menu"]']!.push(new FixtureElement({ role: "menu" }));
    expect(registry.manualInputTarget(scoped)).toBe(false);
    root.selectors['[role="menu"]']!.pop();
    card.textContent = "Request replaced";
    expect(registry.manualInputTarget(scoped)).toBe(false);
    expect(page.actions).toEqual([]);
  });
  test("exact composer focus for trusted synthetic typing never changes or submits a draft", async () => {
    const page = new FakePage();
    const driver = new ChatGptDomSurfaceDriver(page);
    const original = structuredClone(page.raw);
    await driver.focusComposer("composer:primary");
    expect(page.raw).toEqual(original);
    expect(page.actions).toEqual([]);
    await expect(driver.focusComposer("not-a-composer")).rejects.toThrow("not uniquely addressable");
    expect(page.raw).toEqual(original);
  });
  test("question identity survives fold, visibility and action-label changes; author edits still change proof", async () => {
    const author = new FixtureElement(); author.textContent = "First line\nSecond line";
    const user = new FixtureElement({}, { '[data-search-result-target]': [author] });
    user.innerText = "First line Show more";
    const group = new FixtureElement({ 'data-turn-key': 'owned' }, { '[data-user-message-bubble]': [user] });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const initial = (await driver.observe()).turns[0]!;
    user.innerText = "First line\nSecond line Show less Copy Edit";
    author.attributes['data-fixture-display'] = 'none';
    expect((await driver.observe()).turns[0]!.contentFingerprint).toBe(initial.contentFingerprint);
    author.textContent = "Different question";
    expect((await driver.observe()).turns[0]!.contentFingerprint).not.toBe(initial.contentFingerprint);
    user.selectors['[data-search-result-target]'] = [];
    expect((await driver.observe()).turns[0]!).toMatchObject({ userPayloadReason: 'author_root_missing' });
    expect((await driver.observe()).turns[0]!.contentFingerprint).toBeUndefined();
    user.selectors['[data-search-result-target]'] = [author, new FixtureElement()];
    expect((await driver.observe()).turns[0]!.contentFingerprint).toBeUndefined();
    expect((await driver.observe()).turns[0]!.userPayloadStructure).toEqual({ rootCount: 2, nestedRoots: false });
  });
  test.each(["DevSpace", "Tela Remote (Fixture-MacBook-Pro-14-M5)"])("plain sent connector author proves full conversation ownership: %s", async name => {
    const prompt = "'하나'라고만 답해줘.";
    const body = new FixtureElement({ "data-search-result-target": "" });
    const outer = new FixtureElement();
    const middle = new FixtureElement({ class: "user-message" });
    const payload = new FixtureElement({ "data-selected-text-overlay-target": "", dir: "auto",
      "data-markdown-text-tone": "user", class: "whitespace-pre-wrap", style: "" });
    body.childNodes = [outer]; outer.childNodes = [middle]; middle.childNodes = [payload];
    const user = new FixtureElement({ "data-message-author-role": "user" }, { "[data-search-result-target]": [body] });
    const group = new FixtureElement({ "data-turn-key": "canonical" }, {
      '[data-message-author-role="user"]': [user],
      "[data-content-search-turn-key]": [new FixtureElement({ "data-content-search-turn-key": "logical-user" })],
    });
    const page = new RendererFixturePage(new FixtureElement({ "data-page-load-id": "rendered-document" }, { "[data-turn-key]": [group] }));
    const id = "99999999-1111-2222-3333-444444444444";
    page.raw.url = "https://chatgpt.com/c/" + id;
    const driver = new ChatGptDomSurfaceDriver(page);
    const observe = async (text: string) => {
      payload.childNodes = [{ nodeType: 3, textContent: text }];
      const snapshot = await driver.observe(undefined, undefined, [prompt]);
      const observed = snapshot.turns.find(turn => turn.role === "user")!;
      expect(observed.contentFingerprint).toBe(digest(text));
      return { ...snapshot, turns: [observed, { key: "assistant:canonical", role: "assistant" as const,
        parentUserTurnKey: observed.key, ...(observed.lineageAnchor ? { lineageAnchor: observed.lineageAnchor } : {}), phase: "complete" as const, text: "하나" }] };
    };
    const directory = mkdtempSync(join(tmpdir(), "tela-connector-author-"));
    const account = "a".repeat(64), at = new Date().toISOString();
    const archive = new FileTranscriptArchive({ directory });
    const proof = { conversationId: id, questionFingerprint: digest(prompt), spacedFingerprint: digest(spacedAuthorText(prompt)),
      connectorBodyFingerprint: digest(connectorAuthorText(name + prompt)), connectorNameLength: name.length, connectorQuestionLength: prompt.length,
      baselineComplete: true, baselineUserKeys: [], baselineLineageAnchors: [] };
    try {
      const record = archive.save({ session: { id: "created", providerId: "chatgpt", mode: "chat", profileSlot: 1,
        kind: "saved", ownership: "created", status: "ready", accountFingerprint: account, conversationId: id, createdAt: at, updatedAt: at },
        turns: [{ id: "first", sessionId: "created", status: "completed", submissionState: "submitted", prompt, answer: "하나",
          createdAt: at, updatedAt: at, completedAt: at, chatGptRecovery: proof }] });
      const snapshot = await observe(name + " " + prompt);
      expect(inspectChatGptConversationDetail(record, snapshot, account)).toEqual({ state: "owned" });
      expect(reconcileChatGptSnapshot(snapshot, proof)).toMatchObject({ state: "adopted" });
      for (const form of [name + prompt + "\n", "\u200b" + name + prompt, "@" + name + prompt]) {
        const variant = await observe(form);
        expect(inspectChatGptConversationDetail(record, variant, account)).toEqual({ state: "owned" });
        expect(reconcileChatGptSnapshot(variant, proof)).toMatchObject({ state: "adopted" });
      }
      const restored = new FileTranscriptArchive({ directory }).read(record.session.id)!;
      expect(inspectChatGptConversationDetail(restored, snapshot, account)).toEqual({ state: "owned" });
      const { connectorBodyFingerprint: _connector, connectorNameLength: _nameLength, connectorQuestionLength: _questionLength, ...legacyFields } = proof;
      const legacy = { ...legacyFields, connectorSpacedFingerprint: digest(spacedAuthorText("@" + name + prompt)) };
      const oldAuthor = { turnId: "first", questionFingerprint: legacy.questionFingerprint,
        spacedFingerprint: legacy.spacedFingerprint, connectorSpacedFingerprint: legacy.connectorSpacedFingerprint };
      const legacyRecord = { ...record, turns: [{ ...record.turns[0]!, chatGptRecovery: legacy }],
        session: { ...record.session, ownershipReceipt: { ...record.session.ownershipReceipt!, authors: [oldAuthor] } } };
      // Simulate the exact previous on-disk format, without a migration or save-time regeneration.
      const file = join(directory, readdirSync(directory).find(name => name.startsWith("transcript_"))!);
      for (const invalid of [
        { ...record, turns: [{ ...record.turns[0]!, chatGptRecovery: { ...proof, connectorBodyFingerprint: "invalid" } }] },
        { ...record, session: { ...record.session, ownershipReceipt: { ...record.session.ownershipReceipt!,
          authors: [{ ...record.session.ownershipReceipt!.authors[0]!, connectorBodyFingerprint: "invalid" }] } } },
      ]) {
        writeFileSync(file, JSON.stringify(invalid));
        expect(() => new FileTranscriptArchive({ directory }).read(record.session.id)).toThrow();
      }
      writeFileSync(file, JSON.stringify(legacyRecord));
      const old = new FileTranscriptArchive({ directory }).read(record.session.id)!;
      expect(old.turns[0]!.chatGptRecovery).toEqual(legacy);
      expect(old.session.ownershipReceipt?.authors).toEqual([oldAuthor]);
      expect(inspectChatGptConversationDetail(old, snapshot, account)).toMatchObject({ state: "unproven", reason: "author_mismatch" });
      expect(inspectChatGptConversationDetail(old, await observe("@" + name + prompt), account)).toMatchObject({ state: "unproven", reason: "author_mismatch" });
      // Without any selected connector, a literal mention is not author proof either.
      const plain = { ...legacyFields };
      expect(reconcileChatGptSnapshot(snapshot, plain)).toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });
      expect(reconcileChatGptSnapshot(await observe("@" + name + prompt), plain)).toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });
      expect(inspectChatGptConversationDetail(record, await observe("\u200bOther " + prompt), account)).toMatchObject({
        state: "unproven", reason: "author_mismatch", authorDiagnostic: {
          author_first_kind: "format", author_space_count: 2, author_format_count: 1,
          author_body_length: ("\u200bOther " + prompt).length,
          author_expected_name_length: name.length, author_expected_question_length: prompt.length, author_question_suffix: true,
        },
      });
      expect(reconcileChatGptSnapshot(await observe("@" + name + prompt), legacy)).toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });
      expect(inspectChatGptConversationDetail(record, await observe("@" + name + prompt.replace(" 답해줘", "\n  답해줘")), account))
        .toEqual({ state: "owned" });
      for (const text of ["@" + name + prompt + " extra", "@" + name + prompt.slice(0, -1),
        "@Other" + prompt, "extra" + name + prompt, "@@" + name + prompt, "@" + name + prompt.replace("하나", "둘")]) {
        const other = await observe(text);
        expect(inspectChatGptConversationDetail(record, other, account)).toMatchObject({ state: "unproven", reason: "author_mismatch" });
        expect(reconcileChatGptSnapshot(other, proof)).toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  test("folded rich Markdown and an owned connector chip preserve full author comparison for read-only recovery", async () => {
    const line = "## 작업 범위\n- **원문**과 `코드`를 보존\n- 결과: 알림 없음\n";
    const prompt = line.repeat(62); // Over 3 KB; the visible preview is deliberately short.
    const node = (tag: string, ...children: (FixtureElement | string)[]) => {
      const element = new FixtureElement({ "data-fixture-tag": tag });
      element.childNodes = children.map(child => typeof child === "string" ? { nodeType: 3, textContent: child } : child);
      return element;
    };
    const chip = node("SPAN", "DevSpace");
    chip.attributes["app-mention-path"] = "app://synthetic-connector";
    chip.attributes["app-mention-display-name"] = "DevSpace";
    chip.attributes.contenteditable = "false";
    const body = node("DIV", chip, " ", ...Array.from({ length: 62 }, () => [
      node("H2", "작업 범위"),
      node("UL", node("LI", node("STRONG", "원문"), "과 ", node("CODE", "코드"), "를 보존"),
        node("LI", "결과: 알림 없음")),
    ]).flat());
    body.attributes["data-fixture-display"] = "none";
    body.selectors['[app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]'] = [chip];
    const user = new FixtureElement({ "data-message-author-role": "user" }, {
      '[data-markdown-text-style="user-message"]': [body],
    });
    user.innerText = "작업 범위… Show more Copy Edit";
    const answer = node("DIV", "완료");
    const logical = new FixtureElement({ "data-content-search-turn-key": "unique-logical-turn" });
    const group = new FixtureElement({ "data-turn-key": "canonical" }, {
      '[data-message-author-role="user"]': [user], '[data-content-search-turn-key]': [logical],
      '[data-markdown-text-style="assistant-message"]': [answer],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const root = new FixtureElement({ "data-page-load-id": "rendered-document" }, { '[data-turn-key]': [group] });
    const page = new RendererFixturePage(root);
    const id = "99999999-1111-2222-3333-444444444444";
    page.raw.url = "https://chatgpt.com/c/" + id;
    const driver = new ChatGptDomSurfaceDriver(page);
    const snapshot = await driver.observe();
    const observed = snapshot.turns.find(turn => turn.role === "user")!;
    const proof = { questionFingerprint: digest(prompt), presentationFingerprint: digest(comparableAuthorText(prompt)) };
    expect(observed.contentFingerprint).not.toBe(proof.questionFingerprint);
    expect(observed.lineageAnchor).toBeDefined();
    expect(matchChatGptAuthor(observed, proof)).toBe("presentation");
    expect(JSON.stringify(snapshot)).not.toContain(prompt);
    const recovery = { ...proof, baselineUserKeys: [], baselineLineageAnchors: [], baselineComplete: true, conversationId: id };
    expect(reconcileChatGptSnapshot(snapshot, recovery)).toMatchObject({ state: "adopted", user: { key: observed.key } });

    // An actual edit to one part of the body must not be mistaken for a fold or Markdown rendering.
    const second = body.childNodes.find(child => child instanceof FixtureElement && child.tagName === "UL") as FixtureElement;
    (second.childNodes[1] as FixtureElement).childNodes = [{ nodeType: 3, textContent: "결과: 다른 사용자 메시지" }];
    const foreign = await driver.observe();
    expect(matchChatGptAuthor(foreign.turns.find(turn => turn.role === "user"), proof)).toBeUndefined();
    expect(reconcileChatGptSnapshot(foreign, recovery)).toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });
  });
  test("serialized renderer separates unequal nested alternatives from proven author identity", async () => {
    const outer = new FixtureElement(), inner = new FixtureElement();
    outer.textContent = inner.textContent = "Full author text\n한글 😀";
    outer.contains = node => node === outer || node === inner;
    const user = new FixtureElement({}, { '[data-search-result-target]': [inner] });
    const anchor = new FixtureElement({ 'data-content-search-turn-key': 'logical-owned' });
    const group = new FixtureElement({ 'data-turn-key': 'owned' }, { '[data-user-message-bubble]': [user], '[data-content-search-turn-key]': [anchor] });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({ 'data-page-load-id': 'document-owned' }, { '[data-turn-key]': [group] })));
    const original = (await driver.observe()).turns[0]!.contentFingerprint;
    expect(original).toBeDefined();
    user.selectors['[data-search-result-target]'] = [inner, outer];
    user.innerText = "folded preview Show more Copy Edit";
    expect((await driver.observe()).turns[0]!).toMatchObject({ contentFingerprint: original,
      userPayloadStructure: { rootCount: 2, nestedRoots: true, equivalentRoots: true } });
    outer.textContent += " Edit";
    const divergent = (await driver.observe()).turns[0]!;
    expect(divergent.contentFingerprint).toBeUndefined();
    expect(divergent.userPayloadStructure).toMatchObject({ rootCount: 2, nestedRoots: true, equivalentRoots: false });
    expect(divergent.candidateFingerprints).toContain(original!);
    expect(divergent.candidateFingerprints).toHaveLength(2);
    expect(authorFingerprint(divergent, original!)).toBe(original!);
    expect(authorFingerprint(divergent, "foreign-expected")).toBeUndefined();
    outer.textContent = inner.textContent = "Edited author text";
    expect((await driver.observe()).turns[0]!.contentFingerprint).not.toBe(original);
  });
  test("actual renderer separates exact plain-body receipt proof from Markdown escaping", async () => {
    const receipt = "TELA_CONTEXT_ACK ctxr_" + "a".repeat(32);
    const body = new FixtureElement({ 'data-markdown-text-style': 'assistant-message' });
    body.innerText = receipt; body.textContent = receipt;
    body.childNodes = [{ nodeType: 3, textContent: receipt }];
    const copy = new FixtureElement();
    const group = new FixtureElement({ 'data-turn-key': 'synthetic-receipt' }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      'button[data-testid="copy-turn-action-button"]': [copy],
    });
    const page = new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] }));
    const observation = (await new ChatGptDomSurfaceDriver(page).observe()).turns[0]!;
    expect(observation.phase).toBe("complete");
    expect(observation.text).toBe(receipt.replaceAll("_", "\\_"));
    expect(observation.plainBodyText).toBe(receipt);
    expect(observation.plainBodyFingerprint).toBe(digest(receipt));
    expect(observation.bodyProof?.digest).toBeDefined();
    expect(observation.contentFingerprint).toBeUndefined();
  });
  test("user-owned Copy message cannot finish an assistant still rendering JSON", async () => {
    const body = new FixtureElement({ 'data-markdown-text-style': 'assistant-message' });
    body.textContent = '{"summary":"unfinished';
    const userCopy = new FixtureElement();
    userCopy.closest = selector => selector?.includes('[class~="group/user-message"]')
      ? new FixtureElement({ class: 'group/user-message' }) : null;
    const assistantCopy = new FixtureElement();
    const group = new FixtureElement({ 'data-turn-key': 'streaming-json' }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      '.turn-action-controls button': [userCopy],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(
      new FixtureElement({}, { '[data-turn-key]': [group] }),
    ));
    const pending = (await driver.observe()).turns[0]!;
    expect(pending.phase).toBe('thinking');
    expect(pending.completionProbe).toMatchObject({ bodyPresent: true, candidateCount: 1,
      visibleCandidateCount: 1, eligibleCandidateCount: 0, visibleEligibleCount: 0 });
    group.selectors['button[data-testid="copy-turn-action-button"]'] = [assistantCopy];
    body.textContent = '{"summary":"finished"}';
    const settled = (await driver.observe()).turns[0]!;
    expect(settled.phase).toBe('complete');
    expect(settled.completionProbe).toMatchObject({ bodyPresent: true, visibleEligibleCount: 1 });
    expect(settled.plainBodyText).toBe('{"summary":"finished"}');
  });

  test("answer structure diagnostics identify selected DOM roots without author text", async () => {
    const first = new FixtureElement({ 'data-markdown-text-style': 'assistant-message' });
    first.textContent = 'Status prose';
    const final = new FixtureElement({ 'data-markdown-text-style': 'assistant-message' });
    final.textContent = 'Sensitive fixture answer';
    const block = new FixtureElement({ 'data-fixture-tag': 'P' });
    final.selectors['p'] = [block];
    const status = new FixtureElement();
    status.contains = node => node === first || node === status;
    const group = new FixtureElement({ 'data-turn-key': 'structure' }, {
      '[data-markdown-text-style="assistant-message"]': [first, final],
      '[data-streaming-response-status]': [status],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const before = (await driver.observe()).turns[0]!;
    const originalRevision = (await driver.observe()).revision;
    expect(before.bodyStructure).toMatchObject({ source: 'markdown_message', rootCandidateCount: 2,
      selectedRootIndex: 1, selectedRootVisible: true, blockCount: 1, visibleBlockCount: 1 });
    expect(JSON.stringify(before.bodyStructure)).not.toContain('Sensitive fixture answer');
    block.attributes['data-fixture-display'] = 'none';
    const after = (await driver.observe()).turns[0]!;
    expect(after.bodyStructure?.blockFingerprint).not.toBe(before.bodyStructure?.blockFingerprint);
    expect(after.bodyStructure?.visibleBlockCount).toBe(0);
    expect((await driver.observe()).revision).toBe(originalRevision);
  });

  test("Stop diagnostic change alone preserves product revision and body proof", async () => {
    const page = new FakePage();
    page.raw.turns = [{ key: 'assistant:fixed', role: 'assistant', phase: 'complete',
      text: 'Fixture answer', bodyProof: { version: 1, value: '[["text","Fixture answer"]]' },
      progressProbe: { titleCount: 0, descriptionCount: 0, failureStopVisible: false } }];
    const driver = new ChatGptDomSurfaceDriver(page);
    const before = await driver.observe();
    (page.raw.turns[0]!.progressProbe as { failureStopVisible: boolean }).failureStopVisible = true;
    const after = await driver.observe();
    expect(after.turns[0]?.progressProbe?.stopVisible).toBe(true);
    expect(after.turns[0]?.bodyProof).toEqual(before.turns[0]?.bodyProof);
    expect(after.revision).toBe(before.revision);
  });

  test("machine JSON uses literal body text instead of layout line breaks", async () => {
    const wire = JSON.stringify({ type: "tela_context_checkpoint_v1", summary: "one two" });
    const body = new FixtureElement();
    body.textContent = wire;
    body.innerText = wire.replace("one two", "one\ntwo");
    body.childNodes = [{ nodeType: 3, textContent: wire }];
    const group = new FixtureElement({ 'data-turn-key': 'checkpoint' }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const answer = (await driver.observe()).turns[0]!;
    expect(() => JSON.parse(body.innerText)).toThrow();
    expect(JSON.parse(answer.plainBodyText!)).toEqual(JSON.parse(wire));
  });

  test("a sole code block preserves JSON escapes and excludes copy chrome", async () => {
    const wire = JSON.stringify({ summary: String.raw`literal \( and \path with "quotes"` });
    const code = new FixtureElement({ 'data-fixture-tag': 'CODE' });
    Object.assign(code, { classList: ['language-json'] });
    code.textContent = wire;
    const pre = new FixtureElement({ 'data-fixture-tag': 'PRE' }, { code: [code] });
    pre.textContent = 'json Copy code' + wire;
    const body = new FixtureElement(); body.childNodes = [pre]; body.textContent = pre.textContent;
    const group = new FixtureElement({ 'data-turn-key': 'literal-code' }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    expect((await driver.observe()).turns[0]!.plainBodyText).toBe(wire);
    body.childNodes.push({ nodeType: 3, textContent: 'surrounding prose' });
    expect((await driver.observe()).turns[0]!.plainBodyText).toBe(body.textContent);
  });

  test("a sole rendered DIV code block excludes its language and copy controls", async () => {
    const wire = JSON.stringify({ type: "tela_context_checkpoint_v1", operation: "owned", sourceDigest: "source", summary: String.raw`line\npath \\name` });
    const code = new FixtureElement({ 'data-fixture-tag': 'CODE' });
    code.textContent = wire;
    Object.assign(code, { classList: ['language-json'] });
    const pre = new FixtureElement({ 'data-fixture-tag': 'PRE' }, { code: [code] });
    const block = new FixtureElement({ 'data-fixture-tag': 'DIV', 'data-code-block': 'true', 'data-markdown-copy': 'code-block' }, { code: [code] });
    block.childNodes = [new FixtureElement({ 'data-fixture-tag': 'DIV', 'data-markdown-copy': 'exclude' }), pre];
    block.textContent = 'JSON Copy code' + wire;
    const body = new FixtureElement(); body.childNodes = [block]; body.textContent = block.textContent;
    const group = new FixtureElement({ 'data-turn-key': 'rendered-code' }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const first = (await driver.observe()).turns[0]!;
    expect(first.plainBodyText).toBe(wire);
    expect(JSON.parse(first.plainBodyText!)).toEqual(JSON.parse(wire));
    expect((await driver.observe()).turns[0]!.plainBodyText).toBe(wire);
  });

  test("nested sole PRE excludes a sibling language label from the checkpoint JSON", async () => {
    const wire = JSON.stringify({ type: 'tela_context_checkpoint_v1', summary: String.raw`path \\folder` });
    const code = new FixtureElement({ 'data-fixture-tag': 'CODE' }); code.textContent = wire;
    Object.assign(code, { classList: ['language-json'] });
    const pre = new FixtureElement({ 'data-fixture-tag': 'PRE' }, { code: [code] });
    pre.childNodes = [code]; pre.textContent = wire;
    const chrome = new FixtureElement(); chrome.textContent = 'JSON'; chrome.childNodes = [{ nodeType: 3, textContent: 'JSON' }];
    const block = new FixtureElement({ 'data-code-block': 'true' }, { code: [code] });
    block.childNodes = [chrome, pre]; block.textContent = 'JSON' + wire;
    const wrapper = new FixtureElement(); wrapper.childNodes = [block]; wrapper.textContent = block.textContent;
    const body = new FixtureElement({}, { pre: [pre] });
    body.childNodes = [wrapper]; body.textContent = wrapper.textContent;
    const group = new FixtureElement({ 'data-turn-key': 'nested-language' }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    expect((await driver.observe()).turns[0]!.plainBodyText).toBe(wire);
    // Authored prose inside the same wrapper must never be dropped as code chrome.
    wrapper.childNodes.push({ nodeType: 3, textContent: 'explanation' });
    body.textContent = wrapper.textContent = 'JSON' + wire + 'explanation';
    expect((await driver.observe()).turns[0]!.plainBodyText).toBe(body.textContent);
  });

  test("retained answer ignores link icon hydration but preserves destination and author changes", async () => {
    const icon = new FixtureElement({ 'data-fixture-tag': 'IMG', src: '/placeholder' });
    const graphic = new FixtureElement({ 'data-fixture-tag': 'SVG' });
    const label = { nodeType: 3, textContent: 'Reference' };
    const link = new FixtureElement({ 'data-fixture-tag': 'A', href: 'https://example.com/one' });
    link.childNodes = [graphic, icon, label];
    const body = new FixtureElement(); body.childNodes = [link];
    const group = new FixtureElement({ 'data-turn-key': 'prior' }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const before = (await driver.observe()).turns[0]!;
    link.childNodes = [icon, label]; icon.attributes.src = '/loaded';
    expect((await driver.observe()).turns[0]!.bodyProof).toEqual(before.bodyProof);
    link.attributes.href = 'https://example.com/two';
    expect((await driver.observe()).turns[0]!.bodyProof).not.toEqual(before.bodyProof);
    link.attributes.href = 'https://example.com/one'; label.textContent = 'Changed author text';
    expect((await driver.observe()).turns[0]!.bodyProof).not.toEqual(before.bodyProof);
  });

  test("retained body digest ignores paragraph wrapping while detecting code and link edits", async () => {
    const prose = { nodeType: 3, textContent: "An unchanged answer." };
    const code = new FixtureElement({ 'data-fixture-tag': 'CODE' });
    Object.assign(code, { classList: [] });
    code.childNodes = [{ nodeType: 3, textContent: 'return `ok`;' }];
    code.textContent = 'return `ok`;';
    const pre = new FixtureElement({ 'data-fixture-tag': 'PRE' });
    pre.childNodes = [code];
    pre.querySelector = (selector: string) => selector === 'code' ? code : null;
    const link = new FixtureElement({ 'data-fixture-tag': 'A', href: 'https://example.com/original' });
    link.childNodes = [{ nodeType: 3, textContent: 'Reference' }];
    const paragraph = new FixtureElement({ 'data-fixture-tag': 'P' });
    paragraph.childNodes = [prose];
    const body = new FixtureElement(); body.childNodes = [paragraph, pre, link];
    const group = new FixtureElement({ 'data-turn-key': 'retained' }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const before = (await driver.observe()).turns[0]!.bodyProof?.digest;
    const wrapper = new FixtureElement({ 'data-fixture-tag': 'DIV' });
    wrapper.childNodes = [{ nodeType: 3, textContent: "An unchanged\nanswer." }];
    body.childNodes = [wrapper, pre, link];
    expect((await driver.observe()).turns[0]!.bodyProof?.digest).toBe(before);
    code.childNodes = [{ nodeType: 3, textContent: 'return `changed`;' }];
    code.textContent = 'return `changed`;';
    expect((await driver.observe()).turns[0]!.bodyProof?.digest).not.toBe(before);
    code.childNodes = [{ nodeType: 3, textContent: 'return `ok`;' }];
    code.textContent = 'return `ok`;';
    link.attributes.href = 'https://example.com/different';
    expect((await driver.observe()).turns[0]!.bodyProof?.digest).not.toBe(before);
  });

  test("logical document/turn identity survives optimistic-key replacement and an unrendered user", async () => {
    const anchor = new FixtureElement({ 'data-content-search-turn-key': 'synthetic-logical-turn' });
    const user = new FixtureElement(); user.innerText = 'synthetic request';
    const group = new FixtureElement({ 'data-turn-key': 'optimistic-renderer-key' }, {
      '[data-content-search-turn-key]': [anchor], '[data-user-message-bubble]': [user],
    });
    const document = new FixtureElement({ 'data-page-load-id': 'synthetic-document' }, {
      '[data-turn-key]': [group], '[data-content-search-turn-key]': [anchor],
    });
    group.contains = node => node === group || group.querySelectorAll('[data-content-search-turn-key]').includes(node as FixtureElement);
    const page = new RendererFixturePage(document);
    const accepted = (await new ChatGptDomSurfaceDriver(page).observe()).turns[0]!;
    const driver = new ChatGptDomSurfaceDriver(page);
    expect(accepted.lineageAnchor).toBeDefined();
    group.attributes['data-turn-key'] = 'synthetic-logical-turn';
    group.selectors['[data-user-message-bubble]'] = [];
    const body = new FixtureElement(); body.innerText = 'synthetic answer';
    group.selectors['[data-markdown-text-style="assistant-message"]'] = [body];
    group.selectors['button[data-testid="copy-turn-action-button"]'] = [new FixtureElement()];
    const observed = await driver.observe();
    const final = observed.turns[0]!;
    expect(final).toMatchObject({ role: 'assistant', phase: 'complete', parentUserTurnKey: accepted.key,
      lineageAnchor: accepted.lineageAnchor, text: 'synthetic answer' });
    expect(observed.stopLineageProbe).toBeUndefined();
    const probed = await driver.observe(undefined, accepted);
    expect(probed.revision).toBe(observed.revision);
    expect(probed.stopLineageProbe).toEqual({
      accepted_anchor_present: true, document_key_present: true, document_key_matches: true,
      renderer_turn_key_matches: false, logical_turn_key_matches: true,
      accepted_logical_key_present_in_dom: true, accepted_logical_key_in_assistant_group: true,
    });
    document.attributes['data-page-load-id'] = 'replacement-document';
    const replaced = await driver.observe(undefined, accepted);
    const replacement = replaced.turns[0]!;
    expect(replacement.lineageAnchor).not.toBe(accepted.lineageAnchor);
    expect(replacement.parentUserTurnKey).not.toBe(accepted.key);
    expect(replaced.stopLineageProbe).toMatchObject({ document_key_matches: false, logical_turn_key_matches: true });

    const moved = new FixtureElement({ 'data-content-search-turn-key': 'replacement-logical-turn' });
    document.attributes['data-page-load-id'] = 'synthetic-document';
    document.selectors['[data-content-search-turn-key]'] = [anchor, moved];
    group.selectors['[data-content-search-turn-key]'] = [moved];
    expect((await driver.waitForChange(probed.revision, undefined, accepted)).stopLineageProbe).toMatchObject({
      document_key_matches: true, logical_turn_key_matches: false,
      accepted_logical_key_present_in_dom: true, accepted_logical_key_in_assistant_group: false,
    });
  });

  test.each(['duplicate', 'nested', 'multiple-anchors', 'no-document'] as const)(
    "unproven logical anchor is not promoted: %s", async mode => {
      const anchor = new FixtureElement({ 'data-content-search-turn-key': 'synthetic-logical-turn' });
      const group = new FixtureElement({ 'data-turn-key': 'renderer-key' }, {
        '[data-content-search-turn-key]': [anchor], '[data-user-message-bubble]': [new FixtureElement()],
      });
      const other = new FixtureElement({ 'data-turn-key': 'other-renderer-key' }, {
        '[data-content-search-turn-key]': [anchor], '[data-user-message-bubble]': [new FixtureElement()],
      });
      if (mode === 'nested') group.selectors['[data-turn-key]'] = [other];
      if (mode === 'multiple-anchors') group.selectors['[data-content-search-turn-key]'] = [anchor,
        new FixtureElement({ 'data-content-search-turn-key': 'other-logical-turn' })];
      const document = new FixtureElement(mode === 'no-document' ? {} : { 'data-page-load-id': 'synthetic-document' }, {
        '[data-turn-key]': mode === 'duplicate' ? [group, other] : [group],
      });
      const turns = (await new ChatGptDomSurfaceDriver(new RendererFixturePage(document)).observe()).turns;
      expect(turns.every(turn => turn.lineageAnchor === undefined)).toBe(true);
      expect(turns[0]?.key).toBe('user:renderer-key');
    },
  );
  test.each(["valid", "duplicate-marker", "answer-in-shell", "foreign-label"])("agent status shell requires unique owned accessible title (%s)", async variant => {
    const label = new FixtureElement({ id: 'public-label' }); label.innerText = "Checking the source";
    const button = new FixtureElement({ 'aria-expanded': 'false', 'aria-labelledby': variant === "foreign-label" ? 'outside' : 'public-label' });
    const description = new FixtureElement(); description.childNodes = [{ nodeType: 3, textContent: 'Reading the submitted context.' }];
    const authored = new FixtureElement({ 'data-content-search-unit-key': 'final:assistant' });
    const shell = new FixtureElement({}, { 'button[aria-expanded][aria-labelledby]': [button], '[id]': [label],
      ...(variant === 'answer-in-shell' ? { '[data-content-search-unit-key]': [authored] } : {}) });
    shell.childNodes = [button, label, description, ...(variant === 'answer-in-shell' ? [authored] : [])];
    const marker = Object.assign(new FixtureElement(), { parentElement: shell });
    const group = new FixtureElement({ 'data-turn-key': 'synthetic-agent' }, {
      '[data-chatgpt-agent-turn-start]': variant === 'duplicate-marker' ? [marker, new FixtureElement()] : [marker],
    });
    group.contains = node => node === shell;
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const result = await driver.observe();
    expect(result.turns[0]?.publicProgress ?? []).toEqual(variant === 'valid'
      ? ['Checking the source\n\nReading the submitted context.'] : []);
  });
  test("actual renderer reads only visible description inside the owned public progress row", async () => {
    const title = new FixtureElement({ 'data-fixture-tag': 'BUTTON' });
    title.innerText = "Checking records";
    const description = new FixtureElement();
    description.childNodes = [{ nodeType: 3, textContent: "Reading the current execution record." }];
    const hidden = new FixtureElement({ 'hidden': '' });
    hidden.childNodes = [{ nodeType: 3, textContent: "HIDDEN_CONTENT" }];
    const control = new FixtureElement({ 'data-fixture-tag': 'BUTTON' });
    control.childNodes = [{ nodeType: 3, textContent: "CONTROL_CONTENT" }];
    const row = new FixtureElement({}, { 'button[aria-expanded]': [title] });
    row.childNodes = [title, description, hidden, control];
    const progress = new FixtureElement({}, { '[data-item-anchor]': [row] });
    const body = new FixtureElement(); body.innerText = "FINAL_CONTENT";
    const group = new FixtureElement({ 'data-turn-key': 'synthetic-public-progress' }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      '[data-streaming-response-status]': [progress],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const result = await driver.observe();
    expect(result.turns[0]?.publicProgress).toEqual(["Checking records\n\nReading the current execution record."]);
    expect(result.turns[0]?.publicProgress?.join()).not.toMatch(/HIDDEN_CONTENT|CONTROL_CONTENT|FINAL_CONTENT/);
  });
  test("failure diagnostics survive more than 32 progress transitions and deduplicate unchanged reads", async () => {
    const page = new FakePage();
    const driver = new ChatGptDomSurfaceDriver(page);
    const rows: Array<Record<string, unknown>> = [];
    const stop = observeDiagnosticEvents(row => { rows.push(row); });
    try {
      for (let index = 0; index < 35; index++) {
        page.raw.turns = [{ key: "assistant:owned", role: "assistant", phase: "thinking",
          progressProbe: { containerPresent: true, containerVisible: true, markerCount: index } }];
        await driver.observe();
      }
      page.raw.turns = [{ key: "assistant:owned", role: "assistant", phase: "failed",
        progressProbe: { containerPresent: true, containerVisible: true, failureSource: "alert",
          failureCandidateCount: 1, failureEligibleCount: 1 } }];
      await withDiagnosticContext({ scope_fingerprint: "a".repeat(24), turn_fingerprint: "b".repeat(24),
        operation_fingerprint: "c".repeat(24) }, () => driver.observe());
      await driver.observe();
      const failures = rows.filter(row => row.stage === "web_provider_failure_observed");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ scope_fingerprint: "a".repeat(24), turn_fingerprint: "b".repeat(24),
        operation_fingerprint: "c".repeat(24), assistant_fingerprint: diagnosticFingerprint("assistant:owned") });
      expect(rows.filter(row => row.stage === "web_public_progress_extraction")).toHaveLength(36);
    } finally { stop?.(); }
  });
  test.each(["control-hidden", "label-hidden", "foreign-label", "valid"])("progress probe distinguishes the rejected boundary without exposing prose (%s)", async mode => {
    const scratch = mkdtempSync(join(tmpdir(), "tela-progress-boundary-"));
    const file = join(scratch, "events.jsonl");
    const prior = process.env.TELA_DIAGNOSTIC_FILE;
    process.env.TELA_DIAGNOSTIC_FILE = file;
    try {
      const label = new FixtureElement({ id: "private-label" }); label.innerText = "PRIVATE_PROGRESS";
      const button = new FixtureElement({ "aria-expanded": "false", "aria-labelledby": mode === "foreign-label" ? "foreign" : "private-label" });
      if (mode === "control-hidden") button.getClientRects = () => [];
      if (mode === "label-hidden") label.getClientRects = () => [];
      const shell = new FixtureElement({}, { "button[aria-expanded][aria-labelledby]": [button], "[id]": [label] });
      shell.childNodes = [button, label];
      const marker = Object.assign(new FixtureElement(), { parentElement: shell });
      const group = new FixtureElement({ "data-turn-key": "private-response" }, { "[data-chatgpt-agent-turn-start]": [marker] });
      group.contains = node => node === shell;
      const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { "[data-turn-key]": [group] })));
      const first = await driver.observe();
      await driver.observe();
      label.innerText = "PRIVATE_CHANGED_TEXT";
      await driver.observe();
      const log = readFileSync(file, "utf8");
      const rows = log.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.stage === "web_public_progress_extraction");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ assistant_phase: "thinking", progress_container_visible: true,
        progress_control_count: 1, progress_visible_control_count: mode === "control-hidden" ? 0 : 1,
        progress_local_label_count: mode === "control-hidden" || mode === "foreign-label" ? 0 : 1,
        progress_visible_label_count: mode === "valid" ? 1 : 0,
        progress_title_count: mode === "valid" ? 1 : 0 });
      expect(first.turns[0]?.publicProgress?.length ?? 0).toBe(mode === "valid" ? 1 : 0);
      expect(log).not.toMatch(/PRIVATE_|private-label|private-response|foreign/);
    } finally {
      if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
      else process.env.TELA_DIAGNOSTIC_FILE = prior;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
  test.each(["contents", "none", "opacity-zero", "no-box"])("container layout distinguishes rendered contents from hidden and boxless blocks (%s)", async mode => {
    const scratch = mkdtempSync(join(tmpdir(), "tela-layout-probe-"));
    const file = join(scratch, "events.jsonl"), prior = process.env.TELA_DIAGNOSTIC_FILE;
    process.env.TELA_DIAGNOSTIC_FILE = file;
    try {
      const label = new FixtureElement({ id: "private-layout-label" }); label.innerText = "PRIVATE_TITLE";
      const control = new FixtureElement({ "aria-expanded": "false", "aria-labelledby": "private-layout-label" });
      const shell = new FixtureElement({ "data-fixture-display": mode === "contents" || mode === "none" ? mode : "block",
        "data-fixture-opacity": mode === "opacity-zero" ? "0" : "1" }, {
        'button[aria-expanded][aria-labelledby]': [control], '[id]': [label],
      });
      shell.getClientRects = () => [];
      shell.childNodes = [control, label];
      const marker = Object.assign(new FixtureElement(), { parentElement: shell });
      const group = new FixtureElement({ 'data-turn-key': 'private-layout-turn' }, { '[data-chatgpt-agent-turn-start]': [marker] });
      group.contains = node => node === shell;
      const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
      const snapshot = await driver.observe(); await driver.observe();
      expect(snapshot.turns[0]?.publicProgress ?? []).toEqual(mode === "contents" ? ["PRIVATE_TITLE"] : []);
      const log = readFileSync(file, "utf8");
      const rows = log.trim().split("\n").map(line => JSON.parse(line)).filter(row => row.stage === "web_public_progress_extraction");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ progress_container_visible: mode === "contents", progress_container_has_rects: false,
        progress_container_display: mode === "contents" || mode === "none" ? mode : "other",
        progress_container_opacity_zero: mode === "opacity-zero", progress_owned_control_count: 1,
        progress_owned_visible_control_count: 1, progress_owned_local_label_count: 1, progress_owned_visible_label_count: 1 });
      expect(log).not.toMatch(/PRIVATE_TITLE|private-layout/);
    } finally {
      if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
      else process.env.TELA_DIAGNOSTIC_FILE = prior;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
  test.each(["visible", "hidden", "aria-hidden", "none", "opacity-zero", "visibility-hidden"])("contents progress preserves descriptions but excludes hidden ancestors (%s)", async mode => {
    const outer = new FixtureElement({ ...(mode === "hidden" ? { hidden: "" } : {}),
      ...(mode === "aria-hidden" ? { "aria-hidden": "true" } : {}),
      ...(mode === "none" ? { "data-fixture-display": "none" } : {}),
      ...(mode === "opacity-zero" ? { "data-fixture-opacity": "0" } : {}),
      ...(mode === "visibility-hidden" ? { "data-fixture-visibility": "hidden" } : {}) });
    const title = new FixtureElement({ id: "label" }); title.innerText = "Public title"; title.childNodes = [{ nodeType: 3, textContent: "Public title" }];
    const control = new FixtureElement({ "aria-expanded": "false", "aria-labelledby": "label" });
    const body = new FixtureElement({ "data-fixture-display": "contents" }); body.getClientRects = () => [];
    const paragraph = new FixtureElement(); paragraph.childNodes = [{ nodeType: 3, textContent: "Public description" }];
    const secret = new FixtureElement({ "aria-hidden": "true" }); secret.childNodes = [{ nodeType: 3, textContent: "HIDDEN_DESCRIPTION" }];
    body.childNodes = [paragraph, secret];
    const shell = new FixtureElement({ "data-fixture-display": "contents" }, { 'button[aria-expanded][aria-labelledby]': [control], '[id]': [title] });
    shell.getClientRects = () => []; shell.childNodes = [control, title, body];
    Object.assign(shell, { parentElement: outer });
    for (const child of shell.children) Object.assign(child, { parentElement: shell });
    for (const child of body.children) Object.assign(child, { parentElement: body });
    const marker = Object.assign(new FixtureElement({ hidden: "" }), { parentElement: shell });
    const group = new FixtureElement({ 'data-turn-key': 'fixture' }, { '[data-chatgpt-agent-turn-start]': [marker] });
    group.contains = node => node === shell;
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const result = await driver.observe();
    expect(result.turns[0]?.publicProgress ?? []).toEqual(mode === "visible" ? ["Public title\n\nPublic description"] : []);
    expect(JSON.stringify(result.turns)).not.toContain("HIDDEN_DESCRIPTION");
  });
  test.each([false, true])("settled progress extraction reports title coverage=%s once without prose", async titlePresent => {
    const scratch = mkdtempSync(join(tmpdir(), "tela-progress-extraction-"));
    const file = join(scratch, "events.jsonl");
    const prior = process.env.TELA_DIAGNOSTIC_FILE;
    process.env.TELA_DIAGNOSTIC_FILE = file;
    try {
      const title = new FixtureElement(); title.innerText = "PRIVATE_VISIBLE_PROGRESS";
      const anchor = new FixtureElement({}, titlePresent ? { 'button[aria-expanded]': [title] } : {});
      anchor.innerText = "PRIVATE_VISIBLE_EXPLANATION";
      const progress = new FixtureElement({}, { '[data-item-anchor]': [anchor] });
      const body = new FixtureElement(); body.innerText = "PRIVATE_FINAL";
      const group = new FixtureElement({ 'data-turn-key': 'synthetic-response' }, {
        '[data-markdown-text-style="assistant-message"]': [body],
        '[data-streaming-response-status]': [progress],
        'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
      });
      const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
      const first = await driver.observe();
      const second = await driver.observe();
      expect(second.revision).toBe(first.revision);
      expect(first.turns[0]?.publicProgress?.length ?? 0).toBe(titlePresent ? 1 : 0);
      const log = readFileSync(file, "utf8");
      const rows = log.trim().split("\n").map(line => JSON.parse(line))
        .filter(row => row.stage === "web_public_progress_extraction");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ progress_container_present: true, progress_anchor_count: 1,
        progress_title_count: titlePresent ? 1 : 0, public_progress_part_count: titlePresent ? 1 : 0 });
      expect(log).not.toMatch(/PRIVATE_|synthetic-response/);
    } finally {
      if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
      else process.env.TELA_DIAGNOSTIC_FILE = prior;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
  test.each(["surface_read", "approval_read", "snapshot_projection"] as const)(
    "observation failure records only the fixed %s boundary", async phase => {
      const scratch = mkdtempSync(join(tmpdir(), "tela-observation-diagnostic-"));
      const file = join(scratch, "events.jsonl");
      const prior = process.env.TELA_DIAGNOSTIC_FILE;
      process.env.TELA_DIAGNOSTIC_FILE = file;
      const page = new FakePage();
      const original = page.evaluate.bind(page);
      const injected = new TypeError("SYNTHETIC_PRIVATE_EVIDENCE");
      page.evaluate = async <Argument, Result>(source: string, argument: Argument): Promise<Result> => {
        const surfaceRead = source.includes("function observeChatGptSurface(");
        if ((phase === "surface_read" && surfaceRead)
          || (phase === "approval_read" && source.includes("const cards ="))) throw injected;
        if (phase === "snapshot_projection" && surfaceRead) return { ...page.raw, turns: null } as Result;
        return original<Argument, Result>(source, argument);
      };
      try {
        const pending = new ChatGptDomSurfaceDriver(page).observe();
        if (phase === "snapshot_projection") await expect(pending).rejects.toBeInstanceOf(TypeError);
        else await expect(pending).rejects.toBe(injected);
        const raw = readFileSync(file, "utf8");
        expect(raw).not.toContain("SYNTHETIC_PRIVATE_EVIDENCE");
        expect(JSON.parse(raw.trim())).toMatchObject({ stage: "web_dom_observation_failed", phase, reason_class: "type_error" });
      } finally {
        if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
        else process.env.TELA_DIAGNOSTIC_FILE = prior;
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );
  test("recognizes a body-only assistant in its keyed turn and does not complete progress text", async () => {
    const body = new FixtureElement(); body.innerText = "synthetic progress";
    const user = new FixtureElement(); user.innerText = "synthetic request";
    const group = new FixtureElement({ "data-turn-key": "t1" }, {
      '[data-user-message-bubble]': [user],
      '[data-markdown-text-style="assistant-message"]': [body],
    });
    const page = new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] }));
    const driver = new ChatGptDomSurfaceDriver(page);
    const progress = await driver.observe();
    expect(progress.turns.map(row => row.role)).toEqual(["user", "assistant"]);
    expect(progress.turns[1]).toMatchObject({ key: "assistant:t1", parentUserTurnKey: "user:t1", phase: "thinking" });
    expect(progress.turns[1]?.text).toBe("synthetic progress");
    group.selectors['button[data-testid="copy-turn-action-button"]'] = [new FixtureElement()];
    const completed = await driver.observe();
    expect(completed.turns[1]).toMatchObject({ phase: "complete", text: "synthetic progress" });
    expect(completed.revision).not.toBe(progress.revision);
  });

  test("renderer observation defers animated/fallback/busy ellipsis placeholders but completes short and settled authored ellipsis answers", async () => {
    const user = new FixtureElement(); user.innerText = "question";
    const copyButton = new FixtureElement();
    const animatedBody = new FixtureElement({ "data-markdown-animated": "true" });
    animatedBody.innerText = "...";
    const group = new FixtureElement({ "data-turn-key": "t-ellipsis" }, {
      '[data-user-message-bubble]': [user],
      '[data-markdown-text-style="assistant-message"]': [animatedBody],
      'button[data-testid="copy-turn-action-button"]': [copyButton],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));

    // Animated "..." stays non-complete.
    expect((await driver.observe()).turns[1]).toMatchObject({ phase: "thinking", text: "..." });

    // Normal short answer ("예") completes even if data-markdown-animated is still present.
    animatedBody.innerText = "예";
    expect((await driver.observe()).turns[1]).toMatchObject({ phase: "complete", text: "예" });

    // Active aria-busy keeps turn in streaming.
    animatedBody.innerText = "partial";
    animatedBody.attributes["aria-busy"] = "true";
    expect((await driver.observe()).turns[1]).toMatchObject({ phase: "streaming", text: "partial" });
    delete animatedBody.attributes["aria-busy"];

    // Genuine settled authored "..." (no data-markdown-animated, no aria-busy) completes immediately.
    animatedBody.innerText = "...";
    delete animatedBody.attributes["data-markdown-animated"];
    expect((await driver.observe()).turns[1]).toMatchObject({ phase: "complete", text: "..." });

    // Role-fallback "..." without an authored markdown body stays non-complete.
    const fallbackShell = new FixtureElement();
    fallbackShell.innerText = "...";
    group.selectors['[data-markdown-text-style="assistant-message"]'] = [];
    group.selectors['[data-conversation-role="assistant"]'] = [fallbackShell];
    expect((await driver.observe()).turns[1]).toMatchObject({ phase: "thinking", text: "..." });
    fallbackShell.innerText = "   ";
    expect((await driver.observe()).turns[1]).toMatchObject({ phase: "thinking" });
  });

  test("generic user markdown cannot become an assistant", async () => {
    const group = new FixtureElement({ "data-turn-key": "t1" }, {
      '[data-user-message-bubble]': [new FixtureElement()], '.markdown': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    expect((await driver.observe()).turns.map(row => row.role)).toEqual(["user"]);
  });

  test.each(["provider", "provider-with-body", "provider-with-progress", "user-content", "assistant-content", "hidden", "progress", "active-progress", "approval-card", "approval-and-provider"])(
    "a failed fetch alert without an assistant body is scoped to its own provider turn (%s)", async variant => {
      const alert = new FixtureElement({ role: "alert", ...(variant === "hidden" ? { "data-fixture-display": "none" } : {}) });
      alert.innerText = variant.startsWith("approval") ? "Allow ChatGPT to use ChatGPT Tela?" : "Failed to fetch";
      const approval = new FixtureElement({ "data-codex-approval-surface": "true" });
      approval.contains = node => node === approval || node === alert;
      const providerAlert = new FixtureElement({ role: "alert" }); providerAlert.innerText = "Failed to fetch";
      const user = new FixtureElement();
      if (variant === "user-content") user.contains = node => node === user || node === alert;
      const progress = new FixtureElement();
      if (variant === "progress") progress.contains = node => node === progress || node === alert;
      const body = new FixtureElement();
      if (variant === "assistant-content") body.contains = node => node === body || node === alert;
      const group = new FixtureElement({ "data-turn-key": "failed-fetch" }, {
        '[data-user-message-bubble]': [user], '[role="alert"]': variant === "approval-and-provider" ? [alert, providerAlert] : [alert],
        ...(variant.startsWith("approval") ? { '[data-codex-approval-surface="true"]': [approval] } : {}),
        ...(["progress", "provider-with-progress", "approval-card", "approval-and-provider"].includes(variant) ? { '[data-streaming-response-status]': [progress] } : {}),
        ...(["assistant-content", "provider-with-body", "approval-card", "approval-and-provider"].includes(variant) ? { '[data-markdown-text-style="assistant-message"]': [body] } : {}),
      });
      const form = new FixtureElement({}, { '[data-testid="stop-button"]': [new FixtureElement()] });
      const composer = new FixtureElement({ contenteditable: "true" }, { form: [form] });
      const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, {
        '[data-turn-key]': [group],
        ...(variant === "active-progress" ? { '#prompt-textarea': [composer] } : {}),
      })));
      const observation = await driver.observe();
      const assistant = observation.turns.find(turn => turn.role === "assistant");
      if (variant.startsWith("provider") || variant === "approval-and-provider") {
        expect(assistant).toMatchObject({ parentUserTurnKey: "user:failed-fetch", phase: "failed", failureDetail: "Failed to fetch" });
      } else {
        expect(assistant?.phase).not.toBe("failed");
      }
    },
  );

  test("an alert inside a different authored answer branch cannot fail a completed turn", async () => {
    const finalBody = new FixtureElement(); finalBody.textContent = "synthetic completed answer";
    const alternateBody = new FixtureElement();
    const authoredAlert = new FixtureElement({ role: "alert" });
    authoredAlert.innerText = "synthetic quoted alert";
    alternateBody.contains = node => node === alternateBody || node === authoredAlert;
    const independentAlert = new FixtureElement({ role: "alert" });
    independentAlert.innerText = "Failed to fetch";
    const group = new FixtureElement({ "data-turn-key": "same-turn-branches" }, {
      '[data-user-message-bubble]': [new FixtureElement()],
      '[data-markdown-text-style="assistant-message"]': [finalBody, alternateBody],
      '[role="alert"]': [authoredAlert],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, {
      '[data-turn-key]': [group],
    })));
    expect((await driver.observe()).turns.find(item => item.role === "assistant")).toMatchObject({
      phase: "complete",
    });
    group.selectors['[role="alert"]'] = [authoredAlert, independentAlert];
    expect((await driver.observe()).turns.find(item => item.role === "assistant")).toMatchObject({
      phase: "failed", failureDetail: "Failed to fetch",
    });
  });

  test("an alert inside alternate user authored content cannot fail the assistant", async () => {
    const authoredUser = new FixtureElement({ "data-conversation-role": "user" });
    const alert = new FixtureElement({ role: "alert" }); alert.innerText = "quoted warning";
    authoredUser.contains = node => node === authoredUser || node === alert;
    const group = new FixtureElement({ "data-turn-key": "user-authored" }, {
      '[data-user-message-bubble]': [new FixtureElement()],
      '[data-conversation-role="user"]': [authoredUser],
      '[role="alert"]': [alert],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, {
      '[data-turn-key]': [group],
    })));
    expect((await driver.observe()).turns.some(turn => turn.role === "assistant" && turn.phase === "failed")).toBe(false);
  });

  test("retained assistant body survives hidden action controls during a follow-up", async () => {
    const body = new FixtureElement(); body.innerText = "synthetic committed answer";
    const copy = new FixtureElement();
    const group = new FixtureElement({ "data-turn-key": "prior" }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      'button[data-testid="copy-turn-action-button"]': [copy],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, {
      '[data-turn-key]': [group],
    })));
    const before = await driver.observe();
    expect(before.turns[0]).toMatchObject({ phase: "complete", text: "synthetic committed answer" });
    copy.attributes['data-fixture-opacity'] = '0';
    const after = await driver.observe();
    expect(after.turns[0]?.phase).not.toBe("complete");
    expect(after.turns[0]?.text).toBe(before.turns[0]?.text);
  });

  test("owned answer identity survives CSS visibility but rejects changed author content", async () => {
    const paragraph = new FixtureElement();
    const author = { nodeType: 3, textContent: "Exact retained author content" };
    paragraph.childNodes = [author];
    const body = new FixtureElement(); body.childNodes = [paragraph];
    const group = new FixtureElement({ "data-turn-key": "prior" }, {
      '[data-markdown-text-style="assistant-message"]': [body],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] })));
    const before = (await driver.observe()).turns[0]!;
    paragraph.attributes["data-fixture-display"] = "none";
    const hidden = (await driver.observe()).turns[0]!;
    expect(hidden.text).not.toBe(before.text);
    expect(hidden.bodyProof?.digest).toBe(before.bodyProof?.digest);
    author.textContent = "Changed author content";
    expect((await driver.observe()).turns[0]!.bodyProof?.digest).not.toBe(before.bodyProof?.digest);
  });

  test.each(["marked", "dialog", "nested", "warning wrapper", "foreign heading", "duplicate choice", "disabled"])(
    "candidate discovery and exact execution tolerate structure changes: %s", async scenario => {
    const heading = new FixtureElement(); heading.textContent = scenario === "foreign heading" ? "Other connector" : "ChatGPT Tela";
    const deny = new FixtureElement(); deny.textContent = "Deny";
    const allow = new FixtureElement(); allow.textContent = scenario === "dialog" ? "Allow" : "Allow once";
    if (scenario === "disabled") allow.disabled = true;
    const extra = new FixtureElement(); extra.textContent = "Copy details";
    const duplicate = new FixtureElement(); duplicate.textContent = allow.textContent;
    const card = new FixtureElement({}, {button:[deny,allow,extra,...(scenario === "duplicate choice" ? [duplicate] : [])],h2:[heading]});
    const wrapper = new FixtureElement({ role: "dialog" }, {button:[deny,allow],h2:[heading]});
    wrapper.contains = node => node === card || node === wrapper;
    if (scenario === "warning wrapper") wrapper.textContent = "Suspicious Instruction";
    const root = new FixtureElement({}, {
      ...(scenario === "dialog" || scenario === "foreign heading" ? {} : {'[data-codex-approval-surface="true"]':[card]}),
      ...(scenario === "marked" || scenario === "duplicate choice" || scenario === "disabled" ? {} : {'[role="dialog"]':[scenario === "nested" || scenario === "warning wrapper" ? wrapper : card]}),
    });
    const page = new RendererFixturePage(root); page.hitTest = () => allow;
    let clicks = 0; page.pointerClick = async () => { clicks++; };
    const driver = new ChatGptDomSurfaceDriver(page);
    const result = await driver.processApprovalCard("full_access");
    const eligible = ["marked", "dialog", "nested", "warning wrapper", "foreign heading"].includes(scenario);
    expect(result.status).toBe(eligible ? "dispatched" : "none");
    expect(clicks).toBe(eligible ? 1 : 0);
  });

  test.each(["stopped", "Korean stop", "delayed stop", "still running", "foreign", "edited before dispatch", "occluded", "disabled",
    "unmounted author", "anchor changed before dispatch", "input changed before dispatch"])(
    "owned public Stop dispatch is one-shot with observed outcome: %s", async scenario => {
    const user = new FixtureElement(); user.innerText = user.textContent = "Owned test request";
    user.selectors['[data-search-result-target]'] = [user];
    const answer = new FixtureElement(); answer.textContent = "Working";
    const group = new FixtureElement({'data-turn-key':'owned'}, {
      '[data-user-message-bubble]':[user], '[data-markdown-text-style="assistant-message"]':[answer],
    });
    const stop = new FixtureElement(); stop.textContent = "Stop"; stop.disabled = scenario === "disabled";
    const stopSelector = scenario === "Korean stop" ? 'button[aria-label="중지"]' : '[data-testid="stop-button"]';
    const form = new FixtureElement({}, { [stopSelector]: [stop] });
    const composer = new FixtureElement({'contenteditable':'true'});
    composer.closest = selector => selector?.startsWith('form') ? form : null;
    const root = new FixtureElement({}, {'[data-turn-key]':[group], '[data-testid="prompt-textarea"]':[composer]});
    const page = new RendererFixturePage(root); page.hitTest = () => scenario === "occluded" ? root : stop;
    let clicks = 0;
    const unmounted = ["unmounted author", "anchor changed before dispatch", "input changed before dispatch"].includes(scenario);
    if (unmounted) {
      root.attributes['data-page-load-id'] = 'same-document';
      group.selectors['[data-content-search-turn-key]'] = [new FixtureElement({'data-content-search-turn-key': 'accepted-turn'})];
    }
    const settles = scenario === "stopped" || scenario === "Korean stop" || scenario === "unmounted author";
    page.pointerClick = async () => {
      clicks++;
      if (settles) form.selectors[stopSelector] = [];
      if (scenario === "delayed stop") page.mutations.push(() => { form.selectors[stopSelector] = []; });
    };
    let scopeOwned = true;
    if (["edited before dispatch", "anchor changed before dispatch", "input changed before dispatch"].includes(scenario)) {
      const evaluate = page.evaluate.bind(page);
      page.evaluate = async (source, argument) => {
        if (source.includes("const snapshot =")) {
          if (scenario === "edited before dispatch") user.textContent = "Changed request with identical turn keys";
          if (scenario === "anchor changed before dispatch") root.attributes['data-page-load-id'] = 'replacement-document';
          if (scenario === "input changed before dispatch") scopeOwned = false;
        }
        return evaluate(source, argument);
      };
    }
    const driver = new ChatGptDomSurfaceDriver(page);
    if (scenario === "Korean stop") {
      expect((await driver.observe()).turns.find(turn => turn.role === "assistant")?.phase).toBe("streaming");
    }
    const observed = await driver.observe();
    const assistant = observed.turns.find(turn => turn.role === "assistant")!;
    const target = { url: observed.url, assistantKey: scenario === "foreign" ? "assistant:foreign" : assistant.key,
      userTurnKey: assistant.parentUserTurnKey! };
    const expected = unmounted
      ? { ...target, lineageAnchor: assistant.lineageAnchor!, scopeStillOwned: () => scopeOwned }
      : { ...target, userFingerprint: createHash("sha256").update("Owned test request").digest("base64url") };
    if (unmounted) {
      expect(assistant.lineageAnchor).toBeDefined();
      group.selectors['[data-user-message-bubble]'] = [];
    }
    const dispatchExpected = settles || scenario === "delayed stop" || scenario === "still running";
    const dispatches: string[] = [];
    const stopObserving = observeDiagnosticEvents(row => {
      if (row.stage === "web_stop_click_dispatched") dispatches.push(row.stage);
    });
    try {
      const result = await driver.stopGeneration(expected, scenario === "delayed stop" ? new AbortController().signal : undefined);
      expect(result.status).toBe(settles || scenario === "delayed stop" ? "stopped" : scenario === "still running" ? "stop_sent"
        : scenario === "foreign" || scenario.endsWith("before dispatch") ? "ownership_changed" : "unavailable");
      expect(clicks).toBe(dispatchExpected ? 1 : 0);
      await driver.stopGeneration(expected);
      expect(clicks).toBe(dispatchExpected ? 1 : 0);
      expect(dispatches).toHaveLength(dispatchExpected ? 1 : 0);
    } finally { stopObserving?.(); }
  });

  test("multiple pending cards remain visible after input and independently settle on removal", async () => {
    const callbacks = new Map<FixtureElement, (event: { isTrusted: boolean }) => void>();
    const makeCard = () => {
      const deny = new FixtureElement(); deny.textContent = "Deny";
      const allow = new FixtureElement(); allow.textContent = "Allow once";
      Object.assign(allow, {
        addEventListener: (_name: string, callback: (event: { isTrusted: boolean }) => void) => callbacks.set(allow, callback),
        removeEventListener: () => callbacks.delete(allow),
      });
      const card = new FixtureElement({}, { button: [deny, allow] });
      card.contains = node => node === deny || node === allow || node === card;
      return { card, allow };
    };
    const first = makeCard(), second = makeCard();
    const settled = new FixtureElement();
    const root = new FixtureElement({}, { '[data-codex-approval-surface="true"]': [settled, first.card, second.card] });
    const page = new RendererFixturePage(root);
    let target = first.allow;
    page.hitTest = () => target;
    const clicks: FixtureElement[] = [];
    page.pointerClick = async () => { clicks.push(target); callbacks.get(target)?.({ isTrusted: true }); };
    const driver = new ChatGptDomSurfaceDriver(page);
    const before = await driver.observe();
    expect(before.approval).toMatchObject({ cardCount: 2, allowOnceCount: 1 });
    expect(before.approvalCards).toHaveLength(2);
    expect(before.approvalCards?.[1]?.revisionFingerprint).not.toBe(before.approvalCards?.[0]?.revisionFingerprint);
    expect(typeof before.approval?.cardFingerprint).toBe("string");
    expect(await driver.processApprovalCard("off")).toMatchObject({ status: "none", reason: "disabled" });
    expect(clicks).toHaveLength(0);
    expect(await driver.processApprovalCard("full_access")).toMatchObject({ status: "dispatched" });
    target = second.allow;
    const next = await driver.observe();
    expect(next.approval).toMatchObject({ cardCount: 2, inputReceived: true });
    expect(next.approvalCards?.[1]?.cardFingerprint).toBe(before.approvalCards?.[1]?.cardFingerprint);
    expect(next.approvalInputReceipt?.cardFingerprint).toBe(before.approval?.cardFingerprint);
    expect(await driver.processApprovalCard("full_access")).toMatchObject({ status: "none", reason: "already_activated" });
    const secondProof = next.approvalCards?.[1];
    if (!secondProof?.cardFingerprint) throw Error("second card proof missing");
    expect(await driver.processApprovalCard("full_access", undefined, 0, {
      cardFingerprint: secondProof.cardFingerprint, revisionFingerprint: secondProof.revisionFingerprint, index: 1,
    })).toMatchObject({ status: "dispatched" });
    expect(clicks).toEqual([first.allow, second.allow]);
    expect((await driver.observe()).approval).toMatchObject({ cardCount: 2 });
    root.selectors['[data-codex-approval-surface="true"]'] = [];
    expect((await driver.observe()).approval).toBeUndefined();
  });
  test("an exact second-card proof activates that card while an older first card remains", async () => {
    const makeCard = () => {
      const deny = new FixtureElement(); deny.textContent = "Deny";
      const allow = new FixtureElement(); allow.textContent = "Allow once";
      const card = new FixtureElement({}, { button: [deny, allow] });
      card.contains = node => node === card || node === deny || node === allow;
      return { card, allow };
    };
    const old = makeCard(), current = makeCard();
    const root = new FixtureElement({}, { '[data-codex-approval-surface="true"]': [old.card, current.card] });
    const page = new RendererFixturePage(root);
    page.hitTest = () => current.allow;
    const clicks: { x: number; y: number }[] = [];
    page.pointerClick = async point => { clicks.push(point); };
    const driver = new ChatGptDomSurfaceDriver(page);
    const seen = await driver.observe();
    const second = seen.approvalCards?.[1];
    if (!second?.cardFingerprint) throw Error("missing second-card identity");
    const result = await driver.processApprovalCard("full_access", undefined, 0, {
      cardFingerprint: second.cardFingerprint, revisionFingerprint: second.revisionFingerprint, index: 1,
    });
    expect(result.status).toBe("dispatched");
    expect(clicks).toHaveLength(1);
  });
  test("generic Allow remains eligible when an unrelated options button is present", async () => {
    const buttons = ["Deny", "Allow", "Approval options"].map(label => {
      const button = new FixtureElement(); button.innerText = label; return button;
    });
    const card = new FixtureElement({}, { button: buttons });
    const page = new RendererFixturePage(new FixtureElement({}, {
      '[data-codex-approval-surface="true"]': [card],
    }));
    page.hitTest = () => buttons[1]!;
    let clicks = 0; page.pointerClick = async () => { clicks++; };
    const driver = new ChatGptDomSurfaceDriver(page);
    const observed = await driver.observe();
    expect(observed.approval).toMatchObject({ cardCount: 1, denyCount: 1, allowCount: 1, allowOnceCount: 0, unknownCount: 1 });
    expect(await driver.processApprovalCard("full_access")).toMatchObject({ status: "dispatched", reason: "allow" });
    expect(clicks).toBe(1);
  });
  test.each([
    ["English", "See details", "Deny", "Allow once", "Approval options"],
    ["한국어", "자세히 보기", "거부", "한 번만 허용", "승인 옵션"],
    ["English visible shortcut", "See details", "Deny Esc", "Allow once ⏎", "Approval options"],
    ["한국어 visible shortcut", "자세히 보기", "거부Esc", "한 번만 허용⏎", "승인 옵션"],
  ])("%s one-shot approval excludes hidden keyboard hints and explicit disclosures", async (_, detailsLabel, denyLabel, onceLabel, optionsLabel) => {
    const control = (label: string, hint: string) => {
      const button = new FixtureElement();
      const text = new FixtureElement(); text.textContent = label;
      const shortcut = new FixtureElement({ "aria-hidden": "true" }); shortcut.textContent = hint;
      button.childNodes = [text, shortcut];
      button.textContent = label + hint;
      return button;
    };
    const details = new FixtureElement({ "aria-haspopup": "dialog" }); details.textContent = detailsLabel;
    const options = new FixtureElement({ "aria-label": optionsLabel, "aria-haspopup": "menu" });
    const card = new FixtureElement({}, { button: [details, control(denyLabel!, "Esc"), control(onceLabel!, "⏎"), options] });
    const page = new RendererFixturePage(new FixtureElement({}, {
      '[data-codex-approval-surface="true"]': [card],
    }));
    page.hitTest = () => card.selectors.button![2];
    let clicks = 0;
    page.pointerClick = async () => { clicks++; };
    const driver = new ChatGptDomSurfaceDriver(page);
    expect((await driver.observe()).approval).toMatchObject({ denyCount: 1, allowOnceCount: 1, unknownCount: 0 });
    expect((await driver.processApprovalCard("full_access")).status).toBe("dispatched");
    const unknown = new FixtureElement(); unknown.textContent = "Synthetic new decision";
    card.selectors.button!.push(unknown);
    expect((await driver.observe()).approval?.unknownCount).toBe(1);
    expect((await driver.processApprovalCard("full_access")).status).toBe("none");
    expect(clicks).toBe(1);
  });
  test("explicit conversation-only consent is preferred over once when user opts in, without selecting Always allow", async () => {
    const deny = new FixtureElement(); deny.textContent = "Deny";
    const once = new FixtureElement(); once.textContent = "Allow once";
    const scoped = new FixtureElement(); scoped.textContent = "Allow for this conversation";
    once.getBoundingClientRect = () => ({ left: 10, top: 10, width: 20, height: 20 });
    scoped.getBoundingClientRect = () => ({ left: 60, top: 10, width: 20, height: 20 });
    const card = new FixtureElement({}, { button: [deny, once, scoped] });
    const page = new RendererFixturePage(new FixtureElement({}, {
      '[data-codex-approval-surface="true"]': [card],
    }));
    page.hitTest = () => scoped;
    const clicks: { x: number; y: number }[] = [];
    page.pointerClick = async point => { clicks.push(point); };
    const driver = new ChatGptDomSurfaceDriver(page);
    expect((await driver.observe()).approval).toMatchObject({
      denyCount: 1, allowOnceCount: 1, allowConversationCount: 1,
      unknownCount: 0,
    });
    expect(await driver.processApprovalCard("full_access")).toMatchObject({
      status: "dispatched", reason: "allow_conversation",
    });
    expect(clicks).toEqual([{ x: 70, y: 20 }]);
  });
  test.each([
    ["verified", "allow_conversation", 2],
    ["verified native buttons", "allow_conversation", 2],
    ["labelled-by portal", "allow_conversation", 2],
    ["once-only menu", "allow_once", 2],
    ["button menuitem", "allow_conversation", 2],
    ["security warning", "allow_conversation", 2],
    ["replaced card", "options_unverified", 1],
    ["unlinked portal", "options_unverified", 1],
    ["ambiguous portals", "options_unverified", 1],
    ["menu warning", "allow_conversation", 2],
    ["persistent alternative", "allow_conversation", 2],
  ] as const)("automatic options disclosure rejects unsafe states: %s", async (scenario, outcome, expectedClicks) => {
    const deny = new FixtureElement(); deny.textContent = "Deny";
    const once = new FixtureElement(); once.textContent = "Allow once";
    const trigger = new FixtureElement({ id: "approval-trigger", "aria-label": "Approval options",
      "aria-haspopup": "menu", "aria-controls": "approval-scope-menu", "aria-expanded": "false" });
    if (scenario === "labelled-by portal") delete trigger.attributes["aria-controls"];
    trigger.textContent = "Approval options";
    trigger.getBoundingClientRect = () => ({ left: 0, top: 0, width: 20, height: 20 });
    const nativeButtons = scenario === "verified native buttons" || scenario === "button menuitem";
    const scoped = new FixtureElement(nativeButtons ? { "data-fixture-tag": "BUTTON" } : { role: "menuitem" });
    scoped.textContent = "Allow ChatGPT Tela for this conversation";
    scoped.getBoundingClientRect = () => ({ left: 60, top: 0, width: 20, height: 20 });
    const menuOnce = new FixtureElement(nativeButtons ? { "data-fixture-tag": "BUTTON" } : { role: "menuitem" });
    menuOnce.textContent = "Allow once";
    const forever = new FixtureElement({ role: "menuitem" }); forever.textContent = "Always allow";
    const menu = new FixtureElement({ role: "menu", id: "approval-scope-menu",
      ...(scenario === "labelled-by portal" ? {"aria-labelledby":"approval-trigger"} : {}) }, {
      ...(scenario === "button menuitem" ? {'[role="menuitem"]':[scoped,menuOnce]} : {}),
      [nativeButtons ? "button" : '[role="menuitem"]']: [...(scenario === "once-only menu" ? [] : [scoped]), menuOnce,
        ...(scenario === "persistent alternative" ? [forever] : [])],
      ...(scenario === "menu warning" ? { '[role="alert"]': [new FixtureElement({ role: "alert" })] } : {}),
    });
    menu.contains = value => [scoped, menuOnce, forever].includes(value as FixtureElement);
    const card = new FixtureElement({}, { button: [deny, once, trigger] });
    card.textContent = scenario === "security warning"
      ? "Suspicious Instruction: a tool description attempts to dictate the approval outcome"
      : "Fixture-owned normal approval";
    card.contains = value => [deny, once, trigger].includes(value as FixtureElement);
    for (const item of [scoped, menuOnce, forever]) {
      item.closest = (selector?: string) => selector === (nativeButtons ? 'button,[role="button"]' : '[role="menuitem"]')
        ? item : selector === '[role="menu"]' ? menu : null;
    }
    trigger.closest = (selector?: string) => selector === 'button,[role="button"]' ? trigger : null;
    const root = new FixtureElement({}, {
      '[data-codex-approval-surface="true"]': [card], '[role="menu"]': [],
    });
    const page = new RendererFixturePage(root);
    const clicks: { x: number; y: number }[] = [];
    page.hitTest = () => clicks.length === 0 ? trigger : scenario === "once-only menu" ? once : scoped;
    page.pointerClick = async point => {
      clicks.push(point);
      if (clicks.length === 1) {
        trigger.attributes['aria-expanded'] = 'true';
        root.selectors['[role="menu"]'] = [menu];
        if (scenario === "replaced card") card.textContent = "Changed request while opening";
        if (scenario === "unlinked portal") menu.attributes.id = "foreign-menu";
        if (scenario === "ambiguous portals") {
          root.selectors['[role="menu"]']!.push(new FixtureElement({ role: "menu", id: "other-menu" }));
        }
      }
    };
    const driver = new ChatGptDomSurfaceDriver(page);
    const seen = await driver.observe();
    const first = await driver.processApprovalCard("full_access", undefined, 0, {
      cardFingerprint: seen.approval!.cardFingerprint!,
      revisionFingerprint: seen.approval!.revisionFingerprint,
    });
    expect(first.reason).toBe(outcome);
    expect(clicks).toHaveLength(expectedClicks);
    if (scenario === "once-only menu") {
      expect(first.status).toBe("dispatched");
    } else if (scenario === "verified" || scenario === "labelled-by portal" || scenario === "verified native buttons" || scenario === "persistent alternative"
      || scenario === "button menuitem" || scenario === "security warning" || scenario === "menu warning") {
      expect(first.status).toBe("dispatched");
      expect(first).toMatchObject({ revisionFingerprint: expect.any(String) });
      if (first.status === "dispatched") {
        expect(first.revisionFingerprint).not.toBe(seen.approval!.revisionFingerprint);
      }
      expect(clicks).toEqual([{ x: 10, y: 10 }, { x: 70, y: 10 }]);
    } else {
      expect(first.status).toBe("none");
      expect(await driver.processApprovalCard("full_access")).toMatchObject({
        status: "none",
      });
      expect(clicks).toHaveLength(expectedClicks);
    }
  });
  test("no ambiguous or warning card receives a broader grant", async () => {
    for (const unsafe of ["Always allow", "Suspicious content: external execution"]) {
      const deny = new FixtureElement(); deny.textContent = "Deny";
      const once = new FixtureElement(); once.textContent = "Allow once";
      const scoped = new FixtureElement(); scoped.textContent = "Allow for this conversation";
      const buttons = [deny, once, scoped];
      const card = new FixtureElement({}, { button: buttons });
      if (unsafe === "Always allow") {
        const forever = new FixtureElement(); forever.textContent = "Always allow";
        buttons.push(forever);
      } else card.textContent = unsafe;
      const page = new RendererFixturePage(new FixtureElement({}, {
        '[data-codex-approval-surface="true"]': [card],
      }));
      let clicks = 0;
      page.hitTest = () => scoped;
      page.pointerClick = async () => { clicks++; };
      const outcome = await new ChatGptDomSurfaceDriver(page).processApprovalCard("full_access");

      // Both Always allow alternative and warnings permit allow_conversation without broadening
      expect(outcome).toMatchObject({ status: "dispatched", reason: "allow_conversation" });
      expect(clicks).toBe(1);
    }
  });
  test("a visible external-execution warning remains manual when approval is off", async () => {
    const deny = new FixtureElement(); deny.textContent = "Deny";
    const allow = new FixtureElement(); allow.textContent = "Allow once";
    const card = new FixtureElement({}, { button: [deny, allow] });
    card.textContent = "Suspicious content: external execution. PRIVATE CARD DETAILS";
    const page = new RendererFixturePage(new FixtureElement({}, {
      '[data-codex-approval-surface="true"]': [card],
    }));
    let dispatched = 0;
    page.pointerClick = async () => { dispatched++; };
    const driver = new ChatGptDomSurfaceDriver(page);
    expect((await driver.observe()).approval).toMatchObject({
      cardCount: 1,
    });
    expect(await driver.processApprovalCard("off"))
      .toEqual({ status: "none", reason: "disabled" });
    expect(dispatched).toBe(0);
    expect(await driver.processApprovalCard("full_access"))
      .toMatchObject({ status: "dispatched", reason: "allow_once" });
    expect(dispatched).toBe(1);
  });
  test("trusted receipt survives immediate removal in actual renderer script; synthetic clicks do not count", async () => {
    const deny = new FixtureElement(); deny.textContent = "Deny";
    const allow = new FixtureElement(); allow.textContent = "Allow once";
    let receive: ((event: { isTrusted: boolean }) => void) | undefined;
    Object.assign(allow, {
      addEventListener: (_name: string, callback: typeof receive, options: { capture: boolean }) => {
        expect(options.capture).toBe(true); receive = callback;
      },
      removeEventListener: () => {},
    });
    const card = new FixtureElement({}, { button: [deny, allow] });
    const document = new FixtureElement({}, { '[data-codex-approval-surface="true"]': [card] });
    const page = new RendererFixturePage(document);
    const driver = new ChatGptDomSurfaceDriver(page);
    const before = await driver.observe();
    let clicks = 0;
    page.pointerClick = async () => {
      clicks++;
      receive?.({ isTrusted: false });
      expect((await driver.observe()).approvalInputReceipt).toBeUndefined();
      receive?.({ isTrusted: true });
      document.selectors['[data-codex-approval-surface="true"]'] = [];
    };
    expect((await driver.processApprovalCard("full_access")).status).toBe("dispatched");
    const after = await driver.observe();
    expect(after.approval).toBeUndefined();
    expect(after.approvalInputReceipt).toEqual({ cardFingerprint: before.approval!.cardFingerprint!,
      revisionFingerprint: before.approval!.revisionFingerprint });
    expect((await driver.observe()).approvalInputReceipt).toEqual(after.approvalInputReceipt);
    expect(clicks).toBe(1);
  });
  test("hidden approval makes progress without requesting an animation frame or revealing a window", async () => {
    const deny = new FixtureElement(); deny.textContent = "Deny";
    const allow = new FixtureElement(); allow.textContent = "Allow once";
    let scrolled = false, frames = 0;
    allow.scrollIntoView = () => { scrolled = true; };
    allow.getBoundingClientRect = () => ({ left: 10, top: scrolled ? 20 : 1200, width: 20, height: 20 });
    const card = new FixtureElement({}, { button: [deny, allow] });
    const page = new RendererFixturePage(new FixtureElement({}, { '[data-codex-approval-surface="true"]': [card] }));
    page.animationFrame = () => { frames++; }; // Hidden renderer never delivers a frame callback.
    const clicks: { x: number; y: number }[] = [];
    page.pointerClick = async point => { clicks.push(point); };
    const owner = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        new ChatGptDomSurfaceDriver(page).processApprovalCard("full_access", owner.signal),
        new Promise<"frame_wait_stalled"> (resolve => { timer = setTimeout(() => resolve("frame_wait_stalled"), 100); }),
      ]);
      expect(outcome).toMatchObject({ status: "dispatched" });
      expect(scrolled).toBe(true); expect(frames).toBe(0);
      expect(clicks).toEqual([{ x: 20, y: 30 }]);
    } finally { clearTimeout(timer); owner.abort(); }
  });
  test("approval diagnosis preserves missing menu linkage and clipped target evidence without card data", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "tela-approval-probe-"));
    const file = join(scratch, "events.jsonl");
    const previous = process.env.TELA_DIAGNOSTIC_FILE;
    process.env.TELA_DIAGNOSTIC_FILE = file;
    class DiagnosticElement extends FixtureElement {
      parentElement: DiagnosticElement | null = null;
      id = "PRIVATE_ELEMENT_ID";
      clientWidth = 200; clientHeight = 50; clientLeft = 0; clientTop = 0;
      scrollTop = 100; scrollLeft = 0; scrollWidth = 200; scrollHeight = 500;
      hasAttribute(name: string) { return this.getAttribute(name) !== null; }
      matches(selector: string) { return selector.includes(":disabled") && this.disabled; }
    }
    try {
      const deny = new DiagnosticElement(); deny.textContent = "Deny";
      const allow = new DiagnosticElement(); allow.textContent = "Allow once";
      allow.getBoundingClientRect = () => ({ left: 10, top: 90, width: 80, height: 30 });
      const disclosure = new DiagnosticElement({ "aria-label": "Approval options", "aria-haspopup": "menu", "aria-expanded": "false" });
      const card = new DiagnosticElement({}, { button: [deny, allow, disclosure] });
      card.textContent = "PRIVATE_CARD_CONTENT";
      const viewport = new DiagnosticElement({ "data-fixture-overflow-y": "hidden" });
      viewport.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 50 });
      card.parentElement = viewport; allow.parentElement = card; disclosure.parentElement = card;
      disclosure.getBoundingClientRect = allow.getBoundingClientRect;
      const blocker = new DiagnosticElement(); blocker.textContent = "PRIVATE_BLOCKER_CONTENT";
      const document = Object.assign(new DiagnosticElement({}, { '[data-codex-approval-surface="true"]': [card] }), {
        hasFocus: () => false, visibilityState: "hidden",
      });
      const page = new RendererFixturePage(document); page.hitTest = () => blocker;
      let clicks = 0; page.pointerClick = async () => { clicks++; };
      const driver = new ChatGptDomSurfaceDriver(page);
      await driver.processApprovalCard("full_access");
      const first = readFileSync(file, "utf8");
      await driver.processApprovalCard("full_access");
      const rows = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const probes = rows.filter(row => /approval_(structure|control|layout)_observed/.test(row.stage));
      expect(probes.length).toBeGreaterThan(0);
      expect(probes).toEqual(first.trim().split("\n").map(line => JSON.parse(line))
        .filter(row => /approval_(structure|control|layout)_observed/.test(row.stage)));
      for (const row of probes) expect(structuralDiagnosticEvent(row)).toEqual(row);
      expect(probes.find(row => row.stage === "approval_structure_observed" && row.phase === "observed"))
        .toMatchObject({ probe_available: true, popup_menu_count: 1, popup_with_controls_count: 0,
          options_disclosure_count: 1, options_ready: true, document_hidden: true });
      expect(probes.find(row => row.stage === "approval_control_observed" && row.kind === "options"))
        .toMatchObject({ popup_menu: true, controls_present: false, collapsed: true });
      expect(probes.find(row => row.stage === "approval_layout_observed" && row.phase === "target" && row.depth === 2))
        .toMatchObject({ scroll_top: 100, height: 50, overflow_y_clips: true, target_center_outside_y: true });
      expect(first).not.toMatch(/PRIVATE_|Approval options|Allow once/);
      expect(clicks).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
      else process.env.TELA_DIAGNOSTIC_FILE = previous;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
  test.each(["none", "document", "dialog", "control", "other"] as const)(
    "obstructed approval records bounded content-free %s evidence without input", async kind => {
      const scratch = mkdtempSync(join(tmpdir(), "tela-approval-obstruction-"));
      const file = join(scratch, "events.jsonl");
      const prior = process.env.TELA_DIAGNOSTIC_FILE;
      process.env.TELA_DIAGNOSTIC_FILE = file;
      try {
        const deny = new FixtureElement(); deny.textContent = "Deny";
        const allow = new FixtureElement({ "data-fixture-pointer-events": "none" }); allow.textContent = "Allow once";
        const card = new FixtureElement(); card.textContent = "PRIVATE_CARD_CONTENT";
        card.selectors.button = [deny, allow];
        const document = Object.assign(new FixtureElement({}, { '[data-codex-approval-surface="true"]': [card] }), { visibilityState: "hidden" });
        const blocker = kind === "none" ? null : kind === "document" ? document : new FixtureElement({ id: "PRIVATE_BLOCKER" });
        if (blocker && kind !== "document") {
          blocker.textContent = "PRIVATE_BLOCKER_CONTENT";
          blocker.closest = (selector?: string) =>
            (kind === "dialog" && selector?.startsWith("dialog")) || (kind === "control" && selector?.startsWith("button")) ? blocker : null;
        }
        allow.closest = () => null; // Occlusion, not an inert ancestor, is the failed boundary.
        card.contains = element => element === card || element === blocker;
        const page = new RendererFixturePage(document); page.hitTest = () => blocker;
        let clicks = 0; page.pointerClick = async () => { clicks++; };
        const driver = new ChatGptDomSurfaceDriver(page);
        expect((await driver.processApprovalCard("full_access")).status).toBe("none");
        expect((await driver.processApprovalCard("full_access")).status).toBe("none");
        let raw = readFileSync(file, "utf8");
        const witnesses = () => raw.trim().split("\n").map(line => JSON.parse(line)).filter(event => event.stage === "approval_target_failed");
        expect(witnesses()).toHaveLength(1);
        expect(structuralDiagnosticEvent(witnesses()[0])).toEqual(witnesses()[0]);
        expect(witnesses()[0]).toMatchObject({ reason_class: "occluded", dispatch_started: false,
          target_kind: kind, hit_in_card: blocker !== null, target_pointer_events_none: true, target_inert: false, document_hidden: true });
        card.textContent += " changed revision";
        expect((await driver.processApprovalCard("full_access")).status).toBe("none");
        raw = readFileSync(file, "utf8");
        expect(witnesses()).toHaveLength(2);
        expect(raw).not.toMatch(/PRIVATE_|elementFromPoint|selector/);
        expect(clicks).toBe(0);
      } finally {
        if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
        else process.env.TELA_DIAGNOSTIC_FILE = prior;
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );
  test.each(["replaced", "proof_changed", "disabled", "occluded", "outside", "ambiguous"])(
    "frame-independent approval still rejects a changed or unproven target (%s)", async mutation => {
      const deny = new FixtureElement(); deny.textContent = "Deny";
      const allow = new FixtureElement(); allow.textContent = "Allow once";
      const card = new FixtureElement({}, { button: [deny, allow] });
      const document = new FixtureElement({}, { '[data-codex-approval-surface="true"]': [card] });
      const page = new RendererFixturePage(document);
      page.animationFrame = () => { throw Error("must not wait for paint"); };
      allow.scrollIntoView = () => {
        if (mutation === "replaced") { document.selectors['[data-codex-approval-surface="true"]'] = []; allow.isConnected = false; }
        if (mutation === "proof_changed") card.textContent = "Synthetic changed approval arguments";
        if (mutation === "disabled") allow.disabled = true;
        if (mutation === "occluded") page.hitTest = () => new FixtureElement();
        if (mutation === "outside") allow.getBoundingClientRect = () => ({ left: 900, top: 0, width: 20, height: 20 });
        if (mutation === "ambiguous") { const other = new FixtureElement(); other.textContent = "Allow once"; card.selectors.button!.push(other); }
      };
      // The renderer holds one hit-test function for this evaluation; resolve the latest fixture state.
      page.hitTest = () => mutation === "occluded" ? new FixtureElement() : allow;
      let clicks = 0; page.pointerClick = async () => { clicks++; };
      expect((await new ChatGptDomSurfaceDriver(page).processApprovalCard("full_access")).status).toBe("none");
      expect(clicks).toBe(0);
    },
  );
  const approvalCard = {
    cardCount: 1, denyCount: 1, allowCount: 0, allowOnceCount: 1,
    alwaysAllowCount: 1, unknownCount: 0, allowPoint: null,
    allowOncePoint: { x: 10, y: 20 }, cardKey: "card-1", proofKey: "proof-1",
  };
  class ApprovalPage extends FakePage {
    inspections = 0;
    observations: Array<Record<string, unknown>> = [];
    lastObservation: Record<string, unknown> = {};
    preparedTarget: { x: number; y: number } | null | undefined;
    override async pointerClick(point: { readonly x: number; readonly y: number }): Promise<void> {
      this.actions.push(`pointer:${point.x},${point.y}`);
    }
    override async evaluate<Argument, Result>(source: string, argument: Argument): Promise<Result> {
      if (source.includes('[data-testid="tool-approval-card"]')) {
        if ((argument as { choice?: string } | undefined)?.choice) return { ...this.lastObservation,
          allowOncePoint: this.preparedTarget === undefined ? this.lastObservation.allowOncePoint : this.preparedTarget,
        } as Result;
        this.inspections += 1;
        this.lastObservation = this.observations.shift()!;
        return this.lastObservation as Result;
      }
      return super.evaluate<Argument, Result>(source, argument);
    }
  }

  test("approval delay does not wait on an absent or unrecognized card", async () => {
    for (const card of [
      { ...approvalCard, cardCount: 0, cardKey: null },
      { ...approvalCard, allowOnceCount: 2 },
    ]) {
      const page = new ApprovalPage();
      page.observations = [card];
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 50);
      try {
        const result = await new ChatGptDomSurfaceDriver(page).processApprovalCard("full_access", abort.signal, 15_000);
        expect(result.status).toBe("none");
        expect(page.inspections).toBe(1);
        expect(page.actions).toEqual([]);
      } finally { clearTimeout(timer); }
    }
  });

  test("the semantic snapshot's exact approval proof must still match before trusted dispatch", async () => {
    const deny = new FixtureElement(); deny.textContent = "Deny";
    const allow = new FixtureElement(); allow.textContent = "Allow once";
    const card = new FixtureElement({}, { button: [deny, allow] });
    const document = new FixtureElement({}, { '[data-codex-approval-surface="true"]': [card] });
    const page = new RendererFixturePage(document);
    let clicks = 0; page.pointerClick = async () => { clicks++; };
    const driver = new ChatGptDomSurfaceDriver(page);
    const before = (await driver.observe()).approval!;
    const expected = { cardFingerprint: before.cardFingerprint!, revisionFingerprint: before.revisionFingerprint };
    // Same element, changed request proof: no pointer dispatch and no budget consumption.
    card.textContent = "Changed synthetic request";
    expect(await driver.processApprovalCard("full_access", undefined, 0, expected))
      .toEqual({ status: "none", reason: "card_changed" });
    expect(clicks).toBe(0);
    const current = (await driver.observe()).approval!;
    expect(current.cardFingerprint).toBe(before.cardFingerprint);
    expect(current.revisionFingerprint).not.toBe(before.revisionFingerprint);
    expect((await driver.processApprovalCard("full_access", undefined, 0,
      { cardFingerprint: current.cardFingerprint!, revisionFingerprint: current.revisionFingerprint })).status).toBe("dispatched");
    expect(clicks).toBe(1);
  });

  test("delayed approval rechecks the same card and uses its current target", async () => {
    const page = new ApprovalPage();
    page.observations = [approvalCard, { ...approvalCard, allowOncePoint: { x: 30, y: 40 } }];
    const result = await new ChatGptDomSurfaceDriver(page).processApprovalCard("full_access", undefined, 1);
    expect(result.status).toBe("dispatched");
    expect(page.inspections).toBe(2);
    expect(page.actions).toEqual(["pointer:30,40"]);
  });

  test("delayed approval never activates a replaced, ambiguous, or disabled card", async () => {
    for (const changed of [
      { ...approvalCard, cardKey: "card-2" },
      { ...approvalCard, proofKey: "proof-2" },
      { ...approvalCard, allowOnceCount: 2 },
      { ...approvalCard, allowOncePoint: null },
    ]) {
      const page = new ApprovalPage();
      page.observations = [approvalCard, changed];
      const result = await new ChatGptDomSurfaceDriver(page).processApprovalCard("full_access", undefined, 1);
      expect(result.status).toBe("none");
      expect(page.actions).toEqual([]);
    }
  });

  test("an occluded target does not consume the card activation budget", async () => {
    const page = new ApprovalPage();
    page.observations = [approvalCard, approvalCard];
    page.preparedTarget = null;
    const driver = new ChatGptDomSurfaceDriver(page);
    expect((await driver.processApprovalCard("full_access")).reason).toBe("target_missing");
    expect(page.actions).toEqual([]);
    page.preparedTarget = { x: 30, y: 40 };
    expect((await driver.processApprovalCard("full_access")).status).toBe("dispatched");
    expect(page.actions).toEqual(["pointer:30,40"]);
  });
  test("unchanged approval card wakes on restored hit-test and dispatches only once", async () => {
    const deny = new FixtureElement(); deny.textContent = "Deny";
    const allow = new FixtureElement(); allow.textContent = "Allow once";
    const card = new FixtureElement({}, { button: [deny, allow] });
    card.textContent = "Same synthetic request";
    const root = new FixtureElement({}, { '[data-codex-approval-surface="true"]': [card] });
    const page = new RendererFixturePage(root);
    page.hitTest = () => root;
    let dispatches = 0;
    page.pointerClick = async () => { dispatches++; };
    const driver = new ChatGptDomSurfaceDriver(page);
    const before = await driver.observe();
    const expected = { cardFingerprint: before.approval!.cardFingerprint!,
      revisionFingerprint: before.approval!.revisionFingerprint };
    expect((await driver.processApprovalCard("full_access", undefined, 0, expected)).status).toBe("none");
    expect(dispatches).toBe(0);
    // A screen/layout wakeup changes only the actual pointer hit, not card text or identity.
    page.mutations.push(() => {});
    page.mutations.push(() => { page.hitTest = () => allow; });
    const restored = await driver.waitForChange(before.revision);
    expect(restored.revision).not.toBe(before.revision);
    expect(restored.approval).toEqual(before.approval);
    expect((await driver.processApprovalCard("full_access", undefined, 0, expected)).status).toBe("dispatched");
    expect((await driver.processApprovalCard("full_access", undefined, 0, expected)).status).toBe("none");
    expect(dispatches).toBe(1);
  });

  test("hung renderer preparation times out; its late completion cannot dispatch input", async () => {
    let release!: (value: Record<string, unknown>) => void;
    class HungTargetPage extends ApprovalPage {
      override async evaluate<Argument, Result>(source: string, argument: Argument): Promise<Result> {
        if (argument && source.includes('[data-testid="tool-approval-card"]')) {
          return new Promise(resolve => { release = value => resolve(value as Result); });
        }
        return super.evaluate(source, argument);
      }
    }
    const page = new HungTargetPage(); page.observations = [approvalCard];
    const scratch = mkdtempSync(join(tmpdir(), "tela-approval-timeout-"));
    const file = join(scratch, "events.jsonl"), prior = process.env.TELA_DIAGNOSTIC_FILE;
    process.env.TELA_DIAGNOSTIC_FILE = file;
    try {
      await expect(new ChatGptDomSurfaceDriver(page).processApprovalCard("full_access"))
        .rejects.toMatchObject({ name: "TimeoutError" });
      release(approvalCard); await Promise.resolve(); await Promise.resolve();
      expect(page.actions).toEqual([]);
      const log = readFileSync(file, "utf8");
      const rows = log.trim().split("\n").map(line => JSON.parse(line));
      expect(rows.find(row => row.stage === "approval_preparation_failed")).toMatchObject({
        reason_class: "preparation_timeout", dispatch_started: false,
      });
      expect(rows.some(row => row.stage === "approval_dispatch_started")).toBe(false);
      expect(log).not.toMatch(/card-1|proof-1|Allow once/);
    } finally {
      if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
      else process.env.TELA_DIAGNOSTIC_FILE = prior;
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 7000);
  test("owner cancellation escapes a renderer ignoring AbortSignal without a late click", async () => {
    let entered!: () => void, release!: (value: Record<string, unknown>) => void;
    const preparing = new Promise<void>(resolve => { entered = resolve; });
    class CancelledTargetPage extends ApprovalPage {
      override async evaluate<Argument, Result>(source: string, argument: Argument): Promise<Result> {
        if (argument && source.includes('[data-testid="tool-approval-card"]')) {
          return new Promise(resolve => { release = value => resolve(value as Result); entered(); });
        }
        return super.evaluate(source, argument);
      }
    }
    const page = new CancelledTargetPage(); page.observations = [approvalCard];
    const owner = new AbortController();
    const pending = new ChatGptDomSurfaceDriver(page).processApprovalCard("full_access", owner.signal);
    await preparing; owner.abort(new DOMException("Owner ended", "AbortError"));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    release(approvalCard); await Promise.resolve(); await Promise.resolve();
    expect(page.actions).toEqual([]);
  });
  test("cancelled approval delay cannot click the card", async () => {
    const page = new ApprovalPage();
    page.observations = [approvalCard];
    const abort = new AbortController();
    const operation = new ChatGptDomSurfaceDriver(page).processApprovalCard("full_access", abort.signal, 15_000);
    await Promise.resolve();
    abort.abort();
    await expect(operation).rejects.toThrow();
    expect(page.actions).toEqual([]);
  });

  test("one approval card is activated at most once even if it stays visible", async () => {
    const page = new ApprovalPage();
    page.observations = [approvalCard, { ...approvalCard, proofKey: "proof-2" },
      { ...approvalCard, cardKey: "card-2" }, approvalCard];
    const driver = new ChatGptDomSurfaceDriver(page);
    expect((await driver.processApprovalCard("full_access")).status).toBe("dispatched");
    expect((await driver.processApprovalCard("full_access")).reason).toBe("already_activated");
    expect((await driver.processApprovalCard("full_access")).status).toBe("dispatched");
    expect((await driver.processApprovalCard("full_access")).reason).toBe("already_activated");
    expect(page.actions).toHaveLength(2);
  });

  test("an ambiguous activation is not retried for the same approval card", async () => {
    class FailedActivationPage extends ApprovalPage {
      override async pointerClick(): Promise<void> { throw new Error("activation indeterminate"); }
    }
    const page = new FailedActivationPage();
    page.observations = [approvalCard, approvalCard];
    const driver = new ChatGptDomSurfaceDriver(page);
    await expect(driver.processApprovalCard("full_access")).rejects.toThrow("indeterminate");
    expect((await driver.processApprovalCard("full_access")).reason).toBe("already_activated");
  });

  test("recognizes current ChatGPT composer renderer variants without broad page-wide textbox matching", () => {
    expect(CHATGPT_CURRENT_COMPOSER_SELECTOR).toContain('[data-testid="prompt-textarea"]');
    expect(CHATGPT_CURRENT_COMPOSER_SELECTOR).toContain('#prompt-textarea');
    expect(CHATGPT_CURRENT_COMPOSER_SELECTOR).toContain('[data-lexical-editor="true"]');
    expect(CHATGPT_CURRENT_COMPOSER_SELECTOR).toContain('[data-composer-body]');
    expect(CHATGPT_CURRENT_COMPOSER_SELECTOR).not.toContain('[role="textbox"]:not');
  });

  test("projects user/composer text to fingerprints before exposing semantic snapshots", async () => {
    const page = new FakePage();
    const driver = new ChatGptDomSurfaceDriver(page);
    const snapshot = await driver.observe();

    // ChatGPT Work also renders a non-attachment role=group utility bar inside the form.
    expect(page.lastObserveSource).toContain('[data-composer-attachments] [role="group"]');
    expect(page.lastObserveSource).not.toContain("querySelectorAll('[role=\"group\"], .composer-attachment-surface')");

    expect(snapshot.composers[0]).toEqual({
      key: "composer:primary",
      visible: true,
      editable: true,
      ownedByChatGptForm: true,
      textLength: "draft secret".length,
      textFingerprint: digest("draft secret"),
      connectorFingerprints: [],
      attachmentNames: [],
    });
    expect(snapshot.turns[0]).toEqual({
      key: "user:t1",
      role: "user",
      contentFingerprint: digest("private user content"),
      spacedFingerprints: [digest("private user content")],
      connectorBodyFingerprint: digest("privateusercontent"),
    });
    expect(JSON.stringify(snapshot)).not.toContain("private user content");
    expect(JSON.stringify(snapshot)).not.toContain("draft secret");
  });

  test.each([" ", "\u00a0"])("connector composer preserves authored whitespace and real breaks with separator %j", async separator => {
    const chip = new FixtureElement({ "data-keyword": "Fixture connector" });
    chip.textContent = "Fixture connector";
    const cursor = new FixtureElement();
    cursor.textContent = "\u200b";
    const br = () => new FixtureElement({ "data-fixture-tag": "BR" });
    const trailingBreak = () => new FixtureElement({ "data-fixture-tag": "BR", class: "ProseMirror-trailingBreak" });
    const first = new FixtureElement({ "data-fixture-tag": "P" });
    const span = new FixtureElement({ "data-fixture-tag": "SPAN" });
    span.childNodes = [{ nodeType: 3, textContent: "  first" }, br(), { nodeType: 3, textContent: "second" }];
    first.childNodes = [chip, cursor, { nodeType: 3, textContent: separator }, span, br(), trailingBreak()];
    const blank = new FixtureElement({ "data-fixture-tag": "P" });
    blank.childNodes = [trailingBreak()];
    const last = new FixtureElement({ "data-fixture-tag": "P" });
    last.childNodes = [{ nodeType: 3, textContent: "last  " }, trailingBreak()];
    const composer = new FixtureElement({ contenteditable: "true" }, {
      form: [new FixtureElement()],
      '[data-id^="plugin:"][data-keyword]': [chip],
      '[data-inline-selection-pill-cursor-target]': [cursor],
    });
    composer.childNodes = [first, blank, last];
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '#prompt-textarea': [composer] })));
    const expected = "  first\nsecond\n\n\nlast  ";
    expect((await driver.observe()).composers[0]).toMatchObject({
      textLength: expected.length, textFingerprint: digest(expected),
      connectorFingerprints: [digest("Fixture connector")],
    });
    first.childNodes = [chip, cursor, { nodeType: 3, textContent: separator }, trailingBreak()];
    composer.childNodes = [first];
    expect((await driver.observe()).composers[0]?.textLength).toBe(0);
    // A leading authored newline after the separator must remain significant.
    first.childNodes = [chip, { nodeType: 3, textContent: separator }, br(), span, trailingBreak()];
    const leadingNewline = "\n  first\nsecond";
    expect((await driver.observe()).composers[0]?.textFingerprint).toBe(digest(leadingNewline));
  });

  test("connector-free composer preserves leading whitespace and empty paragraphs", async () => {
    const empty = new FixtureElement({ "data-fixture-tag": "P" });
    empty.childNodes = [new FixtureElement({ "data-fixture-tag": "BR", class: "ProseMirror-trailingBreak" })];
    const paragraph = new FixtureElement({ "data-fixture-tag": "P" });
    paragraph.childNodes = [{ nodeType: 3, textContent: " \u00a0body" }];
    const composer = new FixtureElement({ contenteditable: "true" }, { form: [new FixtureElement()] });
    composer.childNodes = [empty, paragraph];
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(new FixtureElement({}, { '#prompt-textarea': [composer] })));
    expect((await driver.observe()).composers[0]?.textFingerprint).toBe(digest("\n \u00a0body"));
    composer.childNodes = [empty];
    expect((await driver.observe()).composers[0]?.textLength).toBe(0);
  });

  test.each(["", " ", "\u00a0"])("connector append inserts only one separator when baseline has %j", async separator => {
    const chip = new FixtureElement({ "data-keyword": "Fixture connector" });
    const paragraph = new FixtureElement({ "data-fixture-tag": "P" });
    const trailing = new FixtureElement({ "data-fixture-tag": "BR", class: "ProseMirror-trailingBreak" });
    paragraph.childNodes = [chip, { nodeType: 3, textContent: separator }, trailing];
    const composer = Object.assign(new FixtureElement({ contenteditable: "true" }, {
      form: [new FixtureElement()], '[data-id^="plugin:"][data-keyword]': [chip],
    }), { focus() {} });
    composer.childNodes = [paragraph];
    const root = Object.assign(new FixtureElement({}, { '#prompt-textarea': [composer] }), {
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      execCommand(command: string, _ui: boolean, value: string) {
        expect(command).toBe("insertText");
        expect(value).toBe(separator ? "  body" : "   body");
        paragraph.childNodes.splice(-1, 0, { nodeType: 3, textContent: value });
        return true;
      },
    });
    const page = new RendererFixturePage(root);
    const evaluate = page.evaluate.bind(page);
    page.evaluate = async (source, argument) => {
      if (source.includes("ChatGPT composer rejected appended plain text")) {
        return runInNewContext("("+source+")(argument)", { argument, document: root, HTMLElement: FixtureElement });
      }
      return evaluate(source, argument);
    };
    const driver = new ChatGptDomSurfaceDriver(page);
    await driver.appendComposerText("composer:primary", "   body");
    expect((await driver.observe()).composers[0]?.textFingerprint).toBe(digest("  body"));
  });

  test("assistant answer extraction prioritizes message body over the accessibility role heading", async () => {
    const heading = new FixtureElement({ 'data-conversation-role': 'assistant' });
    heading.textContent = 'Assistant label';
    const statusBody = new FixtureElement({ 'data-markdown-text-style': 'assistant-message' });
    statusBody.textContent = 'Still thinking';
    const status = new FixtureElement();
    status.contains = element => element === status || element === statusBody;
    const answerBody = new FixtureElement({ 'data-markdown-text-style': 'assistant-message' });
    answerBody.textContent = 'Exact final response.';
    const group = new FixtureElement({ 'data-turn-key': 'owned' }, {
      '[data-markdown-text-style="assistant-message"]': [statusBody, answerBody],
      '[data-streaming-response-status]': [status],
      '[data-conversation-role="assistant"]': [heading],
      'button[data-testid="copy-turn-action-button"]': [new FixtureElement()],
    });
    const driver = new ChatGptDomSurfaceDriver(new RendererFixturePage(
      new FixtureElement({}, { '[data-turn-key]': [group] }),
    ));
    const before = (await driver.observe()).turns[0]!;
    expect(before).toMatchObject({ phase: 'complete', text: 'Exact final response.',
      plainBodyText: 'Exact final response.' });
    expect(before.bodyProof?.digest).toBeDefined();

    statusBody.textContent = 'Different progress';
    heading.textContent = 'Changed accessibility label';
    const restyled = (await driver.observe()).turns[0]!;
    expect(restyled.text).toBe(before.text);
    expect(restyled.bodyProof).toEqual(before.bodyProof);

    answerBody.textContent = 'Different final response.';
    expect((await driver.observe()).turns[0]!.bodyProof).not.toEqual(before.bodyProof);
  });

  test("keeps a turn streaming while the current composer still exposes Stop", async () => {
    const page = new FakePage();
    const driver = new ChatGptDomSurfaceDriver(page);
    await driver.observe();

    expect(page.lastObserveSource).toContain("const stopVisible = stopControls.some(visible)");
    expect(page.lastObserveSource).toContain(
      'phase: failure ? "failed" : (stopVisible || streamingActive) ? "streaming" : complete ? "complete" : "thinking"',
    );
  });

  test("approval appearance and replacement wake the semantic observer without message changes", async () => {
    const page = new FakePage();
    const driver = new ChatGptDomSurfaceDriver(page);
    const before = await driver.observe();
    page.mutations.push(() => { page.approval = {cardCount:1,denyCount:1,allowCount:0,allowOnceCount:1,alwaysAllowCount:1,unknownCount:0,cardKey:"card1",proofKey:"proof1"}; });
    const appeared = await driver.waitForChange(before.revision);
    expect(appeared.turns).toEqual(before.turns);
    expect(appeared.approval?.cardCount).toBe(1);
    page.mutations.push(() => { page.approval.proofKey = "proof2"; });
    const replaced = await driver.waitForChange(appeared.revision);
    expect(replaced.revision).not.toBe(appeared.revision);
    page.mutations.push(() => { page.approval.cardCount = 0; });
    const removed = await driver.waitForChange(replaced.revision);
    expect(removed.approval).toBeUndefined();
  });

  test.each(["disabled", "aria-disabled", "covered", "lost-click-response", "accepted"] as const)(
    "Send receipt distinguishes a disabled control from an activation whose response is lost: %s", async scenario => {
      let clicks = 0;
      const user = new FixtureElement(); user.innerText = user.textContent = "synthetic request";
      user.selectors['[data-search-result-target]'] = [user];
      const group = new FixtureElement({ "data-turn-key": "accepted" }, { '[data-user-message-bubble]': [user] });
      const root = new FixtureElement();
      const send = Object.assign(new FixtureElement({ "data-testid": "send-button" }), { click() {
        clicks++;
        root.selectors['[data-turn-key]'] = [group];
      } });
      const form = new FixtureElement({}, { button: [send, new FixtureElement({ "data-testid": "stop-button", type: "submit" }), new FixtureElement({ "aria-label": "Remove queued message", type: "submit" })] });
      const editor = new FixtureElement({ contenteditable: "true" }, { form: [form] });
      root.selectors['[data-testid="prompt-textarea"]'] = [editor];
      const page = new RendererFixturePage(root);
      const driver = new ChatGptDomSurfaceDriver(page);
      const evaluate = page.evaluate.bind(page);
      page.evaluate = async (source, argument) => {
        const result = await evaluate(source, argument);
        if (scenario === "lost-click-response" && source.includes("send.click()")) throw Error("synthetic transport disconnected after click");
        return result as never;
      };
      page.hitTest = () => scenario === "covered" ? new FixtureElement() : send;
      if (scenario === "disabled") send.disabled = true;
      if (scenario === "aria-disabled") send.attributes["aria-disabled"] = "true";
      if (scenario === "accepted") await driver.activateSend("send:composer:primary");
      else await expect(driver.activateSend("send:composer:primary")).rejects.toThrow(
        scenario === "lost-click-response" ? "transport disconnected" : scenario === "covered" ? "not reachable" : "send control is disabled");
      const observation = await driver.observe();
      const accepted = scenario === "accepted" || scenario === "lost-click-response";
      expect(clicks).toBe(accepted ? 1 : 0);
      expect(observation.turns.filter(turn => turn.role === "user")).toHaveLength(accepted ? 1 : 0);
      if (accepted) expect(observation.turns[0]).toMatchObject({
        key: "user:accepted", contentFingerprint: digest("synthetic request"),
      });
    });

  test("a quota-shaped alert remains nonterminal while Stop is visible and is scoped to the accepted turn afterwards", async () => {
    const user = new FixtureElement(); user.innerText = user.textContent = "synthetic request";
    const body = new FixtureElement(); body.innerText = body.textContent = "synthetic partial";
    const alert = new FixtureElement({ role: "alert" });
    alert.innerText = "Synthetic usage limit reached";
    const group = new FixtureElement({ "data-turn-key": "quota" }, {
      '[data-user-message-bubble]': [user], '[data-markdown-text-style="assistant-message"]': [body],
      '[role="alert"]': [alert],
    });
    const form = new FixtureElement({}, { '[data-testid="stop-button"]': [new FixtureElement()] });
    const composer = new FixtureElement({ contenteditable: "true" }, { form: [form] });
    const page = new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group], '#prompt-textarea': [composer] }));
    const driver = new ChatGptDomSurfaceDriver(page);
    expect((await driver.observe()).turns.find(turn => turn.role === "assistant")).toMatchObject({
      parentUserTurnKey: "user:quota", phase: "streaming",
    });
    form.selectors['[data-testid="stop-button"]'] = [];
    expect((await driver.observe()).turns.find(turn => turn.role === "assistant")).toMatchObject({
      parentUserTurnKey: "user:quota", phase: "failed", failureDetail: "Synthetic usage limit reached",
    });
  });

  test("missing-conversation notice requires the saved route and a non-authored provider error", async () => {
    const alert = new FixtureElement({ role: "alert" });
    alert.innerText = alert.textContent = "Conversation not found";
    const main = new FixtureElement({}, { '[role="alert"]': [alert] });
    const page = new RendererFixturePage(new FixtureElement({}, { main: [main] }));
    const driver = new ChatGptDomSurfaceDriver(page);
    expect((await driver.observe()).conversationUnavailable).toBeUndefined();
    page.raw.url = "https://chatgpt.com/c/00000000-1111-2222-3333-444444444444";
    expect((await driver.observe()).conversationUnavailable).toBe(true);
    alert.innerText = alert.textContent = "Something went wrong";
    expect((await driver.observe()).conversationUnavailable).toBeUndefined();
    alert.innerText = alert.textContent = "Unable to load conversation";
    expect((await driver.observe()).conversationUnavailable).toBeUndefined();
    alert.innerText = alert.textContent = "대화를 불러올 수 없습니다";
    expect((await driver.observe()).conversationUnavailable).toBeUndefined();

    // Home redirect with a definitive not-found toast naming the exact conversation id exposes
    // unavailableConversationId even when a home composer is visible, without setting
    // generic conversationUnavailable on /. Transient load errors stay unproven.
    const missingId = "00000000-1111-2222-3333-444444444444";
    const homeForm = new FixtureElement();
    const homeComposer = new FixtureElement({ contenteditable: "true", id: "prompt-textarea" }, { form: [homeForm] });
    const toast = new FixtureElement({ role: "alert" });
    toast.innerText = toast.textContent = `Conversation ${missingId.toUpperCase()} not found`;
    const homePage = new RendererFixturePage(new FixtureElement({}, {
      "#prompt-textarea": [homeComposer],
      '[role="alert"]': [toast],
    }));
    const homeDriver = new ChatGptDomSurfaceDriver(homePage);
    const homeObs = await homeDriver.observe();
    expect(homeObs.conversationUnavailable).toBeUndefined();
    expect(homeObs.unavailableConversationId).toBe(missingId);
    toast.innerText = toast.textContent = `Unable to load conversation ${missingId}`;
    expect((await homeDriver.observe()).unavailableConversationId).toBeUndefined();
  });

  test("detects conversation context limit structurally across Korean and English without false positives on ordinary errors", async () => {
    for (const locale of [
      {
        name: "ko",
        notice: "이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.",
        cta: "새 채팅",
      },
      {
        name: "en",
        notice: "You've reached the maximum length for this conversation, but you can keep talking by starting a new chat.",
        cta: "New chat",
      },
    ]) {
      // 1. Pre-submit page state: no ready composer + alert region + New Chat action
      const newChatLink = new FixtureElement({ "data-fixture-tag": "A", href: "/" });
      newChatLink.innerText = newChatLink.textContent = locale.cta;
      const alert = new FixtureElement({ role: "alert" }, {
        'a[href]': [newChatLink],
      });
      alert.innerText = alert.textContent = locale.notice;
      const main = new FixtureElement({}, {
        '[role="alert"]': [alert],
      });
      const preSubmitPage = new RendererFixturePage(new FixtureElement({}, { main: [main] }));
      const preSubmitDriver = new ChatGptDomSurfaceDriver(preSubmitPage);
      const preSubmitSnapshot = await preSubmitDriver.observe();
      expect(preSubmitSnapshot.contextLimit).toMatchObject({
        observed: true,
        composerUnavailable: true,
        errorRegionPresent: true,
        newChatActionPresent: true,
        detail: locale.notice,
      });

      // 2. Post-submit turn failure: assistant turn error with New Chat button (localized text only)
      const user = new FixtureElement();
      user.innerText = user.textContent = "follow up";
      const newChatButton = new FixtureElement({ "data-fixture-tag": "BUTTON", "data-testid": "create-new-chat-button" });
      newChatButton.innerText = newChatButton.textContent = locale.cta;
      const turnError = new FixtureElement({ "data-message-error": "true" }, {
        button: [newChatButton],
      });
      turnError.innerText = turnError.textContent = locale.notice;
      const group = new FixtureElement({ "data-turn-key": "limit-" + locale.name }, {
        '[data-user-message-bubble]': [user],
        '[data-message-error]': [turnError],
      });
      const postSubmitPage = new RendererFixturePage(new FixtureElement({}, { '[data-turn-key]': [group] }));
      const postSubmitDriver = new ChatGptDomSurfaceDriver(postSubmitPage);
      const postSubmitSnapshot = await postSubmitDriver.observe();
      expect(postSubmitSnapshot.turns.find(turn => turn.role === "assistant")).toMatchObject({
        parentUserTurnKey: "user:limit-" + locale.name,
        phase: "failed",
        failureCode: "context_limit",
        failureDetail: locale.notice,
      });
    }

    // 3. Negative case: ordinary provider error with Retry button and editable composer is NOT context_limit
    const user = new FixtureElement();
    user.innerText = user.textContent = "hello";
    const retryButton = new FixtureElement({ "data-fixture-tag": "BUTTON", "aria-label": "Retry" });
    retryButton.innerText = retryButton.textContent = "Retry";
    const ordinaryError = new FixtureElement({ "data-message-error": "true" }, {
      button: [retryButton],
    });
    ordinaryError.innerText = ordinaryError.textContent = "Something went wrong.";
    const group = new FixtureElement({ "data-turn-key": "ordinary" }, {
      '[data-user-message-bubble]': [user],
      '[data-message-error]': [ordinaryError],
    });
    const form = new FixtureElement();
    const composer = new FixtureElement({ contenteditable: "true" }, { form: [form] });
    const ordinaryPage = new RendererFixturePage(new FixtureElement({}, {
      '[data-turn-key]': [group],
      '#prompt-textarea': [composer],
    }));
    const ordinarySnapshot = await new ChatGptDomSurfaceDriver(ordinaryPage).observe();
    expect(ordinarySnapshot.contextLimit).toBeUndefined();
    const assistant = ordinarySnapshot.turns.find(turn => turn.role === "assistant");
    expect(assistant?.phase).toBe("failed");
    expect(assistant?.failureCode).toBeUndefined();
  });

  test("detects separate composer-above error cards for the latest turn across ko/en and rejects false-positive contexts", async () => {
    class OrderedNode extends FixtureElement {
      parentElement: OrderedNode | null = null;
      order = 0;
      constructor(attributes: Record<string, string> = {}, selectors: Record<string, FixtureElement[]> = {}, public matchedSelectors: string[] = []) {
        super(attributes, selectors);
      }
      override contains(element: unknown): boolean {
        if (element === this) return true;
        return this.children.some(child => child.contains(element));
      }
      override closest(selector?: string): FixtureElement | null {
        if (!selector) return null;
        const parts = selector.split(/,\s*/);
        for (let cur: OrderedNode | null = this; cur; cur = cur.parentElement) {
          if (parts.some(part => cur!.matchedSelectors.includes(part))) return cur;
          if (parts.some(part => part.startsWith("form")) && cur.selectors.form?.[0]) return cur.selectors.form[0]!;
        }
        return null;
      }
      compareDocumentPosition(other: OrderedNode): number {
        if (other === this) return 0;
        return this.order < other.order ? 4 : 2;
      }
    }

    const buildScenario = (opts: {
      bannerKind?: "alert-ko" | "plain-ko" | "alert-en" | "plain-en" | "before-latest" | "after-composer" | "inside-turn" | "inside-code" | "toast" | "generic-alert" | "none";
      stopVisible?: boolean;
      streamingActive?: boolean;
      latestComplete?: boolean;
    }) => {
      const user = new OrderedNode({}, {}, ["[data-user-message-bubble]"]);
      user.innerText = user.textContent = "synthetic request";
      const progress = new OrderedNode({}, {}, ["[data-streaming-response-status]"]);
      progress.innerText = progress.textContent = "Worked briefly";
      const answer = new OrderedNode({}, {}, ['[data-markdown-text-style="assistant-message"]']);
      answer.innerText = answer.textContent = "Final answer";
      const copyBtn = new OrderedNode({ "data-testid": "copy-turn-action-button" });
      const group = new OrderedNode(
        { "data-turn-key": "latest", ...(opts.streamingActive ? { "aria-busy": "true" } : {}) },
        {
          "[data-user-message-bubble]": [user],
          "[data-streaming-response-status]": [progress],
          ...(opts.latestComplete ? {
            '[data-markdown-text-style="assistant-message"]': [answer],
            'button[data-testid="copy-turn-action-button"]': [copyBtn],
          } : {}),
        },
        ["[data-turn-key]"],
      );
      group.order = 20;

      const stopBtn = new OrderedNode({ "data-testid": "stop-button" });
      const form = new OrderedNode({}, {
        ...(opts.stopVisible ? { '[data-testid="stop-button"]': [stopBtn] } : {}),
      }, ["form"]);
      form.order = 40;
      const composer = new OrderedNode({ contenteditable: "true", id: "prompt-textarea" }, { form: [form] });
      composer.order = 41;

      const mainSelectors: Record<string, FixtureElement[]> = {};
      if (opts.bannerKind && opts.bannerKind !== "none") {
        const isEn = opts.bannerKind === "alert-en" || opts.bannerKind === "plain-en";
        const isPlain = opts.bannerKind === "plain-ko" || opts.bannerKind === "plain-en";
        const retryBtn = new OrderedNode({ "data-fixture-tag": "BUTTON" });
        retryBtn.innerText = retryBtn.textContent = isEn ? "Retry" : "다시 시도";
        const detail = opts.bannerKind === "generic-alert"
          ? "Network status notice"
          : isEn
            ? "Message delivery timed out. Please try again."
            : "메시지 전송 시간이 초과되었습니다. 다시 시도하세요.";
        const extraMatched = opts.bannerKind === "inside-turn" ? ["[data-turn-key]"]
          : opts.bannerKind === "inside-code" ? ["code"]
          : opts.bannerKind === "toast" ? ["[data-sonner-toast]"]
          : [];
        const card = new OrderedNode(
          isPlain ? {} : { role: "alert" },
          { button: [retryBtn] },
          extraMatched,
        );
        card.innerText = card.textContent = opts.bannerKind === "generic-alert" ? detail : `${detail} ${retryBtn.textContent}`;
        card.order = opts.bannerKind === "before-latest" ? 10 : opts.bannerKind === "after-composer" ? 50 : 30;
        retryBtn.parentElement = card;
        retryBtn.order = card.order + 1;
        card.childNodes = [retryBtn];
        if (!isPlain) mainSelectors['[role="alert"]'] = [card];
        mainSelectors.button = [retryBtn];
      }

      const main = new OrderedNode({}, mainSelectors);
      const root = new OrderedNode({}, {
        main: [main],
        "[data-turn-key]": [group],
        "#prompt-textarea": [composer],
      });
      const page = new RendererFixturePage(root);
      return { page, driver: new ChatGptDomSurfaceDriver(page) };
    };

    // Positive cases: ko/en separate error cards (with or without role="alert")
    for (const [kind, expectedDetail] of [
      ["alert-ko", "메시지 전송 시간이 초과되었습니다. 다시 시도하세요."],
      ["plain-ko", "메시지 전송 시간이 초과되었습니다. 다시 시도하세요."],
      ["alert-en", "Message delivery timed out. Please try again."],
      ["plain-en", "Message delivery timed out. Please try again."],
    ] as const) {
      const { page, driver } = buildScenario({ bannerKind: kind });
      const snap = await driver.observe();
      expect(snap.standaloneError).toEqual({ observed: true, detail: expectedDetail, retryVisible: true });
      expect(page.actions).toEqual([]);
    }

    // Negative / counterexample cases: must NOT falsely detect standaloneError
    for (const scenario of [
      { bannerKind: "before-latest" as const },
      { bannerKind: "after-composer" as const },
      { bannerKind: "inside-turn" as const },
      { bannerKind: "inside-code" as const },
      { bannerKind: "toast" as const },
      { bannerKind: "generic-alert" as const },
      { bannerKind: "none" as const },
      { bannerKind: "alert-ko" as const, stopVisible: true },
      { bannerKind: "alert-ko" as const, streamingActive: true },
      { bannerKind: "alert-ko" as const, latestComplete: true },
    ]) {
      const { driver } = buildScenario(scenario);
      const snap = await driver.observe();
      expect(snap.standaloneError).toBeUndefined();
    }
  });

  test("uses narrow fill/send actions and waits on DOM mutations instead of polling", async () => {
    const page = new FakePage();
    const driver = new ChatGptDomSurfaceDriver(page);
    const before = await driver.observe();
    await driver.replaceComposerText("composer:primary", "new prompt");
    await driver.activateSend("send:composer:primary");
    expect(page.actions).toEqual([
      "fill:composer:primary",
      "send:send:composer:primary",
    ]);

    const unchanged = structuredClone(page.raw);
    page.mutations.push(() => { page.raw = structuredClone(unchanged); });
    page.mutations.push(() => {
      page.raw = {
        ...page.raw,
        turns: [...page.raw.turns, { key: "assistant:t1", role: "assistant", parentUserTurnKey: "user:t1", phase: "streaming" }],
      };
    });
    const changed = await driver.waitForChange((await driver.observe()).revision);
    expect(changed.turns.at(-1)).toEqual({
      key: "assistant:t1",
      role: "assistant",
      parentUserTurnKey: "user:t1",
      phase: "streaming",
    });
    expect(changed.revision).not.toBe(before.revision);
  });

  test("clears one exact composer through trusted focused keyboard input", async () => {
    const page = new FakePage();
    const driver = new ChatGptDomSurfaceDriver(page);

    await driver.clearComposerText("composer:primary");

    expect(page.actions).toEqual(["clear-focused"]);
    expect(page.raw.composers[0]?.text).toBe("");
  });

  test("connector action is exact-name scoped and prompt append preserves the selected connector identity", async () => {
    const page = new FakePage();
    page.raw.composers[0]!.text = "";
    const driver = new ChatGptDomSurfaceDriver(page);

    await driver.selectConnector("composer:primary", "ChatGPT Tela Development");
    await driver.appendComposerText("composer:primary", " payload");
    const snapshot = await driver.observe();

    expect(page.actions).toEqual([
      "connector-focus:ChatGPT Tela Development",
      "type:@ChatGPT Tela Development",
      "pointer:25,40",
      "append:composer:primary",
    ]);
    expect(snapshot.composers[0]?.connectorFingerprints)
      .toEqual([digest("ChatGPT Tela Development")]);
    expect(snapshot.composers[0]?.textFingerprint).toBe(digest("payload"));
  });

  test.each(["moved", "replaced", "lossy"] as const)("mention click requires the exact connector row, not an exact query (%s)", async scenario => {
    const name = "Fixture Remote (Device-14)";
    const page = new FakePage();
    page.raw.url = "https://chatgpt.com/c/retained";
    page.raw.composers[0]!.text = "";
    if (scenario === "lossy") {
      const type = page.typeFocusedEditable.bind(page);
      page.typeFocusedEditable = async text => {
        await type(text);
        page.raw.composers[0]!.text = text.replace("(", "");
      };
    }
    const makeRow = (label: string, top: () => number) => {
      const row = new FixtureElement();
      row.innerText = row.textContent = label;
      row.getBoundingClientRect = () => ({ left: 15, top: top(), width: 20, height: 20 });
      return row;
    };
    let moved = false;
    let wanted = makeRow(name, () => moved ? 70 : 30);
    const other = makeRow("Unrelated connector", () => moved ? 30 : 70);
    const rows = () => [wanted, other];
    const root = new FixtureElement();
    root.querySelectorAll = selector => selector === "body *" || selector.includes("__menu-item") ? rows() : [];
    const hit = (_x: number, y: number) => rows().find(row => {
      const rect = row.getBoundingClientRect();
      return rect.top <= y && y < rect.top + rect.height;
    });
    const evaluate = page.evaluate.bind(page);
    page.evaluate = async <Argument, Result>(source: string, argument: Argument): Promise<Result> => {
      if (source.includes("ChatGPT connector target lookup timed out")) {
        return runInNewContext(`(${source})(argument)`, {
          argument, document: Object.assign(root, { documentElement: root, elementFromPoint: hit }),
          HTMLElement: FixtureElement, URL, location: new URL(page.raw.url),
          innerWidth: 800, innerHeight: 600,
          getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        }) as Result;
      }
      return evaluate(source, argument);
    };
    const attempted: number[] = [], dispatched: number[] = [];
    const pointer = page.pointerClick.bind(page);
    page.pointerClick = async (point, signal, revalidate) => {
      attempted.push(point.y);
      if (attempted.length === 1 && scenario !== "lossy") {
        if (scenario === "moved") moved = true;
        else wanted = makeRow(name, () => 30);
      }
      expect(revalidate).toBeDefined();
      if (!await revalidate!()) throw new BrowserPointerTargetChangedError();
      expect(hit(point.x, point.y)).toBe(wanted);
      dispatched.push(point.y);
      await pointer(point, signal);
    };
    await new ChatGptDomSurfaceDriver(page).selectConnector("composer:primary", name, undefined, undefined, () => true);
    expect(attempted).toEqual(scenario === "moved" ? [40, 80] : scenario === "replaced" ? [40, 40] : [40]);
    expect(dispatched).toEqual([scenario === "moved" ? 80 : 40]);
    expect(page.raw.composers[0]!.connectorNames).toEqual([name]);
  });

  test.each(["other_chip", "attachment", "revoked", "lossy_no_row"] as const)("mention selection does not click or clear an unproven composer (%s)", async scenario => {
    const page = new FakePage();
    const composer = page.raw.composers[0]!;
    composer.text = "";
    let scope = true;
    const type = page.typeFocusedEditable.bind(page);
    page.typeFocusedEditable = async text => {
      await type(text);
      const current = page.raw.composers[0]!;
      if (scenario === "other_chip") current.connectorNames = ["Other connector"];
      if (scenario === "attachment") current.attachmentNames = ["file.txt"];
      if (scenario === "revoked") scope = false;
      if (scenario === "lossy_no_row") {
        current.text = text.replace("(", "");
        page.forceMentionFailure = true;
      }
    };
    const drafts = new ComposerDraftStore();
    const driver = new ChatGptDomSurfaceDriver(page);
    await expect(driver.selectConnector("composer:primary", "Fixture (Device)", undefined, drafts, () => scope))
      .rejects.toThrow("connector selection failed");
    expect(page.actions.filter(action => action.startsWith("pointer:") || action === "clear-focused")).toEqual([]);
    if (scenario === "lossy_no_row") {
      expect(page.raw.composers[0]!.text).toBe("@Fixture Device)");
      expect(await driver.recoverOwnedComposerDraft(await driver.observe(), drafts)).toBeUndefined();
    }
  });

  test.each(["owned", "revoked", "unproven", "plain_text", "lossy_text"] as const)("wrong connector cleanup requires a live owned chip (%s)", async scenario => {
    const page = new FakePage();
    page.raw.url = "https://chatgpt.com/c/retained";
    page.raw.composers[0]!.text = "";
    const events: Array<Record<string, unknown>> = [];
    const stop = observeDiagnosticEvents(row => { if (row.event === "chatgpt_tela_connector") events.push(row); });
    const drafts = new ComposerDraftStore();
    let scope = true;
    if (scenario === "lossy_text") {
      const type = page.typeFocusedEditable.bind(page);
      page.typeFocusedEditable = async text => {
        await type(text);
        page.raw.composers[0]!.text = text.slice(0, -1);
      };
    }
    const pointer = page.pointerClick.bind(page);
    page.pointerClick = async (point, signal, revalidate) => {
      await pointer(point, signal, revalidate);
      if (point.x === 25) {
        page.raw.composers[0]!.connectorNames = scenario === "plain_text" ? [] : ["PRIVATE_WRONG_CHIP"];
        page.raw.composers[0]!.text = scenario === "plain_text" ? "PRIVATE_WRONG_CHIP " : "";
        if (scenario === "revoked") scope = false;
      }
    };
    page.forceAddContextObservationFailure = true;
    const owner = scenario === "unproven" ? undefined : () => scope;
    try {
      await expect(new ChatGptDomSurfaceDriver(page).selectConnector("composer:primary", "PRIVATE_WANTED", undefined, drafts, owner))
        .rejects.toThrow("connector selection failed");
      const cleared = scenario === "owned";
      expect(page.actions.filter(action => action === "clear-focused")).toHaveLength(cleared ? 1 : 0);
      expect(page.raw.composers[0]!.connectorNames).toEqual(cleared || scenario === "plain_text" ? [] : ["PRIVATE_WRONG_CHIP"]);
      expect(page.raw.composers[0]!.text).toBe(scenario === "plain_text" ? "PRIVATE_WRONG_CHIP " : "");
      expect(events.find(row => row.stage === "selection_readback_unproven"))
        .toMatchObject({ different_chip: scenario !== "plain_text", observed_chars: "PRIVATE_WRONG_CHIP ".length });
      expect(JSON.stringify(events)).not.toContain("PRIVATE_WRONG_CHIP");
      expect(JSON.stringify(events)).not.toContain("PRIVATE_WANTED");
      // A later invocation sees the remaining draft as somebody else's.
      if (!cleared) {
        const restarted = new ChatGptDomSurfaceDriver(page);
        expect(await restarted.recoverOwnedComposerDraft(await restarted.observe(), drafts)).toBeUndefined();
        expect(page.actions.filter(action => action === "clear-focused")).toHaveLength(0);
      }
    } finally { stop?.(); }
  });

  test("add-context exact connector uses bounded keyboard highlight before pointer fallback", async () => {
    const page = new FakePage();
    page.raw.composers[0]!.text = "";
    page.forceMentionFailure = true;
    const driver = new ChatGptDomSurfaceDriver(page);

    await driver.selectConnector("composer:primary", "ChatGPT Tela");

    expect(page.raw.composers[0]?.connectorNames).toEqual(["ChatGPT Tela"]);
    expect(page.actions).toContain("pointer:10,20");
    expect(page.actions.filter(action => action === "key:ArrowDown")).toHaveLength(2);
    expect(page.actions).toContain("key:Enter");
    expect(page.actions).not.toContain("pointer:75,80");
  });

  test.each(["direct", "more", "occluded", "duplicate", "detail-link", "link-and-selection"] as const)("connector picker prepares the exact selection control before trusted input (%s)", async scenario => {
    const connectorName = "Fixture connector";
    const row = new FixtureElement({ "data-fixture-tag": "BUTTON", "data-highlighted": "false" });
    row.innerText = row.textContent = connectorName;
    row.closest = selector => selector?.startsWith("button,") ? row : null;
    const other = new FixtureElement({ "data-fixture-tag": "BUTTON", "data-highlighted": "" });
    other.innerText = other.textContent = "Another integration";
    const more = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    more.innerText = more.textContent = "More";
    const duplicate = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    duplicate.innerText = duplicate.textContent = connectorName;
    duplicate.closest = selector => selector?.startsWith("button,") ? duplicate : null;
    const link = new FixtureElement({ "data-fixture-tag": "A", href: "/apps/fixture", role: "option", tabindex: "0" });
    link.innerText = link.textContent = connectorName;
    link.closest = selector => selector === "a[href]" || selector?.startsWith("button,") ? link : null;
    const history = new FixtureElement({ "data-turn-key": "previous" });
    const historicalLabel = new FixtureElement({ "data-fixture-tag": "BUTTON" });
    historicalLabel.innerText = historicalLabel.textContent = connectorName;
    historicalLabel.closest = selector => selector?.includes("[data-turn-key]") ? history : null;
    let scrolled = false, catalogOpen = false;
    row.getBoundingClientRect = () => ({ left: 100, top: scrolled ? 150 : -300, width: 100, height: 20 });
    row.scrollIntoView = () => { scrolled = true; };
    more.getBoundingClientRect = () => ({ left: 100, top: 50, width: 100, height: 20 });
    const catalog = scenario === "more" || scenario === "detail-link" || scenario === "link-and-selection";
    const catalogRows = scenario === "detail-link" ? [link] : scenario === "link-and-selection" ? [link, row] : [row];
    const rows = () => catalog ? (catalogOpen ? [historicalLabel, other, ...catalogRows] : [historicalLabel, other, more])
      : scenario === "duplicate" ? [other, row, duplicate] : [other, row];
    const root = new FixtureElement();
    root.querySelectorAll = selector => selector === "body *" || selector.includes('button[data-list-navigation-item="true"]') ? rows() : [];
    const hit = (x: number, y: number) => x === 150 && y === 60 ? more
      : x === 150 && y === 160 && scrolled && scenario !== "occluded" ? row : other;
    const page = new FakePage();
    page.raw.url = "https://chatgpt.com/c/retained";
    page.raw.composers[0]!.text = "";
    page.forceMentionFailure = true;
    const evaluate = page.evaluate.bind(page);
    page.evaluate = async <Argument, Result>(source: string, argument: Argument): Promise<Result> => {
      if (source.includes("ChatGPT add-context menu exposed no recognized connector path")
        || source.includes("ChatGPT context picker did not expose one exact connector")
        || source.includes("clickableShapes: shapes")) {
        return runInNewContext(`(${source})(argument)`, {
          argument, document: Object.assign(root, { documentElement: root, elementFromPoint: hit }),
          HTMLElement: FixtureElement, HTMLButtonElement: FixtureElement, URL, location: new URL(page.raw.url),
          innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        }) as Result;
      }
      return evaluate<Argument, Result>(source, argument);
    };
    const press = page.pressKey.bind(page);
    page.pressKey = async key => {
      if (key === "ArrowDown") { page.actions.push("key:ArrowDown"); return; }
      await press(key);
    };
    const pointer = page.pointerClick.bind(page);
    page.pointerClick = async (point, signal, revalidate) => {
      if (point.x === 10 && point.y === 20) return pointer(point, signal, revalidate);
      expect(revalidate).toBeDefined();
      if (!await revalidate!()) throw new BrowserPointerTargetChangedError();
      page.actions.push(`pointer:${point.x},${point.y}`);
      if (point.x === 150 && point.y === 60 && catalog) { catalogOpen = true; return; }
      if (point.x !== 150 || point.y !== 160 || hit(point.x, point.y) !== row) throw Error("fixture refused unproven pointer");
      page.raw.composers[0]!.connectorNames = [connectorName];
    };
    const selected = new ChatGptDomSurfaceDriver(page).selectConnector("composer:primary", connectorName);
    if (scenario === "occluded" || scenario === "duplicate" || scenario === "detail-link") {
      await expect(selected).rejects.toThrow("connector selection failed");
      expect(page.raw.composers[0]?.connectorNames).toEqual([]);
      expect(page.actions.filter(action => action.startsWith("pointer:") && action !== "pointer:10,20"))
        .toEqual(scenario === "detail-link" ? ["pointer:150,60"] : []);
    } else {
      await selected;
      expect(scrolled).toBe(true);
      expect(page.raw.composers[0]?.connectorNames).toEqual([connectorName]);
      expect(page.actions.filter(action => action === "pointer:150,160")).toHaveLength(1);
      expect(page.actions.filter(action => action === "key:ArrowDown")).toHaveLength(scenario === "direct" ? 1 : 0);
      expect(page.actions).not.toContain("key:Enter");
    }
    expect(page.actions.some(action => action.startsWith("send:"))).toBe(false);
  });

  test.each(["same-route", "returned-route", "wrong-route", "no-pill", "wrong-pill", "ambiguous-composer"] as const)(
    "connector proof waits for the original conversation and exact selected pill (%s)", async scenario => {
      const page = new FakePage();
      const original = "https://chatgpt.com/c/retained";
      const connectorName = "Fixture connector";
      page.raw.url = original;
      page.raw.composers[0]!.text = "";
      const root = new FixtureElement();
      const composer = new FixtureElement();
      const pill = new FixtureElement({ "data-keyword": connectorName });
      const pillSelector = '[data-id^="plugin:"][data-keyword]';
      const composerSelector = CHATGPT_CURRENT_COMPOSER_SELECTOR;
      let renderedComposers: FixtureElement[] = [];
      root.querySelectorAll = selector => selector === composerSelector ? renderedComposers : [];
      let renderedPills: FixtureElement[] = [];
      composer.querySelectorAll = selector => selector.includes(pillSelector) ? renderedPills : [];
      let onMutation: (() => void) | undefined;
      let onDeadline: (() => void) | undefined;
      let disconnected = false;
      let proofError: unknown;
      let proven = false;
      let proofCalls = 0;
      const evaluate = page.evaluate.bind(page);
      page.evaluate = async <Argument, Result>(source: string, argument: Argument): Promise<Result> => {
        if (!source.includes("ChatGPT connector activation timed out")) {
          // A failed proof may enter the fallback path, but must not accept a
          // later mock connector selection in this regression.
          if (proofCalls > 0 && source.includes("ChatGPT add-context menu exposed no recognized connector path")) {
            throw Error("fixture disallows another connector activation");
          }
          return evaluate<Argument, Result>(source, argument);
        }
        proofCalls += 1;
        if (scenario !== "same-route") page.raw.url = "https://chatgpt.com/apps/fixture";
        const pending = runInNewContext(`(${source})(argument)`, {
          argument, document: Object.assign(root, { documentElement: root }),
          location: {
            get origin() { return new URL(page.raw.url).origin; },
            get pathname() { return new URL(page.raw.url).pathname; },
          },
          HTMLElement: FixtureElement,
          getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
          MutationObserver: class {
            constructor(callback: () => void) { onMutation = callback; }
            observe() {}
            disconnect() { disconnected = true; }
          },
          setTimeout(callback: () => void, milliseconds: number) {
            expect(milliseconds).toBe(5000);
            onDeadline = callback;
            return 1;
          },
          clearTimeout() {},
        }) as Promise<Result>;
        const tracked = pending.then(result => { proven = true; return result; }, error => { proofError = error; });
        expect(onMutation).toBeDefined();
        // Even an exact pill in a different conversation is not proof.
        if (scenario !== "same-route") {
          page.raw.url = "https://chatgpt.com/c/other";
          renderedComposers = [composer];
          renderedPills = [pill];
          onMutation!();
          expect(disconnected).toBe(false);
        }
        if (scenario !== "wrong-route") {
          page.raw.url = original;
          renderedComposers = scenario === "ambiguous-composer" ? [composer, new FixtureElement()] : [composer];
          renderedPills = [];
          onMutation!();
          if (scenario !== "ambiguous-composer") {
            expect(disconnected).toBe(false);
            if (scenario !== "no-pill") {
              renderedPills = scenario === "wrong-pill" ? [new FixtureElement({ "data-keyword": "Other connector" })] : [pill];
              onMutation!();
            }
          }
        }
        if (!disconnected) onDeadline!();
        const result = await tracked;
        expect(disconnected).toBe(true);
        if (proofError) throw proofError;
        return result as Result;
      };
      const selected = new ChatGptDomSurfaceDriver(page).selectConnector("composer:primary", connectorName);
      if (scenario === "same-route" || scenario === "returned-route") {
        await selected;
        expect(proven).toBe(true);
        expect(page.raw.url).toBe(original);
      } else {
        await expect(selected).rejects.toThrow("connector selection failed");
        expect(proven).toBe(false);
        expect(String(proofError)).toContain(scenario === "wrong-route" ? "original_route=false"
          : scenario === "no-pill" ? "selected_count=0"
          : scenario === "wrong-pill" ? "selected a different connector" : "not uniquely addressable");
        if (scenario === "wrong-route") expect(page.actions).not.toContain("clear-focused");
      }
      expect(proofCalls).toBe(1);
      expect(page.actions.filter(action => action === "pointer:25,40")).toHaveLength(1);
      expect(page.actions.some(action => action.startsWith("send:"))).toBe(false);
    });

  test("route departure retains the exact mention record without touching either a foreign route or partial text", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tela-owned-mention-"));
    const original = "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111";
    const other = "https://chatgpt.com/c/22222222-2222-4222-8222-222222222222";
    const page = new FakePage();
    page.raw.url = original;
    page.raw.composers[0]!.text = "";
    const originalType = page.typeFocusedEditable.bind(page);
    page.typeFocusedEditable = async text => {
      await originalType(text);
      page.raw.url = other;
      page.raw.composers[0]!.text = "keep the other conversation";
      page.forceMentionFailure = true;
    };
    try {
      const store = new ComposerDraftStore(directory);
      const driver = new ChatGptDomSurfaceDriver(page);
      await expect(driver.selectConnector("composer:primary", "ChatGPT Tela", undefined, store))
        .rejects.toThrow("cleanup incomplete");
      expect(page.raw.composers[0]!.text).toBe("keep the other conversation");
      expect(page.actions).not.toContain("clear-focused");
      expect(new ComposerDraftStore(directory).pending(original)[0]?.text).toBe("@ChatGPT Tela");
      expect(new ComposerDraftStore(directory).pending(other)).toEqual([]);
      page.raw.composers[0]!.text = "@ChatGPT Tela";
      expect(await driver.recoverOwnedComposerDraft(await driver.observe(), new ComposerDraftStore(directory))).toBeUndefined();
      expect(page.raw.composers[0]!.text).toBe("@ChatGPT Tela");
      expect(page.actions).not.toContain("clear-focused");

      // New process/provider on the original profile and conversation.
      page.raw.url = original;
      page.raw.composers[0]!.text = "@ChatG";
      expect(await driver.recoverOwnedComposerDraft(await driver.observe(), new ComposerDraftStore(directory))).toBeUndefined();
      expect(page.raw.composers[0]!.text).toBe("@ChatG");
      page.raw.composers[0]!.text = "@ChatGPT Tela";
      const recovered = await driver.recoverOwnedComposerDraft(await driver.observe(), new ComposerDraftStore(directory));
      expect(recovered?.composers[0]?.textLength).toBe(0);
      expect(page.raw.composers[0]!.text).toBe("");

      // A similar but non-matching draft is not owned by this record.
      page.raw.composers[0]!.text = "@ChatG other";
      const before = page.actions.length;
      expect(await driver.recoverOwnedComposerDraft(await driver.observe(), new ComposerDraftStore(directory))).toBeUndefined();
      expect(page.raw.composers[0]!.text).toBe("@ChatG other");
      expect(page.actions).toHaveLength(before);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("readiness recovers exact recorded drafts and refuses partial or different user drafts", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tela-owned-readiness-"));
    const page = new FakePage();
    page.raw.url = "https://chatgpt.com/c/11111111-1111-4111-8111-111111111111";
    const store = new ComposerDraftStore(directory);
    const record = store.begin(page.raw.url, "mention", "@ChatGPT Tela", "ChatGPT Tela");
    store.finish(record);
    const host = new ControlledBrowserHost(async () => ({
      async navigate() {}, async reveal() {}, async hide() {}, async close() {},
      capability(capability) { return capability === BROWSER_PAGE_AUTOMATION ? page as never : undefined; },
    }));
    try {
      const lease = await host.acquire({ taskId: "task-1", epochId: "epoch-1" });
      const provider = new ChatGptSemanticProvider({ profileUserDataDir: directory });
      page.raw.composers[0]!.text = "@ChatGPT";
      expect((await provider.observeCapabilities(lease)).state).toBe("probable");
      expect(page.raw.composers[0]!.text).toBe("@ChatGPT");
      page.raw.composers[0]!.text = "@ChatGPT Tela";
      expect((await provider.observeCapabilities(lease)).state).toBe("proven");
      expect(page.raw.composers[0]!.text).toBe("");
      page.raw.composers[0]!.text = "@ChatGPT my own question";
      expect((await provider.observeCapabilities(lease)).state).toBe("probable");
      expect(page.raw.composers[0]!.text).toBe("@ChatGPT my own question");
    } finally {
      await host.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each(["canonical", "provisional"] as const)("accepted prompt survives restart and moves to the proven conversation (%s)", async route => {
    const directory = mkdtempSync(join(tmpdir(), "tela-owned-prompt-"));
    const canonical = "https://chatgpt.com/c/33333333-3333-4333-8333-333333333333";
    const provisional = "https://chatgpt.com/c/local-chatgpt:33333333-3333-4333-8333-333333333333";
    const page = new FakePage();
    page.raw.composers[0]!.text = "";
    page.raw.turns = [];
    let sent = "";
    // Read the actual inserted payload, then emulate the server-assigned conversation.
    page.mutations.push(() => {
      sent = page.raw.composers[0]!.text;
      expect(new ComposerDraftStore(directory).pending("https://chatgpt.com/")[0]?.text).toBe(sent);
      page.raw.url = route === "canonical" ? canonical : provisional;
      page.raw.composers[0]!.text = "";
      page.raw.turns = [{ key: "user:accepted", role: "user", contentText: sent }];
    });
    const host = new ControlledBrowserHost(async () => ({
      async navigate() {}, async reveal() {}, async hide() {}, async close() {},
      capability(capability) { return capability === BROWSER_PAGE_AUTOMATION ? page as never : undefined; },
    }));
    try {
      const lease = await host.acquire({ taskId: "task-1", epochId: "task-1" });
      const provider = new ChatGptSemanticProvider({ profileUserDataDir: directory });
      const submitted = await provider.submitPrompt(lease, {
        sessionId: "task-1", turnId: "turn-1", prompt: "hello ".repeat(40),
      });
      expect(submitted.state).toBe("proven");
      expect(sent).toBe("hello ".repeat(40));
      const stored = new ComposerDraftStore(directory);
      expect(stored.pending("https://chatgpt.com/").filter(record => record.route === "https://chatgpt.com/")).toEqual([]);
      if (route === "provisional") {
        expect(stored.pending(provisional)[0]?.text).toBe(sent);
        page.raw.url = canonical;
        if (submitted.state !== "proven") throw new Error("fixture send not proven");
        page.raw.turns.push({ key: "assistant:accepted", role: "assistant", parentUserTurnKey: "user:accepted", phase: "complete", text: "done" });
        expect((await provider.waitForTurnEvent(lease, submitted.value)).state).toBe("proven");
        expect(stored.pending(provisional).filter(record => record.route === provisional)).toEqual([]);
      }
      expect(stored.pending(canonical)[0]?.text).toBe(sent);

      // ChatGPT can restore an accepted prompt in the new-chat composer or
      // a different conversation on the same profile (observed in 202e8de2).
      const restarted = new ChatGptSemanticProvider({ profileUserDataDir: directory });
      const other = "https://chatgpt.com/c/44444444-4444-4444-8444-444444444444";
      const changed = (sent[0] === "x" ? "y" : "x") + sent.slice(1);
      const beforeSends = page.actions.filter(action => action.startsWith("send:")).length;
      for (const restoredRoute of ["https://chatgpt.com/", other, canonical]) {
        page.raw.url = restoredRoute;
        for (const notOwned of [changed, sent.slice(0, 100), sent + " edited by the user"]) {
          page.raw.composers[0]!.text = notOwned;
          expect((await restarted.observeCapabilities(lease)).state).toBe("probable");
          expect(page.raw.composers[0]!.text).toBe(notOwned);
        }
        page.raw.composers[0]!.text = sent;
        expect((await restarted.observeCapabilities(lease)).state).toBe("proven");
        expect(page.raw.composers[0]!.text).toBe("");
      }
      // Recovery only clears; it never submits a restored prompt or moves its record.
      expect(page.actions.filter(action => action.startsWith("send:"))).toHaveLength(beforeSends);
      expect(stored.pending(other)).toEqual([]);
      expect(stored.pending(canonical)[0]?.text).toBe(sent);
      page.raw.url = other;
      page.raw.composers[0]!.text = sent;
      expect((await new ChatGptSemanticProvider().observeCapabilities(lease)).state).toBe("probable");
      expect(page.raw.composers[0]!.text).toBe(sent);
    } finally {
      await host.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("failed connector preparation records bounded visible structure without card or account text", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tela-connector-failure-observation-"));
    const file = join(directory, "events.jsonl");
    const previous = process.env.TELA_DIAGNOSTIC_FILE;
    process.env.TELA_DIAGNOSTIC_FILE = file;
    try {
      const page = new FakePage();
      page.raw.composers[0]!.text = "";
      page.forceMentionFailure = true;
      page.forceAddContextObservationFailure = true;
      await expect(new ChatGptDomSurfaceDriver(page).selectConnector("composer:primary", "PRIVATE_CONNECTOR_NAME"))
        .rejects.toThrow("connector selection failed");
      const events = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(events.find(row => row.stage === "selection_failed")).toMatchObject({
        reason_class: "selection_unproven", structure_observed: true,
        visible_composers: 1, visible_add_context_controls: 1,
        visible_menus: 0, visible_candidate_rows: 0,
      });
      expect(JSON.stringify(events)).not.toContain("PRIVATE_CONNECTOR_NAME");
      expect(page.raw.composers[0]?.connectorNames).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
      else process.env.TELA_DIAGNOSTIC_FILE = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("semantic provider can derive its product driver from generic page automation", async () => {
    const page = new FakePage();
    page.raw.composers[0]!.text = "";
    page.raw.turns = [];
    const host = new ControlledBrowserHost(async () => ({
      async navigate() {},
      async reveal() {},
      async hide() {},
      async close() {},
      capability(capability) {
        return capability === BROWSER_PAGE_AUTOMATION ? page as never : undefined;
      },
    }));
    const lease = await host.acquire({ taskId: "task-1", epochId: "epoch-1" });
    try {
      const observation = await new ChatGptSemanticProvider().observeCapabilities(lease);
      expect(observation.state).toBe("proven");
    } finally {
      await host.close();
    }
  });

  test("inspectComposerDraft returns a bounded single-line preview without exposing text in observe snapshots", async () => {
    const longDraft = "안녕하세요\n" + "가".repeat(120);
    const composer = new FixtureElement({ contenteditable: "true" });
    composer.childNodes = [{ nodeType: 3, textContent: longDraft }];
    const page: BrowserPageAutomation = {
      async evaluate<A, R>(source: string, argument?: A): Promise<R> {
        const fn = new Function("document", "HTMLElement", `return (${source});`)(
          {
            querySelectorAll: () => [composer],
            getSelection: () => null,
          },
          FixtureElement,
        );
        return fn(argument) as R;
      },
      async pointerMove() {},
      async pointerClick() {},
      async typeFocusedEditable() {},
      async insertFocusedText() {},
      async pressKey() {},
      async pressPrimaryShortcut() {},
      async clearFocusedEditable() {},
      async mutationRevision() { return 1; },
      async waitForDomMutation() { return 1; },
    };
    const driver = new ChatGptDomSurfaceDriver(page);
    const inspected = await driver.inspectComposerDraft("composer:primary");
    expect(inspected).toEqual({
      length: longDraft.length,
      preview: "안녕하세요 " + "가".repeat(74),
      truncated: true,
    });
    expect(Array.from(inspected!.preview).length).toBe(80);
  });

  test("observe does not scan sidebar a[href] links on hot-path conversation snapshots", async () => {
    const convId = "55555555-1111-4111-8111-111111111111";
    const nav = new FixtureElement({ "data-fixture-tag": "NAV" });
    const link = new FixtureElement({ "data-fixture-tag": "A", href: "/c/" + convId });
    link.innerText = link.textContent = "[Tela Agent] Confidential Chat";
    link.closest = selector => selector?.includes("nav") ? nav : null;
    const root = new FixtureElement({}, { "a[href]": [link] });
    let hrefScans = 0;
    const origQsa = root.querySelectorAll.bind(root);
    root.querySelectorAll = (selector: string) => {
      if (selector === "a[href]") hrefScans++;
      return origQsa(selector);
    };
    const page = new RendererFixturePage(root);
    page.raw.url = "https://chatgpt.com/c/" + convId;
    const snapshot = await new ChatGptDomSurfaceDriver(page).observe();
    expect(hrefScans).toBe(0);
    expect("sidebarHistoryPrefix" in snapshot).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain("Confidential");
  });

});
