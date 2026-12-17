/** Stable, text-free classification shared by Web observation and failure projection. */
const webProviderFailureReasons = ["fetch_failed", "message_stream_failed", "message_too_long",
  "message_delivery_timed_out", "unusual_activity", "other_provider_error", "detail_unavailable"] as const;
export type WebProviderFailureReason = typeof webProviderFailureReasons[number];

export const MESSAGE_DELIVERY_TIMED_OUT_PATTERN =
  /\b(?:message\s+(?:delivery|send(?:ing)?)\s+timed\s*out|timed\s*out\s+(?:sending|delivering)\s+(?:the\s+|your\s+)?message)\b|메시지\s*전송\s*시간이?\s*초과/i;

export function isWebProviderFailureReason(value: unknown): value is WebProviderFailureReason {
  return webProviderFailureReasons.some(reason => reason === value);
}

export function webProviderFailureReason(detail: string | undefined): WebProviderFailureReason {
  const normalized = detail?.trim().toLowerCase();
  return normalized === "failed to fetch" ? "fetch_failed"
    : normalized?.includes("message stream") ? "message_stream_failed"
      : normalized && MESSAGE_DELIVERY_TIMED_OUT_PATTERN.test(normalized) ? "message_delivery_timed_out"
      : normalized && /message\s+you\s+submitted\s+was\s+too\s+long/.test(normalized) ? "message_too_long"
        : normalized?.includes("our systems have detected unusual activity coming from your system") ? "unusual_activity"
          : normalized ? "other_provider_error" : "detail_unavailable";
}

/** A provider-declared failure after submission; never permission to resend. */
export class WebProviderResponseFailed extends Error {
  readonly code = "tela_web_provider_response_failed";
  readonly retryable = false;
  readonly reasonClass: WebProviderFailureReason;
  constructor(detail?: string, reasonClass = webProviderFailureReason(detail)) {
    super(detail ? `Web turn failed: ${detail}` : "The accepted Web response failed");
    this.name = "WebProviderResponseFailed";
    this.reasonClass = reasonClass;
  }
}
