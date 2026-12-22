import { randomBytes } from "node:crypto";
import { BrowserPointerTargetChangedError, observePageTransition, type BrowserMemoryFile, type BrowserPageAutomation,
  type BrowserPageInspection, type BrowserPageNavigation, type BrowserPageTransitionOptions } from "@tela/browser-host";
import { browserInput, CHARACTER_DELAY_RANGE_MS, HOLD_DELAY_RANGE_MS, pauseForRange, type InputTiming } from "./input-pacing";

export interface ElectronWebContentsLike {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  readonly mainFrame?: { executeJavaScript(code: string, userGesture?: boolean): Promise<unknown> };
  isLoadingMainFrame?(): boolean;
  stop?(): void;
  sendInputEvent?(event:
    | {
        readonly type: "mouseMove" | "mouseDown" | "mouseUp";
        readonly x: number;
        readonly y: number;
        readonly button?: "left";
        readonly clickCount?: number;
      }
    | {
        readonly type: "keyDown" | "keyUp" | "char";
        readonly keyCode: string;
        readonly modifiers?: readonly string[];
      }): void;
  debugger?: {
    attach(protocolVersion?: string): void;
    detach(): void;
    isAttached(): boolean;
    sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<unknown>;
    on(event: "message", listener: (event: unknown, method: string, params: Record<string, unknown>) => void): void;
    removeListener(event: "message", listener: (event: unknown, method: string, params: Record<string, unknown>) => void): void;
  };
  isDestroyed(): boolean;
}

type NativeInput = Parameters<NonNullable<ElectronWebContentsLike["sendInputEvent"]>>[0];

/** Prepare the exact WebContents target for trusted automated input, regardless
 * of OS window focus. The profile input gate owns this short DevTools scope;
 * passive observation never changes renderer focus or window visibility. */
export async function prepareOwnedInput(contents: ElectronWebContentsLike): Promise<() => Promise<void>> {
  const debuggerClient = contents.debugger;
  if (!debuggerClient) throw Error("Hidden browser surface has no renderer input channel");
  if (debuggerClient.isAttached()) throw Error("Hidden browser renderer already has a DevTools input owner");
  debuggerClient.attach("1.3");
  try { await debuggerClient.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true }); }
  catch (error) { if (debuggerClient.isAttached()) debuggerClient.detach(); throw error; }
  return async () => {
    if (contents.isDestroyed() || !debuggerClient.isAttached()) return;
    try { await debuggerClient.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false }); }
    finally { if (debuggerClient.isAttached()) debuggerClient.detach(); }
  };
}

/** Dispatch trusted browser input to the exact renderer, not global OS focus. */
export async function dispatchOwnedInput(contents: ElectronWebContentsLike, input: NativeInput): Promise<void> {
  const debuggerClient = contents.debugger;
  if (!debuggerClient?.isAttached()) throw Error("Hidden browser input was not prepared");
  if ("x" in input) {
    const type = input.type === "mouseDown" ? "mousePressed" : input.type === "mouseUp" ? "mouseReleased" : "mouseMoved";
    await debuggerClient.sendCommand("Input.dispatchMouseEvent", {
      type, x: input.x, y: input.y, button: input.button ?? "none", buttons: input.type === "mouseDown" ? 1 : 0,
      ...(input.clickCount === undefined ? {} : { clickCount: input.clickCount }),
    });
    return;
  }
  const special: Record<string, [string, number]> = {
    enter: ["Enter", 13], escape: ["Escape", 27], backspace: ["Backspace", 8], tab: ["Tab", 9],
    arrowleft: ["ArrowLeft", 37], arrowup: ["ArrowUp", 38], arrowright: ["ArrowRight", 39], arrowdown: ["ArrowDown", 40],
  };
  const mapped = special[input.keyCode.toLowerCase()];
  const key = mapped?.[0] ?? input.keyCode;
  // Character codes are not virtual key codes: e.g. "(" is VK_DOWN (40).
  // Keep the trusted key/char sequence, but let char carry punctuation.
  const windowsVirtualKeyCode = mapped?.[1] ?? (/^[a-z0-9 ]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0);
  const modifiers = (input.modifiers ?? []).reduce((mask, m) => mask | ({ alt: 1, control: 2, meta: 4, shift: 8 }[m] ?? 0), 0);
  await debuggerClient.sendCommand("Input.dispatchKeyEvent", {
    type: input.type === "keyDown" ? "rawKeyDown" : input.type, key, windowsVirtualKeyCode, modifiers,
    ...(input.type === "char" ? { text: key, unmodifiedText: key } : {}),
    ...(mapped || /^[a-z]$/i.test(key) ? { code: mapped?.[0] ?? "Key" + key.toUpperCase() } : {}),
    // Chromium's hidden input channel does not run the native macOS
    // Select All accelerator. Preserve the explicit editing command.
    ...(input.type === "keyDown" && key.toLowerCase() === "a"
      && (modifiers === 2 || modifiers === 4) ? { commands: ["selectAll"] } : {}),
  });
}

