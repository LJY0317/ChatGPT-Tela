import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { BROWSER_DOCUMENT_LIFETIME, BROWSER_INPUT_OWNERSHIP, BROWSER_MAIN_FRAME_HTTP_STATUS, BROWSER_PAGE_AUTOMATION,
  ControlledBrowserHost, type BrowserPageAutomation } from "@tela/browser-host";
import { diagnosticFingerprint, observeDiagnosticEvents, structuralDiagnosticEvent, withDiagnosticContext, type StructuralDiagnosticEvent } from "@tela/core";
import { conversationBodyFingerprint, FileTranscriptArchive, type ArchivedDelegationTranscript } from "@tela/web-delegation-core";
import { CHATGPT_SURFACE_DRIVER, ChatGptWebDelegationAdapter, chatGptWebFamilyKey, historyConversationFingerprint, type ChatGptSurfaceDriver, type ChatGptSurfaceSnapshot, type ChatGptTurnObservation } from "./index";
import { inspectChatGptConversation, inspectChatGptConversationDetail, type ChatGptOwnershipReason } from "./conversation-ownership";

const account = "a".repeat(64);
const id = "00000000-1111-2222-3333-444444444444";
const convFp = historyConversationFingerprint("chatgpt", id)!;
const url = "https://chatgpt.com/c/" + id;
const owned = [{ key: "user:1", role: "user", contentFingerprint: conversationBodyFingerprint("question") },
  { key: "assistant:1", role: "assistant", parentUserTurnKey: "user:1", phase: "complete", text: "answer" }] as const;

// Execute the actual renderer observation script against a small, role-based
// fixture. The fake trusted-input transport is the only writer of the UI.
class Element {
  readonly selectors: Record<string, Element[]> = {};
  parentElement: Element | null = null;
  innerText = "";
  textContent = "";
  type = "text";
  checked = false;
  disabled = false;
  readOnly = false;
  value = "";
  style: { display?: string; visibility?: string; pointerEvents?: string } = {};
  constructor(readonly attributes: Record<string, string> = {}, readonly x = 0, readonly sidebar = false) {}
  get id() { return this.attributes.id ?? ""; }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  querySelectorAll(selector: string) { return this.selectors[selector] ?? []; }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string) { return selector.includes("sidebar") && this.sidebar ? this : null; }
  contains(element: Element): boolean { return element === this || Object.values(this.selectors).some(list => list.includes(element)); }
  getClientRects() { return [this.getBoundingClientRect()]; }
  getBoundingClientRect() { return { left: this.x - 1, top: 9, width: 2, height: 2 }; }
  matches(selector: string) { return selector === "input[type=checkbox]" ? this.type === "checkbox" : this.disabled; }
}

type TriggerFailureMode =
  | "trigger_missing"
  | "trigger_hidden"
  | "trigger_ambiguous"
  | "trigger_disabled"
  | "trigger_pointer_events_none"
  | "trigger_occluded_in_row"
  | "trigger_occluded_external"
  | "menu_open"
  | "dialog_open"
  | "title_changed"
  | "link_missing";

