import { browserInput, type InputTiming } from "./input-pacing";
import { PRODUCT_BRAND, diagnosticContext, diagnosticFingerprint, emitDiagnosticEvent, withDiagnosticContext } from "@tela/core";
import {
  BROWSER_INSPECTION_INPUT,
  BROWSER_INPUT_OWNERSHIP,
  BROWSER_INPUT_PREPARATION,
  BROWSER_USER_HIDE,
  BROWSER_PAGE_AUTOMATION,
  BROWSER_DOCUMENT_LIFETIME,
  BROWSER_MAIN_FRAME_HTTP_STATUS,
  BROWSER_MUTATING_NETWORK_OBSERVER,
  ControlledBrowserHost,
  type BrowserHost,
  type BrowserSurfaceCapability,
} from "@tela/browser-host";
import type { BrowserWindowConstructorOptions, Rectangle } from "electron";
import { lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { dispatchOwnedInput, prepareOwnedInput, ElectronWebContentsPageAutomation, type ElectronWebContentsLike } from "./page-automation";
import { InspectionInput } from "./inspection-input";
import { retainRendererNetworkObserver, type RendererRequestEvents } from "./network-diagnostics";
import { browserProfileIdentity } from "@tela/browser-host";

export interface ElectronBrowserWindowLike {
  readonly webContents: ElectronWebContentsLike;
  loadURL(url: string): Promise<void>;
  show(): void;
  hide(): void;
  getBounds?(): Rectangle;
  setBounds?(bounds: Partial<Rectangle>): void;
  setMinimumSize?(width: number, height: number): void;
  isVisible?(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
  getTitle?(): string;
  on?(event: "close", listener: (event: { preventDefault(): void }) => void): void;
  removeListener?(event: "close", listener: (event: { preventDefault(): void }) => void): void;
}

export type ElectronWindowFactory = (
  options: BrowserWindowConstructorOptions,
) => ElectronBrowserWindowLike | Promise<ElectronBrowserWindowLike>;

interface ElectronProfileSessionLike {
  readonly webRequest?: RendererRequestEvents;
  readonly storagePath?: string | null;
}

const observedStorage = new WeakMap<object, string>();

function storageObservation(session: ElectronProfileSessionLike): {
  readonly state: "present" | "missing" | "unavailable";
  readonly fingerprint?: string;
} {
  try {
    const path = session.storagePath;
    if (!path) return { state: "unavailable" };
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { state: "unavailable" };
    return {
      state: "present",
      fingerprint: diagnosticFingerprint(JSON.stringify([stat.dev, stat.ino, stat.birthtimeMs])),
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unavailable" };
  }
}

/** Record when a profile's storage directory is first seen, replaced or lost. */
function observeSessionStorage(session: ElectronProfileSessionLike | undefined, origin: ReturnType<typeof diagnosticContext>): void {
  if (!session || typeof session !== "object") return;
  const snapshot = storageObservation(session);
  const signature = `${snapshot.state}:${snapshot.fingerprint ?? ""}`;
  if (observedStorage.get(session) === signature) return;
  observedStorage.set(session, signature);
  withDiagnosticContext(origin, () => emitDiagnosticEvent("chatgpt_tela_browser", "session_storage_observed", {
    storage_state: snapshot.state,
    ...(snapshot.fingerprint ? { storage_generation_fingerprint: snapshot.fingerprint } : {}),
  }));
}

export interface ElectronMainRuntimeLike {
  readonly app: {
    setPath?(name: "userData", path: string): void;
    getPath?(name: "userData"): string;
    isReady?(): boolean;
    whenReady(): Promise<void>;
  };
  readonly BrowserWindow: new (options: BrowserWindowConstructorOptions) => ElectronBrowserWindowLike;
  readonly screen?: ElectronWindowScreen;
}

interface ElectronWindowScreen {
  getDisplayMatching(bounds: Rectangle): { readonly workArea: Rectangle };
}

function supportedNavigation(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw new Error("browser navigation URL is invalid", { cause: error });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`browser navigation protocol is not allowed: ${parsed.protocol}`);
  }
  return parsed;
}

/**
 * Build Tela's Electron-backed BrowserHost without coupling core/runtime to Electron APIs.
 *
 * Each acquired task/epoch gets a fresh BrowserWindow, while a stable profile id maps to one
 * persistent Electron partition so login/cookies survive surface teardown. Remote pages run with
 * Node integration disabled, context isolation enabled, and the Chromium sandbox enabled.
 */
export const DEFAULT_RELEASE_NETWORK_DRAIN_CAP_MS = 3_000;

export function createElectronBrowserHost(input: {
  readonly timing?: InputTiming;
  readonly profileId: string;
  readonly partition?: string;
  readonly storageFingerprint?: string;
  readonly createWindow: ElectronWindowFactory;
  readonly screen?: ElectronWindowScreen;
  readonly initialUrl?: string;
  readonly releaseDrainCapMs?: number;
  readonly window?: Readonly<Pick<BrowserWindowConstructorOptions,
    "width" | "height" | "minWidth" | "minHeight" | "title">>;
}): ControlledBrowserHost {
  const profile = browserProfileIdentity(input.profileId);
  const timing = { ...input.timing, profileId: profile.profileId };
  const partition = input.partition ?? profile.partition;
  if (!partition.startsWith("persist:") || /[\x00-\x1f\x7f]/.test(partition)) {
    throw new Error("Electron browser partition must be a valid persistent partition id");
  }
  const initialUrl = input.initialUrl ? supportedNavigation(input.initialUrl).href : undefined;
  // The lease, not the shared Electron partition or currently focused window,
  // owns a renderer. Do not let two leases advertise the same WebContents.
  const ownedContents = new WeakMap<ElectronWebContentsLike, string>();
  const ownedNativeIds = new Map<number, string>();
  // The hidden renderer must not inherit the physical display's smaller
  // layout. The configured minimum is for the human-visible window only.
  const width = Math.max(input.window?.width ?? 1280, input.window?.minWidth ?? 0);
  const height = Math.max(input.window?.height ?? 900, input.window?.minHeight ?? 0);

  return new ControlledBrowserHost(async ({ taskId, epochId, leaseId, shutdownSignal }) => {
    const window = await input.createWindow({
      show: false,
      width, height, minWidth: width, minHeight: height,
      ...(process.platform === "darwin" ? { enableLargerThanScreen: true } : {}),
      title: input.window?.title ?? PRODUCT_BRAND.name,
      webPreferences: {
        partition,
        // The renderer stays hidden; throttled timers and frames delay the
        // provider's own rendering of a finished answer by minutes.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    if (window.isDestroyed() || window.webContents.isDestroyed()) {
      throw new Error("Electron window factory returned a destroyed surface");
    }
    const contents = window.webContents;
    const webContentsId = (contents as ElectronWebContentsLike & { readonly id?: number }).id;
    if (ownedContents.has(contents) || (webContentsId !== undefined && ownedNativeIds.has(webContentsId))) {
      // A factory bug must not destroy the first lease's still-owned window.
      if (!ownedContents.has(contents)) window.destroy();
      throw new Error("Electron renderer is already bound to another browser surface");
    }
    ownedContents.set(contents, leaseId);
    if (webContentsId !== undefined) ownedNativeIds.set(webContentsId, leaseId);
    const destroyOwnedWindow = () => {
      if (!window.isDestroyed()) window.destroy();
      if (window.isDestroyed()) {
        ownedContents.delete(contents);
        if (webContentsId !== undefined && ownedNativeIds.get(webContentsId) === leaseId) ownedNativeIds.delete(webContentsId);
      }
    };

    const origin = { ...diagnosticContext(), lease_fingerprint: diagnosticFingerprint(leaseId), profile_fingerprint: diagnosticFingerprint(input.profileId),
      partition_fingerprint: diagnosticFingerprint(partition),
      ...(input.storageFingerprint ? { storage_fingerprint: input.storageFingerprint } : {}),
      surface_fingerprint: diagnosticFingerprint(JSON.stringify([input.profileId, taskId, epochId])) };
    // Link renderer diagnostics to the logical epoch once; later network events
    // intentionally carry no stale Native turn authority.
    withDiagnosticContext(origin, () => emitDiagnosticEvent("chatgpt_tela_browser", "renderer_surface_bound", {
      scope_fingerprint: diagnosticFingerprint(taskId), epoch_fingerprint: diagnosticFingerprint(epochId),
    }));
    const browserSession = (window.webContents as unknown as { readonly session?: ElectronProfileSessionLike }).session;
    observeSessionStorage(browserSession, origin);
    const network = retainRendererNetworkObserver(browserSession, {
      webContentsId, origin,
    });
    const surfaceTiming: InputTiming = { ...timing, onInputStart: () => network.markAutomatedInput() };
    const emitter = window.webContents as typeof window.webContents & {
      on?: (event: string, listener: (...args: unknown[]) => void) => void;
      removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
    };
    const listeners: [string, (...args: unknown[]) => void][] = [];
    let documentGeneration = 0;
    let documentController = new AbortController();
    let navigationPending = false;
    let navigationCommitted = false;
    let navigationError: Error | undefined;
    let navigationChange = new AbortController();
    const updateNavigation = (pending: boolean, error?: Error) => {
      if (navigationPending === pending && navigationError === error) return;
      navigationPending = pending;
      navigationError = error;
      const previous = navigationChange;
      navigationChange = new AbortController();
      previous.abort();
      withDiagnosticContext(origin, () => emitDiagnosticEvent("chatgpt_tela_browser", "renderer_navigation_observation", {
        document_generation: documentGeneration, phase: error ? "failed" : pending ? "pending" : "ready",
      }));
    };
    const pageNavigation = { current: () => ({ pending: navigationPending,
      signal: navigationChange.signal, ...(navigationError ? { error: navigationError } : {}) }) };
    const invalidateDocument = (cause: string) => {
      withDiagnosticContext(origin, () => emitDiagnosticEvent("chatgpt_tela_browser", "renderer_document_invalidated", {
        document_generation: documentGeneration, reason_class: cause,
      }));
      documentController.abort(new Error("owned browser document was replaced or lost"));
      documentGeneration += 1;
      documentController = new AbortController();
    };
    // Electron's main-frame document events also cover reloads and programmatic loadURL.
    // Same-document history changes and subframe navigation do not replace the document.
    const documentLifetime = emitter.on && emitter.removeListener
      ? Object.freeze({ current: () => {
          if (window.isDestroyed() || window.webContents.isDestroyed()) {
            documentController.abort(new Error("owned browser document is closed"));
          }
          return Object.freeze({ generation: documentGeneration, signal: documentController.signal });
        } })
      : undefined;
    if (documentLifetime) {
      const navigation = (...args: unknown[]) => {
        const details = args[0] as { isMainFrame?: boolean; isSameDocument?: boolean } | undefined;
        if (details?.isMainFrame === false || details?.isSameDocument === true) return;
        invalidateDocument("main_frame_navigation");
        navigationCommitted = false;
        updateNavigation(true);
      };
      const loadFailure = (...args: unknown[]) => {
        if (args[4] !== false) {
          invalidateDocument("load_failed");
          // ERR_ABORTED can be a redirect or superseded provisional load.
          // The next navigation/stop-loading event owns its settlement.
          if (args[1] !== -3) updateNavigation(false, new Error("Browser main-frame navigation failed"));
        }
      };
      for (const [event, listener] of [
        // Chromium can emit this before did-start-navigation, while the old
        // document is still present. Do not charge that interval to UI idle time.
        ["did-start-loading", () => {
          if (contents.isLoadingMainFrame?.() !== false && !navigationPending) {
            navigationCommitted = false;
            updateNavigation(true);
          }
        }],
        ["did-start-navigation", navigation], ["did-fail-load", loadFailure],
        ["did-navigate", () => { navigationCommitted = true; }],
        ["dom-ready", () => { if (navigationPending && navigationCommitted) updateNavigation(false); }],
        ["did-stop-loading", () => { if (navigationPending) updateNavigation(false); }],
        ["render-process-gone", () => {
          invalidateDocument("renderer_gone");
          updateNavigation(false, new Error("Browser renderer was lost during navigation"));
        }], ["destroyed", () => {
          invalidateDocument("destroyed");
          updateNavigation(false, new Error("Browser renderer was destroyed"));
        }],
      ] as const) {
        emitter.on!(event, listener); listeners.push([event, listener]);
      }
    }
    let observed = 0;
    let inputHitTestPending = () => false;
    if (emitter.on && emitter.removeListener) for (const [event, stage] of [
      ["did-start-loading", "navigation_started"], ["did-stop-loading", "navigation_settled"],
      ["did-fail-load", "navigation_failed"], ["render-process-gone", "renderer_crashed"],
      ["unresponsive", "renderer_unresponsive"], ["responsive", "renderer_responsive"],
    ] as const) {
      const listener = (...args: unknown[]) => {
        observed++;
        withDiagnosticContext(origin, () => emitDiagnosticEvent("chatgpt_tela_browser", stage, {
          event_count: observed,
          document_generation: documentGeneration,
          ...(["unresponsive", "responsive"].includes(event)
            ? { input_hit_test_pending: inputHitTestPending() } : {}),
          ...(event === "did-fail-load" && typeof args[1] === "number" ? { error_code: args[1] } : {}),
        }));
      };
      emitter.on(event, listener); listeners.push([event, listener]);
    }
    let mainFrameHttpStatus: { url: string; status: number } | undefined;
    if (emitter.on && emitter.removeListener) {
      const resetHttpStatus = (...args: unknown[]) => {
        const details = args[0] as { isMainFrame?: boolean; isSameDocument?: boolean } | undefined;
        if (details?.isMainFrame === false || details?.isSameDocument === true || args[3] === false) return;
        mainFrameHttpStatus = undefined;
      };
      const navigationListener = (...args: unknown[]) => {
        if ((args[0] as { isMainFrame?: boolean } | undefined)?.isMainFrame === false) return;
        mainFrameHttpStatus = typeof args[1] === "string" && typeof args[2] === "number"
          && Number.isInteger(args[2]) && args[2] >= 100 && args[2] <= 599 ? { url: args[1], status: args[2] } : undefined;
      };
      emitter.on("did-navigate", navigationListener); listeners.push(["did-navigate", navigationListener]);
      emitter.on("did-start-navigation", resetHttpStatus); listeners.push(["did-start-navigation", resetHttpStatus]);
    }
    const detachDiagnostics = () => { for (const [event, listener] of listeners) emitter.removeListener?.(event, listener); };
    const inspection = withDiagnosticContext(origin, () => new InspectionInput(emitter));
    inputHitTestPending = () => inspection.observationCurrent().pending;
    // The broker prepares the exact renderer for every automated input, even
    // when another visible window has OS focus. A direct inspection-only
    // caller can still use the native channel for its focused visible window.
    const hidden = () => window.isVisible?.() === false;
    const inputPreparation = { async acquire() {
      // Legacy embedders may expose native input without a DevTools channel.
      // Only a demonstrably hidden renderer requires the CDP transport.
      return contents.debugger ? prepareOwnedInput(contents)
        : hidden() ? prepareOwnedInput(contents) : async () => {};
    } };
    const automation = new ElectronWebContentsPageAutomation(window.webContents, event => {
      if (contents.debugger?.isAttached()) return inspection.runOwnedInput(() => dispatchOwnedInput(contents, event));
      if (hidden()) throw new Error("Hidden browser input was not prepared for its renderer");
      inspection.send(event);
    }, surfaceTiming, documentLifetime ? pageNavigation : undefined);
    try {
      if (initialUrl) await browserInput(() => window.loadURL(initialUrl), undefined, surfaceTiming);
      observeSessionStorage(browserSession, origin);
    } catch (error) {
      inspection.dispose();
      detachDiagnostics();
      network.release();
      destroyOwnedWindow();
      throw error;
    }
    let closed = false;
    const fitVisibleWindow = () => {
      if (!input.screen || !window.getBounds || !window.setBounds || !window.setMinimumSize) return;
      const bounds = window.getBounds();
      const area = input.screen.getDisplayMatching(bounds).workArea;
      const visibleWidth = Math.min(area.width, bounds.width);
      const visibleHeight = Math.min(area.height, bounds.height);
      window.setMinimumSize(Math.min(input.window?.minWidth ?? 0, visibleWidth),
        Math.min(input.window?.minHeight ?? 0, visibleHeight));
      window.setBounds({
        x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - visibleWidth)),
        y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - visibleHeight)),
        width: visibleWidth, height: visibleHeight,
      });
    };
    const hideForAutomation = () => {
      inspection.setInteractive(false);
      window.hide();
      window.setMinimumSize?.(width, height);
      window.setBounds?.({ width, height });
    };
    const recordInspection = (action: string) => withDiagnosticContext(origin, () =>
      emitDiagnosticEvent("chatgpt_tela_browser", "inspection_window_action", {
        action, owned_document_live: !documentController.signal.aborted, document_generation: documentGeneration,
        observation_revision: inspection.observationCurrent().revision,
        observation_pending: inspection.observationCurrent().pending,
        input_revision: inspection.current().revision,
      }));
    // Inspection visibility is independent from the Native-owned document lifetime.
    const hideListeners = new Set<() => void>();
    const hideOnClose = (event: { preventDefault(): void }) => {
      if (!closed) {
        event.preventDefault(); hideForAutomation(); recordInspection("close_to_hide");
        // User gesture only. Callback must never grant task or account
        // authority; the specific lease owner decides whether to retire.
        for (const observer of [...hideListeners]) {
          try { observer(); } catch { /* UI observer cannot affect Electron close lifecycle. */ }
        }
      }
    };
    // A user-close signal is safe to expose only when its exact listener can
    // also be removed on lease retirement. Never advertise an inert observer.
    const observesUserClose = typeof window.on === "function"
      && typeof window.removeListener === "function";
    if (observesUserClose) window.on!("close", hideOnClose);

    const labelListeners = new Set<() => void>();
    let currentTitle = window.getTitle?.() || "";
    const titleChanged = (...args: unknown[]) => {
      const title = args[1];
      if (typeof title !== "string" || title === currentTitle) return;
      currentTitle = title;
      for (const listener of labelListeners) listener();
    };
    emitter.on?.("page-title-updated", titleChanged);
    return {
      onLabelChange(listener: () => void) {
        labelListeners.add(listener);
        return () => { labelListeners.delete(listener); };
      },
      displayName: () => currentTitle,
      async navigate(url: string, signal?: AbortSignal) {
        if (closed || window.isDestroyed()) throw new Error("Electron browser surface is closed");
        signal?.throwIfAborted();
        const href = supportedNavigation(url).href;
        await browserInput(async () => {
          if (closed || window.isDestroyed()) throw new Error("Electron browser surface is closed");
          signal?.throwIfAborted();
          mainFrameHttpStatus = undefined;
          const stopLoad = () => {
            if (!closed && !window.isDestroyed() && !window.webContents.isDestroyed()) {
              window.webContents.stop?.();
            }
          };
          signal?.addEventListener("abort", stopLoad, { once: true });
          try {
            await window.loadURL(href);
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw error;
          } finally {
            signal?.removeEventListener("abort", stopLoad);
          }
          signal?.throwIfAborted();
        }, signal, surfaceTiming);
      },
      async reveal() {
        if (closed || window.isDestroyed()) throw new Error("Electron browser surface is closed");
        fitVisibleWindow();
        window.show();
        recordInspection("reveal");
      },
      async hide() {
        if (closed || window.isDestroyed()) throw new Error("Electron browser surface is closed");
        hideForAutomation();
        recordInspection("hide");
      },
      async close(options?: { readonly immediate?: boolean }) {
        // A previous close can have disposed observers but failed to destroy
        // the owned window. Resume that last physical release on retry.
        if (closed) {
          destroyOwnedWindow();
          return;
        }
        const teardown = () => {
          if (closed) {
            destroyOwnedWindow();
            return;
          }
          closed = true;
          emitter.removeListener?.("page-title-updated", titleChanged);
          labelListeners.clear();
          window.removeListener?.("close", hideOnClose);
          hideListeners.clear();
          documentController.abort(new Error("owned browser document is closed"));
          updateNavigation(false, new Error("Browser surface was closed"));
          recordInspection("release");
          inspection.dispose();
          detachDiagnostics();
          network.release();
          destroyOwnedWindow();
        };
        const immediate = options?.immediate === true || shutdownSignal?.aborted === true
          || window.isDestroyed() || documentController.signal.aborted;
        if (immediate) {
          teardown();
          return;
        }
        const drain = await network.waitForMutatingRequests(
          input.releaseDrainCapMs ?? DEFAULT_RELEASE_NETWORK_DRAIN_CAP_MS,
          shutdownSignal,
        );
        if (drain.initialCount > 0) {
          withDiagnosticContext(origin, () => emitDiagnosticEvent("chatgpt_tela_browser", "renderer_release_network_drain", {
            timed_out: drain.timedOut,
            remaining_count: drain.remainingCount,
            initial_count: drain.initialCount,
            duration_ms: drain.waitedMs,
          }));
        }
        if (shutdownSignal?.aborted) {
          teardown();
          return;
        }
        try {
          await browserInput(async () => { teardown(); }, shutdownSignal, timing);
        } catch {
          teardown();
        }
      },
      capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined {
        if (capability === BROWSER_USER_HIDE && observesUserClose) {
          return { onUserHide(observer: () => void) {
            if (closed) throw new Error("browser surface is closed");
            hideListeners.add(observer);
            return () => { hideListeners.delete(observer); };
          } } as T;
        }
        if (capability === BROWSER_INSPECTION_INPUT || capability === BROWSER_INPUT_OWNERSHIP) return inspection as T;
        if (capability === BROWSER_INPUT_PREPARATION) return inputPreparation as T;
        if (capability === BROWSER_PAGE_AUTOMATION) return automation as T;
        if (capability === BROWSER_DOCUMENT_LIFETIME && documentLifetime) return documentLifetime as T;
        if (capability === BROWSER_MAIN_FRAME_HTTP_STATUS && documentLifetime) return { current: () => mainFrameHttpStatus } as T;
        if (capability === BROWSER_MUTATING_NETWORK_OBSERVER) return network as T;
        return undefined;
      },
      taskId,
      epochId,
    };
  });
}

