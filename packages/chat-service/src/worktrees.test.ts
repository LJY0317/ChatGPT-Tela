import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  readOwnershipManifest,
  unregisterOwnedResource,
} from "@tela/product-lifecycle";
import { ChatWorkspaceRegistry } from "./workspaces";
import { createChatToolRuntime } from "./tools";
import { ChatProcessManager } from "./processes";
import {
  ChatManagedWorktreeManager,
  ChatManagedWorktreeOwnershipObserver,
  MANAGED_WORKTREE_IDLE_MS,
} from "./worktrees";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function listedWorktreeIds(cwd: string): string[] {
  return git(cwd, ["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter(line => line.startsWith("worktree "))
    .map(line => line.slice(9).replace(/\\/g, "/").split("/").at(-1)!)
    .filter(Boolean);
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "tela-chat-worktree-"));
  const source = join(base, "source");
  const state = join(base, "state");
  const managedRoot = join(state, "managed-worktrees");
  const workspaceStore = join(state, "workspaces-v1.json");
  const worktreeStore = join(state, "managed-worktrees-v1.json");
  const ownershipManifest = join(state, "ownership-v1.json");
  mkdirSync(source);
  git(source, ["init"]);
  git(source, ["config", "user.email", "tela@example.invalid"]);
  git(source, ["config", "user.name", "Tela Test"]);
  writeFileSync(join(source, "README.md"), "base\n");
  git(source, ["add", "README.md"]);
  git(source, ["commit", "-m", "Initial"]);
  const workspaces = new ChatWorkspaceRegistry({
    allowedRoots: [source],
    managedRoots: [managedRoot],
    storePath: workspaceStore,
  });
  const sourceWorkspace = workspaces.open(source);
  const manager = new ChatManagedWorktreeManager({
    workspaces,
    managedRoot,
    storePath: worktreeStore,
    ownershipManifestPath: ownershipManifest,
    installId: "install-worktree-test",
    productVersion: "0.0.0",
  });
  return {
    base,
    source,
    state,
    managedRoot,
    workspaceStore,
    worktreeStore,
    ownershipManifest,
    workspaces,
    sourceWorkspace,
    manager,
  };
}

