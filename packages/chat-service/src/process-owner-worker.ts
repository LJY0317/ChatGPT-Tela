import { createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { totalmem } from "node:os";
import { dirname, join } from "node:path";
import { lstatSync, mkdirSync } from "node:fs";
import { ChatWorkspaceRegistry } from "./workspaces";
import { ChatManagedWorktreeManager, type ManagedChatWorktreeConfig } from "./worktrees";
import { parseChatApprovedRootsConfig } from "./config";
import { resolveWorkspaceDirectory } from "./paths";
import { readBoundedProcessState, writeExclusiveProcessState } from "./process-state";
import { consumeProcessOutput, type ProcessOutputState } from "./process-output";
import { ProcessExecutionJournal } from "./process-execution-journal";
import { startProcessOwnerControl } from "./process-owner";
import type { ProcessOperationState } from "./processes";
import { commandInvocation } from "./command-environment";
import { assertTerminalSupported, commandIdentity, commandInput, commandInputAvailable, spawnCommand, terminalRequested, type CommandChild } from "./command-terminal";
import {
  appendResourceNotice,
  commandLimitsPath,
  CommandResourceGuard,
  createWindowsProcessJob,
  DEFAULT_SAMPLE_INTERVAL_MS,
  readMemoryLimitPercent,
  sampleOwnedCommandResources,
  type WindowsProcessJob,
} from "./command-resources";

interface Bootstrap {
  readonly version: 1;
  readonly operationId: string;
  readonly storePath: string;
  readonly workspaceStorePath: string;
  readonly approvedRootsPath: string;
  readonly managedWorktrees?: ManagedChatWorktreeConfig;
  readonly command: string;
  readonly workingDirectory?: string;
  readonly interactive?: boolean;
  readonly tty?: boolean;
  readonly columns?: number;
  readonly rows?: number;
}

/** Test seam only; the packaged worker always uses the real machine and interval. */
export interface ResourceGuardOverrides {
  readonly sampleIntervalMs?: number;
  readonly physicalRamBytes?: number;
}

/** Only the freshly spawned, isolated owned-process tree is eligible. */
export async function terminateOwnedProcessTree(pid: number, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid < 1) throw Error("invalid owned process identity");
  if (process.platform === "win32") {
    // Windows has no POSIX process groups; taskkill /T targets this exact owned tree.
    await new Promise<void>((resolve, reject) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      killer.once("error", reject);
      killer.once("close", code => code === 0 ? resolve() : reject(Error("owned tree cancellation failed")));
    });
  } else {
    // The owned shell is a new session/group leader, never the worker's group.
    // The group outlives a shell that exited before its children.
    process.kill(-pid, signal);
  }
}

