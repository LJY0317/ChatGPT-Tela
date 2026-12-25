import type { BrowserMemoryFile } from "@tela/browser-host";
import { EventEmitter, once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { diagnosticFingerprint, withDiagnosticContext } from "@tela/core";
import type { ConversationInspection, UserConversationTurn, DelegationHistoryMinimum, WebCallerReason, ArchivedDelegationTranscript, DelegationSession, DelegationTurn, ProviderModel, DelegationPendingApproval } from "@tela/web-delegation-core";
import { steeringProof, unresolvedCleanupExpired, DEFAULT_TRANSCRIPT_ARCHIVE_RETENTION_MS, DEFAULT_TRANSCRIPT_ARCHIVE_MAX_BYTES, DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSION_BYTES, DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSIONS, classifyDelegationFailure, DelegationProviderFailureError, isDelegationFailure, isExistingDraftError, isWebCallerReason, isWebCallerReasonNote, validateNewReason, type DelegationFailure } from "@tela/web-delegation-core";
import type {
  GeminiApprovalDispatch,
  GeminiApprovalObservation,
  GeminiApprovalPolicy,
  GeminiApprovalProgress,
} from "./approval";
import { geminiConnectorBodyFingerprint, validGeminiConversationUrl, validGeminiSteeringCheckpoints, type GeminiTurnCheckpoint } from "./chat";
import { geminiDiagnostic, geminiFailureReason } from "./diagnostics";

export type GeminiTaskStatus =
  | "starting"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface GeminiTask {
  readonly version: 1;
  readonly taskId: string;
  readonly parentTaskId?: string;
  /** Stable logical transcript identity across physical browser sessions. */
  readonly archiveSessionId?: string;
  readonly predecessorSessionId?: string;
  readonly rotationReason?: string;
  readonly replacesSessionId?: string;
  readonly callerReason?: WebCallerReason;
  readonly callerReasonNote?: string;
  readonly project?: string;
  readonly profileSlot: number;
  readonly mode: "task";
  readonly sessionId?: string;
  readonly conversationId?: string;
  readonly conversationUrl?: string;
  readonly accountFingerprint?: string;
  readonly accountEmail?: string;
  readonly prompt: string;
  readonly model?: ProviderModel;
  readonly reasoningEffort?: string;
  readonly turn?: GeminiTurnCheckpoint;
  readonly status: GeminiTaskStatus;
  readonly pendingApproval?: DelegationPendingApproval;
  readonly steeringCount: number;
  readonly steeringInputBytes?: number;
  readonly lastSteeredAt?: string;
  readonly lastSteeringId?: string;
  readonly lastSteeringFingerprint?: string;
  /** Kept until its delivery is known, so a reopened page can show whether it arrived. */
  readonly lastSteeringPrompt?: string;
  readonly lastSteeringStatus?: "pending" | "accepted" | "unknown" | "not_submitted";
  readonly lastSteeringError?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
  readonly error?: string;
  readonly failure?: DelegationFailure;
}

export interface GeminiTaskSnapshot extends GeminiTask {
  readonly answer?: string;
  /** Ephemeral observation-only reason when a settled Task cannot prove ownership. */
  readonly observationUnconfirmedReason?: string;
  /** What the page shows last in that state. It may belong to somebody else's request. */
  readonly unverifiedAnswer?: string;
}

export interface GeminiTaskProvider {
  openSession(input: {
    readonly mode: "task";
    readonly profileSlot: number;
    readonly conversationId?: string;
    readonly conversationUrl?: string;
    readonly expectedAccountFingerprint?: string;
    readonly minimumHistory?: DelegationHistoryMinimum;
    readonly replaceDraft?: boolean;
  }): Promise<DelegationSession>;
  submitTurn(session: DelegationSession, input: { readonly prompt: string; readonly model?: string; readonly effort?: string; readonly requireIdle?: boolean; readonly replaceDraft?: boolean }): Promise<DelegationTurn>;
  discoverModels?(session: DelegationSession): Promise<readonly ProviderModel[]>;
  inspectConversation?(session: DelegationSession, record: ArchivedDelegationTranscript): Promise<ConversationInspection>;
  observeTurn(session: DelegationSession, turnId: string, readOnly?: boolean): Promise<DelegationTurn | undefined>;
  turnRevision?(session: DelegationSession, turnId: string): Promise<number>;
  waitForTurnChange?(session: DelegationSession, turnId: string, revision: number, signal?: AbortSignal): Promise<void>;
  closeSession(session: DelegationSession): Promise<void>;
  getConversationId(session: DelegationSession): string | undefined;
  getConversationUrl?(session: DelegationSession): string | undefined;
  getAccountFingerprint?(session: DelegationSession): string | undefined;
  getAccountEmail?(session: DelegationSession): string | undefined;
  getTurnCheckpoint(session: DelegationSession, turnId: string): GeminiTurnCheckpoint | undefined;
  getObservationUnconfirmedReason?(session: DelegationSession, turnId: string): string | undefined;
  getUnverifiedAnswer?(session: DelegationSession, turnId: string): string | undefined;
  restoreTurn(session: DelegationSession, checkpoint: GeminiTurnCheckpoint, uncertainSteering?: { readonly steeringId: string; readonly prompt: string }): void;
  steerTask(session: DelegationSession, turnId: string, instruction: string, steeringId?: string, attachments?: readonly BrowserMemoryFile[]): Promise<void>;
  cancelTurn(session: DelegationSession, turnId: string): Promise<boolean>;
  approvePendingToolCall(
    session: DelegationSession,
    policy: GeminiApprovalPolicy,
  ): Promise<GeminiApprovalDispatch | GeminiApprovalObservation>;
  observeApprovalProgress(
    session: DelegationSession,
    dispatch: GeminiApprovalDispatch,
  ): Promise<GeminiApprovalProgress>;
}

export interface GeminiTaskAdapterOptions {
  readonly provider: GeminiTaskProvider;
  readonly profileSlot: number;
  readonly storageDirectory: string;
}

function validTaskId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isTaskStatus(value: unknown): value is GeminiTaskStatus {
  return value === "starting" || value === "running" || value === "waiting_approval"
    || value === "completed" || value === "failed" || value === "cancelled" || value === "interrupted";
}

/** A completed Task can have an opaque provider URL without a parsed ID. */
export function hasGeminiTaskConversation(task: Pick<GeminiTask, "conversationId" | "conversationUrl">): boolean {
  return !!(task.conversationUrl || task.conversationId);
}

export const GEMINI_TASK_RECOVERY_WARNING = "Gemini conversation id was not available for restart recovery";

/** A missing-route warning ceases to be true once the owned route is known. */
export function geminiTaskError(task: Pick<GeminiTask, "conversationId" | "conversationUrl"> & { readonly error?: string | undefined }): string | undefined {
  return task.error === GEMINI_TASK_RECOVERY_WARNING && hasGeminiTaskConversation(task) ? undefined : task.error;
}

/** Confirmed pre-submit failures never consumed a conversation turn. */
export function unresolvedGeminiTask(task: GeminiTask): boolean {
  return task.status === "starting" || task.status === "running" || task.status === "waiting_approval"
    || task.status === "interrupted" || task.failure?.submissionState === "unconfirmed"
    || task.lastSteeringStatus === "pending" || task.lastSteeringStatus === "unknown"
    || (task.status === "failed" && task.completedAt === undefined && task.failure?.submissionState !== "not_submitted");
}

export function geminiTaskBlocksFollowUp(task: GeminiTask): boolean {
  return !(task.status === "failed" && task.failure?.submissionState === "not_submitted");
}

function geminiTaskGroup(
  record: Pick<ArchivedDelegationTranscript, "session">,
  tasks: readonly GeminiTask[],
): readonly GeminiTask[] {
  const { session } = record;
  if (session.providerId !== "gemini") return [];
  const slotTasks = tasks.filter(task => task.profileSlot === session.profileSlot);
  if (!slotTasks.length) return [];
  const inGroup = new Set<string>();
  const sharesIdentity = (a: GeminiTask, b: GeminiTask) =>
    a.parentTaskId === b.taskId || b.parentTaskId === a.taskId
    || (a.archiveSessionId !== undefined && a.archiveSessionId === b.archiveSessionId)
    || (a.conversationId !== undefined && a.conversationId === b.conversationId)
    || (a.conversationUrl !== undefined && a.conversationUrl === b.conversationUrl);
  for (const task of slotTasks) {
    if (task.archiveSessionId === session.id || task.sessionId === session.id
      || (session.conversationId !== undefined && task.conversationId === session.conversationId)
      || (session.conversationUrl !== undefined && task.conversationUrl === session.conversationUrl)) {
      inGroup.add(task.taskId);
    }
  }
  let expanded = inGroup.size > 0;
  while (expanded) {
    expanded = false;
    for (const candidate of slotTasks) {
      if (inGroup.has(candidate.taskId)) continue;
      if (slotTasks.some(member => inGroup.has(member.taskId) && sharesIdentity(member, candidate))) {
        inGroup.add(candidate.taskId);
        expanded = true;
      }
    }
  }
  return slotTasks.filter(task => inGroup.has(task.taskId));
}

export function taskSteeringProofs(task: GeminiTask) {
  const entries = task.turn?.steering;
  if (!entries?.length || entries.length !== task.steeringCount || task.lastSteeringStatus === "pending"
    || task.lastSteeringStatus === "unknown" || entries.some(entry => !entry.steeringId)
    || entries.reduce((n, entry) => n + Buffer.byteLength(entry.prompt), 0) !== task.steeringInputBytes) return;
  return entries.map(entry => {
    const connectorBodyFingerprint = geminiConnectorBodyFingerprint(entry.selectedConnector, entry.prompt);
    return { ...steeringProof(entry.prompt), ...(connectorBodyFingerprint ? { connectorBodyFingerprint } : {}) };
  });
}

/** A linked Task with unaccounted input protects the whole conversation until
 * every linked Task has been inactive past the shared cleanup deadline. */
export function isGeminiTaskGroupProtected(
  record: Pick<ArchivedDelegationTranscript, "session" | "turns">,
  tasks: readonly GeminiTask[],
  now = Date.now(),
): boolean {
  const group = geminiTaskGroup(record, tasks);
  if (group.every(task => unresolvedCleanupExpired(task.updatedAt, now))) return false;
  for (const task of group) {
    if (!task.steeringCount && !task.steeringInputBytes && !task.turn?.steering?.length) continue;
    const proofs = taskSteeringProofs(task);
    const saved = record.turns.find(t => t.id === task.turn?.id && t.prompt === task.prompt);
    if (!proofs || !saved || task.archiveSessionId !== record.session.id
      || task.accountFingerprint !== record.session.accountFingerprint || task.conversationId !== record.session.conversationId
      || JSON.stringify(proofs) !== JSON.stringify(saved.steeringProofs)) return true;
  }
  const waiting = group.filter(task => task.status === "waiting_approval"
    && task.lastSteeringStatus !== "pending" && task.lastSteeringStatus !== "unknown"
    && task.failure?.submissionState !== "unconfirmed");
  if (waiting.length > 1) return true;
  const abandonedId = waiting.length === 1 && !group.some(other => other.parentTaskId === waiting[0]!.taskId)
    ? waiting[0]!.taskId : undefined;
  return group.some(task => task.taskId !== abandonedId && unresolvedGeminiTask(task));
}

function conversationScope(task: Pick<GeminiTask, "conversationId" | "conversationUrl">) {
  return {
    ...(task.conversationId !== undefined ? { conversationId: task.conversationId } : {}),
    ...(task.conversationUrl !== undefined ? { conversationUrl: task.conversationUrl } : {}),
  };
}

// Checkpoint counts were observed before the accepted prompt. Approval
// segments may add more messages, so these are lower bounds only.
function taskHistoryMinimum(task: GeminiTask): DelegationHistoryMinimum {
  const latest = task.turn?.steering?.at(-1) ?? task.turn;
  return {
    userCount: (latest?.baselineUserCount ?? 0) + 1,
    assistantCount: task.status === "completed" ? (latest?.baselineAssistantCount ?? 0) + 1 : 0,
  };
}

function ownsConversation(expected: Pick<GeminiTask, "conversationId" | "conversationUrl">, observed: Pick<GeminiTask, "conversationId" | "conversationUrl">): boolean {
  // A canonical ID allows a provider-confirmed URL change. An opaque URL
  // alone must still match exactly; never substitute a synthetic ID or route.
  return expected.conversationId !== undefined ? observed.conversationId === expected.conversationId
    : expected.conversationUrl !== undefined ? observed.conversationUrl === expected.conversationUrl : true;
}

function parseTask(value: unknown, profileSlot: number): GeminiTask {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Gemini Task metadata is invalid");
  }
  const task = value as Partial<GeminiTask>;
  if (task.version !== 1 || !validTaskId(task.taskId ?? "") || task.profileSlot !== profileSlot
    || task.mode !== "task" || typeof task.prompt !== "string" || !task.prompt.trim()
    || !isTaskStatus(task.status) || !Number.isSafeInteger(task.steeringCount) || (task.steeringCount ?? -1) < 0
    || (task.failure !== undefined && !isDelegationFailure(task.failure))
    || typeof task.createdAt !== "string" || !Number.isFinite(Date.parse(task.createdAt))
    || typeof task.updatedAt !== "string" || !Number.isFinite(Date.parse(task.updatedAt))
    || (task.steeringInputBytes !== undefined && (!Number.isSafeInteger(task.steeringInputBytes) || task.steeringInputBytes < 0))
    || (task.predecessorSessionId !== undefined && (typeof task.predecessorSessionId !== "string" || !task.predecessorSessionId.trim()))
    || (task.rotationReason !== undefined && typeof task.rotationReason !== "string")
    || (task.callerReason !== undefined && !isWebCallerReason(task.callerReason))
    || (task.callerReasonNote !== undefined && !isWebCallerReasonNote(task.callerReasonNote))
    || (task.project !== undefined && typeof task.project !== "string")
    || (task.replacesSessionId !== undefined && (typeof task.replacesSessionId !== "string" || !task.replacesSessionId.trim()))) {
    throw new Error("Gemini Task metadata does not match this profile");
  }
  if (task.sessionId !== undefined && (typeof task.sessionId !== "string" || !task.sessionId.trim())) {
    throw new Error("Gemini Task session metadata is invalid");
  }
  if (task.parentTaskId !== undefined && (!validTaskId(task.parentTaskId) || task.parentTaskId === task.taskId
    || typeof task.archiveSessionId !== "string" || !task.archiveSessionId.trim())) {
    throw new Error("Gemini Task follow-up metadata is invalid");
  }
  if (task.archiveSessionId !== undefined && (typeof task.archiveSessionId !== "string" || !task.archiveSessionId.trim())) {
    throw new Error("Gemini Task archive session metadata is invalid");
  }
  if (task.conversationId !== undefined && (typeof task.conversationId !== "string" || !task.conversationId.trim())) {
    throw new Error("Gemini Task conversation metadata is invalid");
  }
  if (task.conversationUrl !== undefined && !validGeminiConversationUrl(task.conversationUrl)) {
    throw new Error("Gemini Task conversation URL is invalid");
  }
  if (task.accountFingerprint !== undefined && (typeof task.accountFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(task.accountFingerprint))) {
    throw new Error("Gemini Task account fingerprint is invalid");
  }
  if (task.model !== undefined && (!task.model || task.model.provider !== "gemini" || task.model.mode !== "task"
    || typeof task.model.selectionId !== "string" || typeof task.model.displayName !== "string"
    || task.model.available !== true || task.model.locked !== false || typeof task.model.supportsAuto !== "boolean"
    || (task.model.reasoningEfforts !== undefined && (!Array.isArray(task.model.reasoningEfforts)
      || task.model.reasoningEfforts.some(value => typeof value !== "string"))))) {
    throw new Error("Gemini Task model metadata is invalid");
  }
  if (task.reasoningEffort !== undefined && typeof task.reasoningEffort !== "string") {
    throw new Error("Gemini Task thinking level metadata is invalid");
  }
  if (task.lastSteeringId !== undefined && !validTaskId(task.lastSteeringId)) {
    throw new Error("Gemini Task steering id is invalid");
  }
  if (task.lastSteeringFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(task.lastSteeringFingerprint)) {
    throw new Error("Gemini Task steering fingerprint is invalid");
  }
  if (task.lastSteeringStatus !== undefined && task.lastSteeringStatus !== "pending"
    && task.lastSteeringStatus !== "accepted" && task.lastSteeringStatus !== "unknown" && task.lastSteeringStatus !== "not_submitted") {
    throw new Error("Gemini Task steering status is invalid");
  }
  if (task.turn !== undefined) {
    const turn = task.turn;
    if (!turn || !validTaskId(turn.id) || typeof turn.prompt !== "string" || !turn.prompt.trim()
      || typeof turn.createdAt !== "string"
      || !Number.isSafeInteger(turn.baselineUserCount) || turn.baselineUserCount < 0
      || !Number.isSafeInteger(turn.baselineAssistantCount) || turn.baselineAssistantCount < 0
      || !validGeminiSteeringCheckpoints(turn)
      || (turn.steering?.some(entry => entry.steeringId !== undefined && !validTaskId(entry.steeringId)))
      || (turn.selectedConnector !== undefined && (typeof turn.selectedConnector !== "string" || !turn.selectedConnector.trim()))
      || (turn.approvalAttemptedFingerprints !== undefined && (!Array.isArray(turn.approvalAttemptedFingerprints)
        || turn.approvalAttemptedFingerprints.some(fingerprint => typeof fingerprint !== "string" || !/^[a-f0-9]{24}$/.test(fingerprint))))
      || (turn.approvalBodyFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(turn.approvalBodyFingerprint))) {
      throw new Error("Gemini Task turn checkpoint is invalid");
    }
  }
  return Object.freeze({ ...task }) as GeminiTask;
}

