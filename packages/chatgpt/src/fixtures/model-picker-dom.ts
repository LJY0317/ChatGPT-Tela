import { runInNewContext } from "node:vm";
import { BrowserPointerTargetChangedError, type BrowserPageAutomation } from "@tela/browser-host";

/** Small interactive DOM reproducing the two separate ChatGPT picker views. */
class Node {
  parent?: Node;
  static nextId = 0;
  readonly id = ++Node.nextId;

  constructor(readonly tag: string, readonly attrs: Record<string, string> = {},
    readonly content = "", readonly children: Node[] = [], readonly onClick?: () => void) {
    for (const child of children) child.parent = this;
  }
  get textContent(): string { return this.content + this.children.map(child => child.textContent).join(""); }
  get disabled(): boolean { return this.hasAttribute("disabled"); }
  getAttribute(name: string): string | null { return this.attrs[name] ?? null; }
  hasAttribute(name: string): boolean { return Object.hasOwn(this.attrs, name); }
  getClientRects() { return [{}]; }
  getBoundingClientRect() { return { left: this.id * 20, top: 10, width: 12, height: 12 }; }
  contains(element: Node | null): boolean { return element === this || this.children.some(child => child.contains(element)); }
  get isConnected(): boolean { return true; }
  click() { this.onClick?.(); }
  focus() { /* Picker focus is independent of this fixture's click handlers. */ }
  dispatchEvent(event: { type: string }) { if (event.type === "click") this.click(); return true; }