function fixture(options: { lateRoute?: boolean; maxLength?: number; clipPrefix?: boolean; triggerFailure?: TriggerFailureMode; readbackStalls?: boolean } = {}) {
  let route = "https://chatgpt.com/";
  let phase: "closed" | "menu" | "dialog" | "editor" = "closed";
  let title = "Original title", editorValue = "", focused = false;
  let checked = false, removed = false, http404 = false, notice = false, verify = true;
  let redirectHomeOnMissing = false, unavailableId: string | undefined;
  let hydrating = false, pendingTitle: string | undefined, humanDuringTitleWait = false;
  let option: "files" | "absent" | "unknown" = "files";
  let dialogTitle = title, observedAccount = account, linkedMenu = true;
  let turns: readonly ChatGptTurnObservation[] = owned;
  let opens = 0, hovered = false, selfClosing = 0;
  let hoverOnlyTrigger = false, menuNeverOpens = false, coveredMenuItem = false;
  let changeDuringEdit: string | undefined, changeDuringConfirm: string | undefined;
  let replacements = 0, confirmations = 0;
  let editorFailure: { menuOpen: boolean; dialogOpen?: boolean; visibleInputs?: number } | undefined;
  let triggerProbeCount = 0;
  let titleProbeCount = 0;
  let failTitleProbe = false;
  const clicks: number[] = [], navigations: string[] = [];
  const boundary = new AbortController();
  let inputRevision = 0;
  let inputBoundary = new AbortController();
  const humanInput = () => { inputBoundary.abort(); inputBoundary = new AbortController(); inputRevision++; };
  let publishLateRoute: (() => Promise<void>) | undefined;
  const named = (node: Element, value: string) => { node.innerText = node.textContent = value; return node; };
  const page = {
    async evaluate<Argument, Result>(source: string, argument: Argument): Promise<Result> {
      if (source.includes("getAnimations") && phase === "menu" && selfClosing > 0) { selfClosing--; phase = "closed"; }
      if (source.includes('execCommand("insertText"') && changeDuringEdit !== undefined) editorValue = changeDuringEdit;
      if (!source.includes("const { id, stage, action, title } = request") && !source.includes("clicked_item_gone")) return { state: "signed-in", accountFingerprint: observedAccount,
        containerFingerprint: "c".repeat(64), accountStructure: "personal" } as Result;
      const req = argument as { stage?: string } | null;
      if (req?.stage === "title") {
        titleProbeCount++;
        if (failTitleProbe) throw new Error("simulated title probe error");
      }
      if (req?.stage === "trigger") {
        triggerProbeCount++;
        if (options.triggerFailure === "title_changed") title = "Changed during trigger";
        if (options.triggerFailure === "menu_open") phase = "menu";
        if (options.triggerFailure === "dialog_open") phase = "dialog";
      }
      const link = named(new Element({ href: "/c/" + id }, 1, true), title);
      const trigger = new Element({ "aria-haspopup": "menu", "aria-expanded": phase === "menu" ? "true" : "false", id: "trigger", "aria-controls": "chat-menu" }, 10);
      const trigger2 = new Element({ "aria-haspopup": "menu", "aria-expanded": "false", id: "trigger-2" }, 11);
      const overlay = new Element({ "aria-label": "overlay" }, 99);
      if (options.triggerFailure === "trigger_hidden") trigger.style.visibility = "hidden";
      if (options.triggerFailure === "trigger_disabled") trigger.disabled = true;
      if (options.triggerFailure === "trigger_pointer_events_none") trigger.style.pointerEvents = "none";
      // Observed live: the row's menu button sits four levels above its link.
      let row = link;
      for (let depth = 0; depth < 4; depth++) {
        const parent = new Element({}, 0, true);
        parent.selectors["a[href]"] = [link];
        row = row.parentElement = parent;
      }
      row.selectors['button[aria-haspopup=menu],[role=button][aria-haspopup=menu]'] =
        options.triggerFailure === "trigger_missing" ? []
        : options.triggerFailure === "trigger_ambiguous" ? [trigger, trigger2]
        : hoverOnlyTrigger && !hovered ? [] : [trigger];
      const rename = named(new Element({ role: "menuitem" }, 21), "Rename");
      rename.innerText = "Rename\nR"; // A shortcut hint follows the command's name.
      const remove = named(new Element({ role: "menuitem" }, 20), "Delete");
      const menu = new Element({ role: "menu", id: linkedMenu ? "chat-menu" : "unrelated" });
      menu.selectors['[role=menuitem]'] = [rename, remove];
      const strong = named(new Element({}, 2), dialogTitle);
      const dialog = new Element({ role: "dialog", "aria-label": "Delete chat?" });
      dialog.selectors['strong,b'] = [strong];
      const confirm = named(new Element({}, 40), "Delete");
      dialog.selectors['button,[role=button]'] = [confirm];
      const checkbox = new Element({ role: "checkbox", "aria-checked": String(checked), "aria-label": option === "unknown"
        ? "Unrecognized option" : "Also move uploaded and generated files to trash" }, 30);
      dialog.selectors['input[type=checkbox],[role=checkbox]'] = option === "absent" ? [] : [checkbox];
      dialog.selectors['input,select,textarea,[role=checkbox],[role=switch],[role=radio],[aria-checked]'] = option === "absent" ? [] : [checkbox];
      const editor = Object.assign(new Element({}, 50), {
        tagName: "INPUT", maxLength: options.maxLength ?? -1,
        setSelectionRange(start: number, end: number) { if (start !== 0 || end !== 0) throw Error("wrong selection"); },
        setRangeText(this: Element, text: string) { this.value = editorValue = text; }, dispatchEvent() {},
      }); editor.value = editorValue;
      if (phase === "editor") row.selectors['input:not([type=checkbox])'] = [editor];
      const extraInputs = Array.from({ length: editorFailure?.visibleInputs ?? 0 }, () => new Element({}));
      const elements = [link, trigger, rename, remove, strong, confirm, checkbox, editor];
      const linkHiddenByFailure = options.triggerFailure === "link_missing" && req?.stage === "trigger";
      const document = {
        activeElement: focused ? editor : null,
        execCommand(_command: string, _ui: boolean, text: string) { replacements++; editor.value = editorValue = (options.clipPrefix ? text.slice(0, 3) : text) + editorValue; return true; },
        querySelectorAll(selector: string) {
          if (selector === "a[href]") return route === url && title && !removed && !http404 && !notice && !linkHiddenByFailure ? [link] : [];
          if (selector === "[role=menu]") return phase === "menu" ? [menu] : [];
          if (selector === "[role=dialog],[role=alertdialog]") return phase === "dialog" ? [dialog] : [];
          if (selector === "input,textarea,[role=textbox],[contenteditable=true]") return [...(phase === "editor" ? [editor] : []), ...extraInputs];
          return [];
        },
        getElementById() { return null; },
        elementFromPoint(x: number) {
          if (x === trigger.x && options.triggerFailure === "trigger_occluded_in_row") return link;
          if (x === trigger.x && options.triggerFailure === "trigger_occluded_external") return overlay;
          if (x === trigger.x && trigger.style.pointerEvents === "none") return link;
          return x === trigger.x && !hovered || x === rename.x && coveredMenuItem ? link : elements.find(element => element.x === x) ?? null;
        },
      };
      return runInNewContext("(" + source + ")(argument)", { argument, document, HTMLElement: Element, URL, Event,
        location: new URL(route), innerWidth: 1280, innerHeight: 900,
        getComputedStyle: (el: Element) => ({
          display: el?.style?.display ?? "block",
          visibility: el?.style?.visibility ?? "visible",
          pointerEvents: el?.style?.pointerEvents ?? "auto",
        }) }) as Result;
    },
    async pointerMove() { hovered = true; },
    async pointerClick(point: { x: number; y: number }, _signal?: AbortSignal, revalidate?: () => Promise<boolean>) {
      if (!await revalidate?.()) throw Error("target changed");
      clicks.push(point.x);
      if (point.x === 10 && phase === "closed") { if (!menuNeverOpens) phase = "menu"; }
      else if (point.x === 20 && phase === "menu") phase = "dialog";
      else if (point.x === 21 && phase === "menu") {
        if (editorFailure) phase = editorFailure.menuOpen ? "menu" : editorFailure.dialogOpen ? "dialog" : "closed";
        else { phase = "editor"; editorValue = title; focused = true; }
      }
      else if (point.x === 30 && phase === "dialog") checked = true;
      else if (point.x === 40 && phase === "dialog") {
        if (option !== "absent" && !checked) throw Error("file option not checked");
        removed = verify; route = "https://chatgpt.com/"; phase = "closed";
      } else throw Error("unexpected input");
    },
    async pressKey(key: string, _signal?: AbortSignal, revalidate?: () => Promise<boolean>) {
      if (changeDuringConfirm !== undefined) editorValue = changeDuringConfirm;
      if (revalidate && !await revalidate()) throw Error("keyboard_target_changed");
      if (key !== "Enter" || phase !== "editor" || !focused) throw Error("unexpected key");
      confirmations++; if (!options.readbackStalls) title = editorValue; phase = "closed"; focused = false;
    },
    async mutationRevision() { return clicks.length; },
    async waitForDomMutation() {
      if (humanDuringTitleWait) { humanDuringTitleWait = false; humanInput(); return; }
      if (pendingTitle !== undefined) { title = pendingTitle; pendingTitle = undefined; return; }
      if (hydrating) { hydrating = false; return; }
      if (editorFailure || menuNeverOpens || coveredMenuItem || !linkedMenu || options.triggerFailure || options.readbackStalls) {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      throw Error("fixture has no further UI mutations");
    },
  } as unknown as BrowserPageAutomation;
  const driver: Pick<ChatGptSurfaceDriver, "observe"> = { async observe() {
    return {
      url: route, revision: "fixture", composers: [], sendControls: [],
      turns: route === url && !hydrating && !removed && !http404 && !notice ? turns : [],
      ...(route === url && (removed || notice) ? { conversationUnavailable: true as const } : {}),
      ...(!hydrating && unavailableId !== undefined ? { unavailableConversationId: unavailableId } : {}),
    };
  } };
  const host = new ControlledBrowserHost(async () => {
    opens++;
    return {
      async navigate(next: string) {
        navigations.push(next);
        phase = "closed";
        if (next === url && redirectHomeOnMissing && (removed || unavailableId !== undefined)) {
          route = "https://chatgpt.com/";
          if (removed && unavailableId === undefined) unavailableId = id;
        } else {
          route = next;
        }
      }, async reveal() {}, async hide() {}, async close() {},
      capability<T>(cap: { key: symbol }): T | undefined {
        if (cap.key === CHATGPT_SURFACE_DRIVER.key) return driver as T;
        if (cap.key === BROWSER_PAGE_AUTOMATION.key) return page as T;
        if (cap.key === BROWSER_DOCUMENT_LIFETIME.key) return { current: () => ({ generation: 1, signal: boundary.signal }) } as T;
        if (cap.key === BROWSER_INPUT_OWNERSHIP.key) return { current: () => ({ revision: inputRevision, available: true, signal: inputBoundary.signal }) } as T;
        if (cap.key === BROWSER_MAIN_FRAME_HTTP_STATUS.key) return { current: () => http404 && route === url ? { url, status: 404 } : undefined } as T;
        return undefined;
      },
    };
  });
  const adapter = new ChatGptWebDelegationAdapter({ browserHost: host, profileSlot: 2, accountFingerprint: account,
    discoverModels: async () => [{ key: chatGptWebFamilyKey("Latest"), label: "Latest", availableEfforts: ["high", "xhigh"] }], selectModel: async () => {},
    semanticProvider: {
      async observeCapabilities() { return { state: "proven", value: { observed: new Set(["composer"]) }, evidence: ["fixture"] }; },
      async submitPrompt(_surface, request) {
        const questionFingerprint = conversationBodyFingerprint(request.prompt);
        if (request.prompt !== "question") turns = [{ ...owned[0], contentFingerprint: questionFingerprint }, owned[1]];
        await request.onRecoveryCheckpoint?.({ baselineComplete: true, questionFingerprint,
          baselineUserKeys: [], baselineLineageAnchors: [] });
        const publish = async () => { route = url; await request.onRecoveryProof?.({ conversationId: id, questionFingerprint, persistedChat: true }); };
        if (options.lateRoute) publishLateRoute = publish;
        else await publish();
        return { state: "proven", value: { sessionId: request.sessionId, turnId: request.turnId, providerTurnId: "user:1" }, evidence: ["fixture"] };
      },
      async waitForTurnEvent() {
        if (publishLateRoute) await publishLateRoute();
        return { state: "proven", value: { kind: "completed", providerTurnId: "user:1", answer: "answer" }, evidence: ["fixture"] };
      },
    },
  });
  return { adapter, host, clicks, navigations, get opens() { return opens; }, get title() { return title; }, get checked() { return checked; },
    humanInput,
    setTitle(value: string) { title = value; }, setDialogTitle(value: string) { dialogTitle = value; }, setOption(value: typeof option) { option = value; },
    setAccount(value: string) { observedAccount = value; }, setTurns(value: readonly ChatGptTurnObservation[]) { turns = value; },
    setHttp404() { http404 = true; }, setNotice() { notice = true; }, setVerification(value: boolean) { verify = value; }, unlinkMenu() { linkedMenu = false; }, closeMenuByItself(times: number) { selfClosing = times; },
    setRedirectHomeOnMissing(toastId?: string) { redirectHomeOnMissing = true; unavailableId = toastId; },
    setHydrating() { hydrating = true; },
    setPendingTitle(value: string) { pendingTitle = value; },
    setHumanDuringTitleWait() { humanDuringTitleWait = true; },
    setHoverOnlyTrigger() { hoverOnlyTrigger = true; }, setMenuNeverOpens() { menuNeverOpens = true; }, setCoveredMenuItem() { coveredMenuItem = true; },
    setChangeDuringEdit(value: string) { changeDuringEdit = value; }, setChangeDuringConfirm(value: string) { changeDuringConfirm = value; },
    setFailTitleProbe(value: boolean) { failTitleProbe = value; },
    get triggerProbeCount() { return triggerProbeCount; },
    get titleProbeCount() { return titleProbeCount; },
    get editorValue() { return editorValue; }, get replacements() { return replacements; }, get confirmations() { return confirmations; },
    failRenameEditor(state: { menuOpen: boolean; dialogOpen?: boolean; visibleInputs?: number }) { editorFailure = state; } };
}

function withRecord(run: (record: ArchivedDelegationTranscript, archive: FileTranscriptArchive) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "tela-remote-cleanup-"));
  const archive = new FileTranscriptArchive({ directory: root });
  const at = new Date().toISOString();
  const record = archive.save({ session: { id: "created", providerId: "chatgpt", mode: "chat", profileSlot: 2,
    kind: "saved", ownership: "created", status: "ready", accountFingerprint: account, conversationId: id, createdAt: at, updatedAt: at },
    turns: [{ id: "first", sessionId: "created", status: "completed", submissionState: "submitted", prompt: "question", answer: "answer",
      createdAt: at, updatedAt: at, completedAt: at, chatGptRecovery: { conversationId: id, baselineComplete: true,
        questionFingerprint: conversationBodyFingerprint("question"), baselineUserKeys: [], baselineLineageAnchors: [] } }] });
  return run(record, archive).finally(() => rmSync(root, { recursive: true, force: true }));
}

