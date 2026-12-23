import { lstatSync, readlinkSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, isAbsolute, sep } from "node:path";
import type { ProductPathOptions } from "./layout";

const linkPath = (options: ProductPathOptions) => join(options.home ?? homedir(), ".local", "bin", "tela");

function linkTarget(path: string): string | undefined {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(path) : undefined;
}

/**
 * Let shells and agents call plain `tela`. Uses ~/.local/bin only when the user
 * already has it, and never replaces another command. Not essential to an
 * installation, so a failure is reported and does not stop it.
 */
export function linkInstalledCli(launcherExecutablePath: string, options: ProductPathOptions = {}):
  "linked" | "name-in-use" | "no-user-bin" | "unsupported" | "unavailable" {
  if ((options.platform ?? process.platform) === "win32") return "unsupported";
  const path = linkPath(options);
  try {
    if (!statSync(join(path, ".."), { throwIfNoEntry: false })?.isDirectory()) return "no-user-bin";
    if (linkTarget(path) === launcherExecutablePath) return "linked";
    symlinkSync(launcherExecutablePath, path);
    return "linked";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST" ? "name-in-use" : "unavailable";
  }
}

/** Remove the command link only when it points into the removed installation. */
export function unlinkInstalledCli(binaryRoot: string, options: ProductPathOptions = {}): boolean {
  if ((options.platform ?? process.platform) === "win32") return false;
  const path = linkPath(options);
  try {
    const target = linkTarget(path);
    if (!target) return false;
    const inside = relative(binaryRoot, target);
    if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return false;
    unlinkSync(path);
    return true;
  } catch { return false; }
}
