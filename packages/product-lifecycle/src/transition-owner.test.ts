import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { ensureOwnershipManifest } from "./ownership-store";
import { readOwnershipManifest } from "./ownership";
import { resolveProductPaths } from "./layout";
import { withPackagedTransitionOwner } from "./transition-owner";
import { acquireProductActivity, productActivityPath, releaseProductActivity } from "./activity";
import { macApplicationUpdatePath, packagedRepairJournalPath, packagedUninstallJournalPath, packagedUpgradeJournalPath } from "./packaged-transition";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tela-transition-owner-")); roots.push(root);
  const paths = resolveProductPaths({ platform: "linux", home: root, environment: {} });
  const manifest = await ensureOwnershipManifest({ path: paths.installManifest, productVersion: "fixture" });
  return { paths, installId: manifest.installId };
}

test("one transition owns the install across awaits; competitors never enter or steal it", async () => {
  const input = await fixture();
  let finish!: () => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const owner = withPackagedTransitionOwner(input, async () => { entered(); await gate; });
  await ready;
  try {
    let competitorEntered = false;
    await expect(withPackagedTransitionOwner(input, async () => { competitorEntered = true; })).rejects.toThrow("another installer owns");
    expect(competitorEntered).toBe(false);
    const other = await fixture();
    await expect(withPackagedTransitionOwner(other, async () => "independent")).resolves.toBe("independent");
  } finally { finish(); await owner; }
  await expect(withPackagedTransitionOwner(input, async () => "next")).resolves.toBe("next");
  expect(readOwnershipManifest(input.paths.installManifest)?.resources.some(row => row.id === "transition-coordinator")).toBe(true);
});

test("operation failure releases the lock without claiming success or deleting evidence", async () => {
  const input = await fixture(), checkpoint = join(input.paths.stateRoot, "install", "checkpoint.json");
  await expect(withPackagedTransitionOwner(input, async () => {
    writeFileSync(checkpoint, "pending"); throw new Error("synthetic refusal");
  })).rejects.toThrow("synthetic refusal");
  await withPackagedTransitionOwner(input, async () => { expect(readFileSync(checkpoint, "utf8")).toBe("pending"); });
});

