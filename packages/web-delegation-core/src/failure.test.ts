import { expect, test } from "bun:test";
import { classifyDelegationFailure } from "./failure";
import { formatWebAskFailureMessage, webAskNextAction } from "./ask-refusal";

test("classifies explicit zero-percent quota separately from transient HTTP 429", () => {
  expect(classifyDelegationFailure({ detail: "Usage limit reached: 0% remaining", submissionState: "not_submitted" }))
    .toMatchObject({ code: "quota_exhausted", quotaExhausted: true, remainingPercent: 0, submissionState: "not_submitted" });
  expect(classifyDelegationFailure({ detail: "Too many requests", httpStatus: 429, submissionState: "submitted" }))
    .toMatchObject({ code: "rate_limited", quotaExhausted: false, remainingPercent: null, submissionState: "submitted" });
});

test("distinguishes AI Studio HTTP 403 permission, authentication, unavailable model and unknown provider errors", () => {
  expect(classifyDelegationFailure({ httpStatus: 403, detail: "Forbidden", submissionState: "submitted" }).code)
    .toBe("permission_denied");
  expect(classifyDelegationFailure({ detail: "Google login required", submissionState: "not_submitted" }).code)
    .toBe("authentication_required");
  expect(classifyDelegationFailure({ detail: "Model is unavailable", submissionState: "not_submitted" }).code)
    .toBe("model_unavailable");
  expect(classifyDelegationFailure({ detail: "Unexpected response", submissionState: "submitted" }).code)
    .toBe("provider_error");
});

test("unconfirmed submission dominates provider classification and never claims safe quota retry", () => {
  expect(classifyDelegationFailure({ detail: "Quota exhausted: 0% remaining", submissionState: "unconfirmed" }))
    .toMatchObject({ code: "submission_unconfirmed", quotaExhausted: true, remainingPercent: 0, submissionState: "unconfirmed" });
});

test("extracts only explicit reset timestamps", () => {
  expect(classifyDelegationFailure({ detail: "Quota exhausted, resets at 2026-12-10T04:00:00Z", submissionState: "submitted" }))
    .toMatchObject({ code: "quota_exhausted", resetAt: "2026-12-10T04:00:00.000Z" });
  expect(classifyDelegationFailure({ detail: "Quota exhausted; try again later", submissionState: "submitted" }).resetAt)
    .toBeNull();
});

test("accepts explicit structural context_limit code regardless of UI language while keeping unconfirmed dominant", () => {
  expect(classifyDelegationFailure({
    code: "context_limit",
    detail: "이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.",
    submissionState: "not_submitted",
  })).toMatchObject({ code: "context_limit", quotaExhausted: false, submissionState: "not_submitted" });
  expect(classifyDelegationFailure({
    code: "context_limit",
    detail: "You've reached the maximum length for this conversation, but you can keep talking by starting a new chat.",
    submissionState: "submitted",
  })).toMatchObject({ code: "context_limit", quotaExhausted: false, submissionState: "submitted" });
  expect(classifyDelegationFailure({
    code: "context_limit",
    detail: "이 대화의 최대 길이에 도달했으나, 새 채팅을 시작해 대화를 계속할 수 있습니다.",
    submissionState: "unconfirmed",
  })).toMatchObject({ code: "submission_unconfirmed", quotaExhausted: false, submissionState: "unconfirmed" });
});

test("formatWebAskFailureMessage appends sent-state and next-action without duplicating existing clauses", () => {
  expect(formatWebAskFailureMessage("Gemini stayed in chat mode", "not_submitted", "retry_once"))
    .toBe("Gemini stayed in chat mode. Nothing was sent. Send the same request again once.");
  expect(formatWebAskFailureMessage("Connection dropped after dispatch", "unconfirmed", "recover_turn"))
    .toBe("Connection dropped after dispatch. Delivery is unconfirmed; do not resend. Inspect web sessions or transcripts before sending again.");
  expect(formatWebAskFailureMessage("Response timed out", "submitted", "recover_turn"))
    .toBe("Response timed out. The prompt was already sent; do not resend. Inspect web sessions or transcripts before sending again.");
  expect(formatWebAskFailureMessage("Gemini switched to chat mode before sending; nothing was sent", "not_submitted", "retry_once"))
    .toBe("Gemini switched to chat mode before sending; nothing was sent. Send the same request again once.");
  expect(formatWebAskFailureMessage("Tela is being updated. Nothing was sent; send the same request again in a minute or two.", "not_submitted", "retry_request"))
    .toBe("Tela is being updated. Nothing was sent; send the same request again in a minute or two.");
  expect(formatWebAskFailureMessage("Web broker request outcome is unknown; no request was resent. Inspect saved sessions and Tasks.", "unconfirmed", "recover_turn"))
    .toBe("Web broker request outcome is unknown; no request was resent. Inspect saved sessions and Tasks.");
  expect(formatWebAskFailureMessage("Gemini Send acceptance could not be verified before the observation deadline; do not resend", "unconfirmed", "recover_turn"))
    .toBe("Gemini Send acceptance could not be verified before the observation deadline; do not resend. Inspect web sessions or transcripts before sending again.");
  expect(formatWebAskFailureMessage("Tela is finishing profile cleanup. Wait for it to finish before sending.", "not_submitted", "wait"))
    .toBe("Tela is finishing profile cleanup. Wait for it to finish before sending. Nothing was sent.");
  expect(formatWebAskFailureMessage("Quota exhausted", "not_submitted", "wait_until_reset"))
    .toBe("Quota exhausted. Nothing was sent. Wait until quota resets, then send the same request again.");
  expect(formatWebAskFailureMessage("Quota exhausted", "not_submitted", "check_limits"))
    .toBe("Quota exhausted. Nothing was sent. Check provider quota limits or switch providers before trying again.");
  const verificationMsg = "Google human verification is required in the Gemini browser profile (https://www.google.com). Run `tela web inspect --provider gemini --slot 1`, complete the check manually, close that window, and try again manually.";
  const verificationFailure = classifyDelegationFailure({ code: "authentication_required", detail: verificationMsg, submissionState: "not_submitted" });
  expect(verificationFailure).toMatchObject({ code: "authentication_required", submissionState: "not_submitted" });
  const verificationAction = webAskNextAction(verificationFailure.code, verificationFailure.submissionState);
  expect(verificationAction).toBe("correct_target");
  expect(formatWebAskFailureMessage(verificationMsg, verificationFailure.submissionState, verificationAction))
    .toBe(`${verificationMsg} Nothing was sent.`);
});
