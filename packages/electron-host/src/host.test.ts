import { describe, expect, test } from "bun:test";
import { resolve, join } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { observeDiagnosticEvents, type StructuralDiagnosticEvent } from "@tela/core";
import { BROWSER_DOCUMENT_LIFETIME, BROWSER_INPUT_OWNERSHIP, BROWSER_INSPECTION_INPUT, BROWSER_MAIN_FRAME_HTTP_STATUS, BROWSER_PAGE_AUTOMATION } from "@tela/browser-host";
import type { BrowserWindowConstructorOptions } from "electron";
import { createElectronBrowserHost, type ElectronBrowserWindowLike } from "./host";
import { createElectronMainProcessBrowserHost } from "./host";
import type { ElectronWebContentsLike } from "./page-automation";

class FakeWebContents implements ElectronWebContentsLike {
  destroyed = false;
  readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  on(event: string, listener: (...args: unknown[]) => void) { const items = this.listeners.get(event) ?? new Set(); items.add(listener); this.listeners.set(event, items); }
  removeListener(event: string, listener: (...args: unknown[]) => void) { this.listeners.get(event)?.delete(listener); }
  emit(event: string, ...args: unknown[]) { for (const listener of this.listeners.get(event) ?? []) listener(...args); }
  executeJavaScript(): Promise<unknown> { return Promise.resolve(0); }
  sendInputEvent(): void {}
  stop(): void {}
  isDestroyed(): boolean { return this.destroyed; }
}

class FakeWindow implements ElectronBrowserWindowLike {
  readonly webContents = new FakeWebContents();
  readonly events: string[] = [];
  destroyed = false;

  async loadURL(url: string): Promise<void> { this.events.push(`load:${url}`); }
  show(): void { this.events.push("show"); }
  hide(): void { this.events.push("hide"); }
  isDestroyed(): boolean { return this.destroyed; }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.webContents.destroyed = true;
    this.events.push("destroy");
  }
}

class FailingLoadWindow extends FakeWindow {
  override async loadURL(url: string): Promise<void> {
    this.events.push(`load:${url}`);
    throw new Error("fixture navigation failure");
  }
}