test("cleanup checks the file option and verifies the exact route after reopening", () => withRecord(async record => {
  const f = fixture();
  try {
    expect(await f.adapter.cleanupConversation(record, () => true)).toBe("deleted");
    expect(f.clicks).toEqual([10, 20, 30, 40]);
    expect(f.checked).toBe(true);
    expect(f.navigations).toEqual([url, "https://chatgpt.com/", url]);
    expect(f.host.activeSurfaceCount).toBe(0);
  } finally { await f.host.close(); }
}));

test("a menu the official UI closes before a command is chosen is opened once more, never repeatedly", () => withRecord(async record => {
  for (const [times, outcome, clicks] of [[1, "deleted", [10, 10, 20, 30, 40]], [2, "unproven", [10, 10]]] as const) {
    const f = fixture();
    try {
      f.closeMenuByItself(times);
      expect(await f.adapter.cleanupConversation(record, () => true)).toBe(outcome);
      expect(f.clicks).toEqual([...clicks]);
    } finally { await f.host.close(); }
  }
}));

test("cleanup never clicks without creation proof, with another account, or after a proven human continuation", () => withRecord(async record => {
  const f = fixture();
  try {
    const { ownershipReceipt: _receipt, ...session } = record.session;
    expect(await f.adapter.cleanupConversation({ ...record, session }, () => true)).toBe("unproven");
    expect(f.opens).toBe(0);
    f.setAccount("b".repeat(64));
    expect(await f.adapter.cleanupConversation(record, () => true)).toBe("unproven");
    f.setAccount(account); f.setTitle("[Tela Agent] Original title");
    f.setTurns([...owned, { key: "user:2", role: "user", contentFingerprint: conversationBodyFingerprint("human follow-up") }]);
    expect(await f.adapter.cleanupConversation(record, () => true)).toBe("user_continued");
    expect(f.clicks).toEqual([]);
  } finally { await f.host.close(); }
}));

test("explicit missing-conversation notice or exact main-frame HTTP 404 is already missing without any click", () => withRecord(async record => {
  for (const evidence of ["notice", "http"] as const) {
    const f = fixture();
    try {
      if (evidence === "notice") f.setNotice(); else f.setHttp404();
      expect(await f.adapter.cleanupConversation(record, () => true)).toBe("already_missing");
      expect(f.clicks).toEqual([]);
      expect(f.navigations).toEqual([url]);
    } finally { await f.host.close(); }
  }
}));

