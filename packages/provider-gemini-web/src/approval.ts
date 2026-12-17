import { createHash } from "node:crypto";
import { BrowserPointerTargetChangedError, type BrowserPageAutomation } from "@tela/browser-host";
import { decideChatGptApproval } from "@tela/chatgpt";
import { geminiDiagnostic } from "./diagnostics";

export type GeminiApprovalPolicy = "off" | "once" | "conversation" | "always";
export type GeminiApprovalPhase = "absent" | "ambiguous" | "unreachable" | "unrecognized" | "pending" | "dispatch_sent" | "card_cleared" | "task_progress";

interface ApprovalChoice {
  readonly point?: { readonly x: number; readonly y: number };
  /** Content-free reason why a present control has no trusted click point. */
  readonly blocked?: "disabled" | "no_layout" | "outside_viewport" | "covered_in_card" | "covered";
  readonly count: number;
}

interface GeminiApprovalCard {
  readonly fingerprintSeed: string;
  /** Live document identities, never persisted or emitted in diagnostics. */
  readonly elementKey?: string;
  readonly authorKey?: string;
  readonly requestSeed?: string;
  readonly callId?: string;
  readonly connectorName?: string;
  readonly toolName?: string;
  readonly deny: ApprovalChoice;
  readonly allow: ApprovalChoice;
  readonly allowOnce: ApprovalChoice;
  readonly allowConversation: ApprovalChoice;
  readonly alwaysAllowCount: number;
  readonly alwaysAllow?: ApprovalChoice;
  readonly unknownCount: number;
}

export interface GeminiApprovalSnapshot {
  readonly cards: readonly GeminiApprovalCard[];
  readonly activityFingerprint: string;
  readonly generating: boolean;
  readonly answerLength: number;
}

export interface GeminiApprovalObservation {
  readonly phase: "absent" | "ambiguous" | "unreachable" | "pending";
  readonly cardCount: number;
  readonly cardFingerprint?: string;
  readonly elementKey?: string;
  readonly authorKey?: string;
  readonly requestFingerprint?: string;
  readonly callFingerprint?: string;
  readonly connectorName?: string;
  readonly toolName?: string;
  readonly denyCount: number;
  readonly allowCount: number;
  readonly allowOnceCount: number;
  readonly allowConversationCount: number;
  readonly alwaysAllowCount: number;
  readonly unknownCount: number;
  readonly activityFingerprint: string;
  readonly generating: boolean;
  readonly answerLength: number;
}

export interface GeminiApprovalDispatch {
  readonly phase: "dispatch_sent";
  readonly cardFingerprint: string;
  readonly activityFingerprint: string;
  readonly answerLength: number;
}

export interface GeminiApprovalProgress {
  readonly phase: "dispatch_sent" | "card_cleared" | "task_progress";
  readonly cardCount: number;
  readonly nextApprovalPending: boolean;
}

/** Browser-side inspection shared with response extraction. Read-only unless the
 * approval step names the one choice to scroll into view before its hit test. */