describe("Electron browser host", () => {
  test("main-frame HTTP evidence is route-specific and cleared before a fresh navigation", async () => {
    const window = new FakeWindow();
    const host = createElectronBrowserHost({ profileId: "http-status-fixture", timing: { wait: async () => {} }, createWindow: () => window });
    try {
      const surface = await host.acquire({ taskId: "task", epochId: "epoch" });
      const receipt = surface.capability(BROWSER_MAIN_FRAME_HTTP_STATUS)!;
      const url = "https://chatgpt.com/c/00000000-1111-2222-3333-444444444444";
      await surface.navigate(url);
      expect(receipt.current()).toBeUndefined();
      window.webContents.emit("did-navigate", {}, url, 404);
      expect(receipt.current()).toEqual({ url, status: 404 });
      window.webContents.emit("did-start-navigation", { isMainFrame: false });
      expect(receipt.current()?.status).toBe(404);
      await surface.navigate(url);
      expect(receipt.current()).toBeUndefined();
      window.webContents.emit("did-navigate", {}, url, 200);
      expect(receipt.current()).toEqual({ url, status: 200 });
      window.webContents.emit("did-start-navigation", { isMainFrame: true });
      expect(receipt.current()).toBeUndefined();
    } finally { await host.close(); }
  });

  test("one physical renderer cannot be leased to two different tasks", async () => {
    const window = new FakeWindow();
    const host = createElectronBrowserHost({ profileId: "renderer-owner-fixture", createWindow: () => window });
    try {
      const first = await host.acquire({ taskId: "first", epochId: "one" });
      await expect(host.acquire({ taskId: "second", epochId: "two" }))
        .rejects.toThrow("already bound to another browser surface");
      expect(window.isDestroyed()).toBe(false);
      expect(await first.capability(BROWSER_PAGE_AUTOMATION)!.evaluate<null, number>("() => 0", null)).toBe(0);
      await host.release(first.leaseId);
      expect(window.isDestroyed()).toBe(true);
    } finally { await host.close(); }
  });

  test("document lifetime follows main-frame replacement and crash without treating SPA/subframes as replacement", async () => {
    const window = new FakeWindow();
    const host = createElectronBrowserHost({ profileId: "document-fixture", createWindow: () => window });
    const surface = await host.acquire({ taskId: "task", epochId: "epoch" });
    const lifetime = surface.capability(BROWSER_DOCUMENT_LIFETIME)!;
    try {
      const initial = lifetime.current();
      window.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
      window.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
      expect(initial.signal.aborted).toBe(false);
      expect(lifetime.current().generation).toBe(initial.generation);
      window.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      expect(initial.signal.aborted).toBe(true);
      const reloaded = lifetime.current();
      expect(reloaded.generation).toBe(initial.generation + 1);
      window.webContents.emit("did-fail-load", {}, -1, "synthetic", "https://example.test/", false);
      expect(reloaded.signal.aborted).toBe(false);
      window.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      expect(reloaded.signal.aborted).toBe(true);
      const crashed = lifetime.current();
      await host.release(surface.leaseId);
      expect(crashed.signal.aborted).toBe(true);
      expect([...window.webContents.listeners.values()].every(items => items.size === 0)).toBe(true);
    } finally { await host.close(); }
  });

  test("navigation observation records the main-frame transition without logging its route", async () => {
    const window = new FakeWindow();
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => events.push(row));
    const host = createElectronBrowserHost({ profileId: "document-wait-fixture", createWindow: () => window });
    try {
      const surface = await host.acquire({ taskId: "task", epochId: "epoch" });
      const url = "https://private.example/secret";
      window.webContents.emit("did-start-navigation", { url, isMainFrame: true, isSameDocument: false });
      expect(events.find(row => row.stage === "renderer_document_invalidated")).toMatchObject({
        document_generation: 0, reason_class: "main_frame_navigation",
      });
      window.webContents.emit("did-navigate", {}, url, 200);
      window.webContents.emit("dom-ready");
      expect(events.filter(row => row.stage === "renderer_navigation_observation").map(row => row.phase))
        .toEqual(["pending", "ready"]);
      expect(JSON.stringify(events)).not.toContain(url);
      await host.release(surface.leaseId);
    } finally { await host.close(); stop?.(); }
  });

  test("uses one persistent partition and hardened renderer preferences per profile", async () => {
    const options: BrowserWindowConstructorOptions[] = [];
    const windows: FakeWindow[] = [];
    const host = createElectronBrowserHost({
      profileId: "profile-1",
      timing: { wait: async () => {} },
      initialUrl: "https://chatgpt.com/",
      createWindow(input) {
        options.push(input);
        const window = new FakeWindow();
        windows.push(window);
        return window;
      },
    });

    const first = await host.acquire({ taskId: "task-1", epochId: "epoch-1" });
    const second = await host.acquire({ taskId: "task-2", epochId: "epoch-1" });
    expect(options).toHaveLength(2);
    expect(options[0]?.show).toBe(false);
    expect(options[0]?.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    });
    expect(options[0]?.webPreferences?.partition).toMatch(/^persist:chatgpt-tela-/);
    expect(options[1]?.webPreferences?.partition).toBe(options[0]?.webPreferences?.partition);
    expect(windows[0]?.events).toEqual(["load:https://chatgpt.com/"]);

    expect(first.capability(BROWSER_PAGE_AUTOMATION)).toBeDefined();
    await first.reveal();
    await first.hide();
    await first.navigate("https://chatgpt.com/c/example");
    await expect(first.navigate("file:///tmp/not-allowed")).rejects.toThrow("protocol is not allowed");
    await host.release(first.leaseId);
    expect(windows[0]?.events).toEqual([
      "load:https://chatgpt.com/",
      "show",
      "hide",
      "load:https://chatgpt.com/c/example",
      "destroy",
    ]);

    await host.release(second.leaseId);
    await host.close();
  });

  test("invalid initial navigation is rejected before creating a window", () => {
    let created = 0;
    expect(() => createElectronBrowserHost({
      profileId: "profile-1",
      timing: { wait: async () => {} },
      initialUrl: "javascript:alert(1)",
      createWindow() {
        created += 1;
        return new FakeWindow();
      },
    })).toThrow("protocol is not allowed");
    expect(created).toBe(0);
  });

  test("initial navigation failure destroys the unleased window before propagating", async () => {
    const windows: FailingLoadWindow[] = [];
    const host = createElectronBrowserHost({
      profileId: "profile-navigation-failure",
      initialUrl: "https://chatgpt.com/",
      createWindow() {
        const window = new FailingLoadWindow();
        windows.push(window);
        return window;
      },
    });

    await expect(host.acquire({ taskId: "task-1", epochId: "epoch-1" }))
      .rejects.toThrow("fixture navigation failure");
    expect(windows).toHaveLength(1);
    expect(windows[0]?.events).toEqual(["load:https://chatgpt.com/", "destroy"]);
    await host.close();
  });

  test("main-process helper waits for Electron readiness before creating surfaces", async () => {
    const events: string[] = [];
    const createdOptions: BrowserWindowConstructorOptions[] = [];
    const paths: Array<[string, string]> = [];
    class RuntimeWindow extends FakeWindow {
      constructor(options: BrowserWindowConstructorOptions) {
        super();
        createdOptions.push(options);
        events.push("window-created");
      }
    }

    const userDataDir = resolve("/tmp/chatgpt-tela-electron-host-test");
    const host = await createElectronMainProcessBrowserHost({
      profileId: "profile-main",
      userDataDir,
      initialUrl: "https://chatgpt.com/",
      async loadRuntime() {
        return {
          app: {
            setPath(name, path) {
              paths.push([name, path]);
              events.push("user-data-set");
            },
            async whenReady() { events.push("app-ready"); },
          },
          BrowserWindow: RuntimeWindow,
        };
      },
    });
    expect(events).toEqual(["user-data-set", "app-ready"]);
    expect(paths).toEqual([["userData", userDataDir]]);

    const lease = await host.acquire({ taskId: "task", epochId: "epoch" });
    expect(events).toEqual(["user-data-set", "app-ready", "window-created"]);
    expect(createdOptions[0]?.webPreferences?.partition).toMatch(/^persist:chatgpt-tela-/);
    await host.release(lease.leaseId);
    await host.close();
  });

  test("hidden automation keeps its requested minimum; manual reveal fits the current display and hide restores it", async () => {
    let bounds = { x: -140, y: 30, width: 1280, height: 900 };
    let area = { x: 0, y: 40, width: 720, height: 500 };
    const minimums: number[][] = [];
    let options: BrowserWindowConstructorOptions | undefined;
    class SizingWindow extends FakeWindow {
      constructor(request: BrowserWindowConstructorOptions) { super(); options = request; }
      getBounds() { return bounds; }
      setBounds(next: Partial<typeof bounds>) { bounds = { ...bounds, ...next }; }
      setMinimumSize(width: number, height: number) { minimums.push([width, height]); }
    }
    const host = await createElectronMainProcessBrowserHost({
      profileId: "sizing-fixture",
      window: { width: 1280, height: 900, minWidth: 800, minHeight: 600 },
      loadRuntime: async () => ({
        app: { async whenReady() {} },
        BrowserWindow: SizingWindow,
        screen: { getDisplayMatching: () => ({ workArea: area }) },
      }),
    });
    try {
      const lease = await host.acquire({ taskId: "task", epochId: "epoch" });
      expect(options).toMatchObject({ show: false, width: 1280, height: 900, minWidth: 1280, minHeight: 900 });
      await lease.reveal();
      expect(bounds).toEqual(area);
      expect(minimums.at(-1)).toEqual([720, 500]);
      await lease.hide();
      expect(bounds).toMatchObject({ width: 1280, height: 900 });
      expect(minimums.at(-1)).toEqual([1280, 900]);
      area = { x: -1600, y: 20, width: 1440, height: 1000 };
      bounds = { ...bounds, x: -300, y: -60 };
      await lease.reveal();
      expect(bounds).toEqual({ x: -1440, y: 20, width: 1280, height: 900 });
      expect(minimums.at(-1)).toEqual([800, 600]);
    } finally { await host.close(); }
  });

  test("isolated userData requires a runtime that can set it", async () => {
    await expect(createElectronMainProcessBrowserHost({
      profileId: "profile-main",
      userDataDir: "/tmp/chatgpt-tela-electron-host-test",
      async loadRuntime() {
        return {
          app: { async whenReady() {} },
          BrowserWindow: FakeWindow as unknown as new (options: BrowserWindowConstructorOptions) => FakeWindow,
        };
      },
    })).rejects.toThrow("cannot configure an isolated userData directory");
  });

  test("an already-ready Electron app may reuse only the exact preconfigured userData path", async () => {
    const existing = resolve("/tmp/chatgpt-tela-preconfigured-user-data");
    const runtime = {
      app: {
        setPath() { throw new Error("late setPath should not run"); },
        getPath() { return existing; },
        isReady() { return true; },
        async whenReady() {},
      },
      BrowserWindow: class extends FakeWindow {},
    };
    const host = await createElectronMainProcessBrowserHost({
      profileId: "ready-profile",
      userDataDir: existing,
      loadRuntime: async () => runtime,
    });
    await host.close();

    await expect(createElectronMainProcessBrowserHost({
      profileId: "wrong-ready-profile",
      userDataDir: "/tmp/chatgpt-tela-different-user-data",
      loadRuntime: async () => runtime,
    })).rejects.toThrow("must be configured before app readiness");
  });
});

