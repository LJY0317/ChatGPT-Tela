/** Discovery advice only. The owning service still authorizes every call. */
export interface ChatCapabilitySemantics {
  readonly version: 1;
  readonly authority: "chat_service";
  readonly effect: "read" | "service_state" | "workspace_write" | "arbitrary_execution";
  readonly scope: "approved_root" | "workspace" | "owned_process" | "service";
  readonly replay: "observe_again" | "inspect_before_repeat" | "same_operation_id";
  readonly verification: "bounded_result" | "workspace_diff" | "process_status" | "review_checkpoint";
  readonly maturity: "implemented";
}

/** Core direct MCP tool set shared by Local stdio and Remote OAuth direct views. */
export const STANDARD_CHAT_TOOL_CAPABILITIES = Object.freeze([
  "open_workspace",
  "list_directory",
  "search_text",
  "read",
  "read_many",
  "apply_patch",
  "exec_command",
  "write_stdin",
  "list_processes",
  "process_status",
  "show_changes",
] as const);

const standardChatToolSet = new Set<string>(STANDARD_CHAT_TOOL_CAPABILITIES);

export function isStandardChatToolCapability(capability: string): boolean {
  return standardChatToolSet.has(capability);
}

/** Standard MCP hints describe effects, not authorization. An optional
 * operation ID does not make every execution replay-safe. */
export function chatCapabilityAnnotations(capability: string, semantics?: ChatCapabilitySemantics) {
  const effect = semantics?.effect;
  const readOnly = effect === "read";
  const nonDestructive = effect === "service_state";
  const idempotent = readOnly || capability === "cancel_process";
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && !nonDestructive,
    idempotentHint: idempotent,
    openWorldHint: effect === "arbitrary_execution" && capability !== "cancel_process",
  };
}

export function parseChatCapabilitySemantics(value: unknown): ChatCapabilitySemantics {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid Chat capability semantics");
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || row.authority !== "chat_service" || row.maturity !== "implemented"
    || !["read", "service_state", "workspace_write", "arbitrary_execution"].includes(row.effect as string)
    || !["approved_root", "workspace", "owned_process", "service"].includes(row.scope as string)
    || !["observe_again", "inspect_before_repeat", "same_operation_id"].includes(row.replay as string)
    || !["bounded_result", "workspace_diff", "process_status", "review_checkpoint"].includes(row.verification as string)) {
    throw Error("Invalid Chat capability semantics");
  }
  // Strip unknown fields; discovery must not transport credentials or arbitrary metadata.
  return Object.freeze({ version: 1, authority: "chat_service", effect: row.effect,
    scope: row.scope, replay: row.replay, verification: row.verification,
    maturity: "implemented" }) as ChatCapabilitySemantics;
}
