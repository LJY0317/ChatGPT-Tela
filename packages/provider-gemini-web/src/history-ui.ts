import { createHash } from "node:crypto";
import {
  BROWSER_DOCUMENT_LIFETIME,
  BROWSER_INPUT_OWNERSHIP,
  BROWSER_MUTATING_NETWORK_OBSERVER,
  BROWSER_PAGE_AUTOMATION,
  BrowserPointerTargetChangedError,
  waitForDomMutationOrRecheck,
  type BrowserMutatingRequestOutcome,
  type BrowserSurfaceLease,
} from "@tela/browser-host";
import {
  AGENT_HISTORY_PREFIX, agentHistoryTitle, hasAgentHistoryPrefix, historyConversationFingerprint, historyPrefixState,
  describeHistoryEntry, HISTORY_TITLE_READ_LIMIT, historyEditorEvidence, historyEditorMatches, historyFailureCode,
  prependFocusedHistoryTitle, settleHistoryAnimations, type HistoryTriggerState, type ObservedHistoryPrefix,
} from "./history-title";
import { geminiDiagnostic } from "./diagnostics";

// Observed Gemini rename input maxLength; used only as a settle hint to give
// auto-titling a chance before opening the editor, never as a truncation limit.
const GEMINI_OBSERVED_EDITOR_MAX_LENGTH = 128;

export interface GeminiHistoryTitleSettleOptions {
  readonly prompt?: string;
  readonly selectedConnector?: string;
}

function compactTitleText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

export type GeminiProvisionalTitleKind = "none" | "length_over_hint" | "source_match" | "both";

function classifyProvisionalGeminiHistoryTitle(title: string, settle?: GeminiHistoryTitleSettleOptions): GeminiProvisionalTitleKind {
  if (hasAgentHistoryPrefix(title)) return "none";
  const overHint = AGENT_HISTORY_PREFIX.length + title.length > GEMINI_OBSERVED_EDITOR_MAX_LENGTH;
  let sourceMatch = false;
  const prompt = settle?.prompt;
  if (prompt) {
    const compactTitle = compactTitleText(title);
    if (compactTitle) {
      const trimmed = title.trim();
      const hasEllipsis = trimmed.endsWith("...") || trimmed.endsWith("…");
      const stripped = hasEllipsis ? compactTitleText(trimmed.replace(/(?:\.\.\.|…)+$/, "")) : compactTitle;
      const promptSources = settle.selectedConnector
        ? [prompt, `@${settle.selectedConnector} ${prompt}`, `${settle.selectedConnector} ${prompt}`]
        : [prompt];
      for (const source of promptSources) {
        const compactPrompt = compactTitleText(source);
        if (!compactPrompt) continue;
        if (compactTitle === compactPrompt || compactTitle.endsWith(compactPrompt) || compactTitle.startsWith(compactPrompt)) {
          sourceMatch = true;
          break;
        }
        if (hasEllipsis && stripped.length > 0 && compactPrompt.startsWith(stripped)) {
          sourceMatch = true;
          break;
        }
      }
    }
  }
  return overHint && sourceMatch ? "both" : overHint ? "length_over_hint" : sourceMatch ? "source_match" : "none";
}

type Point = { readonly x: number; readonly y: number };
type GeminiHistoryStage = "title" | "reveal" | "paginate" | "trigger" | "menu" | "editor" | "dialog" | "deleteSettled" | "sidebarPresence";
type GeminiHistoryDiagnosticPhase = "title" | "reveal" | "paginate" | "trigger" | "menu" | "editor" | "dialog" | "readback" | "delete_settled";
export interface GeminiHistoryTitleProbe {
  readonly title?: string;
  readonly titleLength?: number;
  readonly titleRejection?: string;
  readonly linkCount?: number;
  readonly visibleLinkCount?: number;
}
type HistoryScroll = { readonly top: number; readonly height: number; readonly distance: number };
type GeminiHistoryProbe = {
  readonly title?: string;
  readonly titleLength?: number;
  readonly titleRejection?: string;
  readonly point?: Point;
  readonly confirmPoint?: Point;
  readonly value?: string;
  readonly maxLength?: number;
  readonly focused?: boolean;
  readonly inDialog?: boolean;
  readonly settled?: boolean;
  readonly linkCount?: number;
  readonly visibleLinkCount?: number;
  readonly triggerCount?: number;
  readonly visibleTriggerCount?: number;
  readonly triggerExpanded?: boolean;
  readonly menuLinked?: boolean;
  readonly menuCount?: number;
  readonly itemCount?: number;
  readonly dialogCount?: number;
  readonly controlCount?: number;
  readonly triggerState?: HistoryTriggerState;
  readonly scroll?: HistoryScroll;
  readonly rowCount?: number;
  readonly scrollerFound?: boolean;
};

/** Browser-side: the one account named by Gemini's own account control, if unambiguous.
 * Report only counts when the caller needs to diagnose missing account proof. */
export function readGeminiAccountEmail(report?: (evidence: {
  account_control_count: number; visible_account_control_count: number; account_candidate_count: number;
}) => void): string | undefined {
  const emails = new Set<string>();
  const controls = Array.from(document.querySelectorAll('a[href*="accounts.google.com/SignOutOptions"], '
    + ':is(a, button):is([aria-label*="Google Account"], [aria-label*="Google 계정"]), [data-email]'));
  let visibleCount = 0;
  for (const element of controls) {
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0" || !element.getClientRects().length) continue;
    visibleCount++;
    const label = ["data-email", "aria-label", "title"].map(name => element.getAttribute(name) ?? "").join(" ") + " " + (element.textContent ?? "");
    for (const email of label.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []) emails.add(email.toLowerCase());
  }
  report?.({ account_control_count: controls.length, visible_account_control_count: visibleCount, account_candidate_count: emails.size });
  return emails.size === 1 ? [...emails][0] : undefined;
}

/** Read-only, payload-free Google account fingerprint observed from the official
 * Gemini header account control. Fails closed when missing or ambiguous. */
export function geminiAccountFingerprintFromEmail(email: string | undefined): string | undefined {
  if (typeof email !== "string" || !email.trim()) return undefined;
  return createHash("sha256").update("gemini-account:" + email.trim().toLowerCase()).digest("hex");
}