test("owned renderer event listeners detach with the surface and never consume raw navigation data",async()=>{
  const window=new FakeWindow();
  const listeners=window.webContents.listeners;
  const host=createElectronBrowserHost({profileId:"diagnostic-profile",createWindow:()=>window});
  const lease=await host.acquire({taskId:"task",epochId:"epoch"});expect(listeners.has("did-start-navigation")).toBe(true);
  window.webContents.emit("did-fail-load",{},-105,"private error","https://private/account");
  await host.release(lease.leaseId);expect([...listeners.values()].every(items=>items.size===0)).toBe(true);await host.close();
});

test("user close hides an inspection view without retiring its task document", async () => {
  const window = new FakeWindow();
  let closeListener: ((event: { preventDefault(): void }) => void) | undefined;
  const ownedWindow = Object.assign(window, {
    on(_event: "close", listener: typeof closeListener) { closeListener = listener; },
    removeListener() { closeListener = undefined; }, getTitle: () => "Synthetic chat",
  });
  const host = createElectronBrowserHost({ profileId: "inspection-fixture", createWindow: () => ownedWindow });
  const surface = await host.acquire({ taskId: "task", epochId: "epoch" });
  await host.revealSurface(surface.leaseId);
  let prevented = false;
  closeListener!({ preventDefault() { prevented = true; } });
  expect(prevented).toBe(true); expect(window.destroyed).toBe(false);
  expect(window.events).toEqual(["show", "hide"]);
  expect(host.listSurfaces()[0]?.label).toBe("Synthetic chat");
  expect(surface.capability(BROWSER_DOCUMENT_LIFETIME)!.current().signal.aborted).toBe(false);
  await host.release(surface.leaseId);
  expect(window.destroyed).toBe(true); expect(closeListener).toBeUndefined();
  await host.close();
});

