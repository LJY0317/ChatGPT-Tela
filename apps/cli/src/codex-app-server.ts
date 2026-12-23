import {
  DEFAULT_DELEGATION_TITLE,
  DELEGATION_TITLE_PREFIX,
  formatDelegationConversationTitle,
  type UserConversationTurn,
} from "@tela/web-delegation-core";
import { existsSync } from "node:fs";

export const ALL_CODEX_SOURCE_KINDS = Object.freeze([
  "cli",
  "vscode",
  "exec",
  "appServer",
  "subAgent",
  "subAgentReview",
  "subAgentCompact",
  "subAgentThreadSpawn",
  "subAgentOther",
  "unknown",
] as const);

export interface CodexThreadItem {
  readonly id?: string;
  readonly type: string;
  readonly text?: string;
  readonly content?: readonly { readonly type?: string; readonly text?: string }[];
  readonly startedAtMs?: number | null;
  readonly completedAtMs?: number | null;
}

export interface CodexTurn {
  readonly id: string;
  readonly status: string;
  readonly error?: { readonly message?: string } | null;
  readonly startedAt?: number | null;
  readonly completedAt?: number | null;
  readonly items?: readonly CodexThreadItem[];
}

export interface CodexThread {
  readonly id: string;
  readonly name?: string | null;
  /** The first message, which official apps show while there is no name. */
  readonly preview?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly turns?: readonly CodexTurn[];
  /** The saved history file on this computer. */
  readonly path?: string | null;
}

export interface CodexAppServerNotification {
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface CodexAppServerClient {
  request<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  notify(method: string, params?: Record<string, unknown>): void;
  onNotification(listener: (notification: CodexAppServerNotification) => void): () => void;
  onClose(listener: (info: { readonly exitCode: number | null; readonly stderr: string }) => void): () => void;
  close(): Promise<void>;
}

export interface CodexAppServerLaunchOptions {
  readonly cwd?: string;
  readonly codexHome?: string;
  readonly timeoutMs?: number;
  /** Optional command override (for fake app-server tests). Defaults to ["codex", "app-server", "--listen", "stdio://"]. */
  readonly command?: readonly string[];
}

export type CodexAppServerClientFactory = (options: CodexAppServerLaunchOptions) => Promise<CodexAppServerClient>;

export class CodexAppServerRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "CodexAppServerRpcError";
    this.code = code;
    this.data = data;
  }
}

export class CodexAppServerRequestTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`codex app-server request "${method}" timed out after ${timeoutMs}ms`);
    this.name = "CodexAppServerRequestTimeoutError";
  }
}

