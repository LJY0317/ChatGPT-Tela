import { WebAskRefusal } from "@tela/web-delegation-core";
import { diagnosticFingerprint } from "@tela/core";
import { createHash, randomUUID } from "node:crypto";
import {
  BROWSER_MAIN_FRAME_HTTP_STATUS,
  BROWSER_PAGE_AUTOMATION,
  BrowserPointerTargetChangedError, BrowserPageTransitionTimeoutError, observePageTransition, waitForPageTransition, type BrowserPageObserver,
  waitForUiRecheck, waitForDomMutationOrRecheck,
  ComposerDraftStore, clearOwnedTextDraft, normalizeComposerDraftText, type ComposerDraftRecord,
  type BrowserHost,
  type BrowserMemoryFile,
  type BrowserPageAutomation,
  type BrowserSurfaceLease,
} from "@tela/browser-host";
import type {
  ArchivedDelegationTranscript,
  DelegationPendingApproval,
  DelegationHistoryMinimum,
  DelegationSession,
  DelegationTurn,
  ProviderModel,
  SubmitDelegationTurnInput,
  TurnModelObservation,
  WebDelegationProvider,
  WebExecutionMode,
  WebProviderCapabilities,
} from "@tela/web-delegation-core";
import {
  APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS, WEB_ACCEPTANCE_OBSERVATION_TIMEOUT_MS,
  classifyDelegationFailure, compactConversationText, conversationBodyFingerprint,
  DelegationProviderFailureError, ExistingDraftError, hasOwnershipReceipt, hasRemoteCleanupReceipt,
  cleanupAuthors, type ConversationInspection, type UserConversationTurn, isAbandonedApprovalTurn, isExistingDraftError, summarizeExistingDraft, unresolvedDelegationTurn, type ExistingDraftSummary,
} from "@tela/web-delegation-core";
import {
  approveGeminiToolCall,
  geminiApprovalObservation,
  inspectGeminiApprovalDom,
  observeGeminiApprovalCard,
  observeGeminiApprovalProgress,
  type GeminiApprovalDispatch,
  type GeminiApprovalPolicy,
  type GeminiApprovalProgress,
  type GeminiApprovalObservation,
  type GeminiApprovalSnapshot,
} from "./approval";
import { attachGeminiImages } from "./attachments";
import { selectGeminiConnector } from "./connector";
import { describeHistoryEntry, HistoryRenameFence, hasAgentHistoryPrefix, historyConversationFingerprint, historyPrefixState, settleHistoryAnimations, type ObservedHistoryPrefix } from "./history-title";
import { geminiDiagnostic, geminiFailureReason } from "./diagnostics";
import { discoverGeminiModels, GEMINI_HISTORY_LOAD_TIMEOUT_MS, GEMINI_UI_SELECTION_TIMEOUT_MS, selectGeminiEffort, selectGeminiModel } from "./model-discovery";
import {
  clickGeminiSidebarConversation,
  findGeminiHistoryTitleForCleanup,
  mutateGeminiHistory,
  geminiAccountFingerprintFromEmail,
  observeGeminiHistoryPrefix,
  observeGeminiHistoryTitle,
  observeGeminiHistoryTitleProbe,
  observeGeminiSidebarLinkCount,
  readGeminiAccountEmail,
  readableGeminiHistoryTitle,
  waitForGeminiHistoryTitle,
  type GeminiHistoryTitleProbe,
} from "./history-ui";

export const GEMINI_WEB_ENTRYPOINT = "https://gemini.google.com/";

interface GeminiMessage {
  readonly text: string;
  readonly complete: boolean;
  readonly failed: boolean;
  readonly busy: boolean;
  /** Task completion evidence, distinct from the legacy Chat/cleanup observation. */
  readonly taskCompletion?: { readonly marker: boolean; readonly action: boolean; readonly scopedAction: boolean };
}

interface GeminiPageSnapshot {
  readonly url: string;
  readonly conversationId?: string;
  readonly mode?: WebExecutionMode;
  readonly explicitMode?: "chat" | "task";
  readonly explicitModeAmbiguous?: boolean;
  readonly loginRequired: boolean;
  readonly documentHidden?: boolean;
  readonly documentFocused?: boolean;
  readonly composerCount: number;
  /** A visible composer shell (rich-textarea or textbox) whose editor is not yet editable. */
  readonly composerHydrating?: boolean;
  readonly composerEditable: boolean;
  readonly composerFocused: boolean;
  readonly composerText: string;
  readonly modeTransitionEvidence?: Readonly<Record<string, number>>;
  readonly selectedConnectors: readonly string[];
  readonly userMessages: readonly string[];
  /** Read-only DOM body (including hidden/line-clamped text), with message controls excluded. */
  readonly userMessageDetails?: readonly { readonly content: string; readonly collapsed: boolean;
    /** Detached-copy body with the provider's screen-reader heading removed;
     * used only by shifted Task answer reconciliation. */
    readonly recoveryContent?: string;
    readonly elementKey?: string;
    readonly hiddenContents?: readonly string[];
    /** Gemini records a pressed approval choice as a user message of its own. */
    readonly approvalChoice?: boolean;
    readonly textLengths?: readonly number[] }[];
  readonly assistantMessages: readonly GeminiMessage[];
  /** Observed one-to-one author/response order, independent of saved offsets. */
  readonly historyPaired?: boolean;
  readonly activityKey?: string;
  readonly approval: GeminiApprovalSnapshot;
  readonly generating: boolean;
  readonly stopControlCount: number;
  readonly stopControlPoint?: { readonly x: number; readonly y: number };
  readonly nativeSendCount?: number;
  readonly nativeSendPoint?: { readonly x: number; readonly y: number };
  readonly pageError?: string;
  readonly accountEmail?: string;
  readonly accountEvidence?: { readonly account_control_count: number; readonly visible_account_control_count: number; readonly account_candidate_count: number };
  /** Read-only label from the visible model picker trigger; never clicks or opens the menu. */
  readonly selectedModelLabel?: string;
}

interface GeminiModeTarget {
  readonly count: number;
  readonly hiddenCount?: number;
  readonly hit?: boolean;
  readonly point?: { readonly x: number; readonly y: number };
}

interface GeminiComposerFocus {
  readonly count: number;
  readonly focused: boolean;
  readonly text: string;
}

interface GeminiSessionState {
  session: DelegationSession;
  readonly surface: BrowserSurfaceLease;
  readonly page: BrowserPageAutomation;
  readonly controller: AbortController;
  conversationId?: string;
  conversationUrl?: string;
  readonly createdHere: boolean;
  readonly minimumHistory?: DelegationHistoryMinimum;
  renameFence?: HistoryRenameFence;
  closing: boolean;
  readonly turns: Map<string, GeminiTurnState>;
  readonly recoveredDrafts: Map<string, ComposerDraftRecord>;
}

interface GeminiTurnState {
  readonly id: string;
  readonly prompt: string;
  readonly createdAt: string;
  readonly baselineUserCount: number;
  readonly baselineAssistantCount: number;
  readonly selectedConnector?: string;
  readonly modelObservation?: TurnModelObservation;
  steering?: readonly GeminiSteeringCheckpoint[];
  nativeSteering?: { readonly id: string; readonly instruction: string;
    readonly result: Promise<GeminiNativeSteeringResult> };
  nativeSteeringUncertain?: string;
  nativeSteeringSettled?: boolean;
  approvalAttemptedFingerprints?: readonly string[];
  /** Live-only evidence captured at exact Send acceptance, never reconstructed from text. */
  readonly liveLeaseOwned?: true;
  acceptedAuthor?: { readonly elementKey: string; readonly bodyFingerprint: string };
  approvalAttempts?: readonly { readonly elementKey: string; readonly callFingerprint?: string; readonly segment: number }[];
  approvalDispatch?: { readonly fingerprint: string; readonly elementKey?: string; readonly sentAt: number; readonly inFlight?: true };
  approvalBodyFingerprint?: string;
  /** Read from the existing approval observer, never a second DOM recognizer. */
  observedApprovalFingerprint?: string;
  /** Settled without ownership proof since this time; any other observation clears it. */
  unconfirmed?: { readonly reason: TaskCompletionReason; readonly since: number };
  ownershipMismatchState?: "generating" | "settled";
  responseMismatchReported?: boolean;
  taskCompletionEvidence?: string;
  answerProgress?: { chars: number; lastGrowthAt?: string };
  activityKey?: string;
}

export interface GeminiTurnCheckpoint {
  readonly id: string;
  readonly prompt: string;
  readonly createdAt: string;
  readonly baselineUserCount: number;
  readonly baselineAssistantCount: number;
  readonly selectedConnector?: string;
  readonly modelObservation?: TurnModelObservation;
  /** Only Send-confirmed instructions, at their observed author/response offsets. */
  readonly steering?: readonly GeminiSteeringCheckpoint[];
  readonly approvalAttemptedFingerprints?: readonly string[];
  readonly approvalBodyFingerprint?: string;
}

type GeminiPromptCheckpoint = Pick<GeminiTurnCheckpoint, "prompt" | "baselineUserCount" | "baselineAssistantCount" | "selectedConnector">;
type GeminiSteeringCheckpoint = GeminiPromptCheckpoint & { readonly steeringId?: string };
type GeminiNativeSteeringResult = { status: "not_submitted" | "queued" | "accepted" | "unknown"; error?: string };

export function validGeminiSteeringCheckpoints(turn: GeminiTurnCheckpoint): boolean {
  if (turn.steering === undefined) return true; // Older checkpoints carry no steering proof.
  if (!Array.isArray(turn.steering)) return false;
  let previous: GeminiPromptCheckpoint = turn;
  const ids = new Set<string>();
  for (const entry of turn.steering) {
    if (!entry || typeof entry.prompt !== "string" || !entry.prompt.trim()
      || !Number.isSafeInteger(entry.baselineUserCount) || entry.baselineUserCount <= previous.baselineUserCount
      || !Number.isSafeInteger(entry.baselineAssistantCount) || entry.baselineAssistantCount < previous.baselineAssistantCount
      || (entry.selectedConnector !== undefined && (typeof entry.selectedConnector !== "string" || !entry.selectedConnector.trim()))
      || (entry.steeringId !== undefined && (typeof entry.steeringId !== "string" || !entry.steeringId.trim() || ids.has(entry.steeringId)))) return false;
    if (entry.steeringId !== undefined) ids.add(entry.steeringId);
    previous = entry;
  }
  return true;
}

export interface GeminiWebChatProviderOptions {
  readonly browserHost: BrowserHost;
  readonly profileSlot: number;
  readonly profileUserDataDir?: string;
  readonly connectorName?: string;
  /** Pictures for the prompt this runtime was made for; steering brings its own. */
  readonly attachments?: readonly BrowserMemoryFile[];
  readonly approvalPolicy?: GeminiApprovalPolicy;
  readonly model?: string;
  readonly effort?: string;
  readonly entrypoint?: string;
  readonly listTranscripts?: () => readonly ArchivedDelegationTranscript[];
  /** The conversation visibly moved on: new text, a tool step or an approval card. */
  readonly onActivity?: () => void;
}

export interface GeminiSubmitTurnInput extends SubmitDelegationTurnInput {
  readonly model?: string;
  readonly effort?: string;
  readonly requireIdle?: boolean;
  readonly attachments?: readonly BrowserMemoryFile[];
}

/** Read-only Task response controls. A generic copy button inside answer/code,
 * thought, or approval content is not a response completion signal. An
 * external toolbar must be explicitly response-associated and in a region
 * containing just this response, not another turn or the composer. */
export function observeTaskCompletion(node: Element, bodies: readonly Element[], main: Element,
  users: readonly Element[], assistants: readonly Element[], composer: Element | undefined,
  excludedCards: readonly Element[], visible: (element: Element) => boolean): NonNullable<GeminiMessage["taskCompletion"]> {
  const label = (element: Element) => String(element.getAttribute("aria-label") || element.getAttribute("title") || element.textContent || "")
    .normalize("NFKC").replace(/\s+/g, " ").trim();
  const after = (a: Element, b: Element) => !a.contains(b) && !b.contains(a)
    && Boolean(a.compareDocumentPosition(b) & 4); // DOCUMENT_POSITION_FOLLOWING
  const excluded = (element: Element) => !!element.closest('thinking-overlay,.cdk-visually-hidden,[aria-hidden="true"],[hidden],pre,code,code-block,message-content,structured-content-container.model-response-text,nav,aside,[role="dialog"],[role="alertdialog"]')
    || excludedCards.some(card => card.contains(element) || element.contains(card))
    || bodies.some(body => body.contains(element));
  const buttons = (scope: Element) => Array.from(scope.querySelectorAll('button,[role="button"]'))
    .filter(button => visible(button) && !excluded(button)
      && !users.some(user => user.contains(button))
      && !assistants.some(other => other !== node && other.contains(button))
      && !button.closest(':disabled,[aria-disabled="true"],[inert]'));
  const responseLabel = /^(?:copy response|copy answer|share response|share answer|regenerate(?: response| answer)?|thumbs? up|thumbs? down|good response|bad response|응답 복사|답변 복사|응답 공유|답변 공유|다시 생성|좋아요|싫어요)$/i;
  const genericLabel = /^(?:copy|share|복사|공유)$/i;
  const toolbarLabel = /^(?:response actions|answer actions|응답 작업|답변 작업|응답 옵션|답변 옵션)$/i;
  const responseButtons = buttons(node);
  // Gemini Task also renders its response footer as custom elements without
  // a toolbar role. Prove the observed feedback/copy group structurally,
  // without relying on localized button labels or a generic Copy control.
  const groups = Array.from(node.querySelectorAll("message-actions"));
  const group = groups.length === 1 ? groups[0] : undefined;
  const footer = group?.closest(".response-container-footer");
  const container = footer?.closest("response-container");
  const componentAction = !!group && !!footer && !!container && node.contains(container)
    && group.closest("model-response") === node && !excluded(group)
    && bodies.length > 0 && bodies.every(body => body.closest("model-response") === node && after(body, group))
    && ["thumb-up-button", "thumb-down-button", "copy-button"].every(tag => {
      const controls = Array.from(group.querySelectorAll(tag));
      return controls.length === 1 && responseButtons.filter(button =>
        button.closest("message-actions") === group && button.closest("model-response") === node
        && button.closest(tag) === controls[0]).length === 1;
    });
  const action = componentAction || responseButtons.some(button => {
    if (responseLabel.test(label(button))) return true;
    const toolbar = button.closest('[role="toolbar"]');
    return genericLabel.test(label(button)) && bodies.length > 0 && bodies.every(body => after(body, button))
      && (button.parentElement === node || (!!toolbar && node.contains(toolbar) && toolbarLabel.test(label(toolbar))));
  });
  let scopedAction = false;
  for (let scope = node.parentElement; scope && scope !== main && scope !== node.ownerDocument.body; scope = scope.parentElement) {
    if (users.some(user => scope!.contains(user)) || assistants.some(other => other !== node && scope!.contains(other))
      || (composer && scope.contains(composer))
      || Array.from(scope.querySelectorAll('user-query,model-response,[data-message-author-role="user"],[data-message-author-role="assistant"]'))
        .some(message => !node.contains(message))) break;
    const toolbars = Array.from(scope.querySelectorAll('[role="toolbar"]')).filter(toolbar =>
      !node.contains(toolbar) && after(node, toolbar) && visible(toolbar) && !excluded(toolbar)
      && (toolbarLabel.test(label(toolbar))
        || (!!node.id && toolbar.getAttribute("aria-controls") === node.id
          && Array.from(node.ownerDocument.querySelectorAll('[id]')).filter(element => element.id === node.id).length === 1)));
    if (toolbars.length > 0) {
      scopedAction = toolbars.length === 1 && buttons(toolbars[0]!).some(button =>
        responseLabel.test(label(button)) || genericLabel.test(label(button)));
      break;
    }
  }
  const marker = node.getAttribute("aria-busy") === "false"
    || /^(complete|completed|done)$/i.test(node.getAttribute("data-state") || node.getAttribute("data-status") || "");
  return { marker, action, scopedAction };
}

/** The caller supplies the detached user-query copy after removing buttons.
 * Do not remove arbitrary hidden text or alter the regular author evidence. */
export function shiftedTaskAuthorContent(copy: Element): string | undefined {
  const headings = Array.from(copy.querySelectorAll("h5.cdk-visually-hidden.screen-reader-user-query-label"));
  const heading = headings.length === 1 ? headings[0] : undefined;
  const query = heading?.parentElement;
  if (!heading || !query?.matches("div.query-text")
    || !Array.from(query.children).some(child => child.matches("p.query-text-line"))) return undefined;
  heading.remove();
  return copy.textContent || "";
}

/** Read-only label of the unique visible model picker button, matching
 * model-discovery's trigger selector without clicking or opening any menu. */
function readGeminiSelectedModelLabel(composer: Element | undefined): string | undefined {
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  const normalize = (value: string | null | undefined) => String(value ?? "")
    .normalize("NFKC").replace(/\s+/g, " ").trim();
  const buttons = Array.from(document.querySelectorAll(
    'button[aria-haspopup="menu"], button[aria-haspopup="listbox"], button[aria-haspopup="true"], [role="button"][aria-haspopup], [data-test-id="bard-mode-menu-button"]',
  )).filter(visible);
  const explicit = buttons.filter(button => button.getAttribute("data-test-id") === "bard-mode-menu-button");
  const labelled = explicit.length > 0 ? explicit : buttons.filter(button => /model|모델|mode|모드/i.test(
    normalize(button.getAttribute("aria-label") || button.getAttribute("title") || button.textContent),
  ));
  const composerRect = composer?.getBoundingClientRect();
  const nearby = composerRect ? buttons.filter(button => {
    const rect = button.getBoundingClientRect();
    return Math.abs(rect.top - composerRect.top) <= Math.max(160, window.innerHeight * 0.35)
      && rect.bottom >= composerRect.top - 100;
  }) : [];
  const candidates = labelled.length === 1 ? labelled : labelled.length > 1 ? [] : nearby;
  const target = candidates.length === 1 ? candidates[0] : undefined;
  if (!target) return undefined;
  const clone = target.cloneNode(true) as Element;
  clone.querySelectorAll("mat-icon, [aria-hidden='true'], [role='menu'], [role='listbox']").forEach(node => node.remove());
  const label = normalize(clone.textContent) || normalize(target.getAttribute("aria-label")) || normalize(target.getAttribute("title"));
  return label ? label.slice(0, 512) : undefined;
}

