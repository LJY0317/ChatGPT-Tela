import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedPackageVersion, prunePackageVersions } from "./retention";

function fixture(versions: string[]) {
  const repository = realpathSync(mkdtempSync(join(tmpdir(), "tela-build-retention-")));
  const root = join(repository, "build", "packages");
  for (const version of versions) {
    mkdirSync(join(root, version), { recursive: true });
    writeFileSync(join(root, version, "archive.zip"), version);
  }
  return { repository, root, versions: () => readdirSync(root).sort() };
}

test("retains the installed version, its preceding version and the new build", () => {
  const f = fixture(["1.0.0", "2.9.0", "2.10.0", "3.0.0", "4.0.0"]);
  try {
    const app = join(f.repository, "Applications", "Tela.app");
    const resources = join(app, "Contents", "Resources");
    mkdirSync(resources, { recursive: true });
    writeFileSync(join(app, "Contents", "Info.plist"), "fixture");
    writeFileSync(join(resources, "tela-package-v1.json"), JSON.stringify({
      version: 1, product: "tela", productVersion: "2.10.0",
      services: Object.fromEntries(["chat", "gateway"].map(id => [id, { executable: "tela", arguments: ["service", id] }])),
    }));
    const installed = installedPackageVersion([app]);
    expect(installed).toBe("2.10.0");
    expect(prunePackageVersions(f.repository, "4.0.0", installed)).toEqual(["3.0.0", "1.0.0"]);
    expect(f.versions()).toEqual(["2.10.0", "2.9.0", "4.0.0"]);
    expect(readFileSync(join(f.root, "2.9.0", "archive.zip"), "utf8")).toBe("2.9.0");
    expect(existsSync(app)).toBe(true);
  } finally { rmSync(f.repository, { recursive: true, force: true }); }
});

test("without an installation, retains the new build and one other latest version", () => {
  const f = fixture(["2026121007", "2026121008", "2026121010", "0.0.0-windows-acceptance.1"]);
  try {
    expect(prunePackageVersions(f.repository, "0.0.0-windows-acceptance.1")).toEqual(["2026121008", "2026121007"]);
    expect(f.versions()).toEqual(["0.0.0-windows-acceptance.1", "2026121010"]);
  } finally { rmSync(f.repository, { recursive: true, force: true }); }
});

test("deletes only version directories in build/packages, never paths outside it", () => {
  const f = fixture(["1.0.0", "2.0.0", "3.0.0"]);
  try {
    const outside = join(f.repository, "build", "local-install");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "rollback");
    mkdirSync(join(f.root, "notes"));
    writeFileSync(join(f.root, "0.0.0"), "not a directory");
    if (process.platform !== "win32") {
      symlinkSync(outside, join(f.root, "0.0.1"));
      symlinkSync(outside, join(f.root, "1.0.0", "outside"));
    }
    expect(prunePackageVersions(f.repository, "3.0.0", "2.0.0")).toEqual([]);
    expect(prunePackageVersions(f.repository, "3.0.0")).toEqual(["1.0.0"]);
    expect(readFileSync(join(outside, "keep"), "utf8")).toBe("rollback");
    expect(existsSync(join(f.root, "notes"))).toBe(true);
    expect(readFileSync(join(f.root, "0.0.0"), "utf8")).toBe("not a directory");
    if (process.platform !== "win32") expect(existsSync(join(f.root, "0.0.1", "keep"))).toBe(true);
  } finally { rmSync(f.repository, { recursive: true, force: true }); }
});
