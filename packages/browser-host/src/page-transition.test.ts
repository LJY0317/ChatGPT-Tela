import { expect, test } from "bun:test";
import { waitForUiRecheck } from "./page-transition";

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

test("UI recheck keeps the event result and cancels only the losing waiter on a presentation tick", async () => {
  const owner = new AbortController();
  expect(await waitForUiRecheck(async () => 7, owner.signal)).toBe(7);
  let waiter: AbortSignal | undefined;
  expect(await waitForUiRecheck(signal => {
    waiter = signal;
    return untilAborted(signal);
  }, owner.signal, 10)).toBeUndefined();
  expect(waiter?.aborted).toBe(true);
  expect(owner.signal.aborted).toBe(false);
});

test("UI recheck propagates owner cancellation and non-timeout errors", async () => {
  const owner = new AbortController();
  const stopped = new Error("owner stopped");
  const waiting = waitForUiRecheck(untilAborted, owner.signal);
  owner.abort(stopped);
  await expect(waiting).rejects.toBe(stopped);
  const failed = new Error("renderer failed");
  await expect(waitForUiRecheck(async () => { throw failed; })).rejects.toBe(failed);
});