function observeGeminiPage(expectedMode: WebExecutionMode | undefined, inspectApproval: typeof inspectGeminiApprovalDom,
  readAccountEmail: typeof readGeminiAccountEmail, taskCompletion: typeof observeTaskCompletion,
  recoveryAuthorContent: typeof shiftedTaskAuthorContent,
  readSelectedModelLabel: typeof readGeminiSelectedModelLabel,
  collectTaskCompletion = false): GeminiPageSnapshot {
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  const normalize = (value: string | null | undefined) => String(value ?? "")
    .normalize("NFKC").replace(/\s+/g, " ").trim();
  const richCandidates = Array.from(document.querySelectorAll('rich-textarea [contenteditable="true"]')).filter(visible);
  const composerCandidates = richCandidates.length > 0
    ? richCandidates
    : Array.from(document.querySelectorAll('textarea, [role="textbox"][contenteditable="true"]')).filter(visible);
  const composers = composerCandidates.filter(candidate =>
    !composerCandidates.some(other => other !== candidate && other.contains(candidate)));
  const composer = composers.length === 1 ? composers[0] : undefined;
  const connectorSelector = [
    "[data-connector-id]", "[data-connector-name]", "[data-mcp-server-name]",
    '[data-id^="plugin:"][data-keyword]', "[app-mention-display-name]", '[contenteditable="false"]',
  ].join(", ");
  const isMentionStrong = (el: Element) => el.tagName === "STRONG" && /^@\S/.test(String(el.textContent ?? "").replace(/\p{Cf}/gu, "").trim());
  const chipCandidates = composer
    ? Array.from(composer.querySelectorAll(connectorSelector + ", strong"))
      .filter(el => visible(el) && (el.tagName !== "STRONG" || isMentionStrong(el)))
    : [];
  const chips = chipCandidates.filter(el => !chipCandidates.some(parent => parent !== el && parent.contains(el)));
  const selectedConnectors = chips.map(chip => chip.getAttribute("data-connector-name")
    || chip.getAttribute("data-mcp-server-name") || chip.getAttribute("data-keyword")
    || chip.getAttribute("app-mention-display-name") || chip.textContent || "")
    .map(value => normalize(String(value ?? "").replace(/\p{Cf}/gu, "")).replace(/^@/, "").trim()).filter(Boolean);
  let composerText = "";
  if (composer) {
    if (composer instanceof HTMLTextAreaElement) composerText = composer.value;
    else {
      const clone = composer.cloneNode(true) as HTMLElement;
      for (const chip of Array.from(clone.querySelectorAll(connectorSelector + ", strong"))) {
        if (chip.tagName !== "STRONG" || isMentionStrong(chip)) chip.remove();
      }
      let value = "";
      const readNode = (node: Node) => {
        if (node instanceof HTMLElement && node.tagName === "BR") {
          const parent = node.parentElement;
          const isBlockPlaceholder = Boolean(parent && /^(P|DIV)$/.test(parent.tagName) && node === parent.lastChild);
          if (!isBlockPlaceholder) value += "\n";
          return;
        }
        if (node.childNodes.length > 0) {
          for (const child of Array.from(node.childNodes)) readNode(child);
        } else {
          value += node.textContent || "";
        }
      };
      let previousBlock = false;
      let hasPrevious = false;
      for (const child of Array.from(clone.childNodes)) {
        const block = child instanceof HTMLElement && /^(P|DIV)$/.test(child.tagName);
        if (hasPrevious && (block || previousBlock)) value += "\n";
        readNode(child);
        previousBlock = block;
        hasPrevious = true;
      }
      const rawText = value.replace(/\r\n?/g, "\n");
      composerText = (clone.textContent === "" && /^\s*$/.test(rawText))
        || (selectedConnectors.length > 0 && /^\s*$/.test(rawText))
        ? "" : rawText;
    }
  }
  const modeButtons = Array.from(document.querySelectorAll("button, [role='button']")).filter(visible).map(button => {
    const label = normalize(button.getAttribute("aria-label") || button.textContent).toLowerCase();
    const mode = /^(chat|채팅)$/.test(label) ? "chat" : /^(task|태스크)$/.test(label) ? "task" : undefined;
    const selected = button.getAttribute("aria-pressed") === "true"
      || button.getAttribute("aria-selected") === "true"
      || button.getAttribute("aria-current") === "true"
      || button.getAttribute("data-state") === "on"
      || button.getAttribute("data-selected") === "true";
    return { mode, selected, labelLength: label.length };
  });
  const selectedModeButtons = modeButtons.filter(item => item.mode && item.selected);
  const selectedModes = new Set(selectedModeButtons.map(item => item.mode));
  const activeMode = selectedModes.size === 1 ? selectedModeButtons[0]?.mode : undefined;
  const routeUrl = new URL(location.href);
  const routeMode: WebExecutionMode | undefined = /^\/task(?:\/|$)/.test(routeUrl.pathname)
    ? "task"
    : /^\/app\/[^/]+/.test(routeUrl.pathname)
      ? "chat"
      : undefined;
  const selectedMode: WebExecutionMode | undefined = activeMode === "chat" || activeMode === "task"
    ? activeMode
    : selectedModes.size > 1 ? undefined : routeMode;
  const composerEditable = Boolean(composer && (composer instanceof HTMLTextAreaElement
    ? !composer.disabled && !composer.readOnly
    : composer.getAttribute("contenteditable") !== "false" && composer.getAttribute("aria-disabled") !== "true"));
  // Only collect structural counts during an unverified mode transition. Broad
  // candidates are evidence, not permission to type into a different element.
  let modeTransitionEvidence: GeminiPageSnapshot["modeTransitionEvidence"];
  if (!composer || expectedMode && (!composerEditable || selectedMode !== expectedMode)) {
    const candidates = Array.from(document.querySelectorAll('textarea, [role="textbox"], [contenteditable]'));
    const visibleCandidates = candidates.filter(visible);
    const selectedButtons = modeButtons.filter(item => item.selected);
    const selectedTabs = Array.from(document.querySelectorAll('[role="tab"][aria-selected="true"]')).filter(visible);
    modeTransitionEvidence = {
      route_class: routeMode === "task" ? 1 : routeMode === "chat" ? 2 : routeUrl.pathname === "/app" || routeUrl.pathname === "/app/" ? 3 : 0,
      // Fixed codes only: 0 is other; 1 is root; never emit the segment itself.
      route_segment_class: ["", "app", "task", "tasks", "apps", "settings", "extensions", "gems"].indexOf(routeUrl.pathname.split("/")[1] ?? "") + 1,
      rich_textarea_count: document.querySelectorAll("rich-textarea").length,
      dialog_count: Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).filter(visible).length,
      composer_candidate_count: visibleCandidates.length,
      composer_candidate_hidden_count: candidates.length - visibleCandidates.length,
      composer_candidate_textarea_count: visibleCandidates.filter(el => el instanceof HTMLTextAreaElement).length,
      composer_candidate_textbox_count: visibleCandidates.filter(el => el.getAttribute("role") === "textbox").length,
      composer_candidate_editable_count: visibleCandidates.filter(el => el.isContentEditable).length,
      composer_candidate_plaintext_count: visibleCandidates.filter(el => el.getAttribute("contenteditable") === "plaintext-only").length,
      mode_button_selected_count: selectedButtons.length,
      mode_button_recognized_count: selectedModeButtons.length,
      mode_button_selected_label_max_chars: selectedButtons.reduce((max, item) => Math.max(max, item.labelLength), 0),
      mode_tab_selected_count: selectedTabs.length,
      mode_tab_selected_label_max_chars: selectedTabs.reduce((max, el) => Math.max(max, normalize(el.getAttribute("aria-label") || el.textContent).length), 0),
    };
  }
  const main = document.querySelector("main") || document.body;
  const { snapshot: approval, excludedCards, promptToolName, isApprovalChoice, elementKey } = inspectApproval();
  const userNodes = Array.from(main.querySelectorAll('user-query, [data-message-author-role="user"]')).filter(visible);
  const userElements = [...new Set(userNodes.map(node => node.closest("user-query") || node))];
  const userTurns = userElements.map(node => {
    const controls = Array.from(node.querySelectorAll('button, [role="button"]'));
    // Prefer the existing DOM's complete body over its collapsed rendered text.
    // A line-clamped message can retain the complete text in hidden DOM nodes.
    // A "show more" control may instead accompany a genuinely truncated body.
    const collapsed = controls.some(control => control.getAttribute("aria-expanded") === "false"
      || /^(?:show more|read more|more|더보기|펼치기)(?:\s*[.…]*)?$/i.test(
        normalize(control.getAttribute("aria-label") || control.textContent)));
    const hiddenContents = Array.from(node.querySelectorAll('[hidden], [aria-hidden="true"]'))
      .map(element => element.textContent || "").filter(Boolean);
    const copy = node.cloneNode(true) as Element;
    for (const control of Array.from(copy.querySelectorAll('button, [role="button"]'))) control.remove();
    const texts: string[] = [];
    const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = normalize(walker.currentNode.textContent);
      if (text) texts.push(text);
    }
    const content = copy.textContent || "";
    const recoveryContent = recoveryAuthorContent(copy);
    return {
      elementKey: elementKey(node),
      texts,
      text: node instanceof HTMLElement ? node.innerText || node.textContent || "" : node.textContent || "",
      content,
      ...(recoveryContent !== undefined ? { recoveryContent } : {}),
      collapsed,
      hiddenContents,
    };
  });
  const users = userTurns.map(turn => turn.text);
  // Besides its body, a user message has a screen-reader heading in the page's
  // language, which may also repeat the body: "You said Always allow".
  const heading = userTurns[0]?.texts[0] ?? "";
  const isChoiceMessage = (texts: readonly string[]) => {
    const body = texts.at(-1) ?? "";
    return isApprovalChoice(body) && texts.every(text => text === heading
      || (text.endsWith(body) && heading.startsWith(text.slice(0, -body.length).trim())));
  };
  const inApprovalCard = (element: Element) => excludedCards.some(card => card.contains(element));
  const assistantNodes = Array.from(main.querySelectorAll('model-response, [data-message-author-role="assistant"]')).filter(visible);
  const assistantElements = [...new Set(assistantNodes.map(node => node.closest("model-response") || node))];
  const assistants = assistantElements.map(node => {
    // Gemini's presented response contains a separate thinking-overlay beside
    // its final structured-content-container. Both can hold message-content;
    // selecting *all* descendants merges draft/thought text into the answer.
    // An open dialog marks the whole app aria-hidden; only a mark inside this
    // response says something about its content.
    const inFinalAnswer = (element: Element) => {
      const hidden = element.closest('thinking-overlay, .cdk-visually-hidden, [aria-hidden="true"]');
      return !inApprovalCard(element) && !(hidden && node.contains(hidden));
    };
    const finalContainers = Array.from(node.querySelectorAll('structured-content-container.model-response-text'))
      .filter(visible).filter(inFinalAnswer);
    const candidates = finalContainers.length ? finalContainers
      : Array.from(node.querySelectorAll('message-content')).filter(visible).filter(inFinalAnswer);
    const bodies = candidates.filter(element => !candidates.some(other => other !== element && other.contains(element)));
    // Walk the *live* semantic HTML, not innerText/textContent: flattened table
    // cells and list items have no reliable Markdown separators. This is read
    // only and never changes the page or its mutation observers.
    const excluded = (element: Element): boolean => {
      if (inApprovalCard(element) || promptToolName(element.textContent ?? "")) return true;
      if (element.matches('thinking-overlay, .cdk-visually-hidden, [aria-hidden="true"], [hidden], button, [role="button"]')) return true;
      const style = getComputedStyle(element);
      return style.display === 'none' || style.visibility === 'hidden';
    };
    const children = (element: Element): string => Array.from(element.childNodes).map(read).join('');
    const normalizeBlocks = (value: string): string => value.replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n').trim();
    const list = (element: Element, level = 0): string => {
      const items = Array.from(element.children).filter(child => child.tagName === 'LI' && !excluded(child));
      const start = Number(element.getAttribute('start') || 1);
      return items.map((item, index) => {
        const nested = Array.from(item.children).filter(child => child.tagName === 'UL' || child.tagName === 'OL');
        const label = element.tagName === 'OL' ? `${start + index}.` : '-';
        const body = Array.from(item.childNodes).filter(child => !nested.includes(child as Element))
          .map(read).join('').replace(/\s*\n+\s*/g, ' ').trim();
        const detail = nested.filter(child => !excluded(child)).map(child => list(child, level + 1)).filter(Boolean);
        return `${'  '.repeat(level)}${label} ${body}${detail.length ? '\n' + detail.join('\n') : ''}`;
      }).join('\n');
    };
    const table = (element: Element): string => {
      const rows = Array.from(element.querySelectorAll('tr')).filter(row => row.closest('table') === element && !excluded(row));
      const parsed = rows.map(row => Array.from(row.children).filter(cell =>
        (cell.tagName === 'TH' || cell.tagName === 'TD') && !excluded(cell))
        .map(cell => normalizeBlocks(children(cell)).replace(/\s*\n+\s*/g, '<br>').replace(/\|/g, '\\|')));
      if (!parsed.length || !parsed[0]?.length) return '';
      const width = Math.max(...parsed.map(cells => cells.length));
      const rowText = (cells: string[]) => '| ' + Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ') + ' |';
      return [rowText(parsed[0]!), rowText(Array.from({ length: width }, () => '---')),
        ...parsed.slice(1).map(rowText)].join('\n');
    };
    function read(part: Node): string {
      if (part.nodeType === Node.TEXT_NODE) return part.textContent ?? '';
      if (!(part instanceof Element) || excluded(part)) return '';
      const tag = part.tagName;
      if (tag === 'BR') return '\n';
      if (tag === 'TABLE') return '\n\n' + table(part) + '\n\n';
      if (tag === 'UL' || tag === 'OL') return '\n\n' + list(part) + '\n\n';
      if (/^H[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + children(part).trim() + '\n\n';
      if (tag === 'PRE') {
        const value = children(part).trimEnd();
        const fence = value.includes('```') ? '````' : '```';
        return '\n\n' + fence + '\n' + value + '\n' + fence + '\n\n';
      }
      if (tag === 'P' || tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'BLOCKQUOTE') {
        return '\n\n' + children(part) + '\n\n';
      }
      return children(part);
    }
    const text = bodies.length ? bodies.map(body => normalizeBlocks(read(body))).filter(Boolean).join('\n\n')
      : node.querySelector('thinking-overlay') ? '' : normalizeBlocks(read(node));
    const buttons = Array.from(node.querySelectorAll("button, [role='button']")).filter(visible).filter(button => !inApprovalCard(button));
    const hasResponseActions = buttons.some(button => /copy|share|regenerate|thumb|복사|공유|다시 생성|좋아요|싫어요/i.test(
      (button.getAttribute("aria-label") || "") + " " + (button.getAttribute("title") || "") + " " + (button.textContent || "")
    ));
    const busy = node.getAttribute("aria-busy") === "true" || node.getAttribute("data-state") === "loading";
    const complete = node.getAttribute("aria-busy") === "false"
      || /^(complete|completed|done)$/i.test(node.getAttribute("data-state") || node.getAttribute("data-status") || "")
      || hasResponseActions;
    const alert = Array.from(node.querySelectorAll('[role="alert"]')).filter(visible).find(element => !inApprovalCard(element));
    const failed = Boolean(alert && /error|failed|try again|something went wrong|오류|실패|문제가 발생/i.test(
      alert.innerText || alert.textContent || ""
    ));
    return { text, complete, failed, busy,
      ...(collectTaskCompletion ? { taskCompletion: taskCompletion(node, bodies, main, userElements, assistantElements, composer, excludedCards, visible) } : {}) };
  });
  const precedes = (a: Element, b: Element) => !a.contains(b) && !b.contains(a)
    && Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const historyPaired = userElements.length === assistantElements.length
    && userElements.every((user, index) => precedes(user, assistantElements[index]!)
      && (!userElements[index + 1] || precedes(assistantElements[index]!, userElements[index + 1]!)))
    && [...userElements, ...assistantElements].every(node => !node.closest('nav,aside,[role="dialog"],[role="alertdialog"]')
      && !composer?.contains(node));
  const stopButtons = Array.from(main.querySelectorAll("button, [role='button']")).filter(visible).filter(button =>
    /stop generating|stop response|생성 중지|응답 중지/i.test(
      (button.getAttribute("aria-label") || "") + " " + (button.getAttribute("title") || "") + " " + (button.textContent || "")
    ));
  const stopButton = stopButtons.length === 1 ? stopButtons[0] : undefined;
  const stopRect = stopButton?.getBoundingClientRect();
  const stopControlPoint = stopRect && [stopRect.left, stopRect.top, stopRect.width, stopRect.height].every(Number.isFinite)
    && stopRect.width > 0 && stopRect.height > 0
    ? { x: stopRect.left + stopRect.width / 2, y: stopRect.top + stopRect.height / 2 }
    : undefined;
  const generating = stopButtons.length > 0 || assistants.some(message => message.busy);
  // A native Send must belong to the current composer, not a message, card,
  // dialog or the Stop control. Do not infer a queue from an editable textbox.
  let nativeSendCount = 0;
  let nativeSendPoint: GeminiPageSnapshot["nativeSendPoint"];
  if (generating && composer && composerText && !Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"]')).some(visible)) {
    let scope = composer.parentElement;
    while (scope?.parentElement && scope.parentElement !== document.body
      && ![...userNodes, ...assistantNodes].some(node => scope!.parentElement!.contains(node))) {
      scope = scope.parentElement;
    }
    const buttons = Array.from(scope?.querySelectorAll("button, [role='button']") ?? []).filter(visible)
      .filter(button => !inApprovalCard(button));
    const label = (button: HTMLElement) => normalize(button.getAttribute("aria-label") || button.getAttribute("title") || button.textContent);
    const candidates = buttons.filter(button => !stopButtons.includes(button)
      && /^(?:send(?: message| prompt)?|(?:(?:메시지|프롬프트) )?(?:보내기|전송))$/i.test(label(button)));
    nativeSendCount = candidates.length;
    const button = candidates.length === 1 ? candidates[0] : undefined;
    if (button && !button.matches(":disabled") && !button.closest('[disabled], [aria-disabled="true"], [inert], [aria-hidden="true"]')) {
      const rect = button.getBoundingClientRect();
      const point = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      const hit = document.elementFromPoint(point.x, point.y);
      if (hit && button.contains(hit)) nativeSendPoint = point;
    }
  }
  const url = new URL(location.href);
  const routeMatch = url.pathname.match(/^\/(?:app|task)\/([^/]+)/);
  const conversationId = routeMatch?.[1] ? decodeURIComponent(routeMatch[1])
    : url.searchParams.get("conversationId") || undefined;
  const signInVisible = composers.length === 0 && Array.from(document.querySelectorAll("button, a")).filter(visible).some(element =>
    /^(sign in|log in|로그인)$/i.test(normalize(element.getAttribute("aria-label") || element.textContent)));
  const loginRequired = url.hostname === "accounts.google.com"
    || (composers.length === 0 && Array.from(document.querySelectorAll('input[type="email"], input[name="identifier"]')).some(visible))
    || signInVisible;
  const pageAlert = Array.from(main.querySelectorAll('[role="alert"]')).filter(visible).find(element => !inApprovalCard(element));
  const pageAlertText = pageAlert?.innerText || pageAlert?.textContent || "";
  const notFound = /\b404\b|page not found|requested URL .*not found|페이지를 찾을 수 없|요청하신 URL을 서버에서 찾을 수 없/i;
  // With a composer on the page, only Google's own error-page title counts:
  // a conversation title or body may legitimately mention "404".
  const missingPage = !loginRequired && (composers.length === 0
    ? notFound.test(document.title + " " + (document.body?.innerText ?? ""))
    : /^Error 404 \(Not Found\)/i.test(document.title.trim()));
  const pageError = missingPage ? "Gemini page not found (404)" :
    /error|failed|try again|something went wrong|quota|rate limit|permission|forbidden|429|403|오류|실패|문제가 발생|할당량|한도|권한/i.test(pageAlertText)
    ? pageAlertText.replace(/\s+/g, " ").trim().slice(0, 512) : undefined;
  let accountEvidence: GeminiPageSnapshot["accountEvidence"];
  const selectedModelLabel = readSelectedModelLabel(composer);
  const accountEmail = readAccountEmail(evidence => { accountEvidence = evidence; });
  return {
    url: url.href,
    ...(conversationId ? { conversationId } : {}),
    ...(selectedMode ? { mode: selectedMode } : {}),
    ...(activeMode === "chat" || activeMode === "task" ? { explicitMode: activeMode } : {}),
    ...(selectedModes.size > 1 ? { explicitModeAmbiguous: true } : {}),
    loginRequired,
    documentHidden: document.visibilityState === "hidden",
    documentFocused: document.hasFocus(),
    composerCount: composers.length,
    composerEditable,
    ...(composers.length === 0 && Array.from(document.querySelectorAll('rich-textarea, textarea, [role="textbox"]')).some(visible)
      ? { composerHydrating: true } : {}),
    ...(modeTransitionEvidence ? { modeTransitionEvidence } : {}),
    composerFocused: Boolean(composer && (composer === document.activeElement || composer.contains(document.activeElement))),
    composerText,
    selectedConnectors,
    userMessages: users,
    userMessageDetails: userTurns.map(({ content, recoveryContent, collapsed, hiddenContents, texts, elementKey }) => ({
      elementKey, content, ...(recoveryContent !== undefined ? { recoveryContent } : {}),
      collapsed, hiddenContents, approvalChoice: isChoiceMessage(texts), textLengths: texts.slice(0, 8).map(text => text.length),
    })),
    assistantMessages: assistants,
    // Includes thoughts and tool steps. Digits are left out so a running clock is not progress.
    activityKey: [userElements.length, assistantElements.length, excludedCards.length,
      (assistantElements.at(-1)?.textContent ?? "").replace(/[\d\s]+/g, "").split("")
        .reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) | 0, 7)].join(":"),
    historyPaired,
    approval,
    generating,
    stopControlCount: stopButtons.length,
    ...(stopControlPoint ? { stopControlPoint } : {}),
    nativeSendCount,
    ...(nativeSendPoint ? { nativeSendPoint } : {}),
    ...(pageError ? { pageError } : {}),
    ...(accountEmail ? { accountEmail } : {}),
    ...(accountEvidence ? { accountEvidence } : {}),
    ...(selectedModelLabel ? { selectedModelLabel } : {}),
  };
}

export const observeGeminiPageSource = `(expectedMode, collectTaskCompletion) => (${observeGeminiPage.toString()})(expectedMode, ${inspectGeminiApprovalDom.toString()}, ${readGeminiAccountEmail.toString()}, ${observeTaskCompletion.toString()}, ${shiftedTaskAuthorContent.toString()}, ${readGeminiSelectedModelLabel.toString()}, collectTaskCompletion)`;
const observeGeminiTurnPageSource = `function observeGeminiTurnPage(collectTaskCompletion) { return (${observeGeminiPageSource})(undefined, collectTaskCompletion); }`;

function focusGeminiComposer(): GeminiComposerFocus {
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  const richCandidates = Array.from(document.querySelectorAll('rich-textarea [contenteditable="true"]')).filter(visible);
  const candidates = richCandidates.length > 0
    ? richCandidates
    : Array.from(document.querySelectorAll('textarea, [role="textbox"][contenteditable="true"]')).filter(visible);
  const composers = candidates.filter(candidate => !candidates.some(other => other !== candidate && other.contains(candidate)));
  const composer = composers.length === 1 ? composers[0] : undefined;
  if (!composer) return { count: composers.length, focused: false, text: "" };
  const isMentionStrong = (el: Element) => el.tagName === "STRONG" && /^@\S/.test(String(el.textContent ?? "").replace(/\p{Cf}/gu, "").trim());
  const hasChip = Array.from(composer.querySelectorAll(
    '[data-connector-id], [data-connector-name], [data-mcp-server-name], [data-id^="plugin:"][data-keyword], [app-mention-display-name], [contenteditable="false"], strong'
  )).some(el => visible(el) && (el.tagName !== "STRONG" || isMentionStrong(el)));
  if (composer !== document.activeElement && !composer.contains(document.activeElement)) {
    composer.focus();
  }
  const clone = composer.cloneNode(true) as HTMLElement;
  for (const chip of Array.from(clone.querySelectorAll(
    '[data-connector-id], [data-connector-name], [data-mcp-server-name], [data-id^="plugin:"][data-keyword], [app-mention-display-name], [contenteditable="false"], strong'
  ))) {
    if (chip.tagName !== "STRONG" || isMentionStrong(chip)) chip.remove();
  }
  const rawText = composer instanceof HTMLTextAreaElement ? composer.value : clone.innerText || clone.textContent || "";
  const text = !(composer instanceof HTMLTextAreaElement) && (
    (clone.textContent === "" && /^\s*$/.test(rawText))
    || (hasChip && /^\s*$/.test(rawText))
  ) ? "" : rawText;
  return { count: 1, focused: composer === document.activeElement || composer.contains(document.activeElement), text };
}

function findGeminiModeTarget(argument: { readonly mode: WebExecutionMode; readonly recheck?: boolean }): GeminiModeTarget {
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  const label = (value: string | null | undefined) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const names = argument.mode === "chat" ? ["chat", "채팅"] : ["task", "태스크"];
  const candidates = Array.from(document.querySelectorAll("button, [role='button']")).filter(button =>
    names.includes(label(button.getAttribute("aria-label") || button.textContent)));
  const matches = candidates.filter(visible);
  const hiddenCount = candidates.length - matches.length;
  const match = matches.length === 1 ? matches[0] : undefined;
  if (!match) return { count: matches.length, hiddenCount, hit: false };
  const rect = match.getBoundingClientRect();
  if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
    return { count: 1, hiddenCount, hit: false };
  }
  const point = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  const hit = document.elementFromPoint(point.x, point.y);
  const state = document as Document & { telaGeminiModeTarget?: Element };
  const same = !argument.recheck || state.telaGeminiModeTarget === match;
  if (!argument.recheck) state.telaGeminiModeTarget = match;
  return { count: 1, hiddenCount, point, hit: same && hit !== null && match.contains(hit) };
}

/** Whitespace is presentation: Gemini renders each prompt line as its own
 * block, so textContent joins lines with no separator and innerText inserts
 * its own breaks. Compare every other character exactly. */
function compactText(value: string): string {
  return compactConversationText(value);
}

/** Author evidence for send acceptance and later ownership.
 * The full body (rendered,
 * DOM or hidden copy) must contain the prompt; containment tolerates a
 * product label or connector mention around it, as the original rule did.
 * A clipped preview counts only with a collapse indication or ellipsis and
 * only as a strict prefix of the prompt. */
function geminiPromptAt(
  snapshot: GeminiPageSnapshot,
  baselineUserCount: number,
  prompt: string,
  selectedConnector?: string,
): "exact" | "collapsed_prefix" | undefined {
  const detail = snapshot.userMessageDetails?.[baselineUserCount];
  const expected = compactText(prompt);
  if (!expected) return undefined;
  const bodies = [snapshot.userMessages[baselineUserCount] ?? "", detail?.content ?? "", ...(detail?.hiddenContents ?? [])];
  if (bodies.some(body => compactText(body).includes(expected))) return "exact";
  let observed = compactText(detail?.content ?? snapshot.userMessages[baselineUserCount] ?? "");
  if (selectedConnector) {
    const mention = compactText("@" + selectedConnector);
    if (observed.startsWith(mention)) observed = observed.slice(mention.length);
  }
  const visiblyClipped = /(?:\u2026|\.{3})$/.test(observed);
  if (!detail?.collapsed && !visiblyClipped) return undefined;
  const prefix = visiblyClipped ? observed.replace(/(?:\u2026|\.{3})$/, "") : observed;
  return prefix && prefix.length < expected.length && expected.startsWith(prefix) ? "collapsed_prefix" : undefined;
}

