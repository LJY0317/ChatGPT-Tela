import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter, once } from "node:events";
import { describe, expect, test, spyOn } from "bun:test";
import { BROWSER_DOCUMENT_LIFETIME, BROWSER_INPUT_OWNERSHIP, BROWSER_PAGE_AUTOMATION, BROWSER_NETWORK_POSTS,
  ControlledBrowserHost, type BrowserNetworkPostEvent, type BrowserNetworkPostWindow } from "@tela/browser-host";
import { diagnosticFingerprint, observeDiagnosticEvents, readDiagnosticTail, setPrivateDiagnosticCapture, type StructuralDiagnosticEvent } from "@tela/core";
import {
  CHATGPT_SURFACE_DRIVER,
  ChatGptConnectorCatalogUnavailableError,
  type ChatGptSurfaceDriver,
  type ChatGptSurfaceSnapshot,
} from "./surface";
import { ChatGptSemanticProvider, acceptedPost, chatGptNetworkSendAccepted, reconcileChatGptSnapshot } from "./semantic-provider";
import { comparableAuthorText } from "./author-comparison";
import { APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS, type ChatGptTurnRecovery } from "@tela/web-delegation-core";
import { CHATGPT_TEMPORARY_CHAT_URL } from "./session";
import type { ChatGptPromptRequest } from "./index";

function fixture(name: string): ChatGptSurfaceSnapshot {
  const parsed = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as ChatGptSurfaceSnapshot;
  return {
    ...parsed,
    composers: parsed.composers.map(composer => ({
      ...composer,
      connectorFingerprints: composer.connectorFingerprints ?? [],
      attachmentNames: composer.attachmentNames ?? [],
    })),
  };
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

function request(): ChatGptPromptRequest { return { sessionId: 'task-1', turnId: 'turn-1', prompt: 'hello' }; }

const recognizedApproval = { cardCount: 1, denyCount: 1, allowCount: 0, allowOnceCount: 1,
  alwaysAllowCount: 0, unknownCount: 0, revisionFingerprint: "approval-proof",
  cardFingerprint: "a".repeat(24), inputReceived: false };

class FixtureDriver implements ChatGptSurfaceDriver {
  current: ChatGptSurfaceSnapshot;
  readonly queued: ChatGptSurfaceSnapshot[] = [];
  activated: string[] = [];
  private notifySendActivated!: () => void;
  readonly sendActivated = new Promise<void>(resolve => { this.notifySendActivated = resolve; });
  connectorSelections: string[] = [];
  appendedTexts: string[] = [];
  corruptReadback = false;
  sendAppearsWhenComposerNonEmpty = false;
  failConnectorSelection = false;
  autoContextPreload = false;
  contextAcknowledgement: string | undefined;
  contextReplyOverride: string | undefined;
  escapeContextReceiptMarkdown = false;
  contextPlainReplyOverride: string | undefined;
  omitContextPlainFingerprint = false;
  connectorCatalogUnavailable = false;
  approvalCalls = 0;
  approvalDelays: number[] = [];
  approveRecognizedCard = false;
  approvalPreparedRevision: string | undefined;
  onActivated?: () => void;

  constructor(initial: ChatGptSurfaceSnapshot) {
    this.current = structuredClone(initial);
  }

  // Synthetic bodies in this state-machine fixture have no DOM. DOM/body integration is tested separately.
  private observation(): ChatGptSurfaceSnapshot {
    const snapshot = structuredClone(this.current);
    return { ...snapshot, turns: snapshot.turns.map(turn => turn.role === "assistant" && turn.bodyProof === undefined && turn.text !== undefined
      ? { ...turn, bodyProof: { version: 1, digest: turn.contentFingerprint ?? hash(turn.text) } } : turn) };
  }

  async observe(): Promise<ChatGptSurfaceSnapshot> {
    return this.observation();
  }

  async dismissTransientUi(): Promise<void> {}

  async processApprovalCard(_mode: unknown, _signal?: AbortSignal, delayMs = 0, expected?: { cardFingerprint: string; revisionFingerprint: string }): ReturnType<NonNullable<ChatGptSurfaceDriver["processApprovalCard"]>> {
    this.approvalCalls += 1;
    this.approvalDelays.push(delayMs);
    return this.approveRecognizedCard
      ? { status: "dispatched", reason: "allow_once", cardFingerprint: expected!.cardFingerprint,
        ...(this.approvalPreparedRevision ? { revisionFingerprint: this.approvalPreparedRevision } : {}) }
      : { status: "none", reason: "absent" };
  }

  async replaceComposerText(composerKey: string, text: string): Promise<void> {
    const composers = this.current.composers.map(composer => composer.key === composerKey
      ? {
          ...composer,
          textLength: text.length,
          textFingerprint: this.corruptReadback ? hash(`${text}!`) : hash(text),
          connectorFingerprints: [],
        }
      : composer);
    let sendControls = this.current.sendControls.map(control => control.composerKey === composerKey
      ? { ...control, enabled: true }
      : control);
    if (this.sendAppearsWhenComposerNonEmpty) {
      sendControls = text.length > 0
        ? [{
            key: "send-readiness-probe",
            composerKey,
            visible: true,
            enabled: true,
            semantic: "send" as const,
          }]
        : [];
    }
    this.current = {
      ...this.current,
      revision: `${this.current.revision}:filled`,
      composers,
      sendControls,
    };
  }

  async clearComposerText(composerKey: string): Promise<void> {
    await this.replaceComposerText(composerKey, "");
  }

  async appendComposerText(composerKey: string, text: string): Promise<void> {
    this.appendedTexts.push(text);
    const normalized = text.startsWith(" ") ? text.slice(1) : text;
    const composers = this.current.composers.map(composer => composer.key === composerKey
      ? {
          ...composer,
          textLength: normalized.length,
          textFingerprint: this.corruptReadback ? hash(`${normalized}!`) : hash(normalized),
        }
      : composer);
    this.current = {
      ...this.current,
      revision: `${this.current.revision}:appended`,
      composers,
      sendControls: this.current.sendControls.map(control => control.composerKey === composerKey
        ? { ...control, enabled: true }
        : control),
    };
  }

  async selectConnector(composerKey: string, connectorName: string, _signal?: AbortSignal, drafts?: import("@tela/browser-host").ComposerDraftStore): Promise<void> {
    this.connectorSelections.push(connectorName);
    if (this.connectorCatalogUnavailable) {
      throw new ChatGptConnectorCatalogUnavailableError();
    }
    if (this.failConnectorSelection) {
      const mention = `@${connectorName}`;
      const record = drafts?.begin(new URL(this.current.url).origin + new URL(this.current.url).pathname, "mention", mention, connectorName);
      this.current = {
        ...this.current,
        revision: `${this.current.revision}:connector-failed`,
        composers: this.current.composers.map(composer => composer.key === composerKey
          ? {
              ...composer,
              textLength: mention.length,
              textFingerprint: hash(mention),
            }
          : composer),
      };
      if (record) {
        await this.clearComposerText(composerKey);
        drafts!.finish(record, true);
      } else {
        // Explicit probe test uses a fixture without a persisted store.
        await this.clearComposerText(composerKey);
      }
      throw new Error("fixture connector selection failed");
    }
    this.current = {
      ...this.current,
      revision: `${this.current.revision}:connector`,
      composers: this.current.composers.map(composer => composer.key === composerKey
        ? { ...composer, connectorFingerprints: [hash(connectorName)] }
        : composer),
    };
  }

  async activateSend(controlKey: string): Promise<void> {
    this.activated.push(controlKey);
    this.notifySendActivated();
    this.onActivated?.();
    if (this.autoContextPreload && this.contextAcknowledgement) {
      const userKey = "user:context-preload";
      const accepted: ChatGptSurfaceSnapshot = {
        ...this.current,
        revision: `${this.current.revision}:accepted-preload`,
        composers: this.current.composers.map(composer => {
          const { textFingerprint: _textFingerprint, ...rest } = composer;
          return {
            ...rest,
            textLength: 0,
            connectorFingerprints: [],
            attachmentNames: [],
          };
        }),
        turns: [
          ...this.current.turns,
          { key: userKey, role: "user" },
        ],
      };
      const completed: ChatGptSurfaceSnapshot = {
        ...accepted,
        revision: `${accepted.revision}:assistant-complete`,
        turns: [
          ...accepted.turns,
          {
            key: "assistant:context-preload",
            role: "assistant",
            parentUserTurnKey: userKey,
            phase: "complete",
            text: this.contextReplyOverride ?? (this.escapeContextReceiptMarkdown
              ? this.contextAcknowledgement.replaceAll("_", "\\_") : this.contextAcknowledgement),
            ...(!this.omitContextPlainFingerprint ? {
              plainBodyFingerprint: hash(this.contextPlainReplyOverride ?? this.contextReplyOverride ?? this.contextAcknowledgement),
            } : {}),
          },
        ],
      };
      this.current = structuredClone(accepted);
      this.queued.push(completed);
    }
  }

  async waitForChange(afterRevision: string): Promise<ChatGptSurfaceSnapshot> {
    if (this.current.revision !== afterRevision) return this.observation();
    const next = this.queued.shift();
    if (!next) throw new Error("fixture driver has no queued browser change");
    this.current = structuredClone(next);
    return this.observation();
  }
}

/** Inject only the network events already classified by the host listener. */
class FixturePostStream {
  private readonly emitter = new EventEmitter();
  private readonly events: BrowserNetworkPostEvent[] = [];
  private revision = 0;
  started = false;
  begin(): BrowserNetworkPostWindow {
    this.started = true;
    return {
      snapshot: () => ({ revision: this.revision, events: [...this.events], overflowed: false }),
      waitForChange: async (revision, signal) => {
        if (revision === this.revision) await once(this.emitter, "changed", { ...(signal ? { signal } : {}) });
      },
      close: () => { this.started = false; this.emitter.emit("changed"); },
    };
  }
  push(event: BrowserNetworkPostEvent) {
    if (!this.started) throw Error("fixture network window is not active");
    this.events.push(event);
    this.revision++;
    this.emitter.emit("changed");
  }
}

test("a remounted new ChatGPT chat accepts one 2xx SSE send without an author payload or early assistant, then recovers the final", async () => {
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  const stream = new FixturePostStream();
  const ownership = new AbortController();
  const inputOwner = {
    current: () => ({ revision: 1, available: true, signal: ownership.signal }),
    observationCurrent: () => ({ revision: 1, available: true, pending: false }),
  };
  const surface = await leaseFor(driver, inputOwner, capability => capability === BROWSER_NETWORK_POSTS ? stream : undefined);
  const provider = new ChatGptSemanticProvider();
  const conversation = "00000000-1111-2222-3333-444444444444";
  driver.onActivated = () => {
    const consumed = acceptedSnapshot(driver, "unreadable-user");
    const author = { key: "unreadable-user", role: "user" as const, lineageAnchor: "same-logical-turn",
      userPayloadReason: "author_payload_unavailable", userPayloadStructure: { rootCount: 0, outerLength: 1345 } };
    driver.queued.push({ ...consumed, revision: "first-author-unreadable", turns: [author] });
    driver.queued.push({ ...consumed, revision: "hydrated-author-unmounted", url: "https://chatgpt.com/c/" + conversation,
      turns: [] });
    const now = Date.now();
    stream.push({ requestId: 91, stage: "sent", timestampMs: now, conversationPost: true, streamCandidate: false });
    stream.push({ requestId: 91, stage: "response", timestampMs: now + 1,
      conversationPost: true, streamCandidate: true, httpStatus: 200 });
  };
  try {
    const accepted = await provider.submitPrompt(surface.lease, request());
    expect(accepted).toMatchObject({ state: "proven", evidence: [expect.stringContaining("one owned post-activation conversation POST")] });
    if (accepted.state !== "proven") return;
    expect(driver.current.turns).toEqual([]);
    expect(driver.current.url).toBe("https://chatgpt.com/c/" + conversation);
    expect(driver.activated).toEqual(["send-main"]);
    driver.queued.push({ ...driver.current, revision: "late-assistant", turns: [{
      key: "assistant-late", role: "assistant", parentUserTurnKey: "unreadable-user",
      lineageAnchor: "same-logical-turn", phase: "complete", text: "verified final",
    }] });
    const result = await provider.waitForTurnEvent(surface.lease, accepted.value);
    expect(result).toMatchObject({ state: "proven", value: { kind: "completed", answer: "verified final" } });
    expect(driver.activated).toHaveLength(1);
    expect(stream.started).toBe(false);
  } finally { await surface.host.close(); }
});

test("network submission proof excludes pre-activation streams, title/auxiliary POSTs, duplicate sends and non-2xx responses", () => {
  const base = 1000;
  const sent: BrowserNetworkPostEvent = { requestId: 7, stage: "sent", timestampMs: base,
    conversationPost: true, streamCandidate: false };
  const response: BrowserNetworkPostEvent = { ...sent, stage: "response", timestampMs: base + 1,
    streamCandidate: true, httpStatus: 200 };
  const snapshot = (events: BrowserNetworkPostEvent[], overflowed = false) => ({ revision: events.length, events, overflowed });
  const inline = [sent, response].map(event => ({ ...event, conversationPost: false, steeringPost: true as const, streamCandidate: false }));
  expect(acceptedPost(snapshot(inline), base, "steeringPost")).toBe(true);
  expect(chatGptNetworkSendAccepted(snapshot(inline), base)).toBe(false);
  expect(acceptedPost(snapshot([sent, response]), base, "steeringPost")).toBe(false);
  expect(chatGptNetworkSendAccepted(snapshot([sent, response]), base)).toBe(true);
  expect(chatGptNetworkSendAccepted(snapshot([sent, response]), base + 1)).toBe(false);
  expect(chatGptNetworkSendAccepted(snapshot([response]), base)).toBe(false);
  expect(chatGptNetworkSendAccepted(snapshot([{ ...sent, conversationPost: false },
    { ...response, conversationPost: false }]), base)).toBe(false);
  // A title-generation SSE POST cannot prove the send; unrelated POSTs do not
  // turn one real conversation request into two conversation sends either.
  expect(chatGptNetworkSendAccepted(snapshot([sent, response,
    { ...sent, requestId: 8, conversationPost: false },
    { ...response, requestId: 8, conversationPost: false }]), base)).toBe(true);
  expect(chatGptNetworkSendAccepted(snapshot([sent, response,
    { ...sent, requestId: 8, timestampMs: base + 2 },
    { ...response, requestId: 8, timestampMs: base + 3 }]), base)).toBe(false);
  expect(chatGptNetworkSendAccepted(snapshot([sent, response,
    { ...response, requestId: 8, timestampMs: base + 2 }]), base)).toBe(false);
  expect(chatGptNetworkSendAccepted(snapshot([sent, response], true), base)).toBe(false);
  expect(chatGptNetworkSendAccepted(snapshot([sent, { ...response, httpStatus: 429 }]), base)).toBe(false);
  expect(chatGptNetworkSendAccepted(snapshot([sent, { ...response, streamCandidate: false }]), base)).toBe(false);
});

async function leaseFor(driver: FixtureDriver, inputOwner?: { current(): { revision: number; available: boolean; signal: AbortSignal }; observationCurrent?(): { revision: number; available: boolean; pending: boolean }; manualStopCurrent?(): AbortSignal }, extraCapability?: (capability: unknown) => unknown) {
  const host = new ControlledBrowserHost(async () => ({
    async navigate() {},
    async reveal() {},
    async hide() {},
    async close() {},
    capability(capability) {
      return capability === CHATGPT_SURFACE_DRIVER ? driver as never : capability === BROWSER_INPUT_OWNERSHIP ? inputOwner as never : extraCapability?.(capability) as never;
    },
  }));
  const lease = await host.acquire({ taskId: "task-1", epochId: "task-1" });
  return { host, lease };
}

function acceptedSnapshot(
  driver: FixtureDriver,
  userTurnKey = "user-turn-1",
  duplicate = false,
): ChatGptSurfaceSnapshot {
  const composer = driver.current.composers[0]!;
  const match = {
    key: userTurnKey,
    role: "user" as const,
    ...(composer.textFingerprint ? { contentFingerprint: composer.textFingerprint } : {}),
  };
  return {
    ...driver.current,
    revision: "accepted-1",
    composers: driver.current.composers.map(({ textFingerprint: _text, ...rest }) => ({ ...rest, textLength: 0, connectorFingerprints: [] })),
    turns: duplicate ? [match, { ...match, key: "user-turn-2" }] : [match],
  };
}

const recoveryId = "00000000-1111-2222-3333-444444444444";
const recoveryEvidence = {
  questionFingerprint: hash("hello"), baselineUserKeys: ["old-key"],
  baselineLineageAnchors: ["old-anchor"], baselineComplete: true,
  conversationId: recoveryId,
};

test("reconciliation adopts a remounted baseline only with a unique exact new author and paired assistant", () => {
  const snapshot: ChatGptSurfaceSnapshot = {
    ...fixture("ready-new-chat"), url: "https://chatgpt.com/c/" + recoveryId,
    turns: [
      { key: "remounted-old", role: "user", lineageAnchor: "old-anchor" },
      { key: "new-key", role: "user", lineageAnchor: "new-anchor", contentFingerprint: hash("hello") },
      { key: "new-assistant", role: "assistant", parentUserTurnKey: "new-key", lineageAnchor: "new-anchor", phase: "streaming" },
    ],
  };
  expect(reconcileChatGptSnapshot(snapshot, recoveryEvidence)).toMatchObject({ state: "adopted", user: { key: "new-key" } });
  expect(reconcileChatGptSnapshot({ ...snapshot, turns: [...snapshot.turns,
    { key: "another", role: "user", contentFingerprint: hash("hello") }] }, recoveryEvidence))
    .toEqual({ state: "unconfirmed", reason: "candidate_multiple" });
  expect(reconcileChatGptSnapshot({ ...snapshot, turns: snapshot.turns.map(turn => turn.key === "new-key"
    ? { ...turn, contentFingerprint: hash("different") } : turn) }, recoveryEvidence))
    .toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });
  expect(reconcileChatGptSnapshot(snapshot, (({ conversationId: _id, ...rest }) => rest)(recoveryEvidence)))
    .toEqual({ state: "unconfirmed", reason: "conversation_missing" });
});

