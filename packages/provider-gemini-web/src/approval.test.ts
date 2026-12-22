import { expect, test } from "bun:test";
import { withGeminiDom } from "./dom-fixture";
import { createHash } from "node:crypto";
import type { BrowserPageAutomation } from "@tela/browser-host";
import {
  approveGeminiToolCall,
  observeGeminiApprovalProgress,
  type GeminiApprovalDispatch,
} from "./index";

function card(seed = "approval-card") {
  return {
    fingerprintSeed: seed,
    deny: { count: 1, point: { x: 10, y: 20 } },
    allow: { count: 1, point: { x: 30, y: 40 } },
    allowOnce: { count: 1, point: { x: 50, y: 60 } },
    allowConversation: { count: 1, point: { x: 70, y: 80 } },
    alwaysAllowCount: 0,
    unknownCount: 0,
  };
}

function approvalPage(snapshots: readonly unknown[]) {
  const remaining = [...snapshots];
  const clicks: { readonly x: number; readonly y: number }[] = [];
  const page = {
    async evaluate(source: string) {
      if (source.includes("observeGeminiApproval")) return remaining.shift();
      throw new Error("unexpected page evaluation");
    },
    async pointerClick(point: { readonly x: number; readonly y: number }) {
      clicks.push(point);
    },
  } as unknown as BrowserPageAutomation;
  return { page, clicks };
}

function snapshot(cards: readonly unknown[], activityFingerprint = "activity-1", generating = false, answerLength = 0) {
  return { cards, activityFingerprint, generating, answerLength };
}

test("full access prefers conversation-scoped consent, then Always Allow, then one-shot choices, never duplicates", async () => {
  const withAll = { ...card(), alwaysAllowCount: 1, alwaysAllow: { count: 1, point: { x: 90, y: 100 } } };
  const conversation = approvalPage([snapshot([withAll]), snapshot([withAll])]);
  expect(await approveGeminiToolCall(conversation.page, "always")).toMatchObject({ phase: "dispatch_sent" });
  expect(conversation.clicks).toEqual([{ x: 70, y: 80 }]);

  const noConversation = { ...withAll, allowConversation: { count: 0 } };
  const always = approvalPage([snapshot([noConversation]), snapshot([noConversation])]);
  expect(await approveGeminiToolCall(always.page, "always")).toMatchObject({ phase: "dispatch_sent" });
  expect(always.clicks).toEqual([{ x: 90, y: 100 }]);

  const onceOnly = { ...card(), allowConversation: { count: 0 } };
  const once = approvalPage([snapshot([onceOnly]), snapshot([onceOnly])]);
  expect(await approveGeminiToolCall(once.page, "always")).toMatchObject({ phase: "dispatch_sent" });
  expect(once.clicks).toEqual([{ x: 50, y: 60 }]);

  const genericAllowOnly = { ...onceOnly, allowOnce: { count: 0 } };
  const genericAllow = approvalPage([snapshot([genericAllowOnly]), snapshot([genericAllowOnly])]);
  expect(await approveGeminiToolCall(genericAllow.page, "always")).toMatchObject({ phase: "dispatch_sent" });
  expect(genericAllow.clicks).toEqual([{ x: 30, y: 40 }]);

  const duplicateConversation = approvalPage([snapshot([{ ...withAll, allowConversation: { count: 2 } }])]);
  expect(await approveGeminiToolCall(duplicateConversation.page, "always")).toMatchObject({ phase: "ambiguous" });
  expect(duplicateConversation.clicks).toEqual([]);

  const duplicateAlways = approvalPage([snapshot([{ ...noConversation, alwaysAllowCount: 2 }])]);
  expect(await approveGeminiToolCall(duplicateAlways.page, "always")).toMatchObject({ phase: "ambiguous" });
  expect(duplicateAlways.clicks).toEqual([]);

  const extra = approvalPage([snapshot([{ ...noConversation, unknownCount: 1 }]), snapshot([{ ...noConversation, unknownCount: 1 }])]);
  expect(await approveGeminiToolCall(extra.page, "always")).toMatchObject({ phase: "dispatch_sent" });
  expect(extra.clicks).toEqual([{ x: 90, y: 100 }]);

  const unrecognized = { ...card(), allow: { count: 0 }, allowOnce: { count: 0 }, allowConversation: { count: 0 }, unknownCount: 2 };
  const onlyUnknown = approvalPage([snapshot([unrecognized])]);
  expect(await approveGeminiToolCall(onlyUnknown.page, "always")).toMatchObject({ phase: "pending" });
  expect(onlyUnknown.clicks).toEqual([]);
});

test("does not click ambiguous cards, stale cards or when approval automation is off", async () => {
  const multipleCards = approvalPage([snapshot([card("first"), card("second")])]);
  expect(await approveGeminiToolCall(multipleCards.page, "always")).toMatchObject({ phase: "ambiguous" });
  expect(multipleCards.clicks).toEqual([]);

  const stale = approvalPage([snapshot([card("first")]), snapshot([card("changed")])]);
  expect(await approveGeminiToolCall(stale.page, "always")).toMatchObject({ phase: "unreachable" });
  expect(stale.clicks).toEqual([]);

  const disabled = approvalPage([snapshot([card()])]);
  expect(await approveGeminiToolCall(disabled.page, "off")).toMatchObject({ phase: "pending" });
  expect(disabled.clicks).toEqual([]);
});

