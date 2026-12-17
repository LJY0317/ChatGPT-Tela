import { createHash } from "node:crypto";
import {
  BROWSER_DOCUMENT_LIFETIME,
  BROWSER_INPUT_OWNERSHIP,
  BROWSER_PAGE_AUTOMATION,
  waitForDomMutationOrRecheck,
  type BrowserSurfaceLease,
} from "@tela/browser-host";
import { AGENT_HISTORY_PREFIX, agentHistoryTitle, hasAgentHistoryPrefix, describeHistoryEntry, HISTORY_TITLE_READ_LIMIT, historyEditorEvidence, historyEditorMatches, historyFailureCode, prependFocusedHistoryTitle, settleHistoryAnimations } from "@tela/chatgpt";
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

function isProvisionalGeminiHistoryTitle(title: string, settle?: GeminiHistoryTitleSettleOptions): boolean {
  if (hasAgentHistoryPrefix(title)) return false;
  if (AGENT_HISTORY_PREFIX.length + title.length > GEMINI_OBSERVED_EDITOR_MAX_LENGTH) return true;
  const prompt = settle?.prompt;
  if (!prompt) return false;
  const compactTitle = compactTitleText(title);
  if (!compactTitle) return false;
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
      return true;
    }
    if (hasEllipsis && stripped.length > 0 && compactPrompt.startsWith(stripped)) {
      return true;
    }
  }
  return false;
}

