import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { diagnosticFingerprint, observeDiagnosticEvents, withDiagnosticContext, type StructuralDiagnosticEvent } from "@tela/core";
import {
  BROWSER_DOCUMENT_LIFETIME,
  BROWSER_INPUT_OWNERSHIP,
  BROWSER_MAIN_FRAME_HTTP_STATUS,
  BROWSER_MUTATING_NETWORK_OBSERVER,
  BROWSER_PAGE_AUTOMATION,
  BrowserPointerTargetChangedError,
  ControlledBrowserHost,
  type BrowserMutatingSaveResult,
  type BrowserPageAutomation,
} from "@tela/browser-host";
import { FileTranscriptArchive, type ArchivedDelegationTranscript, type WebProviderId } from "@tela/web-delegation-core";
import { agentHistoryTitle, historyConversationFingerprint, prependFocusedHistoryTitle, settleHistoryAnimations } from "./history-title";
import { withGeminiDom } from "./dom-fixture";
import { observeGeminiPageSource } from "./chat";
import { clickGeminiSidebarConversation, findGeminiHistoryTitleForCleanup, mutateGeminiHistory, observeGeminiHistoryPrefix, observeGeminiHistoryTitle, waitForGeminiHistoryTitle } from "./history-ui";
import { GeminiWebChatProvider, geminiConnectorBodyFingerprint, isGeminiTaskGroupProtected, readGeminiAccountEmail, type GeminiTask } from "./index";

const EMAIL = "owner@example.com";
const ACCOUNT = createHash("sha256").update("gemini-account:" + EMAIL).digest("hex");
const CONV_ID = "0123456789abcdef";
const GEMINI_CONV_FP = historyConversationFingerprint("gemini", CONV_ID)!;
const ENTRYPOINT = "https://gemini.google.com/app";
const CONV_URL = "https://gemini.google.com/app/" + CONV_ID;

class FakeElement {
  readonly selectors: Record<string, FakeElement[]> = {};
  parentElement: FakeElement | null = null;
  innerText = "";
  textContent = "";
  disabled = false;
  readOnly = false;
  value = "";
  style: { display?: string; visibility?: string; pointerEvents?: string } = {};
  constructor(readonly attributes: Record<string, string> = {}, readonly x = 0) {}
  get id() { return this.attributes.id ?? ""; }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  querySelectorAll(selector: string) { return this.selectors[selector] ?? []; }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string) { return selector.includes("navigation") ? this : null; }
  contains(element: FakeElement | null): boolean {
    if (!element) return false;
    return element === this || Object.values(this.selectors).some(list => list.some(child => child.contains(element)));
  }
  cloneNode(): FakeElement {
    const clone = new FakeElement({ ...this.attributes }, this.x);
    clone.innerText = this.innerText;
    clone.textContent = this.textContent;
    return clone;
  }
  remove() {}
  getClientRects() { return [this.getBoundingClientRect()]; }
  getBoundingClientRect() { return { left: this.x - 1, top: 9, width: 2, height: 2 }; }
  matches(selector: string) {
    if (selector.includes(":disabled")) return this.disabled || this.attributes["aria-disabled"] === "true";
    return false;
  }
}

class FakeInputElement extends FakeElement { tagName = "INPUT"; select() {} }

type Locale = "en" | "ko";
type RenameMode = "dialog" | "inline";
type ScrollScenario = "growing" | "stalled" | "changed_title" | "duplicate" | "ownership_lost";
type GeminiTriggerFailureMode =
  | "trigger_missing"
  | "trigger_disabled"
  | "trigger_ambiguous"
  | "trigger_occluded_in_row"
  | "trigger_occluded_external"
  | "menu_open"
  | "title_changed";

