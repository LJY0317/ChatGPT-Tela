import type { StructuralDiagnosticEvent } from "./diagnostic-store";

/** One scan of already-sanitized diagnostic-store events. MCP openai/session is
 * not proof of a Native turn or browser conversation's identity. */
export function inspectMcpSessionCalls(events: readonly StructuralDiagnosticEvent[]) {
  type Group = { received: StructuralDiagnosticEvent[]; emitted: StructuralDiagnosticEvent[];
    started: StructuralDiagnosticEvent[]; settled: StructuralDiagnosticEvent[]; failed: StructuralDiagnosticEvent[];
    inventory: StructuralDiagnosticEvent[] };
  const groups = () => ({ received: [], emitted: [], started: [], settled: [], failed: [], inventory: [] } as Group);
  const byConnection = new Map<string, Group>(), bySession = new Map<string, Group>(), byRequest = new Map<string, Group>();
  const httpByRequest = new Map<string, StructuralDiagnosticEvent[]>();
  const starts: StructuralDiagnosticEvent[] = [];
  const fp = (value: unknown) => typeof value === "string" && /^[a-f0-9]{24}$/.test(value) ? value : undefined;
  const safeNumber = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const safeString = (value: unknown) => typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : null;
  const projectChatHttp = (start: StructuralDiagnosticEvent, uniqueParent: boolean) => {
    const parentRequestFingerprint = fp(start.request_fingerprint);
    if (!parentRequestFingerprint) return Object.freeze({
      correlation: "parent_request_not_observed" as const, parentRequestFingerprint: null,
      capabilityCall: null, httpResponse: null, modelReceipt: "not_observed" as const,
    });
    if (!uniqueParent) return Object.freeze({
      correlation: "parent_request_ambiguous" as const, parentRequestFingerprint,
      capabilityCall: null, httpResponse: null, modelReceipt: "not_observed" as const,
    });
    const scope = fp(start.scope_fingerprint);
    const childRows = events.filter(row => row.event === "chatgpt_tela_chat"
      && ["capability_call_start", "capability_call_complete", "capability_call_failed"].includes(row.stage)
      && fp(row.parent_fingerprint) === parentRequestFingerprint && fp(row.scope_fingerprint) === scope);
    const childRequests = new Set(childRows.map(row => fp(row.request_fingerprint)).filter(Boolean));
    if (childRows.length === 0) return Object.freeze({
      correlation: "chat_http_not_observed" as const, parentRequestFingerprint,
      capabilityCall: null, httpResponse: null, modelReceipt: "not_observed" as const,
    });
    if (childRows.some(row => !fp(row.request_fingerprint)) || childRequests.size !== 1) return Object.freeze({
      correlation: "chat_request_ambiguous" as const, parentRequestFingerprint,
      capabilityCall: null, httpResponse: null, modelReceipt: "not_observed" as const,
    });

    const requestFingerprint = [...childRequests][0]!;
    const capabilityRows = childRows.filter(row => fp(row.request_fingerprint) === requestFingerprint);
    const capabilityStarts = capabilityRows.filter(row => row.stage === "capability_call_start");
    const capabilityCompletes = capabilityRows.filter(row => row.stage === "capability_call_complete");
    const capabilityFailures = capabilityRows.filter(row => row.stage === "capability_call_failed");
    const identityFields = ["capability_input_fingerprint", "workspace_fingerprint", "operation_fingerprint"] as const;
    const identityConsistent = identityFields.every(field =>
      new Set(capabilityRows.map(row => fp(row[field])).filter(Boolean)).size <= 1);
    const lifecycleConsistent = identityConsistent && capabilityStarts.length <= 1
      && capabilityCompletes.length <= 1 && capabilityFailures.length <= 1
      && !(capabilityCompletes.length && capabilityFailures.length);
    const capabilityTerminal = capabilityCompletes[0] ?? capabilityFailures[0];
    const capabilityState = !lifecycleConsistent ? "ambiguous" as const
      : capabilityStarts.length === 1 && capabilityCompletes.length === 1 ? "completed" as const
      : capabilityStarts.length === 1 && capabilityFailures.length === 1 ? "failed" as const
      : capabilityStarts.length === 1 ? "started_without_settlement_observed" as const
      : capabilityTerminal ? "terminal_without_start_observed" as const : "not_observed" as const;

    const httpRows = events.filter(row => row.event === "chatgpt_tela_http"
      && fp(row.request_fingerprint) === requestFingerprint
      && fp(row.parent_fingerprint) === parentRequestFingerprint && fp(row.scope_fingerprint) === scope);
    const responseFinished = httpRows.filter(row => row.stage === "http_response_finished");
    const transportClosed = httpRows.filter(row => row.stage === "http_transport_closed");
    const transportErrors = httpRows.filter(row => row.stage === "http_transport_error");
    const requestFailures = httpRows.filter(row => row.stage === "http_request_failed");
    const responseErrors = httpRows.filter(row => row.stage === "http_response_error");
    const terminalHttpCount = responseFinished.length + transportClosed.length + transportErrors.length + requestFailures.length;
    const httpConsistent = [responseFinished, transportClosed, transportErrors, requestFailures]
      .every(rows => rows.length <= 1) && terminalHttpCount <= 1;
    const httpTerminal = responseFinished[0] ?? transportClosed[0] ?? transportErrors[0] ?? requestFailures[0];
    const httpState = !httpConsistent ? "ambiguous" as const
      : responseFinished.length === 1 ? "response_finished" as const
      : transportClosed.length === 1 ? "closed_before_finish" as const
      : transportErrors.length === 1 ? "transport_error" as const
      : requestFailures.length === 1 ? "request_failed" as const : "not_observed" as const;
    const responseMetadata = httpTerminal ?? responseErrors.at(-1);
    const completed = capabilityCompletes[0];
    return Object.freeze({
      correlation: "unique_parent_request" as const,
      parentRequestFingerprint,
      capabilityCall: Object.freeze({
        state: capabilityState,
        requestFingerprint,
        inputFingerprint: fp(capabilityStarts[0]?.capability_input_fingerprint)
          ?? fp(capabilityTerminal?.capability_input_fingerprint) ?? null,
        workspaceFingerprint: fp(capabilityStarts[0]?.workspace_fingerprint)
          ?? fp(capabilityTerminal?.workspace_fingerprint) ?? null,
        operationFingerprint: fp(capabilityStarts[0]?.operation_fingerprint)
          ?? fp(capabilityTerminal?.operation_fingerprint) ?? null,
        startedAt: capabilityStarts[0]?.ts ?? null,
        settledAt: capabilityTerminal?.ts ?? null,
        reasonClass: safeString(capabilityTerminal?.reason_class),
        phase: safeString(capabilityTerminal?.phase),
        result: completed ? Object.freeze({
          kind: safeString(completed.result_kind), bytes: safeNumber(completed.result_bytes),
          present: typeof completed.result_present === "boolean" ? completed.result_present : null,
          empty: typeof completed.result_empty === "boolean" ? completed.result_empty : null,
          isError: typeof completed.result_is_error === "boolean" ? completed.result_is_error : null,
        }) : null,
      }),
      httpResponse: Object.freeze({
        state: httpState,
        requestFingerprint,
        at: httpTerminal?.ts ?? null,
        status: safeNumber(responseMetadata?.status),
        durationMs: safeNumber(responseMetadata?.duration_ms),
        socketWriteCount: safeNumber(responseMetadata?.socket_write_count),
        socketWriteBytes: safeNumber(responseMetadata?.socket_write_bytes),
        delivery: responseFinished[0]?.delivery === "socket_write_only" ? "socket_write_only" as const : null,
        reasonClass: safeString(httpTerminal?.reason_class),
      }),
      modelReceipt: "not_observed" as const,
    });
  };
  const projectGatewayHttp = (request: string) => {
    const terminals = (httpByRequest.get(request) ?? []).filter(row =>
      ["http_response_finished", "http_transport_closed", "http_transport_error", "http_request_failed"].includes(row.stage));
    const terminal = terminals.length === 1 ? terminals[0] : undefined;
    return Object.freeze({
      state: terminals.length > 1 ? "ambiguous" as const
        : terminal?.stage === "http_response_finished" ? "response_finished" as const
        : terminal?.stage === "http_transport_closed" ? "closed_before_finish" as const
        : terminal?.stage === "http_transport_error" ? "transport_error" as const
        : terminal?.stage === "http_request_failed" ? "request_failed" as const : "not_observed" as const,
      at: terminal?.ts ?? null, status: safeNumber(terminal?.status),
      socketWriteBytes: safeNumber(terminal?.socket_write_bytes),
      delivery: terminal?.stage === "http_response_finished" && terminal.delivery === "socket_write_only"
        ? "socket_write_only" as const : null,
      modelReceipt: "not_observed" as const,
    });
  };
  for (const row of events) {
    const request = fp(row.request_fingerprint);
    if (row.event === "chatgpt_tela_http" && request) {
      const rows = httpByRequest.get(request) ?? [];
      rows.push(row);
      httpByRequest.set(request, rows);
    }
    if (row.event !== "chatgpt_tela_mcp") continue;
    const connection = fp(row.connection_fingerprint), scope = fp(row.scope_fingerprint), rpc = fp(row.rpc_fingerprint);
    if (request) {
      const group = byRequest.get(request) ?? groups();
      byRequest.set(request, group);
      if (row.stage === "mcp_rpc_received") group.received.push(row);
      if (row.stage === "mcp_rpc_emitted") group.emitted.push(row);
      if (row.stage === "tool_started") group.started.push(row);
      if (row.stage === "tool_settled") group.settled.push(row);
      if (row.stage === "tool_failed" || row.stage === "tool_error") group.failed.push(row);
      if (row.stage === "mcp_chat_inventory_returned") group.inventory.push(row);
    }
    if (connection && rpc) {
      const key = connection + ":" + rpc, group = byConnection.get(key) ?? groups();
      byConnection.set(key, group);
      if (row.stage === "mcp_rpc_received") group.received.push(row);
      if (row.stage === "mcp_rpc_emitted") group.emitted.push(row);
    }
    if (!scope || !rpc) continue;
    const key = scope + ":" + rpc, group = bySession.get(key) ?? groups();
    bySession.set(key, group);
    if (row.stage === "mcp_rpc_received") {
      group.received.push(row);
      if (row.method_class === "tools_call") starts.push(row);
    }
    if (row.stage === "tool_started") group.started.push(row);
    if (row.stage === "tool_settled") group.settled.push(row);
    if (row.stage === "tool_failed" || row.stage === "tool_error") group.failed.push(row);
  }
  return starts.map(start => {
    const scope = fp(start.scope_fingerprint)!;
    const connection = fp(start.connection_fingerprint), rpc = fp(start.rpc_fingerprint)!;
    const transport = connection ? byConnection.get(connection + ":" + rpc) : undefined;
    const session = bySession.get(scope + ":" + rpc)!;
    // JSON-RPC IDs are connection-local and hosts can open a fresh session
    // for every tool invocation while retaining the same external scope.
    // Prefer the exact HTTP request fingerprint when its identities agree.
    // Older logs without callback request IDs may use the original unique
    // connection/scope fallback, but never borrow a conflicting receipt.
    const parentRequestFingerprint = fp(start.request_fingerprint);
    const request = parentRequestFingerprint ? byRequest.get(parentRequestFingerprint) : undefined;
    const requestCallbacks = request ? [...request.started, ...request.settled, ...request.failed, ...request.inventory] : [];
    const hasExactEvidence = !!request && (requestCallbacks.length > 0 || request.emitted.length > 0);
    const uniqueParentIdentity = request?.received.length === 1 && request.received[0] === start;
    const exact = hasExactEvidence && uniqueParentIdentity && !!connection
      && request!.started.length <= 1 && request!.settled.length <= 1 && request!.failed.length <= 1
      && request!.inventory.length <= 1 && request!.emitted.length <= 1
      && requestCallbacks.every(row => fp(row.scope_fingerprint) === scope && fp(row.rpc_fingerprint) === rpc)
      && request!.emitted.every(row => fp(row.connection_fingerprint) === connection && fp(row.rpc_fingerprint) === rpc);
    const legacyRows = [...session.started, ...session.settled, ...session.failed, ...(transport?.emitted ?? [])];
    const legacy = !hasExactEvidence && (!request || uniqueParentIdentity)
      && transport?.received.length === 1 && transport.received[0] === start
      && transport.emitted.length <= 1 && session.received.length === 1
      && session.received[0] === start && session.started.length <= 1
      && session.settled.length <= 1 && session.failed.length <= 1
      && legacyRows.every(row => !fp(row.request_fingerprint) || fp(row.request_fingerprint) === parentRequestFingerprint);
    const observed = exact ? request : legacy ? session : undefined;
    const emitted = exact ? request!.emitted[0] : legacy ? transport?.emitted[0] : undefined;
    const uniqueParent = !!observed && uniqueParentIdentity;
    const inventory = exact && start.kind === "chat_inventory" ? request!.inventory[0] : undefined;
    const count = safeNumber(inventory?.count);
    const queryEmpty = typeof inventory?.query_empty === "boolean" ? inventory.query_empty : null;
    return Object.freeze({
      at: start.ts, scopeFingerprint: scope, connectionFingerprint: connection ?? null, rpcFingerprint: rpc,
      correlation: exact ? "unique_request_rpc" as const : legacy ? "unique_connection_rpc" as const : "ambiguous_or_missing" as const,
      requestFingerprint: parentRequestFingerprint ?? null,
      kind: ["chat_call", "chat_inventory", "codex_call", "codex_inventory"].includes(String(start.kind))
        ? start.kind : "other",
      callback: observed ? (observed.failed.some(row => row.stage === "tool_failed") ? "threw"
        : observed.failed.some(row => row.stage === "tool_error") ? "returned_error"
        : observed.settled.length === 1 ? "settled"
        : observed.started.length === 1 ? "started_without_settlement_observed" : "not_observed") : "unattributed",
      callbackStartedAt: observed?.started[0]?.ts ?? null,
      callbackSettledAt: observed?.settled[0]?.ts ?? null,
      transport: emitted?.delivery === "transport_send_returned" ? "send_returned" : "not_observed",
      errorResult: emitted?.error_result ?? null,
      errorCode: typeof emitted?.error_code === "number" ? emitted.error_code : null,
      resultBytes: safeNumber(emitted?.result_bytes),
      ...(uniqueParent && parentRequestFingerprint ? { gatewayHttp: projectGatewayHttp(parentRequestFingerprint) } : {}),
      ...(inventory ? { inventory: Object.freeze({
        queryEmpty, queryWordCount: safeNumber(inventory.query_word_count), count,
        outcome: count === null || queryEmpty === null ? "unknown" as const
          : count > 0 ? "catalog_returned" as const : queryEmpty ? "empty_catalog" as const : "no_matches" as const,
      }) } : {}),
      ...(start.kind === "chat_call" ? { chatHttp: projectChatHttp(start, uniqueParent) } : {}),
      modelReceipt: "not_observed" as const,
      taskAttribution: "not_proven" as const,
    });
  });
}
