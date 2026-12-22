import { CliRefusalError, diagnosticFingerprint, emitDiagnosticIncident } from "@tela/core";
import { isWebCallerReason, isWebCallerReasonNote } from "./caller-reason";
import { isDelegationFailureCode, type DelegationHumanAction, type DelegationSubmissionState, type DelegationFailureCode } from "./failure";
import type { WebExecutionMode } from "./index";
import { isRetiredWebProviderId, type ArchivedWebProviderId, type WebProviderId } from "./provider";
import type { ArchivedDelegationTranscript } from "./transcript-archive";

const actions = {
  invalid_request: "correct_target", unknown_session: "select_session",
  target_mismatch: "correct_target", session_closed: "start_new_conversation",
  ownership_released: "start_new_conversation", unresolved_turn: "recover_turn",
  transcript_unsaved: "recover_turn", session_busy: "retry_request",
  profile_capacity: "retry_request", inspect_active: "retry_request", cleanup_active: "retry_request",
  application_update_in_progress: "retry_request", broker_unavailable: "retry_request",
  existing_draft: "resolve_draft", conversation_unavailable: "start_new_conversation",
  context_limit: "start_new_conversation", authentication_required: "correct_target",
  permission_denied: "correct_target", model_unavailable: "correct_target",
  quota_exhausted: "retry_request", rate_limited: "retry_request",
  provider_error: "retry_once", submission_unconfirmed: "recover_turn",
  request_failed: "recover_turn", remote_unavailable: "retry_request",
} as const;
export type WebAskErrorCode = keyof typeof actions;
export type WebAskNextAction = typeof actions[WebAskErrorCode];
export type WebAskResolvedNextAction = WebAskNextAction | "wait" | "wait_until_reset" | "check_limits";
export type WebAskFailureStage = "request_validation" | "session_lookup" | "session_admission" | "broker_start" | "broker_admission" | "broker_transport" | "provider_open" | "provider_submit" | "archive" | "observation" | "runtime";

const FINGERPRINT = /^[a-f0-9]{24}$/;

export class WebAskRefusal extends CliRefusalError {
  constructor(readonly code: WebAskErrorCode, message: string, readonly stage: WebAskFailureStage,
    readonly submissionState: DelegationSubmissionState = "not_submitted",
    readonly requestFingerprint?: string,
    readonly humanAction?: DelegationHumanAction) {
    super(message);
    this.name = "WebAskRefusal";
  }
}
/** The one rule for retired providers: their saved records stay readable, and
 * anything that would act stops here, before a browser or provider is touched. */
export function requireActiveWebProvider(providerId: ArchivedWebProviderId): WebProviderId {
  if (!isRetiredWebProviderId(providerId)) return providerId;
  const [name, agent] = providerId === "chatgpt" ? ["ChatGPT", "codex"] : ["Claude", "claude"];
  throw new WebAskRefusal("invalid_request",
    `${name} web delegation was removed; nothing was sent. Use tela agent ask --provider ${agent} --cwd <project folder> instead, with the prompt on stdin or in --prompt. Saved transcripts stay readable.`,
    "request_validation");
}

export function requireActiveWebRecord(record: ArchivedDelegationTranscript): ArchivedDelegationTranscript<WebProviderId> {
  requireActiveWebProvider(record.session.providerId);
  return record as ArchivedDelegationTranscript<WebProviderId>;
}

export function validateCallerReason(reason: unknown, continuing: boolean, note?: unknown): void {
  if (note !== undefined && (!reason || !isWebCallerReasonNote(note))) {
    throw new WebAskRefusal("invalid_request", "--reason-note requires --reason and one nonempty line up to 240 characters", "request_validation");
  }
  if (reason === undefined) return;
  if (!isWebCallerReason(reason)) throw new WebAskRefusal("invalid_request", "--reason must be new_topic or continuation_failed", "request_validation");
  if (continuing) throw new WebAskRefusal("invalid_request", "--reason requires a new conversation (use --rotate with --session)", "request_validation");
}

export function webAskNextAction(code: WebAskErrorCode, state: DelegationSubmissionState): WebAskNextAction {
  return state === "not_submitted" ? actions[code] : "recover_turn";
}

