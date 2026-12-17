import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { structuralDiagnosticEvent } from "@tela/core";
import { InspectionInput } from "./inspection-input";
import { runInNewContext } from "node:vm";
function fixture(classificationDeadlineMs?: number) {
  const listeners = new Map<string, (...args: any[]) => void>();
  const sent: unknown[] = []; let copied = 0; let allowed = false;
  const contents = {
    on(name: string, fn: (...args: any[]) => void) { listeners.set(name, fn); },
    removeListener(name: string) { listeners.delete(name); },
    async executeJavaScript(): Promise<unknown> { return { allowed }; },
    sendInputEvent(input: any) {
      let blocked = false;
      listeners.get(input.type.startsWith("mouse") ? "before-mouse-event" : "before-input-event")?.({ preventDefault() { blocked = true; } }, input);
      if (!blocked) sent.push(input);
    },
    copy() { copied++; }, isDestroyed() { return false; },
  };
  const gate = new InspectionInput(contents, classificationDeadlineMs);
  return { gate, contents, listeners, sent, allow() { allowed = true; }, get copied() { return copied; } };
}
const down = { type: "mouseDown" as const, x: 20, y: 20, button: "left" as const };
const up = { ...down, type: "mouseUp" as const };
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
test.each(["English", "Korean", "testid", "disabled", "duplicate", "outside", "replaced", "drag", "navigation"] as const)(
  "protected viewer permits only the human's current composer Stop: %s", async scenario => {
    const f = fixture();
    let hitStop = true;
    const attrs: Record<string,string> = scenario === "testid" ? {"data-testid":"stop-button"}
      : {"aria-label":scenario === "Korean" ? "중지" : "Stop"};
    if (scenario === "disabled") attrs.disabled = "";
    const form = { contains: (node:unknown)=>node===button,
      querySelectorAll:()=>scenario==="duplicate"?[button,other]:[button] };
    const composer = { getClientRects:()=>[{}],closest:()=>form };
    const button = { getAttribute:(name:string)=>attrs[name]??null,hasAttribute:(name:string)=>name in attrs,
      getClientRects:()=>[{}],closest:(selector:string)=>selector.includes("stop-button")?button
        : selector.startsWith("form")&&scenario!=="outside"?form:null,
      matches:()=>true,textContent:"Stop" };
    const other = { ...button, getAttribute:()=>null, closest:()=>null, textContent:"Other", matches:()=>true };
    f.contents.executeJavaScript=async (code?:string)=>runInNewContext(code!,{
      document:{elementFromPoint:()=>hitStop?button:other,querySelectorAll:()=>[composer],dispatchEvent(){}},
      Event:class {},getComputedStyle:()=>({display:"block",visibility:"visible",opacity:"1",userSelect:"none"}),
    });
    const stop=f.gate.manualStopCurrent(), owner=f.gate.current();
    f.contents.sendInputEvent(down); await flush();
    expect(f.sent).toHaveLength(0);
    expect(stop.aborted).toBe(false);
    if (scenario==="replaced") hitStop=false;
    if (scenario==="navigation") f.listeners.get("did-start-navigation")!();
    if (scenario==="drag") f.contents.sendInputEvent({...down,type:"mouseMove",x:60});
    f.contents.sendInputEvent(scenario==="drag"?{...up,x:60}:up); await flush();
    const allowed=["English","Korean","testid"].includes(scenario);
    expect(f.sent).toEqual(allowed?[down,up]:[]);
    expect(stop.aborted).toBe(allowed);
    expect(f.gate.manualStopCurrent().aborted).toBe(false);
    expect(f.gate.current()).toEqual(owner);
    expect(f.gate.observationCurrent().pending).toBe(false);
    f.gate.dispose();
  });