function createFixture(options: { readonly locale?: Locale; readonly renameMode?: RenameMode; readonly scroll?: ScrollScenario;
  readonly mode?: "chat" | "task"; readonly selectedConnector?: string;
  readonly maxLength?: number; readonly clipPrefix?: boolean; readonly changeConfirm?: boolean; readonly confirmMoves?: boolean; readonly rowCovered?: boolean;
  readonly editorValueOnOpen?: (title: string) => string;
  readonly triggerFailure?: GeminiTriggerFailureMode;
  readonly readbackStalls?: boolean;
  readonly saveOutcome?: BrowserMutatingSaveResult;
  readonly onNavigate?: (next: string, state: { setTitle: (value: string) => void; humanInput: () => void; setDuplicateLinks: () => void; signal?: AbortSignal }) => Promise<void> | void;
  readonly onObserve?: (signal?: AbortSignal) => Promise<void> | void } = {}) {
  const locale = options.locale ?? "en";
  const renameMode = options.renameMode ?? "dialog";
  let route = ENTRYPOINT;
  let phase: "closed" | "menu" | "delete_dialog" | "rename_dialog" | "inline_editor" = "closed";
  let title = "Original title";
  let editorValue = "";
  let composerText = "";
  let focused = false;
  let removed = false;
  let http404 = false;
  let notice: string | undefined;
  let redirectToLanding = false;
  let verifyDelete = true;
  let observedEmail: string | undefined = EMAIL;
  let linkedMenu = true;
  let duplicateLinks = false;
  let duplicateTriggers = false;
  let dialogHeadingOverride: string | undefined;
  let dialogStrongTitle: string | undefined;
  let extraDialogControl = false;
  let userMessages = ["question"];
  let rendering = false;
  let pendingTitle: string | undefined;
  let humanDuringTitleWait = false;
  let assistantMessages = [{ text: "answer", complete: true, failed: false, busy: false }];
  let approvalCards: { fingerprint: string; buttons: [] }[] = [];
  let generating = false;
  let opens = 0, hovered = false, confirmEnabled = false, dialogOpened = false, rowCovered = options.rowCovered ?? false;
  const clicks: number[] = [];
  const navigations: string[] = [];
  let titleProbeCount = 0;
  let failTitleProbe = false;
  let listTop = 0, listHeight = 2400, targetTop = 1200, scrollWrites = 0;
  const scrollEffects: (string | undefined)[] = [];
  const boundary = new AbortController();
  let inputRevision = 0, replacements = 0, confirmations = 0;
  let inputBoundary = new AbortController();
  const humanInput = () => { inputBoundary.abort(); inputBoundary = new AbortController(); inputRevision++; };
  let connectorSelected = false;
  const named = (node: FakeElement, value: string) => { node.innerText = node.textContent = value; return node; };

  const labels = locale === "ko"
    ? {
        deleteItem: "삭제",
        renameItem: "이름 바꾸기",
        deleteHeading: "채팅을 삭제하시겠습니까?",
        deleteConfirm: "삭제",
        renameHeading: "채팅 이름 바꾸기",
        renameConfirm: "저장",
      }
    : {
        deleteItem: "Delete",
        renameItem: "Rename",
        deleteHeading: "Delete chat?",
        deleteConfirm: "Delete",
        renameHeading: "Rename chat",
        renameConfirm: "Rename",
      };

  const page = {
    async evaluate<Argument, Result>(source: string, argument: Argument, signal?: AbortSignal, effect?: "input" | "click"): Promise<Result> {
      signal?.throwIfAborted();
      if (source.includes("const { id, stage, action, title, expectedOrigin } = request")) {
        const req = argument as { stage?: string } | null;
        if (req?.stage === "title") {
          titleProbeCount++;
          if (failTitleProbe) throw new Error("simulated gemini title probe error");
        }
        if (req?.stage === "trigger") {
          if (options.triggerFailure === "title_changed") title = "Changed during trigger";
          if (options.triggerFailure === "menu_open") phase = "menu";
        }
        const row = new FakeElement({}, 1);
        const link = named(new FakeElement({ href: "/app/" + CONV_ID }, 2), title);
        link.parentElement = row;
        const link2 = named(new FakeElement({ href: "/app/" + CONV_ID }, 3), title);
        const trigger1 = new FakeElement({
          "aria-haspopup": "menu",
          "aria-expanded": phase === "menu" ? "true" : "false",
          id: "conv-menu-trigger",
          "aria-controls": "conv-menu",
        }, 10);
        const trigger2 = new FakeElement({ "aria-haspopup": "menu", "aria-expanded": "false" }, 11);
        const overlay = new FakeElement({ "aria-label": "overlay" }, 99);
        if (options.triggerFailure === "trigger_disabled") trigger1.disabled = true;
        let viewport: FakeElement | undefined;
        if (options.scroll) {
          viewport = Object.assign(new FakeElement(), { clientHeight: 400, clientTop: 0 });
          Object.defineProperties(viewport, {
            scrollHeight: { get: () => listHeight },
            scrollTop: {
              get: () => listTop,
              set: (top: number) => {
                scrollWrites++;
                scrollEffects.push(effect);
                if (options.scroll === "stalled") return;
                listTop = Math.max(0, Math.min(top, listHeight - 400));
                if (options.scroll === "growing" && scrollWrites <= 2) {
                  listHeight += 640;
                  targetTop += 640;
                }
                if (options.scroll === "changed_title") title = "Human renamed title";
                if (options.scroll === "duplicate") duplicateLinks = true;
                if (options.scroll === "ownership_lost") observedEmail = "other@example.com";
              },
            },
          });
          viewport.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 400 });
          row.parentElement = viewport;
          for (const element of [link, trigger1, trigger2]) {
            element.getBoundingClientRect = () => ({ left: element.x - 1, top: targetTop - listTop, width: 2, height: 2 });
          }
        }
        const triggers =
          options.triggerFailure === "trigger_missing" ? []
          : options.triggerFailure === "trigger_ambiguous" || duplicateTriggers ? [trigger1, trigger2]
          : [trigger1];
        row.selectors['a[href]'] = [link];
        row.selectors['button[aria-haspopup="menu"],[role="button"][aria-haspopup="menu"]'] = triggers;

        const renameItem = named(new FakeElement({ role: "menuitem" }, 21), labels.renameItem);
        const deleteItem = named(new FakeElement({ role: "menuitem" }, 20), labels.deleteItem);
        const menu = new FakeElement({ role: "menu", id: linkedMenu ? "conv-menu" : "other-menu" });
        menu.selectors['[role="menuitem"]'] = [renameItem, deleteItem];

        const deleteDialog = new FakeElement({ role: "dialog", "aria-label": dialogHeadingOverride ?? labels.deleteHeading });
        const deleteConfirm = named(new FakeElement({ role: "button" }, 40), labels.deleteConfirm);
        deleteDialog.selectors['button,[role="button"]'] = [deleteConfirm];
        if (dialogStrongTitle !== undefined) {
          deleteDialog.selectors["strong,b"] = [named(new FakeElement({}, 41), dialogStrongTitle)];
        }
        if (extraDialogControl) {
          deleteDialog.selectors['input,select,textarea,[role="checkbox"],[role="switch"],[role="radio"],[aria-checked]'] = [
            new FakeElement({ role: "checkbox", "aria-checked": "false" }, 42),
          ];
        }

        let selectionStart = 0, selectionEnd = 0;
        const renameInput = Object.assign(new FakeInputElement({}, 50), {
          maxLength: options.maxLength ?? -1,
          setSelectionRange(this: FakeInputElement, start: number, end: number) {
            if (start !== 0 || (end !== 0 && end !== this.value.length)) throw Error("wrong selection");
            selectionStart = start;
            selectionEnd = end;
          },
          setRangeText(this: FakeInputElement, text: string) { this.value = editorValue = text; }, dispatchEvent() {},
        });
        renameInput.value = editorValue;
        const renameConfirm = named(new FakeElement({ role: "button" }, options.confirmMoves && !dialogOpened ? 49 : 51), labels.renameConfirm);
        // Angular enables the button one DOM update after the value changes.
        renameConfirm.disabled = !confirmEnabled;
        const renameDialog = new FakeElement({ role: "dialog", "aria-label": labels.renameHeading });
        renameDialog.selectors['input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]),[role="textbox"]'] = [renameInput];
        renameDialog.selectors['button,[role="button"]'] = [renameConfirm];

        if (phase === "inline_editor") {
          row.selectors['input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]),[role="textbox"]'] = [renameInput];
        }

        const allHitTargets = [link, link2, trigger1, trigger2, renameItem, deleteItem, deleteConfirm, renameInput, renameConfirm];
        const linkVisible = !!title && !removed && !http404 && !notice && !(redirectToLanding && route === ENTRYPOINT);
        const document = {
          activeElement: focused ? renameInput : null,
          execCommand(_command: string, _ui: boolean, text: string) {
            replacements++;
            const inserted = options.clipPrefix ? text.slice(0, 3) : text;
            const next = editorValue.slice(0, selectionStart) + inserted + editorValue.slice(selectionEnd);
            const limited = renameInput.maxLength >= 0 && next.length > renameInput.maxLength
              ? next.slice(0, renameInput.maxLength)
              : next;
            renameInput.value = editorValue = limited;
            return true;
          },
          querySelectorAll(selector: string) {
            if (selector === "a[href]") return linkVisible ? (duplicateLinks ? [link, link2] : [link]) : [];
            if (selector === '[role="menu"]') return phase === "menu" ? [menu] : [];
            if (selector === '[role="dialog"],[role="alertdialog"]') {
              if (phase === "delete_dialog") return [deleteDialog];
              if (phase === "rename_dialog") return [renameDialog];
              return [];
            }
            return [];
          },
          getElementById() { return null; },
          elementFromPoint(x: number, y: number) {
            if (viewport && [link.x, trigger1.x, trigger2.x].includes(x) && (y < 0 || y >= 400)) return null;
            if (x === link.x && rowCovered) return overlay;
            if (x === trigger1.x && options.triggerFailure === "trigger_occluded_in_row") return link;
            if (x === trigger1.x && options.triggerFailure === "trigger_occluded_external") return overlay;
            return x === trigger1.x && !hovered ? link : allHitTargets.find(el => el.x === x) ?? null;
          },
        };
        return runInNewContext("(" + source + ")(argument)", {
          argument,
          document,
          HTMLElement: FakeElement,
          HTMLInputElement: FakeInputElement,
          URL, Event,
          location: new URL(route),
          innerHeight: 600,
          innerWidth: 1280,
          getComputedStyle: (element: FakeElement) => ({
            display: element?.style?.display ?? "block",
            visibility: element?.style?.visibility ?? "visible",
            pointerEvents: element?.style?.pointerEvents ?? "auto",
            opacity: "1",
            overflowY: element === viewport ? "auto" : "visible",
          }),
        }) as Result;
      }
      if (source.includes("focusGeminiComposer")) return { count: 1, focused: true, text: composerText } as Result;
      if (source.includes("findGeminiSendTarget")) return { count: 1, enabled: true, point: { x: 60, y: 10 } } as Result;
      if (source.startsWith("function inspectGeminiComposer")) {
        connectorSelected = !!options.selectedConnector;
        return { count: 1, editable: true, text: composerText, url: route,
          selectedConnectors: connectorSelected ? [options.selectedConnector] : [] } as Result;
      }
      // observeGeminiPageSource
      await options.onObserve?.(signal);
      signal?.throwIfAborted();
      const active = route === CONV_URL && !removed && !http404 && !notice && !rendering;
      return {
        url: route,
        ...(route === CONV_URL ? { conversationId: CONV_ID } : {}),
        mode: options.mode ?? "chat",
        loginRequired: false,
        composerCount: 1,
        composerEditable: true,
        composerFocused: phase === "closed",
        composerText,
        selectedConnectors: connectorSelected && route === ENTRYPOINT ? [options.selectedConnector] : [],
        userMessages: active ? userMessages : [],
        userMessageDetails: active ? userMessages.map(content => ({
          content,
          ...(content.startsWith("You said\n") ? { recoveryContent: content.slice("You said\n".length) } : {}),
          collapsed: false,
          hiddenContents: [],
          approvalChoice: content === "항상 허용" })) : [],
        assistantMessages: active ? assistantMessages : [],
        historyPaired: userMessages.length === assistantMessages.length,
        approval: { cards: active ? approvalCards : [], activityFingerprint: "idle", generating: active && generating, answerLength: active ? 6 : 0 },
        generating: active && generating,
        stopControlCount: 0,
        ...(notice && route === CONV_URL ? { pageError: notice } : {}),
        ...(observedEmail ? { accountEmail: observedEmail } : {}),
      } as Result;
    },
    async pointerMove() { hovered = true; },
    async pointerClick(point: { x: number; y: number }, _signal?: AbortSignal, revalidate?: () => Promise<boolean>) {
      if (point.x === 51 && options.changeConfirm) editorValue = "Different editor";
      if (point.x === 49) dialogOpened = true;
      if (revalidate && !await revalidate()) throw new BrowserPointerTargetChangedError();
      clicks.push(point.x);
      if (point.x === 2 && phase === "closed") {
        route = CONV_URL;
      } else if (point.x === 10 && phase === "closed") {
        phase = "menu";
      } else if (point.x === 20 && phase === "menu") {
        phase = "delete_dialog";
      } else if (point.x === 21 && phase === "menu") {
        editorValue = options.editorValueOnOpen ? options.editorValueOnOpen(title) : title;
        if (renameMode === "dialog") {
          phase = "rename_dialog";
          focused = false;
        } else {
          phase = "inline_editor";
          focused = true;
        }
      } else if (point.x === 50 && (phase === "rename_dialog" || phase === "inline_editor")) {
        focused = true;
      } else if (point.x === 51 && phase === "rename_dialog") {
        confirmations++;
        if (!options.readbackStalls) { title = editorValue; }
        phase = "closed";
        focused = false;
      } else if (point.x === 40 && phase === "delete_dialog") {
        removed = verifyDelete;
        route = ENTRYPOINT;
        phase = "closed";
      } else if (point.x === 60) {
        composerText = "";
        route = CONV_URL;
      } else {
        throw new Error("unexpected click at x=" + point.x + " in phase=" + phase);
      }
    },
    async clearFocusedEditable() {
      if (phase === "closed") { composerText = ""; return; }
      if (!focused) throw new Error("not focused");
      editorValue = "";
    },
    async insertFocusedText(value: string) {
      if (phase === "closed") { composerText = value; return; }
      if (!focused) throw new Error("not focused");
      editorValue = value;
    },
    async pressKey(key: string, _signal?: AbortSignal, revalidate?: () => Promise<boolean>) {
      if (phase === "inline_editor" && options.changeConfirm) editorValue = "Different editor";
      if (revalidate && !await revalidate()) throw Error("keyboard_target_changed");
      if (key.toLowerCase() === "enter" && phase === "closed") {
        const sent = composerText;
        composerText = "";
        if (route === CONV_URL && sent) {
          userMessages = [...userMessages, sent];
          assistantMessages = [...assistantMessages, { text: "follow-up answer", complete: true, failed: false, busy: false }];
        }
        route = CONV_URL;
        return;
      }
      if (key === "Enter" && phase === "inline_editor" && focused) {
        confirmations++;
        if (!options.readbackStalls) { title = editorValue; }
        phase = "closed";
        focused = false;
        return;
      }
      throw new Error("unexpected key: " + key);
    },
    async mutationRevision() { return clicks.length; },
    async waitForDomMutation() {
      if (editorValue.startsWith("[Tela Agent]") && !confirmEnabled) { confirmEnabled = true; return; }
      if (humanDuringTitleWait) { humanDuringTitleWait = false; humanInput(); return; }
      if (rowCovered) { rowCovered = false; return; }
      if (pendingTitle !== undefined) { title = pendingTitle; pendingTitle = undefined; return; }
      if (options.triggerFailure || options.readbackStalls || !linkedMenu) {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      if (!rendering) throw new Error("no further mutations in fixture");
      rendering = false;
    },
  } as unknown as BrowserPageAutomation;

  const host = new ControlledBrowserHost(async () => {
    opens++;
    return {
      async navigate(next: string, signal?: AbortSignal) {
        signal?.throwIfAborted();
        navigations.push(next);
        route = ((removed || redirectToLanding) && next === CONV_URL) ? ENTRYPOINT : next;
        phase = "closed";
        await options.onNavigate?.(next, {
          setTitle(value: string) { title = value; },
          humanInput,
          setDuplicateLinks() { duplicateLinks = true; },
          ...(signal ? { signal } : {}),
        });
      },
      async reveal() {},
      async hide() {},
      async close() {},
      capability<T>(cap: { key: symbol }): T | undefined {
        if (cap.key === BROWSER_PAGE_AUTOMATION.key) return page as T;
        if (cap.key === BROWSER_DOCUMENT_LIFETIME.key) return { current: () => ({ generation: 1, signal: boundary.signal }) } as T;
        if (cap.key === BROWSER_INPUT_OWNERSHIP.key) return { current: () => ({ revision: inputRevision, available: true, signal: inputBoundary.signal }) } as T;
        if (cap.key === BROWSER_MAIN_FRAME_HTTP_STATUS.key) return { current: () => http404 && route === CONV_URL ? { url: CONV_URL, status: 404 } : undefined } as T;
        if (cap.key === BROWSER_MUTATING_NETWORK_OBSERVER.key && options.saveOutcome) {
          return {
            mark: () => 1,
            waitForSaveOutcome: async () => options.saveOutcome!,
          } as T;
        }
        return undefined;
      },
    };
  });

  const provider = new GeminiWebChatProvider({
    browserHost: host,
    profileSlot: 2,
    entrypoint: ENTRYPOINT,
    ...(options.selectedConnector ? { connectorName: options.selectedConnector.toLowerCase() } : {}),
  });

  return {
    provider,
    host,
    clicks,
    navigations,
    scrollEffects,
    get scrollWrites() { return scrollWrites; },
    get opens() { return opens; },
    get title() { return title; },
    humanInput, get replacements() { return replacements; }, get confirmations() { return confirmations; }, get editorValue() { return editorValue; },
    setTitle(value: string) { title = value; },
    setEmail(value: string | undefined) { observedEmail = value; },
    setHttp404() { http404 = true; },
    setNotice(value: string) { notice = value; },
    setRedirectToLanding() { redirectToLanding = true; },
    setVerifyDelete(value: boolean) { verifyDelete = value; },
    unlinkMenu() { linkedMenu = false; },
    setDuplicateLinks() { duplicateLinks = true; },
    setDuplicateTriggers() { duplicateTriggers = true; },
    setDialogHeading(value: string) { dialogHeadingOverride = value; },
    setDialogStrongTitle(value: string) { dialogStrongTitle = value; },
    setExtraDialogControl() { extraDialogControl = true; },
    setUserMessages(value: string[]) { userMessages = value; },
    setAnswers(value: string[]) { assistantMessages = value.map(text => ({ text, complete: true, failed: false, busy: false })); },
    setAssistantMessages(value: { text: string; complete: boolean; failed: boolean; busy: boolean }[]) { assistantMessages = value; },
    setApprovalCardCount(count: number) { approvalCards = Array.from({ length: count }, (_, i) => ({ fingerprint: "card-" + i, buttons: [] })); },
    setGenerating(value: boolean) { generating = value; },
    setRenderingLate() { rendering = true; },
    setPendingTitle(value: string) { pendingTitle = value; },
    setHumanDuringTitleWait() { humanDuringTitleWait = true; },
    setFailTitleProbe(value: boolean) { failTitleProbe = value; },
    setComposerText(value: string) { composerText = value; },
    get titleProbeCount() { return titleProbeCount; },
  };
}

function withRecord(
  run: (record: ArchivedDelegationTranscript<WebProviderId>, archive: FileTranscriptArchive) => Promise<void>,
  mode: "chat" | "task" = "chat",
) {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-cleanup-"));
  const archive = new FileTranscriptArchive({ directory: root });
  const at = new Date().toISOString();
  const record = archive.save({
    session: {
      id: "gemini-created",
      providerId: "gemini",
      mode,
      profileSlot: 2,
      kind: "saved",
      ownership: "created",
      status: "ready",
      accountFingerprint: ACCOUNT,
      conversationId: CONV_ID,
      conversationUrl: CONV_URL,
      createdAt: at,
      updatedAt: at,
    },
    turns: [{
      id: "first",
      sessionId: "gemini-created",
      status: "completed",
      submissionState: "submitted",
      prompt: "question",
      answer: "answer",
      createdAt: at,
      updatedAt: at,
      completedAt: at,
    }],
  });
  return run(record, archive).finally(() => rmSync(root, { recursive: true, force: true }));
}

test("gemini normal delete verifies absence after reopening in both English and Korean UI and emits payload-free diagnostics", () => withRecord(async record => {
  for (const locale of ["en", "ko"] as const) {
    const f = createFixture({ locale });
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => { events.push(event); });
    try {
      expect(await f.provider.cleanupConversation(record, () => true)).toBe("deleted");
      expect(f.clicks).toEqual([10, 20, 40]);
      expect(f.navigations).toEqual([CONV_URL, ENTRYPOINT, CONV_URL]);
      expect(f.host.activeSurfaceCount).toBe(0);
      const stages = events.map(e => e.stage);
      expect(stages).toContain("web_history_cleanup_started");
      expect(stages).toContain("web_history_target_matched");
      expect(stages).toContain("web_history_menu_opened");
      expect(stages).toContain("web_history_confirm_ready");
      expect(stages).toContain("web_history_confirm_dispatched");
      expect(stages).toContain("web_history_cleanup_reverify");
      expect(stages).toContain("web_history_cleanup_finished");
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain(EMAIL);
      expect(serialized).not.toContain("Original title");
      expect(serialized).not.toContain("question");
      expect(serialized).not.toContain("answer");
    } finally {
      stop?.();
      await f.host.close();
    }
  }
}));

test("Gemini history reveal follows only proven list growth and preserves exact title, uniqueness and ownership", () => withRecord(async record => {
  for (const scroll of ["growing", "stalled", "changed_title", "duplicate", "ownership_lost"] as const) {
    const f = createFixture({ scroll });
    try {
      const result = await f.provider.cleanupConversation(record, () => true);
      expect(result).toBe(scroll === "growing" ? "deleted" : "unproven");
      expect(f.scrollWrites).toBe(scroll === "growing" ? 3 : 1);
      expect(f.scrollEffects).toEqual(Array(f.scrollWrites).fill("input"));
      expect(f.clicks).toEqual(scroll === "growing" ? [10, 20, 40] : []);
    } finally { await f.host.close(); }
  }
}));

