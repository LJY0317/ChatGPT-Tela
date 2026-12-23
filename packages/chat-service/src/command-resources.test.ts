import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendResourceNotice,
  COMMAND_LIMITS_FILENAME,
  CommandResourceGuard,
  DEFAULT_MEMORY_LIMIT_PERCENT,
  readMemoryLimitPercent,
  sampleOwnedCommandResources,
} from "./command-resources";
import { consumeProcessOutput, type ProcessOutputState } from "./process-output";

const LIMITS_PATH = join("config", COMMAND_LIMITS_FILENAME);
const GB = 1024 ** 3;
const MIN = 60 * 1000;

test("pure decision warns at 50% and 75% once each, stops above the limit, then escalates to kill", () => {
  let nowMs = 5_000;
  const guard = new CommandResourceGuard({ limitsPath: LIMITS_PATH, physicalRamBytes: 32 * GB, memoryLimitPercent: 100, now: () => nowMs });

  // Below 50%: no notice.
  expect(guard.evaluate({ memoryBytes: 15 * GB, cpuNsByPid: new Map([[1, 0]]) }))
    .toEqual({ notices: [], action: "none" });

  // At 50%: one warning, no repeat at 60%.
  nowMs += 5_000;
  const warn50 = guard.evaluate({ memoryBytes: 16 * GB, cpuNsByPid: new Map([[1, 0]]) });
  expect(warn50.action).toBe("none");
  expect(warn50.notices).toHaveLength(1);
  expect(warn50.notices[0]).toStartWith("[Tela] ");
  expect(warn50.notices[0]).toContain("16.0 GB");
  expect(warn50.notices[0]).toContain("32.0 GB");
  expect(warn50.notices[0]).toContain("cancel_process");

  nowMs += 5_000;
  expect(guard.evaluate({ memoryBytes: 20 * GB, cpuNsByPid: new Map([[1, 0]]) }))
    .toEqual({ notices: [], action: "none" });

  // At 75%: one warning, no repeat even after dropping and rising again.
  nowMs += 5_000;
  const warn75 = guard.evaluate({ memoryBytes: 24 * GB, cpuNsByPid: new Map([[1, 0]]) });
  expect(warn75.action).toBe("none");
  expect(warn75.notices).toHaveLength(1);
  expect(warn75.notices[0]).toStartWith("[Tela] ");
  expect(warn75.notices[0]).toContain("24.0 GB");
  expect(warn75.notices[0]).toContain("75%");

  nowMs += 5_000;
  expect(guard.evaluate({ memoryBytes: 10 * GB, cpuNsByPid: new Map([[1, 0]]) }))
    .toEqual({ notices: [], action: "none" });
  nowMs += 5_000;
  expect(guard.evaluate({ memoryBytes: 25 * GB, cpuNsByPid: new Map([[1, 0]]) }))
    .toEqual({ notices: [], action: "none" });

  // Above 100%: stop notice naming override file + terminate action.
  nowMs += 5_000;
  const stop = guard.evaluate({ memoryBytes: 33 * GB, cpuNsByPid: new Map([[1, 0]]) });
  expect(stop.action).toBe("terminate");
  expect(stop.notices).toHaveLength(1);
  expect(stop.notices[0]).toStartWith("[Tela] ");
  expect(stop.notices[0]).toContain("33.0 GB");
  expect(stop.notices[0]).toContain(LIMITS_PATH);
  expect(stop.notices[0]).toContain('{"version":1,"memoryLimitPercent":N}');
  expect(stop.notices[0]).toContain("ask the user");

  // Next sample still above 100%: escalate to kill without repeating the stop notice.
  nowMs += 5_000;
  const kill = guard.evaluate({ memoryBytes: 34 * GB, cpuNsByPid: new Map([[1, 0]]) });
  expect(kill).toEqual({ notices: [], action: "kill" });
});

test("pure decision scales warnings to custom memoryLimitPercent and disables stop when 0", () => {
  let nowMs = 5_000;
  const custom = new CommandResourceGuard({ limitsPath: LIMITS_PATH, physicalRamBytes: 10 * GB, memoryLimitPercent: 200, now: () => nowMs });
  // 50% of 200% (20 GB) = 10 GB.
  expect(custom.evaluate({ memoryBytes: 9.9 * GB, cpuNsByPid: new Map() }).notices).toEqual([]);
  nowMs += 5_000;
  const warn50 = custom.evaluate({ memoryBytes: 10 * GB, cpuNsByPid: new Map() });
  expect(warn50.notices).toHaveLength(1);
  expect(warn50.notices[0]).toContain("50%");
  expect(warn50.notices[0]).toContain("20.0 GB limit");
  nowMs += 5_000;
  const warn75 = custom.evaluate({ memoryBytes: 15 * GB, cpuNsByPid: new Map() });
  expect(warn75.notices).toHaveLength(1);
  expect(warn75.notices[0]).toContain("75%");
  nowMs += 5_000;
  expect(custom.evaluate({ memoryBytes: 20 * GB, cpuNsByPid: new Map() }).action).toBe("none");
  nowMs += 5_000;
  expect(custom.evaluate({ memoryBytes: 20.1 * GB, cpuNsByPid: new Map() }).action).toBe("terminate");

  // memoryLimitPercent = 0 disables stopping; warnings use physical RAM.
  const disabled = new CommandResourceGuard({ limitsPath: LIMITS_PATH, physicalRamBytes: 10 * GB, memoryLimitPercent: 0, now: () => nowMs });
  expect(disabled.evaluate({ memoryBytes: 5 * GB, cpuNsByPid: new Map() }).notices).toHaveLength(1);
  nowMs += 5_000;
  expect(disabled.evaluate({ memoryBytes: 7.5 * GB, cpuNsByPid: new Map() }).notices).toHaveLength(1);
  nowMs += 5_000;
  const huge = disabled.evaluate({ memoryBytes: 50 * GB, cpuNsByPid: new Map() });
  expect(huge).toEqual({ notices: [], action: "none" });
});

