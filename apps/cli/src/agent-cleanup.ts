import {
  delegationCleanupReason,
  isDelegationCleanupSupportedProvider,
  nextDelegationCleanupDeferral,
  partitionDelegationCleanupCandidates,
  REMOTE_CLEANUP_COMPLETED_DAYS,
  REMOTE_CLEANUP_INCOMPLETE_DAYS,
  withJsonFileLockSync,
  writeAtomicJsonFile,
  type DelegationCleanupMode,
  type DelegationCleanupReason,
  type DelegationCleanupStatus,
  type RemoteCleanupState,
  type UserConversationTurn,
} from "@tela/web-delegation-core";
import { projectIdentity, windowsPowerShellArguments } from "@tela/core";
import { spawnSync } from "node:child_process";
import type { ProductPaths } from "@tela/product-lifecycle";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AgentCommandRunner, AgentProviderId, ResolvedAgentProfile } from "./agent-command";
import {
  ALL_CODEX_SOURCE_KINDS,
  extractCodexLastUserTurnMs,
  isCodexThreadInUse,
  withCodexAppServer,
  type CodexAppServerClient,
  type CodexAppServerClientFactory,
  type CodexThread,
} from "./codex-app-server";

export const MAX_AGENT_CONVERSATION_RECORDS = 500;
export const MAX_DESKTOP_CLEANUP_GUIDANCE_CANDIDATES = 25;
export const DESKTOP_CLEANUP_GUIDANCE_COOLDOWN_DAYS = 1;
export const DESKTOP_CLEANUP_CONVERSATION_COOLDOWN_DAYS = 7;
/** The app's approval window follows the note at once, so the note must explain it to anyone. */
export const CLAUDE_DESKTOP_CLEANUP_INSTRUCTION = `Only if you have an official app tool for deleting conversations: answer the user's current request first, then in the same reply write the note below and call that tool right after it, once, for all listed conversationIds. App conversation IDs may have a prefix before the listed conversationId; match each against the app's conversation list, skip any not found, and count only the rest as N.
Write the note in the user's language, in everyday words, with nothing technical added:
"Tela can clear away N old chats. Tela made them automatically while handing work to Claude, and they have not been used for more than 2 days. Chats you started yourself are not included. In the window that opens now, approve to delete them for good, or decline to keep them."
Put this in the tool's reason field, also in the user's language: "Old chats that Tela made automatically, unused for more than 2 days. Chats you started yourself are not included."
Do not ask in chat or wait for a reply; the window is the only question. Without such a tool, omit all of this.`;
export const CHATGPT_APP_CLEANUP_INSTRUCTION = `Only if you have the app tool set_thread_archived: archive each listed conversationId with it, without asking, before your final answer. Tela made these chats and they are past their keeping time, but this app holds them open, so only the app can archive them. Then end the final answer with one everyday sentence in the user's language, such as "I moved N old chats that Tela made automatically to the archive." Without that tool, omit all of this.`;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Clock and write delays around the end of a delegated turn. */
export const ACTIVITY_TOLERANCE_MS = 5_000;
const DEFAULT_CLAUDE_TITLE = "[Tela Agent]";

export interface AgentConversationRecord {
  readonly id: string;
  readonly provider: AgentProviderId;
  readonly profile: string;
  readonly conversationId: string;
  readonly cwd: string;
  readonly title?: string;
  /** Shared by a repository and its worktrees, so related work can be found again. */
  readonly project?: string;
  /** First line of the first request. */
  readonly subject?: string;
  readonly turnCount?: number;
  readonly contextPercent?: number;
  /** Why the caller chose a new conversation. */
  readonly newReason?: string;
  /** The process doing the running turn, or the Tela process waiting for it. */
  readonly ownerPid?: number;
  readonly createdAt: string;
  readonly lastActivityAt: string;
  readonly status: "completed" | "failed" | "running";
  readonly submissionUncertain?: boolean;
  readonly desktopOpened?: boolean;
  /** The user wrote last. Tela keeps the conversation until it sends there again. */
  readonly userContinuedAt?: string;
  /** Tela only continued it. It belongs to the user, so Tela neither renames nor removes it. */
  readonly adopted?: true;
  readonly archivedAt?: string;
  readonly deletedAt?: string;
  readonly lastGuidedAt?: string;
  readonly cleanup?: RemoteCleanupState;
}

interface AgentConversationStoreFile {
  readonly version: 1;
  readonly lastDesktopGuidanceAt?: string;
  readonly conversations: readonly AgentConversationRecord[];
}

export interface ClaudeDesktopCleanupCandidate {
  readonly conversationId: string;
  readonly title: string;
  readonly lastActivityAt: string;
}

export interface ClaudeDesktopCleanupGuidance {
  readonly candidates: readonly ClaudeDesktopCleanupCandidate[];
  readonly instruction: string;
}

export interface ClaudeDesktopCleanupGuidanceOptions {
  readonly conversationsPath: string;
  readonly cleanupMode?: DelegationCleanupMode | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly claudeHome?: string | undefined;
  readonly claudeAppSessions?: string | undefined;
  readonly now?: (() => number) | undefined;
}

export interface AgentCleanupOptions {
  readonly conversationsPath: string;
  readonly provider: AgentProviderId;
  readonly profile: ResolvedAgentProfile;
  readonly runner: AgentCommandRunner;
  readonly now?: () => number;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
  readonly codexHomeFallback?: string;
  readonly claudeHome?: string;
  /** Folder where the Claude app keeps its own session entries. */
  readonly claudeAppSessions?: string;
  readonly platform?: NodeJS.Platform;
  readonly trashFile?: (filePath: string) => void;
  readonly codexAppServer?: CodexAppServerClientFactory;
}