test("one long rendered Markdown author is accepted and recovered with the same comparison; a foreign or competing author is rejected", async () => {
  const prompt = ("## 요청\n- **본문**을 `그대로` 처리\n- 새 줄의 내용도 확인\n").repeat(65);
  const normalized = hash(comparableAuthorText(prompt));
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider();
  const checkpoints: ChatGptTurnRecovery[] = [];
  try {
    const submitting = provider.submitPrompt(surface.lease, { ...request(), prompt,
      onRecoveryCheckpoint: async checkpoint => { checkpoints.push(checkpoint); } });
    await driver.sendActivated;
    const seen = acceptedSnapshot(driver);
    const user = { ...seen.turns[0]!, lineageAnchor: "logical-long-user", contentFingerprint: hash("rendered preview"),
      presentationFingerprints: [hash("different serialization"), normalized],
      richPresentation: true as const,
      userPayloadReason: "author_payload", userPayloadStructure: { rootCount: 1 } };
    const answer = { key: "rendered-answer", role: "assistant" as const, parentUserTurnKey: user.key,
      lineageAnchor: user.lineageAnchor, phase: "complete" as const, text: "완료" };
    driver.queued.push({ ...seen, revision: "hydrated-rich-body", url: "https://chatgpt.com/c/" + recoveryId,
      turns: [user, answer] });
    const accepted = await submitting;
    expect(accepted.state).toBe("proven");
    expect(driver.activated).toHaveLength(1);
    const checkpoint = checkpoints.at(-1)!;
    expect(checkpoint).toMatchObject({ questionFingerprint: hash(prompt), presentationFingerprint: normalized,
      conversationId: recoveryId, baselineComplete: true });
    expect(reconcileChatGptSnapshot(driver.current, checkpoint)).toMatchObject({ state: "adopted", user: { key: user.key } });
    const { presentationFingerprint: _presentation, ...legacyCheckpoint } = checkpoint;
    expect(reconcileChatGptSnapshot(driver.current, legacyCheckpoint))
      .toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });
    const { richPresentation: _rich, ...plainOtherTurn } = user;
    expect(reconcileChatGptSnapshot({ ...driver.current, turns: [plainOtherTurn, answer] }, checkpoint))
      .toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });
    const another = { ...user, key: "foreign", lineageAnchor: "other-logical", contentFingerprint: hash("different body"),
      presentationFingerprints: [hash(comparableAuthorText(prompt.replace("새 줄의 내용", "다른 요청의 내용")))] };
    expect(reconcileChatGptSnapshot({ ...driver.current, turns: [another, { ...answer, parentUserTurnKey: another.key,
      lineageAnchor: another.lineageAnchor }] }, checkpoint)).toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });
    expect(reconcileChatGptSnapshot({ ...driver.current, turns: [user, another, answer] }, checkpoint))
      .toEqual({ state: "unconfirmed", reason: "candidate_multiple" });
    expect(reconcileChatGptSnapshot({ ...driver.current, turns: [{ ...user,
      presentationFingerprints: [normalized, normalized] }, answer] }, checkpoint))
      .toEqual({ state: "unconfirmed", reason: "fingerprint_mismatch" });

    const recoveredDriver = new FixtureDriver(driver.current);
    const recoveredSurface = await leaseFor(recoveredDriver);
    try {
      const receiver = new ChatGptSemanticProvider();
      const adopted = await receiver.reconcilePrompt(recoveredSurface.lease, { sessionId: "task-1",
        turnId: "turn-1", recovery: checkpoint });
      expect(adopted.state).toBe("adopted");
      if (adopted.state === "adopted") {
        const event = await receiver.waitForTurnEvent(recoveredSurface.lease, adopted.handle);
        expect(event).toMatchObject({ state: "proven", value: { kind: "completed", answer: "완료" } });
      }
      expect(recoveredDriver.activated).toEqual([]);
    } finally { await recoveredSurface.host.close(); }
  } finally { await surface.host.close(); }
});

test("read-only reconciliation keeps automatic approval observation alive without submitting", async () => {
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  driver.approveRecognizedCard = true;
  driver.current = { ...driver.current, url: "https://chatgpt.com/c/" + recoveryId,
    revision: "recovered", turns: [
      { key: "new-key", role: "user", lineageAnchor: "new-anchor", contentFingerprint: hash("hello") },
      { key: "assistant", role: "assistant", parentUserTurnKey: "new-key", lineageAnchor: "new-anchor", phase: "tool-wait" },
    ] };
  const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "full_access" });
  try {
    const adopted = await provider.reconcilePrompt(surface.lease, {
      sessionId: "task-1", turnId: "turn-1", recovery: recoveryEvidence,
    });
    expect(adopted.state).toBe("adopted");
    if (adopted.state !== "adopted") return;
    driver.queued.push({ ...driver.current, revision: "approval-recovered", approval: recognizedApproval });
    driver.queued.push({ ...driver.current, revision: "completed-recovered", turns: [driver.current.turns[0]!,
      { key: "assistant", role: "assistant", parentUserTurnKey: "new-key", lineageAnchor: "new-anchor",
        phase: "complete", text: "recovered answer" }] });
    let result = await provider.waitForTurnEvent(surface.lease, adopted.handle);
    while (result.state === "proven" && result.value.kind === "progress") {
      result = await provider.waitForTurnEvent(surface.lease, adopted.handle);
    }
    expect(result).toMatchObject({ state: "proven", value: { kind: "completed", answer: "recovered answer" } });
    expect(driver.approvalCalls).toBe(1);
    expect(driver.activated).toEqual([]);
    expect(driver.appendedTexts).toEqual([]);
    expect(driver.connectorSelections).toEqual([]);
  } finally { await surface.host.close(); }
});