test("pure decision warns on continuous CPU >= 0.9 core at 30m, 1h, 2h, 4h and resets below 0.9", () => {
  let nowMs = 0;
  let cpuNs = 0;
  const guard = new CommandResourceGuard({ limitsPath: LIMITS_PATH, physicalRamBytes: 32 * GB, now: () => nowMs });

  // Initial baseline sample.
  expect(guard.evaluate({ memoryBytes: 100 * 1024 * 1024, cpuNsByPid: new Map([[10, cpuNs]]) }))
    .toEqual({ notices: [], action: "none" });

  const step = (minutes: number, cores: number) => {
    const dtMs = minutes * MIN;
    nowMs += dtMs;
    cpuNs += Math.round(dtMs * 1e6 * cores);
    return guard.evaluate({ memoryBytes: 100 * 1024 * 1024, cpuNsByPid: new Map([[10, cpuNs]]) });
  };

  // 29 min at 0.95 core: no warning yet.
  expect(step(29, 0.95)).toEqual({ notices: [], action: "none" });

  // 30 min: first warning (never terminates).
  const w30 = step(1, 0.95);
  expect(w30.action).toBe("none");
  expect(w30.notices).toHaveLength(1);
  expect(w30.notices[0]).toStartWith("[Tela] ");
  expect(w30.notices[0]).toContain("30 minutes");
  expect(w30.notices[0]).toContain("cancel_process");

  // 45 min: no warning.
  expect(step(15, 1.0)).toEqual({ notices: [], action: "none" });
  // 60 min (1 h): second warning.
  const w60 = step(15, 1.0);
  expect(w60.notices).toHaveLength(1);
  expect(w60.notices[0]).toContain("60 minutes");

  // 120 min (2 h): third warning.
  expect(step(30, 1.0).notices).toEqual([]);
  const w120 = step(30, 1.0);
  expect(w120.notices).toHaveLength(1);
  expect(w120.notices[0]).toContain("120 minutes");

  // 240 min (4 h): fourth warning.
  const w240 = step(120, 1.0);
  expect(w240.notices).toHaveLength(1);
  expect(w240.notices[0]).toContain("240 minutes");

  // Sample window below 0.9 core resets continuous counter and doubling threshold.
  expect(step(5, 0.5)).toEqual({ notices: [], action: "none" });
  expect(step(29, 1.0)).toEqual({ notices: [], action: "none" });
  const wReset = step(1, 1.0);
  expect(wReset.notices).toHaveLength(1);
  expect(wReset.notices[0]).toContain("30 minutes");
});

test("pure decision sums positive per-pid CPU deltas when a member exits", () => {
  let nowMs = 0;
  const guard = new CommandResourceGuard({ limitsPath: LIMITS_PATH, physicalRamBytes: 32 * GB, now: () => nowMs });

  // Baseline: pid 1 has huge accumulated CPU (1000s), pid 2 has 0.
  guard.evaluate({ memoryBytes: 0, cpuNsByPid: new Map([[1, 1000e9], [2, 0]]) });

  // Pid 1 exits (so naive total would fall), while pid 2 burns 1 core for 30 minutes.
  nowMs += 30 * MIN;
  const decision = guard.evaluate({ memoryBytes: 0, cpuNsByPid: new Map([[2, 30 * MIN * 1e6]]) });
  expect(decision.action).toBe("none");
  expect(decision.notices).toHaveLength(1);
  expect(decision.notices[0]).toContain("30 minutes");
});

