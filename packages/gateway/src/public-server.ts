import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import {
  diagnosticFailureFields,
  diagnosticFingerprint,
  emitDiagnosticEvent,
  PRODUCT_BRAND,
  PRODUCT_IDENTIFIERS,
  traceDiagnosticToolCall,
  type DiagnosticFailureClass,
} from "@tela/core";
import { chatCapabilityAnnotations, isStandardChatToolCapability, LocalChatPermissionError, type LocalChatPermissionMode, type ChatCapabilityContract } from "@tela/service-protocol";
import { standardChatToolDescription } from "./standard-chat-tool-presentation";
import {
  CHATGPT_TELA_REVIEW_RESOURCE_MIME_TYPE,
  CHATGPT_TELA_REVIEW_RESOURCE_URI,
  CHATGPT_TELA_REVIEW_WIDGET_HTML,
} from "./review-widget";

export interface PublicChatBackend {
  inventory(query?: string): readonly ChatCapabilityContract[] | Promise<readonly ChatCapabilityContract[]>;
  resolveCapability?(capability: string): Promise<ChatCapabilityContract | undefined>;
  call(capability: string, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown>;
}

/** Avoid the installed host's observed normalization of the outer content key. */
export function chatCapabilityMcpText(capability: string, value: unknown): string {
  if (capability === "read" && value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Object.hasOwn(record, "content") && typeof record.content === "string") {
      const { content, ...metadata } = record;
      return JSON.stringify({ ...metadata, fileText: content });
    }
  }
  return jsonText(value);
}

function jsonText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

const validChatContract = (contract: ChatCapabilityContract) =>
  contract.semantics?.authority === "chat_service" && isStandardChatToolCapability(contract.capability);

type PublicMcpInput = {
  readonly chat: PublicChatBackend;
  readonly transport: "local" | "remote";
  readonly title?: string;
  readonly localPermissionMode?: LocalChatPermissionMode;
  readonly oauthScope?: string;
};

const STANDARD_CHAT_INSTRUCTIONS = "Use Tela MCP tools (load deferred tools before falling back to a host sandbox shell) to work in approved local folders and run host OS-user system/dev CLI (like Xcode/xcrun on macOS, subject to OS/TCC) on this server's machine. When both Tela Local and Tela Remote target the same machine, prefer Tela Local; use Tela Remote for another machine or cloud/web hosts. Open an approved workspace and reuse its workspace_id. Follow returned/scoped instructions. Batch independent bounded reads. Commands run in the workspace cwd with the Chat service's OS-user permissions. Obtain consent for writes or execution. Commands yield after up to 45s while continuing; tool calls are limited, so wait with max yield_time_ms/wait_ms instead of polling: ioAvailable=false means stdin is closed, not that output is unreadable. Use write_stdin (same workspace_id and session_id, omit chars) to read incremental or retained output without re-running, or process_status (optional wait_ms, include_output=true once finished if supported) before retrying uncertain commands. If no tools are listed, no folder is approved on this device yet: ask its owner to run tela chat allow-root --path <folder>, then tela chat apply-roots.";

export function chatCapabilityMcpErrorText(error: unknown): string {
  return error instanceof LocalChatPermissionError ? JSON.stringify(error.toJSON())
    : error instanceof Error ? error.message : String(error);
}