const MUTATION_CLOCK_KEY = "__chatgpt_tela_dom_mutation_clock_v1__";
const MAX_MEMORY_FILE_BYTES = 20 * 1024 * 1024;
const MAX_MEMORY_FILE_COUNT = 10;

const SET_FILE_INPUT_FILES = String.raw`function (argument) {
  const marker = "chatgpt-tela-memory-file-input-v1"; void marker;
  const inputs = [...document.querySelectorAll(argument.selector)]
    .filter(element => element instanceof HTMLInputElement && element.type === "file");
  if (inputs.length !== 1) throw new Error("browser memory file input is not uniquely addressable");
  if (typeof DataTransfer !== "function" || typeof File !== "function") {
    throw new Error("browser does not expose memory-backed file primitives");
  }
  const transfer = new DataTransfer();
  for (const item of argument.files) {
    const binary = atob(item.base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    // Match Playwright's proven in-memory FilePayload semantics: omit lastModified when the
    // caller did not supply one, allowing the browser's normal File default rather than forcing
    // an epoch timestamp that application upload validation may reject.
    transfer.items.add(new File([bytes], item.name, { type: item.mimeType }));
  }
  const input = inputs[0];
  input.files = transfer.files;
  // Prove the exact in-memory assignment before notifying the page. ChatGPT may synchronously
  // consume and clear the native file input from its input/change handlers, so reading
  // input.files after dispatch would create a false negative even when upload staging began.
  // Product semantics prove actual site acceptance separately from the visible attachment UI.
  const assigned = {
    count: input.files?.length ?? 0,
    names: input.files ? [...input.files].map(file => file.name) : [],
  };
  input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return assigned;
}`;

const SET_EXACT_FILE_CHOOSER_INPUT_FILES = String.raw`function (argument) {
  const marker = "chatgpt-tela-memory-file-chooser-v1"; void marker;
  if (!(this instanceof HTMLInputElement) || this.type !== "file") {
    throw new Error("intercepted browser file chooser is not owned by a file input");
  }
  if (typeof DataTransfer !== "function" || typeof File !== "function") {
    throw new Error("browser does not expose memory-backed file primitives");
  }
  const transfer = new DataTransfer();
  for (const item of argument.files) {
    const binary = atob(item.base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    transfer.items.add(new File([bytes], item.name, { type: item.mimeType }));
  }
  this.files = transfer.files;
  const assigned = {
    count: this.files?.length ?? 0,
    names: this.files ? [...this.files].map(file => file.name) : [],
  };
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return assigned;
}`;