test("cleanup fails closed on an unlinked menu, wrong dialog, unknown file control or changed archive; no confirmation is dispatched", () => withRecord(async record => {
  for (const variant of ["menu", "dialog", "option", "archive"] as const) {
    const f = fixture();
    try {
      if (variant === "menu") f.unlinkMenu();
      if (variant === "dialog") f.setDialogTitle("Different conversation");
      if (variant === "option") f.setOption("unknown");
      expect(await f.adapter.cleanupConversation(record, () => variant !== "archive" || !f.clicks.includes(30))).toBe("unproven");
      expect(f.clicks).not.toContain(40);
      expect(f.clicks).toEqual(variant === "menu" ? [10] : variant === "archive" ? [10, 20, 30] : [10, 20]);
    } finally { await f.host.close(); }
  }
}));

test("missing optional checkbox is allowed, but a delete click without absence on reopening is not a deletion receipt", () => withRecord(async record => {
  const f = fixture();
  try {
    f.setOption("absent"); f.setVerification(false);
    expect(await f.adapter.cleanupConversation(record, () => true)).toBe("unproven");
    expect(f.clicks).toEqual([10, 20, 40]);
    expect(f.navigations).toEqual([url, "https://chatgpt.com/", url]);
  } finally { await f.host.close(); }
}));

test("first saved title is prefixed once on its original lease, without rewriting or clipping the editor value", () => withRecord(async (record, archive) => {
  for (const scenario of [
    { initial: "", title: "  Current  title  ", lateRoute: true, renamed: true },
    { initial: "Old title", title: "Renamed elsewhere", renamed: true },
    { initial: "Old title", title: "Long " + "word ".repeat(100), renamed: true },
    { initial: "Old title", title: "Local title", human: true, renamed: false },
    { initial: "Old title", title: "[Tela Agent] Already", renamed: false },
    { initial: "Old title", title: "No clipping", maxLength: 15, renamed: false, editorOpened: true },
    { initial: "Old title", title: "Unexpected clipping", clipPrefix: true, renamed: false, editorOpened: true, rollback: true },
    { initial: "Old title", title: "Changed editor", changeEditor: true, renamed: false, editorOpened: true },
    { initial: "Old title", title: "Changed before confirm", changeConfirm: true, renamed: false, editorOpened: true },
    { initial: "", title: "", renamed: false },
  ]) {
    const f = fixture(scenario);
    try {
      await f.adapter.renameCreatedConversation(record);
      expect(f.opens).toBe(0);
      f.setTitle(scenario.initial);
      const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
      const submitted = await f.adapter.submitTurn(session, { prompt: "question" });
      for (;;) {
        const revision = await f.adapter.turnRevision(session, submitted.id);
        if ((await f.adapter.observeTurn(session, submitted.id))?.status !== "running") break;
        await f.adapter.waitForTurnChange(session, submitted.id, revision, AbortSignal.timeout(1000));
      }
      const live = f.adapter.getTranscript(session);
      expect(live.turns[0]?.status).toBe("completed");
      const logicalId = "logical-" + session.id;
      const current = archive.save({ session: { ...live.session, id: logicalId, kind: "saved", ownership: "created" },
        turns: [{ ...live.turns[0]!, sessionId: logicalId, chatGptRecovery: record.turns[0]!.chatGptRecovery! }] });
      // Same conversation, wrong first turn: must not select or consume the lease.
      await f.adapter.renameCreatedConversation({ ...current, turns: [{ ...current.turns[0]!, id: "different-turn" }] });
      expect(f.clicks).toEqual([]);
      f.setTitle(scenario.title);
      if (scenario.human) f.humanInput();
      if (scenario.changeEditor) f.setChangeDuringEdit("Different editor");
      if (scenario.changeConfirm) f.setChangeDuringConfirm("Different editor");
      await f.adapter.renameCreatedConversation(current);
      expect(f.title).toBe(scenario.renamed ? "[Tela Agent] " + scenario.title : scenario.title);
      expect(f.clicks).toEqual(scenario.renamed || scenario.editorOpened ? [10, 21] : []);
      expect(f.confirmations).toBe(scenario.renamed ? 1 : 0);
      if (scenario.rollback) expect(f.editorValue).toBe(scenario.title);
      if (scenario.maxLength) expect(f.replacements).toBe(0);
      const clicks = [...f.clicks];
      f.setTitle("Later title");
      await f.adapter.renameCreatedConversation(current);
      expect(f.clicks).toEqual(clicks);
      expect(f.title).toBe("Later title");
      await f.adapter.closeSession(session);
    } finally { await f.host.close(); }
  }
}));

test("a chat whose canonical route arrives after the submission checkpoint still gets its creation receipt", async () => {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), "tela-remote-cleanup-late-route-"));
  try {
    const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
    const turn = await f.adapter.submitTurn(session, { prompt: "question", onRecoveryCheckpoint: async () => {} });
    for (let i = 0; i < 20 && (await f.adapter.observeTurn(session, turn.id))?.status !== "completed"; i++) await Bun.sleep(1);
    const transcript = f.adapter.getTranscript(session);
    expect(transcript.turns[0]).toMatchObject({ status: "completed", chatGptRecovery: { conversationId: id } });
    const saved = new FileTranscriptArchive({ directory: root }).save({ ...transcript,
      session: { ...transcript.session, conversationId: id, kind: "saved", ownership: "created", accountFingerprint: account } });
    expect(saved.session.ownershipReceipt?.authors).toHaveLength(1);
  } finally { await f.host.close(); rmSync(root, { recursive: true, force: true }); }
});

