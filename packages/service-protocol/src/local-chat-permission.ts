import type { ChatCapabilitySemantics } from "./chat-capability-semantics";

export type LocalChatPermissionMode = "full" | "files" | "read-only";

export function parseLocalChatPermissionMode(value: unknown): LocalChatPermissionMode {
  if (value === "full" || value === "files" || value === "read-only") return value;
  throw Error("Local permission must be full, files or read-only");
}

/** Shared policy for discovery and dispatch. Git operations can execute
 * repository-configured filters/hooks; restricted modes cannot invoke them. */
export function allowsLocalChatCapability(mode: LocalChatPermissionMode, capability: string, semantics?: ChatCapabilitySemantics): boolean {
  if (mode === "full") return true;
  if (capability === "open_workspace"
    || semantics?.effect === "read") return true;
  return mode === "files" && capability === "apply_patch";
}

export class LocalChatPermissionError extends Error {
  readonly code = "local_permission_denied";
  constructor(readonly permissionMode: LocalChatPermissionMode) {
    super(`This capability is unavailable in local ${permissionMode} mode.`);
  }
  toJSON() {
    return { code: this.code, permissionMode: this.permissionMode, message: this.message };
  }
}
