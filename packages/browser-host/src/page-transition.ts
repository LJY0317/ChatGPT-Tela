import type { BrowserPageAutomation } from "./page-automation";

export type BrowserPageObserver = Pick<BrowserPageAutomation, "evaluate" | "mutationRevision" | "waitForDomMutation">;

// Presentation can change without advancing the renderer's DOM clock.
export const UI_SETTLE_RECHECK_MS = 250;

/** Wait for an event or a short observation tick, not another input attempt.
 * The caller owns the overall deadline. Cancel the losing DOM waiter, and
 * never turn cancellation of the caller into a successful recheck. */
export async function waitForUiRecheck<T>(
  wait: (signal: AbortSignal) => Promise<T>, owner?: AbortSignal, timeoutMs = UI_SETTLE_RECHECK_MS,
): Promise<T | undefined> {
  owner?.throwIfAborted();
  const tick = new AbortController();
  const timer = setTimeout(() => tick.abort(), timeoutMs);
  const signal = owner ? AbortSignal.any([owner, tick.signal]) : tick.signal;
  try {
    const value = await wait(signal);
    owner?.throwIfAborted();
    return value;
  } catch (error) {
    owner?.throwIfAborted();
    if (!tick.signal.aborted) throw error;
    return undefined;
  } finally { clearTimeout(timer); }
}

export function waitForDomMutationOrRecheck(page: Pick<BrowserPageObserver, "waitForDomMutation">,
  revision: number, owner?: AbortSignal): Promise<number | undefined> {
  return waitForUiRecheck(signal => page.waitForDomMutation(revision, signal), owner);
}

export interface BrowserPageTransitionOptions {
  /** One budget per settled document. DOM noise must not renew it. */
  readonly idleTimeoutMs?: number;
  readonly onWait?: () => void;
}

/** Host evidence, independent of DOM mutations and input ownership. Every
 * state change aborts the previous snapshot's signal. */
export interface BrowserPageNavigation {
  current(): { readonly pending: boolean; readonly signal: AbortSignal; readonly error?: Error };
}

export type BrowserPageInspection<T> = (page: BrowserPageObserver, signal: AbortSignal) => Promise<T | undefined>;

export class BrowserPageTransitionTimeoutError extends Error {
  constructor() { super("Browser page transition did not settle in the requested UI state"); this.name = "BrowserPageTransitionTimeoutError"; }
}

function waitForNavigationChange(change: AbortSignal, owner: AbortSignal): Promise<void> {
  owner.throwIfAborted();
  if (change.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      change.removeEventListener("abort", changed);
      owner.removeEventListener("abort", cancelled);
    };
    const changed = () => { cleanup(); resolve(); };
    const cancelled = () => { cleanup(); reject(owner.reason); };
    change.addEventListener("abort", changed, { once: true });
    owner.addEventListener("abort", cancelled, { once: true });
  });
}

/** Read-only, event-driven UI observation. When the host starts navigation,
 * discard the old document's revision/waiter, await its new observable document,
 * then establish a fresh revision and idle budget. Never replay the input. */
export async function observePageTransition<T>(page: BrowserPageObserver, inspect: BrowserPageInspection<T>,
  options: BrowserPageTransitionOptions, owner: AbortSignal, navigation?: BrowserPageNavigation): Promise<T> {
  for (;;) {
    owner.throwIfAborted();
    const state = navigation?.current();
    if (state?.error) throw state.error;
    if (state?.pending) {
      await waitForNavigationChange(state.signal, owner);
      continue;
    }
    const deadline = new AbortController();
    const timer = options.idleTimeoutMs === undefined ? undefined
      : setTimeout(() => deadline.abort(new BrowserPageTransitionTimeoutError()), options.idleTimeoutMs);
    const signal = AbortSignal.any([owner, deadline.signal, ...(state ? [state.signal] : [])]);
    try {
      for (;;) {
        signal.throwIfAborted();
        const first = await inspect(page, signal);
        signal.throwIfAborted();
        if (first !== undefined) return first;
        const revision = await page.mutationRevision(signal);
        signal.throwIfAborted();
        const second = await inspect(page, signal);
        signal.throwIfAborted();
        if (second !== undefined) return second;
        options.onWait?.();
        if (options.idleTimeoutMs === undefined) await page.waitForDomMutation(revision, signal);
        else await waitForDomMutationOrRecheck(page, revision, signal);
      }
    } catch (error) {
      owner.throwIfAborted();
      // Navigation wins even if the idle deadline raced its first host event.
      if (state?.signal.aborted) continue;
      if (deadline.signal.aborted) throw deadline.signal.reason;
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      deadline.abort();
    }
  }
}

/** Legacy/injected page implementations can observe DOM-only transitions. */
export function waitForPageTransition<T>(page: BrowserPageAutomation, inspect: BrowserPageInspection<T>,
  options: BrowserPageTransitionOptions, owner: AbortSignal): Promise<T> {
  return page.waitForReadOnlyTransition
    ? page.waitForReadOnlyTransition(inspect, options, owner)
    : observePageTransition(page, inspect, options, owner);
}
