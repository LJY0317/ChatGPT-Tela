import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DelegationProviderFailureError,
  isDelegationHumanAction,
  WebAskRefusal,
  WEB_PROVIDER_IDS,
  type DelegationHumanAction,
  type WebProviderId,
} from "@tela/web-delegation-core";
import type { WebAskRequest } from "./web-command";
import { resolveWebProfile, isWebExistingDraftResult, type WebAskResult, type WebExistingDraftResult } from "./web-runtime";

const VERIFICATION_STATE_FILE = "tela-web-verification-v1.json";

export type UiLocale = "ko" | "en";

export interface QueuedVerificationRequest {
  readonly queueId: string;
  readonly sessionId: string;
  readonly request: WebAskRequest;
  readonly queuedAt: string;
  readonly submissionState: "not_submitted";
  readonly status: "queued" | "running" | "completed" | "failed" | "cancelled";
  readonly resolvedSessionId?: string;
  readonly error?: string;
  readonly completedAt?: string;
}

export interface VerificationGateState {
  readonly version: 1;
  readonly active: boolean;
  readonly action?: DelegationHumanAction;
  readonly activatedAt?: string;
  readonly inspectCommand: string;
  readonly notified: boolean;
  readonly userClosedWindow?: boolean;
  readonly queue: readonly QueuedVerificationRequest[];
}

export interface HumanActionWaitingResult {
  readonly status: "waiting_verification";
  readonly humanAction: DelegationHumanAction;
  readonly queued: true;
  readonly queueId: string;
  readonly sessionId: string;
  /** Kept by Tela and sent after the check, unlike a refused request that the caller must send again. */
  readonly submissionState: "queued";
  readonly providerId: WebProviderId;
  readonly profileSlot: number;
  readonly windowOpened: boolean;
  readonly inspectCommand: string;
  readonly retrieveCommand: string;
  readonly userMessage: string;
  readonly agentGuidance: {
    readonly tellUser: string;
    readonly doNotResend: true;
    readonly humanActionRequired: DelegationHumanAction;
    readonly windowOpened: boolean;
    readonly retrieveCommand: string;
    readonly cancelCommand: string;
    readonly reopenCommand: string;
    readonly summary: string;
  };
  readonly message: string;
}

export function verificationInspectCommand(scope: { readonly providerId: WebProviderId; readonly profileSlot: number }): string {
  return `tela web inspect --provider ${scope.providerId} --slot ${scope.profileSlot}`;
}

export function verificationRetrieveCommand(
  scope: { readonly providerId: WebProviderId; readonly profileSlot: number },
  mode: WebAskRequest["mode"],
  sessionId: string,
): string {
  return `tela web ask --provider ${scope.providerId} --mode ${mode} --slot ${scope.profileSlot} --session ${sessionId} --wait --answer`;
}

export function verificationGatePath(scope: { readonly providerId: WebProviderId; readonly profileSlot: number }): string {
  return join(resolveWebProfile(scope.providerId, scope.profileSlot).userDataDir, VERIFICATION_STATE_FILE);
}

/** Structured classification for confirmed not_submitted human verification or sign-in blocks. */
export function humanActionFromError(error: unknown): DelegationHumanAction | undefined {
  if (error instanceof DelegationProviderFailureError) {
    return error.failure.code === "authentication_required"
      && error.failure.submissionState === "not_submitted"
      && isDelegationHumanAction(error.failure.humanAction)
      ? error.failure.humanAction
      : undefined;
  }
  if (error instanceof WebAskRefusal) {
    return error.code === "authentication_required"
      && error.submissionState === "not_submitted"
      && isDelegationHumanAction(error.humanAction)
      ? error.humanAction
      : undefined;
  }
  return undefined;
}

export function humanActionFromAskResult(result: WebAskResult | WebExistingDraftResult): DelegationHumanAction | undefined {
  if (isWebExistingDraftResult(result)) return undefined;
  const failure = result.turn.failure ?? result.failure;
  if (!failure || failure.code !== "authentication_required" || failure.submissionState !== "not_submitted") return undefined;
  return isDelegationHumanAction(failure.humanAction) ? failure.humanAction : undefined;
}

export function isVerificationOriginError(error: unknown): boolean {
  return humanActionFromError(error) !== undefined;
}

export function isVerificationOriginAskResult(result: WebAskResult | WebExistingDraftResult): boolean {
  return humanActionFromAskResult(result) !== undefined;
}

export function isVerifiedInspectionUrl(url: string | undefined, entrypoint: string): boolean {
  if (!url) return false;
  try {
    const observed = new URL(url);
    const expected = new URL(entrypoint);
    return observed.protocol === "https:" && observed.origin === expected.origin && !observed.username && !observed.password;
  } catch {
    return false;
  }
}

