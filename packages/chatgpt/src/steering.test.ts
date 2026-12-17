import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import {
  BROWSER_DOCUMENT_LIFETIME,
  BROWSER_INPUT_OWNERSHIP,
  BROWSER_PAGE_AUTOMATION,
  ControlledBrowserHost,
  type BrowserPageAutomation,
  type BrowserSurfaceLease,
} from "@tela/browser-host";
import { observeDiagnosticEvents, type StructuralDiagnosticEvent } from "@tela/core";
import { WebDelegationManager } from "@tela/web-delegation-core";
import {
  CHATGPT_SURFACE_DRIVER,
  ChatGptDomSurfaceDriver,
  ChatGptSemanticProvider,
  ChatGptWebDelegationAdapter,
  chatGptWebFamilyKey,
  type ChatGptComposerObservation,
  type ChatGptSurfaceDriver,
  type ChatGptSurfaceSnapshot,
  type ChatGptTurnObservation,
} from "./index";
import { resolveAssistantLineage, type TurnOwnership } from "./turn-ownership";

const CONVERSATION_ID = "11111111-2222-3333-4444-555555555555";
const CHAT_URL = `https://chatgpt.com/c/${CONVERSATION_ID}`;
const LATEST_KEY = chatGptWebFamilyKey("Latest");

