import { expect, test } from "bun:test";
import { RemoteMcpIngressController } from "./remote-mcp-ingress";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function until(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() >= deadline) throw Error(message);
    await Bun.sleep(2);
  }
}

test("disabled startup never binds or acquires; explicit release is limited to the configured owned route", async () => {
  let allowed = false, starts = 0, releases = 0, closes = 0;
  const ingress = new RemoteMcpIngressController({
    configured: true, allowed: () => allowed,
    async start() { starts++; return { async drain() {}, async close() { closes++; } }; },
    async releaseOwnedRoute() { releases++; return "absent"; },
  });
  try {
    ingress.apply();
    await until(() => ingress.observation.routeState === "absent", "disabled cleanup not observed");
    expect(ingress.observation).toEqual({ transportState: "not-listening", routeState: "absent" });
    expect(starts).toBe(0);
    expect(releases).toBe(1);
    allowed = true;
    ingress.apply();
    await until(() => ingress.observation.transportState === "listening", "enable not observed");
    expect(ingress.observation.routeState).toBe("present");
    expect(starts).toBe(1);
    allowed = false;
    ingress.apply();
    await until(() => ingress.observation.routeState === "absent", "disable not observed");
    expect(starts).toBe(1);
    expect(closes).toBe(1);
    expect(releases).toBe(2);
  } finally { await ingress.shutdown(); }
});

test("rapid re-enable waits for the exact draining listener; never starts a second live listener", async () => {
  let allowed = true, starts = 0, closes = 0;
  const pending = deferred(), draining = deferred();
  const ingress = new RemoteMcpIngressController({
    configured: true, allowed: () => allowed,
    async start() {
      starts++;
      return {
        async drain() { draining.resolve(); await pending.promise; },
        async close() { closes++; },
      };
    },
  });
  try {
    ingress.apply();
    await until(() => ingress.observation.transportState === "listening", "initial start");
    allowed = false; ingress.apply(); await draining.promise;
    expect(ingress.observation.transportState).toBe("draining");
    expect(closes).toBe(0);
    allowed = true; ingress.apply();
    expect(starts).toBe(1);
    pending.resolve();
    await until(() => starts === 2 && ingress.observation.transportState === "listening", "re-enable");
    expect(closes).toBe(1);
    expect(ingress.observation.routeState).toBe("external");
  } finally { pending.resolve(); await ingress.shutdown(); }
  expect(closes).toBe(2);
});

test("disable during pending startup cancels its attempt and does not retry while off", async () => {
  let allowed = true, starts = 0, releases = 0;
  const entered = deferred();
  const ingress = new RemoteMcpIngressController({
    configured: true, allowed: () => allowed, retryMs: 10,
    async start(signal) {
      starts++; entered.resolve();
      await new Promise<void>((_, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      throw Error("unexpected");
    },
    async releaseOwnedRoute() { releases++; return "absent"; },
  });
  try {
    ingress.apply(); await entered.promise;
    allowed = false; ingress.apply();
    await until(() => ingress.observation.routeState === "absent", "aborted start cleanup");
    expect(ingress.observation.transportState).toBe("unknown");
    await Bun.sleep(40);
    expect(starts).toBe(1);
    expect(releases).toBe(1);
  } finally { await ingress.shutdown(); }
});

test("drifted or unverifiable route is never reported removed; retry only by owner request", async () => {
  let calls = 0;
  const ingress = new RemoteMcpIngressController({
    configured: true, allowed: () => false,
    async start() { throw Error("must not start"); },
    async releaseOwnedRoute() {
      calls++;
      if (calls === 1) return "preserved";
      if (calls === 2) throw Error("inspection unavailable");
      return "absent";
    },
  });
  try {
    ingress.apply();
    await until(() => ingress.observation.routeState === "preserved", "foreign route");
    expect(ingress.observation.transportState).toBe("not-listening");
    ingress.apply();
    await until(() => calls === 2 && ingress.observation.routeState === "unknown", "unknown route");
    ingress.apply();
    await until(() => ingress.observation.routeState === "absent", "verified route removal");
    expect(calls).toBe(3);
  } finally { await ingress.shutdown(); }
});

test("partial listener close failure preserves its owner until retry completes", async () => {
  let allowed = true, starts = 0, closes = 0, releases = 0;
  const ingress = new RemoteMcpIngressController({
    configured: true, allowed: () => allowed,
    async start() { starts++; return { async drain() {}, async close() {
      if (++closes === 1) throw Error("partial cleanup");
    } }; },
    async releaseOwnedRoute() { releases++; return "absent"; },
  });
  try {
    ingress.apply();
    await until(() => ingress.observation.transportState === "listening", "initial start");
    allowed = false; ingress.apply();
    await until(() => ingress.observation.transportState === "cleanup-failed", "cleanup failure");
    expect(releases).toBe(0);
    ingress.apply();
    await until(() => ingress.observation.routeState === "absent", "retry");
    expect(starts).toBe(1); expect(closes).toBe(2); expect(releases).toBe(1);
  } finally { await ingress.shutdown(); }
});

test("no configuration never calls a public start or route manager", async () => {
  const ingress = new RemoteMcpIngressController({
    configured: false, allowed: () => true,
    async start() { throw Error("must not start"); },
    async releaseOwnedRoute() { throw Error("must not release"); },
  });
  ingress.apply(); await ingress.shutdown();
  expect(ingress.observation).toEqual({ transportState: "unconfigured", routeState: "unconfigured" });
});

test("a failed startup attempt is retired before an enabled retry and ordinary shutdown keeps the route", async () => {
  const signals: AbortSignal[] = [];
  let closes = 0, releases = 0;
  const ingress = new RemoteMcpIngressController({
    configured: true, allowed: () => true, retryMs: 5,
    async start(signal) {
      signals.push(signal);
      if (signals.length === 1) throw Error("startup verification failed");
      return { async drain() {}, async close() { closes++; } };
    },
    async releaseOwnedRoute() { releases++; return "absent"; },
  });
  try {
    ingress.apply();
    await until(() => ingress.observation.transportState === "listening", "enabled retry");
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(ingress.observation.routeState).toBe("present");
  } finally { await ingress.shutdown(); }
  expect(signals[1]?.aborted).toBe(true);
  expect(closes).toBe(1);
  expect(releases).toBe(0);
});
