import { createBrowserSurfaceCapability } from "@tela/browser-host";
import type { ComposerDraftStore, ComposerDraftRecord, ComposerDraftRecoveryScope } from "@tela/browser-host";
import type { ChatGptApprovalCardObservation, ChatGptApprovalAutomationMode } from "./approval-policy";

import type { ExistingDraftSummary } from "@tela/web-delegation-core";

// Keep the ChatGPT surface exports as aliases of the common draft contract.
export {
  EXISTING_DRAFT_PREVIEW_MAX_CHARS as CHATGPT_EXISTING_DRAFT_PREVIEW_MAX_CHARS,
  ExistingDraftError as ChatGptExistingDraftError,
  isExistingDraftError as isChatGptExistingDraftError,
  summarizeExistingDraft,
  type ExistingDraftSummary as ChatGptExistingDraftSummary,
} from "@tela/web-delegation-core";

export interface ChatGptComposerObservation {
  readonly key: string;
  readonly visible: boolean;
  readonly editable: boolean;
  readonly ownedByChatGptForm: boolean;
  readonly textLength: number;
  readonly textFingerprint?: string;
  /** SHA-256/base64url identities of currently selected ChatGPT connector pills. */
  readonly connectorFingerprints: readonly string[];
  /** Visible filenames from the product-owned composer attachment surface only. */
  readonly attachmentNames: readonly string[];
}

export interface ChatGptSendObservation {
  readonly key: string;
  readonly composerKey: string;
  readonly visible: boolean;
  readonly enabled: boolean;
  readonly semantic: "send" | "queue";
}

export interface ChatGptQueuedMessageObservation {
  readonly key: string;
  readonly textLength: number;
  readonly textFingerprint?: string;
  readonly presentationFingerprint?: string;
  readonly spacedFingerprint?: string;
}

export interface ChatGptSteeringControlProbe {
  readonly formButtonCount: number;
  readonly visibleButtonCount: number;
  readonly enabledButtonCount: number;
  readonly stopVisible: boolean;
  readonly sendCount: number;
  readonly queueCount: number;
  readonly disabledSendOrQueueCount: number;
}

export type ChatGptAssistantPhase =
  | "thinking"
  | "tool-wait"
  | "streaming"
  | "complete"
  | "failed";

export interface ChatGptTurnObservation {
  readonly key: string;
  readonly role: "user" | "assistant";
  readonly parentUserTurnKey?: string;
  /** Adapter-proven unique logical turn in the same renderer document; never a position guess. */
  readonly lineageAnchor?: string;
  /** Author payload only, never whole-bubble innerText; absent means proof unavailable. */
  readonly contentFingerprint?: string;
  /** Full-body presentation variants, hashed before leaving the DOM adapter. */
  readonly presentationFingerprints?: readonly string[];
  readonly spacedFingerprints?: readonly string[];
  /** Normalized complete literal author body; connector proof only. */
  readonly connectorBodyFingerprint?: string;
  readonly authorBodyDiagnostic?: import("./author-diagnostics").AuthorBodyDiagnostic;
  /** A user-owned body contains actual rich Markdown elements, not a plain wrapper. */
  readonly richPresentation?: true;
  /** Bounded unequal-chain endpoints; alternatives only, never standalone author proof. */
  readonly candidateFingerprints?: readonly string[];
  readonly userPayloadReason?: string;
  /** Content-free adapter witness, count saturated at 65; never acceptance authority. */
  readonly userPayloadProbe?: Readonly<Record<string, number | boolean>>;
  readonly userPayloadStructure?: { readonly rootCount: number; readonly nestedRoots?: boolean; readonly equivalentRoots?: boolean; readonly outerLength?: number; readonly innerLength?: number };
  /** Delivered answer serialization, including presentation-hidden author text; excludes DOM attributes. */
  readonly bodyProof?: { readonly version: 1; readonly digest?: string; readonly reason?: string };
  /** Opt-in bounded diagnostic witness; never authority or public progress. */
  readonly privateBodyEvidence?: { readonly chunks: readonly string[]; readonly complete: boolean };
  /** Content-free DOM extraction witness; diagnostic only, never turn or answer authority. */
  readonly bodyStructure?: {
    readonly source: "markdown_message" | "assistant_markdown" | "role_fallback";
    readonly rootFingerprint?: string;
    readonly blockFingerprint?: string;
    readonly rootCandidateCount: number;
    readonly visibleRootCount: number;
    readonly selectedRootIndex: number;
    readonly selectedRootVisible: boolean;
    readonly blockCount: number;
    readonly visibleBlockCount: number;
    readonly semanticPartCount?: number;
  };
  /** Trimmed literal owned-body text before Markdown conversion; protocol equality only. */
  readonly plainBodyFingerprint?: string;
  /** Literal DOM text without layout-derived line breaks; machine-readable consumers require it. */
  readonly plainBodyText?: string;
  readonly phase?: ChatGptAssistantPhase;
  /** Observed owned body, possibly partial; only phase/lineage authorize final delivery. */
  readonly text?: string;
  readonly failureDetail?: string;
  readonly failureCode?: "context_limit";
  /** Publicly rendered progress only; hidden/expanded internal reasoning is never read. */
  readonly publicProgress?: readonly string[];
  /** Content-free presentation diagnosis; never turn identity or completion authority. */
  readonly progressProbe?: { readonly titleCount: number; readonly descriptionCount: number; readonly unmappedVisibleProsePresent?: boolean; readonly stopVisible?: boolean; readonly answerBodyAnimated?: boolean; readonly streamingActive?: boolean };
  /** Diagnostic only: exact structural inputs to this group's completion predicate. */
  readonly completionProbe?: { readonly bodyPresent: boolean; readonly candidateCount: number;
    readonly visibleCandidateCount: number; readonly eligibleCandidateCount: number;
    readonly visibleEligibleCount: number; readonly nestedGroupCount: number; readonly insideKeyedGroup: boolean };
}

