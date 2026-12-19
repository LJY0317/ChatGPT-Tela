import { UI_SETTLE_RECHECK_MS, waitForUiRecheck, type BrowserPageAutomation } from "@tela/browser-host";
import type { ProviderModel, WebExecutionMode } from "@tela/web-delegation-core";

// Animation settling (up to 1 s) and the human-like click delay (up to 0.8 s)
// are spent inside this budget, so it must leave room for a late target.
export const GEMINI_UI_SELECTION_TIMEOUT_MS = 5_000;
/** Observed saved-history loads take up to ~12 s. */
export const GEMINI_HISTORY_LOAD_TIMEOUT_MS = 30_000;

interface GeminiPickerRow {
  readonly selectionId: string;
  readonly displayName: string;
  readonly available: boolean;
  readonly locked: boolean;
  readonly supportsAuto: boolean;
  readonly checked: boolean;
}

interface GeminiPickerSelection {
  readonly matchCount?: number;
  readonly target?: { readonly row: GeminiPickerRow; readonly point?: { readonly x: number; readonly y: number } };
}

interface GeminiEffortPicker extends GeminiPickerSelection {
  readonly controlCount: number;
  readonly controlPoint?: { readonly x: number; readonly y: number };
  readonly open: boolean;
  readonly rows: readonly GeminiPickerRow[];
}

interface GeminiEffortRequest {
  readonly effort?: string;
  readonly opened?: boolean;
}

interface GeminiPickerSnapshot extends GeminiPickerSelection {
  readonly open: boolean;
  readonly rows: readonly GeminiPickerRow[];
  readonly reasoningEfforts: readonly string[];
  readonly effort?: GeminiEffortPicker;
}

interface GeminiPickerTrigger {
  readonly point?: { readonly x: number; readonly y: number };
  readonly candidateCount: number;
}

