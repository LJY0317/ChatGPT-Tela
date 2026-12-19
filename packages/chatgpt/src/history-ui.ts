import { BROWSER_DOCUMENT_LIFETIME, BROWSER_INPUT_OWNERSHIP, BROWSER_PAGE_AUTOMATION, BrowserPointerTargetChangedError, waitForDomMutationOrRecheck, type BrowserPageAutomation, type BrowserSurfaceLease } from "@tela/browser-host";
import { diagnosticFailureClass, diagnosticFingerprint, emitDiagnosticEvent } from "@tela/core";

// Read an exact title large enough to cover even an archived full-prompt title.
// By default the full editor value must fit together with the prefix; truncation
// is an explicit opt-in for providers whose rename input enforces a shorter limit.
export const HISTORY_TITLE_READ_LIMIT = 16_384;
const RENAME_ACTION_LABELS = ["Rename", "Rename chat", "이름 바꾸기", "이름 변경", "채팅 이름 변경"] as const;
const normalizeTitleWhitespace = (title: string) => title.replace(/\s+/g, " ").trim();

/** Only the original first send may authorize a cosmetic rename. Capture the
 * host's unowned-input boundary before sending, not at completion. */
export class HistoryRenameFence {
  private readonly input: typeof BROWSER_INPUT_OWNERSHIP.__type;
  private readonly boundary: ReturnType<NonNullable<typeof BROWSER_INPUT_OWNERSHIP.__type>["current"]> | undefined;

  constructor(surface: BrowserSurfaceLease, private readonly owner: AbortSignal) {
    this.input = surface.capability(BROWSER_INPUT_OWNERSHIP);
    this.boundary = this.input?.current();
  }

  get inputSignal(): AbortSignal | undefined { return this.boundary?.signal; }

  intact(): boolean {
    const current = this.input?.current();
    const observation = this.input?.observationCurrent?.();
    return !!this.boundary?.available && !this.boundary.signal.aborted && !!current?.available
      && current.revision === this.boundary.revision && !current.signal.aborted
      && (!observation || observation.available && !observation.pending) && !this.owner.aborted;
  }
}

export const AGENT_HISTORY_PREFIX = "[Tela Agent] ";
export function hasAgentHistoryPrefix(title: string): boolean {
  return title.trimStart().startsWith(AGENT_HISTORY_PREFIX) || title.trim() === AGENT_HISTORY_PREFIX.trimEnd();
}
export function historyPrefixState(title: string | undefined): "present" | "absent" | "unobserved" {
  if (title === undefined || !title.trim()) return "unobserved";
  return hasAgentHistoryPrefix(title) ? "present" : "absent";
}
export function historyConversationFingerprint(providerId: "chatgpt" | "gemini", conversationId: string | undefined): string | undefined {
  return conversationId?.trim() ? diagnosticFingerprint(`${providerId}:${conversationId.trim()}`) : undefined;
}
export function historyEditorMatches(value: string | undefined, expected: string): boolean {
  // HTML text inputs remove CR/LF rather than replacing them with spaces.
  return value !== undefined && value.replace(/\s+/g, "") === expected.replace(/\s+/g, "");
}

export interface AgentHistoryTitleOptions {
  readonly truncateToMaxLength?: boolean;
}

function sliceUtf16CodeUnits(value: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return "";
  if (value.length <= maxCodeUnits) return value;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    let end = 0;
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { index, segment } of segmenter.segment(value)) {
      const next = index + segment.length;
      if (next > maxCodeUnits) break;
      end = next;
    }
    return value.slice(0, end);
  }
  const lastCode = value.charCodeAt(maxCodeUnits - 1);
  const nextCode = value.charCodeAt(maxCodeUnits);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF && nextCode >= 0xDC00 && nextCode <= 0xDFFF) {
    return value.slice(0, maxCodeUnits - 1);
  }
  return value.slice(0, maxCodeUnits);
}

export function agentHistoryTitle(title: string, maxLength?: number, options?: AgentHistoryTitleOptions): string | undefined {
  if (!title.trim()) return undefined;
  const renamed = AGENT_HISTORY_PREFIX + title;
  if (maxLength === undefined || maxLength < 0 || renamed.length <= maxLength) return renamed;
  if (!options?.truncateToMaxLength) return undefined;
  const budget = Math.floor(maxLength) - AGENT_HISTORY_PREFIX.length;
  if (!Number.isFinite(budget) || budget <= 0) return undefined;
  const body = sliceUtf16CodeUnits(title.trimStart(), budget).trimEnd();
  return body ? AGENT_HISTORY_PREFIX + body : undefined;
}

export function historyEditorEvidence(value: { value?: string; maxLength?: number } | null, expected: string) {
  return { title_length: expected.length, editor_length: value?.value?.length ?? 0,
    editor_match: value?.value === undefined ? "missing" : value.value === expected ? "exact"
      : historyEditorMatches(value.value, expected) ? "whitespace"
      : value.value && expected.startsWith(value.value) ? "prefix" : "different",
    ...(value?.maxLength !== undefined ? { editor_max_length: value.maxLength } : {}) };
}

interface RenameEditorFailureEvidence {
  readonly menu_open: boolean;
  readonly visible_input_count: number;
  readonly dialog_count: number;
  readonly clicked_item_gone: boolean;
}

const DESCRIBE_RENAME_EDITOR_FAILURE = String.raw`function () {
  const visible = e => e instanceof HTMLElement && getComputedStyle(e).display !== "none"
    && getComputedStyle(e).visibility !== "hidden" && e.getClientRects().length > 0;
  const text = e => (e?.innerText || e?.textContent || "").replace(/\s+/g, " ").trim();
  const label = e => (e.getAttribute("aria-label") || text(e)).replace(/\s+/g, " ").trim();
  const command = e => (e.innerText || "").split("\n").map(line => line.trim()).find(Boolean) || label(e);
  const renameLabels = ${JSON.stringify(RENAME_ACTION_LABELS)};
  const menus = [...document.querySelectorAll('[role=menu]')].filter(visible);
  const dialogs = [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(visible);
  const visibleInputs = [...document.querySelectorAll('input,textarea,[role=textbox],[contenteditable=true]')].filter(visible);
  const renameItemPresent = menus.some(m => [...m.querySelectorAll('[role=menuitem]')].some(e =>
    visible(e) && (renameLabels.includes(label(e)) || renameLabels.includes(command(e)))));
  return {
    menu_open: menus.length > 0,
    visible_input_count: visibleInputs.length,
    dialog_count: dialogs.length,
    clicked_item_gone: !renameItemPresent,
  };
}`;