async function loadElectronMainRuntime(): Promise<ElectronMainRuntimeLike> {
  const runtime = await import("electron");
  if (!runtime.app || typeof runtime.app.whenReady !== "function"
    || typeof runtime.BrowserWindow !== "function") {
    throw new Error(`${PRODUCT_BRAND.name} Electron host must be created from an Electron main process`);
  }
  return runtime as unknown as ElectronMainRuntimeLike;
}

function normalizedUserDataDir(value: string): string {
  if (value.includes("\u0000")) throw new Error("Electron userData directory contains a NUL byte");
  const path = resolve(value);
  if (!isAbsolute(path)) throw new Error("Electron userData directory must resolve to an absolute path");
  return path;
}

/** Create the production BrowserWindow-backed host from an Electron main process. */
export async function createElectronMainProcessBrowserHost(input: {
  readonly timing?: InputTiming;
  readonly profileId: string;
  readonly partition?: string;
  readonly userDataDir?: string;
  readonly initialUrl?: string;
  readonly window?: Readonly<Pick<BrowserWindowConstructorOptions,
    "width" | "height" | "minWidth" | "minHeight" | "title">>;
  /** Test seam only; production callers use Electron's main-process module. */
  readonly loadRuntime?: () => Promise<ElectronMainRuntimeLike>;
}): Promise<ControlledBrowserHost> {
  const runtime = await (input.loadRuntime ?? loadElectronMainRuntime)();
  if (input.userDataDir) {
    if (!runtime.app.setPath) {
      throw new Error("Electron runtime cannot configure an isolated userData directory");
    }
    const userDataDir = normalizedUserDataDir(input.userDataDir);
    if (runtime.app.isReady?.()) {
      const current = runtime.app.getPath?.("userData");
      if (!current || resolve(current) !== userDataDir) {
        throw new Error("Electron userData must be configured before app readiness");
      }
    } else {
      runtime.app.setPath("userData", userDataDir);
    }
  }
  await runtime.app.whenReady();
  return createElectronBrowserHost({
    profileId: input.profileId,
    ...(input.timing ? { timing: input.timing } : {}),
    ...(input.partition ? { partition: input.partition } : {}),
    ...(input.userDataDir ? { storageFingerprint: diagnosticFingerprint(normalizedUserDataDir(input.userDataDir)) } : {}),
    ...(input.initialUrl ? { initialUrl: input.initialUrl } : {}),
    ...(input.window ? { window: input.window } : {}),
    ...(runtime.screen ? { screen: runtime.screen } : {}),
    createWindow: options => new runtime.BrowserWindow(options),
  });
}
