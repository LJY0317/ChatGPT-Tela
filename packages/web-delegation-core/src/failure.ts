import { isArchivedWebProviderId, type ArchivedWebProviderId } from "./provider";

export const DELEGATION_FAILURE_CODES = [
  "quota_exhausted", "rate_limited", "model_unavailable", "authentication_required",
  "permission_denied", "provider_error", "submission_unconfirmed", "context_limit", "conversation_unavailable", "target_mismatch",
] as const;

export type DelegationFailureCode = typeof DELEGATION_FAILURE_CODES[number];
export type DelegationSubmissionState = "not_submitted" | "submitted" | "unconfirmed";
export type DelegationHumanAction = "verification" | "sign_in";
export type DelegationFallbackMode = "ask-first" | "auto";
export type DelegationFallbackAction = "none" | "user_approval_required" | "no_candidates"
  | "auto_failover_available" | "blocked_by_submission" | "blocked_by_session_owner";

export interface DelegationFallback {
  readonly mode: DelegationFallbackMode;
  readonly action: DelegationFallbackAction;
  readonly candidates: readonly ArchivedWebProviderId[];
}

export interface DelegationFailure {
  readonly code: DelegationFailureCode;
  readonly quotaExhausted: boolean;
  readonly remainingPercent: number | null;
  readonly resetAt: string | null;
  readonly submissionState: DelegationSubmissionState;
  readonly humanAction?: DelegationHumanAction;
  readonly fallback?: DelegationFallback;
}

export interface ProviderContextLimitObservation {
  readonly observed: boolean;
  readonly detail?: string;
}

export interface DelegationFailureInput {
  readonly code?: DelegationFailureCode;
  readonly detail?: string;
  readonly httpStatus?: number;
  readonly submissionState: DelegationSubmissionState;
  readonly remainingPercent?: number | null;
  readonly resetAt?: string | null;
  readonly humanAction?: DelegationHumanAction;
}

