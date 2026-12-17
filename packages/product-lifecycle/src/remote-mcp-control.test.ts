import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProductPaths } from "./layout";
import { ensureOwnershipManifest } from "./ownership-store";
import { OWNERSHIP_MARKER, readOwnershipManifest } from "./ownership";
import { prepareRemoteMcpControlDirectory, remoteMcpControlDirectory } from "./remote-mcp-control";

test("legacy config stays external; remote policy owns only its new child and never falls back after loss", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-remote-policy-"));
  try {
    const paths = resolveProductPaths({ home: root, platform: "darwin" });
    const owner = await ensureOwnershipManifest({ path: paths.installManifest, productVersion: "test" });
    const input = { paths, installId: owner.installId, productVersion: owner.productVersion };
    mkdirSync(paths.configRoot, { recursive: true });
    writeFileSync(join(paths.configRoot, "product-v1.json"), "existing config");
    expect(remoteMcpControlDirectory(paths, owner.installId)).toEqual({ directory: paths.configRoot, dedicated: false });
    const directory = await prepareRemoteMcpControlDirectory(input);
    expect(directory).toBe(join(paths.configRoot, "remote-mcp-control"));
    expect(readFileSync(join(paths.configRoot, "product-v1.json"), "utf8")).toBe("existing config");
    expect(existsSync(join(paths.configRoot, OWNERSHIP_MARKER))).toBe(false);
    expect(readOwnershipManifest(paths.installManifest)?.resources.map(r => r.id)).toEqual(["remote-mcp-control"]);
    expect(remoteMcpControlDirectory(paths, owner.installId)).toEqual({ directory, dedicated: true });
    expect(await prepareRemoteMcpControlDirectory(input)).toBe(directory);
    rmSync(join(directory, OWNERSHIP_MARKER));
    expect(() => remoteMcpControlDirectory(paths, owner.installId)).toThrow("ownership");
    await expect(prepareRemoteMcpControlDirectory(input)).rejects.toThrow("ownership");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a foreign dedicated control directory is neither read nor adopted", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-remote-policy-foreign-"));
  try {
    const paths = resolveProductPaths({ home: root, platform: "darwin" });
    const owner = await ensureOwnershipManifest({ path: paths.installManifest, productVersion: "test" });
    const directory = join(paths.configRoot, "remote-mcp-control");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "foreign.txt"), "keep");
    expect(() => remoteMcpControlDirectory(paths, owner.installId)).toThrow("ownership");
    await expect(prepareRemoteMcpControlDirectory({ paths, installId: owner.installId, productVersion: owner.productVersion })).rejects.toThrow("ownership");
    expect(readFileSync(join(directory, "foreign.txt"), "utf8")).toBe("keep");
    expect(readOwnershipManifest(paths.installManifest)?.resources).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