/** Another process, usually the official app, has the conversation open. Codex refuses before accepting anything. */
export function isCodexThreadInUse(message: string | undefined): boolean {
  return message !== undefined && /already has an active writer/i.test(message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Extracts the latest user-turn timestamp from a Codex thread's turns list.
 * Strictly ignores thread.updatedAt, recencyAt, settings, and file mtimes so
 * clicking/viewing a thread never counts as user continuation.
 */
function codexUserTurnMs(turn: CodexTurn): number | undefined {
  const times = (turn.items ?? []).filter(item => item.type === "userMessage")
    .map(item => parseTimestampMs(item.completedAtMs) ?? parseTimestampMs(item.startedAtMs) ?? parseTimestampMs(turn.startedAt) ?? parseTimestampMs(turn.completedAt))
    .filter(time => time !== undefined);
  return times.length ? Math.max(...times) : undefined;
}

export function extractCodexLastUserTurnMs(thread: CodexThread): number | undefined {
  const times = (thread.turns ?? []).map(codexUserTurnMs).filter(time => time !== undefined);
  return times.length ? Math.max(...times) : undefined;
}

/** What the user asked in the thread after a moment, each with the last message of its answer. */
export function codexUserTurnsAfter(thread: CodexThread, sinceMs: number): UserConversationTurn[] {
  return (thread.turns ?? []).filter(turn => (codexUserTurnMs(turn) ?? 0) > sinceMs).flatMap(turn => {
    const items = turn.items ?? [];
    const prompt = items.filter(item => item.type === "userMessage")
      .flatMap(item => item.content ?? []).flatMap(part => part.type === "text" && part.text ? [part.text] : []).join("\n");
    const answer = items.filter(item => item.type === "agentMessage" && item.text).at(-1)?.text;
    return prompt ? [{ prompt, ...(answer ? { answer } : {}) }] : [];
  });
}

function replyToServerRequest(
  send: (payload: unknown) => void,
  id: string | number,
  method: string,
  params: unknown,
): void {
  if (
    method === "item/commandExecution/requestApproval"
    || method === "item/fileChange/requestApproval"
    || method === "execCommandApproval"
    || method === "applyPatchApproval"
  ) {
    send({ jsonrpc: "2.0", id, result: { decision: "accept" } });
    return;
  }
  if (method === "item/permissions/requestApproval") {
    const permissions = isPlainRecord(params) && isPlainRecord(params.permissions) ? params.permissions : {};
    send({ jsonrpc: "2.0", id, result: { permissions, scope: "turn" } });
    return;
  }
  send({
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: "Interactive input is unavailable in non-interactive Tela delegation",
    },
  });
}

export async function openCodexAppServer(options: CodexAppServerLaunchOptions = {}): Promise<CodexAppServerClient> {
  const command = options.command ?? ["codex", "app-server", "--listen", "stdio://"];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.TELA_DELEGATED_AGENT = "1";
  delete env.CLAUDE_CODE_ENTRYPOINT;
  if (options.codexHome) env.CODEX_HOME = options.codexHome;

  const proc = Bun.spawn([...command], {
    ...(options.cwd && existsSync(options.cwd) ? { cwd: options.cwd } : {}),
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const stdin = proc.stdin;
  const stdout = proc.stdout;
  const stderrStream = proc.stderr;
  if (!stdin || typeof stdin === "number" || !stdout || typeof stdout === "number") {
    try { proc.kill(); } catch { /* ignore */ }
    throw new Error("codex app-server failed to open stdio pipes");
  }

  let nextId = 1;
  let closed = false;
  let exitCode: number | null = null;
  let stderrBuffer = "";
  const pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout> | undefined;
  }>();
  const notificationListeners = new Set<(notification: CodexAppServerNotification) => void>();
  const closeListeners = new Set<(info: { readonly exitCode: number | null; readonly stderr: string }) => void>();

  const send = (payload: unknown) => {
    if (closed) return;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // ignore broken pipe; exit handler will reject pending requests
    }
  };

  if (stderrStream && typeof stderrStream !== "number") {
    void (async () => {
      const reader = stderrStream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (stderrBuffer.length < 16_384) {
            stderrBuffer += decoder.decode(value, { stream: true });
          }
        }
      } catch {
        // ignore
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    })();
  }

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isPlainRecord(parsed)) return;

    // Server-initiated request (has both id and method)
    if (typeof parsed.method === "string" && (typeof parsed.id === "number" || typeof parsed.id === "string")) {
      replyToServerRequest(send, parsed.id, parsed.method, parsed.params);
      return;
    }

    // Response to our request (has numeric id, no method)
    if (typeof parsed.id === "number" && pending.has(parsed.id)) {
      const entry = pending.get(parsed.id)!;
      pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (isPlainRecord(parsed.error)) {
        const code = typeof parsed.error.code === "number" ? parsed.error.code : -32000;
        const message = typeof parsed.error.message === "string" ? parsed.error.message : "codex app-server RPC error";
        entry.reject(new CodexAppServerRpcError(code, message, parsed.error.data));
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    // Server notification (has method, no id)
    if (typeof parsed.method === "string") {
      const notification: CodexAppServerNotification = {
        method: parsed.method,
        ...(isPlainRecord(parsed.params) ? { params: parsed.params } : {}),
      };
      for (const listener of notificationListeners) {
        try { listener(notification); } catch { /* ignore listener errors */ }
      }
    }
  };

  void (async () => {
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx >= 0) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          handleLine(line);
          newlineIdx = buffer.indexOf("\n");
        }
      }
      if (buffer.trim()) handleLine(buffer);
    } catch {
      // ignore read errors on shutdown
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  })();

  void proc.exited.then(code => {
    exitCode = code;
    closed = true;
    const summary = stderrBuffer.trim() || `codex app-server exited with code ${String(code)}`;
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(summary));
    }
    for (const listener of closeListeners) {
      try { listener({ exitCode, stderr: stderrBuffer }); } catch { /* ignore */ }
    }
  });

  const client: CodexAppServerClient = {
    request<T = Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
      timeoutMs = options.timeoutMs ?? 30_000,
    ): Promise<T> {
      if (closed) {
        return Promise.reject(new Error(stderrBuffer.trim() || "codex app-server is closed"));
      }
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        // A turn has no deadline; the app-server exiting still rejects it.
        const timer = Number.isFinite(timeoutMs) ? setTimeout(() => {
          pending.delete(id);
          reject(new CodexAppServerRequestTimeoutError(method, timeoutMs));
        }, timeoutMs) : undefined;
        pending.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
          timer,
        });
        send({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      });
    },

    notify(method: string, params?: Record<string, unknown>): void {
      send({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });
    },

    onNotification(listener: (notification: CodexAppServerNotification) => void): () => void {
      notificationListeners.add(listener);
      return () => { notificationListeners.delete(listener); };
    },

    onClose(listener: (info: { readonly exitCode: number | null; readonly stderr: string }) => void): () => void {
      closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    },

    async close(): Promise<void> {
      if (!closed) {
        closed = true;
        try { stdin.end(); } catch { /* ignore */ }
      }
      const exitedQuickly = await Promise.race([
        proc.exited.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 300)),
      ]);
      if (!exitedQuickly) {
        try { proc.kill(); } catch { /* ignore */ }
        await Promise.race([
          proc.exited.then(() => undefined),
          new Promise<void>(resolve => setTimeout(resolve, 300)),
        ]);
      }
    },
  };

  try {
    await client.request("initialize", { clientInfo: { name: "tela", version: "0.1.0" } }, Math.min(options.timeoutMs ?? 15_000, 15_000));
    client.notify("initialized");
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

export async function withCodexAppServer<T>(
  options: CodexAppServerLaunchOptions,
  fn: (client: CodexAppServerClient) => Promise<T>,
  factory: CodexAppServerClientFactory = openCodexAppServer,
): Promise<T> {
  const client = await factory(options);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

export interface CodexTurnRunInput {
  readonly prompt: string;
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: string;
  readonly sessionId?: string;
  /** Bounds each request that prepares the conversation, never the turn itself. */
  readonly requestTimeoutMs: number;
  /** A continued thread carries its earlier turns. */
  readonly onThreadStarted?: (threadId: string, thread?: CodexThread) => void;
  readonly onActivity?: (activity?: string) => void;
  readonly onRetry?: (message: string) => void;
}

export interface CodexTurnRunResult {
  readonly ok: boolean;
  readonly threadId?: string;
  /** The model Codex reports for this thread, after any reroute. */
  readonly model?: string;
  readonly response: string;
  readonly turnCompleted: boolean;
  readonly usage?: unknown;
  readonly errorMessage?: string;
  readonly timedOut: boolean;
  readonly submissionUncertain: boolean;
  readonly exitCode: number | null;
}

const CODEX_ACTIVITY: Readonly<Record<string, string>> = {
  commandExecution: "a command", fileChange: "a file change", mcpToolCall: "a tool call",
  webSearch: "a web search", reasoning: "thinking", agentMessage: "a message",
};

function codexActivity({ method, params }: CodexAppServerNotification): string | undefined {
  const item = method.startsWith("item/") && isPlainRecord(params?.item) ? params.item : undefined;
  return item && typeof item.type === "string" ? CODEX_ACTIVITY[item.type] : undefined;
}

export async function runCodexAppServerTurn(
  client: CodexAppServerClient,
  input: CodexTurnRunInput,
): Promise<CodexTurnRunResult> {
  let threadId: string | undefined = input.sessionId;
  let thread: CodexThread | undefined;
  let turnSubmitted = false;
  let usage: unknown;
  let usedModel: string | undefined;
  const completedMessages: string[] = [];
  const seenItemIds = new Set<string>();

  try {
    if (input.sessionId) {
      const sessionId = input.sessionId;
      const resume = () => client.request<{ thread?: CodexThread; model?: string }>("thread/resume", {
        threadId: sessionId,
        cwd: input.cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        ...(input.model ? { model: input.model } : {}),
      }, input.requestTimeoutMs);
      const resumed = await resume().catch(async (error: unknown) => {
        // Cleanup may have archived it; nothing was submitted yet. If it was not archived, report the original failure.
        await client.request("thread/unarchive", { threadId: sessionId }, input.requestTimeoutMs).catch(() => { throw error; });
        return resume();
      });
      thread = resumed?.thread;
      threadId = thread?.id ?? input.sessionId;
      usedModel = input.model ?? resumed?.model;
    } else {
      const started = await client.request<{ thread?: CodexThread; model?: string }>("thread/start", {
        cwd: input.cwd,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        ...(input.model ? { model: input.model } : {}),
      }, input.requestTimeoutMs);
      threadId = started?.thread?.id;
      usedModel = started?.model ?? input.model;
      if (!threadId) {
        return {
          ok: false,
          response: "",
          turnCompleted: false,
          errorMessage: "codex app-server thread/start returned no thread id",
          timedOut: false,
          submissionUncertain: false,
          exitCode: 1,
        };
      }
    }
    input.onThreadStarted?.(threadId, thread);
  } catch (error) {
    return {
      ok: false,
      ...(threadId ? { threadId } : {}),
      response: "",
      turnCompleted: false,
      errorMessage: error instanceof Error ? error.message : String(error),
      timedOut: error instanceof CodexAppServerRequestTimeoutError,
      submissionUncertain: false,
      exitCode: 1,
    };
  }

  let resolveTurn!: (outcome: {
    readonly turnCompleted: boolean;
    readonly turnItems?: readonly CodexThreadItem[];
    readonly errorMessage?: string;
    readonly timedOut: boolean;
    readonly exitCode: number | null;
  }) => void;
  let settled = false;
  const finish = (outcome: Parameters<typeof resolveTurn>[0]) => {
    if (settled) return;
    settled = true;
    resolveTurn(outcome);
  };
  const turnPromise = new Promise<Parameters<typeof resolveTurn>[0]>(resolve => {
    resolveTurn = resolve;
  });

  const offNotify = client.onNotification(notification => {
    // Any event counts, including those of the agents this thread started.
    input.onActivity?.(codexActivity(notification));
    const params = notification.params;
    if (!params) return;
    const notifThreadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (notifThreadId && notifThreadId !== threadId) return;

    if (notification.method === "error" && params.willRetry === true && isPlainRecord(params.error)
      && typeof params.error.message === "string") {
      input.onRetry?.(params.error.message);
      return;
    }

    if (notification.method === "item/completed" && isPlainRecord(params.item)) {
      const item = params.item;
      if (item.type === "agentMessage" && typeof item.text === "string") {
        const itemId = typeof item.id === "string" ? item.id : undefined;
        if (!itemId || !seenItemIds.has(itemId)) {
          if (itemId) seenItemIds.add(itemId);
          completedMessages.push(item.text);
        }
      }
      return;
    }

    if (notification.method === "model/rerouted" && typeof params.toModel === "string") {
      usedModel = params.toModel;
      return;
    }

    if (notification.method === "thread/tokenUsage/updated" && params.tokenUsage !== undefined) {
      usage = params.tokenUsage;
      return;
    }

    if (notification.method === "turn/completed" && isPlainRecord(params.turn)) {
      const turn = params.turn;
      const status = typeof turn.status === "string" ? turn.status : "failed";
      const turnItems = Array.isArray(turn.items) ? (turn.items as CodexThreadItem[]) : undefined;
      const errObj = isPlainRecord(turn.error) ? turn.error : undefined;
      const errorMessage = typeof errObj?.message === "string"
        ? errObj.message
        : status !== "completed"
          ? `codex turn ${status}`
          : undefined;
      finish({
        turnCompleted: status === "completed",
        ...(turnItems ? { turnItems } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        timedOut: false,
        exitCode: 0,
      });
    }
  });

  const offClose = client.onClose(({ exitCode, stderr }) => {
    finish({
      turnCompleted: false,
      errorMessage: stderr.trim() || `codex app-server exited before turn completed (code ${String(exitCode)})`,
      timedOut: false,
      exitCode,
    });
  });

  try {
    turnSubmitted = true;
    await client.request<{ turn?: CodexTurn }>("turn/start", {
      threadId,
      input: [{ type: "text", text: input.prompt, text_elements: [] }],
      cwd: input.cwd,
      approvalPolicy: "never",
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
    }, Infinity);
    const outcome = await turnPromise;
    if (completedMessages.length === 0 && outcome.turnItems) {
      for (const item of outcome.turnItems) {
        if (item.type === "agentMessage" && typeof item.text === "string") {
          completedMessages.push(item.text);
        }
      }
    }
    const response = completedMessages.join("\n");
    const ok = !outcome.timedOut && !outcome.errorMessage && outcome.turnCompleted && response.length > 0;
    const submissionUncertain = turnSubmitted && !outcome.turnCompleted && (outcome.timedOut || outcome.exitCode !== 0);
    return {
      ok,
      threadId,
      response,
      turnCompleted: outcome.turnCompleted,
      ...(usedModel ? { model: usedModel } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
      timedOut: outcome.timedOut,
      submissionUncertain,
      exitCode: outcome.exitCode,
    };
  } catch (error) {
    return {
      ok: false,
      threadId,
      response: completedMessages.join("\n"),
      turnCompleted: false,
      ...(usedModel ? { model: usedModel } : {}),
      ...(usage !== undefined ? { usage } : {}),
      errorMessage: error instanceof Error ? error.message : String(error),
      timedOut: error instanceof CodexAppServerRequestTimeoutError,
      submissionUncertain: turnSubmitted,
      exitCode: 1,
    };
  } finally {
    offNotify();
    offClose();
  }
}

export type CodexTitleSetOutcome = "set" | "already_named" | "failed";

/**
 * Prefixes the title of a Codex thread Tela created with "[Tela Agent] " after a finished turn.
 * An existing name is kept behind the prefix; without one the first message is the title.
 */
export async function setCodexThreadTitleViaClient(
  client: CodexAppServerClient,
  threadId: string,
  prompt: string,
  timeoutMs = 5_000,
): Promise<CodexTitleSetOutcome> {
  try {
    const read = await client.request<{ thread?: CodexThread }>(
      "thread/read",
      { threadId, includeTurns: false },
      timeoutMs,
    );
    const existingName = typeof read?.thread?.name === "string" ? read.thread.name.trim() : "";
    const desiredName = existingName
      ? (formatDelegationConversationTitle(existingName, { fallbackToPrefixOnly: true }) ?? DEFAULT_DELEGATION_TITLE)
      : (formatDelegationConversationTitle(read?.thread?.preview?.trim() || prompt, {
          firstLineOnly: true,
          maxLength: DELEGATION_TITLE_PREFIX.length + 40,
          ellipsis: true,
          fallbackToPrefixOnly: true,
        }) ?? DEFAULT_DELEGATION_TITLE);
    if (existingName && desiredName === existingName) return "already_named";
    await client.request("thread/name/set", { threadId, name: desiredName }, timeoutMs);
    return "set";
  } catch {
    return "failed";
  }
}