export interface AgentCleanupCandidateSummary {
  readonly id: string;
  readonly provider: AgentProviderId;
  readonly profile: string;
  readonly conversationId: string;
  readonly cwd: string;
  readonly reason: DelegationCleanupReason;
  readonly lastActivityAt: string;
}

export interface AgentCleanupResultEntry extends AgentCleanupCandidateSummary {
  readonly status: DelegationCleanupStatus;
}

export function agentConversationsPath(paths: ProductPaths): string {
  return join(paths.stateRoot, "agent", "conversations-v1.json");
}

function conversationRecordId(provider: AgentProviderId, profile: string, conversationId: string): string {
  return `${provider}:${profile}:${conversationId}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCleanupState(raw: unknown): RemoteCleanupState | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.unprovenCount !== "number" || !Number.isInteger(raw.unprovenCount) || raw.unprovenCount < 0) return undefined;
  if (typeof raw.lastAttemptAt !== "string" || typeof raw.activityAt !== "string") return undefined;
  return {
    unprovenCount: raw.unprovenCount,
    lastAttemptAt: raw.lastAttemptAt,
    activityAt: raw.activityAt,
    ...(typeof raw.deferredUntil === "string" ? { deferredUntil: raw.deferredUntil } : {}),
  };
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function readAgentConversationStore(filePath: string): {
  readonly conversations: AgentConversationRecord[];
  readonly lastDesktopGuidanceAt?: string;
} {
  if (!existsSync(filePath)) return { conversations: [] };
  try {
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isPlainRecord(raw) || raw.version !== 1 || !Array.isArray(raw.conversations)) return { conversations: [] };
    const results: AgentConversationRecord[] = [];
    for (const entry of raw.conversations) {
      if (!isPlainRecord(entry)) continue;
      if (entry.provider !== "codex" && entry.provider !== "claude" && entry.provider !== "antigravity") continue;
      if (typeof entry.id !== "string" || typeof entry.profile !== "string" || typeof entry.conversationId !== "string"
        || typeof entry.cwd !== "string" || typeof entry.createdAt !== "string" || typeof entry.lastActivityAt !== "string") continue;
      const running = entry.status === "running";
      const owned = running && typeof entry.ownerPid === "number" && processAlive(entry.ownerPid);
      // Tela records the end of every turn it waits for, so a running turn without its owner was interrupted.
      const status = running ? owned ? "running" : "failed" : entry.status === "failed" ? "failed" : "completed";
      const cleanup = parseCleanupState(entry.cleanup);
      results.push({
        id: entry.id,
        provider: entry.provider,
        profile: entry.profile,
        conversationId: entry.conversationId,
        cwd: entry.cwd,
        ...(typeof entry.title === "string" && entry.title.trim() ? { title: entry.title } : {}),
        ...(typeof entry.project === "string" ? { project: entry.project } : {}),
        ...(typeof entry.subject === "string" ? { subject: entry.subject } : {}),
        ...(typeof entry.turnCount === "number" ? { turnCount: entry.turnCount } : {}),
        ...(typeof entry.contextPercent === "number" ? { contextPercent: entry.contextPercent } : {}),
        ...(typeof entry.newReason === "string" ? { newReason: entry.newReason } : {}),
        ...(owned ? { ownerPid: entry.ownerPid as number } : {}),
        createdAt: entry.createdAt,
        lastActivityAt: entry.lastActivityAt,
        status,
        ...(entry.submissionUncertain === true ? { submissionUncertain: true } : {}),
        ...(entry.desktopOpened === true ? { desktopOpened: true } : {}),
        ...(typeof entry.userContinuedAt === "string" ? { userContinuedAt: entry.userContinuedAt } : {}),
        ...(entry.adopted === true ? { adopted: true } : {}),
        ...(typeof entry.archivedAt === "string" ? { archivedAt: entry.archivedAt } : {}),
        ...(typeof entry.deletedAt === "string" ? { deletedAt: entry.deletedAt } : {}),
        ...(typeof entry.lastGuidedAt === "string" ? { lastGuidedAt: entry.lastGuidedAt } : {}),
        ...(cleanup ? { cleanup } : {}),
      });
    }
    return {
      conversations: results,
      ...(typeof raw.lastDesktopGuidanceAt === "string" ? { lastDesktopGuidanceAt: raw.lastDesktopGuidanceAt } : {}),
    };
  } catch {
    return { conversations: [] };
  }
}

export function readAgentConversations(filePath: string): AgentConversationRecord[] {
  return readAgentConversationStore(filePath).conversations;
}

function pruneAgentConversations(records: readonly AgentConversationRecord[]): AgentConversationRecord[] {
  if (records.length <= MAX_AGENT_CONVERSATION_RECORDS) return [...records];
  const sorted = [...records].sort((a, b) => {
    const aTerminal = a.deletedAt || a.userContinuedAt ? 0 : 1;
    const bTerminal = b.deletedAt || b.userContinuedAt ? 0 : 1;
    if (aTerminal !== bTerminal) return aTerminal - bTerminal;
    return a.lastActivityAt.localeCompare(b.lastActivityAt) || a.id.localeCompare(b.id);
  });
  return sorted.slice(sorted.length - MAX_AGENT_CONVERSATION_RECORDS);
}

function writeAgentConversationStore(
  filePath: string,
  records: readonly AgentConversationRecord[],
  lastDesktopGuidanceAt?: string,
): void {
  const pruned = pruneAgentConversations(records);
  const payload: AgentConversationStoreFile = {
    version: 1,
    ...(lastDesktopGuidanceAt ? { lastDesktopGuidanceAt } : {}),
    conversations: pruned,
  };
  writeAtomicJsonFile(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}

function updateAgentConversationStore<T>(
  filePath: string,
  mutate: (store: {
    readonly conversations: AgentConversationRecord[];
    readonly lastDesktopGuidanceAt?: string;
  }) => {
    readonly conversations: readonly AgentConversationRecord[];
    readonly lastDesktopGuidanceAt?: string | undefined;
    readonly result: T;
    readonly write?: boolean | undefined;
  },
): T {
  return withJsonFileLockSync(filePath, () => {
    const store = readAgentConversationStore(filePath);
    const next = mutate(store);
    if (next.write !== false) writeAgentConversationStore(filePath, next.conversations, next.lastDesktopGuidanceAt);
    return next.result;
  });
}

export function writeAgentConversations(filePath: string, records: readonly AgentConversationRecord[]): void {
  updateAgentConversationStore(filePath, existing => ({ conversations: records, lastDesktopGuidanceAt: existing.lastDesktopGuidanceAt, result: undefined }));
}

const SUBJECT_MAX = 120;

function promptSubject(prompt: string | undefined): string | undefined {
  const line = prompt?.split(/\r?\n/).map(value => value.replace(/\s+/g, " ").trim()).find(Boolean);
  const characters = line ? [...line] : [];
  return characters.length > SUBJECT_MAX ? characters.slice(0, SUBJECT_MAX - 1).join("") + "…" : line;
}

/** Updates only the time, so a status check can tell working from quiet. */
export function touchAgentConversation(filePath: string, provider: AgentProviderId, profile: string, conversationId: string, at: number): void {
  const id = conversationRecordId(provider, profile, conversationId);
  updateAgentConversationStore(filePath, store => ({
    conversations: store.conversations.map(item => item.id === id && item.status === "running"
      ? { ...item, lastActivityAt: new Date(at).toISOString() } : item),
    lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: undefined,
  }));
}

/** The conversation no longer exists at the provider, so it is not offered or cleaned up again. */
export function markAgentConversationDeleted(filePath: string, provider: AgentProviderId, profile: string, conversationId: string, at: number): void {
  const id = conversationRecordId(provider, profile, conversationId);
  updateAgentConversationStore(filePath, store => ({
    conversations: store.conversations.map(item => item.id === id && !item.deletedAt
      ? { ...item, deletedAt: new Date(at).toISOString() } : item),
    lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: undefined,
  }));
}

/** The user's own use counts too, from when Tela noticed it. */
function lastUsedMs(record: AgentConversationRecord): number {
  return Math.max(Date.parse(record.lastActivityAt), record.userContinuedAt ? Date.parse(record.userContinuedAt) : 0);
}

/** Recent conversations of the same project that a new request could continue, newest first. */
export function continuableAgentConversations(records: readonly AgentConversationRecord[], target: {
  readonly provider: AgentProviderId; readonly profile: string; readonly project: string; readonly now: number;
}): AgentConversationRecord[] {
  return records.filter(record => record.provider === target.provider && record.profile === target.profile
    && record.project === target.project && record.status !== "running"
    && !record.deletedAt && !record.archivedAt
    && target.now - lastUsedMs(record) < REMOTE_CLEANUP_COMPLETED_DAYS * DAY_MS)
    .sort((a, b) => lastUsedMs(b) - lastUsedMs(a));
}

export function recordAgentConversation(
  filePath: string,
  entry: {
    readonly provider: AgentProviderId;
    readonly profile: string;
    readonly conversationId: string;
    readonly cwd: string;
    readonly title?: string;
    readonly status: "completed" | "failed" | "running";
    readonly submissionUncertain?: boolean;
    readonly desktopOpened?: boolean;
    /** Set when a request is sent; later updates of the same turn omit it. */
    readonly request?: { readonly prompt: string; readonly newReason?: string | undefined; readonly continued?: boolean };
    readonly contextPercent?: number | undefined;
    readonly ownerPid?: number | undefined;
    readonly now?: number;
  },
): AgentConversationRecord {
  const nowIso = new Date(entry.now ?? Date.now()).toISOString();
  const id = conversationRecordId(entry.provider, entry.profile, entry.conversationId);
  return updateAgentConversationStore(filePath, store => {
    const previous = store.conversations.find(item => item.id === id);
    const title = entry.title ?? previous?.title;
    const subject = previous?.subject ?? (previous ? undefined : promptSubject(entry.request?.prompt));
    const newReason = previous?.newReason ?? entry.request?.newReason;
    const turnCount = entry.request ? (previous ? previous.turnCount === undefined ? undefined : previous.turnCount + 1 : 1) : previous?.turnCount;
    const contextPercent = entry.contextPercent ?? previous?.contextPercent;
    const next: AgentConversationRecord = {
      id,
      provider: entry.provider,
      profile: entry.profile,
      conversationId: entry.conversationId,
      cwd: entry.cwd,
      ...(title ? { title } : {}),
      project: projectIdentity(entry.cwd),
      ...(subject ? { subject } : {}),
      ...(turnCount !== undefined ? { turnCount } : {}),
      ...(contextPercent !== undefined ? { contextPercent } : {}),
      ...(newReason ? { newReason } : {}),
      ...(entry.status === "running" ? { ownerPid: entry.ownerPid ?? process.pid } : {}),
      createdAt: previous?.createdAt ?? nowIso,
      lastActivityAt: nowIso,
      status: entry.status,
      ...(entry.submissionUncertain === true ? { submissionUncertain: true } : {}),
      ...(previous?.desktopOpened || entry.desktopOpened ? { desktopOpened: true } : {}),
      ...(previous?.lastGuidedAt ? { lastGuidedAt: previous.lastGuidedAt } : {}),
      ...(previous ? previous.adopted ? { adopted: true } : {} : entry.request?.continued ? { adopted: true } : {}),
    };
    const updated = store.conversations.filter(item => item.id !== id);
    updated.push(next);
    return { conversations: updated, lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: next };
  });
}

export function markAgentConversationDesktopOpened(
  filePath: string,
  provider: AgentProviderId,
  profile: string,
  conversationId: string,
): boolean {
  const id = conversationRecordId(provider, profile, conversationId);
  return updateAgentConversationStore(filePath, store => {
    const index = store.conversations.findIndex(item => item.id === id);
    if (index < 0) return { conversations: store.conversations, lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: false, write: false };
    const target = store.conversations[index]!;
    if (target.desktopOpened) return { conversations: store.conversations, lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: true, write: false };
    const updated = [...store.conversations];
    updated[index] = { ...target, desktopOpened: true };
    return { conversations: updated, lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: true };
  });
}

/** True only when Tela was invoked directly from the official Claude Desktop GUI app. */
export function isOfficialClaudeDesktopCaller(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (env.TELA_DELEGATED_AGENT === "1") return false;
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT?.trim().toLowerCase();
  if (!entrypoint) return false;
  return entrypoint === "claude-desktop";
}

/** Commands started by the ChatGPT app's agent carry the app's own Codex originator. */
export function isChatGptAppCaller(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.TELA_DELEGATED_AGENT !== "1" && /desktop/i.test(env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE ?? "");
}

const CLEANUP_BEFORE_ANSWER_MS = 15_000;

/** An answer waits only this long for cleanup, which goes on by itself. */
export async function cleanupWithin(cleanup: Promise<readonly AgentCleanupResultEntry[]>): Promise<readonly AgentCleanupResultEntry[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([cleanup, new Promise<readonly AgentCleanupResultEntry[]>(done => {
      timer = setTimeout(() => done([]), CLEANUP_BEFORE_ANSWER_MS);
    })]);
  } finally { clearTimeout(timer); }
}

/** Due chats the ChatGPT app holds open: Codex refuses Tela, while the app's own agent can archive them. */
export function attachChatGptAppCleanupGuidance<T extends Record<string, unknown>>(
  payload: T, results: readonly AgentCleanupResultEntry[],
): T {
  const candidates = results.filter(entry => entry.provider === "codex" && entry.status === "in_use")
    .map(({ conversationId, lastActivityAt }) => ({ conversationId, lastActivityAt }));
  return candidates.length ? { ...payload, chatGptAppCleanup: { candidates, instruction: CHATGPT_APP_CLEANUP_INSTRUCTION } } : payload;
}

function toCleanupTarget(record: AgentConversationRecord) {
  const blocked = record.status === "running"
    || record.submissionUncertain === true
    || record.userContinuedAt !== undefined
    || record.adopted === true
    || (record.provider === "claude" && record.desktopOpened === true);
  return {
    id: record.id,
    conversationId: record.conversationId,
    lastActivityAt: record.lastActivityAt,
    completed: record.status === "completed",
    blocked,
    archivedAt: record.archivedAt,
    deletedAt: record.deletedAt,
    cleanup: record.cleanup,
    record,
  };
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function findClaudeSessionFiles(claudeHome: string, conversationId: string): string[] {
  const projectsDir = join(claudeHome, "projects");
  if (!existsSync(projectsDir)) return [];
  const matches: string[] = [];
  let projects;
  try { projects = readdirSync(projectsDir, { withFileTypes: true }); } catch { return []; }
  const targetName = `${conversationId}.jsonl`;
  for (const entry of projects) {
    if (!entry.isDirectory()) continue;
    const candidate = join(projectsDir, entry.name, targetName);
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isFile()) matches.push(candidate);
      } catch { /* ignore */ }
    }
  }
  return matches;
}

/** On Windows the packaged Claude app keeps its data in one folder per installed package. */
export function claudeAppSessionRoots(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const home = homedir();
  const appData = platform === "darwin" ? join(home, "Library", "Application Support")
    : platform === "win32" ? env.APPDATA ?? join(home, "AppData", "Roaming")
      : env.XDG_CONFIG_HOME ?? join(home, ".config");
  const folders = [join(appData, "Claude")];
  if (platform === "win32") {
    const packaged = join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Claude-Data");
    try { folders.push(...readdirSync(packaged).map(name => join(packaged, name))); } catch { /* No packaged app. */ }
  }
  return folders.map(folder => join(folder, "claude-code-sessions"));
}

/**
 * When the Claude app deletes a conversation it leaves the transcript in place and writes
 * <account>/<organization>/deleted_<id>. Only that marker proves the deletion; without it
 * (another app version or location) the conversation is treated as still present.
 */
function readClaudeAppDeletions(roots = claudeAppSessionRoots()): ReadonlyMap<string, number> {
  const deletions = new Map<string, number>();
  const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
  for (const root of roots) for (const account of list(root)) {
    for (const organization of list(join(root, account))) {
      const dir = join(root, account, organization);
      for (const name of list(dir)) {
        if (!name.startsWith("deleted_")) continue;
        try { deletions.set(name.slice("deleted_".length), statSync(join(dir, name)).mtimeMs); } catch { /* ignore */ }
      }
    }
  }
  return deletions;
}

/** Tela's records whose conversation was deleted in the Claude app and not used again afterwards. */
export function listDeletedInClaudeApp(
  records: readonly AgentConversationRecord[],
  options: Pick<AgentCleanupOptions, "claudeHome" | "claudeAppSessions">,
): { readonly record: AgentConversationRecord; readonly files: readonly string[] }[] {
  const open = records.filter(record => record.provider === "claude" && !record.adopted && !record.deletedAt && record.status !== "running");
  if (open.length === 0) return [];
  const deletions = readClaudeAppDeletions(options.claudeAppSessions === undefined ? undefined : [options.claudeAppSessions]);
  const claudeHome = options.claudeHome ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  return open.flatMap(record => {
    const deletedMs = deletions.get(record.conversationId);
    if (deletedMs === undefined) return [];
    const files = findClaudeSessionFiles(claudeHome, record.conversationId);
    const usedAgain = files.some(file => (readClaudeSessionMetadata(file).lastUserMessageMs ?? 0) > deletedMs);
    return usedAgain ? [] : [{ record, files }];
  });
}

function isDedicatedWorktreeDir(cwd: string): boolean {
  const normalized = cwd.replaceAll("\\", "/");
  if (/(?:^|\/)\.claude\/worktrees(?:\/|$)/i.test(normalized)) return true;
  let current = cwd;
  for (let depth = 0; depth < 20; depth++) {
    const gitPath = join(current, ".git");
    if (existsSync(gitPath)) {
      try {
        const stat = statSync(gitPath);
        if (stat.isDirectory()) return false;
        if (stat.isFile()) {
          const content = readFileSync(gitPath, "utf8");
          return /gitdir:\s*.*(?:\/|\\)worktrees(?:\/|\\)/i.test(content);
        }
      } catch {
        return false;
      }
      return false;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function isClaudeUserMessageEntry(entry: Record<string, unknown>): boolean {
  if (entry.isMeta === true) return false;
  if (entry.type === "user") return true;
  if (entry.type !== undefined) return false;
  if (entry.role === "user") return true;
  return isPlainRecord(entry.message) && entry.message.role === "user";
}

function readClaudeSessionMetadata(filePath: string): {
  readonly lastUserMessageMs?: number;
  readonly title?: string;
  readonly cwd?: string;
  readonly hasWorktree: boolean;
} {
  let lastUserMessageMs: number | undefined;
  let title: string | undefined;
  let cwd: string | undefined;
  let hasWorktree = false;
  try {
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const entry: unknown = JSON.parse(line);
        if (!isPlainRecord(entry)) continue;
        if (isClaudeUserMessageEntry(entry)) {
          const ts = parseTimestampMs(entry.timestamp);
          if (ts !== undefined && (lastUserMessageMs === undefined || ts > lastUserMessageMs)) {
            lastUserMessageMs = ts;
          }
        }
        if (typeof entry.customTitle === "string" && entry.customTitle.trim()) title = entry.customTitle.trim();
        else if (typeof entry.title === "string" && entry.title.trim()) title = entry.title.trim();
        else if (!title && typeof entry.summary === "string" && entry.summary.trim()) title = entry.summary.trim();
        if (typeof entry.cwd === "string" && entry.cwd.trim()) cwd = entry.cwd.trim();
        if (typeof entry.worktreePath === "string" && entry.worktreePath.trim()) hasWorktree = true;
        if (isPlainRecord(entry.worktree) || (typeof entry.worktree === "string" && entry.worktree.trim())) hasWorktree = true;
      } catch { /* ignore malformed line */ }
    }
  } catch { /* ignore unreadable file */ }
  return {
    ...(lastUserMessageMs !== undefined ? { lastUserMessageMs } : {}),
    ...(title ? { title } : {}),
    ...(cwd ? { cwd } : {}),
    hasWorktree,
  };
}

/** What the user asked in a Claude Code conversation after a moment, each with the last text of its answer. */
export function claudeUserTurnsAfter(conversationId: string, sinceMs: number, claudeHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")):
  { readonly turns: readonly UserConversationTurn[]; readonly path: string } | undefined {
  const [path, other] = findClaudeSessionFiles(claudeHome, conversationId);
  if (!path || other) return undefined;
  const turns: { prompt: string; answer?: string }[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!isPlainRecord(entry) || !isPlainRecord(entry.message) || entry.isSidechain === true
      || (parseTimestampMs(entry.timestamp) ?? 0) <= sinceMs) continue;
    const content = entry.message.content;
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.flatMap(part => isPlainRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n") : "";
    if (!text.trim()) continue;
    if (entry.type === "assistant") {
      const asked = turns.at(-1);
      if (asked) asked.answer = text;
    } else if (isClaudeUserMessageEntry(entry) && entry.isCompactSummary !== true) {
      // Notifications and local command output are also stored as user entries.
      const origin = isPlainRecord(entry.origin) ? entry.origin.kind : undefined;
      if (origin !== undefined && origin !== "human" || /^\s*(?:<(?:local-)?command-|<task-notification|\[Request interrupted)/.test(text)) continue;
      turns.push({ prompt: text });
    }
  }
  return { turns, path };
}

/** Move one file to the user's trash; throws when it is still there afterwards. */
function trashFile(filePath: string, options: Pick<AgentCleanupOptions, "trashFile" | "platform">): void {
  if (options.trashFile) options.trashFile(filePath);
  else moveFileToOsTrash(filePath, options.platform ?? process.platform);
  if (existsSync(filePath)) throw Error("File was not moved to the trash");
}

function moveFileToOsTrash(filePath: string, platform: NodeJS.Platform): void {
  if (platform === "win32") {
    // Windows has no folder to rename into: only the shell can fill the Recycle Bin.
    spawnSync("powershell.exe", windowsPowerShellArguments(
      "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(@($telaArguments)[0], 'OnlyErrorDialogs', 'SendToRecycleBin')",
      [filePath]), { windowsHide: true, stdio: "ignore", timeout: 30_000 });
    return;
  }
  const trashDir = platform === "darwin" ? join(homedir(), ".Trash")
    : join(process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "Trash", "files");
  mkdirSync(trashDir, { recursive: true, mode: 0o700 });
  const base = basename(filePath);
  let destination = join(trashDir, base);
  if (existsSync(destination)) {
    destination = join(trashDir, `${Date.now()}-${process.pid}-${base}`);
  }
  renameSync(filePath, destination);
}

async function isCodexThreadListed(client: CodexAppServerClient, threadId: string, archived: boolean, timeoutMs: number): Promise<boolean> {
  const list = await client.request<{ data: readonly CodexThread[] }>("thread/list", {
    includedThreadIds: [threadId],
    archived,
    sourceKinds: [...ALL_CODEX_SOURCE_KINDS],
  }, timeoutMs);
  return list.data.some(thread => thread.id === threadId);
}

/** True only when Codex answers that it has this thread neither open nor archived. */
export async function isCodexThreadGone(client: CodexAppServerClient, threadId: string, timeoutMs: number): Promise<boolean> {
  try {
    return !await isCodexThreadListed(client, threadId, false, timeoutMs) && !await isCodexThreadListed(client, threadId, true, timeoutMs);
  } catch { return false; }
}

/**
 * Codex cleanup archives first and deletes a week later: the official app drops an archived
 * conversation from its sidebar, but keeps a dead entry for one that was deleted directly.
 * The thread list, not error wording, decides whether the conversation is active, archived or gone.
 */
async function cleanupCodexConversationViaAppServer(
  client: CodexAppServerClient,
  record: AgentConversationRecord,
  timeoutMs: number,
): Promise<DelegationCleanupStatus> {
  const threadId = record.conversationId;
  const isListed = (archived: boolean) => isCodexThreadListed(client, threadId, archived, timeoutMs);
  try {
    const archived = await isListed(true);
    if (!archived && !await isListed(false)) return "already_missing";
    if (record.archivedAt && !archived) return "user_continued";

    const { thread } = await client.request<{ thread: CodexThread }>("thread/read", { threadId, includeTurns: true }, timeoutMs);
    const lastUserTurnMs = extractCodexLastUserTurnMs(thread);
    if (lastUserTurnMs !== undefined && lastUserTurnMs > Date.parse(record.lastActivityAt) + ACTIVITY_TOLERANCE_MS) {
      return "user_continued";
    }

    if (!archived) await client.request("thread/archive", { threadId }, timeoutMs);
    if (!record.archivedAt) return "archived";
    await client.request("thread/delete", { threadId }, timeoutMs);
    return "deleted";
  } catch (error) {
    return isCodexThreadInUse(error instanceof Error ? error.message : undefined) ? "in_use" : "unproven";
  }
}

async function cleanupSingleAgentConversation(
  record: AgentConversationRecord,
  options: AgentCleanupOptions,
  codexClient?: CodexAppServerClient,
): Promise<DelegationCleanupStatus> {
  const recordedMs = Date.parse(record.lastActivityAt);

  if (record.provider === "codex") {
    if (!codexClient) return "unproven";
    return cleanupCodexConversationViaAppServer(codexClient, record, options.timeoutMs ?? 30_000);
  }

  if (record.provider === "claude") {
    if (record.desktopOpened) return "unproven";
    const claudeHome = options.claudeHome ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    const matches = findClaudeSessionFiles(claudeHome, record.conversationId);
    if (matches.length === 0) return "already_missing";
    if (matches.length > 1) return "unproven";
    const filePath = matches[0]!;
    const metadata = readClaudeSessionMetadata(filePath);
    if (metadata.lastUserMessageMs !== undefined && metadata.lastUserMessageMs > recordedMs + ACTIVITY_TOLERANCE_MS) {
      return "user_continued";
    }
    try {
      trashFile(filePath, options);
      return "deleted";
    } catch {
      return "unproven";
    }
  }

  return "unproven";
}

export function planAgentCleanup(options: Pick<AgentCleanupOptions, "conversationsPath" | "provider" | "profile" | "now" | "claudeHome" | "claudeAppSessions">) {
  const nowMs = (options.now ?? Date.now)();
  if (!isDelegationCleanupSupportedProvider(options.provider)) {
    return {
      provider: options.provider,
      profile: options.profile.id,
      dryRun: true as const,
      supported: false as const,
      candidates: [] as AgentCleanupCandidateSummary[],
    };
  }
  const records = readAgentConversations(options.conversationsPath)
    .filter(record => record.provider === options.provider && record.profile === options.profile.id);
  const deletedInApp = listDeletedInClaudeApp(records, options).map(entry => toCleanupTarget(entry.record));
  const scoped = records.filter(record => !deletedInApp.some(item => item.id === record.id)).map(toCleanupTarget);
  const plan = partitionDelegationCleanupCandidates(scoped, nowMs, "manual", Infinity);
  const summarize = (item: ReturnType<typeof toCleanupTarget>, reason: DelegationCleanupReason, lastActivityAt: string): AgentCleanupCandidateSummary => ({
    id: item.record.id,
    provider: item.record.provider,
    profile: item.record.profile,
    conversationId: item.record.conversationId,
    cwd: item.record.cwd,
    reason,
    lastActivityAt,
  });
  return {
    provider: options.provider,
    profile: options.profile.id,
    dryRun: true as const,
    supported: true as const,
    candidates: [
      ...deletedInApp.map(item => summarize(item, "deleted_in_app", item.lastActivityAt)),
      ...plan.candidates.map(entry => summarize(entry.item, entry.reason, entry.lastActivityAt)),
    ],
  };
}

export async function runAgentCleanup(options: AgentCleanupOptions, mode: DelegationCleanupMode = "auto") {
  if (!isDelegationCleanupSupportedProvider(options.provider)) {
    return {
      provider: options.provider,
      profile: options.profile.id,
      supported: false as const,
      results: [] as AgentCleanupResultEntry[],
    };
  }
  const now = options.now ?? Date.now;
  const nowMs = now();
  const results: AgentCleanupResultEntry[] = [];
  const readScoped = () => readAgentConversations(options.conversationsPath)
    .filter(record => record.provider === options.provider && record.profile === options.profile.id);
  // The app already deleted these with the user's approval; only the transcript it leaves behind remains.
  for (const { record, files } of listDeletedInClaudeApp(readScoped(), options)) {
    try {
      for (const file of files) trashFile(file, options);
    } catch { continue; }
    updateAgentConversationStore(options.conversationsPath, store => ({
      conversations: store.conversations.map(item => item.id === record.id ? { ...item, deletedAt: new Date(nowMs).toISOString() } : item),
      lastDesktopGuidanceAt: store.lastDesktopGuidanceAt,
      result: undefined,
    }));
    results.push({ id: record.id, provider: record.provider, profile: record.profile, conversationId: record.conversationId,
      cwd: record.cwd, reason: "deleted_in_app", lastActivityAt: record.lastActivityAt, status: "deleted" });
  }
  const plan = partitionDelegationCleanupCandidates(readScoped().map(toCleanupTarget), nowMs, mode, Infinity);
  if (plan.candidates.length === 0) {
    return {
      provider: options.provider,
      profile: options.profile.id,
      supported: true as const,
      results,
    };
  }

  const processCandidates = async (codexClient?: CodexAppServerClient) => {
    for (const candidate of plan.candidates) {
      const current = readAgentConversations(options.conversationsPath).find(record => record.id === candidate.item.record.id);
      if (!current || !delegationCleanupReason(toCleanupTarget(current), now())) continue;
      const status = await cleanupSingleAgentConversation(current, options, codexClient);
      const stampNow = now();
      const stamp = new Date(stampNow).toISOString();
      updateAgentConversationStore(options.conversationsPath, store => {
        const index = store.conversations.findIndex(item => item.id === current.id);
        if (index < 0) return { conversations: store.conversations, lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: undefined, write: false };
        const latest = store.conversations[index]!;
        const updated = [...store.conversations];
        if (status === "archived") {
          const { cleanup: _cleared, ...rest } = latest;
          updated[index] = { ...rest, archivedAt: stamp };
        } else if (status === "deleted" || status === "already_missing") {
          const { cleanup: _cleared, ...rest } = latest;
          updated[index] = { ...rest, deletedAt: stamp };
        } else if (status === "user_continued") {
          const { cleanup: _cleared, ...rest } = latest;
          updated[index] = { ...rest, userContinuedAt: stamp };
        } else if (status === "in_use") {
          // No deferral: the next pass tries again, after candidates that were not attempted yet.
          updated[index] = { ...latest, cleanup: { unprovenCount: latest.cleanup?.unprovenCount ?? 0, lastAttemptAt: stamp, activityAt: latest.lastActivityAt } };
        } else {
          updated[index] = { ...latest, cleanup: nextDelegationCleanupDeferral(latest.cleanup, latest.lastActivityAt, stampNow) };
        }
        return { conversations: updated, lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: undefined };
      });
      results.push({
        id: current.id,
        provider: current.provider,
        profile: current.profile,
        conversationId: current.conversationId,
        cwd: current.cwd,
        reason: candidate.reason,
        lastActivityAt: candidate.lastActivityAt,
        status,
      });
    }
  };

  if (options.provider === "codex") {
    const codexHome = options.profile.codexHome ?? options.codexHomeFallback ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
    try {
      await withCodexAppServer(
        { codexHome, timeoutMs: options.timeoutMs ?? 30_000 },
        (client) => processCandidates(client),
        options.codexAppServer,
      );
    } catch {
      await processCandidates(undefined);
    }
  } else {
    await processCandidates(undefined);
  }
  return {
    provider: options.provider,
    profile: options.profile.id,
    supported: true as const,
    results,
  };
}

/** Any use of Tela cleans every due Codex and Claude conversation, whichever service it called. */
export async function runDueAgentCleanup(options: Omit<AgentCleanupOptions, "provider" | "profile"> & {
  /** Undefined for a profile that is gone or turned off. */
  readonly resolveProfile: (provider: AgentProviderId, id: string) => ResolvedAgentProfile | undefined;
}): Promise<readonly AgentCleanupResultEntry[]> {
  const scopes = new Map(readAgentConversations(options.conversationsPath)
    .map(({ provider, profile }) => [`${provider}:${profile}`, { provider, profile }]));
  const results: AgentCleanupResultEntry[] = [];
  for (const { provider, profile: id } of scopes.values()) {
    try {
      const profile = options.resolveProfile(provider, id);
      if (profile) results.push(...(await runAgentCleanup({ ...options, provider, profile })).results);
    } catch { /* Cleanup never affects the request; the next one tries again. */ }
  }
  return results;
}

/**
 * Builds cleanup guidance for app-visible Claude conversations when Tela is invoked
 * from the official Claude Desktop GUI app. Never deletes files directly.
 */
export function collectClaudeDesktopCleanupGuidance(
  options: ClaudeDesktopCleanupGuidanceOptions,
): ClaudeDesktopCleanupGuidance | undefined {
  if (!isOfficialClaudeDesktopCaller(options.env)) return undefined;
  if (options.cleanupMode === "manual") return undefined;
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const claudeHome = options.claudeHome ?? options.env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");

  return updateAgentConversationStore(options.conversationsPath, store => {
    if (store.lastDesktopGuidanceAt) {
      const lastPromptMs = Date.parse(store.lastDesktopGuidanceAt);
      if (Number.isFinite(lastPromptMs) && nowMs - lastPromptMs < DESKTOP_CLEANUP_GUIDANCE_COOLDOWN_DAYS * DAY_MS) {
        return { conversations: store.conversations, lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: undefined, write: false };
      }
    }
    const eligible = store.conversations
      .filter(record => {
        if (record.provider !== "claude" || record.desktopOpened !== true) return false;
        if (record.deletedAt || record.userContinuedAt || record.adopted || record.status === "running" || record.submissionUncertain) return false;
        if (record.lastGuidedAt) {
          const guidedMs = Date.parse(record.lastGuidedAt);
          if (Number.isFinite(guidedMs) && nowMs - guidedMs < DESKTOP_CLEANUP_CONVERSATION_COOLDOWN_DAYS * DAY_MS) {
            return false;
          }
        }
        const reason = delegationCleanupReason({
          id: record.id,
          conversationId: record.conversationId,
          lastActivityAt: record.lastActivityAt,
          completed: record.status === "completed",
          blocked: false,
          deletedAt: record.deletedAt,
        }, nowMs);
        return reason !== undefined;
      })
      .sort((a, b) => a.lastActivityAt.localeCompare(b.lastActivityAt) || a.id.localeCompare(b.id));

    if (eligible.length === 0) {
      return { conversations: store.conversations, lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: undefined, write: false };
    }

    const deletedInApp = new Set(listDeletedInClaudeApp(eligible, { claudeHome,
      ...(options.claudeAppSessions ? { claudeAppSessions: options.claudeAppSessions } : {}) }).map(entry => entry.record.id));
    const byId = new Map(store.conversations.map(record => [record.id, record]));
    const candidates: ClaudeDesktopCleanupCandidate[] = [];
    const guidedRecordIds: string[] = [];
    let mutated = false;

    for (const record of eligible) {
      if (candidates.length >= MAX_DESKTOP_CLEANUP_GUIDANCE_CANDIDATES) break;
      if (deletedInApp.has(record.id)) continue;
      const matches = findClaudeSessionFiles(claudeHome, record.conversationId);
      if (matches.length === 0) {
        byId.set(record.id, { ...record, deletedAt: nowIso });
        mutated = true;
        continue;
      }
      if (matches.length > 1) continue;
      const metadata = readClaudeSessionMetadata(matches[0]!);
      const recordedMs = Date.parse(record.lastActivityAt);
      if (metadata.lastUserMessageMs !== undefined && metadata.lastUserMessageMs > recordedMs + ACTIVITY_TOLERANCE_MS) {
        byId.set(record.id, { ...record, userContinuedAt: nowIso });
        mutated = true;
        continue;
      }
      if (isDedicatedWorktreeDir(record.cwd) || (metadata.cwd && isDedicatedWorktreeDir(metadata.cwd)) || metadata.hasWorktree) {
        continue;
      }
      candidates.push({
        conversationId: record.conversationId,
        title: metadata.title ?? record.title ?? DEFAULT_CLAUDE_TITLE,
        lastActivityAt: record.lastActivityAt,
      });
      guidedRecordIds.push(record.id);
    }

    if (candidates.length === 0) {
      return { conversations: [...byId.values()], lastDesktopGuidanceAt: store.lastDesktopGuidanceAt, result: undefined, write: mutated };
    }

    for (const id of guidedRecordIds) {
      const current = byId.get(id);
      if (current) byId.set(id, { ...current, lastGuidedAt: nowIso });
    }
    return {
      conversations: [...byId.values()],
      lastDesktopGuidanceAt: nowIso,
      result: { candidates, instruction: CLAUDE_DESKTOP_CLEANUP_INSTRUCTION },
    };
  });
}

/**
 * Single shared attachment point for both `tela agent ask` and `tela web ask`.
 * Attaches cleanup guidance ONLY to completed answer payloads and records timestamps
 * only when guidance is actually attached. Failures never affect delivering the answer.
 */
export function attachClaudeDesktopCleanupGuidance<T extends Record<string, unknown>>(
  payload: T,
  options: ClaudeDesktopCleanupGuidanceOptions & { readonly completed: boolean },
): T {
  if (!options.completed) return payload;
  try {
    const guidance = collectClaudeDesktopCleanupGuidance(options);
    if (!guidance) return payload;
    return { ...payload, claudeDesktopCleanup: guidance };
  } catch {
    return payload;
  }
}