test("already missing conversation (404, not-found notice, or landing redirect with no sidebar link) returns already_missing without clicking", () => withRecord(async (record, archive) => {
  for (const mode of ["http404", "notice_en", "notice_ko", "redirect"] as const) {
    const f = createFixture();
    try {
      if (mode === "http404") f.setHttp404();
      if (mode === "notice_en") f.setNotice("Chat not found");
      if (mode === "notice_ko") f.setNotice("채팅을 찾을 수 없습니다");
      if (mode === "redirect") f.setRedirectToLanding();
      expect(await f.provider.cleanupConversation(record, () => true)).toBe("already_missing");
      expect(f.clicks).toEqual([]);
      expect(f.navigations).toEqual([CONV_URL]);
    } finally {
      await f.host.close();
    }
  }
  const marked = archive.markRemoteDeleted(record);
  expect(marked.session.remoteDeletedAt).toEqual(expect.any(String));
  expect(marked.turns[0]?.answer).toBe("answer");
}));

test("ambiguous targets, unlinked menu, wrong dialog, extra control, wrong account, human continuation, or archive change never click confirm", () => withRecord(async record => {
  for (const variant of ["dup_links", "dup_triggers", "unlinked_menu", "wrong_heading", "wrong_strong", "extra_control", "wrong_account", "missing_receipt", "archive_changed"] as const) {
    const f = createFixture();
    try {
      if (variant === "dup_links") f.setDuplicateLinks();
      if (variant === "dup_triggers") f.setDuplicateTriggers();
      if (variant === "unlinked_menu") f.unlinkMenu();
      if (variant === "wrong_heading") f.setDialogHeading("Settings");
      if (variant === "wrong_strong") f.setDialogStrongTitle("Another conversation");
      if (variant === "extra_control") f.setExtraDialogControl();
      if (variant === "wrong_account") f.setEmail("someone-else@example.com");
      const { ownershipReceipt: _receipt, ...sessionWithoutReceipt } = record.session;
      const targetRecord = variant === "missing_receipt"
        ? { ...record, session: sessionWithoutReceipt }
        : record;
      const stillCurrent = () => variant !== "archive_changed" || !f.clicks.includes(20);
      expect(await f.provider.cleanupConversation(targetRecord, stillCurrent)).toBe("unproven");
      expect(f.clicks).not.toContain(40);
      if (variant === "dup_links" || variant === "dup_triggers" || variant === "wrong_account" || variant === "missing_receipt") {
        expect(f.clicks).toEqual([]);
      }
    } finally {
      await f.host.close();
    }
  }
  const continued = createFixture();
  try {
    continued.setUserMessages(["question", "human follow-up"]);
    expect(await continued.provider.cleanupConversation(record, () => true)).toBe("user_continued");
    expect(continued.clicks).toEqual([]);
  } finally {
    await continued.host.close();
  }
}));

test("a page that renders after navigation, or holds a recorded approval choice, is still Tela's own conversation", () => withRecord(async record => {
  for (const variant of ["late", "covered", "approved"] as const) {
    const f = createFixture({ rowCovered: variant === "covered" });
    try {
      if (variant === "late") f.setRenderingLate();
      else if (variant === "approved") {
        f.setUserMessages(["question", "항상 허용"]);
        f.setAnswers(["let me check", "answer"]);
      }
      expect(await f.provider.cleanupConversation(record, () => true)).toBe("deleted");
    } finally { await f.host.close(); }
  }
}));

test("delete click without verified absence on reopen returns unproven and never retries delete", () => withRecord(async record => {
  const f = createFixture();
  try {
    f.setVerifyDelete(false);
    expect(await f.provider.cleanupConversation(record, () => true)).toBe("unproven");
    expect(f.clicks).toEqual([10, 20, 40]);
    expect(f.navigations).toEqual([CONV_URL, ENTRYPOINT, CONV_URL]);
  } finally {
    await f.host.close();
  }
}));

test("first saved Gemini title prefixes the original live lease once, including Task with a different archive ID", () => withRecord(async (record, archive) => {
  for (const scenario of [
    { initial: "", title: "  Current  title  ", renamed: true },
    { title: "Long " + "word ".repeat(100), renamed: true },
    { title: "Renamed elsewhere", locale: "ko", renamed: true },
    { title: "Inline  title", renameMode: "inline", renamed: true },
    { title: "Scrolled title", scroll: "growing", renamed: true },
    { title: "Task  title", mode: "task", selectedConnector: "DemoTool", renamed: true },
    { title: "Late account", mode: "task", lateAccount: true, renamed: true },
    { title: "Task mismatch", mode: "task", selectedConnector: "DemoTool", authorMismatch: true, renamed: false },
    { title: "Local title", human: true, renamed: false },
    { title: "[Tela Agent] Already", renamed: false },
    { title: "No room for body", maxLength: 13, renamed: false, editorOpened: true },
    { title: "Unexpected clipping", clipPrefix: true, renameMode: "inline", renamed: false, editorOpened: true, rollback: true },
    { title: "Changed before confirm", changeConfirm: true, renamed: false, editorOpened: true },
    { title: "Dialog still opening", confirmMoves: true, renamed: true },
    { title: "", renamed: false },
  ] as const) {
    const f = createFixture(scenario);
    const mode = "mode" in scenario ? scenario.mode : "chat";
    const connector = "selectedConnector" in scenario ? scenario.selectedConnector : undefined;
    try {
      await f.provider.renameCreatedConversation(record);
      expect(f.opens).toBe(0);
      f.setTitle("initial" in scenario ? scenario.initial : "Old title");
      // Model the rendered user-query body, including the visually hidden h5
      // screen-reader label and selected @connector; do not change ownership rules.
      if (connector) f.setUserMessages(["You said\n@" + connector + "\nquestion"]);
      if ("lateAccount" in scenario) f.setEmail(undefined);
      const session = await f.provider.openSession({ mode, profileSlot: 2 });
      expect(session.accountFingerprint).toBe("lateAccount" in scenario ? undefined : ACCOUNT);
      f.setEmail(EMAIL);
      const submitted = await f.provider.submitTurn(session, { prompt: "question" });
      const turn = await f.provider.observeTurn(session, submitted.id);
      expect(turn?.status).toBe("completed");
      expect(turn?.id).toBe(submitted.id);
      expect(f.provider.getAccountFingerprint(session)).toBe(ACCOUNT);
      expect(f.provider.getAccountEmail(session)).toBe(EMAIL);
      const logicalId = "logical-" + session.id;
      const current = archive.save({
        session: { ...session, id: logicalId, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
          conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: logicalId }],
      });
      expect(current.session.id).not.toBe(session.id);
      expect(current.session.ownershipReceipt?.authors[0]?.turnId).toBe(submitted.id);
      const clicksBeforeRename = f.clicks.length;
      f.setTitle(scenario.title);
      if ("human" in scenario) f.humanInput();
      if ("authorMismatch" in scenario) f.setUserMessages(["You said\n@DemoTool\nother request"]);
      if (mode === "task") expect(await f.provider.inspectConversation(session, current)).toEqual({ state: "authorMismatch" in scenario ? "unproven" : "owned" });
      if (scenario.title === "Late account") {
        const [users, answers] = [["question"], [turn!.answer!]];
        f.setUserMessages([...users, "from the user"]);
        f.setAnswers([...answers, "answer to the user"]);
        f.setGenerating(true);
        expect(await f.provider.inspectConversation(session, current)).toEqual({ state: "unproven" });
        f.setGenerating(false);
        expect(await f.provider.inspectConversation(session, current)).toEqual({ state: "user_continued",
          userTurns: [{ prompt: "from the user", answer: "answer to the user" }] });
        f.setUserMessages(users);
        f.setAnswers(answers);
      }
      await f.provider.renameCreatedConversation(current);
      const inline = "renameMode" in scenario && scenario.renameMode === "inline";
      const opened = "editorOpened" in scenario;
      expect(f.title).toBe(scenario.renamed ? "[Tela Agent] " + scenario.title : scenario.title);
      expect(f.clicks.slice(clicksBeforeRename)).toEqual(scenario.renamed ? (inline ? [10, 21] : [10, 21, 50, 51])
        : opened ? (inline ? [10, 21] : [10, 21, 50]) : []);
      expect(f.confirmations).toBe(scenario.renamed ? 1 : 0);
      if ("maxLength" in scenario) expect(f.replacements).toBe(0);
      if ("rollback" in scenario) expect(f.editorValue).toBe(scenario.title);
      expect(f.scrollWrites).toBe("scroll" in scenario ? 3 : 0);
      const clicks = [...f.clicks];
      f.setTitle("Later title");
      await f.provider.renameCreatedConversation(current);
      expect(f.clicks).toEqual(clicks);
      expect(f.title).toBe("Later title");
      await f.provider.closeSession(session);
    } finally { await f.host.close(); }
  }
}));

