import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { registerTemporaryFixtureCleanup } from "../../../tests/support/temporary-fixtures";
import { safeRelativePath } from "./paths";
import { ChatWorkspaceRegistry } from "./workspaces";

const removeFixture = registerTemporaryFixtureCleanup();

test("open_workspace expands ~/ before root validation and preserves spaces and parentheses", () => {
  const root = mkdtempSync(join(homedir(), "Tela workspace (spaces)-"));
  const storeRoot = mkdtempSync(join(tmpdir(), "tela-chat-workspace-store-"));
  try {
    const registry = new ChatWorkspaceRegistry({ allowedRoots: [homedir()], storePath: join(storeRoot, "workspaces.json") });
    const opened = registry.open(`~/${basename(root)}`);
    expect(opened.root).toBe(realpathSync(root));
    expect(() => safeRelativePath(`~/${basename(root)}`)).toThrow("workspace-relative paths cannot start with ~");
  } finally {
    rmSync(root, { recursive: true, force: true });
    removeFixture(storeRoot);
  }
});
