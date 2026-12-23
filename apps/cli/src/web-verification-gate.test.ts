import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  classifyDelegationFailure,
  conversationOwnershipReceipt,
  DelegationProviderFailureError,
  FileTranscriptArchive,
  parseWebDelegationConfig,
  type DelegationHumanAction,
  type WebDelegationProvider,
} from "@tela/web-delegation-core";
import { runWebCleanup } from "./web-runtime";
import { invokeProfileBroker, serveProfileBroker } from "./web-broker";
import { runWebCommand } from "./web-command";
import type { WebInspectionOpenOptions } from "./web-inspection-window";
import {
  buildHumanActionWaitingResult,
  enqueueVerificationRequest,
  humanActionFromError,
  humanActionWindowCopy,
  isVerificationOriginError,
  readVerificationGate,
  verificationGatePath,
  writeVerificationGate,
} from "./web-verification-gate";

const DAY_MS = 24 * 60 * 60 * 1000;
const ACCOUNT = "a".repeat(64);

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function saveEligibleRecord(archive: FileTranscriptArchive, id: string, convId: string, updatedAt: string) {
  const turn = {
    id: `turn-${id}`,
    sessionId: id,
    status: "completed" as const,
    submissionState: "submitted" as const,
    prompt: `prompt-${id}`,
    answer: `answer-${id}`,
    createdAt: updatedAt,
    updatedAt,
    completedAt: updatedAt,
  };
  const baseSession = {
    id,
    providerId: "gemini" as const,
    mode: "chat" as const,
    profileSlot: 1,
    kind: "saved" as const,
    ownership: "created" as const,
    accountFingerprint: ACCOUNT,
    conversationId: convId,
    conversationUrl: `https://gemini.google.com/app/${convId}`,
    status: "ready" as const,
    createdAt: updatedAt,
    updatedAt,
    lastActivityAt: updatedAt,
    usage: { submittedTurns: 1, inputBytes: 10, outputBytes: 10 },
  };
  const receipt = conversationOwnershipReceipt(baseSession, [turn]);
  archive.save({
    session: { ...baseSession, ...(receipt ? { ownershipReceipt: receipt } : {}) },
    turns: [turn],
  });
}

function verificationError(slot = 1, humanAction: DelegationHumanAction = "verification"): DelegationProviderFailureError {
  const msg = humanAction === "sign_in" ? "Google login is required" : `Google human verification is required (slot ${slot})`;
  return new DelegationProviderFailureError(
    msg,
    classifyDelegationFailure({ code: "authentication_required", detail: msg, submissionState: "not_submitted", humanAction }),
  );
}