// Only the explicit reveal stage scrolls; all observations and click
// revalidation are read-only. Title and reveal use the unique sidebar link.
// Rename and delete controls also require the canonical conversation route,
// its ARIA-linked menu, and the newly opened confirmation dialog or rename editor.
// Unrecognized localizations, controls, and ambiguous targets fail closed.
const GEMINI_HISTORY_ACTION = String.raw`function (request) {
  const { id, stage, action, title, expectedOrigin } = request;
  if (location.origin !== expectedOrigin) {
    return stage === "trigger"
      ? { triggerState: "route_mismatch", linkCount: 0, visibleLinkCount: 0, triggerCount: 0, visibleTriggerCount: 0, menuCount: 0, dialogCount: 0 }
      : null;
  }
  const visible = e => e instanceof HTMLElement && getComputedStyle(e).display !== "none"
    && getComputedStyle(e).visibility !== "hidden" && getComputedStyle(e).opacity !== "0"
    && e.getClientRects().length > 0;
  const norm = value => String(value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
  const text = e => norm(e?.innerText || e?.textContent || "");
  const label = e => norm(e?.getAttribute("aria-label") || text(e));
  const lowered = value => norm(value).toLowerCase();
  const point = e => {
    if (!e || !visible(e) || e.matches(":disabled,[aria-disabled=true]")) return undefined;
    const r = e.getBoundingClientRect();
    if (![r.left, r.top, r.width, r.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) return undefined;
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    const hit = document.elementFromPoint(x, y);
    return hit && (hit === e || e.contains(hit)) ? { x, y } : undefined;
  };
  const one = items => items.length === 1 ? items[0] : undefined;
  const parseConvId = rawHref => {
    try {
      const u = new URL(rawHref, location.href);
      if (u.origin !== expectedOrigin) return undefined;
      const match = u.pathname.match(/^\/(?:app|task)\/([^/]+)$/);
      if (match && match[1]) return decodeURIComponent(match[1]);
      return u.searchParams.get("conversationId") || undefined;
    } catch { return undefined; }
  };
  const currentConvId = parseConvId(location.href);
  // Gemini renders its sidebar inside <main>; a link in an answer is outside any navigation.
  const inSidebar = e => !!e.closest('nav,aside,[role="navigation"]');
  const allConvLinks = root => [...root.querySelectorAll("a[href]")].filter(e => inSidebar(e) && parseConvId(e.getAttribute("href")) !== undefined);
  const matchingLinks = allConvLinks(document).filter(e => parseConvId(e.getAttribute("href")) === id);
  const dialogs = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(visible);
  const menus = [...document.querySelectorAll('[role="menu"]')].filter(visible);
  const findScrollViewport = element => {
    for (let ancestor = element?.parentElement; ancestor && ancestor !== document.body && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
      if (ancestor.clientHeight > 0 && ancestor.scrollHeight > ancestor.clientHeight
        && /^(auto|scroll|overlay)$/.test(getComputedStyle(ancestor).overflowY)) {
        return ancestor;
      }
    }
    return undefined;
  };
  const readLinkTitle = el => {
    const clone = el.cloneNode(true);
    for (const btn of [...clone.querySelectorAll('button,[role="button"]')]) btn.remove();
    const value = norm(clone.textContent || "");
    const rej = !value ? "empty" : value.length > ${HISTORY_TITLE_READ_LIMIT} ? "too_long"
      : ["new chat", "새 채팅", "gemini"].includes(lowered(value)) ? "default_title" : undefined;
    return { currentTitle: value, rejection: rej };
  };

  if (stage === "sidebarPresence") {
    return { linkCount: matchingLinks.filter(visible).length };
  }
  if (stage === "deleteSettled") {
    const onLanding = /^\/(?:app|task|tasks)?\/?$/.test(location.pathname) && !currentConvId;
    return { dialogCount: dialogs.length, settled: !dialogs.length && (onLanding || (currentConvId === id && !matchingLinks.filter(visible).length)) };
  }
  if (currentConvId !== id && stage !== "title" && stage !== "reveal") {
    return stage === "trigger"
      ? { triggerState: "route_mismatch", linkCount: 0, visibleLinkCount: 0, triggerCount: 0, visibleTriggerCount: 0, menuCount: menus.length, dialogCount: dialogs.length }
      : null;
  }

  const visibleMatchingLinks = matchingLinks.filter(visible);
  const link = one(visibleMatchingLinks);
  if (stage === "paginate") {
    const visibleConvLinks = allConvLinks(document).filter(visible);
    if (link) {
      const { currentTitle, rejection } = readLinkTitle(link);
      const reason = rejection || (menus.length ? "menu_open" : dialogs.length ? "dialog_open" : undefined);
      if (reason) {
        return {
          titleLength: currentTitle.length, titleRejection: reason,
          linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length,
          rowCount: visibleConvLinks.length,
        };
      }
      return {
        title: currentTitle,
        linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length,
        rowCount: visibleConvLinks.length,
      };
    }
    if (visibleMatchingLinks.length > 1) {
      return {
        linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length,
        rowCount: visibleConvLinks.length, scrollerFound: false,
      };
    }
    let viewport;
    let bestCount = 0;
    const checked = new Set();
    for (const item of visibleConvLinks) {
      const candidate = findScrollViewport(item);
      if (!candidate || checked.has(candidate)) continue;
      checked.add(candidate);
      const count = visibleConvLinks.filter(el => candidate.contains(el)).length;
      if (count > bestCount) {
        bestCount = count;
        viewport = candidate;
      }
    }
    if (!viewport) {
      return {
        linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length,
        rowCount: visibleConvLinks.length, scrollerFound: false,
      };
    }
    const scroll = { top: viewport.scrollTop, height: viewport.scrollHeight, distance: 0 };
    if (request.scroll === true) viewport.scrollTop = viewport.scrollHeight;
    return {
      linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length,
      rowCount: visibleConvLinks.length, scrollerFound: true, scroll,
    };
  }
  if (!link) {
    if (stage === "trigger") {
      const triggerState = visibleMatchingLinks.length > 1 ? "link_ambiguous" : matchingLinks.length > 0 ? "link_hidden" : "link_missing";
      return { triggerState, linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, triggerCount: 0, visibleTriggerCount: 0, menuCount: menus.length, dialogCount: dialogs.length };
    }
    return { linkCount: visibleMatchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, triggerCount: 0, menuCount: menus.length, dialogCount: dialogs.length };
  }

  const triggerSelector = 'button[aria-haspopup="menu"],[role="button"][aria-haspopup="menu"]';
  const inputSelector = 'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]),[role="textbox"]';
  let row;
  // Observing or revealing the unique link must not depend on whether its
  // hover-only menu control has already been rendered.
  if (stage !== "title" && stage !== "reveal") {
    for (let candidate = link; candidate; candidate = candidate.parentElement) {
      if (!inSidebar(candidate)) break;
      const contained = allConvLinks(candidate);
      if (candidate !== link && (contained.length !== 1 || contained[0] !== link)) break;
      if (candidate.querySelector(triggerSelector) || (stage === "editor" && candidate.querySelector(inputSelector))) {
        row = candidate;
        break;
      }
    }
    if (!row && stage !== "trigger") return { linkCount: 1, visibleLinkCount: 1, triggerCount: 0, menuCount: menus.length, dialogCount: dialogs.length };
  }

  const { currentTitle, rejection } = readLinkTitle(link);

  const deleteLabels = ["delete", "delete chat", "delete conversation", "삭제", "채팅 삭제", "대화 삭제"];
  const renameLabels = ["rename", "rename chat", "rename conversation", "이름 바꾸기", "이름 변경", "채팅 이름 바꾸기", "채팅 이름 변경", "대화 이름 바꾸기", "대화 이름 변경"];
  const renameConfirmLabels = ["rename", "save", "ok", "confirm", "이름 바꾸기", "이름 변경", "저장", "확인"];
  const deleteHeadings = [
    "delete chat?", "delete chat", "delete conversation?", "delete conversation", "delete this chat?",
    "채팅을 삭제하시겠습니까?", "채팅을 삭제할까요?", "채팅 삭제", "대화를 삭제하시겠습니까?", "대화를 삭제할까요?", "대화 삭제", "이 채팅을 삭제하시겠습니까?",
  ];

  const dialogHeading = dialog => {
    const labelledBy = dialog.getAttribute("aria-labelledby");
    const headingEl = labelledBy && document.getElementById(labelledBy);
    return norm(dialog.getAttribute("aria-label")
      || (headingEl && dialog.contains(headingEl) ? text(headingEl)
        : text(one([...dialog.querySelectorAll('h1,h2,h3,[role="heading"]')].filter(visible)))));
  };

  if (stage === "editor") {
    if (menus.length) return null;
    if (dialogs.length === 1) {
      const dialog = dialogs[0];
      // The caller accepts this editor only while its value is the exact
      // current title, which binds it to this conversation in any wording.
      const inputs = [...dialog.querySelectorAll(inputSelector)].filter(e => visible(e)
        && (e instanceof HTMLInputElement ? !e.disabled && !e.readOnly : e.getAttribute("contenteditable") !== "false" && e.getAttribute("aria-disabled") !== "true"));
      const input = one(inputs);
      const confirms = [...dialog.querySelectorAll('button,[role="button"]')].filter(e => visible(e) && renameConfirmLabels.includes(lowered(label(e))));
      const confirm = one(confirms);
      if (!input || !confirm) return { dialogCount: 1, controlCount: inputs.length };
      const value = input instanceof HTMLInputElement ? input.value : (input.innerText || input.textContent || "");
      return {
        inDialog: true,
        dialogCount: 1,
        controlCount: 1,
        value,
        maxLength: input instanceof HTMLInputElement ? input.maxLength : undefined,
        focused: document.activeElement === input || input.contains(document.activeElement),
        point: point(input),
        confirmPoint: point(confirm),
      };
    }
    if (dialogs.length > 1) return { dialogCount: dialogs.length, controlCount: 0 };
    const inputs = [...row.querySelectorAll(inputSelector)].filter(e => visible(e)
      && (e instanceof HTMLInputElement ? !e.disabled && !e.readOnly : e.getAttribute("contenteditable") !== "false" && e.getAttribute("aria-disabled") !== "true"));
    const input = one(inputs);
    if (!input) return { dialogCount: 0, controlCount: inputs.length };
    const value = input instanceof HTMLInputElement ? input.value : (input.innerText || input.textContent || "");
    return {
      inDialog: false,
      dialogCount: 0,
      controlCount: 1,
      value,
      maxLength: input instanceof HTMLInputElement ? input.maxLength : undefined,
      focused: document.activeElement === input || input.contains(document.activeElement),
      point: point(input),
    };
  }

  if (title !== undefined && currentTitle !== title) {
    return stage === "trigger"
      ? { triggerState: "title_changed", titleLength: currentTitle.length, titleRejection: "title_changed",
          linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, triggerCount: 0, visibleTriggerCount: 0, menuCount: menus.length, dialogCount: dialogs.length }
      : null;
  }
  if (stage === "title" || stage === "reveal") {
    const reason = rejection || (menus.length ? "menu_open" : dialogs.length ? "dialog_open" : undefined);
    if (reason) return { titleLength: currentTitle.length, titleRejection: reason, linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, menuCount: menus.length, dialogCount: dialogs.length };
    const entry = { title: currentTitle, linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, menuCount: menus.length, dialogCount: dialogs.length, point: point(link) };
    if (entry.point) return entry;
    // An offscreen, uniquely identified row may belong to an infinite list.
    // Do not scroll a guessed list, a missing row, or an already-visible
    // control whose hit test failed for another reason.
    const viewport = findScrollViewport(link);
    if (!viewport) return entry;
    const bounds = viewport.getBoundingClientRect();
    const top = Math.max(0, bounds.top + viewport.clientTop);
    const bottom = Math.min(innerHeight, bounds.top + viewport.clientTop + viewport.clientHeight);
    if (bottom <= top) return entry;
    const target = link.getBoundingClientRect();
    const center = target.top + target.height / 2;
    const distance = Math.max(0, top - center, center - (bottom - 1));
    if (!Number.isFinite(distance) || distance === 0) return entry;
    const scroll = { top: viewport.scrollTop, height: viewport.scrollHeight, distance };
    if (stage === "reveal") viewport.scrollTop += center - (top + bottom) / 2;
    return { ...entry, scroll };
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

  const allTriggers = [...row.querySelectorAll(triggerSelector)];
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
  if (!trigger) return { linkCount: matchingLinks.length, visibleLinkCount: visibleMatchingLinks.length, triggerCount: allTriggers.length, visibleTriggerCount: triggers.length, menuCount: menus.length, dialogCount: dialogs.length };

  const actionLabels = action === "delete" ? deleteLabels : renameLabels;
  if (stage === "menu") {
    const menu = one(menus);
    const expanded = trigger.getAttribute("aria-expanded");
    const linked = !!menu && !!((menu.id && trigger.getAttribute("aria-controls") === menu.id) || (trigger.id && menu.getAttribute("aria-labelledby") === trigger.id));
    const evidence = {
      menuCount: menus.length, triggerCount: triggers.length,
      ...(expanded === "true" || expanded === "false" ? { triggerExpanded: expanded === "true" } : {}),
      menuLinked: linked,
    };
    if (!menu || dialogs.length || expanded !== "true" || !linked) {
      return { ...evidence, itemCount: 0 };
    }
    const items = [...menu.querySelectorAll('[role="menuitem"]')].filter(e => visible(e) && actionLabels.includes(lowered(label(e))));
    const item = one(items);
    const p = item ? point(item) : undefined;
    return { ...evidence, itemCount: items.length, ...(p ? { point: p } : {}) };
  }

  if (stage !== "dialog" || action !== "delete" || menus.length) return null;
  const dialog = one(dialogs);
  if (!dialog) return { dialogCount: dialogs.length, controlCount: 0 };
  const heading = lowered(dialogHeading(dialog));
  if (!deleteHeadings.includes(heading)) return { dialogCount: 1, controlCount: 0 };
  const strongs = [...dialog.querySelectorAll("strong,b")].filter(visible);
  if (strongs.length > 0 && !strongs.some(e => text(e) === title)) return { dialogCount: 1, controlCount: 0 };
  const extraControls = [...dialog.querySelectorAll('input,select,textarea,[role="checkbox"],[role="switch"],[role="radio"],[aria-checked]')].filter(visible);
  if (extraControls.length > 0) return { dialogCount: 1, controlCount: extraControls.length };
  const confirms = [...dialog.querySelectorAll('button,[role="button"]')].filter(e => visible(e) && deleteLabels.includes(lowered(label(e))));
  const confirm = one(confirms);
  const p = confirm ? point(confirm) : undefined;
  return { dialogCount: 1, controlCount: confirms.length, ...(p ? { point: p } : {}) };
}`;

