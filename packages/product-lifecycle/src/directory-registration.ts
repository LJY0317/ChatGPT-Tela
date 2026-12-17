import { existsSync, lstatSync } from "node:fs";
import type { ProductPaths, TelaServiceId } from "./layout";
import {
  parseOwnedResource,
  readOwnershipManifest,
  readOwnershipMarker,
  writeOwnershipMarker,
  type OwnedResource,
} from "./ownership";
import {
  registerOwnedResource,
} from "./ownership-store";

type DirectoryResource = Extract<OwnedResource, { readonly kind: "directory" }>;

export type PrepareOwnedDirectoryResult =
  | { readonly state: "created-owned"; readonly resource: DirectoryResource }
  | { readonly state: "already-owned"; readonly resource: DirectoryResource }
  | { readonly state: "external-existing"; readonly resource: DirectoryResource };

function sameResource(left: OwnedResource, right: OwnedResource): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Prepare one persistent product directory without silently adopting pre-existing user state.
 *
 * The manifest intent is written before a new directory marker. If an existing directory has no Tela
 * marker, it is usable by the caller but remains external and therefore outside uninstall authority.
 * A marker from another install/resource fails closed instead of being replaced.
 */
export async function prepareOwnedDirectory(input: {
  readonly manifestPath: string;
  readonly installId: string;
  readonly productVersion: string;
  readonly resource: DirectoryResource;
}): Promise<PrepareOwnedDirectoryResult> {
  const resource = parseOwnedResource(input.resource) as DirectoryResource;
  const manifest = readOwnershipManifest(input.manifestPath);
  if (!manifest || manifest.installId !== input.installId) {
    throw new Error("owned directory preparation requires the exact current install manifest");
  }
  const recorded = manifest.resources.find(candidate => candidate.id === resource.id);
  if (recorded && !sameResource(recorded, resource)) {
    throw new Error("owned directory resource id already records a different identity");
  }

  const marker = readOwnershipMarker(resource);
  if (marker && (marker.installId !== input.installId || marker.resourceId !== resource.id)) {
    throw new Error("owned directory marker belongs to a different install or resource");
  }
  if (marker && !recorded) throw new Error("owned directory marker exists without matching manifest authority");
  if (resource.metadataRoot && existsSync(resource.metadataRoot) && !marker) {
    throw new Error("binary metadata directory exists without Tela ownership");
  }

  if (existsSync(resource.path)) {
    const stat = lstatSync(resource.path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("owned directory path is unsafe or replaced");
    }
    if (!marker) {
      return Object.freeze({ state: "external-existing", resource });
    }
    return Object.freeze({ state: "already-owned", resource });
  }

  if (!recorded) {
    await registerOwnedResource({
      path: input.manifestPath,
      installId: input.installId,
      productVersion: input.productVersion,
      resource,
    });
  }
  const current = readOwnershipManifest(input.manifestPath);
  if (!current || current.installId !== input.installId) {
    throw new Error("install manifest changed during owned directory preparation");
  }
  writeOwnershipMarker(resource.path, current, resource.id);
  return Object.freeze({ state: "created-owned", resource });
}

/**
 * Reserve product logs/cache and per-service state/runtime directories before
 * a packaged service writes into them. Existing unmarked directories remain
 * external and are never adopted.
 */
export async function prepareProductServiceDirectories(input: {
  readonly paths: ProductPaths;
  readonly installId: string;
  readonly productVersion: string;
  readonly services: readonly TelaServiceId[];
  readonly includeCache?: boolean;
}): Promise<readonly PrepareOwnedDirectoryResult[]> {
  const directories: readonly DirectoryResource[] = [
    ...(input.includeCache ? [{ kind: "directory" as const, id: "product-cache", owner: "product" as const, path: input.paths.cacheRoot, dataClass: "cache" as const }] : []),
    { kind: "directory" as const, id: "product-logs", owner: "product" as const, path: input.paths.logsRoot, dataClass: "logs" as const },
    ...input.services.flatMap(service => [
      { kind: "directory" as const, id: `${service}-state`, owner: service, path: input.paths.serviceState(service), dataClass: "state" as const },
      { kind: "directory" as const, id: `${service}-runtime`, owner: service, path: input.paths.serviceRuntime(service), dataClass: "runtime" as const },
    ]),
  ];
  const results: PrepareOwnedDirectoryResult[] = [];
  for (const resource of directories) {
    results.push(await prepareOwnedDirectory({
      manifestPath: input.paths.installManifest,
      installId: input.installId,
      productVersion: input.productVersion,
      resource,
    }));
  }
  return Object.freeze(results);
}