const INSERT_FOCUSED_TEXT = String.raw`function (argument) {
  const marker = "chatgpt-tela-focused-insert-text-v1"; void marker;
  let active = document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  const isTextInput = typeof HTMLInputElement === "function"
    && active instanceof HTMLInputElement
    && !active.disabled
    && !active.readOnly
    && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(active.type);
  const isTextArea = typeof HTMLTextAreaElement === "function"
    && active instanceof HTMLTextAreaElement
    && !active.disabled
    && !active.readOnly;
  const contentEditableAttr = active && typeof active.getAttribute === "function"
    ? active.getAttribute("contenteditable")
    : null;
  const isContentEditable = Boolean(active)
    && (active.isContentEditable === true
      || contentEditableAttr === ""
      || contentEditableAttr === "true"
      || contentEditableAttr === "plaintext-only");
  if (!isTextArea && !isTextInput && !isContentEditable) {
    throw new Error("focused browser element is not editable");
  }
  if (typeof document.execCommand !== "function" || !document.execCommand("insertText", false, argument.text)) {
    throw new Error("focused browser editable rejected plain-text insertion");
  }
}`;

function abortError(): DOMException {
  return new DOMException("browser page operation aborted", "AbortError");
}

function assertActive(webContents: ElectronWebContentsLike): void {
  if (webContents.isDestroyed()) throw new Error("Electron WebContents is destroyed");
}

function argumentExpression(value: unknown): string {
  if (value === undefined) return "undefined";
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error("browser page evaluate argument must be JSON-serializable", { cause: error });
  }
  if (serialized === undefined) {
    throw new Error("browser page evaluate argument must be JSON-serializable");
  }
  return `JSON.parse(${JSON.stringify(serialized)})`;
}

function withAbort<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort?.();
      reject(abortError());
    };
    signal.addEventListener("abort", abort, { once: true });
    operation.then(
      value => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function validateFiles(files: readonly BrowserMemoryFile[]): readonly {
  readonly name: string;
  readonly mimeType: string;
  readonly base64: string;
}[] {
  if (files.length < 1 || files.length > MAX_MEMORY_FILE_COUNT) {
    throw new Error("browser memory file count is invalid");
  }
  let totalBytes = 0;
  return Object.freeze(files.map(file => {
    if (!file.name || file.name.length > 240 || /[\\/\u0000\r\n]/.test(file.name)) {
      throw new Error("browser memory file name is invalid");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,126}\/[A-Za-z0-9][A-Za-z0-9.+_-]{0,126}$/.test(file.mimeType)) {
      throw new Error("browser memory file MIME type is invalid");
    }
    if (!(file.bytes instanceof Uint8Array) || file.bytes.byteLength < 1 || file.bytes.byteLength > MAX_MEMORY_FILE_BYTES) {
      throw new Error("browser memory file size is invalid");
    }
    totalBytes += file.bytes.byteLength;
    if (totalBytes > MAX_MEMORY_FILE_BYTES) throw new Error("browser memory file payload is too large");
    return Object.freeze({
      name: file.name,
      mimeType: file.mimeType,
      base64: Buffer.from(file.bytes).toString("base64"),
    });
  }));
}

function assertFileReadback(
  result: unknown,
  files: readonly BrowserMemoryFile[],
): void {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("browser memory file input did not return a structured readback");
  }
  const item = result as { count?: unknown; names?: unknown };
  if (item.count !== files.length
    || !Array.isArray(item.names)
    || item.names.length !== files.length
    || item.names.some((name, index) => name !== files[index]?.name)) {
    throw new Error("browser memory file input readback did not match the requested files");
  }
}

function mutationClockBootstrap(): string {
  const key = JSON.stringify(MUTATION_CLOCK_KEY);
  return String.raw`(() => {
    const key = ${key};
    let state = globalThis[key];
    if (!state) {
      let revision = 0;
      const waiters = new Map();
      const notify = () => {
        revision += 1;
        const ready = [...waiters.values()];
        waiters.clear();
        for (const resolve of ready) resolve(revision);
      };
      const observer = new MutationObserver(notify);
      document.addEventListener('chatgpt-tela-inspection-settled', notify);
      document.addEventListener('visibilitychange', notify);
      globalThis.addEventListener('focus', notify);
      globalThis.addEventListener('pageshow', notify);
      globalThis.addEventListener('resize', notify);
      document.addEventListener('scrollend', notify, true);
      document.addEventListener('transitionend', notify, true);
      document.addEventListener('animationend', notify, true);
      observer.observe(document.documentElement || document, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      state = {
        get revision() { return revision; },
        wait(afterRevision, id) {
          // A replaced document restarts this clock: any other revision is news.
          if (revision !== afterRevision) return Promise.resolve(revision);
          return new Promise(resolve => waiters.set(id, resolve));
        },
        cancel(id) {
          const resolve = waiters.get(id);
          if (!resolve) return false;
          waiters.delete(id);
          resolve(revision);
          return true;
        },
      };
      Object.defineProperty(globalThis, key, {
        value: state,
        configurable: false,
        enumerable: false,
        writable: false,
      });
    }
    return state;
  })()`;
}