export function createPublicMcpServer(input: PublicMcpInput): McpServer {
  const server = new McpServer({
    name: input.transport === "local" ? PRODUCT_IDENTIFIERS.localMcp : PRODUCT_IDENTIFIERS.remoteMcp,
    title: input.title ?? (input.transport === "local" ? PRODUCT_BRAND.localMcp : PRODUCT_BRAND.remoteMcp),
    version: "1.0.0",
  }, {
    capabilities: { tools: { listChanged: false } },
    instructions: STANDARD_CHAT_INSTRUCTIONS + (input.localPermissionMode && input.localPermissionMode !== "full"
      ? " Local permission: " + input.localPermissionMode + ". Restricted effects are refused by Chat." : ""),
  });

  const authMetadata = input.oauthScope ? { securitySchemes: [{ type: "oauth2", scopes: [input.oauthScope] }] } : undefined;
  // The review resource is only useful on connections that can call show_changes.
  if (!input.localPermissionMode || input.localPermissionMode === "full") {
    server.registerResource("tela-chat-review", CHATGPT_TELA_REVIEW_RESOURCE_URI, {
      title: "Tela Chat review",
      description: "Card for reviewing workspace changes.",
      mimeType: CHATGPT_TELA_REVIEW_RESOURCE_MIME_TYPE,
    }, async () => ({ contents: [{
      uri: CHATGPT_TELA_REVIEW_RESOURCE_URI,
      mimeType: CHATGPT_TELA_REVIEW_RESOURCE_MIME_TYPE,
      text: CHATGPT_TELA_REVIEW_WIDGET_HTML,
      _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } },
    }] }));
  }

  async function invokeChatCapability(capability: string, args: Readonly<Record<string, unknown>>, extra?: unknown): Promise<CallToolResult> {
    const signal = (extra as { readonly signal?: AbortSignal } | undefined)?.signal;
    const result = await input.chat.call(capability, args, signal);
    return {
      content: [{ type: "text", text: chatCapabilityMcpText(capability, result) }],
      ...(capability === "show_changes" ? { _meta: { ui: { resourceUri: CHATGPT_TELA_REVIEW_RESOURCE_URI } } } : {}),
    };
  }

  const validator = new AjvJsonSchemaValidator();
  const getInputValidator = (schema: Parameters<AjvJsonSchemaValidator["getValidator"]>[0]) =>
    validator.getValidator<Readonly<Record<string, unknown>>>(schema);
  const direct = new Map<string, {
    contract: ChatCapabilityContract;
    schemaKey: string;
    validate?: ReturnType<typeof getInputValidator>;
  }>();
  const remember = (contract: ChatCapabilityContract) => {
    const name = contract.capability, schemaKey = JSON.stringify(contract.inputSchema);
    const previous = direct.get(name);
    const entry = { contract, schemaKey, ...(previous?.schemaKey === schemaKey && previous.validate ? { validate: previous.validate } : {}) };
    direct.set(name, entry);
    return entry;
  };
  const describe = (contract: ChatCapabilityContract): Tool => {
    return { name: contract.capability,
      description: standardChatToolDescription(contract.capability, contract.description),
      inputSchema: contract.inputSchema as Tool["inputSchema"],
      execution: { taskSupport: "forbidden" },
      ...((authMetadata || contract.capability === "show_changes") ? { _meta: { ...authMetadata,
          ...(contract.capability === "show_changes" ? { ui: { resourceUri: CHATGPT_TELA_REVIEW_RESOURCE_URI } } : {}) } } : {}),
      annotations: chatCapabilityAnnotations(contract.capability, contract.semantics) };
  };
  server.server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const catalog = (await input.chat.inventory()).filter(validChatContract);
      const names = new Set(catalog.map(contract => contract.capability));
      for (const name of direct.keys()) if (!names.has(name)) direct.delete(name);
      for (const contract of catalog) remember(contract);
      return { tools: catalog.map(describe) };
    } catch {
      direct.clear();
      return { tools: [] };
    }
  });
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const { name, arguments: args = {} } = request.params;
    let dispatched = false;
    let preDispatchPhase: "validation" | "capability_lookup" = "validation";
    let preDispatchReason: DiagnosticFailureClass | undefined;
    try {
      if (request.params.task) {
        preDispatchReason = "input_rejected";
        throw Error("Chat tools do not support MCP task augmentation");
      }
      const capability = name;
      if (!isStandardChatToolCapability(capability)) {
        preDispatchReason = "input_rejected";
        throw Error("Unknown Chat tool");
      }
      const refresh = async () => {
        preDispatchPhase = "capability_lookup";
        // Clients can retain a discovered name across reconnects. Resolve
        // that exact schema on demand, never an arbitrary backend method.
        const contract = input.chat.resolveCapability ? await input.chat.resolveCapability(capability)
          : (await input.chat.inventory(capability)).find(candidate => candidate.capability === capability);
        if (!contract || !validChatContract(contract)) {
          direct.delete(name);
          preDispatchReason = "unavailable";
          throw Error("Chat capability is unavailable; refresh tools/list");
        }
        return remember(contract);
      };
      const validate = (entry: NonNullable<ReturnType<typeof direct.get>>) => {
        preDispatchPhase = "validation";
        entry.validate ??= getInputValidator(entry.contract.inputSchema as Parameters<typeof getInputValidator>[0]);
        return entry.validate(args);
      };
      const cached = direct.get(name);
      let entry = cached ?? await refresh();
      let parsed = validate(entry);
      if (!parsed.valid && cached) {
        // A running service may have been upgraded since tools/list. Refresh
        // once before rejecting stale-schema input. No capability has been
        // dispatched yet; never retry a backend operation on failure.
        entry = await refresh();
        parsed = validate(entry);
      }
      if (!parsed.valid) {
        preDispatchReason = "input_rejected";
        throw Error(parsed.errorMessage);
      }
      // The owning Chat service rechecks authorization on each dispatch.
      dispatched = true;
      return await traceDiagnosticToolCall(name, parsed.data, extra,
        () => invokeChatCapability(capability, parsed.data, extra));
    } catch (error) {
      if (!dispatched) {
        const requestId = (extra as { readonly requestId?: string | number } | undefined)?.requestId;
        const failure = preDispatchReason
          ? { reason_class: preDispatchReason }
          : error instanceof LocalChatPermissionError
            ? { reason_class: "permission_rejected" as const }
            : diagnosticFailureFields(error);
        emitDiagnosticEvent("chatgpt_tela_mcp", "tool_pre_dispatch_rejected", {
          phase: preDispatchPhase,
          ...failure,
          ...(requestId !== undefined ? { rpc_fingerprint: diagnosticFingerprint(String(requestId)) } : {}),
        });
      }
      return { isError: true, content: [{ type: "text", text: chatCapabilityMcpErrorText(error) }] };
    }
  });

  return server;
}