test("gemini cleanup deletes a long-idle running conversation but never one that is recent or still generating", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-cleanup-running-"));
  const at = new Date(Date.now() - 8 * 86400000).toISOString();
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    const record = archive.save({
      session: { id: "gemini-running", providerId: "gemini", mode: "task", profileSlot: 2, kind: "saved", ownership: "created",
        status: "ready", accountFingerprint: ACCOUNT, conversationId: CONV_ID, conversationUrl: CONV_URL, createdAt: at, updatedAt: at },
      turns: [{ id: "first", sessionId: "gemini-running", status: "running", submissionState: "submitted", prompt: "question", createdAt: at, updatedAt: at }],
    });
    for (const [cards, generating, expected] of [[0, false, "deleted"], [1, false, "deleted"], [0, true, "unproven"]] as const) {
      const f = createFixture();
      try {
        f.setApprovalCardCount(cards);
        f.setGenerating(generating);
        expect(await f.provider.cleanupConversation(record, () => true)).toBe(expected);
      } finally { await f.host.close(); }
    }
    const recent = { ...record, session: { ...record.session, updatedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString() } };
    const f = createFixture();
    try {
      expect(await f.provider.cleanupConversation(recent, () => true)).toBe("unproven");
      expect(f.clicks).toEqual([]);
    } finally { await f.host.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("isGeminiTaskGroupProtected allows a single leaf approval wait but protects unresolved tasks and unverified steering", () => withRecord(async record => {
  const at = record.session.createdAt;
  const base: Omit<GeminiTask, "taskId" | "status"> = {
    version: 1,
    profileSlot: 2,
    mode: "task",
    prompt: "p",
    steeringCount: 0,
    createdAt: at,
    updatedAt: at,
  };
  expect(isGeminiTaskGroupProtected(record, [
    { ...base, taskId: "root", status: "completed", archiveSessionId: record.session.id, conversationId: CONV_ID, conversationUrl: CONV_URL },
    { ...base, taskId: "child", parentTaskId: "root", status: "completed" },
    { ...base, taskId: "grandchild", parentTaskId: "child", status: "failed", completedAt: at },
  ])).toBe(false);

  for (const activeStatus of ["starting", "running", "interrupted"] as const) {
    expect(isGeminiTaskGroupProtected(record, [
      { ...base, taskId: "root", status: "completed", archiveSessionId: record.session.id, conversationId: CONV_ID },
      { ...base, taskId: "child", parentTaskId: "root", status: "completed" },
      { ...base, taskId: "grandchild", parentTaskId: "child", status: activeStatus },
    ])).toBe(true);
  }

  // Single unsteered leaf waiting_approval is eligible for cleanup after its deadline.
  expect(isGeminiTaskGroupProtected(record, [
    { ...base, taskId: "root", status: "completed", archiveSessionId: record.session.id, conversationId: CONV_ID },
    { ...base, taskId: "child", parentTaskId: "root", status: "waiting_approval" },
  ])).toBe(false);

  // Steered or unconfirmed waiting_approval stays protected.
  expect(isGeminiTaskGroupProtected(record, [
    { ...base, taskId: "root", status: "waiting_approval", archiveSessionId: record.session.id, conversationId: CONV_ID, steeringCount: 1 },
  ])).toBe(true);
  expect(isGeminiTaskGroupProtected(record, [
    { ...base, taskId: "root", status: "waiting_approval", archiveSessionId: record.session.id, conversationId: CONV_ID, lastSteeringStatus: "unknown" },
  ])).toBe(true);

  expect(isGeminiTaskGroupProtected(record, [
    { ...base, taskId: "root", status: "completed", archiveSessionId: record.session.id, conversationId: CONV_ID },
    { ...base, taskId: "child", parentTaskId: "root", status: "failed" },
  ])).toBe(true);

  expect(isGeminiTaskGroupProtected(record, [
    { ...base, taskId: "root", status: "completed", archiveSessionId: record.session.id, lastSteeringStatus: "unknown" },
  ])).toBe(true);

  expect(isGeminiTaskGroupProtected(record, [
    { ...base, taskId: "unrelated", status: "running", conversationId: "9999999999999999" },
  ])).toBe(false);

  // Uncertainty protects only until every linked Task has been idle for 7 days.
  const idle = [
    { ...base, taskId: "root", status: "completed", archiveSessionId: record.session.id, conversationId: CONV_ID, lastSteeringStatus: "unknown" },
    { ...base, taskId: "child", parentTaskId: "root", status: "running" },
  ] as const;
  const deadline = Date.parse(at) + 7 * 86400000;
  expect(isGeminiTaskGroupProtected(record, idle, deadline - 1)).toBe(true);
  expect(isGeminiTaskGroupProtected(record, idle, deadline)).toBe(false);
  expect(isGeminiTaskGroupProtected(record, [idle[0], { ...idle[1], updatedAt: new Date(deadline - 1).toISOString() }], deadline)).toBe(true);
}));

test("gemini cleanup accepts abandoned waiting_approval only with 1 card and not generating", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-cleanup-approval-"));
  const at = new Date().toISOString();
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    const record = archive.save({
      session: { id: "gemini-wait", providerId: "gemini", mode: "task", profileSlot: 2, kind: "saved", ownership: "created",
        status: "ready", accountFingerprint: ACCOUNT, conversationId: CONV_ID, conversationUrl: CONV_URL, createdAt: at, updatedAt: at },
      turns: [{ id: "first", sessionId: "gemini-wait", status: "waiting_approval", submissionState: "submitted", prompt: "question",
        pendingApproval: { cardCount: 1, reason: "disabled" }, createdAt: at, updatedAt: at }],
    });
    const ok = createFixture();
    try {
      ok.setAssistantMessages([{ text: "", complete: false, failed: false, busy: false }]);
      ok.setApprovalCardCount(1);
      expect(await ok.provider.cleanupConversation(record, () => true)).toBe("deleted");
      expect(ok.clicks).toEqual([10, 20, 40]);
    } finally { await ok.host.close(); }

    for (const variant of ["generating", "two_cards", "zero_cards"] as const) {
      const f = createFixture();
      try {
        if (variant === "generating") {
          f.setAssistantMessages([{ text: "", complete: false, failed: false, busy: false }]);
          f.setApprovalCardCount(1);
          f.setGenerating(true);
        } else if (variant === "two_cards") {
          f.setAssistantMessages([{ text: "", complete: false, failed: false, busy: false }]);
          f.setApprovalCardCount(2);
        } else {
          f.setAssistantMessages([{ text: "", complete: false, failed: false, busy: false }]);
          f.setApprovalCardCount(0);
        }
        expect(await f.provider.cleanupConversation(record, () => true)).toBe("unproven");
        expect(f.clicks).toEqual([]);
      } finally { await f.host.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ownership inspection verifies connectorBodyFingerprint on a fresh provider without connectorName, rejects prefix/suffix or guessing, and ignores finished answer formatting/buttons", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-ownership-exact-"));
  const at = new Date().toISOString();
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    const taskRecord = archive.save({
      session: {
        id: "gemini-task-exact",
        providerId: "gemini",
        mode: "task",
        profileSlot: 2,
        kind: "saved",
        ownership: "created",
        status: "ready",
        accountFingerprint: ACCOUNT,
        conversationId: CONV_ID,
        conversationUrl: CONV_URL,
        createdAt: at,
        updatedAt: at,
      },
      turns: [
        { id: "t1", sessionId: "gemini-task-exact", status: "completed", submissionState: "submitted",
          prompt: "first question", answer: "first answer",
          connectorBodyFingerprint: geminiConnectorBodyFingerprint("DemoTool", "first question")!,
          createdAt: at, updatedAt: at, completedAt: at },
        { id: "t2", sessionId: "gemini-task-exact", status: "completed", submissionState: "submitted",
          prompt: "second question", answer: "second answer",
          connectorBodyFingerprint: geminiConnectorBodyFingerprint("DemoTool", "second question")!,
          createdAt: at, updatedAt: at, completedAt: at },
      ],
    });
    expect(taskRecord.session.ownershipReceipt?.authors.map(author => author.connectorBodyFingerprint)).toEqual([
      geminiConnectorBodyFingerprint("DemoTool", "first question"),
      geminiConnectorBodyFingerprint("DemoTool", "second question"),
    ]);
    expect(JSON.stringify(taskRecord.session.ownershipReceipt)).not.toContain("DemoTool");

    // Subsequent archive saves without connectorBodyFingerprint on the turn preserve the receipt fingerprint.
    const resaved = archive.save({
      session: taskRecord.session,
      turns: taskRecord.turns.map(({ connectorBodyFingerprint: _omit, ...rest }) => rest),
    });
    expect(resaved.session.ownershipReceipt?.authors.map(author => author.connectorBodyFingerprint)).toEqual([
      geminiConnectorBodyFingerprint("DemoTool", "first question"),
      geminiConnectorBodyFingerprint("DemoTool", "second question"),
    ]);

    // 0. Without connectorBodyFingerprint in the receipt, provider connectorName guessing must NOT pass.
    const { ownershipReceipt: _receipt, ...baseSession } = taskRecord.session;
    const withoutConnectorProof = archive.save({
      session: { ...baseSession, id: "gemini-task-no-connector-proof" },
      turns: taskRecord.turns.map(({ connectorBodyFingerprint: _omit, ...rest }) => ({
        ...rest, sessionId: "gemini-task-no-connector-proof",
      })),
    });
    const guessed = createFixture({ mode: "task", selectedConnector: "DemoTool" });
    try {
      guessed.setUserMessages(["You said\n@DemoTool\nfirst question", "You said\n@DemoTool\nsecond question"]);
      guessed.setAnswers(["first answer", "second answer"]);
      expect(await guessed.provider.cleanupConversation(withoutConnectorProof, () => true)).toBe("unproven");
      expect(guessed.clicks).toEqual([]);
    } finally { await guessed.host.close(); }

    // 1. Fresh provider WITHOUT connectorName or liveTurns verifies @connector via receipt connectorBodyFingerprint,
    // even when finished answers lack completion buttons or differ in rendered text.
    const valid = createFixture({ mode: "task" });
    try {
      valid.setUserMessages(["You said\n@DemoTool\nfirst question", "You said\n@DemoTool\nsecond question"]);
      valid.setAssistantMessages([
        { text: "first answer", complete: false, failed: false, busy: false },
        { text: "reformatted second answer", complete: false, failed: false, busy: false },
      ]);
      expect(await valid.provider.cleanupConversation(resaved, () => true)).toBe("deleted");
    } finally { await valid.host.close(); }

    // 2. Arbitrary prefix/suffix additions or foreign connector must be rejected (no substring match).
    for (const tampered of [
      "You said\nextra @DemoTool\nfirst question",
      "You said\n@DemoTool\nextra first question",
      "You said\n@DemoTool\nfirst question extra",
      "You said\n@OtherTool\nfirst question",
      "prefix first question",
      "first question suffix",
    ]) {
      const f = createFixture({ mode: "task" });
      try {
        f.setUserMessages([tampered, "You said\n@DemoTool\nsecond question"]);
        f.setAnswers(["first answer", "second answer"]);
        expect(await f.provider.cleanupConversation(taskRecord, () => true)).toBe("unproven");
        expect(f.clicks).toEqual([]);
      } finally { await f.host.close(); }
    }

    // 3. Active busy / generating states must stay protected.
    for (const variant of ["past_busy", "generating"] as const) {
      const f = createFixture({ mode: "task" });
      try {
        f.setUserMessages(["You said\n@DemoTool\nfirst question", "You said\n@DemoTool\nsecond question"]);
        if (variant === "past_busy") {
          f.setAssistantMessages([
            { text: "first answer", complete: false, failed: false, busy: true },
            { text: "second answer", complete: true, failed: false, busy: false },
          ]);
        } else {
          f.setAssistantMessages([
            { text: "first answer", complete: false, failed: false, busy: false },
            { text: "second answer", complete: true, failed: false, busy: false },
          ]);
          f.setGenerating(true);
        }
        expect(await f.provider.cleanupConversation(taskRecord, () => true)).toBe("unproven");
        expect(f.clicks).toEqual([]);
      } finally { await f.host.close(); }
    }

    // 4. User direct continuation is still detected even when a past turn lacks completion buttons.
    const continued = createFixture({ mode: "task" });
    try {
      continued.setUserMessages(["You said\n@DemoTool\nfirst question", "You said\n@DemoTool\nsecond question", "human follow-up"]);
      continued.setAssistantMessages([
        { text: "first answer", complete: false, failed: false, busy: false },
        { text: "second answer", complete: true, failed: false, busy: false },
      ]);
      expect(await continued.provider.cleanupConversation(taskRecord, () => true)).toBe("user_continued");
      expect(continued.clicks).toEqual([]);
    } finally { await continued.host.close(); }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real DOM names the Google account only when the account control is unambiguous", async () => {
  for (const [html, expected] of [
    ['<a aria-label="Google 계정: Owner &#10;(Owner@example.com)" href="https://accounts.google.com/SignOutOptions">O</a>', "owner@example.com"],
    ['<button aria-label="Google Account: Owner (owner@example.com)">O</button><p>other@example.com</p>', "owner@example.com"],
    ['<button aria-label="Google Account: A (a@example.com)">A</button><div data-email="b@example.com">B</div>', null],
    ['<main>owner@example.com</main>', null],
  ] as const) {
    await withGeminiDom(html, async page => {
      expect(await page.evaluate<undefined, string | null>(`() => (${readGeminiAccountEmail.toString()})() ?? null`, undefined)).toBe(expected);
    }, "https://gemini.google.com/app");
  }
}, 20_000);

test("real DOM finds the conversation entry in a sidebar rendered inside main, not a link in an answer", async () => {
  const entry = (id: string, title: string) => `<gem-nav-list-item style="display:block"><a href="/app/${id}">${title}</a>
    <button aria-haspopup="menu" aria-label="menu">m</button></gem-nav-list-item>`;
  const answer = `<p><a href="/app/${CONV_ID}">Answer link</a><button aria-haspopup="menu">x</button></p>`;
  for (const [sidebar, expected] of [
    [entry(CONV_ID, "Original title") + entry("fedcba9876543210", "Other"), "Original title"],
    [entry("fedcba9876543210", "Other"), undefined],
  ] as const) {
    await withGeminiDom(`<main><bard-sidenav role="region"><mat-nav-list role="navigation">${sidebar}</mat-nav-list></bard-sidenav>${answer}</main>`,
      async page => {
        const surface = { capability: (cap: { key: symbol }) => cap.key === BROWSER_PAGE_AUTOMATION.key ? page : undefined };
        expect(await observeGeminiHistoryTitle(surface as never, CONV_ID, ENTRYPOINT)).toBe(expected);
      }, CONV_URL);
  }
}, 20_000);

test("real DOM targets are measured after a finite opening animation, without waiting for it or an endless one", async () => {
  await withGeminiDom(`<style>@keyframes open { from { transform: translateY(80px) } } @keyframes spin { to { rotate: 360deg } }
    #dialog { animation: open 20s } #spinner { animation: spin 1s infinite }</style><div id="dialog">Rename</div><i id="spinner">.</i>`,
    async page => {
      const top = () => page.evaluate<null, number>(`() => Math.round(document.getElementById("dialog").getBoundingClientRect().top)`, null);
      const started = Date.now();
      await settleHistoryAnimations(page);
      const settled = await top();
      expect(Date.now() - started).toBeLessThan(900);
      await Bun.sleep(350);
      expect(await top()).toBe(settled);
    }, CONV_URL);
}, 20_000);

test("a real focused title field is replaced in one step and the page sees the new value", async () => {
  await withGeminiDom(`<input id="title" value="Old title"><input id="other" value="keep"><script>
    title.addEventListener("input", () => { document.body.dataset.seen = title.value; }); title.focus();</script>`,
    async page => {
      await page.evaluate<null, void>(`() => document.getElementById("title").focus()`, null);
      await prependFocusedHistoryTitle(page, "[Tela Agent] Old title", undefined, {
        source: `() => ({ focused: document.activeElement === document.getElementById("title"), value: document.getElementById("title").value })`,
        request: null, value: "Old title",
      });
      expect(await page.evaluate<null, unknown>(`() => [document.getElementById("title").value, document.body.dataset.seen, document.getElementById("other").value]`, null))
        .toEqual(["[Tela Agent] Old title", "[Tela Agent] Old title", "keep"]);
    }, CONV_URL);
}, 20_000);

test("an answer behind an open dialog reads the same while the dialog hides the app from assistive technology", async () => {
  await withGeminiDom(`<div id="app"><main><user-query>question</user-query><model-response aria-busy="false"><h2 class="cdk-visually-hidden">Gemini said</h2><div class="sender">Gemini</div>
    <message-content><p>the answer</p><span aria-hidden="true">decoration</span></message-content></model-response></main></div>`, async page => {
    const answer = async () => (await page.evaluate<undefined, { assistantMessages: { text: string }[] }>(observeGeminiPageSource, undefined)).assistantMessages[0]?.text;
    expect(await answer()).toBe("the answer");
    await page.evaluate<null, void>(`() => document.getElementById("app").setAttribute("aria-hidden", "true")`, null);
    expect(await answer()).toBe("the answer");
  }, CONV_URL);
}, 20_000);

test("a tool step or thought counts as activity while a running clock does not", async () => {
  await withGeminiDom(`<main><user-query>question</user-query><model-response aria-busy="true"><thinking-overlay>Working <span id="clock">12s</span><p id="step"></p></thinking-overlay></model-response></main>`, async page => {
    const key = async (id: string, text: string) => {
      await page.evaluate<string[], void>(`([id, text]) => { document.getElementById(id).textContent = text; }`, [id, text]);
      return (await page.evaluate<undefined, { activityKey?: string }>(observeGeminiPageSource, undefined)).activityKey;
    };
    const first = await key("clock", "12s");
    expect(first).toBeDefined();
    expect(await key("clock", "13s")).toBe(first);
    expect(await key("step", "Running bun test")).not.toBe(first);
  }, CONV_URL);
}, 20_000);

test("Gemini cleanup matches steering in order and protects human continuations", () => withRecord(async (record, archive) => {
  const { steeringProof } = await import("@tela/web-delegation-core");
  const saved = archive.save({ session: record.session, turns: [{ ...record.turns[0]!, steeringCount: 2, steeringInputBytes: 6,
    lastSteeringStatus: "accepted", steeringProofs: ["one", "two"].map(steeringProof) }] });
  for (const variant of ["exact", "reversed", "manual"] as const) {
    const f = createFixture();
    try {
      f.setUserMessages(["question", ...(variant === "reversed" ? ["two", "one"] : ["one", "two"]), ...(variant === "manual" ? ["human"] : [])]);
      f.setAnswers(["working", "working", "answer", ...(variant === "manual" ? ["another answer"] : [])]);
      expect(await f.provider.cleanupConversation(saved, () => true)).toBe(
        variant === "exact" ? "deleted" : variant === "manual" ? "user_continued" : "unproven");
    } finally { await f.host.close(); }
  }
}));

test("Gemini cleanup proves a long conversation from the latest requests that the page shows", () => withRecord(async (record, archive) => {
  const turns = [record.turns[0]!, ...["two", "three", "four"].map(prompt => ({ ...record.turns[0]!, id: prompt, prompt, answer: "answer to " + prompt }))];
  const saved = archive.save({ session: { ...record.session, usage: { ...record.session.usage!, submittedTurns: 4 } }, turns });
  for (const [shown, expected] of [
    [["question", "two", "three", "four"], "deleted"],
    [["three", "four"], "deleted"],
    [["three", "four", "human"], "user_continued"],
    [["question", "two", "three"], "unproven"],
    [["two", "four"], "unproven"],
    [["human", "four"], "unproven"],
  ] as const) {
    const f = createFixture();
    try {
      f.setUserMessages([...shown]);
      f.setAnswers(shown.map(prompt => "answer to " + prompt));
      expect(await f.provider.cleanupConversation(saved, () => true)).toBe(expected);
    } finally { await f.host.close(); }
  }
}));

test("Gemini first-turn rename waits for async sidebar title generation and aborts immediately on human input", () => withRecord(async (_record, archive) => {
  for (const scenario of [
    { initial: "", pending: "Generated Gemini title", human: false, expected: "[Tela Agent] Generated Gemini title" },
    { initial: "Gemini", pending: "Generated after default", human: false, expected: "[Tela Agent] Generated after default" },
    { initial: "Gemini", pending: "Never clicked", human: true, expected: "Gemini" },
  ]) {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = createFixture();
    try {
      const session = await f.provider.openSession({ mode: "chat", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: "question" });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
          conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      const clicksBefore = f.clicks.length;
      f.setTitle(scenario.initial);
      if (scenario.human) f.setHumanDuringTitleWait();
      else f.setPendingTitle(scenario.pending);
      await f.provider.renameCreatedConversation(current);
      expect(f.title).toBe(scenario.expected);
      if (scenario.human) {
        expect(f.clicks.slice(clicksBefore)).toEqual([]);
        expect(events.some(e => e.stage === "web_history_mutation_unproven" && e.reason_class === "input_ownership_unproven")).toBe(true);
      } else {
        expect(f.confirmations).toBe(1);
      }
      await f.provider.closeSession(session);
    } finally { stop?.(); await f.host.close(); }
  }
}));

test("agentHistoryTitle stays non-truncating by default and truncates safely by UTF-16 code units only when opted in", () => {
  const longAscii = "a".repeat(200);
  expect(agentHistoryTitle(longAscii, 128)).toBeUndefined();
  expect(agentHistoryTitle(longAscii, 128, { truncateToMaxLength: true })).toBe("[Tela Agent] " + "a".repeat(115));

  // Korean BMP syllables count as 1 UTF-16 code unit each.
  const korean = "가".repeat(150);
  const renamedKorean = agentHistoryTitle(korean, 128, { truncateToMaxLength: true });
  expect(renamedKorean).toBe("[Tela Agent] " + "가".repeat(115));
  expect(renamedKorean!.length).toBe(128);

  // Surrogate pair (🚀 = 2 UTF-16 code units) straddling the 128 boundary must not be split.
  const straddlingSurrogate = "a".repeat(114) + "🚀tail";
  const renamedStraddling = agentHistoryTitle(straddlingSurrogate, 128, { truncateToMaxLength: true });
  expect(renamedStraddling).toBe("[Tela Agent] " + "a".repeat(114));
  expect(renamedStraddling!.length).toBe(127);

  // Surrogate pair fitting exactly at the 128 boundary is preserved intact.
  const exactSurrogate = "a".repeat(113) + "🚀tail";
  const renamedExact = agentHistoryTitle(exactSurrogate, 128, { truncateToMaxLength: true });
  expect(renamedExact).toBe("[Tela Agent] " + "a".repeat(113) + "🚀");
  expect(renamedExact!.length).toBe(128);

  // Multi-codepoint ZWJ emoji straddling the boundary is kept whole.
  const zwjEmoji = "a".repeat(110) + "👨‍👩‍👧‍👦tail";
  const renamedZwj = agentHistoryTitle(zwjEmoji, 128, { truncateToMaxLength: true });
  expect(renamedZwj).toBe("[Tela Agent] " + "a".repeat(110));

  // Leading/trailing whitespace is handled cleanly without returning an empty body or lone surrogate.
  expect(agentHistoryTitle("   " + "b".repeat(114) + "   tail", 128, { truncateToMaxLength: true }))
    .toBe("[Tela Agent] " + "b".repeat(114));
  expect(agentHistoryTitle("No room", 13, { truncateToMaxLength: true })).toBeUndefined();
  expect(agentHistoryTitle("🚀hello", 14, { truncateToMaxLength: true })).toBeUndefined();
  expect(agentHistoryTitle("🚀hello", 15, { truncateToMaxLength: true })).toBe("[Tela Agent] 🚀");
  expect(agentHistoryTitle("👨‍👩‍👧‍👦hello", 17, { truncateToMaxLength: true })).toBeUndefined();
});

test("Gemini first-turn rename settles long/prompt-derived titles, enforces editor maxLength when still long, preserves ownership, and aborts on human input", () => withRecord(async (_record, archive) => {
  const longPrompt = "A".repeat(104) + "🚀" + "B".repeat(2312); // 2418 UTF-16 code units
  const connectorTitle = "@DemoTool " + longPrompt; // 2428 UTF-16 code units, prompt-derived

  // 1. Long prompt-derived initial title settles via DOM mutation to a short auto-generated title.
  {
    const f = createFixture({ mode: "task", selectedConnector: "DemoTool", maxLength: 128 });
    try {
      f.setUserMessages(["You said\n@DemoTool\n" + longPrompt]);
      const session = await f.provider.openSession({ mode: "task", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: longPrompt });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
          conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      f.setTitle(connectorTitle);
      f.setPendingTitle("Settled short title");
      await f.provider.renameCreatedConversation(current);
      expect(f.title).toBe("[Tela Agent] Settled short title");
      expect(f.confirmations).toBe(1);
      await f.provider.closeSession(session);
    } finally { await f.host.close(); }
  }

  // 2. Short exact-prompt initial title also settles when Gemini replaces it with an auto-generated title.
  {
    const shortPrompt = "Summarize the sidebar title settling logic";
    const f = createFixture({ maxLength: 128 });
    try {
      f.setUserMessages([shortPrompt]);
      const session = await f.provider.openSession({ mode: "chat", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: shortPrompt });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
          conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      f.setTitle(shortPrompt);
      f.setPendingTitle("Sidebar Title Settling");
      await f.provider.renameCreatedConversation(current);
      expect(f.title).toBe("[Tela Agent] Sidebar Title Settling");
      expect(f.confirmations).toBe(1);
      await f.provider.closeSession(session);
    } finally { await f.host.close(); }
  }

  // 3. Still long past settle wait -> fits [Tela Agent] + truncated body within editor maxLength (128),
  // preserving full pre-edit whitespace-matching ownership and verifying actual saved readback.
  {
    const f = createFixture({
      mode: "task",
      selectedConnector: "DemoTool",
      maxLength: 128,
      // Match production evidence: editor holds extra whitespace relative to normalized sidebar title.
      editorValueOnOpen: current => current + "       ",
    });
    try {
      f.setUserMessages(["You said\n@DemoTool\n" + longPrompt]);
      const session = await f.provider.openSession({ mode: "task", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: longPrompt });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
          conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      // "@DemoTool " (10) + "A"*104 (104) = 114 code units, followed by 🚀 (2 code units) straddling budget 115!
      f.setTitle(connectorTitle);
      await f.provider.renameCreatedConversation(current);
      const expected = "[Tela Agent] @DemoTool " + "A".repeat(104);
      expect(expected.length).toBe(127);
      expect(f.title).toBe(expected);
      expect(f.title.length).toBeLessThanOrEqual(128);
      expect(f.confirmations).toBe(1);
      await f.provider.closeSession(session);
    } finally { await f.host.close(); }
  }

  // 4. Pre-truncated editor value that does not match the full pre-edit title must NOT loosen ownership.
  {
    const f = createFixture({
      mode: "task",
      selectedConnector: "DemoTool",
      maxLength: 128,
      editorValueOnOpen: current => current.slice(0, 128),
    });
    try {
      f.setUserMessages(["You said\n@DemoTool\n" + longPrompt]);
      const session = await f.provider.openSession({ mode: "task", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: longPrompt });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
          conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      f.setTitle(connectorTitle);
      await f.provider.renameCreatedConversation(current);
      expect(f.title).toBe(connectorTitle);
      expect(f.confirmations).toBe(0);
      expect(f.replacements).toBe(0);
      await f.provider.closeSession(session);
    } finally { await f.host.close(); }
  }

  // 5. Human input during settle wait for a long prompt-derived title aborts immediately without clicking.
  {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = createFixture({ mode: "task", selectedConnector: "DemoTool", maxLength: 128 });
    try {
      f.setUserMessages(["You said\n@DemoTool\n" + longPrompt]);
      const session = await f.provider.openSession({ mode: "task", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: longPrompt });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
          conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      const clicksBefore = f.clicks.length;
      f.setTitle(connectorTitle);
      f.setHumanDuringTitleWait();
      await f.provider.renameCreatedConversation(current);
      expect(f.title).toBe(connectorTitle);
      expect(f.clicks.slice(clicksBefore)).toEqual([]);
      expect(f.confirmations).toBe(0);
      expect(events.some(e => e.stage === "web_history_mutation_unproven" && e.reason_class === "input_ownership_unproven")).toBe(true);
      await f.provider.closeSession(session);
    } finally { stop?.(); await f.host.close(); }
  }
}));

test("real DOM settles Gemini sidebar title mutations and enforces input maxLength without splitting surrogates", async () => {
  const longPrompt = "X".repeat(114) + "🚀" + "Y".repeat(2302);
  const makeHtml = (initialTitle: string, settledTitle?: string) => `
    <style>
      nav, [role="menu"], [role="dialog"] { display: block; }
      a { display: inline-block; max-width: 300px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; min-width: 20px; min-height: 20px; }
      button, [role="menuitem"], input { display: inline-block; min-width: 20px; min-height: 20px; }
      [hidden] { display: none !important; }
    </style>
    <nav>
      <div data-row>
        <a id="conv-link" href="/app/${CONV_ID}">${initialTitle}</a>
        <button id="trigger" aria-haspopup="menu" aria-expanded="false" aria-controls="menu">More</button>
      </div>
    </nav>
    <div id="menu" role="menu" hidden><div id="rename-item" role="menuitem">Rename</div></div>
    <div id="dialog" role="dialog" aria-label="Rename chat" hidden>
      <input id="rename-input" type="text" maxlength="128">
      <button id="rename-confirm" disabled>Save</button>
    </div>
    <script>
      const link = document.getElementById("conv-link");
      const trigger = document.getElementById("trigger");
      const menu = document.getElementById("menu");
      const dialog = document.getElementById("dialog");
      const input = document.getElementById("rename-input");
      const confirm = document.getElementById("rename-confirm");
      trigger.onclick = () => { menu.hidden = false; trigger.setAttribute("aria-expanded", "true"); };
      document.getElementById("rename-item").onclick = () => {
        menu.hidden = true;
        trigger.setAttribute("aria-expanded", "false");
        input.value = link.textContent;
        confirm.disabled = true;
        dialog.hidden = false;
      };
      input.addEventListener("click", () => { input.focus(); });
      input.addEventListener("input", () => { confirm.disabled = false; document.body.dataset.seen = input.value; });
      confirm.addEventListener("click", () => { link.textContent = input.value; dialog.hidden = true; });
      ${settledTitle ? `setTimeout(() => { link.textContent = ${JSON.stringify(settledTitle)}; }, 40);` : ""}
    </script>`;

  // A. Long prompt-derived title updates via real DOM mutation -> MutationObserver wakes immediately and saves short title.
  await withGeminiDom(makeHtml(longPrompt, "Real auto title"), async page => {
    const live = new AbortController();
    const surface = { capability: (cap: { key: symbol }) => cap.key === BROWSER_PAGE_AUTOMATION.key ? page
      : cap.key === BROWSER_DOCUMENT_LIFETIME.key ? { current: () => ({ generation: 1, signal: live.signal }) }
      : cap.key === BROWSER_INPUT_OWNERSHIP.key ? { current: () => ({ revision: 0, available: true, signal: live.signal }) } : undefined } as never;
    const settled = await waitForGeminiHistoryTitle(surface, CONV_ID, ENTRYPOINT, () => true, live.signal, false, 2000, { prompt: longPrompt });
    expect(settled).toBe("Real auto title");
    expect(await mutateGeminiHistory(surface, CONV_ID, "rename", settled!, ENTRYPOINT, async () => true, live.signal)).toBe(true);
    expect(await page.evaluate<null, string>(`() => document.getElementById("conv-link").textContent`, null)).toBe("[Tela Agent] Real auto title");
  }, CONV_URL);

  // B. Long prompt-derived title stays long past settle deadline -> replaces >2400-char value in maxlength=128 input safely.
  await withGeminiDom(makeHtml(longPrompt), async page => {
    const live = new AbortController();
    const surface = { capability: (cap: { key: symbol }) => cap.key === BROWSER_PAGE_AUTOMATION.key ? page
      : cap.key === BROWSER_DOCUMENT_LIFETIME.key ? { current: () => ({ generation: 1, signal: live.signal }) }
      : cap.key === BROWSER_INPUT_OWNERSHIP.key ? { current: () => ({ revision: 0, available: true, signal: live.signal }) } : undefined } as never;
    const settled = await waitForGeminiHistoryTitle(surface, CONV_ID, ENTRYPOINT, () => true, live.signal, false, 120, { prompt: longPrompt });
    expect(settled).toBe(longPrompt);
    expect(await mutateGeminiHistory(surface, CONV_ID, "rename", settled!, ENTRYPOINT, async () => true, live.signal)).toBe(true);
    const expected = "[Tela Agent] " + "X".repeat(114);
    expect(expected.length).toBe(127);
    expect(await page.evaluate<null, unknown>(`() => [document.getElementById("conv-link").textContent, document.body.dataset.seen]`, null))
      .toEqual([expected, expected]);
  }, CONV_URL);
}, 20_000);

test("Gemini rename diagnostics cover trigger/menu/readback/ownership failures, provisional settle summaries, skips, and passive reopen prefix state without leaking text", () => withRecord(async (record, archive) => {
  const reqFp = diagnosticFingerprint("gemini-title-diagnostics-req");

  // 1. Trigger failure classifications distinguish missing, disabled, ambiguous, occluded, menu_open, and title_changed.
  for (const [failure, expected] of [
    ["trigger_missing", { trigger_state: "trigger_missing", trigger_count: 0, visible_trigger_count: 0 }],
    ["trigger_disabled", { trigger_state: "trigger_disabled", trigger_count: 1, visible_trigger_count: 1 }],
    ["trigger_ambiguous", { trigger_state: "trigger_ambiguous", trigger_count: 2, visible_trigger_count: 2 }],
    ["trigger_occluded_in_row", { trigger_state: "trigger_occluded_in_row", trigger_count: 1, visible_trigger_count: 1 }],
    ["trigger_occluded_external", { trigger_state: "trigger_occluded_external", trigger_count: 1, visible_trigger_count: 1 }],
    ["menu_open", { trigger_state: "menu_open", menu_count: 1 }],
    ["title_changed", { trigger_state: "title_changed", title_changed: true }],
  ] as const) {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = createFixture({ triggerFailure: failure });
    try {
      await withDiagnosticContext({ request_fingerprint: reqFp }, async () => {
        const session = await f.provider.openSession({ mode: "chat", profileSlot: 2 });
        const submitted = await f.provider.submitTurn(session, { prompt: "question" });
        const turn = await f.provider.observeTurn(session, submitted.id);
        const current = archive.save({
          session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
            conversationId: CONV_ID, conversationUrl: CONV_URL },
          turns: [{ ...turn!, sessionId: "logical-" + session.id }],
        });
        f.setTitle("Secret Gemini Title");
        await f.provider.renameCreatedConversation(current);
        const fail = events.find(e => e.stage === "web_history_mutation_unproven");
        expect(fail).toMatchObject({
          request_fingerprint: reqFp,
          conversation_fingerprint: GEMINI_CONV_FP,
          action: "rename",
          phase: "trigger",
          reason_class: "timeout",
          hover_dispatched: true,
          trigger_probe_available: true,
          trigger_hittable: false,
          ...expected,
        });
        const serialized = JSON.stringify(events);
        expect(serialized).not.toContain("Secret Gemini Title");
        expect(serialized).not.toContain(CONV_ID);
        expect(serialized).not.toContain(EMAIL);
        await f.provider.closeSession(session);
      });
    } finally { stop?.(); await f.host.close(); }
  }

  // 2. Unlinked menu failure records phase="menu" with menu_linked=false.
  {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = createFixture();
    try {
      f.unlinkMenu();
      const session = await f.provider.openSession({ mode: "chat", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: "question" });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
          conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      f.setTitle("Unlinked Menu Title");
      await f.provider.renameCreatedConversation(current);
      expect(events.find(e => e.stage === "web_history_mutation_unproven")).toMatchObject({
        conversation_fingerprint: GEMINI_CONV_FP,
        action: "rename",
        phase: "menu",
        reason_class: "timeout",
        menu_probe_available: true,
        menu_count: 1,
        menu_linked: false,
      });
      await f.provider.closeSession(session);
    } finally { stop?.(); await f.host.close(); }
  }

  // 3. Provisional deadline fallback + maxLength truncation records one title summary + immediate_dom_readback verified with truncated=true.
  {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const longPrompt = "P".repeat(200);
    const f = createFixture({ mode: "task", selectedConnector: "DemoTool", maxLength: 128 });
    try {
      await withDiagnosticContext({ request_fingerprint: reqFp }, async () => {
        f.setUserMessages(["You said\n@DemoTool\n" + longPrompt]);
        const session = await f.provider.openSession({ mode: "task", profileSlot: 2 });
        const submitted = await f.provider.submitTurn(session, { prompt: longPrompt });
        const turn = await f.provider.observeTurn(session, submitted.id);
        const current = archive.save({
          session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
            conversationId: CONV_ID, conversationUrl: CONV_URL },
          turns: [{ ...turn!, sessionId: "logical-" + session.id }],
        });
        f.setTitle("@DemoTool " + longPrompt);
        await f.provider.renameCreatedConversation(current);
        const observed = events.filter(e => e.stage === "web_history_title_observed");
        expect(observed).toHaveLength(1);
        expect(observed[0]).toMatchObject({
          request_fingerprint: reqFp,
          conversation_fingerprint: GEMINI_CONV_FP,
          settle_outcome: "deadline_fallback",
          provisional_kind: "both",
          prefix_state: "absent",
          title_changed_in_wait: false,
        });
        expect(events.find(e => e.stage === "web_history_mutation_verified")).toMatchObject({
          request_fingerprint: reqFp,
          conversation_fingerprint: GEMINI_CONV_FP,
          action: "rename",
          verified: false,
          save_outcome: "unknown",
          verification_scope: "immediate_dom_readback",
          prefix_state: "present",
          editor_mode: "dialog",
          truncated: true,
          editor_max_length: 128,
        });
        await f.provider.closeSession(session);
      });
    } finally { stop?.(); await f.host.close(); }
  }

  // 4. Readback timeout after confirm records phase="readback" with immediate_dom_readback scope.
  {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = createFixture({ readbackStalls: true });
    try {
      const session = await f.provider.openSession({ mode: "chat", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: "question" });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT,
          conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      f.setTitle("Stalled Readback Title");
      await f.provider.renameCreatedConversation(current);
      expect(f.confirmations).toBe(1);
      expect(events.find(e => e.stage === "web_history_mutation_unproven")).toMatchObject({
        conversation_fingerprint: GEMINI_CONV_FP,
        action: "rename",
        phase: "readback",
        reason_class: "timeout",
        verification_scope: "immediate_dom_readback",
        prefix_state: "absent",
        title_length: "Stalled Readback Title".length,
      });
      expect(JSON.stringify(events)).not.toContain("Stalled Readback Title");
      await f.provider.closeSession(session);
    } finally { stop?.(); await f.host.close(); }
  }

  // 5. Early-return skip reasons and passive reopen prefix observation (follow_up_reopen + cleanup_reopen).
  {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = createFixture();
    try {
      await f.provider.renameCreatedConversation({ ...record, session: { ...record.session, providerId: "ai-studio" } });
      await f.provider.renameCreatedConversation({ ...record, session: { ...record.session, kind: "temporary" } });
      await f.provider.renameCreatedConversation({ ...record, session: { ...record.session, ownership: "adopted" } });
      const { conversationId: _c, ...noConversationId } = record.session;
      await f.provider.renameCreatedConversation({ ...record, session: noConversationId });
      await f.provider.renameCreatedConversation(record);
      expect(events.filter(e => e.stage === "web_history_rename_skipped").map(e => e.skip_reason)).toEqual([
        "provider_mismatch", "temporary_chat", "ownership_not_created", "receipt_missing", "lease_missing",
      ]);

      // Fresh open + ask does NOT run sidebar prefix probe or emit web_history_prefix_observed.
      events.length = 0;
      const probesBeforeFresh = f.titleProbeCount;
      const fresh = await f.provider.openSession({ mode: "chat", profileSlot: 2 });
      const freshTurn = await f.provider.submitTurn(fresh, { prompt: "question" });
      await f.provider.observeTurn(fresh, freshTurn.id);
      expect(f.titleProbeCount).toBe(probesBeforeFresh);
      expect(events.filter(e => e.stage === "web_history_prefix_observed")).toHaveLength(0);
      await f.provider.closeSession(fresh);

      // Verified natural follow-up reopen runs GEMINI_HISTORY_ACTION stage="title" once without extra navigation or mutation logs.
      events.length = 0;
      const navCountBeforeReopen = f.navigations.length;
      const probesBeforeReopen = f.titleProbeCount;
      f.setTitle("Plain Reopened");
      const reopened = await f.provider.openSession({ mode: "chat", profileSlot: 2, conversationId: CONV_ID });
      expect(f.navigations.length).toBe(navCountBeforeReopen + 1);
      expect(f.titleProbeCount).toBe(probesBeforeReopen + 1);
      expect(events.find(e => e.stage === "web_history_prefix_observed")).toMatchObject({
        conversation_fingerprint: GEMINI_CONV_FP,
        observation_context: "follow_up_reopen",
        prefix_state: "absent",
        link_count: 1,
        title_length: "Plain Reopened".length,
      });
      expect(events.filter(e => e.stage === "web_history_mutation_unproven" || e.stage === "web_history_title_observed")).toHaveLength(0);
      await f.provider.closeSession(reopened);

      events.length = 0;
      f.setTitle("[Tela Agent] Plain Reopened");
      const reopenedPrefixed = await f.provider.openSession({ mode: "chat", profileSlot: 2, conversationId: CONV_ID });
      expect(events.find(e => e.stage === "web_history_prefix_observed")).toMatchObject({
        conversation_fingerprint: GEMINI_CONV_FP,
        observation_context: "follow_up_reopen",
        prefix_state: "present",
        link_count: 1,
        title_length: "[Tela Agent] Plain Reopened".length,
      });
      await f.provider.closeSession(reopenedPrefixed);

      // Probe error on reopen never affects openSession and falls back to unobserved.
      events.length = 0;
      f.setFailTitleProbe(true);
      const reopenedOnProbeFailure = await f.provider.openSession({ mode: "chat", profileSlot: 2, conversationId: CONV_ID });
      f.setFailTitleProbe(false);
      expect(events.find(e => e.stage === "web_history_prefix_observed")).toMatchObject({
        conversation_fingerprint: GEMINI_CONV_FP,
        observation_context: "follow_up_reopen",
        prefix_state: "unobserved",
        link_count: 0,
      });
      await f.provider.closeSession(reopenedOnProbeFailure);

      // Failed account verification during reopen never runs prefix probe.
      events.length = 0;
      const probesBeforeAccountMismatch = f.titleProbeCount;
      await expect(f.provider.openSession({ mode: "chat", profileSlot: 2, conversationId: CONV_ID, expectedAccountFingerprint: "b".repeat(64) })).rejects.toThrow();
      expect(f.titleProbeCount).toBe(probesBeforeAccountMismatch);
      expect(events.filter(e => e.stage === "web_history_prefix_observed")).toHaveLength(0);

      events.length = 0;
      f.setTitle("[Tela Agent] Kept Prefix");
      expect(await f.provider.cleanupConversation(record, () => true)).toBe("deleted");
      expect(events.find(e => e.stage === "web_history_prefix_observed")).toMatchObject({
        conversation_fingerprint: GEMINI_CONV_FP,
        observation_context: "cleanup_reopen",
        prefix_state: "present",
        title_length: "[Tela Agent] Kept Prefix".length,
      });
      expect(JSON.stringify(events)).not.toContain("Kept Prefix");
    } finally { stop?.(); await f.host.close(); }
  }
}));