export function inspectGeminiApprovalDom(reveal?: "allow" | "once" | "conversation" | "always") {
  // Node identity is meaningful only in this live document. A remount or
  // navigation cannot inherit an accepted author or an approval target.
  const doc = document as Document & { telaGeminiNodeKeys?: WeakMap<Element, string> };
  const keys = doc.telaGeminiNodeKeys ??= new WeakMap<Element, string>();
  const elementKey = (element: Element): string => {
    let key = keys.get(element);
    if (!key) { key = crypto.randomUUID(); keys.set(element, key); }
    return key;
  };
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && element.getClientRects().length > 0;
  };
  const normalize = (value: string | null | undefined) => String(value ?? "")
    .normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim()
    .replace(/\s*(?:[(（]?\s*)?(?:esc(?:ape)?|enter|return|⏎|↵)(?:\s*[)）])?\s*$/i, "").trim().toLocaleLowerCase("en-US");
  const classify = (label: string) => {
    if (/^(deny|don't allow|do not allow|거부|허용 안 함|허용하지 않음|취소)$/.test(label)) return "deny";
    if (/^(allow once|allow one time|한 번 허용|한 번만 허용|한번만 허용|이번만 허용|1회 허용)$/.test(label)) return "once";
    if (/^(allow for this conversation|allow for this chat|이 대화에서 허용|이 대화에 대해 허용|대화 전체 허용)$/.test(label)) {
      return "conversation";
    }
    if (/^(allow|허용)$/.test(label)) return "allow";
    if (/^(always allow|항상 허용)$/.test(label)) return "always";
    if (/^(approval options|see details|copy details|more info|자세히 보기|승인 옵션|세부정보 복사)$/.test(label)) return "ignore";
    return "unknown";
  };
  const isApprovalChoice = (text: string) => ["deny", "once", "conversation", "allow", "always"].includes(classify(normalize(text)));
  const buttonKind = (button: HTMLElement) => classify(normalize(button.getAttribute("aria-label") || button.textContent));
  const promptToolName = (value: string) => {
    const text = value.normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
    return (text.match(/^Gemini가 (.{1,256}?)(?:을\(를\)|을|를) 사용하도록 허용하시겠습니까\?$/i)
      ?? text.match(/^(?:Allow|Do you want to allow) Gemini to use (.{1,256}?)\?$/i))?.[1]?.trim();
  };
  const promptName = (element: HTMLElement) => (element.innerText || element.textContent || "")
    .split(/\n+/).map(promptToolName).find(Boolean);
  const point = (element: HTMLElement, card: HTMLElement): Omit<ApprovalChoice, "count"> => {
    if (element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true"
      || element.closest("[inert]")) return { blocked: "disabled" };
    const rect = element.getBoundingClientRect();
    if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
      return { blocked: "no_layout" };
    }
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    if (typeof document.elementFromPoint === "function") {
      const hit = document.elementFromPoint(Math.round(x), Math.round(y));
      if (!hit) return { blocked: "outside_viewport" };
      if (hit !== element && !element.contains(hit)) return { blocked: card.contains(hit) ? "covered_in_card" : "covered" };
    }
    return { point: { x, y } };
  };
  const explicitCard = '[data-approval-card], [data-tool-approval], [data-testid*="tool-approval"], [data-test-id*="tool-approval"], tool-approval-card';
  const responseSelector = 'model-response, [data-message-author-role="assistant"]';
  const latestResponse = Array.from(document.querySelectorAll(responseSelector)).filter(visible).at(-1);
  const inCurrentResponse = (container: HTMLElement) => {
    const response = container.closest(responseSelector);
    return response ? response === latestResponse || !!latestResponse && response.contains(latestResponse)
      : !container.querySelector(responseSelector) || !!latestResponse && container.contains(latestResponse);
  };
  const labelsIn = (container: HTMLElement) => Array.from(container.querySelectorAll("button, [role='button']"))
    .filter(visible).map(buttonKind);
  const hasConsent = (labels: readonly string[]) => labels.includes("deny")
    && labels.some(label => ["allow", "once", "conversation", "always"].includes(label));
  // The native Task consent UI may use ordinary/custom wrappers rather than
  // a dialog or semantic section, with the request and choices in siblings.
  // Require the provider's actual consent question as well as both choices
  // before treating such an unmarked wrapper as a card.
  const nativeCards = new Set<HTMLElement>();
  for (const button of Array.from(document.querySelectorAll("button, [role='button']")).filter(visible)) {
    if (buttonKind(button) !== "deny" || button.closest(explicitCard)) continue;
    for (let ancestor = button.parentElement; ancestor && !ancestor.matches('main, body, html, user-query, [contenteditable="true"]');
      ancestor = ancestor.parentElement) {
      if (!inCurrentResponse(ancestor)) break;
      if (visible(ancestor) && hasConsent(labelsIn(ancestor)) && promptName(ancestor)) {
        nativeCards.add(ancestor);
        break;
      }
    }
  }
  const containers = Array.from(document.querySelectorAll(
    '[role="dialog"], [role="alertdialog"], section, article, [role="group"], ' + explicitCard + ', ' + responseSelector
  )).filter(visible).filter(inCurrentResponse);
  const candidates = containers.filter(container => {
    const labels = labelsIn(container);
    return hasConsent(labels)
      || (container.matches(explicitCard) && labels.length > 0);
  });
  for (const card of nativeCards) if (!candidates.includes(card)) candidates.push(card);
  // A nested generic group is not itself a card. Only another proven candidate
  // can supersede its ancestor, and explicitly marked cards retain their metadata.
  const marked = (container: HTMLElement) => container.matches(explicitCard) || nativeCards.has(container);
  const cards = candidates.filter(container => marked(container)
    ? !candidates.some(other => other !== container && marked(other) && container.contains(other))
    : !candidates.some(other => other !== container && (container.contains(other)
      || (marked(other) && other.contains(container)))));
  const main = document.querySelector("main") || document.body;
  const latestUser = Array.from(main.querySelectorAll('user-query, [data-message-author-role="user"]'))
    .filter(visible).map(node => node.closest("user-query") || node).at(-1);
  const observedCards = cards.map(card => {
    const buttons = Array.from(card.querySelectorAll("button, [role='button']")).filter(visible);
    const counts = { deny: 0, allow: 0, once: 0, conversation: 0, always: 0, unknown: 0 };
    const points: Record<string, Omit<ApprovalChoice, "count"> | undefined> = {};
    const buttonKinds: string[] = [];
    for (const button of buttons) {
      const kind = buttonKind(button);
      if (kind === "ignore") continue;
      buttonKinds.push(kind);
      counts[kind]++;
      if (counts[kind] === 1 && (kind === "deny" || kind === "allow" || kind === "once" || kind === "conversation" || kind === "always")) {
        if (kind === reveal && typeof button.scrollIntoView === "function") {
          button.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        }
        points[kind] = point(button, card);
      }
    }
    const name = (attribute: string) => {
      const value = card.getAttribute(attribute) ?? card.querySelector("[" + attribute + "]")?.getAttribute(attribute);
      return value?.trim().slice(0, 256) || undefined;
    };
    const connectorName = name("data-connector-name") ?? name("data-mcp-server-name");
    const toolName = name("data-tool-name") ?? promptName(card);
    const callIds = new Set([card, ...Array.from(card.querySelectorAll("[data-tool-call-id]"))]
      .map(element => element.getAttribute("data-tool-call-id")?.trim()).filter(Boolean));
    const callId = callIds.size === 1 ? [...callIds][0] : undefined;
    // Request identity, not just the shared button layout; never return tool arguments.
    const body = (card.innerText || card.textContent || "").normalize("NFKC").replace(/\s+/g, " ").trim();
    let bodyHash = 2166136261;
    for (let i = 0; i < body.length; i++) bodyHash = Math.imul(bodyHash ^ body.charCodeAt(i), 16777619);
    // Repeated requests for one tool can look identical. Each belongs to its own
    // response segment, while a closing card stays in the one it was shown in.
    const segment = Array.from(document.querySelectorAll(responseSelector))
      .filter(response => card.compareDocumentPosition(response) & Node.DOCUMENT_POSITION_PRECEDING).length;
    const requestSeed = [
      card.id, name("data-tool-call-id") ?? "", connectorName ?? "", toolName ?? "",
      body.length, (bodyHash >>> 0).toString(16), card.tagName,
      card.getAttribute("role") || "", card.getAttribute("data-testid") || "",
      counts.deny, counts.allow, counts.once, counts.conversation, counts.always, counts.unknown,
      buttonKinds.join(","),
    ].join("|");
    return {
      elementKey: elementKey(card),
      ...(latestUser && main.contains(card) && !latestUser.contains(card)
        && (latestUser.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING)
        ? { authorKey: elementKey(latestUser) } : {}),
      requestSeed,
      ...(callId ? { callId } : {}),
      ...(connectorName ? { connectorName } : {}),
      ...(toolName ? { toolName } : {}),
      // Preserve the durable fingerprint contract. The live request fingerprint
      // excludes only the positional response count, which can be virtualized.
      fingerprintSeed: [location.pathname, segment, requestSeed].join("|"),
      deny: { count: counts.deny, ...points.deny },
      allow: { count: counts.allow, ...points.allow },
      allowOnce: { count: counts.once, ...points.once },
      allowConversation: { count: counts.conversation, ...points.conversation },
      alwaysAllowCount: counts.always,
      alwaysAllow: { count: counts.always, ...points.always },
      unknownCount: counts.unknown,
    };
  });
  const responses = Array.from(main.querySelectorAll('model-response, [data-message-author-role="assistant"]')).filter(visible);
  const lastResponse = responses[responses.length - 1];
  const answerText = lastResponse ? lastResponse.innerText || lastResponse.textContent || "" : "";
  const answerLength = answerText.length;
  let answerHash = 2166136261;
  for (let index = 0; index < answerText.length; index++) {
    answerHash = Math.imul(answerHash ^ answerText.charCodeAt(index), 16777619);
  }
  const stopButtons = Array.from(main.querySelectorAll("button, [role='button']")).filter(visible).filter(button =>
    /stop generating|stop response|생성 중지|응답 중지/i.test(
      (button.getAttribute("aria-label") || "") + " " + (button.getAttribute("title") || "") + " " + (button.textContent || "")
    ));
  const generating = stopButtons.length > 0 || lastResponse?.getAttribute("aria-busy") === "true"
    || lastResponse?.getAttribute("data-state") === "loading";
  const activitySeed = [responses.length, answerLength, (answerHash >>> 0).toString(16), generating ? "1" : "0",
    lastResponse?.getAttribute("aria-busy") || "", lastResponse?.getAttribute("data-state") || ""].join("|");
  const snapshot: GeminiApprovalSnapshot = { cards: observedCards, activityFingerprint: activitySeed, generating, answerLength };
  // Explicit cards remain UI even when the controls disappear. Native consent
  // questions can likewise remain visible after the choice is dispatched.
  const excludedCards = [...new Set([...cards, ...Array.from(document.querySelectorAll(explicitCard))])];
  return { snapshot, excludedCards, promptToolName, isApprovalChoice, elementKey };
}