async function observeRenameEditorFailureEvidence(page: BrowserPageAutomation, signal?: AbortSignal): Promise<RenameEditorFailureEvidence | undefined> {
  const result = await page.evaluate<null, Partial<RenameEditorFailureEvidence> | null>(DESCRIBE_RENAME_EDITOR_FAILURE, null, signal);
  if (!result || typeof result.menu_open !== "boolean" || typeof result.clicked_item_gone !== "boolean"
    || !Number.isSafeInteger(result.visible_input_count) || (result.visible_input_count ?? -1) < 0
    || !Number.isSafeInteger(result.dialog_count) || (result.dialog_count ?? -1) < 0) return undefined;
  return {
    menu_open: result.menu_open,
    visible_input_count: result.visible_input_count!,
    dialog_count: result.dialog_count!,
    clicked_item_gone: result.clicked_item_gone,
  };
}

/** Structure around the conversation entry when an action was not proven:
 * element, role and attribute names with counts, plus the open menu's or
 * dialog's own heading and command labels. Never an input value or message. */
const DESCRIBE_HISTORY_ENTRY = String.raw`function ({ id, title }) {
  const visible = e => getComputedStyle(e).display !== "none" && getComputedStyle(e).visibility !== "hidden" && e.getClientRects().length > 0;
  const shape = e => e.tagName.toLowerCase() + (e.getAttribute("role") ? "[" + e.getAttribute("role") + "]" : "");
  const all = [...document.querySelectorAll("a[href]")];
  const matching = all.filter(e => (e.getAttribute("href") || "").includes(id));
  const entry = matching[0] || [...document.querySelectorAll("*")].find(e => !e.closest("main")
    && [...e.attributes].some(a => a.value.includes(id)));
  const rows = [];
  for (let e = entry; e && rows.length < 6; e = e.parentElement) rows.push(e);
  const row = rows.find(e => e.querySelector("button,[role=button]"));
  const menuRow = rows.find(e => e.querySelector('[aria-haspopup="menu"]'));
  const trigger = menuRow && menuRow.querySelector('[aria-haspopup="menu"]');
  const box = trigger && trigger.getBoundingClientRect();
  const hit = box && document.elementFromPoint(Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2));
  const menus = [...document.querySelectorAll('[role="menu"]')].filter(visible);
  const dialogs = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible);
  const words = (e, limit) => ((e && (e.innerText || e.getAttribute("aria-label"))) || "").replace(/\s+/g, " ").trim().slice(0, limit);
  const names = e => e ? [...e.attributes].map(a => a.name).filter(n => !n.startsWith("_ng")).join("+") : "";
  return {
    link_count: all.length, matching_count: matching.length, matching_visible_count: matching.filter(visible).length,
    matching_in_main_count: matching.filter(e => e.closest("main")).length,
    entry_shape: rows.map(shape).join("<").slice(0, 160), entry_attributes: names(entry).slice(0, 160),
    entry_visible: !!entry && visible(entry),
    row_depth: row ? rows.indexOf(row) : -1, row_button_count: row ? row.querySelectorAll("button,[role=button]").length : 0,
    row_button_attributes: names(row && row.querySelector("button,[role=button]")).slice(0, 160),
    sidebar_input_count: [...document.querySelectorAll("nav input,aside input")].filter(visible).length,
    sidebar_id_shapes: [...document.querySelectorAll("nav *,aside *")].filter(e => [...e.attributes].some(a => a.value.includes(id)))
      .slice(0, 4).map(e => shape(e) + ":" + [...e.attributes].filter(a => a.value.includes(id)).map(a => a.name).join("+")).join(",").slice(0, 160),
    menu_trigger_count: document.querySelectorAll('[aria-haspopup="menu"]').length,
    menu_trigger_visible_count: [...document.querySelectorAll('[aria-haspopup="menu"]')].filter(visible).length,
    nav_shape: [...new Set([...document.querySelectorAll("nav,aside,mat-sidenav,side-navigation-v2,bard-sidenav,[role=navigation]")].map(e => shape(e) + (visible(e) ? ":v" : ":h")))].join(",").slice(0, 160),
    title_state: title === undefined ? "not_expected" : words(entry, Number.MAX_SAFE_INTEGER).includes(title.replace(/\s+/g, " ").trim()) ? "same" : "changed",
    trigger_shape: trigger ? shape(trigger) : "", trigger_depth: menuRow ? rows.indexOf(menuRow) : -1,
    trigger_box: box ? [box.left, box.top, box.width, box.height].map(Math.round).join(",") : "",
    trigger_style: trigger ? ["opacity", "pointerEvents", "visibility"].map(n => getComputedStyle(trigger)[n]).join(",") : "",
    trigger_hit: hit ? (trigger === hit || trigger.contains(hit) ? "self" : shape(hit) + (entry && entry.contains(hit) ? ":in-link" : "")) : "none",
    trigger_expanded: trigger ? String(trigger.getAttribute("aria-expanded")) : "",
    menu_count: menus.length,
    menu_link: menus.map(m => [trigger && m.id && trigger.getAttribute("aria-controls") === m.id ? "controls" : "",
      trigger && trigger.id && m.getAttribute("aria-labelledby") === trigger.id ? "labelledby" : ""].filter(Boolean).join("+") || "none").join(",").slice(0, 80),
    menu_items: menus.flatMap(m => [...m.querySelectorAll('[role^="menuitem"]')]).filter(visible).slice(0, 12)
      .map(e => words(e, 24)).join("|").slice(0, 160),
    dialog_heading: dialogs.map(d => words(document.getElementById(d.getAttribute("aria-labelledby")) || d.querySelector('h1,h2,h3,[role=heading]'), 40)).join("|").slice(0, 160),
    dialog_inputs: dialogs.flatMap(d => [...d.querySelectorAll('input,textarea,[role=textbox],[contenteditable=true]')]).filter(visible)
      .map(e => shape(e) + ":" + (e.getAttribute("type") || "")).join(",").slice(0, 160),
    dialog_buttons: dialogs.flatMap(d => [...d.querySelectorAll('button,[role=button]')]).filter(visible).slice(0, 6).map(e => words(e, 20)).join("|").slice(0, 160),
    dialog_count: dialogs.length,
    viewport_width: innerWidth,
  };
}`;

