import { existsSync, lstatSync, mkdirSync, realpathSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PRODUCT_IDENTIFIERS } from "@tela/core";
import { readPackagedProductManifest, resolveProductPaths } from "@tela/product-lifecycle";

const versionName = /^[0-9][A-Za-z0-9._+-]{0,79}$/;
function isVersion(name: string): boolean {
  return versionName.test(name) && !name.endsWith(".");
}

function directory(path: string): string {
  mkdirSync(path, { recursive: true });
  if (!lstatSync(path).isDirectory()) throw Error("package build directory must not be a symlink: " + path);
  return path;
}

function packageRoot(repository: string): string {
  return directory(join(directory(join(realpathSync(repository), "build")), "packages"));
}

export function packageOutputPath(repository: string, target: {
  version: string; edition: "full" | "chat"; platform: "darwin" | "linux" | "win32"; arch: "arm64" | "x64";
}): string {
  if (!isVersion(target.version)) throw Error("invalid package version: " + target.version);
  const version = directory(join(packageRoot(repository), target.version));
  const destination = directory(join(version, [target.edition, target.platform, target.arch].join("-")));
  return join(destination, target.edition === "chat" ? "Tela-Chat"
    : target.platform === "darwin" ? PRODUCT_IDENTIFIERS.appBundle : "ChatGPT-Tela");
}

/** Read the actual installed package, never a build receipt or repository marker. */
export function installedPackageVersion(sources = [
  ...(process.platform === "darwin" ? [join(homedir(), "Applications", PRODUCT_IDENTIFIERS.appBundle),
    join("/Applications", PRODUCT_IDENTIFIERS.appBundle)] : []),
  resolveProductPaths().binaryRoot,
]): string | undefined {
  const source = sources.find(path => existsSync(path));
  return source === undefined ? undefined : readPackagedProductManifest(source).productVersion;
}

function compareVersions(a: string, b: string): number {
  // Bun also orders numeric calendar versions. Custom development labels
  // that are not SemVer use numeric lexical order.
  try { return Bun.semver.order(a, b); }
  catch { return a.localeCompare(b, "en", { numeric: true }); }
}

/** The developer runs one build at a time. Only direct version directories
 * in the dedicated package root are eligible for permanent deletion. */
export function prunePackageVersions(repository: string, current: string, installed?: string): string[] {
  const root = packageRoot(repository);
  const versions = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && isVersion(entry.name))
    .map(entry => entry.name).sort((a, b) => compareVersions(b, a));
  const previous = versions.find(version => installed === undefined
    ? version !== current : compareVersions(version, installed) < 0);
  const keep = new Set([current, installed, previous]);
  const retired = versions.filter(version => !keep.has(version));
  for (const version of retired) rmSync(join(root, version), { recursive: true });
  return retired;
}