function hash(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

function withComposerText(composer: ChatGptComposerObservation, text: string): ChatGptComposerObservation {
  const { textFingerprint: _ignored, ...rest } = composer;
  return text.length > 0
    ? { ...rest, textLength: text.length, textFingerprint: hash(text) }
    : { ...rest, textLength: 0 };
}

function clearedComposer(composer: ChatGptComposerObservation, clearConnectors = false): ChatGptComposerObservation {
  const { textFingerprint: _ignored, ...rest } = composer;
  return {
    ...rest,
    textLength: 0,
    ...(clearConnectors ? { connectorFingerprints: [] } : {}),
  };
}

class SteeringDriver implements ChatGptSurfaceDriver {
  current: ChatGptSurfaceSnapshot;
  readonly changes = new EventEmitter();
  readonly activated: string[] = [];
  readonly cleared: string[] = [];
  readonly typed: string[] = [];
  onReplace?: ((composerKey: string, text: string) => void) | undefined;
  onActivate?: ((controlKey: string) => void) | undefined;
  private seq = 0;

  constructor(initial: ChatGptSurfaceSnapshot) {
    this.current = structuredClone(initial);
  }

  push(next: Partial<ChatGptSurfaceSnapshot>): void {
    this.seq += 1;
    this.current = {
      ...this.current,
      ...next,
      revision: next.revision ?? `rev-${this.seq}`,
    };
    this.changes.emit("change");
  }

  private observation(): ChatGptSurfaceSnapshot {
    const snapshot = structuredClone(this.current);
    return {
      ...snapshot,
      turns: snapshot.turns.map(turn =>
        turn.role === "assistant" && turn.bodyProof === undefined && turn.text !== undefined
          ? { ...turn, bodyProof: { version: 1, digest: hash(turn.text) } }
          : turn,
      ),
    };
  }

  async observe(): Promise<ChatGptSurfaceSnapshot> {
    return this.observation();
  }

  async dismissTransientUi(): Promise<void> {}

  async replaceComposerText(composerKey: string, text: string): Promise<void> {
    this.typed.push(text);
    if (this.onReplace) {
      this.onReplace(composerKey, text);
      return;
    }
    this.push({
      composers: this.current.composers.map(c =>
        c.key === composerKey ? withComposerText(c, text) : c,
      ),
    });
  }

  async clearComposerText(composerKey: string): Promise<void> {
    this.cleared.push(composerKey);
    this.push({
      composers: this.current.composers.map(c =>
        c.key === composerKey ? clearedComposer(c, true) : c,
      ),
      sendControls: [],
    });
  }

  async appendComposerText(composerKey: string, text: string): Promise<void> {
    await this.replaceComposerText(composerKey, text.trimStart());
  }

  async selectConnector(): Promise<void> {}

  async activateSend(controlKey: string): Promise<void> {
    this.activated.push(controlKey);
    this.onActivate?.(controlKey);
  }

  async waitForChange(afterRevision: string, signal?: AbortSignal): Promise<ChatGptSurfaceSnapshot> {
    signal?.throwIfAborted();
    if (this.current.revision !== afterRevision) return this.observation();
    await new Promise<void>((resolve, reject) => {
      const onChange = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        this.changes.off("change", onChange);
        reject(signal!.reason);
      };
      this.changes.once("change", onChange);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return this.observation();
  }
}

function makeLease(driver: ChatGptSurfaceDriver, options: {
  inputRevision?: () => number;
  inputSignal?: AbortSignal;
  docGeneration?: () => number;
  docSignal?: AbortSignal;
  accountFingerprint?: () => string;
} = {}): BrowserSurfaceLease {
  const inputAbort = new AbortController();
  const docAbort = new AbortController();
  return {
    leaseId: "lease-1",
    taskId: "session-1",
    epochId: "session-1",
    async navigate() {},
    async reveal() {},
    async hide() {},
    capability<T>(cap: { key: symbol }): T | undefined {
      if (cap.key === CHATGPT_SURFACE_DRIVER.key) return driver as T;
      if (cap.key === BROWSER_INPUT_OWNERSHIP.key) {
        return {
          current: () => ({
            available: true,
            revision: options.inputRevision?.() ?? 1,
            signal: options.inputSignal ?? inputAbort.signal,
          }),
        } as T;
      }
      if (cap.key === BROWSER_DOCUMENT_LIFETIME.key) {
        return {
          current: () => ({
            generation: options.docGeneration?.() ?? 1,
            signal: options.docSignal ?? docAbort.signal,
          }),
        } as T;
      }
      if (cap.key === BROWSER_PAGE_AUTOMATION.key && options.accountFingerprint) {
        return {
          evaluate: async () => ({
            state: "signed-in",
            accountFingerprint: options.accountFingerprint!(),
            containerFingerprint: "c".repeat(64),
            accountStructure: "personal",
          }),
        } as T;
      }
      return undefined;
    },
  };
}

function baseSnapshot(turns: readonly ChatGptTurnObservation[] = [], sendControls: ChatGptSurfaceSnapshot["sendControls"] = []): ChatGptSurfaceSnapshot {
  return {
    revision: "init",
    url: CHAT_URL,
    composers: [{
      key: "composer:primary",
      visible: true,
      editable: true,
      ownedByChatGptForm: true,
      textLength: 0,
      connectorFingerprints: [],
      attachmentNames: [],
    }],
    sendControls,
    steeringControlProbe: {
      formButtonCount: 2,
      visibleButtonCount: 2,
      enabledButtonCount: 2,
      stopVisible: true,
      sendCount: sendControls.filter(c => c.semantic === "send").length,
      queueCount: sendControls.filter(c => c.semantic === "queue").length,
      disabledSendOrQueueCount: sendControls.filter(c => !c.enabled).length,
    },
    turns,
  };
}

async function startActiveTurn(driver: SteeringDriver, provider: ChatGptSemanticProvider, lease: BrowserSurfaceLease, prompt = "original prompt") {
  const user0: ChatGptTurnObservation = {
    key: "user:u0",
    role: "user",
    lineageAnchor: "doc/u0",
    contentFingerprint: hash(prompt),
  };
  const assistant0: ChatGptTurnObservation = {
    key: "assistant:a0",
    role: "assistant",
    parentUserTurnKey: user0.key,
    lineageAnchor: "doc/u0",
    phase: "streaming",
    text: "initial partial",
  };
  driver.onReplace = (composerKey, text) => {
    driver.push({
      composers: driver.current.composers.map(c =>
        c.key === composerKey ? withComposerText(c, text) : c,
      ),
      sendControls: text.length > 0
        ? [{ key: "send:composer:primary", composerKey, visible: true, enabled: true, semantic: "send" }]
        : [],
    });
  };
  driver.onActivate = () => {
    queueMicrotask(() => {
      driver.push({
        composers: driver.current.composers.map(c => clearedComposer(c)),
        // While generating, only Stop is visible (no Send control before typing)
        sendControls: [],
        turns: [user0, assistant0],
      });
    });
  };
  const submitted = await provider.submitPrompt(lease, { sessionId: "session-1", turnId: "turn-1", prompt });
  expect(submitted.state).toBe("proven");
  if (submitted.state !== "proven") throw new Error("expected proven");
  driver.onReplace = undefined;
  driver.onActivate = undefined;
  return { handle: submitted.value, user0, assistant0 };
}

describe("ChatGPT native steering", () => {
  test("stop-only before typing transitions to send after typing, ignores old answer, and delivers steered answer under original handle", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 200, steeringAcceptanceTimeoutMs: 500 });
    const lease = makeLease(driver);
    const { handle, user0, assistant0 } = await startActiveTurn(driver, provider, lease);

    // Before typing, there is NO send control (Stop-only state).
    expect(driver.current.sendControls).toEqual([]);

    const instruction = "focus only on performance";
    const user1: ChatGptTurnObservation = {
      key: "user:u1",
      role: "user",
      lineageAnchor: "doc/u1",
      contentFingerprint: hash(instruction),
    };
    const assistant1Streaming: ChatGptTurnObservation = {
      key: "assistant:a1",
      role: "assistant",
      parentUserTurnKey: user1.key,
      lineageAnchor: "doc/u1",
      phase: "streaming",
      text: "steered partial",
    };

    driver.onReplace = (composerKey, text) => {
      // Typing causes ChatGPT to swap Stop -> Send.
      driver.push({
        composers: driver.current.composers.map(c =>
          c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
        ),
        sendControls: text.length > 0
          ? [{ key: "send:composer:primary", composerKey, visible: true, enabled: true, semantic: "send" }]
          : [],
      });
    };
    driver.onActivate = () => {
      queueMicrotask(() => {
        driver.push({
          composers: driver.current.composers.map(c => clearedComposer(c)),
          sendControls: [],
          turns: [
            user0,
            { ...assistant0, phase: "complete", text: "stale original answer" },
            user1,
            assistant1Streaming,
          ],
        });
      });
    };

    const waitPromise = provider.waitForTurnEvent(lease, handle);
    const steered = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction,
      operationId: "op-1",
    });
    expect(steered).toEqual({ status: "accepted" });
    expect(driver.activated).toEqual(["send:composer:primary", "send:composer:primary"]);

    // Complete A1 -> must deliver A1 under the ORIGINAL providerTurnId (user:u0), never A0.
    driver.push({
      turns: [
        user0,
        { ...assistant0, phase: "complete", text: "stale original answer" },
        user1,
        { ...assistant1Streaming, phase: "complete", text: "final steered answer" },
      ],
    });
    const event = await waitPromise;
    expect(event.state).toBe("proven");
    if (event.state !== "proven") throw new Error("expected proven");
    expect(event.value).toMatchObject({
      kind: "completed",
      providerTurnId: handle.providerTurnId,
      answer: "final steered answer",
    });
  });

  test("unsubmitted steering when send/queue never appears cleans up only own draft, emits content-free diagnostic, and keeps original turn alive", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 60, steeringAcceptanceTimeoutMs: 200 });
    const lease = makeLease(driver);
    const { handle, user0, assistant0 } = await startActiveTurn(driver, provider, lease);
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => events.push(row));
    try {
      const secretInstruction = "secret-steer-text-never-logged";
      // After typing, Stop remains and no Send/Queue button appears.
      driver.onReplace = (composerKey, text) => {
        driver.push({
          composers: driver.current.composers.map(c =>
            c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
          ),
          sendControls: [],
        });
      };
      const result = await provider.steerPrompt(lease, handle, {
        sessionId: "session-1",
        turnId: "turn-1",
        instruction: secretInstruction,
        operationId: "op-unavailable",
      });
      expect(result.status).toBe("not_submitted");
      expect(driver.cleared).toEqual(["composer:primary"]);
      expect(driver.current.composers[0]!.textLength).toBe(0);
      expect(driver.activated).toHaveLength(1); // Only initial submit, never steering

      const diag = events.find(e => e.stage === "web_steering_control_unavailable");
      expect(diag).toMatchObject({ reason_class: "send_or_queue_unavailable", visible_send_count: 0, visible_queue_count: 0, stop_visible: true });
      expect(JSON.stringify(events)).not.toContain(secretInstruction);

      // Original turn still completes cleanly.
      driver.push({ turns: [user0, { ...assistant0, phase: "complete", text: "original final answer" }] });
      const completed = await provider.waitForTurnEvent(lease, handle);
      expect(completed.state).toBe("proven");
      if (completed.state === "proven") {
        expect(completed.value).toMatchObject({ kind: "completed", answer: "original final answer" });
      }
    } finally {
      stop?.();
    }
  });

  test("never clears composer draft if external user input modified it before send", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 60, steeringAcceptanceTimeoutMs: 200 });
    let inputRev = 1;
    const lease = makeLease(driver, { inputRevision: () => inputRev });
    const { handle } = await startActiveTurn(driver, provider, lease);
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => events.push(row));
    try {
      driver.onReplace = (composerKey) => {
        // Simulate human editing the composer right after typing.
        inputRev = 2;
        driver.push({
          composers: driver.current.composers.map(c =>
            c.key === composerKey ? { ...c, textLength: 10, textFingerprint: hash("human text") } : c,
          ),
          sendControls: [],
        });
      };
      const result = await provider.steerPrompt(lease, handle, {
        sessionId: "session-1",
        turnId: "turn-1",
        instruction: "steer text",
        operationId: "op-human-edit",
      });
      expect(result.status).toBe("not_submitted");
      expect(driver.cleared).toEqual([]);
      expect(driver.current.composers[0]!.textLength).toBe(10);
      expect(events.some(e => e.stage === "composer_cleanup_unproven")).toBe(true);
    } finally {
      stop?.();
    }
  });

  test("refuses steering without overwriting an existing composer draft", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 60, steeringAcceptanceTimeoutMs: 200 });
    const lease = makeLease(driver);
    const { handle } = await startActiveTurn(driver, provider, lease);
    driver.push({
      composers: [{ ...driver.current.composers[0]!, textLength: 12, textFingerprint: hash("user draft!!") }],
    });
    const result = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction: "steer text",
      operationId: "op-existing-draft",
    });
    expect(result.status).toBe("not_submitted");
    expect(driver.cleared).toEqual([]);
    expect(driver.current.composers[0]!.textLength).toBe(12);
  });

  test("native queue button returns queued, prevents premature old-answer completion, and delivers dequeued steered answer", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 200, steeringAcceptanceTimeoutMs: 500 });
    const lease = makeLease(driver);
    const { handle, user0, assistant0 } = await startActiveTurn(driver, provider, lease);

    const instruction = "queued follow-up instruction";
    driver.onReplace = (composerKey, text) => {
      driver.push({
        composers: driver.current.composers.map(c =>
          c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
        ),
        sendControls: [{ key: "queue:composer:primary", composerKey, visible: true, enabled: true, semantic: "queue" }],
      });
    };
    driver.onActivate = (controlKey) => {
      expect(controlKey).toBe("queue:composer:primary");
      queueMicrotask(() => {
        driver.push({
          composers: driver.current.composers.map(c => clearedComposer(c)),
          sendControls: [],
          queuedMessages: [{ key: "queue-item:0", textLength: instruction.length, textFingerprint: hash(instruction) }],
        });
      });
    };

    const waitPromise = provider.waitForTurnEvent(lease, handle);
    const queued = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction,
      operationId: "op-queue-1",
    });
    expect(queued).toEqual({ status: "queued" });

    // Old assistant A0 finishes while P1 is still queued -> MUST NOT complete the turn!
    driver.push({
      turns: [user0, { ...assistant0, phase: "complete", text: "old answer A0" }],
      queuedMessages: [{ key: "queue-item:0", textLength: instruction.length, textFingerprint: hash(instruction) }],
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    let settledEarly = false;
    void waitPromise.then(() => { settledEarly = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(settledEarly).toBe(false);

    // ChatGPT dequeues P1 -> U1 + A1 complete!
    const user1: ChatGptTurnObservation = { key: "user:u1", role: "user", lineageAnchor: "doc/u1", contentFingerprint: hash(instruction) };
    driver.push({
      queuedMessages: [],
      turns: [
        user0,
        { ...assistant0, phase: "complete", text: "old answer A0" },
        user1,
        { key: "assistant:a1", role: "assistant", parentUserTurnKey: user1.key, lineageAnchor: "doc/u1", phase: "complete", text: "dequeued answer A1" },
      ],
    });
    const event = await waitPromise;
    expect(event.state).toBe("proven");
    if (event.state === "proven") {
      expect(event.value).toMatchObject({ kind: "completed", providerTurnId: handle.providerTurnId, answer: "dequeued answer A1" });
    }
  });

  test("pre-send race: turn completing while preparing cancels steering without clicking send and cleans own draft", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 200, steeringAcceptanceTimeoutMs: 500 });
    const lease = makeLease(driver);
    const { handle, user0, assistant0 } = await startActiveTurn(driver, provider, lease);

    driver.onReplace = (composerKey, text) => {
      // Original turn completes right as we type!
      driver.push({
        composers: driver.current.composers.map(c =>
          c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
        ),
        sendControls: [{ key: "send:composer:primary", composerKey, visible: true, enabled: true, semantic: "send" }],
        turns: [user0, { ...assistant0, phase: "complete", text: "finished just before steer" }],
      });
    };
    const result = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction: "too late",
      operationId: "op-race",
    });
    expect(result.status).toBe("not_submitted");
    expect(driver.activated).toHaveLength(1); // Never clicked send for steering
    expect(driver.cleared).toEqual(["composer:primary"]);
    expect(driver.current.composers[0]!.textLength).toBe(0);
  });

  test("uncertain post-activation outcome returns unknown, never retries, keeps original turn alive, and recovers if steered turn materializes", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 200, steeringAcceptanceTimeoutMs: 60 });
    const lease = makeLease(driver);
    const { handle, user0, assistant0 } = await startActiveTurn(driver, provider, lease);
    const instruction = "uncertain instruction";

    driver.onReplace = (composerKey, text) => {
      driver.push({
        composers: driver.current.composers.map(c =>
          c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
        ),
        sendControls: [{ key: "send:composer:primary", composerKey, visible: true, enabled: true, semantic: "send" }],
      });
    };
    driver.onActivate = () => {
      // Composer empties, but no user turn or queue item appears before timeout.
      queueMicrotask(() => {
        driver.push({
          composers: driver.current.composers.map(c => clearedComposer(c)),
          sendControls: [],
        });
      });
    };

    const waitPromise = provider.waitForTurnEvent(lease, handle);
    const unknown = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction,
      operationId: "op-unknown",
    });
    expect(unknown.status).toBe("unknown");

    // Duplicate operationId returns cached unknown without resending.
    const repeated = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction,
      operationId: "op-unknown",
    });
    expect(repeated).toEqual(unknown);
    expect(driver.activated).toHaveLength(2); // Initial + single steer, never resent

    // Different instruction with same operationId is refused as not_submitted.
    const conflict = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction: "different text",
      operationId: "op-unknown",
    });
    expect(conflict.status).toBe("not_submitted");

    // Later, the steered user turn actually materializes -> recovered!
    const user1: ChatGptTurnObservation = { key: "user:u1", role: "user", lineageAnchor: "doc/u1", contentFingerprint: hash(instruction) };
    driver.push({
      turns: [
        user0,
        { ...assistant0, phase: "complete", text: "old answer" },
        user1,
        { key: "assistant:a1", role: "assistant", parentUserTurnKey: user1.key, lineageAnchor: "doc/u1", phase: "complete", text: "recovered answer" },
      ],
    });
    const event = await waitPromise;
    expect(event.state).toBe("proven");
    if (event.state === "proven") {
      expect(event.value).toMatchObject({ kind: "completed", providerTurnId: handle.providerTurnId, answer: "recovered answer" });
    }
  });

  test("turn-ownership rejects foreign user turn while queued steering is pending", () => {
    const user0: ChatGptTurnObservation = { key: "user:u0", role: "user", lineageAnchor: "doc/u0", contentFingerprint: hash("p0") };
    const foreignUser: ChatGptTurnObservation = { key: "user:ext", role: "user", lineageAnchor: "doc/ext", contentFingerprint: hash("external intrusion") };
    const tracked: TurnOwnership = {
      userTurnKey: user0.key,
      acceptedUserFingerprint: user0.contentFingerprint!,
      acceptedLineageAnchor: user0.lineageAnchor!,
      conversationRoute: CHAT_URL,
      baselineUserLineageKeys: new Set(),
      pendingSteerings: [{ operationId: "op-1", questionFingerprint: hash("intended steer"), characters: 14 }],
    };
    expect(() => resolveAssistantLineage(baseSnapshot([user0, foreignUser]), tracked)).toThrow("another user turn");
  });

  test("ChatGptWebDelegationAdapter.steerTurn preserves original prompt/turnId, records steeringInputBytes, and enforces account/turn ownership", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const accountFingerprint = "a".repeat(64);
    let currentAccount = accountFingerprint;
    const host = new ControlledBrowserHost(async () => ({
      async navigate() {},
      async reveal() {},
      async hide() {},
      async close() {},
      capability<T>(cap: { key: symbol }): T | undefined {
        if (cap.key === CHATGPT_SURFACE_DRIVER.key) return driver as T;
        if (cap.key === BROWSER_PAGE_AUTOMATION.key) {
          return {
            evaluate: async () => ({
              state: "signed-in",
              accountFingerprint: currentAccount,
              containerFingerprint: "c".repeat(64),
              accountStructure: "personal",
            }),
          } as T;
        }
        return undefined;
      },
    }));
    const semantic = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 200, steeringAcceptanceTimeoutMs: 500 });
    const adapter = new ChatGptWebDelegationAdapter({
      browserHost: host,
      profileSlot: 1,
      accountFingerprint,
      semanticProvider: semantic,
      discoverModels: async () => [{ key: LATEST_KEY, label: "Latest", availableEfforts: ["xhigh"] }],
      selectModel: async () => {},
    });
    const manager = new WebDelegationManager([adapter]);
    try {
      const session = await manager.createSession({ providerId: "chatgpt", mode: "chat", profileSlot: 1, conversationId: CONVERSATION_ID });
      const user0: ChatGptTurnObservation = { key: "user:u0", role: "user", lineageAnchor: "doc/u0", contentFingerprint: hash("initial task") };
      const assistant0: ChatGptTurnObservation = { key: "assistant:a0", role: "assistant", parentUserTurnKey: user0.key, lineageAnchor: "doc/u0", phase: "streaming", text: "working" };
      driver.onReplace = (composerKey, text) => {
        driver.push({
          composers: driver.current.composers.map(c =>
            c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
          ),
          sendControls: text.length > 0 ? [{ key: "send:composer:primary", composerKey, visible: true, enabled: true, semantic: "send" }] : [],
        });
      };
      driver.onActivate = () => {
        queueMicrotask(() => {
          driver.push({
            composers: driver.current.composers.map(c => clearedComposer(c)),
            sendControls: [],
            turns: [user0, assistant0],
          });
        });
      };
      const turn = await manager.submitTurn(session.id, { prompt: "initial task" });

      // Wrong turnId -> not_submitted
      expect((await adapter.steerTurn(session, "wrong-turn", "steer", "op-wrong")).status).toBe("not_submitted");

      // Mismatched account -> not_submitted
      currentAccount = "b".repeat(64);
      expect((await adapter.steerTurn(session, turn.id, "steer", "op-acct")).status).toBe("not_submitted");
      currentAccount = accountFingerprint;

      // Valid steer (multiple steerings: last verified answer delivered)
      const steer1 = "first steer";
      const steer2 = "second steer";
      const user1: ChatGptTurnObservation = { key: "user:u1", role: "user", lineageAnchor: "doc/u1", contentFingerprint: hash(steer1) };
      const user2: ChatGptTurnObservation = { key: "user:u2", role: "user", lineageAnchor: "doc/u2", contentFingerprint: hash(steer2) };
      let steerStep = 0;
      driver.onActivate = () => {
        steerStep += 1;
        queueMicrotask(() => {
          if (steerStep === 1) {
            driver.push({
              composers: driver.current.composers.map(c => clearedComposer(c)),
              sendControls: [],
              turns: [user0, { ...assistant0, phase: "complete", text: "ans0" }, user1,
                { key: "assistant:a1", role: "assistant", parentUserTurnKey: user1.key, lineageAnchor: "doc/u1", phase: "streaming", text: "working1" }],
            });
          } else {
            driver.push({
              composers: driver.current.composers.map(c => clearedComposer(c)),
              sendControls: [],
              turns: [user0, { ...assistant0, phase: "complete", text: "ans0" }, user1,
                { key: "assistant:a1", role: "assistant", parentUserTurnKey: user1.key, lineageAnchor: "doc/u1", phase: "complete", text: "ans1" },
                user2,
                { key: "assistant:a2", role: "assistant", parentUserTurnKey: user2.key, lineageAnchor: "doc/u2", phase: "complete", text: "ans2 final" }],
            });
          }
        });
      };
      expect(await adapter.steerTurn(session, turn.id, steer1, "op-s1")).toEqual({ status: "accepted" });
      expect(await adapter.steerTurn(session, turn.id, steer2, "op-s2")).toEqual({ status: "accepted" });

      // Wait for consumeEvents to settle the completed turn.
      for (let i = 0; i < 20; i++) {
        const observed = await manager.observeTurn(session.id, turn.id);
        if (observed?.status === "completed") break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const finalTurn = await manager.observeTurn(session.id, turn.id);
      expect(finalTurn).toMatchObject({
        id: turn.id,
        prompt: "initial task",
        status: "completed",
        answer: "ans2 final",
        steeringInputBytes: Buffer.byteLength(steer1, "utf8") + Buffer.byteLength(steer2, "utf8"),
      });
    } finally {
      await host.close();
    }
  });

  test("ChatGptDomSurfaceDriver hashes queuedMessages without leaking raw text and preserves content-free steeringControlProbe", async () => {
    const secret = "private queued instruction";
    const page: BrowserPageAutomation = {
      async evaluate<Argument, Result>(script: string, _argument: Argument): Promise<Result> {
        if (script.includes("inspectApproval")) {
          return { cardCount: 0, denyCount: 0, allowCount: 0, allowOnceCount: 0, alwaysAllowCount: 0, unknownCount: 0, cardKey: null, proofKey: null } as Result;
        }
        return {
          url: CHAT_URL,
          composers: [{ key: "composer:primary", visible: true, editable: true, ownedByChatGptForm: true, text: "", connectorNames: [], attachmentNames: [] }],
          sendControls: [{ key: "queue:composer:primary", composerKey: "composer:primary", visible: true, enabled: true, semantic: "queue" }],
          queuedMessages: [{ key: "queue-item:0", text: secret }],
          steeringControlProbe: { formButtonCount: 3, visibleButtonCount: 2, enabledButtonCount: 2, stopVisible: true, sendCount: 0, queueCount: 1, disabledSendOrQueueCount: 0 },
          turns: [],
        } as Result;
      },
      async mutationRevision() { return 1; },
      async waitForDomMutation() { return 2; },
      async pointerMove() {}, async pointerClick() {},
      async typeFocusedEditable() {}, async insertFocusedText() {},
      async clearFocusedEditable() {}, async pressKey() {},
    };
    const driver = new ChatGptDomSurfaceDriver(page);
    const snapshot = await driver.observe();
    expect(snapshot.sendControls).toEqual([{ key: "queue:composer:primary", composerKey: "composer:primary", visible: true, enabled: true, semantic: "queue" }]);
    expect(snapshot.queuedMessages).toHaveLength(1);
    expect(snapshot.queuedMessages![0]).toMatchObject({ key: "queue-item:0", textLength: secret.length, textFingerprint: hash(secret) });
    expect(JSON.stringify(snapshot)).not.toContain(secret);
    expect(snapshot.steeringControlProbe).toMatchObject({ stopVisible: true, queueCount: 1, sendCount: 0 });
  });

  test("re-verifies route, turn, composer, and control immediately after beforeSend before clicking", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 200, steeringAcceptanceTimeoutMs: 200 });
    const lease = makeLease(driver);
    const { handle, user0, assistant0 } = await startActiveTurn(driver, provider, lease);

    driver.onReplace = (composerKey, text) => {
      driver.push({
        composers: driver.current.composers.map(c =>
          c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
        ),
        sendControls: [{ key: "send:composer:primary", composerKey, visible: true, enabled: true, semantic: "send" }],
      });
    };

    const result = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction: "recheck before click",
      operationId: "op-recheck",
      beforeSend: async () => {
        // Turn finishes right during async beforeSend, before click!
        driver.push({
          turns: [user0, { ...assistant0, phase: "complete", text: "finished during beforeSend" }],
        });
      },
    });
    expect(result.status).toBe("not_submitted");
    expect(driver.activated).toHaveLength(1); // Only initial submit, never steering click
    expect(driver.cleared).toEqual(["composer:primary"]);
    expect(driver.current.composers[0]!.textLength).toBe(0);
  });

  test("unresolved unknown steering blocks committing prior answer and fails closed via deliveryWaitTimeout instead of hanging", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({
      deliveryWaitTimeoutMs: 60,
      steeringSettleTimeoutMs: 200,
      steeringAcceptanceTimeoutMs: 50,
    });
    const lease = makeLease(driver);
    const { handle, user0, assistant0 } = await startActiveTurn(driver, provider, lease);

    driver.onReplace = (composerKey, text) => {
      driver.push({
        composers: driver.current.composers.map(c =>
          c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
        ),
        sendControls: [{ key: "send:composer:primary", composerKey, visible: true, enabled: true, semantic: "send" }],
      });
    };
    driver.onActivate = () => {
      queueMicrotask(() => {
        driver.push({
          composers: driver.current.composers.map(c => clearedComposer(c)),
          sendControls: [],
        });
      });
    };

    const unknown = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction: "uncertain steer",
      operationId: "op-uncertain-timeout",
    });
    expect(unknown.status).toBe("unknown");

    // Multi-send while unknown steering is unresolved is refused.
    const second = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction: "another steer",
      operationId: "op-second-blocked",
    });
    expect(second.status).toBe("not_submitted");
    expect(driver.activated).toHaveLength(2);

    // Prior assistant completes, but uncertain steering never materializes -> must NOT return old answer; times out via response_wait_timeout.
    driver.push({ turns: [user0, { ...assistant0, phase: "complete", text: "stale old answer" }] });
    await expect(provider.waitForTurnEvent(lease, handle)).rejects.toMatchObject({ reason: "response_wait_timeout" });
  });

  test("conflicting user body cannot be accepted via causalReceipt and queued requires explicit body proof", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 200, steeringAcceptanceTimeoutMs: 60 });
    const lease = makeLease(driver);
    const { handle, user0, assistant0 } = await startActiveTurn(driver, provider, lease);

    driver.onReplace = (composerKey, text) => {
      driver.push({
        composers: driver.current.composers.map(c =>
          c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
        ),
        sendControls: [{ key: "queue:composer:primary", composerKey, visible: true, enabled: true, semantic: "queue" }],
      });
    };
    driver.onActivate = () => {
      queueMicrotask(() => {
        // Conflicting user turn with matching lineageAnchor + queued item with non-matching body:
        // neither may prove accepted or queued without exact body proof.
        driver.push({
          composers: driver.current.composers.map(c => clearedComposer(c)),
          sendControls: [],
          queuedMessages: [{ key: "queue-item:0", textLength: 5, textFingerprint: hash("other") }],
          turns: [
            user0,
            assistant0,
            { key: "user:u1", role: "user", lineageAnchor: "doc/u1", contentFingerprint: hash("different body") },
            { key: "assistant:a1", role: "assistant", parentUserTurnKey: "user:u1", lineageAnchor: "doc/u1", phase: "streaming" },
          ],
        });
      });
    };

    const result = await provider.steerPrompt(lease, handle, {
      sessionId: "session-1",
      turnId: "turn-1",
      instruction: "expected body",
      operationId: "op-body-proof",
    });
    expect(result.status).toBe("unknown");
  });

  test("refuses a second steering while a prior queued steering is still pending", async () => {
    const driver = new SteeringDriver(baseSnapshot());
    const provider = new ChatGptSemanticProvider({ steeringSettleTimeoutMs: 200, steeringAcceptanceTimeoutMs: 200 });
    const lease = makeLease(driver);
    const { handle } = await startActiveTurn(driver, provider, lease);
    const firstInstruction = "first queued";
    driver.onReplace = (composerKey, text) => {
      driver.push({
        composers: driver.current.composers.map(c =>
          c.key === composerKey ? { ...c, textLength: text.length, textFingerprint: hash(text) } : c,
        ),
        sendControls: [{ key: "queue:composer:primary", composerKey, visible: true, enabled: true, semantic: "queue" }],
      });
    };
    driver.onActivate = () => {
      queueMicrotask(() => {
        driver.push({
          composers: driver.current.composers.map(c => clearedComposer(c)),
          sendControls: [],
          queuedMessages: [{ key: "queue-item:0", textLength: firstInstruction.length, textFingerprint: hash(firstInstruction) }],
        });
      });
    };
    expect(await provider.steerPrompt(lease, handle, { sessionId: "session-1", turnId: "turn-1", instruction: firstInstruction, operationId: "op-q1" }))
      .toEqual({ status: "queued" });
    const second = await provider.steerPrompt(lease, handle, { sessionId: "session-1", turnId: "turn-1", instruction: "second queued", operationId: "op-q2" });
    expect(second.status).toBe("not_submitted");
    expect(driver.activated).toHaveLength(2);
  });
});