export async function describeHistoryEntry(surface: BrowserSurfaceLease, id: string, signal?: AbortSignal, title?: string):
Promise<Record<string, string | number | boolean> | undefined> {
  return surface.capability(BROWSER_PAGE_AUTOMATION)?.evaluate<{ id: string; title?: string }, Record<string, string | number | boolean>>(
    DESCRIBE_HISTORY_ENTRY, { id, ...(title !== undefined ? { title } : {}) }, signal);
}

/** Menus and dialogs move while they animate in; a target measured then is stale. */
const SETTLE_ANIMATIONS = String.raw`function () {
  const running = document.getAnimations().filter(a => a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime));
  // A hidden window renders frames slowly, so finished can resolve long after
  // the time-based animation (and its layout) has ended; wait only that long.
  const remaining = running.reduce((max, a) => Math.max(max,
    (Number(a.effect.getComputedTiming().endTime) - Number(a.currentTime ?? 0)) / (a.playbackRate > 0 ? a.playbackRate : 1)), 0);
  return Promise.race([Promise.allSettled(running.map(a => a.finished)),
    new Promise(done => setTimeout(done, Math.min(1000, Math.ceil(remaining) + 50)))]).then(() => running.length);
}`;

export async function settleHistoryAnimations(page: BrowserPageAutomation, signal?: AbortSignal): Promise<void> {
  await page.evaluate<null, number>(SETTLE_ANIMATIONS, null, signal);
}

/** Prepend only by default, inside the paced renderer operation. A known input
 * limit must be checked before any input (inline editors may save on blur).
 * When `allowTruncate` is explicitly enabled and `field.maxLength` cannot hold
 * the full prefixed value, replace the verified pre-edit value in one step. */
export async function prependFocusedHistoryTitle(page: BrowserPageAutomation, text: string, signal: AbortSignal | undefined,
  editor: { source: string; request: unknown; value: string; allowTruncate?: boolean }): Promise<void> {
  const prepend = String.raw`function ({ text, request, expected, prefix, allowTruncate }) {
    const current = (${editor.source})(request);
    const field = document.activeElement;
    if (!current?.focused || current.value !== expected || !field || field.value !== expected
      || field.disabled || field.readOnly || (field.tagName !== "INPUT" && field.tagName !== "TEXTAREA")) {
      throw Error("editor_changed");
    }
    const full = prefix + expected;
    const truncating = Boolean(allowTruncate) && field.maxLength >= 0 && full.length > field.maxLength;
    const body = text.startsWith(prefix) ? text.slice(prefix.length) : "";
    const validText = truncating
      ? text.startsWith(prefix) && body.trim().length > 0 && expected.trimStart().startsWith(body)
      : text === full;
    if (!validText) throw Error("editor_changed");
    const fits = () => field.maxLength < 0 || text.length <= field.maxLength;
    if (!fits()) throw Error("title_limit");
    field.setSelectionRange(0, truncating ? field.value.length : 0);
    if (!fits() || field.value !== expected || document.activeElement !== field) throw Error("editor_changed");
    const inserted = document.execCommand("insertText", false, truncating ? text : prefix);
    if (!inserted || field.value !== text) {
      // Unexpected clipping/refusal: restore the original in this same scoped
      // editor before it can be blurred or explicitly confirmed.
      if (document.activeElement === field && field.value !== expected) {
        field.setRangeText(expected, 0, field.value.length, "end");
        field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      }
      throw Error("editor_changed");
    }
  }`;
  await page.evaluate<unknown, void>(prepend, {
    text,
    request: editor.request,
    expected: editor.value,
    prefix: AGENT_HISTORY_PREFIX,
    allowTruncate: Boolean(editor.allowTruncate),
  }, signal, "input");
}

/** Our own step codes only; never page text. */
export function historyFailureCode(error: unknown): string {
  if (error instanceof BrowserPointerTargetChangedError) return "pointer_target_changed";
  if (error instanceof Error) {
    if (/^[a-z][a-z0-9_]{0,39}$/.test(error.message)) return error.message;
    return diagnosticFailureClass(error);
  }
  return "unknown";
}

type Point = { x: number; y: number };
type HistoryStage = "title" | "trigger" | "menu" | "dialog" | "editor" | "deleteSettled";
type HistoryDiagnosticPhase = "title" | "trigger" | "menu" | "dialog" | "editor" | "readback" | "delete_settled";
export type HistoryTriggerState =
  | "ready" | "route_mismatch" | "link_missing" | "link_hidden" | "link_ambiguous"
  | "row_missing" | "title_changed" | "title_rejected" | "menu_open" | "dialog_open"
  | "trigger_missing" | "trigger_hidden" | "trigger_ambiguous" | "trigger_disabled"
  | "trigger_pointer_events_none" | "trigger_outside_viewport"
  | "trigger_occluded_in_row" | "trigger_occluded_external" | "trigger_unhittable" | "unobserved";
type HistoryProbe = { title?: string; titleLength?: number; titleRejection?: string; point?: Point; fileOption?: "absent" | "unchecked" | "checked"; filePoint?: Point; value?: string; maxLength?: number; focused?: boolean; settled?: boolean;
  linkCount?: number; visibleLinkCount?: number; menuCount?: number; dialogCount?: number; triggerCount?: number; visibleTriggerCount?: number; triggerExpanded?: boolean; menuLinked?: boolean; itemCount?: number;
  triggerState?: HistoryTriggerState };