function geminiAcceptedPrompt(snapshot: GeminiPageSnapshot, turn: GeminiPromptCheckpoint & {
  readonly steering?: readonly GeminiSteeringCheckpoint[];
}): "exact" | "collapsed_prefix" | undefined {
  const prompts = [turn, ...(turn.steering ?? [])];
  let next = 0;
  let match: "exact" | "collapsed_prefix" | undefined;
  // Match each confirmed send at its own author offset. Only approval choices
  // can occupy the intervening slots; no arbitrary suffix becomes Task-owned.
  for (let index = turn.baselineUserCount; index < snapshot.userMessages.length; index++) {
    const expected = prompts[next];
    const approvalChoice = snapshot.userMessageDetails?.[index]?.approvalChoice === true;
    if (expected?.baselineUserCount === index) {
      if (next > 0 && approvalChoice) return undefined;
      match = geminiPromptAt(snapshot, index, expected.prompt, expected.selectedConnector);
      if (!match) return undefined;
      next++;
    } else if (!approvalChoice) return undefined;
  }
  return next === prompts.length ? match : undefined;
}

function taskResponseComplete(response?: GeminiMessage): boolean {
  const evidence = response?.taskCompletion;
  return evidence ? evidence.marker || evidence.action || evidence.scopedAction : response?.complete === true;
}

type TaskCompletionReason = "record_missing" | "receipt_invalid" | "session_mismatch" | "account_unverified"
  | "conversation_mismatch" | "mode_conflict" | "active_response" | "history_unpaired" | "steering_history"
  | "history_shape" | "author_mismatch" | "duplicate_author" | "prior_answer_missing" | "prior_answer_mismatch"
  | "prior_response_unavailable" | "response_missing" | "response_empty" | "response_incomplete"
  | "response_busy" | "response_failed" | "latest_answer_mismatch" | "approval_body" | "completed" | "reconciled";

/** Ownership and generation evidence can flap for seconds while Gemini rerenders.
 * Only a state that stays settled and unproven this long may end observation. */
const UNPROVEN_SETTLED_CONFIRMATION_MS = 30_000;

function unprovenSettledRemaining(turn: GeminiTurnState | undefined): number | undefined {
  return turn?.unconfirmed && Math.max(0, turn.unconfirmed.since + UNPROVEN_SETTLED_CONFIRMATION_MS - Date.now());
}

function isUnprovenSettledTaskReason(reason: TaskCompletionReason): boolean {
  return reason !== "reconciled" && reason !== "completed" && reason !== "active_response"
    && reason !== "response_missing" && reason !== "response_empty" && reason !== "response_incomplete"
    && reason !== "response_busy" && reason !== "response_failed" && reason !== "approval_body";
}

/** Report only changes in bounded, content-free completion evidence. In
 * particular, streaming text/length changes must not generate a log stream. */
function reportTaskCompletion(turn: GeminiTurnState, snapshot: GeminiPageSnapshot, phase: "strict" | "shifted",
  reason: TaskCompletionReason, response?: GeminiMessage, record?: ArchivedDelegationTranscript,
  shapeEvidence?: Readonly<Record<string, string | number | boolean>>): boolean {
  const fields = {
    phase, reason_class: reason, recovery_record_known: !!record, history_paired: snapshot.historyPaired === true,
    generating: snapshot.generating, response_present: !!response, response_has_text: !!response?.text.trim(),
    response_complete: taskResponseComplete(response), response_busy: response?.busy === true,
    response_failed: response?.failed === true, completion_marker: response?.taskCompletion?.marker === true,
    completion_action: response?.taskCompletion?.action === true, completion_scoped_action: response?.taskCompletion?.scopedAction === true,
    ...(shapeEvidence ?? {}),
  };
  const signature = JSON.stringify(fields);
  if (turn.taskCompletionEvidence === signature) return false;
  turn.taskCompletionEvidence = signature;
  geminiDiagnostic("web_turn_task_completion_evidence", fields);
  return true;
}

function taskResponseBlocker(response?: GeminiMessage): TaskCompletionReason | undefined {
  if (!response) return "response_missing";
  if (response.busy) return "response_busy";
  if (response.failed) return "response_failed";
  if (!response.text.trim()) return "response_empty";
  if (!taskResponseComplete(response)) return "response_incomplete";
}

/** Normalized full-body fingerprint for a prompt sent with a proven selected @connector. */
export function geminiConnectorBodyFingerprint(
  selectedConnector: string | undefined,
  prompt: string,
): string | undefined {
  const connector = selectedConnector?.trim().replace(/^@/, "");
  const question = compactText(prompt);
  return connector && question ? conversationBodyFingerprint(compactText("@" + connector) + question) : undefined;
}

/** Exact full-body author match shared by Task reconciliation and ownership checks.
 * Matches exact prompt or proven connector full-body fingerprint; never substring matches. */
function matchesVerifiedGeminiAuthor(
  bodies: readonly string[],
  author: {
    readonly questionFingerprint: string;
    readonly spacedFingerprint?: string;
    readonly connectorBodyFingerprint?: string;
  },
  selectedConnector?: string,
): boolean {
  const rawBodies = bodies.filter(Boolean);
  if (rawBodies.some(body => conversationBodyFingerprint(body) === author.questionFingerprint)) return true;
  if (!author.spacedFingerprint) return false;
  const compacted = rawBodies.map(compactText).filter(Boolean);
  const exact = (body: string) => !!body && conversationBodyFingerprint(body) === author.spacedFingerprint;
  if (compacted.some(exact)) return true;
  if (author.connectorBodyFingerprint !== undefined
    && compacted.some(body => conversationBodyFingerprint(body) === author.connectorBodyFingerprint)) return true;
  const connector = selectedConnector?.trim().replace(/^@/, "");
  const mention = connector ? compactText("@" + connector) : undefined;
  if (!mention) return false;
  const normalizedMention = mention.toLowerCase();
  return compacted.some(body =>
    body.slice(0, mention.length).toLowerCase() === normalizedMention
    && exact(body.slice(mention.length)),
  );
}

/** Rows of the page that hold a request, not a pressed approval choice. */
function geminiRequestIndexes(snapshot: GeminiPageSnapshot): number[] {
  return snapshot.userMessages.flatMap((_, index) => snapshot.userMessageDetails?.[index]?.approvalChoice ? [] : [index]);
}

/** Requests after the recorded ones, each with its answer when questions and answers pair up. */
function geminiUserTurnsAfter(snapshot: GeminiPageSnapshot, recorded: number): UserConversationTurn[] {
  const requests = geminiRequestIndexes(snapshot);
  return requests.slice(recorded).map((at, offset) => {
    const detail = snapshot.userMessageDetails?.[at];
    const next = requests[recorded + offset + 1] ?? snapshot.userMessages.length;
    const response = snapshot.historyPaired ? snapshot.assistantMessages[next - 1] : undefined;
    return { prompt: (detail?.recoveryContent ?? detail?.content ?? snapshot.userMessages[at] ?? "").trim(),
      ...(response?.text.trim() && !response.busy && !response.failed ? { answer: response.text } : {}) };
  });
}

/** Read-only reconciliation of a truncated prefix. A matching prompt alone is
 * not proof: require the archived, unique author suffix and at least one
 * independently recorded completed answer, paired in the live DOM. Never
 * change the checkpoint offsets or use this result for provider input. */
function recoverShiftedTaskAnswer(state: GeminiSessionState, snapshot: GeminiPageSnapshot,
  turn: GeminiTurnState, record?: ArchivedDelegationTranscript): {
    reason: TaskCompletionReason; response?: GeminiMessage; shapeEvidence?: Readonly<Record<string, string | number | boolean>>;
  } {
  const block = (reason: TaskCompletionReason, shapeEvidence?: Readonly<Record<string, string | number | boolean>>) =>
    ({ reason, ...(shapeEvidence ? { shapeEvidence } : {}) });
  const session = record?.session;
  const receipt = session?.ownershipReceipt;
  const account = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
  if (!record || !session) return block("record_missing");
  if (state.session.mode !== "task" || session.providerId !== "gemini"
    || session.mode !== "task" || session.profileSlot !== state.session.profileSlot || session.status === "closed"
    || session.kind !== "saved" || session.ownership !== "created" || session.remoteDeletedAt) return block("session_mismatch");
  if (!receipt || receipt.version !== 1 || receipt.authors.length !== session.usage?.submittedTurns
    || receipt.authors.some(author => !author.spacedFingerprint)
    || record.turns.some(item => item.id !== turn.id && unresolvedDelegationTurn(item))) return block("receipt_invalid");
  if (!account || account !== state.session.accountFingerprint || account !== session.accountFingerprint
    || account !== receipt.accountFingerprint) return block("account_unverified");
  if (!state.conversationId || state.conversationId !== snapshot.conversationId || state.conversationId !== session.conversationId
    || state.conversationId !== receipt.conversationId) return block("conversation_mismatch");
  if (snapshot.explicitModeAmbiguous || snapshot.explicitMode === "chat") return block("mode_conflict");
  if (snapshot.generating || snapshot.stopControlCount || snapshot.approval.cards.length) return block("active_response");
  if (!snapshot.historyPaired) return block("history_unpaired");
  const steering = turn.steering ?? [];
  const details = snapshot.userMessageDetails;
  if (!details || details.length !== snapshot.userMessages.length
    || details.length !== snapshot.assistantMessages.length) {
    return block("history_shape", {
      shape_detail: !details ? "details_missing" : details.length !== snapshot.userMessages.length
        ? "detail_user_count_mismatch" : "detail_assistant_count_mismatch",
      user_count: snapshot.userMessages.length,
      assistant_count: snapshot.assistantMessages.length,
      detail_count: details?.length ?? -1,
      receipt_author_count: receipt.authors.length,
      baseline_user_count: turn.baselineUserCount,
      baseline_assistant_count: turn.baselineAssistantCount,
      steering_count: steering.length,
    });
  }
  const requests = details.flatMap((detail, index) => detail.approvalChoice ? [] : [index]);
  // The receipt has one author per Task. Confirmed steering entries belong
  // to its final author, even when approval choices occur between them.
  const instructions = requests.splice(Math.max(0, requests.length - steering.length));
  let priorBoundaryVerified = false;
  // Older Task receipts contain one question and the final answer, but
  // their intermediate steering messages occupy additional DOM rows.
  // Trim such a prefix only at the recorded final answer of that Task.
  const priorSteered = record.turns.filter(item => item.id !== turn.id && item.steeringInputBytes).at(-1);
  if (priorSteered) {
    const boundary = receipt.authors.findIndex(author => author.turnId === priorSteered.id);
    const suffixSize = receipt.authors.length - boundary - 1;
    if (suffixSize < 1 || (suffixSize === 1 && requests.length <= suffixSize)) {
      return block("history_shape", {
        shape_detail: "prior_steered_suffix",
        prior_steered_suffix: suffixSize,
        receipt_author_count: receipt.authors.length,
        request_count: requests.length,
        user_count: snapshot.userMessages.length,
        assistant_count: snapshot.assistantMessages.length,
      });
    }
    if (boundary >= 0 && requests.length > suffixSize) {
      const first = requests[requests.length - suffixSize]!;
      const previous = snapshot.assistantMessages[first - 1];
      if (!previous?.text.trim() || previous.busy || previous.failed
        || conversationBodyFingerprint(previous.text) !== receipt.authors[boundary]!.answerFingerprint) {
        return block("prior_answer_mismatch");
      }
      priorBoundaryVerified = true;
      requests.splice(0, requests.length - suffixSize);
    }
  }
  const last = requests.at(-1);
  const authors = receipt.authors.slice(-requests.length);
  const latest = authors.at(-1);
  if (last === undefined || (requests.length < 2 && !priorBoundaryVerified) || authors.length !== requests.length) {
    const shapeDetail = last === undefined || (requests.length < 2 && !priorBoundaryVerified)
      ? "requests_too_short"
      : "authors_length_mismatch";
    return block("history_shape", {
      shape_detail: shapeDetail,
      request_count: requests.length,
      receipt_author_count: receipt.authors.length,
      user_count: snapshot.userMessages.length,
      assistant_count: snapshot.assistantMessages.length,
      baseline_user_count: turn.baselineUserCount,
      baseline_assistant_count: turn.baselineAssistantCount,
      steering_count: steering.length,
    });
  }
  for (const [i, entry] of steering.entries()) {
    const detail = details[instructions[i]!]!;
    if (!entry.steeringId || !matchesVerifiedGeminiAuthor([detail.content, detail.recoveryContent ?? "", ...(detail.hiddenContents ?? [])], {
      questionFingerprint: conversationBodyFingerprint(entry.prompt),
      spacedFingerprint: conversationBodyFingerprint(compactText(entry.prompt)),
    }, entry.selectedConnector)) return block("steering_history");
  }
  const steeringBytes = steering.reduce((total, entry) => total + Buffer.byteLength(entry.prompt, "utf8"), 0);
  if (latest?.turnId !== turn.id || latest.questionFingerprint !== conversationBodyFingerprint(turn.prompt)
    || !record.turns.some(item => item.id === turn.id && item.prompt === turn.prompt
      && item.submissionState === "submitted" && !item.failure && (item.steeringInputBytes ?? 0) === steeringBytes)
    || geminiPromptAt(snapshot, last, turn.prompt, turn.selectedConnector) !== "exact") return block("author_mismatch");
  for (let i = 0; i < requests.length; i++) {
    const at = requests[i]!;
    const author = authors[i]!;
    // Exact full-body proof first. Only this read-only reconciliation may
    // remove the verified connector prefix once, including on prior authors,
    // or use the detached body without the provider's screen-reader heading.
    const detail = details[at]!;
    const bodies = [detail.content, ...(detail.recoveryContent !== undefined ? [detail.recoveryContent] : []), ...(detail.hiddenContents ?? [])];
    if (!matchesVerifiedGeminiAuthor(bodies, author, turn.selectedConnector)) {
      return block("author_mismatch");
    }
    if (receipt.authors.filter(item => item.spacedFingerprint === author.spacedFingerprint).length !== 1) return block("duplicate_author");
    const response = snapshot.assistantMessages[(requests[i + 1] ?? details.length) - 1];
    if (i < requests.length - 1) {
      // An archived completed answer's exact digest is stronger evidence than
      // historical action buttons, which may be absent after virtualization.
      if (!author.answerFingerprint) return block("prior_answer_missing");
      if (!response?.text.trim() || response.busy || response.failed) return block("prior_response_unavailable");
      if (conversationBodyFingerprint(response.text) !== author.answerFingerprint) return block("prior_answer_mismatch");
    } else {
      const reason = taskResponseBlocker(response);
      if (reason) return block(reason);
      if (author.answerFingerprint && conversationBodyFingerprint(response!.text) !== author.answerFingerprint) return block("latest_answer_mismatch");
    }
  }
  return { reason: "reconciled", response: snapshot.assistantMessages.at(-1)! };
}

/** Only the original, exactly accepted live author can re-anchor a Task
 * approval after older history leaves the viewport. This does not change the
 * durable offsets, steering/cancel authority, or final-answer attribution. */
function geminiApprovalAuthorIndex(snapshot: GeminiPageSnapshot, turn: GeminiTurnState,
  allowLiveReanchor: boolean): number | undefined {
  const strict = geminiAcceptedPrompt(snapshot, turn) !== undefined;
  const latest = turn.steering?.at(-1) ?? turn;
  const owned = geminiApprovalAuthorIndexByContent(snapshot, turn, strict, latest, allowLiveReanchor);
  if (owned !== undefined || !allowLiveReanchor || turn.steering?.length) return owned;
  // Gemini re-renders an accepted author (connector chip, markup), so its text
  // may stop matching the prompt. In the exact Task conversation of the same
  // account, the one card after our only author is ours by position.
  const details = snapshot.userMessageDetails ?? [];
  const authors = details.filter(detail => detail.approvalChoice !== true);
  const card = snapshot.approval.cards.length === 1 ? snapshot.approval.cards[0] : undefined;
  const author = authors.at(-1);
  return author && authors.length === latest.baselineUserCount + 1 && details.length === snapshot.userMessages.length
    && card?.authorKey !== undefined && card.authorKey === details.at(-1)?.elementKey
    ? details.indexOf(author) : undefined;
}

function geminiApprovalAuthorIndexByContent(snapshot: GeminiPageSnapshot, turn: GeminiTurnState, strict: boolean,
  latest: GeminiPromptCheckpoint, allowLiveReanchor: boolean): number | undefined {
  const anchor = turn.acceptedAuthor;
  if (!anchor || turn.steering?.length) return strict ? latest.baselineUserCount : undefined;
  const details = snapshot.userMessageDetails ?? [];
  const index = details.findIndex(detail => detail.elementKey === anchor.elementKey);
  if (index < 0 || details.filter(detail => detail.elementKey === anchor.elementKey).length !== 1
    || conversationBodyFingerprint(details[index]!.content) !== anchor.bodyFingerprint
    || geminiPromptAt(snapshot, index, turn.prompt, turn.selectedConnector) !== "exact"
    || details.length !== snapshot.userMessages.length
    || details.slice(index + 1).some(detail => detail.approvalChoice !== true)) return undefined;
  if (strict && index === latest.baselineUserCount) return index;
  if (!allowLiveReanchor || index >= latest.baselineUserCount) return undefined;
  // The card must follow the last owned author/recorded choice in the same
  // live DOM, not just happen to contain the same prompt or tool name.
  const card = snapshot.approval.cards.length === 1 ? snapshot.approval.cards[0] : undefined;
  return card?.authorKey && card.authorKey === details.at(-1)?.elementKey ? index : undefined;
}

/** Content-free turn boundary evidence: counts, lengths, and flags only. */
function geminiTurnBoundaryEvidence(snapshot: GeminiPageSnapshot, turn: GeminiPromptCheckpoint & {
  readonly steering?: readonly GeminiSteeringCheckpoint[];
}) {
  const lastAssistant = snapshot.assistantMessages.at(-1);
  return {
    ...geminiOwnershipEvidence(snapshot, turn.baselineUserCount, turn.prompt),
    assistant_count: snapshot.assistantMessages.length,
    baseline_assistant_count: turn.baselineAssistantCount,
    generating: snapshot.generating,
    stop_count: snapshot.stopControlCount,
    last_assistant_complete: lastAssistant?.complete ?? false,
    last_assistant_busy: lastAssistant?.busy ?? false,
    last_assistant_chars: lastAssistant?.text.length ?? 0,
    steering_count: turn.steering?.length ?? 0,
  };
}

/** Content-free reasons why an accepted turn no longer matches: counts and lengths only. */
function geminiOwnershipEvidence(snapshot: GeminiPageSnapshot, baselineUserCount: number, prompt: string) {
  const detail = snapshot.userMessageDetails?.[baselineUserCount];
  const expected = compactText(prompt);
  const observed = compactText(detail?.content ?? snapshot.userMessages[baselineUserCount] ?? "");
  const matching = snapshot.userMessages.flatMap((body, index) =>
    expected && compactText(body).includes(expected) ? [index] : []);
  const start = observed.indexOf(expected.slice(0, 24));
  let shared = 0;
  while (start >= 0 && shared < expected.length && observed[start + shared] === expected[shared]) shared++;
  const laterNonApproval = (snapshot.userMessageDetails ?? []).slice(baselineUserCount + 1)
    .filter(message => !message.approvalChoice);
  return { user_count: snapshot.userMessages.length, baseline_user_count: baselineUserCount,
    matching_user_count: matching.length,
    ...(matching[0] === undefined ? {} : { matching_user_first_offset: matching[0] - baselineUserCount }),
    recovery_body_length: compactText(detail?.recoveryContent ?? "").length,
    expected_length: expected.length, observed_length: observed.length,
    match_offset: start, shared_length: shared, collapsed: detail?.collapsed === true,
    hidden_body_count: detail?.hiddenContents?.length ?? 0,
    approval_choice_count: approvalChoicesAfter(snapshot, baselineUserCount),
    later_non_approval_count: laterNonApproval.length,
    later_text_lengths: laterNonApproval.slice(0, 4)
      .map(message => (message.textLengths ?? []).join("+")).join(",") };
}

function approvalChoicesAfter(snapshot: GeminiPageSnapshot, baselineUserCount: number): number {
  return (snapshot.userMessageDetails ?? []).slice(baselineUserCount + 1).filter(message => message.approvalChoice).length;
}

/** Legacy ID-only records: remove route synthesis once those records have expired
 * or have been reopened and migrated to an observed URL. */
function legacyConversationUrl(entrypoint: string, conversationId: string, mode: WebExecutionMode): string {
  if (!conversationId.trim() || conversationId.length > 512 || /[\u0000-\u001f\u007f/]/.test(conversationId)) {
    throw new Error("Gemini conversation id is invalid");
  }
  return new URL((mode === "task" ? "task/" : "app/") + encodeURIComponent(conversationId), entrypoint).href;
}

/** A saved URL is usable only inside the owning Gemini origin. */
export function validGeminiConversationUrl(value: unknown, entrypoint = GEMINI_WEB_ENTRYPOINT): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === new URL(entrypoint).origin
      && !url.username && !url.password;
  } catch { return false; }
}

export type GeminiOriginClassification =
  | { readonly kind: "valid"; readonly origin: string; readonly surface: "gemini" }
  | { readonly kind: "transient"; readonly reason: "url_missing" | "url_blank" | "url_invalid" | "url_non_http"; readonly surface: "unknown" }
  | { readonly kind: "foreign"; readonly observedOrigin: string; readonly surface: "sign_in" | "consent" | "verification" | "foreign" };

/** Classify a surface URL into valid Gemini origin, transient unobserved URL,
 * or genuinely foreign origin without leaking paths, queries, or credentials. */
export function classifyGeminiSurfaceOrigin(value: unknown, entrypoint = GEMINI_WEB_ENTRYPOINT): GeminiOriginClassification {
  if (typeof value !== "string") return { kind: "transient", reason: "url_missing", surface: "unknown" };
  const trimmed = value.trim();
  if (!trimmed) return { kind: "transient", reason: "url_missing", surface: "unknown" };
  if (trimmed === "about:blank") return { kind: "transient", reason: "url_blank", surface: "unknown" };
  let url: URL;
  try { url = new URL(trimmed); } catch { return { kind: "transient", reason: "url_invalid", surface: "unknown" }; }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { kind: "transient", reason: "url_non_http", surface: "unknown" };
  }
  const expectedOrigin = new URL(entrypoint).origin;
  if (url.protocol === "https:" && url.origin === expectedOrigin && !url.username && !url.password) {
    return { kind: "valid", origin: url.origin, surface: "gemini" };
  }
  const surface = url.hostname === "accounts.google.com" ? "sign_in"
    : url.hostname === "consent.google.com" ? "consent"
    : url.origin === "https://www.google.com" && !url.username && !url.password && /^\/sorry(?:\/|$)/.test(url.pathname) ? "verification"
    : "foreign";
  return { kind: "foreign", observedOrigin: url.origin, surface };
}

