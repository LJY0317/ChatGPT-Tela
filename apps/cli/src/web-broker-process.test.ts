import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { invokeProfileBroker, startProfileBroker, webCapacity } from "./web-broker";
import { parseWebDelegationConfig } from "@tela/web-delegation-core";
import { resolveWebProfile } from "./web-runtime";
import type { WebAskCommandResult } from "./web-command";

function isProcessAlive(targetPid: number): boolean {
  try {
    process.kill(targetPid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(targetPid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(targetPid)) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>(resolve => setTimeout(resolve, 25));
  }
  return true;
}

async function ensurePidExited(targetPid: number, gracefulMs = 2000): Promise<void> {
  if (await waitForPidExit(targetPid, gracefulMs)) return;
  try { process.kill(targetPid, "SIGTERM"); } catch {}
  if (await waitForPidExit(targetPid, 1500)) return;
  try { process.kill(targetPid, "SIGKILL"); } catch {}
  await waitForPidExit(targetPid, 1000);
}

function readRecordedPids(pidLogPath: string): number[] {
  if (!existsSync(pidLogPath)) return [];
  return readFileSync(pidLogPath, "utf8")
    .split("\n")
    .map(line => Number(line.trim()))
    .filter(value => Number.isSafeInteger(value) && value > 0);
}

test("real Electron broker binds staggered asks to distinct composers and mutation observers", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-electron-broker-"));
  const pidLogPath = join(root, "fixture-pids.log");
  const quitLogPath = join(root, "fixture-quit.log");
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  process.env.TELA_PROFILE_ROOT = root;
  const scope = { providerId: "ai-studio", profileSlot: 1 } as const;
  const descriptorPath = join(resolveWebProfile("ai-studio", 1).userDataDir, "tela-web-broker-v1.json");
  const held = new Map<string, ServerResponse>();
  let both!: () => void;
  let firstAccepted!: () => void;
  const firstSubmission = new Promise<void>(resolve => { firstAccepted = resolve; });
  const accepted = new Promise<void>(resolve => { both = resolve; });
  const server = createServer((request, response) => {
    if (request.url === "/accepted") {
      let prompt = "";
      request.setEncoding("utf8"); request.on("data", chunk => { prompt += chunk; });
      request.on("end", () => { held.set(prompt, response); if (held.size === 1) firstAccepted(); if (held.size === 2) both(); });
      return;
    }
    response.setHeader("Content-Type", "text/html");
    response.end('<input id="prompt"><button>Send</button><p id="answer"></p><script>const input=document.querySelector("input");const submit=async()=>{const text=input.value;input.value="";const r=await fetch("/submit",{method:"POST",body:text});document.querySelector("p").textContent=await r.text();};document.querySelector("button").addEventListener("click",e=>{if(e.isTrusted)void submit();});document.addEventListener("keydown",e=>{if(e.key==="Enter"&&e.isTrusted)void submit();});</script>');
  });
  const pid = () => { try { return JSON.parse(readFileSync(descriptorPath, "utf8")).pid as number; } catch { return undefined; } };
  let ownerPid: number | undefined;
  const results: Promise<WebAskCommandResult>[] = [];
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/";
    const broker = fileURLToPath(new URL("./web-broker.ts", import.meta.url));
    const runtime = fileURLToPath(new URL("./web-runtime.ts", import.meta.url));
    const browserHost = fileURLToPath(new URL("../../../packages/electron-host/src/index.ts", import.meta.url));
    const browserCore = fileURLToPath(new URL("../../../packages/browser-host/src/index.ts", import.meta.url));
    const inspectionWindow = fileURLToPath(new URL("./web-inspection-window.ts", import.meta.url));
    const webCore = fileURLToPath(new URL("../../../packages/web-delegation-core/src/index.ts", import.meta.url));
    const source = join(root, "fixture.ts");
    writeFileSync(source, `
      import { app, BrowserWindow, session } from "electron";
      import { randomUUID } from "node:crypto";
      import { appendFileSync, fstatSync } from "node:fs";
      import { bindProfileBrokerShutdown, serveProfileBroker } from ${JSON.stringify(broker)};
      import { jobHost, ProfileInputGate, resolveWebProfile, serializeWebPreparation } from ${JSON.stringify(runtime)};
      import { configureProductBrowserStorage, createElectronMainProcessBrowserHost } from ${JSON.stringify(browserHost)};
      import { BROWSER_PAGE_AUTOMATION, BROWSER_INPUT_OWNERSHIP } from ${JSON.stringify(browserCore)};
      import { FileTranscriptArchive, parseWebDelegationConfig } from ${JSON.stringify(webCore)};
      import { openWebInspectionWindow } from ${JSON.stringify(inspectionWindow)};
      try { appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + "\\n"); } catch {}
      const isPipeClosed = (error: unknown) =>
        typeof error === "object" && error !== null &&
        ((error as { code?: unknown }).code === "EPIPE" || (error as { code?: unknown }).code === "ERR_STREAM_DESTROYED");
      let exiting = false;
      const exitSilently = (code: number) => {
        if (exiting) return;
        exiting = true;
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) { try { win.destroy(); } catch {} }
        }
        app.exit(code);
      };
      const safeWriteStdout = (text: string) => new Promise<boolean>(resolve => {
        if (exiting || process.stdout.destroyed || !process.stdout.writable) { resolve(false); return; }
        try {
          process.stdout.write(text, error => { resolve(!error); });
        } catch {
          resolve(false);
        }
      });
      process.stdout.on("error", error => { if (!isPipeClosed(error)) exitSilently(1); });
      process.stderr.on("error", error => { if (!isPipeClosed(error)) exitSilently(1); });
      try {
        if (fstatSync(0).isFIFO()) {
          process.stdin.on("error", error => { exitSilently(isPipeClosed(error) ? 0 : 1); });
          process.stdin.once("end", () => exitSilently(0));
          process.stdin.once("close", () => exitSilently(0));
          process.stdin.resume();
        }
      } catch {}
      process.on("SIGINT", () => exitSilently(0));
      process.on("uncaughtException", error => { exitSilently(isPipeClosed(error) ? 0 : 1); });
      process.on("unhandledRejection", error => { exitSilently(isPipeClosed(error) ? 0 : 1); });
      const scope = { providerId: "ai-studio", profileSlot: 1 } as const;
      const profile = resolveWebProfile("ai-studio", 1);
      let owns = true;
      try { configureProductBrowserStorage(app, profile.userDataDir); }
      catch { owns = false; void safeWriteStdout("busy\\n").finally(() => exitSilently(1)); }
      app.on("window-all-closed", () => {});
      if (owns) void (async () => {
        const partition = "persist:broker-isolation-fixture";
        await app.whenReady();
        if (exiting) return;
        session.fromPartition(partition).protocol.handle("https", async request => {
          const address = new URL(request.url);
          if (address.origin !== "https://aistudio.google.com") return new Response(null, { status: 404 });
          const forwarded = await fetch(${JSON.stringify(url)} + (request.method === "POST" ? "accepted" : ""), {
            method: request.method, ...(request.method === "POST" ? { body: await request.text() } : {})
          });
          return new Response(forwarded.body, { status: forwarded.status, headers: { "content-type": request.method === "POST" ? "text/event-stream" : "text/html" } });
        });
        const physical = await createElectronMainProcessBrowserHost({
          profileId: profile.profileId, partition, userDataDir: profile.userDataDir,
          timing: { wait: async () => {} },
          loadRuntime: async () => ({ app, BrowserWindow }), initialUrl: "https://aistudio.google.com/"
        });
        const gate = new ProfileInputGate();
        const service = await serveProfileBroker({
          scope, config: () => parseWebDelegationConfig({ providers: { "ai-studio": { enabled: true } } }), archive: new FileTranscriptArchive({ directory: ${JSON.stringify(join(root,"archive"))} }),
          idleMilliseconds: 1500,
          inspect: () => {
            const inspection = openWebInspectionWindow({ BrowserWindow,
              profile: { ...profile, entrypoint: ${JSON.stringify(url)} }, title: "Fixture inspection" });
            const ready = inspection.ready.then(async () => {
              if (!inspection.window.isVisible()) throw Error("human inspection window is not visible");
              const storage = inspection.window.webContents.session;
              await storage.cookies.set({ url: ${JSON.stringify(url)}, name: "tela_fixture", value: "saved", expirationDate: Date.now() / 1000 + 600 });
            });
            return { ...inspection, ready };
          },
          runtime: signal => async () => {
            const host = jobHost(physical, gate, signal);
            let lease, page, turn, inputOwner;
            return serializeWebPreparation({
              provider: {
                id: "ai-studio",
                async getCapabilities() { return { modes: ["playground"], connectors: false, approvals: false, models: [] }; },
                async openSession(input) {
                  const id = randomUUID();
                  lease = await host.acquire({ taskId: id, epochId: id });
                  page = lease.capability(BROWSER_PAGE_AUTOMATION);
                  inputOwner = lease.capability(BROWSER_INPUT_OWNERSHIP);
                  if (!inputOwner?.current().available) throw Error("exact renderer evidence is unavailable");
                  const time = new Date().toISOString();
                  return { ...input, id, providerId: "ai-studio", status: "ready", createdAt: time, updatedAt: time, conversationId: id };
                },
                async submitTurn(session, input) {
                  await page.evaluate("() => { document.querySelector('input').focus(); }", null);
                  // Input pacing is off here, so a key can reach the renderer after the first read.
                  const composerBecomes = async expected => {
                    for (let attempt = 0; attempt < 40; attempt++) {
                      if (await page.evaluate("() => document.querySelector('input').value",null) === expected) return true;
                      await new Promise(resolve => setTimeout(resolve, 50));
                    }
                    return false;
                  };
                  if (input.prompt === "first") {
                    await page.typeFocusedEditable("@draft");
                    if (!await composerBecomes("@draft")) throw Error("hidden trusted typing did not reach the owned composer");
                    await page.clearFocusedEditable();
                    if (!await composerBecomes("")) throw Error("hidden owned draft clear did not reach the composer");
                  }
                  await page.insertFocusedText(input.prompt);
                  if (await page.evaluate("() => document.querySelector('input').value", null) !== input.prompt)
                    throw Error("composer belongs to another ask");
                  if (input.prompt === "first") await page.pressKey("Enter");
                  else { const point=await page.evaluate("() => {const r=document.querySelector('button').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}}",null);
                  await page.pointerClick(point); }
                  if (BrowserWindow.getAllWindows().some(window => window.isVisible())) throw Error("fixture revealed a browser window");
                  const time = new Date().toISOString();
                  turn = { id: randomUUID(), sessionId: session.id, prompt: input.prompt, status: "running", submissionState: "submitted", createdAt: time, updatedAt: time };
                  return turn;
                },
                async turnRevision() { return page.mutationRevision(); },
                async waitForTurnChange(_s, _id, revision, signal) { await page.waitForDomMutation(revision, signal); },
                async observeTurn() {
                  const state = await page.evaluate("() => ({answer:document.querySelector('p').textContent,composer:document.querySelector('input').value,route:location.href})", null);
                  if (state.composer !== "" || state.route !== "https://aistudio.google.com/") throw Error("observation escaped the owned surface");
                  const answer = state.answer;
                  return answer ? { ...turn, status: "completed", answer, completedAt: new Date().toISOString() } : turn;
                },
                async closeSession() { await host.release(lease.leaseId); },
              },
              close: () => host.close()
            }, gate);
          },
          close: () => physical.close()
        });
        const unbind = bindProfileBrokerShutdown(app, service);
        app.on("will-quit", () => appendFileSync(${JSON.stringify(quitLogPath)}, "will-quit\\n"));
        const wroteReady = await safeWriteStdout("ready\\n");
        if (!wroteReady) {
          await service.close().catch(() => {});
          exitSilently(0);
          return;
        }
        await service.closed;
        unbind();
        app.quit();
      })().catch(async error => {
        await safeWriteStdout(String(error?.message ?? error) + "\\n");
        exitSilently(1);
      });
    `);
    const built = await Bun.build({ entrypoints: [source], outdir: root, target: "node", format: "cjs", external: ["electron"] });
    expect(built.success).toBe(true);
    const electron = createRequire(import.meta.url)("electron") as string;
    const entrypoint = join(root, "fixture.js");
    const start = () => startProfileBroker(electron, entrypoint, scope);
    results.push(invokeProfileBroker(scope, { kind: "ask",
      request: { ...scope, mode: "playground", prompt: "first" } }, start) as Promise<WebAskCommandResult>);
    // An ask that settles first carries the real reason; do not hide it behind the timeout.
    const firstEarly = results[0]!.then(result => { throw Error("first ask settled before submitting: " + JSON.stringify(result)); });
    await Promise.race([firstSubmission, firstEarly, new Promise<never>((_, reject) => setTimeout(() => reject(Error("first renderer did not submit")), 12000))]);
    await delay(1200);
    results.push(invokeProfileBroker(scope, { kind: "ask",
      request: { ...scope, mode: "playground", prompt: "second" } }, start) as Promise<WebAskCommandResult>);
    const early = Promise.race(results.map(p => p.then(result => { throw Error("fixture completed before both hidden windows sent: " + JSON.stringify(result)); })));
    await Promise.race([accepted, early, new Promise<never>((_, reject) => setTimeout(() => reject(Error("hidden fixture did not accept both sends")), 12000))]);
    ownerPid = pid();
    expect(ownerPid).toBeGreaterThan(0);
    expect((await webCapacity(parseWebDelegationConfig({ providers: { "ai-studio": { enabled: true } } }), "ai-studio"))[0]).toMatchObject({ active: 2, limit: 2, brokerState: "running" });
    expect(await invokeProfileBroker(scope, { kind: "inspect", request: { ...scope, close: true } }, start)).toMatchObject({ error: "delegation_active", active: 2 });
    if (process.platform !== "win32") process.kill(ownerPid!, "SIGTERM");
    held.get("first")!.end("answer-first");
    expect(await results[0]!).toMatchObject({ turn: { status: "completed", answer: "answer-first" } });
    expect(pid()).toBe(ownerPid);
    held.get("second")!.end("answer-second");
    expect((await results[1]!).turn.answer).toBe("answer-second");
    expect(await invokeProfileBroker(scope, { kind: "inspect", request: scope }, start))
      .toMatchObject({ status: "inspect_open" });
    expect(await invokeProfileBroker(scope, { kind: "models", request: { ...scope, mode: "playground" } }, start))
      .toMatchObject({ error: "inspect_active", submissionState: "not_submitted" });
    expect(pid()).toBe(ownerPid);
    const closeInspect = () => invokeProfileBroker(scope, { kind: "inspect", request: { ...scope, close: true } }, async () => { throw Error("unexpected broker start"); });
    expect(await closeInspect()).toEqual({ status: "inspect_closed", ...scope });
    expect(await closeInspect()).toEqual({ status: "inspect_not_open", ...scope });
    expect(await invokeProfileBroker(scope, { kind: "inspect", request: scope }, start)).toMatchObject({ status: "inspect_open" });
    expect(pid()).toBe(ownerPid);
    if (process.platform !== "win32") process.kill(ownerPid!, "SIGTERM");
    else expect(await closeInspect()).toEqual({ status: "inspect_closed", ...scope });
    await new Promise<void>((resolve, reject) => {
      const check = () => { if (!existsSync(descriptorPath)) { watcher.close(); clearTimeout(timer); resolve(); } };
      const watcher = watch(join(resolveWebProfile("ai-studio", 1).userDataDir), check);
      const timer = setTimeout(() => { watcher.close(); reject(Error("broker did not retire after inspection shutdown")); }, 5000);
      check();
    });
    expect(await waitForPidExit(ownerPid!, 2000)).toBe(true);
    expect(readFileSync(quitLogPath, "utf8")).toContain("will-quit");
    expect(await closeInspect()).toEqual({ status: "inspect_not_open", ...scope });
    for (const spawnedPid of new Set([...readRecordedPids(pidLogPath), ownerPid!])) {
      expect(await waitForPidExit(spawnedPid, 2000)).toBe(true);
      expect(isProcessAlive(spawnedPid)).toBe(false);
    }
  } finally {
    for (const response of held.values()) if (!response.writableEnded) response.end("fixture cleanup");
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(results),
      new Promise<void>(resolve => { settleTimer = setTimeout(resolve, 1000); }),
    ]);
    if (settleTimer) clearTimeout(settleTimer);
    const spawnedPids = new Set<number>(readRecordedPids(pidLogPath));
    if (ownerPid) spawnedPids.add(ownerPid);
    const currentPid = pid();
    if (currentPid) spawnedPids.add(currentPid);
    await Promise.all([...spawnedPids].map(targetPid => ensurePidExited(targetPid)));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT; else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("Electron broker fixture exits quietly on EPIPE without leaving an orphan when stdout closes before ready", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-electron-broker-epipe-"));
  const source = join(root, "fixture.ts");
  writeFileSync(source, `
    import { app } from "electron";
    const isPipeClosed = (error: unknown) =>
      typeof error === "object" && error !== null &&
      ((error as { code?: unknown }).code === "EPIPE" || (error as { code?: unknown }).code === "ERR_STREAM_DESTROYED");
    let exiting = false;
    const exitSilently = (code: number) => {
      if (exiting) return;
      exiting = true;
      app.exit(code);
    };
    const safeWriteStdout = (text: string) => new Promise<boolean>(resolve => {
      if (exiting || process.stdout.destroyed || !process.stdout.writable) { resolve(false); return; }
      try {
        process.stdout.write(text, error => { resolve(!error); });
      } catch {
        resolve(false);
      }
    });
    process.stdout.on("error", error => { if (!isPipeClosed(error)) exitSilently(1); });
    process.stderr.on("error", error => { if (!isPipeClosed(error)) exitSilently(1); });
    process.on("uncaughtException", error => { exitSilently(isPipeClosed(error) ? 0 : 1); });
    void (async () => {
      app.setPath("userData", ${JSON.stringify(join(root, "profile"))});
      await app.whenReady();
      const wrote = await safeWriteStdout("ready\\n");
      exitSilently(wrote ? 2 : 0);
    })();
  `);
  const built = await Bun.build({ entrypoints: [source], outdir: root, target: "node", format: "cjs", external: ["electron"] });
  expect(built.success).toBe(true);
  const electron = createRequire(import.meta.url)("electron") as string;
  const entrypoint = join(root, "fixture.js");
  const child = spawn(electron, [entrypoint], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  try {
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("broker fixture did not exit on EPIPE")), 5000);
      child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    });
    // Close parent end of stdout immediately so ready write hits EPIPE.
    child.stdout.destroy();
    const exit = await closed;
    expect(exit.code).toBe(0);
    expect(stderr).not.toContain("EPIPE");
    expect(child.pid).toBeGreaterThan(0);
    expect(isProcessAlive(child.pid!)).toBe(false);
  } finally {
    if (child.pid && isProcessAlive(child.pid)) await ensurePidExited(child.pid, 0);
    child.stdout.destroy();
    child.stderr.destroy();
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test("a broker is not a descendant of the command that started it", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela broker & parent-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  process.env.TELA_PROFILE_ROOT = root;
  try {
    const entrypoint = join(root, "parent.js");
    // Refusing with its parent's ID ends the start, so nothing is left running.
    writeFileSync(entrypoint, `setTimeout(() => {
      const parent = process.platform === "win32" ? process.ppid : require("node:child_process").execFileSync("ps", ["-o", "ppid=", "-p", String(process.pid)]).toString().trim();
      process.stdout.write("refusal:parent=" + parent + "\\n");
    }, 300);\n`);
    const error = await startProfileBroker(process.execPath, entrypoint, { providerId: "ai-studio", profileSlot: 1 })
      .then(() => undefined, (reason: unknown) => reason as Error);
    const parent = Number(/^parent=(\d+)$/.exec(error?.message ?? "")?.[1]);
    expect(parent).toBeGreaterThan(0);
    expect(parent).not.toBe(process.pid);
    // The shell in between has already exited.
    if (process.platform === "win32") expect(isProcessAlive(parent)).toBe(false);
    else expect(spawnSync("ps", ["-o", "args=", "-p", String(parent)], { encoding: "utf8" }).stdout).not.toContain(entrypoint);
  } finally {
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT; else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a broker that crashes during startup is reported as a startup failure, not a busy profile", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-broker-crash-"));
  const oldRoot = process.env.TELA_PROFILE_ROOT;
  process.env.TELA_PROFILE_ROOT = root;
  try {
    const entrypoint = join(root, "crash.js");
    writeFileSync(entrypoint, "process.abort();\n");
    const scope = { providerId: "ai-studio", profileSlot: 1 } as const;
    await expect(startProfileBroker(process.execPath, entrypoint, scope)).rejects.toThrow("exited during startup");
  } finally {
    if (oldRoot === undefined) delete process.env.TELA_PROFILE_ROOT; else process.env.TELA_PROFILE_ROOT = oldRoot;
    rmSync(root, { recursive: true, force: true });
  }
});