export async function observeGeminiHistoryTitle(
  surface: BrowserSurfaceLease,
  id: string,
  entrypoint: string,
  signal?: AbortSignal,
  diagnose = false,
): Promise<string | undefined> {
  const expectedOrigin = new URL(entrypoint).origin;
  const result = await surface.capability(BROWSER_PAGE_AUTOMATION)?.evaluate<unknown, GeminiHistoryProbe | null>(
    GEMINI_HISTORY_ACTION,
    { id, stage: "title", expectedOrigin },
    signal,
  );
  if (typeof result?.title === "string" && result.title.length > 0 && result.title.length <= HISTORY_TITLE_READ_LIMIT) return result.title;
  const conversationFingerprint = historyConversationFingerprint("gemini", id);
  if (diagnose) geminiDiagnostic("web_history_mutation_unproven", { action: "rename", phase: "title",
    reason_class: result?.titleRejection ?? "entry_unproven", title_length: result?.titleLength ?? result?.title?.length ?? 0,
    ...(result?.linkCount !== undefined ? { link_count: result.linkCount } : {}), ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}) });
}

export async function observeGeminiHistoryTitleProbe(
  surface: BrowserSurfaceLease,
  id: string,
  entrypoint: string,
  signal?: AbortSignal,
): Promise<GeminiHistoryTitleProbe | null | undefined> {
  const expectedOrigin = new URL(entrypoint).origin;
  return surface.capability(BROWSER_PAGE_AUTOMATION)?.evaluate<unknown, GeminiHistoryProbe | null>(
    GEMINI_HISTORY_ACTION,
    { id, stage: "title", expectedOrigin },
    signal,
  );
}

