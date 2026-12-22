import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** One identity for a repository and all of its worktrees; outside Git, the folder itself. */
export function projectIdentity(cwd: string): string {
  let start: string;
  try { start = realpathSync(cwd); } catch { return resolve(cwd); }
  for (let folder = start; ; folder = dirname(folder)) {
    const marker = join(folder, ".git");
    try {
      if (statSync(marker).isDirectory()) return realpathSync(marker);
      const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, "utf8"))?.[1]?.trim();
      if (target) {
        const gitDir = resolve(folder, target);
        try { return realpathSync(resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim())); }
        catch { return realpathSync(gitDir); }
      }
    } catch { /* Not a repository root. */ }
    if (dirname(folder) === folder) return start;
  }
}
