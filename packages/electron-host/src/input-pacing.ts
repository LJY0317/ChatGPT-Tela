import { setTimeout as delay } from "node:timers/promises";
import { waitOutsideRendererBudget } from "@tela/browser-host";

export const INPUT_DELAY_RANGE_MS = Object.freeze({ min: 400, max: 600 });

export const CLICK_DELAY_RANGE_MS = INPUT_DELAY_RANGE_MS;

export const CHARACTER_DELAY_RANGE_MS = Object.freeze({ min: 20, max: 30 });

export interface InputTiming {
  readonly random?: () => number;
  readonly wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly profileId?: string;
}

export function pauseForRange(
  range: { readonly min: number; readonly max: number },
  timing: InputTiming = {},
  owner?: AbortSignal,
): Promise<void> {
  const ms = range.min + Math.floor((timing.random ?? Math.random)() * (range.max - range.min + 1));
  return timing.wait ? timing.wait(ms, owner) : delay(ms, undefined, { signal: owner });
}

// A profile has one broker. Share its queue across all tabs, including
// navigation, without blocking independent profiles in the same process.
const queues = new Map<string, Set<() => void>>();

async function acquire(profile: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const pending = queues.get(profile);
  if (!pending) {
    queues.set(profile, new Set());
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const cancel = () => {
      pending.delete(grant);
      reject(signal?.reason);
    };
    const grant = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    pending.add(grant);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

export async function browserInput<T>(dispatch: () => Promise<T>, signal?: AbortSignal,
  timing: InputTiming = {}, kind: "input" | "click" = "input"): Promise<T> {
  const profile = timing.profileId ?? "";
  const pause = (owner?: AbortSignal) => pauseForRange(kind === "click" ? CLICK_DELAY_RANGE_MS : INPUT_DELAY_RANGE_MS, timing, owner);
  await waitOutsideRendererBudget(() => acquire(profile, signal));
  try {
    signal?.throwIfAborted();
    await waitOutsideRendererBudget(() => pause(signal));
    signal?.throwIfAborted();
    try {
      return await dispatch();
    } finally {
      // A partial dispatch still needs its full trailing interval on abort.
      await waitOutsideRendererBudget(() => pause());
    }
  } finally {
    const pending = queues.get(profile)!;
    const next = pending.values().next().value;
    if (next) {
      pending.delete(next);
      next();
    } else queues.delete(profile);
  }
}
