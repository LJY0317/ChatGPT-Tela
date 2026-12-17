import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { App } from "electron";
import { diagnosticFailureClass, emitDiagnosticEvent, ProfileBrowserInUseError } from "@tela/core";

// The existing Chromium HTTP cache target applies per storage partition.
export const PROFILE_HTTP_CACHE_BYTES = 256 * 1024 * 1024;
// Reconcile the aggregate at the next exclusive startup, allowing metadata
// and filesystem overhead above Chromium's runtime target.
const PROFILE_HTTP_SWEEP_BYTES = 320 * 1024 * 1024;
export const PROFILE_AUX_CACHE_BYTES = 128 * 1024 * 1024;
const AUXILIARY_CACHES = [
  "Code Cache", "GPUCache", "DawnWebGPUCache", "DawnGraphiteCache",
  "GraphiteDawnCache", "ShaderCache", "GrShaderCache", "DawnCache",
] as const;

interface CacheDirectory {
  path: string;
  bytes: number;
  modified: number;
}

function realDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Count only the named, regenerable Chromium caches. Refuse symlinked or
 * unusual cache trees rather than traversing them. */
function inspectCache(path: string): CacheDirectory | undefined {
  if (!realDirectory(path)) return;
  let bytes = 0;
  let modified = 0;
  const pending = [path];
  while (pending.length) {
    const current = pending.pop()!;
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) return;
    modified = Math.max(modified, stat.mtimeMs);
    if (stat.isDirectory()) {
      for (const name of readdirSync(current)) pending.push(join(current, name));
    } else if (stat.isFile()) bytes += stat.size;
    else return;
  }
  return { path, bytes, modified };
}

/** Called only after the owning Electron process acquired its singleton lock,
 * and before readiness opens Chromium storage. Clear whole cache directories,
 * never individual entries of a running Chromium cache. */
function reconcileProfileCaches(userDataDir: string): void {
  if (!realDirectory(userDataDir)) return;
  const roots = [userDataDir];
  const partitions = join(userDataDir, "Partitions");
  if (realDirectory(partitions)) {
    for (const name of readdirSync(partitions)) {
      // Persisted Tela partition names, not arbitrary directories or links.
      if (/^(?:chatgpt-tela|tela-gemini)-[a-f0-9]{24}$/.test(name)
        && realDirectory(join(partitions, name))) roots.push(join(partitions, name));
    }
  }
  const reconcile = (names: readonly string[], budget: number) => {
    const entries = roots.flatMap(root => names.flatMap(name => {
      const cache = inspectCache(join(root, name));
      return cache ? [cache] : [];
    }));
    let bytes = entries.reduce((sum, cache) => sum + cache.bytes, 0);
    // Keep the most recently used complete caches within the aggregate target.
    for (const cache of entries.sort((a, b) => a.modified - b.modified)) {
      if (bytes <= budget) break;
      if (!realDirectory(cache.path)) continue;
      rmSync(cache.path, { recursive: true, force: true });
      bytes -= cache.bytes;
    }
  };
  reconcile(["Cache"], PROFILE_HTTP_SWEEP_BYTES);
  reconcile(AUXILIARY_CACHES, PROFILE_AUX_CACHE_BYTES);
}

export function configureProductBrowserStorage(
  app: Pick<App, "setPath" | "commandLine" | "requestSingleInstanceLock">,
  userDataDir: string,
): void {
  app.setPath("userData", userDataDir);
  if (!app.requestSingleInstanceLock()) throw new ProfileBrowserInUseError();
  app.commandLine.appendSwitch("disk-cache-size", String(PROFILE_HTTP_CACHE_BYTES));
  try { reconcileProfileCaches(userDataDir); }
  catch (error) {
    // Cache maintenance is optional and must not prevent a signed-in profile
    // from starting. No authentication/session storage is included.
    emitDiagnosticEvent("chatgpt_tela_browser", "profile_cache_cleanup_failed", {
      reason_class: diagnosticFailureClass(error),
    });
  }
}