export interface ChatGptContextLimitObservation {
  readonly observed: boolean;
  readonly composerUnavailable: boolean;
  readonly errorRegionPresent: boolean;
  readonly newChatActionPresent: boolean;
  readonly detail?: string;
}

export interface ChatGptStandaloneErrorObservation {
  readonly observed: boolean;
  readonly detail: string;
  readonly retryVisible: boolean;
}

export interface ChatGptSurfaceSnapshot {
  readonly revision: string;
  /** Comparison results only, scoped to an unresolved Stop. Never ownership evidence. */
  readonly stopLineageProbe?: Readonly<Record<string, boolean>>;
  /** A transient exact author paired with this still-mounted canonical assistant, for Stop only. */
  readonly canonicalStopPair?: {
    readonly canonicalObservedAt: number | null;
    readonly matchedAt: number | null;
  };
  /** Structural approval state; no card text or tool arguments cross this boundary. */
  readonly approval?: ChatGptApprovalCardObservation & {
    readonly revisionFingerprint: string;
    /** Disposable card identity and trusted input receipt; neither proves approval acceptance. */
    readonly cardFingerprint?: string;
    readonly inputReceived?: boolean;
  };
  /** Independently identified visible cards, in renderer order. */
  readonly approvalCards?: readonly NonNullable<ChatGptSurfaceSnapshot["approval"]>[];
  /** Last prepared trusted input, independent of the card's continued presence. Not approval authority. */
  readonly approvalInputReceipt?: { readonly cardFingerprint: string; readonly revisionFingerprint: string };
  readonly url: string;
  readonly composers: readonly ChatGptComposerObservation[];
  readonly sendControls: readonly ChatGptSendObservation[];
  readonly queuedMessages?: readonly ChatGptQueuedMessageObservation[];
  readonly steeringControlProbe?: ChatGptSteeringControlProbe;
  readonly turns: readonly ChatGptTurnObservation[];
  readonly contextLimit?: ChatGptContextLimitObservation;
  /** Separate non-authored error card below the latest turn and above the composer. */
  readonly standaloneError?: ChatGptStandaloneErrorObservation;
  /** Explicit saved-conversation not-found notice outside authored content. */
  readonly conversationUnavailable?: true;
  /** Canonical conversation id explicitly named by a visible non-authored unavailable notice. */
  readonly unavailableConversationId?: string;
}

/**
 * The ChatGPT integration catalog rendered successfully, but neither the configured direct App nor
 * packaged Plugin was present. Tool-capable callers fail closed rather than submitting an unbound
 * prompt and assuming ChatGPT will route it to the intended connector automatically.
 */
export class ChatGptConnectorCatalogUnavailableError extends Error {
  constructor() {
    super("ChatGPT integration catalog does not expose the configured connector; account availability and changed UI structure could not be distinguished");
    this.name = "ChatGptConnectorCatalogUnavailableError";
  }
}