test("Gemini follow-up restores a missing prefix on eligible Tela-created conversations, skips already-prefixed ones, and refuses nearest unsafe targets", async () => {
  const runFollowUp = async (options: {
    readonly mode?: "chat" | "task";
    readonly initialTitle: string;
    readonly failReopenProbe?: boolean;
    readonly mutateBeforeRename?: (f: ReturnType<typeof createFixture>, updated: ArchivedDelegationTranscript<WebProviderId>) => ArchivedDelegationTranscript<WebProviderId> | void;
  }) => {
    let result!: {
      title: string;
      confirmations: number;
      renameClicks: number[];
      renameNavs: string[];
      events: StructuralDiagnosticEvent[];
    };
    await withRecord(async (record, archive) => {
      const events: StructuralDiagnosticEvent[] = [];
      const stop = observeDiagnosticEvents(event => events.push(event));
      const f = createFixture({
        mode: options.mode ?? "chat",
      });
      try {
        f.setTitle(options.initialTitle);
        if (options.failReopenProbe) f.setFailTitleProbe(true);
        const reopened = await f.provider.openSession({
          mode: options.mode ?? "chat",
          profileSlot: 2,
          conversationId: CONV_ID,
          conversationUrl: CONV_URL,
          expectedAccountFingerprint: ACCOUNT,
        });
        f.setFailTitleProbe(false);
        const submitted = await f.provider.submitTurn(reopened, { prompt: "follow-up question" });
        const turn2 = await f.provider.observeTurn(reopened, submitted.id);
        expect(turn2?.status).toBe("completed");
        const { usage: _usage, ...sessionBase } = record.session;
        let updated = archive.save({
          session: {
            ...sessionBase,
            mode: options.mode ?? "chat",
            updatedAt: turn2!.updatedAt,
            lastActivityAt: turn2!.updatedAt,
          },
          turns: [record.turns[0]!, { ...turn2!, sessionId: record.session.id }],
        });
        const maybeReplaced = options.mutateBeforeRename?.(f, updated);
        if (maybeReplaced) updated = maybeReplaced;
        const clicksBefore = f.clicks.length;
        const navBefore = f.navigations.length;
        await f.provider.renameCreatedConversation(updated);
        result = {
          title: f.title,
          confirmations: f.confirmations,
          renameClicks: f.clicks.slice(clicksBefore),
          renameNavs: f.navigations.slice(navBefore),
          events: [...events],
        };
        await f.provider.closeSession(reopened);
      } finally { stop?.(); await f.host.close(); }
    }, options.mode ?? "chat");
    return result;
  };

  // (c) No-op when already prefixed (both fast-path reopen observation and fallback live sidebar read).
  for (const failReopenProbe of [false, true]) {
    const res = await runFollowUp({ initialTitle: "[Tela Agent] Existing Title", failReopenProbe });
    expect(res.title).toBe("[Tela Agent] Existing Title");
    expect(res.confirmations).toBe(0);
    expect(res.renameClicks).toEqual([]);
    expect(res.renameNavs).toEqual([]);
    expect(res.events.find(e => e.stage === "web_history_rename_skipped")).toMatchObject({
      skip_reason: "already_prefixed",
      prefix_state: "present",
    });
  }

  // (d) Eligible Tela-created saved conversation with missing prefix is repaired and read back (chat + task).
  for (const mode of ["chat", "task"] as const) {
    const res = await runFollowUp({ mode, initialTitle: "Bare Followup Title" });
    expect(res.title).toBe("[Tela Agent] Bare Followup Title");
    expect(res.confirmations).toBe(1);
    expect(res.renameNavs).toEqual([]);
    expect(res.events.find(e => e.stage === "web_history_mutation_verified" && e.verification_scope === "immediate_dom_readback")).toMatchObject({
      action: "rename",
      verified: false,
      save_outcome: "unknown",
      prefix_state: "present",
      conversation_fingerprint: GEMINI_CONV_FP,
    });
  }

  // Prefix present at openSession that disappears during the continued turn must still be repaired.
  const disappeared = await runFollowUp({
    initialTitle: "[Tela Agent] Disappearing Title",
    mutateBeforeRename(f) { f.setTitle("Disappearing Title"); },
  });
  expect(disappeared.title).toBe("[Tela Agent] Disappearing Title");
  expect(disappeared.confirmations).toBe(1);
  expect(disappeared.renameNavs).toEqual([]);
  expect(disappeared.events.find(e => e.stage === "web_history_prefix_observed")).toMatchObject({
    observation_context: "follow_up_reopen",
    prefix_state: "present",
  });
  expect(disappeared.events.find(e => e.stage === "web_history_mutation_verified" && e.verification_scope === "immediate_dom_readback")).toMatchObject({
    action: "rename",
    verified: false,
    save_outcome: "unknown",
    prefix_state: "present",
  });

  // (e) Nearest unsafe targets: never clicked or renamed.
  const unsafeCases = [
    { name: "manual_ownership", mutate: (_f: ReturnType<typeof createFixture>, u: ArchivedDelegationTranscript<WebProviderId>) => ({ ...u, session: { ...u.session, ownership: "adopted" as const } }), stage: "web_history_rename_skipped", field: "skip_reason", value: "ownership_not_created" },
    { name: "temporary_chat", mutate: (_f: ReturnType<typeof createFixture>, u: ArchivedDelegationTranscript<WebProviderId>) => ({ ...u, session: { ...u.session, kind: "temporary" as const } }), stage: "web_history_rename_skipped", field: "skip_reason", value: "temporary_chat" },
    { name: "active_generating", mutate: (f: ReturnType<typeof createFixture>) => { f.setGenerating(true); }, stage: "web_history_mutation_unproven", field: "reason_class", value: "ownership_unproven" },
    { name: "composer_draft", mutate: (f: ReturnType<typeof createFixture>) => { f.setComposerText("unsent human draft"); }, stage: "web_history_mutation_unproven", field: "reason_class", value: "ownership_unproven" },
    { name: "user_continued", mutate: (f: ReturnType<typeof createFixture>) => { f.setUserMessages(["question", "follow-up question", "human follow-up"]); f.setAnswers(["answer", "follow-up answer", "human answer"]); }, stage: "web_history_mutation_unproven", field: "ownership_reason", value: "user_continued" },
    { name: "foreign_account", mutate: (f: ReturnType<typeof createFixture>) => { f.setEmail("other@example.com"); }, stage: "web_history_mutation_unproven", field: "reason_class", value: "ownership_unproven" },
    { name: "input_interrupted", mutate: (f: ReturnType<typeof createFixture>) => { f.humanInput(); }, stage: "web_history_mutation_unproven", field: "reason_class", value: "input_ownership_unproven" },
  ] as const;
  for (const unsafe of unsafeCases) {
    const res = await runFollowUp({ initialTitle: "Unsafe Target " + unsafe.name, mutateBeforeRename: unsafe.mutate });
    expect(res.title).toBe("Unsafe Target " + unsafe.name);
    expect(res.confirmations).toBe(0);
    expect(res.renameClicks).toEqual([]);
    expect(res.events.find(e => e.stage === unsafe.stage)).toMatchObject({ [unsafe.field]: unsafe.value });
  }

  // (f) Non-completed Tela-created conversation without an ownershipReceipt is still prefixed once idle.
  const incomplete = await runFollowUp({
    initialTitle: "Incomplete Turn Title",
    mutateBeforeRename(_f, u) {
      const { ownershipReceipt: _r, ...restSession } = u.session;
      return { ...u, session: restSession, turns: [{ ...u.turns[0]!, status: "failed" as const }] };
    },
  });
  expect(incomplete.title).toBe("[Tela Agent] Incomplete Turn Title");
  expect(incomplete.confirmations).toBe(1);
});