// Providers without a semantic recheck must still hit the same visible node
// after waiting. Keep only one weak reference in the current document.
const POINTER_HIT = String.raw`({ x, y, token, recheck }) => {
  const hit = document.elementFromPoint(x, y);
  if (!hit || !hit.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    || hit.closest(":disabled,[aria-disabled=true],[inert]")) return false;
  const key = Symbol.for("tela.pointerHit");
  if (recheck) {
    const prior = document[key];
    return prior?.token === token && prior.node.deref() === hit && prior.url === location.href;
  }
  document[key] = { token, node: new WeakRef(hit), url: location.href };
  return true;
}`;

/**
 * Electron implementation of ChatGPT Tela's generic page-automation capability.
 *
 * DOM mutations and presentation events share one renderer-local monotonic revision.
 * The check and waiter registration run in one renderer task, with no polling or lost wakeup.
 */
export class ElectronWebContentsPageAutomation implements BrowserPageAutomation {
  constructor(readonly webContents: ElectronWebContentsLike, readonly dispatchInput?: (input: NativeInput) => void | Promise<void>,
    private readonly timing: InputTiming = {}, private readonly navigation?: BrowserPageNavigation) {}

  // A committed, DOM-ready document is observable even if a subresource is
  // still loading. WebContents.executeJavaScript waits for did-stop-loading.
  // Use the frame API only for this explicitly read-only transition observer;
  // consequential evaluate/input operations retain their existing semantics.
  waitForReadOnlyTransition<T>(inspect: BrowserPageInspection<T>, options: BrowserPageTransitionOptions,
    signal: AbortSignal): Promise<T> {
    const execute = (code: string) => {
      const frame = this.webContents.mainFrame;
      return frame ? frame.executeJavaScript(code, false) : this.webContents.executeJavaScript(code, false);
    };
    return observePageTransition({
      evaluate: <A, R>(source: string, argument: A, owner?: AbortSignal) => this.evaluateWith<A, R>(source, argument, owner, execute),
      mutationRevision: owner => this.mutationRevisionWith(owner, execute),
      waitForDomMutation: (revision, owner) => this.waitForDomMutationWith(revision, owner, execute),
    }, inspect, options, signal, this.navigation);
  }

  async evaluate<Argument, Result>(
    functionSource: string,
    argument: Argument,
    signal?: AbortSignal,
    effect?: "input" | "click",
  ): Promise<Result> {
    if (effect) {
      // executeJavaScript cannot be interrupted. Keep ownership until it settles.
      return browserInput(() => this.evaluateWith<Argument, Result>(functionSource, argument, undefined,
        code => this.webContents.executeJavaScript(code, false)), signal, this.timing, effect);
    }
    return this.evaluateWith(functionSource, argument, signal, code => this.webContents.executeJavaScript(code, false));
  }

  private async evaluateWith<Argument, Result>(functionSource: string, argument: Argument,
    signal: AbortSignal | undefined, execute: (code: string) => Promise<unknown>): Promise<Result> {
    if (!functionSource.trim()) throw new Error("browser page function source must be non-empty");
    assertActive(this.webContents);
    if (signal?.aborted) throw abortError();
    const code = `Promise.resolve((${functionSource})(${argumentExpression(argument)}))`;
    // Electron cannot cancel an executeJavaScript call that is already inside the renderer. ChatGPT Tela's
    // consequential Web actions are nevertheless never retried automatically after an abort/error.
    return withAbort(execute(code) as Promise<Result>, signal);
  }

