import { describe, expect, test } from "bun:test";
import { waitOutsideRendererBudget } from "@tela/browser-host";
import { prepareApprovalWithinDeadline, type ApprovalPreparationTiming } from "./approval-preparation";

describe("prepareApprovalWithinDeadline", () => {
  test("same-profile serial queue wait longer than renderer budget does not time out preparation", async () => {
    let timing: ApprovalPreparationTiming | undefined;
    const result = await prepareApprovalWithinDeadline(async signal => {
      await waitOutsideRendererBudget(() => new Promise<void>(resolve => setTimeout(resolve, 140)));
      signal.throwIfAborted();
      return "ready";
    }, undefined, 0, measured => { timing = measured; }, 60);
    expect(result).toBe("ready");
    expect(timing).toBeDefined();
    expect(timing!.queueWaitMs).toBeGreaterThanOrEqual(100);
    expect(timing!.rendererDurationMs).toBeLessThan(60);
  });

  test("hung renderer work after queue wait still exhausts the renderer budget", async () => {
    let timing: ApprovalPreparationTiming | undefined;
    let lateResolved = false;
    await expect(prepareApprovalWithinDeadline(async () => {
      await waitOutsideRendererBudget(() => new Promise<void>(resolve => setTimeout(resolve, 90)));
      await new Promise<void>(resolve => setTimeout(() => { lateResolved = true; resolve(); }, 150));
      return "late";
    }, undefined, 0, measured => { timing = measured; }, 50)).rejects.toMatchObject({
      name: "TimeoutError",
      message: "ChatGPT approval preparation timed out before input dispatch",
    });
    expect(lateResolved).toBe(false);
    expect(timing!.queueWaitMs).toBeGreaterThanOrEqual(60);
    expect(timing!.rendererDurationMs).toBeGreaterThanOrEqual(35);
  });

  test("owner cancellation aborts immediately while waiting in the serial input queue", async () => {
    const owner = new AbortController();
    const started = performance.now();
    const pending = prepareApprovalWithinDeadline(async signal => {
      await waitOutsideRendererBudget(() => new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
      return "never";
    }, owner.signal, 0, undefined, 50);
    setTimeout(() => owner.abort(new DOMException("Owner ended", "AbortError")), 25);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - started).toBeLessThan(150);
  });
});