function observedConversationUrl(snapshot: GeminiPageSnapshot, entrypoint: string): string | undefined {
  if (!validGeminiConversationUrl(snapshot.url, entrypoint)) return undefined;
  const url = new URL(snapshot.url);
  // The landing pages are not conversation identities. A provider-owned route
  // with a different path (or a known conversation ID in its query) can be
  // retained verbatim, even if we cannot parse the provider's new ID format.
  if (!snapshot.conversationId && !url.searchParams.get("taskId") && /^\/(?:app|task|tasks)?\/?$/.test(url.pathname)) return undefined;
  return snapshot.url;
}

/** Closed route classes and counts only, never an address or an account value. */
function preparationEvidence(snapshot: GeminiPageSnapshot, entrypoint = GEMINI_WEB_ENTRYPOINT) {
  const origin = classifyGeminiSurfaceOrigin(snapshot.url, entrypoint);
  if (origin.kind !== "valid") {
    return {
      route_class: origin.kind === "transient" ? "origin_unobserved" : "foreign_origin",
      origin_state: origin.kind === "transient" ? origin.reason : "foreign",
      observed_surface: origin.surface,
      ...(origin.kind === "foreign" ? { observed_origin: origin.observedOrigin } : {}),
      conversation_id_known: Boolean(snapshot.conversationId),
      account_known: Boolean(snapshot.accountEmail),
      ...snapshot.accountEvidence,
    };
  }
  const url = new URL(snapshot.url);
  const landing = url.pathname.replace(/\/$/, "");
  return {
    route_class: snapshot.conversationId || url.searchParams.get("taskId") ? "conversation"
      : landing === "" ? "root" : landing === "/app" ? "app_landing"
      : landing === "/task" ? "task_landing" : landing === "/tasks" ? "tasks_landing"
      : "other",
    origin_state: "valid",
    observed_surface: "gemini",
    conversation_id_known: Boolean(snapshot.conversationId),
    account_known: Boolean(snapshot.accountEmail),
    ...snapshot.accountEvidence,
  };
}

function modeForConversation(snapshot: GeminiPageSnapshot, recordedMode?: WebExecutionMode): WebExecutionMode | undefined {
  // A saved Task can use an /app/ URL; explicit mode controls outrank the URL
  // heuristic. An already-owned conversation retains its recorded mode.
  if (snapshot.explicitModeAmbiguous) return undefined;
  return snapshot.explicitMode ?? recordedMode ?? snapshot.mode;
}

type GeminiConversationPending = "origin_unobserved" | "conversation_unobserved" | "mode_unobserved" | "mode_ambiguous"
  | "mode_conflict_before_history" | "account_unobserved";

function conversationPending(snapshot: GeminiPageSnapshot, entrypoint: string, target: {
  readonly mode: WebExecutionMode;
  readonly profileSlot?: number | undefined;
  readonly conversationId?: string | undefined;
  readonly conversationUrl?: string | undefined;
  readonly expectedAccountFingerprint?: string | undefined;
  readonly minimumHistory?: DelegationHistoryMinimum | undefined;
}): GeminiConversationPending | undefined {
  const conflict = (reason: string, message: string, extra?: Readonly<Record<string, string | number | boolean>>): never => {
    geminiDiagnostic("web_conversation_preparation_conflict", { mode: target.mode, reason_class: reason,
      explicit_mode_known: snapshot.explicitMode !== undefined, observed_mode_known: snapshot.mode !== undefined,
      conversation_id_known: snapshot.conversationId !== undefined, account_known: Boolean(snapshot.accountEmail),
      ...(extra ?? {}) });
    throw new Error(message);
  };
  const account = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
  if (target.expectedAccountFingerprint && account && account !== target.expectedAccountFingerprint) {
    geminiDiagnostic("web_conversation_preparation_conflict", { mode: target.mode, reason_class: "account_mismatch" });
    throw new WebAskRefusal("target_mismatch", "Current provider account does not match the conversation owner", "provider_open");
  }
  const origin = classifyGeminiSurfaceOrigin(snapshot.url, entrypoint);
  if (origin.kind === "transient") {
    return "origin_unobserved";
  }
  if (origin.kind === "foreign") {
    if (origin.surface === "verification") {
      const inspectCommand = target.profileSlot !== undefined
        ? `tela web inspect --provider gemini --slot ${target.profileSlot}`
        : "tela web inspect --provider gemini";
      const message = `Google human verification is required in the Gemini browser profile (${origin.observedOrigin}). Run \`${inspectCommand}\`, complete the check manually, close that window, and try again manually.`;
      geminiDiagnostic("web_conversation_preparation_conflict", {
        mode: target.mode, reason_class: "verification_origin",
        explicit_mode_known: snapshot.explicitMode !== undefined, observed_mode_known: snapshot.mode !== undefined,
        conversation_id_known: snapshot.conversationId !== undefined, account_known: Boolean(snapshot.accountEmail),
        origin_state: "foreign", observed_origin: origin.observedOrigin, observed_surface: origin.surface,
      });
      throw new DelegationProviderFailureError(message,
        classifyDelegationFailure({ code: "authentication_required", detail: message, submissionState: "not_submitted", humanAction: "verification" }));
    }
    if (origin.surface === "sign_in") {
      const message = `Google login is required in the Gemini browser profile (${origin.observedOrigin})`;
      geminiDiagnostic("web_conversation_preparation_conflict", {
        mode: target.mode, reason_class: "sign_in_origin",
        explicit_mode_known: snapshot.explicitMode !== undefined, observed_mode_known: snapshot.mode !== undefined,
        conversation_id_known: snapshot.conversationId !== undefined, account_known: Boolean(snapshot.accountEmail),
        origin_state: "foreign", observed_origin: origin.observedOrigin, observed_surface: origin.surface,
      });
      throw new DelegationProviderFailureError(message,
        classifyDelegationFailure({ code: "authentication_required", detail: message, submissionState: "not_submitted", humanAction: "sign_in" }));
    }
    const reason = origin.surface === "consent" ? "consent_origin" : "origin_mismatch";
    const inspectCommand = target.profileSlot !== undefined
      ? `tela web inspect --provider gemini --slot ${target.profileSlot}`
      : "tela web inspect --provider gemini";
    const message = `Gemini opened a different provider origin (${origin.observedOrigin}, surface: ${origin.surface}). Run \`${inspectCommand}\` to inspect the browser profile before retrying.`;
    conflict(reason, message, {
      origin_state: "foreign",
      observed_origin: origin.observedOrigin,
      observed_surface: origin.surface,
    });
  }
  if (target.conversationId || target.conversationUrl) {
    // An app/task landing page can be visible while the saved conversation
    // mounts. It cannot authorize input or supply the target's mode.
    if (!observedConversationUrl(snapshot, entrypoint)) return "conversation_unobserved";
    const exactUrl = target.conversationUrl !== undefined && snapshot.url === target.conversationUrl;
    if (target.conversationId && snapshot.conversationId !== target.conversationId
      && !(exactUrl && snapshot.conversationId === undefined)) {
      conflict("conversation_id_mismatch", "Gemini opened a different conversation than requested");
    }
    if (target.conversationUrl && !exactUrl && (!target.conversationId || snapshot.conversationId !== target.conversationId)) {
      conflict("conversation_url_mismatch", "Gemini opened a different conversation URL than requested");
    }
    const mode = modeForConversation(snapshot, target.conversationUrl ? target.mode : undefined);
    if (mode === undefined) return snapshot.explicitModeAmbiguous ? "mode_ambiguous" : "mode_unobserved";
    if (mode !== target.mode) {
      // A selected control before the saved history mounts may describe the
      // initializing UI, not the saved conversation. Observe only; once history
      // is ready, an explicit conflict must still refuse input.
      if (snapshot.explicitMode && !historyReady(snapshot, target.minimumHistory)) return "mode_conflict_before_history";
      conflict(snapshot.explicitMode ? "explicit_mode_mismatch" : "route_mode_mismatch",
        `Gemini conversation mode does not match the requested mode (requested: ${target.mode}, observed: ${mode})`);
    }
  }
  if (target.expectedAccountFingerprint && !account) return "account_unobserved";
  return undefined;
}

function conversationHttpMissing(surface: BrowserSurfaceLease, targetUrl: string): boolean {
  const response = surface.capability(BROWSER_MAIN_FRAME_HTTP_STATUS)?.current();
  return response?.url === targetUrl && response.status === 404;
}

/** A reopened conversation is ready once its latest question has a real body
 * and, when an answer is recorded, some answer does too. A long conversation
 * may render only its latest messages, so the saved total is not required. */
function historyReady(snapshot: GeminiPageSnapshot, minimum: DelegationHistoryMinimum | undefined): boolean {
  if (!minimum) return true;
  const last = snapshot.userMessages.length - 1;
  const userReady = minimum.userCount === 0
    || Boolean((snapshot.userMessageDetails?.[last]?.content ?? snapshot.userMessages[last])?.trim());
  return userReady && (minimum.assistantCount === 0 || snapshot.assistantMessages.some(message => message.text.trim()));
}

export class GeminiWebChatProvider implements WebDelegationProvider {
  readonly id = "gemini" as const;
  private readonly sessions = new Map<string, GeminiSessionState>();
  private readonly drafts: ComposerDraftStore;
  private lastExistingDraft: ExistingDraftSummary | undefined;
  private readonly entrypoint: string;
  private readonly connectorName: string | undefined;
  private sharedCleanupSurface: BrowserSurfaceLease | undefined;
  private sharedCleanupNavigated = false;

  constructor(private readonly options: GeminiWebChatProviderOptions) {
    this.drafts = new ComposerDraftStore(options.profileUserDataDir);
    if (!Number.isSafeInteger(options.profileSlot) || options.profileSlot < 1 || options.profileSlot > 99) {
      throw new Error("Gemini browser profile slot must be an integer from 1 to 99");
    }
    this.entrypoint = options.entrypoint ?? GEMINI_WEB_ENTRYPOINT;
    this.connectorName = options.connectorName;
  }

  async getCapabilities(): Promise<WebProviderCapabilities> {
    return Object.freeze({
      modes: ["chat", "task"] as const,
      connectors: true,
      approvals: true,
      models: [],
    });
  }

