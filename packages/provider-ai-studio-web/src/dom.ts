import type { BrowserPageAutomation } from "@tela/browser-host";
import type { ProviderModel } from "@tela/web-delegation-core";

type Point = { readonly x: number; readonly y: number };

interface ModelRow {
  readonly model: ProviderModel;
  readonly point?: Point;
}

interface Message {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly complete: boolean;
  readonly busy: boolean;
  readonly failure?: "permission_denied" | "quota_exhausted" | "rate_limited" | "authentication_required" | "model_unavailable" | "model_error";
}

export interface AiStudioSnapshot {
  readonly playground: boolean;
  readonly url: string;
  readonly conversationId?: string;
  readonly loginRequired: boolean;
  readonly composerCount: number;
  readonly composerEditable: boolean;
  readonly composerFocused: boolean;
  readonly composerText: string;
  readonly runCount: number;
  readonly runPoint?: Point;
  readonly cookieRejectPoint?: Point;
  readonly generating: boolean;
  readonly messages: readonly Message[];
  readonly error: boolean;
  readonly errorDetail?: string;
  readonly modelTrigger?: Point;
  readonly selectedModelId?: string;
  readonly selectedModelName?: string;
  readonly models: readonly ModelRow[];
}

type DomAction = { readonly focus?: boolean; readonly modelId?: string; readonly scrollModelTrigger?: boolean };