type Point = { readonly x: number; readonly y: number };
type GeminiHistoryStage = "title" | "reveal" | "trigger" | "menu" | "editor" | "dialog" | "deleteSettled" | "sidebarPresence";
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
  readonly triggerCount?: number;
  readonly menuCount?: number;
  readonly itemCount?: number;
  readonly dialogCount?: number;
  readonly controlCount?: number;
  readonly scroll?: HistoryScroll;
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
// revalidation are read-only. Every action is scoped to the exact
// canonical conversation route, its unique sidebar row, its ARIA-linked menu,
// and the newly opened confirmation dialog or rename editor.
// Unrecognized localizations, controls, and ambiguous targets fail closed.
const GEMINI_HISTORY_ACTION = String.raw`function (request) {
  const { id, stage, action, title, expectedOrigin } = request;
  if (location.origin !== expectedOrigin) return null;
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

  if (stage === "sidebarPresence") {
    return { linkCount: matchingLinks.filter(visible).length };
  }
  if (stage === "deleteSettled") {
    const onLanding = /^\/(?:app|task|tasks)?\/?$/.test(location.pathname) && !currentConvId;
    return { settled: !dialogs.length && (onLanding || (currentConvId === id && !matchingLinks.filter(visible).length)) };
  }
  if (currentConvId !== id) return null;

  const visibleMatchingLinks = matchingLinks.filter(visible);
  const link = one(visibleMatchingLinks);
  if (!link) return { linkCount: visibleMatchingLinks.length, triggerCount: 0 };

  const triggerSelector = 'button[aria-haspopup="menu"],[role="button"][aria-haspopup="menu"]';
  const inputSelector = 'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]),[role="textbox"]';
  let row;
  // Observing or revealing the unique link must not depend on whether its
  // hover-only menu control has already been rendered.
  if (stage !== "title" && stage !== "reveal") {
    for (let candidate = link; candidate; candidate = candidate.parentElement) {
      if (!inSidebar(candidate)) return null;
      const contained = allConvLinks(candidate);
      if (candidate !== link && (contained.length !== 1 || contained[0] !== link)) return null;
      if (candidate.querySelector(triggerSelector) || (stage === "editor" && candidate.querySelector(inputSelector))) {
        row = candidate;
        break;
      }
    }
    if (!row) return { linkCount: 1, triggerCount: 0 };
  }

  const linkClone = link.cloneNode(true);
  for (const btn of [...linkClone.querySelectorAll('button,[role="button"]')]) btn.remove();
  const currentTitle = norm(linkClone.textContent || "");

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

  const rejection = !currentTitle ? "empty" : currentTitle.length > ${HISTORY_TITLE_READ_LIMIT} ? "too_long"
    : ["new chat", "새 채팅", "gemini"].includes(lowered(currentTitle)) ? "default_title" : undefined;
  if (title !== undefined && currentTitle !== title) return null;
  if (stage === "title" || stage === "reveal") {
    const reason = rejection || (menus.length ? "menu_open" : dialogs.length ? "dialog_open" : undefined);
    if (reason) return { titleLength: currentTitle.length, titleRejection: reason };
    const entry = { title: currentTitle, linkCount: 1, point: point(link) };
    if (entry.point || title === undefined) return entry;
    // An offscreen, uniquely identified row may belong to an infinite list.
    // Do not scroll a guessed list, a missing row, or an already-visible
    // control whose hit test failed for another reason.
    let viewport;
    for (let ancestor = link.parentElement; ancestor && ancestor !== document.body && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
      if (ancestor.clientHeight > 0 && ancestor.scrollHeight > ancestor.clientHeight
        && /^(auto|scroll|overlay)$/.test(getComputedStyle(ancestor).overflowY)) {
        viewport = ancestor;
        break;
      }
    }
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
  if (rejection) return null;

  const triggers = [...row.querySelectorAll(triggerSelector)].filter(visible);
  const trigger = one(triggers);
  if (stage === "trigger") {
    const p = !menus.length && !dialogs.length && trigger ? point(trigger) : undefined;
    return { linkCount: 1, triggerCount: triggers.length, ...(p ? { point: p } : {}) };
  }
  if (!trigger) return { linkCount: 1, triggerCount: triggers.length };

  const actionLabels = action === "delete" ? deleteLabels : renameLabels;
  if (stage === "menu") {
    const menu = one(menus);
    if (!menu || dialogs.length || trigger.getAttribute("aria-expanded") !== "true"
      || !((menu.id && trigger.getAttribute("aria-controls") === menu.id) || (trigger.id && menu.getAttribute("aria-labelledby") === trigger.id))) {
      return { menuCount: menus.length, itemCount: 0 };
    }
    const items = [...menu.querySelectorAll('[role="menuitem"]')].filter(e => visible(e) && actionLabels.includes(lowered(label(e))));
    const item = one(items);
    const p = item ? point(item) : undefined;
    return { menuCount: 1, itemCount: items.length, ...(p ? { point: p } : {}) };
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
  if (diagnose) geminiDiagnostic("web_history_mutation_unproven", { action: "rename", phase: "title",
    reason_class: result?.titleRejection ?? "entry_unproven", title_length: result?.titleLength ?? result?.title?.length ?? 0 });
}

function readableGeminiHistoryTitle(probe: GeminiHistoryProbe | null | undefined): string | undefined {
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
  const expectedOrigin = new URL(entrypoint).origin;
  const settleController = new AbortController();
  const settleTimer = setTimeout(() => settleController.abort(), timeoutMs);
  const deadline = AbortSignal.any([signal, settleController.signal]);
  let last: GeminiHistoryProbe | null | undefined;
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
      const transient = readable ? isProvisionalGeminiHistoryTitle(readable, settle) : !last
        || (!last.titleRejection && last.linkCount === 0)
        || last.titleRejection === "empty"
        || last.titleRejection === "default_title"
        || last.titleRejection === "too_long";
      if (!transient) {
        if (!signal.aborted && intact() && readable) return readable;
        break;
      }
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
      if (diagnose) geminiDiagnostic("web_history_mutation_unproven", { action: "rename", phase: "title", reason_class: "input_ownership_unproven" });
      return undefined;
    }
    const settled = !signal.aborted ? readableGeminiHistoryTitle(last) : undefined;
    if (settled) return settled;
    if (diagnose) geminiDiagnostic("web_history_mutation_unproven", { action: "rename", phase: "title",
      reason_class: last?.titleRejection ?? "entry_unproven", title_length: last?.titleLength ?? last?.title?.length ?? 0 });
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
): Promise<boolean> {
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  const docLifetime = surface.capability(BROWSER_DOCUMENT_LIFETIME)?.current();
  const input = surface.capability(BROWSER_INPUT_OWNERSHIP);
  const boundary = input?.current();
  const fenced = docLifetime && boundary ? AbortSignal.any([signal, docLifetime.signal, boundary.signal]) : signal;
  const expectedOrigin = new URL(entrypoint).origin;
  let stage: GeminiHistoryStage = "trigger";
  const intact = () => (!docLifetime || !docLifetime.signal.aborted)
    && (!boundary || (boundary.available && !boundary.signal.aborted && input?.current().revision === boundary.revision))
    && !signal.aborted;
  let editorEvidence: ReturnType<typeof historyEditorEvidence> | undefined;
  const observe = async (phase: GeminiHistoryStage, expected: string | null, signal: AbortSignal) => {
    const value = await page!.evaluate<unknown, GeminiHistoryProbe | null>(GEMINI_HISTORY_ACTION,
      { id, action, stage: phase, ...(expected === null ? {} : { title: expected }), expectedOrigin }, signal);
    if (phase === "editor" && expected !== null) editorEvidence = historyEditorEvidence(value, expected);
    return value;
  };
  const probe = (phase: GeminiHistoryStage, expected = title) => observe(phase, expected, fenced);
  const samePoint = (a: Point | undefined, b: Point | undefined) => !!a && !!b && a.x === b.x && a.y === b.y;
  const click = async (p: Point | undefined, recheck: () => Promise<Point | undefined>, authority = false) => {
    if (!p || !intact()) throw Error("target_unproven");
    await page!.pointerClick(p, fenced, async () => {
      const proven = intact() && (!authority || await prove());
      const now = proven && intact() ? await recheck() : undefined;
      if (samePoint(p, now) && intact()) return true;
      geminiDiagnostic("web_history_click_refused", { action, phase: stage, proven, intact: intact(),
        target_state: now ? "moved" : "missing", ...(now ? { shift_x: now.x - p.x, shift_y: now.y - p.y } : {}) });
      return false;
    });
  };
  const wait = async (phase: GeminiHistoryStage, accept: (value: GeminiHistoryProbe) => boolean, expected: string | null = title): Promise<GeminiHistoryProbe> => {
    stage = phase;
    const deadline = AbortSignal.any([fenced, AbortSignal.timeout(5000)]);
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

  geminiDiagnostic("web_history_mutation_started", { action });
  try {
    if (!page || !intact() || !await prove()) throw Error("ownership_unproven");
    // The row's menu button is usable only while the pointer is over the row.
    let entry = await probe("title");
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
    const trigger = await wait("trigger", value => !!value.point);
    geminiDiagnostic("web_history_target_matched", {
      action,
      matched: Boolean(trigger?.point),
      link_count: trigger?.linkCount ?? 0,
      trigger_count: trigger?.triggerCount ?? 0,
    });
    await click(trigger?.point, async () => (await probe("trigger"))?.point);

    const menu = await wait("menu", value => !!value.point);
    geminiDiagnostic("web_history_menu_opened", {
      action,
      menu_count: menu.menuCount ?? 0,
      item_count: menu.itemCount ?? 0,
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
      });
      if (!editor.focused) {
        await click(editor.point, async () => {
          const current = await probe("editor");
          return current && current.value === editor.value ? current.point : undefined;
        });
      }
      let current = await probe("editor");
      if (!intact() || !current || current.value === undefined || current.value !== editor.value || !current.focused) throw Error("editor_changed");
      if (hasAgentHistoryPrefix(current.value)) return true;
      const renamed = agentHistoryTitle(current.value, current.maxLength, { truncateToMaxLength: true });
      if (!renamed) throw Error("title_limit");
      if (!await prove() || !intact()) throw Error("ownership_unproven");
      await prependFocusedHistoryTitle(page, renamed, fenced, {
        source: GEMINI_HISTORY_ACTION, request: { id, action, stage: "editor", title, expectedOrigin }, value: current.value!,
        allowTruncate: true,
      });
      // The dialog enables its confirm button only after it sees the new value.
      current = await wait("editor", value => value.value === renamed && value.focused === true && (!value.inDialog || Boolean(value.confirmPoint)), renamed);
      if (!intact() || !await prove()) throw Error("ownership_changed");
      geminiDiagnostic("web_history_confirm_dispatched", { action });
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
      await wait("title", value => value.title === renamed.normalize("NFKC").replace(/\s+/g, " ").trim(), null);
      geminiDiagnostic("web_history_mutation_verified", { action, verified: true });
      return true;
    }

    const dialog = await wait("dialog", value => !!value.point);
    geminiDiagnostic("web_history_confirm_ready", {
      action,
      dialog_count: dialog.dialogCount ?? 0,
      control_count: dialog.controlCount ?? 0,
    });
    geminiDiagnostic("web_history_confirm_dispatched", { action });
    await click(dialog.point, async () => (await probe("dialog"))?.point, true);
    let settled = false;
    try {
      await wait("deleteSettled", value => value.settled === true);
      settled = true;
    } catch { /* Never repeat Delete; absence is proven by fresh navigation. */ }
    geminiDiagnostic("web_history_mutation_verified", { action, verified: settled });
    return true;
  } catch (error) {
    geminiDiagnostic("web_history_mutation_unproven", {
      action,
      phase: stage,
      reason_class: historyFailureCode(error),
      ...((stage as GeminiHistoryStage) === "editor" && editorEvidence ? editorEvidence : {}),
    });
    if (action === "delete") {
      try { geminiDiagnostic("web_history_structure", await describeHistoryEntry(surface, id, signal, title)); } catch { /* diagnostic only */ }
    }
    return false;
  }
}
