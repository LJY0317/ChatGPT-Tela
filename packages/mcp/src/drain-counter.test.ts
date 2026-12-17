import { expect, test } from "bun:test";
import { McpDrainCounter } from "./drain-counter";

test("drain waits for all admitted work and supports cancellation without canceling the work", async () => {
  const counter = new McpDrainCounter();
  const first = counter.enter(), second = counter.enter();
  const abort = new AbortController();
  const canceled = counter.wait(abort.signal);
  let finished = false;
  const pending = counter.wait().then(() => { finished = true; });
  abort.abort();
  await expect(canceled).rejects.toThrow();
  first(); first();
  await Promise.resolve();
  expect(finished).toBe(false);
  second();
  await pending;
  expect(finished).toBe(true);
  await counter.wait();
});
