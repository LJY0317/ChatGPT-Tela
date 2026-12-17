import type { BrowserSurfaceLease } from "@tela/browser-host";
import type { ArchivedDelegationTranscript, ChatGptTurnRecovery } from "@tela/web-delegation-core";
import { WebObservationUnproven, type WebObservationDiagnosticReason } from "@tela/core";
export type ProofState = "proven" | "probable" | "ambiguous";

export type SemanticObservationReason = WebObservationDiagnosticReason;

export type SemanticObservation<T> =
  | { readonly state: "proven"; readonly value: T; readonly evidence: readonly string[] }
  | { readonly state: "probable"; readonly value: T; readonly evidence: readonly string[]; readonly reason?: SemanticObservationReason }
  | { readonly state: "ambiguous"; readonly candidates: readonly T[]; readonly evidence: readonly string[]; readonly reason?: SemanticObservationReason };

export function requireProven<T>(observation: SemanticObservation<T>): T {
  if (observation.state !== "proven") {
    const reason = observation.reason ?? "unknown";
    throw new WebObservationUnproven(reason,
      `consequential action requires proven state; observed ${observation.state}`,
      { state: observation.state, evidenceCount: observation.evidence.length });
  }
  return observation.value;
}

export interface ChatGptCapabilities {
  readonly observed: ReadonlySet<string>;
}

/** Independent Web delegation sends only the author's prompt. */
export interface ChatGptPromptRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly prompt: string;
  readonly useConnector?: true;
  /** Explicit per-call opt-in to clear an existing composer draft before sending. */
  readonly replaceDraft?: boolean;
  readonly onRecoveryProof?: (proof: WebRecoveryProof) => Promise<void>;
  /** Durable witness recorded before activation and updated on observed route changes. */
  readonly onRecoveryCheckpoint?: (checkpoint: ChatGptTurnRecovery) => Promise<void>;
  /** Runs before composer draft settlement, clearing, or text insertion. */
  readonly beforePrepare?: () => Promise<void>;
  readonly beforeSend?: () => Promise<void | (() => Promise<void>)>;
}

export interface ChatGptPromptHandle {
  readonly sessionId: string;
  readonly turnId: string;
  readonly providerTurnId: string;
}

export interface ChatGptSteerRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly instruction: string;
  readonly operationId: string;
  readonly beforeSend?: () => Promise<void | (() => Promise<void>)>;
}

export interface ChatGptSteerResult {
  readonly status: "not_submitted" | "queued" | "accepted" | "unknown";
  readonly error?: string;
}

export interface ChatGptPromptProvider {
  observeCapabilities(surface: BrowserSurfaceLease, signal?: AbortSignal): Promise<SemanticObservation<ChatGptCapabilities>>;
  submitPrompt(surface: BrowserSurfaceLease, request: ChatGptPromptRequest, signal?: AbortSignal): Promise<SemanticObservation<ChatGptPromptHandle>>;
  waitForTurnEvent(surface: BrowserSurfaceLease, turn: ChatGptPromptHandle, signal?: AbortSignal): Promise<SemanticObservation<WebTurnEvent>>;
  inspectApprovalWait?(surface: BrowserSurfaceLease): WebApprovalWaitProjection | undefined;
  /** Read-only author/assistant matching. Never prepares a composer or submits. */
  reconcilePrompt?(surface: BrowserSurfaceLease, request: ChatGptReconcileRequest, signal?: AbortSignal): Promise<ChatGptReconcileResult>;
  steerPrompt?(
    surface: BrowserSurfaceLease,
    turn: ChatGptPromptHandle,
    request: ChatGptSteerRequest,
    signal?: AbortSignal,
  ): Promise<ChatGptSteerResult>;
}

export interface ChatGptReconcileRequest {
  readonly sessionId: string;
  readonly turnId: string;
  readonly recovery: ChatGptTurnRecovery;
  /** Archived-turn recovery must not enter the live generation/approval loop. */
  readonly finalOnly?: boolean;
  /** Complete archived lineage, usable only for read-only final reconciliation. */
  readonly archivedHistory?: ArchivedDelegationTranscript;
}

export type ChatGptReconcileReason = "conversation_missing" | "conversation_mismatch" | "baseline_incomplete"
  | "candidate_missing" | "candidate_multiple" | "fingerprint_mismatch" | "assistant_missing"
  | "assistant_multiple" | "assistant_anchor_mismatch" | "assistant_parent_ambiguous"
  | "archived_history_incomplete" | "archived_author_mismatch" | "archived_answer_mismatch" | "author_payload_ambiguous"
  | "answer_not_complete" | "approval_pending";

export type ChatGptReconcileResult =
  | { readonly state: "adopted"; readonly handle: ChatGptPromptHandle;
      readonly terminal?: Extract<WebTurnEvent, { kind: "completed" | "failed" }> }
  | { readonly state: "unconfirmed"; readonly reason: ChatGptReconcileReason };

export interface WebRecoveryProof {
  readonly conversationId: string;
  readonly questionFingerprint: string;
  readonly presentationFingerprint?: string;
  readonly spacedFingerprint?: string;
  /** Full sent author body, including the proven selected connector name. */
  readonly connectorBodyFingerprint?: string;
  readonly persistedChat: boolean;
}

export type WebTurnEvent =
  | {
      readonly kind: "progress";
      readonly providerTurnId: string;
      readonly summary: string;
    }
  | {
      readonly kind: "continuing";
      readonly providerTurnId: string;
    }
  | {
      readonly kind: "completed";
      readonly providerTurnId: string;
      /** Markdown for user-facing presentation. Never parse it as a protocol payload. */
      readonly answer: string;
      /** Unformatted text from the same proven owned body, when the adapter exposes it. */
      readonly plainAnswer?: string;
      /** The answer is exact, but this document cannot seed another turn. */
      readonly retainedContext?: "unavailable";
      readonly retainedContextReason?: string;
    }
  | {
      readonly kind: "failed";
      readonly providerTurnId: string;
      readonly detail: string;
      readonly failureCode?: "context_limit";
    };

/** Read-only status of an exact provider-owned unresolved approval episode. */
export interface WebApprovalWaitProjection {
  readonly phase: "pending" | "dispatch_sent" | "input_received" | "card_cleared" | "task_progress";
  readonly elapsedMs: number;
  readonly unverifiedDispatchCount: number;
  readonly operationState: "waiting" | "stopping";
  readonly automationPending?: boolean;
}

export * from "./surface";
export * from "./author-payload";
export * from "./account-identity";
export * from "./history-ui";
export * from "./approval-policy";
export * from "./dom-driver";
export * from "./session";
export * from "./semantic-provider";
export * from "./model-picker";
export * from "./web-delegation-adapter";