test("viewing proof is pending until classified, survives selection and copy, and never survives unknown or editing input", async () => {
  const f = fixture(); f.gate.setInteractive(true); f.allow();
  const observation = f.gate.observationCurrent(), strict = f.gate.current();
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  // Input is fenced as pending until its exact target is classified.
  expect(strict.signal.aborted).toBe(false);
  expect(f.gate.observationCurrent().pending).toBe(true);
  await flush();
  expect(strict.signal.aborted).toBe(true); // Viewing alone does not preserve strict submit proof.
  expect(f.gate.observationCurrent()).toEqual(observation);
  expect(f.sent).toEqual([down, up]);
  f.contents.sendInputEvent({type: 'keyDown', key: 'c', meta: true});
  expect(f.gate.observationCurrent()).toEqual(observation);
  f.contents.sendInputEvent({type: 'keyDown', key: 'x'});
  expect(f.gate.observationCurrent().revision).toBe(observation.revision + 1);
  f.gate.dispose(); expect(f.gate.observationCurrent().available).toBe(false);
});
test("unknown interactive clicks revoke observation before their input is released", async () => {
  const f = fixture(); f.gate.setInteractive(true);
  const before=f.gate.observationCurrent(); f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  expect(f.sent).toHaveLength(0); await flush();
  expect(f.gate.observationCurrent().revision).toBe(before.revision+1);
  expect(f.sent).toEqual([down,up]); f.gate.dispose();
});
test.each(['disclosure','popup','missing-region','duplicate-region','editable-region'])("protected view delivers only a locally linked disclosure: %s", async mode => {
  const f=fixture();
  const region={id:'region',querySelector:()=>mode==='editable-region'?{}:null};
  const parent={querySelectorAll:()=>[],contains:(value:unknown)=>value===region};
  const button={parentElement:parent, textContent:'public disclosure',
    closest:(selector:string)=>selector.startsWith('button')?button:null,
    hasAttribute:()=>mode==='popup', matches:()=>true,
    getAttribute:(name:string)=>name==='aria-controls'?'region':name==='aria-expanded'?'false':null};
  f.contents.executeJavaScript=async (code?:string)=>runInNewContext(code!,{
    document:{elementFromPoint:()=>button,querySelectorAll:()=>mode==='missing-region'?[]:mode==='duplicate-region'?[region,region]:[region],dispatchEvent(){}},
    Event:class {},getComputedStyle:()=>({userSelect:'text'}),
  });
  const before=f.gate.observationCurrent();
  const owner=f.gate.current();
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up); await flush();
  expect(f.sent).toEqual(mode==='disclosure'?[down,up]:[]);
  expect(f.gate.current()).toEqual(owner);
  expect(f.gate.observationCurrent()).toEqual(before);
  expect(f.gate.observationCurrent().pending).toBe(false); f.gate.dispose();
});
test.each(['authored', 'unmarked', 'outside'])("protected view permits an unlinked author disclosure only inside its published message: %s", async mode => {
  const f = fixture();
  const author = { querySelector: () => null };
  const parent = {
    querySelectorAll: (selector: string) => selector === '[data-search-result-target]' ? [author] : [],
    contains: (node: unknown) => node === author,
  };
  const button = {
    parentElement: parent, textContent: 'Localized disclosure', hasAttribute: () => false,
    closest: (selector: string): unknown => selector.startsWith('button') ? button
      : selector === '[data-user-message-bubble]' && mode !== 'outside' ? parent : null,
    getAttribute: (name: string) => name === 'aria-expanded' ? 'false'
      : name === 'data-markdown-copy' && mode !== 'unmarked' ? 'exclude' : null,
    matches: () => true,
  };
  f.contents.executeJavaScript = async (code?: string) => runInNewContext(code!, {
    document: { elementFromPoint: () => button, querySelectorAll: () => [], dispatchEvent() {} },
    Event: class {}, getComputedStyle: () => ({ userSelect: 'none' }),
  });
  const before = f.gate.observationCurrent();
  const owner = f.gate.current();
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up); await flush();
  expect(f.sent).toEqual(mode === 'authored' ? [down, up] : []);
  expect(f.gate.current()).toEqual(owner);
  expect(f.gate.observationCurrent()).toEqual(before);
  expect(f.gate.observationCurrent().pending).toBe(false);
  f.gate.dispose();
});

