import type { OnCompletedListenerDetails, OnErrorOccurredListenerDetails, WebRequest } from "electron";
import { diagnosticContext, diagnosticFingerprint, emitDiagnosticEvent, withDiagnosticContext } from "@tela/core";

type Origin = ReturnType<typeof diagnosticContext>;
type Owner = { readonly webContentsId: number | undefined; readonly origin: Origin };
type Observation = OnCompletedListenerDetails | OnErrorOccurredListenerDetails;
type RequestEvents = Pick<WebRequest, "onCompleted" | "onErrorOccurred">;
// Electron permits one listener per webRequest event. Share it across the owned
// partition's surfaces, and detach when its last lease is released.
const sessions = new WeakMap<RequestEvents, { readonly owners: Map<symbol, Owner> }>();

export function retainRendererNetworkDiagnostics(
  session: { readonly webRequest?: RequestEvents } | undefined,
  owner: Owner,
): () => void {
  const request = session?.webRequest;
  if (!request) return () => {};
  let current = sessions.get(request);
  const first = !current;
  if (!current) { current = { owners: new Map() }; sessions.set(request, current); }
  const entry = current;
  const key = Symbol();
  entry.owners.set(key, owner);
  const observe = (phase: "completed" | "failed", details: Observation) => {
    try {
      if (details.resourceType !== "xhr" && details.resourceType !== "webSocket") return;
      const httpStatus = "statusCode" in details ? details.statusCode : undefined;
      // Electron completion details can carry an empty or undefined error field.
      // The actual callback, rather than that field's presence, identifies the transport outcome.
      const requestFailed = phase === "failed";
      if (phase === "completed" && httpStatus !== undefined && httpStatus < 400) return;
      const url = new URL(details.url);
      const originClass = url.hostname === "gemini.google.com" ? "gemini"
        : url.hostname === "aistudio.google.com" ? "ai_studio"
          : url.hostname === "accounts.google.com" ? "google_accounts"
            : url.hostname === "googleapis.com" || url.hostname.endsWith(".googleapis.com") ? "google_api" : "other";
      const target = details.webContentsId === undefined ? undefined : [...entry.owners.values()]
        .find(item => item.webContentsId === details.webContentsId);
      // Standard response metadata distinguishes a stream from unrelated API traffic.
      // Never read request headers, bodies, cookies, or other response header values.
      const headers = "responseHeaders" in details ? details.responseHeaders : undefined;
      const mimeKey = headers && Object.keys(headers).find(key => key.toLowerCase() === "content-type");
      const mime = mimeKey ? headers![mimeKey]?.[0]?.split(";", 1)[0]?.trim().toLowerCase() : undefined;
      const responseClass = mime === "text/event-stream" ? "event_stream"
        : mime === "application/json" || mime?.endsWith("+json") ? "json" : mime ? "other" : "unknown";
      // This is an observed transport role, not a claim about provider semantics.
      const requestRole = details.method === "POST" && responseClass === "event_stream" ? "stream_candidate"
        : details.method !== "POST" ? "auxiliary_candidate" : "unresolved_post";
      const context = target?.origin ?? owner.origin;
      // A persistent surface can outlive its creating Native turn. Correlate the
      // renderer and time, never attribute later requests to that original turn.
      const rendererContext = Object.fromEntries(Object.entries(context).filter(([key]) =>
        ["profile_fingerprint", "partition_fingerprint", "storage_fingerprint"].includes(key)
        || ((key === "surface_fingerprint" || key === "lease_fingerprint") && !!target)));
      withDiagnosticContext(rendererContext, () => {
        emitDiagnosticEvent("chatgpt_tela_browser", requestFailed || httpStatus === undefined ? "renderer_request_failed" : "renderer_http_failed", {
          network_request_fingerprint: diagnosticFingerprint(JSON.stringify([details.webContentsId ?? null, details.id])),
          domain_class: originClass, origin_fingerprint: diagnosticFingerprint(url.origin),
          route_fingerprint: diagnosticFingerprint(url.pathname),
          resource_class: details.resourceType.toLowerCase(),
          method_class: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(details.method) ? details.method.toLowerCase() : "other",
          surface_correlated: !!target,
          browser_response: responseClass,
          request_role: requestRole,
          network_timestamp_ms: Math.round(details.timestamp),
          ...(requestFailed ? { failure_class: "error" in details && typeof details.error === "string" && /^net::ERR_[A-Z0-9_]+$/.test(details.error) ? details.error.slice(5).toLowerCase() : "unclassified" } : {}),
          ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
          ...("fromCache" in details ? { from_cache: details.fromCache } : {}),
        });
      }, false);
    } catch { /* Passive diagnostics cannot change a browser request or its outcome. */ }
  };
  if (first) {
    try {
      request.onErrorOccurred(details => observe("failed", details));
      request.onCompleted(details => observe("completed", details));
    } catch {
      entry.owners.delete(key); sessions.delete(request);
      try { request.onErrorOccurred(null); request.onCompleted(null); } catch { /* Diagnostic teardown only. */ }
      return () => {};
    }
  }
  return () => {
    if (!entry.owners.delete(key) || entry.owners.size) return;
    sessions.delete(request);
    try { request.onErrorOccurred(null); request.onCompleted(null); } catch { /* Diagnostic teardown only. */ }
  };
}
