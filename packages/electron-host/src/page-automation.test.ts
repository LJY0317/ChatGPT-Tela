import { describe, expect, test } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { browserInput, CHARACTER_DELAY_RANGE_MS, CLICK_DELAY_RANGE_MS, HOLD_DELAY_RANGE_MS, INPUT_DELAY_RANGE_MS } from "./input-pacing";
import { dispatchOwnedInput, ElectronWebContentsPageAutomation, type ElectronWebContentsLike } from "./page-automation";

const instant = { wait: async () => {} };

class FakeWebContents implements ElectronWebContentsLike {
  destroyed = false;
  revision = 3;
  readonly calls: string[] = [];
  readonly inputEvents: Array<
    | {
        type: "mouseMove" | "mouseDown" | "mouseUp";
        x: number;
        y: number;
        button?: "left";
        clickCount?: number;
      }
    | {
        type: "keyDown" | "keyUp" | "char";
        keyCode: string;
        modifiers?: readonly string[];
      }
  > = [];
  pendingWait: { resolve: (value: number) => void } | undefined;
  readonly debuggerCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  debuggerMessageListener:
    | ((event: unknown, method: string, params: Record<string, unknown>) => void)
    | undefined;
  debuggerAttached = false;
  debuggerInterceptFileChooser = false;
  readonly debugger = {
    attach: (_protocolVersion?: string) => { this.debuggerAttached = true; },
    detach: () => { this.debuggerAttached = false; },
    isAttached: () => this.debuggerAttached,
    sendCommand: async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
      this.debuggerCalls.push({ method, ...(params ? { params } : {}) });
      if (method === "Page.setInterceptFileChooserDialog") {
        this.debuggerInterceptFileChooser = params?.enabled === true;
        return {};
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "file-input-object" } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { count: 1, names: ["context.txt"] } } };
      }
      return {};
    },
    on: (_event: "message", listener: (event: unknown, method: string, params: Record<string, unknown>) => void) => {
      this.debuggerMessageListener = listener;
    },
    removeListener: (_event: "message", listener: (event: unknown, method: string, params: Record<string, unknown>) => void) => {
      if (this.debuggerMessageListener === listener) this.debuggerMessageListener = undefined;
    },
  };

  isDestroyed(): boolean {
    return this.destroyed;
  }

  executeJavaScript(code: string): Promise<unknown> {
    this.calls.push(code);
    if (code.includes("tela.pointerHit")) return Promise.resolve(true);
    if (code.includes("chatgpt-tela-memory-file-input-v1")) {
      return Promise.resolve({ count: 1, names: ["context.txt"] });
    }
    if (code.includes("return state.revision")) return Promise.resolve(this.revision);
    if (code.includes("return state.wait(")) {
      const match = code.match(/state\.wait\((\d+),/);
      const after = Number(match?.[1] ?? "0");
      if (this.revision > after) return Promise.resolve(this.revision);
      return new Promise<number>(resolve => {
        this.pendingWait = { resolve };
      });
    }
    if (code.includes("state.cancel(")) {
      this.pendingWait?.resolve(this.revision);
      this.pendingWait = undefined;
      return Promise.resolve(true);
    }
    if (code.startsWith("Promise.resolve")) return Promise.resolve("evaluated");
    return Promise.resolve(undefined);
  }

  sendInputEvent(event:
    | {
        type: "mouseMove" | "mouseDown" | "mouseUp";
        x: number;
        y: number;
        button?: "left";
        clickCount?: number;
      }
    | {
        type: "keyDown" | "keyUp" | "char";
        keyCode: string;
        modifiers?: readonly string[];
      }): void {
    this.inputEvents.push(event);
    if (event.type === "mouseUp" && this.debuggerInterceptFileChooser) {
      this.debuggerMessageListener?.({}, "Page.fileChooserOpened", {
        mode: "selectMultiple",
        frameId: "frame-1",
        backendNodeId: 42,
      });
    }
  }

  mutate(): void {
    this.revision += 1;
    this.pendingWait?.resolve(this.revision);
    this.pendingWait = undefined;
  }
}