test("an independently running coordinator exits without cleanup; next owner preserves the exact journal", async () => {
  const input = await fixture();
  await withPackagedTransitionOwner(input, async () => {});
  const checkpoint = join(input.paths.stateRoot, "install", "checkpoint.json");
  const module = pathToFileURL(join(import.meta.dir, "transition-owner.ts")).href;
  const script = `import { withPackagedTransitionOwner } from ${JSON.stringify(module)};
    import { writeFileSync } from 'node:fs'; import { resolveProductPaths } from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "layout.ts")).href)};
    const paths=resolveProductPaths({platform:'linux',home:${JSON.stringify(roots.at(-1))},environment:{}});
    await withPackagedTransitionOwner({paths,installId:${JSON.stringify(input.installId)}},async()=>{
      writeFileSync(${JSON.stringify(checkpoint)},'quiescing'); console.log('ready');
      await Bun.stdin.stream().getReader().read(); process.exit(23);
    });`;
  const child = Bun.spawn([process.execPath, "--eval", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    const reader = child.stdout.getReader();
    const ready = await reader.read(); reader.releaseLock();
    expect(new TextDecoder().decode(ready.value)).toContain("ready");
    await expect(withPackagedTransitionOwner(input, async () => {})).rejects.toThrow("another installer owns");
  } finally { child.stdin.write("exit\n"); child.stdin.end(); }
  expect(await child.exited).toBe(23);
  await withPackagedTransitionOwner(input, async () => { expect(readFileSync(checkpoint, "utf8")).toBe("quiescing"); });
});

test("a killed initializer is recovered at the same inode and only scratch is dropped", async () => {
  const input = await fixture();
  await withPackagedTransitionOwner(input, async () => {});
  const directory = join(input.paths.stateRoot, "install", "coordinator");
  const path = join(directory, "writer.sqlite");
  rmSync(path); // Start a new initialization in this isolated owned installation.
  const journal = macApplicationUpdatePath(input.paths);
  writeFileSync(journal, "last committed checkpoint");
  writeFileSync(journal + ".pending", "interrupted scratch");
  const child = Bun.spawn([process.execPath, "--eval", `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(path)});
    db.exec("BEGIN IMMEDIATE; PRAGMA application_id=1413827649; CREATE TABLE authority (install_id TEXT PRIMARY KEY);");
    console.log("initializing");
    await Bun.stdin.stream().getReader().read();
  `], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let inode!: number;
  try {
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("initializing");
    inode = statSync(path).ino;
    await expect(withPackagedTransitionOwner(input, async () => {})).rejects.toThrow("another installer owns");
  } finally {
    child.kill(9);
    await child.exited;
  }
  await withPackagedTransitionOwner(input, async () => {
    expect(statSync(path).ino).toBe(inode);
    expect(readFileSync(journal, "utf8")).toBe("last committed checkpoint");
    expect(readdirSync(join(input.paths.stateRoot, "install"))).not.toContain("application-update-v1.json.pending");
  });
  expect(readdirSync(directory).sort()).toEqual([".tela-owner.json", "writer.sqlite"]);
});

test("an unowned database is preserved and never treated as an expired owner", async () => {
  const input = await fixture();
  await withPackagedTransitionOwner(input, async () => {});
  const database = join(input.paths.stateRoot, "install", "coordinator", "writer.sqlite");
  writeFileSync(database, "foreign evidence");
  let entered = false;
  await expect(withPackagedTransitionOwner(input, async () => { entered = true; })).rejects.toThrow();
  expect(entered).toBe(false);
  expect(readFileSync(database, "utf8")).toBe("foreign evidence");
});

test("well-formed coordinator database with a foreign owner cannot enter a transition", async () => {
  const input = await fixture();
  await withPackagedTransitionOwner(input, async () => {});
  const path = join(input.paths.stateRoot, "install", "coordinator", "writer.sqlite");
  const database = new DatabaseSync(path);
  try { database.exec("UPDATE authority SET install_id='forged-owner'"); }
  finally { database.close(); }
  let entered = false;
  await expect(withPackagedTransitionOwner(input, async () => { entered = true; }))
    .rejects.toThrow("database ownership is invalid");
  expect(entered).toBe(false);
  expect(readFileSync(path).byteLength).toBeGreaterThan(0);
});

test("concurrent admissions for different scopes serialize and both succeed, while same scope still refuses duplicates", async () => {
  const input = await fixture();
  await withPackagedTransitionOwner(input, async () => {});
  const admitScope = (scope: string, holdMs = 60) => withPackagedTransitionOwner(
    { ...input, admission: { requested: "Web delegation" } },
    async () => {
      await new Promise(resolve => setTimeout(resolve, holdMs));
      const path = productActivityPath(input.paths.runtimeRoot, "web-broker", scope);
      const record = acquireProductActivity({ path, installId: input.installId, kind: "web-broker", scope });
      return { path, record };
    },
  );
  const [first, second] = await Promise.all([admitScope("gemini-1"), admitScope("chatgpt-1")]);
  try {
    expect(first.record.scope).toBe("gemini-1");
    expect(second.record.scope).toBe("chatgpt-1");
    await expect(admitScope("chatgpt-1", 0)).rejects.toThrow("already active");
  } finally {
    releaseProductActivity({ path: first.path, expected: first.record });
    releaseProductActivity({ path: second.path, expected: second.record });
  }
});

test("concurrent admissions across separate OS processes both pass without installer lock collisions", async () => {
  const input = await fixture();
  await withPackagedTransitionOwner(input, async () => {});
  const home = roots.at(-1)!;
  const ownerModule = pathToFileURL(join(import.meta.dir, "transition-owner.ts")).href;
  const layoutModule = pathToFileURL(join(import.meta.dir, "layout.ts")).href;
  const activityModule = pathToFileURL(join(import.meta.dir, "activity.ts")).href;
  const spawnAdmission = (scope: string) => {
    const script = `
      import { withPackagedTransitionOwner } from ${JSON.stringify(ownerModule)};
      import { resolveProductPaths } from ${JSON.stringify(layoutModule)};
      import { acquireProductActivity, productActivityPath, releaseProductActivity } from ${JSON.stringify(activityModule)};
      const paths = resolveProductPaths({ platform: "linux", home: ${JSON.stringify(home)}, environment: {} });
      const path = productActivityPath(paths.runtimeRoot, "web-broker", ${JSON.stringify(scope)});
      const record = await withPackagedTransitionOwner(
        { paths, installId: ${JSON.stringify(input.installId)}, admission: { requested: "Web delegation" } },
        async () => {
          await Bun.sleep(60);
          return acquireProductActivity({ path, installId: ${JSON.stringify(input.installId)}, kind: "web-broker", scope: ${JSON.stringify(scope)} });
        },
      );
      releaseProductActivity({ path, expected: record });
      console.log("admitted:" + record.scope);
    `;
    return Bun.spawn([process.execPath, "--eval", script], { stdout: "pipe", stderr: "pipe" });
  };
  const children = ["gemini-1", "chatgpt-1", "chatgpt-2"].map(spawnAdmission);
  const results = await Promise.all(children.map(async child => ({
    code: await child.exited,
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
  })));
  for (const [index, scope] of ["gemini-1", "chatgpt-1", "chatgpt-2"].entries()) {
    expect(results[index]!.stderr).toBe("");
    expect(results[index]!.code).toBe(0);
    expect(results[index]!.stdout.trim()).toBe(`admitted:${scope}`);
  }
});

test("admission is refused immediately when an active transition journal exists or a real transition holds the lock", async () => {
  const input = await fixture();
  await withPackagedTransitionOwner(input, async () => {});
  for (const journal of [
    macApplicationUpdatePath(input.paths),
    packagedUpgradeJournalPath(input.paths),
    packagedRepairJournalPath(input.paths),
    packagedUninstallJournalPath(input.paths),
  ]) {
    writeFileSync(journal, "active fixture");
    let entered = false;
    const started = performance.now();
    try {
      await expect(withPackagedTransitionOwner(
        { ...input, admission: { requested: "Web delegation", timeoutMs: 2_000 } },
        async () => { entered = true; },
      )).rejects.toThrow();
    } finally {
      rmSync(journal, { force: true });
    }
    expect(entered).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  }

  let finish!: () => void, enteredOwner!: () => void;
  const ownerReady = new Promise<void>(resolve => { enteredOwner = resolve; });
  const ownerGate = new Promise<void>(resolve => { finish = resolve; });
  const owner = withPackagedTransitionOwner(input, async () => { enteredOwner(); await ownerGate; });
  await ownerReady;
  try {
    let admitted = false;
    await expect(withPackagedTransitionOwner(
      { ...input, admission: { requested: "Web delegation", timeoutMs: 120 } },
      async () => { admitted = true; },
    )).rejects.toThrow("another installer owns");
    expect(admitted).toBe(false);
  } finally {
    finish();
    await owner;
  }
});