function steeringUncertain(task: Pick<GeminiTask, "lastSteeringStatus">): boolean {
  return task.lastSteeringStatus === "pending" || task.lastSteeringStatus === "unknown";
}

/** An uncertain instruction arrived if the page shows it. One whose process died did not
 * arrive if the reopened turn finished without it; a live page may still be adding it. */
function settleSteering<T extends Pick<GeminiTask, "lastSteeringStatus" | "lastSteeringId" | "lastSteeringPrompt" | "steeringCount" | "steeringInputBytes">>(
  task: T, checkpoint: GeminiTurnCheckpoint | undefined, status: GeminiTaskStatus): T {
  if (!steeringUncertain(task) || !checkpoint) return task;
  const steering = checkpoint.steering ?? [];
  const arrived = steering.some(entry => entry.steeringId !== undefined && entry.steeringId === task.lastSteeringId);
  if (!arrived && (status !== "completed" || task.lastSteeringStatus !== "pending")) return task;
  const { lastSteeringPrompt: _settled, ...rest } = task;
  return { ...rest, ...(arrived ? { lastSteeringStatus: "accepted", steeringCount: steering.length,
    steeringInputBytes: steering.reduce((total, entry) => total + Buffer.byteLength(entry.prompt), 0) }
    : { lastSteeringStatus: "not_submitted" }) } as T;
}