  async openSession(input: { readonly mode: WebExecutionMode; readonly profileSlot: number; readonly conversationId?: string; readonly conversationUrl?: string; readonly expectedAccountFingerprint?: string; readonly replaceDraft?: boolean; readonly minimumHistory?: DelegationHistoryMinimum }): Promise<DelegationSession> {
    if (input.profileSlot !== this.options.profileSlot) {
      throw new Error("Gemini browser host is bound to a different profile slot");
    }
    const id = randomUUID();
    const controller = new AbortController();
    const started = Date.now();
    let boundary = "acquire";
    geminiDiagnostic("web_session_open_started", { mode: input.mode, reopening: Boolean(input.conversationId || input.conversationUrl) });
    let surface: BrowserSurfaceLease;
    try {
      surface = await this.options.browserHost.acquire({ taskId: "gemini-web-" + id, epochId: id });
    } catch (error) {
      geminiDiagnostic("web_session_open_failed", { phase: boundary,
        reason_class: geminiFailureReason(error, boundary), duration_ms: Date.now() - started });
      throw error;
    }
    geminiDiagnostic("web_surface_acquired", { duration_ms: Date.now() - started });
    const page = surface.capability(BROWSER_PAGE_AUTOMATION);
    if (!page) {
      await this.options.browserHost.release(surface.leaseId);
      geminiDiagnostic("web_session_open_failed", { phase: "acquire", reason_class: "page_automation_missing",
        duration_ms: Date.now() - started });
      throw new Error("Gemini browser surface does not expose page automation");
    }
    try {
      if (input.conversationUrl !== undefined && !validGeminiConversationUrl(input.conversationUrl, this.entrypoint)) {
        throw new Error("Gemini saved conversation URL is invalid");
      }
      const reopening = input.conversationUrl !== undefined || input.conversationId !== undefined;
      boundary = "navigation";
      geminiDiagnostic("web_navigation_started", { mode: input.mode, reopening });
      await surface.navigate(input.conversationUrl ?? (input.conversationId
        ? legacyConversationUrl(this.entrypoint, input.conversationId, input.mode) : this.entrypoint));
      geminiDiagnostic("web_navigation_completed", { duration_ms: Date.now() - started });
      boundary = "composer";
      const minimumHistory = reopening ? input.minimumHistory ?? { userCount: 1, assistantCount: 0 } : undefined;
      let snapshot = await this.waitForComposer(page, undefined, controller.signal, minimumHistory,
        current => conversationPending(current, this.entrypoint, { ...input, minimumHistory }))
        .catch(async error => {
          if (reopening) await this.refuseDeletedConversation(surface, page, input, controller.signal);
          throw error;
        });
      const exactUrl = input.conversationUrl !== undefined && snapshot.url === input.conversationUrl;
      const recoveredDrafts = new Map<string, ComposerDraftRecord>();
      if (!reopening) {
        boundary = "preparation";
        snapshot = await this.prepareExistingDraft({ page, controller, recoveredDrafts }, snapshot, input.replaceDraft === true);
        if (snapshot.mode !== input.mode) {
          boundary = "mode";
          snapshot = await this.selectMode(page, input.mode, controller.signal);
        }
      }
      const accountFingerprint = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
      // Recheck after mode selection, which can navigate the page.
      if (input.expectedAccountFingerprint !== undefined && accountFingerprint !== undefined
        && accountFingerprint !== input.expectedAccountFingerprint) {
        throw new WebAskRefusal("target_mismatch", "Current provider account does not match the conversation owner", "provider_open");
      }
      const conversationId = snapshot.conversationId ?? (exactUrl ? input.conversationId : undefined);
      const conversationUrl = reopening || conversationId
        ? observedConversationUrl(snapshot, this.entrypoint) : undefined;
      const now = new Date().toISOString();
      const session: DelegationSession = Object.freeze({
        id,
        providerId: "gemini",
        mode: input.mode,
        profileSlot: input.profileSlot,
        ...(conversationId ? { conversationId } : {}),
        ...(conversationUrl ? { conversationUrl } : {}),
        ...(accountFingerprint ? { accountFingerprint } : {}),
        status: "ready",
        createdAt: now,
        updatedAt: now,
      });
      this.sessions.set(id, {
        session,
        surface,
        page,
        controller,
        ...(conversationId ? { conversationId } : {}),
        ...(conversationUrl ? { conversationUrl } : {}),
        createdHere: !reopening,
        ...(minimumHistory && (minimumHistory.userCount || minimumHistory.assistantCount) ? { minimumHistory } : {}),
        closing: false,
        turns: new Map(),
        recoveredDrafts,
      });
      if (reopening && conversationId) {
        await this.observeReopenedHistoryPrefix(surface, conversationId, input.mode, controller.signal);
      }
      geminiDiagnostic("web_session_open_completed", { mode: input.mode, duration_ms: Date.now() - started,
        composer_count: snapshot.composerCount, user_count: snapshot.userMessages.length,
        assistant_count: snapshot.assistantMessages.length, document_hidden: snapshot.documentHidden ?? false,
        document_focused: snapshot.documentFocused ?? false,
        account_known: Boolean(accountFingerprint), ...snapshot.accountEvidence });
      return session;
    } catch (error) {
      geminiDiagnostic("web_session_open_failed", { phase: boundary,
        reason_class: geminiFailureReason(error, boundary), duration_ms: Date.now() - started });
      controller.abort(error);
      await this.options.browserHost.release(surface.leaseId);
      if (isExistingDraftError(error) || error instanceof WebAskRefusal || error instanceof DelegationProviderFailureError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new DelegationProviderFailureError(detail, classifyDelegationFailure({ detail, submissionState: "not_submitted" }));
    }
  }

  /** Best-effort single-shot prefix observation on verified natural reopen only.
   * Never throws or alters open/ask behavior. */
  private async observeReopenedHistoryPrefix(
    surface: BrowserSurfaceLease,
    conversationId: string,
    mode: WebExecutionMode,
    signal: AbortSignal,
  ): Promise<void> {
    const conversationFingerprint = historyConversationFingerprint("gemini", conversationId);
    if (!conversationFingerprint) return;
    let prefix: ObservedHistoryPrefix = { state: "unobserved", linkCount: 0 };
    const timeout = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const bounded = AbortSignal.any([signal, timeout.signal]);
      const probe = observeGeminiHistoryPrefix(surface, conversationId, this.entrypoint, bounded);
      probe.catch(() => undefined);
      prefix = await Promise.race([
        probe,
        new Promise<ObservedHistoryPrefix>(resolve => {
          timer = setTimeout(() => { timeout.abort(); resolve({ state: "unobserved", linkCount: 0 }); }, 1000);
        }),
      ]);
    } catch {
      // Best-effort diagnostic only: never fail or alter session reopen / ask.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    geminiDiagnostic("web_history_prefix_observed", {
      observation_context: "follow_up_reopen",
      mode,
      prefix_state: prefix.state,
      link_count: prefix.linkCount,
      ...(prefix.titleLength !== undefined ? { title_length: prefix.titleLength } : {}),
      conversation_fingerprint: conversationFingerprint,
    });
  }

  async submitTurn(session: DelegationSession, input: GeminiSubmitTurnInput, steering?: { readonly turn: GeminiTurnState; readonly steeringId?: string }): Promise<DelegationTurn> {
    this.lastExistingDraft = undefined;
    const state = this.requireSession(session);
    const nativeChat = Boolean(steering && session.mode === "chat");
    let submissionStarted = false;
    let submissionAccepted = false;
    let boundary = "preparation";
    const started = Date.now();
    let mention: ComposerDraftRecord | undefined;
    let draft: ComposerDraftRecord | undefined;
    let nativeDraftOwner: ((current: GeminiPageSnapshot) => boolean) | undefined;
    geminiDiagnostic("web_turn_preparation_started", { mode: session.mode,
      connector_requested: Boolean(this.connectorName), model_requested: Boolean(input.model ?? this.options.model),
      effort_requested: Boolean(input.effort ?? this.options.effort), text_chars: input.prompt.length });
    try {
    if (!input.prompt.trim()) throw new Error("Gemini prompt must be non-empty");
    let snapshot = await this.observe(state);
    const pending = this.preparationPending(state, snapshot);
    const assertHistory = () => {
      if (!historyReady(snapshot, state.minimumHistory)) throw new Error("Gemini saved conversation history became unavailable before input");
    };
    const assertSteeringHistory = () => {
      if (!steering) return;
      if (!nativeChat && steering.turn.liveLeaseOwned) {
        const activeTurnId = [...state.turns.keys()].at(-1);
        const activeTurnMatches = state.turns.get(steering.turn.id) === steering.turn && activeTurnId === steering.turn.id;
        const conversationMatches = state.conversationId !== undefined
          ? snapshot.conversationId === state.conversationId
          : geminiAcceptedPrompt(snapshot, steering.turn) !== undefined;
        if (state.closing || !activeTurnMatches || !conversationMatches) {
          geminiDiagnostic("web_steering_history_unmatched",
            geminiTurnBoundaryEvidence(snapshot, steering.turn));
          throw new Error("Gemini Task steering requires the original owned conversation history");
        }
        return;
      }
      if (!geminiAcceptedPrompt(snapshot, steering.turn)) {
        geminiDiagnostic("web_steering_history_unmatched",
          geminiTurnBoundaryEvidence(snapshot, steering.turn));
        throw new Error("Gemini Task steering requires the original owned conversation history");
      }
    };
    if (pending || state.minimumHistory && (!historyReady(snapshot, state.minimumHistory)
      || snapshot.composerCount !== 1 || !snapshot.composerEditable)) {
      snapshot = await this.waitForComposer(state.page, undefined, state.controller.signal, state.minimumHistory,
        current => this.preparationPending(state, current));
    }
    this.assertPreparationConversation(state, snapshot);
    assertSteeringHistory();
    if (nativeChat) this.assertNativeSteeringTarget(state, snapshot, steering!.turn);
    geminiDiagnostic("web_turn_preparation_observed", { mode: session.mode,
      composer_count: snapshot.composerCount, composer_editable: snapshot.composerEditable,
      connector_count: snapshot.selectedConnectors.length, user_count: snapshot.userMessages.length,
      assistant_count: snapshot.assistantMessages.length,
      document_hidden: snapshot.documentHidden ?? false, document_focused: snapshot.documentFocused ?? false });
    const observedMode = modeForConversation(snapshot, state.conversationUrl || nativeChat ? session.mode : undefined);
    const modeMismatch = observedMode !== session.mode;
    if (modeMismatch && (state.conversationUrl || steering)) {
      throw new Error(`Gemini conversation mode does not match the requested mode (requested: ${session.mode}, observed: ${observedMode ?? "unknown"})`);
    }
    if (!nativeChat) snapshot = await this.prepareExistingDraft(state, snapshot, input.replaceDraft === true);
    if (modeMismatch) {
      boundary = "mode";
      snapshot = await this.selectMode(state.page, session.mode, state.controller.signal);
      boundary = "preparation";
      this.assertPreparationConversation(state, snapshot);
      snapshot = await this.prepareExistingDraft(state, snapshot, input.replaceDraft === true);
    }
    assertHistory();
    const model = nativeChat ? undefined : input.model ?? this.options.model;
    let selectedModel: ProviderModel | undefined;
    if (model !== undefined) {
      boundary = "model";
      geminiDiagnostic("web_model_selection_started", { mode: session.mode });
      selectedModel = await selectGeminiModel(state.page, model, session.mode, state.controller.signal);
      snapshot = await this.observe(state);
      this.assertPreparationConversation(state, snapshot);
      assertHistory();
      geminiDiagnostic("web_model_selection_verified", { mode: session.mode });
    }
    const effort = nativeChat ? undefined : input.effort ?? this.options.effort;
    if (effort !== undefined) {
      boundary = "effort";
      geminiDiagnostic("web_effort_selection_started", { mode: session.mode });
      await selectGeminiEffort(state.page, effort, session.mode, state.controller.signal);
      snapshot = await this.observe(state);
      this.assertPreparationConversation(state, snapshot);
      assertHistory();
      geminiDiagnostic("web_effort_selection_verified", { mode: session.mode });
    }
    if (model !== undefined || effort !== undefined) {
      snapshot = await this.prepareExistingDraft(state, snapshot, input.replaceDraft === true);
    }
    this.assertPreparationConversation(state, snapshot);
    assertHistory();
    if (!nativeChat && this.connectorName) {
      boundary = "connector";
      await selectGeminiConnector(state.page, this.connectorName, (text, name) => {
        mention = this.drafts.begin(snapshot.url, "mention", text, name);
      }, state.controller.signal);
      snapshot = await this.observe(state);
    }
    const attachments = steering ? input.attachments : this.options.attachments;
    if (attachments?.length) {
      boundary = "attachment";
      await attachGeminiImages(state.page, attachments, state.controller.signal);
      snapshot = await this.observe(state);
    }
    boundary = "composer";
    this.assertPreparationConversation(state, snapshot);
    assertHistory();
    assertSteeringHistory();
    if (nativeChat) this.assertNativeSteeringTarget(state, snapshot, steering!.turn);
    if (input.requireIdle && (snapshot.generating
      || (await observeGeminiApprovalCard(state.page, state.controller.signal)).cardCount > 0)) {
      throw new Error("Gemini Task conversation is active; use web steer");
    }
    // A selected connector chip leaves a separator space in the composer; only
    // real text blocks a new turn (the post-insert check allows the same space).
    const blockingText = snapshot.selectedConnectors.length > 0 ? snapshot.composerText.trim() : snapshot.composerText;
    if (snapshot.composerCount !== 1 || !snapshot.composerEditable || blockingText.length > 0
      || (nativeChat && snapshot.selectedConnectors.length > 0)) {
      throw new Error("Gemini composer is not empty and ready for a new turn");
    }
    const baselineUserCount = snapshot.userMessages.length;
    const baselineAssistantCount = snapshot.assistantMessages.length;
    const focused = await state.page.evaluate<undefined, GeminiComposerFocus>(
      focusGeminiComposer.toString(), undefined, state.controller.signal, "input",
    );
    geminiDiagnostic("web_prompt_focus_observed", { composer_count: focused.count, focused: focused.focused,
      draft_chars: focused.text.length });
    if (focused.count !== 1 || !focused.focused || focused.text.length > 0) {
      throw new Error("Gemini composer focus could not be verified");
    }
    if (nativeChat) {
      snapshot = await this.observe(state);
      this.assertNativeSteeringTarget(state, snapshot, steering!.turn);
      assertSteeringHistory();
      if (!snapshot.composerFocused || snapshot.composerText || snapshot.selectedConnectors.length
        || snapshot.userMessages.length !== baselineUserCount) {
        throw new Error("Gemini native steering composer or history changed before input");
      }
      nativeDraftOwner = current => this.ownsNativeSteeringComposer(state, current, steering!.turn)
        && current.userMessages.length === baselineUserCount;
    }
    // Store the exact route and text before any input. The chip is observed
    // separately from the editable body; only a matching chip may be cleared.
    draft = this.drafts.begin(snapshot.url, "prompt", input.prompt,
      snapshot.selectedConnectors.length === 1 ? snapshot.selectedConnectors[0] : undefined);
    boundary = "prompt";
    geminiDiagnostic("web_prompt_insert_started", { text_chars: input.prompt.length,
      connector_count: snapshot.selectedConnectors.length });
    await state.page.insertFocusedText(input.prompt, state.controller.signal);
    snapshot = await this.observe(state);
    this.assertPreparationConversation(state, snapshot);
    assertSteeringHistory();
    if (steering && snapshot.userMessages.length !== baselineUserCount) {
      throw new Error("Gemini Task history changed before steering Send");
    }
    const textMatches = snapshot.composerText === input.prompt
      || (snapshot.selectedConnectors.length > 0 && snapshot.composerText.replace(/^\s+/, "") === input.prompt);
    geminiDiagnostic("web_prompt_insert_observed", { exact_readback: textMatches,
      composer_count: snapshot.composerCount, focused: snapshot.composerFocused,
      observed_chars: snapshot.composerText.length, duration_ms: Date.now() - started });
    if (snapshot.composerCount !== 1 || !snapshot.composerFocused || !textMatches) {
      throw new Error("Gemini composer did not preserve the exact prompt text");
    }
    if (nativeChat) {
      const ready = (current: GeminiPageSnapshot) => {
        if (!state.conversationId && current.conversationId && state.createdHere
          && geminiAcceptedPrompt(current, steering!.turn) === "exact") this.assertConversation(state, current, true);
        this.assertNativeSteeringTarget(state, current, steering!.turn);
        if (!current.composerFocused || current.composerText !== input.prompt
          || current.userMessages.length !== baselineUserCount) {
          throw new Error("Gemini native steering draft or history changed before Send");
        }
        return current.nativeSendCount === 1 && current.nativeSendPoint ? current : undefined;
      };
      if (!ready(snapshot)) {
        // Stop can be the only control until text is entered. Observe its
        // native transition; neither Enter nor a Stop click is a fallback.
        boundary = "native_send_ready";
        try {
          snapshot = await observePageTransition(state.page, async (page, signal) => {
            snapshot = await page.evaluate<undefined, GeminiPageSnapshot>(observeGeminiPageSource, undefined, signal);
            return ready(snapshot);
          }, { idleTimeoutMs: GEMINI_UI_SELECTION_TIMEOUT_MS }, state.controller.signal);
        } catch (error) {
          if (!(error instanceof BrowserPageTransitionTimeoutError)) throw error;
          geminiDiagnostic("web_steering_control_unavailable", {
            stop_count: snapshot.stopControlCount, send_count: snapshot.nativeSendCount ?? 0,
            generating: snapshot.generating,
          });
          throw new Error("Gemini Chat native Send did not become uniquely enabled during generation", { cause: error });
        }
      }
    }
    const selectedConnector = snapshot.selectedConnectors.length === 1 ? snapshot.selectedConnectors[0] : undefined;
    // Capture the actual selected model from the last verified pre-send UI
    // snapshot. Request model is distinct from observed; absence means unknown.
    const observedModelLabel = snapshot.selectedModelLabel?.trim() || undefined;
    const modelObservedAt = observedModelLabel ? new Date().toISOString() : undefined;
    const requestedModel = model?.trim() || undefined;
    const modelObservation: TurnModelObservation = observedModelLabel
      ? Object.freeze({
          ...(requestedModel ? { requested: requestedModel } : {}),
          observed: observedModelLabel,
          ...(selectedModel?.selectionId && selectedModel.displayName.trim() === observedModelLabel
            ? { observedSelectionId: selectedModel.selectionId } : {}),
          observedAt: modelObservedAt!,
          source: "pre_send_ui" as const,
        })
      : Object.freeze({
          ...(requestedModel ? { requested: requestedModel } : {}),
          source: "unobserved" as const,
        });
    const checkpoint: GeminiPromptCheckpoint = { prompt: input.prompt, baselineUserCount,
      baselineAssistantCount: steering ? snapshot.assistantMessages.length : baselineAssistantCount,
      ...(selectedConnector ? { selectedConnector } : {}) };
    const steeringCheckpoint = steering ? { ...checkpoint, ...(steering.steeringId !== undefined ? { steeringId: steering.steeringId } : {}) } : undefined;
    const steered = steering && steeringCheckpoint
      ? { ...steering.turn, steering: [...(steering.turn.steering ?? []), steeringCheckpoint] } : undefined;
    if (steered && !validGeminiSteeringCheckpoints(steered)) {
      throw new Error("Gemini Task steering checkpoint conflicts with the observed history");
    }
    if (!steering && !state.turns.size && state.session.accountFingerprint) {
      state.renameFence = new HistoryRenameFence(state.surface, state.controller.signal);
    }
    // Gemini can reset the mode after it was verified (a late route change
    // while the connector is attached). Refuse only when the mode control
    // itself shows another mode: a saved Task keeps an /app/ route.
    if (!steering && snapshot.explicitMode && snapshot.explicitMode !== session.mode) {
      geminiDiagnostic("web_send_mode_mismatch", { mode: session.mode, observed_mode: snapshot.explicitMode });
      throw new Error(`Gemini switched to ${snapshot.explicitMode} mode before sending; nothing was sent`);
    }
    submissionStarted = true;
    boundary = "send";
    geminiDiagnostic("web_send_activation_started", { mode: session.mode, observed_mode: snapshot.explicitMode ?? "unknown",
      text_chars: input.prompt.length });
    if (nativeChat) {
      const point = snapshot.nativeSendPoint!;
      try {
        await state.page.pointerClick(point, state.controller.signal, async () => {
          try {
            const current = await this.observe(state);
            this.assertNativeSteeringTarget(state, current, steering!.turn);
            return Boolean(current.nativeSendCount === 1 && current.nativeSendPoint && current.nativeSendPoint.x === point.x && current.nativeSendPoint.y === point.y
              && current.composerFocused && current.composerText === input.prompt && !current.selectedConnectors.length
              && current.userMessages.length === baselineUserCount
              && current.assistantMessages.length === checkpoint.baselineAssistantCount
              && !steering!.turn.approvalDispatch && geminiAcceptedPrompt(current, steering!.turn));
          } catch { return false; }
        });
      } catch (error) {
        if (error instanceof BrowserPointerTargetChangedError) submissionStarted = false;
        throw error;
      }
    } else await state.page.pressKey("ENTER", state.controller.signal);
    geminiDiagnostic("web_send_activation_dispatched", { mode: session.mode });
    boundary = "acceptance";
    snapshot = await this.waitForAcceptedPrompt(
      state.page, state, steered ?? checkpoint, state.controller.signal, nativeChat,
    );
    this.assertConversation(state, snapshot, true);
    geminiDiagnostic("web_turn_acceptance_observed", { user_count: snapshot.userMessages.length,
      assistant_count: snapshot.assistantMessages.length, duration_ms: Date.now() - started });
    submissionAccepted = true;
    const id = steering?.turn.id ?? randomUUID();
    const now = new Date().toISOString();
    const connectorBodyFingerprint = steering
      ? geminiConnectorBodyFingerprint(steering.turn.selectedConnector, steering.turn.prompt)
      : geminiConnectorBodyFingerprint(selectedConnector, input.prompt);
    const turn: DelegationTurn = Object.freeze({
      id,
      sessionId: session.id,
      status: "running",
      prompt: steering?.turn.prompt ?? input.prompt,
      submissionState: "submitted",
      ...(session.mode === "chat" ? { answerProgress: {} } : {}),
      ...(connectorBodyFingerprint ? { connectorBodyFingerprint } : {}),
      modelObservation: steering?.turn.modelObservation ?? modelObservation,
      createdAt: steering?.turn.createdAt ?? now,
      updatedAt: now,
    });
    const acceptedDetail = snapshot.userMessageDetails?.[baselineUserCount];
    const acceptedAuthor = session.mode === "task" && !steering && acceptedDetail?.elementKey
      && geminiPromptAt(snapshot, baselineUserCount, input.prompt, selectedConnector) === "exact"
      ? { elementKey: acceptedDetail.elementKey, bodyFingerprint: conversationBodyFingerprint(acceptedDetail.content) } : undefined;
    if (steering && steered) {
      steering.turn.steering = steered.steering;
    } else state.turns.set(id, {
      id,
      prompt: input.prompt,
      liveLeaseOwned: true,
      createdAt: now,
      baselineUserCount,
      baselineAssistantCount,
      ...(acceptedAuthor ? { acceptedAuthor } : {}),
      ...(selectedConnector ? { selectedConnector } : {}),
      modelObservation,
    });
    geminiDiagnostic("web_turn_submitted", { mode: session.mode,
      lease_fingerprint: diagnosticFingerprint(state.surface.leaseId), turn_fingerprint: diagnosticFingerprint(id),
      submission_confirmed: true, duration_ms: Date.now() - started });
    return turn;
    } catch (error) {
      if (!steering) delete state.renameFence;
      geminiDiagnostic("web_turn_submit_failed", { mode: session.mode, phase: boundary,
        state: submissionStarted ? "unconfirmed" : "not_submitted",
        reason_class: geminiFailureReason(error, boundary), duration_ms: Date.now() - started });
      if (!submissionStarted && (draft || mention) && !state.controller.signal.aborted) {
        try {
          let snapshot = await this.observe(state);
          if (draft && nativeDraftOwner?.(snapshot) && snapshot.composerText === draft.text
            && state.conversationId && draft.route !== snapshot.url) {
            draft = this.drafts.bindAcceptedRoute(draft, snapshot.url);
          }
          const cleaned = draft && await this.clearDraft(state, draft, snapshot, nativeDraftOwner);
          if (cleaned) snapshot = cleaned;
          // A prompt clear may remove its text while leaving a connector chip.
          // Verify the mention separately; never discard its recovery record
          // merely because the prompt was cleared.
          if (mention && (!draft || cleaned || !snapshot.composerText.trim())) {
            await this.clearDraft(state, mention, snapshot);
          }
        } catch { /* Preserve the recovery record and original failure. */ }
      }
      if (!submissionStarted && isExistingDraftError(error)) this.lastExistingDraft = error.draft;
      if (nativeChat && submissionStarted) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new DelegationProviderFailureError(detail, classifyDelegationFailure({ detail, submissionState: "unconfirmed" }));
      }
      if (submissionStarted || error instanceof DelegationProviderFailureError || isExistingDraftError(error)) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new DelegationProviderFailureError(detail,
        classifyDelegationFailure({ detail, submissionState: "not_submitted" }));
    } finally {
      // A local clear is not durable proof: Gemini can restore its saved draft
      // on navigation. Only an accepted send retires the records used here.
      if (draft) this.drafts.finish(draft, submissionAccepted);
      if (mention) this.drafts.finish(mention, submissionAccepted);
      if (submissionAccepted) {
        for (const record of state.recoveredDrafts.values()) this.drafts.finish(record, true);
        state.recoveredDrafts.clear();
      }
    }
  }

  consumeExistingDraft(): ExistingDraftSummary | undefined {
    const draft = this.lastExistingDraft;
    this.lastExistingDraft = undefined;
    return draft;
  }

  private async prepareExistingDraft(state: Pick<GeminiSessionState, "page" | "controller" | "recoveredDrafts">, snapshot: GeminiPageSnapshot, replace: boolean): Promise<GeminiPageSnapshot> {
    snapshot = await this.recoverDraft(state, snapshot);
    const ready = (current: GeminiPageSnapshot) => current.composerCount === 1 && current.composerEditable
      && !current.loginRequired && !current.pageError;
    const empty = (current: GeminiPageSnapshot) => current.composerText === "" && current.selectedConnectors.length === 0;
    if (!ready(snapshot)) throw new Error("Gemini composer is not uniquely available");
    if (empty(snapshot)) return snapshot;
    const draft = summarizeExistingDraft([...snapshot.selectedConnectors.map(name => "@" + name),
      ...(snapshot.composerText ? [snapshot.composerText] : [])].join(" "));
    if (!replace || snapshot.generating) throw new ExistingDraftError(draft);
    const route = snapshot.url;
    const signal = state.controller.signal;
    const focus = await state.page.evaluate<undefined, GeminiComposerFocus>(focusGeminiComposer.toString(), undefined, signal, "input");
    const focused = await this.observe(state);
    if (focus.count !== 1 || !focus.focused || !ready(focused) || !focused.composerFocused
      || focused.url !== route || focused.generating || focused.composerText !== snapshot.composerText
      || JSON.stringify(focused.selectedConnectors) !== JSON.stringify(snapshot.selectedConnectors)) {
      throw new Error("Gemini existing draft focus or ownership changed before clearing");
    }
    await state.page.clearFocusedEditable(signal);
    const after = await this.observe(state);
    if (after.url !== route || !ready(after) || !empty(after)) {
      throw new Error("Gemini existing composer draft could not be cleared");
    }
    return after;
  }

  private async clearDraft(state: Pick<GeminiSessionState, "page" | "controller">,
    record: Pick<ComposerDraftRecord, "route" | "kind" | "text" | "connectorName">, snapshot: GeminiPageSnapshot,
    nativeDraftOwner?: (current: GeminiPageSnapshot) => boolean): Promise<GeminiPageSnapshot | undefined> {
    return clearOwnedTextDraft(record, snapshot, current => ({
      route: current.url,
      // The editor readback intentionally excludes selected connector chips.
      // During pre-submit cleanup, an exact recorded mention plus its sole
      // selected chip and *no other body text* proves the entire owned draft.
      text: record.kind === "mention" && record.connectorName
        && current.selectedConnectors.length === 1 && current.selectedConnectors[0] === record.connectorName
        && !current.composerText.trim() ? record.text : current.composerText,
      focused: current.composerFocused, connectors: current.selectedConnectors, chipSeparator: true,
      // A caller can supply a more specific ownership check. Only native
      // steering allows clearing during generation.
      editable: current.composerCount === 1 && current.composerEditable && !current.loginRequired
        && (nativeDraftOwner ? nativeDraftOwner(current) : !current.generating),
    }), async focus => {
      if (focus) await state.page.evaluate<undefined, GeminiComposerFocus>(focusGeminiComposer.toString(), undefined, state.controller.signal, "input");
      return this.observe(state);
    }, () => state.page.clearFocusedEditable(state.controller.signal));
  }

  private async recoverDraft(state: Pick<GeminiSessionState, "page" | "controller" | "recoveredDrafts">, snapshot: GeminiPageSnapshot): Promise<GeminiPageSnapshot> {
    if ((!snapshot.composerText && snapshot.selectedConnectors.length === 0) || snapshot.generating) return snapshot;
    const recovered = await this.drafts.recover(snapshot.url, async record => {
      // A stale prompt record cannot authorize clearing an empty body while a
      // separate, still-selected mention may require its own exact recovery.
      if (record.kind === "prompt" && snapshot.selectedConnectors.length > 0 && !snapshot.composerText.trim()) return undefined;
      const cleared = await this.clearDraft(state, record, snapshot);
      if (!cleared || cleared === snapshot) return undefined;
      state.recoveredDrafts.set(record.id, record);
      return cleared;
    });
    if (recovered) return recovered;
    const landing = (current: GeminiPageSnapshot) => !current.generating && !current.pageError
      && !current.selectedConnectors.length && !current.userMessages.length && !current.assistantMessages.length
      && validGeminiConversationUrl(current.url, this.entrypoint) && !observedConversationUrl(current, this.entrypoint);
    if (!snapshot.composerText || !landing(snapshot)) return snapshot;
    // Gemini can restore a previously submitted prompt on a new-chat landing page.
    // Accepted sends retire their draft files, so use the durable submission receipt.
    const text = normalizeComposerDraftText(snapshot.composerText);
    const account = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
    const submitted = this.options.listTranscripts?.().some(({ session, turns }) =>
      session.providerId === this.id && session.profileSlot === this.options.profileSlot
      && (!session.accountFingerprint || session.accountFingerprint === account)
      && turns.some(turn => turn.submissionState === "submitted" && normalizeComposerDraftText(turn.prompt) === text));
    if (!submitted) return snapshot;
    return await this.clearDraft(state, { route: snapshot.url, kind: "prompt", text }, snapshot,
      current => landing(current) && geminiAccountFingerprintFromEmail(current.accountEmail) === account) ?? snapshot;
  }

  /** Read-only ownership check used again inside the paced pointer dispatch. */
  private approvalAuthor(state: GeminiSessionState, snapshot: GeminiPageSnapshot, turn: GeminiTurnState): number | undefined {
    if (state.closing || snapshot.loginRequired || snapshot.pageError
      || snapshot.explicitModeAmbiguous || (state.session.mode === "task" && snapshot.explicitMode === "chat")) return undefined;
    const account = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
    const exactUrl = state.conversationUrl !== undefined && snapshot.url === state.conversationUrl;
    const exactId = state.conversationId !== undefined && snapshot.conversationId === state.conversationId;
    if ((state.session.accountFingerprint && account && account !== state.session.accountFingerprint)
      || !validGeminiConversationUrl(snapshot.url, this.entrypoint)
      || (state.conversationId && !exactId && !(exactUrl && snapshot.conversationId === undefined))
      || (state.conversationUrl && !state.conversationId && !exactUrl)) return undefined;
    const liveProof = state.session.mode === "task" && (exactId || exactUrl)
      && account !== undefined && account === state.session.accountFingerprint;
    return geminiApprovalAuthorIndex(snapshot, turn, liveProof);
  }

  async turnRevision(session: DelegationSession, turnId: string, recoveryRecord?: ArchivedDelegationTranscript): Promise<number> {
    const state = this.requireSession(session);
    const turn = await this.observeTurn(session, turnId, false, recoveryRecord);
    const turnState = state.turns.get(turnId);
    const approvalFingerprint = turnState?.observedApprovalFingerprint;
    // Wake once when the state settles, so the wait gets a deadline, and once when it is confirmed.
    const unconfirmed = turn?.status === "running" && turnState?.unconfirmed
      ? { reason: turnState.unconfirmed.reason, confirmed: unprovenSettledRemaining(turnState) === 0 } : undefined;
    // Only observable turn boundaries participate. Streaming answer text and
    // updatedAt change during generation, but must never wake the outer Task
    // observer. Final text is included only after the adapter accepts it.
    const revision = JSON.stringify({
      status: turn?.status ?? "missing",
      ...((turn?.status === "running" || turn?.status === "waiting_approval") && approvalFingerprint
        ? { approvalFingerprint } : {}),
      ...(unconfirmed ? { unconfirmed } : {}),
      ...(turn?.status === "waiting_approval" ? { approval: turn.pendingApproval } : {}),
      ...(turn?.answerProgress?.lastGrowthAt ? { lastGrowthAt: turn.answerProgress.lastGrowthAt } : {}),
      ...(turn?.status === "completed" ? { answer: turn.answer } : {}),
      ...(turn?.status === "failed" ? { error: turn.error, failure: turn.failure } : {}),
    });
    return createHash("sha256").update(revision).digest().readUIntBE(0, 6);
  }

  async waitForTurnChange(session: DelegationSession, turnId: string, revision: number, signal?: AbortSignal,
    recoveryRecord?: ArchivedDelegationTranscript): Promise<void> {
    const state = this.requireSession(session);
    const owner = signal ? AbortSignal.any([signal, state.controller.signal]) : state.controller.signal;
    const waitForSemanticChange = async (waitSignal: AbortSignal): Promise<void> => {
      // Subscribe to the generic DOM clock *before* inspecting the turn. A DOM
      // change during inspection then wakes the next wait without a lost event.
      let domRevision = await state.page.mutationRevision(waitSignal);
      for (;;) {
        waitSignal.throwIfAborted();
        if (await this.turnRevision(session, turnId, recoveryRecord) !== revision) return;
        waitSignal.throwIfAborted();
        domRevision = await state.page.waitForDomMutation(domRevision, waitSignal);
      }
    };
    const turnState = state.turns.get(turnId);
    const dispatch = turnState?.approvalDispatch;
    const remaining = dispatch ? dispatch.sentAt + APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS - Date.now()
      : unprovenSettledRemaining(turnState);
    // Keep the approval-dispatch and settled-confirmation deadlines; generic DOM changes are
    // rechecked with the existing turn/approval recognizers before returning.
    if (remaining !== undefined) {
      if (remaining <= 0) return;
      await waitForUiRecheck(waitForSemanticChange, owner, remaining);
      return;
    }
    await waitForSemanticChange(owner);
  }

  async observeTurn(session: DelegationSession, turnId: string, readOnly = false,
    recoveryRecord?: ArchivedDelegationTranscript): Promise<DelegationTurn | undefined> {
    const state = this.requireSession(session);
    const turnState = state.turns.get(turnId);
    if (!turnState) return undefined;
    delete turnState.observedApprovalFingerprint;
    const beforeSteering = turnState.steering;
    const snapshot = await state.page.evaluate<boolean, GeminiPageSnapshot>(
      observeGeminiTurnPageSource, session.mode === "task", state.controller.signal,
    );
    // Do not settle the original answer while the additional Send is being
    // proved. The bounded Send observation does not depend on this observer.
    if (turnState.nativeSteering) {
      await turnState.nativeSteering.result;
      return this.observeTurn(session, turnId, readOnly, recoveryRecord);
    }
    if (beforeSteering !== turnState.steering) return this.observeTurn(session, turnId, readOnly, recoveryRecord);
    if (snapshot.activityKey !== turnState.activityKey) {
      if (snapshot.activityKey !== undefined) turnState.activityKey = snapshot.activityKey;
      this.options.onActivity?.();
    }
    const previousUnconfirmed = turnState.unconfirmed;
    delete turnState.unconfirmed;
    const now = new Date().toISOString();
    const connectorBodyFingerprint = geminiConnectorBodyFingerprint(turnState.selectedConnector, turnState.prompt);
    const connector = connectorBodyFingerprint ? { connectorBodyFingerprint } : {};
    if (snapshot.loginRequired) {
      if (session.mode === "chat") turnState.nativeSteeringSettled = true;
      const failure = classifyDelegationFailure({ detail: "Google login required", submissionState: "submitted" });
      return Object.freeze({
        id: turnId, sessionId: session.id, status: "failed", prompt: turnState.prompt,
        ...connector,
        error: "Google login is required in the Gemini browser profile", ...failure, failure,
        createdAt: turnState.createdAt, updatedAt: now, completedAt: now,
      });
    }
    if (snapshot.pageError) {
      if (session.mode === "chat") turnState.nativeSteeringSettled = true;
      const failure = classifyDelegationFailure({ detail: snapshot.pageError, submissionState: "submitted" });
      return Object.freeze({
        id: turnId, sessionId: session.id, status: "failed", prompt: turnState.prompt,
        ...connector,
        error: snapshot.pageError, ...failure, failure, createdAt: turnState.createdAt, updatedAt: now, completedAt: now,
      });
    }
    const ownsPrompt = geminiAcceptedPrompt(snapshot, turnState) !== undefined;
    try {
      this.assertConversation(state, snapshot, ownsPrompt);
    } catch (error) {
      if (session.mode === "chat") turnState.nativeSteeringSettled = true;
      const detail = error instanceof Error ? error.message : String(error);
      const failure = classifyDelegationFailure({ detail, submissionState: "submitted" });
      return Object.freeze({
        id: turnId, sessionId: session.id, status: "failed", prompt: turnState.prompt,
        ...connector,
        error: detail, ...failure, failure,
        createdAt: turnState.createdAt, updatedAt: now, completedAt: now,
      });
    }
    // Each recorded choice or accepted steering instruction starts a new
    // response segment. Never finish on an earlier answer while the latest
    // instruction's response has yet to appear.
    const latest = turnState.steering?.at(-1) ?? turnState;
    const responseBaseline = Math.max(latest.baselineAssistantCount, turnState.baselineAssistantCount
      + latest.baselineUserCount - turnState.baselineUserCount);
    const trailingApprovalChoices = approvalChoicesAfter(snapshot, latest.baselineUserCount);
    const response = snapshot.assistantMessages.slice(responseBaseline
      + trailingApprovalChoices).at(-1);
    const responseFingerprint = response?.text ? createHash("sha256").update(response.text).digest("hex") : undefined;
    const approval = geminiApprovalObservation(snapshot.approval);
    if (approval.cardFingerprint) turnState.observedApprovalFingerprint = approval.cardFingerprint;
    if (session.mode === "chat" && ownsPrompt && !approval.cardCount && !response?.failed
      && (responseFingerprint === undefined || responseFingerprint !== turnState.approvalBodyFingerprint)) {
      const chars = response?.text.trim().length ?? 0;
      const progress = turnState.answerProgress ??= { chars: 0 };
      if (chars > progress.chars) {
        if (!progress.lastGrowthAt) {
          geminiDiagnostic("web_turn_first_answer_observed", { mode: session.mode,
            duration_ms: Date.now() - Date.parse(turnState.createdAt),
            lease_fingerprint: diagnosticFingerprint(state.surface.leaseId), turn_fingerprint: diagnosticFingerprint(turnId) });
        }
        progress.lastGrowthAt = now;
      }
      progress.chars = chars;
    }
    const lastGrowthAt = turnState.answerProgress?.lastGrowthAt;
    const base = { id: turnId, sessionId: session.id, prompt: turnState.prompt,
      submissionState: "submitted" as const, ...connector,
      ...(session.mode === "chat" ? { answerProgress: lastGrowthAt ? { lastGrowthAt } : {} } : {}),
      ...(turnState.modelObservation ? { modelObservation: turnState.modelObservation } : {}),
      createdAt: turnState.createdAt, updatedAt: now };
    if (turnState.approvalDispatch?.inFlight) return Object.freeze({ ...base, status: "running" });
    if (approval.cardCount > 0) {
      if (responseFingerprint) turnState.approvalBodyFingerprint = responseFingerprint;
      const approvalAuthor = this.approvalAuthor(state, snapshot, turnState);
      const ownsApproval = approvalAuthor !== undefined;
      const choices = ownsApproval ? approvalChoicesAfter(snapshot, approvalAuthor) : 0;
      // The durable author segment is independent of the visible prefix.
      // Keep using the existing fingerprint receipt format, including on
      // restore: without a distinct tool-call ID a changed card is not a
      // proven new request within that same segment.
      const segment = latest.baselineUserCount + choices;
      const segmentKey = approval.elementKey
        ? createHash("sha256").update("gemini-approval-segment:" + segment).digest("hex").slice(0, 24) : undefined;
      const unidentifiedKey = segmentKey
        ? createHash("sha256").update("gemini-approval-unidentified:" + segment).digest("hex").slice(0, 24) : undefined;
      const attemptedLive = turnState.approvalAttempts?.some(attempt =>
        attempt.elementKey === approval.elementKey
        || (attempt.callFingerprint !== undefined && attempt.callFingerprint === approval.callFingerprint)
        // A remount or changed body is not proof of a new request. Within the
        // same author segment, only distinct provider call IDs prove that.
        || (segment <= attempt.segment && !(attempt.callFingerprint && approval.callFingerprint
          && attempt.callFingerprint !== approval.callFingerprint)));
      const attempted = turnState.approvalAttemptedFingerprints;
      const dispatch = turnState.approvalDispatch;
      if (dispatch && approval.cardCount === 1 && (dispatch.fingerprint === approval.cardFingerprint
        || (dispatch.elementKey !== undefined && dispatch.elementKey === approval.elementKey))
        && Date.now() - dispatch.sentAt < APPROVAL_DISPATCH_OBSERVATION_TIMEOUT_MS) {
        return Object.freeze({ ...base, status: "running" });
      }
      const policy = readOnly ? "off" : this.options.approvalPolicy ?? "off";
      let reason: DelegationPendingApproval["reason"] = policy === "off" ? "disabled"
        : approval.cardCount !== 1 || !ownsApproval ? "ambiguous" : "unrecognized";
      if (policy !== "off" && ownsApproval && approval.cardCount === 1 && approval.cardFingerprint) {
        if (attemptedLive || attempted?.includes(approval.cardFingerprint)
          || (segmentKey && !approval.callFingerprint && attempted?.includes(segmentKey))
          || (unidentifiedKey && attempted?.includes(unidentifiedKey))
          || (approval.callFingerprint && attempted?.includes(approval.callFingerprint))) {
          delete turnState.approvalDispatch;
          reason = "dispatch_unconfirmed";
        }
        else {
          // Consume the opportunity before dispatch; never automatically retry an
          // uncertain input or the same visible card on a later observation.
          turnState.approvalAttemptedFingerprints = [...(attempted ?? []), approval.cardFingerprint,
            ...(segmentKey ? [segmentKey] : []),
            ...(approval.callFingerprint ? [approval.callFingerprint] : unidentifiedKey ? [unidentifiedKey] : [])];
          if (approval.elementKey) turnState.approvalAttempts = [...(turnState.approvalAttempts ?? []),
            { elementKey: approval.elementKey, ...(approval.callFingerprint ? { callFingerprint: approval.callFingerprint } : {}), segment }];
          // A concurrent observation (the wait loop) must see the in-flight
          // click as a pending dispatch, not as an unconfirmed one.
          const inFlight = { fingerprint: approval.cardFingerprint,
            ...(approval.elementKey ? { elementKey: approval.elementKey } : {}), sentAt: Date.now(), inFlight: true as const };
          turnState.approvalDispatch = inFlight;
          // A newer card's dispatch belongs to its own observation.
          const settle = () => { if (turnState.approvalDispatch === inFlight) delete turnState.approvalDispatch; };
          try {
            const action = await approveGeminiToolCall(state.page, policy, state.controller.signal, approval, async () => {
              const current = await state.page.evaluate<undefined, GeminiPageSnapshot>(
                observeGeminiTurnPageSource, undefined, state.controller.signal);
              if (state.closing || beforeSteering !== turnState.steering
                || this.approvalAuthor(state, current, turnState) === undefined) return undefined;
              return current.approval;
            });
            if (action.phase === "dispatch_sent") {
              turnState.approvalDispatch = { fingerprint: inFlight.fingerprint,
                ...(inFlight.elementKey ? { elementKey: inFlight.elementKey } : {}), sentAt: Date.now() };
              return Object.freeze({ ...base, status: "running" });
            }
            settle();
            if (action.phase === "ambiguous" || action.phase === "unreachable") reason = "ambiguous";
          } catch (error) {
            settle();
            if (state.controller.signal.aborted) throw error;
            geminiDiagnostic("web_approval_click_failed", { reason_class: geminiFailureReason(error, "approval_click") });
            reason = "dispatch_unconfirmed";
          }
        }
      }
      const connectorName = approval.connectorName ?? turnState.selectedConnector ?? this.connectorName;
      // Content-free decision evidence: why this card was left for the owner.
      geminiDiagnostic("web_approval_pending", { reason, policy, owns_turn: ownsApproval,
        fingerprint_present: approval.cardFingerprint !== undefined, card_count: approval.cardCount,
        deny_count: approval.denyCount, allow_count: approval.allowCount, allow_once_count: approval.allowOnceCount,
        allow_conversation_count: approval.allowConversationCount, always_allow_count: approval.alwaysAllowCount,
        unknown_count: approval.unknownCount, tool_name_present: approval.toolName !== undefined,
        ...(ownsApproval ? {} : { ...geminiOwnershipEvidence(snapshot, turnState.baselineUserCount, turnState.prompt),
          accepted_author_known: turnState.acceptedAuthor !== undefined,
          accepted_author_present: snapshot.userMessageDetails?.some(detail => detail.elementKey === turnState.acceptedAuthor?.elementKey
            && turnState.acceptedAuthor !== undefined) ?? false,
          card_author_known: approval.authorKey !== undefined }) });
      const pendingApproval: DelegationPendingApproval = Object.freeze({
        cardCount: approval.cardCount, reason,
        ...(connectorName ? { connectorName } : {}),
        ...(approval.toolName ? { toolName: approval.toolName } : {}),
      });
      return Object.freeze({ ...base, status: "waiting_approval", pendingApproval });
    }
    delete turnState.approvalDispatch;
    if (session.mode === "task") {
      if (!ownsPrompt) {
        const recovered = recoverShiftedTaskAnswer(state, snapshot, turnState, recoveryRecord);
        const reason = recovered.response && createHash("sha256").update(recovered.response.text).digest("hex") === turnState.approvalBodyFingerprint
          ? "approval_body" : recovered.reason;
        const changed = reportTaskCompletion(turnState, snapshot, "shifted", reason, snapshot.assistantMessages.at(-1), recoveryRecord, recovered.shapeEvidence);
        if (recovered.response && reason === "reconciled") {
          if (changed) geminiDiagnostic("web_turn_history_reconciled", { user_count: snapshot.userMessages.length,
            assistant_count: snapshot.assistantMessages.length, baseline_user_count: turnState.baselineUserCount });
          return Object.freeze({ ...base, status: "completed", answer: recovered.response.text, completedAt: now });
        }
        if (!snapshot.generating && !snapshot.stopControlCount && !snapshot.approval.cards.length
          && isUnprovenSettledTaskReason(reason)) {
          turnState.unconfirmed = previousUnconfirmed?.reason === reason
            ? previousUnconfirmed : { reason, since: Date.now() };
        }
      } else {
        const reason = responseFingerprint !== undefined && responseFingerprint === turnState.approvalBodyFingerprint
          ? "approval_body" : snapshot.generating ? "active_response" : taskResponseBlocker(response) ?? "completed";
        reportTaskCompletion(turnState, snapshot, "strict", reason, response);
      }
    }
    // An approval card can temporarily disappear while its text remains in the
    // apparent final response. Do not archive that text as a completed answer.
    if (!ownsPrompt || (responseFingerprint !== undefined && responseFingerprint === turnState.approvalBodyFingerprint)) {
      const mismatchState = snapshot.generating ? "generating" : "settled";
      if (!ownsPrompt && turnState.ownershipMismatchState !== mismatchState) {
        turnState.ownershipMismatchState = mismatchState;
        geminiDiagnostic("web_turn_ownership_unmatched", {
          owns_turn: false,
          ...geminiTurnBoundaryEvidence(snapshot, turnState),
        });
      }
      return Object.freeze({ ...base, status: "running" });
    }
    delete turnState.ownershipMismatchState;
    if (response?.failed) {
      delete state.renameFence;
      if (session.mode === "chat") turnState.nativeSteeringSettled = true;
      const failure = classifyDelegationFailure({ detail: response.text, submissionState: "submitted" });
      return Object.freeze({
        id: turnId, sessionId: session.id, status: "failed", prompt: turnState.prompt,
        ...connector,
        error: "Gemini reported an error while generating the response", ...failure, failure,
        createdAt: turnState.createdAt, updatedAt: now, completedAt: now,
      });
    }
    if (!response?.text.trim() || snapshot.generating
      || (session.mode === "task" ? !!taskResponseBlocker(response) : !response.complete)) {
      if (!snapshot.generating && !turnState.responseMismatchReported) {
        turnState.responseMismatchReported = true;
        geminiDiagnostic("web_turn_response_unmatched", {
          owns_turn: true,
          ...geminiTurnBoundaryEvidence(snapshot, turnState),
          response_baseline: responseBaseline + trailingApprovalChoices,
          response_present: response !== undefined,
          response_complete: session.mode === "task" ? taskResponseComplete(response) : response?.complete ?? false,
          response_chars: response?.text.trim().length ?? 0,
        });
      }
      if (snapshot.generating) delete turnState.responseMismatchReported;
      return Object.freeze({ ...base, status: "running" });
    }
    delete turnState.responseMismatchReported;
    if (session.mode === "chat") turnState.nativeSteeringSettled = true;
    return Object.freeze({
      id: turnId,
      sessionId: session.id,
      status: "completed",
      prompt: turnState.prompt,
      answer: response.text,
      submissionState: "submitted",
      ...connector,
      createdAt: turnState.createdAt,
      updatedAt: now,
      completedAt: now,
    });
  }

  getConversationId(session: DelegationSession): string | undefined {
    return this.requireSession(session).conversationId;
  }

  getConversationUrl(session: DelegationSession): string | undefined {
    return this.requireSession(session).conversationUrl;
  }

  getAccountFingerprint(session: DelegationSession): string | undefined {
    return this.requireSession(session).session.accountFingerprint;
  }

  getTurnCheckpoint(session: DelegationSession, turnId: string): GeminiTurnCheckpoint | undefined {
    const turn = this.requireSession(session).turns.get(turnId);
    if (!turn) return undefined;
    return Object.freeze({
      id: turn.id,
      prompt: turn.prompt,
      createdAt: turn.createdAt,
      baselineUserCount: turn.baselineUserCount,
      baselineAssistantCount: turn.baselineAssistantCount,
      ...(turn.selectedConnector ? { selectedConnector: turn.selectedConnector } : {}),
      ...(turn.modelObservation ? { modelObservation: turn.modelObservation } : {}),
      ...(turn.steering ? { steering: turn.steering.map(entry => ({ ...entry })) } : {}),
      ...(turn.approvalAttemptedFingerprints ? { approvalAttemptedFingerprints: [...turn.approvalAttemptedFingerprints] } : {}),
      ...(turn.approvalBodyFingerprint ? { approvalBodyFingerprint: turn.approvalBodyFingerprint } : {}),
    });
  }

  getObservationUnconfirmedReason(session: DelegationSession, turnId: string): string | undefined {
    const turn = this.requireSession(session).turns.get(turnId);
    return unprovenSettledRemaining(turn) === 0 ? turn?.unconfirmed?.reason : undefined;
  }

  restoreTurn(session: DelegationSession, checkpoint: GeminiTurnCheckpoint): void {
    const state = this.requireSession(session);
    if (session.mode !== "task" || !checkpoint.id.trim() || !checkpoint.prompt.trim()
      || !Number.isSafeInteger(checkpoint.baselineUserCount) || checkpoint.baselineUserCount < 0
      || !Number.isSafeInteger(checkpoint.baselineAssistantCount) || checkpoint.baselineAssistantCount < 0
      || !validGeminiSteeringCheckpoints(checkpoint)) {
      throw new Error("Gemini Task turn checkpoint is invalid");
    }
    const existing = state.turns.get(checkpoint.id);
    if (existing) {
      if (existing.prompt !== checkpoint.prompt || existing.baselineUserCount !== checkpoint.baselineUserCount
        || existing.baselineAssistantCount !== checkpoint.baselineAssistantCount
        || JSON.stringify(existing.steering ?? []) !== JSON.stringify(checkpoint.steering ?? [])) {
        throw new Error("Gemini Task turn checkpoint conflicts with the active turn");
      }
      return;
    }
    state.turns.set(checkpoint.id, { ...checkpoint,
      ...(checkpoint.steering ? { steering: checkpoint.steering.map(entry => ({ ...entry })) } : {}) });
  }

  async steerTask(session: DelegationSession, turnId: string, instruction: string, steeringId?: string,
    attachments?: readonly BrowserMemoryFile[]): Promise<void> {
    const state = this.requireSession(session);
    const turn = state.turns.get(turnId);
    if (session.mode !== "task" || !turn) {
      throw new Error("Gemini Task turn is not owned by this session");
    }
    if (!instruction.trim()) throw new Error("Gemini Task steering instruction must be non-empty");
    // Steering uses the same pre-input ownership/mode readiness as follow-up;
    // the /app/ route heuristic alone cannot override a saved Task mode.
    await this.submitTurn(session, { prompt: instruction, ...(attachments?.length ? { attachments } : {}) }, { turn, ...(steeringId !== undefined ? { steeringId } : {}) });
  }

  async steerTurn(session: DelegationSession, turnId: string, instruction: string, operationId: string): Promise<GeminiNativeSteeringResult> {
    let state: GeminiSessionState;
    try { state = this.requireSession(session); }
    catch { return { status: "not_submitted", error: "Gemini session is not owned by this provider" }; }
    const turn = state.turns.get(turnId);
    if (session.mode !== "chat" || !turn || [...state.turns.keys()].at(-1) !== turnId
      || state.closing || !instruction.trim() || !operationId.trim()) {
      return { status: "not_submitted", error: "Gemini native steering requires the current owned Chat turn and instruction" };
    }
    const accepted = turn.steering?.find(entry => entry.steeringId === operationId);
    if (accepted) return accepted.prompt === instruction ? { status: "accepted" }
      : { status: "not_submitted", error: "Gemini steering operation ID already belongs to another instruction" };
    if (turn.nativeSteeringUncertain) return turn.nativeSteeringUncertain === operationId
      ? { status: "unknown", error: "Gemini steering delivery is unconfirmed; do not resend" }
      : { status: "not_submitted", error: "A prior Gemini steering delivery is unconfirmed; do not send another instruction" };
    if (turn.nativeSteering) {
      return turn.nativeSteering.id === operationId && turn.nativeSteering.instruction === instruction
        ? turn.nativeSteering.result
        : { status: "not_submitted", error: "Gemini steering already has an active operation" };
    }
    if (turn.nativeSteeringSettled || turn.approvalDispatch) {
      return { status: "not_submitted", error: "Gemini Chat turn is settled or an approval dispatch is active" };
    }
    const result = Promise.resolve().then(async (): Promise<GeminiNativeSteeringResult> => {
      try {
        await this.submitTurn(session, { prompt: instruction }, { turn, steeringId: operationId });
        return { status: "accepted" };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (error instanceof DelegationProviderFailureError && error.failure.submissionState === "unconfirmed") {
          turn.nativeSteeringUncertain = operationId;
          return { status: "unknown", error: detail };
        }
        return { status: "not_submitted", error: detail };
      } finally { delete turn.nativeSteering; }
    });
    turn.nativeSteering = { id: operationId, instruction, result };
    return result;
  }

  private ownsNativeSteeringComposer(state: GeminiSessionState, snapshot: GeminiPageSnapshot, turn: GeminiTurnState): boolean {
    const match = geminiAcceptedPrompt(snapshot, turn);
    // Gemini can keep a new chat on /app for the whole first response.
    // Only this freshly created surface with its exact first author qualifies.
    const routeOwned = state.conversationId ? snapshot.conversationId === state.conversationId
      : state.createdHere && !state.conversationUrl && !snapshot.conversationId
        && !observedConversationUrl(snapshot, this.entrypoint) && state.turns.size === 1
        && turn.baselineUserCount === 0 && match === "exact";
    return !state.closing && !turn.nativeSteeringSettled && !turn.approvalDispatch
      && [...state.turns.keys()].at(-1) === turn.id
      && !snapshot.loginRequired && !snapshot.pageError && validGeminiConversationUrl(snapshot.url, this.entrypoint)
      && routeOwned && Boolean(state.session.accountFingerprint && geminiAccountFingerprintFromEmail(snapshot.accountEmail) === state.session.accountFingerprint)
      && modeForConversation(snapshot, state.session.mode) === "chat"
      && geminiApprovalObservation(snapshot.approval).cardCount === 0
      && snapshot.composerCount === 1 && snapshot.composerEditable && snapshot.selectedConnectors.length === 0
      && match !== undefined;
  }

  private assertNativeSteeringTarget(state: GeminiSessionState, snapshot: GeminiPageSnapshot, turn: GeminiTurnState): void {
    // A visible Send says nothing about generation. A Stop control or a busy
    // response belonging to this turn must independently prove activity.
    if (!this.ownsNativeSteeringComposer(state, snapshot, turn)) {
      geminiDiagnostic("web_steering_composer_unavailable", {
        mode: state.session.mode, composer_count: snapshot.composerCount, composer_editable: snapshot.composerEditable,
        connector_count: snapshot.selectedConnectors.length, account_known: Boolean(snapshot.accountEmail),
        account_matches: Boolean(state.session.accountFingerprint && geminiAccountFingerprintFromEmail(snapshot.accountEmail) === state.session.accountFingerprint),
        conversation_matches: Boolean(state.conversationId && state.conversationId === snapshot.conversationId),
        generating: snapshot.generating, approval_card_count: geminiApprovalObservation(snapshot.approval).cardCount,
      });
      throw new Error("Gemini Chat native steering composer ownership is unverified");
    }
    if (!snapshot.generating || !(snapshot.stopControlCount === 1
      || snapshot.assistantMessages.slice(turn.baselineAssistantCount).some(message => message.busy))) {
      throw new Error("Gemini Chat original turn is no longer verifiably generating");
    }
  }

  async cancelTurn(session: DelegationSession, turnId: string): Promise<boolean> {
    const state = this.requireSession(session);
    const turn = state.turns.get(turnId);
    if (!turn || (session.mode === "chat" && !turn.liveLeaseOwned)) throw new Error("Gemini turn is not owned by this session");
    const owns = (current: GeminiPageSnapshot): boolean => {
      if (current.loginRequired || current.pageError) return false;
      const accepted = geminiAcceptedPrompt(current, turn);
      if (!accepted) return false;
      if (session.mode === "chat" && !state.conversationId && !state.conversationUrl
        && (!state.createdHere || state.turns.size !== 1 || turn.baselineUserCount !== 0
          || accepted !== "exact")) return false;
      try {
        this.assertConversation(state, current, true);
        return true;
      } catch {
        return false;
      }
    };
    const snapshot = await this.observe(state);
    const owned = owns(snapshot);
    if (!owned || !snapshot.generating || snapshot.stopControlCount !== 1 || !snapshot.stopControlPoint) {
      const promptMatched = owned || geminiAcceptedPrompt(snapshot, turn) !== undefined;
      geminiDiagnostic("web_cancel_unavailable", {
        owns_turn: owned, generating: snapshot.generating,
        stop_count: snapshot.stopControlCount, stop_point_present: Boolean(snapshot.stopControlPoint),
        login_required: snapshot.loginRequired, page_error: Boolean(snapshot.pageError),
        user_count: snapshot.userMessages.length, assistant_count: snapshot.assistantMessages.length,
        baseline_user_count: turn.baselineUserCount, baseline_assistant_count: turn.baselineAssistantCount,
        author_matched: promptMatched,
        ...(promptMatched ? {} : geminiOwnershipEvidence(snapshot, turn.baselineUserCount, turn.prompt)),
      });
      return false;
    }
    const point = snapshot.stopControlPoint;
    try {
      await state.page.pointerClick(point, state.controller.signal, async () => {
        try {
          const current = await this.observe(state);
          return Boolean(owns(current) && current.generating && current.stopControlCount === 1
            && current.stopControlPoint && current.stopControlPoint.x === point.x && current.stopControlPoint.y === point.y);
        } catch { return false; }
      });
    } catch (error) {
      if (error instanceof BrowserPointerTargetChangedError) return false;
      throw error;
    }
    // Gemini applies Stop asynchronously. Chat releases its slot either way, so bound its wait.
    const deadline = session.mode === "chat" ? AbortSignal.timeout(3_000) : undefined;
    const signal = deadline ? AbortSignal.any([state.controller.signal, deadline]) : state.controller.signal;
    try {
      while (true) {
        const current = await this.observe(state);
        if (!owns(current)) return false;
        if (!current.generating) return true;
        const revision = await state.page.mutationRevision(signal);
        const updated = await this.observe(state);
        if (!owns(updated)) return false;
        if (!updated.generating) return true;
        await state.page.waitForDomMutation(revision, signal);
      }
    } catch (error) {
      if (deadline?.aborted && !state.controller.signal.aborted) return false;
      throw error;
    }
  }

  async closeSession(session: DelegationSession): Promise<void> {
    const state = this.requireSession(session);
    state.closing = true;
    state.controller.abort(new DOMException("Gemini delegation session closed", "AbortError"));
    this.sessions.delete(session.id);
    await this.options.browserHost.release(state.surface.leaseId);
  }

  async discoverModels(session: DelegationSession): Promise<readonly ProviderModel[]> {
    const state = this.requireSession(session);
    if (state.minimumHistory) await this.waitForComposer(state.page, undefined, state.controller.signal, state.minimumHistory,
      current => this.preparationPending(state, current));
    return discoverGeminiModels(state.page, session.mode, state.controller.signal);
  }

  async approvePendingToolCall(
    session: DelegationSession,
    policy: GeminiApprovalPolicy,
  ): Promise<GeminiApprovalDispatch | GeminiApprovalObservation> {
    const state = this.requireSession(session);
    return approveGeminiToolCall(state.page, policy, state.controller.signal);
  }

  async observeApprovalProgress(
    session: DelegationSession,
    dispatch: GeminiApprovalDispatch,
  ): Promise<GeminiApprovalProgress> {
    const state = this.requireSession(session);
    return observeGeminiApprovalProgress(state.page, dispatch, state.controller.signal);
  }

  async inspectConversation(
    active: DelegationSession,
    record: ArchivedDelegationTranscript,
    signal?: AbortSignal,
  ): Promise<ConversationInspection> {
    const state = this.requireSession(active);
    const { session } = record;
    if (!hasRemoteCleanupReceipt(record) || session.providerId !== this.id || session.profileSlot !== this.options.profileSlot
      || !session.accountFingerprint || !session.conversationId || state.conversationId !== session.conversationId
      || state.closing || record.turns.some(unresolvedDelegationTurn)) return { state: "unproven" };
    const ownerSignal = signal ? AbortSignal.any([state.controller.signal, signal]) : state.controller.signal;
    ownerSignal.throwIfAborted();
    try {
      const snapshot = await this.observe(state, ownerSignal);
      const account = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
      const ownership = account && account === session.accountFingerprint
        ? this.inspectSnapshotOwnership(record, snapshot, account) : undefined;
      // An answer still being written is not recorded yet; the send is refused until it ends.
      if (ownership?.state === "user_continued") return snapshot.generating || snapshot.stopControlCount > 0
        ? { state: "unproven" } : { state: "user_continued", userTurns: geminiUserTurnsAfter(snapshot, ownership.shownAuthors!) };
      if (ownership?.state !== "owned") {
        const last = snapshot.assistantMessages.at(-1);
        const expected = session.ownershipReceipt?.authors.at(-1)?.answerFingerprint;
        const conversationFingerprint = historyConversationFingerprint("gemini", session.conversationId);
        geminiDiagnostic("web_history_ownership_unproven", {
          ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
          account_known: Boolean(account), account_matches: account === session.accountFingerprint,
          conversation_matches: snapshot.conversationId === session.conversationId,
          user_count: snapshot.userMessages.length, assistant_count: snapshot.assistantMessages.length,
          assistant_busy: last?.busy ?? false, assistant_complete: last?.complete ?? false, assistant_failed: last?.failed ?? false,
          answer_matches: expected === undefined || last !== undefined && conversationBodyFingerprint(last.text) === expected,
          generating: snapshot.generating, stop_count: snapshot.stopControlCount, composer_empty: !snapshot.composerText.trim(),
          connector_count: snapshot.selectedConnectors.length, approval_count: snapshot.approval.cards.length,
          login_required: snapshot.loginRequired, page_error: Boolean(snapshot.pageError),
        });
      }
      return { state: ownership?.state === "owned" ? "owned" : "unproven" };
    } catch (error) {
      if (ownerSignal.aborted) throw error;
      return { state: "unproven" };
    }
  }

  /** One best-effort prefix attempt on an eligible Tela-created saved lease
   * when observation ends or releases, verified by the immediate sidebar readback. */
  async renameCreatedConversation(record: ArchivedDelegationTranscript): Promise<"confirmed" | "rejected" | "unknown"> {
    const id = record.session.conversationId;
    const conversationFingerprint = historyConversationFingerprint("gemini", id);
    const skip = (skipReason: string, extra: Record<string, string | number | boolean> = {}) => {
      geminiDiagnostic("web_history_rename_skipped", {
        action: "rename", phase: "eligibility", mode: record.session.mode, skip_reason: skipReason,
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
        ...extra,
      });
    };
    if (record.session.providerId !== this.id) { skip("provider_mismatch"); return "unknown"; }
    if (record.session.kind === "temporary") { skip("temporary_chat"); return "unknown"; }
    if (record.session.kind !== "saved" || record.session.ownership !== "created") { skip("ownership_not_created"); return "unknown"; }
    if (record.session.historyPrefixConfirmedAt) { skip("already_confirmed"); return "confirmed"; }
    if (!id || record.session.profileSlot !== this.options.profileSlot) { skip("receipt_missing"); return "unknown"; }
    // Task archives have a logical ID distinct from the live provider lease.
    const byConversation = [...this.sessions.values()].filter(s => s.conversationId === id);
    if (byConversation.length === 0) { skip("lease_missing"); return "unknown"; }
    const open = byConversation.filter(s => !s.closing);
    if (open.length === 0) { skip("lease_closing"); return "unknown"; }
    if (open.length > 1) { skip("lease_ambiguous", { lease_count: open.length }); return "unknown"; }
    const state = open[0]!;
    const fence = state.renameFence;
    delete state.renameFence;
    if (!fence) { skip("fence_missing"); return "unknown"; }
    const latestTurn = record.turns.at(-1);
    const turn = latestTurn ? state.turns.get(latestTurn.id) : undefined;
    const signal = AbortSignal.any([state.controller.signal, AbortSignal.timeout(25000)]);
    const fencedSignal = fence.inputSignal ? AbortSignal.any([signal, fence.inputSignal]) : signal;
    const verifyRenameTarget = async (): Promise<"owned" | "user_continued" | "unproven"> => {
      if (state.closing || state.conversationId !== id) return "unproven";
      try {
        const snapshot = await this.observe(state, fencedSignal);
        const account = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
        if (record.session.accountFingerprint && (!account || account !== record.session.accountFingerprint)) return "unproven";
        if (snapshot.conversationId !== id || snapshot.loginRequired || snapshot.pageError) return "unproven";
        if (snapshot.generating || snapshot.stopControlCount > 0 || snapshot.assistantMessages.at(-1)?.busy
          || snapshot.composerText.trim() || snapshot.approval.cards.length > 0) return "unproven";
        if (record.session.ownershipReceipt && account) {
          return this.inspectSnapshotOwnership(record, snapshot, account).state;
        }
        return "owned";
      } catch (error) {
        if (fencedSignal.aborted) throw error;
        return "unproven";
      }
    };
    try {
      if (!fence.intact()) {
        geminiDiagnostic("web_history_mutation_unproven", {
          action: "rename", phase: "title", reason_class: "input_ownership_unproven",
          ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
        });
        return "unknown";
      }
      const title = await waitForGeminiHistoryTitle(
        state.surface,
        id,
        this.entrypoint,
        () => fence.intact(),
        fencedSignal,
        true,
        undefined,
        latestTurn ? { prompt: turn?.prompt ?? latestTurn.prompt, ...(turn?.selectedConnector ? { selectedConnector: turn.selectedConnector } : {}) } : undefined,
      );
      if (!title) return "unknown";
      if (hasAgentHistoryPrefix(title)) {
        skip("already_prefixed", {
          phase: "title", prefix_state: "present", title_length: title.length,
        });
        return "confirmed";
      }
      let ownershipReason: string | undefined;
      let saveOutcome: "confirmed" | "rejected" | "unknown" = "unknown";
      await mutateGeminiHistory(state.surface, id, "rename", title, this.entrypoint, async () => {
        ownershipReason = undefined;
        if (!fence.intact()) { ownershipReason = "input_ownership_unproven"; return false; }
        const ownership = await verifyRenameTarget();
        if (ownership !== "owned") {
          ownershipReason = ownership;
          return false;
        }
        if (!fence.intact()) { ownershipReason = "input_ownership_unproven"; return false; }
        return true;
      }, fencedSignal, () => ownershipReason, outcome => { saveOutcome = outcome; });
      return saveOutcome;
    } catch (error) {
      geminiDiagnostic("web_history_mutation_unproven", {
        action: "rename", phase: "title",
        reason_class: !fence.intact() ? "input_ownership_unproven" : geminiFailureReason(error, "title"),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      return "unknown";
    }
  }

  /** Confirm or attach `[Tela Agent]` prefixes from a freshly loaded sidebar. A page that made the
   * rename shows it even when the server did not keep it, so only a title present before any rename
   * on this new page is confirmed. A rename made here is confirmed by a later pass. */
  async repairPendingHistoryPrefixes(
    records: readonly ArchivedDelegationTranscript[],
    onConfirmed: (record: ArchivedDelegationTranscript) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (records.length === 0 || signal?.aborted) return;
    const surface = this.sharedCleanupSurface;
    const page = surface?.capability(BROWSER_PAGE_AUTOMATION);
    if (!surface || !page) return;
    const ownerSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30000)]);
    if (!this.sharedCleanupNavigated) {
      await surface.navigate(this.entrypoint);
      this.sharedCleanupNavigated = true;
      // The sidebar renders after navigation; the newest conversation is listed first.
      const newest = records.filter(record => record.session.conversationId).reduce<ArchivedDelegationTranscript | undefined>((latest, record) =>
        !latest || (record.session.lastActivityAt ?? "") > (latest.session.lastActivityAt ?? "") ? record : latest, undefined);
      if (newest) await waitForPageTransition(page, async (_, waitSignal) =>
        await observeGeminiHistoryTitle(surface, newest.session.conversationId!, this.entrypoint, waitSignal) ? true : undefined,
      {}, AbortSignal.any([ownerSignal, AbortSignal.timeout(10000)])).catch(() => undefined);
    }
    let attempts = 0;
    for (const record of records) {
      if (ownerSignal.aborted) break;
      const id = record.session.conversationId;
      if (!id || record.session.providerId !== this.id || record.session.profileSlot !== this.options.profileSlot
        || record.session.kind !== "saved" || record.session.ownership !== "created"
        || record.session.remoteDeletedAt || record.session.historyPrefixConfirmedAt) continue;
      try {
        const observed = await observeGeminiHistoryTitle(surface, id, this.entrypoint, ownerSignal);
        if (!observed) continue;
        const conversationFingerprint = historyConversationFingerprint("gemini", id);
        geminiDiagnostic("web_history_prefix_observed", {
          observation_context: "verification_reopen", mode: record.session.mode,
          prefix_state: historyPrefixState(observed), link_count: 1, title_length: observed.length,
          ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
        });
        if (!hasAgentHistoryPrefix(observed)) {
          if (attempts >= 3 || !hasOwnershipReceipt(record)) continue;
          if (!await clickGeminiSidebarConversation(surface, id, this.entrypoint, () => !ownerSignal.aborted, ownerSignal)) continue;
          const inspect = async (signal: AbortSignal) => {
            const snapshot = await page.evaluate<undefined, GeminiPageSnapshot>(observeGeminiPageSource, undefined, signal);
            if (snapshot.loginRequired || snapshot.pageError) return false;
            const account = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
            if (account && account !== record.session.accountFingerprint) return false;
            if (snapshot.conversationId !== id || !account || snapshot.userMessages.length === 0) return undefined;
            // Its observer may have been stopped while Gemini works on; a later pass names it.
            if (snapshot.generating || snapshot.stopControlCount > 0) return false;
            return this.inspectSnapshotOwnership(record, snapshot, account).state === "owned";
          };
          const owned = await waitForPageTransition(page, (_, signal) => inspect(signal), {}, ownerSignal);
          if (!owned) continue;
          attempts++;
          await mutateGeminiHistory(surface, id, "rename", observed, this.entrypoint,
            async () => await inspect(ownerSignal) === true, ownerSignal);
          continue;
        }
        try {
          onConfirmed(record);
        } catch (error) {
          geminiDiagnostic("web_history_mutation_unproven", {
            action: "rename", phase: "archive_save", reason_class: geminiFailureReason(error, "archive_save"),
            ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
          });
        }
      } catch { /* Opportunistic repair never affects main operation. */ }
    }
  }

  async runWithSharedCleanupSurface(fn: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const leaseId = randomUUID();
    const surface = await this.options.browserHost.acquire({ taskId: "gemini-cleanup-batch-" + leaseId, epochId: leaseId });
    this.sharedCleanupSurface = surface;
    this.sharedCleanupNavigated = false;
    try {
      await fn();
    } finally {
      this.sharedCleanupSurface = undefined;
      this.sharedCleanupNavigated = false;
      await this.options.browserHost.release(surface.leaseId);
    }
  }

  /** Maintenance deliberately bypasses model discovery, composer preparation,
   * and submit/recovery. The caller holds an exclusive profile broker job. */
  /** Whether the opened page proves that this conversation no longer exists.
   * The caller has already matched the account. */
  private async conversationMissing(surface: BrowserSurfaceLease, id: string, targetUrl: string,
    snapshot: GeminiPageSnapshot, signal: AbortSignal): Promise<boolean> {
    const emptySurface = snapshot.userMessages.length === 0 && snapshot.assistantMessages.length === 0
      && snapshot.approval.cards.length === 0 && !snapshot.composerText.trim() && snapshot.selectedConnectors.length === 0;
    if (!emptySurface) return false;
    const notFoundNotice = snapshot.pageError !== undefined
      && /\b404\b|not found|unavailable|doesn't exist|deleted|찾을 수 없|삭제되었|불러올 수 없/i.test(snapshot.pageError);
    if (conversationHttpMissing(surface, targetUrl) || notFoundNotice) return true;
    const onLanding = validGeminiConversationUrl(snapshot.url, this.entrypoint)
      && /^\/(?:app|task|tasks)?\/?$/.test(new URL(snapshot.url).pathname) && !snapshot.conversationId;
    return onLanding && await observeGeminiSidebarLinkCount(surface, id, this.entrypoint, signal) === 0;
  }

  /** A saved conversation that would not open may have been deleted by the user.
   * Then a retry cannot help, so say that instead of a general page failure. */
  private async refuseDeletedConversation(surface: BrowserSurfaceLease, page: BrowserPageAutomation,
    target: { readonly mode: WebExecutionMode; readonly conversationId?: string; readonly conversationUrl?: string; readonly expectedAccountFingerprint?: string },
    signal: AbortSignal): Promise<void> {
    if (!target.conversationId || !target.expectedAccountFingerprint || signal.aborted) return;
    const url = target.conversationUrl ?? legacyConversationUrl(this.entrypoint, target.conversationId, target.mode);
    let missing = false;
    try {
      const snapshot = await this.observe({ page }, signal);
      missing = !snapshot.loginRequired
        && geminiAccountFingerprintFromEmail(snapshot.accountEmail) === target.expectedAccountFingerprint
        && await this.conversationMissing(surface, target.conversationId, url, snapshot, signal);
    } catch { return; } // Keep the original failure.
    if (!missing) return;
    const detail = "This Gemini conversation no longer exists; it was probably deleted in Gemini. Start a new one and include the context it needs, because the new conversation does not know the earlier messages";
    throw new DelegationProviderFailureError(detail,
      classifyDelegationFailure({ code: "conversation_unavailable", detail, submissionState: "not_submitted" }));
  }

  async cleanupConversation(
    record: ArchivedDelegationTranscript,
    stillCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<"deleted" | "already_missing" | "user_continued" | "unproven"> {
    const { session } = record;
    const id = session.conversationId;
    const conversationFingerprint = id ? historyConversationFingerprint("gemini", id) : undefined;
    let phase = "validate_target";
    type Unproven = { readonly reasonClass: string; readonly requestCount?: number | undefined; readonly authorCount?: number | undefined };
    let observeUnproven: Unproven | undefined;
    const finish = (...result: [outcome: "deleted" | "already_missing" | "user_continued"] | [outcome: "unproven", evidence: Unproven]) => {
      const [outcome, evidence] = result;
      geminiDiagnostic("web_history_cleanup_finished", {
        outcome, phase,
        ...(evidence ? {
          reason_class: evidence.reasonClass,
          ...(evidence.requestCount !== undefined ? { request_count: evidence.requestCount } : {}),
          ...(evidence.authorCount !== undefined ? { author_count: evidence.authorCount } : {}),
        } : {}),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      return outcome;
    };
    if (!hasRemoteCleanupReceipt(record) || session.providerId !== this.id || session.profileSlot !== this.options.profileSlot
      || !id) return finish("unproven", { reasonClass: "receipt_invalid" });
    if ([...this.sessions.values()].some(s => s.conversationId === id)) return finish("unproven", { reasonClass: "conversation_in_use" });
    if (!stillCurrent()) return finish("unproven", { reasonClass: "archive_changed" });
    const targetUrl = session.conversationUrl ?? legacyConversationUrl(this.entrypoint, id, session.mode);
    if (!validGeminiConversationUrl(targetUrl, this.entrypoint)) return finish("unproven", { reasonClass: "conversation_url_invalid" });
    const leaseId = randomUUID();
    const ownerSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(60000)]);
    geminiDiagnostic("web_history_cleanup_started", {
      mode: session.mode,
      ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
    });
    let ownedSurface: BrowserSurfaceLease | undefined;
    try {
      phase = "acquire_surface";
      const surface = this.sharedCleanupSurface
        ?? (ownedSurface = await this.options.browserHost.acquire({ taskId: "gemini-cleanup-" + leaseId, epochId: leaseId }));
      phase = "observe_target";
      const page = surface.capability(BROWSER_PAGE_AUTOMATION);
      if (!page) return finish("unproven", { reasonClass: "page_automation_unavailable" });
      const navigate = async () => {
        ownerSignal.throwIfAborted();
        try { await surface.navigate(targetUrl); }
        catch (error) { if (!conversationHttpMissing(surface, targetUrl)) throw error; }
      };
      const observe = async (): Promise<"owned" | "user_continued" | "missing" | "unproven"> => {
        if (!stillCurrent() || ownerSignal.aborted) {
          observeUnproven = { reasonClass: ownerSignal.aborted ? geminiFailureReason(ownerSignal.reason, phase) : "archive_changed" };
          return "unproven";
        }
        const snapshot = await page.evaluate<undefined, GeminiPageSnapshot>(observeGeminiPageSource, undefined, ownerSignal);
        const origin = classifyGeminiSurfaceOrigin(snapshot.url, this.entrypoint);
        if (origin.kind === "foreign" && origin.surface === "verification") {
          const inspectCommand = `tela web inspect --provider gemini --slot ${this.options.profileSlot}`;
          const message = `Google human verification is required in the Gemini browser profile (${origin.observedOrigin}). Run \`${inspectCommand}\`, complete the check manually, close that window, and try again manually.`;
          geminiDiagnostic("web_conversation_preparation_conflict", {
            mode: session.mode, reason_class: "verification_origin",
            origin_state: "foreign", observed_origin: origin.observedOrigin, observed_surface: origin.surface,
            ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
          });
          throw new DelegationProviderFailureError(message,
            classifyDelegationFailure({ code: "authentication_required", detail: message, submissionState: "not_submitted", humanAction: "verification" }));
        }
        const account = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
        if (!account) { observeUnproven = { reasonClass: "account_unobserved" }; return "unproven"; }
        if (account !== session.accountFingerprint) { observeUnproven = { reasonClass: "account_mismatch" }; return "unproven"; }
        if (snapshot.loginRequired) { observeUnproven = { reasonClass: "login_required" }; return "unproven"; }
        if (await this.conversationMissing(surface, id, targetUrl, snapshot, ownerSignal)) return "missing";
        const ownership = this.inspectSnapshotOwnership(record, snapshot, account);
        if (ownership.state === "unproven") {
          observeUnproven = { reasonClass: ownership.reasonClass ?? "unproven", requestCount: ownership.requestCount, authorCount: ownership.authorCount };
        } else {
          observeUnproven = undefined;
        }
        return ownership.state;
      };
      // The conversation, header and sidebar render after navigation completes.
      const rendered = async <T>(read: () => Promise<T | undefined>): Promise<T | undefined> => {
        const deadline = AbortSignal.any([ownerSignal, AbortSignal.timeout(15000)]);
        while (stillCurrent()) {
          const revision = await page.mutationRevision(deadline);
          const value = await read();
          if (value !== undefined) return value;
          try { await waitForDomMutationOrRecheck(page, revision, deadline); } catch { return undefined; }
        }
        return undefined;
      };
      const conversation = () => rendered(async () => {
        const state = await observe();
        return state === "unproven" ? undefined : state;
      });
      let openedViaSidebar = false;
      if (this.sharedCleanupSurface && this.sharedCleanupNavigated) {
        openedViaSidebar = await clickGeminiSidebarConversation(surface, id, this.entrypoint, stillCurrent, ownerSignal);
      }
      if (!openedViaSidebar) {
        await navigate();
        if (this.sharedCleanupSurface) this.sharedCleanupNavigated = true;
      }
      const before = await conversation();
      if (before === "missing") return finish("already_missing");
      if (before === "user_continued") return finish("user_continued");
      if (before !== "owned") return finish("unproven", observeUnproven ?? { reasonClass: "target_not_observed" });
      phase = "observe_history_title";
      const title = await findGeminiHistoryTitleForCleanup(surface, id, this.entrypoint, stillCurrent, ownerSignal);
      geminiDiagnostic("web_history_prefix_observed", {
        observation_context: "cleanup_reopen",
        mode: session.mode,
        prefix_state: historyPrefixState(title),
        link_count: title ? 1 : 0,
        ...(title ? { title_length: title.length } : {}),
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      if (!title) {
        geminiDiagnostic("web_history_structure", await describeHistoryEntry(surface, id, ownerSignal));
        return finish("unproven", { reasonClass: "history_title_unobserved" });
      }
      phase = "dispatch_delete";
      const dispatched = await mutateGeminiHistory(surface, id, "delete", title, this.entrypoint,
        async () => await observe() === "owned", ownerSignal);
      if (!dispatched) return finish("unproven", observeUnproven ?? { reasonClass: "delete_not_dispatched" });
      // A click or sidebar disappearance is not a deletion receipt.
      // Navigate away and reopen the exact target URL; never repeat Delete.
      phase = "verify_reopen";
      await surface.navigate(this.entrypoint);
      await navigate();
      const after = await conversation();
      geminiDiagnostic("web_history_cleanup_reverify", {
        outcome: after ?? "unproven",
        ...(conversationFingerprint ? { conversation_fingerprint: conversationFingerprint } : {}),
      });
      return after === "missing"
        ? finish("deleted")
        : finish("unproven", observeUnproven ?? { reasonClass: "deletion_not_verified" });
    } catch (error) {
      if (error instanceof DelegationProviderFailureError && error.failure.code === "authentication_required"
        && error.failure.submissionState === "not_submitted" && error.failure.humanAction !== undefined) {
        throw error;
      }
      return finish("unproven", { reasonClass: geminiFailureReason(error, phase) });
    } finally {
      if (ownedSurface) await this.options.browserHost.release(ownedSurface.leaseId);
    }
  }

  private inspectSnapshotOwnership(
    record: ArchivedDelegationTranscript,
    snapshot: GeminiPageSnapshot,
    accountFingerprint: string,
  ): { readonly state: "owned" | "user_continued" | "unproven"; readonly reasonClass?: string; readonly requestCount?: number; readonly authorCount?: number;
    /** Tela requests among those shown. */ readonly shownAuthors?: number } {
    const { session, turns } = record;
    const receipt = session.ownershipReceipt;
    if (!receipt || session.providerId !== this.id || session.kind !== "saved" || session.ownership !== "created"
      || !hasOwnershipReceipt(record)) {
      return { state: "unproven", reasonClass: "receipt_invalid" };
    }
    if (receipt.accountFingerprint !== accountFingerprint || session.accountFingerprint !== accountFingerprint) {
      return { state: "unproven", reasonClass: "account_mismatch" };
    }
    if (receipt.conversationId !== session.conversationId || snapshot.conversationId !== receipt.conversationId) {
      return { state: "unproven", reasonClass: "conversation_mismatch" };
    }
    if (snapshot.loginRequired) return { state: "unproven", reasonClass: "login_required" };
    if (snapshot.pageError) return { state: "unproven", reasonClass: "page_error" };
    const last = turns.at(-1);
    const lastWaitingApproval = isAbandonedApprovalTurn(last);
    // An expired running turn may have stopped at an approval Tela never saw.
    const maxCards = last?.status === "running" ? 1 : 0;
    // Recorded approval choices continue the request before them, and its
    // answer is in the response after the last one.
    const requests = geminiRequestIndexes(snapshot);
    const authors = cleanupAuthors(record);
    const counts = { requestCount: requests.length, authorCount: authors.length };
    const bodies = requests.map(at => {
      const detail = snapshot.userMessageDetails?.[at];
      return [
        snapshot.userMessages[at] ?? "",
        detail?.content ?? "",
        ...(detail?.recoveryContent !== undefined ? [detail.recoveryContent] : []),
        ...(detail?.hiddenContents ?? []),
      ];
    });
    // Gemini shows only the latest part of a long conversation. What it shows
    // must continue Tela's requests in order, up to and including the last one.
    const hidden = authors.findIndex((_, from) => authors.length - from <= requests.length
      && authors.slice(from).every((author, index) => matchesVerifiedGeminiAuthor(bodies[index]!, author)));
    if (hidden < 0) {
      return { state: "unproven", reasonClass: requests.length < authors.length ? "author_missing" : "author_mismatch", ...counts };
    }
    const shownAuthors = authors.length - hidden;
    if (requests.length > shownAuthors) return { state: "user_continued", shownAuthors, ...counts };
    if (snapshot.generating || snapshot.stopControlCount > 0 || snapshot.assistantMessages.some(message => message.busy)) {
      return { state: "unproven", reasonClass: "generating", ...counts };
    }
    if (snapshot.composerText.trim().length > 0 || snapshot.selectedConnectors.length > 0) {
      return { state: "unproven", reasonClass: "composer_not_empty", ...counts };
    }
    if (lastWaitingApproval ? snapshot.approval.cards.length !== 1 : snapshot.approval.cards.length > maxCards) {
      return { state: "unproven", reasonClass: "approval_open", ...counts };
    }
    return { state: "owned", ...counts };
  }

  private async observe(
    state: Pick<GeminiSessionState, "page"> & Partial<Pick<GeminiSessionState, "controller">>,
    signal: AbortSignal | undefined = state.controller?.signal,
  ): Promise<GeminiPageSnapshot> {
    return state.page.evaluate<undefined, GeminiPageSnapshot>(
      observeGeminiPageSource, undefined, signal,
    );
  }

  private async selectMode(page: BrowserPageAutomation, mode: WebExecutionMode, signal: AbortSignal): Promise<GeminiPageSnapshot> {
    geminiDiagnostic("web_mode_selection_started", { mode });
    const deadline = AbortSignal.timeout(GEMINI_UI_SELECTION_TIMEOUT_MS);
    const owner = AbortSignal.any([signal, deadline]);
    let last: GeminiModeTarget = { count: 0 };
    let observations = 0;
    const read = async (recheck = false) => {
      const target = await page.evaluate<{ readonly mode: WebExecutionMode; readonly recheck: boolean }, GeminiModeTarget>(
        findGeminiModeTarget.toString(), { mode, recheck }, owner);
      if (!recheck && (observations === 0 || target.count !== last.count
        || target.hiddenCount !== last.hiddenCount || target.hit !== last.hit)) {
        geminiDiagnostic("web_mode_target_observed", { mode, target_count: target.count,
          hidden_candidate_count: target.hiddenCount ?? 0, hit: target.hit === true });
      }
      last = target;
      observations++;
      return target;
    };
    try {
      for (;;) {
        owner.throwIfAborted();
        const revision = await page.mutationRevision(owner);
        await settleHistoryAnimations(page, owner);
        const target = await read();
        if (target.count === 1 && target.point && target.hit) {
          try {
            await page.pointerClick(target.point, owner, async () => {
              const now = await read(true);
              const hit = now.count === 1 && now.hit === true;
              geminiDiagnostic("web_mode_target_rechecked", { mode, hit });
              return hit && now.point?.x === target.point!.x && now.point.y === target.point!.y;
            });
            // Where the click landed and whether the control moved or changed right after it.
            const after = await read(true);
            geminiDiagnostic("web_mode_click_observed", { mode,
              click_x: Math.round(target.point.x), click_y: Math.round(target.point.y),
              target_count_after: after.count, target_hit_after: after.hit === true,
              target_moved_after: after.point !== undefined
                && (after.point.x !== target.point.x || after.point.y !== target.point.y) });
            break;
          } catch (error) {
            if (!(error instanceof BrowserPointerTargetChangedError)) throw error;
            // No input was sent. Geometry may change without a DOM mutation.
            continue;
          }
        }
        await waitForDomMutationOrRecheck(page, revision, owner);
      }
    } catch (error) {
      if (signal.aborted || !deadline.aborted) throw error;
      geminiDiagnostic("web_mode_target_timeout", { mode, target_count: last.count,
        hidden_candidate_count: last.hiddenCount ?? 0, hit: last.hit === true, observation_count: observations });
      const covered = last.count === 1 && last.hit !== true;
      throw new Error(`Gemini mode control for ${mode} is not uniquely identifiable or is covered (visible: ${last.count}, hidden: ${last.hiddenCount ?? 0}, covered: ${covered})`, { cause: error });
    }
    geminiDiagnostic("web_mode_selection_dispatched", { mode });
    const snapshot = await this.waitForComposer(page, mode, signal);
    geminiDiagnostic("web_mode_selection_verified", { mode });
    return snapshot;
  }

  private async waitForComposer(
    page: BrowserPageAutomation,
    mode: WebExecutionMode | undefined,
    owner: AbortSignal,
    minimumHistory?: DelegationHistoryMinimum,
    validate?: (snapshot: GeminiPageSnapshot) => GeminiConversationPending | undefined,
  ): Promise<GeminiPageSnapshot> {
    const started = Date.now();
    // Fresh pages still reject an unrecognizable composer. Saved-route
    // preparation and mode changes may span more than one document.
    let waitCount = 0;
    let lastReadiness = "";
    let lastSnapshot: GeminiPageSnapshot | undefined;
    let lastPending: GeminiConversationPending | undefined;
    const report = (snapshot: GeminiPageSnapshot): boolean => {
      const composerReady = snapshot.composerCount === 1 && snapshot.composerEditable && (!mode || snapshot.mode === mode);
      lastPending = validate?.(snapshot);
      const hasHistory = historyReady(snapshot, minimumHistory);
      const ready = composerReady && hasHistory && !lastPending;
      const history = { user_count: snapshot.userMessages.length, assistant_count: snapshot.assistantMessages.length,
        ...(minimumHistory ? { minimum_user_count: minimumHistory.userCount, minimum_assistant_count: minimumHistory.assistantCount,
          history_ready: hasHistory } : {}) };
      if (ready) {
        geminiDiagnostic("web_composer_ready", { mode: mode ?? "unknown", wait_count: waitCount,
          composer_count: snapshot.composerCount, ...history, document_hidden: snapshot.documentHidden ?? false,
          document_focused: snapshot.documentFocused ?? false, duration_ms: Date.now() - started });
      } else {
        const evidence = preparationEvidence(snapshot, this.entrypoint);
        const readiness = [snapshot.composerCount, snapshot.composerEditable, snapshot.mode, lastPending,
          snapshot.documentHidden, snapshot.documentFocused, history.user_count, history.assistant_count, history.history_ready,
          ...Object.values(evidence)].join(":");
        if (readiness !== lastReadiness) {
          lastReadiness = readiness;
          geminiDiagnostic("web_composer_waiting", { mode: mode ?? "unknown", wait_count: waitCount,
            composer_count: snapshot.composerCount, composer_editable: snapshot.composerEditable, ...history,
            observed_mode_known: Boolean(snapshot.mode), mode_matches: !mode || snapshot.mode === mode,
            ...(lastPending ? { reason_class: lastPending } : {}),
            ...evidence,
            document_hidden: snapshot.documentHidden ?? false, document_focused: snapshot.documentFocused ?? false,
            duration_ms: Date.now() - started, ...(!snapshot.composerCount ? snapshot.modeTransitionEvidence : {}) });
        }
      }
      return ready;
    };
    geminiDiagnostic("web_composer_inspection_started", { mode: mode ?? "unknown" });
    const inspect = async (observer: BrowserPageObserver, signal: AbortSignal) => {
      const snapshot = await observer.evaluate<WebExecutionMode | undefined, GeminiPageSnapshot>(
        observeGeminiPageSource, mode, signal,
      );
      signal.throwIfAborted();
      lastSnapshot = snapshot;
      if (snapshot.loginRequired) throw new Error("Google login is required in the Gemini browser profile");
      if (snapshot.pageError) throw new Error(snapshot.pageError);
      if (report(snapshot)) return snapshot;
      // A loaded page can still be initializing its editor (2026-12-12: a visible
      // rich-textarea textbox that was not yet contenteditable). Refuse a
      // composerless page at once only when no target evidence is still pending.
      if (!mode && snapshot.composerCount === 0 && !snapshot.composerHydrating && !lastPending) {
        geminiDiagnostic("web_composer_missing", { ...snapshot.modeTransitionEvidence });
        throw new Error("Gemini page has no recognizable composer; cannot open conversation");
      }
      return undefined;
    };
    try {
      // Saved conversations can redirect or replace the document after
      // navigate() settles. Use the same host-aware read-only observer as
      // mode selection: a landing document's budget/revision must not be
      // carried into the final document. All identity checks still apply.
      // A saved conversation's history takes Gemini several seconds longer to render than a control.
      const options = { idleTimeoutMs: minimumHistory ? GEMINI_HISTORY_LOAD_TIMEOUT_MS : GEMINI_UI_SELECTION_TIMEOUT_MS, onWait: () => { waitCount++; } };
      return await (mode || minimumHistory ? waitForPageTransition(page, inspect, options, owner) : observePageTransition(page, inspect, options, owner));
    } catch (error) {
      if (owner.aborted || !(error instanceof BrowserPageTransitionTimeoutError)) throw error;
      geminiDiagnostic("web_composer_transition_timeout", { mode: mode ?? "unknown", wait_count: waitCount,
        composer_count: lastSnapshot?.composerCount ?? 0, composer_editable: lastSnapshot?.composerEditable ?? false,
        user_count: lastSnapshot?.userMessages.length ?? 0, assistant_count: lastSnapshot?.assistantMessages.length ?? 0,
        ...(minimumHistory ? { minimum_user_count: minimumHistory.userCount, minimum_assistant_count: minimumHistory.assistantCount } : {}),
        observed_mode_known: Boolean(lastSnapshot?.mode), mode_matches: lastSnapshot?.mode === mode,
        ...(lastPending ? { reason_class: lastPending } : {}),
        ...(lastSnapshot ? preparationEvidence(lastSnapshot, this.entrypoint) : {}),
        duration_ms: Date.now() - started, ...lastSnapshot?.modeTransitionEvidence });
      if (lastPending) throw new Error("Gemini saved conversation target did not become ready before input (" + lastPending + ")", { cause: error });
      if (lastSnapshot && !historyReady(lastSnapshot, minimumHistory)) {
        throw new Error("Gemini saved conversation history did not become ready before input", { cause: error });
      }
      const observedMode = lastSnapshot?.explicitMode ?? lastSnapshot?.mode ?? "unknown";
      const composerCount = lastSnapshot?.composerCount ?? 0;
      const composerEditable = lastSnapshot?.composerEditable === true;
      throw new Error(lastSnapshot?.composerCount === 0
        ? "Gemini page has no recognizable composer; cannot open conversation"
        : `Gemini mode selection did not reach an editable composer in ${mode ?? "requested"} mode (observed mode: ${observedMode}, composers: ${composerCount}, editable: ${composerEditable})`, { cause: error });
    }
  }

  private async waitForAcceptedPrompt(
    page: BrowserPageAutomation,
    state: GeminiSessionState,
    expected: GeminiPromptCheckpoint & { readonly steering?: readonly GeminiSteeringCheckpoint[] },
    signal: AbortSignal,
    nativeChat = false,
  ): Promise<GeminiPageSnapshot> {
    const baselineUserCount = (expected.steering?.at(-1) ?? expected).baselineUserCount;
    const started = Date.now();
    // The timeout bounds *observation after Send*, not the
    // permission to send again. Aborting the page wait cannot undo the Send.
    const timeout = AbortSignal.timeout(WEB_ACCEPTANCE_OBSERVATION_TIMEOUT_MS);
    const owner = AbortSignal.any([signal, timeout]);
    let waitingReported = false;
    let lastUserCount = baselineUserCount;
    geminiDiagnostic("web_acceptance_inspection_started", { baseline_user_count: baselineUserCount });
    const inspect = async (): Promise<GeminiPageSnapshot | undefined> => {
      const snapshot = await page.evaluate<undefined, GeminiPageSnapshot>(
        observeGeminiPageSource, undefined, owner,
      );
      owner.throwIfAborted();
      if (snapshot.loginRequired) throw new Error("Google login is required in the Gemini browser profile");
      this.assertConversation(state, snapshot);
      if (snapshot.pageError) throw new Error(snapshot.pageError);
      lastUserCount = snapshot.userMessages.length;
      const latestSteer = expected.steering?.at(-1);
      const match = !nativeChat && latestSteer
        ? geminiPromptAt(snapshot, baselineUserCount, latestSteer.prompt, latestSteer.selectedConnector)
        : geminiAcceptedPrompt(snapshot, expected);
      const nativePrompt = expected.steering?.at(-1);
      const nativeDetail = snapshot.userMessageDetails?.[baselineUserCount];
      const nativeAccepted = !nativeChat || (nativePrompt && snapshot.conversationId === state.conversationId
        && state.session.accountFingerprint && geminiAccountFingerprintFromEmail(snapshot.accountEmail) === state.session.accountFingerprint
        && !snapshot.composerText && !snapshot.selectedConnectors.length && match === "exact"
        && [snapshot.userMessages[baselineUserCount] ?? "", nativeDetail?.content ?? "", ...(nativeDetail?.hiddenContents ?? [])]
          .some(body => compactText(body) === compactText(nativePrompt.prompt)));
      if (match && nativeAccepted) {
        geminiDiagnostic("web_acceptance_verified", { user_count: lastUserCount, reason_class: match,
          duration_ms: Date.now() - started });
        return snapshot;
      }
      if (!waitingReported) {
        waitingReported = true;
        geminiDiagnostic("web_acceptance_waiting", { user_count: lastUserCount,
          composer_count: snapshot.composerCount, generating: snapshot.generating,
          document_hidden: snapshot.documentHidden ?? false, document_focused: snapshot.documentFocused ?? false });
      }
      return undefined;
    };
    try {
      for (;;) {
        const first = await inspect();
        if (first) return first;
        const revision = await page.mutationRevision(owner);
        const second = await inspect();
        if (second) return second;
        await page.waitForDomMutation(revision, owner);
      }
    } catch (error) {
      if (signal.aborted || !timeout.aborted) throw error;
      geminiDiagnostic("web_acceptance_timeout", { reason_class: lastUserCount - baselineUserCount === 1
        ? "unique_user_unverified" : lastUserCount > baselineUserCount + 1 ? "multiple_new_users" : "new_user_missing",
        user_count: lastUserCount, duration_ms: Date.now() - started });
      const detail = "Gemini Send acceptance could not be verified before the observation deadline; do not resend";
      throw new DelegationProviderFailureError(detail,
        classifyDelegationFailure({ detail, submissionState: "unconfirmed" }));
    }
  }

  private assertConversation(state: GeminiSessionState, snapshot: GeminiPageSnapshot, accepted = false): void {
    const account = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
    if (state.session.accountFingerprint && account && account !== state.session.accountFingerprint) {
      throw new Error("Gemini account changed while the delegated session was active");
    }
    const exactUrl = state.conversationUrl !== undefined && snapshot.url === state.conversationUrl;
    if (!validGeminiConversationUrl(snapshot.url, this.entrypoint)
      || (state.conversationId && snapshot.conversationId !== state.conversationId
        && !(exactUrl && snapshot.conversationId === undefined))
      || (state.conversationUrl && !state.conversationId && !exactUrl)) {
      throw new Error("Gemini conversation changed while the delegated session was active");
    }
    if (!state.conversationId && snapshot.conversationId) state.conversationId = snapshot.conversationId;
    if (state.conversationId || accepted) {
      const url = observedConversationUrl(snapshot, this.entrypoint);
      if (url) state.conversationUrl = url;
    }
  }

  private preparationPending(state: GeminiSessionState, snapshot: GeminiPageSnapshot): GeminiConversationPending | undefined {
    if (snapshot.loginRequired) throw new Error("Google login is required in the Gemini browser profile");
    if (snapshot.pageError) throw new Error(snapshot.pageError);
    return conversationPending(snapshot, this.entrypoint, { mode: state.session.mode,
      profileSlot: state.session.profileSlot,
      conversationId: state.conversationId, conversationUrl: state.conversationUrl,
      expectedAccountFingerprint: state.session.accountFingerprint, minimumHistory: state.minimumHistory });
  }

  private assertPreparationConversation(state: GeminiSessionState, snapshot: GeminiPageSnapshot): void {
    const pending = this.preparationPending(state, snapshot);
    if (pending) {
      geminiDiagnostic("web_conversation_preparation_conflict", { mode: state.session.mode, reason_class: pending });
      throw new Error("Gemini saved conversation target became unavailable before input (" + pending + ")");
    }
    this.assertConversation(state, snapshot);
    // The account control can render after the composer. Until its first send, a chat
    // created here belongs to whichever account the page shows.
    if (!state.session.accountFingerprint && state.createdHere && !state.turns.size) {
      const accountFingerprint = geminiAccountFingerprintFromEmail(snapshot.accountEmail);
      if (accountFingerprint) state.session = Object.freeze({ ...state.session, accountFingerprint });
    }
  }

  private requireSession(session: DelegationSession): GeminiSessionState {
    const state = this.sessions.get(session.id);
    if (!state || state.session.providerId !== "gemini" || session.providerId !== "gemini"
      || state.session.mode !== session.mode || state.session.profileSlot !== session.profileSlot) {
      throw new Error("Gemini delegation session is not owned by this provider");
    }
    return state;
  }
}