/** Called only through the verified Chat executable's private operation-owner role. */
export async function runProcessOwnerWorker(guardOverrides: ResourceGuardOverrides = {}): Promise<void> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk); bytes += buffer.length;
    if (bytes > 128 * 1024) throw new Error("worker bootstrap exceeds its bound");
    chunks.push(buffer);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Bootstrap;
  if (input.version !== 1 || typeof input.command !== "string" || !input.command.trim()
    || input.command.includes("\0") || Buffer.byteLength(input.command) > 64 * 1024) throw new Error("invalid worker bootstrap");
  const store = JSON.parse(readBoundedProcessState(input.storePath, 1024 * 1024).toString("utf8"));
  if (store.version !== 2 || !Number.isSafeInteger(store.nextSessionId) || store.nextSessionId < 1
    || store.nextSessionId >= Number.MAX_SAFE_INTEGER || !Array.isArray(store.operations) || store.operations.length > 256
    || typeof store.requestKey !== "string" || !/^[a-f0-9]{64}$/.test(store.requestKey)) throw new Error("invalid worker reservation store");
  const matches = store.operations.filter((row: { operationId: string }) => row.operationId === input.operationId);
  if (matches.length !== 1) throw new Error("worker reservation is missing or ambiguous");
  const operation = matches[0];
  if (operation.executionMode !== "owned-worker-v1" || operation.state !== "starting"
    || !Number.isSafeInteger(operation.sessionId) || operation.sessionId < 1
    || operation.sessionId >= store.nextSessionId) throw new Error("operation is not reserved for an owner worker");
  const workspace = () => {
    const approved = parseChatApprovedRootsConfig(JSON.parse(readBoundedProcessState(input.approvedRootsPath, 128 * 1024).toString("utf8")));
    const workspaces = new ChatWorkspaceRegistry({ allowedRoots: approved.roots, storePath: input.workspaceStorePath,
      ...(input.managedWorktrees ? { managedRoots: [input.managedWorktrees.managedRoot], createManagedRoots: false } : {}) });
    const opened = workspaces.get(operation.workspaceId);
    if (opened.kind === "user") return opened;
    if (!input.managedWorktrees) throw new Error("managed workspace ownership is unavailable");
    return new ChatManagedWorktreeManager({ ...input.managedWorktrees, workspaces, createManagedRoot: false })
      .requireActiveWorkspace(opened.id);
  };
  const root = workspace();
  const cwd = resolveWorkspaceDirectory(root.root, input.workingDirectory);
  const tty = terminalRequested(input);
  const interactive = !!tty || input.interactive === true;
  if (tty) assertTerminalSupported();
  const fingerprint = createHmac("sha256", Buffer.from(store.requestKey, "hex"))
    .update(commandIdentity(root.id, cwd, input.command, interactive, tty)).digest("hex");
  if (fingerprint !== operation.requestFingerprint) throw new Error("worker command does not match reservation");
  const journal = new ProcessExecutionJournal({ root: `${input.storePath}.executions`, key: store.requestKey });
  const claim = journal.reserve({ operationId: operation.operationId, workspaceId: root.id,
    launchingServerId: operation.serverInstanceId, requestFingerprint: fingerprint });
  const secret = createHmac("sha256", store.requestKey).update(`tela-owner-control-v1\0${claim.ownerId}`).digest("hex");
  const output: ProcessOutputState = { chunks: [], outputBytes: 0, baseOffset: 0, readOffset: 0, truncated: false };
  let state: ProcessOperationState = "starting", child: CommandChild | undefined;
  let exitCode: number | undefined, signal: string | undefined, endedAt: string | undefined;
  let windowsJob: WindowsProcessJob | undefined;
  let sampleTimer: ReturnType<typeof setInterval> | undefined;
  const completionWaiters = new Set<() => void>();
  /** The Windows job also holds children whose parents exited; taskkill cannot reach those. */
  const terminateCommand = async (pid: number, signal?: NodeJS.Signals): Promise<void> => {
    if (!windowsJob?.terminateMembers()) await terminateOwnedProcessTree(pid, signal);
  };
  const waitForCompletion = (observationSignal?: AbortSignal, duration?: number): Promise<void> => {
    if (!["starting", "running"].includes(state) || observationSignal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer !== undefined) clearTimeout(timer);
        completionWaiters.delete(finish);
        observationSignal?.removeEventListener("abort", finish);
        resolve();
      };
      completionWaiters.add(finish);
      observationSignal?.addEventListener("abort", finish, { once: true });
      if (duration !== undefined) timer = setTimeout(finish, duration);
    });
  };
  const snapshot = (consume = false) => {
    const collected = consume ? consumeProcessOutput(output) : { output: "", truncated: false };
    return { operationId: claim.operationId, workspaceId: claim.workspaceId, serverInstanceId: claim.launchingServerId,
      sessionId: operation.sessionId, state, startedAt: operation.startedAt, updatedAt: endedAt ?? operation.startedAt,
      ...(child?.pid ? { pid: child.pid } : {}), ...(endedAt ? { endedAt } : {}),
      ...(exitCode === undefined ? {} : { exitCode }), ...(signal ? { signal } : {}),
      ioAvailable: state === "running" && !!child && interactive && commandInputAvailable(child),
      output: collected.output, outputTruncated: collected.truncated, outputRecovered: false };
  };
  const control = await startProcessOwnerControl({ binding: { ownerId: claim.ownerId, operationId: claim.operationId, workspaceId: claim.workspaceId }, secret, authority: {
    status: () => snapshot(),
    async wait(duration, observationSignal) {
      await waitForCompletion(observationSignal, duration);
      return snapshot(!observationSignal.aborted);
    },
    async awaitCompletion(observationSignal) {
      await waitForCompletion(observationSignal);
      return snapshot();
    },
    write(chars) {
      workspace(); // Fresh approval and directory identity before new input authority.
      if (state !== "running" || !child || !interactive) throw new Error("worker input is not available");
      commandInput(child, chars);
    },
    terminalInput(chars, dimensions) {
      workspace();
      if (state !== "running" || !child || !tty) throw new Error("worker terminal input is not available");
      commandInput(child, chars, dimensions);
    },
    async cancelOwnedExecution() {
      // This worker started the tree itself. Its folder may already be gone and
      // its shell may have exited; neither makes the remaining work unowned.
      if (state !== "starting" && state !== "running") return snapshot();
      if (!child?.pid) throw Error("owned execution has no started process");
      await terminateCommand(child.pid);
      // Signal delivery is not terminal completion (the child can ignore TERM
      // or keep inherited pipes open). Keep the owner reachable for status.
      return snapshot();
    },
  } });
  const settle = (code: number | null, terminated: NodeJS.Signals | null, failed = false) => {
    endedAt = new Date().toISOString(); exitCode = code ?? -1; signal = terminated ?? undefined;
    try {
      if (failed) {
        state = "spawn_failed";
        journal.publishCompletion(claim, { state, endedAt });
      } else {
        const retained = Buffer.concat(output.chunks);
        const path = join(`${input.storePath}.results`, `${claim.operationId}.bin`);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        if (lstatSync(dirname(path)).isSymbolicLink()) throw new Error("unsafe result directory");
        writeExclusiveProcessState(path, retained);
        const resultFingerprint = createHmac("sha256", Buffer.from(store.requestKey, "hex"))
          .update(JSON.stringify(["tela-chat-result-v1", claim.operationId, claim.workspaceId])).update(retained).digest("hex");
        state = terminated ? "signaled" : "exited";
        journal.publishCompletion(claim, terminated
          ? { state: "signaled", endedAt, signal: terminated, resultFingerprint, resultTruncated: output.truncated }
          : { state: "exited", endedAt, exitCode: code ?? -1, resultFingerprint, resultTruncated: output.truncated });
      }
    } catch { state = "unknown"; }
    for (const waiter of [...completionWaiters]) waiter();
  };
  const resourceGuard = new CommandResourceGuard({
    physicalRamBytes: guardOverrides.physicalRamBytes ?? totalmem(),
    memoryLimitPercent: readMemoryLimitPercent(input.approvedRootsPath),
    limitsPath: commandLimitsPath(input.approvedRootsPath),
  });
  const checkResources = () => {
    if (state !== "running" || !child?.pid) return;
    const sample = sampleOwnedCommandResources(child.pid, windowsJob);
    if (!sample) return;
    const { notices, action } = resourceGuard.evaluate(sample);
    for (const notice of notices) appendResourceNotice(output, notice);
    // The tree may end between the sample and the signal.
    if (action !== "none") terminateCommand(child.pid, action === "kill" ? "SIGKILL" : "SIGTERM").catch(() => {});
  };
  try {
    journal.publishLive(claim, control.descriptor);
    const invocation = commandInvocation(input.command, { cwd, workspaceRoot: root.root });
    windowsJob = createWindowsProcessJob();
    try {
      child = spawnCommand(invocation, cwd, { interactive, ...(tty ? { tty } : {}), detached: process.platform !== "win32" }, output);
    } catch {
      settle(null, null, true);
      throw new Error("worker could not start the requested command");
    }
    child.once("spawn", () => {
      state = "running";
      process.stdout.write("TELA_OPERATION_READY\n");
      sampleTimer = setInterval(checkResources, guardOverrides.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS);
    });
    child.once("error", () => {
      if (child?.pid === undefined) settle(null, null, true);
      else {
        // A PTY observation/close failure after spawn cannot attest a
        // failed launch. Leave the reservation unresolved, never replay.
        output.truncated = true;
        state = "unknown";
        for (const waiter of [...completionWaiters]) waiter();
      }
    });
    child.once("close", (code, terminated) => { if (state === "starting" || state === "running") settle(code, terminated); });
    await waitForCompletion();
  } finally {
    clearInterval(sampleTimer);
    windowsJob?.close();
    await control.close();
  }
}
