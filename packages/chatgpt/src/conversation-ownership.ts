import { cleanupAuthors, conversationBodyFingerprint, isAbandonedApprovalTurn, turnBlocksRemoteCleanup, type ArchivedDelegationTranscript } from "@tela/web-delegation-core";
import { canonicalChatGptConversationId } from "./session";
import { matchChatGptAuthor } from "./turn-ownership";
import type { AuthorBodyDiagnostic } from "./author-diagnostics";
import type { ChatGptSurfaceSnapshot } from "./surface";

/** Only a complete, ordered prefix of exact, causally accepted author receipts
 * can prove ownership. A missing/virtualized/edited branch is not evidence of
 * either ownership or human continuation. No title participates in this proof. */
export type ChatGptOwnershipReason =
  | "receipt_invalid"
  | "account_mismatch"
  | "route_mismatch"
  | "turn_blocked"
  | "duplicate_turn"
  | "author_mismatch"
  | "approval_lineage"
  | "assistant_lineage"
  | "answer_mismatch"
  | "user_continued"
  | "extra_message"
  | "composer_nonempty"
  | "approval_present"
  | "observation_failed";

export type AuthorMismatchDiagnostic = Partial<AuthorBodyDiagnostic> & {
  readonly author_expected_name_length?: number;
  readonly author_expected_question_length?: number;
};

/** Order is the same receipt-author order used by the ownership check. */
export function expectedConversationAuthors(record: ArchivedDelegationTranscript): readonly (string | undefined)[] {
  const prompts = new Map(record.turns.map(turn => [turn.id, turn.prompt]));
  return cleanupAuthors(record).map((author, i, all) => all[i - 1]?.turnId === author.turnId ? undefined : prompts.get(author.turnId));
}

export type ChatGptOwnershipInspection =
  | { readonly state: "owned"; readonly reason?: undefined }
  | { readonly state: "user_continued"; readonly reason: "user_continued" }
  | { readonly state: "unproven"; readonly reason: Exclude<ChatGptOwnershipReason, "user_continued">; readonly authorDiagnostic?: AuthorMismatchDiagnostic };

export function inspectChatGptConversationDetail(record: ArchivedDelegationTranscript, snapshot: ChatGptSurfaceSnapshot,
  accountFingerprint: string): ChatGptOwnershipInspection {
  const { session, turns } = record;
  const receipt = session.ownershipReceipt;
  if (session.kind !== "saved" || session.ownership !== "created" || session.providerId !== "chatgpt"
    || !receipt || receipt.conversationId !== session.conversationId
    || receipt.authors.length !== session.usage?.submittedTurns) return { state: "unproven", reason: "receipt_invalid" };
  if (receipt.accountFingerprint !== accountFingerprint || session.accountFingerprint !== accountFingerprint)
    return { state: "unproven", reason: "account_mismatch" };
  if (canonicalChatGptConversationId(snapshot.url) !== receipt.conversationId) return { state: "unproven", reason: "route_mismatch" };
  if (turns.some((turn, index) => turnBlocksRemoteCleanup(turn, index === turns.length - 1))) return { state: "unproven", reason: "turn_blocked" };
  const lastWaitingApproval = isAbandonedApprovalTurn(turns.at(-1));
  const observed = snapshot.turns;
  const keys = new Set(observed.map(turn => turn.key));
  if (keys.size !== observed.length) return { state: "unproven", reason: "duplicate_turn" };
  const authors = cleanupAuthors(record);
  let index = 0;
  for (let i = 0; i < authors.length; i++) {
    const author = authors[i]!;
    const user = observed[index++];
    if (!user || !matchChatGptAuthor(user, author)) {
      const questionLength = author.connectorQuestionLength ?? turns.find(turn => turn.id === author.turnId)?.prompt.length;
      const diagnostic: AuthorMismatchDiagnostic = {
        ...user?.authorBodyDiagnostic,
        ...(user?.authorBodyDiagnostic && author.connectorNameLength !== undefined ? { author_expected_name_length: author.connectorNameLength } : {}),
        ...(user?.authorBodyDiagnostic && questionLength !== undefined ? { author_expected_question_length: questionLength } : {}),
      };
      return { state: "unproven", reason: "author_mismatch",
        ...(user?.authorBodyDiagnostic ? { authorDiagnostic: diagnostic } : {}) };
    }
    if (author.intermediate && observed[index]?.role === "user") continue;
    if (lastWaitingApproval && i === authors.length - 1) {
      const next = observed[index];
      if (next?.role === "assistant") {
        index++;
        if (next.parentUserTurnKey !== user.key
          || (user.lineageAnchor && next.lineageAnchor && user.lineageAnchor !== next.lineageAnchor)
          || next.phase !== "tool-wait" || next.progressProbe?.stopVisible) return { state: "unproven", reason: "approval_lineage" };
      }
      continue;
    }
    const assistant = observed[index++];
    if (!assistant || assistant.role !== "assistant"
      || assistant.parentUserTurnKey !== user.key || (assistant.phase !== "complete" && assistant.phase !== "failed")
      || assistant.progressProbe?.stopVisible || (user.lineageAnchor && assistant.lineageAnchor && user.lineageAnchor !== assistant.lineageAnchor))
      return { state: "unproven", reason: "assistant_lineage" };
    if (author.answerFingerprint !== undefined && (assistant.phase !== "complete" || assistant.text === undefined
      || conversationBodyFingerprint(assistant.text) !== author.answerFingerprint))
      return { state: "unproven", reason: "answer_mismatch" };
  }
  if (index < observed.length) {
    // Positive later user boundary, not just a new assistant branch or an
    // ambiguous renderer artifact, is sufficient to relinquish remote ownership.
    const later = observed[index];
    return later?.role === "user" && later.contentFingerprint
      ? { state: "user_continued", reason: "user_continued" }
      : { state: "unproven", reason: "extra_message" };
  }
  if (snapshot.queuedMessages?.length || snapshot.composers.some(composer => composer.textLength || composer.attachmentNames.length || composer.connectorFingerprints.length))
    return { state: "unproven", reason: "composer_nonempty" };
  const cardCount = Math.max(snapshot.approval?.cardCount ?? 0,
    (snapshot.approvalCards ?? []).reduce((sum, card) => sum + card.cardCount, 0));
  if (lastWaitingApproval ? cardCount !== 1 : cardCount > 0) return { state: "unproven", reason: "approval_present" };
  return { state: "owned" };
}

export function inspectChatGptConversation(record: ArchivedDelegationTranscript, snapshot: ChatGptSurfaceSnapshot,
  accountFingerprint: string): "owned" | "user_continued" | "unproven" {
  return inspectChatGptConversationDetail(record, snapshot, accountFingerprint).state;
}
