import { BrowserPointerTargetChangedError, type BrowserPageAutomation } from "@tela/browser-host";
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";

interface FixtureReply {
  readonly id: number;
  readonly value?: unknown;
  readonly error?: string;
}

export interface GeminiDomOptions {
  readonly onSpawn?: (pid: number) => void;
}

function waitBounded(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(false); }
    }, timeoutMs);
    promise.then(() => {
      if (!settled) { settled = true; clearTimeout(timer); resolve(true); }
    });
  });
}

/**
 * Electron's helper processes outlive its main process briefly on Windows and
 * hold the profile open; Bun's rm does not retry EBUSY itself.
 */
export async function removeGeminiDomProfile(profile: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { await rm(profile, { recursive: true, force: true }); return; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" && (error as NodeJS.ErrnoException).code !== "EPERM" || Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

/**
 * The fixture's request/reply channel: a loopback TCP socket. Electron's main
 * process on Windows sees a piped stdin as closed at once, and Bun on Windows
 * stalls named-pipe reads while an expect(...).resolves/.rejects matcher waits.
 * EOF on this channel also ends the fixture when its owner exits or is killed.
 */
export async function openGeminiDomChannel(): Promise<{
  readonly port: number; readonly server: Server; readonly connection: Promise<Socket>;
}> {
  const server = createServer();
  const connection = new Promise<Socket>(resolve => server.once("connection", resolve));
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  return { port: (server.address() as { port: number }).port, server, connection };
}

export function spawnGeminiDomFixture(profile: string, port: number, stdio: StdioOptions): ChildProcess {
  const executable = createRequire(import.meta.url)("electron") as string;
  const args = process.platform === "linux" ? ["--headless", "--ozone-platform=headless"] : [];
  if (process.platform === "linux" && process.getuid?.() === 0) args.push("--no-sandbox");
  return spawn(executable, [...args, fileURLToPath(new URL("./dom-fixture.cjs", import.meta.url)), profile, String(port)], { stdio });
}

/** Evaluate the production serialized functions in an isolated, real Chromium DOM. */
export async function withGeminiDom<T>(
  html: string,
  run: (page: BrowserPageAutomation) => Promise<T>,
  url = "https://gemini.google.com/app/fixture",
  options?: GeminiDomOptions,
): Promise<T> {
  const profile = await mkdtemp(join(tmpdir(), "tela-gemini-dom-"));
  const channel = await openGeminiDomChannel();
  const child = spawnGeminiDomFixture(profile, channel.port, ["ignore", "ignore", "pipe"]);
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let nextId = 0;
  let failure: Error | undefined;
  function fail(error: Error) {
    failure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }
  child.once("error", fail);
  const exited = new Promise<void>(resolve => {
    child.once("close", (code, signal) => {
      fail(new Error(`Gemini DOM fixture exited (${code ?? signal}): ${stderr}`));
      resolve();
    });
  });
  let socket: Socket | undefined;
  let lines: Interface | undefined;
  const connected = Promise.race([channel.connection, exited.then(() => { throw failure; })]).then(connection => {
    socket = connection;
    connection.on("error", fail);
    lines = createInterface({ input: connection });
    // readline re-emits its input's error; the socket handler above owns it.
    lines.on("error", () => {});
    lines.on("line", line => {
      if (!line.startsWith("DOM_FIXTURE ")) return;
      const result = JSON.parse(line.slice("DOM_FIXTURE ".length)) as FixtureReply;
      const request = pending.get(result.id);
      if (!request) return;
      pending.delete(result.id);
      if (result.error) request.reject(new Error(result.error));
      else request.resolve(result.value);
    });
    return connection;
  });
  connected.catch(() => {});
  const send = async <R>(request: object): Promise<R> => {
    const connection = await connected;
    return new Promise((resolve, reject) => {
      if (failure) { reject(failure); return; }
      const id = ++nextId;
      pending.set(id, { resolve: value => resolve(value as R), reject });
      connection.write(JSON.stringify({ id, ...request }) + "\n", error => {
        if (error) { pending.delete(id); reject(error); }
      });
    });
  };
  const evaluate = <A, R>(source: string, argument: A, signal?: AbortSignal): Promise<R> => {
    signal?.throwIfAborted();
    return send<R>({ source, argument });
  };
  const page: BrowserPageAutomation = {
    evaluate,
    async pointerMove() {},
    async pointerClick(point, signal, revalidate) {
      signal?.throwIfAborted();
      if (revalidate && !await revalidate()) throw new BrowserPointerTargetChangedError();
      signal?.throwIfAborted();
      await evaluate(function ({ x, y }: { x: number; y: number }) {
        const hit = document.elementFromPoint(x, y);
        if (!(hit instanceof HTMLElement)) throw new Error("Fixture click missed the DOM");
        hit.click();
      }.toString(), point, signal);
    },
    async typeFocusedEditable(text, signal) {
      await evaluate(function (value: string) {
        if (!document.execCommand("insertText", false, value)) throw new Error("Fixture typing failed");
      }.toString(), text, signal);
    },
    async insertFocusedText(text, signal) {
      if (!text || text.includes("\u0000")) {
        throw new Error("browser focused text insertion requires non-empty text without NUL characters");
      }
      await evaluate(function (value: string) {
        let active = document.activeElement as HTMLElement | null;
        while (active?.shadowRoot?.activeElement instanceof HTMLElement) {
          active = active.shadowRoot.activeElement;
        }
        const isTextArea = active instanceof HTMLTextAreaElement && !active.disabled && !active.readOnly;
        const isTextInput = active instanceof HTMLInputElement && !active.disabled && !active.readOnly
          && !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(active.type);
        const isContentEditable = Boolean(active?.isContentEditable);
        if (!isTextArea && !isTextInput && !isContentEditable) {
          throw new Error("focused browser element is not editable");
        }
        if (!document.execCommand("insertText", false, value)) {
          throw new Error("focused browser editable rejected plain-text insertion");
        }
      }.toString(), text, signal);
    },
    async pressKey(key, signal, revalidate) {
      if (revalidate && !await revalidate()) throw Error("keyboard_target_changed");
      await evaluate(function (value: string) {
        (document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", {
          key: value === "ENTER" ? "Enter" : value, bubbles: true, cancelable: true,
        }));
      }.toString(), key, signal);
    },
    async clearFocusedEditable(signal) {
      await evaluate(function () { document.execCommand("selectAll"); document.execCommand("delete"); }.toString(), undefined, signal);
    },
    async mutationRevision(signal) {
      return evaluate(function () {
        const state = window as typeof window & { fixtureRevision?: number };
        if (state.fixtureRevision === undefined) {
          state.fixtureRevision = 0;
          new MutationObserver(() => { state.fixtureRevision! += 1; })
            .observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
        }
        return state.fixtureRevision;
      }.toString(), undefined, signal);
    },
    async waitForDomMutation(after, signal) {
      // A real MutationObserver supplies the revision; the test bridge polls only while awaiting a change.
      while (true) {
        signal?.throwIfAborted();
        const revision = await page.mutationRevision(signal);
        if (revision > after) return revision;
        await Bun.sleep(10);
      }
    },
  };
  try {
    if (child.pid !== undefined) options?.onSpawn?.(child.pid);
    await send({ html, url });
    return await run(page);
  } finally {
    lines?.close();
    socket?.end();
    channel.server.close();
    if (!await waitBounded(exited, 3000) && child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGTERM"); } catch {}
      if (!await waitBounded(exited, 1500) && child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch {}
        await waitBounded(exited, 1000);
      }
    }
    socket?.destroy();
    child.stderr?.destroy();
    await removeGeminiDomProfile(profile);
  }
}

