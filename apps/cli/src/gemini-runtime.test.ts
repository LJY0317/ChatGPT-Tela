import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindowConstructorOptions } from "electron";
import type { ElectronBrowserWindowLike, ElectronWebContentsLike } from "@tela/electron-host";
import { GeminiWebProfileManager } from "@tela/provider-gemini-web";
import { createGeminiWebRuntime } from "@tela/provider-gemini-web";
import { createElectronMainProcessBrowserHost } from "@tela/electron-host";
import { geminiEffortComposerFixture, withGeminiDom } from "../../../packages/provider-gemini-web/src/dom-fixture";

class FakeWebContents implements ElectronWebContentsLike {
  destroyed = false;
  readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): void {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
  }

  removeListener(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  async executeJavaScript(): Promise<unknown> { return 0; }
  sendInputEvent(): void {}
  async capturePage() { return { toJPEG: () => Uint8Array.of(1, 2, 3) }; }
  isDestroyed(): boolean { return this.destroyed; }
}

class FakeWindow implements ElectronBrowserWindowLike {
  readonly webContents = new FakeWebContents();
  destroyed = false;
  loadedUrl?: string;

  async loadURL(url: string): Promise<void> { this.loadedUrl = url; }
  show(): void {}
  hide(): void {}
  isDestroyed(): boolean { return this.destroyed; }
  destroy(): void {
    this.destroyed = true;
    this.webContents.destroyed = true;
  }
}

async function fixtureRuntime(options: {
  profileSlot: number; profileManager: GeminiWebProfileManager;
  connectorName?: string; model?: string; effort?: string;
  loadRuntime: NonNullable<Parameters<typeof createElectronMainProcessBrowserHost>[0]["loadRuntime"]>;
}) {
  const { profileSlot, profileManager, loadRuntime, ...selection } = options;
  const profile = profileManager.resolve(profileSlot);
  profileManager.ensureUserDataDirectory(profile);
  const browserHost = await createElectronMainProcessBrowserHost({
    ...profile, initialUrl: profile.entrypoint, loadRuntime, timing: { wait: async () => {} },
  });
  return createGeminiWebRuntime({ profile, browserHost, ...selection });
}

