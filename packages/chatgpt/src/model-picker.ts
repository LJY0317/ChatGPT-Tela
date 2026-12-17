import { clickRevalidatedPointer, ownedPointerPoint, type OwnedPointerPoint } from "./pointer-target";
import { createHash } from "node:crypto";
import {
  BROWSER_DOCUMENT_LIFETIME, BrowserPointerTargetChangedError,
  type BrowserSurfaceLease,
} from "@tela/browser-host";
import { diagnosticFingerprint, emitDiagnosticEvent } from "@tela/core";
import { runModelPickerOperation, type ModelPickerDiagnostics } from "./model-picker-diagnostics";
import { CHATGPT_CURRENT_COMPOSER_SELECTOR } from "./dom-driver";

export const CHATGPT_WEB_MODEL_PREFIX = "chatgpt-tela-web/family/";
export const CHATGPT_WEB_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ChatGptWebEffort = typeof CHATGPT_WEB_EFFORTS[number];

export interface ChatGptWebModelFamily {
  readonly key: string;
  readonly label: string;
  readonly availableEfforts: readonly ChatGptWebEffort[];
}

/** A proven picker inventory mismatch, not an unknown UI/transport failure. */
export class ChatGptWebModelUnavailableError extends Error {
  readonly code = "tela_web_model_unavailable";
  constructor(readonly unavailable: "family" | "effort" = "family") {
    super("The requested Web model or reasoning level is unavailable. Choose another option.");
    this.name = "ChatGptWebModelUnavailableError";
  }
}

/**
 * The profile composer was visible, but there was no model selector in its
 * owned form. This does not prove a login failure or a different model.
 * Only disposable, non-submitting Web preparation may retry this fault.
 */
export class ChatGptWebModelPickerControlUnavailableError extends Error {
  readonly code = "tela_web_model_picker_control_unavailable";
  constructor() {
    super("ChatGPT Web model picker control was not ready");
    this.name = "ChatGptWebModelPickerControlUnavailableError";
  }
}

export function chatGptWebFamilyKey(label: string): string {
  const normalized = label.normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
  if (!normalized) throw new Error("ChatGPT model family label must be non-empty");
  // Preserve the established Latest identifier across the observed picker locales.
  // The same numbered family can be rendered as "GPT-6.2" or just "6.2".
  // Do not equate the floating Latest alias with a fixed numbered family.
  const numbered = /^(?:gpt[ -]*)?(\d+(?:\.\d+)*)$/.exec(normalized);
  const identity = normalized === "최신" ? "latest" : numbered ? `gpt-${numbered[1]}` : normalized;
  return createHash("sha256").update("chatgpt-tela-web-family-v1\0").update(identity).digest("hex").slice(0, 20);
}

export function chatGptWebModelId(familyKey: string): string {
  if (!/^[a-f0-9]{20}$/.test(familyKey)) throw new Error("ChatGPT Web family key is invalid");
  return `${CHATGPT_WEB_MODEL_PREFIX}${familyKey}`;
}

export function parseChatGptWebModelId(value: string): { readonly familyKey: string } | undefined {
  if (!value.startsWith(CHATGPT_WEB_MODEL_PREFIX)) return undefined;
  const familyKey = value.slice(CHATGPT_WEB_MODEL_PREFIX.length);
  if (!/^[a-f0-9]{20}$/.test(familyKey)) throw new Error("ChatGPT Web model id is malformed");
  return Object.freeze({ familyKey });
}

export const CHATGPT_MODEL_CONTROL_SELECTOR = [
  'button[aria-haspopup="menu"][data-codex-intelligence-trigger="true"][data-composer-navigation-target="reasoning"]',
  'button[aria-haspopup="menu"][data-selected-reasoning-effort]',
  'button[aria-haspopup="menu"][data-tone="neutral"]',
  'button[data-testid="model-switcher-dropdown-button"][aria-haspopup="menu"]',
  'button[data-codex-intelligence-trigger="true"][data-composer-navigation-target="reasoning"][aria-haspopup="menu"]',
].join(", ");

interface PickerPoint { readonly x: number; readonly y: number }
interface PickerFamilyRow {
  readonly label: string;
  readonly text?: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly point?: PickerPoint;
}
interface PickerSlider {
  readonly min: number;
  readonly max: number;
  readonly value: number;
  readonly power: boolean;
  readonly currentLabel?: string;
  readonly ticks: readonly {
    readonly label?: string;
    readonly locked: boolean | null;
    readonly selected: boolean;
    readonly point?: PickerPoint;
  }[];
}
interface PickerSnapshot {
  readonly url?: string;
  readonly diagnostic?: Readonly<Record<string, number | boolean>>;
  readonly structure?: {
    readonly composerCount: number;
    readonly composerFormPresent: boolean;
    readonly globalControlCount: number;
    readonly formButtonCount: number;
  };
  readonly controlCount: number;
  readonly controlOpen: boolean;
  readonly controlPoint?: PickerPoint;
  readonly menuCount: number;
  readonly view?: "simple" | "advanced" | "legacy";
  /** Visible view toggle, in either direction (family list <-> reasoning panel). */
  readonly advancedPoint?: PickerPoint;
  readonly families: readonly PickerFamilyRow[];
  readonly slider?: PickerSlider;
}

