import { clickRevalidatedPointer, ownedPointerPoint, type OwnedPointerPoint } from "./pointer-target";
import { approvalControlLabel, approvalControlText } from "./approval-label";
import { authorBodyDiagnostic, authorDiagnosticProbe } from "./author-diagnostics";
import { approvalDiagnosticProbe, type ApprovalDiagnosticProbe } from "./approval-diagnostics";
import { prepareApprovalWithinDeadline, type ApprovalPreparationTiming } from "./approval-preparation";
import { createHash } from "node:crypto";
import { ComposerDraftStore, composerDraftRoute, composerDraftRouteMatches, composerDraftFingerprintMatches, normalizeComposerDraftText, type ComposerDraftRecord, type ComposerDraftRecoveryScope } from "@tela/browser-host";
import { setTimeout as waitForDelay } from "node:timers/promises";
import { BrowserPointerTargetChangedError, type BrowserPageAutomation, type BrowserPreviewRegion } from "@tela/browser-host";
import { MESSAGE_DELIVERY_TIMED_OUT_PATTERN, PRODUCT_BRAND, configuredDiagnosticRoot, privateDiagnosticCaptureEnabled, diagnosticFingerprint, emitDiagnosticEvent, type VisibleWebPartialReason } from "@tela/core";
import { decideChatGptApproval, type ChatGptApprovalAutomationMode } from "./approval-policy";
import { assistantMarkdown, assistantSemanticBody } from "./answer-markdown";
import { readAuthorPayload } from "./author-payload";
import { comparableAuthorText, spacedAuthorText, connectorAuthorText } from "./author-comparison";
import {
  ChatGptConnectorCatalogUnavailableError,
  CHATGPT_EXISTING_DRAFT_PREVIEW_MAX_CHARS,
  summarizeExistingDraft,
  type ChatGptAssistantPhase,
  type ChatGptComposerObservation,
  type ChatGptContextLimitObservation,
  type ChatGptStandaloneErrorObservation,
  type ChatGptExistingDraftSummary,
  type ChatGptQueuedMessageObservation,
  type ChatGptSendObservation,
  type ChatGptSteeringControlProbe,
  type ChatGptStopTarget,
  type ChatGptSurfaceDriver,
  type ChatGptSurfaceSnapshot,
  type ChatGptTurnObservation,
} from "./surface";

interface RawComposer {
  readonly key: string;
  readonly visible: boolean;
  readonly editable: boolean;
  readonly ownedByChatGptForm: boolean;
  readonly text: string;
  readonly connectorNames: readonly string[];
  readonly attachmentNames: readonly string[];
}

interface RawSend {
  readonly key: string;
  readonly composerKey: string;
  readonly visible: boolean;
  readonly enabled: boolean;
  readonly semantic: "send" | "queue";
}

interface RawQueuedMessage {
  readonly key: string;
  readonly text: string;
}

interface RawTurn {
  readonly key: string;
  readonly role: "user" | "assistant";
  readonly parentUserTurnKey?: string;
  readonly lineageAnchor?: string;
  readonly contentText?: string;
  readonly candidateTexts?: readonly string[];
  readonly presentationTexts?: readonly string[];
  readonly richPresentation?: true;
  readonly userPayloadReason?: string;
  /** Content-free adapter witness, count saturated at 65; never acceptance authority. */
  readonly userPayloadProbe?: Readonly<Record<string, number | boolean>>;
  readonly userPayloadStructure?: { readonly rootCount: number; readonly nestedRoots?: boolean; readonly equivalentRoots?: boolean; readonly outerLength?: number; readonly innerLength?: number };
  readonly bodyProof?: { readonly version: 1; readonly value?: string; readonly reason?: string };
  /** DOM-only structure with no attributes or author text; hashed before projection. */
  readonly bodyStructure?: { readonly source: "markdown_message" | "assistant_markdown" | "role_fallback";
    readonly rootPath?: string; readonly blockShape: string; readonly rootCandidateCount: number;
    readonly visibleRootCount: number; readonly selectedRootIndex: number; readonly selectedRootVisible: boolean;
    readonly blockCount: number; readonly visibleBlockCount: number };
  readonly plainBodyText?: string;
  readonly phase?: ChatGptAssistantPhase;
  readonly text?: string;
  readonly failureDetail?: string;
  readonly failureCode?: "context_limit";
  readonly publicProgress?: readonly string[];
  readonly completionProbe?: ChatGptTurnObservation["completionProbe"];
  readonly progressProbe?: { readonly failureCandidateCount?: number; readonly failureEligibleCount?: number; readonly failureVisibleEligibleCount?: number; readonly failureApprovalCount?: number; readonly failureAuthoredRootCount?: number; readonly failureGroupLatest?: boolean; readonly failureActionControlCount?: number; readonly failureRetryVisible?: boolean; readonly failureStopVisible?: boolean; readonly completionControlsPresent?: boolean; readonly failureSource?: "alert" | "provider_marker" | "none"; readonly answerBodyCount?: number; readonly visibleAnswerBodyCount?: number; readonly answerBodyOutsideProgress?: boolean; readonly answerBodyAnimated?: boolean; readonly streamingActive?: boolean; readonly answerProsePresent?: boolean; readonly answerBlockCount?: number; readonly unmappedVisibleProsePresent?: boolean; readonly linkedRegionCount?: number; readonly visibleLinkedRegionCount?: number; readonly shellSearchDepth?: number; readonly shellCandidateCount?: number; readonly containerPresent: boolean; readonly anchorCount: number; readonly titleCount: number; readonly descriptionCount: number; readonly containerVisible: boolean; readonly markerCount: number; readonly agentShellEligible: boolean; readonly visibleAnchorCount: number; readonly controlCount: number; readonly visibleControlCount: number; readonly localLabelCount: number; readonly visibleLabelCount: number; readonly containerDisplay: "none" | "contents" | "other"; readonly containerVisibilityHidden: boolean; readonly containerOpacityZero: boolean; readonly containerHasRects: boolean; readonly ownedControlCount: number; readonly ownedVisibleControlCount: number; readonly ownedLocalLabelCount: number; readonly ownedVisibleLabelCount: number };
}

interface RawSnapshot {
  readonly url: string;
  readonly composers: readonly RawComposer[];
  readonly sendControls: readonly RawSend[];
  readonly queuedMessages?: readonly RawQueuedMessage[];
  readonly steeringControlProbe?: ChatGptSteeringControlProbe;
  readonly turns: readonly RawTurn[];
  readonly contextLimit?: ChatGptContextLimitObservation;
  readonly standaloneError?: ChatGptStandaloneErrorObservation;
  readonly conversationUnavailable?: true;
  readonly unavailableConversationId?: string;
  readonly stopLineageProbe?: ChatGptSurfaceSnapshot["stopLineageProbe"];
  readonly canonicalStopPair?: ChatGptSurfaceSnapshot["canonicalStopPair"];
}

type StopProbeAuthor = Pick<RawTurn, "key" | "lineageAnchor"> & { readonly contentFingerprint?: string };
interface VisibleConversationObservation {
  readonly activity?: "generating" | "error";
  /** Authored assistant prose witnessed in this tab, without a latest-turn attribution. */
  readonly assistantBodyObserved?: true;
  readonly partialReasons?: readonly VisibleWebPartialReason[];
  readonly answer?: { readonly text: string; readonly complete: boolean; readonly truncated: boolean };
  readonly latest: {
    readonly question?: { readonly text: string; readonly truncated: boolean };
    readonly answer?: { readonly text: string; readonly complete: boolean; readonly truncated: boolean };
    readonly pairing: "paired" | "missing" | "unconfirmed";
  };
  readonly signals: { readonly stopVisible: boolean; readonly progress: readonly string[]; readonly errors: readonly string[] };
  readonly conversation: {
    readonly messages: readonly { readonly role: "user" | "assistant"; readonly text: string; readonly truncated: boolean }[];
    readonly truncated: boolean;
    readonly partial: boolean;
  };
}
type LatestExchangeViewportObservation =
  | { readonly coverage: "outside-viewport" | "unconfirmed" }
  | { readonly coverage: "visible" | "partial"; readonly region: BrowserPreviewRegion };
const CANONICAL_PAIR_PROBE = JSON.stringify("chatgpt-tela.canonical-pair-probe");
// The provider can create separate drivers for submission and cancellation.
// Keep the comparison data only for the lifetime of the original observation.
const stopProbeAuthors = new WeakMap<ChatGptTurnObservation, StopProbeAuthor>();

interface ApprovalDomObservation {
  readonly cards?: readonly ApprovalDomObservation[];
  readonly diagnostics?: ApprovalDiagnosticProbe;
  readonly diagnosticUnavailable?: boolean;
  readonly inputReceived?: boolean;
  readonly receipt?: { cardKey: string; proofKey: string } | null;
  readonly targetState?: "unprepared" | "changed" | "outside_viewport" | "occluded" | "ready";
  readonly targetHitMask?: number;
  readonly documentHidden?: boolean;
  readonly obstruction?: {
    readonly kind: string;
    readonly inCard: boolean;
    readonly pointerEventsNone: boolean;
    readonly inert: boolean;
    readonly documentHidden: boolean;
  };
  readonly cardCount: number;
  readonly denyCount: number;
  readonly allowCount: number;
  readonly allowOnceCount: number;
  readonly allowConversationCount?: number;
  readonly alwaysAllowCount: number;
  readonly unknownCount: number;
  readonly allowPoint: { readonly x: number; readonly y: number } | null;
  readonly allowOncePoint: { readonly x: number; readonly y: number } | null;
  readonly allowConversationPoint?: { readonly x: number; readonly y: number } | null;
  readonly optionsDisclosureCount?: number;
  readonly optionsExpanded?: boolean;
  readonly optionsMenuVerified?: boolean;
  readonly optionsPoint?: { readonly x: number; readonly y: number } | null;
  readonly optionsAnchorStable?: boolean | null;
  readonly optionsAttempted?: boolean;
  readonly cardKey: string | null;
  readonly proofKey: string | null;
}

const APPROVAL_SURFACE_SELECTOR = '[data-testid="tool-approval-card"], [data-codex-approval-surface="true"]';

const INSPECT_APPROVAL_CARD = String.raw`async function inspectApproval(prepare) {
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const controlLabel = (${approvalControlLabel.toString()});
  const decideApproval = (${decideChatGptApproval.toString()});
  const accessibleText = (${approvalControlText.toString()});
  const registryKey = Symbol.for("chatgpt-tela.approval-observations.v1");
  const registry = globalThis[registryKey] ||= { cards: new WeakMap(), prefix: crypto.randomUUID(), next: 0, receipt: null };
  // Candidate discovery: marked provider cards and accessible dialogs with Allow/Deny controls.
  // Prefer innermost provider cards; each pending card uses the same approval path.
  const isAllowButton = label => ['Allow', 'Allow once', 'Allow for this conversation'].includes(label);
  const discover = () => {
    const marked = [...document.querySelectorAll('${APPROVAL_SURFACE_SELECTOR}')].filter(visible);
    const dialogs = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter(card => visible(card)
      && [...card.querySelectorAll('button,[role="button"]')].some(button =>
        visible(button) && isAllowButton(controlLabel(button.getAttribute('aria-label') || accessibleText(button)))));
    const candidates = [...new Set([...marked, ...dialogs])];
    const distinct = candidates.filter(card => !candidates.some(other => other !== card && card.contains(other)));
    // A trusted click is only an input receipt. The card stays pending until
    // the provider actually removes it; otherwise an old final can escape.
    return distinct.filter(card => [...card.querySelectorAll('button,[role="button"]')].some(button => visible(button)
        && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && !button.closest('[inert]')
        && (isAllowButton(controlLabel(button.getAttribute('aria-label') || accessibleText(button)))
          || ['Deny', 'Always allow', 'Approval options'].includes(controlLabel(button.getAttribute('aria-label') || accessibleText(button))))));
  };
  const cards = discover();
  const card = prepare?.cardKey
    ? cards.find(candidate => registry.cards.get(candidate)?.cardKey === prepare.cardKey) : cards[prepare?.index ?? 0];
  const diagnose = (${approvalDiagnosticProbe.toString()});
  let diagnosticTarget = null, diagnosticHit = null, diagnosticHitTested = false;
  const result = {
    cardCount: cards.length,
    denyCount: 0,
    allowCount: 0,
    allowOnceCount: 0,
    allowConversationCount: 0,
    alwaysAllowCount: 0,
    unknownCount: 0,
    allowPoint: null,
    allowOncePoint: null,
    allowConversationPoint: null,
    optionsDisclosureCount: 0,
    optionsExpanded: false,
    optionsMenuVerified: false,
    optionsPoint: null,
    optionsAnchorStable: null,
    optionsAttempted: false,
    cardKey: null,
    proofKey: null,
    targetState: "unprepared",
    targetHitMask: 0,
    documentHidden: document.visibilityState === "hidden",
    inputReceived: false,
    receipt: registry.receipt || null,
  };
  const finish = () => {
    if (prepare?.diagnostics && card) {
      try {
        result.diagnostics = diagnose(card, diagnosticTarget, diagnosticHit, controlLabel, accessibleText);
        result.diagnostics.controls.hit_test_observed = diagnosticHitTested;
      }
      catch { result.diagnosticUnavailable = true; }
    }
    return result;
  };
  // This provider-owned classifier identifies human consent/navigation input,
  // not authority to approve. Recheck the exact card on every gesture. Approval
  // options may render in a portal outside the card: only an accessible, uniquely
  // linked, currently expanded menu can preserve the accepted input witness.
  registry.manualInputTarget = node => {
    const control = node?.closest?.('[role="menuitem"]') || node?.closest?.('button,[role="button"]');
    const menu = control?.closest('[role="menu"]');
    const card = discover().find(candidate => candidate.contains(control)
      || menu && [...candidate.querySelectorAll('button,[role="button"]')].some(button =>
        menu.getAttribute('id') && button.getAttribute('aria-controls') === menu.getAttribute('id')
        || button.getAttribute('id') && menu.getAttribute('aria-labelledby') === button.getAttribute('id')));
    const observed = card && registry.cards.get(card);
    if (!observed || observed.text !== card.textContent || !control || !visible(control)
      || control.disabled || control.getAttribute('aria-disabled') === 'true'
      || control.closest('[inert]')) return false;
    const decision = controlLabel(control.getAttribute('aria-label') || accessibleText(control));
    const allowed = ['Deny', 'Allow', 'Allow once', 'Always allow', 'Allow for this conversation'];
    const isConsentChoice = allowed.includes(decision);
    if (card.contains(control)) {
      return isConsentChoice
        || (decision === 'Approval options' && control.getAttribute('aria-haspopup') === 'menu')
        || (decision === 'See details' && control.getAttribute('aria-haspopup') === 'dialog');
    }
    // The provider may render a consent choice as a native button instead
    // of role=menuitem. Its role is not proof of authority: require the same
    // uniquely linked, expanded, card-owned menu and exact choice label.
    if (!isConsentChoice
      || (control.getAttribute('role') !== 'menuitem'
        && control.tagName !== 'BUTTON' && control.getAttribute('role') !== 'button')) return false;
    const menus = [...document.querySelectorAll('[role="menu"]')].filter(visible);
    if (!menu || menus.length !== 1 || menus[0] !== menu || !menu.contains(control)) return false;
    const disclosures = [...card.querySelectorAll('button,[role="button"]')].filter(button =>
      visible(button) && button.getAttribute('aria-haspopup') === 'menu'
      && controlLabel(button.getAttribute('aria-label') || accessibleText(button)) === 'Approval options'
      && !button.disabled && button.getAttribute('aria-disabled') !== 'true'
      && !button.closest('[inert]'));
    if (disclosures.length !== 1 || disclosures[0].getAttribute('aria-expanded') !== 'true') return false;
    const disclosure = disclosures[0];
    const menuId = menu.getAttribute('id'), disclosureId = disclosure.getAttribute('id');
    return !!(menuId && disclosure.getAttribute('aria-controls') === menuId
      || disclosureId && menu.getAttribute('aria-labelledby') === disclosureId);
  };
  if (!card) return finish();
  const point = element => {
    const bounds = element.getBoundingClientRect();
    if (!Number.isFinite(bounds.left) || !Number.isFinite(bounds.top)
      || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)
      || bounds.width <= 0 || bounds.height <= 0) return null;
    return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
  };
  let allowButton = null;
  let allowOnceButton = null;
  let allowConversationButton = null;
  // Use the control's accessible label, not visual shortcut decorations. A keyboard hint
  // is presentation, whereas an unknown decision remains an unknown decision.
  let optionsDisclosure = null;
  const isConversationChoice = label => label === "Allow for this conversation";
  for (const button of card.querySelectorAll('button,[role="button"]')) {
    if (!visible(button)) continue;
    const label = controlLabel(button.getAttribute("aria-label") || accessibleText(button));
    // These explicitly identified disclosure controls do not grant or deny authority.
    if ((label === "See details" && button.getAttribute("aria-haspopup") === "dialog") || label === "Copy details") continue;
    if (label === "Approval options" && button.getAttribute("aria-haspopup") === "menu") {
      result.optionsDisclosureCount += 1;
      if (result.optionsDisclosureCount === 1) {
        optionsDisclosure = button;
        result.optionsExpanded = button.getAttribute("aria-expanded") === "true";
        if (button.getAttribute("aria-expanded") === "false"
          && !button.disabled
          && button.getAttribute("aria-disabled") !== "true" && !button.closest('[inert]')) {
          result.optionsPoint = point(button);
        }
      }
      continue;
    }
    if (label === "Deny") result.denyCount += 1;
    else if (label === "Allow once") {
      result.allowOnceCount += 1;
      if (result.allowOnceCount === 1) {
        allowOnceButton = button;
        if (!button.disabled && button.getAttribute("aria-disabled") !== "true") {
          result.allowOncePoint = point(button);
        }
      }
    } else if (label === "Allow") {
      result.allowCount += 1;
      if (result.allowCount === 1) { allowButton = button; result.allowPoint = point(button); }
    } else if (isConversationChoice(label)) {
      result.allowConversationCount += 1;
      if (result.allowConversationCount === 1) {
        allowConversationButton = button;
        if (!button.disabled && button.getAttribute("aria-disabled") !== "true") {
          result.allowConversationPoint = point(button);
        }
      }
    } else if (label === "Always allow") result.alwaysAllowCount += 1;
    else result.unknownCount += 1;
  }
  // Only a uniquely expanded, structurally linked menu belongs to the current
  // approval card. Global/foreign menus cannot become approval choices.
  if (result.optionsDisclosureCount === 1 && result.optionsExpanded) {
    const menus = [...document.querySelectorAll('[role="menu"]')].filter(visible);
    if (menus.length === 1) {
      const menu = menus[0], menuId = menu.getAttribute("id");
      const disclosureId = optionsDisclosure.getAttribute("id");
      if ((menuId && optionsDisclosure.getAttribute("aria-controls") === menuId)
        || (disclosureId && menu.getAttribute("aria-labelledby") === disclosureId)) {
        result.optionsMenuVerified = true;
        // A native button with role=menuitem is one control, not two variants.
        const choices = [...new Set(menu.querySelectorAll('[role="menuitem"],button,[role="button"]'))];
        for (const item of choices) {
          if (!visible(item)) continue;
          const label = controlLabel(item.getAttribute("aria-label") || accessibleText(item));
          if (!registry.manualInputTarget(item)) {
            result.unknownCount += 1;
          } else if (isConversationChoice(label)) {
            result.allowConversationCount += 1;
            if (result.allowConversationCount === 1) {
              allowConversationButton = item;
              result.allowConversationPoint = point(item);
            }
          } else if (label === "Always allow") {
            result.alwaysAllowCount += 1;
          } else if (label === "Allow once" || label === "Deny") {
            // A menu may repeat known narrower choices already on the card.
          } else {
            // A second/unknown decision is not an implicit grant.
            result.unknownCount += 1;
          }
        }
      }
    }
  }
  // Raw card text and element references remain in the renderer. Only a disposable identity
  // crosses the boundary, so a delay cannot silently approve a replaced or changed request.
  const text = card.textContent;
  let prior = registry.cards.get(card);
  if (!prior || prior.text !== text || prior.button !== allowOnceButton || prior.allowButton !== allowButton
    || prior.conversationButton !== allowConversationButton) {
    const key = registry.prefix + ":" + (++registry.next);
    if (prior) Object.assign(prior, { text, button: allowOnceButton, allowButton,
      conversationButton: allowConversationButton, proofKey: key });
    else prior = { text, button: allowOnceButton, allowButton, conversationButton: allowConversationButton,
      cardKey: key, proofKey: key, inputReceived: false };
    registry.cards.set(card, prior);
  }
  result.cardKey = prior.cardKey;
  result.proofKey = prior.proofKey;
  result.inputReceived = prior.inputReceived === true;
  result.optionsAttempted = prior.menuOpenAttempted === true;
  result.optionsAnchorStable = prior.menuOpenAnchorText === undefined
    ? null : prior.menuOpenAnchorText === text;
  diagnosticTarget = allowConversationButton || optionsDisclosure || allowOnceButton || allowButton;
  if (!prepare?.choice) {
    // Passive geometry is a wakeup hint only. Exact card ownership and a fresh
    // trusted-input hit test are still required immediately before dispatch.
    const reachable = element => {
      if (!element || !visible(element) || element.disabled || element.getAttribute('aria-disabled') === 'true'
        || element.closest('[inert]')) return false;
      const center = point(element);
      if (!center || center.x < 0 || center.y < 0 || Math.round(center.x) >= innerWidth
        || Math.round(center.y) >= innerHeight) return false;
      const hit = document.elementFromPoint(Math.round(center.x), Math.round(center.y));
      return hit === element || !!hit && element.contains(hit);
    };
    result.targetHitMask = (reachable(allowOnceButton) ? 1 : 0) | (reachable(allowButton) ? 2 : 0)
      | (reachable(allowConversationButton) ? 4 : 0) | (reachable(optionsDisclosure) ? 8 : 0);
  }
  if (prepare?.choice) {
    result.allowPoint = null;
    result.allowOncePoint = null;
    result.allowConversationPoint = null;
    result.optionsPoint = null;
    result.targetState = "changed";
    // Only a proven exact permission choice may prepare its target. Ordinary
    // inspection never scrolls or consumes an activation attempt.
    const conversation = prepare.choice === 'allow_conversation';
    const openingOptions = prepare.choice === 'open_options';
    const selected = openingOptions ? optionsDisclosure : conversation ? allowConversationButton
      : prepare.choice === 'allow' ? allowButton : allowOnceButton;
    diagnosticTarget = selected;
    const eligible = observation => openingOptions
      ? observation.cardCount > 0
        && observation.optionsDisclosureCount === 1 && !observation.optionsExpanded
      : decideApproval('full_access', observation).preferredChoice === prepare.choice;
    if (prepare.cardKey !== prior.cardKey || prepare.proofKey !== prior.proofKey
      || (prior.menuOpenAttempted && prior.menuOpenAnchorText !== text)
      || !eligible(result) || !selected || !visible(selected) || selected.disabled
      || selected.getAttribute("aria-disabled") === "true" || selected.closest('[inert]')) return finish();
    if (!prepare.recheck) selected.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    // Instant scroll plus synchronous geometry/hit testing flushes current layout.
    // Frame callbacks may stop in hidden windows and must never gate approval.
    // This preparation performs no input; dispatch remains on the host boundary.
    const after = await inspectApproval({ cardKey: prepare.cardKey });
    if (after.cardKey !== prepare.cardKey || after.proofKey !== prepare.proofKey
      || !eligible(after) || !selected.isConnected || !visible(selected) || selected.disabled
      || selected.getAttribute("aria-disabled") === "true" || selected.closest('[inert]')) return finish();
    const target = point(selected);
    result.targetState = "outside_viewport";
    if (!target || target.x < 0 || target.y < 0
      || Math.round(target.x) >= innerWidth || Math.round(target.y) >= innerHeight) return finish();
    const hit = document.elementFromPoint(Math.round(target.x), Math.round(target.y));
    diagnosticHit = hit; diagnosticHitTested = true;
    result.targetState = "occluded";
    if (hit !== selected && !selected.contains(hit)) {
      // Content-free witness at the failed hit-test boundary, never authority to click.
      // DOM labels, selectors, coordinates and element references stay in the renderer.
      result.obstruction = {
        kind: !hit ? "none" : hit === document.documentElement || hit === document.body ? "document"
          : hit.closest('dialog,[role="dialog"],[aria-modal="true"]') ? "dialog"
          : hit.closest('button,a,input,select,textarea,[role="button"]') ? "control" : "other",
        inCard: !!hit && card.contains(hit),
        pointerEventsNone: getComputedStyle(selected).pointerEvents === "none",
        inert: !!selected.closest('[inert]'),
        documentHidden: document.visibilityState === "hidden",
      };
      return finish();
    }
    // Passive, card-local receipt of actual browser input. No click, authority or polling here.
    if (!openingOptions && prior.receiptButton !== selected && typeof selected.addEventListener === "function") {
      prior.receiptButton = selected;
      const preparedProofKey = prior.proofKey;
      const preparedCardKey = prior.cardKey;
      const receive = event => {
        if (!event.isTrusted) return;
        prior.inputReceived = true;
        // One disposable receipt survives immediate removal. No element or card text is retained.
        registry.receipt = { cardKey: preparedCardKey, proofKey: preparedProofKey };
        selected.removeEventListener("click", receive, true);
      };
      selected.addEventListener("click", receive, { capture: true });
    }
    result.targetState = "ready";
    if (openingOptions) {
      prior.menuOpenAnchorText = text;
      prior.menuOpenAttempted = true;
      result.optionsPoint = target;
    }
    else if (conversation) result.allowConversationPoint = target;
    else if (prepare.choice === "allow") result.allowPoint = target;
    else result.allowOncePoint = target;
  }
  if (prepare?.collectAll) {
    result.cards = [{ ...result }];
    for (let index = 1; index < cards.length; index++) {
      result.cards.push(await inspectApproval({ index }));
    }
  }
  return finish();
}`;