test("viewing keyboard scrolls the main overflow pane when body has no scroll range", async () => {
  const f=fixture(); f.gate.setInteractive(false);
  class Pane { scrollHeight=800;clientHeight=800;scrollTop=0;parentElement:Pane|null=null; children:Pane[]=[];
    querySelectorAll(){return this.children;} }
  const body=new Pane(),main=new Pane(),pane=new Pane();
  pane.scrollHeight=3000; main.children=[pane];
  f.contents.executeJavaScript=async (code?:string)=>runInNewContext(code!,{
    document:{activeElement:body,body,scrollingElement:body,querySelectorAll:()=>[main]},
    HTMLElement:Pane,getComputedStyle:(node:Pane)=>({overflowY:node===pane?'auto':'visible'}),
  });
  f.contents.sendInputEvent({type:'keyDown',key:'PageDown'});await flush();
  expect(pane.scrollTop).toBe(600);expect(body.scrollTop).toBe(0); f.gate.dispose();
});
test("work viewing defaults to protected input; blocked gestures preserve accepted evidence and owned automation passes", async () => {
  const f = fixture();
  const strict = f.gate.current(), observation = f.gate.observationCurrent();
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up); await flush();
  expect(f.sent).toHaveLength(0);
  for (const input of [
    { type: "keyDown", key: "x" }, { type: "keyDown", key: " " },
    { type: "keyDown", key: "Backspace" }, { type: "keyDown", key: "Enter" },
    { type: "keyDown", key: "v", meta: true }, { type: "keyDown", key: "r", meta: true },
    { type: "keyDown", key: "ArrowLeft", meta: true },
    { type: "keyUp", key: "Enter" }, { type: "char", key: "x" },
  ]) f.contents.sendInputEvent(input);
  expect(f.sent).toHaveLength(0);
  expect(f.gate.current()).toEqual(strict);
  expect(strict.signal.aborted).toBe(false);
  expect(f.gate.observationCurrent()).toEqual(observation);
  f.contents.sendInputEvent({ type: "mouseWheel", x: 20, y: 20, deltaY: 200 });
  expect(f.sent).toHaveLength(1);
  f.allow();
  const drag = { type: "mouseMove", x: 45, y: 40 };
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(drag); f.contents.sendInputEvent(up);
  await flush();
  expect(f.sent.slice(1)).toEqual([down, drag, up]);
  expect(f.gate.current()).toEqual(strict);
  expect(f.gate.observationCurrent()).toEqual(observation);
  f.gate.send(down); f.gate.send(up); f.gate.send({ type: "keyDown", keyCode: "Enter" });
  expect(f.sent).toHaveLength(7);
  f.listeners.get("before-input-event")!({ preventDefault() {} }, { type: "keyDown", key: "c", meta: true });
  expect(f.copied).toBe(1);
  f.gate.dispose(); expect(f.listeners.size).toBe(0);
});
test("selection replays only one allowed gesture and mode changes invalidate pending input", async () => {
  const f = fixture(); f.allow(); f.gate.setInteractive(false);
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up); await flush();
  expect(f.sent).toEqual([down, up]);
  f.contents.sendInputEvent(down); f.gate.setInteractive(false); await flush();
  expect(f.sent).toHaveLength(2);
  f.gate.setInteractive(true); f.contents.sendInputEvent(down); await flush(); expect(f.sent).toHaveLength(3);
  f.gate.dispose();
});
test("unavailable host cannot silently claim observation mode", () => {
  const gate = new InspectionInput({ async executeJavaScript() { return false; }, isDestroyed() { return false; } });
  expect(() => gate.setInteractive(false)).toThrow("unavailable"); gate.dispose();
});

