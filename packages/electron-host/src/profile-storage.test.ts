import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { configureProductBrowserStorage, PROFILE_AUX_CACHE_BYTES } from "./profile-storage";

test("cache reconciliation owns the profile before clearing only regenerable directories", () => {
  const root = mkdtempSync(join(tmpdir(), "tela-profile-cache-"));
  try {
    const partition = join(root, "Partitions", "chatgpt-tela-" + "a".repeat(24));
    const cache = join(partition, "Code Cache");
    const session = join(partition, "IndexedDB");
    const unknown = join(root, "Partitions", "unowned", "Code Cache");
    const foreign = join(root, "unrelated");
    for (const dir of [cache, session, unknown, foreign]) mkdirSync(dir, { recursive: true });
    const large = (dir: string, bytes: number) => {
      const file = join(dir, "fixture");
      writeFileSync(file, "");
      truncateSync(file, bytes);
    };
    large(cache, PROFILE_AUX_CACHE_BYTES + 1);
    large(session, PROFILE_AUX_CACHE_BYTES + 1);
    large(unknown, PROFILE_AUX_CACHE_BYTES + 1);
    large(foreign, PROFILE_AUX_CACHE_BYTES + 1);
    writeFileSync(join(partition, "Cookies"), "cookie fixture");
    if (process.platform !== "win32") symlinkSync(foreign, join(partition, "GPUCache"), "dir");
    let locked = false;
    const switches: string[] = [];
    const app = {
      setPath() {}, requestSingleInstanceLock: () => locked,
      commandLine: { appendSwitch(name: string, value?: string) { switches.push(name + ":" + value); } } as Parameters<typeof configureProductBrowserStorage>[0]["commandLine"],
    };
    expect(() => configureProductBrowserStorage(app, root)).toThrow();
    expect(existsSync(cache)).toBe(true);
    expect(switches).toEqual([]);
    locked = true;
    configureProductBrowserStorage(app, root);
    expect(switches).toEqual(["disk-cache-size:268435456"]);
    expect(existsSync(cache)).toBe(false);
    for (const path of [session, unknown, foreign, join(partition, "Cookies")]) expect(existsSync(path)).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