describe("Tela Chat managed worktree ownership", () => {
  (process.platform === "win32" ? test.skip : test)("full dispatch creates and reopens only owned worktrees and runs the real owner worker in them", async () => {
    const f = fixture();
    const worker = join(f.base, "worker"), runner = join(f.base, "worker.ts");
    const approvedRootsPath = join(f.state, "approved-roots.json");
    const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    writeFileSync(runner, `import { runProcessOwnerWorker } from ${JSON.stringify(join(import.meta.dir, "process-owner-worker.ts"))}; await runProcessOwnerWorker();\n`);
    writeFileSync(worker, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(runner)} "$@"\n`, { mode: 0o700 });
    writeFileSync(approvedRootsPath, JSON.stringify({ version: 1, roots: [f.source] }));
    const options = {
      allowedRoots: [f.source], stateRoot: f.state,
      ownership: { installId: "install-worktree-test", productVersion: "0.0.0", manifestPath: f.ownershipManifest },
      ownerWorker: { executable: worker, workspaceStorePath: f.workspaceStore, approvedRootsPath },
    };
    const runtime = createChatToolRuntime(options);
    let reopenedRuntime: ReturnType<typeof createChatToolRuntime> | undefined;
    try {
      git(f.source, ["tag", "base"]);
      writeFileSync(join(f.source, "README.md"), "dirty source\n");
      const args = { path: f.source, mode: "worktree", base_ref: "base" };
      for (const permission of ["read-only", "files"] as const) {
        await expect(runtime.call("open_workspace", args, undefined, permission)).rejects.toThrow("local " + permission);
      }
      expect(runtime.worktrees!.list()).toEqual([]);
      await expect(runtime.call("open_workspace", { path: f.source, mode: "invalid" })).rejects.toThrow("mode");
      await expect(runtime.call("open_workspace", { path: f.source, base_ref: "base" })).rejects.toThrow("base_ref");
      expect(await runtime.call("open_workspace", { path: f.source })).toMatchObject({
        id: f.sourceWorkspace.id, kind: "user", mode: "checkout",
      });
      const opened = await runtime.call("open_workspace", args) as { id: string; root: string };
      expect(opened).toMatchObject({
        workspace_id: opened.id, kind: "managed", mode: "worktree", source_root: realpathSync(f.source),
        worktree: { path: opened.root, base_ref: "base", base_sha: git(f.source, ["rev-parse", "base"]),
          dirty_source: true, detached: true, managed: true },
      });
      expect(readFileSync(join(opened.root, "README.md"), "utf8")).toBe("base\n");
      expect(await runtime.call("open_workspace", { path: opened.root })).toMatchObject({ id: opened.id, kind: "managed", mode: "worktree" });
      expect(runtime.worktrees!.list()).toHaveLength(1);
      const unowned = join(f.managedRoot, "unowned");
      git(f.source, ["worktree", "add", "--detach", unowned, "HEAD"]);
      await expect(runtime.call("open_workspace", { path: unowned })).rejects.toThrow("not registered");
      expect(runtime.worktrees!.list()).toHaveLength(1);

      const record = runtime.worktrees!.list()[0]!;
      expect(readOwnershipManifest(f.ownershipManifest)?.resources).toContainEqual({
        kind: "managed-worktree", id: record.resourceId, owner: "chat",
        path: opened.root, repositoryIdentity: record.repositoryIdentity,
      });
      await runtime.close();
      reopenedRuntime = createChatToolRuntime(options);
      expect(await reopenedRuntime.call("open_workspace", { path: opened.root })).toMatchObject({ id: opened.id, kind: "managed", mode: "worktree" });
      const result = await reopenedRuntime.call("exec_command", {
        workspace_id: opened.id, cmd: "printf owner-worker > owned.txt", yield_time_ms: 12000,
      });
      expect(result).toMatchObject({ workspaceId: opened.id, state: "exited", exitCode: 0 });
      expect(readFileSync(join(opened.root, "owned.txt"), "utf8")).toBe("owner-worker");
      expect(existsSync(join(f.source, "owned.txt"))).toBe(false);
      expect(readFileSync(join(f.source, "README.md"), "utf8")).toBe("dirty source\n");
      expect((await reopenedRuntime.worktrees!.remove(record.id)).preserved).toBe(true);
      expect(await reopenedRuntime.call("read", { workspace_id: opened.id, path: "owned.txt" }))
        .toMatchObject({ content: "1: owner-worker" });
      await unregisterOwnedResource({
        path: f.ownershipManifest, installId: options.ownership.installId,
        productVersion: options.ownership.productVersion, resourceId: record.resourceId,
      });
      await expect(reopenedRuntime.call("open_workspace", { path: opened.root })).rejects.toThrow("ownership is not registered");
      await expect(reopenedRuntime.call("exec_command", {
        workspace_id: opened.id, cmd: "printf forbidden > denied.txt",
      })).rejects.toThrow("process owner");
      expect(existsSync(join(opened.root, "denied.txt"))).toBe(false);
    } finally {
      try { await (reopenedRuntime ?? runtime).close(); }
      finally { rmSync(f.base, { recursive: true, force: true }); }
    }
  }, 30000);

  test("creates only under Tela state, records exact ownership, and removes a clean base worktree", async () => {
    const f = fixture();
    try {
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      expect(created.workspace.kind).toBe("managed");
      expect(created.worktree.path.startsWith(`${realpathSync(f.managedRoot)}${sep}`)).toBe(true);
      expect(created.worktree.sourceRoot).toBe(realpathSync(f.source));
      const manifest = readOwnershipManifest(f.ownershipManifest);
      expect(manifest?.installId).toBe("install-worktree-test");
      expect(manifest?.resources).toContainEqual({
        kind: "managed-worktree",
        id: created.worktree.resourceId,
        owner: "chat",
        path: created.worktree.path,
        repositoryIdentity: created.worktree.repositoryIdentity,
      });
      expect((await f.manager.inspect(created.worktree.id)).state).toBe("owned-clean");
      const observer = new ChatManagedWorktreeOwnershipObserver(f.manager);
      expect(await observer.observe(
        manifest!.resources.find(resource => resource.id === created.worktree.resourceId)!,
        manifest!,
      )).toBe("owned");
      const removed = await f.manager.remove(created.worktree.id);
      expect(removed).toMatchObject({ removed: true, preserved: false });
      expect(existsSync(created.worktree.path)).toBe(false);
      expect(readOwnershipManifest(f.ownershipManifest)?.resources).toEqual([]);
      expect(existsSync(f.source)).toBe(true);
      expect(readFileSync(join(f.source, "README.md"), "utf8")).toBe("base\n");
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  test("dirty managed worktree is preserved and remains in the uninstall manifest", async () => {
    const f = fixture();
    try {
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      writeFileSync(join(created.worktree.path, "notes.txt"), "user-significant\n");
      const inspection = await f.manager.inspect(created.worktree.id);
      expect(inspection.state).toBe("dirty");
      expect((await f.manager.remove(created.worktree.id))).toMatchObject({ removed: false, preserved: true });
      expect(existsSync(created.worktree.path)).toBe(true);
      expect(readOwnershipManifest(f.ownershipManifest)?.resources.some(resource => resource.id === created.worktree.resourceId))
        .toBe(true);
      const observer = new ChatManagedWorktreeOwnershipObserver(f.manager);
      expect(await observer.observe(
        readOwnershipManifest(f.ownershipManifest)!.resources[0]!,
        readOwnershipManifest(f.ownershipManifest)!,
      )).toBe("dirty");
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  test("clean detached commits are preserved instead of being made unreachable", async () => {
    const f = fixture();
    try {
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      writeFileSync(join(created.worktree.path, "README.md"), "new commit\n");
      git(created.worktree.path, ["add", "README.md"]);
      git(created.worktree.path, ["commit", "-m", "Managed change"]);
      const inspection = await f.manager.inspect(created.worktree.id);
      expect(inspection.state).toBe("head-drift");
      expect(inspection.headSha).not.toBe(created.worktree.baseSha);
      expect((await f.manager.remove(created.worktree.id))).toMatchObject({ removed: false, preserved: true });
      expect(existsSync(created.worktree.path)).toBe(true);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  test("idle worktrees are retired only when nothing would be lost", async () => {
    const f = fixture();
    try {
      const make = async () => (await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id })).worktree;
      const commit = (path: string) => {
        writeFileSync(join(path, "README.md"), `${path}\n`);
        git(path, ["commit", "-am", "Managed change"]);
      };
      const clean = await make(), onBranch = await make(), detached = await make(), dirty = await make(), gone = await make();
      git(onBranch.path, ["switch", "-c", "feature"]);
      commit(onBranch.path);
      commit(detached.path);
      writeFileSync(join(dirty.path, "notes.txt"), "keep\n");
      git(f.source, ["worktree", "remove", "--force", gone.path]);

      expect(await f.manager.retireIdle()).toEqual({ removed: 0, preserved: 0 });
      const later = Date.now() + MANAGED_WORKTREE_IDLE_MS + 60_000;
      const recentlyUsed = await make();
      utimesSync(recentlyUsed.path, later / 1000, later / 1000);
      expect(await f.manager.retireIdle(later)).toEqual({ removed: 3, preserved: 2 });
      expect(f.manager.list().map(record => record.id).sort()).toEqual([detached.id, dirty.id, recentlyUsed.id].sort());
      expect([clean, onBranch, detached, dirty].map(record => existsSync(record.path))).toEqual([false, false, true, true]);
      expect(git(f.source, ["log", "-1", "--format=%s", "feature"])).toBe("Managed change");
      expect(readOwnershipManifest(f.ownershipManifest)?.resources).toHaveLength(3);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  test("ownership marker drift prevents destructive cleanup", async () => {
    const f = fixture();
    try {
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      const rawGitDir = git(created.worktree.path, ["rev-parse", "--git-dir"]);
      const gitDir = resolve(created.worktree.path, rawGitDir);
      writeFileSync(join(gitDir, "chatgpt-tela-owner-v1.json"), JSON.stringify({ version: 1, installId: "foreign" }));
      expect((await f.manager.inspect(created.worktree.id)).state).toBe("unsafe");
      expect((await f.manager.remove(created.worktree.id))).toMatchObject({ removed: false, preserved: true });
      expect(existsSync(created.worktree.path)).toBe(true);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  test("a managed worktree path replaced by a symlink is never removed as Tela-owned", async () => {
    if (process.platform === "win32") return;
    const f = fixture();
    const outside = mkdtempSync(join(tmpdir(), "tela-chat-worktree-outside-"));
    try {
      writeFileSync(join(outside, "sentinel.txt"), "outside\n");
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      rmSync(created.worktree.path, { recursive: true, force: true });
      symlinkSync(outside, created.worktree.path, "dir");
      const inspection = await f.manager.inspect(created.worktree.id);
      expect(inspection.state).toBe("unsafe");
      expect((await f.manager.remove(created.worktree.id))).toMatchObject({ removed: false, preserved: true });
      expect(readFileSync(join(outside, "sentinel.txt"), "utf8")).toBe("outside\n");
    } finally {
      rmSync(f.base, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("missing source repository preserves the managed worktree", async () => {
    const f = fixture();
    try {
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      renameSync(f.source, `${f.source}.moved`);
      const inspection = await f.manager.inspect(created.worktree.id);
      expect(inspection.state).toBe("source-missing");
      expect((await f.manager.remove(created.worktree.id))).toMatchObject({ removed: false, preserved: true });
      expect(existsSync(created.worktree.path)).toBe(true);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  test("a missing worktree directory cleans only its exact proven stale Git registration", async () => {
    const f = fixture();
    try {
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      rmSync(created.worktree.path, { recursive: true, force: true });
      const inspection = await f.manager.inspect(created.worktree.id);
      expect(inspection).toMatchObject({ state: "owned-missing-registration", removable: true });
      expect(listedWorktreeIds(f.source)).toContain(created.worktree.id);
      expect(await f.manager.remove(created.worktree.id)).toMatchObject({ removed: true, preserved: false });
      expect(listedWorktreeIds(f.source)).not.toContain(created.worktree.id);
      expect(readOwnershipManifest(f.ownershipManifest)?.resources).toEqual([]);
      expect(existsSync(f.source)).toBe(true);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  test("a missing worktree without its exact admin marker is preserved", async () => {
    const f = fixture();
    try {
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      const rawGitDir = git(created.worktree.path, ["rev-parse", "--git-dir"]);
      const gitDir = resolve(created.worktree.path, rawGitDir);
      rmSync(join(gitDir, "chatgpt-tela-owner-v1.json"), { force: true });
      rmSync(created.worktree.path, { recursive: true, force: true });
      const inspection = await f.manager.inspect(created.worktree.id);
      expect(inspection.state).toBe("ownership-drift");
      expect(await f.manager.remove(created.worktree.id)).toMatchObject({ removed: false, preserved: true });
      expect(listedWorktreeIds(f.source)).toContain(created.worktree.id);
      expect(readOwnershipManifest(f.ownershipManifest)?.resources.some(resource => resource.id === created.worktree.resourceId))
        .toBe(true);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  test("reconcile repairs a provisioning record whose manifest registration was interrupted", async () => {
    const f = fixture();
    try {
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      const store = JSON.parse(readFileSync(f.worktreeStore, "utf8")) as {
        version: 1;
        worktrees: Array<Record<string, unknown>>;
      };
      store.worktrees[0]!.lifecycle = "provisioning";
      writeFileSync(f.worktreeStore, `${JSON.stringify(store, null, 2)}\n`);
      await unregisterOwnedResource({
        path: f.ownershipManifest,
        installId: "install-worktree-test",
        productVersion: "0.0.0",
        resourceId: created.worktree.resourceId,
      });

      const restoredWorkspaces = new ChatWorkspaceRegistry({
        allowedRoots: [f.source],
        managedRoots: [f.managedRoot],
        storePath: f.workspaceStore,
      });
      const restored = new ChatManagedWorktreeManager({
        workspaces: restoredWorkspaces,
        managedRoot: f.managedRoot,
        storePath: f.worktreeStore,
        ownershipManifestPath: f.ownershipManifest,
        installId: "install-worktree-test",
        productVersion: "0.0.0",
      });
      await restored.reconcile();
      expect(restored.list()[0]?.lifecycle).toBe("active");
      expect(readOwnershipManifest(f.ownershipManifest)?.resources.some(resource => resource.id === created.worktree.resourceId))
        .toBe(true);
      expect((await restored.inspect(created.worktree.id)).state).toBe("owned-clean");
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  test("reconcile finishes an interrupted exact removal after the directory disappeared", async () => {
    const f = fixture();
    try {
      const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
      const store = JSON.parse(readFileSync(f.worktreeStore, "utf8")) as {
        version: 1;
        worktrees: Array<Record<string, unknown>>;
      };
      store.worktrees[0]!.lifecycle = "removing";
      writeFileSync(f.worktreeStore, `${JSON.stringify(store, null, 2)}\n`);
      rmSync(created.worktree.path, { recursive: true, force: true });

      const restoredWorkspaces = new ChatWorkspaceRegistry({
        allowedRoots: [f.source],
        managedRoots: [f.managedRoot],
        storePath: f.workspaceStore,
      });
      const restored = new ChatManagedWorktreeManager({
        workspaces: restoredWorkspaces,
        managedRoot: f.managedRoot,
        storePath: f.worktreeStore,
        ownershipManifestPath: f.ownershipManifest,
        installId: "install-worktree-test",
        productVersion: "0.0.0",
      });
      await restored.reconcile();
      expect(restored.list()).toEqual([]);
      expect(readOwnershipManifest(f.ownershipManifest)?.resources).toEqual([]);
      expect(git(f.source, ["worktree", "list", "--porcelain"])).not.toContain(created.worktree.path);
    } finally {
      rmSync(f.base, { recursive: true, force: true });
    }
  });
});


test("worktree removal holds exclusion across Git inspection and releases when cleanup refuses", async () => {
  const f = fixture();
  const processes = new ChatProcessManager({ workspaces: f.workspaces, storePath: join(f.state, "processes.json") });
  let resume!: () => void;
  try {
    const created = await f.manager.create({ sourceWorkspaceId: f.sourceWorkspace.id });
    writeFileSync(join(created.worktree.path, "dirty.txt"), "preserve");
    const inspect = f.manager.inspect.bind(f.manager);
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    f.manager.inspect = async (...args) => { entered(); await gate; return inspect(...args); };
    const removal = f.manager.remove(created.worktree.id);
    await waiting;
    try {
      await expect(processes.exec({ workspaceId: created.workspace.id, command: "true" })).rejects.toThrow("removal is in progress");
    } finally { resume(); }
    expect((await removal).preserved).toBe(true);
    expect(f.workspaces.get(created.workspace.id).root).toBe(created.worktree.path);
  } finally { resume?.(); await processes.close(); rmSync(f.base, { recursive: true, force: true }); }
});
