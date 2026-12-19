import { browserInput, type InputTiming } from "./input-pacing";
import { PRODUCT_BRAND, diagnosticContext, diagnosticFingerprint, emitDiagnosticEvent, withDiagnosticContext } from "@tela/core";
import { EventEmitter, once } from "node:events";
import {
  BROWSER_READ_ONLY_PREVIEW,
  BROWSER_INSPECTION_INPUT,
  BROWSER_INPUT_OWNERSHIP,
  BROWSER_INPUT_PREPARATION,
  BROWSER_USER_HIDE,
  BROWSER_PAGE_AUTOMATION,
  BROWSER_DOCUMENT_LIFETIME,
  BROWSER_MAIN_FRAME_HTTP_STATUS,
  BROWSER_NETWORK_POSTS,
  ControlledBrowserHost,
  type BrowserHost,
  type BrowserPreviewRegion,
  type BrowserSurfaceCapability,
  type BrowserNetworkPostEvent,
  type BrowserNetworkPostWindow,
} from "@tela/browser-host";
import type { BrowserWindowConstructorOptions, Rectangle, WebRequest } from "electron";
import { lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { dispatchOwnedInput, prepareOwnedInput, ElectronWebContentsPageAutomation, type ElectronWebContentsLike } from "./page-automation";
import { InspectionInput } from "./inspection-input";
import { retainRendererNetworkDiagnostics } from "./network-diagnostics";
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
  once?(event: "ready-to-show", listener: () => void): void;
  off?(event: "ready-to-show", listener: () => void): void;
  on?(event: "close", listener: (event: { preventDefault(): void }) => void): void;
  removeListener?(event: "close", listener: (event: { preventDefault(): void }) => void): void;
}

export type ElectronWindowFactory = (
  options: BrowserWindowConstructorOptions,
) => ElectronBrowserWindowLike | Promise<ElectronBrowserWindowLike>;

interface ElectronAuthCookieLike {
  readonly domain?: string;
  readonly name?: string;
  readonly expirationDate?: number;
  readonly session?: boolean;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
}

interface ElectronProfileSessionLike {
  readonly webRequest?: Pick<WebRequest, "onCompleted" | "onErrorOccurred" | "onSendHeaders" | "onResponseStarted">;
  readonly storagePath?: string | null;
  readonly cookies?: {
    on?(event: "changed", listener: (event: unknown, cookie: ElectronAuthCookieLike, cause: string, removed: boolean) => void): void;
    removeListener?(event: "changed", listener: (event: unknown, cookie: ElectronAuthCookieLike, cause: string, removed: boolean) => void): void;
  };
}

interface SessionAuthObserver {
  refs: number;
  storageSignature?: string;
  readonly listener: (event: unknown, cookie: ElectronAuthCookieLike, cause: string, removed: boolean) => void;
  readonly session: ElectronProfileSessionLike;
  readonly origin: ReturnType<typeof diagnosticContext>;
}

interface SessionAuthDiagnosticsLease {
  refreshStorage(): void;
  release(): void;
}

const sessionAuthObservers = new WeakMap<object, SessionAuthObserver>();

function authDomainClass(value: string | undefined): string | undefined {
  const domain = value?.toLowerCase().replace(/^\./, "");
  if (!domain) return undefined;
  if (domain === "chatgpt.com" || domain.endsWith(".chatgpt.com")) return "chatgpt";
  if (domain === "openai.com" || domain.endsWith(".openai.com")) return "openai";
  return undefined;
}

function authEntryClass(name: string | undefined): string | undefined {
  const value = name?.toLowerCase();
  if (!value) return undefined;
  if (value.includes("session")) return "session";
  if (value.includes("csrf")) return "csrf";
  if (value.includes("auth")) return "auth";
  if (value.includes("token")) return "token";
  return undefined;
}