test("override file sets the limit and an unusable file keeps the default", () => {
  const dir = mkdtempSync(join(tmpdir(), "tela-limits-"));
  const read = () => readMemoryLimitPercent(join(dir, "approved-roots.json"));
  try {
    expect(read()).toBe(DEFAULT_MEMORY_LIMIT_PERCENT);
    for (const percent of [0, 10, 250, 1000]) {
      writeFileSync(join(dir, COMMAND_LIMITS_FILENAME), JSON.stringify({ version: 1, memoryLimitPercent: percent }));
      expect(read()).toBe(percent);
    }
    for (const invalid of ["{not json", "null", "[]", ...[9, 1001, -1, 50.5, "50"].map(memoryLimitPercent => JSON.stringify({ version: 1, memoryLimitPercent })),
      JSON.stringify({ version: 2, memoryLimitPercent: 50 })]) {
      writeFileSync(join(dir, COMMAND_LIMITS_FILENAME), invalid);
      expect(read()).toBe(DEFAULT_MEMORY_LIMIT_PERCENT);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("appendResourceNotice always places notices on their own line", () => {
  const output: ProcessOutputState = { chunks: [Buffer.from("partial")], outputBytes: 7, baseOffset: 0, readOffset: 0, truncated: false };
  appendResourceNotice(output, "[Tela] Notice one");
  appendResourceNotice(output, "[Tela] Notice two");
  expect(consumeProcessOutput(output).output).toBe("partial\n[Tela] Notice one\n[Tela] Notice two\n");
});

test.skipIf(process.platform === "win32")("real POSIX sampler measures ~200 MB touched memory and ~1 CPU core", async () => {
  // 1) Memory measurement (~200 MB allocated and touched page-by-page).
  const memChild = spawn(process.execPath, [
    "-e",
    "const b = new Uint32Array((200 * 1024 * 1024) / 4); for (let i = 0; i < b.length; i += 1024) b[i] = (i * 2654435761) >>> 0; (globalThis as any).__b = b; console.log('READY'); setInterval(() => { if (b[0] === 999999999) console.log(b[0]); }, 1000);",
  ], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      memChild.once("error", reject);
      memChild.once("exit", code => reject(Error(`memChild exited early with ${code}`)));
      memChild.stdout.on("data", chunk => {
        buf += String(chunk);
        if (buf.includes("READY")) resolve();
      });
    });
    const sample = sampleOwnedCommandResources(memChild.pid!);
    expect(sample).toBeDefined();
    const mb = sample!.memoryBytes / (1024 * 1024);
    expect(mb).toBeGreaterThan(150);
    expect(mb).toBeLessThan(380);
  } finally {
    if (memChild.pid) try { process.kill(-memChild.pid, "SIGKILL"); } catch { /* Already exited. */ }
  }

  // 2) CPU measurement (~1 busy core).
  const cpuChild = spawn(process.execPath, ["-e", "while (true) {}"], { detached: true, stdio: "ignore" });
  try {
    await new Promise<void>((resolve, reject) => {
      cpuChild.once("spawn", resolve);
      cpuChild.once("error", reject);
    });
    await Bun.sleep(150);
    const t1 = performance.now();
    const s1 = sampleOwnedCommandResources(cpuChild.pid!);
    await Bun.sleep(600);
    const t2 = performance.now();
    const s2 = sampleOwnedCommandResources(cpuChild.pid!);
    expect(s1).toBeDefined();
    expect(s2).toBeDefined();
    let deltaCpuNs = 0;
    for (const [pid, cpuNs] of s2!.cpuNsByPid) {
      const prev = s1!.cpuNsByPid.get(pid) ?? 0;
      if (cpuNs > prev) deltaCpuNs += cpuNs - prev;
    }
    const avgCores = (deltaCpuNs / 1e6) / (t2 - t1);
    expect(avgCores).toBeGreaterThan(0.6);
    expect(avgCores).toBeLessThan(1.6);
  } finally {
    if (cpuChild.pid) try { process.kill(-cpuChild.pid, "SIGKILL"); } catch { /* Already exited. */ }
  }
}, 30_000);

test.skipIf(process.platform !== "win32")("Windows job tracks and terminates a grandchild whose parent exited", async () => {
  const helper = `
    import { spawn } from "node:child_process";
    import { createWindowsProcessJob } from ${JSON.stringify(join(import.meta.dir, "command-resources.ts"))};
    const job = createWindowsProcessJob();
    if (!job) throw new Error("failed to create Windows job");
    try {
      const shell = spawn("cmd.exe", ["/d", "/s", "/c", "start /b ping -n 60 127.0.0.1"], { stdio: "ignore", windowsHide: true });
      await new Promise<void>(resolve => shell.once("exit", () => resolve()));
      await Bun.sleep(300);
      const before = job.listMemberPids() ?? [];
      if (before.length === 0) throw new Error("expected surviving grandchild in job");
      const sample = job.sample();
      if (!sample || sample.memoryBytes <= 0) throw new Error("expected non-zero job memory sample");
      if (!job.terminateMembers()) throw new Error("terminateMembers failed");
      await Bun.sleep(300);
      const after = job.listMemberPids() ?? [];
      if (after.length !== 0) throw new Error("expected empty job after termination, got: " + after.join(","));
      console.log("OK");
    } finally {
      job.close();
    }
  `;
  const proc = Bun.spawn([process.execPath, "-e", helper], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect({ code, stdout: stdout.trim(), stderr: stderr.trim() }).toEqual({ code: 0, stdout: "OK", stderr: "" });
}, 30_000);