function steeringFingerprint(instruction: string): string {
  const normalized = instruction.normalize("NFKC").replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalized).digest("hex");
}

class GeminiTaskStore {
  constructor(
    private readonly directory: string,
    private readonly profileSlot: number,
  ) {}

  read(taskId: string): GeminiTask | undefined {
    if (!validTaskId(taskId)) throw new Error("Gemini Task id is invalid");
    const path = this.path(taskId);
    if (!existsSync(path)) return undefined;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Gemini Task metadata must be a regular file");
    return parseTask(JSON.parse(readFileSync(path, "utf8")), this.profileSlot);
  }

  list(): readonly GeminiTask[] {
    if (!existsSync(this.directory)) return Object.freeze([]);
    const directoryStat = lstatSync(this.directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error("Gemini Task metadata directory must be a real directory");
    }
    return Object.freeze(readdirSync(this.directory)
      .filter(name => name.endsWith(".json") && validTaskId(name.slice(0, -5)))
      .map(name => this.read(name.slice(0, -5)))
      .filter((task): task is GeminiTask => task !== undefined)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt)));
  }

  write(task: GeminiTask): void {
    if (task.profileSlot !== this.profileSlot || !validTaskId(task.taskId)) {
      throw new Error("Gemini Task metadata belongs to a different profile");
    }
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const directoryStat = lstatSync(this.directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error("Gemini Task metadata directory must be a real directory");
    }
    const destination = this.path(task.taskId);
    const temporary = destination + ".tmp-" + randomUUID();
    const serialized = JSON.stringify(task) + "\n";
    const previous = this.read(task.taskId);
    if (!previous || unresolvedGeminiTask(previous) !== unresolvedGeminiTask(task)) this.retain(task, serialized);
    try {
      writeFileSync(temporary, serialized, { encoding: "utf8", mode: 0o600, flag: "wx" });
      try { chmodSync(temporary, 0o600); } catch { /* Windows ACLs own permissions there. */ }
      renameSync(temporary, destination);
    } finally { rmSync(temporary, { force: true }); }
  }

  private retain(task: GeminiTask, serialized: string): void {
    const existing = this.read(task.taskId);
    // Refreshes/settlement must not lose recovery evidence under pressure.
    const records = this.list();
    const groups = new Map<string, { tasks: GeminiTask[]; bytes: number; activity: number }>();
    const all = [...records.filter(item => item.taskId !== task.taskId), task];
    const byId = new Map(all.map(item => [item.taskId, item]));
    const groupKey = (item: GeminiTask) => {
      const seen = new Set<string>();
      let root = item;
      while (root.parentTaskId !== undefined && !seen.has(root.taskId)) {
        seen.add(root.taskId);
        const parent = byId.get(root.parentTaskId);
        if (!parent) break;
        root = parent;
      }
      return root.archiveSessionId ?? root.sessionId ?? root.taskId;
    };
    for (const item of records) {
      if (item.taskId === task.taskId) continue;
      const key = groupKey(item);
      const group = groups.get(key) ?? { tasks: [], bytes: 0, activity: 0 };
      group.tasks.push(item);
      group.bytes += lstatSync(this.path(item.taskId)).size;
      group.activity = Math.max(group.activity, Date.parse(item.updatedAt));
      groups.set(key, group);
    }
    const key = groupKey(task);
    const current = groups.get(key) ?? { tasks: [], bytes: 0, activity: 0 };
    current.tasks.push(task);
    current.bytes += Buffer.byteLength(serialized, "utf8");
    current.activity = Math.max(current.activity, Date.parse(task.updatedAt));
    groups.set(key, current);
    const now = Date.now();
    const expired = (group: typeof current) => now - group.activity > 2 * DEFAULT_TRANSCRIPT_ARCHIVE_RETENTION_MS;
    const protectedGroup = (group: typeof current) => !expired(group) && group.tasks.some(unresolvedGeminiTask);
    let total = [...groups.values()].reduce((sum, group) => sum + group.bytes, 0);
    const remove = (id: string, group: typeof current) => {
      // Only this adapter's UUID-named, parsed, terminal records are eligible.
      for (const item of group.tasks) rmSync(this.path(item.taskId), { force: true });
      total -= group.bytes;
      groups.delete(id);
    };
    for (const [id, group] of groups) {
      if (id !== key && !protectedGroup(group)
        && (expired(group)
          || group.bytes > DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSION_BYTES)) remove(id, group);
    }
    for (const [id, group] of [...groups].sort((a, b) => a[1].activity - b[1].activity)) {
      if (total <= DEFAULT_TRANSCRIPT_ARCHIVE_MAX_BYTES && groups.size <= DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSIONS) break;
      if (id !== key && !protectedGroup(group)) remove(id, group);
    }
    if (!existing && (total > DEFAULT_TRANSCRIPT_ARCHIVE_MAX_BYTES || groups.size > DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSIONS || current.bytes > DEFAULT_TRANSCRIPT_ARCHIVE_MAX_SESSION_BYTES)) {
      throw new Error("Gemini Task retention capacity exhausted; recover protected tasks or start a new conversation after space is available");
    }
  }

  private path(taskId: string): string {
    return join(this.directory, taskId + ".json");
  }
}