const OBSERVE_MODEL_PICKER = String.raw`function () {
  const marker = "chatgpt-tela-model-picker-observe-v1"; void marker;
  const visible = element => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && element.getClientRects().length > 0;
  };
  const point = element => {
    if (!(element instanceof HTMLElement) || !visible(element)) return undefined;
    const rect = element.getBoundingClientRect();
    if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return undefined;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const normalize = value => String(value || "").replace(/\s+/g, " ").trim();
  const composers = [...document.querySelectorAll(${JSON.stringify(CHATGPT_CURRENT_COMPOSER_SELECTOR)})].filter(visible);
  const composer = composers.length === 1 ? composers[0] : undefined;
  const form = composer?.closest("form[data-chatgpt-composer], form");
  const controls = form ? [...form.querySelectorAll(${JSON.stringify(CHATGPT_MODEL_CONTROL_SELECTOR)})].filter(visible) : [];
  const control = controls.length === 1 ? controls[0] : undefined;
  const controlOpen = Boolean(control && (control.getAttribute("aria-expanded") === "true" || control.getAttribute("data-state") === "open"));
  let menu;
  if (control) {
    const ownedId = control.getAttribute("aria-controls");
    if (ownedId) menu = document.getElementById(ownedId) || undefined;
  }
  if (!menu) {
    const candidates = [...document.querySelectorAll(
      '[data-testid="composer-intelligence-picker-content"], [role="menu"], [role="group"]'
    )].filter(element => visible(element) && (
      element.querySelector('[role="menuitemradio"]') || element.querySelector('[role="slider"][aria-valuemin][aria-valuemax][aria-valuenow]')
    ));
    if (candidates.length === 1) menu = candidates[0];
  }
  // The owned control proves open/closed state. Presentation opacity can lag on
  // background Electron surfaces even while family rows and effort controls exist.
  const menuCount = menu && controlOpen && menu.getClientRects().length > 0 ? 1 : 0;
  const powerView = menu?.querySelector('[data-model-picker-view]');
  const rawView = powerView?.getAttribute('data-model-picker-view');
  const view = rawView === "simple" || rawView === "advanced" ? rawView : (menu ? "legacy" : undefined);
  // aria-hidden is optional: absence means exposed, not hidden. Require a unique visible toggle.
  const advancedTriggers = powerView ? [...powerView.querySelectorAll('[data-model-picker-view-toggle="true"]')]
    .filter(element => visible(element) && element.getAttribute("aria-hidden") !== "true"
      && element.getAttribute("aria-disabled") !== "true") : [];
  const advancedTrigger = advancedTriggers.length === 1 ? advancedTriggers[0] : undefined;
  const rows = menu ? [...menu.querySelectorAll('[role="menuitemradio"]')] : [];
  const families = rows.map(row => {
    const structured = row.querySelector('[data-menu-row-content="true"]');
    const primary = structured?.querySelector("span");
    const label = normalize(primary?.textContent || row.querySelector("span")?.textContent || row.textContent);
    return {
      label,
      text: normalize(row.textContent).slice(0, 120),
      checked: row.getAttribute("aria-checked") === "true",
      disabled: row.getAttribute("aria-disabled") === "true" || row.hasAttribute("disabled")
        || row.hasAttribute("data-disabled") || Boolean(row.closest("[inert]")),
      point: point(row),
    };
  }).filter(row => row.label);
  const sliders = menu ? [...menu.querySelectorAll('[role="slider"][aria-valuemin][aria-valuemax][aria-valuenow]')] : [];
  const slider = sliders.at(-1);
  let sliderState;
  if (slider) {
    const min = Number(slider.getAttribute("aria-valuemin"));
    const max = Number(slider.getAttribute("aria-valuemax"));
    const value = Number(slider.getAttribute("aria-valuenow"));
    const owner = slider.closest('[data-model-reasoning-effort-slider], [data-model-picker-power-slider], [role="menuitem"]');
    // Interactivity follows the slider's own ARIA state, not a container
    // attribute: ChatGPT stopped exposing aria-disabled="false" on 2026-12-11.
    const power = Boolean(owner) && slider.getAttribute("aria-disabled") !== "true"
      && !slider.hasAttribute("data-disabled") && !slider.closest('[inert], [aria-disabled="true"]');
    const ownerKind = !owner ? "none" : owner.hasAttribute('data-model-picker-power-slider') ? "power"
      : owner.hasAttribute('data-model-reasoning-effort-slider') ? "effort" : "menuitem";
    const ticks = owner ? [...owner.querySelectorAll('[data-selected]')].map(tick => ({
      label: normalize(tick.getAttribute("aria-label") || tick.textContent || "").slice(0, 40),
      locked: tick.getAttribute("data-locked") === "true" ? true
        : tick.getAttribute("data-locked") === "false" ? false : null,
      selected: tick.getAttribute("data-selected") === "true",
      point: point(tick),
    })) : [];
    // Power menus can expose the active level only in the slider announcement.
    const currentLabel = slider.getAttribute("aria-valuetext") || (menu.innerText || "").split(/\n/)
      .map(line => line.split(/[,›]/)[0].trim())
      .find(line => /^(?:(?:GPT[- ]?)?\d+(?:\.\d+)*\s+)?(?:Low|Medium|High|Extra High|Pro|Max)$/i.test(line));
    const controlLabel = normalize(control?.textContent || "");
    sliderState = { min, max, value, power, ownerKind, ticks,
      currentLabel: currentLabel || ticks[value - min]?.label || controlLabel };
  }
  let diagnostic = { probe_available: false };
  try {
    // Diagnose a missing selector without changing the visibility/ownership proof.
    // Mutually exclusive rejection counts avoid exporting DOM attributes or text.
    const rawGlobal = controls.length === 0 ? [...document.querySelectorAll(${JSON.stringify(CHATGPT_MODEL_CONTROL_SELECTOR)})] : [];
    const rawForm = controls.length === 0 && form ? [...form.querySelectorAll(${JSON.stringify(CHATGPT_MODEL_CONTROL_SELECTOR)})] : [];
    const rejected = elements => {
      const counts = { non_element: 0, display: 0, visibility: 0, opacity: 0, geometry: 0 };
      for (const element of elements) {
        if (!(element instanceof HTMLElement)) { counts.non_element++; continue; }
        const style = getComputedStyle(element);
        if (style.display === 'none') counts.display++;
        else if (style.visibility === 'hidden') counts.visibility++;
        else if (style.opacity === '0') counts.opacity++;
        else if (element.getClientRects().length === 0) counts.geometry++;
      }
      return counts;
    };
    const globalExcluded = rejected(rawGlobal);
    const formExcluded = rejected(rawForm);
    const genericCandidates = controls.length === 0 && form
      ? [...form.querySelectorAll('button[aria-haspopup="menu"], button[data-testid*="model"], button[data-composer-navigation-target="reasoning"]')] : [];
    const linkedId = control?.getAttribute('aria-controls');
    const rect = menu?.getBoundingClientRect();
    const target = point(control);
    const hit = target ? document.elementFromPoint(target.x, target.y) : undefined;
    diagnostic = {
      probe_available: true,
      ...(controls.length === 0 ? { raw_global_control_count: rawGlobal.length,
      raw_form_control_count: rawForm.length,
      global_excluded_display: globalExcluded.display,
      global_excluded_visibility: globalExcluded.visibility,
      global_excluded_opacity: globalExcluded.opacity,
      global_excluded_geometry: globalExcluded.geometry,
      global_excluded_non_element: globalExcluded.non_element,
      form_excluded_display: formExcluded.display,
      form_excluded_visibility: formExcluded.visibility,
      form_excluded_opacity: formExcluded.opacity,
      form_excluded_geometry: formExcluded.geometry,
      form_excluded_non_element: formExcluded.non_element,
      generic_form_menu_candidate_count: genericCandidates.length } : {}),
      document_hidden: document.hidden,
      document_focused: document.hasFocus(),
      document_loading: document.readyState === 'loading',
      document_complete: document.readyState === 'complete',
      control_disabled: Boolean(control && (control.disabled || control.getAttribute('aria-disabled') === 'true')),
      control_focused: Boolean(control && (control === document.activeElement || control.contains(document.activeElement))),
      control_hit_proven: Boolean(control && hit && (hit === control || control.contains(hit))),
      linked_menu_present: Boolean(linkedId && document.getElementById(linkedId)),
      linked_menu_visible: Boolean(linkedId && visible(document.getElementById(linkedId))),
      visible_menu_count: [...document.querySelectorAll('[role="menu"]')].filter(visible).length,
      visible_radio_count: [...document.querySelectorAll('[role="menuitemradio"]')].filter(visible).length,
      menu_in_form: Boolean(menu && form?.contains(menu)),
      menu_connected: Boolean(menu?.isConnected),
      menu_focused: Boolean(menu && menu.contains(document.activeElement)),
      menu_width: rect ? Math.round(rect.width) : 0,
      menu_height: rect ? Math.round(rect.height) : 0,
      radio_row_count: rows.length,
      hidden_radio_count: rows.filter(row => !visible(row)).length,
      unlabelled_radio_count: rows.length - families.length,
      slider_count: sliders.length,
      advanced_trigger_count: advancedTriggers.length,
    };
  } catch { /* Diagnostic probes never affect picker decisions. */ }
  return {
    url: typeof location === "undefined" ? undefined : location.href,
    diagnostic,
    structure: {
      composerCount: composers.length,
      composerFormPresent: Boolean(form),
      globalControlCount: [...document.querySelectorAll(${JSON.stringify(CHATGPT_MODEL_CONTROL_SELECTOR)})].filter(visible).length,
      formButtonCount: form ? [...form.querySelectorAll('button')].filter(visible).length : 0,
    },
    // A mounted disabled trigger is not ready for activation. Keep raw controls
    // in structural diagnostics while the existing control wait observes readiness.
    controlCount: control && menuCount === 0 && (control.disabled || control.getAttribute('aria-disabled') === 'true') ? 0 : controls.length,
    controlOpen,
    controlPoint: point(control),
    menuCount,
    view,
    advancedPoint: point(advancedTrigger),
    families,
    slider: sliderState,
  };
}`;

