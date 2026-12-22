export type WebProviderId = "gemini" | "ai-studio";

/** Web delegation for these was removed. Saved configuration and transcripts
 * still name them: they stay readable, and nothing may act on them. */
export type RetiredWebProviderId = "chatgpt" | "claude";
export type ArchivedWebProviderId = WebProviderId | RetiredWebProviderId;

export const WEB_PROVIDER_IDS: readonly WebProviderId[] = Object.freeze(["gemini", "ai-studio"]);
export const RETIRED_WEB_PROVIDER_IDS: readonly RetiredWebProviderId[] = Object.freeze(["chatgpt", "claude"]);

export function isWebProviderId(value: unknown): value is WebProviderId {
  return WEB_PROVIDER_IDS.some(id => id === value);
}

export function isRetiredWebProviderId(value: unknown): value is RetiredWebProviderId {
  return RETIRED_WEB_PROVIDER_IDS.some(id => id === value);
}

export function isArchivedWebProviderId(value: unknown): value is ArchivedWebProviderId {
  return isWebProviderId(value) || isRetiredWebProviderId(value);
}