test("closing manual inspection resets viewing and keeps the owned lease alive", async () => {
  const window = new FakeWindow(); let listener: ((event: {preventDefault():void}) => void) | undefined;
  const host = createElectronBrowserHost({profileId:"inspection-reset",createWindow:()=>Object.assign(window, {
    on(_event: "close", fn: typeof listener) {listener=fn;}, removeListener() {listener=undefined;},
  })});
  const surface=await host.acquire({taskId:"task",epochId:"epoch"});
  const { BROWSER_INSPECTION_INPUT } = await import("@tela/browser-host");
  const controls=surface.capability(BROWSER_INSPECTION_INPUT)!; controls.setInteractive(true);
  const ownership=surface.capability(BROWSER_INPUT_OWNERSHIP)!;
  const before=ownership.current(); expect(before.available).toBe(true);
  let blocked=0;
  window.webContents.emit("before-input-event", {preventDefault(){blocked++;}}, {type:"keyDown",key:"Enter"});
  expect(blocked).toBe(0);
  expect(before.signal.aborted).toBe(true);
  listener!({preventDefault(){}});
  window.webContents.emit("before-input-event", {preventDefault(){blocked++;}}, {type:"keyDown",key:"Enter"});
  expect(blocked).toBe(1);
  expect(surface.capability(BROWSER_DOCUMENT_LIFETIME)!.current().signal.aborted).toBe(false);
  await host.release(surface.leaseId);
  expect(()=>controls.setInteractive(true)).toThrow("unavailable");
  expect(ownership.current().available).toBe(false); await host.close();
});