const ACTIVATE_MODEL_PICKER_TARGET = String.raw`function (input) {
  const marker = "chatgpt-tela-model-picker-activate-v1"; void marker;
  if (input.method === "trusted-target" && input.url !== undefined && input.url !== location.href) {
    return { ok: false, reason: "route-changed" };
  }
  const visible = element => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && element.getClientRects().length > 0;
  };
  const normalize = value => String(value || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
  const composers = [...document.querySelectorAll(${JSON.stringify(CHATGPT_CURRENT_COMPOSER_SELECTOR)})].filter(visible);
  if (composers.length !== 1) return { ok: false, reason: "composer-count", count: composers.length };
  const composer = composers.length === 1 ? composers[0] : undefined;
  const form = composer?.closest("form[data-chatgpt-composer], form");
  const controls = form ? [...form.querySelectorAll(${JSON.stringify(CHATGPT_MODEL_CONTROL_SELECTOR)})].filter(visible) : [];
  if (controls.length !== 1) return { ok: false, reason: "control-count", count: controls.length };
  const control = controls[0];
  let target = control, menu;
  if (input.target !== "control") {
    const ownedId = control.getAttribute("aria-controls");
    menu = ownedId ? document.getElementById(ownedId) : undefined;
    if (!menu) {
      const candidates = [...document.querySelectorAll(
        '[data-testid="composer-intelligence-picker-content"], [role="menu"], [role="group"]'
      )].filter(element => visible(element) && (
        element.querySelector('[role="menuitemradio"]') || element.querySelector('[role="slider"][aria-valuemin][aria-valuemax][aria-valuenow]')
      ));
      if (candidates.length !== 1) return { ok: false, reason: "menu-count", count: candidates.length };
      menu = candidates[0];
    }
    if (!menu) return { ok: false, reason: "menu-missing" };
    if (input.method === "trusted-target") {
      const rawView = menu.querySelector('[data-model-picker-view]')?.getAttribute('data-model-picker-view');
      const view = rawView === "simple" || rawView === "advanced" ? rawView : "legacy";
      if ((control.getAttribute("aria-expanded") !== "true" && control.getAttribute("data-state") !== "open")
        || (input.view !== undefined && view !== input.view)) return { ok: false, reason: "menu-changed" };
    }
    if (input.target === "advanced") {
      const matches = [...menu.querySelectorAll('[data-model-picker-view-toggle="true"]')]
        .filter(element => visible(element) && element.getAttribute("aria-hidden") !== "true"
          && element.getAttribute("aria-disabled") !== "true");
      if (matches.length !== 1) return { ok: false, reason: "advanced-count", count: matches.length };
      target = matches[0];
    } else if (input.target === "family") {
      const expected = normalize(input.label);
      const matches = [...menu.querySelectorAll('[role="menuitemradio"]')].filter(row => {
        if (row.getAttribute("aria-disabled") === "true" || row.hasAttribute("disabled")
          || row.hasAttribute("data-disabled") || row.closest("[inert]")) return false;
        const structured = row.querySelector('[data-menu-row-content="true"]');
        const primary = structured?.querySelector("span");
        const label = primary?.textContent || row.querySelector("span")?.textContent || row.textContent;
        return normalize(label) === expected;
      });
      if (matches.length !== 1) return { ok: false, reason: "family-count", count: matches.length };
      target = matches[0];
    } else if (input.target === "effort" || input.target === "effort-owner") {
      const sliders = [...menu.querySelectorAll('[role="slider"][aria-valuemin][aria-valuemax][aria-valuenow]')];
      const slider = sliders.at(-1);
      const owner = slider?.closest('[data-model-reasoning-effort-slider], [data-model-picker-power-slider], [role="menuitem"]');
      if (input.target === "effort-owner") {
        if (!(owner instanceof HTMLElement)) return { ok: false, reason: "effort-owner-missing" };
        target = owner;
      } else {
        const ticks = owner ? [...owner.querySelectorAll('[data-selected]')] : [];
        if (!Number.isSafeInteger(input.index) || input.index < 0 || input.index >= ticks.length) {
          return { ok: false, reason: "effort-index", count: ticks.length };
        }
        target = ticks[input.index];
        if (input.method === "trusted-target" && (!slider || slider.getAttribute("aria-disabled") === "true"
          || slider.hasAttribute("data-disabled") || slider.closest('[inert], [aria-disabled="true"]')
          || Number(slider.getAttribute("aria-valuemin")) !== input.min
          || Number(slider.getAttribute("aria-valuemax")) !== input.max
          || target.getAttribute("data-locked") === "true")) return { ok: false, reason: "effort-changed" };
      }
    }
  }
  if (!(target instanceof HTMLElement)) return { ok: false, reason: "target-missing" };
  if (!visible(target)) return { ok: false, reason: "target-hidden" };
  if (input.method === "trusted-target") {
    try { return { ok: true, point: (${ownedPointerPoint.toString()})(target, input.recheck, false, menu) }; }
    catch (error) {
      return { ok: false, reason: error instanceof Error && error.message === "ChatGPT pointer target overlaps another picker action"
        ? "different-action" : "target-unproven" };
    }
  }
  if (input.method === "focus") {
    target.focus({ preventScroll: true });
  } else if (input.method === "pointerdown") {
    target.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      pointerType: "mouse",
      isPrimary: true,
    }));
  } else if (input.method === "pointer-sequence") {
    const rect = target.getBoundingClientRect();
    const clientX = rect.left + rect.width / 2;
    const clientY = rect.top + rect.height / 2;
    const pointer = (type, buttons) => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      clientX,
      clientY,
    }));
    const mouse = (type, buttons) => target.dispatchEvent(new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons,
      clientX,
      clientY,
    }));
    pointer("pointerdown", 1);
    mouse("mousedown", 1);
    pointer("pointerup", 0);
    mouse("mouseup", 0);
    mouse("click", 0);
  } else {
    target.click();
  }
  return { ok: true };
}`;

