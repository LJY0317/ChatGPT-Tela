import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CHATGPT_TELA_REVIEW_RESOURCE_URI } from "./review-widget";

/** What the model reads. The review card gets the fuller copy, which hosts keep out of the conversation. */
const MODEL_PATCH_CHARS = 24_000;
const MODEL_LIST_ITEMS = 200;
const CARD_PATCH_CHARS = 1024 * 1024;

/** Bookkeeping that Chat keeps in its own records and no later call needs. */
const INTERNAL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  open_workspace: ["id", "kind", "device", "inode", "volume", "openedAt"],
  exec_command: ["workspaceId", "serverInstanceId", "updatedAt"],
  write_stdin: ["workspaceId", "serverInstanceId", "updatedAt"],
  process_status: ["workspaceId", "serverInstanceId", "updatedAt"],
};

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const jsonText = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value);

function clippedPatch(value: unknown, limit: number): Row {
  if (typeof value !== "string") return {};
  if (value.length <= limit) return { patch: value };
  const end = value.lastIndexOf("\n", limit);
  return { patch: value.slice(0, end > 0 ? end : limit), patchTruncated: true, patchChars: value.length };
}

function clippedList(value: unknown, field: string): Row {
  if (!Array.isArray(value)) return {};
  return { [field]: value.slice(0, MODEL_LIST_ITEMS), ...(value.length > MODEL_LIST_ITEMS ? { [`${field}Total`]: value.length } : {}) };
}

/** One bounded copy of the diff: the change since the last review, or the live one when there is no comparison. */
function modelReview(result: Row): Row {
  const delta = isRow(result.reviewDelta) ? result.reviewDelta : undefined;
  const compared = delta?.available === true;
  const statusLines = typeof result.status === "string" ? result.status.split("\n").filter(Boolean) : [];
  const patch = clippedPatch(compared ? delta.patch : result.patch, MODEL_PATCH_CHARS);
  return {
    head: result.head, summary: result.summary, ...clippedList(statusLines, "status"),
    reviewRef: result.reviewRef,
    ...(isRow(result.reviewCheckpoint) && result.reviewCheckpoint.available !== true ? { reviewCheckpoint: result.reviewCheckpoint } : {}),
    ...(compared ? {
      reviewDelta: { since: delta.since, summary: delta.summary, ...clippedList(delta.files, "files"), ...patch },
    } : { ...(delta ? { reviewDelta: delta } : {}), ...patch }),
    ...(patch.patchTruncated ? { nextAction: "The diff is cut. Run git diff for the paths you need with exec_command." } : {}),
    ...(result.instructionRevision === undefined ? {} : { instructionRevision: result.instructionRevision }),
  };
}

function cardReview(result: Row): Row {
  const delta = isRow(result.reviewDelta) ? result.reviewDelta : undefined;
  if (delta?.available !== true) return { ...result, ...clippedPatch(result.patch, CARD_PATCH_CHARS) };
  // The card shows the comparison only, so the live diff is left out.
  const { patch: _live, ...rest } = result;
  return { ...rest, reviewDelta: { ...delta, ...clippedPatch(delta.patch, CARD_PATCH_CHARS) } };
}

export function presentChatResult(capability: string, value: unknown): CallToolResult {
  if (!isRow(value)) return { content: [{ type: "text", text: jsonText(value) }] };
  if (capability === "show_changes") {
    return {
      content: [{ type: "text", text: jsonText(modelReview(value)) }],
      _meta: { ui: { resourceUri: CHATGPT_TELA_REVIEW_RESOURCE_URI }, "tela/review": cardReview(value) },
    };
  }
  if (capability === "read" && typeof value.imageBase64 === "string" && typeof value.mimeType === "string") {
    const { imageBase64, ...metadata } = value;
    return { content: [
      { type: "text", text: jsonText(metadata) },
      { type: "image", data: imageBase64, mimeType: value.mimeType },
    ] };
  }
  if (capability === "read" && typeof value.content === "string") {
    // An installed host was seen normalizing a top-level content key.
    const { content, ...metadata } = value;
    return { content: [{ type: "text", text: jsonText({ ...metadata, fileText: content }) }] };
  }
  const hidden = INTERNAL_FIELDS[capability];
  const visible = hidden ? Object.fromEntries(Object.entries(value).filter(([key]) => !hidden.includes(key))) : value;
  return { content: [{ type: "text", text: jsonText(visible) }] };
}