/** Single-shot, read-only sidebar prefix check reusing GEMINI_HISTORY_ACTION stage="title"
 * so natural reopen diagnostics inspect the exact same sidebar row and title as rename/cleanup. */
export async function observeGeminiHistoryPrefix(
  surface: BrowserSurfaceLease,
  id: string,
  entrypoint: string,
  signal?: AbortSignal,
): Promise<ObservedHistoryPrefix> {
  const result = await observeGeminiHistoryTitleProbe(surface, id, entrypoint, signal);
  const linkCount = typeof result?.visibleLinkCount === "number" ? result.visibleLinkCount : 0;
  if (typeof result?.title === "string" && result.title.length > 0 && result.title.length <= HISTORY_TITLE_READ_LIMIT) {
    return { state: historyPrefixState(result.title), linkCount: linkCount || 1, titleLength: result.title.length };
  }
  return { state: "unobserved", linkCount };
}

export function readableGeminiHistoryTitle(probe: GeminiHistoryTitleProbe | null | undefined): string | undefined {
  return typeof probe?.title === "string" && probe.title.length > 0 && probe.title.length <= HISTORY_TITLE_READ_LIMIT
    ? probe.title
    : undefined;
}

/** Wait via DOM mutations for a newly created Gemini sidebar row and its
 * auto-generated title to settle while the rename input fence stays intact.
 * If a provisional long or prompt-derived title remains at the deadline, return it. */