test("host input evidence survives owned input and viewing but fences external interaction and disposal", async () => {
  const f = fixture(), original = f.gate.current();
  expect(original.available).toBe(true);
  f.gate.send(down); f.gate.send(up); f.gate.send({ type: "keyDown", keyCode: "Enter" });
  expect(f.gate.current()).toEqual(original);
  f.gate.setInteractive(false); f.contents.sendInputEvent(down); await flush();
  expect(f.gate.current()).toEqual(original);
  f.gate.setInteractive(true); f.contents.sendInputEvent(down);
  expect(f.gate.observationCurrent().pending).toBe(true);
  await flush();
  expect(f.gate.current().revision).toBe(original.revision + 1);
  expect(original.signal.aborted).toBe(true);
  const second = f.gate.current();
  f.contents.sendInputEvent({ type: "keyDown", key: "Enter" });
  expect(f.gate.current().revision).toBe(original.revision + 2);
  expect(second.signal.aborted).toBe(true);
  const last=f.gate.current();
  f.gate.dispose(); expect(f.gate.current().available).toBe(false);
  expect(last.signal.aborted).toBe(true);
});

test("external input diagnostics classify keys without changing authority or recording private input", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "tela-input-kind-")), file = join(scratch, "events.jsonl");
  const prior = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = file;
  try {
    const f = fixture(), original = f.gate.current();
    f.gate.setInteractive(true);
    expect(original.signal.aborted).toBe(false); // Reveal/interact alone does not revoke ownership.
    for (const key of ["Shift", "ArrowDown", "Enter", "PRIVATE_KEY", "x"]) {
      const before = f.gate.current();
      f.contents.sendInputEvent({ type: "keyDown", key });
      expect(before.signal.aborted).toBe(!["Shift", "ArrowDown"].includes(key));
    }
    f.contents.sendInputEvent(down);
    await flush(); // Classification is async, and revocation follows the hit test.
    f.gate.dispose(); f.gate.dispose();
    const raw = readFileSync(file, "utf8"), events = raw.trim().split("\n").map(line => JSON.parse(line));
    expect(events.filter(row => row.stage === "inspection_ownership_revoked").map(row => row.kind))
      .toEqual(["activation", "other", "editing", "pointer"]);
    expect(events.filter(row => row.stage === "inspection_owner_disposed")).toHaveLength(1);
    expect(events.find(row => row.stage === "inspection_owner_disposed"))
      .toMatchObject({ reason_class: "surface_release", external_input_observed: true, input_revision: 4 });
    expect(raw).not.toMatch(/PRIVATE_KEY|ArrowDown|Shift|Enter/);
  } finally {
    if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = prior;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.each([false, true])("real manual consent passes in viewing and interact modes without changing accepted observation: interactive=%s", async interactive => {
  const f=fixture(); f.gate.setInteractive(interactive);
  const node={}, registry={manualInputTarget:(target:unknown)=>target===node};
  f.contents.executeJavaScript=async(code?:string)=>runInNewContext(code!, {
    document:{elementFromPoint:()=>node,dispatchEvent(){}},Event:class {},
    [Symbol.for('chatgpt-tela.approval-observations.v1')]:registry,
  });
  const before=f.gate.observationCurrent();
  const strict=f.gate.current();
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  expect(f.sent).toHaveLength(0); expect(f.gate.observationCurrent().pending).toBe(true);
  await flush();
  expect(f.sent).toEqual([down,up]); expect(f.gate.observationCurrent()).toEqual(before);
  expect(f.gate.current().revision).toBe(strict.revision);
  expect(strict.signal.aborted).toBe(false);
  f.gate.dispose();
});
test("recognized consent preserves large accepted send while an unrelated input still revokes before dispatch", async () => {
  const f = fixture(); f.gate.setInteractive(true);
  let target: "approval" | "other" = "approval";
  let release!: (result: boolean) => void;
  let pendingTarget = false;
  (f.contents as { executeJavaScript: () => Promise<unknown> }).executeJavaScript = async () => pendingTarget
    ? new Promise<{allowed:boolean}>(resolve => { release = value => resolve({allowed:value}); })
    : { allowed: target === "approval" ? "manual-consent" : false };
  const initial = f.gate.current(), observed = f.gate.observationCurrent();
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  expect(f.gate.observationCurrent().pending).toBe(true);
  expect(f.sent).toEqual([]);
  await flush();
  expect(f.sent).toEqual([down, up]);
  expect(f.gate.observationCurrent()).toEqual(observed);
  expect(initial.signal.aborted).toBe(false);
  // A longer original request may be visibly truncated: only the unchanged
  // causal input receipt, not visible text length, can carry its identity.
  target = "other"; pendingTarget = true;
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  expect(initial.signal.aborted).toBe(false);
  expect(f.gate.observationCurrent().pending).toBe(true);
  release!(false);
  await flush();
  expect(initial.signal.aborted).toBe(true);
  expect(f.gate.observationCurrent().revision).toBe(observed.revision + 1);
  expect(f.sent).toEqual([down, up, down, up]);
  f.gate.dispose();
});
test("unresponsive renderer expires the intercepted gesture without revoking accepted request or replaying late consent", async () => {
  const f = fixture(15);
  f.gate.setInteractive(true);
  let release!: (value: string) => void;
  f.contents.executeJavaScript = async (code?: string) =>
    code?.includes("chatgpt-tela-inspection-settled")
      ? undefined : new Promise<string>(resolve => { release = resolve; });
  const owner = f.gate.current(), observation = f.gate.observationCurrent();
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  expect(f.gate.observationCurrent().pending).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 35));
  expect(f.gate.observationCurrent()).toEqual(observation);
  expect(f.gate.current().revision).toBe(owner.revision);
  expect(owner.signal.aborted).toBe(false);
  expect(f.sent).toEqual([]);
  release("manual-consent");
  await flush();
  expect(f.sent).toEqual([]); // A stale promise never authorizes a click.
  f.contents.executeJavaScript = async () => ({allowed:"manual-consent"});
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  await flush();
  expect(f.sent).toEqual([down, up]); // A *new* verified human gesture may proceed.
  expect(owner.signal.aborted).toBe(false);
  f.gate.dispose();
});
test("Electron unresponsive event immediately drops pending and new input until responsive, never approving a stale click", async () => {
  const f = fixture(1_000); f.gate.setInteractive(true);
  let release!: (value: string) => void;
  f.contents.executeJavaScript = async (code?: string) =>
    code?.includes("chatgpt-tela-inspection-settled")
      ? undefined : new Promise<string>(resolve => { release = resolve; });
  const owner = f.gate.current(), observed = f.gate.observationCurrent();
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  expect(f.gate.observationCurrent().pending).toBe(true);
  const originalHitTest = release;
  f.listeners.get("unresponsive")!();
  expect(f.gate.observationCurrent().pending).toBe(false);
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  f.contents.sendInputEvent({ type: "keyDown", key: "Enter" });
  expect(f.sent).toEqual([]);
  expect(f.gate.observationCurrent()).toEqual(observed);
  expect(owner.signal.aborted).toBe(false);
  originalHitTest("manual-consent");
  await flush();
  expect(f.sent).toEqual([]);
  f.listeners.get("responsive")!();
  f.contents.executeJavaScript = async () => ({allowed:"manual-consent"});
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  await flush();
  expect(f.sent).toEqual([down, up]);
  expect(owner.signal.aborted).toBe(false);
  f.gate.dispose();
  expect(f.listeners.size).toBe(0);
});
test("failed renderer hit test drops input without inventing an external request change", async () => {
  const f = fixture(30); f.gate.setInteractive(true);
  f.contents.executeJavaScript = async () => { throw new Error("renderer unavailable"); };
  const owner = f.gate.current(), observed = f.gate.observationCurrent();
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  await flush();
  expect(f.gate.observationCurrent()).toEqual(observed);
  expect(owner.signal.aborted).toBe(false);
  expect(f.sent).toEqual([]);
  f.gate.dispose();
});
test("switching interaction mode discards an unresolved click and blocks delayed replay", async () => {
  const f = fixture(30); f.gate.setInteractive(true);
  let release!: (value: string) => void;
  f.contents.executeJavaScript = async (code?: string) =>
    code?.includes("chatgpt-tela-inspection-settled")
      ? undefined : new Promise<string>(resolve => { release = resolve; });
  f.contents.sendInputEvent(down); f.contents.sendInputEvent(up);
  expect(f.gate.observationCurrent().pending).toBe(true);
  f.gate.setInteractive(false);
  expect(f.gate.observationCurrent().pending).toBe(false);
  release("manual-consent");
  await flush();
  expect(f.sent).toEqual([]);
  f.gate.dispose();
});
test("pure modifier, navigation and copy never invalidate the prior accepted input; edits do", () => {
  const f = fixture(); f.gate.setInteractive(true);
  const strict = f.gate.current();
  for (const key of [
    { type: "keyDown", key: "Shift" }, { type: "keyDown", key: "ArrowDown" },
    { type: "keyDown", key: "Tab" }, { type: "keyDown", key: "Tab", shift: true },
    { type: "keyDown", key: "c", meta: true },
  ]) f.contents.sendInputEvent(key);
  expect(f.gate.current().revision).toBe(strict.revision);
  expect(strict.signal.aborted).toBe(false);
  f.contents.sendInputEvent({ type: "keyDown", key: "v", meta: true });
  expect(strict.signal.aborted).toBe(true);
  f.gate.dispose();
});
test("unproven card controls stay blocked in viewing mode",async()=>{
  const f=fixture();f.gate.setInteractive(false);
  f.contents.sendInputEvent(down);f.contents.sendInputEvent(up);await flush();
  expect(f.sent).toEqual([]);f.gate.dispose();
});

