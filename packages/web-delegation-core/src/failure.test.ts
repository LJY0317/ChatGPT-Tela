import { expect, test } from "bun:test";
import { classifyDelegationFailure } from "./failure";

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