test("Interact reveal and pointer revocation retire only the submission fence, never the document", async () => {
  const window=new FakeWindow();
  const host=createElectronBrowserHost({profileId:"interact-lifecycle",createWindow:()=>window});
  const surface=await host.acquire({taskId:"task",epochId:"epoch"});
  try {
    const { BROWSER_INSPECTION_INPUT }=await import("@tela/browser-host");
    const controls=surface.capability(BROWSER_INSPECTION_INPUT)!;
    const submission=surface.capability(BROWSER_INPUT_OWNERSHIP)!.current();
    const document=surface.capability(BROWSER_DOCUMENT_LIFETIME)!.current();
    await host.revealSurface(surface.leaseId);
    controls.setInteractive(true);
    expect(submission.signal.aborted).toBe(false);
    expect(document.signal.aborted).toBe(false);
    window.webContents.emit("before-mouse-event",{preventDefault(){}},{type:"mouseDown",button:"left"});
    expect(submission.signal.aborted).toBe(true);
    expect(document.signal.aborted).toBe(false);
    expect(host.activeSurfaceCount).toBe(1);
  } finally {await host.close();}
});

test("user-hide observation is tied to one browser lease and never fires on ordinary release", async () => {
  const window = new FakeWindow();
  let closeListener: ((event: { preventDefault(): void }) => void) | undefined;
  const host = createElectronBrowserHost({ profileId: "account-visible",
    createWindow: () => Object.assign(window, {
      on(_event: "close", fn: typeof closeListener) { closeListener = fn; },
      removeListener() { closeListener = undefined; },
    }),
  });
  const surface = await host.acquire({ taskId: "account", epochId: "reveal" });
  const { BROWSER_USER_HIDE } = await import("@tela/browser-host");
  let hides = 0;
  const unsubscribe = surface.capability(BROWSER_USER_HIDE)!.onUserHide(() => { hides++; });
  await surface.reveal();
  closeListener!({ preventDefault() {} });
  expect(hides).toBe(1);
  unsubscribe();
  closeListener!({ preventDefault() {} });
  expect(hides).toBe(1);
  await host.release(surface.leaseId);
  expect(hides).toBe(1);
  expect(closeListener).toBeUndefined();
  await host.close();
});

test("user-hide observation requires a removable exact-window close listener", async () => {
  const window = Object.assign(new FakeWindow(), { on(_event: "close", _listener: (event: { preventDefault(): void }) => void) {} });
  const host = createElectronBrowserHost({ profileId: "close-observer-unavailable", createWindow: () => window });
  const surface = await host.acquire({ taskId: "task", epochId: "epoch" });
  const { BROWSER_USER_HIDE } = await import("@tela/browser-host");
  expect(surface.capability(BROWSER_USER_HIDE)).toBeUndefined();
  await host.release(surface.leaseId);
  await host.close();
});

