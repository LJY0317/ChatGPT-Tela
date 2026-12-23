import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_LIMITS_FILENAME } from "./command-resources";
import { terminateOwnedProcessTree } from "./process-owner-worker";
import { createChatToolRuntime } from "./tools";

test("cancellation ends only the isolated owned shell and its noninteractive descendant", async () => {
  if (process.platform === "win32") return; // Windows taskkill /T needs separate platform acceptance.
  const child = spawn("/bin/sh", ["-c", "sh -c 'sleep 60 & wait' & wait"], {
    detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve); child.once("error", reject);
    });
    child.stdin.end(); // Noninteractive stdin is already closed before cancellation.
    expect(child.pid).toBeGreaterThan(0);
    const closed = new Promise<void>(resolve => child.once("close", resolve));
    await terminateOwnedProcessTree(child.pid!);
    await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(Error("owned tree did not close")), 3000))]);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  } finally {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* Fixture already ended. */ }
    }
  }
});

test("a runaway command can be cancelled after its shell exited and its folder was removed", async () => {
  if (process.platform === "win32") return; // The fixture launches the worker through a POSIX script.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tela-runaway-"))), state = join(base, "state"), folder = join(base, "worktree");
  mkdirSync(state); mkdirSync(folder);
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const worker = join(base, "worker"), runner = join(base, "worker.ts"), approvedRootsPath = join(state, "approved-roots.json");
  writeFileSync(runner, `import { runProcessOwnerWorker } from ${JSON.stringify(join(import.meta.dir, "process-owner-worker.ts"))}; await runProcessOwnerWorker();\n`);
  writeFileSync(worker, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(runner)} "$@"\n`, { mode: 0o700 });
  writeFileSync(approvedRootsPath, JSON.stringify({ version: 1, roots: [base] }));
  const runtime = createChatToolRuntime({ allowedRoots: [base], stateRoot: state,
    ownerWorker: { executable: worker, workspaceStorePath: join(state, "workspaces-v1.json"), approvedRootsPath } });
  let pid = 0;
  try {
    const workspace = runtime.workspaces.open(folder);
    const pidFile = join(base, "pid");
    const started = await runtime.call("exec_command", { workspace_id: workspace.id,
      cmd: `sleep 120 & echo $! > ${quote(pidFile)}`, yield_time_ms: 500 }) as { operationId: string; state: string };
    expect(started.state).toBe("running");
    pid = Number(readFileSync(pidFile, "utf8"));
    rmSync(folder, { recursive: true });
    expect(await runtime.maintenanceProcesses()).toMatchObject([{ workspaceName: "worktree", state: "running", liveness: "alive" }]);
    await expect(runtime.call("process_status", { workspace_id: workspace.id, operation_id: started.operationId })).rejects.toThrow("no longer available");
    await expect(runtime.call("cancel_process", { workspace_id: "other", operation_id: started.operationId })).rejects.toThrow("unknown process operation");
    await runtime.call("cancel_process", { workspace_id: workspace.id, operation_id: started.operationId });
    await runtime.processes.waitUntilResolved(AbortSignal.timeout(5000));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await runtime.maintenanceProcesses()).toEqual([]);
  } finally {
    if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* Already ended. */ }
    await runtime.close();
    if (existsSync(base)) rmSync(base, { recursive: true, force: true });
  }
}, 30000);

test("resource guard stops a runaway command above the injected memory limit and retains the notice", async () => {
  if (process.platform === "win32") return; // The fixture launches the worker through a POSIX script.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tela-mem-guard-"))), state = join(base, "state"), folder = join(base, "worktree");
  mkdirSync(state); mkdirSync(folder);
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const worker = join(base, "worker"), runner = join(base, "worker.ts"), approvedRootsPath = join(state, "approved-roots.json");
  writeFileSync(
    runner,
    `import { runProcessOwnerWorker } from ${JSON.stringify(join(import.meta.dir, "process-owner-worker.ts"))};\n`
    + `await runProcessOwnerWorker({ sampleIntervalMs: 200, physicalRamBytes: 120 * 1024 * 1024 });\n`,
  );
  writeFileSync(worker, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(runner)} "$@"\n`, { mode: 0o700 });
  writeFileSync(approvedRootsPath, JSON.stringify({ version: 1, roots: [base] }));
  // 50% of 120 MB = 60 MB limit; child allocates and touches 120 MB (< 400 MB test ceiling).
  writeFileSync(join(state, COMMAND_LIMITS_FILENAME), JSON.stringify({ version: 1, memoryLimitPercent: 50 }));
  const runtime = createChatToolRuntime({ allowedRoots: [base], stateRoot: state,
    ownerWorker: { executable: worker, workspaceStorePath: join(state, "workspaces-v1.json"), approvedRootsPath } });
  let workspaceId = "", operationId = "";
  try {
    const workspace = runtime.workspaces.open(folder);
    workspaceId = workspace.id;
    const cmd = `${quote(process.execPath)} -e "const b = new Uint32Array((120 * 1024 * 1024) / 4); for (let i = 0; i < b.length; i += 1024) b[i] = (i * 2654435761) >>> 0; globalThis.__b = b; console.log('ALLOCATED'); setInterval(() => { if (b[0] === 999999999) console.log(b[0]); }, 1000);"`;
    const started = await runtime.call("exec_command", { workspace_id: workspace.id, cmd, yield_time_ms: 5000 }) as {
      operationId: string; state: string; output: string;
    };
    operationId = started.operationId;
    await runtime.processes.waitUntilResolved(AbortSignal.timeout(10_000));
    const final = await runtime.call("process_status", { workspace_id: workspace.id, operation_id: started.operationId, include_output: true }) as {
      state: string; signal?: string; output: string;
    };
    expect(final.state).toBe("signaled");
    expect(final.output).toContain("[Tela] Stopped command:");
    expect(final.output).toContain(join(state, COMMAND_LIMITS_FILENAME));
  } finally {
    if (workspaceId && operationId) {
      try { await runtime.call("cancel_process", { workspace_id: workspaceId, operation_id: operationId }); } catch { /* Already stopped. */ }
      try { await runtime.processes.waitUntilResolved(AbortSignal.timeout(3_000)); } catch { /* Best-effort cleanup. */ }
    }
    await runtime.close();
    if (existsSync(base)) rmSync(base, { recursive: true, force: true });
  }
}, 30_000);