function observeGeminiModelPicker(request?: string | GeminiEffortRequest): GeminiPickerSnapshot {
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  const normalize = (value: string | null | undefined) => String(value ?? "")
    .normalize("NFKC").replace(/\s+/g, " ").trim();
  const point = (element: HTMLElement) => {
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = element.getBoundingClientRect();
    if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
      return undefined;
    }
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const hit = document.elementFromPoint(center.x, center.y);
    return hit && (hit === element || element.contains(hit)) ? center : undefined;
  };
  const menuSelector = '[role="menu"], [role="listbox"]';
  const optionSelector = [
    '[role="menuitemradio"]', '[role="option"]', '[role="menuitem"]',
    '[data-model-id]', '[data-model]', 'button[data-value]',
  ].join(", ");
  const labelOf = (element: Element) => {
    const clone = element.cloneNode(true) as Element;
    clone.querySelectorAll("mat-icon, [aria-hidden='true'], [role='menu'], [role='listbox']").forEach(node => node.remove());
    return normalize(element.getAttribute("aria-label") || clone.textContent) || normalize(element.textContent);
  };
  const isEffortControl = (element: Element) => {
    if (!element.matches('button, [role="menuitem"]')) return false;
    const label = labelOf(element);
    return /^(?:reasoning|thinking level|사고 수준)$/i.test(label)
      || (/^(?:reasoning|thinking level|사고 수준)(?:\s|[:：])/i.test(label)
        && (element.hasAttribute("aria-controls") || element.hasAttribute("aria-expanded")
          || element.hasAttribute("aria-haspopup") || Array.from(element.querySelectorAll("mat-icon")).some(icon =>
            /^(?:arrow_right|chevron_right)$/i.test(normalize(icon.getAttribute("fonticon") || icon.textContent)))));
  };
  const ownOptions = (menu: Element) => Array.from(menu.querySelectorAll(optionSelector))
    .filter(option => option.closest(menuSelector) === menu);
  const ownControls = (menu: Element) => Array.from(menu.querySelectorAll('button, [role="menuitem"]'))
    .filter(control => control.closest(menuSelector) === menu && isEffortControl(control));
  const allMenus = Array.from(document.querySelectorAll(menuSelector));
  const menus = allMenus.filter(visible);
  const candidates = menus.filter(menu => ownOptions(menu).some(visible));
  const menusWithControls = candidates.filter(menu => ownControls(menu).some(visible));
  const modelMenus = menusWithControls.length > 0 ? menusWithControls : candidates.filter(menu => ownOptions(menu).some(option =>
    visible(option) && option.matches('[data-test-id^="bard-mode-option-"], [data-model-id], [data-model]')));
  const hiddenRoots = allMenus.filter(menu => !visible(menu) && ownControls(menu).length > 0);
  // The explicit model menu remains identifiable while a nested or portal submenu is visible.
  const modelMenu = modelMenus.length === 1 ? modelMenus[0]
    : modelMenus.length === 0 && candidates.length === 1 && !(typeof request === "object" && request.opened && hiddenRoots.length > 0)
      ? candidates[0] : undefined;
  const root = modelMenu ?? (typeof request === "object" && request.opened && hiddenRoots.length === 1
    ? hiddenRoots[0] : undefined);
  const controls = root ? ownControls(root).filter(control => visible(control) || !visible(root)) : [];
  const control = controls.length === 1 ? controls[0] : undefined;
  const controlledId = control?.getAttribute("aria-controls");
  const controlled = controlledId ? document.getElementById(controlledId) : undefined;
  const linkedMenus = control ? menus.filter(menu => menu !== root && (
    menu === controlled || controlled?.contains(menu) || control.contains(menu)
    || (control.id !== "" && menu.getAttribute("aria-labelledby")?.split(/\s+/).includes(control.id))
  )) : [];
  const otherMenus = candidates.filter(menu => menu !== root && !modelMenus.includes(menu));
  // For an unlabelled portal, require the observed trigger transition or expanded state.
  const opened = typeof request === "object" && request.opened;
  const effortMenu = linkedMenus.length === 1 ? linkedMenus[0]
    : linkedMenus.length === 0 && control && !controlledId
      && (control.getAttribute("aria-expanded") === "true" || (opened && control.getAttribute("aria-expanded") === null))
      && otherMenus.length === 1 ? otherMenus[0] : undefined;
  const entriesFor = (menu: Element | undefined) => (menu ? ownOptions(menu) : []).filter(visible).flatMap(option => {
    if (isEffortControl(option)) return [];
    const label = labelOf(option);
    const dataTestId = option.getAttribute("data-test-id") || "";
    const explicitId = option.getAttribute("data-model-id") || option.getAttribute("data-model")
      || option.getAttribute("data-value") || (dataTestId.startsWith("bard-mode-option-") ? dataTestId : "");
    const lockNode = option.querySelector(
      '[data-locked="true"], [aria-label*="lock" i], [title*="lock" i], [aria-label*="잠금"], [title*="잠금"]'
    );
    const hasMatLockIcon = Array.from(option.querySelectorAll("mat-icon")).some(icon => {
      const iconName = normalize(icon.getAttribute("fonticon") || icon.getAttribute("data-mat-icon-name") || icon.textContent);
      return /^lock\b/i.test(iconName);
    });
    const lockText = normalize(lockNode?.textContent);
    const locked = option.getAttribute("data-locked") === "true"
      || Boolean(lockNode) || hasMatLockIcon || /upsell/i.test(dataTestId)
      || /🔒|lock|잠금|잠김/i.test(label + " " + normalize(option.textContent) + " " + lockText);
    const disabled = option.hasAttribute("disabled") || option.getAttribute("aria-disabled") === "true" || Boolean(option.closest("[inert]"));
    const supportsAuto = option.getAttribute("data-supports-auto") === "true"
      || option.getAttribute("data-auto") === "true"
      || /^(?:auto\b|자동\s*모드(?:\s|$))/i.test(label);
    const selectionId = normalize(explicitId) || label.toLocaleLowerCase("en-US");
    const row: GeminiPickerRow = {
      selectionId,
      displayName: label,
      available: !disabled && !locked,
      locked,
      supportsAuto,
      checked: option.getAttribute("aria-checked") === "true" || option.getAttribute("aria-selected") === "true",
    };
    return row.selectionId && row.displayName ? [{ option, row }] : [];
  });

  const entries = entriesFor(modelMenu);
  const effortEntries = entriesFor(effortMenu);
  const select = (entries: ReturnType<typeof entriesFor>, requested: string | undefined, partial: boolean): GeminiPickerSelection => {
    if (requested === undefined) return {};
    const normalized = normalize(requested);
    const folded = normalized.toLocaleLowerCase("en-US");
    const ids = entries.filter(entry => entry.row.selectionId === normalized);
    const names = entries.filter(entry => entry.row.displayName.toLocaleLowerCase("en-US") === folded);
    const matches = partial && ids.length > 0 ? ids : names.length > 0 ? names : partial ? entries.filter(entry =>
      entry.row.displayName.toLocaleLowerCase("en-US").includes(folded)) : [];
    const match = matches.length === 1 ? matches[0] : undefined;
    if (!match) return { matchCount: matches.length };
    const targetPoint = match.row.available && !match.row.checked ? point(match.option) : undefined;
    return { matchCount: 1, target: { row: match.row, ...(targetPoint ? { point: targetPoint } : {}) } };
  };
  const effortRows = effortEntries.map(entry => entry.row);
  const reasoningEfforts = effortRows.filter(row => row.available
    && effortRows.filter(other => other.displayName.toLocaleLowerCase("en-US") === row.displayName.toLocaleLowerCase("en-US")).length === 1)
    .map(row => row.displayName);
  const controlPoint = typeof request === "object" && control && visible(control) && !effortMenu
    && otherMenus.length === 0
    && !control.hasAttribute("disabled") && control.getAttribute("aria-disabled") !== "true"
    ? point(control) : undefined;
  return {
    open: Boolean(modelMenu), rows: entries.map(entry => entry.row), reasoningEfforts,
    ...select(entries, typeof request === "string" ? request : undefined, true),
    ...(controls.length > 0 || effortMenu ? { effort: {
      controlCount: controls.length, open: Boolean(effortMenu), rows: effortRows,
      ...(controlPoint ? { controlPoint } : {}),
      ...select(effortEntries, typeof request === "object" ? request.effort : undefined, false),
    } } : {}),
  };
}