/**
 * Current ChatGPT composer renderer variants observed across the supported Web surface.
 * The semantic layer still requires exactly one visible/editable element and one matching
 * send control in its ancestor form; this selector list does not weaken that proof.
 */
export const CHATGPT_CURRENT_COMPOSER_SELECTOR = [
  '[data-testid="prompt-textarea"]',
  '#prompt-textarea',
  '[contenteditable="true"][data-lexical-editor="true"]',
  'form[data-chatgpt-composer] [data-composer-markdown][contenteditable="true"][role="textbox"]',
  '[data-composer-body] [contenteditable="true"][role="textbox"]',
].join(', ');

const COMPOSER_SELECTOR_SOURCE = JSON.stringify(CHATGPT_CURRENT_COMPOSER_SELECTOR);
const STOP_SELECTOR_SOURCE = JSON.stringify('[data-testid="stop-button"], button[aria-label="Stop"], button[aria-label="중지"]');
const READ_COMPOSER_BODY = String.raw`function (element) {
  const chips = new Set(element.querySelectorAll(
    '[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]'
  ));
  const cursors = new Set(element.querySelectorAll('[data-inline-selection-pill-cursor-target]'));
  const trailingBreak = node => node instanceof HTMLElement && node.tagName === "BR"
    && (node.getAttribute("class") || "").split(/\s+/).includes("ProseMirror-trailingBreak");
  let leadingChip = false;
  let value = "";
  const read = node => {
    if (chips.has(node)) {
      if (chips.size === 1 && value.length === 0) leadingChip = true;
      return;
    }
    if (cursors.has(node) || trailingBreak(node)) return;
    if (node instanceof HTMLElement && node.tagName === "BR") value += "\n";
    else if (node.childNodes?.length) {
      for (const child of node.childNodes) read(child);
    } else value += node.textContent || "";
  };
  let previousBlock = false;
  let hasPrevious = false;
  for (const child of element.childNodes) {
    if (chips.has(child)) { read(child); continue; }
    if (cursors.has(child) || trailingBreak(child)) continue;
    const block = child instanceof HTMLElement && /^(P|DIV)$/.test(child.tagName);
    if (hasPrevious && (block || previousBlock)) value += "\n";
    read(child);
    previousBlock = block;
    hasPrevious = true;
  }
  value = value.replace(/\r\n?/g, "\n");
  // Exactly one leading separator belongs to the chip, including Chromium's NBSP.
  const hasSeparator = leadingChip && /^[ \u00a0]/.test(value);
  return { text: hasSeparator ? value.slice(1) : value, hasSeparator };
}`;

const SEND_CONTROL_SOURCE = String.raw`
  const controlSelector = 'button, [role="button"]';
  const sendSemantic = control => {
    if (!(control instanceof HTMLElement)) return;
    const id = control.getAttribute("data-testid") || "";
    const label = (control.getAttribute("aria-label") || control.textContent || "").replace(/\s+/g, " ").trim();
    if (/stop|cancel|remove|delete|edit|중지|취소|삭제|제거|수정/i.test(id + " " + label)) return;
    if (/^(queue(-message)?|add-to-queue)(-button)?$/i.test(id)
      || /^(queue( message)?|add to queue|대기열에 추가)$/i.test(label)) return "queue";
    if (/queue|대기열/i.test(id + " " + label)) return;
    if (id === "send-button" || control.getAttribute("type") === "submit") return "send";
  };`;