const nextActionGuidance: Readonly<Record<WebAskResolvedNextAction, string>> = {
  retry_once: "Send the same request again once.",
  retry_request: "Send the same request again.",
  recover_turn: "Inspect web sessions or transcripts before sending again.",
  correct_target: "Check the provider, profile, sign-in, or request options, then try again.",
  select_session: "Choose a valid session ID from web sessions, then try again.",
  start_new_conversation: "Start a new conversation without --session (or use --rotate).",
  resolve_draft: "Review the existing composer draft, or pass --replace-draft with consent.",
  wait: "Wait briefly, then send the same request again.",
  wait_until_reset: "Wait until quota resets, then send the same request again.",
  check_limits: "Check provider quota limits or switch providers before trying again.",
};

const SENT_STATE_MENTIONED: Readonly<Record<DelegationSubmissionState, RegExp>> = {
  not_submitted: /\b(?:nothing was sent|no prompt was sent|was not submitted|not submitted)\b/i,
  unconfirmed: /\b(?:do not resend|not replayed|was not resent|delivery is unconfirmed|outcome is unknown)\b/i,
  submitted: /\b(?:do not resend|already sent|already submitted)\b/i,
};

const NEXT_ACTION_MENTIONED = /\b(?:send the same request again|send it again|try again|wait for it to finish|inspect saved sessions|inspect or recover|recover (?:that|the) turn|observe (?:that|the) (?:turn|previous turn)|use --prompt|tela web connect|tela agent ask)\b/i;

export function formatWebAskFailureMessage(
  message: string,
  submissionState: DelegationSubmissionState,
  nextAction: WebAskResolvedNextAction,
): string {
  const base = message.trim();
  const parts: string[] = base ? [/[.!?]$/.test(base) ? base : base + "."] : [];
  if (!SENT_STATE_MENTIONED[submissionState].test(base)) {
    parts.push(submissionState === "not_submitted" ? "Nothing was sent."
      : submissionState === "unconfirmed" ? "Delivery is unconfirmed; do not resend."
        : "The prompt was already sent; do not resend.");
  }
  if (!NEXT_ACTION_MENTIONED.test(base)) parts.push(nextActionGuidance[nextAction]);
  return parts.join(" ");
}

export interface RecordWebAskFailureRequest {
  readonly sessionId?: string;
  readonly rotate?: boolean;
  readonly followUp?: boolean;
  readonly prompt?: string;
  readonly providerId?: WebProviderId;
  readonly profileSlot?: number;
  readonly mode?: WebExecutionMode;
}

export interface RecordWebAskFailureOptions {
  readonly requestFingerprint?: string;
}

export function recordWebAskFailure(
  request: RecordWebAskFailureRequest,
  code: WebAskErrorCode | DelegationFailureCode,
  stage: WebAskFailureStage,
  state: DelegationSubmissionState,
  options?: RecordWebAskFailureOptions,
): { diagnosticRef?: string } {
  const requestFingerprint = options?.requestFingerprint && FINGERPRINT.test(options.requestFingerprint)
    ? options.requestFingerprint : undefined;
  const targetFields = {
    ...(request.providerId ? { provider_kind: request.providerId } : {}),
    ...(request.profileSlot !== undefined && Number.isSafeInteger(request.profileSlot) ? { profile_slot: request.profileSlot } : {}),
    ...(request.mode ? { mode: request.mode } : {}),
    ...(requestFingerprint ? { request_fingerprint: requestFingerprint } : {}),
  };
  if (request.sessionId) {
    try {
      const receipt = emitDiagnosticIncident("chatgpt_tela_work", "web_continuation_failed", {
        scope_fingerprint: diagnosticFingerprint(request.sessionId),
        ...targetFields,
        kind: request.rotate ? "rotate" : request.followUp ? "follow_up" : request.prompt === "" ? "observe" : "continue",
        failure_stage: stage, reason_class: code, status: state,
      });
      return receipt.state === "recorded" && receipt.ref ? { diagnosticRef: receipt.ref } : {};
    } catch { return {}; }
  }
  if (state !== "not_submitted" || (stage !== "provider_open" && stage !== "provider_submit") || !isDelegationFailureCode(code)) {
    return {};
  }
  try {
    const profileScope = request.providerId && request.profileSlot !== undefined && Number.isSafeInteger(request.profileSlot)
      ? diagnosticFingerprint(`${request.providerId}:${request.profileSlot}`) : undefined;
    const receipt = emitDiagnosticIncident("chatgpt_tela_work", "web_ask_presend_failed", {
      ...(profileScope ? { scope_fingerprint: profileScope } : {}),
      ...targetFields,
      kind: "new",
      failure_stage: stage, reason_class: code, status: state,
    });
    return receipt.state === "recorded" && receipt.ref ? { diagnosticRef: receipt.ref } : {};
  } catch { return {}; }
}