function findGeminiModelPickerTrigger(): GeminiPickerTrigger {
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  const normalize = (value: string | null | undefined) => String(value ?? "").replace(/\s+/g, " ").trim();
  const point = (element: HTMLElement) => {
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = element.getBoundingClientRect();
    if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
      return undefined;
    }
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    const hit = document.elementFromPoint(center.x, center.y);
    return hit && (hit === element || element.contains(hit)) ? center : undefined;
  };
  const buttons = Array.from(document.querySelectorAll(
    'button[aria-haspopup="menu"], button[aria-haspopup="listbox"], button[aria-haspopup="true"], [role="button"][aria-haspopup], [data-test-id="bard-mode-menu-button"]'
  )).filter(visible);
  const explicit = buttons.filter(button => button.getAttribute("data-test-id") === "bard-mode-menu-button");
  const labelled = explicit.length > 0 ? explicit : buttons.filter(button => /model|모델|mode|모드/i.test(
    normalize(button.getAttribute("aria-label") || button.getAttribute("title") || button.textContent)
  ));
  const composerCandidates = Array.from(document.querySelectorAll(
    'rich-textarea [contenteditable="true"], textarea, [role="textbox"][contenteditable="true"]'
  )).filter(visible);
  const composers = composerCandidates.filter(candidate =>
    !composerCandidates.some(other => other !== candidate && other.contains(candidate)));
  const composer = composers.length === 1 ? composers[0] : undefined;
  const composerRect = composer?.getBoundingClientRect();
  const nearby = composerRect ? buttons.filter(button => {
    const rect = button.getBoundingClientRect();
    return Math.abs(rect.top - composerRect.top) <= Math.max(160, window.innerHeight * 0.35)
      && rect.bottom >= composerRect.top - 100;
  }) : [];
  const candidates = labelled.length === 1 ? labelled : labelled.length > 1 ? [] : nearby;
  const target = candidates.length === 1 ? candidates[0] : undefined;
  const targetPoint = target ? point(target) : undefined;
  return { candidateCount: candidates.length, ...(targetPoint ? { point: targetPoint } : {}) };
}

async function waitForPicker(
  page: BrowserPageAutomation,
  read: () => Promise<GeminiPickerSnapshot>,
  ready: (snapshot: GeminiPickerSnapshot) => boolean,
  signal?: AbortSignal,
): Promise<GeminiPickerSnapshot> {
  const deadline = Date.now() + GEMINI_UI_SELECTION_TIMEOUT_MS;
  let snapshot = await read();
  while (!ready(snapshot) && Date.now() < deadline) {
    const revision = await page.mutationRevision(signal);
    snapshot = await read();
    if (ready(snapshot)) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await waitForUiRecheck(owner => page.waitForDomMutation(revision, owner), signal,
      Math.min(remaining, UI_SETTLE_RECHECK_MS));
    snapshot = await read();
  }
  return snapshot;
}