test("inspectChatGptConversation accepts abandoned waiting_approval only with 1 card, not generating, and not completed", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-cg-inspect-approval-"));
  const at = new Date().toISOString();
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    const record = archive.save({
      session: { id: "cg-wait", providerId: "chatgpt", mode: "chat", profileSlot: 2, kind: "saved", ownership: "created",
        status: "ready", accountFingerprint: account, conversationId: id, createdAt: at, updatedAt: at },
      turns: [{ id: "first", sessionId: "cg-wait", status: "waiting_approval", submissionState: "submitted", prompt: "question",
        pendingApproval: { cardCount: 1, reason: "disabled" }, createdAt: at, updatedAt: at,
        chatGptRecovery: { conversationId: id, baselineComplete: true, questionFingerprint: conversationBodyFingerprint("question"),
          baselineUserKeys: [], baselineLineageAnchors: [] } }],
    });
    const userTurn: ChatGptTurnObservation = { key: "user:1", role: "user", contentFingerprint: conversationBodyFingerprint("question") };
    const card = (cardCount: number) => ({ cardCount, denyCount: 1, allowCount: 1, allowOnceCount: 0, alwaysAllowCount: 0, unknownCount: 0, revisionFingerprint: "rev" });
    const snap = (overrides: Partial<ChatGptSurfaceSnapshot> = {}): ChatGptSurfaceSnapshot => ({
      url, revision: "1", composers: [], sendControls: [],
      turns: [userTurn, { key: "assistant:1", role: "assistant", parentUserTurnKey: "user:1", phase: "tool-wait" }],
      approval: card(1), approvalCards: [card(1)], ...overrides,
    });
    expect(inspectChatGptConversation(record, snap(), account)).toBe("owned");
    expect(inspectChatGptConversation(record, snap({ turns: [userTurn] }), account)).toBe("owned");
    // Generating / resumed -> unproven
    expect(inspectChatGptConversation(record, snap({ turns: [userTurn, { key: "assistant:1", role: "assistant", parentUserTurnKey: "user:1", phase: "streaming" }] }), account)).toBe("unproven");
    expect(inspectChatGptConversation(record, snap({ turns: [userTurn, { key: "assistant:1", role: "assistant", parentUserTurnKey: "user:1", phase: "tool-wait", progressProbe: { titleCount: 0, descriptionCount: 0, stopVisible: true } }] }), account)).toBe("unproven");
    // 2 cards or 0 cards -> unproven
    expect(inspectChatGptConversation(record, snap({ approval: card(2), approvalCards: [card(2), card(2)] }), account)).toBe("unproven");
    const { approval: _approval, ...noApproval } = snap({ approvalCards: [] });
    expect(inspectChatGptConversation(record, noApproval, account)).toBe("unproven");
    // Completed answer -> unproven
    expect(inspectChatGptConversation(record, snap({ turns: [userTurn, { key: "assistant:1", role: "assistant", parentUserTurnKey: "user:1", phase: "complete", text: "done" }] }), account)).toBe("unproven");
    // Non-empty composer -> unproven
    expect(inspectChatGptConversation(record, snap({ composers: [{ key: "c1", visible: true, editable: true, ownedByChatGptForm: true, textLength: 3, connectorFingerprints: [], attachmentNames: [] }] }), account)).toBe("unproven");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ownership failure reasons match each rejecting condition without changing verdicts and survive diagnostic filtering", () => withRecord(async (record, archive) => {
  const card = { cardCount: 1, denyCount: 1, allowCount: 1, allowOnceCount: 0, alwaysAllowCount: 0, unknownCount: 0, revisionFingerprint: "rev" };
  const snap = (overrides: Partial<ChatGptSurfaceSnapshot> = {}): ChatGptSurfaceSnapshot => ({
    url, revision: "1", composers: [], sendControls: [], turns: owned, ...overrides,
  });
  const at = new Date().toISOString();
  const approvalRecord = archive.save({
    session: { id: "cg-wait-reason", providerId: "chatgpt", mode: "chat", profileSlot: 2, kind: "saved", ownership: "created",
      status: "ready", accountFingerprint: account, conversationId: id, createdAt: at, updatedAt: at },
    turns: [{ id: "first", sessionId: "cg-wait-reason", status: "waiting_approval", submissionState: "submitted", prompt: "question",
      pendingApproval: { cardCount: 1, reason: "disabled" }, createdAt: at, updatedAt: at,
      chatGptRecovery: { conversationId: id, baselineComplete: true, questionFingerprint: conversationBodyFingerprint("question"),
        baselineUserKeys: [], baselineLineageAnchors: [] } }],
  });
  const { ownershipReceipt: _receipt, ...sessionWithoutReceipt } = record.session;
  const cases: readonly [string, ArchivedDelegationTranscript, ChatGptSurfaceSnapshot, string, "owned" | "user_continued" | "unproven", ChatGptOwnershipReason | undefined][] = [
    ["owned", record, snap(), account, "owned", undefined],
    ["receipt_invalid", { ...record, session: sessionWithoutReceipt }, snap(), account, "unproven", "receipt_invalid"],
    ["account_mismatch", record, snap(), "b".repeat(64), "unproven", "account_mismatch"],
    ["route_mismatch", record, snap({ url: "https://chatgpt.com/c/99999999-1111-2222-3333-444444444444" }), account, "unproven", "route_mismatch"],
    ["turn_blocked", { ...record, turns: [{ ...record.turns[0]!, status: "running" }] }, snap(), account, "unproven", "turn_blocked"],
    ["duplicate_turn", record, snap({ turns: [owned[0], { ...owned[1], key: owned[0].key }] }), account, "unproven", "duplicate_turn"],
    ["author_mismatch", record, snap({ turns: [{ ...owned[0], contentFingerprint: conversationBodyFingerprint("other") }, owned[1]] }), account, "unproven", "author_mismatch"],
    ["approval_lineage", approvalRecord, snap({ turns: [owned[0], { key: "assistant:1", role: "assistant", parentUserTurnKey: "user:1", phase: "streaming" }], approval: card, approvalCards: [card] }), account, "unproven", "approval_lineage"],
    ["assistant_lineage", record, snap({ turns: [owned[0], { ...owned[1], parentUserTurnKey: "user:other" }] }), account, "unproven", "assistant_lineage"],
    ["answer_mismatch", record, snap({ turns: [owned[0], { ...owned[1], text: "different answer" }] }), account, "unproven", "answer_mismatch"],
    ["user_continued", record, snap({ turns: [...owned, { key: "user:2", role: "user", contentFingerprint: conversationBodyFingerprint("follow-up") }] }), account, "user_continued", "user_continued"],
    ["extra_message", record, snap({ turns: [...owned, { key: "assistant:2", role: "assistant", parentUserTurnKey: "user:1", phase: "complete", text: "extra" }] }), account, "unproven", "extra_message"],
    ["composer_nonempty", record, snap({ composers: [{ key: "c1", visible: true, editable: true, ownedByChatGptForm: true, textLength: 1, connectorFingerprints: [], attachmentNames: [] }] }), account, "unproven", "composer_nonempty"],
    ["approval_present", record, snap({ approval: card, approvalCards: [card] }), account, "unproven", "approval_present"],
  ];
  for (const [, target, snapshot, acct, expectedState, expectedReason] of cases) {
    const detail = inspectChatGptConversationDetail(target, snapshot, acct);
    expect(detail.state).toBe(expectedState);
    expect(detail.reason).toBe(expectedReason);
    expect(inspectChatGptConversation(target, snapshot, acct)).toBe(expectedState);
  }

  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(event => events.push(event));
  const f = fixture();
  try {
    // Rename: ownership fails with answer_mismatch -> web_history_mutation_unproven records ownership_reason
    const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
    await f.adapter.submitTurn(session, { prompt: "question" });
    const live = f.adapter.getTranscript(session);
    const current = archive.save({ session: { ...live.session, kind: "saved", ownership: "created" },
      turns: [{ ...live.turns[0]!, chatGptRecovery: record.turns[0]!.chatGptRecovery! }] });
    const diagnostic = { author_first_kind: "letter" as const, author_space_count: 1, author_format_count: 0,
      author_body_length: 14, author_question_suffix: true };
    f.setTurns([{ ...owned[0], authorBodyDiagnostic: diagnostic }, { ...owned[1], text: "changed answer" }]);
    await f.adapter.renameCreatedConversation(current);
    expect(f.title).toBe("Original title");
    expect(f.clicks).toEqual([]);
    const answerMismatchEvent = events.find(e => e.stage === "web_history_mutation_unproven");
    expect(answerMismatchEvent).toMatchObject({
      action: "rename", phase: "trigger", reason_class: "ownership_unproven", ownership_reason: "answer_mismatch",
    });

    expect(answerMismatchEvent).not.toHaveProperty("author_first_kind");
    // A refusal consumes the one first-turn attempt, even if a later call
    // could obtain different evidence. Cleanup retains its author diagnostic.
    f.setTurns([{ ...owned[0], contentFingerprint: conversationBodyFingerprint("other"), authorBodyDiagnostic: diagnostic }, owned[1]]);
    const count = events.filter(e => e.stage === "web_history_mutation_unproven").length;
    await f.adapter.renameCreatedConversation(current);
    expect(events.filter(e => e.stage === "web_history_mutation_unproven")).toHaveLength(count);
    await f.adapter.closeSession(session);

    // Cleanup shares the same mismatch evidence.
    f.setTurns([{ ...owned[0], contentFingerprint: conversationBodyFingerprint("other"), authorBodyDiagnostic: diagnostic }, owned[1]]);
    expect(await f.adapter.cleanupConversation(record, () => true)).toBe("unproven");
    expect(f.clicks).toEqual([]);
    expect(events.find(e => e.stage === "web_history_cleanup_unproven")).toMatchObject({
      phase: "observe_target", ownership_reason: "author_mismatch", ...diagnostic, author_expected_question_length: "question".length,
    });
  } finally {
    stop?.();
    await f.host.close();
  }
}));