describe("ChatGPT semantic provider", () => {

  test("submission waits for an author payload instead of borrowing composer proof for an empty bubble", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      const accepted = acceptedSnapshot(driver);
      driver.queued.push({ ...accepted, revision: "author-not-mounted", turns: accepted.turns.map(turn => {
        const { contentFingerprint: _proof, ...unavailable } = turn; return unavailable;
      }) }, { ...accepted, revision: "author-restored" });
      expect((await submitting).state).toBe("proven");
      expect(driver.current.revision).toBe("author-restored");
      expect(driver.activated).toHaveLength(1);
    } finally { await surface.host.close(); }
  });

  test("proves capabilities only from one owned composer and one matching send control", async () => {
    const ready = new FixtureDriver(fixture("ready-new-chat"));
    const readySurface = await leaseFor(ready);
    const provider = new ChatGptSemanticProvider();
    try {
      const observed = await provider.observeCapabilities(readySurface.lease);
      expect(observed.state).toBe("proven");
      if (observed.state === "proven") {
        expect([...observed.value.observed]).toEqual(["composer", "send"]);
      }
    } finally {
      await readySurface.host.close();
    }

    const ambiguous = new FixtureDriver(fixture("ambiguous-composer"));
    const ambiguousSurface = await leaseFor(ambiguous);
    try {
      const observed = await provider.observeCapabilities(ambiguousSurface.lease);
      expect(observed.state).toBe("ambiguous");
      if (observed.state === "ambiguous") expect(observed.reason).toBe("composer_multiple");
    } finally {
      await ambiguousSurface.host.close();
    }
  });

  test("readiness never types a probe when send appears only after the real payload", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.current = {
      ...driver.current,
      composers: driver.current.composers.map(composer => {
        const { textFingerprint: _textFingerprint, ...rest } = composer;
        return { ...rest, textLength: 0 };
      }),
      sendControls: [],
    };
    driver.sendAppearsWhenComposerNonEmpty = true;
    let composerWrites = 0;
    const fill = driver.replaceComposerText.bind(driver);
    driver.replaceComposerText = async (...args) => { composerWrites++; return fill(...args); };
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const observed = await provider.observeCapabilities(surface.lease);
      expect(observed.state).toBe("proven");
      if (observed.state === "proven") {
        expect([...observed.value.observed]).toEqual(["composer"]);
      }
      expect(driver.current.composers[0]?.textLength).toBe(0);
      expect(driver.current.sendControls).toEqual([]);
      expect(driver.activated).toEqual([]);
      expect(composerWrites).toBe(0);
    } finally {
      await surface.host.close();
    }
  });

  test("waits on semantic DOM change for a composer that appears after page hydration", async () => {
    const ready = fixture("ready-new-chat");
    const driver = new FixtureDriver({
      ...ready,
      revision: "hydrating",
      composers: [],
      sendControls: [],
    });
    driver.queued.push(ready);
    const surface = await leaseFor(driver);
    try {
      const observed = await new ChatGptSemanticProvider().observeCapabilities(surface.lease);
      expect(observed.state).toBe("proven");
    } finally {
      await surface.host.close();
    }
  });

  test("waits for transient composer text to settle empty before readiness proof", async () => {
    const ready = fixture("ready-new-chat");
    const transient = {
      ...ready,
      revision: "hydrating-text",
      composers: ready.composers.map(composer => ({
        ...composer,
        textLength: 1,
        textFingerprint: hash("\u200b"),
      })),
      sendControls: [],
    };
    const driver = new FixtureDriver(transient);
    driver.queued.push({ ...ready, sendControls: [] });
    driver.sendAppearsWhenComposerNonEmpty = true;
    const surface = await leaseFor(driver);
    try {
      const observed = await new ChatGptSemanticProvider().observeCapabilities(surface.lease);
      expect(observed.state).toBe("proven");
      expect(driver.current.composers[0]?.textLength).toBe(0);
    } finally {
      await surface.host.close();
    }
  });

  test("readiness and submit both refuse a persistent non-empty composer draft", async () => {
    const ready = fixture("ready-new-chat");
    const draft = {
      ...ready,
      composers: ready.composers.map(composer => ({
        ...composer,
        textLength: 5,
        textFingerprint: hash("draft"),
      })),
    };
    const driver = new FixtureDriver(draft);
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const observed = await provider.observeCapabilities(surface.lease);
      expect(observed.state).toBe("probable");
      await expect(provider.submitPrompt(surface.lease, request()))
        .rejects.toThrow("refuses to overwrite a non-empty composer draft");
      expect(driver.activated).toEqual([]);
    } finally {
      await surface.host.close();
    }
  });

  test("submit proves exact composer readback and exactly one new stable user turn", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));

      const observed = await submitting;
      expect(observed.state).toBe("proven");
      if (observed.state === "proven") {
        expect(observed.value.providerTurnId).toBe("user-turn-1");
      }
      expect(driver.activated).toEqual(["send-main"]);
    } finally {
      await surface.host.close();
    }
  });

  test("a failed durable send record clears the prepared composer without activating send", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      await expect(provider.submitPrompt(surface.lease, {
        ...request(),
        async beforeSend() {
          expect(driver.current.composers[0]?.textLength).toBeGreaterThan(0);
          expect(driver.activated).toEqual([]);
          throw new Error("Could not record Web submission");
        },
      })).rejects.toThrow("Could not record Web submission");
      expect(driver.current.composers[0]?.textLength).toBe(0);
      expect(driver.activated).toEqual([]);
    } finally {
      await surface.host.close();
    }
  });

  test("tool-free submission refuses a connector retained from browser state", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.current = {
      ...driver.current,
      composers: driver.current.composers.map(composer => ({
        ...composer,
        connectorFingerprints: [hash("Some Connector")],
      })),
    };
    const surface = await leaseFor(driver);
    try {
      await expect(new ChatGptSemanticProvider().submitPrompt(surface.lease, request()))
        .rejects.toThrow("tool-free ChatGPT semantic submit refuses a selected connector");
      expect(driver.activated).toEqual([]);
    } finally {
      await surface.host.close();
    }
  });

  test("submit waits for the exact author when the first renderer read disagrees", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      const accepted = acceptedSnapshot(driver);
      driver.queued.push({
        ...accepted,
        turns: accepted.turns.map(turn => turn.role === "user"
          ? { ...turn, contentFingerprint: hash("renderer-normalized") }
          : turn),
      });

      driver.queued.push({ ...accepted, revision: "exact-author" });
      const observed = await submitting;
      expect(observed.state).toBe("proven");
      if (observed.state === "proven") {
        expect(observed.value.providerTurnId).toBe("user-turn-1");
        expect(observed.evidence).toEqual([
          "one new stable user turn acknowledges the exact submitted payload fingerprint",
        ]);
      }
      expect(driver.activated).toEqual(["send-main"]);
    } finally {
      await surface.host.close();
    }
  });

  test("completed owned body keeps Markdown presentation separate from its unformatted text", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw new Error("fixture");
      const user = driver.current.turns.find(turn=>turn.role === "user")!;
      driver.queued.push({...driver.current,revision:"owned-complete",turns:[user,{
        key:"owned-assistant",role:"assistant",parentUserTurnKey:user.key,phase:"complete",
        text:"**file\\_name** `value`",plainBodyText:"file_name value",
      }]});
      const result = await provider.waitForTurnEvent(surface.lease,submitted.value);
      expect(result.state === "proven" && result.value).toMatchObject({
        kind:"completed",answer:"**file\\_name** `value`",plainAnswer:"file_name value",
      });
    } finally { await surface.host.close(); }
  });

  test("accepted turn survives ChatGPT provisional-key hydration without changing provider identity", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver, "provisional-user-turn"));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw new Error("expected proven submit fixture");

      driver.queued.push({
        ...driver.current,
        revision: "hydrated-complete",
        turns: [{ ...driver.current.turns.find(turn => turn.role === "user")!, key: "stable-user-turn" }, {
          key: "assistant-stable",
          role: "assistant",
          parentUserTurnKey: "stable-user-turn",
          phase: "complete",
          text: "hydrated-final",
        }],
      });
      const completed = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(completed).toEqual({
        state: "proven",
        value: {
          kind: "completed",
          providerTurnId: "provisional-user-turn",
          answer: "hydrated-final",
        },
        evidence: ["one assistant descendant reached complete state"],
      });
    } finally {
      await surface.host.close();
    }
  });

  test.each(["other-conversation", "other-request", "missing-user", "same-parent-missing-user", "same-key-other-request", "same-request-other-conversation"] as const)(
    "unrelated answer cannot complete an accepted request: %s", async mode => {
      const driver = new FixtureDriver(fixture("ready-new-chat"));
      const surface = await leaseFor(driver);
      const provider = new ChatGptSemanticProvider();
      try {
        const submitting = provider.submitPrompt(surface.lease, request());
        while (driver.current.revision === "r1") await Promise.resolve();
        driver.queued.push({ ...acceptedSnapshot(driver), url: "https://chatgpt.com/c/accepted" });
        const submitted = await submitting;
        if (submitted.state !== "proven") throw new Error("fixture");
        const user = driver.current.turns.find(turn => turn.role === "user")!;
        driver.queued.push({ ...driver.current, revision: "foreign-final",
          url: mode.includes("other-conversation") ? "https://chatgpt.com/c/other" : driver.current.url,
          turns: [ ...(mode.includes("missing-user") ? [] : [{ ...user,
            key: mode === "same-key-other-request" || mode === "same-request-other-conversation" ? user.key : "foreign-user",
            contentFingerprint: mode === "same-request-other-conversation" ? user.contentFingerprint! : hash("different request") }]),
            { key: "foreign-assistant", role: "assistant",
              parentUserTurnKey: mode.startsWith("same-") ? user.key : "foreign-user", phase: "complete", text: "wrong answer" } ],
        });
        if (mode.includes("missing-user")) {
          driver.queued.push({ ...driver.current, revision: "identity-restored", turns: [user, {
            key: "owned-assistant", role: "assistant", parentUserTurnKey: user.key,
            phase: "complete", text: "verified answer",
          }] });
          const result = await provider.waitForTurnEvent(surface.lease, submitted.value);
          expect(result.state === "proven" && result.value).toMatchObject({ kind: "completed", answer: "verified answer" });
        } else if (mode === 'same-request-other-conversation') {
          // The foreign frame is not deliverable; a subsequent exact return is.
          driver.queued.push({ ...driver.current, revision: 'original-restored',
            url: 'https://chatgpt.com/c/accepted', turns: [user, {
              key: 'owned-assistant', role: 'assistant', parentUserTurnKey: user.key,
              phase: 'complete', text: 'original owned answer',
            }] });
          const result = await provider.waitForTurnEvent(surface.lease, submitted.value);
          expect(result.state === 'proven' && result.value).toMatchObject({kind:'completed',answer:'original owned answer'});
        } else {
          await expect(provider.waitForTurnEvent(surface.lease, submitted.value)).rejects.toThrow(/identity|conversation/);
        }
      } finally { await surface.host.close(); }
    },
  );

  test.each(['same-anchor', 'different-document', 'different-conversation', 'changed-user'] as const)(
    "accepted logical lineage remains scoped when user is unrendered: %s", async mode => {
      const driver = new FixtureDriver(fixture('ready-new-chat'));
      const surface = await leaseFor(driver);
      const provider = new ChatGptSemanticProvider();
      try {
        const submitting = provider.submitPrompt(surface.lease, request());
        while (driver.current.revision === 'r1') await Promise.resolve();
        const accepted = acceptedSnapshot(driver, 'user:logical');
        const anchor = hash('synthetic-document/logical-turn');
        driver.queued.push({ ...accepted, turns: accepted.turns.map(turn => ({ ...turn, lineageAnchor: anchor })),
          url: 'https://chatgpt.com/c/accepted' });
        const submitted = await submitting;
        if (submitted.state !== 'proven') throw Error('fixture submission');
        const user = driver.current.turns.find(turn => turn.role === 'user')!;
        const assistant = { key: 'assistant:logical', role: 'assistant' as const, parentUserTurnKey: user.key,
          lineageAnchor: mode === 'different-document' ? hash('other-document/logical-turn') : anchor,
          phase: 'complete' as const, text: 'synthetic owned answer' };
        driver.queued.push({ ...driver.current, revision: 'hydrated',
          url: mode === 'different-conversation' ? 'https://chatgpt.com/c/foreign' : driver.current.url,
          turns: mode === 'changed-user' ? [{ ...user, contentFingerprint: hash('foreign request') }, assistant] : [assistant],
        });
        if (mode === 'different-conversation') {
          driver.queued.push({...driver.current,revision:'same-document-original-restored',
            url:'https://chatgpt.com/c/accepted',turns:[user,{...assistant,text:'verified original answer'}]});
          const result=await provider.waitForTurnEvent(surface.lease,submitted.value);
          expect(result.state==='proven'&&result.value).toMatchObject({kind:'completed',answer:'verified original answer'});
        } else if (mode === 'changed-user') {
          await expect(provider.waitForTurnEvent(surface.lease, submitted.value)).rejects.toThrow(/conversation|identity/);
        } else {
          if (mode === 'different-document') driver.queued.push({ ...driver.current, revision: 'restored',
            turns: [user, { ...assistant, lineageAnchor: anchor, text: 'restored owned answer' }] });
          const completed = await provider.waitForTurnEvent(surface.lease, submitted.value);
          expect(completed.state === 'proven' && completed.value).toMatchObject({ kind: 'completed',
            answer: mode === 'same-anchor' ? 'synthetic owned answer' : 'restored owned answer' });
        }
      } finally { await surface.host.close(); }
    },
  );

  test("new chat stays accepted when ChatGPT refills the composer after hydrating to /c/<id>", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      const filledComposer = driver.current.composers[0]!;
      const accepted = acceptedSnapshot(driver, "user:new-chat");
      // The send empties the owned composer before any user turn renders.
      driver.queued.push({ ...accepted, revision: "consumed", turns: [] });
      // Hydration remounts the composer and ChatGPT restores the sent text.
      driver.queued.push({ ...accepted, revision: "hydrated-refilled", url: "https://chatgpt.com/c/new-chat",
        composers: accepted.composers.map(item => ({ ...item, textLength: filledComposer.textLength,
          ...(filledComposer.textFingerprint ? { textFingerprint: filledComposer.textFingerprint } : {}) })),
        turns: accepted.turns });
      const submitted = await submitting;
      expect(submitted.state).toBe("proven");
      expect(driver.activated).toHaveLength(1);
    } finally {
      await surface.host.close();
    }
  });

  test("new chat is accepted when hydration remounts the composer before the first witness", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      const accepted = acceptedSnapshot(driver, "user:new-chat");
      // A warm page hydrates to /c/<id> at once: the first witness already shows
      // two empty composers whose positional keys no longer name the filled one.
      const empty = accepted.composers.map((item, index) => ({ ...item, key: "composer:" + index, textLength: 0 }));
      driver.queued.push({ ...accepted, revision: "hydrated-remounted", url: "https://chatgpt.com/c/new-chat",
        composers: [...empty, ...empty.map(item => ({ ...item, key: "composer:" + (empty.length + Number(item.key.slice(9))) }))] });
      const submitted = await submitting;
      expect(submitted.state).toBe("proven");
      expect(driver.activated).toHaveLength(1);
    } finally {
      await surface.host.close();
    }
  });

  test("a remounted composer that still holds text never proves consumption", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      const accepted = acceptedSnapshot(driver, "user:new-chat");
      const composers = accepted.composers.flatMap((item, index) => [
        { ...item, key: "composer:" + (2 * index), textLength: 0 },
        { ...item, key: "composer:" + (2 * index + 1), textLength: 12 },
      ]);
      driver.queued.push({ ...accepted, revision: "hydrated-draft-kept", url: "https://chatgpt.com/c/new-chat", composers });
      const submitted = await submitting.catch(() => undefined);
      expect(submitted?.state).not.toBe("proven");
      expect(driver.activated).toHaveLength(1);
    } finally {
      await surface.host.close();
    }
  });

  test("renderer rekey fails closed when more than one new assistant lineage appears", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver, "provisional-user-turn"));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw new Error("expected proven submit fixture");

      driver.queued.push({
        ...driver.current,
        revision: "ambiguous-hydration",
        turns: [
          { key: "assistant-a", role: "assistant", parentUserTurnKey: "stable-user-a", phase: "thinking" },
          { key: "assistant-b", role: "assistant", parentUserTurnKey: "stable-user-b", phase: "thinking" },
        ],
      });
      const observed = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(observed.state).toBe("ambiguous");
      if (observed.state === "ambiguous") {
        expect(observed.candidates).toHaveLength(2);
        expect(observed.reason).toBe("assistant_lineages_multiple");
      }
    } finally {
      await surface.host.close();
    }
  });

  test("public progress never consumes completion or authorizes a foreign conversation", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver); const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push({ ...acceptedSnapshot(driver), url: "https://chatgpt.com/c/accepted" });
      const submitted = await submitting;
      if (submitted.state !== "proven") throw new Error("fixture");
      driver.queued.push({ ...driver.current, revision: "public-progress-and-final", turns: [...driver.current.turns,
        { key: "assistant", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "complete", text: "final",
          publicProgress: ["Checked files", "Compared results"] }],
      });
      const progress = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(progress.state === "proven" && progress.value).toMatchObject({ kind: "progress", summary: "Checked files\n\nCompared results" });
      const final = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(final.state === "proven" && final.value).toMatchObject({ kind: "completed", answer: "final" });
    } finally { await surface.host.close(); }
  });

  test("appended public progress delivers only new rows while a changed row remains visible", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw Error("fixture submission");
      const users = driver.current.turns.filter(turn => turn.role === "user");
      const progress = (revision: string, rows: string[]) => {
        driver.queued.push({ ...driver.current, revision, turns: [...users, {
          key: "assistant", role: "assistant" as const, parentUserTurnKey: "user-turn-1",
          phase: "streaming" as const, publicProgress: rows,
        }] });
      };
      progress("first-row", ["Checking running task"]);
      expect(await provider.waitForTurnEvent(surface.lease, submitted.value)).toMatchObject({
        state: "proven", value: { kind: "progress", summary: "Checking running task" },
      });
      progress("second-row", ["Checking running task", "Inspecting result"]);
      expect(await provider.waitForTurnEvent(surface.lease, submitted.value)).toMatchObject({
        state: "proven", value: { kind: "progress", summary: "Inspecting result" },
      });
      progress("edited-row", ["Checking running task", "Inspected result"]);
      expect(await provider.waitForTurnEvent(surface.lease, submitted.value)).toMatchObject({
        state: "proven", value: { kind: "progress", summary: "Checking running task\n\nInspected result" },
      });
      driver.queued.push({ ...driver.current, revision: "completed", turns: [...users, {
        key: "assistant", role: "assistant", parentUserTurnKey: "user-turn-1",
        phase: "complete", text: "done", publicProgress: ["Checking running task", "Inspected result"],
      }] });
      expect(await provider.waitForTurnEvent(surface.lease, submitted.value)).toMatchObject({
        state: "proven", value: { kind: "completed", answer: "done" },
      });
    } finally { await surface.host.close(); }
  });

  test("title-only progress is diagnosed once without changing final delivery", async () => {
    const scratch=mkdtempSync(join(tmpdir(),"tela-title-only-"));
    const prior=process.env.TELA_DIAGNOSTIC_FILE;
    const file=join(scratch,"events.jsonl"); process.env.TELA_DIAGNOSTIC_FILE=file;
    const driver=new FixtureDriver(fixture("ready-new-chat"));
    const surface=await leaseFor(driver); const provider=new ChatGptSemanticProvider();
    try {
      const submitting=provider.submitPrompt(surface.lease,request());
      while(driver.current.revision==="r1")await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted=await submitting; if(submitted.state!=="proven")throw Error("fixture");
      const users=driver.current.turns.filter(row=>row.role==="user");
      const assistant={key:"assistant",role:"assistant" as const,parentUserTurnKey:"user-turn-1",phase:"streaming" as const,
        publicProgress:["Thinking"],progressProbe:{titleCount:1,descriptionCount:0}};
      driver.queued.push({...driver.current,revision:"title-only",turns:[...users,assistant]});
      expect(await provider.waitForTurnEvent(surface.lease,submitted.value)).toMatchObject({state:"proven",value:{kind:"progress",summary:"Thinking"}});
      driver.queued.push({...driver.current,revision:"new-title",turns:[...users,{...assistant,publicProgress:["Working"],progressProbe:{titleCount:1,descriptionCount:0,unmappedVisibleProsePresent:true}}]});
      expect(await provider.waitForTurnEvent(surface.lease,submitted.value)).toMatchObject({state:"proven",value:{kind:"progress",summary:"Working"}});
      driver.queued.push({...driver.current,revision:"finished",turns:[...users,{...assistant,phase:"complete",text:"done",publicProgress:["Working"],progressProbe:{titleCount:1,descriptionCount:0,unmappedVisibleProsePresent:true}}]});
      expect(await provider.waitForTurnEvent(surface.lease,submitted.value)).toMatchObject({state:"proven",value:{kind:"completed",answer:"done"}});
      const rows=readFileSync(file,"utf8").trim().split("\n").map(line=>JSON.parse(line));
      expect(rows.filter(row=>row.stage==="web_public_progress_title_only")).toHaveLength(1);
      expect(rows.filter(row=>row.stage==="web_public_progress_unmapped_prose")).toHaveLength(1);
    } finally {
      await surface.host.close();
      if(prior===undefined)delete process.env.TELA_DIAGNOSTIC_FILE;else process.env.TELA_DIAGNOSTIC_FILE=prior;
      rmSync(scratch,{recursive:true,force:true});
    }
  });

  test("submit allows ChatGPT to create its send control only after exact payload fill", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.current = { ...driver.current, sendControls: [] };
    driver.sendAppearsWhenComposerNonEmpty = true;
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const observed = await submitting;
      expect(observed.state).toBe("proven");
      expect(driver.activated).toEqual(["send-readiness-probe"]);
    } finally {
      await surface.host.close();
    }
  });

  test("composer readback mismatch does not activate send", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.corruptReadback = true;
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const observed = await provider.submitPrompt(surface.lease, request());
      expect(observed.state).toBe("probable");
      if (observed.state === "probable") expect(observed.reason).toBe("composer_readback_unproven");
      expect(driver.activated).toEqual([]);
    } finally {
      await surface.host.close();
    }
  });

  test("duplicate new user turns make submission ambiguous instead of guessing", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider();
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver, "user-turn-1", true));

      const observed = await submitting;
      expect(observed.state).toBe("ambiguous");
      if (observed.state === "ambiguous") {
        expect(observed.candidates).toHaveLength(2);
        expect(observed.reason).toBe("submission_user_turns_multiple");
      }
    } finally {
      await surface.host.close();
    }
  });

  test.each(["remounted-baseline-key", "two-distinct-new-users"] as const)(
    "multiple-user diagnostic distinguishes %s without accepting an ambiguous send", async scenario => {
      const driver = new FixtureDriver(fixture("ready-new-chat"));
      driver.current = { ...driver.current, turns: [{ key: "old-key", role: "user", lineageAnchor: "old-anchor" }] };
      const surface = await leaseFor(driver);
      const provider = new ChatGptSemanticProvider();
      const diagnostics: Record<string, string | number | boolean>[] = [];
      const stop = observeDiagnosticEvents(event => {
        if (event.stage === "web_submission_multiple_users_observed") diagnostics.push(event);
      });
      try {
        const submitting = provider.submitPrompt(surface.lease, request());
        while (driver.current.revision === "r1") await Promise.resolve();
        const newUser = { key: "new-key", role: "user" as const, lineageAnchor: "new-anchor",
          ...(driver.current.composers[0]!.textFingerprint
            ? { contentFingerprint: driver.current.composers[0]!.textFingerprint } : {}) };
        driver.queued.push({ ...driver.current, revision: "ambiguous-users", turns: scenario === "remounted-baseline-key"
          ? [{ key: "remounted-key", role: "user", lineageAnchor: "old-anchor" }, newUser]
          : [{ key: "old-key", role: "user", lineageAnchor: "old-anchor" }, newUser,
            { ...newUser, key: "second-new-key", lineageAnchor: "second-anchor" }] });
        const observed = await submitting;
        expect(observed.state).toBe("ambiguous");
        expect(driver.activated).toHaveLength(1);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]).toMatchObject({ reason_class: "submission_user_turns_multiple",
          baseline_user_count: 1, current_user_count: scenario === "remounted-baseline-key" ? 2 : 3,
          candidate_count: 2,
          retained_baseline_anchor_count: 1, candidate_baseline_anchor_count: scenario === "remounted-baseline-key" ? 1 : 0,
          candidate_distinct_anchor_count: 2, candidate_missing_anchor_count: 0 });
        expect(JSON.stringify(diagnostics)).not.toContain("old-anchor");
        expect(JSON.stringify(diagnostics)).not.toContain("new-key");
      } finally { stop?.(); await surface.host.close(); }
    });

  test.each([1, 3])("processes a pending approval before the assistant renders, card count %s", async cardCount => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.approveRecognizedCard = true;
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "full_access" });
    try {
      const pending = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await pending;
      if (submitted.state !== "proven") throw new Error("fixture submit failed");
      driver.queued.push({ ...driver.current, revision: "approval-without-assistant", approval: { ...recognizedApproval, cardCount } });
      driver.queued.push({ ...driver.current, revision: "after-approval", turns: [
        ...driver.current.turns, {key:"assistant-approved",role:"assistant",parentUserTurnKey:"user-turn-1",phase:"complete",text:"done"},
      ] });
      await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(driver.approvalCalls).toBe(1);
    } finally { await surface.host.close(); }
  });

  test("different owned approvals proceed without prior assistant text changes; the same card is never clicked twice", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.approveRecognizedCard = true;
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "full_access" });
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw Error("expected accepted Web turn");
      const owned = driver.current;
      const thinking = [...owned.turns, {
        key: "assistant-sequential", role: "assistant" as const, parentUserTurnKey: "user-turn-1",
        phase: "thinking" as const,
      }];
      for (let index = 0; index < 3; index++) {
        driver.queued.push({
          ...owned, revision: "approval-card-" + index,
          approval: { ...recognizedApproval,
            cardFingerprint: "card-" + index,
            revisionFingerprint: "card-proof-" + index },
          turns: thinking,
        });
        const dispatched = await provider.waitForTurnEvent(surface.lease, submitted.value);
        expect(dispatched.state === "proven" && dispatched.value).toMatchObject({
          kind: "progress", summary: "Approval click sent; waiting for the Web browser to receive and process it.",
        });
        expect(driver.approvalCalls).toBe(index + 1);
        driver.queued.push({ ...owned, revision: "card-cleared-" + index, turns: thinking });
        const cleared = await provider.waitForTurnEvent(surface.lease, submitted.value);
        expect(cleared.state === "proven" && cleared.value).toMatchObject({
          kind: "progress", summary: "Approval card cleared; waiting for the task to resume.",
        });
      }
      driver.queued.push({
        ...owned, revision: "previous-card-returned", turns: thinking,
        approval: { ...recognizedApproval, cardFingerprint: "card-0", revisionFingerprint: "card-proof-0" },
      });
      const returned = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(returned.state === "proven" && returned.value).toMatchObject({
        kind: "progress", summary: "Approval click sent; waiting for the Web browser to receive and process it.",
      });
      expect(driver.approvalCalls).toBe(3);
    } finally { await surface.host.close(); }
  });

  test("passes approval delay to the card driver during an active assistant turn", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.approveRecognizedCard = true;
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({
      approvalAutomationMode: "full_access",
      approvalAutomationDelayMs: 1,
    });
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw new Error("expected proven submit fixture");
      driver.queued.push({
        ...driver.current,
        revision: "approval-assistant-active",
        approval: recognizedApproval,
        turns: [
          ...driver.current.turns,
          {
            key: "assistant-approval",
            role: "assistant",
            parentUserTurnKey: "user-turn-1",
            phase: "thinking",
          },
        ],
      });
      driver.queued.push({
        ...driver.current,
        revision: "approval-complete",
        turns: [
          ...driver.current.turns,
          {
            key: "assistant-approval",
            role: "assistant",
            parentUserTurnKey: "user-turn-1",
            phase: "complete",
            text: "approved and finished",
          },
        ],
      });
      const dispatched = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(dispatched.state === "proven" && dispatched.value).toMatchObject({ kind: "progress",
        summary: "Approval click sent; waiting for the Web browser to receive and process it." });
      const cleared = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(cleared.state === "proven" && cleared.value).toMatchObject({ kind: "progress",
        summary: "Approval card cleared; waiting for the task to resume." });
      const progress = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(progress.state === "proven" && progress.value).toMatchObject({ kind: "progress",
        summary: "The Web task progressed after the approval card cleared." });
      const completed = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(driver.approvalCalls).toBe(1);
      expect(driver.approvalDelays).toEqual([1]);
      expect(completed).toEqual({
        state: "proven",
        value: {
          kind: "completed",
          providerTurnId: "user-turn-1",
          answer: "approved and finished",
        },
        evidence: ["one assistant descendant reached complete state"],
      });
      expect(() => new ChatGptSemanticProvider({ approvalAutomationDelayMs: 15_001 }))
        .toThrow("0-15000ms");
    } finally {
      await surface.host.close();
    }
  });


  test("owned assistant accepts a trusted scoped-choice receipt after the approval menu changed revision", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.approveRecognizedCard = true;
    driver.approvalPreparedRevision = "scoped-choice-proof";
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "full_access" });
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw new Error("fixture submit failed");
      const pendingCard: ChatGptSurfaceSnapshot = { ...driver.current, revision: "scope-card-pending",
        approval: recognizedApproval, turns: [...driver.current.turns, {
          key: "assistant-scope", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "thinking",
        }] };
      driver.queued.push(pendingCard);
      driver.queued.push({ ...pendingCard, revision: "scope-receipt", approval: {
        ...recognizedApproval, revisionFingerprint: "scoped-choice-proof",
      }, approvalInputReceipt: {
        cardFingerprint: recognizedApproval.cardFingerprint!,
        revisionFingerprint: "scoped-choice-proof",
      } });
      const next = async () => {
        const event = await provider.waitForTurnEvent(surface.lease, submitted.value);
        if (event.state !== "proven") throw Error("approval event unproven");
        return event.value;
      };
      expect(await next()).toMatchObject({ kind: "progress", summary: expect.stringContaining("Approval click sent") });
      expect(await next()).toMatchObject({
        kind: "progress", summary: "The Web browser received the approval click; the card is still pending.",
      });
      expect(driver.approvalCalls).toBe(1);
    } finally { await surface.host.close(); }
  });

  test("visible card without an exact snapshot proof stays manual", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.approveRecognizedCard = true;
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "full_access" });
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw new Error("fixture submit failed");
      const { cardFingerprint: _card, ...withoutIdentity } = recognizedApproval;
      driver.queued.push({ ...driver.current, revision: "unproven-card", approval: withoutIdentity });
      const event = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(event.state === "proven" && event.value).toMatchObject({ kind: "progress", summary: "Approval needed in the Web browser." });
      expect(driver.approvalCalls).toBe(0);
    } finally { await surface.host.close(); }
  });

  test("approval wait progress does not analyze card text", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.approveRecognizedCard = true;
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "off" });
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw new Error("fixture submit failed");
      driver.queued.push({ ...driver.current, revision: "approval-card", approval: recognizedApproval });
      const event = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(event.state === "proven" && event.value).toMatchObject({
        kind: "progress",
        summary: "Approval needed in the Web browser.",
      });
      expect(driver.approvalCalls).toBe(0);
    } finally { await surface.host.close(); }
  });


});