const OBSERVE_CHATGPT_SURFACE = String.raw`async function observeChatGptSurface(stopProbeAuthor) {
  const visibleRead = stopProbeAuthor?.visibleConversation;
  const viewportRead = stopProbeAuthor?.latestExchangeViewport;
  const visibleMessages = [];
  const visiblePartialReasons = new Set();
  let visibleQuestion, visiblePairedAnswer, questionGroup, questionUnambiguous = false, latestUnambiguous = false, currentAnswerVisible = false;
  let visibleProgress = [], visibleErrors = [];
  let visibleLatestAnswer, visibleActivity, visibleTruncated = false, visiblePartial = false, visibleAssistantSeen = false;
  const answerMarkdown = ${assistantMarkdown.toString()};
  const answerSemanticBody = ${assistantSemanticBody.toString()};
  const requestPayload = ${readAuthorPayload.toString()};
  const visible = element => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none"
      && style.visibility !== "hidden"
      && style.opacity !== "0"
      && element.getClientRects().length > 0;
  };
  const text = element => element instanceof HTMLElement
    ? (element.innerText || element.textContent || "").replace(/\r\n?/g, "\n")
    : "";
  const readComposerBody = ${READ_COMPOSER_BODY};
  const connectorNames = element => {
    if (!(element instanceof HTMLElement)) return [];
    return [...element.querySelectorAll(
      '[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]'
    )].map(part => part.getAttribute("data-keyword") || part.getAttribute("app-mention-display-name") || "")
      .filter(name => name.length > 0);
  };
  const attachmentNames = element => {
    if (!(element instanceof HTMLElement)) return [];
    const form = element.closest("form[data-chatgpt-composer], form");
    if (!(form instanceof HTMLElement)) return [];
    const result = new Set();
    const add = value => {
      const normalized = String(value || "").replace(/\s+/g, " ").trim();
      if (normalized && normalized.length <= 240 && !/[\r\n]/.test(normalized)) result.add(normalized);
    };
    for (const candidate of form.querySelectorAll('[data-composer-attachments] [role="group"], .composer-attachment-surface')) {
      if (!(candidate instanceof HTMLElement) || !visible(candidate)) continue;
      add(candidate.getAttribute("aria-label"));
      const labelledBy = candidate.getAttribute("aria-labelledby");
      if (labelledBy) add(document.getElementById(labelledBy)?.textContent);
    }
    for (const root of form.querySelectorAll('[data-composer-attachments]')) {
      if (!(root instanceof HTMLElement) || !visible(root)) continue;
      for (const candidate of root.querySelectorAll('[aria-label], span, p')) {
        if (!(candidate instanceof HTMLElement) || !visible(candidate)) continue;
        add(candidate.getAttribute("aria-label"));
        add(candidate.textContent);
      }
    }
    return [...result];
  };

  const composerSelector = ${COMPOSER_SELECTOR_SOURCE};
  const composerElements = [...document.querySelectorAll(composerSelector)];
  const composers = (visibleRead ? [] : composerElements).map((element, index) => ({
    key: composerElements.length === 1 ? "composer:primary" : "composer:" + index,
    visible: visible(element),
    editable: element.getAttribute("contenteditable") === "true",
    ownedByChatGptForm: element.closest("form[data-chatgpt-composer], form") !== null,
    text: element instanceof HTMLElement ? readComposerBody(element).text : "",
    connectorNames: connectorNames(element),
    attachmentNames: attachmentNames(element),
  }));

  const sendControls = [];
  ${SEND_CONTROL_SOURCE}
  let steeringControlProbe;
  composerElements.forEach((element, index) => {
    const form = element.closest("form[data-chatgpt-composer], form");
    if (!form) return;
    const composerKey = composerElements.length === 1 ? "composer:primary" : "composer:" + index;
    const controls = [...form.querySelectorAll(controlSelector)];
    const sendBucket = controls.filter(control => sendSemantic(control) === "send");
    const queueBucket = controls.filter(control => sendSemantic(control) === "queue");
    sendBucket.forEach((control, controlIndex) => {
      sendControls.push({
        key: sendBucket.length === 1 ? "send:" + composerKey : "send:" + composerKey + ":" + controlIndex,
        composerKey,
        visible: visible(control),
        enabled: !control.disabled && control.getAttribute("aria-disabled") !== "true",
        semantic: "send",
      });
    });
    queueBucket.forEach((control, controlIndex) => {
      sendControls.push({
        key: queueBucket.length === 1 ? "queue:" + composerKey : "queue:" + composerKey + ":" + controlIndex,
        composerKey,
        visible: visible(control),
        enabled: !control.disabled && control.getAttribute("aria-disabled") !== "true",
        semantic: "queue",
      });
    });
    if (!visibleRead && composerKey === "composer:primary") {
      const allButtons = [...form.querySelectorAll('button, [role="button"]')];
      const visibleButtons = allButtons.filter(visible);
      const enabledButtons = visibleButtons.filter(btn => !btn.disabled && btn.getAttribute("aria-disabled") !== "true");
      const visibleSendsForForm = sendControls.filter(item => item.composerKey === composerKey && item.visible);
      steeringControlProbe = {
        formButtonCount: allButtons.length,
        visibleButtonCount: visibleButtons.length,
        enabledButtonCount: enabledButtons.length,
        stopVisible: [...form.querySelectorAll(${STOP_SELECTOR_SOURCE})].some(visible),
        sendCount: visibleSendsForForm.filter(item => item.semantic === "send").length,
        queueCount: visibleSendsForForm.filter(item => item.semantic === "queue").length,
        disabledSendOrQueueCount: visibleSendsForForm.filter(item => !item.enabled).length,
      };
    }
  });

  const stopControls = [...new Set(composerElements.flatMap(element => {
    const form = element.closest('form[data-chatgpt-composer], form');
    return form ? [...form.querySelectorAll(${STOP_SELECTOR_SOURCE})] : [];
  }))];
  const stopVisible = stopControls.some(visible);
  const queuedMessages = visibleRead ? [] : [...document.querySelectorAll('[data-testid*="queued-message"], [data-testid*="queue-item"], [data-queued-message]')]
    .filter(node => node instanceof HTMLElement && visible(node) && !node.closest("[data-turn-key]"))
    .slice(0, 16)
    .map((node, index) => ({ key: "queue-item:" + index, text: text(node).trim().slice(0, 65536) }))
    .filter(item => item.text.length > 0);
  const isErrorRegionNode = node => node instanceof HTMLElement && (
    node.getAttribute('role') === 'alert'
    || node.getAttribute('data-message-error') !== null
    || node.getAttribute('data-testid') === 'message-error'
  );
  const isNewChatAction = node => {
    if (!(node instanceof HTMLElement) || !visible(node) || node.closest('nav, aside, [data-testid="sidebar"]')) return false;
    const tid = (node.getAttribute('data-testid') || '').toLowerCase();
    if (tid.includes('new-chat')) {
      return true;
    }
    if (node.tagName === 'A' && node.getAttribute('href') !== null) {
      try {
        const target = new URL(node.getAttribute('href'), location.href);
        return target.origin === location.origin && target.pathname === '/' && !target.searchParams.has('temporary-chat');
      } catch { return false; }
    }
    return false;
  };
  const readyComposerCount = composers.filter(item => item.visible && item.editable && item.ownedByChatGptForm).length;
  const mainRoot = document.querySelector('main') || document.body;
  const pageAuthoredSelector = '[data-user-message-bubble], [data-markdown-text-style="assistant-message"], [data-message-author-role="user"], [data-message-author-role="assistant"], [data-conversation-role="user"], [data-conversation-role="assistant"]';
  const pageApprovalSelector = '${APPROVAL_SURFACE_SELECTOR}';
  const isNonFailureContextNode = node => Boolean(
    node.closest('nav, aside, [data-testid="sidebar"]')
    || node.closest(pageAuthoredSelector)
    || node.closest(pageApprovalSelector)
  );
  let pageContextLimit;
  let conversationUnavailable;
  let unavailableConversationId;
  const unavailableNoticePattern = /\b(?:conversation\s+(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s+)?(?:not found|does not exist|was deleted)|no such conversation)\b|대화를?\s*찾을\s*수\s*없|존재하지\s*않는\s*대화/i;
  if (!visibleRead && location.origin === 'https://chatgpt.com') {
    const noticeSelector = '[role="alert"], [data-message-error], [data-testid="message-error"], [data-sonner-toast]';
    const roots = [mainRoot, document.body || document].filter((root, index, list) => Boolean(root) && list.indexOf(root) === index);
    const seenNoticeNodes = new Set();
    for (const root of roots) {
      for (const candidate of root.querySelectorAll(noticeSelector)) {
        if (seenNoticeNodes.has(candidate)) continue;
        seenNoticeNodes.add(candidate);
        if (!visible(candidate) || isNonFailureContextNode(candidate)) continue;
        const notice = text(candidate).replace(/\s+/g, ' ').trim();
        if (!unavailableNoticePattern.test(notice)) continue;
        const idMatch = notice.match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
        if (idMatch && idMatch[1]) unavailableConversationId = idMatch[1].toLowerCase();
        if (/^\/c\/[A-Za-z0-9_-]{8,128}$/.test(location.pathname) && readyComposerCount === 0) conversationUnavailable = true;
        if (conversationUnavailable || unavailableConversationId) break;
      }
      if (conversationUnavailable || unavailableConversationId) break;
    }
  }
  if (!visibleRead && mainRoot && readyComposerCount === 0) {
    const noticeCandidates = [...mainRoot.querySelectorAll(
      '[role="alert"], [data-message-error], [data-testid="message-error"]'
    )].filter(node => visible(node) && !isNonFailureContextNode(node));
    for (const candidate of noticeCandidates) {
      const notice = text(candidate).replace(/\s+/g, ' ').trim();
      const parent = candidate.parentElement;
      const scope = parent instanceof HTMLElement && parent !== document.body && parent !== mainRoot
        && !isNonFailureContextNode(parent) && !parent.querySelector('[data-turn-key]')
        ? parent : candidate;
      const errorRegionPresent = isErrorRegionNode(candidate)
        || [...scope.querySelectorAll('[role="alert"], [data-message-error], [data-testid="message-error"]')].some(node => visible(node) && !isNonFailureContextNode(node));
      const newChatActionPresent = isNewChatAction(scope)
        || [...scope.querySelectorAll('a[href], button, [role="button"]')].some(isNewChatAction);
      if (errorRegionPresent && newChatActionPresent) {
        const detailText = text(scope).replace(/\s+/g, ' ').trim().slice(0, 512);
        pageContextLimit = {
          observed: true,
          composerUnavailable: true,
          errorRegionPresent,
          newChatActionPresent,
          ...(detailText ? { detail: detailText } : {}),
        };
        break;
      }
    }
  }
  const turns = [];
  let latestUserBubble, latestUserTurn, latestAssistantGroup;
  let latestGroupCompleted = false, latestGroupStreaming = false;
  const groups = [...document.querySelectorAll("[data-turn-key]")];
  // Optimistic renderer keys can disappear during hydration while the public logical
  // turn anchor remains. Bind only an exact, unique anchor inside its keyed group and
  // the current document. Duplicate/nested groups expose no such identity capability.
  const documentKey = document.documentElement?.getAttribute('data-page-load-id');
  const logicalAnchors = new Map();
  const anchorCounts = new Map();
  if (documentKey && documentKey.length <= 256) for (const group of groups) {
    if (!(group instanceof HTMLElement) || group.querySelectorAll('[data-turn-key]').length) continue;
    const nodes = [...group.querySelectorAll('[data-content-search-turn-key]')];
    if (nodes.length !== 1) continue;
    const key = nodes[0].getAttribute('data-content-search-turn-key');
    if (!key || key.length > 256) continue;
    const anchor = JSON.stringify([documentKey, key]);
    logicalAnchors.set(group, anchor);
    anchorCounts.set(anchor, (anchorCounts.get(anchor) || 0) + 1);
  }
  for (const group of groups) {
    if (!(group instanceof HTMLElement)) continue;
    if (viewportRead && group !== groups.at(-1)) continue;
    const rawKey = group.getAttribute("data-turn-key");
    if (!rawKey) continue;
    const candidateAnchor = logicalAnchors.get(group);
    const lineageAnchor = candidateAnchor && anchorCounts.get(candidateAnchor) === 1 ? candidateAnchor : undefined;
    const primaryUser = group.querySelector("[data-user-message-bubble]");
    const userAlternatives = primaryUser ? [] : [...group.querySelectorAll('[data-message-author-role="user"], [data-conversation-role="user"]')];
    // An alternate renderer can hydrate the role wrapper before the usual
    // bubble selector. Never choose between multiple role-owned user branches.
    const user = primaryUser ?? (userAlternatives.length === 1 ? userAlternatives[0] : null);
    if (user && !visibleRead) {
      const payload = requestPayload(user);
      latestUserBubble = user;
      const turn = {
        key: "user:" + rawKey,
        role: "user",
        ...(lineageAnchor ? { lineageAnchor } : {}),
        ...(payload.value !== undefined ? { contentText: payload.value } : {}),
        ...(payload.candidates ? { candidateTexts: payload.candidates } : {}),
        ...(payload.presentationTexts ? { presentationTexts: payload.presentationTexts } : {}),
        ...(payload.richPresentation ? { richPresentation: true } : {}),
        userPayloadReason: payload.reason,
        userPayloadStructure: { rootCount: payload.rootCount, ...(payload.nestedRoots !== undefined ? { nestedRoots: payload.nestedRoots } : {}), ...(payload.equivalentRoots !== undefined ? { equivalentRoots: payload.equivalentRoots } : {}), ...(payload.outerLength !== undefined ? { outerLength: payload.outerLength, innerLength: payload.innerLength } : {}) },
      };
      turns.push(turn); latestUserTurn = turn;
    }
    // Markdown styling is shared by public status prose and final messages.
    // Classify the marker-owned status branch before choosing an answer body.
    const authoredMessageSelector = '[data-user-message-bubble], [data-content-search-unit-key], [data-message-author-role], [data-turn-key]';
    const isStatusBranch = branch => branch instanceof HTMLElement
      && !['data-user-message-bubble', 'data-content-search-unit-key', 'data-message-author-role', 'data-turn-key']
        .some(name => branch.getAttribute(name) !== null)
      && !branch.querySelector(authoredMessageSelector);
    const agentStarts = [...group.querySelectorAll('[data-chatgpt-agent-turn-start]')];
    const agentShell = agentStarts.length === 1 ? agentStarts[0].parentElement : undefined;
    let ownedAgentShell = agentShell && group.contains(agentShell) && isStatusBranch(agentShell)
      ? agentShell : undefined;
    // A start marker can be a sibling of the public disclosure rather than its
    // child. Search only bounded sibling branches of that exact owned marker;
    // never promote the whole keyed turn (which also contains user/final text).
    let shellSearchDepth = 0, shellCandidateCount = 0;
    if ((!ownedAgentShell || ownedAgentShell.querySelectorAll('button[aria-expanded][aria-labelledby]').length === 0) && agentStarts.length === 1) {
      let parent = agentShell;
      for (; parent && group.contains(parent) && shellSearchDepth < 4; parent = parent.parentElement) {
        shellSearchDepth++;
        if (parent.children.length > 64) { shellCandidateCount = 65; break; }
        const candidates = [...parent.children].slice(0, 64).filter(branch =>
          isStatusBranch(branch)
          && branch.querySelectorAll('button[aria-expanded][aria-labelledby]').length === 1);
        shellCandidateCount = candidates.length;
        if (candidates.length === 1) { ownedAgentShell = candidates[0]; break; }
        if (candidates.length > 1 || parent === group) break;
      }
    }
    const progressRoot = group.querySelector('[data-streaming-response-status]') || ownedAgentShell;
    const answerCandidates = [...group.querySelectorAll('[data-markdown-text-style="assistant-message"]'),
      ...group.querySelectorAll('[data-message-author-role="assistant"] .markdown')];
    const answerBody = answerCandidates.find(body => !progressRoot?.contains(body));
    const progressRowTitle = row => row.querySelector('button[aria-expanded], [data-markdown-text-tone="tertiary"]');
    const progressAnchors = progressRoot ? (progressRoot === ownedAgentShell
      ? [progressRoot] : [...progressRoot.querySelectorAll('[data-item-anchor]')]) : [];
    // A display:contents wrapper has no box even when its owned children render.
    // Visibility belongs to rendered content; hidden ancestors still exclude that subtree.
    const progressStyles = new WeakMap();
    const progressAllowedCache = new WeakMap();
    const progressVisibleCache = new WeakMap();
    const progressNodeStyle = node => {
      if (!progressStyles.has(node)) progressStyles.set(node, getComputedStyle(node));
      return progressStyles.get(node);
    };
    const progressAllowed = node => {
      if (!(node instanceof HTMLElement)) return true;
      if (progressAllowedCache.has(node)) return progressAllowedCache.get(node);
      const style = progressNodeStyle(node);
      const allowed = node.getAttribute('hidden') === null && node.getAttribute('aria-hidden') !== 'true'
        && style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse'
        && style.opacity !== '0' && progressAllowed(node.parentElement);
      progressAllowedCache.set(node, allowed);
      return allowed;
    };
    const progressVisible = node => {
      if (!(node instanceof HTMLElement)) return false;
      if (progressVisibleCache.has(node)) return progressVisibleCache.get(node);
      const shown = progressAllowed(node) && (node.getClientRects().length > 0
        || progressNodeStyle(node).display === 'contents' && [...node.children].some(progressVisible));
      progressVisibleCache.set(node, shown);
      return shown;
    };
    const completionControls = () => [...group.querySelectorAll('button[data-testid="copy-turn-action-button"], .turn-action-controls button')];
    const completionEligible = control => !control.closest('[data-user-message-bubble], [data-message-author-role="user"], [data-conversation-role="user"], [class~="group/user-message"]');
    const hasCompletionControls = () => completionControls().some(control => visible(control) && completionEligible(control));
    // Accessibility alerts belong to their UI owner; an approval announcement
    // is not a provider failure. Keep independent errors outside those roots.
    const errorCandidates = [...group.querySelectorAll('[data-message-error], [data-testid="message-error"], [role="alert"]')];
    const approvalRoots = [...group.querySelectorAll('${APPROVAL_SURFACE_SELECTOR}')];
    // Error-looking prose inside any authored branch belongs to that branch.
    const authoredUserRoots = [...group.querySelectorAll(
      '[data-user-message-bubble], [data-message-author-role="user"], [data-conversation-role="user"], [data-markdown-text-style="user-message"]')];
    const nonFailureRoots = [...authoredUserRoots, ...answerCandidates, progressRoot, ...approvalRoots].filter(Boolean);
    const providerErrors = errorCandidates.filter(node => !nonFailureRoots.some(root => root.contains(node)));
    const failure = providerErrors.find(node => progressVisible(node)
      && (node.getAttribute('role') !== 'alert' || !stopVisible));
    if (visibleRead) {
      // Inspection is independent of the semantic body/ownership proof. Read only
      // rendered authored branches, never draft, folded payload or status contents.
      const excluded = new Set(progressRoot ? [progressRoot] : []);
      for (const control of group.querySelectorAll('[aria-expanded="false"][aria-controls]')) {
        const target = document.getElementById(control.getAttribute('aria-controls'));
        if (target && group.contains(target)) excluded.add(target);
      }
      if (progressRoot) for (const control of progressRoot.querySelectorAll('[aria-controls]')) {
        const target = document.getElementById(control.getAttribute('aria-controls'));
        if (target && group.contains(target)) excluded.add(target);
      }
      const chrome = node => ['BUTTON', 'SVG', 'SCRIPT', 'STYLE', 'INPUT', 'TEXTAREA', 'SELECT', 'NAV'].includes(node.tagName)
        || node.getAttribute('role') === 'button' || node.getAttribute('contenteditable') === 'true'
        || node.getAttribute('data-testid') === 'tool-approval-card'
        || node.getAttribute('data-codex-approval-surface') === 'true';
      const presentationOmitted = node => {
        const style = progressNodeStyle(node);
        return node.tagName === 'DETAILS' && !node.hasAttribute('open')
          || style.contentVisibility === 'hidden' || style.clipPath && style.clipPath !== 'none'
          || style.clip && style.clip !== 'auto'
          || (style.webkitLineClamp && style.webkitLineClamp !== 'none' && style.webkitLineClamp !== '0')
          || ['hidden', 'clip'].includes(style.overflowY) && node.scrollHeight > node.clientHeight;
      };
      const ineligibleReason = (node, publicLabel) => {
        for (let parent = node; parent && parent !== group.parentElement; parent = parent.parentElement) {
          if (presentationOmitted(parent) || !progressAllowed(parent)) return 'presentation_limited';
          if ((chrome(parent) && parent !== publicLabel) || (excluded.has(parent) && !(publicLabel && parent === progressRoot)))
            return 'body_extraction_limited';
        }
        if (!progressVisible(node)) return 'no_rendered_bounds';
      };
      const eligible = (node, publicLabel) => !ineligibleReason(node, publicLabel);
      const bodyText = (roots, maxChars = visibleRead.maxChars, publicLabel, affectsHistory = true) => {
        let value = '', truncated = false, lineBreak = false;
        const append = part => {
          if (!part) return;
          if (lineBreak && value && !value.endsWith('\n')) part = '\n' + part;
          lineBreak = false;
          const remaining = maxChars - value.length;
          if (part.length > remaining) truncated = true;
          value += part.slice(0, remaining);
        };
        const visit = node => {
          if (truncated) return;
          if (node.nodeType === 3) { append(node.textContent || ''); return; }
          if (!(node instanceof HTMLElement) || chrome(node) && node !== publicLabel) return;
          const reason = ineligibleReason(node, publicLabel);
          if (reason) {
            if (affectsHistory) { visiblePartial = true; visiblePartialReasons.add(reason); }
            return;
          }
          const block = /^(?:P|DIV|LI|PRE|BLOCKQUOTE|H[1-6]|TR|BR)$/.test(node.tagName);
          if (block) lineBreak = true;
          for (const child of node.childNodes) visit(child);
          if (block) lineBreak = true;
        };
        for (const root of roots) visit(root);
        return { text: value, truncated };
      };
      const addMessage = (role, roots) => {
        const body = bodyText(roots);
        if (body.text.trim()) {
          visibleMessages.push({ role, ...body });
          if (visibleMessages.length > visibleRead.maxMessages) { visibleMessages.shift(); visibleTruncated = true; }
        } else {
          visiblePartial = true;
          if (roots.some(root => eligible(root))) visiblePartialReasons.add('body_extraction_limited');
        }
        return body;
      };
      const userRoot = user || group.querySelector('[data-message-author-role="user"], [data-conversation-role="user"]');
      if (userRoot) {
        const body = addMessage('user', [userRoot]);
        questionGroup = group;
        questionUnambiguous = authoredUserRoots.every(root => root === userRoot || root.contains(userRoot) || userRoot.contains(root));
        visibleQuestion = body.text.trim() ? body : undefined;
        visiblePairedAnswer = undefined;
      }
      const authoredAnswers = [...new Set(answerCandidates)].filter(body => !progressRoot?.contains(body));
      const visibleAnswers = authoredAnswers.filter(body => eligible(body));
      const assistantRoots = [...group.querySelectorAll('[data-message-author-role="assistant"], [data-conversation-role="assistant"]')];
      const authoredRoleRoots = assistantRoots.filter(body => !progressRoot?.contains(body) && !(progressRoot && body.contains(progressRoot)));
      const roleRoots = authoredRoleRoots.filter(body => eligible(body));
      const candidates = visibleAnswers.length ? visibleAnswers : roleRoots;
      const roots = candidates.filter(body => !candidates.some(other => other !== body && other.contains(body)));
      // Only expose UI signals scoped to the latest unambiguous keyed turn.
      const latestGroup = group === groups.at(-1);
      const signalVisible = node => {
        if (!node || !progressVisible(node)) return false;
        for (let parent = node; parent; parent = parent.parentElement) {
          if (presentationOmitted(parent) || excluded.has(parent) && parent !== progressRoot) return false;
        }
        return true;
      };
      const visibleFailure = providerErrors.some(node => signalVisible(node)
        && (node.getAttribute('role') !== 'alert' || !stopVisible));
      const uniqueLatest = latestGroup && !groups.some(other => other !== group
        && (other.getAttribute('data-turn-key') === rawKey || other.contains(group) || group.contains(other)));
      if (viewportRead) {
        if (!uniqueLatest || !userRoot || !questionUnambiguous || roots.length > 1) return { coverage: 'unconfirmed' };
        const targets = [userRoot, ...roots, progressRoot, ...providerErrors.filter(signalVisible)].filter(Boolean);
        const viewportWidth = innerWidth, viewportHeight = innerHeight;
        const viewport = { left: 0, top: 0, right: viewportWidth, bottom: viewportHeight };
        const rect = r => ({ left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height });
        const nonempty = r => Object.values(r).every(Number.isFinite) && r.right > r.left && r.bottom > r.top;
        const intersect = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
          right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
        const same = (a, b) => a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
        if (!nonempty(viewport)) return { coverage: 'unconfirmed' };
        const observed = [], geometry = [];
        let partial = (answerCandidates.length > 0 || assistantRoots.length > 0) && roots.length === 0;
        let rendered = false;
        const visit = node => {
          if (!progressAllowed(node)) return;
          const boxes = [...node.getClientRects()].map(rect).filter(nonempty);
          if (!boxes.length && progressNodeStyle(node).display === 'contents') {
            for (const child of node.children) visit(child);
            return;
          }
          for (const box of boxes) {
            rendered = true;
            let clipped = intersect(box, viewport);
            for (let parent = node.parentElement; parent; parent = parent.parentElement) {
              const style = progressNodeStyle(parent);
              if (style.clipPath && style.clipPath !== 'none' || style.clip && style.clip !== 'auto') {
                partial = true; clipped = null; break;
              }
              const clipX = style.overflowX && style.overflowX !== 'visible';
              const clipY = style.overflowY && style.overflowY !== 'visible';
              if (!clipX && !clipY) continue;
              const bounds = parent.getBoundingClientRect();
              const left = bounds.left + parent.clientLeft, top = bounds.top + parent.clientTop;
              clipped = intersect(clipped, { left: clipX ? left : -Infinity, right: clipX ? left + parent.clientWidth : Infinity,
                top: clipY ? top : -Infinity, bottom: clipY ? top + parent.clientHeight : Infinity });
            }
            geometry.push([box, clipped]);
            if (!clipped || !same(box, clipped)) partial = true;
            if (clipped && nonempty(clipped)) observed.push(clipped);
          }
        };
        for (const target of targets) {
          const count = geometry.length;
          visit(target);
          if (count === geometry.length) partial = true;
        }
        if (!observed.length) return { coverage: rendered && geometry.every(([, clipped]) => clipped && Object.values(clipped).every(Number.isFinite))
          ? 'outside-viewport' : 'unconfirmed' };
        let bounds = { left: Math.min(...observed.map(r => r.left)), top: Math.min(...observed.map(r => r.top)),
          right: Math.max(...observed.map(r => r.right)), bottom: Math.max(...observed.map(r => r.bottom)) };
        // A sticky composer may cover the bottom of the conversation even when its scroll container extends behind it.
        for (const form of new Set(composerElements.map(node => node.closest('form')).filter(visible))) {
          const cover = rect(form.getBoundingClientRect());
          if (!nonempty(intersect(bounds, cover))) continue;
          if (cover.left > bounds.left || cover.right < bounds.right || cover.bottom < bounds.bottom) return { coverage: 'unconfirmed' };
          bounds = { ...bounds, bottom: cover.top }; partial = true;
        }
        if (!nonempty(bounds)) return { coverage: 'outside-viewport' };
        // Keep the crop within the latest group's observed layout. An unrelated hit is evidence of occlusion.
        for (const box of observed.map(box => intersect(box, bounds)).filter(nonempty)) {
          const x = (box.left + box.right) / 2, y = (box.top + box.bottom) / 2;
          const hit = document.elementFromPoint(x, y);
          if (!hit || !group.contains(hit)) return { coverage: 'unconfirmed' };
        }
        const slot = Symbol.for('chatgpt-tela.latest-exchange-viewport');
        const state = globalThis[slot] ||= { nodes: new WeakMap(), next: 0 };
        const nodeId = node => {
          if (!state.nodes.has(node)) state.nodes.set(node, ++state.next);
          return state.nodes.get(node);
        };
        const identity = JSON.stringify([documentKey, rawKey, [group, ...targets].map(nodeId), geometry, partial]);
        return { coverage: partial ? 'partial' : 'visible', region: { x: bounds.left, y: bounds.top,
          width: bounds.right - bounds.left, height: bounds.bottom - bounds.top, viewportWidth, viewportHeight, identity } };
      }
      if (uniqueLatest) {
        latestUnambiguous = true;
        const shortText = (node, publicLabel) => bodyText([node], 240, publicLabel, false).text.replace(/\s+/g, ' ').trim();
        visibleProgress = [...new Set(progressAnchors.filter(signalVisible).slice(-3).map(row => {
          if (row !== ownedAgentShell) {
            const label = progressRowTitle(row);
            return signalVisible(label) ? shortText(label, label) : '';
          }
          const controls = [...row.querySelectorAll('button[aria-expanded][aria-labelledby]')].filter(signalVisible);
          if (controls.length !== 1) return '';
          const labels = [...row.querySelectorAll('[id]')].filter(node =>
            node.getAttribute('id') === controls[0].getAttribute('aria-labelledby'));
          return labels.length === 1 && signalVisible(labels[0]) ? shortText(labels[0], labels[0]) : '';
        }).filter(Boolean))];
        visibleErrors = [...new Set(providerErrors.filter(signalVisible).slice(-2).map(node => shortText(node)).filter(Boolean))];
        if (stopVisible && stopControls.filter(signalVisible).length === 1
          && (signalVisible(progressRoot) || roots.some(signalVisible))) {
          visibleActivity = 'generating';
        } else if (visibleFailure) visibleActivity = 'error';
      }
      if (roots.length || answerCandidates.length || assistantRoots.length || progressRoot || visibleFailure) {
        visibleAssistantSeen = true;
        const body = addMessage('assistant', roots);
        if (!roots.length) for (const candidate of [...authoredAnswers, ...authoredRoleRoots]) {
          const reason = ineligibleReason(candidate);
          if (reason) visiblePartialReasons.add(reason);
        }
        const complete = !visibleFailure && !(latestGroup && stopVisible) && hasCompletionControls();
        visibleLatestAnswer = body.text.trim() ? { ...body, complete } : undefined;
        if (latestGroup) {
          currentAnswerVisible = !!visibleLatestAnswer;
          if (questionGroup === group && roots.length === 1) visiblePairedAnswer = visibleLatestAnswer;
        }
      } else if (userRoot) visiblePartial = true;
      continue;
    }
    // Structural evidence must survive the outer visibility rejection. Do not read prose
    // here or change extraction eligibility: boxless layout and hidden UI need distinct proof.
    const progressStyle = progressRoot instanceof HTMLElement ? getComputedStyle(progressRoot) : undefined;
    const ownedControls = ownedAgentShell ? [...ownedAgentShell.querySelectorAll('button[aria-expanded][aria-labelledby]')] : [];
    const ownedVisibleControls = ownedControls.filter(progressVisible);
    const ownedLabels = ownedControls.length === 1 ? [...ownedAgentShell.querySelectorAll('[id]')]
      .filter(node => node.getAttribute('id') === ownedControls[0].getAttribute('aria-labelledby')) : [];
    let linkedRegionCount = 0, visibleLinkedRegionCount = 0;
    let progressTitleCount = 0;
    let progressDescriptionCount = 0;
    let visibleAnchorCount = 0, controlCount = 0, visibleControlCount = 0, localLabelCount = 0, visibleLabelCount = 0;
    const visibleDescription = (node, title) => {
      if (node === title) return "";
      if (node.nodeType === 3) return node.textContent || "";
      if (!(node instanceof HTMLElement) || !progressVisible(node)
        || node.getAttribute('aria-hidden') === 'true' || node.getAttribute('hidden') !== null
        || ['BUTTON', 'SVG', 'SCRIPT', 'STYLE'].includes(node.tagName)) return "";
      return [...node.childNodes].map(child => visibleDescription(child, title)).join(" ");
    };
    const publicProgress = progressRoot ? progressAnchors
      .filter(progressVisible).map(row => {
        visibleAnchorCount += 1;
        let title, disclosure;
        if (row === ownedAgentShell) {
          const candidates = [...row.querySelectorAll('button[aria-expanded][aria-labelledby]')];
          controlCount += candidates.length;
          const controls = candidates.filter(progressVisible);
          visibleControlCount += controls.length;
          if (controls.length !== 1) return "";
          disclosure = controls[0];
          const labelId = controls[0].getAttribute('aria-labelledby');
          const labels = [...row.querySelectorAll('[id]')].filter(node => node.getAttribute('id') === labelId);
          localLabelCount += labels.length;
          visibleLabelCount += labels.filter(progressVisible).length;
          if (labels.length !== 1) return "";
          title = labels[0];
        } else {
          title = progressRowTitle(row);
          disclosure = row.querySelector('button[aria-expanded]');
        }
        if (!title || !progressVisible(title)) return "";
        progressTitleCount += 1;
        const copy = title.cloneNode(true);
        copy.querySelectorAll('button, svg, [aria-hidden="true"]').forEach(control => control.remove());
        const titleText = text(copy).replace(/\s+/g, " ").trim();
        // Public disclosures may place their visible description outside the status
        // row. Follow only a unique explicit local relationship inside this owned
        // keyed turn; never scan the page or promote an answer/user body to progress.
        const regionId = disclosure?.getAttribute('aria-controls');
        const linked = regionId ? [...group.querySelectorAll('[id]')].filter(node => node.getAttribute('id') === regionId) : [];
        linkedRegionCount += Math.min(linked.length, 65);
        const region = linked.length === 1 && linked[0] !== answerBody
          && !linked[0].querySelector('[data-user-message-bubble], [data-markdown-text-style="assistant-message"], [data-turn-key]')
          && linked[0].getAttribute('data-user-message-bubble') === null
          && linked[0].getAttribute('data-markdown-text-style') !== 'assistant-message'
          && linked[0].getAttribute('data-turn-key') === null
          && progressVisible(linked[0]) ? linked[0] : undefined;
        if (region) visibleLinkedRegionCount++;
        const description = [visibleDescription(row, title), region && !row.contains(region) ? visibleDescription(region, title) : '']
          .filter(Boolean).join(' ').replace(/\s+/g, " ").trim();
        if (description) progressDescriptionCount += 1;
        return [titleText, description].filter(Boolean).join("\n\n").slice(0, 4096);
      }).filter(value => value.length > 0 && value.length <= 4096).slice(0, 64) : [];
    // Diagnostic witness only. Do not promote nearby prose into public progress.
    // A nonempty rendered paragraph outside the selected shell can appear after
    // the initial Thinking title; keep that transition observable without prose.
    const unmappedVisibleProsePresent = [...group.querySelectorAll('p')].slice(0,64).some(node =>
      !progressRoot?.contains(node) && !answerBody?.contains(node)
      && !node.closest('[data-user-message-bubble], [data-message-author-role="user"], [data-markdown-text-style="assistant-message"], [data-conversation-role="user"]')
      && progressVisible(node) && visibleDescription(node, undefined).trim().length > 0);
    const assistantBody = answerBody || group.querySelector('[data-conversation-role="assistant"]');
    // Failure-shape diagnostics stay attached to the exact keyed assistant.
    // They do not read or publish the error text or authorize a retry.
    const errorShell = failure?.parentElement && failure.parentElement !== group && group.contains(failure.parentElement)
      ? failure.parentElement : failure;
    const errorControls = errorShell ? [...errorShell.querySelectorAll('button,[role="button"]')] : [];
    const retryVisible = errorControls.some(node => progressVisible(node)
      && /^(?:retry|try again|다시\s*시도)$/i.test((node.getAttribute('aria-label') || text(node)).trim()));
    const turnNewChatAction = Boolean(errorShell && [...errorShell.querySelectorAll('a[href], button, [role="button"]')].some(isNewChatAction));
    const turnContextLimit = Boolean(failure && readyComposerCount === 0 && (
      (errorShell && turnNewChatAction)
      || pageContextLimit?.observed
    ));
    if (assistantBody || progressRoot || failure) {
      latestAssistantGroup = group;
      // A keyed turn can contain both the user's Copy message control and an
      // unfinished assistant body. User-owned actions cannot settle the answer.
      const completionCandidates = completionControls();
      const visibleCompletionCandidates = completionCandidates.filter(visible);
      const eligibleCompletionCandidates = completionCandidates.filter(completionEligible);
      const visibleEligibleCompletionCandidates = visibleCompletionCandidates.filter(completionEligible);
      const completionReady = !!assistantBody && visibleEligibleCompletionCandidates.length > 0;
      const answer = answerBody || (completionReady ? assistantBody : undefined);
      const answerText = answer ? answerMarkdown(answer) : undefined;
      const answerTrimmed = answerText?.trim() ?? "";
      const answerBodyAnimated = !!answerBody?.hasAttribute('data-markdown-animated');
      const streamingActive = Boolean(
        group.getAttribute('aria-busy') === 'true'
        || assistantBody?.getAttribute('aria-busy') === 'true'
        || (assistantBody && (assistantBody.classList?.contains('result-streaming') || assistantBody.querySelector?.('.result-streaming'))));
      const transientPlaceholder = answerTrimmed.length > 0 && /^(?:\.{3,}|…+)$/.test(answerTrimmed) && (answerBodyAnimated || !answerBody);
      const complete = completionReady && answerTrimmed.length > 0 && !streamingActive && !transientPlaceholder;
      if (group === groups.at(-1)) {
        latestGroupCompleted = complete;
        latestGroupStreaming = streamingActive;
      }
      let bodyStructure;
      try {
        // Capture *only* selector/path and block shapes. No text or DOM attributes
        // leave this diagnostic boundary, including for presentation-hidden blocks.
        if (answer instanceof HTMLElement) {
          const selectedRootIndex = answerCandidates.indexOf(answer);
          const source = selectedRootIndex < 0 ? 'role_fallback'
            : answer.getAttribute('data-markdown-text-style') === 'assistant-message'
              ? 'markdown_message' : 'assistant_markdown';
          const path = [];
          let node = answer;
          while (node && node !== group && path.length < 24) {
            const parent = node.parentElement;
            if (!(parent instanceof HTMLElement)) break;
            path.push(node.tagName.toLowerCase() + ':' + [...parent.children].indexOf(node));
            node = parent;
          }
          const blocks = [...answer.querySelectorAll('p,ul,ol,li,pre,table,blockquote,h1,h2,h3,h4,h5,h6')];
          bodyStructure = {
            source, rootCandidateCount: answerCandidates.length,
            visibleRootCount: answerCandidates.filter(progressVisible).length,
            selectedRootIndex, selectedRootVisible: progressVisible(answer),
            ...(node === group ? { rootPath: path.reverse().join('/') } : {}),
            blockCount: blocks.length, visibleBlockCount: blocks.filter(progressVisible).length,
            blockShape: blocks.slice(0, 256).map(block =>
              block.tagName.toLowerCase() + ':' + (progressVisible(block) ? 'v' : 'h')).join(','),
          };
        }
      } catch { /* Diagnostics cannot invalidate an answer observation. */ }
      turns.push({
        key: "assistant:" + rawKey,
        role: "assistant",
        parentUserTurnKey: "user:" + rawKey,
        ...(lineageAnchor ? { lineageAnchor } : {}),
        // ChatGPT can expose copy/turn-action controls before generation is finished. The current
        // composer Stop control is the stronger in-progress signal and must dominate those actions.
        phase: failure ? "failed" : (stopVisible || streamingActive) ? "streaming" : complete ? "complete" : "thinking",
        // Body content and completion authority are independent. Historical action controls
        // can disappear during a new turn without changing the committed answer body.
        text: answerText,
        // A sole code block is the literal body; its language/copy chrome is presentation.
        // Prose remains literal DOM text. Never unescape rendered Markdown into a protocol.
        plainBodyText: (() => {
          if (!answer) return undefined;
          // Reuse the authored-body boundary instead of a second DOM layout walker.
          const parts = JSON.parse(answerSemanticBody(answer)).filter(([kind, value]) => kind !== "text" || value.trim());
          return parts.length === 1 && parts[0][0] === "code" ? parts[0][1] : answer.textContent;
        })(),
        // Reuse the delivered answer serializer. A separate DOM-attribute codec made
        // decorative icon hydration invalidate unchanged answers.
        bodyProof: answerBody ? { version: 1, value: answerSemanticBody(answerBody) } : undefined,
        ...(bodyStructure ? { bodyStructure } : {}),
        failureDetail: failure ? text(failure) : undefined,
        ...(turnContextLimit ? { failureCode: "context_limit" } : {}),
        publicProgress,
        completionProbe: { bodyPresent: !!assistantBody,
          candidateCount: Math.min(65, completionCandidates.length),
          visibleCandidateCount: Math.min(65, visibleCompletionCandidates.length),
          eligibleCandidateCount: Math.min(65, eligibleCompletionCandidates.length),
          visibleEligibleCount: Math.min(65, visibleEligibleCompletionCandidates.length),
          nestedGroupCount: Math.min(65, group.querySelectorAll('[data-turn-key]').length),
          insideKeyedGroup: !!group.parentElement?.closest('[data-turn-key]') },
        progressProbe: {
          failureCandidateCount: Math.min(65, errorCandidates.length),
          failureEligibleCount: Math.min(65, providerErrors.length),
          failureVisibleEligibleCount: Math.min(65, providerErrors.filter(progressVisible).length),
          failureApprovalCount: Math.min(65, errorCandidates.filter(node => approvalRoots.some(root => root.contains(node))).length),
          failureAuthoredRootCount: Math.min(65, new Set(answerCandidates).size),
          failureGroupLatest: group === groups.at(-1),
          failureActionControlCount: Math.min(65, errorControls.length),
          failureRetryVisible: retryVisible,
          failureStopVisible: stopVisible,
          completionControlsPresent: complete,
          failureSource: failure ? failure.getAttribute('role') === 'alert' ? 'alert' : 'provider_marker' : 'none',
          // Prose may use the same renderer as a final answer. Observe that boundary
          // without relabelling answer content as progress or recording its text.
          answerBodyCount: Math.min(65, group.querySelectorAll('[data-markdown-text-style="assistant-message"]').length),
          visibleAnswerBodyCount: Math.min(65, [...group.querySelectorAll('[data-markdown-text-style="assistant-message"]')].filter(progressVisible).length),
          answerBodyOutsideProgress: !!answerBody && !progressRoot?.contains(answerBody),
          answerBodyAnimated,
          streamingActive,
          answerProsePresent: !!answerBody && progressVisible(answerBody) && !!answerBody.textContent?.trim(),
          answerBlockCount: Math.min(65, answerBody?.querySelectorAll('p,ul,ol,pre,table,blockquote').length ?? 0),
          unmappedVisibleProsePresent, linkedRegionCount, visibleLinkedRegionCount, containerPresent: !!progressRoot, anchorCount: progressAnchors.length, titleCount: progressTitleCount, descriptionCount: progressDescriptionCount, containerVisible: !!progressRoot && progressVisible(progressRoot), markerCount: agentStarts.length, agentShellEligible: !!ownedAgentShell, shellSearchDepth, shellCandidateCount, visibleAnchorCount, controlCount, visibleControlCount, localLabelCount, visibleLabelCount,
          containerDisplay: progressStyle?.display === "none" ? "none" : progressStyle?.display === "contents" ? "contents" : "other",
          containerVisibilityHidden: progressStyle?.visibility === "hidden" || progressStyle?.visibility === "collapse",
          containerOpacityZero: progressStyle?.opacity === "0",
          containerHasRects: !!progressRoot && progressRoot.getClientRects().length > 0,
          ownedControlCount: ownedControls.length, ownedVisibleControlCount: ownedVisibleControls.length,
          ownedLocalLabelCount: ownedLabels.length, ownedVisibleLabelCount: ownedLabels.filter(visible).length },
      });
    }
  }

  if (viewportRead) return { coverage: 'unconfirmed' };
  if (visibleRead) {
    if (!visibleMessages.length && !visibleAssistantSeen && !stopVisible) return null;
    // Spend the excerpt budget newest-first. The legacy answer has its own bound.
    let remaining = visibleRead.maxChars;
    const messages = [];
    for (const message of visibleMessages.reverse()) {
      if (!remaining) { visibleTruncated = true; break; }
      const text = message.text.slice(0, remaining);
      const truncated = message.truncated || text.length < message.text.length;
      visibleTruncated ||= truncated;
      messages.unshift({ ...message, text, truncated });
      remaining -= text.length;
    }
    const boundLatest = body => ({ ...body, text: body.text.slice(0, 4096), truncated: body.truncated || body.text.length > 4096 });
    const question = visibleQuestion && boundLatest(visibleQuestion);
    const sameGroup = latestUnambiguous && questionUnambiguous && questionGroup === groups.at(-1);
    const answer = question && sameGroup && visiblePairedAnswer ? boundLatest(visiblePairedAnswer) : undefined;
    return { ...(visibleMessages.some(message => message.role === 'assistant') ? { assistantBodyObserved: true } : {}),
      latest: { ...(question ? { question } : {}), ...(answer ? { answer } : {}),
        pairing: answer ? 'paired' : question && sameGroup && !currentAnswerVisible ? 'missing' : 'unconfirmed' },
      signals: { stopVisible, progress: visibleProgress, errors: visibleErrors },
      ...(visiblePartialReasons.size ? { partialReasons: [...visiblePartialReasons] } : {}),
      ...(visibleLatestAnswer ? { answer: visibleLatestAnswer } : {}),
      ...(visibleActivity ? { activity: visibleActivity } : {}),
      conversation: { messages, truncated: visibleTruncated, partial: visiblePartial || visibleTruncated
        || stopVisible || !visibleLatestAnswer?.complete } };
  }

  if (latestUserBubble && latestUserTurn) {
    try { latestUserTurn.userPayloadProbe = (${authorDiagnosticProbe.toString()})(latestUserBubble); }
    catch { latestUserTurn.userPayloadProbe = { author_probe_available: false }; }
  }
  let standaloneError;
  const latestGroup = groups.at(-1);
  if (mainRoot && latestGroup && !stopVisible && !latestGroupCompleted && !latestGroupStreaming && !pageContextLimit?.observed) {
    const retryLabelPattern = /^(?:retry|try again|다시\s*시도)$/i;
    const deliveryTimeoutPattern = ${MESSAGE_DELIVERY_TIMED_OUT_PATTERN.toString()};
    const isRetryControl = node => node instanceof HTMLElement && visible(node)
      && retryLabelPattern.test((node.getAttribute('aria-label') || text(node)).trim());
    const isExcludedStandaloneNode = node => Boolean(
      !(node instanceof HTMLElement)
      || isNonFailureContextNode(node)
      || node.closest('[data-turn-key], code, pre, blockquote, [data-sonner-toast], [data-testid*="toast"], [role="status"]')
    );
    const isStrictlyFollowing = (before, after) => {
      if (!before || !after || before === after) return false;
      if (before.contains?.(after) || after.contains?.(before)) return false;
      if (typeof before.compareDocumentPosition === 'function') {
        return (before.compareDocumentPosition(after) & 4) !== 0;
      }
      return true;
    };
    const primaryComposer = composerElements.find(element => visible(element)
      && (element.getAttribute('contenteditable') === 'true' || element.tagName === 'TEXTAREA')) ?? composerElements[0];
    const isCompactStandaloneScope = scope => Boolean(
      scope instanceof HTMLElement
      && scope !== document.body && scope !== mainRoot
      && !isExcludedStandaloneNode(scope)
      && !scope.querySelector('[data-turn-key]')
      && !scope.querySelector(pageAuthoredSelector)
      && !composerElements.some(el => scope.contains(el))
    );
    const normalizeStandaloneDetail = rawText => rawText
      .replace(/\s+/g, ' ')
      .replace(/\s+(?:retry|try again|다시\s*시도)$/i, '')
      .trim();
    const isPositionedBetweenLatestAndComposer = scope =>
      isStrictlyFollowing(latestGroup, scope) && (!primaryComposer || isStrictlyFollowing(scope, primaryComposer));
    const tryStandaloneScope = (scope, explicitErrorRegion, preferredText) => {
      if (!isCompactStandaloneScope(scope) || !visible(scope)) return false;
      if (!isPositionedBetweenLatestAndComposer(scope)) return false;
      const scopeButtons = [...scope.querySelectorAll('button, [role="button"]')];
      const retryPresent = isRetryControl(scope) || scopeButtons.some(isRetryControl);
      const detail = normalizeStandaloneDetail(preferredText || text(scope));
      if (!detail || detail.length > 512) return false;
      const matchesTimeout = deliveryTimeoutPattern.test(detail);
      if (!matchesTimeout || (!explicitErrorRegion && !retryPresent)) return false;
      standaloneError = { observed: true, detail, retryVisible: retryPresent };
      return true;
    };
    const errorNodes = [...mainRoot.querySelectorAll('[role="alert"], [data-message-error], [data-testid="message-error"]')]
      .filter(node => visible(node) && !isExcludedStandaloneNode(node));
    for (const candidate of errorNodes) {
      const candidateText = text(candidate).replace(/\s+/g, ' ').trim();
      const parent = candidate.parentElement;
      const scope = parent && isCompactStandaloneScope(parent)
        && [...parent.querySelectorAll('button, [role="button"]')].some(isRetryControl)
        ? parent : candidate;
      if (tryStandaloneScope(scope, true, candidateText)) break;
    }
    if (!standaloneError) {
      const retryButtons = [...mainRoot.querySelectorAll('button, [role="button"]')]
        .filter(node => isRetryControl(node) && !isExcludedStandaloneNode(node));
      for (const button of retryButtons) {
        let scope = button.parentElement;
        for (let depth = 0; scope && depth < 3; depth++, scope = scope.parentElement) {
          if (!isCompactStandaloneScope(scope)) break;
          if (tryStandaloneScope(scope, false, '')) break;
        }
        if (standaloneError) break;
      }
    }
  }
  let stopLineageProbe;
  if (stopProbeAuthor) {
    try {
      const accepted = stopProbeAuthor.lineageAnchor && JSON.parse(stopProbeAuthor.lineageAnchor);
      const assistant = turns.filter(item => item.role === 'assistant').at(-1);
      const current = assistant?.lineageAnchor && JSON.parse(assistant.lineageAnchor);
      const previousLogicalKey = accepted?.[1];
      const originalKeyNodes = previousLogicalKey === undefined ? [] : [...document.querySelectorAll('[data-content-search-turn-key]')]
        .filter(node => node.getAttribute('data-content-search-turn-key') === previousLogicalKey);
      stopLineageProbe = {
        accepted_anchor_present: !!accepted,
        document_key_present: Boolean(documentKey),
        ...(accepted && documentKey ? { document_key_matches: documentKey === accepted[0] } : {}),
        ...(assistant ? { renderer_turn_key_matches: assistant.parentUserTurnKey === stopProbeAuthor.key } : {}),
        ...(accepted && current ? { logical_turn_key_matches: current[1] === previousLogicalKey } : {}),
        ...(accepted ? {
          accepted_logical_key_present_in_dom: originalKeyNodes.length > 0,
          accepted_logical_key_in_assistant_group: !!latestAssistantGroup && originalKeyNodes.some(node => latestAssistantGroup.contains(node)),
        } : {}),
      };
    } catch { /* Diagnostic comparison must not change the semantic observation. */ }
  }
  let canonicalStopPair;
  if (stopProbeAuthor?.contentFingerprint) {
    try {
      const slot = Symbol.for(${CANONICAL_PAIR_PROBE});
      const probe = globalThis[slot];
      canonicalStopPair = await probe?.match(stopProbeAuthor.contentFingerprint, latestAssistantGroup);
    } catch { /* Missing evidence cannot authorize Stop. */ }
  }
  // During first-send hydration the author can unmount, while the conversation
  // title still contains the exact request header. Require a matching copy in
  // the conversation header and carry only the digest and a hash of the title.
  return { url: location.href, composers, sendControls, turns,
    ...(queuedMessages.length ? { queuedMessages } : {}),
    ...(steeringControlProbe ? { steeringControlProbe } : {}),
    ...(pageContextLimit ? { contextLimit: pageContextLimit } : {}),
    ...(standaloneError ? { standaloneError } : {}),
    ...(conversationUnavailable ? { conversationUnavailable: true } : {}),
    ...(unavailableConversationId ? { unavailableConversationId } : {}),
    ...(stopLineageProbe ? { stopLineageProbe } : {}), ...(canonicalStopPair ? { canonicalStopPair } : {}) };
}`;

