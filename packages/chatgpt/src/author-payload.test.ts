import { expect, test } from "bun:test";
import { readAuthorPayload } from "./author-payload";
import { comparableAuthorText, spacedAuthorText } from "./author-comparison";

function bubble(roots: object[]) {
  return { querySelectorAll: () => roots } as unknown as HTMLElement;
}
function chain(texts: string[]) {
  const roots = texts.map(textContent => ({ textContent, querySelector: () => null, contains: (_node: unknown): boolean => false }));
  roots.forEach((root, index) => { root.contains = node => roots.indexOf(node as typeof root) > index; });
  return roots;
}

test("one equivalent containment chain is the same author payload regardless of candidate order", () => {
  for (const count of [2, 3, 64]) {
    const roots = chain(Array(count).fill("한글 😀\r\nexact author text"));
    for (const ordered of [roots, [...roots].reverse()]) {
      expect(readAuthorPayload(bubble(ordered))).toEqual({ value: "한글 😀\nexact author text", reason: "author_payload",
        rootCount: count, nestedRoots: true, equivalentRoots: true, outerLength: 23, innerLength: 23 });
    }
  }
});

test("different nested text, sibling duplicates and branching roots cannot supply author proof", () => {
  for (const texts of [["prefix request", "request"], ["request suffix", "request"], [" request", "request"], ["Ａ", "A"]]) {
    expect(readAuthorPayload(bubble(chain(texts)))).toMatchObject({ reason: "ambiguous_author_root", rootCount: 2,
      nestedRoots: true, equivalentRoots: false });
  }
  const candidate = () => ({ get textContent(): string { throw Error("must not read separate candidates"); }, contains: () => false });
  const child = candidate(), second = candidate();
  expect(readAuthorPayload(bubble([child, second]))).toMatchObject({ reason: "ambiguous_author_root", rootCount: 2, nestedRoots: false });
  const parent = { get textContent(): string { throw Error("must not read branches"); }, contains: (node: unknown) => node === child || node === second };
  expect(readAuthorPayload(bubble([parent, child, second]))).toEqual({ reason: "ambiguous_author_root", rootCount: 3, nestedRoots: true });
});

test("single, empty, oversized and missing author payloads preserve their bounds", () => {
  expect(readAuthorPayload(bubble([]))).toEqual({ reason: "author_root_missing", rootCount: 0, nestedRoots: false });
  expect(readAuthorPayload(bubble(chain(["text"])))).toEqual({ value: "text", reason: "author_payload", rootCount: 1, outerLength: 4 });
  expect(readAuthorPayload(bubble(chain(["", ""])))).toMatchObject({ reason: "author_payload_empty" });
  expect(readAuthorPayload(bubble(chain(["x".repeat(1_048_577), "text"])))).toMatchObject({ reason: "author_payload_budget" });
});

test("nested proof reads only two endpoint payloads; oversized candidate sets inspect neither structure nor text", () => {
  const roots = chain(Array(64).fill("same payload")); let reads = 0;
  roots.forEach((root, index) => Object.defineProperty(root, "textContent", { get() {
    reads++; if (index !== 0 && index !== roots.length - 1) throw Error("must not materialize each nested payload");
    return "same payload";
  } }));
  expect(readAuthorPayload(bubble(roots)).value).toBe("same payload"); expect(reads).toBe(2);
  const many = Array.from({ length: 1000 }, () => ({
    get textContent() { throw Error("must not read ambiguous payload"); },
    contains() { throw Error("must not inspect unbounded pairs"); },
  }));
  expect(readAuthorPayload(bubble(many))).toEqual({ reason: "ambiguous_author_root", rootCount: 65 });
});

test("Markdown rendering preserves inline and fenced code, URLs, and literal identifiers in author comparison", () => {
  const original = "## 작업\n- **코드**와 `a_b`\n```ts\n- **이 부분**\n```\n[설명](https://example.com/a_b)";
  const rendered = "작업\n코드와 \u001ea_b\u001f\n\u001e- **이 부분**\u001f\n설명 https://example.com/a_b";
  expect(comparableAuthorText(original)).toBe(comparableAuthorText(rendered));
  expect(comparableAuthorText("[설명](https://example.com/one)"))
    .not.toBe(comparableAuthorText("[설명](https://example.com/two)"));
  expect(comparableAuthorText("foo_bar_baz")).not.toBe(comparableAuthorText("foobarbaz"));
  expect(spacedAuthorText("A  B\n C")).toBe(spacedAuthorText("A B C"));
  expect(spacedAuthorText("A  B C")).not.toBe(spacedAuthorText("A X C"));
});