test("an owned stream failure ends the turn without opening another response or approving tools", async () => {
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "full_access" });
  try {
    const submitting = provider.submitPrompt(surface.lease, request());
    await driver.sendActivated;
    driver.queued.push(acceptedSnapshot(driver));
    const submitted = await submitting;
    if (submitted.state !== "proven") throw Error("expected fixture submit");
    const assistant = { key: "assistant", role: "assistant" as const, parentUserTurnKey: "user-turn-1" };
    const detail = "Error in message stream Retry";
    driver.queued.push({ ...driver.current, revision: "failed", approval: recognizedApproval,
      turns: [...driver.current.turns, { ...assistant, phase: "failed", failureDetail: detail }] });
    const result = await provider.waitForTurnEvent(surface.lease, submitted.value);
    expect(result.state === "proven" && result.value).toMatchObject({ kind: "failed", detail });
    await expect(provider.waitForTurnEvent(surface.lease, submitted.value)).rejects.toThrow("not bound");
    expect(driver.activated).toHaveLength(1);
    expect(driver.approvalCalls).toBe(0);
  } finally { await surface.host.close(); }
});

test("provider failure diagnostics retain shape but never the error text",async()=>{
 const driver=new FixtureDriver(fixture("ready-new-chat"));const surface=await leaseFor(driver);
 const provider=new ChatGptSemanticProvider();
 const rows:Record<string,unknown>[]=[];
 const stop=observeDiagnosticEvents(row=>{if(row.stage==="web_provider_failure_detail_classified")rows.push(row);});
 try {
  const pending=provider.submitPrompt(surface.lease,request());
  while(driver.current.revision==="r1")await Promise.resolve();
  driver.queued.push(acceptedSnapshot(driver));
  const submitted=await pending;if(submitted.state!=="proven")throw Error("fixture submit failed");
  const detail="The message you submitted was too long, please edit it and resubmit.";
  driver.queued.push({...driver.current,revision:"long-failure",turns:[...driver.current.turns,
   {key:"assistant",role:"assistant",parentUserTurnKey:"user-turn-1",phase:"failed",failureDetail:detail}]});
  const result=await provider.waitForTurnEvent(surface.lease,submitted.value);
  expect(result.state==="proven"&&result.value.kind).toBe("failed");
  expect(result.state==="proven"&&result.value).toMatchObject({kind:"failed",detail});
  expect(driver.activated).toHaveLength(1);
  expect(rows).toEqual([expect.objectContaining({reason_class:"message_too_long",detail_chars:detail.length,
   contains_length_term:true,contains_submission_term:true,phase:"direct",assistant_phase:"failed",
   matched_assistant_count:1,matched_failed_count:1,matched_complete_count:0,
   approval_pending:false,provider_internal_cause_available:false})]);
  expect(JSON.stringify(rows)).not.toContain(detail);
 }finally{stop?.();await surface.host.close();}
});

