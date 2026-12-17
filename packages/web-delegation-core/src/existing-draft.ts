export const EXISTING_DRAFT_PREVIEW_MAX_CHARS = 80;

export interface ExistingDraftSummary {
  readonly length: number;
  readonly preview: string;
  readonly truncated: boolean;
}

export function summarizeExistingDraft(
  text: string,
  maxChars = EXISTING_DRAFT_PREVIEW_MAX_CHARS,
): ExistingDraftSummary {
  const limit = Number.isSafeInteger(maxChars) && maxChars >= 0
    ? Math.min(EXISTING_DRAFT_PREVIEW_MAX_CHARS, maxChars)
    : EXISTING_DRAFT_PREVIEW_MAX_CHARS;
  const singleLine = text.replace(/[\r\n]+/g, " ");
  const chars = Array.from(singleLine);
  const truncated = chars.length > limit;
  const preview = truncated ? chars.slice(0, limit).join("") : singleLine;
  return Object.freeze({ length: text.length, preview, truncated });
}

/** A plain Error, not a provider failure: callers return it as a structured
 * existing_draft result instead of recording a failed turn. */
export class ExistingDraftError extends Error {
  readonly code = "existing_draft" as const;
  readonly submissionState = "not_submitted" as const;
  readonly draft: ExistingDraftSummary;

  constructor(draft: ExistingDraftSummary) {
    super(
      `Web delegation refuses to overwrite a non-empty composer draft (${draft.length} chars); pass --replace-draft with owner consent to replace it`,
    );
    this.name = "ExistingDraftError";
    this.draft = Object.freeze({ ...draft });
  }
}

export function isExistingDraftError(error: unknown): error is ExistingDraftError {
  if (error instanceof ExistingDraftError) return true;
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; submissionState?: unknown; draft?: unknown };
  if (value.code !== "existing_draft" || value.submissionState !== "not_submitted" || !value.draft || typeof value.draft !== "object") {
    return false;
  }
  const draft = value.draft as { length?: unknown; preview?: unknown; truncated?: unknown };
  return Number.isSafeInteger(draft.length) && (draft.length as number) > 0
    && typeof draft.preview === "string" && typeof draft.truncated === "boolean";
}
