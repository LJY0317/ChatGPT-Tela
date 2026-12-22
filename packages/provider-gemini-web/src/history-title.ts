import { BROWSER_INPUT_OWNERSHIP, BROWSER_PAGE_AUTOMATION, BrowserPointerTargetChangedError, type BrowserPageAutomation, type BrowserSurfaceLease } from "@tela/browser-host";
import { diagnosticFailureClass, diagnosticFingerprint } from "@tela/core";

// Read an exact title large enough to cover even an archived full-prompt title.
// By default the full editor value must fit together with the prefix; truncation
// is an explicit opt-in for providers whose rename input enforces a shorter limit.
export const HISTORY_TITLE_READ_LIMIT = 16_384;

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
export function historyConversationFingerprint(providerId: string, conversationId: string | undefined): string | undefined {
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

export type HistoryTriggerState =
  | "ready" | "route_mismatch" | "link_missing" | "link_hidden" | "link_ambiguous"
  | "row_missing" | "title_changed" | "title_rejected" | "menu_open" | "dialog_open"
  | "trigger_missing" | "trigger_hidden" | "trigger_ambiguous" | "trigger_disabled"
  | "trigger_pointer_events_none" | "trigger_outside_viewport"
  | "trigger_occluded_in_row" | "trigger_occluded_external" | "trigger_unhittable" | "unobserved";

export interface ObservedHistoryPrefix {
  readonly state: "present" | "absent" | "unobserved";
  readonly linkCount: number;
  readonly titleLength?: number;
}
