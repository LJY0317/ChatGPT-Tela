import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import type { BrowserWindowConstructorOptions } from "electron";
import type { ElectronBrowserWindowLike } from "@tela/electron-host";
import type { ChatGptPromptProvider } from "@tela/chatgpt";
import {
  loadElectronProfileSetupConfig,
  startElectronProfileSetupRuntime,
  type ElectronProfileSetupConfig,
} from "./profile-setup";

function setupConfig(root: string): ElectronProfileSetupConfig {
  const normalized = resolve(root);
  return {
    slot: 1,
    profileId: "Profile1-ChatGPT-Tela",
    profileRoot: normalized,
    browserUserDataDir: join(normalized, "Canary-Profile1"),
    accountBindingPath: join(normalized, "account-bindings", "Profile1.json"),
    revealWhenReady: false,
  };
}

class FakeWindow implements ElectronBrowserWindowLike {
  readonly events: string[] = [];
  destroyed = false;
  readonly webContents = Object.assign(new EventEmitter(), {
    executeJavaScript: async () => 0,
    isDestroyed: () => this.destroyed,
  });

  async loadURL(url: string): Promise<void> { this.events.push(`load:${url}`); }
  show(): void { this.events.push("show"); }
  hide(): void { this.events.push("hide"); }
  isDestroyed(): boolean { return this.destroyed; }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.events.push("destroy");
  }
}

function provider(state: "proven" | "probable" = "proven"): Pick<ChatGptPromptProvider, "observeCapabilities"> {
  return {
    async observeCapabilities() {
      return state === "proven"
        ? {
            state: "proven" as const,
            value: { observed: new Set(["composer", "send"]) },
            evidence: ["fixture-ready"],
          }
        : {
            state: "probable" as const,
            value: { observed: new Set<string>() },
            evidence: ["fixture-not-ready"],
          };
    },
  };
}

describe("Electron ChatGPT profile setup runtime", () => {
  test("loads only profile identity and browser state from setup environment", () => {
    const profileRoot = resolve("/tmp/chatgpt-tela-profile-setup");
    const config = loadElectronProfileSetupConfig({
      TELA_PROFILE_SETUP_SLOT: "1",
      TELA_PROFILE_ROOT: "/tmp/chatgpt-tela-profile-setup",
      TELA_PROFILE_SETUP_CHATGPT_URL: "https://chatgpt.com/",
    });

    expect(config).toEqual({
      slot: 1,
      profileId: "Profile1-ChatGPT-Tela",
      profileRoot,
      browserUserDataDir: join(profileRoot, "Canary-Profile1"),
      accountBindingPath: join(profileRoot, "account-bindings", "Profile1.json"),
      chatGptUrl: "https://chatgpt.com/",
      revealWhenReady: false,
    });
    expect(loadElectronProfileSetupConfig({
      TELA_PROFILE_SETUP_SLOT: "1",
      TELA_PROFILE_ROOT: "/tmp/chatgpt-tela-profile-setup",
      TELA_PROFILE_SETUP_REVEAL: "1",
    }).revealWhenReady).toBe(true);
    expect(() => loadElectronProfileSetupConfig({
      TELA_PROFILE_SETUP_SLOT: "1",
      TELA_PROFILE_ROOT: "/tmp/chatgpt-tela-profile-setup",
      TELA_PROFILE_SETUP_REVEAL: "yes",
    })).toThrow("must be 0 or 1");
    expect(() => loadElectronProfileSetupConfig({})).toThrow("TELA_PROFILE_SETUP_SLOT");
  });



  test("probes and reveals the same persistent profile without starting Native/MCP runtime state", async () => {
    const events: string[] = [];
    const windows: FakeWindow[] = [];
    const options: BrowserWindowConstructorOptions[] = [];
    class RuntimeWindow extends FakeWindow {
      constructor(input: BrowserWindowConstructorOptions) {
        super();
        options.push(input);
        windows.push(this);
        events.push("window-created");
      }
    }

    const profileRoot = resolve("/tmp/chatgpt-tela-profile-setup-runtime-test");
    const runtime = await startElectronProfileSetupRuntime(setupConfig(profileRoot), {
      provider: provider(),
      accountIdentityObserver: async () => ({ accountFingerprint: "a", containerFingerprint: "b", accountStructure: "personal" }),
      electron: {
        async loadRuntime() {
          return {
            app: {
              setPath(name, path) { events.push(`set-path:${name}:${path}`); },
              async whenReady() { events.push("app-ready"); },
            },
            BrowserWindow: RuntimeWindow,
          };
        },
      },
    });

    expect(events).toEqual([
      `set-path:userData:${join(profileRoot, "Canary-Profile1")}`,
      "app-ready",
    ]);
    const setup = await runtime.openProfileSetupSurface({ reveal: false });
    const setupReadiness = await setup.probeChatGptProfile();
    expect([...setupReadiness.capabilities.observed].sort()).toEqual(["composer", "send"]);
    expect(windows[0]?.events).toEqual(["load:https://chatgpt.com/"]);
    await setup.reveal();
    expect(windows[0]?.events).toEqual(["load:https://chatgpt.com/", "show"]);
    expect(options[0]?.webPreferences?.partition).toMatch(/^persist:chatgpt-tela-/);
    expect(windows).toHaveLength(1);

    await runtime.stop();
    await runtime.stop();
    await setup.close();
    expect(windows[0]?.events).toEqual(["load:https://chatgpt.com/", "show", "destroy"]);
  });

  test("setup readiness and manual repair reuse one BrowserWindow on the persistent partition", async () => {
    const windows: FakeWindow[] = [];
    class RuntimeWindow extends FakeWindow {
      constructor(_input: BrowserWindowConstructorOptions) {
        super();
        windows.push(this);
      }
    }
    const runtime = await startElectronProfileSetupRuntime(setupConfig("/tmp/chatgpt-tela-profile-setup-single-surface-test"), {
      provider: provider("probable"),
      accountIdentityObserver: async () => ({ accountFingerprint: "a", containerFingerprint: "b", accountStructure: "personal" }),
      electron: {
        async loadRuntime() {
          return {
            app: { setPath() {}, async whenReady() {} },
            BrowserWindow: RuntimeWindow,
          };
        },
      },
    });

    const setup = await runtime.openProfileSetupSurface({ reveal: false });
    await expect(setup.probeChatGptProfile()).rejects.toThrow("readiness is not proven: probable");
    expect(windows).toHaveLength(1);
    expect(windows[0]?.events).toEqual(["load:https://chatgpt.com/"]);
    await setup.reveal();
    expect(windows).toHaveLength(1);
    expect(windows[0]?.events).toEqual(["load:https://chatgpt.com/", "show"]);
    await runtime.stop();
    expect(windows[0]?.events).toEqual(["load:https://chatgpt.com/", "show", "destroy"]);
  });
});