test("provider message-delivery timeouts retain their terminal reason", async () => {
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider();
  const rows: Record<string, unknown>[] = [];
  const stop = observeDiagnosticEvents(row => {
    if (row.stage === "web_provider_failure_detail_classified") rows.push(row);
  });
  const detail = "Message delivery timed out. Please try again later.";
  try {
    const pending = provider.submitPrompt(surface.lease, request());
    while (driver.current.revision === "r1") await Promise.resolve();
    driver.queued.push(acceptedSnapshot(driver));
    const submitted = await pending;
    if (submitted.state !== "proven") throw Error("expected accepted request");
    driver.queued.push({ ...driver.current, revision: "delivery-timeout", turns: [...driver.current.turns,
      { key: "assistant", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "failed", failureDetail: detail }] });
    const result = await provider.waitForTurnEvent(surface.lease, submitted.value);
    expect(result.state === "proven" && result.value).toMatchObject({ kind: "failed", detail });
    expect(rows).toEqual([expect.objectContaining({ reason_class: "message_delivery_timed_out",
      detail_chars: detail.length, contains_submission_term: true, phase: "direct", assistant_phase: "failed",
      matched_assistant_count: 1, matched_failed_count: 1, matched_complete_count: 0,
      provider_internal_cause_available: false })]);
    expect(JSON.stringify(rows)).not.toContain(detail);
  } finally {
    stop?.();
    await surface.host.close();
  }
});

test("standalone Korean delivery-timeout banner immediately fails the active latest turn without resending and guards stale/other/streaming cases", async () => {
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider();
  const rows: Record<string, unknown>[] = [];
  const stop = observeDiagnosticEvents(row => {
    if (row.stage === "web_provider_failure_detail_classified") rows.push(row);
  });
  const detail = "메시지 전송 시간이 초과되었습니다. 다시 시도하세요.";
  try {
    const pending = provider.submitPrompt(surface.lease, request());
    while (driver.current.revision === "r1") await Promise.resolve();
    driver.queued.push(acceptedSnapshot(driver));
    const submitted = await pending;
    if (submitted.state !== "proven") throw Error("expected accepted request");

    // 1. Streaming or a pending approval card must NOT trigger failure from standaloneError.
    driver.queued.push(
      {
        ...driver.current,
        revision: "streaming-with-banner",
        standaloneError: { observed: true, detail, retryVisible: true },
        turns: [...driver.current.turns, { key: "assistant", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "streaming" }],
      },
      {
        ...driver.current,
        revision: "approval-with-banner",
        standaloneError: { observed: true, detail, retryVisible: true },
        approval: {
          cardCount: 1,
          denyCount: 1,
          allowCount: 0,
          allowOnceCount: 1,
          alwaysAllowCount: 0,
          unknownCount: 0,
          revisionFingerprint: "approval-rev-1",
          cardFingerprint: "approval-card-1",
        },
        turns: [
          ...driver.current.turns,
          { key: "assistant", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "thinking" },
        ],
      },
      {
        ...driver.current,
        revision: "latest-turn-standalone-timeout",
        standaloneError: { observed: true, detail, retryVisible: true },
        turns: [
          ...driver.current.turns,
          { key: "assistant", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "thinking" },
        ],
      },
    );
    const result = await provider.waitForTurnEvent(surface.lease, submitted.value);
    // Pending approval emits a progress update first, then once cleared the standalone banner fails the turn.
    const terminal = result.state === "proven" && result.value.kind === "progress"
      ? await provider.waitForTurnEvent(surface.lease, submitted.value)
      : result;
    expect(terminal.state === "proven" && terminal.value).toMatchObject({ kind: "failed", detail });
    expect(driver.activated).toHaveLength(1);
    expect(rows).toEqual([expect.objectContaining({
      reason_class: "message_delivery_timed_out",
      detail_chars: detail.length,
      phase: "direct",
      assistant_phase: "failed",
      provider_internal_cause_available: false,
    })]);
    expect(JSON.stringify(rows)).not.toContain(detail);
  } finally {
    stop?.();
    await surface.host.close();
  }
});

test("pre-submit stale standalone banner does not falsely fail a new turn until cleared and re-observed", async () => {
  const detail = "메시지 전송 시간이 초과되었습니다. 다시 시도하세요.";
  const base = fixture("ready-new-chat");
  const driver = new FixtureDriver({ ...base, standaloneError: { observed: true, detail, retryVisible: true } });
  const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider();
  try {
    const pending = provider.submitPrompt(surface.lease, request());
    while (driver.current.revision === "r1") await Promise.resolve();
    driver.queued.push({
      ...acceptedSnapshot(driver),
      standaloneError: { observed: true, detail, retryVisible: true },
    });
    const submitted = await pending;
    if (submitted.state !== "proven") throw Error("expected accepted request");
    const { standaloneError: _oldBanner, ...cleared } = driver.current;
    driver.queued.push(
      // Banner clears while new turn runs, then completes normally.
      { ...cleared, revision: "cleared", turns: [...driver.current.turns,
        { key: "assistant", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "thinking" }] },
      { ...cleared, revision: "completed", turns: [...driver.current.turns,
        { key: "assistant", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "complete", text: "Done" }] },
    );
    const result = await provider.waitForTurnEvent(surface.lease, submitted.value);
    expect(result.state === "proven" && result.value).toMatchObject({ kind: "completed", answer: "Done" });
    expect(driver.activated).toHaveLength(1);
  } finally {
    await surface.host.close();
  }
});

