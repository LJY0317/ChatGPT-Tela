import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { withGeminiDom } from "./dom-fixture";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function waitForClose(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`fixture child ${child.pid} did not exit within ${timeoutMs}ms`)), timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

test("withGeminiDom leaves no Electron child running after normal completion or thrown error", async () => {
  let normalPid: number | undefined;
  const text = await withGeminiDom("<p>hello</p>", async page => {
    return page.evaluate("() => document.querySelector('p')?.textContent ?? ''", null);
  }, undefined, { onSpawn: pid => { normalPid = pid; } });
  expect(text).toBe("hello");
  expect(normalPid).toBeGreaterThan(0);
  expect(isAlive(normalPid!)).toBe(false);

  let failingPid: number | undefined;
  await expect(withGeminiDom("<p>boom</p>", async () => {
    throw new Error("simulated test failure");
  }, undefined, { onSpawn: pid => { failingPid = pid; } })).rejects.toThrow("simulated test failure");
  expect(failingPid).toBeGreaterThan(0);
  expect(isAlive(failingPid!)).toBe(false);

  let spawnPid: number | undefined;
  await expect(withGeminiDom("<p>never opened</p>", async () => {
    throw new Error("unexpected fixture run");
  }, undefined, { onSpawn: pid => { spawnPid = pid; throw new Error("spawn observer failed"); } })).rejects.toThrow("spawn observer failed");
  expect(spawnPid).toBeGreaterThan(0);
  expect(isAlive(spawnPid!)).toBe(false);
});

test.each(["stdin", "stdout", "stdout-in-flight"] as const)("dom-fixture.cjs exits quietly when its owner closes %s", async channel => {
  const executable = createRequire(import.meta.url)("electron") as string;
  const profile = await mkdtemp(join(tmpdir(), "tela-gemini-dom-epipe-"));
  const args = process.platform === "linux" ? ["--headless", "--ozone-platform=headless"] : [];
  if (process.platform === "linux" && process.getuid?.() === 0) args.push("--no-sandbox");
  const child = spawn(executable, [...args, fileURLToPath(new URL("./dom-fixture.cjs", import.meta.url)), profile], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const firstReply = new Promise<string>(resolve => {
    lines.on("line", line => {
      if (line.startsWith("DOM_FIXTURE ")) resolve(line);
    });
  });
  try {
    child.stdin.write(JSON.stringify({ id: 1, html: "<p>ready</p>", url: "https://gemini.google.com/app/fixture" }) + "\n");
    await firstReply;
    const closed = waitForClose(child, 5000);
    if (channel === "stdout-in-flight") {
      // An evaluation that never returns must not keep an orphan alive.
      child.stdin.write(JSON.stringify({ id: 2, source: "() => new Promise(() => {})", argument: null }) + "\n");
    }
    if (channel === "stdin") child.stdin.end();
    else { lines.close(); child.stdout.destroy(); }
    const exit = await closed;
    expect(exit.code).toBe(0);
    expect(stderr).not.toContain("EPIPE");
    expect(child.pid).toBeGreaterThan(0);
    expect(isAlive(child.pid!)).toBe(false);
  } finally {
    lines.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch {}
      await waitForClose(child, 2000).catch(() => {});
    }
    child.stdout.destroy();
    child.stderr.destroy();
    await rm(profile, { recursive: true, force: true });
  }
});


// A separate owner process lets the OS close both private transport endpoints
// without executing the owner's finally blocks or any JS shutdown callbacks.
test.each(["startup", "idle"] as const)("dom-fixture.cjs exits when its owner is killed during %s", async phase => {
  const executable = createRequire(import.meta.url)("electron") as string;
  const profile = await mkdtemp(join(tmpdir(), "tela-gemini-dom-orphan-"));
  const args = process.platform === "linux" ? ["--headless", "--ozone-platform=headless"] : [];
  if (process.platform === "linux" && process.getuid?.() === 0) args.push("--no-sandbox");
  const fixture = fileURLToPath(new URL("./dom-fixture.cjs", import.meta.url));
  const owner = spawn(process.execPath, ["-e", String.raw`
    const { spawn } = require("node:child_process");
    const { createInterface } = require("node:readline");
    const child = spawn(${JSON.stringify(executable)}, ${JSON.stringify([...args, fixture, profile])},
      { stdio: ["pipe", "pipe", 2] });
    child.stdin.on("error", () => {});
    console.log("PID " + child.pid);
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => { if (line.startsWith("DOM_FIXTURE ")) console.log("READY"); });
    child.stdin.write(JSON.stringify({ id: 1, html: "<p>ready</p>", url: "https://gemini.google.com/app/fixture" }) + "\n");
  `], { stdio: ["ignore", "pipe", "pipe"] });
  // The fixture inherits the owner's stderr. EOF here requires the fixture
  // (not just its killed owner) to release its last inherited descriptor.
  let stderr = "";
  owner.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const lines = createInterface({ input: owner.stdout });
  let fixturePid: number | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    lines.on("line", line => {
      if (line.startsWith("PID ")) {
        fixturePid = Number(line.slice(4));
        if (phase === "startup") resolve();
      } else if (line === "READY" && phase === "idle") resolve();
    });
    owner.once("exit", () => reject(new Error("owner exited before fixture readiness: " + stderr)));
  });
  try {
    await ready;
    expect(fixturePid).toBeGreaterThan(0);
    const closed = waitForClose(owner, 5000);
    owner.kill("SIGKILL");
    expect((await closed).signal).toBe("SIGKILL");
    // The orphan closes its descriptors before the OS reaps it.
    const reapDeadline = Date.now() + 1000;
    while (isAlive(fixturePid!) && Date.now() < reapDeadline) await Bun.sleep(10);
    expect(isAlive(fixturePid!)).toBe(false);
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    if (fixturePid && isAlive(fixturePid)) {
      try { process.kill(fixturePid, "SIGKILL"); } catch {}
    }
    lines.close();
    owner.stdout.destroy(); owner.stderr.destroy();
    await rm(profile, { recursive: true, force: true });
  }
}, 15000);
