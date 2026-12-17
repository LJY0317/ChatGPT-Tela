import { existsSync, lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";

// Retained until all pre-retirement import journals are settled; never mutate user files.
/** Conservative uninstall gate: bounded, no symlink traversal, no payload/receipt reads. */
export function hasPendingFileImports(journalRoot: string): boolean {
  try {
    if (!existsSync(journalRoot)) return false;
    const stat = lstatSync(journalRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
    const root = opendirSync(journalRoot);
    try {
      for (let count = 0; count <= 64; count++) {
        const entry = root.readSync();
        if (!entry) return false;
        if (count === 64 || !entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) return true;
        const childPath = join(journalRoot, entry.name);
        const childStat = lstatSync(childPath);
        if (!childStat.isDirectory() || childStat.isSymbolicLink()) return true;
        const child = opendirSync(childPath);
        try { if (child.readSync()) return true; } finally { child.closeSync(); }
      }
      return true;
    } finally { root.closeSync(); }
  } catch { return true; }
}