test("owned unusual activity fails and records only the reason", async () => {
  const driver = new FixtureDriver(fixture("ready-new-chat")); const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider();
  const reasons: string[] = []; const stop = observeDiagnosticEvents(row => {
    if (row.stage === "web_provider_failure_detail_classified") reasons.push(String(row.reason_class));
  });
  try {
    const pending = provider.submitPrompt(surface.lease, request());
    while (driver.current.revision === "r1") await Promise.resolve();
    driver.queued.push(acceptedSnapshot(driver));
    const submitted = await pending;
    if (submitted.state !== "proven") throw Error("expected accepted request");
    driver.queued.push({ ...driver.current, revision: "activity-failure", turns: [...driver.current.turns,
      { key: "assistant", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "failed",
        failureDetail: "Our systems have detected unusual activity coming from your system. Please try again later. Retry" }] });
    const result = await provider.waitForTurnEvent(surface.lease, submitted.value);
    expect(result.state === "proven" && result.value).toMatchObject({ kind: "failed" });
    expect(reasons).toEqual(["unusual_activity"]);
  } finally { stop?.(); await surface.host.close(); }
});

test("a visible final without author proof cannot leave submit waiting forever or authorize another send", async () => {
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  const surface = await leaseFor(driver);
  const originalWait = driver.waitForChange.bind(driver);
  driver.waitForChange = async (revision: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (driver.current.revision !== revision || driver.queued.length) return originalWait(revision);
    return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  try {
    const pending = new ChatGptSemanticProvider().submitPrompt(surface.lease, request());
    await driver.sendActivated;
    driver.queued.push({ ...driver.current, revision: "final-without-author-proof", turns: [
      { key: "user", role: "user", userPayloadReason: "ambiguous_author_root",
        userPayloadStructure: { rootCount: 2, nestedRoots: true } },
      { key: "assistant", role: "assistant", parentUserTurnKey: "user", phase: "complete", text: "Visible final" },
    ] }, { ...driver.current, revision: "author-disappeared", turns: [] });
    await expect(pending).rejects.toMatchObject({ code: "tela_web_submission_unproven",
      reason: "ambiguous_author_root", retryable: false });
    expect(driver.activated).toHaveLength(1);
  } finally { await surface.host.close(); }
}, 35000);

function causalSnapshot(driver: FixtureDriver): ChatGptSurfaceSnapshot {
  const seen = acceptedSnapshot(driver), userKey = seen.turns[0]!.key, anchor = 'new-owned-logical-turn';
  return { ...seen, revision: 'causal-receipt',
    composers: seen.composers.map(({textFingerprint: _hash, ...composer}) => ({...composer, textLength: 0})),
    turns: [{ key: userKey, role: 'user', lineageAnchor: anchor, userPayloadReason: 'ambiguous_author_root',
      candidateFingerprints: [hash('rendered preview'), hash('connector label')],
      userPayloadStructure: {rootCount:2,nestedRoots:true,equivalentRoots:false,outerLength:10126,innerLength:52} },
      {key:'causal-assistant',role:'assistant',parentUserTurnKey:userKey,lineageAnchor:anchor,phase:'streaming'}] };
}

test.each(['matching', 'normalized', 'matching-revoked', 'normalized-revoked', 'viewing-revoked'] as const)('readable submission retains independent causal proof after preview changes: %s', async mode => {
  const driver = new FixtureDriver(fixture('ready-new-chat'));
  const inputAbort = new AbortController();
  const surface = await leaseFor(driver, {current: () => ({revision: 0, available: true, signal: inputAbort.signal}),
    ...(mode === 'viewing-revoked' ? { observationCurrent: () => ({revision: 0, available: true, pending: false}) } : {})});
  const provider = new ChatGptSemanticProvider();
  const scratch = mkdtempSync(join(tmpdir(), 'tela-readable-proof-'));
  const file = join(scratch, 'events.jsonl'), prior = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = file;
  try {
    const sending = provider.submitPrompt(surface.lease, request());
    await driver.sendActivated;
    const receipt = causalSnapshot(driver), exact = acceptedSnapshot(driver).turns[0]!;
    driver.queued.push({...receipt, turns: [{...receipt.turns[0]!,
      contentFingerprint: mode.startsWith('matching') ? exact.contentFingerprint! : hash('normalized preview')}, receipt.turns[1]!]});
    const submitted = await sending;
    if (submitted.state !== 'proven') throw Error('expected accepted submission');
    driver.current = {...receipt, revision: 'changed-display', turns: [
      {...receipt.turns[0]!, contentFingerprint: hash('expanded display')},
      {...receipt.turns[1]!, phase: 'complete', text: 'owned final'},
    ]};
    if (mode === 'viewing-revoked') inputAbort.abort(new Error('strict submission fence revoked by proven viewing'));
    const revoked = mode.endsWith('-revoked') && mode !== 'viewing-revoked';
    if (revoked) {
      // After outside input, a different rendered author cannot borrow the
      // accepted causal receipt. It blocks result delivery without a resend.
      inputAbort.abort(new Error('host input revoked'));
      await expect(provider.waitForTurnEvent(surface.lease, submitted.value)).rejects
        .toThrow('accepted user identity changed');
    } else {
      const completed = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(completed.state === 'proven' && completed.value).toMatchObject({kind: 'completed', answer: 'owned final'});
    }
    expect(driver.activated).toHaveLength(1);
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.find(row => row.stage === 'web_turn_identity_accepted')).toMatchObject({causal_receipt: true});
    if (revoked) expect(rows.find(row => row.stage === 'web_turn_identity_rejected')).toMatchObject({reason_class: 'accepted_user_changed'});
    else expect(rows.find(row => row.stage === 'web_turn_ownership_observed' && row.rendered_payload_state === 'changed'))
      .toMatchObject({payload_state: 'causal', anchor_state: 'matching'});
  } finally {
    await surface.host.close();
    if (prior === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = prior;
    rmSync(scratch, {recursive: true, force: true});
  }
});

test.each(['missing-host','unavailable-host','changed-input','unconsumed','missing-anchor','wrong-parent','wrong-anchor','competing-parent','foreign-route'] as const)('causal receipt fails closed: %s',async mode=>{
  const driver=new FixtureDriver(fixture('ready-new-chat'));let revision=0;const inputAbort=new AbortController();
  // Browser activation can depend on I/O; the test must let the event loop run.
  const activate = driver.activateSend.bind(driver);
  driver.activateSend = async key => { await new Promise<void>(resolve => setImmediate(resolve)); await activate(key); };
  const surface=await leaseFor(driver,mode==='missing-host'?undefined:{current:()=>({revision,available:mode!=='unavailable-host',signal:inputAbort.signal})});
  try{
    const sending=new ChatGptSemanticProvider().submitPrompt(surface.lease,request());
    await driver.sendActivated;
    let seen=causalSnapshot(driver);
    if(mode==='changed-input')revision++;
    if(mode==='unconsumed')seen={...seen,composers:driver.current.composers};
    if(mode==='missing-anchor')seen={...seen,turns:seen.turns.map(({lineageAnchor:_anchor,...turn})=>turn)};
    if(mode==='wrong-parent')seen={...seen,turns:seen.turns.map(turn=>turn.role==='assistant'?{...turn,parentUserTurnKey:'foreign'}:turn)};
    if(mode==='wrong-anchor')seen={...seen,turns:seen.turns.map(turn=>turn.role==='assistant'?{...turn,lineageAnchor:'foreign'}:turn)};
    if(mode==='competing-parent')seen={...seen,turns:[...seen.turns,{key:'foreign',role:'assistant',parentUserTurnKey:'foreign',phase:'complete',text:'foreign'}]};
    if(mode==='foreign-route')seen={...seen,url:'https://foreign.invalid/c/other'};
    driver.queued.push(seen);
    await expect(sending).rejects.toThrow();
    expect(driver.activated).toHaveLength(1);
  }finally{await surface.host.close();}
});

test.each(["before activation", "during activation"] as const)("only a proven pre-activation failure withdraws the send intent (%s)", async phase => {
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider();
  const owner = new AbortController();
  const failure = Error("fixture send boundary failure");
  let withdrawals = 0, activations = 0;
  driver.activateSend = async () => { activations++; throw failure; };
  try {
    const operation = provider.submitPrompt(surface.lease, {
      ...request(),
      async beforeSend() {
        if (phase === "before activation") owner.abort(failure);
        return async () => { withdrawals++; };
      },
    }, owner.signal);
    await expect(operation).rejects.toBe(failure);
    expect(withdrawals).toBe(phase === "before activation" ? 1 : 0);
    expect(activations).toBe(phase === "before activation" ? 0 : 1);
  } finally { await surface.host.close(); }
});

test('post-acceptance input does not cancel an observer; Native cancellation still does',async()=>{
 const driver=new FixtureDriver(fixture('ready-new-chat')),inputAbort=new AbortController();let revision=0;
 const surface=await leaseFor(driver,{current:()=>({revision,available:true,signal:inputAbort.signal})});
 const provider=new ChatGptSemanticProvider();
 try{
  const sending=provider.submitPrompt(surface.lease,request());
  await driver.sendActivated;
  driver.queued.push(causalSnapshot(driver));
  const submitted=await sending;if(submitted.state!=='proven')throw Error('fixture receipt');
  driver.waitForChange=async(_revision: string,signal?: AbortSignal)=>new Promise<ChatGptSurfaceSnapshot>((_,reject)=>{
   if(signal?.aborted){reject(signal.reason);return;}
   signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
  const native=new AbortController();
  const waiting=provider.waitForTurnEvent(surface.lease,submitted.value,native.signal);
  revision++;inputAbort.abort(new Error('fixture input revoked'));
  expect(native.signal.aborted).toBe(false);
  native.abort(new Error('Native owner cancelled'));
  await expect(waiting).rejects.toThrow('Native owner cancelled');
  expect(driver.activated).toHaveLength(1);
 }finally{await surface.host.close();}
});


test("manual approval remains pending beyond ten minutes and can complete without a forced Stop", async () => {
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "off" });
  const completionEvidence: Record<string, unknown>[] = [];
  const stop = observeDiagnosticEvents(row => {
    if (row.stage === "web_final_observed") completionEvidence.push(row);
  });
  try {
    const sending = provider.submitPrompt(surface.lease, request());
    while (driver.current.revision === "r1") await Promise.resolve();
    driver.queued.push(acceptedSnapshot(driver));
    const submitted = await sending;
    if (submitted.state !== "proven") throw Error("fixture submit");
    driver.queued.push({ ...driver.current, revision: "approval-pending", approval: recognizedApproval,
      turns: [...driver.current.turns, { key: "assistant-wait", role: "assistant",
        parentUserTurnKey: "user-turn-1", phase: "tool-wait" }] });
    expect(await provider.waitForTurnEvent(surface.lease, submitted.value))
      .toMatchObject({ state: "proven", value: { kind: "progress", summary: "Approval needed in the Web browser." } });
    const started = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => started + 61 * 60_000);
    try {
      const status = provider.inspectApprovalWait(surface.lease);
      expect(status).toMatchObject({ phase: "pending", operationState: "waiting" });
      expect(status?.elapsedMs).toBeGreaterThanOrEqual(61 * 60_000);
      const { approval: _approval, ...cleared } = driver.current;
      driver.queued.push({ ...cleared, revision: "manual-approval-complete",
        turns: cleared.turns.map(turn => turn.role === "assistant"
          ? { ...turn, phase: "complete", text: "finished after manual approval" } : turn) });
      let completed = false;
      for (let i = 0; i < 5; i++) {
        const event = await provider.waitForTurnEvent(surface.lease, submitted.value);
        if (event.state === "proven" && event.value.kind === "completed") {
          expect(event.value.answer).toBe("finished after manual approval");
          completed = true;
          break;
        }
      }
      expect(completed).toBe(true);
      expect(driver.activated).toHaveLength(1);
      expect(driver.approvalCalls).toBe(0);
    } finally { clock.mockRestore(); }
  } finally { stop?.(); await surface.host.close(); }
});