test("real DOM keeps observeGeminiPageSource free of sidebar scanning while observeGeminiHistoryPrefix reads the same sidebar row as rename", async () => {
  // Sidebar rendered inside <main> + an unrelated answer link to the same conversation must inspect only the sidebar row and strip row buttons.
  const cases = [
    {
      html: `<main><nav><a href="/app/${CONV_ID}">[Tela Agent] Prefixed Chat<button>More</button></a></nav><article><a href="/app/${CONV_ID}">Unrelated Answer Link</a></article></main>`,
      expected: { state: "present", linkCount: 1, titleLength: 26 },
      expectedTitle: "[Tela Agent] Prefixed Chat",
    },
    {
      html: `<main><nav><a href="/app/${CONV_ID}">Plain Chat Title<button>More</button></a></nav><article><a href="/app/${CONV_ID}">[Tela Agent] Fake Answer Link</a></article></main>`,
      expected: { state: "absent", linkCount: 1, titleLength: 16 },
      expectedTitle: "Plain Chat Title",
    },
    {
      html: `<main><nav><a href="/app/fedcba9876543210">Other Chat</a></nav><article><a href="/app/${CONV_ID}">[Tela Agent] Answer Only</a></article></main>`,
      expected: { state: "unobserved", linkCount: 0 },
      expectedTitle: undefined,
    },
  ] as const;
  for (const { html, expected, expectedTitle } of cases) {
    await withGeminiDom(html, async page => {
      const pageSnapshot = await page.evaluate<undefined, Record<string, unknown>>(observeGeminiPageSource, undefined);
      expect("sidebarHistoryPrefix" in pageSnapshot).toBe(false);
      const surface = { capability: (cap: { key: symbol }) => cap.key === BROWSER_PAGE_AUTOMATION.key ? page : undefined } as never;
      const [prefix, title] = await Promise.all([
        observeGeminiHistoryPrefix(surface, CONV_ID, ENTRYPOINT),
        observeGeminiHistoryTitle(surface, CONV_ID, ENTRYPOINT),
      ]);
      expect(title).toBe(expectedTitle);
      expect(prefix).toEqual(expected);
      expect(JSON.stringify(prefix)).not.toContain("Prefixed Chat");
      expect(JSON.stringify(prefix)).not.toContain("Plain Chat Title");
    }, ENTRYPOINT + "/other-conversation");
  }
}, 20_000);

