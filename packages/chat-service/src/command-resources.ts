import { dlopen, FFIType, ptr } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendProcessOutput, type ProcessOutputState } from "./process-output";
import { readBoundedProcessState } from "./process-state";

export const COMMAND_LIMITS_FILENAME = "command-limits-v1.json";
/** Leaves room for the system and other apps, whose memory the command shares. */
export const DEFAULT_MEMORY_LIMIT_PERCENT = 75;
export const DEFAULT_SAMPLE_INTERVAL_MS = 5_000;
export const CPU_WARN_CORES = 0.9;
export const CPU_INITIAL_WARN_MS = 30 * 60 * 1000;

export interface ResourceSample {
  readonly memoryBytes: number;
  readonly cpuNsByPid: ReadonlyMap<number, number>;
}

export type ResourceAction = "none" | "terminate" | "kill";

export interface ResourceDecision {
  readonly notices: readonly string[];
  readonly action: ResourceAction;
}

/** Optional owner file next to the approved roots. */
export function commandLimitsPath(approvedRootsPath: string): string {
  return join(dirname(approvedRootsPath), COMMAND_LIMITS_FILENAME);
}

/** An unusable file never blocks a command. */
export function readMemoryLimitPercent(approvedRootsPath: string): number {
  try {
    const value = JSON.parse(readBoundedProcessState(commandLimitsPath(approvedRootsPath), 16 * 1024).toString("utf8"));
    const percent = value.memoryLimitPercent;
    if (value.version === 1 && Number.isSafeInteger(percent) && (percent === 0 || (percent >= 10 && percent <= 1000))) return percent;
  } catch { /* Missing or unreadable: use the default. */ }
  return DEFAULT_MEMORY_LIMIT_PERCENT;
}

function formatGb(bytes: number): string {
  const gb = bytes / (1024 ** 3);
  if (gb >= 10) return gb.toFixed(1);
  if (gb >= 0.1) return gb.toFixed(2);
  return gb.toFixed(3);
}

export class CommandResourceGuard {
  readonly #physicalRamBytes: number;
  readonly #memoryLimitPercent: number;
  readonly #limitsPath: string;
  readonly #now: () => number;
  #warned50 = false;
  #warned75 = false;
  #stopSent = false;
  #prevAtMs: number | undefined;
  #prevCpuNsByPid: ReadonlyMap<number, number> | undefined;
  #continuousHighCpuMs = 0;
  #nextCpuWarnMs = CPU_INITIAL_WARN_MS;

  constructor(options: {
    readonly physicalRamBytes: number;
    readonly memoryLimitPercent?: number;
    readonly limitsPath: string;
    readonly now?: () => number;
  }) {
    this.#physicalRamBytes = options.physicalRamBytes;
    this.#memoryLimitPercent = options.memoryLimitPercent ?? DEFAULT_MEMORY_LIMIT_PERCENT;
    this.#limitsPath = options.limitsPath;
    this.#now = options.now ?? Date.now;
  }

