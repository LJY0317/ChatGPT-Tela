import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { McpDrainCounter } from "@tela/mcp";

export const REMOTE_MCP_ACCESS_FILE = "remote-mcp-access-v1.json";
export type RemoteMcpAccessPolicy = "legacy-enabled" | "enabled" | "disabled" | "invalid";
export type RemoteMcpToolAdmission = "allowed" | "blocked";
export type RemoteMcpAdmissionCheck = () => boolean;
export type RemoteMcpTransportState = "unconfigured" | "not-listening" | "starting" | "listening" | "draining" | "closing" | "start-failed" | "cleanup-failed" | "unknown";
export type RemoteMcpRouteState = "unconfigured" | "unknown" | "present" | "external" | "absent" | "preserved";
export interface RemoteMcpIngressObservation {
  readonly transportState: RemoteMcpTransportState;
  readonly routeState: RemoteMcpRouteState;
}
export function parseRemoteMcpIngressObservation(value: Record<string, unknown>): RemoteMcpIngressObservation {
  const transport = value.transportState as RemoteMcpTransportState;
  const route = value.routeState as RemoteMcpRouteState;
  return {
    transportState: (["unconfigured", "not-listening", "starting", "listening", "draining", "closing", "start-failed", "cleanup-failed", "unknown"] as const).includes(transport) ? transport : "unknown",
    routeState: (["unconfigured", "unknown", "present", "external", "absent", "preserved"] as const).includes(route) ? route : "unknown",
  };
}

const MAX_POLICY_BYTES = 256;

/** Missing policy preserves the existing explicit development-exposure opt-in
 * only for legacy full installations. Tela Chat always defaults to disabled.
 * Unconfigured installations have no public MCP listener regardless of policy.
 * Invalid, replaced or unreadable policy files deny access. */
export function readRemoteMcpAccessPolicy(path: string, defaultDisabled = false): RemoteMcpAccessPolicy {
  let fd: number | undefined;
  let observedExisting = false;
  try {
    const observed = lstatSync(path);
    observedExisting = true;
    if (!observed.isFile() || observed.isSymbolicLink() || observed.size > MAX_POLICY_BYTES) return "invalid";
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_POLICY_BYTES || stat.dev !== observed.dev || stat.ino !== observed.ino) return "invalid";
    const bytes = Buffer.alloc(MAX_POLICY_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > MAX_POLICY_BYTES) return "invalid";
    const value = JSON.parse(bytes.subarray(0, size).toString("utf8")) as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).length !== 2 || value.version !== 1 || typeof value.enabled !== "boolean") return "invalid";
    return value.enabled ? "enabled" : "disabled";
  } catch (error) {
    // Only a genuinely absent file, not a file disappearing after observation,
    // has the legacy meaning.
    if (!observedExisting && (error as NodeJS.ErrnoException).code === "ENOENT") {
      try { lstatSync(path); } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code === "ENOENT") return defaultDisabled ? "disabled" : "legacy-enabled";
      }
    }
    return "invalid";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Caller must own the config directory and serialize product transitions. */
export function writeRemoteMcpAccessPolicy(path: string, enabled: boolean): void {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Remote MCP access policy path is unsafe");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = path + ".tmp-" + randomUUID();
  let created = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, enabled }) + "\n");
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
    created = false;
  } finally {
    if (created) unlinkSync(temporary);
  }
}

export function remoteMcpToolAdmission(policy: RemoteMcpAccessPolicy, endpointConfigured: boolean): RemoteMcpToolAdmission {
  return endpointConfigured && (policy === "enabled" || policy === "legacy-enabled") ? "allowed" : "blocked";
}

/** Gate each public tool dispatch, even on a previously initialized MCP session.
 * Do not put this guard in the shared Chat service or local stdio transport. */
export function assertRemoteMcpToolAdmission(check?: RemoteMcpAdmissionCheck): void {
  if (!check) return;
  let allowed = false;
  try { allowed = check() === true; } catch { /* fail closed */ }
  if (!allowed) throw new Error("Remote Tela MCP tools are paused on this computer");
}

/** Public dispatch boundary. Once draining starts it cannot
 * be reopened by a concurrent enable; a new listener must be created. */
export class RemoteMcpDispatchGate {
  readonly #pending = new McpDrainCounter();
  #draining = false;
  constructor(readonly check?: RemoteMcpAdmissionCheck) {}
  async run<T>(call: () => T | Promise<T>): Promise<T> {
    assertRemoteMcpToolAdmission(() => !this.#draining && (!this.check || this.check() === true));
    const end = this.#pending.enter();
    try { return await call(); } finally { end(); }
  }
  drain(signal?: AbortSignal): Promise<void> {
    this.#draining = true;
    return this.#pending.wait(signal);
  }
}
