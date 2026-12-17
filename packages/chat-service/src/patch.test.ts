import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatWorkspaceRegistry } from "./workspaces";
import { ChatPatchTool } from "./patch";

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "tela-chat-patch-"));
  const root = join(base, "project");
  const state = join(base, "state.json");
  mkdirSync(root);
  const workspaces = new ChatWorkspaceRegistry({ allowedRoots: [root], storePath: state });
  const workspace = workspaces.open(root);
  return { base, root, workspace, tool: new ChatPatchTool(workspaces) };
}

describe("Tela Chat patch tool", () => {
  test("applies add/update/delete as one workspace-scoped operation", () => {
    const f = fixture();
    try {
      writeFileSync(join(f.root, "alpha.txt"), "one\ntwo\nthree\n");
      writeFileSync(join(f.root, "remove.txt"), "remove\n");
      const result = f.tool.apply({
        workspaceId: f.workspace.id,
        patch: `*** Begin Patch\n*** Add File: nested/new.txt\n+hello\n*** Update File: alpha.txt\n@@\n one\n-two\n+changed\n three\n*** Delete File: remove.txt\n*** End Patch`,
      });
      expect(readFileSync(join(f.root, "alpha.txt"), "utf8")).toBe("one\nchanged\nthree\n");
      expect(readFileSync(join(f.root, "nested/new.txt"), "utf8")).toBe("hello\n");
      expect(result.files.map(file => file.operation)).toEqual(["add", "update", "delete"]);
    } finally { rmSync(f.base, { recursive: true, force: true }); }
  });

  test("rejects lexical and symlink workspace escapes", () => {
    const f = fixture();
    const outside = mkdtempSync(join(tmpdir(), "tela-chat-outside-"));
    try {
      expect(() => f.tool.apply({
        workspaceId: f.workspace.id,
        patch: `*** Begin Patch\n*** Add File: ../escape.txt\n+no\n*** End Patch`,
      })).toThrow("escapes");
      if (process.platform !== "win32") {
        symlinkSync(outside, join(f.root, "outside"), "dir");
        expect(() => f.tool.apply({
          workspaceId: f.workspace.id,
          patch: `*** Begin Patch\n*** Add File: outside/escape.txt\n+no\n*** End Patch`,
        })).toThrow("outside");
      }
    } finally {
      rmSync(f.base, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("patch headers use the opened workspace root, and an absolute-path error leaves files unchanged", () => {
    const f = fixture();
    try {
      const patch = (path: string) => `*** Begin Patch\n*** Add File: ${path}\n+content\n*** End Patch`;
      expect(() => f.tool.apply({ workspaceId: f.workspace.id, patch: patch(join(f.root, "new.txt")) }))
        .toThrow("workspace-relative path must not be absolute");
      expect(f.tool.apply({ workspaceId: f.workspace.id, patch: patch("new.txt") }).files)
        .toEqual([{ path: "new.txt", operation: "add" }]);
      expect(readFileSync(join(f.root, "new.txt"), "utf8")).toBe("content\n");
    } finally { rmSync(f.base, { recursive: true, force: true }); }
  });

  test("validates every hunk before mutating earlier files", () => {
    const f = fixture();
    try {
      writeFileSync(join(f.root, "first.txt"), "before\n");
      writeFileSync(join(f.root, "second.txt"), "actual\n");
      expect(() => f.tool.apply({
        workspaceId: f.workspace.id,
        patch: `*** Begin Patch\n*** Update File: first.txt\n@@\n-before\n+after\n*** Update File: second.txt\n@@\n-missing\n+replacement\n*** End Patch`,
      })).toThrow("could not find hunk context");
      expect(readFileSync(join(f.root, "first.txt"), "utf8")).toBe("before\n");
      expect(readFileSync(join(f.root, "second.txt"), "utf8")).toBe("actual\n");
    } finally { rmSync(f.base, { recursive: true, force: true }); }
  });

  test("accepts bare and prefixed blank context lines and preserves CRLF", () => {
    const f = fixture();
    try {
      const path = join(f.root, "blank.txt");
      writeFileSync(path, "before\r\n\r\nold\r\n\r\nafter\r\n");
      f.tool.apply({ workspaceId: f.workspace.id,
        patch: ["*** Begin Patch", "*** Update File: blank.txt", "@@", " before", "", "-old", "+new", " ", " after", "*** End Patch"].join("\r\n") });
      expect(readFileSync(path, "utf8")).toBe("before\r\n\r\nnew\r\n\r\nafter\r\n");
    } finally { rmSync(f.base, { recursive: true, force: true }); }
  });

  test("EOF selects the final exact match and supports append-only hunks", () => {
    const f = fixture();
    try {
      const path = join(f.root, "end.txt");
      writeFileSync(path, "repeat\nother\nrepeat\n");
      f.tool.apply({ workspaceId: f.workspace.id,
        patch: "*** Begin Patch\n*** Update File: end.txt\n@@\n-repeat\n+last\n*** End of File\n*** End Patch" });
      expect(readFileSync(path, "utf8")).toBe("repeat\nother\nlast\n");
      f.tool.apply({ workspaceId: f.workspace.id,
        patch: "*** Begin Patch\n*** Update File: end.txt\n@@\n+appended\n*** End of File\n*** End Patch" });
      expect(readFileSync(path, "utf8")).toBe("repeat\nother\nlast\nappended\n");
    } finally { rmSync(f.base, { recursive: true, force: true }); }
  });

  test("rejects an exact match away from EOF", () => {
    const f = fixture();
    try {
      const path = join(f.root, "end.txt");
      writeFileSync(path, "old\nafter\n");
      expect(() => f.tool.apply({ workspaceId: f.workspace.id,
        patch: "*** Begin Patch\n*** Update File: end.txt\n@@\n-old\n+new\n*** End of File\n*** End Patch" }))
        .toThrow("end.txt (hunk 1): exact context at line 1; expected at end of file");
      expect(readFileSync(path, "utf8")).toBe("old\nafter\n");
    } finally { rmSync(f.base, { recursive: true, force: true }); }
  });

  test("reports whitespace-only matches at original line numbers and rolls back earlier hunks", () => {
    const f = fixture();
    try {
      const path = join(f.root, "indent.txt");
      const original = "before\nseparator\n    old  \nend\n";
      writeFileSync(path, original);
      for (const incorrect of ["  old  ", "    old", "\told  "]) {
        expect(() => f.tool.apply({ workspaceId: f.workspace.id,
          patch: ["*** Begin Patch", "*** Update File: indent.txt", "@@", " before", "+inserted", "@@", `-${incorrect}`, "+new", " end", "*** End Patch"].join("\n") }))
          .toThrow("indent.txt (hunk 2): indentation/whitespace mismatch near line 3");
        expect(readFileSync(path, "utf8")).toBe(original);
      }
    } finally { rmSync(f.base, { recursive: true, force: true }); }
  });

  test("rejects ambiguous exact and whitespace-only matches without edits", () => {
    const f = fixture();
    try {
      const path = join(f.root, "duplicate.txt");
      const original = "  old\nseparator\n  old\n  old\n";
      writeFileSync(path, original);
      const apply = (line: string) => f.tool.apply({ workspaceId: f.workspace.id,
        patch: `*** Begin Patch\n*** Update File: duplicate.txt\n@@\n-${line}\n+new\n*** End Patch` });
      expect(() => apply("  old")).toThrow("duplicate.txt (hunk 1): ambiguous exact matches at lines 1 and 3");
      expect(() => apply("old")).toThrow("duplicate.txt (hunk 1): indentation/whitespace mismatch near lines 1 and 3 (multiple candidates)");
      expect(readFileSync(path, "utf8")).toBe(original);
    } finally { rmSync(f.base, { recursive: true, force: true }); }
  });
});
