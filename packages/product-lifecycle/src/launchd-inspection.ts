import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { MAC_PARENT_BUNDLE_ID } from "./mac-background-registration";

/** Read direct job fields only; nested coalitions and requirements are not job authority. */
function directJobFields(stdout: string): Map<string, string[]> {
  const fields = new Map<string, string[]>();
  let depth = 0;
  let roots = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (/=>?\s*\{\s*$/.test(line)) {
      if (depth === 0) roots++;
      depth++;
    } else if (/^\s*}\s*$/.test(line)) {
      if (depth === 0) throw new Error("launchd service dictionary is malformed");
      depth--;
    } else if (depth === 1) {
      const entry = /^\s*([a-z_]+(?: [a-z_]+)*)\s*=\s*(.+?)\s*$/.exec(line);
      if (entry) fields.set(entry[1]!, [...(fields.get(entry[1]!) ?? []), entry[2]!]);
    }
  }
  if (roots !== 1 || depth !== 0) throw new Error("launchd service dictionary is malformed");
  return fields;
}

function singleField(fields: Map<string, string[]>, name: string): string | undefined {
  const values = fields.get(name);
  return values?.length === 1 ? values[0] : undefined;
}

export function launchdJobField(stdout: string, field: "state" | "path"): string {
  const value = singleField(directJobFields(stdout), field);
  if (value === undefined) throw new Error(`launchd service ${field} is ambiguous`);
  return value;
}

export type LaunchConstraintStage = "none" | "stage1" | "stage2";

/** Safe evidence only, for failed starts; never expose a job's raw output, PID or paths. */
export function launchdJobFailureEvidence(stdout: string): Readonly<{
  state: string;
  process: "present" | "absent" | "unknown";
  runs: string;
  minimumRuntime: string;
  lastExitReason: string;
  lastExitCode: string;
  spawnFailed: "yes" | "no" | "unknown";
  needsLWCRUpdate: "yes" | "no" | "unknown";
  launchConstraintViolation: boolean;
  launchConstraintStage: LaunchConstraintStage;
}> {
  const fields = directJobFields(stdout);
  const rawState = singleField(fields, "state")?.toLowerCase();
  const state = rawState && ["running", "not running", "exited", "xpcproxy", "spawn scheduled", "spawn failed"].includes(rawState) ? rawState : "unknown";
  const pid = singleField(fields, "pid");
  const process = pid && /^\d{1,9}$/.test(pid) ? (Number(pid) > 0 ? "present" : "absent") : "unknown";
  const rawRuns = singleField(fields, "runs");
  const runs = rawRuns && /^\d{1,9}$/.test(rawRuns) ? rawRuns : "unknown";
  const rawMinimumRuntime = singleField(fields, "minimum runtime");
  const minimumRuntime = rawMinimumRuntime && /^\d{1,9}$/.test(rawMinimumRuntime) ? rawMinimumRuntime : "unknown";
  const rawReason = singleField(fields, "last exit reason") ?? "";
  const osReason = /^(OS_REASON_[A-Z][A-Z0-9_]{0,47})(?:\b|$)/.exec(rawReason);
  const lastExitReason = osReason?.[1] ?? (rawReason.toLowerCase() === "spawn failed" ? "spawn failed" : "unknown");
  const rawExitCode = singleField(fields, "last exit code") ?? "";
  const numericExitCode = /^(-?\d{1,9})(?::\s*([A-Z][A-Z0-9_]{0,63}))?$/.exec(rawExitCode);
  const lastExitCode = numericExitCode
    ? `${numericExitCode[1]}${numericExitCode[2] ? `: ${numericExitCode[2]}` : ""}`
    : /^0x[0-9a-fA-F]{1,8}$/.test(rawExitCode) ? rawExitCode : "unknown";
  const rawJobState = singleField(fields, "job state")?.toLowerCase();
  const rawSpawnFailed = singleField(fields, "spawn failed")?.toLowerCase();
  // A running process outranks the previous spawn's exit fields. xpcproxy does
  // not: on 2026121125 an xpcproxy spawn with "needs LWCR update" still failed
  // with EX_CONFIG, and skipping its LWCR recovery left the service down.
  const spawnFailed = state === "running" && process === "present" ? "no"
    : state === "spawn failed" || rawJobState === "spawn failed" || lastExitReason === "spawn failed" || rawSpawnFailed === "true" || rawSpawnFailed === "1"
      ? "yes" : rawSpawnFailed === "false" || rawSpawnFailed === "0" ? "no" : "unknown";
  const properties = singleField(fields, "properties");
  const needsLWCRUpdate = properties === undefined ? "unknown"
    : properties.split("|").some(value => value.trim().toLowerCase() === "needs lwcr update") ? "yes" : "no";
  // launchd can drop last exit reason (and even job state) after repeated
  // EX_CONFIG failures. The direct exit code plus the LWCR property is enough.
  // Stage 1: first codesigning spawn failure (omitted exit code, needs LWCR update)
  // needs one more kickstart to reach stage 2 (78 EX_CONFIG) before refresh works.
  const launchConstraintStage: LaunchConstraintStage =
    needsLWCRUpdate !== "yes" || (state === "running" && process === "present")
      ? "none"
      : lastExitCode === "78: EX_CONFIG" || lastExitCode === "78"
        ? "stage2"
        : spawnFailed === "yes" && lastExitReason === "OS_REASON_CODESIGNING" && lastExitCode === "unknown"
          ? "stage1"
          : "none";
  const launchConstraintViolation = launchConstraintStage !== "none";
  return Object.freeze({ state, process, runs, minimumRuntime, lastExitReason, lastExitCode, spawnFailed, needsLWCRUpdate,
    launchConstraintViolation, launchConstraintStage });
}

/** Bounded summary of parsed launchd fields; never includes paths, PIDs or identifiers. */
export function describeLaunchdEvidence(evidence: ReturnType<typeof launchdJobFailureEvidence>): string {
  return `job state=${evidence.state}, process=${evidence.process}, runs=${evidence.runs}, min runtime=${evidence.minimumRuntime}, last exit reason=${evidence.lastExitReason}, last exit code=${evidence.lastExitCode}, spawn failed=${evidence.spawnFailed}, needs LWCR update=${evidence.needsLWCRUpdate}`;
}

/** Session-wide labels must resolve to this install's physical definition before mutation. */
export function assertLaunchdJobDefinition(stdout: string, expectedPath: string | undefined, bundleProgram?: string): void {
  if (bundleProgram) {
    const fields = directJobFields(stdout);
    if (singleField(fields, "managed_by") !== "com.apple.xpc.ServiceManagement"
      || singleField(fields, "parent bundle identifier") !== MAC_PARENT_BUNDLE_ID
      || singleField(fields, "program identifier") !== bundleProgram + " (mode: 2)") {
      throw Error("loaded launchd registration does not match the Tela bundle agent");
    }
    return;
  }
  const loadedPath = launchdJobField(stdout, "path");
  if (!isAbsolute(loadedPath) || !expectedPath
    || realpathSync(loadedPath) !== realpathSync(expectedPath)) {
    throw new Error("loaded launchd registration belongs to a different definition");
  }
}