const REPLACE_COMPOSER_TEXT = String.raw`function (argument) {
  const selector = ${COMPOSER_SELECTOR_SOURCE};
  const composers = [...document.querySelectorAll(selector)].filter(element => element instanceof HTMLElement && element.getClientRects().length > 0);
  if (composers.length !== 1 || argument.composerKey !== "composer:primary") {
    throw new Error("ChatGPT current composer is not uniquely addressable");
  }
  const composer = composers[0];
  composer.focus();
  const selection = document.getSelection();
  if (!selection) throw new Error("ChatGPT composer selection is unavailable");
  const range = document.createRange();
  range.selectNodeContents(composer);
  selection.removeAllRanges();
  selection.addRange(range);
  const command = argument.text.length === 0 ? "delete" : "insertText";
  const value = argument.text.length === 0 ? null : argument.text;
  if (!document.execCommand(command, false, value)) {
    throw new Error("ChatGPT composer rejected plain-text insertion");
  }
}`;

const INSPECT_COMPOSER_DRAFT = String.raw`function (argument) {
  const selector = ${COMPOSER_SELECTOR_SOURCE};
  const composers = [...document.querySelectorAll(selector)].filter(element => element instanceof HTMLElement && element.getClientRects().length > 0);
  if (composers.length !== 1 || argument.composerKey !== "composer:primary") return undefined;
  const text = (${READ_COMPOSER_BODY})(composers[0]).text;
  // Only a bounded head leaves the page; the host builds the preview from it.
  return text.length ? { length: text.length, head: text.slice(0, argument.headChars) } : undefined;
}`;

const APPEND_COMPOSER_TEXT = String.raw`function (argument) {
  const selector = ${COMPOSER_SELECTOR_SOURCE};
  const composers = [...document.querySelectorAll(selector)].filter(element => element instanceof HTMLElement && element.getClientRects().length > 0);
  if (composers.length !== 1 || argument.composerKey !== "composer:primary") {
    throw new Error("ChatGPT current composer is not uniquely addressable");
  }
  const composer = composers[0];
  const readComposerBody = ${READ_COMPOSER_BODY};
  const existing = readComposerBody(composer);
  const text = existing.hasSeparator && existing.text === "" && argument.text.startsWith(" ")
    ? argument.text.slice(1) : argument.text;
  composer.focus();
  const selection = document.getSelection();
  if (!selection) throw new Error("ChatGPT composer selection is unavailable");
  const range = document.createRange();
  range.selectNodeContents(composer);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
  if (!document.execCommand("insertText", false, text)) {
    throw new Error("ChatGPT composer rejected appended plain text");
  }
}`;

const FOCUS_COMPOSER = String.raw`function (argument) {
  if (argument.route !== undefined && location.origin + location.pathname !== argument.route) {
    throw new Error("ChatGPT connector selection left the original conversation");
  }
  const selector = ${COMPOSER_SELECTOR_SOURCE};
  const composers = [...document.querySelectorAll(selector)].filter(element => element instanceof HTMLElement && element.getClientRects().length > 0);
  if (composers.length !== 1 || argument.composerKey !== "composer:primary") {
    throw new Error("ChatGPT current composer is not uniquely addressable");
  }
  const composer = composers[0];
  if (argument.ownedDraft) {
    if (argument.selectionOwned && (document.telaConnectorSelectionComposer?.node !== composer
      || document.telaConnectorSelectionComposer?.url !== location.href)) throw new Error("ChatGPT connector composer changed before cleanup");
    const form = composer.closest("form[data-chatgpt-composer], form");
    const visible = element => element instanceof HTMLElement && element.getClientRects().length > 0
      && getComputedStyle(element).visibility !== "hidden" && getComputedStyle(element).display !== "none";
    const pills = [...composer.querySelectorAll('[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]')]
      .map(part => part.getAttribute("data-keyword") || part.getAttribute("app-mention-display-name") || "");
    const expected = argument.ownedDraft;
    if (!form || composer.getAttribute("contenteditable") !== "true"
      || (${READ_COMPOSER_BODY})(composer).text !== expected.text
      || pills.length !== (expected.connectorName ? 1 : 0)
      || expected.connectorName && pills[0] !== expected.connectorName
      || [...form.querySelectorAll('[data-composer-attachments] [role="group"], .composer-attachment-surface, [data-composer-attachments] [aria-label], [data-composer-attachments] span, [data-composer-attachments] p')]
        .some(part => visible(part) && (part.textContent || part.getAttribute("aria-label") || part.getAttribute("aria-labelledby")))) {
      throw new Error("ChatGPT composer draft ownership changed before cleanup");
    }
  }
  composer.focus();
}`;

const PREPARE_CONNECTOR_SELECTION = String.raw`async function (argument) {
  const composerSelector = ${COMPOSER_SELECTOR_SOURCE};
  const pillSelector = '[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]';
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const activeComposer = () => {
    const composers = [...document.querySelectorAll(composerSelector)].filter(visible);
    if (composers.length !== 1 || argument.composerKey !== "composer:primary") {
      throw new Error("ChatGPT current composer is not uniquely addressable");
    }
    return composers[0];
  };
  const selectedNames = composer => [...composer.querySelectorAll(pillSelector)].filter(visible)
    .map(part => part.getAttribute("data-keyword") || part.getAttribute("app-mention-display-name") || "")
    .filter(name => name.length > 0);

  if (typeof argument.connectorName !== "string" || !argument.connectorName.trim()
    || argument.connectorName.length > 128 || /[\u0000\r\n]/.test(argument.connectorName)) {
    throw new Error("ChatGPT connector identity is invalid");
  }
  let composer = activeComposer();
  const route = location.origin + location.pathname;
  const already = selectedNames(composer);
  if (already.length > 1) throw new Error("ChatGPT composer has multiple selected connectors");
  if (already.length === 1) {
    if (already[0] !== argument.connectorName) throw new Error("ChatGPT composer has a different selected connector");
    return { state: "selected", route };
  }
  const clone = composer.cloneNode(true);
  if (!(clone instanceof HTMLElement)) throw new Error("ChatGPT composer clone failed");
  clone.querySelectorAll(pillSelector + ', [data-inline-selection-pill-cursor-target]').forEach(part => part.remove());
  if ((clone.textContent || "").trim().length !== 0) {
    throw new Error("ChatGPT connector selection refuses a non-empty composer");
  }
  composer.focus();
  const selection = document.getSelection();
  if (!selection) throw new Error("ChatGPT composer selection is unavailable");
  const range = document.createRange();
  range.selectNodeContents(composer);
  selection.removeAllRanges();
  selection.addRange(range);
  document.telaConnectorSelectionComposer = { node: composer, url: location.href };
  return { state: "ready", route };
}`;

// A rendered row may still be clipped by the picker or lie outside the viewport.
const CONNECTOR_HISTORY_SELECTOR_SOURCE = JSON.stringify('[data-turn-key], [data-message-author-role], [data-conversation-role]');

// A catalog card may expose the exact app name and pass hit-testing while
// its action is navigation to the app's detail page. Only selection controls
// are candidates for activation; a label alone is never an input target.
function connectorSelectionControl(element: HTMLElement): HTMLElement | undefined {
  const target = element.closest<HTMLElement>(
    'button, [role="button"], [role="menuitem"], [role="option"], [data-list-navigation-item="true"], [tabindex="0"]',
  );
  if (!target || target.closest("a[href]") || target.querySelector("a[href]")
    || target.tagName.toLowerCase() === "a" && target.hasAttribute("href")) return undefined;
  if (target.tagName.toLowerCase() === "button" || ["button", "menuitem", "option"].includes(target.getAttribute("role") ?? "")
    || target.getAttribute("data-list-navigation-item") === "true"
    || target.closest('[role="menu"], [role="listbox"], [role="dialog"], [data-mention-list-scroll-area]')) return target;
  return undefined;
}

const LOCATE_CONNECTOR_TARGET = String.raw`async function (argument) {
  if (argument.route !== undefined && location.origin + location.pathname !== argument.route) throw new Error("ChatGPT connector selection left the original conversation");
  const composerSelector = ${COMPOSER_SELECTOR_SOURCE};
  const rowSelector = '.__menu-item[tabindex="0"], [data-mention-list-scroll-area] button[data-list-navigation-item="true"]';
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const waitUntil = async (predicate, timeoutMessage) => {
    if (predicate() || argument.recheck) return;
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const observer = new MutationObserver(() => {
        try { if (predicate()) finish(); } catch (error) { finish(error); }
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      const timer = setTimeout(() => finish(new Error(timeoutMessage())), 5000);
    });
  };

  let visibleRows = [];
  let exactRows = [];
  let exactVisibleAnywhere = 0;
  let visibleListboxes = 0;
  let visibleMenus = 0;
  let visibleDialogs = 0;
  let mentionChars = 0;
  let composerFocused = false;
  let visibleAddContextButtons = 0;
  let temporaryChat = false;
  await waitUntil(() => {
    visibleRows = [...document.querySelectorAll(rowSelector)].filter(visible);
    exactRows = visibleRows.filter(row => {
      const title = ((row.innerText || row.textContent || "").split("\n")[0] || "").replace(/\s+/g, " ").trim();
      return title === argument.connectorName;
    });
    exactVisibleAnywhere = [...document.querySelectorAll("body *")].filter(visible).filter(element => {
      const title = ((element.innerText || element.textContent || "").split("\n")[0] || "").replace(/\s+/g, " ").trim();
      return title === argument.connectorName;
    }).length;
    visibleListboxes = [...document.querySelectorAll('[role="listbox"]')].filter(visible).length;
    visibleMenus = [...document.querySelectorAll('[role="menu"]')].filter(visible).length;
    visibleDialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible).length;
    const composers = [...document.querySelectorAll(composerSelector)].filter(visible);
    if (composers.length === 1) {
      const composer = composers[0];
      mentionChars = (composer.textContent || "").length;
      composerFocused = composer === document.activeElement || composer.contains(document.activeElement);
    }
    visibleAddContextButtons = [...document.querySelectorAll('button[data-composer-navigation-target="add-context"]')]
      .filter(visible).length;
    try { temporaryChat = new URL(location.href).searchParams.get("temporary-chat") === "true"; }
    catch { temporaryChat = false; }
    return exactRows.length > 0;
  }, () => "ChatGPT connector target lookup timed out (visible_rows=" + visibleRows.length
    + ", exact_rows=" + exactRows.length
    + ", exact_visible_anywhere=" + exactVisibleAnywhere
    + ", listboxes=" + visibleListboxes
    + ", menus=" + visibleMenus
    + ", dialogs=" + visibleDialogs
    + ", mention_chars=" + mentionChars
    + ", composer_focused=" + composerFocused
    + ", add_context_buttons=" + visibleAddContextButtons
    + ", temporary_chat=" + temporaryChat + ")");
  if (exactRows.length !== 1) throw new Error("ChatGPT connector menu is ambiguous for the configured identity");
  if (argument.route !== undefined && location.origin + location.pathname !== argument.route) throw new Error("ChatGPT connector selection left the original conversation");
  return (${ownedPointerPoint.toString()})(exactRows[0], argument.recheck);
}`;

// Short, composer-only readback. Names are used locally for exact cleanup,
// never emitted to diagnostics or persisted as a new recovery record.
const OBSERVE_CONNECTOR_DRAFT = String.raw`function (argument) {
  const visible = element => element instanceof HTMLElement && element.getClientRects().length > 0
    && getComputedStyle(element).display !== "none" && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0";
  const composers = [...document.querySelectorAll(${COMPOSER_SELECTOR_SOURCE})].filter(visible);
  const composer = composers.length === 1 ? composers[0] : undefined;
  const form = composer?.closest("form[data-chatgpt-composer], form");
  const routeMatches = location.origin + location.pathname === argument.route;
  if (!composer || !form || composer.getAttribute("contenteditable") !== "true" || !routeMatches) return null;
  const chips = [...composer.querySelectorAll('[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]')];
  return {
    sameComposer: document.telaConnectorSelectionComposer?.node === composer
      && document.telaConnectorSelectionComposer?.url === location.href,
    text: (${READ_COMPOSER_BODY})(composer).text,
    rawChars: (composer.textContent || "").length,
    names: chips.map(part => part.getAttribute("data-keyword") || part.getAttribute("app-mention-display-name") || ""),
    attachments: [...form.querySelectorAll('[data-composer-attachments] [role="group"], .composer-attachment-surface, [data-composer-attachments] [aria-label], [data-composer-attachments] span, [data-composer-attachments] p')]
      .some(part => visible(part) && (part.textContent || part.getAttribute("aria-label") || part.getAttribute("aria-labelledby"))),
  };
}`;

interface ConnectorDraftObservation {
  readonly sameComposer: boolean;
  readonly text: string;
  readonly rawChars: number;
  readonly names: readonly string[];
  readonly attachments: boolean;
}