test("reports card disappearance and observed task progress after the approval click", async () => {
  const dispatch: GeminiApprovalDispatch = {
    phase: "dispatch_sent",
    cardFingerprint: "old-card",
    activityFingerprint: "activity-1",
    answerLength: 0,
  };
  const page = approvalPage([snapshot([], "activity-2", true, 12)]);
  expect(await observeGeminiApprovalProgress(page.page, dispatch)).toEqual({
    phase: "task_progress",
    cardCount: 0,
    nextApprovalPending: false,
  });
});

test("distinguishes a cleared card from a still-pending approval", async () => {
  const dispatch: GeminiApprovalDispatch = {
    phase: "dispatch_sent",
    cardFingerprint: createHash("sha256").update("approval-card").digest("hex").slice(0, 24),
    activityFingerprint: "activity-1",
    answerLength: 0,
  };
  const pending = approvalPage([snapshot([card()])]);
  expect(await observeGeminiApprovalProgress(pending.page, dispatch)).toMatchObject({ phase: "dispatch_sent" });
  const cleared = approvalPage([snapshot([], "activity-1", false, 0)]);
  expect(await observeGeminiApprovalProgress(cleared.page, dispatch)).toMatchObject({ phase: "card_cleared" });
});

test("real DOM detects a nested Task approval instead of treating it as a completed answer", async () => {
  await withGeminiDom(`
    <main>
      <model-response data-state="completed" style="display:block">
        <section data-approval-card data-connector-name="Example Connector" data-tool-name="read_file">
          <div role="group">Allow this tool?</div>
          <div role="group"><button>Deny</button><button>Allow once</button><button id="always">Always allow</button></div>
        </section>
      </model-response>
    </main>
    <script>document.getElementById("always").addEventListener("click", () => {document.body.dataset.clicked = "always";});</script>
  `, async page => {
    const off = await approveGeminiToolCall(page, "off");
    expect(off).toMatchObject({ phase: "pending", cardCount: 1, connectorName: "Example Connector", toolName: "read_file" });
    expect(await page.evaluate<undefined, string>('() => document.body.dataset.clicked ?? ""', undefined)).toBe("");
    expect(await approveGeminiToolCall(page, "always")).toMatchObject({ phase: "dispatch_sent" });
    expect(await page.evaluate<undefined, string>('() => document.body.dataset.clicked', undefined)).toBe("always");
  }, "https://gemini.google.com/task/fixture");
});

test("real DOM prefers Allow in this conversation over Always allow", async () => {
  await withGeminiDom(`
    <main>
      <model-response data-state="completed" style="display:block">
        <section data-approval-card data-connector-name="Example Connector" data-tool-name="read_file">
          <div role="group">Allow this tool?</div>
          <div role="group"><button>Deny</button><button>Allow once</button><button id="conversation">Allow in this conversation</button><button id="always">Always allow</button></div>
        </section>
      </model-response>
    </main>
    <script>
      document.getElementById("conversation").addEventListener("click", () => {document.body.dataset.clicked = "conversation";});
      document.getElementById("always").addEventListener("click", () => {document.body.dataset.clicked = "always";});
    </script>
  `, async page => {
    expect(await approveGeminiToolCall(page, "off")).toMatchObject({ phase: "pending", allowConversationCount: 1, alwaysAllowCount: 1 });
    expect(await approveGeminiToolCall(page, "always")).toMatchObject({ phase: "dispatch_sent" });
    expect(await page.evaluate<undefined, string>('() => document.body.dataset.clicked', undefined)).toBe("conversation");
  }, "https://gemini.google.com/task/fixture");
});

test("real DOM brings an approval below the viewport into view before clicking it", async () => {
  await withGeminiDom(`
    <main style="height:400px;overflow:auto">
      <div style="height:3000px">Long request</div>
      <model-response style="display:block">
        <div><p>Allow Gemini to use exec command?</p><button>Expand request</button>
          <button>Deny</button><button>Allow once</button><button id="always">Always allow</button></div>
      </model-response>
    </main>
    <script>document.getElementById("always").addEventListener("click", () => {document.body.dataset.clicked = "always";});</script>
  `, async page => {
    expect(await approveGeminiToolCall(page, "off")).toMatchObject({ phase: "pending", toolName: "exec command" });
    expect(await page.evaluate<undefined, number>('() => document.querySelector("main").scrollTop', undefined)).toBe(0);
    expect(await approveGeminiToolCall(page, "always")).toMatchObject({ phase: "dispatch_sent" });
    expect(await page.evaluate<undefined, string>('() => document.body.dataset.clicked', undefined)).toBe("always");
  }, "https://gemini.google.com/task/fixture");
});
