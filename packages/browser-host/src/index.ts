export interface BrowserSurfaceCapability<T> {
  readonly key: symbol;
  readonly name: string;
  /** Type-only anchor for the capability payload. */
  readonly __type?: T;
}

export function createBrowserSurfaceCapability<T>(name: string): BrowserSurfaceCapability<T> {
  if (!name.trim()) throw new Error("browser surface capability name must be non-empty");
  return Object.freeze({ key: Symbol(name), name });
}

export interface BrowserSurfaceLease {
  readonly leaseId: string;
  readonly taskId: string;
  readonly epochId: string;
  navigate(url: string, signal?: AbortSignal): Promise<void>;
  reveal(): Promise<void>;
  hide(): Promise<void>;
  capability<T>(capability: BrowserSurfaceCapability<T>): T | undefined;
}

export interface BrowserPreviewRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly identity: string;
}

export interface BrowserReadOnlyPreview {
  /** Capture the currently rendered surface without revealing, focusing, or sending input to it. */
  captureJpeg(lowerViewport?: boolean, signal?: AbortSignal,
    readRegion?: (signal?: AbortSignal) => Promise<BrowserPreviewRegion | undefined>): Promise<Uint8Array>;
}

export const BROWSER_READ_ONLY_PREVIEW = createBrowserSurfaceCapability<BrowserReadOnlyPreview>(
  "browser-read-only-preview",
);

export const BROWSER_INSPECTION_INPUT = createBrowserSurfaceCapability<{
  setInteractive(interactive: boolean): void;
}>("browser-inspection-input");

/** A short, lease-local focus preparation for a serialized input operation.
 * Implementations may prepare a hidden renderer without showing its window. */
export const BROWSER_INPUT_PREPARATION = createBrowserSurfaceCapability<{
  acquire(): Promise<() => Promise<void>>;
}>("browser-input-preparation");

/** Host evidence only: unowned mutating input invalidates an operation's causal receipt.
 * Missing support is unknown, never equivalent to an unchanged input boundary.
 */
export const BROWSER_INPUT_OWNERSHIP = createBrowserSurfaceCapability<{
  current(): { readonly revision: number; readonly available: boolean; readonly signal: AbortSignal };
  /** Optional post-acceptance fence. Proven viewing gestures preserve it; unknown input does not. */
  observationCurrent?(): { readonly revision: number; readonly available: boolean; readonly pending: boolean };
  /** Explicit human Stop on this surface, not ordinary viewing or consent. */
  manualStopCurrent?(): AbortSignal;
}>("browser-input-ownership");

/** A user closing this exact browser window, not a document/navigation or
 * task-completion signal. Only an optional account-management owner uses it. */
export const BROWSER_USER_HIDE = createBrowserSurfaceCapability<{
  onUserHide(observer: () => void): () => void;
}>("browser-user-hide");

/** A snapshot of one main-frame document lifetime, independent of the surface/window lease. */
export interface BrowserDocumentLifetime {
  current(): { readonly generation: number; readonly signal: AbortSignal };
}

export const BROWSER_DOCUMENT_LIFETIME = createBrowserSurfaceCapability<BrowserDocumentLifetime>(
  "browser-document-lifetime",
);

/** Last committed main-frame HTTP response, reset on a new navigation. */
export const BROWSER_MAIN_FRAME_HTTP_STATUS = createBrowserSurfaceCapability<{
  current(): { readonly url: string; readonly status: number } | undefined;
}>("browser-main-frame-http-status");

/** Transport metadata already observed by the host's passive webRequest listener.
 * No URL, headers, body, cookies or request payload cross this capability. */
export interface BrowserNetworkPostEvent {
  readonly requestId: number;
  readonly stage: "sent" | "response";
  readonly timestampMs: number;
  /** Strict ChatGPT conversation-submission endpoint, not title/other API POSTs. */
  readonly conversationPost: boolean;
  /** In-place turn adjustment, distinct from starting a new answer stream. */
  readonly steeringPost?: true;
  readonly streamCandidate: boolean;
  readonly httpStatus?: number;
}

export interface BrowserNetworkPostWindow {
  snapshot(): { readonly revision: number; readonly events: readonly BrowserNetworkPostEvent[]; readonly overflowed: boolean };
  waitForChange(revision: number, signal?: AbortSignal): Promise<void>;
  close(): void;
}

export const BROWSER_NETWORK_POSTS = createBrowserSurfaceCapability<{
  begin(): BrowserNetworkPostWindow;
}>("browser-network-posts");

export interface BrowserHost {
  /** All surfaces owned by this profile host, including non-task operations. */
  readonly activeSurfaceCount?: number;
  /** Existing lease ownership only; no page observation or cleanup authority. */
  surfaceOwnership?(id: string): { readonly taskId: string; readonly closing: boolean } | undefined;
  /** The retained-task owner may reclaim settled leases on demand before a new reservation. */
  setCapacityReclaimer?(reclaim: (() => Promise<void>) | undefined): void;
  acquire(input: { taskId: string; epochId: string }): Promise<BrowserSurfaceLease>;
  release(leaseId: string): Promise<void>;
  close(): Promise<void>;
}

export * from "./controlled";
export * from "./page-automation";
export * from "./page-transition";
export * from "./diagnostics";

export * from "./profile";

export * from "./composer-draft";
export * from "./input-wait-budget";
