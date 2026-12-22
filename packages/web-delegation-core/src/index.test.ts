import { expect, test } from "bun:test";
import {
  WebDelegationManager,
  type DelegationSession,
  type DelegationTurn,
  type WebDelegationProvider,
} from "./index";

function provider(overrides: Partial<WebDelegationProvider> = {}): WebDelegationProvider {
  return {
    id: "gemini",
    async getCapabilities() {
      return { modes: ["chat", "task"], connectors: true, approvals: true, models: [] };
    },
    async openSession(input) {
      return {
        id: "gemini-session-1", providerId: "gemini", mode: input.mode, profileSlot: input.profileSlot,
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        status: "ready", createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
      };
    },
    async submitTurn(session, input) {
      return {
        id: "turn-1", sessionId: session.id, status: "running", prompt: input.prompt,
        createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
      };
    },
    async observeTurn(session, turnId) {
      return {
        id: turnId, sessionId: session.id, status: "completed", prompt: "question", answer: "answer",
        createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:01.000Z",
        completedAt: "2026-12-08T00:00:01.000Z",
      };
    },
    async closeSession() {},
    ...overrides,
  };
}

test("registers providers and creates a session for a supported mode", async () => {
  const manager = new WebDelegationManager([provider()]);
  const session = await manager.createSession({ providerId: "gemini", mode: "task", profileSlot: 1 });
  expect(manager.listProviders()).toEqual(["gemini"]);
  expect(session).toMatchObject({ providerId: "gemini", mode: "task", profileSlot: 1, status: "ready" });
  expect(manager.getSession(session.id)).toBe(session);
});

test("reopens an existing provider conversation only when its identity is preserved", async () => {
  const manager = new WebDelegationManager([provider()]);
  const session = await manager.createSession({
    providerId: "gemini", mode: "task", profileSlot: 1, conversationId: "task-123",
  });
  expect(session.conversationId).toBe("task-123");
  const mismatched = new WebDelegationManager([provider({
    async openSession(input) {
      return {
        id: "wrong-conversation", providerId: "gemini", mode: input.mode, profileSlot: input.profileSlot,
        conversationId: "another-task", status: "ready",
        createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
      };
    },
  })]);
  await expect(mismatched.createSession({
    providerId: "gemini", mode: "task", profileSlot: 1, conversationId: "task-123",
  })).rejects.toThrow("different conversation");
});

test("rejects duplicate providers, unknown providers, unsupported modes and invalid slots", async () => {
  const gemini = provider();
  const manager = new WebDelegationManager([gemini]);
  expect(() => manager.registerProvider(gemini)).toThrow("already registered");
  await expect(manager.createSession({ providerId: "ai-studio", mode: "chat", profileSlot: 1 }))
    .rejects.toThrow("not registered");
  await expect(new WebDelegationManager([provider({
    async getCapabilities() { return { modes: ["chat"], connectors: false, approvals: false, models: [] }; },
  })]).createSession({ providerId: "gemini", mode: "task", profileSlot: 1 })).rejects.toThrow("does not support task");
  await expect(new WebDelegationManager([provider({
    async openSession(input) {
      return { id: "closed-session", providerId: "gemini", mode: input.mode, profileSlot: input.profileSlot,
        status: "closed", createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z" };
    },
  })]).createSession({ providerId: "gemini", mode: "chat", profileSlot: 1 })).rejects.toThrow("session that is not ready");
  await expect(manager.createSession({ providerId: "gemini", mode: "chat", profileSlot: 0 }))
    .rejects.toThrow("profile slot");
});

test("submits and observes turns only through the owning open session", async () => {
  const manager = new WebDelegationManager([provider()]);
  const session = await manager.createSession({ providerId: "gemini", mode: "chat", profileSlot: 2 });
  const turn = await manager.submitTurn(session.id, { prompt: "Inspect this project" });
  expect(turn).toMatchObject({ sessionId: session.id, prompt: "Inspect this project", status: "running" });
  expect(await manager.observeTurn(session.id, turn.id)).toMatchObject({ id: turn.id, answer: "answer" });
  await expect(manager.submitTurn(session.id, { prompt: "  " })).rejects.toThrow("non-empty");
  await expect(manager.observeTurn("foreign-session", turn.id)).rejects.toThrow("not owned");
});

test("rejects provider responses that cross session ownership", async () => {
  const mismatched: DelegationTurn = {
    id: "turn-1", sessionId: "another-session", status: "running", prompt: "question",
    createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
  };
  const manager = new WebDelegationManager([provider({ async submitTurn() { return mismatched; } })]);
  const session = await manager.createSession({ providerId: "gemini", mode: "chat", profileSlot: 1 });
  await expect(manager.submitTurn(session.id, { prompt: "question" })).rejects.toThrow("mismatched session ownership");
});

test("closes a provider session once and prevents later turns", async () => {
  let closes = 0;
  const manager = new WebDelegationManager([provider({ async closeSession(_session: DelegationSession) { closes++; } })]);
  const session = await manager.createSession({ providerId: "gemini", mode: "chat", profileSlot: 1 });
  const closed = await manager.closeSession(session.id);
  expect(closed.status).toBe("closed");
  expect(await manager.closeSession(session.id)).toBe(closed);
  expect(closes).toBe(1);
  await expect(manager.submitTurn(session.id, { prompt: "after close" })).rejects.toThrow("session is closed");
});
