export type WebCallerReason = "new_topic" | "continuation_failed";

export function isWebCallerReason(value: unknown): value is WebCallerReason {
  return value === "new_topic" || value === "continuation_failed";
}

export const CONVERSATION_CHOICE_LIMIT = 5;
export const CONVERSATION_CHOICE_MESSAGE = "Nothing was sent. This project has recent conversations that can be continued. Choose one and send the same request again: add its continueWith options when this work needs the files, decisions or results from that conversation, or --new \"<short reason>\" for unrelated work, an independent review, parallel work, or when those conversations are too long or went off track.";

export function isWebCallerReasonNote(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 240
    && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}
