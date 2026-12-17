/** A presentation comparison, not a second source of author identity.
 * Preserve every non-formatting character. In particular, a clipped prefix,
 * a changed word, or a changed link destination must never match the prompt.
 * The exact payload digest is always preferred over this lossy projection.
 */
export function comparableAuthorText(value: string): string {
  const saved: string[] = [];
  const protect = (text: string): string => {
    const index = saved.push(text) - 1;
    return `\u0000${index}\u0000`;
  };
  // The DOM reader marks code nodes. Preserve their punctuation as literal
  // content, just as fenced and inline code in the submitted Markdown.
  const source = value.normalize("NFC").replace(/\r\n?/g, "\n")
    .replace(/\u001e([^\u001f]*)\u001f/g, (_all, code: string) => protect(code));
  let fence: { character: string; length: number } | undefined;
  const lines = source.split("\n").map(line => {
    const marker = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1]![0] === fence.character && marker[1]!.length >= fence.length
        && line.slice(marker[0].length).trim() === "") {
        fence = undefined;
        return "";
      }
      return protect(line);
    }
    if (marker) {
      fence = { character: marker[1]![0]!, length: marker[1]!.length };
      return "";
    }
    return line
      .replace(/(?<!\\)(`+)([^`\n]+?)\1/g, (_all, _ticks: string, code: string) => protect(code))
      .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d{1,9}[.)][ \t]+)/, "")
      // Keep destinations: two different links with one label must not match.
      .replace(/\[([^\]\n]+)\]\(([^\s)]+)\)/g, "$1 $2")
      .replace(/(?<![\\\p{L}\p{N}])(\*\*|~~)([^\n]+?)\1/gu, "$2")
      .replace(/(?<![\\\p{L}\p{N}])__([^\n]+?)__/gu, "$1")
      .replace(/(?<![\\\p{L}\p{N}])\*([^*\n]+?)\*/gu, "$1")
      .replace(/(?<![\\\p{L}\p{N}])_([^_\n]+?)_(?![\p{L}\p{N}])/gu, "$1")
      .replace(/\\([\\`*_{}\[\]()#+\-.!>])/g, "$1");
  });
  return lines.join("\n").replace(/\u0000(\d+)\u0000/g, (_all, index: string) => saved[Number(index)] ?? "")
    .replace(/\s+/gu, " ").trim();
}

/** Unlike the Markdown projection, this removes no authored punctuation. */
export function spacedAuthorText(value: string): string {
  return value.normalize("NFC").replace(/\r\n?/g, "\n").replace(/\s+/gu, " ").trim();
}

/** Connector display bodies may differ only in spacing, invisible formatting and
 * the leading mention marker. Never remove any other authored character. */
export function compactConnectorText(value: string): string {
  return value.normalize("NFC").replace(/[\s\p{Cf}]/gu, "");
}

export function connectorAuthorText(value: string): string {
  return compactConnectorText(value).replace(/^@/, "");
}