// No DOM writes or synthetic clicks. Every action is scoped to the exact
// canonical history link, its unique menu and the newly opened dialog/editor.
// Unrecognized localizations, controls and ambiguous targets fail closed.
const HISTORY_ACTION = String.raw`function (request) {
  const { id, stage, action, title } = request;
  if (location.origin !== "https://chatgpt.com" || stage !== "deleteSettled" && location.pathname !== "/c/" + id) {
    return stage === "trigger"
      ? { triggerState: "route_mismatch", linkCount: 0, visibleLinkCount: 0, triggerCount: 0, visibleTriggerCount: 0, menuCount: 0, dialogCount: 0 }
      : null;
  }
  const visible = e => e instanceof HTMLElement && getComputedStyle(e).display !== "none"
    && getComputedStyle(e).visibility !== "hidden" && e.getClientRects().length > 0;
  const text = e => (e?.innerText || e?.textContent || "").replace(/\s+/g, " ").trim();
  const label = e => (e.getAttribute("aria-label") || text(e)).replace(/\s+/g, " ").trim();
  const point = e => {
    if (!visible(e) || e.matches(":disabled,[aria-disabled=true]")) return undefined;
    const r = e.getBoundingClientRect(), x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    const hit = document.elementFromPoint(x,y);
    return hit && (hit === e || e.contains(hit)) ? { x, y } : undefined;
  };
  const one = items => items.length === 1 ? items[0] : undefined;
  const links = root => [...root.querySelectorAll("a[href]")].filter(e => {
    try { const u = new URL(e.getAttribute("href"), location.href); return u.origin === location.origin && /^\/c\/[A-Za-z0-9_-]{8,128}$/.test(u.pathname); }
    catch { return false; }
  });
  const matchingLinks = links(document).filter(e => e.closest('nav,aside,[data-testid*=sidebar]')
    && new URL(e.getAttribute("href"), location.href).pathname === "/c/" + id);
  const dialogs = [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(visible);
  const menus = [...document.querySelectorAll('[role=menu]')].filter(visible);
  if (stage === "deleteSettled") return { settled: !dialogs.length && (location.pathname === "/" || location.pathname === "/c/" + id && !matchingLinks.length) };
  const visibleMatchingLinks = matchingLinks.filter(e => visible(e) && e.closest('nav,aside,[data-testid*=sidebar]')
    && new URL(e.getAttribute("href"), location.href).pathname === "/c/" + id);
  const link = one(visibleMatchingLinks);
  if (!link && stage === "editor" && !matchingLinks.length) {
    // While a title is edited the row shows only a field; the row element
    // itself still carries the conversation ID.
    const input = one([...document.querySelectorAll('input:not([type=checkbox])')].filter(e => visible(e) && e.type === "text" && !e.disabled && !e.readOnly
      && e.closest('nav,aside,[data-testid*=sidebar]')));
    let holder = input;
    while (holder && ![...holder.attributes].some(a => a.value.includes(id))) holder = holder.parentElement;
    if (!holder || !holder.closest('nav,aside,[data-testid*=sidebar]') || links(holder).length
      || dialogs.length || menus.length) return null;
    return { value: input.value, maxLength: input.maxLength, focused: document.activeElement === input, point: point(input) };
  }
  if (!link) {
    if (stage === "trigger") {
      const triggerState = visibleMatchingLinks.length > 1 ? "link_ambiguous" : matchingLinks.length > 0 ? "link_hidden" : "link_missing";
      return { triggerState, linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length,
        triggerCount: 0, visibleTriggerCount: 0, menuCount: menus.length, dialogCount: dialogs.length };
    }
    return stage === "title" ? { linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, menuCount: menus.length, dialogCount: dialogs.length } : null;
  }
  let row;
  // A title observation only needs the unique canonical link. The menu
  // trigger may not have been rendered before hover. Mutation still requires
  // the exact row and control, never a guessed neighbouring menu.
  if (stage !== "title") {
    for (let candidate=link; candidate; candidate=candidate.parentElement) {
      if (!candidate.closest('nav,aside,[data-testid*=sidebar]')) break;
      const contained = links(candidate);
      if (candidate !== link && (contained.length !== 1 || contained[0] !== link)) break;
      if (candidate.querySelector('button[aria-haspopup=menu],[role=button][aria-haspopup=menu]')
        || stage === "editor" && candidate.querySelector('input:not([type=checkbox]),[role=textbox]')) { row = candidate; break; }
    }
    if (!row && stage !== "trigger") return null;
  }
  const currentTitle = (link.innerText || link.textContent || "").trim();
  if (stage === "editor") {
    if (menus.length || dialogs.length) return null;
    const input = one([...row.querySelectorAll('input:not([type=checkbox])')].filter(e => visible(e) && e.type === "text" && !e.disabled && !e.readOnly));
    if (!input) return null;
    return { value: input.value, maxLength: input.maxLength, focused: document.activeElement === input, point: point(input) };
  }
  const rejection = !currentTitle ? "empty" : currentTitle.length > ${HISTORY_TITLE_READ_LIMIT} ? "too_long"
    : currentTitle === "New chat" || currentTitle === "새 채팅" ? "default_title" : undefined;
  if (title !== undefined && currentTitle !== title) {
    return stage === "trigger"
      ? { triggerState: "title_changed", titleLength: currentTitle.length, titleRejection: "title_changed",
          linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, triggerCount: 0, visibleTriggerCount: 0, menuCount: menus.length, dialogCount: dialogs.length }
      : { titleLength: currentTitle.length, titleRejection: "title_changed" };
  }
  if (stage === "title") {
    const reason = rejection || (menus.length ? "menu_open" : dialogs.length ? "dialog_open" : undefined);
    return reason
      ? { titleLength: currentTitle.length, titleRejection: reason, linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, menuCount: menus.length, dialogCount: dialogs.length }
      : { title: currentTitle, linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, menuCount: menus.length, dialogCount: dialogs.length, point: point(link) };
  }
  if (rejection) {
    return stage === "trigger"
      ? { triggerState: "title_rejected", titleLength: currentTitle.length, titleRejection: rejection,
          linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, triggerCount: 0, visibleTriggerCount: 0, menuCount: menus.length, dialogCount: dialogs.length }
      : null;
  }
  if (!row) {
    const triggerState = menus.length ? "menu_open" : dialogs.length ? "dialog_open" : "trigger_missing";
    return { triggerState, linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length,
      triggerCount: 0, visibleTriggerCount: 0, menuCount: menus.length, dialogCount: dialogs.length };
  }
  const allTriggers = [...row.querySelectorAll('button[aria-haspopup=menu],[role=button][aria-haspopup=menu]')];
  const triggers = allTriggers.filter(visible);
  const trigger = one(triggers);
  if (stage === "trigger") {
    const p = !menus.length && !dialogs.length && trigger ? point(trigger) : undefined;
    let triggerState = "ready";
    if (!p) {
      if (menus.length) triggerState = "menu_open";
      else if (dialogs.length) triggerState = "dialog_open";
      else if (triggers.length === 0) triggerState = allTriggers.length > 0 ? "trigger_hidden" : "trigger_missing";
      else if (triggers.length > 1) triggerState = "trigger_ambiguous";
      else if (trigger.matches(":disabled,[aria-disabled=true]")) triggerState = "trigger_disabled";
      else if (getComputedStyle(trigger).pointerEvents === "none") triggerState = "trigger_pointer_events_none";
      else {
        const r = trigger.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
        if (typeof innerWidth === "number" && typeof innerHeight === "number" && (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight)) {
          triggerState = "trigger_outside_viewport";
        } else {
          const hit = document.elementFromPoint(x, y);
          triggerState = hit && (row.contains(hit) || link.contains(hit)) ? "trigger_occluded_in_row"
            : hit ? "trigger_occluded_external" : "trigger_unhittable";
        }
      }
    }
    return {
      triggerState,
      linkCount: matchingLinks.length,
      visibleLinkCount: visibleMatchingLinks.length,
      triggerCount: allTriggers.length,
      visibleTriggerCount: triggers.length,
      menuCount: menus.length,
      dialogCount: dialogs.length,
      ...(p ? { point: p } : {}),
    };
  }
  if (!trigger) return stage === "menu" ? { menuCount: menus.length, triggerCount: triggers.length } : null;
  const actionLabels = action === "delete" ? ["Delete", "Delete chat", "삭제", "채팅 삭제"] : ${JSON.stringify(RENAME_ACTION_LABELS)};
  if (stage === "menu") {
    const menu = one(menus);
    const expanded = trigger.getAttribute("aria-expanded");
    const linked = !!menu && !!(menu.id && trigger.getAttribute("aria-controls") === menu.id || trigger.id && menu.getAttribute("aria-labelledby") === trigger.id);
    const evidence = { menuCount: menus.length, triggerCount: triggers.length,
      ...(expanded === "true" || expanded === "false" ? { triggerExpanded: expanded === "true" } : {}), menuLinked: linked };
    if (!menu || dialogs.length || expanded !== "true" || !linked) return evidence;
    // A command can carry a shortcut or hint on further lines after its name.
    const command = e => (e.innerText || "").split("\n").map(line => line.trim()).find(Boolean) || label(e);
    const items = [...menu.querySelectorAll('[role=menuitem]')].filter(e => visible(e) && (actionLabels.includes(label(e)) || actionLabels.includes(command(e))));
    const item = one(items);
    return { ...evidence, itemCount: items.length, ...(item ? { point: point(item) } : {}) };
  }
  if (stage !== "dialog" || action !== "delete" || menus.length) return null;
  const dialog = one(dialogs);
  if (!dialog) return null;
  const heading = dialog.getAttribute("aria-labelledby") && document.getElementById(dialog.getAttribute("aria-labelledby"));
  const headingText = dialog.getAttribute("aria-label") || (heading && dialog.contains(heading) ? text(heading) : text(one([...dialog.querySelectorAll('h1,h2,h3,[role=heading]')].filter(visible))));
  if (!["Delete chat?", "Delete chat", "채팅 삭제", "채팅을 삭제할까요?", "채팅을 삭제하시겠습니까?"].includes(headingText)) return null;
  // Title is a secondary binding to the newly opened dialog, never the owner
  // proof. A generic destructive dialog or a different named chat is refused.
  if (!one([...dialog.querySelectorAll('strong,b')].filter(e => visible(e) && text(e) === title.replace(/\s+/g, " ").trim()))) return null;
  const confirm = one([...dialog.querySelectorAll('button,[role=button]')].filter(e => visible(e) && actionLabels.includes(label(e))));
  if (!confirm) return null;
  const checks = [...dialog.querySelectorAll('input[type=checkbox],[role=checkbox]')];
  const controls = [...dialog.querySelectorAll('input,select,textarea,[role=checkbox],[role=switch],[role=radio],[aria-checked]')];
  if (checks.length > 1 || controls.some(control => !checks.includes(control))) return null;
  const checkbox = checks[0];
  if (!checkbox) {
    if (/uploaded|generated files|업로드|생성한 파일|생성된 파일/i.test(text(dialog))) return null;
    return { point: point(confirm), fileOption: "absent" };
  }
  const associated = checkbox.getAttribute("aria-labelledby")?.split(/\s+/).map(id => document.getElementById(id)).filter(e => e && dialog.contains(e)) || [];
  const nativeLabels = [...(checkbox.labels || [])].filter(e => dialog.contains(e));
  const description = [label(checkbox), ...associated.map(text), ...nativeLabels.map(text), text(checkbox.closest('label'))].join(' ').replace(/\s+/g,' ').trim();
  if (/\b(?:not|never|don.t|without|except)\b|않|제외/i.test(description)) return null;
  if (!(/(?:also )?move (?:the )?uploaded and generated files (?:also )?to (?:the )?trash/i.test(description)
    || /업로드(?:한|된|하거나)?\s*(?:및|·|와|한 파일과|또는)?\s*생성(?:한|된)?\s*파일(?:도|을)?\s*휴지통으로\s*(?:이동|옮기)/.test(description))) return null;
  const checked = checkbox.matches('input[type=checkbox]') ? checkbox.checked : checkbox.getAttribute('aria-checked') === 'true' ? true : checkbox.getAttribute('aria-checked') === 'false' ? false : undefined;
  if (checked === undefined || checkbox.matches(':disabled,[aria-disabled=true]')) return null;
  const filePoint = point(checkbox) || point(one(nativeLabels));
  return { point: point(confirm), fileOption: checked ? "checked" : "unchecked", ...(filePoint ? { filePoint } : {}) };
}`;