test("composes the Gemini provider and Task adapter on the profile setup partition", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-electron-runtime-"));
  const createdOptions: BrowserWindowConstructorOptions[] = [];
  const windows: FakeWindow[] = [];
  const userDataPaths: string[] = [];
  try {
    const profiles = new GeminiWebProfileManager({ profileRoot: root });
    const runtime = await fixtureRuntime({
      profileSlot: 2,
      connectorName: "Tela Remote",
      profileManager: profiles,
      async loadRuntime() {
        return {
          app: {
            setPath(_name, path) { userDataPaths.push(path); },
            async whenReady() {},
          },
          BrowserWindow: class extends FakeWindow {
            constructor(options: BrowserWindowConstructorOptions) {
              super();
              createdOptions.push(options);
              windows.push(this);
            }
          },
        };
      },
    });

    expect(runtime.profile.profileId).toBe("Profile2-Gemini-Tela");
    expect(runtime.profile.userDataDir).toBe(join(root, "Gemini-Profile2"));
    expect(runtime.provider.id).toBe("gemini");
    expect(runtime.tasks).toBeDefined();
    expect(userDataPaths).toEqual([runtime.profile.userDataDir]);

    const surface = await runtime.browserHost.acquire({ taskId: "gemini-task-test", epochId: "task-epoch" });
    expect(createdOptions[0]?.webPreferences?.partition).toBe(runtime.profile.partition);
    expect(windows[0]?.loadedUrl).toBe(runtime.profile.entrypoint);
    await runtime.browserHost.release(surface.leaseId);
    await runtime.close();
    expect(windows[0]?.destroyed).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("passes the runtime model to the provider before any prompt input", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-runtime-model-"));
  const model = "bard-mode-option-e6fa609c3fa255c0";
  const requested: string[] = [];
  const row = { selectionId: model, displayName: "Thinking Pro",
    available: false, locked: true, checked: false, supportsAuto: false };
  const runtime = await fixtureRuntime({
    profileSlot: 1,
    model,
    profileManager: new GeminiWebProfileManager({ profileRoot: root }),
    async loadRuntime() {
      return {
        app: { setPath() {}, async whenReady() {} },
        BrowserWindow: class extends FakeWindow {
          constructor() {
            super();
            this.webContents.executeJavaScript = async (code?: string) => {
              if (code?.includes("tela.pointerHit")) return true;
              if (code?.includes("observeGeminiPage")) return {
                url: "https://gemini.google.com/task/fixture", conversationId: "fixture",
                mode: "task", loginRequired: false, composerCount: 1, composerEditable: true,
                composerFocused: true, composerText: "", selectedConnectors: [],
                userMessages: [], assistantMessages: [], generating: false,
              };
              if (code?.includes("observeGeminiModelPicker")) {
                if (code.includes(JSON.stringify(JSON.stringify(model)))) requested.push(model);
                return { open: true, rows: [row], reasoningEfforts: [], matchCount: 1, target: { row } };
              }
              throw new Error("Unexpected evaluation before model selection");
            };
            this.webContents.sendInputEvent = () => { throw new Error("Unexpected prompt input"); };
          }
        },
      };
    },
  });
  try {
    const session = await runtime.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "fixture", minimumHistory: { userCount: 0, assistantCount: 0 } });
    await expect(runtime.provider.submitTurn(session, { prompt: "question" })).rejects.toThrow("locked or unavailable");
    expect(requested).toEqual([model]);
    await runtime.provider.closeSession(session);
  } finally {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["navigation", "no-navigation"] as const)("Task mode click preserves the UI budget across %s", async scenario => {
  const root = mkdtempSync(join(tmpdir(), "tela-gemini-mode-navigation-"));
  const timers: ReturnType<typeof setTimeout>[] = [];
  const waits: number[] = [];
  let clicks = 0, clickedAt = 0, navigationAt = 0, readyAt = 0;
  let mode: "chat" | "task" = "chat";
  let editable = true, loading = false, revision = 37;
  let resolveWait: ((value: number) => void) | undefined;
  let frameReadsWhileLoading = 0, legacyReadsWhileLoading = 0;
  const schedule = (action: () => void, ms: number) => { timers.push(setTimeout(action, ms)); };
  const runtime = await fixtureRuntime({
    profileSlot: 1, profileManager: new GeminiWebProfileManager({ profileRoot: root }),
    async loadRuntime() {
      return {
        app: { setPath() {}, async whenReady() {} },
        BrowserWindow: class extends FakeWindow {
          constructor() {
            super();
            const contents = this.webContents;
            const emit = (event: string, ...args: unknown[]) => {
              for (const listener of contents.listeners.get(event) ?? []) listener(...args);
            };
            const execute = async (code: string, frame: boolean): Promise<unknown> => {
              if (loading && !frame && !code.includes("state.cancel(")) {
                legacyReadsWhileLoading++;
                return new Promise(() => {}); // WebContents waits for the full load.
              }
              if (loading && frame) frameReadsWhileLoading++;
              if (code.includes("return state.revision")) return revision;
              if (code.includes("return state.wait(")) {
                waits.push(Number(code.match(/state\.wait\((\d+),/)?.[1]));
                return new Promise<number>(resolve => { resolveWait = resolve; });
              }
              if (code.includes("state.cancel(")) {
                resolveWait?.(revision); resolveWait = undefined; return true;
              }
              if (code.includes("document.getAnimations()")) return 0;
              if (code.includes("findGeminiModeTarget")) return { count: 1, hit: true, point: { x: 20, y: 30 } };
              if (code.includes("observeGeminiPage")) return {
                url: "https://gemini.google.com/", mode, loginRequired: false,
                composerCount: 1, composerEditable: editable, composerText: "", composerFocused: false,
                selectedConnectors: [], userMessages: [], assistantMessages: [], generating: false,
              };
              throw Error("Unexpected evaluation");
            };
            Object.assign(contents, {
              isLoadingMainFrame: () => loading,
              mainFrame: { executeJavaScript: (code: string) => execute(code, true) },
            });
            contents.executeJavaScript = (code?: string) => execute(code!, false);
            contents.sendInputEvent = (input?: Parameters<NonNullable<ElectronWebContentsLike["sendInputEvent"]>>[0]) => {
              if (input?.type !== "mouseUp") return;
              clicks++; clickedAt = Date.now();
              if (scenario === "no-navigation") return;
              schedule(() => {
                navigationAt = Date.now(); loading = true;
                emit("did-start-loading");
                emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
                schedule(() => {
                  // The old renderer clock is gone. Task is selected in the new
                  // document, but the editable composer still has to hydrate.
                  mode = "task"; editable = false; revision = 0;
                  emit("did-navigate", {}, "https://gemini.google.com/", 200);
                  emit("dom-ready");
                  schedule(() => {
                    editable = true; revision++; readyAt = Date.now();
                    resolveWait?.(revision); resolveWait = undefined;
                  }, 100);
                }, 500);
              }, 4800);
            };
          }
        },
      };
    },
  });
  try {
    const opening = runtime.provider.openSession({ mode: "task", profileSlot: 1 });
    if (scenario === "navigation") {
      const session = await opening;
      expect(session).toMatchObject({ mode: "task", status: "ready" });
      expect(navigationAt - clickedAt).toBeGreaterThanOrEqual(4790);
      expect(readyAt - clickedAt).toBeGreaterThan(5000);
      // The presentation recheck does not renew the old document budget.
      expect([...new Set(waits)]).toEqual([37, 0]);
      expect(frameReadsWhileLoading).toBeGreaterThan(0);
      expect(legacyReadsWhileLoading).toBe(0);
      await runtime.provider.closeSession(session);
    } else {
      await expect(opening).rejects.toMatchObject({ message: "Gemini mode selection did not reach an editable composer in task mode (observed mode: chat, composers: 1, editable: true)",
        failure: { submissionState: "not_submitted" } });
      expect(Date.now() - clickedAt).toBeGreaterThanOrEqual(4990);
      expect(Date.now() - clickedAt).toBeLessThan(5800);
      expect([...new Set(waits)]).toEqual([37]);
    }
    expect(clicks).toBe(1);
    expect(runtime.browserHost.activeSurfaceCount).toBe(0);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test("passes the runtime effort to the provider and selects it in Chromium before typing", async () => {
  await withGeminiDom(geminiEffortComposerFixture, async page => {
    const root = mkdtempSync(join(tmpdir(), "tela-gemini-runtime-effort-"));
    const runtime = await fixtureRuntime({
      profileSlot: 1, effort: "높음",
      profileManager: new GeminiWebProfileManager({ profileRoot: root }),
      async loadRuntime() {
        return {
          app: { setPath() {}, async whenReady() {} },
          BrowserWindow: class extends FakeWindow {
            constructor() {
              super();
              let pending = Promise.resolve();
              this.webContents.executeJavaScript = async (code?: string) => {
              if (code?.includes("tela.pointerHit")) return true;
                await pending;
                return page.evaluate(function (source: string) { return eval(source); }.toString(), code!);
              };
              this.webContents.sendInputEvent = (input?: Parameters<NonNullable<ElectronWebContentsLike["sendInputEvent"]>>[0]) => {
                if (input?.type === "mouseUp") {
                  pending = pending.then(() => page.pointerClick({ x: input.x, y: input.y }));
                } else if (input?.type === "char") {
                  pending = pending.then(() => page.typeFocusedEditable(input.keyCode));
                } else if (input?.type === "keyDown" && (input.keyCode === "Escape" || input.keyCode === "ENTER")) {
                  pending = pending.then(() => page.pressKey(input.keyCode));
                }
              };
            }
          },
        };
      },
    });
    try {
      const session = await runtime.provider.openSession({ mode: "task", profileSlot: 1, conversationId: "fixture", minimumHistory: { userCount: 0, assistantCount: 0 } });
      const turn = await runtime.provider.submitTurn(session, { prompt: "q" });
      expect(await page.evaluate<undefined, string | undefined>(function () {
        return document.body.dataset.effortWhenTyped;
      }.toString(), undefined)).toBe("high");
      expect(await runtime.provider.observeTurn(session, turn.id)).toMatchObject({ status: "completed", answer: "answer" });
      await runtime.provider.closeSession(session);
    } finally {
      await runtime.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, "https://gemini.google.com/task/fixture");
}, 20_000);