test("browser lifecycle and input events retain one private surface identity across request reuse", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "tela-surface-evidence-")), file = join(scratch, "events.jsonl");
  const prior = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = file;
  const host = createElectronBrowserHost({ profileId: "PRIVATE_PROFILE", createWindow: () => new FakeWindow() });
  try {
    for (const taskId of ["PRIVATE_FIRST_TASK", "PRIVATE_SECOND_TASK"]) {
      const surface = await host.acquire({ taskId, epochId: "PRIVATE_EPOCH" });
      await surface.reveal();
      await host.release(surface.leaseId);
    }
    const raw = readFileSync(file, "utf8"), events = raw.trim().split("\n").map(line => JSON.parse(line));
    const reveals = events.filter(row => row.stage === "inspection_window_action" && row.action === "reveal");
    const disposals = events.filter(row => row.stage === "inspection_owner_disposed");
    expect(reveals).toHaveLength(2); expect(disposals).toHaveLength(2);
    expect(reveals[0].surface_fingerprint).toMatch(/^[a-f0-9]{24}$/);
    expect(reveals[1].surface_fingerprint).not.toBe(reveals[0].surface_fingerprint);
    expect(disposals.map(row => row.surface_fingerprint)).toEqual(reveals.map(row => row.surface_fingerprint));
    const bindings = events.filter(row => row.stage === "renderer_surface_bound");
    expect(bindings.map(row => row.surface_fingerprint)).toEqual(reveals.map(row => row.surface_fingerprint));
    expect(bindings[0].epoch_fingerprint).toMatch(/^[a-f0-9]{24}$/);
    expect(bindings[0].scope_fingerprint).not.toBe(bindings[1].scope_fingerprint);
    expect(raw).not.toContain("PRIVATE_");
  } finally {
    await host.close();
    if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = prior;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("renderer stall records whether a human hit-test was pending, without any private event data", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "tela-renderer-stall-")), file = join(scratch, "events.jsonl");
  const prior = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = file;
  const window = new FakeWindow();
  window.webContents.executeJavaScript = async () => new Promise<unknown>(() => {});
  const host = createElectronBrowserHost({ profileId: "SECRET_PROFILE", createWindow: () => window });
  try {
    const surface = await host.acquire({ taskId: "SECRET_TASK", epochId: "SECRET_EPOCH" });
    const inspection = surface.capability(BROWSER_INSPECTION_INPUT)!;
    inspection.setInteractive(true);
    window.webContents.emit("before-mouse-event", { preventDefault() {} },
      { type: "mouseDown", button: "left", x: 10, y: 10 });
    expect(surface.capability(BROWSER_INPUT_OWNERSHIP)?.observationCurrent?.().pending).toBe(true);
    window.webContents.emit("unresponsive");
    inspection.setInteractive(false); // Cancels the intercepted gesture; never replays it.
    window.webContents.emit("responsive");
    const raw = readFileSync(file, "utf8");
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    expect(rows.find(row => row.stage === "renderer_unresponsive"))
      .toMatchObject({ input_hit_test_pending: true });
    expect(rows.find(row => row.stage === "renderer_responsive"))
      .toMatchObject({ input_hit_test_pending: false });
    expect(raw).not.toMatch(/SECRET_PROFILE|SECRET_TASK|SECRET_EPOCH/);
    await host.release(surface.leaseId);
  } finally {
    await host.close();
    if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = prior;
    rmSync(scratch, { recursive: true, force: true });
  }
});


