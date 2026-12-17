import type { BrowserPageAutomation } from "@tela/browser-host";
import type { ProviderModel } from "@tela/web-delegation-core";

type Point = { readonly x: number; readonly y: number };

interface ModelRow {
  readonly model: ProviderModel;
  readonly point?: Point;
}
interface ConnectorRow {
  readonly name: string;
  readonly selected?: boolean;
  readonly point?: Point;
}
interface Message {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly complete: boolean;
  readonly busy: boolean;
  readonly failure?: "model_error";
}

export interface ClaudeSnapshot {
  readonly chat: boolean;
  readonly url: string;
  readonly conversationId?: string;
  readonly loginRequired: boolean;
  readonly composerCount: number;
  readonly composerEditable: boolean;
  readonly composerFocused: boolean;
  readonly composerText: string;
  readonly sendCount: number;
  readonly sendPoint?: Point;
  readonly generating: boolean;
  readonly messages: readonly Message[];
  readonly error: boolean;
  readonly approvalPending: boolean;
  readonly modelTrigger?: Point;
  readonly selectedModelId?: string;
  readonly selectedModelName?: string;
  readonly models: readonly ModelRow[];
  readonly modelMenuOpen: boolean;
  readonly connectorTrigger?: Point;
  readonly connectorMenuOpen: boolean;
  readonly connectors: readonly ConnectorRow[];
}

type DomAction = {
  readonly focus?: boolean;
  readonly modelId?: string;
  readonly connectorName?: string;
};

/** Claude UI-specific observations. Keep selector variants here; unknown controls fail closed.
 * These semantic variants are exercised by isolated fixtures, pending signed-in UI verification. */