test("rename editor timeout records only boolean and count failure evidence that passes structural diagnostic filtering", () => withRecord(async (record, archive) => {
  const cases = [
    { state: { menuOpen: true, visibleInputs: 1 }, expected: { menu_open: true, visible_input_count: 1, dialog_count: 0, clicked_item_gone: false } },
    { state: { menuOpen: false, dialogOpen: true, visibleInputs: 2 }, expected: { menu_open: false, visible_input_count: 2, dialog_count: 1, clicked_item_gone: true } },
  ] as const;
  for (const { state, expected } of cases) {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = fixture();
    try {
      const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
      await f.adapter.submitTurn(session, { prompt: "question" });
      const live = f.adapter.getTranscript(session);
      const current = archive.save({ session: { ...live.session, kind: "saved", ownership: "created" },
        turns: [{ ...live.turns[0]!, chatGptRecovery: record.turns[0]!.chatGptRecovery! }] });
      f.failRenameEditor(state);
      await f.adapter.renameCreatedConversation(current);
      expect(f.title).toBe("Original title");
      expect(f.clicks).toEqual([10, 21]);
      const failure = events.find(e => e.stage === "web_history_mutation_unproven");
      expect(failure).toMatchObject({
        action: "rename", phase: "editor", title_length: 14, editor_length: 0, ...expected,
      });
      const filtered = structuralDiagnosticEvent(failure);
      expect(filtered).toMatchObject({
        action: "rename", phase: "editor", title_length: 14, editor_length: 0, ...expected,
      });
      expect(JSON.stringify(filtered)).not.toContain(id);
      expect(JSON.stringify(filtered)).not.toContain("Original title");
      await f.adapter.closeSession(session);
    } finally {
      stop?.();
      await f.host.close();
    }
  }
}));

test("ChatGPT cleanup requires every steered author and the answer on the last one", () => withRecord(async (record, archive) => {
  const steer = { key: "user:2", role: "user", contentFingerprint: conversationBodyFingerprint("continue") } as const;
  const final = { ...owned[1], key: "assistant:2", parentUserTurnKey: steer.key };
  const saved = archive.save({ session: record.session, turns: [{ ...record.turns[0]!, steeringCount: 1, steeringInputBytes: 8,
    lastSteeringStatus: "accepted", steeringProofs: [{ questionFingerprint: steer.contentFingerprint }] }] });
  const check = (...turns: ChatGptTurnObservation[]) => inspectChatGptConversation(saved,
    { url, revision: "1", composers: [], sendControls: [], turns }, account);
  expect(check(...owned, steer, final)).toBe("owned");
  expect(check(owned[0], steer, final)).toBe("owned");
  expect(check(...owned)).toBe("unproven");
  expect(check(...owned, { ...steer, contentFingerprint: conversationBodyFingerprint("edited") }, final)).toBe("unproven");
  expect(check(...owned, steer, { ...final, parentUserTurnKey: owned[0].key })).toBe("unproven");
  expect(check(...owned, steer, final, { ...steer, key: "user:3" })).toBe("user_continued");
}));

test("ChatGPT cleanup waits for SPA hydration, recognizes exact redirected missing-conversation toasts, and fails closed on bare home redirects", () => withRecord(async record => {
  // 1. Delayed SPA hydration renders turns after navigation, then deletion verifies via home redirect + named toast.
  const hydrated = fixture();
  try {
    hydrated.setTitle("  Current  title  ");
    hydrated.setDialogTitle("Current title");
    hydrated.setHydrating();
    hydrated.setRedirectHomeOnMissing();
    expect(await hydrated.adapter.cleanupConversation(record, () => true)).toBe("deleted");
    expect(hydrated.clicks).toEqual([10, 20, 30, 40]);
    expect(hydrated.navigations).toEqual([url, "https://chatgpt.com/", url]);
  } finally { await hydrated.host.close(); }

  // 2. Already-deleted chat redirected to home with exact conversation UUID toast returns already_missing without clicking.
  const redirectedMissing = fixture();
  try {
    redirectedMissing.setHydrating();
    redirectedMissing.setRedirectHomeOnMissing(id.toUpperCase());
    expect(await redirectedMissing.adapter.cleanupConversation(record, () => true)).toBe("already_missing");
    expect(redirectedMissing.clicks).toEqual([]);
  } finally { await redirectedMissing.host.close(); }

  // 3. Bare home redirect (no named toast, no HTTP 404) or wrong UUID toast stays unproven (route_mismatch).
  for (const wrongId of [undefined, "99999999-1111-2222-3333-444444444444"]) {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = fixture();
    try {
      f.setRedirectHomeOnMissing(wrongId ?? "");
      if (wrongId === undefined) f.setRedirectHomeOnMissing(undefined);
      // Simulate SPA redirect to home with no matching toast.
      const host = new ControlledBrowserHost(async () => ({
        async navigate() {}, async reveal() {}, async hide() {}, async close() {},
        capability<T>(cap: { key: symbol }): T | undefined {
          if (cap.key === CHATGPT_SURFACE_DRIVER.key) {
            return { async observe() {
              return { url: "https://chatgpt.com/", revision: "home", composers: [], sendControls: [], turns: [],
                ...(wrongId ? { unavailableConversationId: wrongId } : {}) };
            } } as T;
          }
          if (cap.key === BROWSER_PAGE_AUTOMATION.key) {
            return {
              async evaluate() { return { state: "signed-in", accountFingerprint: account, containerFingerprint: "c".repeat(64), accountStructure: "personal" }; },
              async mutationRevision() { return 0; },
              async waitForDomMutation() { throw Error("no further mutations"); },
            } as unknown as T;
          }
          return undefined;
        },
      }));
      const adapter = new ChatGptWebDelegationAdapter({ browserHost: host, profileSlot: 2, accountFingerprint: account });
      try {
        expect(await adapter.cleanupConversation(record, () => true)).toBe("unproven");
        expect(events.at(-1)).toMatchObject({ stage: "web_history_cleanup_unproven", phase: "observe_target", ownership_reason: "route_mismatch" });
      } finally { await host.close(); }
    } finally { stop?.(); await f.host.close(); }
  }
}));

