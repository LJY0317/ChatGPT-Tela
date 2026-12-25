import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUserShellPath, userShellPath } from "./user-path";

test.skipIf(process.platform === "win32")("takes only PATH from a noisy login shell and gives up on a stuck one", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-user-path-"));
  try {
    const shell = join(root, "shell");
    const write = (body: string) => { writeFileSync(shell, `#!/bin/sh\n${body}\n`); chmodSync(shell, 0o755); };
    // $4 is the command after -l -i -c; a background child keeps the pipe open.
    write(`echo welcome; sleep 3 & PATH=/custom/bin:/usr/bin:/bin; eval "$4"`);
    const started = Date.now();
    expect(await readUserShellPath(shell)).toBe("/custom/bin:/usr/bin:/bin");
    expect(Date.now() - started).toBeLessThan(2_500);
    write("exec sleep 5");
    expect(await readUserShellPath(shell, 200)).toBeUndefined();
    expect(await readUserShellPath(join(root, "missing"))).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("refreshes behind a command and keeps the last good value", async () => {
  let time = 0;
  const values = ["/a", "/b", undefined];
  const path = userShellPath(async () => values.shift(), () => time);
  expect(await path()).toBe("/a");
  time += 60 * 60 * 1000;
  expect(await path()).toBe("/a");
  expect(await path()).toBe("/b");
  time += 60 * 60 * 1000;
  await path();
  expect(await path()).toBe("/b");
});