  evaluate(sample: ResourceSample): ResourceDecision {
    const atMs = this.#now();
    const notices: string[] = [];
    let action: ResourceAction = "none";

    if (Number.isFinite(this.#physicalRamBytes) && this.#physicalRamBytes > 0
      && Number.isFinite(sample.memoryBytes) && sample.memoryBytes >= 0) {
      const stopLimitBytes = this.#memoryLimitPercent > 0
        ? this.#physicalRamBytes * (this.#memoryLimitPercent / 100)
        : undefined;
      const warningBaseBytes = stopLimitBytes ?? this.#physicalRamBytes;
      const warn50Bytes = warningBaseBytes * 0.5;
      const warn75Bytes = warningBaseBytes * 0.75;

      if (stopLimitBytes !== undefined && sample.memoryBytes > stopLimitBytes) {
        if (!this.#stopSent) {
          this.#stopSent = true;
          this.#warned50 = true;
          this.#warned75 = true;
          action = "terminate";
          notices.push(
            `[Tela] Stopped command: memory reached ${formatGb(sample.memoryBytes)} GB, above the ${this.#memoryLimitPercent}% limit (${formatGb(stopLimitBytes)} GB of ${formatGb(this.#physicalRamBytes)} GB physical RAM). Run unchanged, it will probably be stopped again, so first check whether it ever finishes. If it really needs this much memory, ask the user before raising the limit: save {"version":1,"memoryLimitPercent":N} (N is a percentage of physical RAM, up to 1000) as ${this.#limitsPath}. It applies to commands started afterwards.`,
          );
        } else {
          action = "kill";
        }
      } else if (!this.#warned75 && sample.memoryBytes >= warn75Bytes) {
        this.#warned50 = true;
        this.#warned75 = true;
        notices.push(this.#memoryWarning(sample.memoryBytes, 75, warningBaseBytes));
      } else if (!this.#warned50 && sample.memoryBytes >= warn50Bytes) {
        this.#warned50 = true;
        notices.push(this.#memoryWarning(sample.memoryBytes, 50, warningBaseBytes));
      }
    }

    if (this.#prevCpuNsByPid !== undefined && this.#prevAtMs !== undefined) {
      const dtMs = atMs - this.#prevAtMs;
      if (dtMs > 0) {
        let deltaCpuNs = 0;
        for (const [pid, cpuNs] of sample.cpuNsByPid) {
          if (!Number.isFinite(cpuNs) || cpuNs < 0) continue;
          const prev = this.#prevCpuNsByPid.get(pid);
          if (prev === undefined) deltaCpuNs += cpuNs;
          else if (cpuNs > prev) deltaCpuNs += cpuNs - prev;
        }
        const avgCores = (deltaCpuNs / 1e6) / dtMs;
        if (avgCores >= CPU_WARN_CORES) {
          this.#continuousHighCpuMs += dtMs;
          if (this.#continuousHighCpuMs >= this.#nextCpuWarnMs) {
            if (action === "none") {
              const minutes = Math.round(this.#continuousHighCpuMs / 60_000);
              notices.push(
                `[Tela] Command has averaged at least ${CPU_WARN_CORES} CPU core continuously for ${minutes} minutes. End it with cancel_process if this is not expected.`,
              );
            }
            while (this.#nextCpuWarnMs <= this.#continuousHighCpuMs) {
              this.#nextCpuWarnMs *= 2;
            }
          }
        } else {
          this.#continuousHighCpuMs = 0;
          this.#nextCpuWarnMs = CPU_INITIAL_WARN_MS;
        }
      }
    }

    this.#prevAtMs = atMs;
    this.#prevCpuNsByPid = new Map(sample.cpuNsByPid);
    return { notices, action };
  }

  #memoryWarning(memoryBytes: number, thresholdPercent: 50 | 75, warningBaseBytes: number): string {
    const physicalGb = formatGb(this.#physicalRamBytes);
    const currentGb = formatGb(memoryBytes);
    const scope = this.#memoryLimitPercent === 0 || this.#memoryLimitPercent === 100
      ? `${physicalGb} GB physical RAM`
      : `${formatGb(warningBaseBytes)} GB limit; ${physicalGb} GB physical RAM`;
    return `[Tela] Command memory is ${currentGb} GB (${thresholdPercent}% of ${scope}). End it with cancel_process if this is not expected.`;
  }
}

export function appendResourceNotice(output: ProcessOutputState, notice: string): void {
  const last = output.chunks.at(-1);
  const needsLeadingNewline = last !== undefined && last.length > 0 && last[last.length - 1] !== 0x0a;
  appendProcessOutput(output, Buffer.from(`${needsLeadingNewline ? "\n" : ""}${notice}\n`, "utf8"));
}

// --- macOS (libproc + mach_timebase_info) ---

const MAC_PROC_PGRP_ONLY = 2;
const MAC_RUSAGE_INFO_V4 = 4;
const MAC_RUSAGE_V4_BYTES = 296;
const MAC_RI_USER_TIME_OFFSET = 16;
const MAC_RI_SYSTEM_TIME_OFFSET = 24;
const MAC_RI_PHYS_FOOTPRINT_OFFSET = 72;

interface MacSamplerBindings {
  readonly proc_listpids: (type: number, typeinfo: number, buffer: ReturnType<typeof ptr> | null, buffersize: number) => number;
  readonly proc_pid_rusage: (pid: number, flavor: number, buffer: ReturnType<typeof ptr>) => number;
  readonly numer: bigint;
  readonly denom: bigint;
}

let macBindings: MacSamplerBindings | null | undefined;

function getMacBindings(): MacSamplerBindings | null {
  if (macBindings !== undefined) return macBindings;
  if (process.platform !== "darwin") {
    macBindings = null;
    return null;
  }
  try {
    const sys = dlopen("/usr/lib/libSystem.B.dylib", {
      mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    const tb = new Uint32Array(2);
    const rc = sys.symbols.mach_timebase_info(ptr(tb));
    sys.close();
    if (rc !== 0 || !tb[0] || !tb[1]) {
      macBindings = null;
      return null;
    }
    const libproc = dlopen("/usr/lib/libproc.dylib", {
      proc_listpids: { args: [FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    });
    macBindings = {
      proc_listpids: libproc.symbols.proc_listpids,
      proc_pid_rusage: libproc.symbols.proc_pid_rusage,
      numer: BigInt(tb[0]),
      denom: BigInt(tb[1]),
    };
    return macBindings;
  } catch {
    macBindings = null;
    return null;
  }
}

export function sampleMacProcessGroup(pgid: number): ResourceSample | undefined {
  if (!Number.isSafeInteger(pgid) || pgid < 1) return undefined;
  const bindings = getMacBindings();
  if (!bindings) return undefined;
  try {
    const pids = new Int32Array(4096);
    const written = bindings.proc_listpids(MAC_PROC_PGRP_ONLY, pgid, ptr(pids), pids.byteLength);
    if (written <= 0) return undefined;

    const rusageBuf = new Uint8Array(MAC_RUSAGE_V4_BYTES);
    const view = new DataView(rusageBuf.buffer, rusageBuf.byteOffset, rusageBuf.byteLength);
    let memoryBytes = 0;
    const cpuNsByPid = new Map<number, number>();
    let readCount = 0;

    for (const pid of pids.subarray(0, Math.floor(written / 4))) {
      if (bindings.proc_pid_rusage(pid, MAC_RUSAGE_INFO_V4, ptr(rusageBuf)) !== 0) continue;
      readCount++;
      const userTicks = view.getBigUint64(MAC_RI_USER_TIME_OFFSET, true);
      const sysTicks = view.getBigUint64(MAC_RI_SYSTEM_TIME_OFFSET, true);
      const physFootprint = view.getBigUint64(MAC_RI_PHYS_FOOTPRINT_OFFSET, true);
      memoryBytes += Number(physFootprint);
      const cpuNs = Number(((userTicks + sysTicks) * bindings.numer) / bindings.denom);
      cpuNsByPid.set(pid, cpuNs);
    }

    if (readCount === 0) return undefined;
    return { memoryBytes, cpuNsByPid };
  } catch {
    return undefined;
  }
}

// --- Linux (/proc) ---

/** /proc reports CPU time in USER_HZ, which is 100 on every supported architecture. */
const LINUX_USER_HZ = 100;

export function sampleLinuxProcessGroup(pgid: number): ResourceSample | undefined {
  if (!Number.isSafeInteger(pgid) || pgid < 1) return undefined;
  try {
    const entries = readdirSync("/proc");
    let memoryBytes = 0;
    const cpuNsByPid = new Map<number, number>();

    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: string;
      try { stat = readFileSync(`/proc/${entry}/stat`, "utf8"); }
      catch { continue; }
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) continue;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
      if (Number(fields[2]) !== pgid) continue;

      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      const pid = Number(entry);
      if (Number.isFinite(utime) && Number.isFinite(stime)) {
        cpuNsByPid.set(pid, Math.round(((utime + stime) * 1_000_000_000) / LINUX_USER_HZ));
      }

      try {
        const status = readFileSync(`/proc/${entry}/status`, "utf8");
        const rssKb = Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1] ?? 0);
        const swapKb = Number(/^VmSwap:\s+(\d+)\s+kB/m.exec(status)?.[1] ?? 0);
        if (Number.isFinite(rssKb) && Number.isFinite(swapKb)) {
          memoryBytes += (rssKb + swapKb) * 1024;
        }
      } catch {
        // Process may have exited between stat and status reads.
      }
    }

    return { memoryBytes, cpuNsByPid };
  } catch {
    return undefined;
  }
}

// --- Windows (kernel32 Job Objects) ---

const WIN_JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3;
const WIN_PROCESS_TERMINATE = 0x0001;
const WIN_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const WIN_PROCESS_MEMORY_COUNTERS_EX_BYTES = 80; // x64 and ARM64 (LLP64)
const WIN_PRIVATE_USAGE_OFFSET = 72;

interface Win32Kernel32Bindings {
  readonly CreateJobObjectW: (lpJobAttributes: ReturnType<typeof ptr> | null, lpName: ReturnType<typeof ptr> | null) => bigint | number;
  readonly GetCurrentProcess: () => bigint | number;
  readonly AssignProcessToJobObject: (hJob: bigint, hProcess: bigint) => number;
  readonly QueryInformationJobObject: (
    hJob: bigint,
    jobObjectInformationClass: number,
    lpJobObjectInformation: ReturnType<typeof ptr>,
    cbJobObjectInformationLength: number,
    lpReturnLength: ReturnType<typeof ptr> | null,
  ) => number;
  readonly OpenProcess: (dwDesiredAccess: number, bInheritHandle: number, dwProcessId: number) => bigint | number;
  readonly K32GetProcessMemoryInfo: (hProcess: bigint, ppsmemCounters: ReturnType<typeof ptr>, cb: number) => number;
  readonly GetProcessTimes: (
    hProcess: bigint,
    lpCreationTime: ReturnType<typeof ptr>,
    lpExitTime: ReturnType<typeof ptr>,
    lpKernelTime: ReturnType<typeof ptr>,
    lpUserTime: ReturnType<typeof ptr>,
  ) => number;
  readonly TerminateProcess: (hProcess: bigint, uExitCode: number) => number;
  readonly CloseHandle: (hObject: bigint) => number;
}

let win32Bindings: Win32Kernel32Bindings | null | undefined;

function getWin32Bindings(): Win32Kernel32Bindings | null {
  if (win32Bindings !== undefined) return win32Bindings;
  if (process.platform !== "win32" || (process.arch !== "x64" && process.arch !== "arm64")) {
    win32Bindings = null;
    return null;
  }
  try {
    const k32 = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
      GetCurrentProcess: { args: [], returns: FFIType.u64 },
      AssignProcessToJobObject: { args: [FFIType.u64, FFIType.u64], returns: FFIType.i32 },
      QueryInformationJobObject: { args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
      K32GetProcessMemoryInfo: { args: [FFIType.u64, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      GetProcessTimes: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      TerminateProcess: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    });
    win32Bindings = k32.symbols as unknown as Win32Kernel32Bindings;
    return win32Bindings;
  } catch {
    win32Bindings = null;
    return null;
  }
}

export class WindowsProcessJob {
  readonly #k32: Win32Kernel32Bindings;
  readonly #handle: bigint;
  #closed = false;

  constructor(k32: Win32Kernel32Bindings, handle: bigint) {
    this.#k32 = k32;
    this.#handle = handle;
  }

  listMemberPids(): number[] | undefined {
    if (this.#closed) return undefined;
    try {
      let capacity = 64;
      for (let attempt = 0; attempt < 6; attempt++) {
        // JOBOBJECT_BASIC_PROCESS_ID_LIST: DWORD assigned (0), DWORD inList (4), ULONG_PTR list[capacity] (8..).
        const buf = new Uint8Array(8 + capacity * 8);
        const ok = this.#k32.QueryInformationJobObject(
          this.#handle,
          WIN_JOB_OBJECT_BASIC_PROCESS_ID_LIST,
          ptr(buf),
          buf.byteLength,
          null,
        );
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const assigned = view.getUint32(0, true);
        const inList = view.getUint32(4, true);
        if (ok !== 0) {
          const pids: number[] = [];
          const count = Math.min(inList, capacity);
          for (let i = 0; i < count; i++) {
            const pid = Number(view.getBigUint64(8 + i * 8, true));
            if (pid > 0 && pid !== process.pid) pids.push(pid);
          }
          return pids;
        }
        if (assigned > capacity && assigned <= 4096) {
          capacity = Math.max(assigned, capacity * 2);
          continue;
        }
        return undefined;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  sample(): ResourceSample | undefined {
    const pids = this.listMemberPids();
    if (pids === undefined) return undefined;
    if (pids.length === 0) return { memoryBytes: 0, cpuNsByPid: new Map() };

    const memBuf = new Uint8Array(WIN_PROCESS_MEMORY_COUNTERS_EX_BYTES);
    const memView = new DataView(memBuf.buffer, memBuf.byteOffset, memBuf.byteLength);
    const creation = new Uint8Array(8);
    const exit = new Uint8Array(8);
    const kernel = new Uint8Array(8);
    const user = new Uint8Array(8);
    const kernelView = new DataView(kernel.buffer, kernel.byteOffset, kernel.byteLength);
    const userView = new DataView(user.buffer, user.byteOffset, user.byteLength);

    let memoryBytes = 0;
    const cpuNsByPid = new Map<number, number>();
    let readCount = 0;

    for (const pid of pids) {
      const hProc = BigInt(this.#k32.OpenProcess(WIN_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid));
      if (hProc === 0n) continue;
      try {
        memView.setUint32(0, WIN_PROCESS_MEMORY_COUNTERS_EX_BYTES, true);
        const memOk = this.#k32.K32GetProcessMemoryInfo(hProc, ptr(memBuf), WIN_PROCESS_MEMORY_COUNTERS_EX_BYTES);
        const timeOk = this.#k32.GetProcessTimes(hProc, ptr(creation), ptr(exit), ptr(kernel), ptr(user));
        if (memOk === 0 && timeOk === 0) continue;
        readCount++;
        if (memOk !== 0) {
          memoryBytes += Number(memView.getBigUint64(WIN_PRIVATE_USAGE_OFFSET, true));
        }
        if (timeOk !== 0) {
          const kernel100ns = kernelView.getBigUint64(0, true);
          const user100ns = userView.getBigUint64(0, true);
          cpuNsByPid.set(pid, Number((kernel100ns + user100ns) * 100n));
        }
      } finally {
        this.#k32.CloseHandle(hProc);
      }
    }

    if (readCount === 0) return undefined;
    return { memoryBytes, cpuNsByPid };
  }

  terminateMembers(): boolean {
    if (this.#closed) return false;
    try {
      for (let pass = 0; pass < 3; pass++) {
        const pids = this.listMemberPids();
        if (pids === undefined) return false;
        if (pids.length === 0) return true;
        for (const pid of pids) {
          const hProc = BigInt(this.#k32.OpenProcess(WIN_PROCESS_TERMINATE, 0, pid));
          if (hProc === 0n) continue;
          try {
            this.#k32.TerminateProcess(hProc, 1);
          } finally {
            this.#k32.CloseHandle(hProc);
          }
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#k32.CloseHandle(this.#handle); } catch { /* Best-effort handle release. */ }
  }
}

export function createWindowsProcessJob(): WindowsProcessJob | undefined {
  const k32 = getWin32Bindings();
  if (!k32) return undefined;
  let handle = 0n;
  try {
    handle = BigInt(k32.CreateJobObjectW(null, null));
    if (handle === 0n) return undefined;
    const currentProcess = BigInt(k32.GetCurrentProcess());
    if (k32.AssignProcessToJobObject(handle, currentProcess) === 0) {
      k32.CloseHandle(handle);
      return undefined;
    }
    return new WindowsProcessJob(k32, handle);
  } catch {
    if (handle !== 0n) {
      try { k32.CloseHandle(handle); } catch { /* Best-effort cleanup. */ }
    }
    return undefined;
  }
}

export function sampleOwnedCommandResources(pid: number, windowsJob?: WindowsProcessJob): ResourceSample | undefined {
  if (process.platform === "darwin") return sampleMacProcessGroup(pid);
  if (process.platform === "linux") return sampleLinuxProcessGroup(pid);
  if (process.platform === "win32") return windowsJob?.sample();
  return undefined;
}