  matches(selector: string): boolean {
    return selector.split(",").some(part => {
      const term = part.trim().split(/\s+/).at(-1)!;
      const tag = /^[a-z]+/i.exec(term)?.[0];
      if (tag && this.tag !== tag) return false;
      if (term.startsWith("#")) return this.getAttribute("id") === term.slice(1);
      const attributes = [...term.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
      return attributes.length > 0 && attributes.every(([, name, value]) => {
        return this.hasAttribute(name!) && (value === undefined || this.getAttribute(name!) === value);
      }) || (attributes.length === 0 && term === this.tag);
    });
  }
  closest(selector: string): Node | null {
    for (let current: Node | undefined = this; current; current = current.parent) {
      if (current.matches(selector)) return current;
    }
    return null;
  }
  querySelectorAll(selector: string): Node[] {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string): Node | null { return this.querySelectorAll(selector)[0] ?? null; }
}

export function modelPickerDomFixture(locale: "ko" | "en", displayedLevel?: string) {
  const labels = locale === "ko" ? ["최신", "6", "GPT-5.6", "Pro"]
    : ["Latest", "GPT-6.2", "GPT-6", "GPT-5.6", "Pro"];
  const state = { open: false, view: "simple" as "simple" | "advanced", family: labels[0]!, effort: 3 };
  const events: string[] = [];
  let root: Node;
  let renderedState = "";
  let relayout = false;
  let coveredTick = false;
  // Live 2026-12 list: the toggle ignores clicks and another model row covers it.
  let coveredToggle = false;
  const make = (tag: string, attrs: Record<string, string> = {}, content = "", children: Node[] = [], onClick?: () => void) =>
    new Node(tag, attrs, content, children, onClick);
  const button = (attrs: Record<string, string>, text: string, onClick: () => void) => make("button", attrs, text, [], onClick);

  function build(): Node {
    const control = button({ "aria-haspopup": "menu", "data-testid": "model-switcher-dropdown-button",
      "aria-controls": "model-menu", "aria-expanded": String(state.open) }, "6.2 Extra High", () => {
      state.open = !state.open;
      if (state.open) state.view = "simple";
    });
    const form = make("form", { "data-chatgpt-composer": "" }, "", [
      make("div", { "data-testid": "prompt-textarea" }), control,
    ]);
    if (!state.open) return make("main", {}, "", [form]);

    const toggle = (text: string, view: "simple" | "advanced") => button(
      { "data-model-picker-view-toggle": "true" }, text, () => {
        if (coveredToggle && view === "simple") return;
        events.push("view:" + view); state.view = view;
      });
    let panel: Node;
    if (state.view === "simple") {
      const ticks = ["Low", "Medium", "High", "Extra High"].map((label, index) => button({
        "data-selected": String(index <= state.effort), "data-locked": "false",
      }, label, () => { events.push("effort:" + index); state.effort = index; }));
      const slider = make("div", { role: "slider", "aria-valuemin": "0", "aria-valuemax": "3",
        "aria-valuenow": String(state.effort), ...(displayedLevel ? { "aria-valuetext": "6.2 " + displayedLevel } : {}) });
      panel = make("div", { "data-model-picker-view": "simple" }, "", [
        make("h3", {}, locale === "ko" ? "추론 수준" : "Reasoning level"),
        toggle("6.2 Extra High ›", "advanced"),
        make("div", { "data-model-reasoning-effort-slider": "" }, "", [slider, ...ticks]),
      ]);
    } else {
      const rows = labels.map(label => {
        const disabled = label === "Pro";
        const subtitle = label === "GPT-5.6" ? "12월 23일부로 제공 종료" : "";
        const rowContents = [make("span", {}, label), ...(subtitle ? [make("span", {}, subtitle)] : [])];
        const content = make("div", { "data-menu-row-content": "true" }, "", rowContents);
        return make("div", { role: "menuitemradio", "aria-checked": String(state.family === label),
          ...(disabled ? { "aria-disabled": "true", "data-disabled": "" } : {}),
        }, "", [content], () => {
          if (disabled) throw Error("disabled Pro row was selected");
          events.push("family:" + label);
          state.family = label;
          state.effort = 0;
          state.view = "simple";
        });
      });
      panel = make("div", { "data-model-picker-view": "advanced" }, "", [
        toggle("‹", "simple"), ...rows,
        ...(coveredToggle ? [make("div", { role: "menuitem", inert: "" }, "", [
          make("div", { role: "slider", "aria-disabled": "true", "aria-valuemin": "0", "aria-valuemax": "3", "aria-valuenow": String(state.effort) }),
          ...[0, 1, 2, 3].map(index => make("span", { "data-selected": String(index <= state.effort) })),
        ])] : []),
      ]);
    }
    return make("main", {}, "", [form, make("div", { id: "model-menu", role: "menu",
      "data-testid": "composer-intelligence-picker-content" }, "", [panel])]);
  }

  const refresh = () => {
    const current = JSON.stringify(state);
    if (current !== renderedState) {
      renderedState = current;
      Node.nextId = 0;
      root = build();
    }
  };
  const hit = (x: number, y: number) => {
    const target = root.querySelectorAll('[data-selected], [role="menuitemradio"], [data-model-picker-view-toggle="true"]')
      .find(node => {
        const rect = node.getBoundingClientRect();
        return rect.left <= x && x <= rect.left + rect.width && rect.top <= y && y <= rect.top + rect.height;
      }) ?? null;
    if (coveredTick && target) {
      const ticks = root.querySelectorAll("[data-selected]");
      if (ticks.length > 1 && target === ticks[0]) return ticks.at(-1)!;
    }
    if (coveredToggle && state.view === "advanced" && target?.getAttribute("data-model-picker-view-toggle") === "true") {
      return root.querySelectorAll('[role="menuitemradio"]')[2]!;
    }
    return target;
  };
  const document = {
        querySelectorAll: (selector: string) => root.querySelectorAll(selector),
        getElementById: (id: string) => root.querySelector(`[id="${id}"]`),
        elementFromPoint: hit,
        activeElement: null, hidden: false, readyState: "complete", hasFocus: () => true,
  };
  const page: BrowserPageAutomation = {
    async evaluate(source, input) {
      refresh();
      const action = source.includes("chatgpt-tela-model-picker-activate-v1");
      return runInNewContext(`(${source})(${action ? "input" : ""})`, {
        document, input, HTMLElement: Node, location: new URL("https://chatgpt.com/c/fixture"), innerWidth: 2000, innerHeight: 600,
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        PointerEvent: class { constructor(readonly type: string) {} },
        MouseEvent: class { constructor(readonly type: string) {} },
      });
    },
    async pressKey(key) {
      if (key === "Escape") state.open = false;
      if (key === "Enter") { state.open = true; if (!coveredToggle) state.view = "simple"; }
      if (key === "ArrowRight") state.effort = Math.min(3, state.effort + 1);
      if (key === "ArrowLeft") state.effort = Math.max(0, state.effort - 1);
    },
    async pointerMove() {},
    async pointerClick(point, _signal, revalidate) {
      if (relayout) {
        relayout = false;
        const ticks = root.querySelectorAll("[data-selected]");
        if (ticks.length < 2) throw Error("fixture expected multiple effort ticks");
        const first = ticks[0]!.getBoundingClientRect(), last = ticks.at(-1)!.getBoundingClientRect();
        ticks[0]!.getBoundingClientRect = () => last;
        ticks.at(-1)!.getBoundingClientRect = () => first;
      }
      if (revalidate && !await revalidate()) throw new BrowserPointerTargetChangedError();
      const target = hit(point.x, point.y);
      if (!target) throw Error("unexpected pointer target in picker fixture");
      target.click();
    },
    async typeFocusedEditable() {}, async insertFocusedText() {}, async clearFocusedEditable() {},
    async mutationRevision() { return 0; }, async waitForDomMutation() { return 1; },
  };
  return { page, state, events, labels, moveTicksBeforeClick: () => { relayout = true; },
    coverFirstTick: () => { coveredTick = true; }, coverListToggle: () => { coveredToggle = true; } };
}