test("title metadata is current during Electron title events and detaches on release", async () => {
  const window = new FakeWindow();
  const host = createElectronBrowserHost({ profileId: "title-fixture", createWindow: () => window });
  const labels: string[] = [];
  const detach = host.onSurfacesChanged(() => { labels.push(host.listSurfaces()[0]?.label ?? "ended"); });
  const lease = await host.acquire({ taskId: "title", epochId: "one" });
  window.webContents.emit("page-title-updated", {}, "An updated title");
  window.webContents.emit("page-title-updated", {}, "An updated title");
  expect(labels).toEqual(["Web session 1", "An updated title"]);
  await host.release(lease.leaseId);
  expect(window.webContents.listeners.get("page-title-updated")?.size).toBe(0);
  expect(labels.at(-1)).toBe("ended");
  detach(); await host.close();
});

test("surface.navigate honors AbortSignal while queued and actively stops an in-flight loadURL", async () => {
  const first = new FakeWindow();
  const second = new FakeWindow();
  let holdFirst!: () => void;
  let firstStarted!: () => void;
  const firstStartedPromise = new Promise<void>(resolve => { firstStarted = resolve; });
  first.loadURL = async (url: string) => {
    first.events.push(`load:${url}`);
    firstStarted();
    await new Promise<void>(resolve => { holdFirst = resolve; });
  };
  let stops = 0;
  let rejectSecond!: (error: Error) => void;
  let secondStarted!: () => void;
  const secondStartedPromise = new Promise<void>(resolve => { secondStarted = resolve; });
  second.webContents.stop = () => {
    stops++;
    rejectSecond?.(new Error("ERR_ABORTED (-3)"));
  };
  second.loadURL = async (url: string) => {
    second.events.push(`load:${url}`);
    secondStarted();
    await new Promise<void>((_resolve, reject) => { rejectSecond = reject; });
  };
  const windows = [first, second];
  const host = createElectronBrowserHost({
    profileId: "navigate-abort-fixture",
    timing: { wait: async () => {} },
    createWindow: () => windows.shift()!,
  });
  try {
    const surfaceA = await host.acquire({ taskId: "task-a", epochId: "one" });
    const surfaceB = await host.acquire({ taskId: "task-b", epochId: "one" });
    const firstNav = surfaceA.navigate("https://gemini.google.com/app/a");
    await firstStartedPromise;

    // 1. Queued behind surfaceA in the shared profile queue: abort cancels without ever invoking loadURL.
    const queuedController = new AbortController();
    const queuedNav = surfaceB.navigate("https://gemini.google.com/app/b", queuedController.signal);
    queuedController.abort(new DOMException("cancelled while queued", "AbortError"));
    await expect(queuedNav).rejects.toThrow("cancelled while queued");
    expect(second.events).toEqual([]);

    holdFirst();
    await firstNav;

    // 2. In-flight loadURL: abort invokes webContents.stop() and settles cleanly with the abort reason.
    const activeController = new AbortController();
    const activeNav = surfaceB.navigate("https://gemini.google.com/app/c", activeController.signal);
    await secondStartedPromise;
    activeController.abort(new DOMException("reopen deadline expired", "TimeoutError"));
    await expect(activeNav).rejects.toThrow("reopen deadline expired");
    expect(stops).toBe(1);
    expect(second.events).toEqual(["load:https://gemini.google.com/app/c"]);
  } finally { await host.close(); }
});