export async function observeChatGptHistoryTitle(surface: BrowserSurfaceLease, id: string, signal?: AbortSignal, diagnose = false): Promise<string | undefined> {
  const result = await surface.capability(BROWSER_PAGE_AUTOMATION)?.evaluate<{ id: string; stage: HistoryStage }, HistoryProbe | null>(HISTORY_ACTION, { id, stage: "title" }, signal);
  if (typeof result?.title === "string" && result.title.length > 0 && result.title.length <= HISTORY_TITLE_READ_LIMIT) return result.title;
  const conversationFingerprint = historyConversationFingerprint("chatgpt", id);
  if (diagnose) emitDiagnosticEvent("chatgpt_tela_work", "web_history_mutation_unproven", { action: "rename", phase: "title",
    reason_class: result?.titleRejection ?? "entry_unproven", title_length: result?.titleLength ?? result?.title?.length ?? 0,
    ...(result?.linkCount !== undefined ? { link_count: result.linkCount } : {}), ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}) });
}

export interface ObservedHistoryPrefix {
  readonly state: "present" | "absent" | "unobserved";
  readonly linkCount: number;
  readonly titleLength?: number;
}

/** Single-shot, read-only sidebar prefix check reusing HISTORY_ACTION stage="title"
 * so natural reopen diagnostics inspect the exact same sidebar row and title as rename/cleanup. */
