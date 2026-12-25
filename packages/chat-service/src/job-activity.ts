import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export interface JobToolCall {
  readonly at: string;
  readonly tool: string;
  readonly ms: number;
  readonly error?: string;
  readonly path?: string;
  readonly command?: string;
  readonly operationId?: string;
  readonly state?: string;
  readonly exitCode?: number;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly files?: readonly string[];
}

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 200;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TEXT_CHARS = 300;
const clip = (value: unknown) => typeof value !== "string" || !value ? undefined
  : value.length > TEXT_CHARS ? value.slice(0, TEXT_CHARS) + "…" : value;
const field = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

/** Private record of what a delegated conversation did here. Outputs and file contents are never kept. */
export class JobActivityLog {
  constructor(readonly root: string) {}

  #prune(now: number): void {
    const files = readdirSync(this.root).filter(name => name.endsWith(".jsonl"))
      .map(name => ({ path: join(this.root, name), at: statSync(join(this.root, name)).mtimeMs })).sort((a, b) => b.at - a.at);
    for (const [index, file] of files.entries()) {
      if (index >= MAX_FILES - 1 || now - file.at > RETENTION_MS) unlinkSync(file.path);
    }
  }

  record(jobId: string, tool: string, args: unknown, startedMs: number, outcome: { readonly result?: unknown; readonly error?: unknown }): void {
    try {
      const path = join(this.root, `${jobId}.jsonl`);
      if (!existsSync(path)) {
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        this.#prune(startedMs);
      } else if (statSync(path).size > MAX_FILE_BYTES) return;
      const input = (args ?? {}) as Record<string, unknown>, result = (outcome.result ?? {}) as Record<string, unknown>;
      const text = (key: string) => typeof result[key] === "string" ? result[key] as string : undefined;
      const call: JobToolCall = { at: new Date(startedMs).toISOString(), tool, ms: Date.now() - startedMs,
        ...field("error", "error" in outcome ? clip(outcome.error instanceof Error ? outcome.error.message : String(outcome.error)) : undefined),
        ...field("path", clip(input.path)), ...field("command", clip(input.cmd)),
        ...field("operationId", text("operationId")), ...field("state", text("state")),
        ...field("exitCode", typeof result.exitCode === "number" ? result.exitCode : undefined),
        ...field("startedAt", text("startedAt")), ...field("endedAt", text("endedAt")),
        ...field("files", tool === "apply_patch" && Array.isArray(result.files)
          ? result.files.slice(0, 100).map(file => String((file as { path?: unknown }).path)) : undefined) };
      appendFileSync(path, JSON.stringify(call) + "\n", { mode: 0o600 });
    } catch { /* A record that cannot be written must not fail the work itself. */ }
  }
}

/** Command states are the last ones the conversation itself saw. */
export interface JobActivity {
  readonly toolCalls: number;
  readonly failedCalls: number;
  readonly secondsBeforeFirstCall?: number;
  readonly secondsInCalls: number;
  readonly commands: readonly { readonly at: string; readonly command: string; readonly state: string; readonly exitCode?: number; readonly seconds?: number }[];
  readonly patchedFiles: readonly string[];
  readonly calls: readonly JobToolCall[];
}

/** What one conversation did in [since, until). Undefined when nothing was ever recorded for it. */
export function readJobActivity(root: string, jobId: string, since: string, until?: string): JobActivity | undefined {
  let text: string;
  try { text = readFileSync(join(root, `${jobId}.jsonl`), "utf8"); } catch { return undefined; }
  const from = Date.parse(since), to = until === undefined ? Infinity : Date.parse(until);
  const calls = text.split("\n").flatMap(line => {
    try { return line ? [JSON.parse(line) as JobToolCall] : []; } catch { return []; }
  }).filter(call => Date.parse(call.at) >= from && Date.parse(call.at) < to);
  // A long command is started by one call and seen to finish by a later one.
  const latest = new Map(calls.filter(call => call.operationId && call.state).map(call => [call.operationId, call]));
  return {
    toolCalls: calls.length,
    failedCalls: calls.filter(call => call.error !== undefined).length,
    ...(calls[0] ? { secondsBeforeFirstCall: Math.round((Date.parse(calls[0].at) - from) / 1000) } : {}),
    secondsInCalls: Math.round(calls.reduce((sum, call) => sum + call.ms, 0) / 1000),
    commands: calls.filter(call => call.tool === "exec_command").map(call => {
      const end = latest.get(call.operationId) ?? call;
      return { at: call.at, command: call.command ?? "", state: end.state === "starting" ? "running" : end.state ?? (call.error ? "failed" : "unknown"),
        ...field("exitCode", end.exitCode),
        ...(end.startedAt && end.endedAt ? { seconds: Math.round((Date.parse(end.endedAt) - Date.parse(end.startedAt)) / 100) / 10 } : {}) };
    }),
    patchedFiles: [...new Set(calls.flatMap(call => call.files ?? []))],
    calls,
  };
}