function validSnapshot(raw: PickerSnapshot): PickerSnapshot {
  if (!Number.isSafeInteger(raw.controlCount) || raw.controlCount < 0 || !Number.isSafeInteger(raw.menuCount) || raw.menuCount < 0) {
    throw new Error("ChatGPT model picker returned invalid control counts");
  }
  if (raw.slider) {
    const { min, max, value } = raw.slider;
    if (![min, max, value].every(Number.isSafeInteger) || max < min || value < min || value > max || max - min + 1 > CHATGPT_WEB_EFFORTS.length) {
      throw new Error("ChatGPT model picker returned an invalid effort slider");
    }
  }
  return raw;
}

async function observe(page: ModelPickerDiagnostics, signal?: AbortSignal): Promise<PickerSnapshot> {
  const snapshot = await page.page.evaluate<undefined, PickerSnapshot>(OBSERVE_MODEL_PICKER, undefined, signal);
  try { page.snapshot(snapshot); } catch { /* Diagnostic-only shape. */ }
  return validSnapshot(snapshot);
}

async function activateTarget(
  page: ModelPickerDiagnostics,
  input: {
    readonly target: "control" | "advanced" | "family" | "effort" | "effort-owner";
    readonly method: "focus" | "click" | "pointerdown" | "pointer-sequence";
    readonly label?: string;
    readonly index?: number;
  },
  signal?: AbortSignal,
): Promise<void> {
  const result = await page.action(input.target + "_" + input.method.replaceAll("-", "_"), () => page.page.evaluate<typeof input, { readonly ok: boolean; readonly reason?: string; readonly count?: number }>(
    ACTIVATE_MODEL_PICKER_TARGET,
    input,
    signal, input.method === "focus" ? "input" : "click",
  ));
  if (!result.ok) {
    emitDiagnosticEvent("chatgpt_tela_work", "web_model_picker_activation_rejected", { phase: page.phase,
      target_kind: input.target, match_count: result.count ?? -1,
      reason_class: ["composer-count", "control-count", "menu-count", "menu-missing", "advanced-count", "family-count", "slider-missing", "effort-index", "effort-owner-missing", "effort-tick-missing", "target-missing"].includes(result.reason ?? "") ? result.reason! : "unknown" });
    throw new Error(`ChatGPT model picker activation failed (${result.reason ?? "unknown"}${result.count === undefined ? "" : `:${result.count}`})`);
  }
}

/** Re-resolve the exact semantic model control after the native click delay.
 * Synthetic activation already resolves and invokes the element in one evaluation. */