export function resolveUiLocale(env: Readonly<Record<string, string | undefined>> = process.env): UiLocale {
  const candidate = env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || "";
  return /^ko\b/i.test(candidate.trim()) ? "ko" : "en";
}

export function hasInteractiveDisplay(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "linux") return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  return true;
}

export function humanActionWindowCopy(
  action: DelegationHumanAction,
  locale: UiLocale = resolveUiLocale(),
): { readonly title: string; readonly notice: string } {
  if (locale === "ko") {
    if (action === "sign_in") {
      return {
        title: "Tela — Google 로그인 (완료되면 자동으로 닫힙니다)",
        notice: "Tela가 연 창입니다. Google 계정 로그인이 필요합니다. 비밀번호는 직접 입력해 로그인해 주세요. 끝나면 창이 자동으로 닫히고 기다리던 요청이 이어집니다.",
      };
    }
    return {
      title: "Tela — Google 사람 확인 (완료되면 자동으로 닫힙니다)",
      notice: "Tela가 연 창입니다. Google이 사람인지 확인하고 있습니다. 화면의 확인란을 눌러 완료해 주세요. 끝나면 창이 자동으로 닫히고 기다리던 요청이 이어집니다.",
    };
  }
  if (action === "sign_in") {
    return {
      title: "Tela — Google sign-in (closes automatically when done)",
      notice: "Tela opened this window because Google requires you to sign in. Enter your password directly in this window. Once signed in, the window will close automatically and your waiting request will continue.",
    };
  }
  return {
    title: "Tela — Google human check (closes automatically when done)",
    notice: "Tela opened this window because Google is checking that you are human. Click the checkbox on the page to finish. The window will close automatically and your waiting request will continue.",
  };
}

export function buildHumanActionWaitingResult(input: {
  readonly scope: { readonly providerId: WebProviderId; readonly profileSlot: number };
  readonly entry: QueuedVerificationRequest;
  readonly state: VerificationGateState;
  readonly action: DelegationHumanAction;
  readonly windowOpened: boolean;
  readonly windowClosedByUser?: boolean;
  readonly locale?: UiLocale;
}): HumanActionWaitingResult {
  const locale = input.locale ?? resolveUiLocale();
  const retrieveCommand = verificationRetrieveCommand(input.scope, input.entry.request.mode, input.entry.sessionId);
  const cancelCommand = `tela web cancel --provider ${input.scope.providerId} --slot ${input.scope.profileSlot} --session ${input.entry.sessionId}`;
  const reopenCommand = input.state.inspectCommand;
  let userMessage: string;
  if (locale === "ko") {
    if (input.windowOpened) {
      userMessage = input.action === "sign_in"
        ? "Tela가 브라우저 창을 열었습니다. Google 계정 로그인이 필요하니 창에서 직접 로그인해 주세요. 로그인이 끝나면 창이 자동으로 닫히고 요청이 자동으로 이어집니다."
        : "Tela가 브라우저 창을 열었습니다. Google이 사람인지 확인하고 있으니 창에서 확인란을 눌러 완료해 주세요. 완료되면 창이 자동으로 닫히고 요청이 자동으로 이어집니다.";
    } else if (input.windowClosedByUser) {
      userMessage = input.action === "sign_in"
        ? "이전 로그인 창이 완료 전에 닫혔습니다. 요청은 아직 전송되지 않고 대기 중입니다. 로그인을 완료하시면 요청이 자동으로 이어집니다."
        : "이전 확인 창이 완료 전에 닫혔습니다. 요청은 아직 전송되지 않고 대기 중입니다. 확인을 완료하시면 요청이 자동으로 이어집니다.";
    } else {
      userMessage = input.action === "sign_in"
        ? "Google 계정 로그인이 필요합니다. 현재 화면이 없는 원격 환경이라 창을 자동으로 열 수 없습니다. 데스크톱 화면이 있는 환경에서 직접 로그인해 주세요."
        : "Google이 사람인지 확인해야 요청을 보낼 수 있습니다. 현재 화면이 없는 원격 환경이라 창을 자동으로 열 수 없습니다. 데스크톱 화면이 있는 환경에서 확인을 완료해 주세요.";
    }
  } else {
    if (input.windowOpened) {
      userMessage = input.action === "sign_in"
        ? "Tela opened a browser window because Google requires you to sign in. Please sign in directly in that window. Once signed in, the window will close automatically and your request will continue."
        : "Tela opened a browser window because Google is checking that you are human. Please click the checkbox in that window to finish. Once complete, the window will close automatically and your request will continue.";
    } else if (input.windowClosedByUser) {
      userMessage = input.action === "sign_in"
        ? "The previous sign-in window was closed before finishing. Your request has not been sent yet and is waiting. Once you finish signing in, your request will continue automatically."
        : "The previous check window was closed before finishing. Your request has not been sent yet and is waiting. Once you finish the check, your request will continue automatically.";
    } else {
      userMessage = input.action === "sign_in"
        ? "Google requires you to sign in before sending this request. No desktop display is available in this remote session to open a browser window automatically. Please sign in from a desktop session."
        : "Google needs to check that you are human before sending this request. No desktop display is available in this remote session to open a browser window automatically. Please complete the check from a desktop session.";
    }
  }
  const actionLabel = input.action === "sign_in" ? "sign-in" : "human verification";
  const summary = `Tela kept this request and has not sent it to the provider yet (sessionId: ${input.entry.sessionId}). Tell the user the exact userMessage above so a human can complete Google ${actionLabel} directly. Do NOT resend the prompt. Once completed, the window closes automatically and the queued request runs on its own; retrieve the answer with: \`${retrieveCommand}\`. If the window was closed early or needs to be opened manually, run: \`${reopenCommand}\`.`;
  return {
    status: "waiting_verification",
    humanAction: input.action,
    queued: true,
    queueId: input.entry.queueId,
    sessionId: input.entry.sessionId,
    submissionState: "queued",
    providerId: input.scope.providerId,
    profileSlot: input.scope.profileSlot,
    windowOpened: input.windowOpened,
    inspectCommand: reopenCommand,
    retrieveCommand,
    userMessage,
    agentGuidance: {
      tellUser: userMessage,
      doNotResend: true,
      humanActionRequired: input.action,
      windowOpened: input.windowOpened,
      retrieveCommand,
      cancelCommand,
      reopenCommand,
      summary,
    },
    message: `${userMessage} Tela kept this request and sends it by itself after the check. Do not send it again. Get the answer with: ${retrieveCommand}`,
  };
}

