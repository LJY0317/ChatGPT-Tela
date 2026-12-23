import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminateOwnedProcessTree, windowsOrphanTreeScript } from "./process-owner-worker";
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

test("Windows ends only children created while the exited shell held its PID", () => {
  const script = windowsOrphanTreeScript(4321, { startedAt: 1000, exitedAt: 2000.9 });
  expect(script).toContain("ParentProcessId=4321'");
  expect(script).toContain("FromUnixTimeMilliseconds(1000)");
  expect(script).toContain("FromUnixTimeMilliseconds(2000)");
  expect(script).toContain("taskkill.exe /PID $child.ProcessId /T /F");
});

test("Windows cancellation reaches a child whose shell already exited", async () => {
  if (process.platform !== "win32") return;
  const startedAt = Date.now();
  const shell = spawn("cmd.exe", ["/d", "/s", "/c", "start /b ping -n 60 127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const closed = new Promise<void>(resolve => shell.once("close", () => resolve()));
  await new Promise<void>(resolve => shell.once("exit", () => resolve()));
  await terminateOwnedProcessTree(shell.pid!, { startedAt, exitedAt: Date.now() });
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(Error("orphaned child still runs")), 5000))]);
}, 30000);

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