/** Failure-only structural witness; no labels, row text, HTML, account, or prompt leave the page. */
const OBSERVE_CONNECTOR_FAILURE_STRUCTURE = String.raw`function (argument) {
  // ChatGPT connector failure structure v1. The entire adapter can change with provider UI.
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const count = selector => Math.min(512, [...document.querySelectorAll(selector)].filter(visible).length);
  return {
    routeMatches: location.origin + location.pathname === argument.route,
    composerCount: count(${JSON.stringify(CHATGPT_CURRENT_COMPOSER_SELECTOR)}),
    addContextCount: count('button[data-composer-navigation-target="add-context"]'),
    menuCount: count('[role="menu"]'),
    dialogCount: count('[role="dialog"]'),
    listboxCount: count('[role="listbox"]'),
    candidateRowCount: count('[role="menuitem"], [role="option"], [data-list-navigation-item]'),
  };
}`;

const PREPARE_ADD_CONTEXT = String.raw`function (argument) {
  if (argument.route !== undefined && location.origin + location.pathname !== argument.route) throw new Error("ChatGPT connector selection left the original conversation");
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const buttons = [...document.querySelectorAll('button[data-composer-navigation-target="add-context"]')]
    .filter(visible);
  if (buttons.length !== 1) {
    throw new Error("ChatGPT add-context control is not unique (visible=" + buttons.length + ")");
  }
  return (${ownedPointerPoint.toString()})(buttons[0], argument.recheck);
}`;

const LOCATE_ADD_CONTEXT_TARGET = String.raw`async function (argument) {
  if (argument.route !== undefined && location.origin + location.pathname !== argument.route) throw new Error("ChatGPT connector selection left the original conversation");
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const fullText = element => (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
  const normalized = element => ((element.innerText || element.textContent || "").split("\n")[0] || "")
    .replace(/\s+/g, " ").trim();
  const candidates = () => [...document.querySelectorAll(
    'button[data-list-navigation-item="true"], [role="menuitem"], [role="option"]',
  )].filter(visible).filter(element => !element.closest(${CONNECTOR_HISTORY_SELECTOR_SOURCE}));
  const highlighted = element => (element.hasAttribute("data-highlighted") && element.getAttribute("data-highlighted") !== "false")
    || element.getAttribute("aria-current") === "true"
    || element.getAttribute("aria-selected") === "true";
  const result = (kind, element, rows) => {
    if (argument.route !== undefined && location.origin + location.pathname !== argument.route) throw new Error("ChatGPT connector selection left the original conversation");
    if (argument.preparePointerFor && argument.preparePointerFor !== kind) {
      throw new Error("ChatGPT add-context target changed before pointer preparation");
    }
    const highlights = rows.filter(highlighted);
    return {
      kind,
      ...(argument.preparePointerFor ? { point: (${ownedPointerPoint.toString()})(element, argument.recheck) } : {}),
      rowCount: rows.length,
      targetIndex: rows.indexOf(element),
      highlighted: highlights.length === 1 && highlights[0] === element,
      highlightedIndex: highlights.length === 1 ? rows.indexOf(highlights[0]) : -1,
      categoryShapes,
      genericAttributeShapes,
    };
  };
  const waitUntil = async predicate => {
    if (predicate() || argument.recheck) return;
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const observer = new MutationObserver(() => {
        try { if (predicate()) finish(); } catch (error) { finish(error); }
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      const timer = setTimeout(() => finish(), 3000);
    });
  };

  let rows = [];
  let exact = [];
  let more = [];
  let apps = [];
  let exactContained = [];
  let labeled = [];
  let moreContained = [];
  let appsContained = [];
  let pluginsContained = [];
  let sourcesContained = [];
  let toolsContained = [];
  let connectorsContained = [];
  let categoryShapes = [];
  let genericAttributeShapes = [];
  await waitUntil(() => {
    rows = candidates();
    exact = rows.filter(row => normalized(row) === argument.connectorName);
    more = rows.filter(row => ["More", "더 보기"].includes(normalized(row)));
    apps = rows.filter(row => ["Apps", "앱", "Plugins", "플러그인"].includes(normalized(row)));
    exactContained = rows.filter(row => fullText(row).includes(argument.connectorName));
    labeled = exactContained.filter(row => [...row.querySelectorAll('*')]
      .some(element => visible(element) && fullText(element) === argument.connectorName));
    moreContained = rows.filter(row => /(^|\s)(More|더 보기)(\s|$)/i.test(fullText(row)));
    appsContained = rows.filter(row => /(^|\s)(Apps?|앱)(\s|$)/i.test(fullText(row)));
    pluginsContained = rows.filter(row => /(^|\s)(Plugins?|플러그인)(\s|$)/i.test(fullText(row)));
    sourcesContained = rows.filter(row => /(^|\s)(Sources?|소스)(\s|$)/i.test(fullText(row)));
    toolsContained = rows.filter(row => /(^|\s)(Tools?|도구)(\s|$)/i.test(fullText(row)));
    connectorsContained = rows.filter(row => /(^|\s)(Connectors?|커넥터)(\s|$)/i.test(fullText(row)));
    const categorized = [
      ...appsContained.map(row => ["apps", row]),
      ...toolsContained.map(row => ["tools", row]),
      ...moreContained.map(row => ["more", row]),
      ...pluginsContained.map(row => ["plugins", row]),
      ...sourcesContained.map(row => ["sources", row]),
      ...connectorsContained.map(row => ["connectors", row]),
    ];
    categoryShapes = categorized.map(([kind, row]) => {
      const bounds = row.getBoundingClientRect();
      return [
        kind,
        row.tagName.toLowerCase(),
        row.getAttribute("role") || "none",
        row.getAttribute("data-testid") || "none",
        row.getAttribute("data-list-navigation-item") || "none",
        row.getAttribute("data-composer-navigation-target") || "none",
        row.getAttribute("aria-haspopup") || "none",
        row.getAttribute("aria-expanded") || "none",
        Math.round(bounds.width),
        Math.round(bounds.height),
      ].join(":");
    });
    const genericPattern = /(more|apps?|plugins?|tools?|sources?|connectors?|더\s*보기|앱|플러그인|도구|소스|커넥터)/i;
    genericAttributeShapes = rows.flatMap((row, index) => {
      const values = [
        ["aria-label", row.getAttribute("aria-label")],
        ["title", row.getAttribute("title")],
        ["data-testid", row.getAttribute("data-testid")],
        ["data-value", row.getAttribute("data-value")],
        ["data-action", row.getAttribute("data-action")],
        ["data-state", row.getAttribute("data-state")],
      ].filter(([, value]) => typeof value === "string" && genericPattern.test(value));
      return values.map(([name, value]) => [index, name, value].join(":"));
    });
    return exact.length > 0 || more.length > 0 || apps.length > 0 || labeled.length > 0;
  });
  if (exact.length > 1) throw new Error("ChatGPT add-context menu exposed duplicate exact connector rows");
  if (exact.length === 1) return result("connector", exact[0], rows);
  // A description can be laid out inline. Require an exact label element
  // within the candidate row; a similarly named integration is not a match.
  if (labeled.length === 1) return result("connector", labeled[0], rows);
  if (labeled.length > 1) throw new Error("ChatGPT add-context menu exposed duplicate connector-containing rows");
  if (more.length === 1) return result("more", more[0], rows);
  if (more.length > 1) throw new Error("ChatGPT add-context menu exposed duplicate More rows");
  if (moreContained.length === 1) return result("more", moreContained[0], rows);
  if (moreContained.length > 1) throw new Error("ChatGPT add-context menu exposed duplicate More-containing rows");
  if (apps.length === 1) return result("apps", apps[0], rows);
  if (apps.length > 1) throw new Error("ChatGPT add-context menu exposed duplicate Apps rows");
  if (appsContained.length === 1) return result("apps", appsContained[0], rows);
  if (appsContained.length > 1) throw new Error("ChatGPT add-context menu exposed duplicate Apps-containing rows");
  if (toolsContained.length === 1) return result("apps", toolsContained[0], rows);
  if (toolsContained.length > 1) throw new Error("ChatGPT add-context menu exposed duplicate Tools-containing rows");
  throw new Error(
    "ChatGPT add-context menu exposed no recognized connector path"
    + " (visible_rows=" + rows.length
    + ", exact_rows=" + exact.length
    + ", more_rows=" + more.length
    + ", apps_rows=" + apps.length
    + ", exact_contained=" + exactContained.length
    + ", more_contained=" + moreContained.length
    + ", apps_contained=" + appsContained.length
    + ", plugins_contained=" + pluginsContained.length
    + ", sources_contained=" + sourcesContained.length
    + ", tools_contained=" + toolsContained.length
    + ", connectors_contained=" + connectorsContained.length
    + ", category_shapes=" + categoryShapes.join("|")
    + ", generic_attribute_shapes=" + genericAttributeShapes.join("|") + ")",
  );
}`;

const LOCATE_INTEGRATION_CONTEXT_TARGET = String.raw`function (argument) {
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const normalized = element => ((element.innerText || element.textContent || "").split("\n")[0] || "")
    .replace(/\s+/g, " ").trim();
  const expected = argument.kind === "apps"
    ? ["Apps", "App", "앱"]
    : argument.kind === "plugins"
      ? ["Plugins", "Plugin", "플러그인"]
      : [];
  if (expected.length === 0) throw new Error("ChatGPT integration context kind is invalid");
  const candidates = [...document.querySelectorAll(
    'button, [role="button"], [role="menuitem"], [role="option"]',
  )].filter(visible).filter(element => expected.includes(normalized(element)));
  if (candidates.length === 0) return null;
  if (candidates.length !== 1) {
    throw new Error("ChatGPT plugin context control is ambiguous (visible=" + candidates.length + ")");
  }
  return (${ownedPointerPoint.toString()})(candidates[0], argument.recheck);
}`;

const LOCATE_INTEGRATION_TAB_TARGET = String.raw`function (argument) {
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const normalized = element => ((element.innerText || element.textContent || "").split("\n")[0] || "")
    .replace(/\s+/g, " ").trim();
  const expected = argument.kind === "apps"
    ? ["Apps", "App", "앱"]
    : argument.kind === "plugins"
      ? ["Plugins", "Plugin", "플러그인"]
      : [];
  if (expected.length === 0) throw new Error("ChatGPT integration tab kind is invalid");
  const candidates = [...document.querySelectorAll('[role="tab"]')]
    .filter(visible)
    .filter(element => expected.includes(normalized(element)));
  if (candidates.length === 0) return null;
  if (candidates.length !== 1) {
    throw new Error("ChatGPT integration tab is ambiguous (visible=" + candidates.length + ")");
  }
  return (${ownedPointerPoint.toString()})(candidates[0], argument.recheck);
}`;

const INSPECT_PLUGIN_CONTEXT = String.raw`function (argument) {
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const text = element => (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
  const historySelector = ${CONNECTOR_HISTORY_SELECTOR_SOURCE};
  const elements = [...document.querySelectorAll("body *")].filter(visible)
    .filter(element => !element.closest(historySelector) && !element.querySelector(historySelector));
  const exact = elements.filter(element => (element.innerText || element.textContent || "")
    .split("\n").map(line => line.replace(/\s+/g, " ").trim()).includes(argument.connectorName));
  const contained = elements.filter(element => text(element).includes(argument.connectorName));
  const clickable = new Set();
  for (const element of exact) {
    const target = (${connectorSelectionControl.toString()})(element);
    if (target && visible(target) && !target.closest(historySelector) && !target.querySelector(historySelector)) clickable.add(target);
  }
  const shapes = [...clickable].slice(0, 12).map((element, index) => {
    const bounds = element.getBoundingClientRect();
    return [
      index,
      element.tagName.toLowerCase(),
      element.getAttribute("role") || "none",
      element.getAttribute("data-testid") || "none",
      element.getAttribute("data-list-navigation-item") || "none",
      element.getAttribute("tabindex") || "none",
      Math.round(bounds.width),
      Math.round(bounds.height),
    ].join(":");
  });
  const category = value => {
    if (/(^|\s)(More|더\s*보기)(\s|$)/i.test(value)) return "more";
    if (/(^|\s)(Apps?|앱)(\s|$)/i.test(value)) return "apps";
    if (/(^|\s)(Plugins?|플러그인)(\s|$)/i.test(value)) return "plugins";
    if (/(^|\s)(Tools?|도구)(\s|$)/i.test(value)) return "tools";
    if (/(^|\s)(Sources?|소스)(\s|$)/i.test(value)) return "sources";
    if (/(^|\s)(Connectors?|커넥터)(\s|$)/i.test(value)) return "connectors";
    if (/(^|\s)(Search|검색)(\s|$)/i.test(value)) return "search";
    return null;
  };
  const generic = [...document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], [role="tab"]')]
    .filter(visible)
    .filter(element => category(text(element)) !== null)
    .slice(0, 24)
    .map((element, index) => [
      index,
      category(text(element)),
      element.tagName.toLowerCase(),
      element.getAttribute("role") || "none",
      element.getAttribute("data-testid") || "none",
      element instanceof HTMLButtonElement && element.disabled ? "disabled" : "enabled",
      element.getAttribute("aria-disabled") || "none",
      element.getAttribute("data-state") || "none",
      element.getAttribute("aria-haspopup") || "none",
      element.getAttribute("aria-expanded") || "none",
      element.parentElement?.tagName.toLowerCase() || "none",
      element.parentElement?.getAttribute("role") || "none",
      element.parentElement?.getAttribute("data-testid") || "none",
      Math.round(element.getBoundingClientRect().width),
      Math.round(element.getBoundingClientRect().height),
    ].join(":"));
  return {
    exactCount: exact.length,
    containedCount: contained.length,
    clickableCount: clickable.size,
    clickableShapes: shapes,
    genericControls: generic,
    dialogs: [...document.querySelectorAll('[role="dialog"]')].filter(visible).length,
    listboxes: [...document.querySelectorAll('[role="listbox"]')].filter(visible).length,
    menus: [...document.querySelectorAll('[role="menu"]')].filter(visible).length,
    searchInputs: [...document.querySelectorAll('input[type="search"], input[role="searchbox"], [role="searchbox"]')]
      .filter(visible).length,
  };
}`;

const LOCATE_EXACT_CONTEXT_CONNECTOR = String.raw`async function (argument) {
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const normalized = element => ((element.innerText || element.textContent || "").split("\n")[0] || "")
    .replace(/\s+/g, " ").trim();
  const selector = 'button[data-list-navigation-item="true"], [role="menuitem"], [role="option"]';
  const historySelector = ${CONNECTOR_HISTORY_SELECTOR_SOURCE};
  const pickerElement = element => visible(element) && !element.closest(historySelector) && !element.querySelector(historySelector);
  const waitUntil = async predicate => {
    if (predicate() || argument.recheck) return;
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const observer = new MutationObserver(() => {
        try { if (predicate()) finish(); } catch (error) { finish(error); }
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      const timer = setTimeout(() => finish(), 8000);
    });
  };
  let rows = [];
  let exact = [];
  let exactTextElements = [];
  let exactClickableAncestors = [];
  let exactLineElements = [];
  let exactLineLeafElements = [];
  let stableContainedElements = [];
  let stableContainedLeafElements = [];
  let stableClickableAncestors = [];
  let stableClickableLeaves = [];
  let stableClickableShapes = [];
  let excludedContainedElements = [];
  let exactVisibleAnywhere = 0;
  let visibleDialogs = 0;
  let visibleListboxes = 0;
  let visibleMenus = 0;
  let visibleSearchInputs = 0;
  let pageClass = "other";
  let genericControlShapes = [];
  await waitUntil(() => {
    const selectionControl = ${connectorSelectionControl.toString()};
    rows = [...document.querySelectorAll(selector)].filter(pickerElement).filter(element => selectionControl(element) === element);
    exact = rows.filter(row => normalized(row) === argument.connectorName);
    const visibleElements = [...document.querySelectorAll("body *")].filter(pickerElement);
    const elementText = element => (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
    exactTextElements = visibleElements.filter(element => {
      const text = elementText(element);
      return text === argument.connectorName;
    });
    const hasExactLine = element => (element.innerText || element.textContent || "")
      .split("\n").map(line => line.replace(/\s+/g, " ").trim())
      .includes(argument.connectorName);
    exactLineElements = visibleElements.filter(hasExactLine);
    exactLineLeafElements = exactLineElements.filter(element => (
      ![...element.children].some(child => visible(child) && hasExactLine(child))
    ));
    const excluded = typeof argument.excludedConnectorName === "string" && argument.excludedConnectorName
      ? argument.excludedConnectorName : undefined;
    stableContainedElements = visibleElements.filter(element => {
      const text = elementText(element);
      return text.includes(argument.connectorName) && (!excluded || !text.includes(excluded));
    });
    stableContainedLeafElements = stableContainedElements.filter(element => (
      ![...element.children].some(child => visible(child)
        && elementText(child).includes(argument.connectorName)
        && (!excluded || !elementText(child).includes(excluded)))
    ));
    excludedContainedElements = excluded
      ? visibleElements.filter(element => elementText(element).includes(excluded))
      : [];
    exactVisibleAnywhere = visibleElements.filter(element => {
      const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
      return text === argument.connectorName || text.includes(argument.connectorName);
    }).length;
    const clickable = new Set();
    for (const element of exactLineLeafElements) {
      const target = selectionControl(element);
      if (target && pickerElement(target)) clickable.add(target);
    }
    exactClickableAncestors = [...clickable];
    const stableClickable = new Set();
    for (const element of stableContainedLeafElements) {
      const target = selectionControl(element);
      if (target && pickerElement(target)) stableClickable.add(target);
    }
    stableClickableAncestors = [...stableClickable];
    stableClickableLeaves = stableClickableAncestors.filter((element, index) => (
      !stableClickableAncestors.some((other, otherIndex) => otherIndex !== index && element.contains(other))
    ));
    stableClickableShapes = stableClickableAncestors.map((element, index) => {
      const bounds = element.getBoundingClientRect();
      return [
        index,
        element.tagName.toLowerCase(),
        element.getAttribute("role") || "none",
        element.getAttribute("data-list-navigation-item") || "none",
        element.getAttribute("data-testid") || "none",
        element.getAttribute("data-state") || "none",
        element.getAttribute("aria-current") || "none",
        element.getAttribute("aria-pressed") || "none",
        element.getAttribute("tabindex") || "none",
        Math.round(bounds.width),
        Math.round(bounds.height),
        stableClickableAncestors.some((other, otherIndex) => otherIndex !== index && element.contains(other)) ? 1 : 0,
        stableClickableAncestors.some((other, otherIndex) => otherIndex !== index && other.contains(element)) ? 1 : 0,
      ].join(":");
    });
    visibleDialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible).length;
    visibleListboxes = [...document.querySelectorAll('[role="listbox"]')].filter(visible).length;
    visibleMenus = [...document.querySelectorAll('[role="menu"]')].filter(visible).length;
    visibleSearchInputs = [...document.querySelectorAll(
      'input[type="search"], input[role="searchbox"], [role="searchbox"], input[placeholder]',
    )].filter(visible).length;
    try {
      const url = new URL(location.href);
      pageClass = url.pathname === "/" ? "home"
        : url.pathname.startsWith("/c/") ? "conversation"
        : url.pathname.includes("settings") ? "settings"
        : url.pathname.includes("plugin") || url.pathname.includes("apps") ? "plugins"
        : "other";
    } catch { pageClass = "other"; }
    const categoryFor = text => {
      if (/(^|\s)(More|더\s*보기)(\s|$)/i.test(text)) return "more";
      if (/(^|\s)(Apps?|앱)(\s|$)/i.test(text)) return "apps";
      if (/(^|\s)(Plugins?|플러그인)(\s|$)/i.test(text)) return "plugins";
      if (/(^|\s)(Tools?|도구)(\s|$)/i.test(text)) return "tools";
      if (/(^|\s)(Sources?|소스)(\s|$)/i.test(text)) return "sources";
      if (/(^|\s)(Connectors?|커넥터)(\s|$)/i.test(text)) return "connectors";
      if (/(^|\s)(Search|검색)(\s|$)/i.test(text)) return "search";
      return null;
    };
    genericControlShapes = [...document.querySelectorAll(
      'button, [role="button"], [role="menuitem"], [role="option"], [role="tab"]',
    )].filter(visible).flatMap((element, index) => {
      const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
      const category = categoryFor(text);
      if (!category) return [];
      const bounds = element.getBoundingClientRect();
      return [[
        index,
        category,
        element.tagName.toLowerCase(),
        element.getAttribute("role") || "none",
        element.getAttribute("data-testid") || "none",
        element.getAttribute("aria-haspopup") || "none",
        element.getAttribute("aria-expanded") || "none",
        Math.round(bounds.width),
        Math.round(bounds.height),
      ].join(":")];
    }).slice(0, 32);
    // An exact label without a selection control is also a settled negative
    // observation (for example, a catalog navigation link).
    return exact.length > 0 || exactClickableAncestors.length > 0 || exactLineLeafElements.length > 0
      || stableClickableAncestors.length > 0;
  });
  if (exact.length > 1) throw new Error("ChatGPT context picker exposed duplicate exact connector rows");
  const targets = exact.length === 1 ? exact : exactClickableAncestors;
  if (exact.length === 0
    && exactClickableAncestors.length === 0
    && exactLineLeafElements.length === 0
    && stableClickableAncestors.length > 0) {
    throw new Error("ChatGPT context picker stable fallback diagnostic"
      + " (stable_clickable_ancestors=" + stableClickableAncestors.length
      + ", stable_clickable_shapes=" + stableClickableShapes.join("|") + ")");
  }
  if (targets.length !== 1) {
    throw new Error("ChatGPT context picker did not expose one exact connector"
      + " (visible_rows=" + rows.length
      + ", exact_rows=" + exact.length
      + ", exact_text_elements=" + exactTextElements.length
      + ", exact_clickable_ancestors=" + exactClickableAncestors.length
      + ", exact_line_elements=" + exactLineElements.length
      + ", exact_line_leaf_elements=" + exactLineLeafElements.length
      + ", stable_contained=" + stableContainedElements.length
      + ", stable_contained_leaf=" + stableContainedLeafElements.length
      + ", stable_clickable_ancestors=" + stableClickableAncestors.length
      + ", stable_clickable_leaves=" + stableClickableLeaves.length
      + ", stable_clickable_shapes=" + stableClickableShapes.join("|")
      + ", excluded_contained=" + excludedContainedElements.length
      + ", exact_visible_anywhere=" + exactVisibleAnywhere
      + ", dialogs=" + visibleDialogs
      + ", listboxes=" + visibleListboxes
      + ", menus=" + visibleMenus
      + ", search_inputs=" + visibleSearchInputs
      + ", page_class=" + pageClass
      + ", generic_controls=" + genericControlShapes.join("|") + ")");
  }
  return (${ownedPointerPoint.toString()})(targets[0], argument.recheck);
}`;

const PROVE_CONNECTOR_SELECTION = String.raw`async function (argument) {
  const composerSelector = ${COMPOSER_SELECTOR_SOURCE};
  const pillSelector = '[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]';
  const visible = element => element instanceof HTMLElement
    && getComputedStyle(element).display !== "none"
    && getComputedStyle(element).visibility !== "hidden"
    && getComputedStyle(element).opacity !== "0"
    && element.getClientRects().length > 0;
  const selectedNames = composer => [...composer.querySelectorAll(pillSelector)].filter(visible)
    .map(part => part.getAttribute("data-keyword") || part.getAttribute("app-mention-display-name") || "")
    .filter(name => name.length > 0);
  const waitUntil = async (predicate, timeoutMessage) => {
    if (predicate()) return;
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = error => {
        if (settled) return;
        settled = true;
        observer.disconnect();
        clearTimeout(timer);
        if (error) reject(error); else resolve();
      };
      const observer = new MutationObserver(() => {
        try { if (predicate()) finish(); } catch (error) { finish(error); }
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      const timer = setTimeout(() => {
        try { finish(predicate() ? undefined : new Error(timeoutMessage())); }
        catch (error) { finish(error); }
      }, 5000);
    });
  };

  let selectedCount = 0;
  let composerCount = 0;
  let routeMatches = false;
  if (argument.composerKey !== "composer:primary") throw new Error("ChatGPT current composer is not uniquely addressable");
  await waitUntil(() => {
    routeMatches = location.origin + location.pathname === argument.route;
    const composers = [...document.querySelectorAll(composerSelector)].filter(visible);
    composerCount = composers.length;
    selectedCount = 0;
    // Catalog selection or a rerender can temporarily remove the composer.
    // A pill in any other conversation must never prove this activation.
    if (!routeMatches || composerCount === 0) return false;
    if (composerCount !== 1) throw new Error("ChatGPT current composer is not uniquely addressable");
    const names = selectedNames(composers[0]);
    selectedCount = names.length;
    if (names.length > 1) throw new Error("ChatGPT composer has multiple selected connectors");
    if (names.length === 1 && names[0] !== argument.connectorName) {
      throw new Error("ChatGPT composer selected a different connector");
    }
    return names.length === 1 && names[0] === argument.connectorName;
  }, () => "ChatGPT connector activation timed out (selected_count=" + selectedCount
    + ", visible_composers=" + composerCount + ", original_route=" + routeMatches + ")");
}`;