// Representative Gemini picker structure, including a locked upsell and disabled option.
export const geminiPickerFixture = `
<style>
  gem-menu-item { display: block; padding: 8px; width: 240px; }
  [hidden] { display: none !important; }
</style>
<button data-test-id="bard-mode-menu-button" aria-haspopup="menu">Fast</button>
<div role="menu" hidden>
  <gem-menu-item role="menuitemradio" data-test-id="bard-mode-option-fast" aria-checked="true">Fast</gem-menu-item>
  <gem-menu-item role="menuitemradio" data-test-id="bard-mode-option-e6fa609c3fa255c0" aria-checked="false">Thinking Pro</gem-menu-item>
  <gem-menu-item role="menuitemradio" data-test-id="bard-mode-option-deep" aria-checked="false">Thinking Deep</gem-menu-item>
  <gem-menu-item role="menuitemradio" data-test-id="bard-mode-option-upsell" aria-checked="false">Ultra <mat-icon fonticon="lock"></mat-icon></gem-menu-item>
  <gem-menu-item role="menuitemradio" data-test-id="bard-mode-option-disabled" aria-disabled="true" aria-checked="false">Unavailable</gem-menu-item>
</div>
<script>
  (() => {
    const trigger = document.querySelector('[data-test-id="bard-mode-menu-button"]');
    const menu = document.querySelector('[role="menu"]');
    document.body.dataset.optionClicks = "0";
    trigger.addEventListener("click", () => { setTimeout(() => { menu.hidden = false; }, 30); });
    menu.querySelectorAll('[role="menuitemradio"]').forEach(option => {
      option.addEventListener("click", () => {
        document.body.dataset.optionClicks = String(Number(document.body.dataset.optionClicks) + 1);
        menu.querySelectorAll('[role="menuitemradio"]').forEach(row => row.setAttribute("aria-checked", String(row === option)));
        trigger.textContent = option.textContent;
        menu.hidden = true;
      });
    });
    document.addEventListener("keydown", event => { if (event.key === "Escape") menu.hidden = true; });
  })();
</script>`;

