import { BrowserPointerTargetChangedError, waitForDomMutationOrRecheck, type BrowserPageAutomation } from "@tela/browser-host";
import { classifyDelegationFailure, DelegationProviderFailureError } from "@tela/web-delegation-core";
import { settleHistoryAnimations } from "./history-title";
import { GEMINI_UI_SELECTION_TIMEOUT_MS } from "./model-discovery";
import { geminiDiagnostic, geminiFailureReason } from "./diagnostics";

interface GeminiComposerSnapshot {
  readonly count: number;
  readonly url: string;
  readonly editable: boolean;
  readonly focused: boolean;
  readonly text: string;
  readonly rawText?: string;
  readonly selectedConnectors: readonly string[];
  readonly selectedConnectorShapes?: readonly string[];
  readonly selectedConnectorRawShapes?: readonly string[];
}

interface GeminiConnectorSuggestion {
  readonly count: number;
  readonly hiddenCount?: number;
  readonly hit?: boolean;
  readonly point?: { readonly x: number; readonly y: number };
  readonly optionCount?: number;
  readonly visibleCount?: number;
  readonly matchedCount?: number;
  readonly partialMatchCount?: number;
  readonly alternateMatchCount?: number;
  readonly disabledCount?: number;
  readonly reasonClass?: "missing" | "ambiguous" | "disabled" | "invalid_geometry" | "target_changed" | "point_changed" | "hit_test_blocked" | "conflicting_target" | "ready";
}

function inspectGeminiComposer(): GeminiComposerSnapshot {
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
  if (!composer) {
    return { count: composers.length, url: location.href, editable: false, focused: false, text: "", selectedConnectors: [] };
  }
  const connectorSelector = [
    "[data-connector-id]", "[data-connector-name]", "[data-mcp-server-name]",
    '[data-id^="plugin:"][data-keyword]', "[app-mention-display-name]", '[contenteditable="false"]',
  ].join(", ");
  const isMentionStrong = (el: Element) => el.tagName === "STRONG" && /^@\S/.test(String(el.textContent ?? "").replace(/\p{Cf}/gu, "").trim());
  const chipCandidates = Array.from(composer.querySelectorAll(connectorSelector + ", strong"))
    .filter(el => visible(el) && (el.tagName !== "STRONG" || isMentionStrong(el)));
  // A semantic mention may have both a noneditable wrapper and a nested
  // <strong>@name</strong>. They are one selected connector, not two chips.
  const chips = chipCandidates.filter(el => !chipCandidates.some(parent => parent !== el && parent.contains(el)));
  const selectedConnectors = chips.map(chip => chip.getAttribute("data-connector-name")
    || chip.getAttribute("data-mcp-server-name") || chip.getAttribute("data-keyword")
    || chip.getAttribute("app-mention-display-name") || chip.textContent || "")
    // Rich editors pad mentions with invisible format characters (e.g. U+200B).
    .map(value => String(value).replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim().replace(/^@/, "").trim())
    .filter(Boolean);
  // Content-free: which DOM shape produced each selected connector.
  const selectedConnectorShapes = chips.map(chip => (chip.hasAttribute("data-connector-name") ? "connector_name"
    : chip.hasAttribute("data-mcp-server-name") ? "mcp_server_name" : chip.hasAttribute("data-keyword") ? "keyword"
    : chip.hasAttribute("app-mention-display-name") ? "app_mention" : chip.getAttribute("contenteditable") === "false" ? "noneditable_text"
    : "text") + ":" + (/^[a-z][a-z0-9-]{0,24}$/.test(chip.tagName.toLowerCase()) ? chip.tagName.toLowerCase() : "other"));
  // Content-free character classes at both ends of each raw label.
  const charClass = (c: string | undefined) => c === undefined ? "none" : c === "@" ? "at" : /\p{Cf}/u.test(c) ? "format"
    : /\s/.test(c) ? "space" : /\p{L}|\p{N}/u.test(c) ? "word" : "other";
  const selectedConnectorRawShapes = chips.map(chip => {
    const raw = String(chip.textContent ?? "");
    return charClass(raw[0]) + "/" + charClass(raw[raw.length - 1]) + "/" + raw.length;
  });
  const editableClone = composer.cloneNode(true) as HTMLElement;
  for (const chip of Array.from(editableClone.querySelectorAll(connectorSelector + ", strong"))) {
    if (chip.tagName !== "STRONG" || isMentionStrong(chip)) chip.remove();
  }
  const rawText = composer instanceof HTMLTextAreaElement ? composer.value : editableClone.innerText || editableClone.textContent || "";
  const text = !(composer instanceof HTMLTextAreaElement) && (
    (editableClone.textContent === "" && /^\s*$/.test(rawText))
    || (selectedConnectors.length > 0 && /^\s*$/.test(rawText))
  ) ? "" : rawText;
  const editable = composer instanceof HTMLTextAreaElement
    ? !composer.disabled && !composer.readOnly
    : composer.getAttribute("contenteditable") !== "false" && composer.getAttribute("aria-disabled") !== "true";
  return {
    count: 1,
    url: location.href,
    editable,
    focused: composer === document.activeElement || composer.contains(document.activeElement),
    text,
    rawText: composer instanceof HTMLTextAreaElement ? composer.value : composer.textContent ?? "",
    selectedConnectors,
    selectedConnectorShapes,
    selectedConnectorRawShapes,
  };
}