test("pointer classification, target geometry and delivered input share a content-free sequence", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-inspection-evidence-"));
  const file = join(root, "events.jsonl"), previous = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = file;
  const f = fixture();
  try {
    const node = { tagName: "BUTTON", parentElement: null, textContent: "PRIVATE_LABEL", id: "PRIVATE_ID",
      scrollTop: 0, scrollHeight: 20, clientHeight: 20,
      getBoundingClientRect: () => ({ left: 10, top: 10, width: 20, height: 20 }),
      closest: () => null, matches: (selector: string) => selector.includes("button"),
      getAttribute: () => null, hasAttribute: () => false,
    };
    f.contents.executeJavaScript = async (code?: string) => code?.includes("chatgpt-tela-inspection-settled") ? undefined
      : runInNewContext(code!, { document: { elementFromPoint: () => node, activeElement: node, visibilityState: "visible" },
          getComputedStyle: () => ({ userSelect: "text", overflowY: "visible" }) });
    f.gate.setInteractive(true);
    expect(f.gate.current().revision).toBe(0);
    f.contents.sendInputEvent(down); f.contents.sendInputEvent(up); await flush();
    const rows = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    for (const row of rows) expect(structuralDiagnosticEvent(row)).toEqual(row);
    expect(rows.find(row => row.stage === "inspection_input_classified"))
      .toMatchObject({ input_sequence: 1, reason_class: "interactive_control", probe_available: true });
    expect(rows.find(row => row.stage === "inspection_target_observed"))
      .toMatchObject({ input_sequence: 1, kind: "button", width: 20 });
    expect(rows.find(row => row.stage === "inspection_input_dispatched"))
      .toMatchObject({ input_sequence: 1, event_count: 2, observation_revision: 1, ownership_revision: 1 });
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_");
    expect(f.sent).toEqual([down, up]);
  } finally {
    f.gate.dispose();
    if (previous === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