test("real DOM reveals and opens only the unique sidebar conversation from a different route", async () => {
  const html = `
    <nav style="width: 250px; height: 120px; overflow-y: auto">
      <div style="height: 300px"></div>
      <a style="display: block" href="/app/${CONV_ID}">Offscreen chat</a>
      <div style="height: 300px"></div>
    </nav>
    <script>
      document.querySelector("nav").addEventListener("click", event => {
        event.preventDefault();
        history.pushState(null, "", event.target.href);
      });
    </script>`;
  await withGeminiDom(html, async page => {
    const surface = { capability: (cap: { key: symbol }) => cap.key === BROWSER_PAGE_AUTOMATION.key ? page : undefined } as never;
    const signal = new AbortController().signal;
    const routeAndScroll = () => page.evaluate<undefined, [string, number]>(
      'function () { return [location.pathname, document.querySelector("nav").scrollTop]; }', undefined,
    );
    expect(await observeGeminiHistoryTitle(surface, CONV_ID, ENTRYPOINT)).toBe("Offscreen chat");
    expect(await routeAndScroll()).toEqual(["/app/other-conversation", 0]);
    expect(await clickGeminiSidebarConversation(surface, CONV_ID, ENTRYPOINT, () => true, signal)).toBe(true);
    const [route, scroll] = await routeAndScroll();
    expect(route).toBe("/app/" + CONV_ID);
    expect(scroll).toBeGreaterThan(0);
  }, ENTRYPOINT + "/other-conversation");
});

