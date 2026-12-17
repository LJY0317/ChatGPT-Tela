import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Coordinates product-neutral renderer preparation budgets with serialized
 * per-profile browser input queues so queue/pacing waits do not consume
 * renderer execution deadlines.
 */
export interface InputQueueWaitObserver {
  suspend(): () => void;
}

const inputQueueWaitObserver = new AsyncLocalStorage<InputQueueWaitObserver>();

export function withInputQueueWaitObserver<T>(
  observer: InputQueueWaitObserver,
  run: () => Promise<T>,
): Promise<T> {
  return inputQueueWaitObserver.run(observer, run);
}

export async function waitOutsideRendererBudget<T>(wait: () => Promise<T>): Promise<T> {
  const resume = inputQueueWaitObserver.getStore()?.suspend();
  try {
    return await wait();
  } finally {
    resume?.();
  }
}