const AUTH_CHANGE_CAUSES = new Set([
  "inserted", "inserted-no-change-overwrite", "inserted-no-value-change-overwrite",
  "explicit", "overwrite", "expired", "evicted", "expired-overwrite",
]);

function authRemovalCause(value: string): string {
  return AUTH_CHANGE_CAUSES.has(value)
    ? value.replaceAll("-", "_") : "unknown";
}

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

function retainSessionAuthDiagnostics(session: ElectronProfileSessionLike | undefined, origin: ReturnType<typeof diagnosticContext>): SessionAuthDiagnosticsLease {
  if (!session || typeof session !== "object" || !session.cookies?.on || !session.cookies.removeListener) {
    withDiagnosticContext(origin, () => emitDiagnosticEvent("chatgpt_tela_web_auth", "session_observer_unavailable", {}));
    return { refreshStorage() {}, release() {} };
  }
  let observer = sessionAuthObservers.get(session as object);
  if (!observer) {
    observer = {
      refs: 0,
      session,
      origin,
      listener: (_event, cookie, cause, removed) => {
        const domainClass = authDomainClass(cookie.domain);
        const entryClass = authEntryClass(cookie.name);
        if (!domainClass || !entryClass) return;
        const nowSeconds = Date.now() / 1000;
        const expiryClass = cookie.session === true || cookie.expirationDate === undefined ? "session"
          : cookie.expirationDate <= nowSeconds ? "expired" : cookie.expirationDate <= nowSeconds + 86400 ? "near" : "future";
        const fields = {
          domain_class: domainClass,
          entry_class: entryClass,
          removal_cause: authRemovalCause(cause),
          expiry_class: expiryClass,
          removed,
          secure: cookie.secure === true,
          http_only: cookie.httpOnly === true,
        };
        withDiagnosticContext(origin, () => emitDiagnosticEvent("chatgpt_tela_web_auth",
          removed ? "auth_entry_removed" : "auth_entry_changed", fields));
      },
    };
    sessionAuthObservers.set(session as object, observer);
  }
  observer.refs++;
  const current = observer;
  const observeStorage = () => {
    const snapshot = storageObservation(current.session);
    const signature = `${snapshot.state}:${snapshot.fingerprint ?? ""}`;
    if (signature === current.storageSignature) return;
    current.storageSignature = signature;
    withDiagnosticContext(current.origin, () => emitDiagnosticEvent("chatgpt_tela_web_auth", "session_storage_observed", {
      storage_state: snapshot.state,
      ...(snapshot.fingerprint ? { storage_generation_fingerprint: snapshot.fingerprint } : {}),
    }));
  };
  if (observer.refs === 1) {
    try { session.cookies.on("changed", observer.listener); }
    catch {
      observer.refs--;
      sessionAuthObservers.delete(session as object);
      return { refreshStorage() {}, release() {} };
    }
    observeStorage();
  }
  let released = false;
  return {
    refreshStorage: observeStorage,
    release() {
      if (released) return;
      released = true;
      current.refs--;
      if (current.refs === 0) {
        try { current.session.cookies?.removeListener?.("changed", current.listener); }
        catch { /* Diagnostic teardown never blocks surface retirement. */ }
        sessionAuthObservers.delete(session as object);
      }
    },
  };
}

function navigationRouteClass(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (host === "auth.openai.com" || host.endsWith(".auth.openai.com")) return "auth_host";
    if (host === "chatgpt.com" || host.endsWith(".chatgpt.com")) {
      return /\/(?:auth|login|log-in|sign-in|logout)(?:\/|$)/i.test(url.pathname) ? "auth_route" : "chatgpt";
    }
    if (host === "openai.com" || host.endsWith(".openai.com")) return "openai";
    return "other";
  } catch { return "unknown"; }
}