function defaultGateState(scope: { readonly providerId: WebProviderId; readonly profileSlot: number }): VerificationGateState {
  return {
    version: 1,
    active: false,
    inspectCommand: verificationInspectCommand(scope),
    notified: false,
    queue: [],
  };
}

function stripPromptOnTerminal(item: QueuedVerificationRequest): QueuedVerificationRequest {
  if (item.status !== "completed" && item.status !== "failed" && item.status !== "cancelled") return item;
  const { attachments: _attachments, ...request } = item.request;
  return { ...item, request: { ...request, prompt: "" } };
}

export function readVerificationGate(scope: { readonly providerId: WebProviderId; readonly profileSlot: number }): VerificationGateState {
  const path = verificationGatePath(scope);
  if (!existsSync(path)) return defaultGateState(scope);
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<VerificationGateState>;
    if (raw.version !== 1 || typeof raw.active !== "boolean" || !Array.isArray(raw.queue)) return defaultGateState(scope);
    return {
      version: 1,
      active: raw.active,
      ...(isDelegationHumanAction(raw.action) ? { action: raw.action } : {}),
      ...(typeof raw.activatedAt === "string" ? { activatedAt: raw.activatedAt } : {}),
      inspectCommand: typeof raw.inspectCommand === "string" ? raw.inspectCommand : verificationInspectCommand(scope),
      notified: raw.notified === true,
      ...(raw.userClosedWindow === true ? { userClosedWindow: true } : {}),
      queue: raw.queue
        .filter(item => item && typeof item.queueId === "string" && item.submissionState === "not_submitted")
        .map(item => ({ ...item, sessionId: typeof item.sessionId === "string" ? item.sessionId : item.queueId })),
    };
  } catch {
    return defaultGateState(scope);
  }
}

export function writeVerificationGate(
  scope: { readonly providerId: WebProviderId; readonly profileSlot: number },
  state: VerificationGateState,
): void {
  const path = verificationGatePath(scope);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
}

export function activateVerificationGate(
  scope: { readonly providerId: WebProviderId; readonly profileSlot: number },
  action: DelegationHumanAction = "verification",
  now = Date.now(),
): { readonly state: VerificationGateState; readonly newlyActivated: boolean } {
  const current = readVerificationGate(scope);
  if (current.active) {
    if (current.action === action) return { state: current, newlyActivated: false };
    const updated: VerificationGateState = { ...current, action };
    writeVerificationGate(scope, updated);
    return { state: updated, newlyActivated: false };
  }
  const next: VerificationGateState = {
    version: 1,
    active: true,
    action,
    activatedAt: new Date(now).toISOString(),
    inspectCommand: verificationInspectCommand(scope),
    notified: true,
    userClosedWindow: false,
    queue: current.queue,
  };
  writeVerificationGate(scope, next);
  return { state: next, newlyActivated: true };
}