describe("completed browser answer awaiting Native delivery", () => {

  test("an obstructed first approval does not starve a distinct current card", async () => {
    const first = recognizedApproval;
    const second = { ...first, cardFingerprint: "b".repeat(24), revisionFingerprint: "second-card-proof" };
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.processApprovalCard = async (_mode, _signal, _delay, expected) => {
      driver.approvalCalls += 1;
      return expected?.cardFingerprint === first.cardFingerprint
        ? { status: "none", reason: "occluded" }
        : { status: "dispatched", reason: "allow_once", cardFingerprint: second.cardFingerprint! };
    };
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "full_access" });
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw Error("expected accepted Web turn");
      const pending = { ...driver.current, revision: "two-independent-cards", approval: { ...first, cardCount: 2 },
        approvalCards: [{ ...first, cardCount: 2 }, { ...second, cardCount: 2 }] };
      driver.queued.push(pending);
      const obstructed = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(obstructed.state === "proven" && obstructed.value).toMatchObject({ kind: "progress",
        summary: expect.stringContaining("could not be reached") });
      const attempted = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(attempted.state === "proven" && attempted.value).toMatchObject({ kind: "progress",
        summary: "Approval click sent; waiting for the Web browser to receive and process it." });
      expect(driver.approvalCalls).toBe(2);
    } finally { await surface.host.close(); }
  });

  test("unconfirmed automatic approval wakes at the observation deadline, hands over to manual wait, and records timeout evidence once", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.processApprovalCard = async (_mode, _signal, _delay, expected) => {
      driver.approvalCalls += 1;
      return { status: "dispatched", reason: "allow_once", cardFingerprint: expected!.cardFingerprint };
    };
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "full_access" });
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => {
      if (row.event === "chatgpt_tela_work") events.push(row);
    });
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      await driver.sendActivated;
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw Error("expected accepted Web turn");

      driver.queued.push({
        ...driver.current,
        revision: "approval-stuck",
        approval: recognizedApproval,
        turns: [...driver.current.turns, {
          key: "assistant-wait", role: "assistant", parentUserTurnKey: "user-turn-1", phase: "tool-wait",
        }],
      });
      const dispatched = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(dispatched).toMatchObject({
        state: "proven",
        value: { kind: "progress", summary: "Approval click sent; waiting for the Web browser to receive and process it." },
      });
      expect(provider.inspectApprovalWait(surface.lease)).toMatchObject({
        phase: "dispatch_sent", unverifiedDispatchCount: 1, automationPending: true, operationState: "waiting",
      });

      // No DOM mutation occurs after dispatch; advance near the 30s deadline so the real wakeup timer fires.
      offsetMs = APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS - 25;
      let waitCalls = 0;
      let releaseBlockedWait: ((snapshot: ChatGptSurfaceSnapshot) => void) | undefined;
      driver.waitForChange = async (_revision: string, signal?: AbortSignal) => {
        waitCalls += 1;
        return new Promise<ChatGptSurfaceSnapshot>((resolve, reject) => {
          if (signal?.aborted) { reject(signal.reason); return; }
          releaseBlockedWait = resolve;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      };

      const handedOver = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(handedOver).toMatchObject({
        state: "proven",
        value: { kind: "progress", summary: expect.stringContaining("Automatic approval was not confirmed in time") },
      });
      expect(waitCalls).toBe(1);
      const afterHandover = provider.inspectApprovalWait(surface.lease);
      expect(afterHandover).toMatchObject({ phase: "dispatch_sent", unverifiedDispatchCount: 1, operationState: "waiting" });
      expect(afterHandover?.automationPending).toBeUndefined();
      expect(events.filter(row => row.stage === "approval_dispatch_timeout")).toHaveLength(1);
      expect(events.find(row => row.stage === "approval_dispatch_timeout")).toMatchObject({
        phase: "dispatch_sent",
        approval_mode: "full_access",
        unverified_dispatch_count: 1,
        card_fingerprint: recognizedApproval.cardFingerprint,
      });

      // Subsequent manual wait stays purely event-driven without re-emitting timeout events, and completes when cleared.
      const completionPromise = provider.waitForTurnEvent(surface.lease, submitted.value);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(waitCalls).toBe(2);
      expect(events.filter(row => row.stage === "approval_dispatch_timeout")).toHaveLength(1);
      const { approval: _clearedApproval, ...cleared } = driver.current;
      const completedSnapshot: ChatGptSurfaceSnapshot = {
        ...cleared,
        revision: "manual-after-timeout",
        turns: cleared.turns.map(turn => turn.role === "assistant"
          ? { ...turn, phase: "complete", text: "finished after manual handover" } : turn),
      };
      driver.current = completedSnapshot;
      releaseBlockedWait!(completedSnapshot);
      let completed = false;
      for (let i = 0; i < 4; i++) {
        const event = i === 0 ? await completionPromise : await provider.waitForTurnEvent(surface.lease, submitted.value);
        if (event.state === "proven" && event.value.kind === "completed") {
          expect(event.value.answer).toBe("finished after manual handover");
          completed = true;
          break;
        }
      }
      expect(completed).toBe(true);
      expect(driver.approvalCalls).toBe(1);
    } finally { clock.mockRestore(); stop?.(); await surface.host.close(); }
  });

  test.each([
    ["options_unverified", "approval menu could not be verified", "options_unverified"],
    ["PRIVATE_UNTRUSTED_REASON", "Automatic approval could not be verified", "unclassified"],
  ])("withheld approval preparation emits a privacy-safe failure diagnostic: %s", async (reason, explanation, reasonClass) => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    driver.processApprovalCard = async () => ({ status: "none", reason });
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ approvalAutomationMode: "full_access" });
    const events: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => {
      if (row.event === "chatgpt_tela_work" && row.stage === "approval_preparation_failed") events.push(row);
    });
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      await driver.sendActivated;
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw Error("expected accepted Web turn");

      const withheld = { ...driver.current, revision: "approval-withheld-1", approval: recognizedApproval };
      driver.queued.push(withheld, { ...withheld, revision: "approval-withheld-2" });
      const first = await provider.waitForTurnEvent(surface.lease, submitted.value);
      expect(first).toMatchObject({
        state: "proven",
        value: { kind: "progress", summary: expect.stringContaining(explanation) },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        reason_class: reasonClass,
        approval_mode: "full_access",
        approval_card_count: 1,
        card_fingerprint: diagnosticFingerprint(recognizedApproval.cardFingerprint!),
      });
      expect(JSON.stringify({ first, events })).not.toContain("PRIVATE_UNTRUSTED_REASON");
    } finally { stop?.(); await surface.host.close(); }
  });


});

describe("bounded response delivery wait", () => {

  test("a completed different keyed group diagnoses the exact unsettled owned assistant without adopting its answer", async () => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ deliveryWaitTimeoutMs: 1000 });
    const rows: StructuralDiagnosticEvent[] = [];
    const stop = observeDiagnosticEvents(row => rows.push(row));
    try {
      const submitting = provider.submitPrompt(surface.lease, request());
      await driver.sendActivated;
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await submitting;
      if (submitted.state !== "proven") throw Error("fixture submit");
      const user = driver.current.turns[0]!;
      const pending = { key: "private-owned-assistant-key", role: "assistant" as const, parentUserTurnKey: user.key,
        phase: "thinking" as const, text: "private partial answer", completionProbe: {
          bodyPresent: true, candidateCount: 2, visibleCandidateCount: 1, eligibleCandidateCount: 1,
          visibleEligibleCount: 0, nestedGroupCount: 0, insideKeyedGroup: false,
        } };
      const other = { key: "private-other-assistant-key", role: "assistant" as const, parentUserTurnKey: "private-orphan-parent",
        phase: "complete" as const, text: "private unmatched final" };
      const snapshot = { ...driver.current, revision: "mismatch", turns: [user, pending, other] };
      driver.queued.push(snapshot, { ...snapshot, revision: "same-shape" }, {
        ...snapshot, revision: "owned-final", turns: [user, { ...pending, phase: "complete", text: "owned final" }],
      });
      expect(await provider.waitForTurnEvent(surface.lease, submitted.value)).toMatchObject({
        state: "proven", value: { kind: "completed", answer: "owned final" },
      });
      const evidence = rows.filter(row => row.stage === "web_completion_lineage_mismatch");
      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject({ assistant_phase: "thinking", assistant_fingerprint: diagnosticFingerprint(pending.key),
        latest_assistant_fingerprint: diagnosticFingerprint(other.key), latest_assistant_matches: false,
        latest_assistant_complete: true, latest_parent_present: false, latest_parent_in_baseline: false,
        unmatched_new_complete_count: 1, unmatched_new_complete_parent_present_count: 0,
        matched_body_present: true, matched_completion_candidate_count: 2, matched_visible_completion_candidate_count: 1,
        matched_eligible_completion_candidate_count: 1, matched_visible_eligible_completion_count: 0 });
      expect(JSON.stringify(evidence)).not.toContain("private-");
      expect(JSON.stringify(evidence)).not.toContain("private unmatched final");
      expect(driver.activated).toHaveLength(1);
    } finally { stop?.(); await surface.host.close(); }
  });

  test.each(["timeout", "completion-at-deadline", "cancel"] as const)("%s preserves accepted submission ownership", async outcome => {
    const driver = new FixtureDriver(fixture("ready-new-chat"));
    const surface = await leaseFor(driver);
    const provider = new ChatGptSemanticProvider({ deliveryWaitTimeoutMs: 15 });
    const owner = new AbortController();
    try {
      const sending = provider.submitPrompt(surface.lease, request());
      while (driver.current.revision === "r1") await Promise.resolve();
      driver.queued.push(acceptedSnapshot(driver));
      const submitted = await sending;
      if (submitted.state !== "proven") throw Error("fixture submit");
      const user = driver.current.turns[0]!;
      const answer = { key: "answer", role: "assistant" as const, parentUserTurnKey: user.key,
        phase: "complete" as const, text: "preserved final answer" };
      driver.current = { ...driver.current, revision: "unresolved", turns: [answer] };
      const observe = driver.observe.bind(driver);
      let reads = 0;
      driver.observe = async () => {
        // Initial observation is unresolved; the expiry read can restore the exact request.
        if (++reads > 1 && outcome === "completion-at-deadline")
          driver.current = { ...driver.current, revision: "recovered", turns: [user, answer] };
        return observe();
      };
      const wait = driver.waitForChange.bind(driver);
      let noise = 0;
      driver.waitForChange = async (revision: string, signal?: AbortSignal) => {
        if (noise++ < 3) { // Repeated UI changes do not renew the deadline.
          driver.current = { ...driver.current, revision: "noise-" + noise };
          return observe();
        }
        if (outcome === "cancel") owner.abort(new Error("Native cancellation"));
        return new Promise<ChatGptSurfaceSnapshot>((_, reject) => {
          if (signal?.aborted) { reject(signal.reason); return; }
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      };
      const result = provider.waitForTurnEvent(surface.lease, submitted.value, owner.signal);
      if (outcome === "completion-at-deadline") {
        expect(await result).toMatchObject({ state: "proven", value: { kind: "completed", answer: answer.text } });
      } else if (outcome === "timeout") {
        await expect(result).rejects.toMatchObject({ code: "tela_web_observation_unproven", reason: "response_wait_timeout", retryable: false });
      } else await expect(result).rejects.toThrow("Native cancellation");
      expect(driver.activated).toHaveLength(1);
      expect(driver.approvalCalls).toBe(0);
      driver.waitForChange = wait;
    } finally { await surface.host.close(); }
  });


});