async function trustedPickerClick(page: ModelPickerDiagnostics, snapshot: PickerSnapshot,
  target: { readonly target: "advanced" | "family" | "effort"; readonly label?: string; readonly index?: number;
    readonly min?: number; readonly max?: number }, signal?: AbortSignal): Promise<void> {
  const document = page.surface.capability(BROWSER_DOCUMENT_LIFETIME)?.current();
  const ownerSignal = document ? AbortSignal.any([...(signal ? [signal] : []), document.signal]) : signal;
  let refusal: Error | undefined;
  try {
    await page.action("trusted_pointer", async () => {
      let reason: string | undefined;
      let clicked = false;
      try {
        clicked = await clickRevalidatedPointer(page.page, async (recheck, owner) => {
          const result = await page.page.evaluate<unknown, { ok: boolean; reason?: string; point?: OwnedPointerPoint }>(
            ACTIVATE_MODEL_PICKER_TARGET, { ...target, method: "trusted-target", url: snapshot.url, view: snapshot.view, recheck }, owner);
          reason = result.reason;
          return result.ok ? result.point : undefined;
        }, ownerSignal);
      } catch (error) {
        // This host error guarantees no input was dispatched. Other pointer
        // errors, including an uncertain mouseDown/mouseUp, are not skippable.
        if (!(error instanceof BrowserPointerTargetChangedError)) throw error;
        reason ??= "target-changed";
      }
      ownerSignal?.throwIfAborted();
      if (!clicked) {
        const error = new Error("ChatGPT model picker trusted pointer target is unproven (" + (reason ?? "no point") + ")");
        // Keep the existing action-failure diagnostic, then allow the
        // caller's existing readback/fallback. Never fall back on a lost route.
        if (reason !== "route-changed") refusal = error;
        throw error;
      }
    });
  } catch (error) {
    if (error !== refusal) throw error;
    ownerSignal?.throwIfAborted();
  }
}

async function waitForOptional(
  page: ModelPickerDiagnostics,
  predicate: (snapshot: PickerSnapshot) => boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<PickerSnapshot | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("operation aborted", "AbortError");
    const snapshot = await observe(page, signal);
    if (predicate(snapshot)) return snapshot;
    if (Date.now() >= deadline) return undefined;
    await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
  }
}

async function waitFor(
  page: ModelPickerDiagnostics,
  predicate: (snapshot: PickerSnapshot) => boolean,
  timeoutMs: number,
  stage: string,
  signal?: AbortSignal,
): Promise<PickerSnapshot> {
  page.step(stage);
  const deadline = Date.now() + timeoutMs;
  let last: PickerSnapshot | undefined;
  while (true) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("operation aborted", "AbortError");
    const snapshot = await observe(page, signal);
    last = snapshot;
    if (predicate(snapshot)) return snapshot;
    if (Date.now() >= deadline) {
      emitDiagnosticEvent("chatgpt_tela_work", "web_model_picker_timeout", {
        picker_stage: stage,
        control_count: last.controlCount,
        menu_count: last.menuCount,
        family_count: last.families.length,
        view: last.view ?? "none",
        slider_present: Boolean(last.slider),
        ...(last.structure ? {
          composer_count: last.structure.composerCount,
          composer_form_present: last.structure.composerFormPresent,
          global_control_count: last.structure.globalControlCount,
          form_button_count: last.structure.formButtonCount,
        } : {}),
      });
      // A complete composer and its form, but no global or form-scoped model
      // control, is the specific transient structure seen in the installed
      // Work first-use failure. Ambiguous composers/controls and later picker
      // mutations are NOT safe evidence for automatic preparation recovery.
      if (stage === "control" && last.controlCount === 0
        && last.structure?.composerCount === 1
        && last.structure.composerFormPresent
        && last.structure.globalControlCount === 0) {
        throw new ChatGptWebModelPickerControlUnavailableError();
      }
      throw new Error(`ChatGPT model picker timed out waiting for ${stage}`);
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
  }
}

async function openPicker(page: ModelPickerDiagnostics, signal?: AbortSignal): Promise<PickerSnapshot> {
  let snapshot = await waitFor(page, value => value.controlCount === 1, 15_000, "control", signal);
  if (snapshot.menuCount === 1) return snapshot;
  // Hidden/offscreen Electron surfaces do not always accept pointer hit-testing even though the
  // semantic control is mounted. Match the proven downstream activation strategy: keyboard first,
  // then exact DOM click, then primary pointerdown. Every path is non-consequential and requires
  // structural menu readback before it is accepted.
  await activateTarget(page, { target: "control", method: "focus" }, signal);
  await page.action("key_enter", () => page.page.pressKey("Enter", signal));
  const keyboard = await waitForOptional(page, value => value.menuCount === 1, 1_000, signal);
  if (keyboard) return keyboard;

  await activateTarget(page, { target: "control", method: "click" }, signal);
  const clicked = await waitForOptional(page, value => value.menuCount === 1, 1_500, signal);
  if (clicked) return clicked;

  await activateTarget(page, { target: "control", method: "pointerdown" }, signal);
  snapshot = await waitFor(page, value => value.menuCount === 1, 2_000, "menu-open", signal);
  return snapshot;
}

async function advancedPicker(page: ModelPickerDiagnostics, signal?: AbortSignal): Promise<PickerSnapshot> {
  page.step("advanced_view");
  let snapshot = await openPicker(page, signal);
  if (snapshot.view === "simple") {
    try {
      await activateTarget(page, { target: "advanced", method: "click" }, signal);
    } catch {
      if (!snapshot.advancedPoint) throw new Error("ChatGPT model picker has no unique advanced-family trigger");
      await trustedPickerClick(page, snapshot, { target: "advanced" }, signal);
    }
    // Switching views can commit the preference and dismiss the menu. Reopen that same
    // control once; dismissal alone never proves either a family or an advanced view.
    const transition = await waitForOptional(page, value => value.menuCount === 0
      || ((value.view === "advanced" || value.view === "legacy") && value.families.length > 0), 1_000, signal);
    if (transition?.menuCount === 0) await openPicker(page, signal);
    const current = await observe(page, signal);
    if (current.menuCount === 1 && current.view === "simple") {
      // Dismissal can occur without committing the advanced preference. The actual reopened
      // view owns this decision, not the click receipt or the transition's menuCount.
      if (current.menuCount !== 1 || current.view !== "simple" || !current.advancedPoint) {
        throw new Error("ChatGPT model picker advanced transition was not confirmed");
      }
      await trustedPickerClick(page, current, { target: "advanced" }, signal);
      const nativeTransition = await waitForOptional(page, value => value.menuCount === 0
        || ((value.view === "advanced" || value.view === "legacy") && value.families.length > 0), 1_000, signal);
      if (nativeTransition?.menuCount === 0) await openPicker(page, signal);
    }
    snapshot = await waitFor(page, value => (value.view === "advanced" || value.view === "legacy") && value.families.length > 0, 10_000, "advanced-families", signal);
  }
  if (snapshot.families.length === 0) throw new Error("ChatGPT model picker exposes no model family rows");
  return snapshot;
}