export function enqueueVerificationRequest(
  scope: { readonly providerId: WebProviderId; readonly profileSlot: number },
  request: WebAskRequest,
  action: DelegationHumanAction = "verification",
  now = Date.now(),
): { readonly state: VerificationGateState; readonly entry: QueuedVerificationRequest; readonly newlyActivated: boolean } {
  const { state: activeState, newlyActivated } = activateVerificationGate(scope, action, now);
  const queueId = `vq_${randomUUID()}`;
  const entry: QueuedVerificationRequest = {
    queueId,
    sessionId: request.sessionId ?? queueId,
    request,
    queuedAt: new Date(now).toISOString(),
    submissionState: "not_submitted",
    status: "queued",
  };
  const next: VerificationGateState = {
    ...activeState,
    queue: [...activeState.queue.slice(-31), entry],
  };
  writeVerificationGate(scope, next);
  return { state: next, entry, newlyActivated };
}

export function cancelQueuedVerificationRequest(
  scope: { readonly providerId: WebProviderId; readonly profileSlot: number },
  id: string,
  now = Date.now(),
): boolean {
  const current = readVerificationGate(scope);
  const index = current.queue.findIndex(item => (item.queueId === id || item.sessionId === id) && item.status === "queued");
  if (index < 0) return false;
  const nextQueue = current.queue.map((item, idx) => idx === index
    ? stripPromptOnTerminal({ ...item, status: "cancelled" as const, completedAt: new Date(now).toISOString() })
    : item);
  writeVerificationGate(scope, { ...current, queue: nextQueue });
  return true;
}

export function clearVerificationGate(
  scope: { readonly providerId: WebProviderId; readonly profileSlot: number },
): VerificationGateState {
  const current = readVerificationGate(scope);
  const next: VerificationGateState = {
    version: 1,
    active: false,
    inspectCommand: current.inspectCommand,
    notified: false,
    userClosedWindow: false,
    queue: current.queue,
  };
  writeVerificationGate(scope, next);
  return next;
}

export function updateQueuedVerificationStatus(
  scope: { readonly providerId: WebProviderId; readonly profileSlot: number },
  queueId: string,
  status: "running" | "completed" | "failed" | "queued",
  error?: string,
  now = Date.now(),
  resolvedSessionId?: string,
): void {
  const current = readVerificationGate(scope);
  const nextQueue = current.queue.map(item => item.queueId === queueId
    ? stripPromptOnTerminal({
      ...item,
      status,
      ...(error ? { error } : {}),
      ...(resolvedSessionId ? { resolvedSessionId } : {}),
      ...(status === "completed" || status === "failed" ? { completedAt: new Date(now).toISOString() } : {}),
    })
    : item);
  writeVerificationGate(scope, { ...current, queue: nextQueue });
}

export function setVerificationUserClosedWindow(
  scope: { readonly providerId: WebProviderId; readonly profileSlot: number },
  userClosedWindow: boolean,
): VerificationGateState {
  const current = readVerificationGate(scope);
  const next: VerificationGateState = { ...current, userClosedWindow };
  writeVerificationGate(scope, next);
  return next;
}

export function findQueuedVerificationBySession(
  scope: { readonly providerId: WebProviderId; readonly profileSlot: number },
  id: string,
): QueuedVerificationRequest | undefined {
  const state = readVerificationGate(scope);
  for (let i = state.queue.length - 1; i >= 0; i--) {
    const item = state.queue[i]!;
    if (item.sessionId === id || item.queueId === id) return item;
  }
  return undefined;
}

export function listQueuedVerificationEntries(
  filter?: { readonly providerId?: WebProviderId; readonly profileSlot?: number },
): readonly { readonly scope: { readonly providerId: WebProviderId; readonly profileSlot: number }; readonly entry: QueuedVerificationRequest; readonly gate: VerificationGateState }[] {
  const providers = filter?.providerId ? [filter.providerId] : WEB_PROVIDER_IDS;
  const results: { readonly scope: { readonly providerId: WebProviderId; readonly profileSlot: number }; readonly entry: QueuedVerificationRequest; readonly gate: VerificationGateState }[] = [];
  for (const providerId of providers) {
    const slots = filter?.profileSlot !== undefined ? [filter.profileSlot]
      : Array.from({ length: 99 }, (_, i) => i + 1).filter(profileSlot => existsSync(verificationGatePath({ providerId, profileSlot })));
    for (const profileSlot of slots) {
      const scope = { providerId, profileSlot };
      const gate = readVerificationGate(scope);
      for (const entry of gate.queue) {
        results.push({ scope, entry, gate });
      }
    }
  }
  return results;
}