function observedRemainingPercent(detail: string): number | null {
  const match = detail.match(/(?:remaining|left|available)\s*(?:quota|usage)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*%|\b(\d+(?:\.\d+)?)\s*%\s*(?:remaining|left|available)\b/i);
  if (!match) return null;
  const value = Number(match[1] ?? match[2]);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function observedResetAt(detail: string): string | null {
  const match = detail.match(/\b(?:reset|resets|available)\s+(?:at|on)\s+(20\d{2}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i);
  if (!match) return null;
  const value = Date.parse(match[1]!);
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function detectedCode(detail: string, httpStatus: number | undefined, remainingPercent: number | null): DelegationFailureCode {
  const text = detail.toLowerCase();
  if (/context_length_exceeded|context_window_exceeded|maximum context length|context window (?:is full|limit (?:reached|exceeded))|(?:conversation|context) (?:is |has become )?too long|(?:exceeds|exceeded) (?:the |your )?(?:maximum )?context (?:length|window|limit)|컨텍스트.{0,15}(?:한도|길이).{0,15}(?:초과|도달)/i.test(detail)) return "context_limit";
  const quota = remainingPercent === 0
    || /quota[ _-]+(?:(?:is|has\s+been)[ _-]+)?(?:exhausted|exceeded)|(?:exhausted|exceeded)\s+(?:(?:the|your)\s+)?quota|usage[ _-]+(?:limit|cap)[ _-]+(?:is[ _-]+)?(?:reached|exhausted|exceeded)|(?:daily|weekly|monthly)\s+(?:usage\s+)?limit\s+(?:is\s+)?(?:reached|exhausted|exceeded)|you(?:'ve|\s+have)\s+reached\s+(?:your\s+)?(?:usage|daily|weekly|monthly)\s+limit|할당량.{0,20}(?:초과|소진)|사용량\s*(?:한도|제한).{0,20}(?:초과|소진)|(?:한도|사용량).{0,20}(?:도달|초과)/i.test(detail);
  if (quota) return "quota_exhausted";
  if (httpStatus === 403 || /http\s*403|status\s*403|permission\s+denied|access\s+denied|not\s+authorized|forbidden|권한이\s*거부|접근\s*권한이\s*없|권한\s*없음/i.test(text)) {
    return "permission_denied";
  }
  if (httpStatus === 401 || /authentication\s+required|unauthenticated|not\s+authenticated|sign\s*in\s+required|log(?:in|\s*in)\s+(?:is\s+)?required|invalid\s+(?:api\s*)?key|로그인\s*필요/i.test(text)) {
    return "authentication_required";
  }
  if (httpStatus === 429 || /rate[\s_-]*limit(?:ed)?|too\s+many\s+requests|retry[- ]after|http\s*429|status\s*429|요청이\s*너무\s*많|요청\s*한도/i.test(text)) {
    return "rate_limited";
  }
  if (/model(?:\s+[^\s]+)?\s+(?:is\s+)?(?:missing|unavailable|not\s+available|not\s+found)|model_not_found|모델을?\s*사용할\s*수\s*없/i.test(text)) {
    return "model_unavailable";
  }
  return "provider_error";
}

/** Classifies only explicit provider evidence. Unknown text never implies quota exhaustion. */
export function classifyDelegationFailure(input: DelegationFailureInput): DelegationFailure {
  const detail = input.detail?.slice(0, 4096) ?? "";
  const remainingPercent = input.remainingPercent === undefined
    ? observedRemainingPercent(detail)
    : input.remainingPercent;
  if (remainingPercent !== null && (!Number.isFinite(remainingPercent) || remainingPercent < 0 || remainingPercent > 100)) {
    throw new Error("delegation remainingPercent must be between 0 and 100 or null");
  }
  const resetAt = input.resetAt === undefined ? observedResetAt(detail) : input.resetAt;
  if (resetAt !== null && (typeof resetAt !== "string" || !Number.isFinite(Date.parse(resetAt)))) {
    throw new Error("delegation resetAt must be a valid date or null");
  }
  const observedCode = input.code ?? detectedCode(detail, input.httpStatus, remainingPercent);
  return Object.freeze({
    code: input.submissionState === "unconfirmed" ? "submission_unconfirmed" : observedCode,
    quotaExhausted: observedCode === "quota_exhausted",
    remainingPercent,
    resetAt: resetAt === null ? null : new Date(resetAt).toISOString(),
    submissionState: input.submissionState,
    ...(input.humanAction ? { humanAction: input.humanAction } : {}),
  });
}

/** Marks a provider failure that is known to have happened before any send action. */
export class DelegationProviderFailureError extends Error {
  constructor(message: string, readonly failure: DelegationFailure) {
    super(message);
    this.name = "DelegationProviderFailureError";
  }
}

export function isDelegationFailureCode(value: unknown): value is DelegationFailureCode {
  return DELEGATION_FAILURE_CODES.some(code => code === value);
}

export function isDelegationSubmissionState(value: unknown): value is DelegationSubmissionState {
  return value === "not_submitted" || value === "submitted" || value === "unconfirmed";
}

export function isDelegationHumanAction(value: unknown): value is DelegationHumanAction {
  return value === "verification" || value === "sign_in";
}

export function isDelegationFallback(value: unknown): value is DelegationFallback {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (item.mode === "ask-first" || item.mode === "auto")
    && ["none", "user_approval_required", "no_candidates", "auto_failover_available", "blocked_by_submission", "blocked_by_session_owner"].includes(String(item.action))
    && Array.isArray(item.candidates)
    && item.candidates.every(isArchivedWebProviderId)
    && new Set(item.candidates).size === item.candidates.length;
}

export function isDelegationFailure(value: unknown): value is DelegationFailure {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return isDelegationFailureCode(item.code)
    && typeof item.quotaExhausted === "boolean"
    && (item.remainingPercent === null || (typeof item.remainingPercent === "number"
      && Number.isFinite(item.remainingPercent) && item.remainingPercent >= 0 && item.remainingPercent <= 100))
    && (item.resetAt === null || (typeof item.resetAt === "string" && Number.isFinite(Date.parse(item.resetAt))))
    && isDelegationSubmissionState(item.submissionState)
    && (item.humanAction === undefined || isDelegationHumanAction(item.humanAction))
    && (item.fallback === undefined || isDelegationFallback(item.fallback));
}