function usableEffortSlider(snapshot: PickerSnapshot): boolean {
  // Some advanced menus retain an inert copy of the simple view's slider in
  // the DOM. Its value is useful for readback but its unlocked ticks do not
  // prove availability until the reasoning panel is actually shown.
  return Boolean(snapshot.slider && (snapshot.view !== "advanced" || snapshot.slider.power
    || snapshot.slider.ticks.some(tick => tick.locked !== null)));
}

/** Open the reasoning panel when the family list exposes no usable slider. */
async function effortPicker(page: ModelPickerDiagnostics, signal?: AbortSignal): Promise<PickerSnapshot> {
  page.step("effort_view");
  let snapshot = await openPicker(page, signal);
  if (usableEffortSlider(snapshot)) return snapshot;

  if (snapshot.advancedPoint) {
    try {
      await activateTarget(page, { target: "advanced", method: "click" }, signal);
    } catch {
      await trustedPickerClick(page, snapshot, { target: "advanced" }, signal);
    }
    const changed = await waitForOptional(page, value => value.menuCount === 0 || usableEffortSlider(value), 1_000, signal);
    snapshot = changed?.menuCount === 0 ? await openPicker(page, signal) : changed ?? await observe(page, signal);
    if (usableEffortSlider(snapshot)) return snapshot;
    // The live list ignores a synthetic toggle click and covers the toggle with
    // a model row, so a pointer there would pick that model. Choosing a row is
    // what returns to the reasoning panel: choose the one already selected.
    const selected = snapshot.view === "advanced" ? snapshot.families.filter(row => row.checked && !row.disabled) : [];
    const attempts: readonly (() => Promise<void>)[] = [
      ...(selected.length === 1 ? [
        () => activateTarget(page, { target: "family", method: "click", label: selected[0]!.label }, signal),
        () => trustedPickerClick(page, snapshot, { target: "family", label: selected[0]!.label }, signal),
      ] : []),
      () => trustedPickerClick(page, snapshot, { target: "advanced" }, signal),
    ];
    for (const attempt of attempts) {
      if (!snapshot.advancedPoint) break;
      await attempt();
      const shown = await waitForOptional(page, value => value.menuCount === 0 || usableEffortSlider(value), 1_000, signal);
      snapshot = shown?.menuCount === 0 ? await openPicker(page, signal) : shown ?? await observe(page, signal);
      if (usableEffortSlider(snapshot)) return snapshot;
    }
  }
  // Some pickers reopen the simple panel directly after dismissing the list.
  await page.action("key_escape", () => page.page.pressKey("Escape", signal));
  snapshot = await openPicker(page, signal);
  if (!usableEffortSlider(snapshot)) throw new Error("ChatGPT model picker exposes no effort slider");
  return snapshot;
}

function families(snapshot: PickerSnapshot, requiredFamilyKey?: string): readonly { key: string; label: string; checked: boolean; point?: PickerPoint }[] {
  const seen = new Set<string>();
  const result = snapshot.families.filter(row => !row.disabled).map(row => {
    const key = chatGptWebFamilyKey(row.label);
    if (seen.has(key)) throw new Error("ChatGPT model picker exposes duplicate model families");
    seen.add(key);
    return Object.freeze({ key, label: row.label, checked: row.checked, ...(row.point ? { point: row.point } : {}) });
  });
  // The selected row can become disabled when availability changes. Report the
  // requested unavailable family before interpreting the remaining selection.
  if (requiredFamilyKey !== undefined && !result.some(row => row.key === requiredFamilyKey)) {
    throw new ChatGptWebModelUnavailableError();
  }
  if (result.length > 0 && result.filter(row => row.checked).length !== 1) {
    throw new Error("ChatGPT model picker does not expose exactly one selected family");
  }
  return Object.freeze(result);
}

function labeledEffort(slider: PickerSlider, index: number): string | undefined {
  const label = (slider.value === slider.min + index && slider.currentLabel) || slider.ticks[index]?.label;
  return label?.trim().replace(/^(?:GPT[- ]?)?\d+(?:\.\d+)*\s+/i, "").toLowerCase().replace(/^extra high$/, "xhigh");
}

function effortAvailability(snapshot: PickerSnapshot): readonly ChatGptWebEffort[] {
  const slider = snapshot.slider;
  if (!slider) throw new Error("ChatGPT model picker exposes no effort slider");
  const count = slider.max - slider.min + 1;
  if (slider.ticks.length !== count) throw new Error("ChatGPT model picker effort tick count is ambiguous");
  return Object.freeze(slider.ticks.flatMap((tick, index) => {
    const available = tick.locked === false || (tick.locked === null && slider.power);
    const level = CHATGPT_WEB_EFFORTS[index];
    const label = labeledEffort(slider, index);
    // A fourth stop can be Pro. Never infer Extra High or Max from its position.
    if (label ? label !== level : level === "xhigh" || level === "max") return [];
    return available && level ? [level] : [];
  }));
}