function readGeminiPicker(page: BrowserPageAutomation, signal?: AbortSignal, request?: string | GeminiEffortRequest) {
  return page.evaluate<string | GeminiEffortRequest | undefined, GeminiPickerSnapshot>(
    observeGeminiModelPicker.toString(), request, signal, request === undefined ? undefined : "input",
  );
}

async function openGeminiPicker(
  page: BrowserPageAutomation,
  read: () => Promise<GeminiPickerSnapshot>,
  signal?: AbortSignal,
): Promise<GeminiPickerSnapshot> {
  let snapshot = await read();
  if (!snapshot.open) {
    const trigger = await page.evaluate<undefined, GeminiPickerTrigger>(
      findGeminiModelPickerTrigger.toString(), undefined, signal, "input",
    );
    if (trigger.candidateCount !== 1 || !trigger.point) {
      throw new Error("Gemini model picker control is not uniquely identifiable");
    }
    await page.pointerClick(trigger.point, signal);
    snapshot = await waitForPicker(page, read, current => current.open && current.rows.length > 0, signal);
  }
  if (!snapshot.open || snapshot.rows.length === 0) {
    throw new Error("Gemini model picker did not expose any model options");
  }
  return snapshot;
}

function modelCatalog(snapshot: GeminiPickerSnapshot, mode: WebExecutionMode): readonly ProviderModel[] {
  const autoAvailable = snapshot.rows.some(row => row.supportsAuto);
  const seen = new Set<string>();
  return Object.freeze(snapshot.rows.map((row, index) => {
    const selectionId = seen.has(row.selectionId) ? row.selectionId + ":" + index : row.selectionId;
    seen.add(selectionId);
    return Object.freeze({
      selectionId,
      displayName: row.displayName,
      provider: "gemini" as const,
      mode,
      available: row.available,
      locked: row.locked,
      supportsAuto: autoAvailable,
      reasoningEfforts: Object.freeze([...snapshot.reasoningEfforts]),
    });
  }));
}

export async function discoverGeminiModels(
  page: BrowserPageAutomation,
  mode: WebExecutionMode,
  signal?: AbortSignal,
): Promise<readonly ProviderModel[]> {
  const initial = await openGeminiPicker(page, () => readGeminiPicker(page, signal, {}), signal);
  if (!initial.effort) return modelCatalog(initial, mode);
  try {
    const snapshot = await openGeminiEffortPicker(page, initial, undefined, signal);
    return modelCatalog({ ...initial, reasoningEfforts: snapshot.reasoningEfforts }, mode);
  } catch (error) {
    if (signal?.aborted) throw error;
    return modelCatalog(initial, mode);
  } finally {
    if (!signal?.aborted) {
      // Discovery remains useful if a provider exposes a broken or unavailable submenu.
      await closeGeminiEffortPicker(page, signal).catch(error => {
        if (signal?.aborted) throw error;
      });
    }
  }
}

export async function selectGeminiModel(
  page: BrowserPageAutomation,
  requestedModel: string,
  mode: WebExecutionMode,
  signal?: AbortSignal,
): Promise<ProviderModel> {
  if (!requestedModel.trim()) throw new Error("Gemini model selection must be non-empty");
  const read = () => readGeminiPicker(page, signal);
  const initial = await openGeminiPicker(page, () => readGeminiPicker(page, signal, requestedModel), signal);
  const target = initial.target;
  if (initial.matchCount !== 1 || !target) throw new Error("Gemini model is not uniquely identifiable");
  if (initial.rows.filter(row => row.selectionId === target.row.selectionId).length !== 1) {
    throw new Error("Gemini model is not uniquely identifiable");
  }
  if (!target.row.available || target.row.locked) throw new Error("Gemini model is locked or unavailable");
  const verified = (snapshot: GeminiPickerSnapshot) => {
    const matches = snapshot.rows.filter(row => row.selectionId === target.row.selectionId);
    return matches.length === 1 && matches[0]?.checked === true && matches[0].available
      && snapshot.rows.filter(row => row.checked).length === 1;
  };
  let snapshot = initial;
  if (!target.row.checked) {
    if (!target.point) throw new Error("Gemini model option is not a visible click target");
    await page.pointerClick(target.point, signal);
    snapshot = await waitForPicker(page, read, current => !current.open || verified(current), signal);
    if (!snapshot.open) {
      snapshot = await openGeminiPicker(page, read, signal);
      if (!verified(snapshot)) snapshot = await waitForPicker(page, read, verified, signal);
    }
  }
  if (!verified(snapshot)) throw new Error("Gemini model selection could not be verified");
  const model = modelCatalog(snapshot, mode).find(row => row.selectionId === target.row.selectionId)!;
  await page.pressKey("Escape", signal);
  if ((await waitForPicker(page, read, current => !current.open, signal)).open) {
    throw new Error("Gemini model picker could not be closed");
  }
  return model;
}

