import { lstatSync } from "node:fs";
import { join } from "node:path";
import { prepareOwnedDirectory } from "./directory-registration";
import { readOwnershipManifest, readOwnershipMarker, type OwnedResource } from "./ownership";
import type { ProductPaths } from "./layout";

const controlId = "remote-mcp-control";
type DirectoryResource = Extract<OwnedResource, { kind: "directory" }>;
const control = (paths: ProductPaths): DirectoryResource => ({
  kind: "directory", id: controlId, owner: "product", path: join(paths.configRoot, controlId), dataClass: "config",
});
function directoryPresent(path: string): boolean {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("Remote MCP control directory is unsafe");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** An old, unmarked config root stays external. After a dedicated control
 * directory is recorded, loss or drift of its marker must never restore the
 * legacy policy. The running Gateway rechecks the selection on admission. */
export function remoteMcpControlDirectory(paths: ProductPaths, installId: string): { directory: string; dedicated: boolean } {
  directoryPresent(paths.configRoot);
  const resource = control(paths);
  const manifest = readOwnershipManifest(paths.installManifest);
  if (manifest && manifest.installId !== installId) throw Error("Remote MCP control install identity changed");
  const recorded = manifest?.resources.find(item => item.id === controlId);
  const present = directoryPresent(resource.path);
  if (!recorded && !present) return { directory: paths.configRoot, dedicated: false };
  if (!recorded || JSON.stringify(recorded) !== JSON.stringify(resource) || !present) throw Error("Remote MCP control ownership is unverified");
  const marker = readOwnershipMarker(resource);
  if (marker?.installId !== installId || marker.resourceId !== controlId) throw Error("Remote MCP control ownership is unverified");
  return { directory: resource.path, dedicated: true };
}

/** Called only by the installed owner under the existing transition lock.
 * Own only a newly created child, never adopt a legacy user-data directory. */
export async function prepareRemoteMcpControlDirectory(input: { paths: ProductPaths; installId: string; productVersion: string }): Promise<string> {
  const { paths, installId, productVersion } = input;
  const selected = remoteMcpControlDirectory(paths, installId);
  if (selected.dedicated) return selected.directory;
  const options = { manifestPath: paths.installManifest, installId, productVersion };
  const root = await prepareOwnedDirectory({ ...options, resource: {
    kind: "directory", id: "product-config", owner: "product", path: paths.configRoot, dataClass: "config",
  } });
  if (root.state !== "external-existing") return paths.configRoot;
  const child = await prepareOwnedDirectory({ ...options, resource: control(paths) });
  if (child.state === "external-existing") throw Error("Remote MCP control directory is not owned");
  return remoteMcpControlDirectory(paths, installId).directory;
}