test("runWebCleanup batches multiple candidates in one shared surface and stops immediately on verification_origin", async () => {
  const root = makeTempDir("tela-cleanup-batch-");
  const archive = new FileTranscriptArchive({ directory: join(root, "archive") });
  const now = Date.parse("2026-12-22T00:00:00.000Z");
  const old3d = new Date(now - 3 * DAY_MS).toISOString();
  try {
    saveEligibleRecord(archive, "s1", "conv-1", old3d);
    saveEligibleRecord(archive, "s2", "conv-2", old3d);
    saveEligibleRecord(archive, "s3", "conv-3", old3d);

    let sharedSurfaceOpens = 0;
    const cleaned: string[] = [];
    const provider: WebDelegationProvider = {
      id: "gemini",
      async getCapabilities() { return { modes: ["chat", "task"], connectors: false, approvals: false, models: [] }; },
      async openSession() { throw new Error("unused"); },
      async submitTurn() { throw new Error("unused"); },
      async observeTurn() { throw new Error("unused"); },
      async closeSession() {},
      async runWithSharedCleanupSurface(fn) {
        sharedSurfaceOpens++;
        await fn();
      },
      async cleanupConversation(record) {
        cleaned.push(record.session.id);
        return "deleted";
      },
    };
    const config = parseWebDelegationConfig({ providers: { gemini: { enabled: true } } });
    const res = await runWebCleanup({ providerId: "gemini", profileSlot: 1 }, {
      config, archive, now: () => now, listGeminiTasks: () => [],
      createRuntime: async () => ({ provider, close: async () => {} }),
    });
    expect(sharedSurfaceOpens).toBe(1);
    expect(cleaned).toEqual(["s1", "s2", "s3"]);
    expect(res.results.map(r => r.status)).toEqual(["deleted", "deleted", "deleted"]);

    const request = { providerId: "gemini" as const, profileSlot: 1 };
    for (let i = 0; i < 6; i++) {
      const id = `d${i}`;
      saveEligibleRecord(archive, id, `conv-${id}`, old3d);
      archive.recordRemoteCleanupUnproven(archive.read(id)!, now);
    }
    const options = {
      config, archive, now: () => now, listGeminiTasks: () => [],
      createRuntime: async () => ({ provider, close: async () => {} }),
    };
    expect((await runWebCleanup(request, options)).results).toEqual([]);
    const cleanupArgs = ["cleanup", "--provider", "gemini"];
    expect(await runWebCommand([...cleanupArgs, "--dry-run"], options)).toMatchObject({
      candidates: ["d0", "d1", "d2", "d3", "d4"].map(sessionId => ({ sessionId })),
    });
    expect(await runWebCommand(cleanupArgs, options)).toMatchObject({
      results: ["d0", "d1", "d2", "d3", "d4"].map(sessionId => ({ sessionId, status: "deleted" })),
    });
    expect(archive.read("d5")?.session.remoteCleanup).toBeDefined();

    // Second archive: verification_origin on first candidate stops batch immediately (no candidates 2..3).
    const archive2 = new FileTranscriptArchive({ directory: join(root, "archive2") });
    saveEligibleRecord(archive2, "v1", "conv-v1", old3d);
    saveEligibleRecord(archive2, "v2", "conv-v2", old3d);
    const attempted: string[] = [];
    const provider2: WebDelegationProvider = {
      ...provider,
      async cleanupConversation(record) {
        attempted.push(record.session.id);
        throw verificationError(1);
      },
    };
    await expect(runWebCleanup({ providerId: "gemini", profileSlot: 1 }, {
      config, archive: archive2, now: () => now, listGeminiTasks: () => [],
      createRuntime: async () => ({ provider: provider2, close: async () => {} }),
    })).rejects.toThrow(/Google human verification is required/);
    expect(attempted).toEqual(["v1"]);
    expect(isVerificationOriginError(verificationError(1))).toBe(true);
    expect(humanActionFromError(verificationError(1, "verification"))).toBe("verification");
    expect(humanActionFromError(verificationError(1, "sign_in"))).toBe("sign_in");
    // Uncertain (unconfirmed) errors must NEVER be treated as queueable verification_origin.
    const unconfirmedErr = new DelegationProviderFailureError(
      "Google human verification is required",
      classifyDelegationFailure({ code: "authentication_required", detail: "Google human verification is required", submissionState: "unconfirmed", humanAction: "verification" }),
    );
    expect(isVerificationOriginError(unconfirmedErr)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("broker human verification & sign-in flow reveals once, relaxes ask gate, uses single ask admission, retrieves via sessionId, strips prompts, and recovers safely across restarts", async () => {
  const root = makeTempDir("tela-broker-vgate-");
  const prevProfileRoot = process.env.TELA_PROFILE_ROOT;
  process.env.TELA_PROFILE_ROOT = root;
  const archive = new FileTranscriptArchive({ directory: join(root, "archive") });
  const scope = { providerId: "gemini" as const, profileSlot: 1 };
  const config = () => parseWebDelegationConfig({ providers: { gemini: { enabled: true } }, conversationPolicy: { cleanup: "auto" } });
  try {
    let runtimeOpens = 0;
    const flushedPrompts: string[] = [];
    let challengeAction: DelegationHumanAction | undefined = "verification";
    let sessionSeq = 0;
    const makeRuntime = () => async () => {
      runtimeOpens++;
      const provider: WebDelegationProvider = {
        id: "gemini",
        async getCapabilities() { return { modes: ["chat", "task"], connectors: false, approvals: false, models: [] }; },
        async openSession(input) {
          if (challengeAction) throw verificationError(1, challengeAction);
          const nowIso = new Date().toISOString();
          sessionSeq++;
          return { id: `live-${sessionSeq}`, providerId: "gemini", mode: input.mode, profileSlot: 1, status: "ready", createdAt: nowIso, updatedAt: nowIso };
        },
        async submitTurn(session, input) {
          flushedPrompts.push(input.prompt);
          const nowIso = new Date().toISOString();
          return { id: `t-${flushedPrompts.length}`, sessionId: session.id, status: "completed", submissionState: "submitted", prompt: input.prompt, answer: `ok:${input.prompt}`, createdAt: nowIso, updatedAt: nowIso, completedAt: nowIso };
        },
        async observeTurn() { throw new Error("unused"); },
        async closeSession() {},
      };
      return { provider, close: async () => {} };
    };

    let windowOpenCount = 0;
    let closeInspectWindow!: () => void;
    let inspectUrl = "https://www.google.com/sorry/index";
    let lastInspectOpts: WebInspectionOpenOptions | undefined;
    const makeInspect = () => (_url: string, opts?: WebInspectionOpenOptions) => {
      windowOpenCount++;
      lastInspectOpts = opts;
      let resolved = false;
      const closed = new Promise<void>(resolve => {
        closeInspectWindow = () => { if (!resolved) { resolved = true; resolve(); } };
      });
      return {
        window: {} as never,
        ready: Promise.resolve(),
        closed,
        lastUrl: () => inspectUrl,
        close() { closeInspectWindow(); },
      };
    };

    const broker1 = await serveProfileBroker({
      scope, config, archive, runtime: makeRuntime, inspect: makeInspect(), close: async () => {}, idleMilliseconds: 60_000,
    });
    try {
      // 1. First ask hits verification -> activates gate, reveals ONE window with beginner-friendly copy, and queues request 1.
      const r1 = await invokeProfileBroker(scope, {
        kind: "ask", request: { providerId: "gemini", mode: "chat", profileSlot: 1, prompt: "first-prompt" },
      }, async () => {}) as Record<string, unknown>;
      expect(r1).toMatchObject({
        status: "waiting_verification",
        humanAction: "verification",
        queued: true,
        submissionState: "queued",
        windowOpened: true,
        inspectCommand: "tela web inspect --provider gemini --slot 1",
      });
      expect(runtimeOpens).toBe(1);
      expect(windowOpenCount).toBe(1);
      expect(lastInspectOpts?.title).toBeDefined();
      expect(lastInspectOpts?.notice).toBeDefined();
      for (const text of [String(r1.userMessage), lastInspectOpts!.title!, lastInspectOpts!.notice!]) {
        expect(text).not.toMatch(/\b(slot|profile|broker|gate|tela web)\b/i);
      }
      const guidance = r1.agentGuidance as Record<string, unknown>;
      expect(guidance.doNotResend).toBe(true);
      expect(String(guidance.retrieveCommand)).toContain(`--session ${String(r1.sessionId)}`);
      expect(String(guidance.reopenCommand)).toBe("tela web inspect --provider gemini --slot 1");
      expect(String(guidance.tellUser)).toBe(String(r1.userMessage));
      const q1 = String(r1.queueId);
      const s1 = String(r1.sessionId);

      // 2. Relaxed gate: user-initiated asks try normally (still open only 1 window when challenged again).
      const r2 = await invokeProfileBroker(scope, {
        kind: "ask", request: { providerId: "gemini", mode: "chat", profileSlot: 1, prompt: "second-prompt" },
      }, async () => {}) as Record<string, unknown>;
      const r3 = await invokeProfileBroker(scope, {
        kind: "ask", request: { providerId: "gemini", mode: "chat", profileSlot: 1, prompt: "third-prompt" },
      }, async () => {}) as Record<string, unknown>;
      expect(runtimeOpens).toBe(3);
      expect(windowOpenCount).toBe(1);
      const q2 = String(r2.queueId);
      const q3 = String(r3.queueId);
      expect(q1).not.toBe(q2);

      // 3. web sessions lists queued requests!
      const sessionsRes = await runWebCommand(["sessions", "--provider", "gemini", "--slot", "1", "--brief"], {
        archive, config: config(),
      }) as { sessions: Array<{ sessionId: string; state: string }> };
      expect(sessionsRes.sessions.some(s => s.sessionId === s1 && s.state === "waiting_verification")).toBe(true);
      // The stopped first attempts are not listed beside the kept requests, and every profile's kept requests are.
      const other = enqueueVerificationRequest({ providerId: "gemini", profileSlot: 2 }, { providerId: "gemini", mode: "chat", profileSlot: 2, prompt: "other" }).entry;
      const allSessions = await runWebCommand(["sessions", "--provider", "gemini"], { archive, config: config() }) as { sessions: Array<{ sessionId: string }> };
      expect(allSessions.sessions.map(s => s.sessionId).sort()).toEqual([s1, String(r2.sessionId), String(r3.sessionId), other.sessionId].sort());
      expect(allSessions.sessions.every(s => (s as { submissionState?: string }).submissionState === "queued")).toBe(true);

      // 4. Explicit cleanup is paused without opening a page.
      const cleanupRes = await invokeProfileBroker(scope, {
        kind: "cleanup", request: { providerId: "gemini", profileSlot: 1 },
      }, async () => {}) as Record<string, unknown>;
      expect(cleanupRes).toMatchObject({ error: "verification_required", submissionState: "not_submitted" });
      expect(runtimeOpens).toBe(3);

      // 5. Cancel queued request 2 -> strips raw prompt from persisted queue file.
      const cancelRes = await invokeProfileBroker(scope, {
        kind: "control", request: { command: "cancel", sessionId: q2, profileSlot: 1 },
      }, async () => {}) as Record<string, unknown>;
      expect(cancelRes).toMatchObject({ ok: true, status: "cancelled", queueId: q2, submissionState: "not_submitted" });
      expect(q3.startsWith("vq_")).toBe(true);
      expect(readFileSync(verificationGatePath(scope), "utf8")).not.toContain("second-prompt");

      // 6. User closes window before finishing -> gate stays active and does NOT auto-reopen on next ask.
      inspectUrl = "https://www.google.com/sorry/index";
      closeInspectWindow();
      await new Promise(r => setTimeout(r, 30));
      expect(readVerificationGate(scope).active).toBe(true);
      expect(readVerificationGate(scope).userClosedWindow).toBe(true);
      expect(flushedPrompts).toEqual([]);

      // 7. Reopen via explicit inspect, complete verification, and flush q1 then q3 FIFO through normal ask path.
      challengeAction = undefined;
      await invokeProfileBroker(scope, { kind: "inspect", request: { providerId: "gemini", profileSlot: 1 } }, async () => {});
      inspectUrl = "https://gemini.google.com/app";
      closeInspectWindow();
      for (let i = 0; i < 40 && flushedPrompts.length < 2; i++) {
        await new Promise(r => setTimeout(r, 25));
      }
      expect(readVerificationGate(scope).active).toBe(false);
      expect(flushedPrompts).toEqual(["first-prompt", "third-prompt"]);
      const rawDisk = readFileSync(verificationGatePath(scope), "utf8");
      expect(rawDisk).not.toContain("first-prompt");
      expect(rawDisk).not.toContain("third-prompt");

      // 8. Retrieving completed answer via `web ask --session <s1>` returns the saved answer without resending!
      const retrieved = await invokeProfileBroker(scope, {
        kind: "ask", request: { providerId: "gemini", mode: "chat", profileSlot: 1, sessionId: s1, prompt: "" },
      }, async () => {}) as { turn: { answer: string } };
      expect(retrieved.turn.answer).toBe("ok:first-prompt");
      expect(flushedPrompts).toEqual(["first-prompt", "third-prompt"]);
    } finally {
      await broker1.close();
    }

    // 9. Broker restart: inactive gate auto-flushes queued items; running items are NEVER resent!
    writeVerificationGate(scope, {
      version: 1,
      active: false,
      inspectCommand: "tela web inspect --provider gemini --slot 1",
      notified: false,
      queue: [
        {
          queueId: "vq_stuck_running",
          sessionId: "vq_stuck_running",
          request: { providerId: "gemini", mode: "chat", profileSlot: 1, prompt: "never-resend-me" },
          queuedAt: new Date().toISOString(),
          submissionState: "not_submitted",
          status: "running",
        },
        {
          queueId: "vq_restart_queued",
          sessionId: "vq_restart_queued",
          request: { providerId: "gemini", mode: "chat", profileSlot: 1, prompt: "flush-on-startup" },
          queuedAt: new Date().toISOString(),
          submissionState: "not_submitted",
          status: "queued",
        },
      ],
    });
    const broker2 = await serveProfileBroker({
      scope, config, archive, runtime: makeRuntime, inspect: makeInspect(), close: async () => {}, idleMilliseconds: 60_000,
    });
    try {
      for (let i = 0; i < 40 && !flushedPrompts.includes("flush-on-startup"); i++) {
        await new Promise(r => setTimeout(r, 25));
      }
      expect(flushedPrompts).toContain("flush-on-startup");
      expect(flushedPrompts).not.toContain("never-resend-me");
      await expect(invokeProfileBroker(scope, {
        kind: "ask", request: { providerId: "gemini", mode: "chat", profileSlot: 1, sessionId: "vq_stuck_running", prompt: "" },
      }, async () => {})).rejects.toThrow(/not resent/i);
    } finally {
      await broker2.close();
    }
  } finally {
    if (prevProfileRoot === undefined) delete process.env.TELA_PROFILE_ROOT;
    else process.env.TELA_PROFILE_ROOT = prevProfileRoot;
    rmSync(root, { recursive: true, force: true });
  }
});

test("sign-in and verification copy are localized (ko/en), jargon-free, and separate userMessage from agentGuidance", () => {
  for (const locale of ["ko", "en"] as const) {
    for (const action of ["verification", "sign_in"] as const) {
      const copy = humanActionWindowCopy(action, locale);
      expect(copy.title).not.toMatch(/\b(slot|profile|broker|gate|tela web)\b/i);
      expect(copy.notice).not.toMatch(/\b(slot|profile|broker|gate|tela web)\b/i);
      for (const windowOpened of [true, false]) {
        const res = buildHumanActionWaitingResult({
          scope: { providerId: "gemini", profileSlot: 1 },
          entry: {
            queueId: "vq_1", sessionId: "vq_1",
            request: { providerId: "gemini", mode: "chat", profileSlot: 1, prompt: "hi" },
            queuedAt: "2026-12-22T00:00:00.000Z", submissionState: "not_submitted", status: "queued",
          },
          state: { version: 1, active: true, action, inspectCommand: "tela web inspect --provider gemini --slot 1", notified: true, queue: [] },
          action, windowOpened, locale,
        });
        expect(res.userMessage).not.toMatch(/\b(slot|profile|broker|gate|tela web)\b/i);
        expect(res.agentGuidance.doNotResend).toBe(true);
        // A caller that shows only the message must still not send the request again.
        expect(res.submissionState).toBe("queued");
        expect(res.message).toContain("Do not send it again");
        expect(res.message).toContain(res.agentGuidance.retrieveCommand);
        expect(res.agentGuidance.retrieveCommand).toContain("--session vq_1 --wait --answer");
        expect(res.agentGuidance.reopenCommand).toBe("tela web inspect --provider gemini --slot 1");
      }
    }
  }
});

test("openWebInspectionWindow renders human-action notice outside the provider page DOM via WebContentsView", async () => {
  const { openWebInspectionWindow } = await import("./web-inspection-window");
  let windowLoadedUrl = "";
  let pageLoadedUrl = "";
  let pageExecCalls = 0;
  let pageBounds: { x: number; y: number; width: number; height: number } | undefined;
  let addedChildView: unknown;
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const emit = (ev: string, ...args: unknown[]) => { for (const fn of listeners.get(ev) ?? []) fn(...args); };
  class FakeWebContentsView {
    webContents = {
      session: { flushStorageData() {}, cookies: { flushStore: async () => {} } },
      on(_ev: string, _fn: (...args: unknown[]) => void) {},
      once(_ev: string, _fn: (...args: unknown[]) => void) {},
      loadURL: async (u: string) => { pageLoadedUrl = u; },
      executeJavaScript: async () => { pageExecCalls++; },
    };
    setBounds(b: { x: number; y: number; width: number; height: number }) { pageBounds = b; }
  }
  class FakeBrowserWindow {
    contentView = { addChildView(v: unknown) { addedChildView = v; } };
    webContents = { session: { flushStorageData() {}, cookies: { flushStore: async () => {} } }, on() {}, once() {} };
    getContentBounds() { return { x: 0, y: 0, width: 1280, height: 900 }; }
    on(ev: string, fn: (...args: unknown[]) => void) { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); }
    once(ev: string, fn: (...args: unknown[]) => void) { this.on(ev, fn); }
    isDestroyed() { return false; }
    loadURL = async (u: string) => { windowLoadedUrl = u; };
    close() { emit("closed"); }
  }
  const win = openWebInspectionWindow({
    BrowserWindow: FakeBrowserWindow as never,
    WebContentsView: FakeWebContentsView as never,
    profile: { profileId: "gemini-1", entrypoint: "https://gemini.google.com/app" },
    title: "Tela — Google 확인",
    notice: "Google 확인을 완료하면 창이 자동으로 닫힙니다.",
  });
  await win.ready;
  expect(addedChildView).toBeInstanceOf(FakeWebContentsView);
  expect(pageBounds).toEqual({ x: 0, y: 56, width: 1280, height: 844 });
  expect(windowLoadedUrl.startsWith("data:text/html;charset=utf-8,")).toBe(true);
  expect(decodeURIComponent(windowLoadedUrl)).toContain("Google 확인을 완료하면 창이 자동으로 닫힙니다.");
  expect(pageLoadedUrl).toBe("https://gemini.google.com/app");
  expect(pageExecCalls).toBe(0);
  win.close();
  await win.closed;
});

test("a renamed title is confirmed only by a later fresh page, even when nothing needs deletion", async () => {
  const root = mkdtempSync(join(tmpdir(), "tela-prefix-verify-"));
  try {
    const now = Date.now();
    const archive = new FileTranscriptArchive({ directory: join(root, "archive"), now: () => now });
    saveEligibleRecord(archive, "recent", "conv-recent", new Date(now - 60_000).toISOString());
    let opens = 0, saved = false;
    const seen: string[][] = [];
    const provider: WebDelegationProvider = {
      id: "gemini",
      async getCapabilities() { return { modes: ["chat", "task"], connectors: false, approvals: false, models: [] }; },
      async openSession() { throw new Error("unused"); },
      async submitTurn() { throw new Error("unused"); },
      async observeTurn() { throw new Error("unused"); },
      async closeSession() {},
      async runWithSharedCleanupSurface(fn) { opens++; await fn(); },
      async cleanupConversation() { throw new Error("nothing is due"); },
      async repairPendingHistoryPrefixes(records, onConfirmed) {
        seen.push(records.map(record => record.session.id));
        if (saved) onConfirmed(records[0]!);
      },
    };
    const run = () => runWebCleanup({ providerId: "gemini", profileSlot: 1 }, {
      config: parseWebDelegationConfig({ providers: { gemini: { enabled: true } } }), archive, now: () => now,
      listGeminiTasks: () => [], createRuntime: async () => ({ provider, close: async () => {} }),
    });
    await run();
    expect(archive.read("recent")!.session.historyPrefixConfirmedAt).toBeUndefined();
    saved = true;
    await run();
    expect(archive.read("recent")!.session.historyPrefixConfirmedAt).toBeDefined();
    await run();
    expect(opens).toBe(2);
    expect(seen).toEqual([["recent"], ["recent"]]);
    // The caller was stopped before the answer was seen; the title is still due.
    const { historyPrefixConfirmedAt: _confirmed, ...session } = archive.read("recent")!.session;
    const { answer: _answer, ...turn } = archive.read("recent")!.turns[0]!;
    archive.save({ session: { ...session, id: "stopped", conversationId: "conv-stopped", conversationUrl: "https://gemini.google.com/app/conv-stopped" } as typeof session & { providerId: "gemini" },
      turns: [{ ...turn, id: "stopped-turn", sessionId: "stopped", status: "running" }] });
    saved = false;
    await run();
    expect(seen.at(-1)).toEqual(["stopped"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