test("ChatGPT first-turn rename waits for async sidebar title generation and aborts immediately on human input", () => withRecord(async (record, archive) => {
  for (const scenario of [
    { initial: "", pending: "Generated chat title", human: false, expected: "[Tela Agent] Generated chat title" },
    { initial: "New chat", pending: "Generated after default", human: false, expected: "[Tela Agent] Generated after default" },
    { initial: "New chat", pending: "Never clicked", human: true, expected: "New chat" },
  ]) {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = fixture();
    try {
      const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
      await f.adapter.submitTurn(session, { prompt: "question" });
      const live = f.adapter.getTranscript(session);
      const current = archive.save({ session: { ...live.session, kind: "saved", ownership: "created" },
        turns: [{ ...live.turns[0]!, chatGptRecovery: record.turns[0]!.chatGptRecovery! }] });
      f.setTitle(scenario.initial);
      if (scenario.human) f.setHumanDuringTitleWait();
      else f.setPendingTitle(scenario.pending);
      await f.adapter.renameCreatedConversation(current);
      expect(f.title).toBe(scenario.expected);
      if (scenario.human) {
        expect(f.clicks).toEqual([]);
        expect(events.some(e => e.stage === "web_history_mutation_unproven" && e.reason_class === "input_ownership_unproven")).toBe(true);
      } else {
        expect(f.confirmations).toBe(1);
      }
      await f.adapter.closeSession(session);
    } finally { stop?.(); await f.host.close(); }
  }
}));

test("ChatGPT trigger TimeoutError failures distinguish missing, hidden, ambiguous, disabled, occluded, open menu/dialog, and row changes without leaking text", () => withRecord(async (record, archive) => {
  const reqFp = diagnosticFingerprint("chatgpt-trigger-incident-fixture");
  const cases: readonly {
    failure: TriggerFailureMode;
    expected: Record<string, unknown>;
  }[] = [
    { failure: "trigger_missing", expected: { trigger_state: "trigger_missing", link_count: 1, visible_link_count: 1, trigger_count: 0, visible_trigger_count: 0, menu_count: 0, dialog_count: 0, trigger_hittable: false } },
    { failure: "trigger_hidden", expected: { trigger_state: "trigger_hidden", trigger_count: 1, visible_trigger_count: 0, trigger_hittable: false } },
    { failure: "trigger_ambiguous", expected: { trigger_state: "trigger_ambiguous", trigger_count: 2, visible_trigger_count: 2, trigger_hittable: false } },
    { failure: "trigger_disabled", expected: { trigger_state: "trigger_disabled", trigger_count: 1, visible_trigger_count: 1, trigger_hittable: false } },
    { failure: "trigger_pointer_events_none", expected: { trigger_state: "trigger_pointer_events_none", trigger_count: 1, visible_trigger_count: 1, trigger_hittable: false } },
    { failure: "trigger_occluded_in_row", expected: { trigger_state: "trigger_occluded_in_row", trigger_count: 1, visible_trigger_count: 1, trigger_hittable: false } },
    { failure: "trigger_occluded_external", expected: { trigger_state: "trigger_occluded_external", trigger_count: 1, visible_trigger_count: 1, trigger_hittable: false } },
    { failure: "menu_open", expected: { trigger_state: "menu_open", menu_count: 1, dialog_count: 0, trigger_hittable: false } },
    { failure: "dialog_open", expected: { trigger_state: "dialog_open", menu_count: 0, dialog_count: 1, trigger_hittable: false } },
    { failure: "title_changed", expected: { trigger_state: "title_changed", title_changed: true, trigger_hittable: false } },
    { failure: "link_missing", expected: { trigger_state: "link_missing", link_count: 0, visible_link_count: 0, trigger_hittable: false } },
  ];
  for (const { failure, expected } of cases) {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = fixture({ triggerFailure: failure });
    try {
      await withDiagnosticContext({ request_fingerprint: reqFp }, async () => {
        const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
        await f.adapter.submitTurn(session, { prompt: "question" });
        const live = f.adapter.getTranscript(session);
        const current = archive.save({ session: { ...live.session, kind: "saved", ownership: "created" },
          turns: [{ ...live.turns[0]!, chatGptRecovery: record.turns[0]!.chatGptRecovery! }] });
        f.setTitle("Confidential Project Title");
        await f.adapter.renameCreatedConversation(current);
        expect(f.clicks).toEqual([]);
        const titleObserved = events.filter(e => e.stage === "web_history_title_observed");
        expect(titleObserved).toHaveLength(1);
        expect(titleObserved[0]).toMatchObject({
          request_fingerprint: reqFp,
          conversation_fingerprint: convFp,
          settle_outcome: "immediate",
          prefix_state: "absent",
          title_length: "Confidential Project Title".length,
        });
        const failureEvent = events.find(e => e.stage === "web_history_mutation_unproven");
        expect(failureEvent).toMatchObject({
          request_fingerprint: reqFp,
          conversation_fingerprint: convFp,
          action: "rename",
          phase: "trigger",
          reason_class: "timeout",
          hover_dispatched: true,
          trigger_probe_available: true,
          ...expected,
        });
        const serialized = JSON.stringify(events);
        expect(serialized).not.toContain("Confidential");
        expect(serialized).not.toContain("Changed during trigger");
        expect(serialized).not.toContain(id);
        expect(serialized).not.toContain(url);
        await f.adapter.closeSession(session);
      });
    } finally { stop?.(); await f.host.close(); }
  }
}));