export class GeminiTaskAdapter {
  private readonly store: GeminiTaskStore;
  private readonly sessions = new Map<string, DelegationSession>();
  private readonly operations = new Map<string, Promise<void>>();
  private readonly changes = new EventEmitter();

  constructor(private readonly options: GeminiTaskAdapterOptions) {
    if (!Number.isSafeInteger(options.profileSlot) || options.profileSlot < 1 || options.profileSlot > 99) {
      throw new Error("Gemini Task profile slot must be an integer from 1 to 99");
    }
    if (!options.storageDirectory.trim()) throw new Error("Gemini Task storage directory must be non-empty");
    this.store = new GeminiTaskStore(options.storageDirectory, options.profileSlot);
  }

  get storageDirectory(): string { return this.options.storageDirectory; }

  async createTask(input: { readonly prompt: string; readonly taskId?: string; readonly model?: string; readonly effort?: string; readonly replaceDraft?: boolean;
    readonly parentTaskId?: string; readonly archiveSessionId?: string; readonly predecessorSessionId?: string; readonly rotationReason?: string; readonly replacesSessionId?: string; readonly project?: string; readonly callerReasonNote?: string;
    /** Saved conversation of a follow-up. What the user added there is handed over before anything is sent. */
    readonly previous?: ArchivedDelegationTranscript; readonly onUserTurns?: (turns: readonly UserConversationTurn[]) => void }): Promise<GeminiTaskSnapshot> {
    validateNewReason(input.callerReasonNote, input.parentTaskId !== undefined);
    if (!input.prompt.trim()) throw new Error("Gemini Task prompt must be non-empty");
    const taskId = input.taskId ?? randomUUID();
    if (!validTaskId(taskId)) throw new Error("Gemini Task id must be a UUID");
    return withDiagnosticContext({ operation_fingerprint: diagnosticFingerprint(taskId) }, () => {
      geminiDiagnostic("web_task_operation_queued", { follow_up: Boolean(input.parentTaskId) });
      return this.withTaskOperation(input.parentTaskId ?? taskId, async () => {
      geminiDiagnostic("web_task_operation_entered", { follow_up: Boolean(input.parentTaskId) });
      const existing = this.store.read(taskId);
      if (existing) {
        if (existing.prompt !== input.prompt || existing.parentTaskId !== input.parentTaskId
          || (input.archiveSessionId !== undefined && existing.archiveSessionId !== input.archiveSessionId)
          || existing.predecessorSessionId !== input.predecessorSessionId
          || existing.replacesSessionId !== input.replacesSessionId
          || existing.callerReasonNote !== input.callerReasonNote) {
          throw new Error("Gemini Task id is already bound to a different request");
        }
        return this.observeRecord(existing);
      }

      const parent = input.parentTaskId === undefined ? undefined : this.requireTask(input.parentTaskId);
      if (parent) {
        if (parent.status === "running" || parent.status === "waiting_approval") {
          throw new Error("Gemini Task is active; use web steer for new instructions");
        }
        if (parent.status !== "completed" || !hasGeminiTaskConversation(parent)) {
          throw new Error("Gemini Task follow-up requires a completed Task with a known conversation");
        }
        if (!input.archiveSessionId?.trim() || (parent.archiveSessionId !== undefined
          && parent.archiveSessionId !== input.archiveSessionId)) {
          throw new Error("Gemini Task follow-up archive ownership does not match");
        }
        if (this.store.list().some(candidate => candidate.parentTaskId === parent.taskId && geminiTaskBlocksFollowUp(candidate))) {
          throw new Error("Gemini Task already has a follow-up; choose the latest Task");
        }
      }
      const now = new Date().toISOString();
      let task: GeminiTask = Object.freeze({
        version: 1,
        taskId,
        ...(input.archiveSessionId !== undefined ? { archiveSessionId: input.archiveSessionId } : {}),
        ...(parent ? { parentTaskId: parent.taskId, ...conversationScope(parent) } : {}),
        ...(input.predecessorSessionId !== undefined ? { predecessorSessionId: input.predecessorSessionId } : {}),
        ...(input.rotationReason !== undefined ? { rotationReason: input.rotationReason } : {}),
        ...(input.replacesSessionId !== undefined ? { replacesSessionId: input.replacesSessionId } : {}),
        ...(input.callerReasonNote !== undefined ? { callerReasonNote: input.callerReasonNote } : {}),
        ...(input.project !== undefined ? { project: input.project } : {}),
        profileSlot: this.options.profileSlot,
        mode: "task",
        prompt: input.prompt,
        status: "starting",
        steeringCount: 0,
        createdAt: now,
        updatedAt: now,
      });
      this.store.write(task);
      const started = Date.now();
      geminiDiagnostic("web_task_created", { status: "starting", follow_up: Boolean(parent),
        model_requested: Boolean(input.model), effort_requested: Boolean(input.effort) });

      let session: DelegationSession | undefined;
      let submissionStarted = false;
      let boundary = "session";
      try {
        geminiDiagnostic("web_task_session_open_started", { follow_up: Boolean(parent) });
        session = await this.options.provider.openSession({ mode: "task", profileSlot: this.options.profileSlot,
          ...(parent ? { ...conversationScope(parent), minimumHistory: taskHistoryMinimum(parent),
            ...(parent.accountFingerprint !== undefined ? { expectedAccountFingerprint: parent.accountFingerprint } : {}) } : {}),
          ...(input.replaceDraft === true ? { replaceDraft: true } : {}) });
        geminiDiagnostic("web_task_session_opened", { duration_ms: Date.now() - started });
        if (session.providerId !== "gemini" || session.mode !== "task" || session.profileSlot !== this.options.profileSlot
          || session.status !== "ready" || (parent && (!ownsConversation(parent, session)
            || (parent.accountFingerprint !== undefined && session.accountFingerprint !== parent.accountFingerprint)))) {
          throw new Error("Gemini opened a session with mismatched Task ownership");
        }
        this.sessions.set(task.taskId, session);
        task = Object.freeze({ ...task, ...conversationScope(session),
          ...(session.accountFingerprint !== undefined ? { accountFingerprint: session.accountFingerprint } : {}),
          sessionId: session.id, updatedAt: new Date().toISOString() });
        this.store.write(task);

        if (parent && input.previous && input.onUserTurns) {
          const inspection = await this.options.provider.inspectConversation?.(session, input.previous);
          if (inspection?.state === "user_continued") input.onUserTurns(inspection.userTurns);
        }

        // Resolve a requested model to the live catalog identity. Submission
        // independently verifies the selected identity and thinking level.
        let model: ProviderModel | undefined;
        if (input.model !== undefined && this.options.provider.discoverModels) {
          boundary = "model";
          const catalog = await this.options.provider.discoverModels(session);
          const requested = input.model.normalize("NFKC").replace(/\s+/g, " ").trim();
          const folded = requested.toLocaleLowerCase("en-US");
          const ids = catalog.filter(item => item.selectionId === requested);
          const names = catalog.filter(item => item.displayName.toLocaleLowerCase("en-US") === folded);
          const matches = ids.length ? ids : names.length ? names : catalog.filter(item => item.displayName.toLocaleLowerCase("en-US").includes(folded));
          if (matches.length !== 1) throw new Error("Gemini model is not uniquely identifiable");
          model = matches[0]!;
          if (!model.available || model.locked) throw new Error("Gemini model is locked or unavailable");
        }
        boundary = "submission";
        submissionStarted = true;
        geminiDiagnostic("web_task_submit_started", { follow_up: Boolean(parent) });
        const turn = await this.options.provider.submitTurn(session, { prompt: input.prompt,
          ...(input.replaceDraft === true ? { replaceDraft: true } : {}),
          ...(input.model !== undefined ? { model: model?.selectionId ?? input.model } : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
          ...(parent ? { requireIdle: true } : {}) });
        if (turn.sessionId !== session.id || !validTaskId(turn.id)) {
          throw new Error("Gemini returned a Task turn with mismatched session ownership");
        }
        const checkpoint = this.options.provider.getTurnCheckpoint(session, turn.id);
        const conversationId = this.options.provider.getConversationId(session);
        const conversationUrl = this.options.provider.getConversationUrl?.(session) ?? session.conversationUrl;
        const accountFingerprint = task.accountFingerprint ?? this.options.provider.getAccountFingerprint?.(session);
        const accountEmail = this.options.provider.getAccountEmail?.(session);
        const conversation = conversationScope({
          ...(conversationId ? { conversationId } : {}),
          ...(conversationUrl ? { conversationUrl } : {}),
        });
        if (parent && !ownsConversation(parent, conversation)) {
          throw new Error("Gemini follow-up conversation changed during submission");
        }
        if (!checkpoint || checkpoint.id !== turn.id || checkpoint.prompt !== input.prompt) {
          throw new Error("Gemini did not expose a matching recoverable Task turn checkpoint");
        }
        task = Object.freeze({
          ...task,
          ...conversation,
          ...(accountFingerprint !== undefined ? { accountFingerprint } : {}),
          ...(accountEmail !== undefined ? { accountEmail } : {}),
          turn: checkpoint,
          ...(model !== undefined ? { model } : {}),
          ...(input.effort !== undefined ? { reasoningEffort: input.effort.normalize("NFKC").replace(/\s+/g, " ").trim() } : {}),
          status: "running",
          updatedAt: new Date().toISOString(),
          ...(!hasGeminiTaskConversation({ ...task, ...conversation }) ? { error: GEMINI_TASK_RECOVERY_WARNING } : {}),
        });
        this.store.write(task);
        geminiDiagnostic("web_task_running", { status: "running", duration_ms: Date.now() - started,
          has_conversation: hasGeminiTaskConversation(task) });
        return Object.freeze({ ...task });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        // An existing draft is refused before any input, so it is never an unknown submission.
        const failure = error instanceof DelegationProviderFailureError ? error.failure
          : classifyDelegationFailure({ detail, submissionState: submissionStarted && !isExistingDraftError(error) ? "unconfirmed" : "not_submitted" });
        geminiDiagnostic("web_task_failed", { phase: boundary, state: failure.submissionState,
          reason_class: geminiFailureReason(error, boundary), duration_ms: Date.now() - started });
        const failed = Object.freeze({
          ...task,
          status: failure.submissionState === "not_submitted" ? "failed" as const : "interrupted" as const,
          failure,
          updatedAt: new Date().toISOString(),
          error: failure.submissionState === "unconfirmed"
            ? "Task submission outcome is unknown. The task was not replayed. " + detail : detail,
        });
        this.store.write(failed);
        if (session && failure.submissionState === "not_submitted") {
          this.sessions.delete(task.taskId);
          await this.options.provider.closeSession(session);
        }
        if (submissionStarted || failure.submissionState === "unconfirmed") return Object.freeze({ ...failed });
        throw error;
      }
      });
    });
  }

  async taskRevision(taskId: string): Promise<number | undefined> {
    const task = this.requireTask(taskId);
    const session = this.sessions.get(taskId);
    if (!session || !task.turn) return undefined; // Exact recovery must first reopen its saved conversation.
    if (!this.options.provider.turnRevision) throw Error("Gemini Task has no active event observation");
    return this.options.provider.turnRevision(session, task.turn.id);
  }

  async waitForTaskChange(taskId: string, revision: number, signal?: AbortSignal): Promise<void> {
    const task = this.requireTask(taskId);
    const session = this.sessions.get(taskId);
    if (!session || !task.turn || !this.options.provider.waitForTurnChange) throw Error("Gemini Task has no active event observation");
    // Control can settle the Task between observation and registration.
    if (task.status !== "running") return;
    const wait = new AbortController();
    const owner = signal ? AbortSignal.any([signal, wait.signal]) : wait.signal;
    try { await Promise.race([
      this.options.provider.waitForTurnChange(session, task.turn.id, revision, owner),
      once(this.changes, taskId, { signal: owner }),
    ]); } finally { wait.abort(); }
  }

  async getTask(taskId: string, readOnly = false): Promise<GeminiTaskSnapshot | undefined> {
    return this.withTaskOperation(taskId, async () => {
      const task = this.store.read(taskId);
      return task ? this.observeRecord(task, readOnly) : undefined;
    });
  }

  async restoreTask(taskId: string, readOnly = false): Promise<GeminiTaskSnapshot | undefined> {
    return this.getTask(taskId, readOnly);
  }

  listTasks(): readonly GeminiTask[] {
    return this.store.list();
  }

  /** Settle abandoned approval-waiting Tasks in a conversation group after verified remote deletion. */
  markRemoteDeleted(record: Pick<ArchivedDelegationTranscript, "session">, deletedAt: string): void {
    for (const task of geminiTaskGroup(record, this.store.list())) {
      const open = task.status === "starting" || task.status === "running" || task.status === "interrupted";
      if (task.status !== "waiting_approval" && !(open && task.conversationId === record.session.conversationId)) continue;
      const { pendingApproval: _pendingApproval, ...rest } = task;
      this.store.write(Object.freeze({
        ...rest, status: "cancelled" as const, updatedAt: deletedAt, completedAt: deletedAt,
      }));
      this.changes.emit(task.taskId);
    }
  }

  async steerTask(taskId: string, instruction: string, steeringId: string = randomUUID(), attachments?: readonly BrowserMemoryFile[]): Promise<GeminiTaskSnapshot> {
    if (!instruction.trim()) throw new Error("Gemini Task steering instruction must be non-empty");
    if (!validTaskId(steeringId)) throw new Error("Gemini Task steering id must be a UUID");
    const fingerprint = steeringFingerprint(instruction);
    return this.withTaskOperation(taskId, async () => {
      const task = this.requireTask(taskId);
      const current = await this.observeRecord(task, true);
      const confirmed = current.turn?.steering?.find(entry => entry.steeringId === steeringId);
      if (confirmed) {
        if (steeringFingerprint(confirmed.prompt) !== fingerprint) throw new Error("Gemini Task steering id is already bound to a different instruction");
        return current;
      }
      if (current.lastSteeringId === steeringId) {
        if (current.lastSteeringFingerprint !== fingerprint) {
          throw new Error("Gemini Task steering id is already bound to a different instruction");
        }
        if (current.lastSteeringStatus === "accepted") return current;
        throw new Error("Gemini Task steering outcome is uncertain. The instruction was not resent.");
      }
      // A new CLI invocation allocates a new id; that is not proof that the
      // same uncertain instruction was never delivered.
      if (current.lastSteeringFingerprint === fingerprint
        && (current.lastSteeringStatus === "pending" || current.lastSteeringStatus === "unknown")) {
        throw new Error("Gemini Task steering outcome is uncertain. The instruction was not resent.");
      }
      if (current.status !== "running") throw new Error("Gemini Task can only be steered while it is running");
      const session = await this.requireSession(current);
      if (!session) throw new Error("Gemini Task session could not be restored");
      const { lastSteeringError: _previousSteeringError, ...base } = current;
      const pending: GeminiTask = Object.freeze({
        ...base,
        lastSteeringId: steeringId,
        lastSteeringFingerprint: fingerprint,
        lastSteeringPrompt: instruction,
        lastSteeringStatus: "pending",
        lastSteeredAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      this.store.write(pending);
      try {
        await this.options.provider.steerTask(session, current.turn!.id, instruction, steeringId, attachments);
        const checkpoint = this.options.provider.getTurnCheckpoint(session, current.turn!.id);
        const confirmed = checkpoint?.steering?.at(-1);
        if (!checkpoint || checkpoint.id !== current.turn!.id || checkpoint.prompt !== current.turn!.prompt
          || confirmed?.steeringId !== steeringId || confirmed.prompt !== instruction) {
          throw new Error("Gemini accepted steering checkpoint could not be retained");
        }
        const { lastSteeringPrompt: _delivered, ...settled } = pending;
        const accepted: GeminiTask = Object.freeze({
          ...settled,
          turn: checkpoint,
          steeringCount: current.steeringCount + 1,
          steeringInputBytes: (current.steeringInputBytes ?? 0) + Buffer.byteLength(instruction, "utf8"),
          lastSteeringStatus: "accepted",
          updatedAt: new Date().toISOString(),
        });
        this.store.write(accepted);
        this.changes.emit(taskId);
        return Object.freeze({ ...accepted });
      } catch (error) {
        this.store.write(Object.freeze({
          ...pending,
          lastSteeringStatus: isExistingDraftError(error)
            || (error instanceof DelegationProviderFailureError && error.failure.submissionState === "not_submitted")
            ? "not_submitted" : "unknown",
          lastSteeringError: error instanceof Error ? error.message : String(error),
          updatedAt: new Date().toISOString(),
        }));
        this.changes.emit(taskId);
        throw error;
      }
    });
  }

  async approveTask(
    taskId: string,
    policy: GeminiApprovalPolicy,
  ): Promise<{ readonly approval: GeminiApprovalDispatch | GeminiApprovalObservation; readonly task: GeminiTaskSnapshot }> {
    return this.withTaskOperation(taskId, async () => {
      const task = this.requireTask(taskId);
      const session = await this.requireSession(task);
      if (!session) throw new Error("Gemini Task session could not be restored");
      const approval = await this.options.provider.approvePendingToolCall(session, policy);
      const observed = await this.observeRecord(task);
      return Object.freeze({ approval, task: observed });
    });
  }

  async observeApprovalProgress(taskId: string, dispatch: GeminiApprovalDispatch): Promise<GeminiApprovalProgress> {
    return this.withTaskOperation(taskId, async () => {
      const task = this.requireTask(taskId);
      const session = await this.requireSession(task);
      if (!session) throw new Error("Gemini Task session could not be restored");
      return this.options.provider.observeApprovalProgress(session, dispatch);
    });
  }

  async cancelTask(taskId: string): Promise<GeminiTaskSnapshot> {
    return this.withTaskOperation(taskId, async () => {
      const task = this.requireTask(taskId);
      const current = await this.observeRecord(task, true);
      if (current.status !== "running" && current.status !== "waiting_approval") return current;
      const session = await this.requireSession(current);
      if (!session) return Object.freeze({ ...this.requireTask(taskId) });
      const cancelled = await this.options.provider.cancelTurn(session, current.turn!.id);
      if (!cancelled) return this.observeRecord(current, true);
      const updated: GeminiTask = Object.freeze({
        ...current,
        status: "cancelled",
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      });
      this.store.write(updated);
      this.changes.emit(taskId);
      return Object.freeze({ ...updated });
    });
  }

  async getResult(taskId: string): Promise<string> {
    const task = await this.getTask(taskId);
    if (!task) throw new Error("Gemini Task was not found");
    if (task.status !== "completed" || task.answer === undefined) {
      throw new Error("Gemini Task result is not complete");
    }
    return task.answer;
  }

  async close(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(sessions.map(session => this.options.provider.closeSession(session)));
  }

  private async observeRecord(task: GeminiTask, readOnly = false): Promise<GeminiTaskSnapshot> {
    // A later turn can change the visible answer; an old completed Task is immutable.
    if (task.status === "completed" && this.store.list().some(candidate => candidate.parentTaskId === task.taskId && geminiTaskBlocksFollowUp(candidate))) {
      return Object.freeze({ ...task });
    }
    if (task.status === "starting") {
      if (task.sessionId === undefined) {
        const error = "Task opening was interrupted before submission. The task was not replayed.";
        const failed: GeminiTask = Object.freeze({ ...task, status: "failed", error,
          failure: classifyDelegationFailure({ detail: error, submissionState: "not_submitted" }),
          updatedAt: new Date().toISOString() });
        this.store.write(failed);
        geminiDiagnostic("web_task_observed", { status: failed.status, reason_class: "starting_without_session" });
        return failed;
      }
      const interrupted: GeminiTask = Object.freeze({
        ...task,
        status: "interrupted",
        updatedAt: new Date().toISOString(),
        error: "Task submission outcome was unknown after restart. The task was not replayed.",
      });
      this.store.write(interrupted);
      geminiDiagnostic("web_task_observed", { status: interrupted.status, reason_class: "starting_without_checkpoint" });
      return Object.freeze({ ...interrupted });
    }
    if (task.status === "interrupted" || task.status === "failed" || task.status === "cancelled") {
      return Object.freeze({ ...task });
    }
    if (task.status === "completed" && !hasGeminiTaskConversation(task) && !this.sessions.has(task.taskId)) {
      return Object.freeze({ ...task });
    }
    geminiDiagnostic("web_task_observation_started", { status: task.status,
      has_conversation: hasGeminiTaskConversation(task), checkpoint_available: Boolean(task.turn) });
    const session = await this.requireSession(task);
    if (!session) return Object.freeze({ ...this.requireTask(task.taskId) });
    const activeTask = this.store.read(task.taskId) ?? task;
    const turn = await this.options.provider.observeTurn(session, activeTask.turn!.id, readOnly);
    if (activeTask.status === "completed" && turn?.status !== "completed") {
      return Object.freeze({ ...activeTask });
    }
    if (!turn) {
      const interrupted: GeminiTask = Object.freeze({
        ...activeTask,
        status: "interrupted",
        updatedAt: new Date().toISOString(),
        error: "Gemini Task turn could not be restored. The task was not replayed.",
      });
      this.store.write(interrupted);
      return Object.freeze({ ...interrupted });
    }
    const observedConversationId = this.options.provider.getConversationId(session) ?? activeTask.conversationId;
    const observedConversationUrl = this.options.provider.getConversationUrl?.(session) ?? activeTask.conversationUrl;
    const conversation = conversationScope({
      ...(observedConversationId ? { conversationId: observedConversationId } : {}),
      ...(observedConversationUrl ? { conversationUrl: observedConversationUrl } : {}),
    });
    if (!ownsConversation(activeTask, conversation)) throw new Error("Gemini observed a different Task conversation");
    const { error: previousError, pendingApproval: _previousApproval, completedAt: _previousCompletedAt, ...baseTask } = activeTask;
    const retainedError = geminiTaskError({ ...activeTask, ...conversation, error: turn.error ?? previousError });
    const checkpoint = this.options.provider.getTurnCheckpoint(session, activeTask.turn!.id);
    const status: GeminiTaskStatus = turn.status === "waiting_approval" || (turn.status === "completed" && turn.pendingApproval)
      ? "waiting_approval"
      : turn.status === "completed" && turn.answer?.trim() ? "completed"
        : turn.status === "failed" ? "failed"
          : turn.status === "cancelled" ? "cancelled" : "running";
    const updated: GeminiTask = Object.freeze({
      ...settleSteering(baseTask, checkpoint, status),
      ...(checkpoint ? { turn: checkpoint } : {}),
      ...conversation,
      status,
      updatedAt: turn.updatedAt,
      ...(turn.pendingApproval !== undefined && status === "waiting_approval" ? { pendingApproval: turn.pendingApproval } : {}),
      ...(turn.completedAt && status !== "running" && status !== "waiting_approval" ? { completedAt: turn.completedAt } : {}),
      ...(retainedError ? { error: retainedError } : {}),
      ...(turn.failure ? { failure: turn.failure } : {}),
    });
    this.store.write(updated);
    if (task.status !== updated.status) {
      geminiDiagnostic("web_task_observed", { status: updated.status, previous_status_known: true,
        approval_count: updated.pendingApproval?.cardCount ?? 0, has_conversation: hasGeminiTaskConversation(updated) });
    }
    const unconfirmedReason = status === "running"
      ? this.options.provider.getObservationUnconfirmedReason?.(session, activeTask.turn!.id)
      : undefined;
    const unverifiedAnswer = unconfirmedReason ? this.options.provider.getUnverifiedAnswer?.(session, activeTask.turn!.id) : undefined;
    return Object.freeze({
      ...updated,
      ...(status === "completed" && turn.answer !== undefined ? { answer: turn.answer } : {}),
      ...(unconfirmedReason ? { observationUnconfirmedReason: unconfirmedReason } : {}),
      ...(unconfirmedReason && unverifiedAnswer ? { unverifiedAnswer } : {}),
    });
  }

  private async requireSession(task: GeminiTask): Promise<DelegationSession | undefined> {
    const existing = this.sessions.get(task.taskId);
    if (existing) return existing;
    if (!hasGeminiTaskConversation(task) || !task.turn) {
      const interrupted: GeminiTask = Object.freeze({
        ...task,
        status: "interrupted",
        updatedAt: new Date().toISOString(),
        error: "Gemini conversation metadata is incomplete. The task was not replayed.",
      });
      this.store.write(interrupted);
      return undefined;
    }
    const session = await this.options.provider.openSession({
      mode: "task",
      profileSlot: task.profileSlot,
      ...conversationScope(task),
      minimumHistory: taskHistoryMinimum(task),
      ...(task.accountFingerprint !== undefined ? { expectedAccountFingerprint: task.accountFingerprint } : {}),
    });
    try {
      if (session.providerId !== "gemini" || session.mode !== "task" || session.profileSlot !== task.profileSlot
        || !ownsConversation(task, session) || session.status !== "ready"
        || (task.accountFingerprint !== undefined && session.accountFingerprint !== task.accountFingerprint)) {
        throw new Error("Gemini restored a session with mismatched Task ownership");
      }
      this.options.provider.restoreTurn(session, task.turn, steeringUncertain(task) && task.lastSteeringId && task.lastSteeringPrompt
        ? { steeringId: task.lastSteeringId, prompt: task.lastSteeringPrompt } : undefined);
    } catch (error) {
      await this.options.provider.closeSession(session);
      throw error;
    }
    this.sessions.set(task.taskId, session);
    if (session.id !== task.sessionId || session.conversationUrl !== task.conversationUrl || session.conversationId !== task.conversationId) {
      this.store.write(Object.freeze({ ...task, ...conversationScope(session), sessionId: session.id, updatedAt: new Date().toISOString() }));
    }
    return session;
  }

  private requireTask(taskId: string): GeminiTask {
    const task = this.store.read(taskId);
    if (!task) throw new Error("Gemini Task was not found");
    return task;
  }

  private async withTaskOperation<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    if (!validTaskId(taskId)) throw new Error("Gemini Task id is invalid");
    const result = (this.operations.get(taskId) ?? Promise.resolve()).then(operation);
    const settled = result.then(() => {}, () => {});
    this.operations.set(taskId, settled);
    try {
      return await result;
    } finally {
      if (this.operations.get(taskId) === settled) this.operations.delete(taskId);
    }
  }
}