describe("Electron WebContents page automation", () => {
  test("evaluate serializes caller data instead of interpolating executable input", async () => {
    const webContents = new FakeWebContents();
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, instant);
    const hostile = `\"); globalThis.__chatgpt_tela_pwned = true; //`;

    expect(await automation.evaluate<string, string>("function (value) { return value; }", hostile)).toBe("evaluated");
    const code = webContents.calls[0]!;
    expect(code).toContain("JSON.parse");
    expect(code).toContain("globalThis.__chatgpt_tela_pwned");
    expect(code).toContain("\\\"");
  });

  test("mutation clock returns immediately when a newer renderer revision already exists", async () => {
    const webContents = new FakeWebContents();
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, instant);

    expect(await automation.mutationRevision()).toBe(3);
    expect(await automation.waitForDomMutation(2)).toBe(3);
  });
  test("existing renderer wait wakes on visibility and focus without any DOM mutation", async () => {
    const document = Object.assign(new EventTarget(), { documentElement: {} });
    const windowEvents = new EventTarget();
    const context = createContext({ document,
      addEventListener: windowEvents.addEventListener.bind(windowEvents),
      MutationObserver: class { observe() {} },
    });
    const page = new ElectronWebContentsPageAutomation({
      isDestroyed: () => false,
      executeJavaScript: async code => runInContext(code, context),
    }, undefined, instant);
    let revision = await page.mutationRevision();
    for (const [target, type] of [[document, "visibilitychange"], [windowEvents, "focus"],
      [document, "transitionend"]] as const) {
      const waiting = page.waitForDomMutation(revision);
      target.dispatchEvent(new Event(type));
      const observed = await waiting;
      expect(observed).toBe(revision + 1);
      revision = observed;
    }
    expect(await page.mutationRevision()).toBe(revision);
  });

  test("a replaced document's restarted clock wakes a wait for the old document's revision", async () => {
    const vmDocument = () => {
      const document = Object.assign(new EventTarget(), { documentElement: {} });
      const windowEvents = new EventTarget();
      return { document, context: createContext({ document,
        addEventListener: windowEvents.addEventListener.bind(windowEvents), MutationObserver: class { observe() {} } }) };
    };
    const old = vmDocument();
    let current = old.context;
    const page = new ElectronWebContentsPageAutomation({ isDestroyed: () => false,
      executeJavaScript: async code => runInContext(code, current) }, undefined, instant);
    await page.mutationRevision();
    for (let i = 0; i < 5; i++) old.document.dispatchEvent(new Event("visibilitychange"));
    const oldRevision = await page.mutationRevision();
    current = vmDocument().context;
    expect(await page.waitForDomMutation(oldRevision)).toBe(0);
  });

  test("pointer click emits one Electron mouse sequence without retry", async () => {
    const webContents = new FakeWebContents();
    const delays: number[] = [];
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, {
      random: () => 0,
      wait: async ms => { delays.push(ms); if (delays.length === 1) expect(webContents.inputEvents).toEqual([]); },
    });

    await automation.pointerClick({ x: 12.4, y: 45.6 });
    expect(delays).toEqual([CLICK_DELAY_RANGE_MS.min, HOLD_DELAY_RANGE_MS.min, CLICK_DELAY_RANGE_MS.min]);
    expect(webContents.inputEvents).toEqual([
      { type: "mouseMove", x: 12, y: 46 },
      { type: "mouseDown", x: 12, y: 46, button: "left", clickCount: 1 },
      { type: "mouseUp", x: 12, y: 46, button: "left", clickCount: 1 },
    ]);
    await expect(automation.pointerClick({ x: -1, y: 0 })).rejects.toThrow("finite non-negative");
  });

  test("trusted pointer timing reaches the 600ms boundary and revalidates after the wait", async () => {
    const webContents = new FakeWebContents();
    const observed: string[] = [];
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, {
      random: () => 0.999999,
      wait: async ms => { observed.push(`wait:${ms}`); },
    });
    await automation.pointerClick({ x: 12, y: 34 }, undefined, async () => {
      observed.push("proof");
      expect(webContents.inputEvents).toEqual([]);
      return true;
    });
    expect(observed).toEqual(["wait:600", "proof", "wait:60", "wait:600"]);
    expect(webContents.inputEvents).toHaveLength(3);
    await expect(automation.pointerClick({ x: 12, y: 34 }, undefined, async () => false))
      .rejects.toThrow("target changed");
    expect(webContents.inputEvents).toHaveLength(3);
  });

  test("abort during trusted pointer delay prevents the entire click sequence", async () => {
    const webContents = new FakeWebContents();
    const owner = new AbortController();
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, {
      random: () => 0.5,
      wait: async (ms, signal) => {
        expect(ms).toBe(600);
        expect(signal).toBe(owner.signal);
        owner.abort();
      },
    });
    await expect(automation.pointerClick({ x: 1, y: 2 }, owner.signal)).rejects.toThrow();
    expect(webContents.inputEvents).toEqual([]);
  });

  test("focused editable cleanup uses one trusted primary-select-all and Backspace sequence", async () => {
    const webContents = new FakeWebContents();
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, instant);
    const primary = process.platform === "darwin" ? "meta" : "control";

    await automation.clearFocusedEditable();

    expect(webContents.inputEvents).toEqual([
      { type: "keyDown", keyCode: "A", modifiers: [primary] },
      { type: "keyUp", keyCode: "A", modifiers: [primary] },
      { type: "keyDown", keyCode: "Backspace" },
      { type: "keyUp", keyCode: "Backspace" },
    ]);
  });

  test("owned browser Search uses one trusted platform primary-K shortcut without clicking or typing into a chat", async () => {
    const wc = new FakeWebContents();
    const page = new ElectronWebContentsPageAutomation(wc, undefined, instant);
    const modifier = process.platform === "darwin" ? "meta" : "control";
    await page.pressPrimaryShortcut("k");
    expect(wc.inputEvents).toEqual([
      { type: "keyDown", keyCode: "K", modifiers: [modifier] },
      { type: "keyUp", keyCode: "K", modifiers: [modifier] },
    ]);
    await expect(page.pressPrimaryShortcut("x" as "k")).rejects.toThrow("unsupported");
    expect(wc.inputEvents).toHaveLength(2);
  });

  test("focused editable typing emits trusted char input in order", async () => {
    const webContents = new FakeWebContents();
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, instant);

    await automation.typeFocusedEditable("@Tela");

    expect(webContents.inputEvents).toEqual([
      { type: "keyDown", keyCode: "@" },
      { type: "char", keyCode: "@" },
      { type: "keyUp", keyCode: "@" },
      { type: "keyDown", keyCode: "T" },
      { type: "char", keyCode: "T" },
      { type: "keyUp", keyCode: "T" },
      { type: "keyDown", keyCode: "e" },
      { type: "char", keyCode: "e" },
      { type: "keyUp", keyCode: "e" },
      { type: "keyDown", keyCode: "l" },
      { type: "char", keyCode: "l" },
      { type: "keyUp", keyCode: "l" },
      { type: "keyDown", keyCode: "a" },
      { type: "char", keyCode: "a" },
      { type: "keyUp", keyCode: "a" },
    ]);
  });

  test("character-by-character typing uses 20-30ms leading/trailing pacing and 40-60ms hold before keyUp", async () => {
    expect(CHARACTER_DELAY_RANGE_MS).toEqual({ min: 20, max: 30 });
    expect(HOLD_DELAY_RANGE_MS).toEqual({ min: 40, max: 60 });
    const events: string[] = [];
    const randomValues = [0, 0, 0, 0.999999, 0.999999, 0.999999, 0, 0.999999];
    const automation = new ElectronWebContentsPageAutomation(
      new FakeWebContents(),
      event => { events.push(`${event.type}:${"keyCode" in event ? event.keyCode : ""}`); },
      { random: () => randomValues.shift()!, wait: async ms => { events.push(`wait:${ms}`); } },
    );
    await automation.typeFocusedEditable("ab");
    expect(events).toEqual([
      "wait:400",
      "wait:20", "keyDown:a", "char:a", "wait:40", "keyUp:a", "wait:30",
      "wait:30", "keyDown:b", "char:b", "wait:60", "keyUp:b", "wait:20",
      "wait:600",
    ]);
  });

  test("abort during character typing stops before the next character while keeping trailing waits", async () => {
    const controller = new AbortController();
    const events: string[] = [];
    let waits = 0;
    const automation = new ElectronWebContentsPageAutomation(
      new FakeWebContents(),
      event => { events.push(`${event.type}:${"keyCode" in event ? event.keyCode : ""}`); },
      {
        random: () => 0,
        wait: async (ms, signal) => {
          waits += 1;
          events.push(`wait:${ms}`);
          if (waits === 5) { controller.abort(new DOMException("aborted", "AbortError")); signal?.throwIfAborted(); }
        },
      },
    );
    await expect(automation.typeFocusedEditable("ab", controller.signal)).rejects.toThrow("aborted");
    expect(events).toEqual(["wait:400", "wait:20", "keyDown:a", "char:a", "wait:40", "keyUp:a", "wait:20", "wait:20", "wait:400"]);
  });

  test("pointerClick, keyStroke, and typeFocusedEditable hold 40-60ms and always release on abort during hold", async () => {
    for (const kind of ["click", "key", "type"] as const) {
      const controller = new AbortController();
      const events: string[] = [];
      const wc = new FakeWebContents();
      const automation = new ElectronWebContentsPageAutomation(
        wc,
        event => { events.push(event.type); },
        {
          random: () => 0.5,
          wait: async (ms, signal) => {
            events.push(`wait:${ms}`);
            if (ms === 50) {
              controller.abort(new DOMException("aborted", "AbortError"));
              signal?.throwIfAborted();
            }
          },
        },
      );
      if (kind === "click") {
        await expect(automation.pointerClick({ x: 10, y: 20 }, controller.signal, async () => true)).rejects.toThrow("aborted");
        expect(events).toEqual(["wait:500", "mouseMove", "mouseDown", "wait:50", "mouseUp", "wait:500"]);
      } else if (kind === "key") {
        await expect(automation.pressKey("Enter", controller.signal)).rejects.toThrow("aborted");
        expect(events).toEqual(["wait:500", "keyDown", "wait:50", "keyUp", "wait:500"]);
      } else {
        await expect(automation.typeFocusedEditable("a", controller.signal)).rejects.toThrow("aborted");
        expect(events).toEqual(["wait:500", "wait:25", "keyDown", "char", "wait:50", "keyUp", "wait:25", "wait:500"]);
      }
    }
  });

  test("trusted key press emits one keyDown/keyUp pair", async () => {
    const webContents = new FakeWebContents();
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, instant);

    await automation.pressKey("ArrowDown");

    expect(webContents.inputEvents).toEqual([
      { type: "keyDown", keyCode: "ArrowDown" },
      { type: "keyUp", keyCode: "ArrowDown" },
    ]);

    await automation.pressKey("ArrowRight");
    expect(webContents.inputEvents.slice(-2)).toEqual([
      { type: "keyDown", keyCode: "ArrowRight" },
      { type: "keyUp", keyCode: "ArrowRight" },
    ]);
  });

  test("owned renderer typing separates punctuation from navigation and editing virtual keys", async () => {
    const wc = new FakeWebContents();
    wc.debugger.attach();
    const page = new ElectronWebContentsPageAutomation(wc, input => dispatchOwnedInput(wc, input), instant);
    const text = "@Az09 (a) #$%&'-.b";
    await page.typeFocusedEditable(text);
    const expected = [...text].flatMap(key => {
      const windowsVirtualKeyCode = /^[a-z0-9 ]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0;
      const common = { key, windowsVirtualKeyCode, modifiers: 0,
        ...(/^[a-z]$/i.test(key) ? { code: "Key" + key.toUpperCase() } : {}) };
      return [
        { type: "rawKeyDown", ...common },
        { type: "char", ...common, text: key, unmodifiedText: key },
        { type: "keyUp", ...common },
      ];
    });
    expect(wc.debuggerCalls.map(call => call.params)).toEqual(expected);
    await page.pressKey("ArrowDown");
    expect(wc.debuggerCalls.slice(-2).map(call => call.params)).toEqual([
      { type: "rawKeyDown", key: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 0, code: "ArrowDown" },
      { type: "keyUp", key: "ArrowDown", windowsVirtualKeyCode: 40, modifiers: 0, code: "ArrowDown" },
    ]);
  });

  test("memory-backed file input keeps bytes off disk and proves exact filename readback", async () => {
    const webContents = new FakeWebContents();
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, instant);

    await automation.setFileInputFiles(
      'form input[type="file"]',
      [{ name: "context.txt", mimeType: "text/plain", bytes: Buffer.from("hello") }],
    );

    const code = webContents.calls.find(value => value.includes("chatgpt-tela-memory-file-input-v1"))!;
    expect(code).toContain(Buffer.from("hello").toString("base64"));
    expect(code).toContain("DataTransfer");
    expect(code).not.toContain("/tmp/");
    const assignedIndex = code.indexOf("const assigned =");
    const inputDispatchIndex = code.indexOf('input.dispatchEvent(new Event("input"');
    const changeDispatchIndex = code.indexOf('input.dispatchEvent(new Event("change"');
    const returnIndex = code.indexOf("return assigned");
    expect(assignedIndex).toBeGreaterThan(-1);
    expect(inputDispatchIndex).toBeGreaterThan(-1);
    expect(changeDispatchIndex).toBeGreaterThan(-1);
    expect(returnIndex).toBeGreaterThan(-1);
    expect(assignedIndex).toBeLessThan(inputDispatchIndex);
    expect(returnIndex).toBeGreaterThan(changeDispatchIndex);
  });

  test("intercepted file chooser keeps payload in memory and targets the exact chooser input", async () => {
    const webContents = new FakeWebContents();
    const delays: number[] = [];
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, {
      random: () => 0,
      wait: async ms => { delays.push(ms); if (delays.length === 1) expect(webContents.inputEvents).toEqual([]); },
    });

    await automation.setFileChooserFiles(
      { x: 22.4, y: 31.6 },
      [{ name: "context.txt", mimeType: "text/plain", bytes: Buffer.from("chooser-bytes") }],
    );

    expect(webContents.inputEvents).toEqual([
      { type: "mouseMove", x: 22, y: 32 },
      { type: "mouseDown", x: 22, y: 32, button: "left", clickCount: 1 },
      { type: "mouseUp", x: 22, y: 32, button: "left", clickCount: 1 },
    ]);
    expect(delays).toEqual([400, 40, 400, 400, 400]);
    expect(webContents.debuggerCalls.map(call => call.method)).toEqual([
      "Page.enable",
      "Page.setInterceptFileChooserDialog",
      "DOM.resolveNode",
      "Runtime.callFunctionOn",
      "Page.setInterceptFileChooserDialog",
      "Runtime.releaseObjectGroup",
    ]);
    const call = webContents.debuggerCalls.find(item => item.method === "Runtime.callFunctionOn")!;
    expect(call.params?.objectId).toBe("file-input-object");
    expect(String(call.params?.functionDeclaration)).toContain("chatgpt-tela-memory-file-chooser-v1");
    expect(JSON.stringify(call.params?.arguments)).toContain(Buffer.from("chooser-bytes").toString("base64"));
    expect(JSON.stringify(call.params)).not.toContain("/tmp/");
    expect(webContents.debuggerInterceptFileChooser).toBe(false);
    expect(webContents.debuggerMessageListener).toBeUndefined();
    expect(webContents.debuggerAttached).toBe(false);
  });

  test("mutation wait is event-driven and abort cleans the renderer waiter", async () => {
    const webContents = new FakeWebContents();
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, instant);
    const controller = new AbortController();
    const waiting = automation.waitForDomMutation(3, controller.signal);
    while (!webContents.pendingWait) await Promise.resolve();

    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(webContents.calls.some(code => code.includes("state.cancel("))).toBe(true);
  });

  test("a real mutation revision resolves one pending wait without polling", async () => {
    const webContents = new FakeWebContents();
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, instant);
    const waiting = automation.waitForDomMutation(3);
    while (!webContents.pendingWait) await Promise.resolve();
    webContents.mutate();
    expect(await waiting).toBe(4);
  });

  test("destroyed WebContents fail before renderer execution", async () => {
    const webContents = new FakeWebContents();
    webContents.destroyed = true;
    const automation = new ElectronWebContentsPageAutomation(webContents, undefined, instant);
    await expect(automation.mutationRevision()).rejects.toThrow("WebContents is destroyed");
    expect(webContents.calls).toEqual([]);
  });

  test("insertFocusedText inserts multiline and >512-char text into contenteditable and textarea in one execCommand", async () => {
    class FakeTextArea {
      disabled = false;
      readOnly = false;
      getAttribute() { return null; }
    }
    class FakeInput {
      disabled = false;
      readOnly = false;
      type = "text";
      getAttribute() { return null; }
    }
    const inserted: Array<{ command: string; showUi: boolean; value: string }> = [];
    const contentEditable = { isContentEditable: true, getAttribute: (name: string) => name === "contenteditable" ? "true" : null };
    const textArea = new FakeTextArea();
    const document = {
      activeElement: contentEditable as unknown,
      execCommand(command: string, showUi: boolean, value: string) {
        inserted.push({ command, showUi, value });
        return true;
      },
    };
    const context = createContext({ document, HTMLTextAreaElement: FakeTextArea, HTMLInputElement: FakeInput });
    const automation = new ElectronWebContentsPageAutomation({
      isDestroyed: () => false,
      executeJavaScript: async code => runInContext(code, context),
    }, undefined, instant);
    const longMultiline = "Line 1\n" + "a".repeat(600) + "\nLine 3";

    await automation.insertFocusedText(longMultiline);
    document.activeElement = textArea;
    await automation.insertFocusedText(longMultiline);

    expect(inserted).toEqual([
      { command: "insertText", showUi: false, value: longMultiline },
      { command: "insertText", showUi: false, value: longMultiline },
    ]);
  });

  test("insertFocusedText fails closed when active element is not editable or rejects insertion", async () => {
    class FakeTextArea {
      disabled = false;
      readOnly = false;
      getAttribute() { return null; }
    }
    class FakeInput {
      disabled = false;
      readOnly = false;
      type = "text";
      getAttribute() { return null; }
    }
    let execCalls = 0;
    let execResult = true;
    const document = {
      activeElement: { isContentEditable: false, getAttribute: () => null } as unknown,
      execCommand() {
        execCalls += 1;
        return execResult;
      },
    };
    const context = createContext({ document, HTMLTextAreaElement: FakeTextArea, HTMLInputElement: FakeInput });
    const automation = new ElectronWebContentsPageAutomation({
      isDestroyed: () => false,
      executeJavaScript: async code => runInContext(code, context),
    }, undefined, instant);

    await expect(automation.insertFocusedText("hello")).rejects.toThrow("not editable");
    expect(execCalls).toBe(0);

    const readOnlyArea = new FakeTextArea();
    readOnlyArea.readOnly = true;
    document.activeElement = readOnlyArea;
    await expect(automation.insertFocusedText("hello")).rejects.toThrow("not editable");
    expect(execCalls).toBe(0);

    document.activeElement = { isContentEditable: true, getAttribute: () => "true" };
    execResult = false;
    await expect(automation.insertFocusedText("hello\nworld")).rejects.toThrow("rejected plain-text insertion");
    expect(execCalls).toBe(1);

    await expect(automation.insertFocusedText("")).rejects.toThrow("non-empty text");
    await expect(automation.insertFocusedText("bad\u0000text")).rejects.toThrow("NUL");
  });
});