const observeGeminiApprovalSource = `function observeGeminiApproval(reveal) { return (${inspectGeminiApprovalDom.toString()})(reveal).snapshot; }`;

function fingerprint(seed: string): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, 24);
}

export async function observeGeminiApprovalCard(
  page: BrowserPageAutomation,
  signal?: AbortSignal,
): Promise<GeminiApprovalObservation> {
  const snapshot = await page.evaluate<undefined, GeminiApprovalSnapshot>(
    observeGeminiApprovalSource, undefined, signal,
  );
  return geminiApprovalObservation(snapshot);
}

export function geminiApprovalObservation(snapshot: GeminiApprovalSnapshot): GeminiApprovalObservation {
  const cardCount = snapshot.cards.length;
  const card = cardCount === 1 ? snapshot.cards[0] : undefined;
  return Object.freeze({
    phase: cardCount === 0 ? "absent" : cardCount > 1 ? "ambiguous" : "pending",
    cardCount,
    ...(card ? { cardFingerprint: fingerprint(card.fingerprintSeed) } : {}),
    ...(card?.elementKey ? { elementKey: card.elementKey } : {}),
    ...(card?.authorKey ? { authorKey: card.authorKey } : {}),
    ...(card?.requestSeed ? { requestFingerprint: fingerprint(card.requestSeed) } : {}),
    ...(card?.callId ? { callFingerprint: fingerprint("gemini-tool-call:" + card.callId) } : {}),
    ...(card?.connectorName ? { connectorName: card.connectorName } : {}),
    ...(card?.toolName ? { toolName: card.toolName } : {}),
    denyCount: card?.deny.count ?? 0,
    allowCount: card?.allow.count ?? 0,
    allowOnceCount: card?.allowOnce.count ?? 0,
    allowConversationCount: card?.allowConversation.count ?? 0,
    alwaysAllowCount: card?.alwaysAllowCount ?? 0,
    unknownCount: card?.unknownCount ?? 0,
    activityFingerprint: snapshot.activityFingerprint,
    generating: snapshot.generating,
    answerLength: snapshot.answerLength,
  });
}

