export class BrowserPointerTargetChangedError extends Error {
  constructor() { super("Browser pointer target changed before dispatch"); this.name = "BrowserPointerTargetChangedError"; }
}

import { createBrowserSurfaceCapability } from "./index";
import type { BrowserPageInspection, BrowserPageTransitionOptions } from "./page-transition";

/**
 * Product-neutral page execution seam for an owned browser surface.
 * `functionSource` is trusted ChatGPT Tela code that evaluates to a unary function; implementations invoke
 * it with `argument` inside the page. DOM selectors and product semantics stay in provider packages.
 */
export interface BrowserPageAutomation {
  evaluate<Argument, Result>(
    functionSource: string,
    argument: Argument,
    signal?: AbortSignal,
    /** Required for renderer actions including focus, scroll, edits and activation. */
    effect?: "input" | "click",
  ): Promise<Result>;

  /** Moves the trusted pointer without pressing, for controls a page reveals on hover. */
  pointerMove(point: { readonly x: number; readonly y: number }, signal?: AbortSignal): Promise<void>;

  /**
   * Send one real primary-button pointer click at viewport CSS-pixel coordinates.
   * Product adapters use this only after proving an exact semantic target in-page, and callers
   * must never retry this consequential input automatically after an error or abort.
   */
  pointerClick(point: { readonly x: number; readonly y: number }, signal?: AbortSignal,
    revalidate?: () => Promise<boolean>): Promise<void>;

  /**
   * Type text into the currently focused editable surface through trusted browser keyboard input.
   * Product adapters use this for UI that reacts to real typing (for example mention/autocomplete menus).
   */
  typeFocusedEditable(text: string, signal?: AbortSignal): Promise<void>;

  /**
   * Insert plain text into the currently focused editable surface (contenteditable or textarea/input)
   * at once without per-character keyboard typing limits. Fails if the active element is not editable
   * or rejects text insertion; callers must not retry automatically.
   */
  insertFocusedText(text: string, signal?: AbortSignal): Promise<void>;

  /** Send one trusted non-text keyboard key. When supplied, revalidate the
   * focused target after input pacing, immediately before dispatch. */
  pressKey(keyCode: string, signal?: AbortSignal, revalidate?: () => Promise<boolean>): Promise<void>;

  /** Optional trusted primary-accelerator shortcut. Currently only K is
   * authorized for an owned browser's official Search UI (Cmd+K / Ctrl+K).
   * It must be sent only once; do not retry an uncertain UI transition.
   */
  pressPrimaryShortcut?(keyCode: "k", signal?: AbortSignal): Promise<void>;

  /**
   * Clear the currently focused editable surface through trusted browser keyboard input.
   * Implementations map the primary modifier to Command on macOS and Control elsewhere.
   */
  clearFocusedEditable(signal?: AbortSignal): Promise<void>;

  /**
   * Install memory-backed files on one exact native file input without creating temporary files.
   * Product adapters remain responsible for choosing/proving the semantic input and for observing
   * that the site accepted the resulting attachments before any Send action.
   */
  setFileInputFiles?(
    selector: string,
    files: readonly BrowserMemoryFile[],
    signal?: AbortSignal,
  ): Promise<void>;

  /**
   * Activate one exact trusted UI target while intercepting the native file chooser, then install
   * memory-backed files on the exact file input that opened that chooser. Implementations must
   * suppress the OS dialog, must not persist temporary files, and must fail closed if no unique
   * chooser/input boundary is observed.
   */
  setFileChooserFiles?(
    triggerPoint: { readonly x: number; readonly y: number },
    files: readonly BrowserMemoryFile[],
    signal?: AbortSignal,
  ): Promise<void>;

  /** Monotonic renderer-local DOM and presentation-event revision. Reading initializes the event source. */
  mutationRevision(signal?: AbortSignal): Promise<number>;

  /**
   * Resolve when a DOM mutation or relevant presentation event advances the revision.
   * Implementations must perform the revision check and event wait atomically in the renderer so a
   * change between caller observation and waiter registration cannot be lost.
   */
  waitForDomMutation(afterRevision: number, signal?: AbortSignal): Promise<number>;

  /** Read-only inspection across a UI-triggered document transition. The host
   * supplies navigation events and a fresh document-local mutation clock. */
  waitForReadOnlyTransition?<T>(inspect: BrowserPageInspection<T>, options: BrowserPageTransitionOptions,
    signal: AbortSignal): Promise<T>;
}

export interface BrowserMemoryFile {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export const BROWSER_PAGE_AUTOMATION = createBrowserSurfaceCapability<BrowserPageAutomation>(
  "chatgpt-tela.browser.page-automation.v1",
);