/** Two menu levels with asynchronous opening, a separate overlay, and persisted selection. */
export const geminiEffortPickerFixture = `
<style>
  gem-menu, gem-menu-item { display: block; }
  gem-menu-item { padding: 8px; width: 240px; }
  [hidden] { display: none !important; }
</style>
<button data-test-id="bard-mode-menu-button" aria-haspopup="menu">Fast</button>
<gem-menu role="menu" id="model-menu" hidden>
  <gem-menu-item role="menuitemradio" data-test-id="bard-mode-option-fast" aria-checked="true">Fast</gem-menu-item>
  <gem-menu-item role="menuitemradio" data-test-id="bard-mode-option-pro" aria-checked="false">Pro</gem-menu-item>
  <gem-menu-item role="menuitem" id="effort-control" aria-controls="effort-menu" aria-expanded="false">사고 수준<mat-icon>arrow_right</mat-icon></gem-menu-item>
</gem-menu>
<gem-menu role="menu" id="effort-menu" hidden>
  <gem-menu-item role="menuitemradio" data-value="low" aria-checked="true">낮음<mat-icon>check</mat-icon></gem-menu-item>
  <gem-menu-item role="option" data-value="medium" aria-selected="false">Medium</gem-menu-item>
  <gem-menu-item role="menuitem" data-value="high" aria-checked="false">높음</gem-menu-item>
  <gem-menu-item role="menuitemradio" data-value="locked" aria-checked="false">Ultra<mat-icon fonticon="lock">lock</mat-icon></gem-menu-item>
  <gem-menu-item role="option" data-value="disabled" aria-disabled="true">Disabled</gem-menu-item>
  <gem-menu-item role="menuitemradio" data-value="duplicate-a">Duplicate</gem-menu-item>
  <gem-menu-item role="menuitemradio" data-value="duplicate-b">Duplicate</gem-menu-item>
</gem-menu>
<script>
  (() => {
    const trigger = document.querySelector('[data-test-id="bard-mode-menu-button"]');
    const models = document.getElementById("model-menu");
    const control = document.getElementById("effort-control");
    const efforts = document.getElementById("effort-menu");
    const events = [];
    const record = event => { events.push(event); document.body.dataset.pickerEvents = JSON.stringify(events); };
    document.body.dataset.pickerEvents = "[]";
    const closeEfforts = () => {
      efforts.hidden = true;
      control.setAttribute("aria-expanded", "false");
    };
    trigger.addEventListener("click", () => {
      setTimeout(() => { models.hidden = false; }, 30);
    });
    control.addEventListener("click", () => {
      record("open-effort");
      if (document.body.dataset.brokenEffort) return;
      setTimeout(() => {
        control.setAttribute("aria-expanded", "true");
        efforts.hidden = false;
        if (document.body.dataset.hideRoot) models.hidden = true;
      }, 30);
    });
    models.querySelectorAll('[role="menuitemradio"]').forEach(option => {
      option.addEventListener("click", () => {
        models.querySelectorAll('[role="menuitemradio"]').forEach(row => row.setAttribute("aria-checked", String(row === option)));
        trigger.textContent = option.textContent;
        record("model:" + option.getAttribute("data-test-id"));
        closeEfforts();
        models.hidden = true;
      });
    });
    Array.from(efforts.children).forEach(option => {
      option.addEventListener("click", () => {
        record("effort:" + option.dataset.value);
        if (!document.body.dataset.ignoreEffort) Array.from(efforts.children).forEach(row => {
          row.setAttribute(row.getAttribute("role") === "option" ? "aria-selected" : "aria-checked", String(row === option));
        });
        closeEfforts();
        models.hidden = !document.body.dataset.keepRoot;
      });
    });
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      if (!efforts.hidden) {
        closeEfforts();
        models.hidden = false;
      } else models.hidden = true;
    });
  })();
</script>`;

export const geminiEffortComposerFixture = geminiEffortPickerFixture + `
<style>
  rich-textarea, user-query, model-response { display: block; }
  .ql-editor { min-height: 30px; width: 400px; border: 1px solid; white-space: pre-wrap; }
</style>
<rich-textarea><div class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea>
<main></main>
<script>
  (() => {
    const editor = document.querySelector(".ql-editor");
    editor.addEventListener("input", () => {
      const checked = document.querySelector('#effort-menu [aria-checked="true"], #effort-menu [aria-selected="true"]');
      document.body.dataset.effortWhenTyped = checked?.dataset.value;
      document.body.dataset.modelWhenTyped = document.querySelector('#model-menu [aria-checked="true"]')?.getAttribute("data-test-id");
      document.body.dataset.menuClosedWhenTyped = String(document.getElementById("model-menu").hidden && document.getElementById("effort-menu").hidden);
    });
    editor.addEventListener("keydown", event => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      const main = document.querySelector("main");
      const user = document.createElement("user-query");
      user.textContent = editor.textContent;
      main.append(user);
      editor.innerHTML = "<p><br></p>";
      const response = document.createElement("model-response");
      response.setAttribute("aria-busy", "false");
      response.textContent = "answer";
      main.append(response);
    });
  })();
</script>`;