async function selectFamily(
  page: ModelPickerDiagnostics,
  familyKey: string,
  signal?: AbortSignal,
): Promise<PickerSnapshot> {
  page.step("select_family");
  const checked = (value: PickerSnapshot): boolean => {
    try {
      return families(value).some(row => row.key === familyKey && row.checked);
    } catch {
      return false;
    }
  };
  const verifyAfterActivation = async (): Promise<PickerSnapshot | undefined> => {
    const immediate = await waitForOptional(page, value => checked(value)
      || value.menuCount === 0 || value.view === "simple", 1_250, signal);
    if (immediate && checked(immediate)) return immediate;
    // A successful family commit may collapse the advanced menu. Re-open it and require the same
    // semantic row to be checked; a menu transition by itself is never proof of selection.
    const reopened = await advancedPicker(page, signal);
    return checked(reopened) ? reopened : undefined;
  };

  let snapshot = await advancedPicker(page, signal);
  let target = families(snapshot, familyKey).find(row => row.key === familyKey);
  if (!target) throw new ChatGptWebModelUnavailableError();
  if (target.checked) return snapshot;

  // Hidden/offscreen Electron surfaces can differ by account/profile in which synthetic activation
  // React accepts. Keep this non-consequential and bounded: exact DOM click first, then the full
  // pointer sequence already used by the effort control, then one trusted compositor click. Every
  // attempt requires semantic `aria-checked` readback before it is accepted.
  for (const [attempt, method] of (["click", "pointer-sequence"] as const).entries()) {
    snapshot = await advancedPicker(page, signal);
    target = families(snapshot, familyKey).find(row => row.key === familyKey);
    if (!target) throw new ChatGptWebModelUnavailableError();
    if (target.checked) return snapshot;
    emitDiagnosticEvent("chatgpt_tela_work", "web_model_family_selection_start", {
      attempt,
      method,
    });
    await activateTarget(page, { target: "family", method, label: target.label }, signal);
    const committed = await verifyAfterActivation();
    if (committed) {
      emitDiagnosticEvent("chatgpt_tela_work", "web_model_family_selection_complete", {
        attempt,
        method,
      });
      return committed;
    }
  }

  snapshot = await advancedPicker(page, signal);
  target = families(snapshot, familyKey).find(row => row.key === familyKey);
  if (!target) throw new ChatGptWebModelUnavailableError();
  if (target.checked) return snapshot;
  if (target.point) {
    emitDiagnosticEvent("chatgpt_tela_work", "web_model_family_selection_start", {
      attempt: 2,
      method: "trusted-pointer",
    });
    await trustedPickerClick(page, snapshot, { target: "family", label: target.label }, signal);
    const committed = await verifyAfterActivation();
    if (committed) {
      emitDiagnosticEvent("chatgpt_tela_work", "web_model_family_selection_complete", {
        attempt: 2,
        method: "trusted-pointer",
      });
      return committed;
    }
  }
  throw new Error("ChatGPT model picker did not commit the selected family row after bounded activation fallbacks");
}

async function setEffort(
  page: ModelPickerDiagnostics,
  effort: ChatGptWebEffort,
  signal?: AbortSignal,
): Promise<void> {
  page.step("select_effort");
  let snapshot = await openPicker(page, signal);
  const targetIndex = CHATGPT_WEB_EFFORTS.indexOf(effort);
  const currentSlider = snapshot.slider;
  // A retained inert slider is still an exact readback when already set.
  if (currentSlider && currentSlider.value === currentSlider.min + targetIndex
    && currentSlider.ticks[targetIndex]?.locked !== true) return;
  snapshot = await effortPicker(page, signal);
  const slider = snapshot.slider;
  if (!slider) throw new Error("ChatGPT model picker exposes no effort slider");
  const committed = slider.value === slider.min + targetIndex && slider.ticks[targetIndex]?.locked !== true;
  if (!committed && !effortAvailability(snapshot).includes(effort)) throw new ChatGptWebModelUnavailableError("effort");
  const tick = slider.ticks[targetIndex]!;
  const targetValue = slider.min + targetIndex;
  if (slider.value !== targetValue) {
    emitDiagnosticEvent("chatgpt_tela_work", "web_model_effort_selection_start", {
      effort,
      before_value: slider.value,
      target_value: targetValue,
      slider_min: slider.min,
      slider_max: slider.max,
      power_control_enabled: slider.power,
      tick_lock_state: tick.locked === null ? "unspecified" : tick.locked ? "locked" : "available",
    });
    if (slider.power) {
      if (tick.point) {
        await trustedPickerClick(page, snapshot, { target: "effort", index: targetIndex, min: slider.min, max: slider.max }, signal);
        const pointerCommitted = await waitForOptional(page, value => value.slider?.value === targetValue, 1_500, signal);
        if (pointerCommitted) {
          emitDiagnosticEvent("chatgpt_tela_work", "web_model_effort_selection_complete", {
            effort,
            method: "trusted-pointer",
            value: targetValue,
          });
          return;
        }
      }

      await activateTarget(page, { target: "effort", method: "click", index: targetIndex }, signal);
      const domCommitted = await waitForOptional(page, value => value.slider?.value === targetValue, 1_000, signal);
      if (domCommitted) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_model_effort_selection_complete", {
          effort,
          method: "dom-click",
          value: targetValue,
        });
        return;
      }

      await activateTarget(page, { target: "effort", method: "pointer-sequence", index: targetIndex }, signal);
      const sequenceCommitted = await waitForOptional(page, value => value.slider?.value === targetValue, 1_500, signal);
      if (sequenceCommitted) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_model_effort_selection_complete", {
          effort,
          method: "dom-pointer-sequence",
          value: targetValue,
        });
        return;
      }
    } else {
      await activateTarget(page, { target: "effort-owner", method: "focus" }, signal);
      let current = slider.value;
      for (let attempts = 0; attempts < CHATGPT_WEB_EFFORTS.length && current !== targetValue; attempts += 1) {
        const increasing = current < targetValue;
        const expected = current + (increasing ? 1 : -1);
        await page.action("key_effort_step", () => page.page.pressKey(increasing ? "ArrowRight" : "ArrowLeft", signal));
        const stepped = await waitForOptional(page, value => value.slider?.value !== current, 1_500, signal);
        if (!stepped?.slider || stepped.slider.value !== expected) {
          throw new Error(`ChatGPT effort slider did not move exactly one step toward ${effort}`);
        }
        current = stepped.slider.value;
      }
      if (current === targetValue) {
        emitDiagnosticEvent("chatgpt_tela_work", "web_model_effort_selection_complete", {
          effort,
          method: "keyboard-step",
          value: targetValue,
        });
        return;
      }
    }
    snapshot = await waitFor(page, value => value.slider?.value === targetValue, 3_000, "effort-selection", signal);
    if (snapshot.slider?.value !== targetValue) throw new Error("ChatGPT model effort selection did not commit");
  }
}

