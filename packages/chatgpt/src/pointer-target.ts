import { BrowserPointerTargetChangedError, type BrowserPageAutomation } from "@tela/browser-host";

export interface OwnedPointerPoint { readonly x: number; readonly y: number; readonly route?: string }

/** Runs inside the renderer. Revalidation never scrolls or adopts a replacement
 * node, even when a newly rendered row has the same label and coordinates.
 * With a surface, the caller has already proven the target usable and the hit
 * may hit a non-actionable cover inside that surface: the model menu stacks
 * its two views, so the toggle can be covered or inert and still work. */
export function ownedPointerPoint(target: HTMLElement, recheck?: OwnedPointerPoint, scroll = true, surface?: HTMLElement): OwnedPointerPoint {
  const state = document as Document & { telaOwnedPointerTarget?: { node: HTMLElement; url: string } };
  if (!target.isConnected || !surface && (target.getAttribute("aria-disabled") === "true"
    || target.closest('[inert], button:disabled, [aria-disabled="true"]'))) {
    throw new Error("ChatGPT pointer target is unavailable");
  }
  if (!recheck && scroll) target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  const bounds = target.getBoundingClientRect();
  const point = { x: Math.round(bounds.left + bounds.width / 2), y: Math.round(bounds.top + bounds.height / 2) };
  if (!target.isConnected || ![point.x, point.y, bounds.width, bounds.height].every(Number.isFinite)
    || bounds.width <= 0 || bounds.height <= 0 || point.x < 0 || point.y < 0
    || point.x >= innerWidth || point.y >= innerHeight) throw new Error("ChatGPT pointer target is outside the viewport");
  const hit = document.elementFromPoint(point.x, point.y);
  if (hit !== target && !(surface ?? target).contains(hit)) throw new Error("ChatGPT pointer target is occluded");
  if (surface && hit && !target.contains(hit)) {
    // Use the picker's narrow action vocabulary, not generic menu/group or
    // slider containers: the live view toggle can be covered by those.
    const actions = Array.from(surface.querySelectorAll('[role="menuitemradio"], [data-model-picker-view-toggle="true"]'));
    for (const slider of Array.from(surface.querySelectorAll('[role="slider"][aria-valuemin][aria-valuemax][aria-valuenow]'))) {
      const owner = slider.closest('[data-model-reasoning-effort-slider], [data-model-picker-power-slider], [role="menuitem"]');
      if (owner && surface.contains(owner)) {
        actions.push(...Array.from(owner.querySelectorAll('[data-selected]')).filter(tick => !tick.contains(slider)));
      }
    }
    if (actions.some(action => action !== target && action.contains(hit))) {
      throw new Error("ChatGPT pointer target overlaps another picker action");
    }
  }
  if (recheck) {
    if (state.telaOwnedPointerTarget?.node !== target || state.telaOwnedPointerTarget?.url !== location.href
      || point.x !== recheck.x || point.y !== recheck.y) throw new Error("ChatGPT pointer target changed");
  } else state.telaOwnedPointerTarget = { node: target, url: location.href };
  return { ...point, route: location.href };
}

/** Only a host-confirmed pre-dispatch rejection may retry. Never replay an
 * uncertain click or a click whose application-level readback failed. */
export async function clickRevalidatedPointer(page: BrowserPageAutomation,
  locate: (recheck: OwnedPointerPoint | undefined, signal: AbortSignal) => Promise<OwnedPointerPoint | null | undefined>,
  signal?: AbortSignal, beforeDispatch?: (signal: AbortSignal) => Promise<void>): Promise<boolean> {
  const deadline = AbortSignal.timeout(10_000);
  const owner = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let route: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    owner.throwIfAborted();
    const point = await locate(undefined, owner);
    owner.throwIfAborted();
    if (!point) {
      if (attempt === 0) return false;
      throw new BrowserPointerTargetChangedError();
    }
    if (attempt === 0) route = point.route;
    else if (route !== undefined && point.route !== route) throw new BrowserPointerTargetChangedError();
    try {
      await page.pointerClick({ x: point.x, y: point.y }, owner, async () => {
        try {
          await beforeDispatch?.(owner);
          const current = await locate(point, owner);
          owner.throwIfAborted();
          return current?.x === point.x && current.y === point.y
            && (route === undefined || current.route === route);
        } catch (error) {
          owner.throwIfAborted();
          return false;
        }
      });
      return true;
    } catch (error) {
      if (!(error instanceof BrowserPointerTargetChangedError)) throw error;
      owner.throwIfAborted();
      if (attempt === 2) throw error;
    }
  }
  return false;
}
