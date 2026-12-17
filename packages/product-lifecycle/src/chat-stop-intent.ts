import { lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProductPaths } from "./layout";
import { readPackagedTransitionValue } from "./packaged-transition";

// The transition coordinator owns this directory and serializes every caller.
// The intent survives service crashes and updates, and follows coordinator removal.
function intentPath(paths: ProductPaths): string {
  return join(paths.stateRoot, "install", "coordinator", "chat-stop-intent-v1.json");
}

export function isChatExplicitlyStopped(paths: ProductPaths, installId: string): boolean {
  const path = intentPath(paths);
  try { lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const value = readPackagedTransitionValue(path) as Record<string, unknown> | null;
  if (value?.version !== 1 || value.installId !== installId || value.desired !== "stopped") {
    throw Error("Chat stop intent ownership or format is invalid");
  }
  return true;
}

/** Call only while holding the installed product transition owner. */
export function recordChatStopIntent(paths: ProductPaths, installId: string, stopped: boolean): void {
  const current = isChatExplicitlyStopped(paths, installId);
  if (current === stopped) return;
  const path = intentPath(paths);
  if (!stopped) { rmSync(path); return; }
  const pending = path + ".pending";
  // A dead coordinator may have left an unpublished scratch file.
  rmSync(pending, { force: true });
  try {
    writeFileSync(pending, JSON.stringify({ version: 1, installId, desired: "stopped" }), { mode: 0o600, flag: "wx" });
    renameSync(pending, path);
  }
  finally { rmSync(pending, { force: true }); }
}