test("tabs within one profile serialize gestures through both delays while reads remain available", async () => {
  const events: string[] = [];
  const values = [0, 0, 0.999999, 0.999999, 0.999999, 0];
  const timing = { random: () => values.shift()!, wait: async (ms: number) => { events.push(String(ms)); } };
  const first = new ElectronWebContentsPageAutomation(new FakeWebContents(), event => { events.push(event.type); }, timing);
  const second = new ElectronWebContentsPageAutomation(new FakeWebContents(), event => { events.push(event.type); }, timing);
  await Promise.all([first.pointerClick({ x: 1, y: 1 }, undefined, async () => {
    expect(await second.evaluate<null, string>("() => true", null)).toBe("evaluated");
    return true;
  }), second.pressKey("Enter")]);
  expect(events).toEqual(["400", "mouseMove", "mouseDown", "40", "mouseUp", "600", "600", "keyDown", "60", "keyUp", "400"]);
});

test("click and other automated input actions share the 400-600ms leading and trailing pacing range", async () => {
  expect(INPUT_DELAY_RANGE_MS).toEqual({ min: 400, max: 600 });
  expect(CLICK_DELAY_RANGE_MS).toEqual({ min: 400, max: 600 });
  for (const kind of ["click", "input"] as const) {
    const delays: number[] = [];
    const values = [0, 0.999999];
    await browserInput(async () => "ok", undefined, {
      random: () => values.shift()!,
      wait: async ms => { delays.push(ms); },
    }, kind);
    expect(delays).toEqual([400, 600]);
  }
  const typingDelays: number[] = [];
  const wc = new FakeWebContents();
  const page = new ElectronWebContentsPageAutomation(wc, undefined, {
    random: () => 0.999999,
    wait: async ms => { typingDelays.push(ms); },
  });
  await page.insertFocusedText("hello");
  expect(typingDelays).toEqual([600, 600]);
  expect(wc.calls).toHaveLength(1);
  expect(wc.calls[0]).toContain("chatgpt-tela-focused-insert-text-v1");
});