test("ChatGPT rename diagnostics record skip reasons, immediate readback scope, readback timeouts, and passive reopen prefix state", () => withRecord(async (record, archive) => {
  const reqFp = diagnosticFingerprint("chatgpt-rename-lifecycle-req");
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(event => events.push(event));
  const f = fixture();
  try {
    await withDiagnosticContext({ request_fingerprint: reqFp }, async () => {
      // 1. Early-return skip reasons emit web_history_rename_skipped with correlated conversation_fingerprint.
      await f.adapter.renameCreatedConversation({ ...record, session: { ...record.session, providerId: "gemini" } });
      await f.adapter.renameCreatedConversation({ ...record, session: { ...record.session, kind: "temporary" } });
      await f.adapter.renameCreatedConversation({ ...record, turns: [record.turns[0]!, { ...record.turns[0]!, id: "second" }] });
      await f.adapter.renameCreatedConversation({ ...record, turns: [{ ...record.turns[0]!, status: "failed" }] });
      const { ownershipReceipt: _receipt, ...noReceiptSession } = record.session;
      await f.adapter.renameCreatedConversation({ ...record, session: noReceiptSession });
      await f.adapter.renameCreatedConversation(record); // no live lease open
      expect(events.filter(e => e.stage === "web_history_rename_skipped").map(e => e.skip_reason)).toEqual([
        "provider_mismatch",
        "temporary_chat",
        "not_first_turn",
        "turn_not_completed",
        "receipt_missing",
        "lease_missing",
      ]);
      for (const skipped of events.filter(e => e.stage === "web_history_rename_skipped")) {
        expect(skipped.request_fingerprint).toBe(reqFp);
        expect(skipped.conversation_fingerprint).toBe(convFp);
      }

      // 2. Successful rename records single title summary + immediate_dom_readback scope, then repeat call records fence_missing.
      events.length = 0;
      const titleProbesBeforeOpen = f.titleProbeCount;
      const session = await f.adapter.openSession({ mode: "chat", profileSlot: 2 });
      await f.adapter.submitTurn(session, { prompt: "question" });
      expect(f.titleProbeCount).toBe(titleProbesBeforeOpen);
      expect(events.filter(e => e.stage === "web_history_prefix_observed")).toHaveLength(0);
      const live = f.adapter.getTranscript(session);
      const current = archive.save({ session: { ...live.session, kind: "saved", ownership: "created" },
        turns: [{ ...live.turns[0]!, chatGptRecovery: record.turns[0]!.chatGptRecovery! }] });
      f.setTitle("Secret Topic");
      await f.adapter.renameCreatedConversation(current);
      expect(events.filter(e => e.stage === "web_history_title_observed")).toHaveLength(1);
      expect(events.find(e => e.stage === "web_history_mutation_verified")).toMatchObject({
        request_fingerprint: reqFp,
        conversation_fingerprint: convFp,
        action: "rename",
        verified: true,
        verification_scope: "immediate_dom_readback",
        prefix_state: "present",
        editor_mode: "inline",
        title_length: "Secret Topic".length,
        renamed_length: "[Tela Agent] Secret Topic".length,
      });
      await f.adapter.renameCreatedConversation(current);
      expect(events.find(e => e.stage === "web_history_rename_skipped" && e.skip_reason === "fence_missing")).toMatchObject({
        conversation_fingerprint: convFp,
      });
      await f.adapter.closeSession(session);

      // 3. Natural follow-up reopen reuses HISTORY_ACTION stage="title" once after verification (no extra navigation or mutation logs),
      // distinguishes absent/present, skips probe on failed verification, and never fails openSession on probe error.
      events.length = 0;
      const navCountBeforeReopen = f.navigations.length;
      const titleProbesBeforeReopen = f.titleProbeCount;
      f.setTitle("Plain Reopen");
      const reopened = await f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId: id });
      expect(f.navigations.length).toBe(navCountBeforeReopen + 1);
      expect(f.titleProbeCount).toBe(titleProbesBeforeReopen + 1);
      expect(events.find(e => e.stage === "web_history_prefix_observed")).toMatchObject({
        request_fingerprint: reqFp,
        conversation_fingerprint: convFp,
        observation_context: "follow_up_reopen",
        prefix_state: "absent",
        link_count: 1,
        title_length: "Plain Reopen".length,
      });
      expect(events.filter(e => e.stage === "web_history_mutation_unproven" || e.stage === "web_history_title_observed")).toHaveLength(0);
      await f.adapter.closeSession(reopened);

      events.length = 0;
      f.setTitle("[Tela Agent] Plain Reopen");
      const reopenedPrefixed = await f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId: id });
      expect(events.find(e => e.stage === "web_history_prefix_observed")).toMatchObject({
        observation_context: "follow_up_reopen",
        prefix_state: "present",
        link_count: 1,
        title_length: "[Tela Agent] Plain Reopen".length,
      });
      await f.adapter.closeSession(reopenedPrefixed);

      events.length = 0;
      f.setFailTitleProbe(true);
      const reopenedOnProbeFailure = await f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId: id });
      f.setFailTitleProbe(false);
      expect(events.find(e => e.stage === "web_history_prefix_observed")).toMatchObject({
        observation_context: "follow_up_reopen",
        prefix_state: "unobserved",
        link_count: 0,
      });
      await f.adapter.closeSession(reopenedOnProbeFailure);

      events.length = 0;
      const titleProbesBeforeMismatch = f.titleProbeCount;
      await expect(f.adapter.openSession({ mode: "chat", profileSlot: 2, conversationId: id, expectedAccountFingerprint: "b".repeat(64) })).rejects.toThrow();
      expect(f.titleProbeCount).toBe(titleProbesBeforeMismatch);
      expect(events.filter(e => e.stage === "web_history_prefix_observed")).toHaveLength(0);

      // 4. Natural cleanup reopen observes passive sidebar prefix state after ownership proof.
      events.length = 0;
      f.setTitle("[Tela Agent] Secret Topic");
      f.setDialogTitle("[Tela Agent] Secret Topic");
      expect(await f.adapter.cleanupConversation(record, () => true)).toBe("deleted");
      expect(events.find(e => e.stage === "web_history_prefix_observed")).toMatchObject({
        request_fingerprint: reqFp,
        conversation_fingerprint: convFp,
        observation_context: "cleanup_reopen",
        prefix_state: "present",
        title_length: "[Tela Agent] Secret Topic".length,
      });
      expect(JSON.stringify(events)).not.toContain("Secret Topic");
      expect(JSON.stringify(events)).not.toContain(id);
    });
  } finally { stop?.(); await f.host.close(); }

  // 5. Readback stall after pressing Enter fails in phase="readback" with immediate_dom_readback scope.
  const readbackEvents: StructuralDiagnosticEvent[] = [];
  const stopReadback = observeDiagnosticEvents(event => readbackEvents.push(event));
  const stalling = fixture({ readbackStalls: true });
  try {
    const session = await stalling.adapter.openSession({ mode: "chat", profileSlot: 2 });
    await stalling.adapter.submitTurn(session, { prompt: "question" });
    const live = stalling.adapter.getTranscript(session);
    const current = archive.save({ session: { ...live.session, kind: "saved", ownership: "created" },
      turns: [{ ...live.turns[0]!, chatGptRecovery: record.turns[0]!.chatGptRecovery! }] });
    stalling.setTitle("Unpersisted Title");
    await stalling.adapter.renameCreatedConversation(current);
    expect(stalling.confirmations).toBe(1);
    expect(readbackEvents.find(e => e.stage === "web_history_mutation_unproven")).toMatchObject({
      conversation_fingerprint: convFp,
      action: "rename",
      phase: "readback",
      reason_class: "timeout",
      verification_scope: "immediate_dom_readback",
      prefix_state: "absent",
      title_length: "Unpersisted Title".length,
    });
    expect(JSON.stringify(readbackEvents)).not.toContain("Unpersisted Title");
    await stalling.adapter.closeSession(session);
  } finally { stopReadback?.(); await stalling.host.close(); }
}));
