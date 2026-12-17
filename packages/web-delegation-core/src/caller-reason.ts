export type WebCallerReason = "new_topic" | "continuation_failed";

export function isWebCallerReason(value: unknown): value is WebCallerReason {
  return value === "new_topic" || value === "continuation_failed";
}

export function isWebCallerReasonNote(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 240
    && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}
