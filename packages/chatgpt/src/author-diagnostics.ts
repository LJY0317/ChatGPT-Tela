import { compactConnectorText, connectorAuthorText } from "./author-comparison";

export interface AuthorBodyDiagnostic {
  readonly author_first_kind: "at" | "letter" | "digit" | "space" | "format" | "other";
  readonly author_space_count: number;
  readonly author_format_count: number;
  readonly author_body_length: number;
  readonly author_question_suffix?: boolean;
}

/** Diagnostic only. The caller supplies the locally archived expected author, never a DOM name. */
export function authorBodyDiagnostic(body: string, expected: string | undefined): AuthorBodyDiagnostic {
  const first = body.codePointAt(0);
  const char = first === undefined ? "" : String.fromCodePoint(first);
  const kind = char === "@" ? "at" : /\p{L}/u.test(char) ? "letter" : /\p{Nd}/u.test(char) ? "digit"
    : /\p{Cf}/u.test(char) ? "format" : /\s/u.test(char) ? "space" : "other";
  const suffix = expected === undefined ? undefined : compactConnectorText(expected);
  return {
    author_first_kind: kind,
    author_space_count: (body.match(/\s/gu) ?? []).length,
    author_format_count: (body.match(/\p{Cf}/gu) ?? []).length,
    author_body_length: body.length,
    ...(suffix !== undefined ? { author_question_suffix: connectorAuthorText(body).endsWith(suffix) } : {}),
  };
}

/** Renderer-local census of the latest user bubble; returns counts, never prose or DOM attributes. */
export function authorDiagnosticProbe(bubble: HTMLElement): Record<string, number | boolean> {
  const roots = Array.from(bubble.querySelectorAll<HTMLElement>('[data-search-result-target]'));
  const root = roots.length === 1 ? roots[0] : undefined;
  const nodes = Array.from(bubble.querySelectorAll('pre,code,[hidden],[aria-hidden="true"],[aria-expanded],input,textarea,[contenteditable]'));
  const sample = nodes.slice(0, 128);
  const count = (selector: string) => sample.filter(node => node.matches(selector)).length;
  const characters = (selector: string) => sample.filter(node => node.matches(selector))
    .reduce((sum, node) => sum + Math.min(1_048_576, node.textContent?.length ?? 0), 0);
  const style = root ? getComputedStyle(root) : undefined;
  return {
    author_probe_available: true,
    author_probe_truncated: nodes.length > sample.length,
    author_probe_nodes: sample.length,
    author_code_count: count('code'), author_pre_count: count('pre'),
    author_hidden_count: count('[hidden],[aria-hidden="true"]'),
    author_expanded_count: count('[aria-expanded="true"]'), author_collapsed_count: count('[aria-expanded="false"]'),
    author_editable_count: count('input,textarea,[contenteditable]:not([contenteditable="false"])'),
    author_code_characters: characters('code'), author_hidden_characters: characters('[hidden],[aria-hidden="true"]'),
    author_root_scroll_height: root?.scrollHeight ?? 0, author_root_client_height: root?.clientHeight ?? 0,
    author_root_clips: !!style && /^(hidden|clip|auto|scroll)$/.test(style.overflowY),
  };
}