export function observeClaudeDom(action: DomAction): ClaudeSnapshot {
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && !element.closest("[hidden], [aria-hidden='true']")
      && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  const normalize = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
  const textLabel = (element: Element) => {
    const clone = element.cloneNode(true) as Element;
    clone.querySelectorAll("svg, [aria-hidden='true']").forEach(node => node.remove());
    return normalize(clone.textContent);
  };
  const label = (element: Element) => normalize(element.getAttribute("aria-label") || element.getAttribute("title")) || textLabel(element);
  const disabled = (element: Element) => element.matches(":disabled, [disabled], [aria-disabled='true']")
    || Boolean(element.closest("[inert], [aria-disabled='true']"));
  const point = (element: HTMLElement | undefined, scroll = false): Point | undefined => {
    if (!element || disabled(element)) return undefined;
    if (scroll) element.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return hit && element.contains(hit) ? { x, y } : undefined;
  };
  const all = (selector: string, root: ParentNode = document) => Array.from(root.querySelectorAll(selector)).filter(visible);
  const outermost = (nodes: HTMLElement[]) => nodes.filter(node => !nodes.some(other => other !== node && other.contains(node)));
  const url = new URL(location.href);
  const ownOrigin = url.origin === "https://claude.ai";
  const route = ownOrigin ? url.pathname.match(/^\/chat\/([^/]+)\/?$/) : null;
  const chat = ownOrigin && (url.pathname === "/" || /^\/new\/?$/.test(url.pathname) || Boolean(route));
  const conversationId = route ? decodeURIComponent(route[1]!) : undefined;

  const messageSelector = "[data-testid='user-message'], [data-testid='assistant-message'], [data-message-author-role='user'], [data-message-author-role='assistant']";
  const explicitMessages = all(messageSelector);
  // Claude also renders answer bodies with font-claude-response; use the outer
  // message element where present so reasoning/actions never become new turns.
  const fallbackMessages = all(".font-claude-response").filter(node => !node.closest(messageSelector))
    .map(node => node.closest<HTMLElement>("[data-testid='chat-message']") ?? node);
  const roots = outermost([...new Set([...explicitMessages, ...fallbackMessages])])
    .sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  const excluded = "button, [role='button'], svg, [aria-hidden='true'], [data-testid*='thinking'], [data-testid*='reasoning'], [data-testid*='tool-call'], [data-testid*='tool-result'], [data-testid*='permission'], [data-testid='message-actions'], [role='toolbar'], details";
  const bodyText = (root: HTMLElement) => {
    const body = root.querySelector<HTMLElement>("[data-testid='message-content'], [data-testid='assistant-message-content'], [data-testid='user-message-content']") ?? root;
    const clone = body.cloneNode(true) as HTMLElement;
    const originals = Array.from(body.querySelectorAll("*"));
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
  };
  const messages: Message[] = roots.map(root => {
    const role = root.matches("[data-testid='user-message'], [data-message-author-role='user']") ? "user" : "assistant";
    const state = root.getAttribute("data-state") || root.getAttribute("data-status") || "";
    const busy = root.getAttribute("aria-busy") === "true" || /^(loading|streaming|generating)$/i.test(state);
    const actions = all("button", root).filter(button => /^(copy response|copy message|retry response|regenerate response)$/i.test(label(button)));
    const complete = root.getAttribute("aria-busy") === "false" || /^(complete|completed|done)$/i.test(state)
      || actions.length > 0;
    const failure = /^(error|failed)$/i.test(state) ? "model_error" as const : undefined;
    return { role, text: bodyText(root), complete, busy, ...(failure ? { failure } : {}) };
  });

  const outsideMessages = (element: HTMLElement) => !roots.some(root => root.contains(element));
  const editors = all("[contenteditable='true'][role='textbox'], [contenteditable='true'].ProseMirror, textarea[aria-label='Message Claude'], [data-testid='chat-input'][contenteditable='true']")
    .filter(outsideMessages);
  const composer = editors.length === 1 ? editors[0] : undefined;
  const editable = Boolean(composer && !disabled(composer) && !(composer instanceof HTMLTextAreaElement && composer.readOnly));
  if (action.focus && composer && editable) composer.focus();
  const renderedText = composer instanceof HTMLTextAreaElement ? composer.value : composer?.innerText ?? "";
  // Chromium/ProseMirror leaves a trailing BR placeholder after clearing.
  // It is empty only when there is no text node content; real spaces/newlines
  // typed into the composer are not normalized away for ownership.
  const composerText = composer && !(composer instanceof HTMLTextAreaElement)
    && composer.textContent === "" && /^\s*$/.test(renderedText) ? "" : renderedText;
  const buttons = all("button, [role='button']").filter(outsideMessages);
  const send = buttons.filter(button => button.matches("[data-testid='send-button']") || /^(send message|send prompt|send)$/i.test(label(button)));
  const stop = buttons.some(button => button.matches("[data-testid='stop-button']") || /^(stop response|stop generating|stop generation)$/i.test(label(button)));

  // Only a recognized permission surface can put an owned turn into manual
  // approval. Do not dispatch any approval click from this adapter.
  const permissionCards = all("[data-testid*='permission'], [data-testid*='tool-approval'], [data-approval-card], [role='dialog'], [role='alertdialog']")
    .filter(card => {
      const choices = all("button, [role='button']", card).filter(button => !disabled(button)).map(label);
      const allow = choices.some(text => /^(allow|allow once|allow for this chat|allow for this conversation|always allow|approve)$/i.test(text));
      const deny = choices.some(text => /^(deny|don't allow|cancel|reject)$/i.test(text));
      if (card.matches("[data-testid*='permission'], [data-testid*='tool-approval'], [data-approval-card]")) {
        const status = card.getAttribute("data-state") || card.getAttribute("data-status") || "";
        if (/^(approved|denied|completed|rejected|cancelled)$/i.test(status)) return false;
        return /^(pending|waiting_approval|approval_required)$/i.test(status) || allow || deny;
      }
      return /tool|connector|permission|access/i.test(card.innerText)
        && allow && deny;
    });

  const modelTriggers = buttons.filter(button => button.matches("[data-testid='model-selector-dropdown'], [data-testid='model-selector'], [data-testid='model-picker']")
    || /^(choose model|select model|model selector)$/i.test(label(button)));
  const connectorTriggers = buttons.filter(button => button.matches("[data-testid='tools-menu-trigger'], [data-testid='search-and-tools-menu'], [data-testid='connector-menu-trigger']")
    || /^(search and tools|tools|connectors|manage connectors)$/i.test(label(button)));
  const modelTriggerElement = modelTriggers.length === 1 ? modelTriggers[0] : undefined;
  const connectorTriggerElement = connectorTriggers.length === 1 ? connectorTriggers[0] : undefined;
  const menuFor = (trigger: HTMLElement | undefined, selector: string) => {
    if (!trigger) return undefined;
    const controlled = trigger.getAttribute("aria-controls");
    const controlledMenu = controlled ? document.getElementById(controlled) : null;
    if (controlledMenu && visible(controlledMenu)) return controlledMenu;
    const named = all(selector);
    if (named.length === 1) return named[0];
    if (trigger.getAttribute("aria-expanded") === "true") {
      const menus = all("[role='menu'], [role='listbox']");
      if (menus.length === 1) return menus[0];
    }
    return undefined;
  };
  const modelMenu = menuFor(modelTriggerElement, "[data-testid='model-selector-menu'], [data-testid='model-selector-dropdown-menu'], [data-testid='model-picker-menu']");
  const connectorMenu = menuFor(connectorTriggerElement, "[data-testid='tools-menu'], [data-testid='connector-menu']");
  const selectedModelName = modelTriggerElement
    ? normalize(modelTriggerElement.getAttribute("data-model-name")) || textLabel(modelTriggerElement) : undefined;
  const selectedModelId = modelTriggerElement
    ? normalize(modelTriggerElement.getAttribute("data-model-id") || modelTriggerElement.getAttribute("data-selected-model")) || undefined : undefined;
  const models: ModelRow[] = [];
  if (modelMenu) {
    for (const row of outermost(all("[role='menuitemradio'], [role='option'], [data-model-id], [data-testid='model-selector-option']", modelMenu))) {
      const displayName = normalize(row.getAttribute("data-model-name") || row.querySelector("[data-testid='model-name']")?.textContent) || label(row);
      const selectionId = normalize(row.getAttribute("data-model-id")) || displayName;
      if (!displayName || !selectionId) continue;
      const locked = Boolean(row.matches("[data-locked='true']") || row.querySelector("[aria-label='Locked'], [data-testid='lock-icon']"));
      const available = !locked && !disabled(row);
      const click = available && action.modelId === selectionId ? point(row, true) : undefined;
      models.push({ model: { selectionId, displayName, provider: "claude", mode: "chat", available, locked, supportsAuto: false },
        ...(click ? { point: click } : {}) });
    }
  }
  const connectors: ConnectorRow[] = [];
  if (connectorMenu) {
    for (const row of outermost(all("[role='menuitemcheckbox'], [role='switch'], [role='checkbox'], [data-connector-name]", connectorMenu))) {
      const name = normalize(row.getAttribute("data-connector-name")) || label(row);
      const checked = row.getAttribute("aria-checked") ?? row.getAttribute("data-selected");
      const selected = checked === "true" ? true : checked === "false" ? false : undefined;
      const click = action.connectorName === name && selected === false ? point(row, true) : undefined;
      if (name) connectors.push({ name, ...(selected !== undefined ? { selected } : {}), ...(click ? { point: click } : {}) });
    }
  }
  const modelTrigger = point(modelTriggerElement);
  const connectorTrigger = point(connectorTriggerElement);
  const sendPoint = send.length === 1 ? point(send[0]) : undefined;
  const loginRequired = ownOrigin && /^\/(?:login|signup|oauth)(?:\/|$)/.test(url.pathname)
    || (!composer && ownOrigin && all("button, a").some(element => /^(log in|sign in|continue with google)$/i.test(label(element))));
  return {
    url: url.href, chat, ...(conversationId ? { conversationId } : {}), loginRequired,
    composerCount: editors.length, composerEditable: editable, composerFocused: Boolean(composer && document.activeElement === composer),
    composerText, sendCount: send.length, ...(sendPoint ? { sendPoint } : {}),
    generating: stop || messages.some(message => message.busy), messages,
    approvalPending: permissionCards.length > 0,
    error: all("[role='alert'], [data-testid='error-banner']").filter(outsideMessages)
      .some(element => /error|failed|usage limit|rate limit|try again|quota|오류|실패/i.test(element.innerText)),
    ...(modelTrigger ? { modelTrigger } : {}), ...(selectedModelId ? { selectedModelId } : {}),
    ...(selectedModelName ? { selectedModelName } : {}), models, modelMenuOpen: Boolean(modelMenu),
    ...(connectorTrigger ? { connectorTrigger } : {}), connectors, connectorMenuOpen: Boolean(connectorMenu),
  };
}

export function inspectClaudePage(page: BrowserPageAutomation, signal: AbortSignal, action: DomAction = {}): Promise<ClaudeSnapshot> {
  return page.evaluate<DomAction, ClaudeSnapshot>(observeClaudeDom.toString(), action, signal,
    action.focus || action.modelId || action.connectorName ? "input" : undefined);
}