export async function approveGeminiToolCall(
  page: BrowserPageAutomation,
  policy: GeminiApprovalPolicy,
  signal?: AbortSignal,
  expected?: GeminiApprovalObservation,
  revalidateOwner?: () => Promise<GeminiApprovalSnapshot | undefined>,
): Promise<GeminiApprovalDispatch | GeminiApprovalObservation> {
  const initial = expected ?? await observeGeminiApprovalCard(page, signal);
  if (initial.cardCount !== 1 || !initial.cardFingerprint || policy === "off") return initial;
  // An additional unrecognized control does not change what an exact, unique
  // recognized choice means. It is never clicked and stays in diagnostics.
  if (initial.denyCount !== 1
    || [initial.allowCount, initial.allowOnceCount, initial.allowConversationCount, initial.alwaysAllowCount].some(count => count > 1)) {
    return Object.freeze({ ...initial, phase: "ambiguous" });
  }
  const once = policy === "once" || policy === "always";
  const observed = {
    cardCount: initial.cardCount,
    denyCount: initial.denyCount,
    allowCount: once ? initial.allowCount : 0,
    allowOnceCount: once ? initial.allowOnceCount : 0,
    allowConversationCount: policy === "conversation" ? initial.allowConversationCount : 0,
    alwaysAllowCount: initial.alwaysAllowCount,
    unknownCount: initial.unknownCount,
  };
  const always = policy === "always" && initial.alwaysAllowCount === 1;
  const decision = decideChatGptApproval("full_access", observed);
  if (!always && decision.action === "none") {
    return decision.reason === "ambiguous" ? Object.freeze({ ...initial, phase: "ambiguous" }) : initial;
  }
  const choice = always ? "always" as const
    : decision.action === "approve_conversation" ? "conversation" as const
    : decision.action === "approve_once" && decision.preferredChoice === "allow_once" ? "once" as const : "allow" as const;
  const unreachable = (reason: string) => {
    geminiDiagnostic("web_approval_unreachable", { choice, reason_class: reason });
    return Object.freeze({ ...initial, phase: "unreachable" as const });
  };
  const controlFor = (current: GeminiApprovalSnapshot): Omit<ApprovalChoice, "count"> & { readonly changed?: true } => {
    const card = current.cards[0];
    if (current.cards.length !== 1 || !card) return { changed: true };
    const exactLiveCard = revalidateOwner !== undefined && initial.elementKey !== undefined && initial.elementKey === card.elementKey
      && initial.requestFingerprint !== undefined && card.requestSeed !== undefined
      && initial.requestFingerprint === fingerprint(card.requestSeed)
      && initial.authorKey === card.authorKey;
    if ((initial.elementKey !== undefined && initial.elementKey !== card.elementKey)
      || (initial.authorKey !== undefined && initial.authorKey !== card.authorKey)
      || (fingerprint(card.fingerprintSeed) !== initial.cardFingerprint && !exactLiveCard)
      || card.deny.count !== initial.denyCount || card.allow.count !== initial.allowCount
      || card.allowOnce.count !== initial.allowOnceCount || card.allowConversation.count !== initial.allowConversationCount
      || card.alwaysAllowCount !== initial.alwaysAllowCount || card.unknownCount !== initial.unknownCount) return { changed: true };
    const control = choice === "always" ? card.alwaysAllow : choice === "conversation" ? card.allowConversation
      : choice === "once" ? card.allowOnce : card.allow;
    return control?.count === 1 ? control : { changed: true };
  };
  const inspect = (reveal?: typeof choice) =>
    page.evaluate<typeof choice | undefined, GeminiApprovalSnapshot>(observeGeminiApprovalSource, reveal, signal, reveal ? "input" : undefined);
  // Keep the existing trusted input pacing. Only a verified pre-dispatch
  // coordinate change on the same live card permits one fresh measurement.
  // A changed/covered card, lost ownership or uncertain input never does.
  for (let measurement = 0; ; measurement++) {
    const control = controlFor(await inspect(choice));
    const target = control.point;
    if (!target) return unreachable(control.changed ? "card_changed" : control.blocked ?? "unknown");
    let recheckReason = "unverified_before_click";
    try {
      await page.pointerClick(target, signal, async () => {
        const snapshot = revalidateOwner ? await revalidateOwner() : await inspect();
        if (!snapshot) { recheckReason = "ownership_changed"; return false; }
        const current = controlFor(snapshot);
        if (!current.point) {
          recheckReason = current.changed ? "card_changed_before_click" : current.blocked ?? "unknown";
          return false;
        }
        const samePoint = current.point.x === target.x && current.point.y === target.y;
        if (!samePoint) recheckReason = "moved_before_click";
        return samePoint;
      });
    } catch (error) {
      if (!(error instanceof BrowserPointerTargetChangedError)) throw error;
      if (measurement === 0 && recheckReason === "moved_before_click" && initial.elementKey
        && initial.requestFingerprint && revalidateOwner) {
        geminiDiagnostic("web_approval_remeasure", { choice, reason_class: recheckReason });
        continue;
      }
      return unreachable(recheckReason);
    }
    return Object.freeze({
      phase: "dispatch_sent",
      cardFingerprint: initial.cardFingerprint,
      activityFingerprint: initial.activityFingerprint,
      answerLength: initial.answerLength,
    });
  }
}

export async function observeGeminiApprovalProgress(
  page: BrowserPageAutomation,
  dispatch: GeminiApprovalDispatch,
  signal?: AbortSignal,
): Promise<GeminiApprovalProgress> {
  const current = await observeGeminiApprovalCard(page, signal);
  if (current.cardCount === 1 && current.cardFingerprint === dispatch.cardFingerprint) {
    return Object.freeze({ phase: "dispatch_sent", cardCount: current.cardCount, nextApprovalPending: false });
  }
  if (current.cardCount > 0) {
    return Object.freeze({ phase: "card_cleared", cardCount: current.cardCount, nextApprovalPending: true });
  }
  const progressed = current.activityFingerprint !== dispatch.activityFingerprint
    && (current.generating || current.answerLength > dispatch.answerLength);
  return Object.freeze({
    phase: progressed ? "task_progress" : "card_cleared",
    cardCount: 0,
    nextApprovalPending: false,
  });
}