test("surface release drains post-input mutating requests with cap and browserInput ordering, while host close bypasses wait", async () => {
  let onSendHeaders: ((details: any) => void) | null = null;
  let onCompleted: ((details: any) => void) | null = null;
  let onErrorOccurred: ((details: any) => void) | null = null;
  const webRequest = {
    onSendHeaders(listener: any) { onSendHeaders = listener; },
    onCompleted(listener: any) { onCompleted = listener; },
    onErrorOccurred(listener: any) { onErrorOccurred = listener; },
  };
  let nextId = 10;
  const createTrackedWindow = () => {
    const win = new FakeWindow();
    const id = nextId++;
    Object.assign(win.webContents, { id, session: { webRequest } });
    return { win, id };
  };
  const events: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => {
    if (row.stage === "renderer_release_network_drain") events.push(row);
  });
  const waitLog: number[] = [];
  let activeWindows: Array<{ win: FakeWindow; id: number }> = [];
  const host = createElectronBrowserHost({
    profileId: "release-drain-fixture",
    releaseDrainCapMs: 60,
    timing: { random: () => 0, wait: async ms => { waitLog.push(ms); } },
    createWindow: () => {
      const entry = createTrackedWindow();
      activeWindows.push(entry);
      return entry.win;
    },
  });
  try {
    // 1. In-flight POST started after automated input blocks destroy until completed, then closes via browserInput.
    const s1 = await host.acquire({ taskId: "drain-1", epochId: "one" });
    const { win: w1, id: id1 } = activeWindows.at(-1)!;
    await s1.capability(BROWSER_PAGE_AUTOMATION)!.evaluate("() => true", null, undefined, "input");
    onSendHeaders!({ id: 101, webContentsId: id1, method: "POST", resourceType: "xhr", url: "https://gemini.google.com/save", timestamp: Date.now() });
    onSendHeaders!({ id: 102, webContentsId: id1, method: "GET", resourceType: "xhr", url: "https://gemini.google.com/poll", timestamp: Date.now() });
    waitLog.length = 0;
    const release1 = host.release(s1.leaseId);
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(w1.isDestroyed()).toBe(false);
    onCompleted!({ id: 101, webContentsId: id1, method: "POST", resourceType: "xhr", url: "https://gemini.google.com/save", statusCode: 200, timestamp: Date.now() });
    await release1;
    expect(w1.isDestroyed()).toBe(true);
    expect(waitLog).toEqual([400, 400]);
    expect(events.at(-1)).toMatchObject({
      timed_out: false,
      initial_count: 1,
      remaining_count: 0,
    });

    // 2. Persistent POST hits short cap, logs diagnostic, and closes cleanly without failing.
    events.length = 0;
    const s2 = await host.acquire({ taskId: "drain-2", epochId: "one" });
    const { win: w2, id: id2 } = activeWindows.at(-1)!;
    await s2.capability(BROWSER_PAGE_AUTOMATION)!.evaluate("() => true", null, undefined, "input");
    onSendHeaders!({ id: 201, webContentsId: id2, method: "POST", resourceType: "xhr", url: "https://gemini.google.com/stream", timestamp: Date.now() });
    await host.release(s2.leaseId);
    expect(w2.isDestroyed()).toBe(true);
    expect(events.at(-1)).toMatchObject({
      timed_out: true,
      initial_count: 1,
      remaining_count: 1,
    });
  } finally {
    await host.close();
    stop?.();
  }

  // 3. Broker/host close bypasses drain cap and browserInput wait immediately.
  let shutdownWin: FakeWindow | undefined;
  let shutdownId = 99;
  let slowWaitStarted = false;
  const shutdownHost = createElectronBrowserHost({
    profileId: "release-shutdown-fixture",
    releaseDrainCapMs: 5_000,
    timing: {
      wait: async (_ms, signal) => {
        slowWaitStarted = true;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) { reject(signal.reason); return; }
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          setTimeout(resolve, 5_000);
        });
      },
    },
    createWindow: () => {
      shutdownWin = new FakeWindow();
      Object.assign(shutdownWin.webContents, { id: shutdownId, session: { webRequest } });
      return shutdownWin;
    },
  });
  const s3 = await shutdownHost.acquire({ taskId: "drain-3", epochId: "one" });
  onSendHeaders!({ id: 301, webContentsId: shutdownId, method: "POST", resourceType: "xhr", url: "https://gemini.google.com/stream", timestamp: Date.now() });
  const startedAt = Date.now();
  await shutdownHost.close();
  expect(Date.now() - startedAt).toBeLessThan(1_000);
  expect(shutdownWin?.isDestroyed()).toBe(true);
  expect(slowWaitStarted).toBe(false);
});