test("cleanup sidebar pagination scrolls to load older rows, stops at end_of_list, stops on route change, and waits for a list that is still filling", async () => {
  const runPaginationCase = async (mode: "appears_after_scroll" | "end_of_list" | "route_changes" | "still_filling") => {
    let route = CONV_URL;
    let batch = 0;
    let scrollTop = 0;
    let scrollHeight = 1200;
    let mutationRev = 0;
    let filling = mode === "still_filling";
    const scrollEffects: (string | undefined)[] = [];

    const buildLinks = () => {
      const scroller = Object.assign(new FakeElement(), { clientHeight: 400, clientTop: 0 });
      const rows: FakeElement[] = [];
      const baseCount = filling ? 1 : 3 + batch * 2;
      for (let i = 0; i < baseCount; i++) {
        const link = new FakeElement({ href: `/app/other${i}` }, 2);
        link.innerText = link.textContent = `Recent ${i}`;
        link.parentElement = scroller;
        rows.push(link);
      }
      // Hidden non-row control with the target id (like Gemini's hidden a[role=button][aria-expanded]).
      const hiddenTarget = new FakeElement({ href: `/app/${CONV_ID}`, role: "button", "aria-expanded": "false" }, 2);
      hiddenTarget.style.display = "none";
      hiddenTarget.parentElement = scroller;
      rows.push(hiddenTarget);
      if ((mode === "appears_after_scroll" && batch >= 2) || (mode === "still_filling" && !filling)) {
        const target = new FakeElement({ href: `/app/${CONV_ID}` }, 2);
        target.innerText = target.textContent = "Older Target Chat";
        target.parentElement = scroller;
        rows.push(target);
      }
      scroller.selectors["a[href]"] = rows;
      Object.defineProperties(scroller, {
        scrollHeight: { get: () => filling ? 300 : scrollHeight },
        scrollTop: {
          get: () => scrollTop,
          set: (next: number) => {
            scrollTop = next;
            if (mode === "appears_after_scroll" && batch < 2) {
              batch++;
              scrollHeight += 600;
              mutationRev++;
            } else if (mode === "end_of_list" && batch < 1) {
              batch++;
              scrollHeight += 600;
              mutationRev++;
            } else if (mode === "route_changes") {
              route = "https://gemini.google.com/app/different_conv";
              mutationRev++;
            }
          },
        },
      });
      return { scroller, rows };
    };

    const page = {
      async evaluate<Argument, Result>(source: string, argument: Argument, signal?: AbortSignal, effect?: "input" | "click"): Promise<Result> {
        signal?.throwIfAborted();
        const req = argument as { stage?: string; scroll?: boolean } | null;
        if (req?.stage === "paginate" && req?.scroll) scrollEffects.push(effect);
        const { scroller, rows } = buildLinks();
        const document = {
          querySelectorAll(selector: string) {
            if (selector === "a[href]") return rows;
            return [];
          },
          getElementById() { return null; },
          elementFromPoint() { return null; },
        };
        return runInNewContext("(" + source + ")(argument)", {
          argument,
          document,
          HTMLElement: FakeElement,
          HTMLInputElement: FakeInputElement,
          URL, Event,
          location: new URL(route),
          innerHeight: 600,
          innerWidth: 1280,
          getComputedStyle: (element: FakeElement) => ({
            display: element?.style?.display ?? "block",
            visibility: element?.style?.visibility ?? "visible",
            pointerEvents: element?.style?.pointerEvents ?? "auto",
            opacity: "1",
            overflowY: element === scroller ? "auto" : "visible",
          }),
        }) as Result;
      },
      async mutationRevision() { return mutationRev; },
      async waitForDomMutation() {
        if (filling) { filling = false; return; }
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    } as unknown as BrowserPageAutomation;

    const surface = { capability: (cap: { key: symbol }) => cap.key === BROWSER_PAGE_AUTOMATION.key ? page : undefined } as never;
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    try {
      const title = await findGeminiHistoryTitleForCleanup(surface, CONV_ID, ENTRYPOINT, () => true, new AbortController().signal, 25);
      const scrollEvents = events.filter(e => e.stage === "web_history_sidebar_scroll");
      return { title, scrollEffects, scrollEvents };
    } finally {
      stop?.();
    }
  };

  const filled = await runPaginationCase("still_filling");
  expect(filled).toMatchObject({ title: "Older Target Chat", scrollEffects: [], scrollEvents: [] });

  const found = await runPaginationCase("appears_after_scroll");
  expect(found.title).toBe("Older Target Chat");
  expect(found.scrollEffects).toEqual(["input", "input"]);
  expect(found.scrollEvents).toHaveLength(1);
  expect(found.scrollEvents[0]).toMatchObject({ load_count: 2, initial_row_count: 3, final_row_count: 8, outcome: "found" });

  const ended = await runPaginationCase("end_of_list");
  expect(ended.title).toBeUndefined();
  expect(ended.scrollEvents).toHaveLength(1);
  expect(ended.scrollEvents[0]).toMatchObject({ load_count: 2, initial_row_count: 3, final_row_count: 5, outcome: "end_of_list" });

  const diverted = await runPaginationCase("route_changes");
  expect(diverted.title).toBeUndefined();
  expect(diverted.scrollEffects).toEqual(["input"]);
  expect(diverted.scrollEvents).toHaveLength(1);
  expect(diverted.scrollEvents[0]).toMatchObject({ load_count: 1, initial_row_count: 3, outcome: "route_mismatch" });
});

test("observe_target unproven emits content-free reason_class and request/author counts on web_history_cleanup_finished", async () => {
  const cases = [
    { name: "account_unobserved", mutate: (f: ReturnType<typeof createFixture>) => { f.setEmail(undefined); }, expected: { reason_class: "account_unobserved" } },
    { name: "author_mismatch", mutate: (f: ReturnType<typeof createFixture>) => { f.setUserMessages(["edited question"]); }, expected: { reason_class: "author_mismatch", request_count: 1, author_count: 1 } },
    { name: "composer_not_empty", mutate: (f: ReturnType<typeof createFixture>) => { f.setComposerText("draft"); }, expected: { reason_class: "composer_not_empty", request_count: 1, author_count: 1 } },
    { name: "approval_open", mutate: (f: ReturnType<typeof createFixture>) => { f.setApprovalCardCount(1); }, expected: { reason_class: "approval_open", request_count: 1, author_count: 1 } },
    { name: "observation_error", onObserve: () => { throw new Error("snapshot unavailable"); }, expected: { reason_class: "observe_target_failed" } },
  ] as const;

  const root = mkdtempSync(join(tmpdir(), "tela-gemini-observe-reason-"));
  const at = new Date().toISOString();
  try {
    const archive = new FileTranscriptArchive({ directory: root });
    const record = archive.save({
      session: {
        id: "gemini-observe-reason", providerId: "gemini", mode: "chat", profileSlot: 2, kind: "saved", ownership: "created",
        status: "ready", accountFingerprint: ACCOUNT, conversationId: CONV_ID, conversationUrl: CONV_URL, createdAt: at, updatedAt: at,
      },
      turns: [{ id: "t1", sessionId: "gemini-observe-reason", status: "completed", submissionState: "submitted", prompt: "question", answer: "answer", createdAt: at, updatedAt: at, completedAt: at }],
    });

    for (const c of cases) {
      const f = createFixture("onObserve" in c ? { onObserve: c.onObserve } : {});
      const events: StructuralDiagnosticEvent[] = [];
      const stop = observeDiagnosticEvents(event => events.push(event));
      try {
        if ("mutate" in c) c.mutate(f);
        expect(await f.provider.cleanupConversation(record, () => true)).toBe("unproven");
        const finished = events.find(e => e.stage === "web_history_cleanup_finished");
        expect(finished).toMatchObject({
          outcome: "unproven",
          phase: "observe_target",
          ...c.expected,
        });
      } finally {
        stop?.();
        await f.host.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rename network verification records confirmed/rejected/unknown and open pages never repair titles", async () => {
  const routeFp = diagnosticFingerprint("/_/BardChatUi/data/batchexecute");
  // 1. Confirmed HTTP 200 -> returns "confirmed", verified: true, emits route_fingerprint & http_status
  await withRecord(async (_record, archive) => {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = createFixture({ saveOutcome: { outcome: "confirmed", httpStatus: 200, routeFingerprint: routeFp, durationMs: 12 } });
    try {
      const session = await f.provider.openSession({ mode: "chat", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: "question" });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT, conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      f.setTitle("Original Title");
      expect(await f.provider.renameCreatedConversation(current)).toBe("confirmed");
      expect(events.find(e => e.stage === "web_history_mutation_verified")).toMatchObject({
        verified: true, save_outcome: "confirmed", http_status: 200, route_fingerprint: routeFp,
      });
      // Already confirmed records are skipped without touching the sidebar
      const confirmationsBefore = f.confirmations;
      expect(await f.provider.renameCreatedConversation({ ...current, session: { ...current.session, historyPrefixConfirmedAt: new Date().toISOString() } })).toBe("confirmed");
      expect(f.confirmations).toBe(confirmationsBefore);
      await f.provider.closeSession(session);
    } finally { stop?.(); await f.host.close(); }
  });

  // 2. Rejected HTTP 405 -> returns "rejected", verified: false, emits http_status 405
  await withRecord(async (record, archive) => {
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(event => events.push(event));
    const f = createFixture({ saveOutcome: { outcome: "rejected", httpStatus: 405, routeFingerprint: routeFp, durationMs: 15 } });
    try {
      const session = await f.provider.openSession({ mode: "chat", profileSlot: 2 });
      const submitted = await f.provider.submitTurn(session, { prompt: "question" });
      const turn = await f.provider.observeTurn(session, submitted.id);
      const current = archive.save({
        session: { ...session, id: "logical-" + session.id, kind: "saved", ownership: "created", accountFingerprint: ACCOUNT, conversationId: CONV_ID, conversationUrl: CONV_URL },
        turns: [{ ...turn!, sessionId: "logical-" + session.id }],
      });
      f.setTitle("Original Title");
      expect(await f.provider.renameCreatedConversation(current)).toBe("rejected");
      expect(events.find(e => e.stage === "web_history_mutation_verified")).toMatchObject({
        verified: false, save_outcome: "rejected", http_status: 405, route_fingerprint: routeFp,
      });
      // A page that is already open cannot verify or repair a saved title.
      const opensBefore = f.opens;
      f.setTitle("Original Title");
      const confirmedIds: string[] = [];
      await f.provider.repairPendingHistoryPrefixes([record], r => confirmedIds.push(r.session.id));
      expect(f.opens).toBe(opensBefore);
      expect(confirmedIds).toEqual([]);
      await f.provider.closeSession(session);
    } finally { stop?.(); await f.host.close(); }
  });
});

test("Gemini prefix repair skips missing rows and confirms a visible prefix without clicking", () => withRecord(async record => {
  const f = createFixture();
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(event => events.push(event));
  try {
    f.setTitle("[Tela Agent] Original title");
    const candidates = Array.from({ length: 3 }, (_, i) => ({
      ...record, session: { ...record.session, conversationId: "missing-" + i },
    }));
    const confirmed: string[] = [];
    await f.provider.runWithSharedCleanupSurface(async () => {
      await f.provider.repairPendingHistoryPrefixes([...candidates, record], current => {
        confirmed.push(current.session.id);
        throw Object.assign(new Error("private archive detail"), { code: "EACCES" });
      });
    });
    expect(confirmed).toEqual([record.session.id]);
    expect(f.clicks).toEqual([]);
    expect(f.navigations).toHaveLength(1);
    expect(events.find(event => event.stage === "web_history_prefix_observed")).toMatchObject({
      observation_context: "verification_reopen", prefix_state: "present",
    });
    expect(events.find(event => event.stage === "web_history_mutation_unproven")).toMatchObject({
      action: "rename", phase: "archive_save", reason_class: "permission_rejected",
    });
    expect(JSON.stringify(events)).not.toContain("private archive detail");
  } finally {
    stop?.();
    await f.host.close();
  }
}));

test("Gemini prefix repair names a conversation whose observer was stopped, once Gemini has finished", () => withRecord(async record => {
  const { answer: _answer, ...turn } = record.turns[0]!;
  const stopped = { ...record, turns: [{ ...turn, status: "running" as const }] };
  for (const generating of [true, false]) {
    const f = createFixture({ saveOutcome: { outcome: "confirmed", httpStatus: 200, durationMs: 12 } });
    try {
      f.setGenerating(generating);
      await f.provider.runWithSharedCleanupSurface(async () => {
        await f.provider.repairPendingHistoryPrefixes([stopped], () => {});
      });
      expect(f.clicks).toEqual(generating ? [2] : [2, 10, 21, 50, 51]);
    } finally { await f.host.close(); }
  }
}));

test("Gemini prefix repair opens the sidebar target and requires persisted author proof before rename", () => withRecord(async record => {
  for (const owned of [true, false]) {
    const f = createFixture({ saveOutcome: { outcome: "confirmed", httpStatus: 200, durationMs: 12 } });
    try {
      if (!owned) f.setUserMessages(["user edited question"]);
      const confirmed: string[] = [];
      await f.provider.runWithSharedCleanupSurface(async () => {
        await f.provider.repairPendingHistoryPrefixes([record], current => confirmed.push(current.session.id));
      });
      // The renaming page shows the new title even if the server drops it.
      expect(confirmed).toEqual([]);
      expect(f.clicks).toEqual(owned ? [2, 10, 21, 50, 51] : [2]);
      expect(f.navigations).toHaveLength(1);
      expect(f.opens).toBe(1);
      if (owned) {
        await f.provider.runWithSharedCleanupSurface(async () => {
          await f.provider.repairPendingHistoryPrefixes([record], current => confirmed.push(current.session.id));
        });
        expect(confirmed).toEqual([record.session.id]);
        expect(f.clicks).toEqual([2, 10, 21, 50, 51]);
      }
    } finally {
      await f.host.close();
    }
  }
}));
