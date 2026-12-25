import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { jobWorkspaceId, observeDiagnosticEvents } from "@tela/core";
import { createChatToolRuntime, JOB_ACTIVITY_DIRECTORY } from "./tools";
import { readJobActivity } from "./job-activity";
import { registerTemporaryFixtureCleanup } from "../../../tests/support/temporary-fixtures";

const removeFixture = registerTemporaryFixtureCleanup();

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "tela-chat-tools-"));
  const root = join(base, "project");
  mkdirSync(root);
  git(root, ["init"]);
  git(root, ["config", "user.email", "tela@example.invalid"]);
  git(root, ["config", "user.name", "Tela Test"]);
  writeFileSync(join(root, "README.md"), "hello\nworld\n");
  git(root, ["add", "README.md"]);
  git(root, ["commit", "-m", "Initial"]);
  const runtime = createChatToolRuntime({ allowedRoots: [root], stateRoot: join(base, "state") });
  return { base, root, runtime };
}

describe("Tela Chat first vertical slice", () => {
  test("effectful ingress records a content-free dispatch boundary", async () => {
    const f = fixture();
    const observed: unknown[] = [];
    const stop = observeDiagnosticEvents(event => {
      if (event.event === "tela_chat" && event.stage === "chat_capability_dispatch_received") {
        observed.push(event);
      }
    });
    try {
      expect(stop).toBeDefined();
      const workspace = await f.runtime.call("open_workspace", { path: f.root }) as { id: string };
      await f.runtime.call("read", { workspace_id: workspace.id, path: "README.md" });
      expect(observed).toHaveLength(0);
      const privatePayload = "ONLY_IN_TEST_FILE_NOT_DIAGNOSTICS";
      await f.runtime.call("apply_patch", {
        workspace_id: workspace.id,
        patch: `*** Begin Patch\n*** Add File: payload.txt\n+${privatePayload}\n*** End Patch`,
      });
      expect(readFileSync(join(f.root, "payload.txt"), "utf8")).toContain(privatePayload);
      // Invalid input reached service dispatch but never acquired a workspace.
      await expect(f.runtime.call("apply_patch", {
        workspace_id: "x".repeat(17_000), patch: "not a patch",
      })).rejects.toThrow();
      expect(observed).toHaveLength(2);
      const log = JSON.stringify(observed);
      expect(log).toContain("chat_capability_dispatch_received");
      expect(log).toContain("apply_patch");
      expect(log).not.toContain(privatePayload);
      expect(log).not.toContain(f.root);
      expect(log).not.toContain(workspace.id);
    } finally {
      stop?.();
      await f.runtime.close();
      removeFixture(f.base);
    }
  });

  test("open -> read -> patch -> exec/status -> show changes stays inside one approved workspace", async () => {
    const f = fixture();
    try {
      const workspace = await f.runtime.call("open_workspace", { path: f.root }) as { id: string; root: string };
      expect(workspace.root).toBe(realpathSync(f.root));

      const read = await f.runtime.call("read", {
        workspace_id: workspace.id,
        path: "README.md",
        offset: 1,
        limit: 10,
      }) as { content: string; totalLines: number };
      expect(read.content).toContain("1: hello");
      expect(read.totalLines).toBe(2);

      const many = await f.runtime.call("read_many", {
        workspace_id: workspace.id,
        reads: [{ path: "README.md", limit: 1 }, { path: "README.md", offset: 2, limit: 1 }],
      }) as { files: readonly { content: string }[] };
      expect(many.files.map(item => item.content)).toEqual(["1: hello", "2: world"]);

      await f.runtime.call("apply_patch", {
        workspace_id: workspace.id,
        patch: `*** Begin Patch\n*** Update File: README.md\n@@\n hello\n-world\n+tela\n*** Add File: notes.txt\n+new file\n*** End Patch`,
      });
      expect(readFileSync(join(f.root, "README.md"), "utf8")).toBe("hello\ntela\n");

      const operationId = randomUUID();
      const processResult = await f.runtime.call("exec_command", {
        workspace_id: workspace.id,
        operation_id: operationId,
        cmd: process.platform === "win32" ? "echo process-ok" : "printf process-ok",
        yield_time_ms: 1000,
      }) as { output: string; state: string };
      expect(processResult.output).toContain("process-ok");
      expect(processResult.state).toBe("exited");
      const status = await f.runtime.call("process_status", {
        workspace_id: workspace.id,
        operation_id: operationId,
      }) as { state: string; ioAvailable: boolean };
      expect(status).toMatchObject({ state: "exited", ioAvailable: false });

      const changes = await f.runtime.call("show_changes", { workspace_id: workspace.id }) as {
        status: string;
        patch: string;
        untracked: readonly string[];
      };
      expect(changes.patch).toContain("-world");
      expect(changes.patch).toContain("+tela");
      expect(changes.untracked).toContain("notes.txt");
    } finally {
      await f.runtime.close();
      removeFixture(f.base);
    }
  });

  test("a delegated conversation's calls run in the real folder and are recorded only under it", async () => {
    const f = fixture();
    const root = join(f.base, "state", JOB_ACTIVITY_DIRECTORY);
    try {
      const plain = await f.runtime.call("open_workspace", { path: f.root }) as { workspace_id: string };
      const jobId = randomUUID(), other = randomUUID();
      const since = new Date().toISOString();
      const opened = await f.runtime.call("open_workspace", { path: jobWorkspaceId(plain.workspace_id, jobId) }) as { workspace_id: string; root: string };
      expect(opened).toMatchObject({ workspace_id: jobWorkspaceId(plain.workspace_id, jobId), root: realpathSync(f.root) });
      const workspace_id = opened.workspace_id;
      await f.runtime.call("apply_patch", { workspace_id, patch: "*** Begin Patch\n*** Add File: new.txt\n+PRIVATE_BODY\n*** End Patch" });
      const quick = await f.runtime.call("exec_command", { workspace_id, cmd: "exit 3" }) as { state: string };
      expect(quick.state).toBe("exited");
      // The command outlives its first call; a later one reports its end.
      const slow = await f.runtime.call("exec_command", { workspace_id, cmd: "sleep 0.4", yield_time_ms: 0 }) as { operationId: string };
      expect(readJobActivity(root, jobId, since)?.commands.at(-1)).toMatchObject({ command: "sleep 0.4", state: "running" });
      await f.runtime.call("process_status", { workspace_id, operation_id: slow.operationId, wait_ms: 5_000 });
      await expect(f.runtime.call("read", { workspace_id, path: "../outside" })).rejects.toThrow();
      await f.runtime.call("read", { workspace_id: plain.workspace_id, path: "README.md" });
      const activity = readJobActivity(root, jobId, since)!;
      expect(activity).toMatchObject({ toolCalls: 6, failedCalls: 1, patchedFiles: ["new.txt"],
        commands: [{ command: "exit 3", state: "exited", exitCode: 3 }, { command: "sleep 0.4", state: "exited", exitCode: 0 }] });
      expect(JSON.stringify(activity)).not.toContain("PRIVATE_BODY");
      expect(readJobActivity(root, jobId, new Date(Date.now() + 1_000).toISOString())?.toolCalls).toBe(0);
      expect(readJobActivity(root, other, since)).toBeUndefined();
      await expect(f.runtime.call("read", { workspace_id: jobWorkspaceId("chatws_missing", other), path: "README.md" })).rejects.toThrow("unknown");
    } finally {
      await f.runtime.close();
      await removeFixture(f.base);
    }
  });

  test("workspace registration refuses a path outside locally approved roots", async () => {
    const f = fixture();
    const outside = mkdtempSync(join(tmpdir(), "tela-chat-unapproved-"));
    try {
      await expect(f.runtime.call("open_workspace", { path: outside })).rejects.toThrow("outside locally approved roots");
    } finally {
      await f.runtime.close();
      removeFixture(f.base);
      removeFixture(outside);
    }
  });

  test("open_workspace loads bounded root instructions and advertises nested instructions explicitly", async () => {
    const f = fixture();
    try {
      mkdirSync(join(f.root, "packages", "app"), { recursive: true });
      mkdirSync(join(f.root, "node_modules", "ignored"), { recursive: true });
      writeFileSync(join(f.root, "AGENTS.md"), "root agent rules\n");
      writeFileSync(join(f.root, "CLAUDE.md"), "root claude rules\n");
      writeFileSync(join(f.root, "packages", "AGENTS.md"), "package rules\n");
      writeFileSync(join(f.root, "packages", "app", "CLAUDE.MD"), "app rules\n");
      writeFileSync(join(f.root, "node_modules", "ignored", "AGENTS.md"), "dependency rules\n");

      const opened = await f.runtime.call("open_workspace", { path: f.root }) as {
        instructionRevision: string;
        instructions: readonly { path: string; content: string; source: string; scope: string }[];
        availableInstructionFiles: readonly string[];
        instructionScanComplete: boolean;
        globalInstructionStatus: string;
      };
      expect(opened.instructions.filter(instruction => instruction.source === "workspace")).toEqual([
        { path: "AGENTS.md", content: "root agent rules\n", source: "workspace", scope: "project" },
        { path: "CLAUDE.md", content: "root claude rules\n", source: "workspace", scope: "project" },
      ]);
      expect(opened.instructions.some(instruction => instruction.path === "~/.codex/AGENTS.md" && instruction.source === "global" && instruction.scope === "user")).toBe(opened.globalInstructionStatus === "loaded");
      expect(opened.availableInstructionFiles).toEqual([
        "packages/AGENTS.md",
        "packages/app/CLAUDE.MD",
      ]);
      expect(opened.instructionScanComplete).toBe(true);
      const repeated = await f.runtime.call("open_workspace", { path: f.root,
        known_instruction_revision: opened.instructionRevision }) as { instructions: unknown[]; instructionsUnchanged: boolean };
      expect(repeated.instructionsUnchanged).toBe(true);
      expect(repeated.instructions).toEqual([]);
      writeFileSync(join(f.root, "AGENTS.md"), "updated root rules\n");
      const changed = await f.runtime.call("open_workspace", { path: f.root,
        known_instruction_revision: opened.instructionRevision }) as { instructions: { content: string }[]; instructionsUnchanged: boolean };
      expect(changed.instructionsUnchanged).toBe(false);
      expect(changed.instructions.some(row => row.content === "updated root rules\n")).toBe(true);
    } finally {
      await f.runtime.close();
      removeFixture(f.base);
    }
  });

  test("repository exploration lists directories and searches bounded text without shell access", async () => {
    const f = fixture();
    try {
      mkdirSync(join(f.root, "src"));
      mkdirSync(join(f.root, "node_modules", "ignored"), { recursive: true });
      writeFileSync(join(f.root, "src", "alpha.ts"), "export const Needle = 'first';\n");
      writeFileSync(join(f.root, "src", "beta.ts"), "// needle second\n");
      writeFileSync(join(f.root, "node_modules", "ignored", "dep.js"), "needle dependency\n");
      const workspace = await f.runtime.call("open_workspace", { path: f.root }) as { id: string };

      const listed = await f.runtime.call("list_directory", {
        workspace_id: workspace.id,
        path: "src",
      }) as { path: string; entries: readonly { name: string; kind: string }[]; hasMore: boolean };
      expect(listed).toMatchObject({
        path: "src",
        entries: [
          { name: "alpha.ts", kind: "file" },
          { name: "beta.ts", kind: "file" },
        ],
        hasMore: false,
      });

      const searched = await f.runtime.call("search_text", {
        workspace_id: workspace.id,
        query: "needle",
      }) as { matches: readonly { path: string; line: number; preview: string }[]; scanComplete: boolean };
      expect(searched.matches).toEqual([
        { path: "src/alpha.ts", line: 1, preview: "export const Needle = 'first';" },
        { path: "src/beta.ts", line: 1, preview: "// needle second" },
      ]);
      expect(searched.scanComplete).toBe(true);
    } finally {
      await f.runtime.close();
      removeFixture(f.base);
    }
  });

  test("search covers project files before ignored output uses up the budget", async () => {
    const f = fixture();
    try {
      // Ignored output sorts first and alone exceeds the 32 MiB text budget.
      mkdirSync(join(f.root, "cache"));
      mkdirSync(join(f.root, "src"));
      writeFileSync(join(f.root, ".gitignore"), "cache/\nnotes.local\n");
      const filler = ("x".repeat(1023) + "\n").repeat(1900);
      for (let index = 0; index < 20; index += 1) writeFileSync(join(f.root, "cache", `${index}.txt`), filler);
      writeFileSync(join(f.root, "notes.local"), "Needle in an ignored note\n");
      writeFileSync(join(f.root, "src", "deep.ts"), "Needle\n");
      writeFileSync(join(f.root, "src", "한글.ts"), "Needle\n");
      writeFileSync(join(f.root, "src", "gone.ts"), "Needle\n");
      git(f.root, ["add", "."]);
      rmSync(join(f.root, "src", "gone.ts"));
      const { id } = await f.runtime.call("open_workspace", { path: f.root }) as { id: string };
      const found = await f.runtime.call("search_text", { workspace_id: id, query: "Needle" }) as {
        matches: readonly { path: string }[]; scanComplete: boolean; ignoredFilesPartial?: boolean };
      expect(found.matches.map(row => row.path.normalize("NFC")).sort()).toEqual(["notes.local", "src/deep.ts", "src/한글.ts"]);
      expect(found).toMatchObject({ scanComplete: true, ignoredFilesPartial: true });
    } finally { await f.runtime.close(); removeFixture(f.base); }
  });

  test("every later result shows that root or nested instructions changed", async () => {
    const f = fixture();
    try {
      mkdirSync(join(f.root, "nested"));
      writeFileSync(join(f.root, "AGENTS.md"), "root v1\n");
      writeFileSync(join(f.root, "nested", "AGENTS.md"), "nested v1\n");
      const opened = await f.runtime.call("open_workspace", { path: f.root }) as { id: string; instructionRevision: string };
      const revision = async () => (await f.runtime.call("list_directory", { workspace_id: opened.id }) as { instructionRevision: string }).instructionRevision;
      expect(await revision()).toBe(opened.instructionRevision);
      writeFileSync(join(f.root, "nested", "AGENTS.md"), "nested v2\n");
      const nested = await revision();
      expect(nested).not.toBe(opened.instructionRevision);
      const edited = await f.runtime.call("exec_command", { workspace_id: opened.id, cmd: "echo root v2 > AGENTS.md" }) as { instructionRevision: string };
      expect(edited.instructionRevision).not.toBe(nested);
      const reopened = await f.runtime.call("open_workspace", { path: f.root, known_instruction_revision: opened.instructionRevision }) as {
        instructionRevision: string; instructions: readonly { content: string }[] };
      expect(reopened.instructionRevision).toBe(await revision());
      expect(reopened.instructions.some(row => row.content.includes("root v2"))).toBe(true);
    } finally { await f.runtime.close(); removeFixture(f.base); }
  });

  test("read_many reports each path separately without erasing a valid neighbor or exposing host paths",async()=>{
    const f=fixture();
    try{
      const workspace=await f.runtime.call("open_workspace",{path:f.root}) as {id:string};
      writeFileSync(join(f.root,"binary.dat"),Buffer.from([0,1,2,3]));
      const {files:results}=await f.runtime.call("read_many",{
        workspace_id:workspace.id,reads:[
          {path:"README.md",limit:1},
          {path:"missing-file-sensitive-name.txt"},
          {path:"../outside.txt"},
          {path:"binary.dat"},
          {path:"."},
          {path:"README.md",offset:2,limit:1},
        ],
      }) as {files:ReadonlyArray<{path:string;status:string;content:string;error?:{code:string;message:string}}>};
      expect(results.map(x=>x.status)).toEqual(["ok","error","error","error","error","ok"]);
      expect(results[0]?.content).toBe("1: hello");
      expect(results[1]?.error?.code).toBe("not_found");
      expect(results[2]?.error?.code).toBe("path_denied");
      expect(results[3]?.error?.code).toBe("binary");
      expect(results[4]?.error?.code).toBe("path_denied");
      expect(results[5]?.content).toBe("2: world");
      expect(JSON.stringify(results)).not.toContain(f.root);
      // An invalid workspace is an owner failure, not an item-level bypass.
      await expect(f.runtime.call("read_many",{
        workspace_id:"foreign",reads:[{path:"README.md"}],
      })).rejects.toThrow();
    }finally{
      await f.runtime.close();
      removeFixture(f.base);
    }
  });

  test("read_many accounts for budget-limited files instead of silently omitting requested results",async()=>{
    const f=fixture();
    try{
      const workspace=await f.runtime.call("open_workspace",{path:f.root}) as {id:string};
      writeFileSync(join(f.root,"giant.txt"),("a".repeat(1600)+"\n").repeat(400));
      writeFileSync(join(f.root,"many.txt"),Array.from({length:400},(_,i)=>`line ${i}\n`).join(""));
      const {files:results}=await f.runtime.call("read_many",{
        workspace_id:workspace.id,reads:[
          {path:"giant.txt",limit:400}, {path:"README.md",limit:1},
          {path:"many.txt",limit:400},{path:"many.txt",limit:400},
          {path:"many.txt",limit:400},{path:"README.md",limit:1},
        ],
      }) as {files:ReadonlyArray<{status:string;content:string;error?:{code:string}}>};
      expect(results).toHaveLength(6);
      expect(results[0]?.status).toBe("skipped");
      expect(results[0]?.error?.code).toBe("batch_budget_exhausted");
      expect(results[1]?.status).toBe("ok");
      expect(results[2]?.status).toBe("ok");
      expect(results[3]?.status).toBe("ok");
      expect(results[4]?.status).toBe("ok");
      expect(results[5]?.status).toBe("skipped");
      expect(results[5]?.error?.code).toBe("batch_budget_exhausted");
      const { files: bounded } = await f.runtime.call("read_many", {
        workspace_id: workspace.id, max_total_lines: 2,
        reads: [{ path: "README.md", limit: 1 }, { path: "many.txt" }, { path: "README.md" }],
      }) as { files: ReadonlyArray<{ status: string; content: string; hasMore: boolean }> };
      expect(bounded.map(row => row.status)).toEqual(["ok", "ok", "skipped"]);
      expect(bounded[1]).toMatchObject({ content: "1: line 0", hasMore: true });
      for (const max_total_lines of [0, 1201]) {
        await expect(f.runtime.call("read_many", {
          workspace_id: workspace.id, max_total_lines, reads: [{ path: "README.md" }],
        })).rejects.toThrow("max_total_lines");
      }
    }finally{
      await f.runtime.close();
      removeFixture(f.base);
    }
  });

  test("show_changes never walks upward into an unapproved parent Git repository", async () => {
    const base = mkdtempSync(join(tmpdir(), "tela-chat-parent-repo-"));
    const child = join(base, "approved-child");
    mkdirSync(child);
    git(base, ["init"]);
    git(base, ["config", "user.email", "tela@example.invalid"]);
    git(base, ["config", "user.name", "Tela Test"]);
    writeFileSync(join(child, "inside.txt"), "inside\n");
    git(base, ["add", "."]);
    git(base, ["commit", "-m", "Initial"]);
    const runtime = createChatToolRuntime({ allowedRoots: [child], stateRoot: join(base, ".tela-state") });
    try {
      const workspace = await runtime.call("open_workspace", { path: child }) as { id: string };
      await expect(runtime.call("show_changes", { workspace_id: workspace.id }))
        .rejects.toThrow("outside the approved workspace root");
    } finally {
      await runtime.close();
      removeFixture(base);
    }
  });
});