/** Runs entirely in the owned renderer. Only text, semantic state and click coordinates cross the boundary. */
export function observeAiStudioDom(action: DomAction): AiStudioSnapshot {
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  const label = (element: Element) => {
    const direct = element.getAttribute("aria-label") || element.getAttribute("title");
    if (direct) return direct.replace(/\s+/g, " ").trim();
    const clone = element.cloneNode(true) as Element;
    for (const icon of Array.from(clone.querySelectorAll("mat-icon, .material-symbols-outlined, .material-icons, [aria-hidden='true']"))) {
      icon.remove();
    }
    return (clone.textContent || "").replace(/\bkeyboard_[a-z_]+\b/gi, " ").replace(/\s+/g, " ").trim();
  };
  const disabled = (element: Element) => element.matches(":disabled, [disabled], [aria-disabled='true']")
    || Boolean(element.closest("[aria-disabled='true']"));
  const point = (element: HTMLElement, scroll = false): Point | undefined => {
    if (scroll) element.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return hit && element.contains(hit) ? { x, y } : undefined;
  };
  const url = new URL(location.href);
  const route = url.origin === "https://aistudio.google.com" && url.pathname.match(/^\/prompts\/([^/]+)\/?$/);
  const conversationId = route && route[1] !== "new_chat" ? decodeURIComponent(route[1]!) : undefined;
  const candidates = Array.from(document.querySelectorAll("ms-prompt-box textarea, ms-prompt-input-wrapper textarea, textarea[aria-label='Type something'], textarea[aria-label='Enter a prompt']"))
    .filter(visible).filter(element => !element.closest("ms-chat-turn, ms-system-instructions"));
  const cookieReject = document.querySelector(".glue-cookie-notification-bar.visible .glue-cookie-notification-bar__reject");
  const cookieRejectPoint = cookieReject instanceof HTMLElement && visible(cookieReject) ? point(cookieReject) : undefined;
  const composer = candidates.length === 1 ? candidates[0] as HTMLTextAreaElement : undefined;
  if (action.focus && composer && !disabled(composer) && !composer.readOnly) composer.focus();
  const controls = Array.from(document.querySelectorAll("ms-prompt-box button, ms-run-button button, button.run-button")).filter(visible);
  const run = controls.filter(button => /^(run|실행)(?:\s*\([^)]*\))?$/i.test(label(button)));
  const stop = controls.some(button => /^(stop(?: generating| response| generation)?|중지|생성 중지|정지)$/i.test(label(button)));
  const runPoint = run.length === 1 && !disabled(run[0]!) ? point(run[0]!) : undefined;

  const excluded = "ms-thought-chunk, [data-is-thought='true'], [aria-hidden='true'], .cdk-visually-hidden, ms-chat-turn-options, .actions-container, .turn-header, .author-label, button, mat-icon, .material-symbols-outlined";
  const textBody = (turn: HTMLElement): string => {
    const content = Array.from(turn.querySelectorAll("ms-cmark-node")).filter(visible)
      .filter(node => !node.closest(excluded));
    const roots = content.length > 0
      ? content.filter(node => !content.some(other => other !== node && other.contains(node)))
      : [turn.querySelector(".turn-content, .chat-turn-container") ?? turn].filter((node): node is HTMLElement => node instanceof HTMLElement);
    return roots.map(root => {
      if (!root.querySelector(excluded)) return root.innerText;
      // Remove control and hidden text while preserving rendered block boundaries.
      const clone = root.cloneNode(true) as HTMLElement;
      const originals = Array.from(root.querySelectorAll("*"));
      const copies = Array.from(clone.querySelectorAll("*"));
      originals.forEach((original, index) => {
        const copy = copies[index];
        if (!copy || !clone.contains(copy)) return;
        const style = getComputedStyle(original);
        if (original.matches(excluded) || style.display === "none" || style.visibility === "hidden") copy.remove();
        else if (original.tagName === "BR") copy.replaceWith("\n");
        else if (/^(block|list-item|table-row|flex|grid)$/.test(style.display)) {
          copy.before("\n"); copy.after("\n");
        }
      });
      return (clone.textContent ?? "").trim();
    }).join("\n");
  };
  const messages: Message[] = [];
  for (const turn of Array.from(document.querySelectorAll("ms-chat-turn")).filter(visible)) {
    if (turn.closest("ms-prompt-box")) continue;
    const roleNode = turn.matches("[data-turn-role]") ? turn : turn.querySelector("[data-turn-role]");
    const rawRole = roleNode?.getAttribute("data-turn-role")?.toLowerCase();
    const role = rawRole === "user" || turn.classList.contains("user-turn") || turn.querySelector(".chat-turn-container.user, .user-prompt-container") ? "user"
      : rawRole === "model" || rawRole === "assistant" || turn.classList.contains("agent-turn") || turn.querySelector(".chat-turn-container.model, .model-prompt-container") ? "assistant"
      : undefined;
    if (!role) continue;
    const state = turn.getAttribute("data-state") || turn.getAttribute("data-status") || "";
    const busy = turn.getAttribute("aria-busy") === "true" || /^(loading|streaming|generating)$/i.test(state);
    const complete = turn.getAttribute("aria-busy") === "false" || /^(complete|completed|done)$/i.test(state)
      || Array.from(turn.querySelectorAll("ms-chat-turn-options, .turn-footer")).some(visible);
    const bodyText = textBody(turn);
    const permissionDenied = role === "assistant" && /permission denied|권한이 거부되었습니다/i.test(bodyText);
    const quotaExhausted = /quota\s+(?:is\s+)?(?:exhausted|exceeded)|usage\s+(?:limit|cap)\s+(?:reached|exhausted|exceeded)|(?:daily|weekly|monthly)\s+limit\s+(?:reached|exhausted|exceeded)|0\s*%\s*(?:remaining|left)/i.test(bodyText);
    const rateLimited = /rate[\s_-]*limit|too many requests|http\s*429|status\s*429/i.test(bodyText);
    const authenticationRequired = /authentication required|sign in required|login required|unauthenticated|http\s*401/i.test(bodyText);
    const modelUnavailable = /model (?:is )?(?:unavailable|not available|not found)|model_not_found/i.test(bodyText);
    const failure = permissionDenied ? "permission_denied" as const
      : quotaExhausted ? "quota_exhausted" as const
        : rateLimited ? "rate_limited" as const
          : authenticationRequired ? "authentication_required" as const
            : modelUnavailable ? "model_unavailable" as const
      : /^(error|failed)$/i.test(state)
        || Array.from(turn.querySelectorAll(".model-error, .error-message, [role='alert']")).some(visible)
        ? "model_error" as const : undefined;
    messages.push({ role, text: bodyText, complete, busy, ...(failure ? { failure } : {}) });
  }

  const selector = Array.from(document.querySelectorAll("ms-model-selector")).filter(visible);
  const triggers = selector.length === 1
    ? Array.from(selector[0]!.querySelectorAll("button, [role='button']")).filter(visible).filter(button => !disabled(button)) : [];
  const modelTrigger = triggers.length === 1 ? point(triggers[0]!, action.scrollModelTrigger) : undefined;
  const selected = selector.length === 1 ? selector[0]!.querySelector("[data-test-id='model-name']") : undefined;
  const selectedModelId = selected?.textContent?.trim().replace(/^models\//, "") || undefined;
  const selectedModelName = selector.length === 1
    ? selector[0]!.querySelector(".model-title, .title")?.textContent?.trim() || selectedModelId : undefined;
  const models: ModelRow[] = [];
  for (const card of Array.from(document.querySelectorAll("[id^='model-carousel-row-models/']")).filter(visible)) {
    const selectionId = card.id.slice("model-carousel-row-models/".length);
    if (!selectionId) continue;
    const title = card.querySelector(".model-title, .title, [data-test-id='model-display-name'], h2, h3, h4");
    const displayName = title?.textContent?.trim() || selectionId;
    const buttons = Array.from(card.querySelectorAll("button, [role='button']")).filter(visible)
      .filter(button => /^(select|use|choose)(?: model)?$/i.test(label(button)));
    const target = card.matches("button, [role='button'], [role='option']") ? card
      : buttons.length === 1 ? buttons[0] : buttons.length === 0 ? card : undefined;
    const locked = Boolean(card.querySelector("mat-icon[fonticon='lock'], [aria-label='Locked']"));
    const available = Boolean(target && !disabled(card) && !disabled(target) && !locked);
    const click = available && action.modelId === selectionId && target ? point(target, true) : undefined;
    models.push({ model: { selectionId, displayName, provider: "ai-studio", mode: "playground",
      available, locked, supportsAuto: false }, ...(click ? { point: click } : {}) });
  }

  const loginRequired = url.hostname === "accounts.google.com"
    || (!composer && Array.from(document.querySelectorAll("button, a")).filter(visible)
      .some(element => /^(sign in|log in|로그인)$/i.test(label(element))));
  const errorDetail = Array.from(document.querySelectorAll(".toast.error, [role='alert']")).filter(visible)
    .filter(element => !element.closest("ms-chat-turn"))
    .map(element => element.innerText.replace(/\s+/g, " ").trim())
    .find(detail => /error|failed|quota|rate limit|too many requests|permission|forbidden|403|429|try again|오류|실패|할당량|한도|권한/i.test(detail));
  return {
    url: url.href, playground: Boolean(route), ...(conversationId ? { conversationId } : {}), loginRequired,
    composerCount: candidates.length, composerEditable: Boolean(composer && !disabled(composer) && !composer.readOnly),
    composerFocused: Boolean(composer && document.activeElement === composer), composerText: composer?.value ?? "",
    runCount: run.length, ...(runPoint ? { runPoint } : {}), ...(cookieRejectPoint ? { cookieRejectPoint } : {}),
    generating: stop || messages.some(message => message.busy), messages,
    error: errorDetail !== undefined,
    ...(errorDetail !== undefined ? { errorDetail: errorDetail.slice(0, 512) } : {}),
    ...(modelTrigger ? { modelTrigger } : {}), ...(selectedModelId ? { selectedModelId } : {}),
    ...(selectedModelName ? { selectedModelName } : {}), models,
  };
}

export async function inspectAiStudioPage(page: BrowserPageAutomation, signal: AbortSignal, action: DomAction = {}): Promise<AiStudioSnapshot> {
  if (action.focus) {
    const { cookieRejectPoint } = await page.evaluate<DomAction, AiStudioSnapshot>(observeAiStudioDom.toString(), {}, signal);
    if (cookieRejectPoint) await page.pointerClick(cookieRejectPoint, signal);
  }
  return page.evaluate<DomAction, AiStudioSnapshot>(observeAiStudioDom.toString(), action, signal,
    action.focus || action.modelId || action.scrollModelTrigger ? "input" : undefined);
}