/**
 * Low-level browser capability owned by the ChatGPT provider adapter. The browser-host package stays
 * product-agnostic; Electron/Playwright implementations only need to supply this capability for a
 * leased ChatGPT surface.
 */
export type ChatGptStopTarget = {
  readonly url: string;
  readonly assistantKey: string;
  readonly userTurnKey: string;
} & (
  | { readonly userFingerprint: string }
  | { readonly lineageAnchor: string; readonly lastUserKey?: string; readonly scopeStillOwned: () => boolean }
);

export interface ChatGptSurfaceDriver {
  observe(signal?: AbortSignal, stopProbeAuthor?: ChatGptTurnObservation, expectedAuthors?: readonly (string | undefined)[]): Promise<ChatGptSurfaceSnapshot>;
  /** Close transient ChatGPT menus/popovers without submitting or altering durable user content. */
  dismissTransientUi(signal?: AbortSignal): Promise<void>;
  /**
   * Optionally handle one visible ChatGPT tool-approval card. The implementation must
   * keep card text/tool arguments inside the renderer and activate only a unique supported choice.
   * Dispatch is not approval receipt. The provider supplies the exact previously observed card proof.
   */
  processApprovalCard?(
    mode: ChatGptApprovalAutomationMode,
    signal?: AbortSignal,
    delayMs?: number,
    expected?: { readonly cardFingerprint: string; readonly revisionFingerprint: string; readonly index?: number },
  ): Promise<{ readonly status: "none"; readonly reason: string }
    | { readonly status: "dispatched"; readonly reason: "allow" | "allow_once" | "allow_conversation";
        readonly cardFingerprint: string; readonly revisionFingerprint?: string }>;
  /** Stop only the exact owned assistant through the provider's public Stop affordance.
   * Absence of generation controls is not proof of successful remote task completion. */
  stopGeneration?(
    expected: ChatGptStopTarget,
    signal?: AbortSignal,
  ): Promise<{ readonly status: "stopped" | "stop_sent" | "unavailable" | "ownership_changed" }>;
  /** Emergency Stop on a still-owned document/route, independent of answer DOM.
   * Caller must prove the exact active lease, accepted send and unchanged input. */
  stopOwnedConversation?(expected: { readonly route: string; readonly operationKey: string;
    readonly scopeStillOwned: () => boolean }, signal?: AbortSignal):
    Promise<{ readonly status: "stopped" | "stop_sent" | "unavailable" | "ownership_changed" }>;
  /**
   * Read-only bounded preview of an existing composer draft when a send is blocked.
   * Never called during routine observation and never emitted to diagnostic logs.
   */
  inspectComposerDraft?(
    composerKey: string,
    maxPreviewChars?: number,
    signal?: AbortSignal,
  ): Promise<ExistingDraftSummary | undefined>;
  replaceComposerText(composerKey: string, text: string, signal?: AbortSignal): Promise<void>;
  clearComposerText(composerKey: string, signal?: AbortSignal, route?: string): Promise<void>;
  appendComposerText(composerKey: string, text: string, signal?: AbortSignal): Promise<void>;
  /** Own any failed selection cleanup; never clear a different conversation. */
  selectConnector(composerKey: string, connectorName: string, signal?: AbortSignal, drafts?: ComposerDraftStore, scopeStillOwned?: () => boolean): Promise<void>;
  /** Recover only a previously recorded, matching Tela-authored composer text on this conversation. */
  clearOwnedComposerDraft?(snapshot: ChatGptSurfaceSnapshot, record: ComposerDraftRecord,
    signal?: AbortSignal): Promise<ChatGptSurfaceSnapshot | undefined>;
  recoverOwnedComposerDraft?(snapshot: ChatGptSurfaceSnapshot, drafts: ComposerDraftStore,
    signal?: AbortSignal, scope?: ComposerDraftRecoveryScope): Promise<ChatGptSurfaceSnapshot | undefined>;
  activateSend(controlKey: string, signal?: AbortSignal, observeFirstPair?: boolean): Promise<void>;
  waitForChange(afterRevision: string, signal?: AbortSignal, stopProbeAuthor?: ChatGptTurnObservation): Promise<ChatGptSurfaceSnapshot>;
}

export const CHATGPT_SURFACE_DRIVER = createBrowserSurfaceCapability<ChatGptSurfaceDriver>(
  "chatgpt-tela.chatgpt.surface-driver.v1",
);