function focusGeminiComposer(): boolean {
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
  if (!composer) return false;
  composer.focus();
  return composer === document.activeElement || composer.contains(document.activeElement);
}

// Gemini derives a custom MCP server's display name from its title and drops
// punctuation ("Tela Remote (HOST-1)" becomes "Tela Remote HOST 1"). Compare
// whole names with punctuation and symbols read as spaces; the match stays exact.
function connectorKey(value: string, lower = true): string {
  const key = value.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
  return lower ? key.toLocaleLowerCase("en-US") : key;
}

function findGeminiConnectorSuggestion(argument: { readonly connectorName: string; readonly route: string; readonly recheck: boolean }): GeminiConnectorSuggestion {
  if (location.href !== argument.route) return { count: 0, reasonClass: "missing" };
  const visible = (element: Element): element is HTMLElement => {
    if (!(element instanceof HTMLElement)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
      && Array.from(element.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  };
  const normalize = (value: string | null | undefined) => String(value ?? "")
    .normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");
  const allOptions = Array.from(document.querySelectorAll(
    '[role="option"], [role="menuitem"], [data-connector-name], [data-mcp-server-name], button.at-mentions-v2-item, [class*="at-mentions"] button'
  ));
  const wanted = normalize(argument.connectorName);
  const options = allOptions.filter(visible);
  const labels = (option: Element) => [option.getAttribute("data-connector-name"), option.getAttribute("data-mcp-server-name"),
    option.getAttribute("aria-label"), option.textContent];
  const primary = (option: Element) => normalize(labels(option).find(Boolean));
  const candidates = allOptions.filter(option => primary(option) === wanted);
  const matches = candidates.filter(visible);
  // Role-bearing suggestion wrappers frequently contain a matching button.
  // Count a nested, matching action once; separate suggestions stay ambiguous.
  const actions = matches.filter(option => !matches.some(child => child !== option && option.contains(child)));
  const match = actions.length === 1 ? actions[0] : undefined;
  // Neither a partial match nor a lower-priority label may authorize a click.
  // Their counts explain why a visible suggestion was not an exact match.
  const nonmatches = options.filter(option => !matches.includes(option));
  const disabled = (option: Element) => !!option.closest(':disabled,[aria-disabled="true"],[inert]');
  const counts = { optionCount: allOptions.length, visibleCount: options.length, matchedCount: matches.length,
    hiddenCount: candidates.length - matches.length,
    partialMatchCount: nonmatches.filter(option => {
      const label = primary(option);
      return label && (label.includes(wanted) || wanted.includes(label));
    }).length,
    alternateMatchCount: nonmatches.filter(option => labels(option).some(label => normalize(label) === wanted)).length,
    disabledCount: actions.filter(disabled).length };
  if (!match) return { count: actions.length, ...counts, hit: false, reasonClass: actions.length === 0 ? "missing" : "ambiguous" };
  if (disabled(match)) return { count: 1, ...counts, hit: false, reasonClass: "disabled" };
  if (!argument.recheck && typeof match.scrollIntoView === "function") {
    match.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  const rect = match.getBoundingClientRect();
  if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
    return { count: 1, ...counts, hit: false, reasonClass: "invalid_geometry" };
  }
  const point = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  const state = document as Document & { telaGeminiConnectorTarget?: Element };
  const same = !argument.recheck || state.telaGeminiConnectorTarget === match;
  if (!argument.recheck) state.telaGeminiConnectorTarget = match;
  if (!same) return { count: 1, ...counts, hit: false, reasonClass: "target_changed" };
  const hit = document.elementFromPoint(point.x, point.y);
  if (!hit || !match.contains(hit)) {
    return { count: 1, ...counts, hit: false, reasonClass: "hit_test_blocked" };
  }
  // A matching outer wrapper is not authority to click a different action
  // nested inside it, even when the wrapper's centre passes its hit test.
  if (disabled(hit) || nonmatches.some(option => option.matches('button,[role="option"],[role="menuitem"],[role="button"]')
    && match.contains(option) && option.contains(hit))) {
    return { count: 1, ...counts, hit: false, reasonClass: "conflicting_target" };
  }
  return { count: 1, point, ...counts, hit: true, reasonClass: "ready" };
}

export async function observeGeminiConnectorSelection(
  page: BrowserPageAutomation,
): Promise<GeminiComposerSnapshot> {
  return page.evaluate<undefined, GeminiComposerSnapshot>(inspectGeminiComposer.toString(), undefined);
}

function targetMismatch(detail: string): DelegationProviderFailureError {
  return new DelegationProviderFailureError(detail,
    classifyDelegationFailure({ code: "target_mismatch", detail, submissionState: "not_submitted" }));
}

export async function selectGeminiConnector(
  page: BrowserPageAutomation,
  connectorName: string,
  recordMention: (text: string, connectorName: string) => void,
  signal?: AbortSignal,
): Promise<GeminiComposerSnapshot> {
  const started = Date.now();
  let boundary = "composer";
  geminiDiagnostic("web_connector_selection_started", { phase: "mention" });
  try {
  const normalizedName = connectorKey(connectorName, false);
  if (!normalizedName) throw new Error("Gemini connector name must be non-empty");
  let composer = await page.evaluate<undefined, GeminiComposerSnapshot>(
    inspectGeminiComposer.toString(), undefined, signal,
  );
  if (composer.count !== 1 || !composer.editable) {
    throw new Error("Gemini composer is not uniquely available");
  }
  if (composer.selectedConnectors.length > 0) {
    const selected = composer.selectedConnectors[0];
    if (composer.selectedConnectors.length === 1 && selected
      && connectorKey(selected) === connectorKey(normalizedName)) {
      geminiDiagnostic("web_connector_selection_verified", { phase: "existing", connector_count: 1, duration_ms: Date.now() - started });
      return composer;
    }
    const wanted = connectorKey(normalizedName);
    geminiDiagnostic("web_connector_preselected_rejected", { connector_count: composer.selectedConnectors.length,
      shapes: (composer.selectedConnectorShapes ?? []).slice(0, 4).join(","),
      contains_requested: composer.selectedConnectors.some(name => connectorKey(name).includes(wanted)),
      within_requested: composer.selectedConnectors.some(name => wanted.includes(connectorKey(name))),
      label_chars_max: composer.selectedConnectors.reduce((max, name) => Math.max(max, name.length), 0),
      raw_shapes: (composer.selectedConnectorRawShapes ?? []).slice(0, 4).join(","),
      requested_chars: normalizedName.length });
    throw new Error("Gemini composer already has a different or ambiguous connector selection");
  }
  if (composer.text !== "") throw new Error("Gemini connector selection requires an empty composer");
  const route = composer.url;
  const focused = await page.evaluate<undefined, boolean>(focusGeminiComposer.toString(), undefined, signal, "input");
  composer = await page.evaluate<undefined, GeminiComposerSnapshot>(
    inspectGeminiComposer.toString(), undefined, signal,
  );
  if (!focused || composer.url !== route || composer.count !== 1 || !composer.editable
    || !composer.focused || composer.text !== "" || composer.selectedConnectors.length !== 0) {
    throw new Error("Gemini composer focus could not be verified");
  }
  const mentionQuery = normalizedName.split(/\s+/)[0] || normalizedName;
  const mention = "@" + mentionQuery;
  recordMention(mention, normalizedName);
  boundary = "mention";
  geminiDiagnostic("web_connector_mention_started", { query_chars: mention.length });
  await page.typeFocusedEditable(mention, signal);
  geminiDiagnostic("web_connector_mention_dispatched", { query_chars: mention.length });
  const readComposer = (owner = signal) => page.evaluate<undefined, GeminiComposerSnapshot>(
    inspectGeminiComposer.toString(), undefined, owner,
  );
  const exactMention = (current: GeminiComposerSnapshot) => current.url === route
    && current.count === 1 && current.editable && current.text === mention && current.selectedConnectors.length === 0;
  // Clearing a bold mention can leave the browser's active formatting on.
  // A freshly typed query may therefore be a bare <strong>, which our chip
  // recognizer also accepts. Its exact raw text proves typing, not selection.
  const styledMention = (current: GeminiComposerSnapshot) => current.url === route
    && current.count === 1 && current.editable && current.rawText === mention && current.text === ""
    && current.selectedConnectors.length === 1 && current.selectedConnectorShapes?.[0] === "text:strong";
  const typed = await readComposer();
  const initiallyStyled = styledMention(typed);
  const typedMention = (current: GeminiComposerSnapshot) => exactMention(current) || (initiallyStyled && styledMention(current));
  const verifyMention = (current: GeminiComposerSnapshot, report = false) => {
    const observed = current.rawText ?? current.text;
    const match = observed === mention ? "exact" : observed === "" ? "empty"
      : mention.startsWith(observed) ? "prefix" : "other";
    const exact = typedMention(current);
    if (report || !exact) geminiDiagnostic("web_connector_mention_observed", {
      observed_chars: observed.length, reason_class: match, composer_count: current.count,
      connector_count: current.selectedConnectors.length, route_matches: current.url === route,
    });
    if (!exact) {
      // A host input revision proves no external input, not that a provider
      // did not restore a saved draft into the same editor during typing.
      // Do not promote a partial readback into an owned draft or clear it.
      throw new Error("Gemini connector mention input could not be verified (" + match + "); no suggestion was selected");
    }
  };
  verifyMention(typed, true);
  const clickSuggestion = async () => {
    boundary = "suggestion";
    const deadline = AbortSignal.timeout(GEMINI_UI_SELECTION_TIMEOUT_MS);
    const owner = signal ? AbortSignal.any([signal, deadline]) : deadline;
    geminiDiagnostic("web_connector_suggestion_inspection_started", { query_chars: mention.length });
    let suggestion: GeminiConnectorSuggestion = { count: 0 };
    let observations = 0;
    let lastEvidence = "";
    const evidence = (current: GeminiConnectorSuggestion) => ({
      suggestion_count: current.count, option_count: current.optionCount ?? 0,
      visible_count: current.visibleCount ?? 0, matched_count: current.matchedCount ?? 0,
      hidden_candidate_count: current.hiddenCount ?? 0, hit: current.hit === true,
      partial_match_count: current.partialMatchCount ?? 0, alternate_match_count: current.alternateMatchCount ?? 0,
      disabled_candidate_count: current.disabledCount ?? 0,
      ...(current.reasonClass ? { reason_class: current.reasonClass } : {}),
    });
    const readSuggestion = async (expectedPoint?: NonNullable<GeminiConnectorSuggestion["point"]>) => {
      const recheck = expectedPoint !== undefined;
      let current = await page.evaluate<{ readonly connectorName: string; readonly route: string; readonly recheck: boolean }, GeminiConnectorSuggestion>(
        findGeminiConnectorSuggestion.toString(), { connectorName: normalizedName, route, recheck }, owner, recheck ? undefined : "input",
      );
      if (expectedPoint && current.point && (current.point.x !== expectedPoint.x || current.point.y !== expectedPoint.y)) {
        current = { ...current, reasonClass: "point_changed" };
      }
      const fields = evidence(current);
      const signature = JSON.stringify(fields);
      if (signature !== lastEvidence) {
        lastEvidence = signature;
        geminiDiagnostic("web_connector_suggestion_observed", {
          ...fields, phase: recheck ? "recheck" : "observe",
        });
      }
      suggestion = current;
      observations++;
      return current;
    };
    try {
      for (;;) {
        owner.throwIfAborted();
        const revision = await page.mutationRevision(owner);
        await settleHistoryAnimations(page, owner);
        verifyMention(await readComposer(owner));
        await readSuggestion();
        if (suggestion.count > 1) break;
        if (suggestion.count === 1 && suggestion.point) {
          const point = suggestion.point;
          try {
            await page.pointerClick(point, owner, async () => {
              if (!typedMention(await readComposer(owner))) return false;
              const now = await readSuggestion(point);
              return now.count === 1 && now.point?.x === point.x && now.point.y === point.y;
            });
            geminiDiagnostic("web_connector_suggestion_selected", { suggestion_count: 1 });
            return;
          } catch (error) {
            if (!(error instanceof BrowserPointerTargetChangedError)) throw error;
            verifyMention(await readComposer(owner));
            continue;
          }
        }
        await waitForDomMutationOrRecheck(page, revision, owner);
      }
    } catch (error) {
      if (signal?.aborted || !deadline.aborted) throw error;
    }
    if (deadline.aborted) {
      const reason = suggestion.reasonClass ?? "missing";
      geminiDiagnostic("web_connector_suggestion_timeout", { ...evidence(suggestion), target_count: suggestion.count,
        observation_count: observations, reason_class: reason });
      if (reason === "missing" && !suggestion.hiddenCount) {
        throw targetMismatch(`Connector "${normalizedName}" was not found in the Gemini web connector list. Check the connector name or connect it in Gemini web (app-only Local connectors are not visible in Gemini web), or use --no-connector for a text-only answer. Nothing was sent.`);
      }
      throw new Error("Gemini connector suggestion could not be activated (" + reason + ")");
    } else {
      geminiDiagnostic("web_connector_suggestion_rejected", { ...evidence(suggestion), reason_class: "suggestion_ambiguous" });
      throw targetMismatch(`Connector "${normalizedName}" matched multiple suggestions in Gemini web and could not be uniquely selected. Check the connector name in Gemini web. Nothing was sent.`);
    }
  };
  const waitForChip = async () => {
    boundary = "chip";
    const deadline = AbortSignal.timeout(GEMINI_UI_SELECTION_TIMEOUT_MS);
    const owner = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let unchanged = true;
    try {
      for (;;) {
        const revision = await page.mutationRevision(owner);
        const current = await readComposer(owner);
        unchanged &&= exactMention(current);
        if ((current.selectedConnectors.length && !(initiallyStyled && styledMention(current))) || current.url !== route) return { current, unchanged };
        await waitForDomMutationOrRecheck(page, revision, owner);
      }
    } catch (error) {
      if (signal?.aborted || !deadline.aborted) throw error;
      const current = await readComposer();
      return { current, unchanged: unchanged && exactMention(current) };
    }
  };
  await clickSuggestion();
  const first = await waitForChip();
  composer = first.current;
  if (first.unchanged && !initiallyStyled) {
    // The first activation did not consume our exact mention. Re-find once,
    // never repeat if any chip, changed text, or another route was observed,
    // including the ambiguous styled query before the first activation.
    geminiDiagnostic("web_connector_suggestion_retry", { reason_class: "mention_unchanged" });
    await clickSuggestion();
    composer = (await waitForChip()).current;
  }
  geminiDiagnostic("web_connector_chip_observed", { connector_count: composer.selectedConnectors.length,
    composer_count: composer.count });
  const selected = composer.selectedConnectors[0];
  if (composer.url !== route || composer.count !== 1 || (initiallyStyled && styledMention(composer))
    || composer.selectedConnectors.length !== 1 || !selected
    || connectorKey(selected) !== connectorKey(normalizedName)) {
    geminiDiagnostic("web_connector_chip_rejected", { composer_count: composer.count,
      connector_count: composer.selectedConnectors.length, reason_class: "chip_unverified" });
    throw new Error("Gemini connector selection could not be verified");
  }
  geminiDiagnostic("web_connector_selection_verified", { phase: "new", connector_count: 1, duration_ms: Date.now() - started });
  return composer;
  } catch (error) {
    geminiDiagnostic("web_connector_selection_failed", { phase: boundary,
      reason_class: geminiFailureReason(error, boundary), duration_ms: Date.now() - started });
    throw error;
  }
}