  async pointerMove(point: { readonly x: number; readonly y: number }, signal?: AbortSignal): Promise<void> {
    await browserInput(async () => {
      assertActive(this.webContents);
      const sendInputEvent = this.dispatchInput ?? this.webContents.sendInputEvent?.bind(this.webContents);
      if (!sendInputEvent) throw new Error("Electron WebContents does not expose trusted pointer input");
      await sendInputEvent({ type: "mouseMove", x: Math.round(point.x), y: Math.round(point.y) });
    }, signal, this.timing);
  }

  async pointerClick(
    point: { readonly x: number; readonly y: number },
    signal?: AbortSignal,
    revalidate?: () => Promise<boolean>,
  ): Promise<void> {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0) {
      throw new Error("browser pointer coordinates must be finite non-negative numbers");
    }
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    const token = randomBytes(12).toString("hex");
    const hit = (recheck: boolean) => this.evaluate<unknown, boolean>(POINTER_HIT, { x, y, token, recheck }, signal);
    if (!revalidate && !await hit(false)) throw new BrowserPointerTargetChangedError();
    await browserInput(async () => {
      assertActive(this.webContents);
      if (signal?.aborted) throw abortError();
      const sendInputEvent = this.dispatchInput ?? this.webContents.sendInputEvent?.bind(this.webContents);
      if (!sendInputEvent) {
        throw new Error("Electron WebContents does not expose trusted pointer input");
      }
      if (!await (revalidate ? revalidate() : hit(true))) throw new BrowserPointerTargetChangedError();
      if (signal?.aborted) throw abortError();
      assertActive(this.webContents);
      await sendInputEvent({ type: "mouseMove", x, y });
      await sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      try {
        await pauseForRange(HOLD_DELAY_RANGE_MS, this.timing, signal);
      } finally {
        if (!this.webContents.isDestroyed()) await sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      }
    }, signal, this.timing, "click");
  }

  async clearFocusedEditable(signal?: AbortSignal): Promise<void> {
    await this.keyStroke("A", signal, true);
    await this.pressKey("Backspace", signal);
  }

  async setFileInputFiles(
    selector: string,
    files: readonly BrowserMemoryFile[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (!selector.trim() || selector.length > 2_048 || selector.includes("\u0000")) {
      throw new Error("browser memory file selector is invalid");
    }
    const serialized = validateFiles(files);
    const result = await this.evaluate<
      { readonly selector: string; readonly files: readonly { name: string; mimeType: string; base64: string }[] },
      { readonly count: number; readonly names: readonly string[] }
    >(SET_FILE_INPUT_FILES, { selector, files: serialized }, signal, "input");
    assertFileReadback(result, files);
  }

  async setFileChooserFiles(
    triggerPoint: { readonly x: number; readonly y: number },
    files: readonly BrowserMemoryFile[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (!Number.isFinite(triggerPoint.x) || !Number.isFinite(triggerPoint.y)
      || triggerPoint.x < 0 || triggerPoint.y < 0) {
      throw new Error("browser file chooser trigger coordinates must be finite non-negative numbers");
    }
    const serialized = validateFiles(files);
    assertActive(this.webContents);
    if (signal?.aborted) throw abortError();
    const debuggerClient = this.webContents.debugger;
    if (!debuggerClient) throw new Error("Electron WebContents does not expose DevTools file chooser interception");

    let attachedHere = false;
    if (!debuggerClient.isAttached()) {
      try {
        debuggerClient.attach("1.3");
        attachedHere = true;
      } catch (error) {
        throw new Error("Electron could not attach a DevTools file chooser interceptor", { cause: error });
      }
    }

    type Chooser = { readonly backendNodeId: number; readonly mode: string };
    let listener: ((event: unknown, method: string, params: Record<string, unknown>) => void) | undefined;
    let resolveChooser!: (value: Chooser) => void;
    let rejectChooser!: (error: unknown) => void;
    const chooser = new Promise<Chooser>((resolve, reject) => {
      resolveChooser = resolve;
      rejectChooser = reject;
    });
    // A chooser event may arrive before the trusted click promise settles.
    // Attach a rejection handler immediately; the awaited result still carries the error.
    void chooser.catch(() => {});
    listener = (_event, method, params) => {
      if (method !== "Page.fileChooserOpened") return;
      const backendNodeId = params.backendNodeId;
      const mode = params.mode;
      if (!Number.isSafeInteger(backendNodeId) || (backendNodeId as number) < 1 || typeof mode !== "string") {
        rejectChooser(new Error("intercepted browser file chooser event is invalid"));
        return;
      }
      resolveChooser({ backendNodeId: backendNodeId as number, mode });
    };
    debuggerClient.on("message", listener);

    try {
      await debuggerClient.sendCommand("Page.enable", { enableFileChooserOpenedEvent: true });
      await debuggerClient.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
      await this.pointerClick(triggerPoint, signal);

      const opened = await withAbort(chooser, signal);
      if (files.length > 1 && opened.mode !== "selectMultiple") {
        throw new Error("ChatGPT file chooser does not allow the requested multiple files");
      }
      const resolved = await debuggerClient.sendCommand("DOM.resolveNode", {
        backendNodeId: opened.backendNodeId,
        objectGroup: "chatgpt-tela-file-chooser",
      }) as { object?: { objectId?: unknown } };
      const objectId = resolved.object?.objectId;
      if (typeof objectId !== "string" || !objectId) {
        throw new Error("intercepted browser file chooser input could not be resolved");
      }
      const call = await browserInput(() => debuggerClient.sendCommand("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: SET_EXACT_FILE_CHOOSER_INPUT_FILES,
        arguments: [{ value: { files: serialized } }],
        returnByValue: true,
        awaitPromise: true,
      }), signal, this.timing) as { result?: { value?: unknown }; exceptionDetails?: unknown };
      if (call.exceptionDetails) {
        throw new Error("memory-backed file chooser injection failed inside the renderer");
      }
      assertFileReadback(call.result?.value, files);
    } finally {
      if (listener) debuggerClient.removeListener("message", listener);
      await debuggerClient.sendCommand("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
      await debuggerClient.sendCommand("Runtime.releaseObjectGroup", { objectGroup: "chatgpt-tela-file-chooser" }).catch(() => {});
      if (attachedHere && debuggerClient.isAttached()) {
        try { debuggerClient.detach(); } catch { /* best effort after exact operation */ }
      }
    }
  }

  async typeFocusedEditable(text: string, signal?: AbortSignal): Promise<void> {
    if (!text || text.length > 512 || /[\u0000\r\n]/.test(text)) {
      throw new Error("trusted browser typing requires 1-512 visible single-line characters");
    }
    await browserInput(async () => {
      assertActive(this.webContents);
      if (signal?.aborted) throw abortError();
      const sendInputEvent = this.dispatchInput ?? this.webContents.sendInputEvent?.bind(this.webContents);
      if (!sendInputEvent) {
        throw new Error("Electron WebContents does not expose trusted keyboard input");
      }
      for (const character of text) {
        if (signal?.aborted) throw abortError();
        await pauseForRange(CHARACTER_DELAY_RANGE_MS, this.timing, signal);
        if (signal?.aborted) throw abortError();
        try {
          await sendInputEvent({ type: "keyDown", keyCode: character });
          try {
            await sendInputEvent({ type: "char", keyCode: character });
            await pauseForRange(HOLD_DELAY_RANGE_MS, this.timing, signal);
          } finally {
            if (!this.webContents.isDestroyed()) await sendInputEvent({ type: "keyUp", keyCode: character });
          }
        } finally {
          // A partial character still needs its trailing interval on abort.
          await pauseForRange(CHARACTER_DELAY_RANGE_MS, this.timing);
        }
      }
    }, signal, this.timing);
  }

  async insertFocusedText(text: string, signal?: AbortSignal): Promise<void> {
    if (!text || text.includes("\u0000")) {
      throw new Error("browser focused text insertion requires non-empty text without NUL characters");
    }
    await this.evaluate<{ readonly text: string }, void>(INSERT_FOCUSED_TEXT, { text }, signal, "input");
  }

  async pressKey(keyCode: string, signal?: AbortSignal, revalidate?: () => Promise<boolean>): Promise<void> {
    if (!/^[A-Za-z0-9@ _+\-]{1,32}$/.test(keyCode)
      && !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Enter", "Escape", "Tab", "Backspace"].includes(keyCode)) {
      throw new Error("trusted browser key is invalid");
    }
    await this.keyStroke(keyCode, signal, false, revalidate);
  }

  async pressPrimaryShortcut(keyCode: "k", signal?: AbortSignal): Promise<void> {
    if (keyCode !== "k") throw new Error("unsupported owned-browser primary shortcut");
    await this.keyStroke("K", signal, true);
  }

  private async keyStroke(keyCode: string, signal?: AbortSignal, primary = false, revalidate?: () => Promise<boolean>): Promise<void> {
    await browserInput(async () => {
      assertActive(this.webContents);
      const sendInputEvent = this.dispatchInput ?? this.webContents.sendInputEvent?.bind(this.webContents);
      if (!sendInputEvent) throw new Error("Electron WebContents does not expose trusted keyboard input");
      if (revalidate && !await revalidate()) throw Error("keyboard_target_changed");
      signal?.throwIfAborted();
      assertActive(this.webContents);
      const modifier = process.platform === "darwin" ? "meta" : "control";
      const key = primary ? { keyCode, modifiers: [modifier] } : { keyCode };
      await sendInputEvent({ type: "keyDown", ...key });
      try {
        await pauseForRange(HOLD_DELAY_RANGE_MS, this.timing, signal);
      } finally {
        if (!this.webContents.isDestroyed()) await sendInputEvent({ type: "keyUp", ...key });
      }
    }, signal, this.timing);
  }

  async mutationRevision(signal?: AbortSignal): Promise<number> {
    return this.mutationRevisionWith(signal, code => this.webContents.executeJavaScript(code, false));
  }

  private async mutationRevisionWith(signal: AbortSignal | undefined, execute: (code: string) => Promise<unknown>): Promise<number> {
    assertActive(this.webContents);
    if (signal?.aborted) throw abortError();
    const code = `(() => { const state = ${mutationClockBootstrap()}; return state.revision; })()`;
    const revision = await withAbort(
      execute(code),
      signal,
    );
    if (!Number.isSafeInteger(revision) || (revision as number) < 0) {
      throw new Error("Electron DOM mutation clock returned an invalid revision");
    }
    return revision as number;
  }

  async waitForDomMutation(afterRevision: number, signal?: AbortSignal): Promise<number> {
    return this.waitForDomMutationWith(afterRevision, signal, code => this.webContents.executeJavaScript(code, false));
  }

  private async waitForDomMutationWith(afterRevision: number, signal: AbortSignal | undefined,
    execute: (code: string) => Promise<unknown>): Promise<number> {
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) {
      throw new Error("DOM mutation afterRevision must be a non-negative safe integer");
    }
    assertActive(this.webContents);
    if (signal?.aborted) throw abortError();
    const waitId = `wait_${randomBytes(18).toString("base64url")}`;
    const waitIdLiteral = JSON.stringify(waitId);
    const code = `(() => { const state = ${mutationClockBootstrap()}; return state.wait(${afterRevision}, ${waitIdLiteral}); })()`;
    const cleanup = () => {
      if (this.webContents.isDestroyed()) return;
      const cleanupCode = `(() => { const state = globalThis[${JSON.stringify(MUTATION_CLOCK_KEY)}]; return state ? state.cancel(${waitIdLiteral}) : false; })()`;
      try { void execute(cleanupCode).catch(() => {}); } catch { /* The old renderer may already be gone. */ }
    };
    const revision = await withAbort(
      execute(code),
      signal,
      cleanup,
    );
    if (!Number.isSafeInteger(revision) || (revision as number) < 0) {
      throw new Error("Electron DOM mutation wait returned an invalid revision");
    }
    return revision as number;
  }
}
