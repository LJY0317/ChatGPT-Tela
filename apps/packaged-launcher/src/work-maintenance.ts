import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readOwnershipManifest, resolveProductPaths } from "@tela/product-lifecycle";
import { resolveGeminiWebProfile } from "@tela/provider-gemini-web";
import { type PackagedLifecycleOptions } from "./lifecycle";
import { runMaintenanceCommand } from "./maintenance";

/** Data of the removed ChatGPT web profiles that no installation registered; reported, never deleted. */
export function unregisteredBrowserProfiles(options: PackagedLifecycleOptions, paths: ReturnType<typeof resolveProductPaths>): string[] {
  const manifest = readOwnershipManifest(paths.installManifest);
  if (!manifest) return [];
  const { profileRoot } = resolveGeminiWebProfile({ slot: 1, platform: options.platform ?? process.platform,
    homeDirectory: options.home ?? homedir(), environment: options.environment ?? process.env });
  if (!lstatSync(profileRoot, { throwIfNoEntry: false })?.isDirectory()) return [];
  const registered = new Set(manifest.resources.flatMap(resource => resource.kind === "directory" ? [resource.path] : []));
  return readdirSync(profileRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^Canary-Profile[1-9][0-9]?$/.test(entry.name))
    .map(entry => join(profileRoot, entry.name))
    .filter(path => !registered.has(path))
    .sort();
}

export function runWorkMaintenanceCommand(args: readonly string[], options: Parameters<typeof runMaintenanceCommand>[1] = {}) {
  return runMaintenanceCommand(args, { ...options, unregisteredProfiles: unregisteredBrowserProfiles });
}