function observeMainFrameRoute(origin: ReturnType<typeof diagnosticContext>, route: unknown, status?: unknown): void {
  const routeClass = navigationRouteClass(route);
  if (routeClass === "other" || routeClass === "unknown") return;
  withDiagnosticContext(origin, () => emitDiagnosticEvent("chatgpt_tela_web_auth", "main_frame_route_observed", {
    route_class: routeClass,
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? { http_status: status } : {}),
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
export function createElectronBrowserHost(input: {
  readonly timing?: InputTiming;
  readonly profileId: string;
  readonly partition?: string;
  readonly storageFingerprint?: string;
  readonly createWindow: ElectronWindowFactory;
  readonly screen?: ElectronWindowScreen;
  readonly initialUrl?: string;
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

  return new ControlledBrowserHost(async ({ taskId, epochId, leaseId }) => {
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
    const sessionAuthDiagnostics = retainSessionAuthDiagnostics(browserSession, origin);
    let activePostWindow: { readonly record: (event: BrowserNetworkPostEvent) => void;
      readonly close: () => void } | undefined;
    const releaseNetworkDiagnostics = retainRendererNetworkDiagnostics(browserSession, {
      webContentsId, origin,
      onPost: event => activePostWindow?.record(event),
    });
    const networkPosts = browserSession?.webRequest
      && typeof webContentsId === "number"
      ? { begin(): BrowserNetworkPostWindow {
        if (activePostWindow) throw new Error("A network send witness is already active on this surface");
        const emitter = new EventEmitter();
        const events: BrowserNetworkPostEvent[] = [];
        let revision = 0, overflowed = false, closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          activePostWindow = undefined;
          emitter.emit("change");
        };
        activePostWindow = { close, record(event) {
          if (closed) return;
          if (events.length === 64) overflowed = true;
          else events.push(event);
          revision++;
          emitter.emit("change");
        } };
        return {
          snapshot: () => ({ revision, events: [...events], overflowed }),
          async waitForChange(previous, signal) {
            if (closed || revision !== previous) return;
            await once(emitter, "change", { ...(signal ? { signal } : {}) });
          },
          close,
        };
      } } : undefined;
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
        observeMainFrameRoute(origin, args[1], args[2]);
      };
      const redirectListener = (...args: unknown[]) => {
        const details = args[1] as { url?: unknown; isMainFrame?: boolean } | undefined;
        if (details?.isMainFrame === false) return;
        observeMainFrameRoute(origin, details?.url);
      };
      emitter.on("did-navigate", navigationListener); listeners.push(["did-navigate", navigationListener]);
      emitter.on("did-start-navigation", resetHttpStatus); listeners.push(["did-start-navigation", resetHttpStatus]);
      emitter.on("did-redirect-navigation", redirectListener); listeners.push(["did-redirect-navigation", redirectListener]);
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
    }, timing, documentLifetime ? pageNavigation : undefined);
    // Navigation completion does not establish that a newly hidden window has a
    // compositor frame. Observe Electron's initial paint before cropped capture.
    let initialPaintPending = Boolean(window.once && window.off && window.isVisible);
    const initialPaintReady = () => { initialPaintPending = false; };
    if (initialPaintPending) window.once!("ready-to-show", initialPaintReady);
    const preview = window.webContents.capturePage
      ? Object.freeze({
          async captureJpeg(lowerViewport = false, signal?: AbortSignal,
            readRegion?: (signal?: AbortSignal) => Promise<BrowserPreviewRegion | undefined>): Promise<Uint8Array> {
            if (closed || window.isDestroyed() || window.webContents.isDestroyed()) {
              throw new Error("Electron browser surface is closed");
            }
            const cropped = lowerViewport || readRegion !== undefined;
            const captureSignal = cropped
              ? AbortSignal.any([documentController.signal, ...(signal ? [signal] : [])]) : signal;
            captureSignal?.throwIfAborted();
            if (cropped && initialPaintPending && window.isVisible?.() === false) {
              await new Promise<void>((resolve, reject) => {
                const cleanup = () => {
                  window.off!("ready-to-show", ready);
                  captureSignal!.removeEventListener("abort", abort);
                };
                const ready = () => { cleanup(); resolve(); };
                const abort = () => { cleanup(); reject(captureSignal!.reason); };
                window.once!("ready-to-show", ready);
                captureSignal!.addEventListener("abort", abort, { once: true });
                if (captureSignal!.aborted) abort();
              });
              captureSignal?.throwIfAborted();
              if (closed || window.isDestroyed() || window.webContents.isDestroyed()) {
                throw new Error("Electron browser surface is closed");
              }
            }
            const region = readRegion ? await readRegion(captureSignal) : undefined;
            if (readRegion && !region) throw new Error("Latest exchange viewport is unavailable");
            captureSignal?.throwIfAborted();
            const image = cropped
              ? await window.webContents.capturePage!(undefined, { stayHidden: true })
              : await window.webContents.capturePage!();
            captureSignal?.throwIfAborted();
            const size = cropped ? image.getSize?.() : undefined;
            if (cropped && (!size?.width || size.height < 2 || !image.crop)) {
              throw new Error("Electron browser preview cannot crop the viewport");
            }
            const height = size ? Math.min(600, Math.ceil(size.height / 2)) : 0;
            let rectangle = size ? { x: 0, y: size.height - height, width: size.width, height } : undefined;
            if (region) {
              const current = await readRegion!(captureSignal);
              captureSignal?.throwIfAborted();
              if (!size || JSON.stringify(region) !== JSON.stringify(current)
                || Math.abs(size.width * region.viewportHeight - size.height * region.viewportWidth)
                  > Math.max(region.viewportWidth, region.viewportHeight)) {
                throw new Error("Latest exchange viewport could not be confirmed");
              }
              const scaleX = size.width / region.viewportWidth, scaleY = size.height / region.viewportHeight;
              const x = Math.ceil(region.x * scaleX), y = Math.ceil(region.y * scaleY);
              rectangle = { x, y, width: Math.floor((region.x + region.width) * scaleX) - x,
                height: Math.floor((region.y + region.height) * scaleY) - y };
              if (rectangle.width <= 0 || rectangle.height <= 0) throw new Error("Latest exchange viewport is empty");
            }
            const bytes = (rectangle ? image.crop!(rectangle) : image).toJPEG(70);
            if (bytes.byteLength > 4 * 1024 * 1024) {
              throw new Error("Electron browser preview exceeded the bounded response size");
            }
            return new Uint8Array(bytes);
          },
        })
      : undefined;
    try {
      if (initialUrl) await browserInput(() => window.loadURL(initialUrl), undefined, timing);
      sessionAuthDiagnostics.refreshStorage();
    } catch (error) {
      window.off?.("ready-to-show", initialPaintReady);
      inspection.dispose();
      detachDiagnostics();
      sessionAuthDiagnostics.release();
      releaseNetworkDiagnostics();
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
        }, signal, timing);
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
      async close() {
        // A previous close can have disposed observers but failed to destroy
        // the owned window. Resume that last physical release on retry.
        if (closed) {
          destroyOwnedWindow();
          return;
        }
        closed = true;
        window.off?.("ready-to-show", initialPaintReady);
        emitter.removeListener?.("page-title-updated", titleChanged);
        labelListeners.clear();
        window.removeListener?.("close", hideOnClose);
        hideListeners.clear();
        documentController.abort(new Error("owned browser document is closed"));
        updateNavigation(false, new Error("Browser surface was closed"));
        recordInspection("release");
        inspection.dispose();
        detachDiagnostics();
        sessionAuthDiagnostics.release();
        activePostWindow?.close();
        releaseNetworkDiagnostics();
        destroyOwnedWindow();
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
        if (capability === BROWSER_NETWORK_POSTS && networkPosts) return networkPosts as T;
        if (capability === BROWSER_READ_ONLY_PREVIEW && preview) return preview as T;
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