export async function waitForGeminiHistoryTitle(
  surface: BrowserSurfaceLease,
  id: string,
  entrypoint: string,
  intact: () => boolean,
  signal: AbortSignal,
  diagnose = false,
  timeoutMs = 5000,
  settle?: GeminiHistoryTitleSettleOptions,
): Promise<string | undefined> {
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  if (!page) return undefined;
  const started = Date.now();
  const conversationFingerprint = historyConversationFingerprint("gemini", id);
  const expectedOrigin = new URL(entrypoint).origin;
  const settleController = new AbortController();
  const settleTimer = setTimeout(() => settleController.abort(), timeoutMs);
  const deadline = AbortSignal.any([signal, settleController.signal]);
  let last: GeminiHistoryProbe | null | undefined;
  let waitCount = 0;
  let firstReadableTitle: string | undefined;
  let firstProvisionalKind: GeminiProvisionalTitleKind = "none";
  try {
    while (intact() && !deadline.aborted) {
      let revision: number;
      try {
        revision = await page.mutationRevision(deadline);
        last = await page.evaluate<unknown, GeminiHistoryProbe | null>(
          GEMINI_HISTORY_ACTION,
          { id, stage: "title", expectedOrigin },
          deadline,
        );
      } catch (error) {
        if (!intact() || signal.aborted || settleController.signal.aborted) break;
        throw error;
      }
      const readable = readableGeminiHistoryTitle(last);
      const provisionalKind = readable ? classifyProvisionalGeminiHistoryTitle(readable, settle) : "none";
      if (readable && firstReadableTitle === undefined) {
        firstReadableTitle = readable;
        firstProvisionalKind = provisionalKind;
      }
      const transient = readable ? provisionalKind !== "none" : !last
        || (!last.titleRejection && last.linkCount === 0)
        || last.titleRejection === "empty"
        || last.titleRejection === "default_title"
        || last.titleRejection === "too_long";
      if (!transient) {
        if (!signal.aborted && intact() && readable) {
          if (diagnose) geminiDiagnostic("web_history_title_observed", {
            action: "rename",
            settle_outcome: hasAgentHistoryPrefix(readable) ? "already_prefixed" : waitCount === 0 ? "immediate" : "settled_after_wait",
            prefix_state: historyPrefixState(readable),
            provisional_kind: firstProvisionalKind,
            title_changed_in_wait: firstReadableTitle !== undefined && firstReadableTitle !== readable,
            ...(firstReadableTitle !== undefined ? { initial_title_length: firstReadableTitle.length } : {}),
            title_length: readable.length,
            wait_count: waitCount,
            duration_ms: Date.now() - started,
            ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
          });
          return readable;
        }
        break;
      }
      waitCount++;
      try { await waitForDomMutationOrRecheck(page, revision, deadline); } catch { break; }
    }
    if (settleController.signal.aborted && !signal.aborted && intact()) {
      last = undefined;
      try {
        last = await page.evaluate<unknown, GeminiHistoryProbe | null>(
          GEMINI_HISTORY_ACTION,
          { id, stage: "title", expectedOrigin },
          signal,
        );
      } catch (error) {
        if (!signal.aborted && intact()) throw error;
      }
    }
    if (!intact()) {
      if (diagnose) geminiDiagnostic("web_history_mutation_unproven", {
        action: "rename", phase: "title", reason_class: "input_ownership_unproven",
        settle_outcome: "aborted_by_input", provisional_kind: firstProvisionalKind,
        ...(firstReadableTitle !== undefined ? { initial_title_length: firstReadableTitle.length } : {}),
        wait_count: waitCount, duration_ms: Date.now() - started,
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      return undefined;
    }
    const settled = !signal.aborted ? readableGeminiHistoryTitle(last) : undefined;
    if (settled) {
      if (diagnose) geminiDiagnostic("web_history_title_observed", {
        action: "rename",
        settle_outcome: hasAgentHistoryPrefix(settled) ? "already_prefixed" : "deadline_fallback",
        prefix_state: historyPrefixState(settled),
        provisional_kind: firstProvisionalKind !== "none" ? firstProvisionalKind : classifyProvisionalGeminiHistoryTitle(settled, settle),
        title_changed_in_wait: firstReadableTitle !== undefined && firstReadableTitle !== settled,
        ...(firstReadableTitle !== undefined ? { initial_title_length: firstReadableTitle.length } : {}),
        title_length: settled.length,
        wait_count: waitCount,
        duration_ms: Date.now() - started,
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      return settled;
    }
    if (diagnose) geminiDiagnostic("web_history_mutation_unproven", {
      action: "rename", phase: "title", reason_class: last?.titleRejection ?? "entry_unproven",
      settle_outcome: "unproven", provisional_kind: firstProvisionalKind, title_length: last?.titleLength ?? last?.title?.length ?? 0,
      ...(last?.linkCount !== undefined ? { link_count: last.linkCount } : {}), wait_count: waitCount, duration_ms: Date.now() - started,
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
    });
    return undefined;
  } finally {
    clearTimeout(settleTimer);
  }
}

export async function observeGeminiSidebarLinkCount(
  surface: BrowserSurfaceLease,
  id: string,
  entrypoint: string,
  signal?: AbortSignal,
): Promise<number | undefined> {
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  const expectedOrigin = new URL(entrypoint).origin;
  const result = await page?.evaluate<unknown, GeminiHistoryProbe | null>(
    GEMINI_HISTORY_ACTION,
    { id, stage: "sidebarPresence", expectedOrigin },
    signal,
  );
  return typeof result?.linkCount === "number" ? result.linkCount : undefined;
}

/** Locate a conversation's sidebar row for cleanup, scrolling the sidebar's
 * scrollable conversation list to load older batches when the row is not in
 * the initially rendered recent slice. */
export async function findGeminiHistoryTitleForCleanup(
  surface: BrowserSurfaceLease,
  id: string,
  entrypoint: string,
  stillCurrent: () => boolean,
  signal: AbortSignal,
  batchTimeoutMs = 3000,
): Promise<string | undefined> {
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  if (!page) return undefined;
  const expectedOrigin = new URL(entrypoint).origin;
  const conversationFingerprint = historyConversationFingerprint("gemini", id);
  const initialDeadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  let initial: GeminiHistoryProbe | null | undefined;
  while (stillCurrent() && !initialDeadline.aborted) {
    const revision = await page.mutationRevision(initialDeadline);
    initial = await page.evaluate<unknown, GeminiHistoryProbe | null>(
      GEMINI_HISTORY_ACTION,
      { id, stage: "paginate", scroll: false, expectedOrigin },
      initialDeadline,
    );
    if (initial === null) return undefined;
    const direct = readableGeminiHistoryTitle(initial);
    if (direct) return direct;
    // The list fills after the conversation itself; its first rows cannot be scrolled yet.
    if (initial?.scrollerFound) break;
    try { await waitForDomMutationOrRecheck(page, revision, initialDeadline); } catch { break; }
  }
  if ((initial?.visibleLinkCount ?? 0) > 0) return undefined;
  const initialRowCount = initial?.rowCount ?? 0;
  let finalRowCount = initialRowCount;
  let loadCount = 0;
  const report = (outcome: "found" | "end_of_list" | "no_scroller" | "deadline" | "route_mismatch") => {
    geminiDiagnostic("web_history_sidebar_scroll", {
      load_count: loadCount,
      initial_row_count: initialRowCount,
      final_row_count: finalRowCount,
      outcome,
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
    });
  };
  if (signal.aborted || !stillCurrent()) { report("deadline"); return undefined; }
  if (initialRowCount === 0) { report("no_scroller"); return undefined; }
  try {
    while (stillCurrent() && !signal.aborted) {
      let revision = await page.mutationRevision(signal);
      const step = await page.evaluate<unknown, GeminiHistoryProbe | null>(
        GEMINI_HISTORY_ACTION,
        { id, stage: "paginate", scroll: true, expectedOrigin },
        signal,
        "input",
      );
      if (step === null) { report("route_mismatch"); return undefined; }
      finalRowCount = step.rowCount ?? finalRowCount;
      const foundOnStep = readableGeminiHistoryTitle(step);
      if (foundOnStep) { report("found"); return foundOnStep; }
      if (!step.scrollerFound) { report("no_scroller"); return undefined; }
      loadCount++;
      const prevRowCount = step.rowCount ?? 0;
      const prevHeight = step.scroll?.height ?? 0;
      const batchDeadline = AbortSignal.any([signal, AbortSignal.timeout(batchTimeoutMs)]);
      let grew = false;
      while (stillCurrent() && !batchDeadline.aborted) {
        const check = await page.evaluate<unknown, GeminiHistoryProbe | null>(
          GEMINI_HISTORY_ACTION,
          { id, stage: "paginate", scroll: false, expectedOrigin },
          batchDeadline,
        );
        if (check === null) { report("route_mismatch"); return undefined; }
        finalRowCount = check.rowCount ?? finalRowCount;
        const found = readableGeminiHistoryTitle(check);
        if (found) { report("found"); return found; }
        if ((check.rowCount ?? 0) > prevRowCount || (check.scroll?.height ?? 0) > prevHeight) {
          grew = true;
          break;
        }
        try {
          await waitForDomMutationOrRecheck(page, revision, batchDeadline);
          revision = await page.mutationRevision(batchDeadline);
        } catch {
          break;
        }
      }
      if (signal.aborted || !stillCurrent()) { report("deadline"); return undefined; }
      if (!grew) { report("end_of_list"); return undefined; }
    }
    report("deadline");
    return undefined;
  } catch (error) {
    if (signal.aborted || !stillCurrent()) { report("deadline"); return undefined; }
    throw error;
  }
}

/** Navigate to a conversation by clicking its sidebar link via pointerClick (browserInput).
 * Returns false if the link is not currently reachable in the sidebar so the caller can fall back to navigate(). */
export async function clickGeminiSidebarConversation(
  surface: BrowserSurfaceLease,
  id: string,
  entrypoint: string,
  stillCurrent: () => boolean,
  signal: AbortSignal,
): Promise<boolean> {
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  if (!page || !stillCurrent() || signal.aborted) return false;
  const expectedOrigin = new URL(entrypoint).origin;
  try {
    let entry = await page.evaluate<unknown, GeminiHistoryProbe | null>(
      GEMINI_HISTORY_ACTION,
      { id, stage: "title", expectedOrigin },
      signal,
    );
    if (!entry) return false;
    if (!entry.point && entry.title && entry.scroll) {
      const title = entry.title;
      await page.evaluate<unknown, GeminiHistoryProbe | null>(
        GEMINI_HISTORY_ACTION,
        { id, stage: "reveal", title, expectedOrigin },
        signal,
        "input",
      );
      await settleHistoryAnimations(page, signal);
      entry = await page.evaluate<unknown, GeminiHistoryProbe | null>(
        GEMINI_HISTORY_ACTION,
        { id, stage: "title", title, expectedOrigin },
        signal,
      );
    }
    if (!entry?.point || !stillCurrent() || signal.aborted) return false;
    const { point, title } = entry;
    await page.pointerClick(point, signal, async () => {
      if (!stillCurrent()) return false;
      const current = await page.evaluate<unknown, GeminiHistoryProbe | null>(
        GEMINI_HISTORY_ACTION, { id, stage: "title", title, expectedOrigin }, signal,
      );
      return current?.point?.x === point.x && current.point.y === point.y && stillCurrent();
    });
    return true;
  } catch {
    return false;
  }
}

/** A slow computer needs about four seconds per step; a ready page never waits this long. */
const HISTORY_UI_TIMEOUT_MS = 15_000;

/** Execute official Gemini conversation rename or delete UI with exact-target
 * proof, revalidation before every consequential click, and content-free
 * diagnostics at each stage. Never retries a destructive click. */
export async function mutateGeminiHistory(
  surface: BrowserSurfaceLease,
  id: string,
  action: "rename" | "delete",
  title: string,
  entrypoint: string,
  prove: () => Promise<boolean>,
  signal: AbortSignal,
  ownershipDiagnostic?: () => string | undefined,
  onSaveOutcome?: (outcome: BrowserMutatingRequestOutcome) => void,
): Promise<boolean> {
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  const docLifetime = surface.capability(BROWSER_DOCUMENT_LIFETIME)?.current();
  const input = surface.capability(BROWSER_INPUT_OWNERSHIP);
  const boundary = input?.current();
  const fenced = docLifetime && boundary ? AbortSignal.any([signal, docLifetime.signal, boundary.signal]) : signal;
  const conversationFingerprint = historyConversationFingerprint("gemini", id);
  const expectedOrigin = new URL(entrypoint).origin;
  let stage: GeminiHistoryDiagnosticPhase = "trigger";
  const intact = () => (!docLifetime || !docLifetime.signal.aborted)
    && (!boundary || (boundary.available && !boundary.signal.aborted && input?.current().revision === boundary.revision))
    && !signal.aborted;
  let hoverDispatched = false;
  let triggerEvidence: GeminiHistoryProbe | null | undefined;
  let menuEvidence: GeminiHistoryProbe | null | undefined;
  let editorEvidence: ReturnType<typeof historyEditorEvidence> | undefined;
  let editorProbeEvidence: GeminiHistoryProbe | null | undefined;
  let readbackEvidence: GeminiHistoryProbe | null | undefined;
  const observe = async (phase: GeminiHistoryStage, expected: string | null, signal: AbortSignal) => {
    const value = await page!.evaluate<unknown, GeminiHistoryProbe | null>(GEMINI_HISTORY_ACTION,
      { id, action, stage: phase, ...(expected === null ? {} : { title: expected }), expectedOrigin }, signal);
    if (phase === "trigger") triggerEvidence = value;
    if (phase === "menu") menuEvidence = value;
    if (phase === "editor") { editorProbeEvidence = value; if (expected !== null) editorEvidence = historyEditorEvidence(value, expected); }
    if (phase === "title" && stage === "readback") readbackEvidence = value;
    return value;
  };
  const probe = (phase: GeminiHistoryStage, expected = title) => observe(phase, expected, fenced);
  const samePoint = (a: Point | undefined, b: Point | undefined) => !!a && !!b && a.x === b.x && a.y === b.y;
  const click = async (p: Point | undefined, recheck: () => Promise<Point | undefined>, authority = false) => {
    // A dialog in a hidden window can still be opening seconds later. A refused
    // click sent no input, so follow the same proven target to its new place.
    let target = p;
    for (let moves = 0; ; moves++) {
      if (!target || !intact()) throw Error("target_unproven");
      const aim: Point = target;
      let now: Point | undefined;
      try {
        await page!.pointerClick(aim, fenced, async () => {
          const proven = intact() && (!authority || await prove());
          now = proven && intact() ? await recheck() : undefined;
          if (samePoint(aim, now) && intact()) return true;
          geminiDiagnostic("web_history_click_refused", { action, phase: stage, proven, intact: intact(),
            target_state: now ? "moved" : "missing", ...(now ? { shift_x: now.x - aim.x, shift_y: now.y - aim.y } : {}),
            ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}) });
          return false;
        });
        return;
      } catch (error) {
        if (!(error instanceof BrowserPointerTargetChangedError) || !now || moves >= 4) throw error;
        target = now;
      }
    }
  };
  const wait = async (phase: GeminiHistoryStage, accept: (value: GeminiHistoryProbe) => boolean, expected: string | null = title, diagPhase?: GeminiHistoryDiagnosticPhase): Promise<GeminiHistoryProbe> => {
    stage = diagPhase ?? (phase === "deleteSettled" ? "delete_settled" : phase === "sidebarPresence" ? "title" : phase);
    const deadline = AbortSignal.any([fenced, AbortSignal.timeout(HISTORY_UI_TIMEOUT_MS)]);
    while (intact() && !deadline.aborted) {
      const revision = await page!.mutationRevision(deadline);
      const value = await observe(phase, expected, deadline);
      if (value && accept(value)) {
        await settleHistoryAnimations(page!, deadline);
        const settled = await observe(phase, expected, deadline);
        if (settled && accept(settled)) return settled;
        continue;
      }
      await waitForDomMutationOrRecheck(page!, revision, deadline);
    }
    throw Error("ui_unproven");
  };

  geminiDiagnostic("web_history_mutation_started", {
    action, ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
  });
  try {
    if (!page || !intact() || !await prove()) throw Error("ownership_unproven");
    // The row's menu button is usable only while the pointer is over the row.
    // The page can still be drawing over a row that is already in the list.
    let entry: GeminiHistoryProbe | null | undefined = await wait("title",
      value => value.title !== undefined && (value.title !== title || !!value.point || !!value.scroll), undefined, "trigger");
    while (entry?.title === title && !entry.point && entry.scroll) {
      stage = "reveal";
      if (!intact() || !await prove()) throw Error("ownership_unproven");
      // Re-resolve route, title, unique row and scroller *inside* the paced
      // input. The list may have changed since the read-only observation.
      const before = await page.evaluate<unknown, GeminiHistoryProbe | null>(GEMINI_HISTORY_ACTION,
        { id, action, stage: "reveal", title, expectedOrigin }, fenced, "input");
      await settleHistoryAnimations(page, fenced);
      entry = await probe("title");
      if (entry?.point) {
        if (!intact() || !await prove()) throw Error("ownership_unproven");
        entry = await probe("title");
        if (entry?.point) break;
      }
      const after = entry?.scroll;
      // A growing list can move the same row farther down after scrolling.
      // Continue only with evidence of expansion or a closer target after
      // movement; a stalled/covered/missing row must not cause blind retries.
      if (!before?.scroll || !after || !(after.height > before.scroll.height
        || (after.top !== before.scroll.top && after.distance < before.scroll.distance))) break;
    }
    if (!entry?.point) throw Error("entry_unproven");
    await page.pointerMove(entry.point, fenced);
    hoverDispatched = true;
    const trigger = await wait("trigger", value => !!value.point);
    geminiDiagnostic("web_history_target_matched", {
      action,
      matched: Boolean(trigger?.point),
      link_count: trigger?.linkCount ?? 0,
      trigger_count: trigger?.visibleTriggerCount ?? trigger?.triggerCount ?? 0,
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
    });
    await click(trigger?.point, async () => (await probe("trigger"))?.point);

    const menu = await wait("menu", value => !!value.point);
    geminiDiagnostic("web_history_menu_opened", {
      action,
      menu_count: menu.menuCount ?? 0,
      item_count: menu.itemCount ?? 0,
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
    });
    // Opening the editor or dialog changes nothing; ownership is proven again
    // right before the rename is submitted or the deletion confirmed.
    await click(menu.point, async () => (await probe("menu"))?.point);

    if (action === "rename") {
      const editor = await wait("editor", value => historyEditorMatches(value.value, title) && Boolean(value.point));
      geminiDiagnostic("web_history_confirm_ready", {
        action,
        dialog_count: editor.dialogCount ?? 0,
        control_count: editor.controlCount ?? 0,
        editor_mode: editor.inDialog ? "dialog" : "inline",
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      if (!editor.focused) {
        await click(editor.point, async () => {
          const current = await probe("editor");
          return current && current.value === editor.value ? current.point : undefined;
        });
      }
      let current = await probe("editor");
      if (!intact() || !current || current.value === undefined || current.value !== editor.value || !current.focused) throw Error("editor_changed");
      if (hasAgentHistoryPrefix(current.value)) {
        geminiDiagnostic("web_history_rename_skipped", {
          action: "rename", phase: "editor", skip_reason: "already_prefixed", prefix_state: "present",
          editor_mode: current.inDialog ? "dialog" : "inline", title_length: current.value.length,
          ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
        });
        onSaveOutcome?.("confirmed");
        return true;
      }
      const renamed = agentHistoryTitle(current.value, current.maxLength, { truncateToMaxLength: true });
      const truncated = current.maxLength !== undefined && current.maxLength >= 0 && (AGENT_HISTORY_PREFIX.length + current.value.length) > current.maxLength;
      if (!renamed) throw Error("title_limit");
      if (!await prove() || !intact()) throw Error("ownership_unproven");
      await prependFocusedHistoryTitle(page, renamed, fenced, {
        source: GEMINI_HISTORY_ACTION, request: { id, action, stage: "editor", title, expectedOrigin }, value: current.value!,
        allowTruncate: true,
      });
      // The dialog enables its confirm button only after it sees the new value.
      current = await wait("editor", value => value.value === renamed && value.focused === true && (!value.inDialog || Boolean(value.confirmPoint)), renamed);
      if (!intact() || !await prove()) throw Error("ownership_changed");
      geminiDiagnostic("web_history_confirm_dispatched", {
        action,
        editor_mode: current.inDialog ? "dialog" : "inline",
        title_length: title.length,
        renamed_length: renamed.length,
        truncated,
        ...(current.maxLength !== undefined ? { editor_max_length: current.maxLength } : {}),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      const netObserver = surface.capability(BROWSER_MUTATING_NETWORK_OBSERVER);
      const saveMark = netObserver?.mark();
      if (current.inDialog) {
        await click(current.confirmPoint, async () => {
          const next = await probe("editor", renamed);
          return next?.value === renamed ? next.confirmPoint : undefined;
        }, true);
      } else {
        const next = await probe("editor", renamed);
        if (!intact() || next?.value !== renamed || !next.focused) throw Error("editor_changed");
        await page.pressKey("Enter", fenced, async () => {
          const editor = intact() && await prove() ? await probe("editor", renamed) : undefined;
          return intact() && editor?.value === renamed && editor.focused === true && !editor.inDialog;
        });
      }
      const normalizedRenamed = renamed.normalize("NFKC").replace(/\s+/g, " ").trim();
      await wait("title", value => value.title === normalizedRenamed, null, "readback");
      const saveResult = netObserver && saveMark !== undefined
        ? await netObserver.waitForSaveOutcome(saveMark, expectedOrigin, 5000, fenced)
        : { outcome: "unknown" as const, durationMs: 0 };
      onSaveOutcome?.(saveResult.outcome);
      const editorMode = current.inDialog ? "dialog" : "inline";
      geminiDiagnostic("web_history_mutation_verified", {
        action,
        verified: saveResult.outcome === "confirmed",
        verification_scope: "immediate_dom_readback",
        save_outcome: saveResult.outcome,
        prefix_state: "present",
        editor_mode: editorMode,
        title_length: title.length,
        renamed_length: renamed.length,
        truncated,
        ...(current.maxLength !== undefined ? { editor_max_length: current.maxLength } : {}),
        ...(saveResult.httpStatus !== undefined ? { http_status: saveResult.httpStatus } : {}),
        ...(saveResult.routeFingerprint ? { route_fingerprint: saveResult.routeFingerprint } : {}),
        ...(saveResult.failureClass ? { failure_class: saveResult.failureClass } : {}),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      return true;
    }

    const dialog = await wait("dialog", value => !!value.point);
    geminiDiagnostic("web_history_confirm_ready", {
      action,
      dialog_count: dialog.dialogCount ?? 0,
      control_count: dialog.controlCount ?? 0,
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
    });
    geminiDiagnostic("web_history_confirm_dispatched", {
      action, ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
    });
    await click(dialog.point, async () => (await probe("dialog"))?.point, true);
    let settled = false;
    try {
      await wait("deleteSettled", value => value.settled === true);
      settled = true;
    } catch { /* Never repeat Delete; absence is proven by fresh navigation. */ }
    // A dialog that is still open tells a missed click from a slow deletion.
    const dialogCount = settled ? 0 : (await probe("deleteSettled").catch(() => undefined))?.dialogCount;
    geminiDiagnostic("web_history_mutation_verified", {
      action, verified: settled, verification_scope: "delete_settled_dom",
      ...(dialogCount !== undefined ? { dialog_count: dialogCount } : {}),
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
    });
    return true;
  } catch (error) {
    const reasonClass = historyFailureCode(error);
    const ownershipReason = ownershipDiagnostic?.();
    const phase = stage as GeminiHistoryDiagnosticPhase;
    geminiDiagnostic("web_history_mutation_unproven", {
      action,
      phase,
      reason_class: reasonClass,
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      ...(ownershipReason ? { ownership_reason: ownershipReason } : {}),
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
      ...(phase === "menu" ? {
        menu_probe_available: !!menuEvidence,
        ...(menuEvidence?.menuCount !== undefined ? { menu_count: menuEvidence.menuCount } : {}),
        ...(menuEvidence?.triggerCount !== undefined ? { trigger_count: menuEvidence.triggerCount } : {}),
        ...(menuEvidence?.triggerExpanded !== undefined ? { trigger_expanded: menuEvidence.triggerExpanded } : {}),
        ...(menuEvidence?.menuLinked !== undefined ? { menu_linked: menuEvidence.menuLinked } : {}),
        ...(menuEvidence?.itemCount !== undefined ? { item_count: menuEvidence.itemCount, item_hittable: !!menuEvidence.point } : {}),
      } : {}),
      ...(phase === "editor" ? {
        ...(editorProbeEvidence?.inDialog !== undefined ? { editor_mode: editorProbeEvidence.inDialog ? "dialog" : "inline" } : {}),
        ...(editorProbeEvidence?.dialogCount !== undefined ? { dialog_count: editorProbeEvidence.dialogCount } : {}),
        ...(editorProbeEvidence?.controlCount !== undefined ? { control_count: editorProbeEvidence.controlCount } : {}),
        ...(editorProbeEvidence?.inDialog ? { confirm_hittable: !!editorProbeEvidence.confirmPoint } : {}),
        ...(editorEvidence ?? {}),
      } : {}),
      ...(phase === "readback" ? {
        verification_scope: "immediate_dom_readback",
        prefix_state: historyPrefixState(readbackEvidence?.title),
        title_length: readbackEvidence?.titleLength ?? readbackEvidence?.title?.length ?? 0,
        ...(readbackEvidence?.linkCount !== undefined ? { link_count: readbackEvidence.linkCount } : {}),
        ...(readbackEvidence?.menuCount !== undefined ? { menu_count: readbackEvidence.menuCount } : {}),
        ...(readbackEvidence?.dialogCount !== undefined ? { dialog_count: readbackEvidence.dialogCount } : {}),
      } : {}),
    });
    if (action === "delete") {
      try { geminiDiagnostic("web_history_structure", await describeHistoryEntry(surface, id, signal, title)); } catch { /* diagnostic only */ }
    }
    return false;
  }
}