test("a cancelled waiter cannot dispatch and a failed gesture retains its trailing interval", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  const timing = { wait: async () => { events.push("pause"); } };
  await expect(browserInput(async () => {
    const queued = browserInput(async () => { events.push("unexpected"); }, controller.signal, timing);
    controller.abort();
    await expect(queued).rejects.toThrow();
    throw Error("interrupted");
  }, undefined, timing)).rejects.toThrow("interrupted");
  expect(events).toEqual(["pause", "pause"]);
});

test("a replacement at the same coordinates during the click delay blocks dispatch", async () => {
  const wc = new FakeWebContents();
  const button = () => ({ checkVisibility: () => true, closest: () => null });
  let target = button();
  const context = createContext({ document: { elementFromPoint: () => target }, location: { href: "https://example.org" } });
  wc.executeJavaScript = async code => runInContext(code, context);
  const page = new ElectronWebContentsPageAutomation(wc, undefined, { wait: async () => { target = button(); } });
  await expect(page.pointerClick({ x: 1, y: 1 })).rejects.toThrow("target changed");
  expect(wc.inputEvents).toEqual([]);
});

test("a blocked profile does not delay other slots or providers", async () => {
  const events: string[] = [];
  const run = (profileId: string, action: () => Promise<void>) =>
    browserInput(action, undefined, { ...instant, profileId });
  const first = run("gemini-2", async () => {
    await Promise.all(["ai-studio-1", "gemini-1"].map(id => run(id, async () => { events.push(id); })));
    events.push("first done");
  });
  const second = run("gemini-2", async () => { events.push("second"); });
  await Promise.all([first, second]);
  expect(events).toEqual(["ai-studio-1", "gemini-1", "first done", "second"]);
});

