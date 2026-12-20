import { CliRefusalError, diagnosticFingerprint, emitDiagnosticIncident } from "@tela/core";
import { isWebCallerReason, isWebCallerReasonNote } from "./caller-reason";
import type { DelegationSubmissionState, DelegationFailureCode } from "./failure";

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
export type WebAskFailureStage = "request_validation" | "session_lookup" | "session_admission" | "broker_start" | "broker_admission" | "broker_transport" | "provider_open" | "provider_submit" | "archive" | "observation" | "runtime";

export class WebAskRefusal extends CliRefusalError {
  constructor(readonly code: WebAskErrorCode, message: string, readonly stage: WebAskFailureStage,
    readonly submissionState: DelegationSubmissionState = "not_submitted") {
    super(message);
    this.name = "WebAskRefusal";
  }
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

export function recordWebAskFailure(request: { sessionId?: string; rotate?: boolean; followUp?: boolean; prompt?: string },
  code: WebAskErrorCode | DelegationFailureCode, stage: WebAskFailureStage, state: DelegationSubmissionState): { diagnosticRef?: string } {
  if (!request.sessionId) return {};
  try {
    const receipt = emitDiagnosticIncident("chatgpt_tela_work", "web_continuation_failed", {
      scope_fingerprint: diagnosticFingerprint(request.sessionId),
      kind: request.rotate ? "rotate" : request.followUp ? "follow_up" : request.prompt === "" ? "observe" : "continue",
      failure_stage: stage, reason_class: code, status: state,
    });
    return receipt.state === "recorded" && receipt.ref ? { diagnosticRef: receipt.ref } : {};
  } catch { return {}; }
}