const ACTIVATE_SEND = String.raw`function (argument) {
  const composerSelector = ${COMPOSER_SELECTOR_SOURCE};
  const composers = [...document.querySelectorAll(composerSelector)].filter(element => element instanceof HTMLElement && element.getClientRects().length > 0);
  const expectedSemantic = argument.controlKey === "send:composer:primary" ? "send"
    : argument.controlKey === "queue:composer:primary" ? "queue" : undefined;
  if (composers.length !== 1 || !expectedSemantic) {
    throw new Error("ChatGPT send control is not uniquely addressable");
  }
  const form = composers[0].closest("form[data-chatgpt-composer], form");
  if (!form) throw new Error("ChatGPT composer form is unavailable");
  ${SEND_CONTROL_SOURCE}
  const controls = [...form.querySelectorAll(controlSelector)]
    .filter(element => element.getClientRects().length > 0 && sendSemantic(element) === expectedSemantic);
  if (controls.length !== 1) throw new Error("ChatGPT send control is not unique");
  const send = controls[0];
  if (send.disabled || send.getAttribute("aria-disabled") === "true") {
    throw new Error("ChatGPT send control is disabled");
  }
  const rect = send.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
  if (!send.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !hit || !send.contains(hit)
    || send.closest('[inert],[aria-disabled=true]')) throw new Error("ChatGPT send control is not reachable");
  const slot = Symbol.for(${CANONICAL_PAIR_PROBE});
  try {
    globalThis[slot]?.disconnect();
    delete globalThis[slot];
    if (argument.observeFirstPair && location.pathname === "/") {
      const readUser = ${readAuthorPayload.toString()};
      const candidates = [];
      let canonicalObservedAt = null;
      let canonicalPath;
      let previousText;
      let timer;
      const stopCollecting = () => {
        observer.disconnect();
        clearTimeout(timer);
        previousText = undefined;
      };
      const disconnect = () => {
        stopCollecting();
        candidates.length = 0;
      };
      const observer = new MutationObserver(() => {
        try {
          const path = decodeURIComponent(location.pathname);
          if (!/^\/c\/[^/]+$/.test(path) || path.startsWith("/c/local-chatgpt:")) return;
          if (canonicalPath && canonicalPath !== path) { disconnect(); return; }
          canonicalPath = path;
          const at = Date.now();
          canonicalObservedAt ??= at;
          const pairs = [...document.querySelectorAll("[data-turn-key]")].filter(group =>
            !group.querySelector("[data-turn-key]") &&
            group.querySelector('[data-user-message-bubble]') &&
            [...group.querySelectorAll('[data-markdown-text-style="assistant-message"], [data-conversation-role="assistant"], [data-message-author-role="assistant"]')]
              .some(node => node.getClientRects().length > 0 && !node.closest('[data-user-message-bubble]')));
          if (pairs.length !== 1 || candidates.length >= 8) return;
          const group = pairs[0];
          const key = group.getAttribute('data-turn-key');
          const value = readUser(group.querySelector('[data-user-message-bubble]')).value;
          if (!key || !value || previousText?.group === group && previousText.key === key && previousText.value === value) return;
          previousText = { group, key, value };
          const digest = crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
            .then(bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""))
            .catch(() => undefined);
          candidates.push({ at, digest, group: new WeakRef(group), key });
        } catch { /* Optional diagnostic. */ }
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      // End mutation observation after hydration. A bounded, weakly held
      // witness still permits a later Stop on exactly the same response.
      timer = setTimeout(stopCollecting, 30_000);
      globalThis[slot] = {
        disconnect,
        async match(expected, assistantGroup) {
          const key = assistantGroup?.getAttribute('data-turn-key');
          if (!key || !canonicalPath || decodeURIComponent(location.pathname) !== canonicalPath) {
            return { canonicalObservedAt, matchedAt: null };
          }
          const matched = (await Promise.all(candidates.filter(candidate =>
            candidate.group.deref() === assistantGroup && candidate.key === key).map(async candidate =>
            await candidate.digest === expected ? candidate.at : null))).find(at => at !== null) ?? null;
          if (matched !== null) disconnect();
          return { canonicalObservedAt, matchedAt: matched };
        },
      };
    }
  } catch { /* Diagnostics must not interfere with send. */ }
  send.click();
}`;

const PREPARE_STOP_GENERATION = String.raw`async function (expected) {
  const snapshot = await (${OBSERVE_CHATGPT_SURFACE})();
  const assistant = snapshot.turns.filter(item => item.role === 'assistant').at(-1);
  const user = snapshot.turns.filter(item => item.role === 'user').at(-1);
  if (snapshot.url !== expected.url || !assistant || assistant.key !== expected.assistantKey
    || user?.key !== expected.userKey || user?.contentText !== expected.userContent
    || assistant.parentUserTurnKey !== expected.parentKey
    || assistant.lineageAnchor !== expected.anchor) return { status: 'ownership_changed' };
  const visible = node => node instanceof HTMLElement && getComputedStyle(node).display !== 'none'
    && getComputedStyle(node).visibility !== 'hidden' && getComputedStyle(node).opacity !== '0'
    && node.getClientRects().length > 0;
  const composers = [...document.querySelectorAll(${COMPOSER_SELECTOR_SOURCE})].filter(visible);
  if (composers.length !== 1) return { status: 'unavailable' };
  const form = composers[0].closest('form[data-chatgpt-composer], form');
  if (!form) return { status: 'unavailable' };
  const stops = [...form.querySelectorAll(${STOP_SELECTOR_SOURCE})].filter(visible);
  if (expected.observeOnly) return { status: 'observed', stopCount: stops.length };
  if (stops.length !== 1) return { status: 'unavailable', stopCount: stops.length };
  const selected = stops[0];
  if (selected.disabled || selected.getAttribute('aria-disabled') === 'true' || selected.closest('[inert]')) return { status: 'unavailable' };
  try {
    return { status: 'ready', point: (${ownedPointerPoint.toString()})(selected, expected.recheck), stopCount: 1 };
  } catch { return { status: 'unavailable' }; }
}`;

// Stop-only fast path. No author or answer extraction: the host has already
// proved the exact accepted operation's live document and input ownership.
const PREPARE_OWNED_CONVERSATION_STOP = String.raw`function (expected) {
  const current = new URL(location.href);
  if (current.origin + current.pathname !== expected.route) return { status: 'ownership_changed' };
  const visible = node => node instanceof HTMLElement && getComputedStyle(node).display !== 'none'
    && getComputedStyle(node).visibility !== 'hidden' && getComputedStyle(node).opacity !== '0'
    && node.getClientRects().length > 0;
  const composers = [...document.querySelectorAll(${COMPOSER_SELECTOR_SOURCE})].filter(visible);
  if (composers.length !== 1) return { status: 'unavailable' };
  const form = composers[0].closest('form[data-chatgpt-composer], form');
  if (!form) return { status: 'unavailable' };
  const stops = [...form.querySelectorAll(${STOP_SELECTOR_SOURCE})].filter(visible);
  if (expected.observeOnly) return { status: 'observed', stopCount: stops.length };
  if (stops.length !== 1) return { status: 'unavailable' };
  const button = stops[0];
  if (button.disabled || button.getAttribute('aria-disabled') === 'true' || button.closest('[inert]')) return { status: 'unavailable' };
  try {
    return { status: 'ready', point: (${ownedPointerPoint.toString()})(button, expected.recheck) };
  } catch { return { status: 'unavailable' }; }
}`;

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function semanticRevision(value: unknown): string {
  return fingerprint(JSON.stringify(value));
}

function composer(raw: RawComposer): ChatGptComposerObservation {
  return Object.freeze({
    key: raw.key,
    visible: raw.visible,
    editable: raw.editable,
    ownedByChatGptForm: raw.ownedByChatGptForm,
    textLength: raw.text.length,
    ...(raw.text.length > 0 ? { textFingerprint: fingerprint(raw.text) } : {}),
    connectorFingerprints: Object.freeze(raw.connectorNames.map(fingerprint)),
    attachmentNames: Object.freeze([...(raw.attachmentNames ?? [])]),
  });
}

function turn(raw: RawTurn, privateCapture = false, expectedAuthor?: string, diagnoseAuthor = false): ChatGptTurnObservation {
  const anchor = raw.lineageAnchor ? fingerprint(raw.lineageAnchor) : undefined;
  const presentationSources = raw.candidateTexts?.length === 2
    ? (raw.presentationTexts?.length === 2 ? raw.presentationTexts : raw.candidateTexts)
    : raw.presentationTexts ?? [];
  const compared = presentationSources.map(comparableAuthorText).filter(Boolean);
  // Separate chain endpoints stay separate candidates. Multiple serialization
  // shapes of one unambiguous body are equivalent when their projection agrees.
  const presentationFingerprints = (raw.candidateTexts?.length === 2 ? compared : [...new Set(compared)])
    .map(fingerprint);
  const spacedSources = raw.candidateTexts?.length === 2 ? raw.candidateTexts
    : raw.contentText !== undefined ? [raw.contentText, ...(raw.presentationTexts ?? [])] : [];
  const spaced = spacedSources.map(spacedAuthorText).filter(Boolean);
  const spacedFingerprints = (raw.candidateTexts?.length === 2 ? spaced : [...new Set(spaced)]).map(fingerprint);
  const structure = (() => {
    try {
      const witness = raw.bodyStructure;
      if (!witness || !['markdown_message', 'assistant_markdown', 'role_fallback'].includes(witness.source)) return;
      if (![witness.rootCandidateCount, witness.visibleRootCount, witness.selectedRootIndex,
        witness.blockCount, witness.visibleBlockCount].every(Number.isSafeInteger)) return;
      let semanticPartCount: number | undefined;
      if (raw.bodyProof?.value !== undefined && raw.bodyProof.value.length <= 131072) {
        try {
          const parts: unknown = JSON.parse(raw.bodyProof.value);
          if (Array.isArray(parts)) semanticPartCount = parts.length;
        } catch { /* A malformed diagnostic part count never changes body proof. */ }
      }
      return {
        source: witness.source, rootCandidateCount: Math.min(4096, Math.max(0, witness.rootCandidateCount)),
        visibleRootCount: Math.min(4096, Math.max(0, witness.visibleRootCount)),
        selectedRootIndex: Math.min(4096, Math.max(-1, witness.selectedRootIndex)),
        selectedRootVisible: witness.selectedRootVisible === true,
        blockCount: Math.min(4096, Math.max(0, witness.blockCount)),
        visibleBlockCount: Math.min(4096, Math.max(0, witness.visibleBlockCount)),
        ...(typeof witness.rootPath === 'string' && witness.rootPath.length <= 512
          ? { rootFingerprint: fingerprint(witness.rootPath) } : {}),
        ...(typeof witness.blockShape === 'string' && witness.blockShape.length <= 4096
          ? { blockFingerprint: fingerprint(witness.blockShape) } : {}),
        ...(semanticPartCount !== undefined ? { semanticPartCount } : {}),
      };
    } catch { return; }
  })();
  return Object.freeze({
    key: anchor ? `${raw.role}:anchor:${anchor}` : raw.key,
    role: raw.role,
    ...(raw.parentUserTurnKey ? { parentUserTurnKey: anchor ? `user:anchor:${anchor}` : raw.parentUserTurnKey } : {}),
    ...(anchor ? { lineageAnchor: anchor } : {}),
    ...(raw.contentText !== undefined ? { contentFingerprint: fingerprint(raw.contentText) } : {}),
    ...(raw.candidateTexts?.length === 2 ? { candidateFingerprints: Object.freeze(raw.candidateTexts.map(fingerprint)) } : {}),
    ...(raw.richPresentation && presentationFingerprints.length ? {
      presentationFingerprints: Object.freeze(presentationFingerprints), richPresentation: true as const } : {}),
    ...(spacedFingerprints.length ? { spacedFingerprints: Object.freeze(spacedFingerprints) } : {}),
    ...(raw.role === "user" && raw.contentText !== undefined ? { connectorBodyFingerprint: fingerprint(connectorAuthorText(raw.contentText)),
      ...(diagnoseAuthor ? { authorBodyDiagnostic: authorBodyDiagnostic(raw.contentText, expectedAuthor) } : {}) } : {}),
    ...(raw.userPayloadReason ? { userPayloadReason: raw.userPayloadReason } : {}),
    ...(raw.userPayloadStructure ? { userPayloadStructure: raw.userPayloadStructure } : {}),
    ...(raw.userPayloadProbe ? { userPayloadProbe: raw.userPayloadProbe } : {}),
    ...(raw.bodyProof ? { bodyProof: raw.bodyProof.value !== undefined
      ? { version: raw.bodyProof.version, digest: fingerprint(raw.bodyProof.value) }
      : { version: raw.bodyProof.version, reason: raw.bodyProof.reason ?? "body_unavailable" } } : {}),
    ...(structure ? { bodyStructure: structure } : {}),
    ...(privateCapture && raw.bodyProof?.value !== undefined ? { privateBodyEvidence: {
      chunks: raw.bodyProof.value.slice(0, 65536).match(/[\s\S]{1,8192}/g) ?? [],
      complete: raw.bodyProof.value.length <= 65536,
    } } : {}),
    ...(raw.plainBodyText !== undefined ? {
      plainBodyFingerprint: fingerprint(raw.plainBodyText.trim()),
      ...(raw.role === "assistant" ? { plainBodyText: raw.plainBodyText } : {}),
    } : {}),
    ...(raw.phase ? { phase: raw.phase } : {}),
    ...(raw.text !== undefined ? { text: raw.text } : {}),
    ...(raw.failureDetail ? { failureDetail: raw.failureDetail } : {}),
    ...(raw.failureCode ? { failureCode: raw.failureCode } : {}),
    ...(raw.publicProgress?.length ? { publicProgress: Object.freeze(raw.publicProgress.slice(0, 64)) } : {}),
    ...(raw.completionProbe ? { completionProbe: Object.freeze({ ...raw.completionProbe }) } : {}),
    ...(raw.progressProbe ? { progressProbe: { titleCount: raw.progressProbe.titleCount,
      descriptionCount: raw.progressProbe.descriptionCount, unmappedVisibleProsePresent: raw.progressProbe.unmappedVisibleProsePresent === true,
      ...(typeof raw.progressProbe.failureStopVisible === "boolean" ? { stopVisible: raw.progressProbe.failureStopVisible } : {}),
      ...(typeof raw.progressProbe.answerBodyAnimated === "boolean" ? { answerBodyAnimated: raw.progressProbe.answerBodyAnimated } : {}),
      ...(typeof raw.progressProbe.streamingActive === "boolean" ? { streamingActive: raw.progressProbe.streamingActive } : {}) } } : {}),
  });
}

/**
 * Concrete current-ChatGPT DOM adapter over a product-neutral browser page executor.
 * The page script reads only structure needed for semantic proof and converts user text to hashes
 * before exposing the snapshot to the provider/runtime boundary.
 */
export class ChatGptDomSurfaceDriver implements ChatGptSurfaceDriver {
  readonly #activatedApprovalCardKeys = new Set<string>();
  #stopAttemptedTurn: string | undefined;
  #stopAttemptedOperation: string | undefined;
  #lastObstructionRevision: string | undefined;
  readonly #approvalProbeStates = new Map<string, string>();
  #progressProbeTurnKey: string | undefined;
  #progressProbeSignature: string | undefined;
  readonly #composerDrafts = new ComposerDraftStore();
  constructor(readonly page: BrowserPageAutomation) {}

  /** Bounded, read-only UI excerpt; never used for turn settlement or ownership. */
  readVisibleConversation(maxChars: number, maxMessages: number, signal?: AbortSignal): Promise<VisibleConversationObservation | null> {
    return this.page.evaluate(OBSERVE_CHATGPT_SURFACE, { visibleConversation: { maxChars, maxMessages } }, signal);
  }

  readLatestExchangeViewport(signal?: AbortSignal): Promise<LatestExchangeViewportObservation> {
    return this.page.evaluate(OBSERVE_CHATGPT_SURFACE, { visibleConversation: { maxChars: 1, maxMessages: 1 }, latestExchangeViewport: true }, signal);
  }