export async function observeChatGptHistoryPrefix(
  surface: BrowserSurfaceLease,
  id: string,
  signal?: AbortSignal,
): Promise<ObservedHistoryPrefix> {
  const result = await surface.capability(BROWSER_PAGE_AUTOMATION)
    ?.evaluate<{ id: string; stage: HistoryStage }, HistoryProbe | null>(HISTORY_ACTION, { id, stage: "title" }, signal);
  const linkCount = typeof result?.visibleLinkCount === "number" ? result.visibleLinkCount : 0;
  if (typeof result?.title === "string" && result.title.length > 0 && result.title.length <= HISTORY_TITLE_READ_LIMIT) {
    return { state: historyPrefixState(result.title), linkCount: linkCount || 1, titleLength: result.title.length };
  }
  return { state: "unobserved", linkCount };
}

/** Wait briefly via DOM mutations for a newly created ChatGPT sidebar row and
 * non-default title to finish rendering while the rename input fence stays intact. */
export async function waitForChatGptHistoryTitle(
  surface: BrowserSurfaceLease,
  id: string,
  intact: () => boolean,
  signal: AbortSignal,
  diagnose = false,
  timeoutMs = 5000,
): Promise<string | undefined> {
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  if (!page) return undefined;
  const started = Date.now();
  const conversationFingerprint = historyConversationFingerprint("chatgpt", id);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let last: HistoryProbe | null | undefined;
  let waitCount = 0;
  while (intact() && !deadline.aborted) {
    const revision = await page.mutationRevision(deadline);
    last = await page.evaluate<{ id: string; stage: HistoryStage }, HistoryProbe | null>(HISTORY_ACTION, { id, stage: "title" }, deadline);
    if (typeof last?.title === "string" && last.title.length > 0 && last.title.length <= HISTORY_TITLE_READ_LIMIT) {
      if (diagnose) emitDiagnosticEvent("chatgpt_tela_work", "web_history_title_observed", {
        action: "rename",
        settle_outcome: hasAgentHistoryPrefix(last.title) ? "already_prefixed" : waitCount === 0 ? "immediate" : "settled_after_wait",
        prefix_state: historyPrefixState(last.title),
        title_length: last.title.length,
        wait_count: waitCount,
        duration_ms: Date.now() - started,
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      return last.title;
    }
    const transient = !last || (!last.titleRejection && (last.visibleLinkCount ?? last.linkCount) === 0)
      || last.titleRejection === "empty" || last.titleRejection === "default_title";
    if (!transient) break;
    waitCount++;
    try { await waitForDomMutationOrRecheck(page, revision, deadline); } catch { break; }
  }
  if (!intact()) {
    if (diagnose) emitDiagnosticEvent("chatgpt_tela_work", "web_history_mutation_unproven", { action: "rename", phase: "title", reason_class: "input_ownership_unproven",
      settle_outcome: "aborted_by_input", wait_count: waitCount, duration_ms: Date.now() - started,
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}) });
    return undefined;
  }
  if (diagnose) emitDiagnosticEvent("chatgpt_tela_work", "web_history_mutation_unproven", { action: "rename", phase: "title",
    reason_class: last?.titleRejection ?? "entry_unproven", settle_outcome: "unproven", title_length: last?.titleLength ?? last?.title?.length ?? 0,
    ...(last?.linkCount !== undefined ? { link_count: last.linkCount } : {}), wait_count: waitCount, duration_ms: Date.now() - started,
    ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}) });
  return undefined;
}

export interface HistoryOwnershipDiagnostic {
  readonly reason?: string;
  readonly authorDiagnostic?: import("./conversation-ownership").AuthorMismatchDiagnostic;
}

/** The caller supplies fresh account, exact route, archive and author proof.
 * No click is retried; every consequential dispatch revalidates its target. */