export async function discoverChatGptWebModelFamilies(
  surface: BrowserSurfaceLease,
  signal?: AbortSignal,
): Promise<readonly ChatGptWebModelFamily[]> {
  return runModelPickerOperation(surface, "discovery", async page => {
    let snapshot = await advancedPicker(page, signal);
    const candidates = families(snapshot);
    if (candidates.length === 0) return Object.freeze([]);
    const original = candidates.find(row => row.checked)!;
    // The retained slider already reads the original value; opening the panel
    // may re-select the family and reset it.
    const originalSlider = snapshot.slider ?? (await effortPicker(page, signal)).slider;
    const originalEffortIndex = originalSlider ? originalSlider.value - originalSlider.min : undefined;
    const discovered: ChatGptWebModelFamily[] = [];
    let primaryError: unknown;
    try {
      for (const candidate of candidates) {
        snapshot = await selectFamily(page, candidate.key, signal);
        page.step("read_efforts");
        const availableEfforts = effortAvailability(await effortPicker(page, signal));
        // Model names are public catalog text; record the whole row so a label
        // change (e.g. a version shown outside the first span) is diagnosable.
        emitDiagnosticEvent("chatgpt_tela_work", "web_model_catalog_row", {
          label: candidate.label,
          text: snapshot.families.find(row => chatGptWebFamilyKey(row.label) === candidate.key)?.text ?? "",
          effort_count: availableEfforts.length,
        });
        if (availableEfforts.length > 0) {
          discovered.push(Object.freeze({ key: candidate.key, label: candidate.label, availableEfforts }));
        }
      }
      emitDiagnosticEvent("chatgpt_tela_work", "web_model_catalog_discovered", { family_count: discovered.length });
      return Object.freeze(discovered);
    } catch (error) {
      primaryError = error;
      try { await page.failure(error); } catch { /* Best effort. */ }
      throw error;
    } finally {
      page.restoration = true;
      page.step("restore_original");
      try {
        await selectFamily(page, original.key, signal);
        if (originalEffortIndex !== undefined) {
          const restored = await effortPicker(page, signal);
          const slider = restored.slider;
          if (!slider || originalEffortIndex < 0 || originalEffortIndex >= slider.ticks.length) {
            throw new Error("ChatGPT model discovery could not restore the original effort");
          }
          const effort = CHATGPT_WEB_EFFORTS[originalEffortIndex];
          if (!effort) throw new Error("ChatGPT model discovery original effort is unsupported");
          await setEffort(page, effort, signal);
        }
        await page.action("key_escape", () => page.page.pressKey("Escape", signal));
      } catch (cleanupError) {
        try { await page.failure(cleanupError, true); } catch { /* Best effort. */ }
        if (!primaryError) throw cleanupError;
      }
    }
  });
}

export async function selectChatGptWebModel(
  surface: BrowserSurfaceLease,
  input: { readonly familyKey: string; readonly effort: ChatGptWebEffort },
  signal?: AbortSignal,
): Promise<void> {
  return runModelPickerOperation(surface, "selection", async page => {
    await selectFamily(page, input.familyKey, signal);
    await setEffort(page, input.effort, signal);
    await page.action("key_escape", () => page.page.pressKey("Escape", signal));

    const effortIndex = CHATGPT_WEB_EFFORTS.indexOf(input.effort);
    // A hidden Electron Power picker can occasionally commit a rendered effort tick while the
    // family row drifts during the synthetic pointer fallback. Converge the two independent controls
    // under exact readback, with a small fixed bound and no submit/resend side effect. Re-selecting a
    // family or effort is allowed only after the mismatch itself has been structurally observed.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const verified = await advancedPicker(page, signal);
      const verifiedFamilies = families(verified, input.familyKey);
      const family = verifiedFamilies.find(row => row.key === input.familyKey);
      const effortSnapshot = verified.slider ? verified : await effortPicker(page, signal);
      const slider = effortSnapshot.slider;
      if (!family) throw new ChatGptWebModelUnavailableError();
      // Split views must confirm the checked family again after reading the
      // reasoning panel; a slider value alone cannot prove which model owns it.
      const familyReady = family.checked && (effortSnapshot === verified
        || families(await advancedPicker(page, signal), input.familyKey)
          .some(row => row.key === input.familyKey && row.checked));
      const effortReady = Boolean(slider && slider.value === slider.min + effortIndex);
      // The committed slider value is the readback proof. An explicit lock is
      // always refused; otherwise availability matters only before changing it:
      // the advanced view can keep the hidden simple view's slider mounted but inert.
      const explicitlyLocked = slider?.ticks[effortIndex]?.locked === true;
      if (familyReady && slider && (explicitlyLocked
        || (!effortReady && !effortAvailability(effortSnapshot).includes(input.effort)))) {
        throw new ChatGptWebModelUnavailableError("effort");
      }
      if (familyReady && effortReady && slider) {
        const label = labeledEffort(slider, effortIndex);
        if (label ? label !== input.effort : ["high", "xhigh", "max"].includes(input.effort)) {
          throw new ChatGptWebModelUnavailableError("effort");
        }
        await page.action("key_escape", () => page.page.pressKey("Escape", signal));
        emitDiagnosticEvent("chatgpt_tela_work", "web_model_selected", {
          provider_kind: "web", effort: input.effort,
          family_fingerprint: diagnosticFingerprint(input.familyKey),
          family_readback_proven: true, effort_readback_proven: true,
          convergence_attempts: attempt,
        });
        return;
      }
      emitDiagnosticEvent("chatgpt_tela_work", "web_model_selection_readback_mismatch", {
        attempt,
        requested_family_present: true,
        requested_family_checked: family.checked,
        checked_family_count: verifiedFamilies.filter(row => row.checked).length,
        slider_present: Boolean(slider),
        slider_min: slider?.min ?? -1,
        slider_value: slider?.value ?? -1,
        expected_slider_value: slider ? slider.min + effortIndex : -1,
        view: verified.view ?? "none",
      });
      if (!familyReady) await selectFamily(page, input.familyKey, signal);
      if (!effortReady) await setEffort(page, input.effort, signal);
      await page.action("key_escape", () => page.page.pressKey("Escape", signal));
    }
    throw new Error("ChatGPT model family/effort readback did not converge on the requested Web route");
  });
}