  #diagnostic(stage: string, fields: Readonly<Record<string, string | number | boolean>> = {}): void {
    emitDiagnosticEvent("chatgpt_tela_connector", stage, fields);
  }

  #recordApprovalProbe(observed: ApprovalDomObservation, phase: string): void {
    const probe = observed.diagnostics;
    const state = fingerprint(JSON.stringify([observed.cardKey, observed.proofKey, observed.cardCount, observed.targetState, probe,
      observed.diagnosticUnavailable]));
    if (this.#approvalProbeStates.get(phase) !== state) {
      this.#approvalProbeStates.set(phase, state);
      this.#diagnostic("approval_structure_observed", {
        phase, state: observed.targetState ?? "unprepared", probe_available: !!probe,
        pending_card_count: observed.cardCount, controls_inspected: !!observed.cardKey,
        ...(observed.cardKey ? { card_fingerprint: diagnosticFingerprint(observed.cardKey) } : {}),
        ...(observed.proofKey ? { proof_fingerprint: diagnosticFingerprint(observed.proofKey) } : {}),
        allow_conversation_count: observed.allowConversationCount ?? 0,
        options_disclosure_count: observed.optionsDisclosureCount ?? 0,
        options_expanded: observed.optionsExpanded === true, options_ready: !!observed.optionsPoint,
        options_attempted: observed.optionsAttempted === true,
        options_anchor_stable: observed.optionsAnchorStable === true,
        ...probe?.controls,
      });
      for (const button of probe?.buttons ?? []) this.#diagnostic("approval_control_observed", {
        ...(observed.cardKey ? { card_fingerprint: diagnosticFingerprint(observed.cardKey) } : {}),
        phase, ...button,
      });
      for (const node of probe?.nodes ?? []) this.#diagnostic("approval_layout_observed", {
        ...(observed.cardKey ? { card_fingerprint: diagnosticFingerprint(observed.cardKey) } : {}),
        mode: phase, ...node,
      });
    }
  }

  async #settleUi(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason ?? new DOMException("operation aborted", "AbortError");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      }, 250);
      const abort = () => {
        clearTimeout(timer);
        reject(signal?.reason ?? new DOMException("operation aborted", "AbortError"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  async observe(signal?: AbortSignal, stopProbeAuthor?: ChatGptTurnObservation, expectedAuthors?: readonly (string | undefined)[]): Promise<ChatGptSurfaceSnapshot> {
    let phase = "surface_read";
    try {
      const author = stopProbeAuthor && stopProbeAuthors.get(stopProbeAuthor);
      const raw = await this.page.evaluate<StopProbeAuthor | undefined, RawSnapshot>(OBSERVE_CHATGPT_SURFACE, author, signal);
      phase = "approval_read";
      const card = await this.page.evaluate(INSPECT_APPROVAL_CARD, { diagnostics: true, collectAll: true }, signal) as ApprovalDomObservation;
      if (card.cardCount > 0) this.#recordApprovalProbe(card, "observation");
      phase = "snapshot_projection";
      // Observe only existing reads. Deduplicate bounded structural states, never prose/token
      // changes. Report streaming exclusions too; a settled-only probe misses their cause.
      const settled = raw.turns.filter(item => item.role === "assistant").at(-1);
      if (settled?.progressProbe) {
        if (this.#progressProbeTurnKey !== settled.key) {
          this.#progressProbeTurnKey = settled.key;
          this.#progressProbeSignature = undefined;
        }
        const signature = fingerprint(JSON.stringify([settled.phase, settled.progressProbe]));
        if (this.#progressProbeSignature !== signature) {
          this.#progressProbeSignature = signature;
          const probe = settled.progressProbe;
          if (settled.phase === "failed") emitDiagnosticEvent("chatgpt_tela_work", "web_provider_failure_observed", {
            assistant_fingerprint: diagnosticFingerprint(settled.key),
            failure_class: probe.failureSource ?? "none", error_candidate_count: probe.failureCandidateCount ?? 0,
            eligible_error_candidate_count: probe.failureEligibleCount ?? 0,
            visible_eligible_error_candidate_count: probe.failureVisibleEligibleCount ?? 0,
            approval_error_candidate_count: probe.failureApprovalCount ?? 0,
            authored_answer_root_count: probe.failureAuthoredRootCount ?? 0,
            failure_group_latest: probe.failureGroupLatest ?? false,
            failure_action_control_count: probe.failureActionControlCount ?? 0,
            retry_control_visible: probe.failureRetryVisible ?? false,
            stop_visible: probe.failureStopVisible ?? false,
            answer_body_present: (probe.answerBodyCount ?? 0) > 0,
            progress_present: probe.containerPresent, progress_visible: probe.containerVisible,
          });
          emitDiagnosticEvent("chatgpt_tela_work", "web_public_progress_extraction", {
            assistant_phase: settled.phase ?? "unknown",
            completion_controls_present: probe.completionControlsPresent ?? false,
            plain_body_available: settled.plainBodyText !== undefined,
            answer_characters: settled.text?.length ?? 0,
            failure_class: probe.failureSource ?? "none",
            provider_error_candidate_count: probe.failureCandidateCount ?? 0,
            eligible_error_candidate_count: probe.failureEligibleCount ?? 0,
            visible_eligible_error_candidate_count: probe.failureVisibleEligibleCount ?? 0,
            approval_error_candidate_count: probe.failureApprovalCount ?? 0,
            authored_answer_root_count: probe.failureAuthoredRootCount ?? 0,
            failure_group_latest: probe.failureGroupLatest ?? false,
            failure_action_control_count: probe.failureActionControlCount ?? 0,
            retry_control_visible: probe.failureRetryVisible ?? false,
            stop_visible: probe.failureStopVisible ?? false,
            progress_container_present: probe.containerPresent,
            progress_container_visible: probe.containerVisible,
            progress_container_display: probe.containerDisplay,
            progress_container_visibility_hidden: probe.containerVisibilityHidden,
            progress_container_opacity_zero: probe.containerOpacityZero,
            progress_container_has_rects: probe.containerHasRects,
            progress_owned_control_count: probe.ownedControlCount,
            progress_owned_visible_control_count: probe.ownedVisibleControlCount,
            progress_owned_local_label_count: probe.ownedLocalLabelCount,
            progress_owned_visible_label_count: probe.ownedVisibleLabelCount,
            progress_anchor_count: probe.anchorCount,
            progress_visible_anchor_count: probe.visibleAnchorCount,
            progress_marker_count: probe.markerCount,
            progress_agent_shell_eligible: probe.agentShellEligible,
            progress_shell_search_depth: probe.shellSearchDepth ?? 0,
            progress_shell_candidate_count: probe.shellCandidateCount ?? 0,
            progress_control_count: probe.controlCount,
            progress_visible_control_count: probe.visibleControlCount,
            progress_local_label_count: probe.localLabelCount,
            progress_visible_label_count: probe.visibleLabelCount,
            progress_description_count: probe.descriptionCount,
            progress_unmapped_visible_prose: probe.unmappedVisibleProsePresent === true,
            assistant_body_count: probe.answerBodyCount ?? 0,
            visible_assistant_body_count: probe.visibleAnswerBodyCount ?? 0,
            assistant_body_outside_progress: probe.answerBodyOutsideProgress === true,
            assistant_body_animated: probe.answerBodyAnimated === true,
            assistant_streaming_active: probe.streamingActive === true,
            assistant_body_prose_present: probe.answerProsePresent === true,
            assistant_body_block_count: probe.answerBlockCount ?? 0,
            progress_linked_region_count: probe.linkedRegionCount ?? 0,
            progress_visible_linked_region_count: probe.visibleLinkedRegionCount ?? 0,
            progress_title_count: probe.titleCount,
            public_progress_part_count: settled.publicProgress?.length ?? 0,
          });
        }
      }
      const approvalOf = (candidate: ApprovalDomObservation) => Object.freeze({
        cardCount: candidate.cardCount, denyCount: candidate.denyCount, allowCount: candidate.allowCount,
        allowOnceCount: candidate.allowOnceCount, allowConversationCount: candidate.allowConversationCount ?? 0,
        alwaysAllowCount: candidate.alwaysAllowCount, unknownCount: candidate.unknownCount,
        revisionFingerprint: fingerprint(JSON.stringify([candidate.cardKey, candidate.proofKey])),
        ...(candidate.cardKey ? { cardFingerprint: diagnosticFingerprint(candidate.cardKey) } : {}),
        inputReceived: candidate.inputReceived === true,
      });
      const approvalCards = card.cardCount > 0 && card.cards
        ? Object.freeze(card.cards.map(approvalOf)) : undefined;
      const approval = card.cardCount > 0 ? Object.freeze({
        cardCount: card.cardCount, denyCount: card.denyCount, allowCount: card.allowCount,
        allowOnceCount: card.allowOnceCount, allowConversationCount: card.allowConversationCount ?? 0,
        alwaysAllowCount: card.alwaysAllowCount,
        unknownCount: card.unknownCount,
        revisionFingerprint: fingerprint(JSON.stringify([card.cardKey, card.proofKey])),
        ...(card.cardKey ? { cardFingerprint: diagnosticFingerprint(card.cardKey) } : {}),
        inputReceived: card.inputReceived === true,
      }) : undefined;
      const captureRoot = configuredDiagnosticRoot();
      const privateCapture = !!captureRoot && privateDiagnosticCaptureEnabled(captureRoot);
      let authorIndex = 0;
      const snapshot = {
        ...(approval ? { approval } : {}),
        ...(approvalCards ? { approvalCards } : {}),
        ...(card.receipt ? { approvalInputReceipt: Object.freeze({
          cardFingerprint: diagnosticFingerprint(card.receipt.cardKey),
          revisionFingerprint: fingerprint(JSON.stringify([card.receipt.cardKey, card.receipt.proofKey])),
        }) } : {}),
        url: raw.url,
        composers: Object.freeze(raw.composers.map(composer)),
        sendControls: Object.freeze(raw.sendControls.map((control): ChatGptSendObservation => Object.freeze({ ...control }))),
        ...(raw.queuedMessages?.length ? { queuedMessages: Object.freeze(raw.queuedMessages.map((item): ChatGptQueuedMessageObservation => Object.freeze({
          key: item.key,
          textLength: item.text.length,
          textFingerprint: fingerprint(item.text),
          presentationFingerprint: fingerprint(comparableAuthorText(item.text)),
          spacedFingerprint: fingerprint(spacedAuthorText(item.text)),
        }))) } : {}),
        ...(raw.contextLimit ? { contextLimit: Object.freeze({ ...raw.contextLimit }) } : {}),
        ...(raw.standaloneError ? { standaloneError: Object.freeze({ ...raw.standaloneError }) } : {}),
        ...(raw.conversationUnavailable ? { conversationUnavailable: true as const } : {}),
        ...(raw.unavailableConversationId ? { unavailableConversationId: raw.unavailableConversationId } : {}),
        turns: Object.freeze(raw.turns.map(item => {
          const observed = turn(item, privateCapture, item.role === "user" ? expectedAuthors?.[authorIndex++] : undefined, expectedAuthors !== undefined);
          if (item.role === "user") stopProbeAuthors.set(observed, {
            key: item.key, ...(item.lineageAnchor ? { lineageAnchor: item.lineageAnchor } : {}),
            ...(observed.contentFingerprint ? { contentFingerprint: observed.contentFingerprint } : {}),
          });
          return observed;
        })),
      };
      // Stop witnesses and diagnostic DOM structure do not advance ordinary turn observation.
      const revision = semanticRevision({ ...snapshot,
        // A card may become clickable without changing its request text or DOM identity.
        ...(approval ? { approvalVisual: [card.targetHitMask, card.documentHidden] } : {}),
        turns: snapshot.turns.map(({ authorBodyDiagnostic: _authorDiagnostic, bodyStructure: _diagnostic, completionProbe: _completion, progressProbe, ...item }) => ({
          ...item, ...(progressProbe ? { progressProbe: {
            titleCount: progressProbe.titleCount,
            descriptionCount: progressProbe.descriptionCount,
            unmappedVisibleProsePresent: progressProbe.unmappedVisibleProsePresent,
          } } : {}),
        })) });
      return Object.freeze({ revision, ...snapshot,
        ...(raw.steeringControlProbe ? { steeringControlProbe: Object.freeze({ ...raw.steeringControlProbe }) } : {}),
        ...(raw.stopLineageProbe ? { stopLineageProbe: raw.stopLineageProbe } : {}),
        ...(raw.canonicalStopPair ? { canonicalStopPair: raw.canonicalStopPair } : {}) });
    } catch (error) {
      emitDiagnosticEvent("chatgpt_tela_work", "web_dom_observation_failed", {
        phase,
        reason_class: signal?.aborted ? "aborted" : error instanceof TypeError ? "type_error"
          : error instanceof SyntaxError ? "syntax_error" : "observation_error",
      });
      throw error;
    }
  }

  async dismissTransientUi(signal?: AbortSignal): Promise<void> {
    await this.page.pressKey("Escape", signal);
  }

  async #prepareApprovalCard(
    mode: ChatGptApprovalAutomationMode,
    signal: AbortSignal,
    delayMs: number,
    expected?: { readonly cardFingerprint: string; readonly revisionFingerprint: string; readonly index?: number },
  ) {
    const inspect = async (phase = "observed", preparation?: { cardKey: string; proofKey: string; choice: string; recheck?: boolean }) => {
      const observed = await this.page.evaluate(INSPECT_APPROVAL_CARD,
        { index: expected?.index, ...preparation, diagnostics: true }, signal, preparation && !preparation.recheck ? "input" : undefined) as ApprovalDomObservation;
      this.#recordApprovalProbe(observed, phase);
      return observed;
    };
    let observed = await inspect();
    if (expected && (!observed.cardKey || diagnosticFingerprint(observed.cardKey) !== expected.cardFingerprint
      || fingerprint(JSON.stringify([observed.cardKey, observed.proofKey])) !== expected.revisionFingerprint)) {
      this.#diagnostic("approval_changed_before_activation", { reason_class: "observed_card_changed" });
      return Object.freeze({ status: "none" as const, reason: "card_changed" });
    }
    // An unverified menu-open outcome consumes this card's one-use
    // automation opportunity. Never turn the next observation into a
    // second chance to approve a possibly replaced tool request.
    if (observed.cardKey && observed.optionsAttempted) {
      return Object.freeze({ status: "none" as const, reason: "options_already_attempted" });
    }
    // A conversation-only option may be hidden under an explicit card-local
    // disclosure. Open that one menu at most once per exact card, then re-prove
    // the unchanged card and its freshly linked choices before any approval.
    if (mode !== "off" && observed.cardCount > 0
      && observed.allowConversationCount === 0 && observed.optionsDisclosureCount === 1
      && !observed.optionsExpanded && observed.optionsPoint
      && observed.cardKey && observed.proofKey) {
      const opening = await inspect("options", { cardKey: observed.cardKey, proofKey: observed.proofKey,
        choice: "open_options" });
      if (opening.cardKey !== observed.cardKey || opening.proofKey !== observed.proofKey
        || opening.targetState !== "ready" || !opening.optionsPoint) {
        this.#diagnostic("approval_options_open_withheld", { reason_class: "target_unverified" });
        return Object.freeze({ status: "none" as const, reason: "options_unverified" });
      }
      const cardKey = observed.cardKey;
      this.#diagnostic("approval_options_open_started", { card_fingerprint: diagnosticFingerprint(cardKey) });
      try {
        await this.page.pointerClick(opening.optionsPoint, signal, async () => {
          const after = await inspect("options", { cardKey: opening.cardKey!, proofKey: opening.proofKey!, choice: "open_options", recheck: true });
          return after.cardKey === opening.cardKey && after.proofKey === opening.proofKey
            && after.targetState === "ready" && after.optionsPoint?.x === opening.optionsPoint?.x
            && after.optionsPoint?.y === opening.optionsPoint?.y;
        });
      } catch (error) {
        if (error instanceof BrowserPointerTargetChangedError) return Object.freeze({ status: "none" as const, reason: "card_changed" });
        this.#diagnostic("approval_options_open_failed", {
          reason_class: signal.aborted ? "owner_cancelled" : "dispatch_indeterminate",
          automatic_retry: false,
        });
        throw error;
      }
      signal.throwIfAborted();
      observed = await inspect("menu");
      if (observed.cardKey !== cardKey || observed.optionsAnchorStable !== true
        || observed.optionsExpanded !== true || observed.optionsDisclosureCount !== 1
        || observed.optionsMenuVerified !== true
        || decideChatGptApproval(mode, observed).action === "none") {
        this.#diagnostic("approval_options_open_withheld", { reason_class: "menu_unverified" });
        return Object.freeze({ status: "none" as const, reason: "options_unverified" });
      }
      this.#diagnostic("approval_options_open_verified", {
        card_fingerprint: diagnosticFingerprint(cardKey),
      });
    }
    const decision = decideChatGptApproval(mode, observed);
    if (observed.cardCount > 0) this.#diagnostic("approval_policy", {
      mode,
      action: decision.action,
      card_count: observed.cardCount,
      deny_count: observed.denyCount,
      allow_count: observed.allowCount,
      allow_once_count: observed.allowOnceCount,
      always_allow_count: observed.alwaysAllowCount,
      unknown_count: observed.unknownCount,
    });
    if (decision.action === "none") {
      return Object.freeze({ status: "none" as const, reason: decision.reason });
    }
    const targetPoint = (value: ApprovalDomObservation) => decision.preferredChoice === "allow_conversation"
      ? value.allowConversationPoint : decision.preferredChoice === "allow" ? value.allowPoint : value.allowOncePoint;
    if (!observed.cardKey || !observed.proofKey
      || !targetPoint(observed)) {
      return Object.freeze({ status: "none" as const, reason: observed.targetState === "occluded" || observed.targetState === "outside_viewport"
        ? observed.targetState : "target_missing" });
    }
    if (observed.cardKey && this.#activatedApprovalCardKeys.has(observed.cardKey)) {
      this.#diagnostic("approval_activation_withheld", { reason_class: "already_activated",
        card_fingerprint: diagnosticFingerprint(observed.cardKey), proof_fingerprint: diagnosticFingerprint(observed.proofKey ?? "") });
      return Object.freeze({ status: "none" as const, reason: "already_activated" });
    }
    if (delayMs > 0) {
      const cardKey = observed.cardKey;
      const proofKey = observed.proofKey;
      await waitForDelay(delayMs, undefined, { signal });
      observed = await inspect();
      if (observed.cardKey !== cardKey || observed.proofKey !== proofKey
        || (observed.optionsAttempted && observed.optionsAnchorStable !== true)
        || (decideChatGptApproval(mode, observed) as { preferredChoice?: string }).preferredChoice !== decision.preferredChoice) {
        this.#diagnostic("approval_changed_before_activation");
        return Object.freeze({ status: "none" as const, reason: "card_changed" });
      }
    }
    this.#diagnostic("approval_preparation_target", {
      card_fingerprint: diagnosticFingerprint(observed.cardKey!),
      proof_fingerprint: diagnosticFingerprint(observed.proofKey!),
    });
    const prepared = await inspect("target", { cardKey: observed.cardKey!, proofKey: observed.proofKey!,
      choice: decision.preferredChoice });
    if (prepared.cardKey !== observed.cardKey || prepared.proofKey !== observed.proofKey
      || (prepared.optionsAttempted && prepared.optionsAnchorStable !== true)
      || (decideChatGptApproval(mode, prepared) as { preferredChoice?: string }).preferredChoice !== decision.preferredChoice) {
      this.#diagnostic("approval_changed_before_activation");
      return Object.freeze({ status: "none" as const, reason: "card_changed" });
    }
    observed = prepared;
    const target = targetPoint(observed);
    if (!target) {
      const obstruction = observed.obstruction;
      const revision = fingerprint(JSON.stringify([observed.cardKey, observed.proofKey]));
      if (observed.targetState === "occluded" && obstruction && revision !== this.#lastObstructionRevision) {
        // One retained revision, no growing history or retry loop. Only new revisions
        // produce another canonical incident while the same target stays obstructed.
        this.#lastObstructionRevision = revision;
        this.#diagnostic("approval_target_failed", {
          reason_class: "occluded", dispatch_started: false,
          card_fingerprint: diagnosticFingerprint(observed.cardKey!),
          proof_fingerprint: diagnosticFingerprint(observed.proofKey!),
          target_kind: ["none", "document", "dialog", "control", "other"].includes(obstruction.kind)
            ? obstruction.kind : "unknown",
          hit_in_card: obstruction.inCard === true,
          target_pointer_events_none: obstruction.pointerEventsNone === true,
          target_inert: obstruction.inert === true,
          document_hidden: obstruction.documentHidden === true,
        });
      }
      this.#diagnostic("approval_target_missing", { preferred: decision.preferredChoice,
        reason_class: observed.targetState ?? "target_missing" });
      return Object.freeze({ status: "none" as const, reason: "target_missing" });
    }
    if (observed.cardKey && this.#activatedApprovalCardKeys.has(observed.cardKey)) {
      this.#diagnostic("approval_activation_withheld", { reason_class: "already_activated",
        card_fingerprint: diagnosticFingerprint(observed.cardKey), proof_fingerprint: diagnosticFingerprint(observed.proofKey ?? "") });
      return Object.freeze({ status: "none" as const, reason: "already_activated" });
    }
    return { status: "ready" as const, target, cardKey: observed.cardKey!, proofKey: observed.proofKey!,
      choice: decision.preferredChoice };
  }

  async stopOwnedConversation(expected: { readonly route: string; readonly operationKey: string;
    readonly scopeStillOwned: () => boolean }, signal?: AbortSignal): Promise<{
      readonly status: "stopped" | "stop_sent" | "unavailable" | "ownership_changed";
    }> {
    signal?.throwIfAborted();
    if (!expected.scopeStillOwned()) return { status: "ownership_changed" };
    if (this.#stopAttemptedOperation === expected.operationKey) return { status: "stop_sent" };
    const target = await this.page.evaluate<{ route: string }, {
      status: "ready" | "unavailable" | "ownership_changed"; point?: { x: number; y: number };
    }>(PREPARE_OWNED_CONVERSATION_STOP, { route: expected.route }, signal, "input");
    if (target.status !== "ready" || !target.point) return { status: target.status === "ownership_changed" ? "ownership_changed" : "unavailable" };
    signal?.throwIfAborted();
    if (!expected.scopeStillOwned()) return { status: "ownership_changed" };
    // Fence before dispatch, including an indeterminate pointer click.
    this.#stopAttemptedOperation = expected.operationKey;
    try {
      await this.page.pointerClick({ x: target.point.x, y: target.point.y }, signal, async () => {
        if (!expected.scopeStillOwned()) return false;
        const now = await this.page.evaluate<unknown, { status: string; point?: OwnedPointerPoint }>(
          PREPARE_OWNED_CONVERSATION_STOP, { route: expected.route, recheck: target.point }, signal);
        return expected.scopeStillOwned() && now.status === "ready" && now.point?.x === target.point!.x && now.point.y === target.point!.y;
      });
    } catch (error) {
      if (!(error instanceof BrowserPointerTargetChangedError)) throw error;
      this.#stopAttemptedOperation = undefined;
      return { status: expected.scopeStillOwned() ? "unavailable" : "ownership_changed" };
    }
    emitDiagnosticEvent("chatgpt_tela_work", "web_stop_click_dispatched", { reason_class: "owned_conversation" });
    try {
      let revision = signal ? await this.page.mutationRevision(signal) : undefined;
      for (;;) {
        if (!expected.scopeStillOwned()) return { status: "stop_sent" };
        const after = await this.page.evaluate<{ route: string; observeOnly: true }, { status: string; stopCount?: number }>(
          PREPARE_OWNED_CONVERSATION_STOP, { route: expected.route, observeOnly: true }, signal);
        if (after.status === "observed" && after.stopCount === 0) return { status: "stopped" };
        if (revision === undefined || after.stopCount === undefined || after.status !== "observed") return { status: "stop_sent" };
        revision = await this.page.waitForDomMutation(revision, signal);
      }
    } catch {
      return { status: "stop_sent" };
    }
  }

  /** Public provider Stop only, bound to the current user/assistant lineage. */
  async stopGeneration(expected: ChatGptStopTarget, signal?: AbortSignal): Promise<{
    readonly status: "stopped" | "stop_sent" | "unavailable" | "ownership_changed";
  }> {
    signal?.throwIfAborted();
    const raw = await this.page.evaluate<undefined, RawSnapshot>(OBSERVE_CHATGPT_SURFACE, undefined, signal);
    const assistant = raw.turns.filter(item => item.role === "assistant").at(-1);
    const user = raw.turns.filter(item => item.role === "user").at(-1);
    if (raw.url !== expected.url || !assistant) return { status: "ownership_changed" };
    const observed = turn(assistant);
    const author = user && turn(user);
    if (observed.key !== expected.assistantKey || observed.parentUserTurnKey !== expected.userTurnKey
      || ("lineageAnchor" in expected
        ? observed.lineageAnchor !== expected.lineageAnchor || author?.key !== expected.lastUserKey
        : author?.key !== expected.userTurnKey || author.contentFingerprint !== expected.userFingerprint)) {
      return { status: "ownership_changed" };
    }
    if (this.#stopAttemptedTurn === expected.assistantKey) return { status: "stop_sent" };
    const owner = { url: raw.url, assistantKey: assistant.key, parentKey: assistant.parentUserTurnKey,
      userKey: user?.key, userContent: user?.contentText,
      ...(assistant.lineageAnchor ? { anchor: assistant.lineageAnchor } : {}) };
    const target = await this.page.evaluate<typeof owner, {
      status: "ready" | "unavailable" | "ownership_changed"; point?: { x: number; y: number };
    }>(PREPARE_STOP_GENERATION, owner, signal, "input");
    if (target.status !== "ready" || !target.point) return { status: target.status === "ownership_changed" ? "ownership_changed" : "unavailable" };
    signal?.throwIfAborted();
    if ("lineageAnchor" in expected && !expected.scopeStillOwned()) return { status: "ownership_changed" };
    // Commit before dispatch: an uncertain click cannot be repeated.
    this.#stopAttemptedTurn = expected.assistantKey;
    try {
      await this.page.pointerClick({ x: target.point.x, y: target.point.y }, signal, async () => {
        if ("lineageAnchor" in expected && !expected.scopeStillOwned()) return false;
        const now = await this.page.evaluate<unknown, { status: string; point?: OwnedPointerPoint }>(
          PREPARE_STOP_GENERATION, { ...owner, recheck: target.point }, signal);
        return (!("lineageAnchor" in expected) || expected.scopeStillOwned())
          && now.status === "ready" && now.point?.x === target.point!.x && now.point.y === target.point!.y;
      });
    } catch (error) {
      if (!(error instanceof BrowserPointerTargetChangedError)) throw error;
      this.#stopAttemptedTurn = undefined;
      return { status: "ownership_changed" };
    }
    emitDiagnosticEvent("chatgpt_tela_work", "web_stop_click_dispatched");
    try {
      let revision = signal ? await this.page.mutationRevision(signal) : undefined;
      for (;;) {
        const after = await this.page.evaluate<typeof owner & { observeOnly: true }, { status: string; stopCount?: number }>(
          PREPARE_STOP_GENERATION, { ...owner, observeOnly: true }, signal);
        if (after.status === "ownership_changed") return { status: "ownership_changed" };
        if (after.stopCount === 0) return { status: "stopped" };
        if (revision === undefined || after.stopCount === undefined) return { status: "stop_sent" };
        revision = await this.page.waitForDomMutation(revision, signal);
      }
    } catch (error) {
      if (signal?.aborted) return { status: "stop_sent" };
      throw error;
    }
  }

  async processApprovalCard(
    mode: ChatGptApprovalAutomationMode,
    signal?: AbortSignal,
    delayMs = 0,
    expected?: { readonly cardFingerprint: string; readonly revisionFingerprint: string; readonly index?: number },
  ): ReturnType<NonNullable<ChatGptSurfaceDriver["processApprovalCard"]>> {
    if (!Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 15_000) {
      throw new Error("ChatGPT approval delay must be 0-15000ms");
    }
    const started = performance.now();
    this.#diagnostic("approval_preparation_started", { consent_delay_ms: delayMs });
    const prepare = (scope: AbortSignal) => this.#prepareApprovalCard(mode, scope, delayMs, expected);
    let prepared: Awaited<ReturnType<typeof prepare>>;
    let timing: ApprovalPreparationTiming | undefined;
    try {
      prepared = await prepareApprovalWithinDeadline(
        prepare, signal, delayMs, measured => { timing = measured; },
      );
      signal?.throwIfAborted();
      this.#diagnostic("approval_preparation_settled", {
        outcome: prepared.status, duration_ms: Math.max(0, Math.round(performance.now() - started)),
        ...(timing ? { queue_wait_ms: timing.queueWaitMs, renderer_duration_ms: timing.rendererDurationMs } : {}),
      });
    } catch (error) {
      this.#diagnostic("approval_preparation_failed", {
        reason_class: signal?.aborted ? "owner_cancelled"
          : error instanceof DOMException && error.name === "TimeoutError" ? "preparation_timeout" : "preparation_failed",
        duration_ms: Math.max(0, Math.round(performance.now() - started)), dispatch_started: false,
        ...(timing ? { queue_wait_ms: timing.queueWaitMs, renderer_duration_ms: timing.rendererDurationMs } : {}),
      });
      throw error;
    }
    if (prepared.status !== "ready") return prepared;
    // A concurrent preparation must still respect the single activation fence.
    if (this.#activatedApprovalCardKeys.has(prepared.cardKey)) {
      this.#diagnostic("approval_activation_withheld", { reason_class: "already_activated" });
      return Object.freeze({ status: "none" as const, reason: "already_activated" });
    }
    // An ambiguous activation must never be retried against the same card.
    this.#activatedApprovalCardKeys.add(prepared.cardKey);
    this.#diagnostic("approval_dispatch_started", { card_fingerprint: diagnosticFingerprint(prepared.cardKey) });
    try {
      await this.page.pointerClick(prepared.target, signal, async () => {
        const current = await this.page.evaluate(INSPECT_APPROVAL_CARD, {
          index: expected?.index, cardKey: prepared.cardKey, proofKey: prepared.proofKey,
          choice: prepared.choice, diagnostics: true, recheck: true,
        }, signal) as ApprovalDomObservation;
        const point = prepared.choice === "allow_conversation" ? current.allowConversationPoint
          : prepared.choice === "allow" ? current.allowPoint : current.allowOncePoint;
        return current.cardKey === prepared.cardKey && current.proofKey === prepared.proofKey
          && current.targetState === "ready" && point?.x === prepared.target.x && point?.y === prepared.target.y;
      });
    } catch (error) {
      if (error instanceof BrowserPointerTargetChangedError) return Object.freeze({ status: "none" as const, reason: "card_changed" });
      this.#diagnostic("approval_dispatch_failed", {
        reason_class: signal?.aborted ? "owner_cancelled" : "dispatch_indeterminate",
        card_fingerprint: diagnosticFingerprint(prepared.cardKey),
        proof_fingerprint: diagnosticFingerprint(prepared.proofKey),
        automatic_retry: false,
      });
      throw error;
    }
    this.#diagnostic("approval_activated", { choice: prepared.choice,
      card_fingerprint: diagnosticFingerprint(prepared.cardKey), proof_fingerprint: diagnosticFingerprint(prepared.proofKey) });
    return Object.freeze({ status: "dispatched" as const, reason: prepared.choice,
      cardFingerprint: diagnosticFingerprint(prepared.cardKey),
      revisionFingerprint: fingerprint(JSON.stringify([prepared.cardKey, prepared.proofKey])) });
  }

  async replaceComposerText(composerKey: string, text: string, signal?: AbortSignal): Promise<void> {
    await this.page.evaluate(REPLACE_COMPOSER_TEXT, { composerKey, text }, signal, "input");
  }

  async inspectComposerDraft(
    composerKey: string,
    maxPreviewChars = CHATGPT_EXISTING_DRAFT_PREVIEW_MAX_CHARS,
    signal?: AbortSignal,
  ): Promise<ChatGptExistingDraftSummary | undefined> {
    const raw = await this.page.evaluate<
      { readonly composerKey: string; readonly headChars: number },
      { readonly length: number; readonly head: string } | undefined
    >(INSPECT_COMPOSER_DRAFT, { composerKey, headChars: CHATGPT_EXISTING_DRAFT_PREVIEW_MAX_CHARS * 2 + 2 }, signal);
    if (!raw || !Number.isSafeInteger(raw.length) || raw.length <= 0 || typeof raw.head !== "string") return undefined;
    const summary = summarizeExistingDraft(raw.head, maxPreviewChars);
    return Object.freeze({ ...summary, length: raw.length, truncated: summary.truncated || raw.length > raw.head.length });
  }


  /** Nonmutating focus of the exact current composer for trusted Electron typing. */
  async focusComposer(composerKey: string, signal?: AbortSignal): Promise<void> {
    await this.page.evaluate(FOCUS_COMPOSER, { composerKey }, signal, "input");
  }

  async clearComposerText(composerKey: string, signal?: AbortSignal, route?: string): Promise<void> {
    await this.page.evaluate(FOCUS_COMPOSER, { composerKey, route }, signal, "input");
    await this.page.clearFocusedEditable(signal);
  }

  async appendComposerText(composerKey: string, text: string, signal?: AbortSignal): Promise<void> {
    await this.page.evaluate(APPEND_COMPOSER_TEXT, { composerKey, text }, signal, "input");
  }

  async clearOwnedComposerDraft(
    snapshot: ChatGptSurfaceSnapshot, record: ComposerDraftRecord, signal?: AbortSignal,
    scope: ComposerDraftRecoveryScope = "route",
  ): Promise<ChatGptSurfaceSnapshot | undefined> {
    const route = composerDraftRoute(snapshot.url);
    if (!composerDraftRouteMatches(record, route, scope)) return undefined;
    const composers = snapshot.composers.filter(item => item.visible && item.editable && item.ownedByChatGptForm);
    const composer = composers[0];
    if (composers.length !== 1 || !composer || composer.attachmentNames.length !== 0) return undefined;
    // Cross-route recovery requires the full recorded prompt body, not just
    // an empty editor or a connector chip matching a different conversation.
    if (route !== record.route && composer.textLength === 0) return undefined;
    const text = composer.textLength === 0 ? "" : normalizeComposerDraftText(record.text);
    if (composer.textLength > 0 && !composerDraftFingerprintMatches(record, composer.textLength, composer.textFingerprint)) return undefined;
    const connectorName = record.connectorName;
    const selected = composer.connectorFingerprints;
    if (selected.length > 1 || selected.length === 1 && (!connectorName || selected[0] !== fingerprint(connectorName))) return undefined;
    if (text.length === 0 && selected.length === 0) return snapshot;
    await this.dismissTransientUi(signal);
    await this.page.evaluate(FOCUS_COMPOSER, { composerKey: composer.key, route,
      ownedDraft: { text, ...(selected.length === 1 ? { connectorName } : {}) } }, signal, "input");
    await this.page.clearFocusedEditable(signal);
    const after = await this.observe(signal);
    const ready = after.composers.filter(item => item.visible && item.editable && item.ownedByChatGptForm);
    return composerDraftRoute(after.url) === route && ready.length === 1 && ready[0]?.key === composer.key
      && ready[0].textLength === 0 && ready[0].connectorFingerprints.length === 0
      && ready[0].attachmentNames.length === 0 ? after : undefined;
  }

  async recoverOwnedComposerDraft(snapshot: ChatGptSurfaceSnapshot, drafts: ComposerDraftStore,
    signal?: AbortSignal, scope: ComposerDraftRecoveryScope = "profile-prompts"): Promise<ChatGptSurfaceSnapshot | undefined> {
    const composer = snapshot.composers.find(item => item.visible && item.editable && item.ownedByChatGptForm);
    if (!composer || (!composer.textLength && !composer.connectorFingerprints.length)) return undefined;
    // ChatGPT has restored already-sent prompts across conversations in the
    // same profile (202e8de2). Only recovery opts in; failed preparation
    // cleanup stays on its own route.
    const route = composerDraftRoute(snapshot.url);
    const cleared = await drafts.recover(route, async record => {
      const recovered = await this.clearOwnedComposerDraft(snapshot, record, signal, scope);
      if (recovered) this.#diagnostic("recorded_draft_recovered", {
        cross_route: record.route !== route,
        active_accepted_owner: drafts.isAcceptedForeignPrompt(record),
      });
      return recovered;
    }, scope, snapshot.turns.length === 0 && new URL(snapshot.url).pathname === "/"
      ? { length: composer.textLength, fingerprint: composer.textFingerprint } : undefined);
    return cleared;
  }

  async selectConnector(composerKey: string, connectorName: string, signal?: AbortSignal,
    drafts = this.#composerDrafts, scopeStillOwned?: () => boolean): Promise<void> {
    this.#diagnostic("selection_start");
    const prepared = await this.page.evaluate<
      { readonly composerKey: string; readonly connectorName: string },
      { readonly state: "ready" | "selected"; readonly route: string }
    >(PREPARE_CONNECTOR_SELECTION, { composerKey, connectorName }, signal, "input");
    if (prepared.state === "selected") {
      this.#diagnostic("already_selected");
      return;
    }
    const focus = { composerKey, route: prepared.route };
    const proof = { ...focus, connectorName };
    const mention = `@${connectorName}`;
    const readDraft = (owner = signal) => this.page.evaluate<typeof focus, ConnectorDraftObservation | null>(OBSERVE_CONNECTOR_DRAFT, focus, owner);
    let initiallyEmpty = false;
    if (scopeStillOwned) {
      const initial = await readDraft();
      initiallyEmpty = scopeStillOwned() && !!initial?.sameComposer && initial.text === ""
        && initial.names.length === 0 && !initial.attachments;
      if (!initiallyEmpty) throw new Error("ChatGPT connector selection requires an owned empty composer");
    }
    const record = drafts.begin(prepared.route, "mention", mention, connectorName);
    let lastError: unknown;
    let cleanupComplete = false;
    let clickedFromEmpty = false;
    // Only a completed selection click with an exact pre-click composer witness
    // can authorize removal of a different chip. Missing host proof is not proof.
    const click = async (locate: Parameters<typeof clickRevalidatedPointer>[1], expectedText?: string) => {
      clickedFromEmpty = false;
      let beforeOwned = false;
      const clicked = await clickRevalidatedPointer(this.page, locate, signal, scopeStillOwned ? async owner => {
        if (!scopeStillOwned()) throw new Error("ChatGPT connector selection ownership changed before click");
        if (expectedText !== undefined) {
          const before = await readDraft(owner);
          // The exact menu row proves the selection target. A lossy typed
          // mention (or hidden catalog composer) only withholds cleanup authority.
          if (!scopeStillOwned() || (!before && expectedText === mention)
            || (before && (before.attachments || before.names.length !== 0))) {
            throw new Error("ChatGPT connector composer changed before click");
          }
          beforeOwned = initiallyEmpty && !!before?.sameComposer && before.text === expectedText;
        }
      } : undefined);
      clickedFromEmpty = clicked && beforeOwned;
      return clicked;
    };
    const observeFailure = async () => {
      try {
        const current = await readDraft();
        if (current) this.#diagnostic("selection_readback_unproven", {
          different_chip: current.names.some(name => name !== connectorName),
          observed_chars: current.rawChars,
        });
        return current;
      } catch { return null; }
    };
    const cleanupWrongChip = async (current: ConnectorDraftObservation | null) => {
      if (!clickedFromEmpty || !scopeStillOwned?.() || signal?.aborted || !current?.sameComposer
        || current.attachments || current.text !== "" || current.names.length !== 1
        || !current.names[0] || current.names[0] === connectorName) return false;
      const name = current.names[0];
      clickedFromEmpty = false;
      await this.dismissTransientUi(signal);
      if (!scopeStillOwned()) return false;
      await this.page.evaluate(FOCUS_COMPOSER, { ...focus, selectionOwned: true, ownedDraft: { text: "", connectorName: name } }, signal, "input");
      if (!scopeStillOwned()) return false;
      await this.page.clearFocusedEditable(signal);
      const after = await readDraft();
      const cleared = scopeStillOwned() && !!after?.sameComposer && !after.attachments
        && after.text === "" && after.names.length === 0;
      if (cleared) this.#diagnostic("wrong_chip_cleanup_complete");
      return cleared;
    };
    try {
      this.#diagnostic("mention_attempt", { attempt: 1 });
      // Persist the exact intended text before trusted typing: a partial or aborted
      // keyboard operation can leave any prefix of this string in the saved draft.
      await this.page.typeFocusedEditable(mention, signal);
      try {
        await click((recheck, owner) => this.page.evaluate(LOCATE_CONNECTOR_TARGET,
          { connectorName, route: prepared.route, recheck }, owner, recheck ? undefined : "input"), mention);
        await this.page.evaluate(PROVE_CONNECTOR_SELECTION, proof, signal);
        this.#diagnostic("mention_selection_proven");
        return;
      } catch (error) {
        lastError = error;
        this.#diagnostic("mention_attempt_failed", { attempt: 1 });
        await cleanupWrongChip(await observeFailure());
      }
      this.#diagnostic("add_context_fallback_start");
      if (scopeStillOwned && !scopeStillOwned()) throw new Error("ChatGPT connector selection ownership changed");
      if (!await this.clearOwnedComposerDraft(await this.observe(signal), record, signal)) {
        throw new Error("ChatGPT connector mention could not be cleared on the original conversation");
      }
      await this.#settleUi(signal);
      type AddContextChoice = {
        readonly kind: "connector" | "more" | "apps";
        readonly point?: { readonly x: number; readonly y: number };
        readonly rowCount: number;
        readonly targetIndex: number;
        readonly highlighted: boolean;
        readonly highlightedIndex: number;
        readonly categoryShapes: readonly string[];
        readonly genericAttributeShapes: readonly string[];
      };
      const observeChoice = (preparePointerFor?: AddContextChoice["kind"], recheck?: OwnedPointerPoint, owner = signal) =>
        this.page.evaluate<unknown, AddContextChoice>(LOCATE_ADD_CONTEXT_TARGET,
          { connectorName, route: prepared.route, preparePointerFor, recheck }, owner, !preparePointerFor || recheck ? undefined : "input");
      const activateChoice = async (kind: AddContextChoice["kind"]) => {
        await click(async (recheck, owner) => {
          const choice = await observeChoice(kind, recheck, owner);
          if (choice.kind !== kind || !choice.point) throw new Error("ChatGPT add-context pointer target is unproven");
          return choice.point;
        }, kind === "connector" ? "" : undefined);
      };
      let first: AddContextChoice | undefined;
      let addContextError: unknown;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (attempt > 1) {
          this.#diagnostic("add_context_retry", { attempt });
          if (!await this.clearOwnedComposerDraft(await this.observe(signal), record, signal)) {
            throw new Error("ChatGPT connector mention could not be cleared on the original conversation");
          }
          await this.dismissTransientUi(signal);
          await this.#settleUi(signal);
        }
        await click((recheck, owner) => this.page.evaluate(PREPARE_ADD_CONTEXT, { route: prepared.route, recheck }, owner, recheck ? undefined : "input"));
        this.#diagnostic("add_context_opened", { attempt });
        try {
          first = await observeChoice();
          break;
        } catch (error) {
          addContextError = error;
          this.#diagnostic("add_context_observation_failed", { attempt });
        }
      }
      if (!first) throw addContextError instanceof Error
        ? addContextError
        : new Error("ChatGPT add-context menu did not become observable");
      this.#diagnostic("add_context_category_found", {
        kind: first.kind,
        row_count: first.rowCount,
        target_index: first.targetIndex,
        highlighted_index: first.highlightedIndex,
        category_shapes: first.categoryShapes.join("|"),
        generic_attribute_shapes: first.genericAttributeShapes.join("|"),
      });
      if (first.kind === "connector") {
        // Hidden/offscreen Chromium surfaces can expose the exact connector row while refusing a
        // compositor pointer activation. The downstream bridge proved that ChatGPT's menu keyboard
        // owner remains reliable here: move the real highlight onto the exact row, press Enter, and
        // accept the action only after the exact selected-connector pill appears in the composer.
        // This loop is bounded by the currently visible row count and never guesses a row by text
        // after activation.
        let observed = first;
        for (let step = 0; step <= first.rowCount; step += 1) {
          if (observed.highlighted) {
            this.#diagnostic("add_context_connector_keyboard_ready", {
              step,
              target_index: observed.targetIndex,
              highlighted_index: observed.highlightedIndex,
            });
            await this.page.pressKey("Enter", signal);
            this.#diagnostic("add_context_connector_keyboard_activated", { step });
            await this.page.evaluate(PROVE_CONNECTOR_SELECTION, proof, signal);
            this.#diagnostic("add_context_selection_proven");
            return;
          }
          if (step === first.rowCount) break;
          await this.page.pressKey("ArrowDown", signal);
          await this.#settleUi(signal);
          const previous = observed;
          observed = await observeChoice();
          // A stationary highlight is evidence that this menu does not own
          // the keyboard navigation. Do not repeat an ineffective key press.
          if (observed.kind !== "connector" || !observed.highlighted
            && observed.highlightedIndex === previous.highlightedIndex) break;
        }
        this.#diagnostic("add_context_connector_keyboard_unavailable", {
          target_index: observed.targetIndex,
          highlighted_index: observed.highlightedIndex,
        });
        if (observed.kind === "connector") {
          await activateChoice("connector");
          this.#diagnostic("add_context_connector_pointer_fallback");
          await this.page.evaluate(PROVE_CONNECTOR_SELECTION, proof, signal);
          this.#diagnostic("add_context_selection_proven");
          return;
        }
        first = observed;
      }
      await activateChoice(first.kind);
      this.#diagnostic("add_context_category_clicked", { kind: first.kind });
      await this.#settleUi(signal);
      {
        type IntegrationInspection = {
          readonly exactCount: number;
          readonly containedCount: number;
          readonly clickableCount: number;
          readonly clickableShapes: readonly string[];
          readonly genericControls: readonly string[];
          readonly dialogs: number;
          readonly listboxes: number;
          readonly menus: number;
          readonly searchInputs: number;
        };
        let matchedContext: "direct" | "apps" | "plugins" | undefined;
        let directInspection: IntegrationInspection | undefined;
        for (let attempt = 1; attempt <= 12; attempt += 1) {
          await this.#settleUi(signal);
          try {
            directInspection = await this.page.evaluate<
              { readonly connectorName: string },
              IntegrationInspection
            >(INSPECT_PLUGIN_CONTEXT, { connectorName }, signal);
          } catch {
            this.#diagnostic("add_context_direct_observation_failed", { attempt });
            continue;
          }
          if (directInspection.exactCount > 0 || directInspection.clickableCount > 0) break;
        }
        if (directInspection) {
          this.#diagnostic("add_context_direct_state", {
            exact_count: directInspection.exactCount,
            contained_count: directInspection.containedCount,
            clickable_count: directInspection.clickableCount,
            generic_controls: directInspection.genericControls.join("|"),
            dialogs: directInspection.dialogs,
            listboxes: directInspection.listboxes,
            menus: directInspection.menus,
            search_inputs: directInspection.searchInputs,
          });
          if (directInspection.exactCount > 0 || directInspection.clickableCount > 0) {
            matchedContext = "direct";
          }
        }

        if (!matchedContext) {
          let catalogOpened = false;
          for (const contextKind of ["apps", "plugins"] as const) {
            if (!await click((recheck, owner) => this.page.evaluate(LOCATE_INTEGRATION_CONTEXT_TARGET,
              { kind: contextKind, recheck }, owner, recheck ? undefined : "input"))) continue;
            this.#diagnostic("integration_catalog_opened", { kind: contextKind });
            await this.#settleUi(signal);
            catalogOpened = true;
            break;
          }
          if (!catalogOpened) {
            throw new Error("ChatGPT integration catalog entry point is unavailable");
          }

          for (const contextKind of ["apps", "plugins"] as const) {
            if (await click((recheck, owner) => this.page.evaluate(LOCATE_INTEGRATION_TAB_TARGET,
              { kind: contextKind, recheck }, owner, recheck ? undefined : "input"))) {
              this.#diagnostic("integration_tab_clicked", { kind: contextKind });
              await this.#settleUi(signal);
            } else {
              this.#diagnostic("integration_tab_missing", { kind: contextKind });
            }
            let inspected: IntegrationInspection | undefined;
            let inspectionError: unknown;
            for (let attempt = 1; attempt <= 12; attempt += 1) {
              await this.#settleUi(signal);
              try {
                inspected = await this.page.evaluate<
                  { readonly connectorName: string },
                  IntegrationInspection
                >(INSPECT_PLUGIN_CONTEXT, { connectorName }, signal);
              } catch (error) {
                inspectionError = error;
                this.#diagnostic("integration_context_observation_failed", { kind: contextKind, attempt });
                continue;
              }
              if (inspected.exactCount > 0 || inspected.clickableCount > 0) break;
            }
            if (!inspected) {
              throw new Error("ChatGPT integration context did not stabilize for structural observation", {
                cause: inspectionError,
              });
            }
            this.#diagnostic("integration_context_state", {
              kind: contextKind,
              exact_count: inspected.exactCount,
              contained_count: inspected.containedCount,
              clickable_count: inspected.clickableCount,
              generic_control_count: inspected.genericControls.length,
              generic_controls: inspected.genericControls.join("|"),
              dialogs: inspected.dialogs,
              listboxes: inspected.listboxes,
              menus: inspected.menus,
              search_inputs: inspected.searchInputs,
            });
            if (inspected.exactCount > 0 || inspected.clickableCount > 0) {
              matchedContext = contextKind;
              break;
            }
          }
        }
        if (!matchedContext) {
          throw new ChatGptConnectorCatalogUnavailableError();
        }
        const excludedConnectorName = connectorName === PRODUCT_BRAND.remoteMcp
          ? `${PRODUCT_BRAND.remoteMcp} Development`
          : undefined;
        const connectorArguments = {
          connectorName,
          ...(excludedConnectorName ? { excludedConnectorName } : {}),
        };
        await click(async (recheck, owner) => {
          for (let attempt = 1; ; attempt++) {
            try {
              const point = await this.page.evaluate<unknown, OwnedPointerPoint>(LOCATE_EXACT_CONTEXT_CONNECTOR,
                { ...connectorArguments, recheck }, owner, recheck ? undefined : "input");
              if (!recheck) this.#diagnostic("connector_target_found");
              return point;
            } catch (error) {
              if (recheck || attempt >= 2 || owner.aborted) throw error;
              this.#diagnostic("connector_target_observation_failed", { attempt });
              await this.#settleUi(owner);
            }
          }
        }, "");
        this.#diagnostic("connector_target_clicked");
      }
      await this.page.evaluate(PROVE_CONNECTOR_SELECTION, proof, signal);
      this.#diagnostic("add_context_selection_proven");
      return;
    } catch (fallbackError) {
      // The first-start failure previously retained only an attempt count.
      // Take one bounded read when the selection has actually failed, before
      // cleanup closes the transient menu. This witness cannot approve, retry,
      // or change the original failure outcome.
      let structure: {
        readonly routeMatches: boolean;
        readonly composerCount: number;
        readonly addContextCount: number;
        readonly menuCount: number;
        readonly dialogCount: number;
        readonly listboxCount: number;
        readonly candidateRowCount: number;
      } | undefined;
      if (!signal?.aborted) {
        try { structure = await this.page.evaluate(OBSERVE_CONNECTOR_FAILURE_STRUCTURE, focus, signal); }
        catch { /* Unavailable diagnostic evidence never overrides the first failure. */ }
      }
      this.#diagnostic("selection_failed", {
        reason_class: fallbackError instanceof ChatGptConnectorCatalogUnavailableError
          ? "catalog_unavailable" : "selection_unproven",
        structure_observed: structure !== undefined,
        ...(structure ? {
          original_route: structure.routeMatches,
          visible_composers: structure.composerCount,
          visible_add_context_controls: structure.addContextCount,
          visible_menus: structure.menuCount,
          visible_dialogs: structure.dialogCount,
          visible_listboxes: structure.listboxCount,
          visible_candidate_rows: structure.candidateRowCount,
        } : {}),
      });
      const failedDraft = await observeFailure();
      let cleanupError: unknown;
      if (!signal?.aborted && structure?.routeMatches !== false && (!scopeStillOwned || scopeStillOwned())) {
        try {
          cleanupComplete = await cleanupWrongChip(failedDraft)
            || !!await this.clearOwnedComposerDraft(await this.observe(signal), record, signal);
        } catch (error) { cleanupError = error; }
      }
      if (!cleanupComplete) {
        this.#diagnostic("selection_cleanup_incomplete_owned_draft_recorded");
        throw new AggregateError(
          [lastError, fallbackError, cleanupError].filter(error => error !== undefined),
          "ChatGPT connector selection failed; composer cleanup incomplete, exact owned mention recorded"
            + (fallbackError instanceof ChatGptConnectorCatalogUnavailableError ? ": " + fallbackError.message : ""),
        );
      }
      this.#diagnostic("selection_cleanup_complete");
      if (fallbackError instanceof ChatGptConnectorCatalogUnavailableError) throw fallbackError;
      throw new AggregateError(
        [lastError, fallbackError].filter(error => error !== undefined),
        "ChatGPT connector selection failed through mention and add-context paths",
      );
    } finally {
      drafts.finish(record, cleanupComplete);
    }
  }

  async activateSend(controlKey: string, signal?: AbortSignal, observeFirstPair?: boolean): Promise<void> {
    await this.page.evaluate(ACTIVATE_SEND, { controlKey, observeFirstPair: observeFirstPair === true }, signal, "click");
  }

  async waitForChange(afterRevision: string, signal?: AbortSignal, stopProbeAuthor?: ChatGptTurnObservation): Promise<ChatGptSurfaceSnapshot> {
    let domRevision = await this.page.mutationRevision(signal);
    for (;;) {
      const snapshot = await this.observe(signal, stopProbeAuthor);
      if (snapshot.revision !== afterRevision || snapshot.canonicalStopPair?.matchedAt != null) return snapshot;
      domRevision = await this.page.waitForDomMutation(domRevision, signal);
    }
  }
}
