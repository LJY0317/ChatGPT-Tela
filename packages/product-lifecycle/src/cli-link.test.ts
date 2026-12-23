import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkInstalledCli, unlinkInstalledCli } from "./cli-link";

test.skipIf(process.platform === "win32")("the installed command is linked and unlinked without touching another tela", () => {
  const home = mkdtempSync(join(tmpdir(), "tela-cli-link-"));
  try {
    const root = join(home, "Applications", "Tela.app"), launcher = join(root, "Contents", "MacOS", "tela");
    const bin = join(home, ".local", "bin"), link = join(bin, "tela"), options = { home, platform: "darwin" as const };
    expect(linkInstalledCli(launcher, options)).toBe("no-user-bin");
    expect(existsSync(bin)).toBe(false);
    mkdirSync(bin, { recursive: true });
    expect(linkInstalledCli(launcher, options)).toBe("linked");
    expect(linkInstalledCli(launcher, options)).toBe("linked");
    expect(readlinkSync(link)).toBe(launcher);
    // The app is already gone when the link is removed.
    expect(unlinkInstalledCli(root, options)).toBe(true);
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();

    symlinkSync("/elsewhere/tela", link);
    expect(linkInstalledCli(launcher, options)).toBe("name-in-use");
    expect(unlinkInstalledCli(root, options)).toBe(false);
    expect(readlinkSync(link)).toBe("/elsewhere/tela");
    rmSync(link);
    writeFileSync(link, "own script");
    expect(linkInstalledCli(launcher, options)).toBe("name-in-use");
    expect(unlinkInstalledCli(root, options)).toBe(false);
    expect(readFileSync(link, "utf8")).toBe("own script");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