export async function mutateChatGptHistory(surface: BrowserSurfaceLease, id: string, action: "rename" | "delete", title: string,
  prove: () => Promise<boolean>, signal: AbortSignal, ownershipDiagnostic?: () => HistoryOwnershipDiagnostic | string | undefined): Promise<boolean> {
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  const document = surface.capability(BROWSER_DOCUMENT_LIFETIME)?.current();
  const input = surface.capability(BROWSER_INPUT_OWNERSHIP);
  const boundary = input?.current();
  const fenced = document && boundary ? AbortSignal.any([signal, document.signal, boundary.signal]) : signal;
  const conversationFingerprint = historyConversationFingerprint("chatgpt", id);
  let stage: HistoryDiagnosticPhase = "trigger";
  const intact = () => !!document && !document.signal.aborted && !!boundary?.available && !boundary.signal.aborted
    && input?.current().revision === boundary.revision && !signal.aborted;
  let hoverDispatched = false;
  let triggerEvidence: HistoryProbe | null | undefined;
  let editorEvidence: ReturnType<typeof historyEditorEvidence> | undefined;
  let menuEvidence: HistoryProbe | null | undefined;
  let readbackEvidence: HistoryProbe | null | undefined;
  const observe = async (phase: HistoryStage, expected: string | null, signal: AbortSignal) => {
    const value = await page!.evaluate<unknown, HistoryProbe | null>(HISTORY_ACTION, { id, action, stage: phase, ...(expected === null ? {} : { title: expected }) }, signal);
    if (phase === "trigger") triggerEvidence = value;
    if (phase === "editor" && expected !== null) editorEvidence = historyEditorEvidence(value, expected);
    if (phase === "menu") menuEvidence = value;
    if (phase === "title" && stage === "readback") readbackEvidence = value;
    return value;
  };
  const probe = (stage: HistoryStage, expected = title) => observe(stage, expected, fenced);
  const samePoint = (a: Point | undefined, b: Point | undefined) => !!a && !!b && a.x === b.x && a.y === b.y;
  const click = async (p: Point | undefined, recheck: () => Promise<Point | undefined>, authority = false) => {
    if (!p || !intact()) throw Error("target_unproven");
    await page!.pointerClick(p, fenced, async () => {
      const proven = intact() && (!authority || await prove());
      const now = proven && intact() ? await recheck() : undefined;
      if (samePoint(p, now) && intact()) return true;
      emitDiagnosticEvent("chatgpt_tela_work", "web_history_click_refused", { action, phase: stage, proven, intact: intact(),
        target_state: now ? "moved" : "missing", ...(now ? { shift_x: now.x - p.x, shift_y: now.y - p.y } : {}),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}) });
      return false;
    });
  };
  const wait = async (phase: HistoryStage, accept: (value: HistoryProbe) => boolean, expected: string | null = title, diagPhase?: HistoryDiagnosticPhase): Promise<HistoryProbe> => {
    stage = diagPhase ?? (phase === "deleteSettled" ? "delete_settled" : phase);
    const deadline = AbortSignal.any([fenced, AbortSignal.timeout(5000)]);
    let linkedMenuSeen = false;
    const checkMenu = (value: HistoryProbe | null) => {
      if (phase !== "menu") return;
      if (value?.titleRejection === "title_changed") throw Error("title_changed");
      if (value?.menuLinked && value.triggerExpanded) linkedMenuSeen = true;
      if (linkedMenuSeen && value?.menuCount === 0 && value.triggerExpanded === false) throw Error("menu_closed");
    };
    while (intact() && !deadline.aborted) {
      const revision = await page!.mutationRevision(deadline);
      const value = await observe(phase, expected, deadline);
      checkMenu(value);
      if (value && accept(value)) {
        await settleHistoryAnimations(page!, deadline);
        const settled = await observe(phase, expected, deadline);
        checkMenu(settled);
        if (settled && accept(settled)) return settled;
        continue;
      }
      await waitForDomMutationOrRecheck(page!, revision, deadline);
    }
    throw Error("ui_unproven");
  };
  try {
    if (!page || !intact() || !await prove()) throw Error("ownership_unproven");
    // The row's menu button is usable only while the pointer is over the row.
    const chooseCommand = async () => {
      const entry = await probe("title");
      if (!entry?.point) throw Error("entry_unproven");
      await page.pointerMove(entry.point, fenced);
      hoverDispatched = true;
      const trigger = await wait("trigger", value => !!value.point);
      await click(trigger.point, async () => (await probe("trigger"))?.point);
      const menu = await wait("menu", value => !!value.point);
      // Opening the editor or dialog changes nothing; ownership is proven again
      // right before the rename is submitted or the deletion confirmed.
      await click(menu.point, async () => (await probe("menu"))?.point);
    };
    try { await chooseCommand(); } catch (error) {
      // The official UI can close the menu by itself before a command is
      // chosen. Nothing was dispatched, so open it once more.
      if ((stage as HistoryDiagnosticPhase) !== "menu" || !intact()) throw error;
      let closed = error instanceof Error && error.message === "menu_closed";
      if (error instanceof BrowserPointerTargetChangedError) {
        const now = await probe("menu");
        closed = now?.menuCount === 0 && now.triggerExpanded === false;
      }
      if (!closed) throw error;
      emitDiagnosticEvent("chatgpt_tela_work", "web_history_menu_closed", { action, reason_class: historyFailureCode(error),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}) });
      await chooseCommand();
    }
    if (action === "rename") {
      const editor = await wait("editor", value => historyEditorMatches(value.value, title));
      if (!editor.focused) await click(editor.point, async () => { const e = await probe("editor"); return e && e.value === editor.value ? e.point : undefined; });
      let current = await probe("editor");
      if (!intact() || !current || current.value === undefined || current.value !== editor.value || !current.focused) throw Error("editor_unproven");
      if (hasAgentHistoryPrefix(current.value)) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_history_rename_skipped", {
          action: "rename", phase: "editor", skip_reason: "already_prefixed", prefix_state: "present",
          editor_mode: "inline", title_length: current.value.length,
          ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
        });
        return true;
      }
      const renamed = agentHistoryTitle(current.value, current.maxLength);
      if (!renamed) throw Error("title_limit");
      if (!await prove() || !intact()) throw Error("ownership_unproven");
      await prependFocusedHistoryTitle(page, renamed, fenced, {
        source: HISTORY_ACTION, request: { id, action, stage: "editor", title }, value: current.value!,
      });
      if (!intact() || !await prove()) throw Error("ownership_unproven");
      current = await probe("editor", renamed);
      if (!intact() || current?.value !== renamed || !current.focused) throw Error("editor_unproven");
      await page.pressKey("Enter", fenced, async () => {
        const next = intact() && await prove() ? await probe("editor", renamed) : undefined;
        return intact() && next?.value === renamed && next.focused === true;
      });
      await wait("title", value => value.title !== undefined && normalizeTitleWhitespace(value.title) === normalizeTitleWhitespace(renamed), null, "readback");
      emitDiagnosticEvent("chatgpt_tela_work", "web_history_mutation_verified", {
        action,
        verified: true,
        verification_scope: "immediate_dom_readback",
        prefix_state: "present",
        editor_mode: "inline",
        title_length: title.length,
        renamed_length: renamed.length,
        ...(current.maxLength !== undefined ? { editor_max_length: current.maxLength } : {}),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      return true;
    }
    let dialog = await wait("dialog", value => !!value.point && !!value.fileOption);
    if (dialog.fileOption === "unchecked") {
      await click(dialog.filePoint, async () => { const d = await probe("dialog"); return d?.fileOption === "unchecked" ? d.filePoint : undefined; }, true);
      dialog = await wait("dialog", value => value.fileOption === "checked" && !!value.point);
    }
    const expectedOption = dialog.fileOption;
    if (expectedOption !== "checked" && expectedOption !== "absent") throw Error("file_option_unproven");
    await click(dialog.point, async () => { const d = await probe("dialog"); return d?.fileOption === expectedOption ? d.point : undefined; }, true);
    // Give the official UI a chance to finish its request before reopening.
    // A document transition is expected after deletion; absence is proven by
    // the adapter's fresh navigation, not this cosmetic settlement signal.
    let settled = false;
    try {
      await wait("deleteSettled", value => value.settled === true);
      settled = true;
    } catch { /* never repeat Delete */ }
    emitDiagnosticEvent("chatgpt_tela_work", "web_history_mutation_verified", {
      action, verified: settled, verification_scope: "delete_settled_dom",
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
    });
    return true;
  } catch (error) {
    const rawOwnership = ownershipDiagnostic?.();
    const ownership = typeof rawOwnership === "string" ? { reason: rawOwnership } : rawOwnership;
    const reasonClass = historyFailureCode(error);
    const phase = stage as HistoryDiagnosticPhase;
    let editorFailureEvidence: RenameEditorFailureEvidence | undefined;
    if (action === "rename" && phase === "editor" && (!editorEvidence || editorEvidence.editor_match === "missing") && page) {
      try { editorFailureEvidence = await observeRenameEditorFailureEvidence(page, signal); } catch { /* diagnostic only */ }
    }
    emitDiagnosticEvent("chatgpt_tela_work", "web_history_mutation_unproven", { action, phase, reason_class: reasonClass,
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      ...(ownership?.reason ? { ownership_reason: ownership.reason } : {}),
      ...(ownership?.reason === "author_mismatch" ? ownership.authorDiagnostic : {}),
      ...(phase === "trigger" && reasonClass !== "ownership_unproven" ? {
        hover_dispatched: hoverDispatched,
        trigger_probe_available: !!triggerEvidence,
        trigger_state: triggerEvidence?.triggerState ?? "unobserved",
        ...(triggerEvidence?.linkCount !== undefined ? { link_count: triggerEvidence.linkCount } : {}),
        ...(triggerEvidence?.visibleLinkCount !== undefined ? { visible_link_count: triggerEvidence.visibleLinkCount } : {}),
        ...(triggerEvidence?.triggerCount !== undefined ? { trigger_count: triggerEvidence.triggerCount } : {}),
        ...(triggerEvidence?.visibleTriggerCount !== undefined ? { visible_trigger_count: triggerEvidence.visibleTriggerCount } : {}),
        ...(triggerEvidence?.menuCount !== undefined ? { menu_count: triggerEvidence.menuCount } : {}),
        ...(triggerEvidence?.dialogCount !== undefined ? { dialog_count: triggerEvidence.dialogCount } : {}),
        ...(triggerEvidence ? { trigger_hittable: !!triggerEvidence.point } : {}),
        ...(triggerEvidence?.titleRejection === "title_changed" ? { title_changed: true } : {}),
        ...(triggerEvidence?.titleLength !== undefined ? { title_length: triggerEvidence.titleLength } : {}),
      } : {}),
      ...(phase === "editor" ? { editor_mode: "inline", ...(editorEvidence ?? {}) } : {}),
      ...(phase === "menu" ? {
        menu_probe_available: !!menuEvidence,
        ...(menuEvidence?.menuCount !== undefined ? { menu_count: menuEvidence.menuCount } : {}),
        ...(menuEvidence?.triggerCount !== undefined ? { trigger_count: menuEvidence.triggerCount } : {}),
        ...(menuEvidence?.triggerExpanded !== undefined ? { trigger_expanded: menuEvidence.triggerExpanded } : {}),
        ...(menuEvidence?.menuLinked !== undefined ? { menu_linked: menuEvidence.menuLinked } : {}),
        ...(menuEvidence?.itemCount !== undefined ? { item_count: menuEvidence.itemCount, item_hittable: !!menuEvidence.point } : {}),
      } : {}),
      ...(phase === "readback" ? {
        verification_scope: "immediate_dom_readback",
        prefix_state: historyPrefixState(readbackEvidence?.title),
        title_length: readbackEvidence?.titleLength ?? readbackEvidence?.title?.length ?? 0,
        ...(readbackEvidence?.linkCount !== undefined ? { link_count: readbackEvidence.linkCount } : {}),
        ...(readbackEvidence?.menuCount !== undefined ? { menu_count: readbackEvidence.menuCount } : {}),
        ...(readbackEvidence?.dialogCount !== undefined ? { dialog_count: readbackEvidence.dialogCount } : {}),
      } : {}),
      ...(editorFailureEvidence ?? {}) });
    if (action === "delete") {
      try { emitDiagnosticEvent("chatgpt_tela_work", "web_history_structure", await describeHistoryEntry(surface, id, signal, title)); } catch { /* diagnostic only */ }
    }
    return false;
  }
}