async function openGeminiEffortPicker(
  page: BrowserPageAutomation,
  initial: GeminiPickerSnapshot,
  requestedEffort: string | undefined,
  signal?: AbortSignal,
): Promise<GeminiPickerSnapshot> {
  const effort = initial.effort;
  if (effort?.controlCount !== 1) throw new Error("Gemini thinking level control is not uniquely identifiable");
  if (effort.open && effort.rows.length > 0) return initial;
  if (!effort.open) {
    if (!effort.controlPoint) throw new Error("Gemini thinking level control is not a visible click target");
    await page.pointerClick(effort.controlPoint, signal);
  }
  const snapshot = await waitForPicker(page, () => readGeminiPicker(page, signal, {
    ...(requestedEffort !== undefined ? { effort: requestedEffort } : {}), opened: true,
  }), current => Boolean(current.effort?.open && current.effort.rows.length > 0), signal);
  if (!snapshot.effort?.open || snapshot.effort.rows.length === 0) {
    throw new Error("Gemini thinking level submenu did not expose any options");
  }
  return snapshot;
}

async function closeGeminiEffortPicker(page: BrowserPageAutomation, signal?: AbortSignal): Promise<void> {
  const read = () => readGeminiPicker(page, signal, { opened: true });
  let snapshot = await read();
  if (snapshot.effort?.open) {
    await page.pressKey("Escape", signal);
    snapshot = await waitForPicker(page, read, current => !current.effort?.open, signal);
    if (snapshot.effort?.open) throw new Error("Gemini thinking level submenu could not be closed");
  }
  if (snapshot.open) {
    await page.pressKey("Escape", signal);
    snapshot = await waitForPicker(page, read, current => !current.open && !current.effort?.open, signal);
    if (snapshot.open || snapshot.effort?.open) throw new Error("Gemini model picker could not be closed");
  }
}

export async function selectGeminiEffort(
  page: BrowserPageAutomation,
  requestedEffort: string,
  _mode: WebExecutionMode,
  signal?: AbortSignal,
): Promise<string> {
  if (!requestedEffort.trim()) throw new Error("Gemini thinking level must be non-empty");
  const readRoot = () => readGeminiPicker(page, signal, { effort: requestedEffort });
  const read = () => readGeminiPicker(page, signal, { opened: true });
  const initial = await openGeminiPicker(page, readRoot, signal);
  try {
    let snapshot = await openGeminiEffortPicker(page, initial, requestedEffort, signal);
    const target = snapshot.effort?.target;
    if (snapshot.effort?.matchCount !== 1 || !target
      || snapshot.effort.rows.filter(row => row.selectionId === target.row.selectionId).length !== 1) {
      throw new Error("Gemini thinking level is not uniquely identifiable");
    }
    if (!target.row.available || target.row.locked) throw new Error("Gemini thinking level is locked or unavailable");
    const verified = (current: GeminiPickerSnapshot) => {
      const rows = current.effort?.rows ?? [];
      const matches = rows.filter(row => row.selectionId === target.row.selectionId);
      return matches.length === 1 && matches[0]?.checked === true && matches[0].available
        && rows.filter(row => row.checked).length === 1;
    };
    if (!target.row.checked) {
      if (!target.point) throw new Error("Gemini thinking level option is not a visible click target");
      await page.pointerClick(target.point, signal);
      snapshot = await waitForPicker(page, read, current => !current.effort?.open || verified(current), signal);
      if (!snapshot.effort?.open) {
        const root = snapshot.open ? await readRoot() : await openGeminiPicker(page, readRoot, signal);
        snapshot = await openGeminiEffortPicker(page, root, requestedEffort, signal);
        if (!verified(snapshot)) snapshot = await waitForPicker(page, read, verified, signal);
      }
    }
    if (!verified(snapshot)) throw new Error("Gemini thinking level selection could not be verified");
    await closeGeminiEffortPicker(page, signal);
    return target.row.displayName;
  } catch (error) {
    if (!signal?.aborted) await closeGeminiEffortPicker(page, signal).catch(() => {});
    throw error;
  }
}