test("delivery timeout stays bounded when the final browser observation hangs", async () => {
  const driver = new FixtureDriver(fixture("ready-new-chat"));
  const surface = await leaseFor(driver);
  const provider = new ChatGptSemanticProvider({ deliveryWaitTimeoutMs: 10 });
  try {
    const sending = provider.submitPrompt(surface.lease, request());
    while (driver.current.revision === "r1") await Promise.resolve();
    driver.queued.push(acceptedSnapshot(driver));
    const submitted = await sending;
    if (submitted.state !== "proven") throw Error("fixture submit");
    const originalObserve = driver.observe.bind(driver);
    let observations = 0;
    driver.observe = (async (signal?: AbortSignal) => {
      if (++observations === 1) return originalObserve();
      return new Promise<ChatGptSurfaceSnapshot>((_, reject) => {
        if (signal?.aborted) { reject(signal.reason); return; }
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as unknown as typeof driver.observe;
    driver.waitForChange = (async (_revision: string, signal?: AbortSignal) => new Promise<ChatGptSurfaceSnapshot>((_, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    })) as unknown as typeof driver.waitForChange;
    const started = Date.now();
    await expect(provider.waitForTurnEvent(surface.lease, submitted.value))
      .rejects.toMatchObject({ code: "tela_web_observation_unproven", reason: "response_wait_timeout", retryable: false });
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(driver.activated).toHaveLength(1);
  } finally { await surface.host.close(); }
}, 7_000);

test("read-only reharvest requires the exact account, canonical conversation, unique question and completed assistant", async () => {
  const { exactRecoveryAnswer } = await import("./semantic-provider");
  const conversationId = "11111111-2222-3333-4444-555555555555";
  const proof = { conversationId, questionFingerprint: hash("exact question"), persistedChat: true };
  const user = { key: "question", role: "user" as const, contentFingerprint: proof.questionFingerprint };
  const assistant = { key: "answer", role: "assistant" as const, parentUserTurnKey: user.key, phase: "complete" as const, text: "Exact final" };
  const snapshot: ChatGptSurfaceSnapshot = { revision: "1", url: "https://chatgpt.com/c/" + conversationId,
    composers: [], sendControls: [], turns: [user, assistant] };
  expect(exactRecoveryAnswer(snapshot, proof)).toBe("Exact final");
  expect(exactRecoveryAnswer({ ...snapshot, url: "https://chatgpt.com/c/another" }, proof)).toBeUndefined();
  expect(exactRecoveryAnswer({ ...snapshot, turns: [{ ...user, contentFingerprint: hash("another question") }, assistant] }, proof)).toBeUndefined();
  expect(exactRecoveryAnswer({ ...snapshot, turns: [user, { ...assistant, phase: "streaming" }] }, proof)).toBeUndefined();
  expect(exactRecoveryAnswer({ ...snapshot, turns: [user, { ...assistant, parentUserTurnKey: "foreign" }] }, proof)).toBeUndefined();
  expect(exactRecoveryAnswer({ ...snapshot, turns: [user, { ...user, key: "duplicate" }, assistant] }, proof)).toBeUndefined();
  const account = "a".repeat(64);
  let observed = "b".repeat(64);
  const driver = new FixtureDriver(snapshot);
  const { host, lease } = await leaseFor(driver, undefined, capability => capability === BROWSER_PAGE_AUTOMATION
    ? { async evaluate() { return { state: "signed-in", reasonClass: "verified", accountFingerprint: observed,
      containerFingerprint: "c".repeat(64), accountStructure: "personal" }; } } : undefined);
  try {
    const provider = new ChatGptSemanticProvider({  });
    const signal = new AbortController().signal;
    expect(await provider.readRecoveryAnswer(lease, proof, account, signal, false)).toBeUndefined();
    observed = account;
    expect(await provider.readRecoveryAnswer(lease, proof, account, signal, false)).toBe("Exact final");
    driver.current = { ...snapshot, turns: [user, { ...assistant, phase: "streaming" }] };
    expect(await provider.readRecoveryAnswer(lease, proof, account, signal, false)).toBeUndefined();
    expect(driver.activated).toEqual([]);
  } finally { await host.close(); }
});

test("existing composer draft refuses with bounded preview, never logs preview, and allows explicit replaceDraft opt-in", async () => {
  const { ChatGptExistingDraftError, summarizeExistingDraft } = await import("./surface");
  const directory = mkdtempSync(join(tmpdir(), "tela-existing-draft-diag-"));
  const diagFile = join(directory, "events.jsonl");
  const previousDiag = process.env.TELA_DIAGNOSTIC_FILE;
  process.env.TELA_DIAGNOSTIC_FILE = diagFile;
  const draftText = "실수로 입력한 한글 초안 비밀문구 " + "가".repeat(90);
  const driver = new FixtureDriver({
    revision: "draft-1",
    url: "https://chatgpt.com/c/11111111-2222-3333-4444-555555555555",
    composers: [{
      key: "composer:primary",
      visible: true,
      editable: true,
      ownedByChatGptForm: true,
      textLength: draftText.length,
      textFingerprint: hash(draftText),
      connectorFingerprints: [],
      attachmentNames: [],
    }],
    sendControls: [{ key: "send", composerKey: "composer:primary", visible: true, enabled: true, semantic: "send" }],
    turns: [],
  });
  (driver as ChatGptSurfaceDriver & {
    inspectComposerDraft?: ChatGptSurfaceDriver["inspectComposerDraft"];
  }).inspectComposerDraft = async (_key: string, maxChars?: number) => summarizeExistingDraft(draftText, maxChars);
  let clearCalls = 0;
  const originalClear = driver.clearComposerText.bind(driver);
  driver.clearComposerText = async (...args) => { clearCalls += 1; await originalClear(...args); };
  const surface = await leaseFor(driver);
  try {
    const provider = new ChatGptSemanticProvider();
    const readiness = await provider.observeCapabilities(surface.lease);
    expect(readiness.state).toBe("probable");
    if (readiness.state !== "probable") throw new Error("expected probable readiness");
    expect(readiness.reason).toBe("composer_existing_draft");
    let refused: unknown;
    try {
      await provider.submitPrompt(surface.lease, { sessionId: "task-1", turnId: "turn-1", prompt: "hello" });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ChatGptExistingDraftError);
    expect((refused as InstanceType<typeof ChatGptExistingDraftError>).draft).toEqual(summarizeExistingDraft(draftText));
    expect(Array.from((refused as InstanceType<typeof ChatGptExistingDraftError>).draft.preview).length).toBe(80);
    expect(clearCalls).toBe(0);
    expect(driver.current.composers[0]?.textLength).toBe(draftText.length);

    const diagRaw = readFileSync(diagFile, "utf8");
    expect(diagRaw).toContain("existing_draft");
    expect(diagRaw).not.toContain("비밀문구");
    expect(diagRaw).not.toContain("실수로 입력한");

    driver.queued.push({
      revision: "draft-sent",
      url: driver.current.url,
      composers: [{
        key: "composer:primary",
        visible: true,
        editable: true,
        ownedByChatGptForm: true,
        textLength: 0,
        connectorFingerprints: [],
        attachmentNames: [],
      }],
      sendControls: [{ key: "send", composerKey: "composer:primary", visible: true, enabled: false, semantic: "send" }],
      turns: [{ key: "user-1", role: "user", contentFingerprint: hash("real prompt") }],
    });
    const accepted = await provider.submitPrompt(surface.lease, {
      sessionId: "task-1", turnId: "turn-2", prompt: "real prompt", replaceDraft: true,
    });
    expect(accepted.state).toBe("proven");
    expect(clearCalls).toBe(1);
    expect(driver.activated).toEqual(["send"]);
  } finally {
    if (previousDiag === undefined) delete process.env.TELA_DIAGNOSTIC_FILE;
    else process.env.TELA_DIAGNOSTIC_FILE = previousDiag;
    rmSync(directory, { recursive: true, force: true });
    await surface.host.close();
  }
});

test("completion predicate distinguishes transient ellipsis/streaming/empty states from real short and settled ellipsis answers", async () => {
  const { isCompletedAssistantTurn, isTransientPlaceholderAnswer, exactRecoveryAnswer } = await import("./semantic-provider");
  expect(isTransientPlaceholderAnswer("...")).toBe(true);
  expect(isTransientPlaceholderAnswer("…")).toBe(true);
  for (const shortAnswer of ["OK", "예", "42", ".", "a", "done", "Wait..."]) {
    expect(isTransientPlaceholderAnswer(shortAnswer)).toBe(false);
  }

  const user = { key: "user-c1", role: "user" as const, contentFingerprint: hash("question"), lineageAnchor: "doc/c1" };
  const baseSnapshot = (): ChatGptSurfaceSnapshot => ({
    revision: "c-init",
    url: "https://chatgpt.com/c/11111111-2222-3333-4444-555555555555",
    composers: [{ key: "composer:primary", visible: true, editable: true, ownedByChatGptForm: true,
      textLength: 0, connectorFingerprints: [], attachmentNames: [] }],
    sendControls: [{ key: "send", composerKey: "composer:primary", visible: true, enabled: false, semantic: "send" }],
    turns: [],
  });
  const recovery = {
    conversationId: "11111111-2222-3333-4444-555555555555",
    questionFingerprint: user.contentFingerprint,
    persistedChat: true,
    baselineUserKeys: [] as readonly string[],
    baselineLineageAnchors: [] as readonly string[],
    baselineComplete: true,
  };

  // Transient states do not satisfy completion across live wait, recovery, or reconciliation.
  const animatedEllipsis = {
    key: "assistant-c1", role: "assistant" as const, parentUserTurnKey: user.key, lineageAnchor: user.lineageAnchor,
    phase: "complete" as const, text: "...",
    progressProbe: { titleCount: 0, descriptionCount: 0, answerBodyAnimated: true },
  };
  const fallbackEllipsis = {
    key: "assistant-c1", role: "assistant" as const, parentUserTurnKey: user.key, lineageAnchor: user.lineageAnchor,
    phase: "complete" as const, text: "...",
    bodyStructure: { source: "role_fallback" as const, rootCandidateCount: 0, visibleRootCount: 0,
      selectedRootIndex: -1, selectedRootVisible: true, blockCount: 0, visibleBlockCount: 0 },
  };
  const busyAnswer = {
    key: "assistant-c1", role: "assistant" as const, parentUserTurnKey: user.key, lineageAnchor: user.lineageAnchor,
    phase: "complete" as const, text: "partial text",
    progressProbe: { titleCount: 0, descriptionCount: 0, streamingActive: true },
  };
  const settledEllipsis = {
    key: "assistant-c1", role: "assistant" as const, parentUserTurnKey: user.key, lineageAnchor: user.lineageAnchor,
    phase: "complete" as const, text: "...",
    progressProbe: { titleCount: 0, descriptionCount: 0, stopVisible: false, answerBodyAnimated: false, streamingActive: false },
    bodyStructure: { source: "markdown_message" as const, rootCandidateCount: 1, visibleRootCount: 1,
      selectedRootIndex: 0, selectedRootVisible: true, blockCount: 1, visibleBlockCount: 1 },
  };
  const shortAnswer = {
    key: "assistant-c1", role: "assistant" as const, parentUserTurnKey: user.key, lineageAnchor: user.lineageAnchor,
    phase: "complete" as const, text: "예",
    progressProbe: { titleCount: 0, descriptionCount: 0, answerBodyAnimated: true },
  };
  expect(isCompletedAssistantTurn(animatedEllipsis)).toBe(false);
  expect(isCompletedAssistantTurn(fallbackEllipsis)).toBe(false);
  expect(isCompletedAssistantTurn(busyAnswer)).toBe(false);
  expect(isCompletedAssistantTurn(settledEllipsis)).toBe(true);
  expect(isCompletedAssistantTurn(shortAnswer)).toBe(true);
  expect(exactRecoveryAnswer({ ...baseSnapshot(), revision: "r-anim", turns: [user, animatedEllipsis] }, recovery)).toBeUndefined();
  expect(exactRecoveryAnswer({ ...baseSnapshot(), revision: "r-settled", turns: [user, settledEllipsis] }, recovery)).toBe("...");

  // Live turn observation defers empty, animated ellipsis, and role-fallback ellipsis until real completion.
  const driver = new FixtureDriver(baseSnapshot());
  const surface = await leaseFor(driver);
  const finalEvents: Record<string, unknown>[] = [];
  const stopObserving = observeDiagnosticEvents(event => {
    if (event.stage === "web_turn_final_observed") finalEvents.push(event as unknown as Record<string, unknown>);
  });
  try {
    const provider = new ChatGptSemanticProvider();
    const sending = provider.submitPrompt(surface.lease, { sessionId: "task-1", turnId: "turn-c1", prompt: "question" });
    await driver.sendActivated;
    driver.queued.push({ ...baseSnapshot(), revision: "c-accepted", turns: [user] });
    const submitted = await sending;
    if (submitted.state !== "proven") throw new Error("expected proven submit");

    driver.queued.push(
      { ...baseSnapshot(), revision: "c-empty", turns: [user, { ...animatedEllipsis, text: "   " }] },
      { ...baseSnapshot(), revision: "c-anim-ellipsis", turns: [user, animatedEllipsis] },
      { ...baseSnapshot(), revision: "c-fallback-ellipsis", turns: [user, fallbackEllipsis] },
      { ...baseSnapshot(), revision: "c-streaming", turns: [user, {
        ...animatedEllipsis, phase: "streaming", text: "Real answer...",
        progressProbe: { titleCount: 0, descriptionCount: 0, stopVisible: true },
      }] },
      { ...baseSnapshot(), revision: "c-final", turns: [user, {
        ...settledEllipsis, text: "Real final answer",
        completionProbe: { bodyPresent: true, candidateCount: 1, visibleCandidateCount: 1,
          eligibleCandidateCount: 1, visibleEligibleCount: 1, nestedGroupCount: 0, insideKeyedGroup: false },
      }] },
    );
    const completed = await provider.waitForTurnEvent(surface.lease, submitted.value);
    expect(completed).toMatchObject({ state: "proven", value: { kind: "completed", answer: "Real final answer" } });
    expect(finalEvents.at(-1)).toMatchObject({
      answer_characters: "Real final answer".length,
      assistant_body_animated: false,
      assistant_streaming_active: false,
      body_role_fallback: false,
      completion_visible_eligible_count: 1,
    });

    // Genuine settled literal "..." commits immediately without arbitrary waiting.
    const user2 = { key: "user-c2", role: "user" as const, contentFingerprint: hash("reply ..."), lineageAnchor: "doc/c2" };
    driver.current = baseSnapshot();
    const sending2 = provider.submitPrompt(surface.lease, { sessionId: "task-1", turnId: "turn-c2", prompt: "reply ..." });
    await driver.sendActivated;
    driver.queued.push({ ...baseSnapshot(), revision: "c2-accepted", turns: [user2] });
    const submitted2 = await sending2;
    if (submitted2.state !== "proven") throw new Error("expected proven submit");
    driver.queued.push({ ...baseSnapshot(), revision: "c2-ellipsis", turns: [user2, {
      ...settledEllipsis, key: "assistant-c2", parentUserTurnKey: user2.key, lineageAnchor: user2.lineageAnchor,
    }] });
    const ellipsisCompleted = await provider.waitForTurnEvent(surface.lease, submitted2.value);
    expect(ellipsisCompleted).toMatchObject({ state: "proven", value: { kind: "completed", answer: "..." } });
  } finally {
    stopObserving?.();
    await surface.host.close();
  }
});
