/** Adapter-local author payload, independent of visibility, truncation and action labels.
 * Unknown structures supply no proof; they never fall back to the whole bubble's display text.
 */
export function readAuthorPayload(bubble: HTMLElement): { value?: string; candidates?: string[]; presentationTexts?: string[]; richPresentation?: true; reason: string; rootCount: number; nestedRoots?: boolean; equivalentRoots?: boolean; outerLength?: number; innerLength?: number } {
  const searchRoots = Array.from(bubble.querySelectorAll<HTMLElement>('[data-search-result-target]'));
  // Some hydrated renderers use a dedicated user Markdown body instead of a
  // search target. A whole role/bubble is never treated as author text: it can
  // also contain Copy, Edit, disclosures and connector UI.
  const markdownRoots = searchRoots.length ? [] : Array.from(bubble.querySelectorAll<HTMLElement>('[data-markdown-text-style="user-message"]'));
  const roots = searchRoots.length ? searchRoots : markdownRoots;
  const structure: { rootCount: number; nestedRoots?: boolean; equivalentRoots?: boolean; outerLength?: number; innerLength?: number } = {
    rootCount: Math.min(roots.length, 65),
  };
  if (!roots.length) return { reason: 'author_root_missing', ...structure, nestedRoots: false };
  if (roots.length > 64) return { reason: 'ambiguous_author_root', ...structure };
  let outer = roots[0]!, inner = outer;
  if (roots.length > 1) {
    structure.nestedRoots = roots.some(root => roots.some(other => other !== root && other.contains(root)));
    const outermost = roots.filter(root => !roots.some(other => other !== root && other.contains(root)));
    const innermost = roots.filter(root => !roots.some(other => other !== root && root.contains(other)));
    // One containment chain only. Separate or branching candidates remain ambiguous,
    // even when their displayed text happens to match.
    if (outermost.length !== 1 || innermost.length !== 1) return { reason: 'ambiguous_author_root', ...structure };
    outer = outermost[0]!; inner = innermost[0]!;
  }
  const readRoot = (root: HTMLElement): { literal?: string; rendered?: string; rich?: boolean } => {
    // A selected connector is a product-owned composer chip, not part of the
    // author prompt. The composer readback already excludes the same chip.
    const chips = new Set(Array.from(root.querySelectorAll?.('[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][app-mention-display-name][contenteditable="false"]') ?? []));
    const nodes = root.childNodes;
    if ((!nodes || !nodes.length) && chips.size) return {};
    if (!nodes?.length) return { literal: root.textContent ?? '' };
    let leadingChip = false, beforeText = true, rich = false;
    const walk = (node: Node, styled: boolean): string => {
      if (chips.has(node as Element)) {
        if (beforeText) leadingChip = true;
        return '';
      }
      if (node.nodeType === 3) {
        const value = node.textContent ?? '';
        if (value.length) beforeText = false;
        return value;
      }
      if (!(node instanceof HTMLElement)) return '';
      if (styled && /^(P|H[1-6]|LI|UL|OL|STRONG|B|EM|I|CODE|PRE|BLOCKQUOTE|A|BR)$/.test(node.tagName)) rich = true;
      if (node.tagName === 'BR') return styled ? '\n' : '';
      const children = Array.from(node.childNodes);
      const value = children.length ? children.map(child => walk(child, styled)).join('') : (node.textContent ?? '');
      if (!children.length && value.length) beforeText = false;
      if (!styled) return value;
      if (node.tagName === 'A') {
        const href = node.getAttribute('href');
        return href && !value.includes(href) ? value + ' ' + href : value;
      }
      if (node.tagName === 'CODE' || node.tagName === 'PRE' && !node.querySelector('code'))
        return '\u001e' + value + '\u001f';
      return /^(P|DIV|LI|H[1-6]|PRE|BLOCKQUOTE|UL|OL)$/.test(node.tagName) ? '\n' + value + '\n' : value;
    };
    const literal = Array.from(nodes).map(node => walk(node, false)).join('');
    const trimmed = leadingChip && /^[ \u00a0]/.test(literal) ? literal.slice(1) : literal;
    beforeText = true;
    const rendered = Array.from(nodes).map(node => walk(node, true)).join('');
    const renderedTrimmed = leadingChip && /^[ \u00a0]/.test(rendered) ? rendered.slice(1) : rendered;
    return { literal: trimmed, ...(rich ? { rendered: renderedTrimmed, rich: true } : {}) };
  };
  const outerRead = readRoot(outer);
  if (outerRead.literal === undefined) return { reason: 'ambiguous_author_root', ...structure };
  const value = outerRead.literal.replace(/\r\n?/g, '\n');
  structure.outerLength = value.length;
  if (value.length > 1_048_576) return { reason: 'author_payload_budget', ...structure };
  if (outer !== inner) {
    // For a DOM containment chain, equal endpoints prove that no intermediate
    // wrapper adds author text. Read only two payloads, never one per wrapper.
    const innerRead = readRoot(inner);
    if (innerRead.literal === undefined) return { reason: 'ambiguous_author_root', ...structure };
    const innerValue = innerRead.literal.replace(/\r\n?/g, '\n');
    structure.innerLength = innerValue.length;
    if (innerValue.length > 1_048_576) return { reason: 'author_payload_budget', ...structure };
    structure.equivalentRoots = value === innerValue;
    if (!structure.equivalentRoots) return { reason: 'ambiguous_author_root', ...structure,
      outerLength: value.length, innerLength: innerValue.length,
      // Alternatives, not author proof. Only an exact expected payload plus causal
      // logical identity may resolve these downstream; never pick an endpoint here.
      candidates: [value, innerValue],
      presentationTexts: [outerRead.rendered ?? value, innerRead.rendered ?? innerValue],
      ...((outerRead.rich || innerRead.rich) ? { richPresentation: true } : {}) };
  }
  if (!value.length) return { reason: 'author_payload_empty', ...structure };
  return { value, reason: 'author_payload', ...structure,
    ...(outerRead.rendered !== undefined ? { presentationTexts: [outerRead.rendered], richPresentation: true } : {}) };
}
