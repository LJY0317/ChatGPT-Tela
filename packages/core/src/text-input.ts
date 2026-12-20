import { readFileSync, statSync } from "node:fs";

/** Strip a leading UTF-8 BOM and normalize CRLF/CR line endings to LF. */
export function normalizeUtf8Text(raw: string): string {
  return raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

export type TextFileReadResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "not_regular_file" | "read_failed" | "empty"; readonly detail?: string };

/** Read a regular UTF-8 text file with BOM removal and CRLF->LF normalization. */
export function readUtf8TextFile(filePath: string): TextFileReadResult {
  let raw: string;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return { ok: false, reason: "not_regular_file" };
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    return { ok: false, reason: "read_failed", detail: error instanceof Error ? error.message : String(error) };
  }
  const text = normalizeUtf8Text(raw);
  if (!text.trim()) return { ok: false, reason: "empty" };
  return { ok: true, text };
}
