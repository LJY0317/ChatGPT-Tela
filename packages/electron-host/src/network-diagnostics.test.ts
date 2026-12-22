import { expect, test } from "bun:test";
import { diagnosticFingerprint, observeDiagnosticEvents, withDiagnosticContext, type StructuralDiagnosticEvent } from "@tela/core";
import { retainRendererNetworkDiagnostics } from "./network-diagnostics";

test("shared renderer network observation records provider failures without URLs, credentials or stale Native ownership", () => {
  let failed: ((details: any) => void) | null = null;
  let completed: ((details: any) => void) | null = null;
  let registrations = 0;
  const session = { webRequest: {
    onErrorOccurred(listener: any) { failed = listener; if (listener) registrations++; },
    onCompleted(listener: any) { completed = listener; if (listener) registrations++; },
  } };
  const rows: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => rows.push(row));
  const profile = diagnosticFingerprint("test-profile");
  const first = retainRendererNetworkDiagnostics(session as any, { webContentsId: 1,
    origin: { profile_fingerprint: profile, surface_fingerprint: diagnosticFingerprint("first") } });
  const second = retainRendererNetworkDiagnostics(session as any, { webContentsId: 2,
    origin: { profile_fingerprint: profile, surface_fingerprint: diagnosticFingerprint("second"),
      lease_fingerprint: diagnosticFingerprint("second-lease"), request_fingerprint: diagnosticFingerprint("old-request") } });
  try {
    expect(registrations).toBe(2);
    const request = { id: 9, webContentsId: 2, url: "https://gemini.google.com/private-conversation?token=secret",
      method: "POST", resourceType: "xhr", fromCache: false, timestamp: 1000 };
    Object.defineProperties(request, {
      requestHeaders: { get(): never { throw Error("headers must not be read"); } },
    });
    const headers = { "Content-Type": ["text/event-stream; charset=utf-8"] };
    Object.defineProperty(headers, "set-cookie", { enumerable: true, get(): never { throw Error("cookies must not be read"); } });
    withDiagnosticContext({ request_fingerprint: diagnosticFingerprint("unrelated-request") }, () => {
      failed!({ ...request, error: "net::ERR_CONNECTION_RESET" });
    });
    expect(rows.at(-1)).toMatchObject({ stage: "renderer_request_failed", domain_class: "gemini", network_timestamp_ms: 1000,
      route_fingerprint: diagnosticFingerprint("/private-conversation"), failure_class: "err_connection_reset", surface_correlated: true,
      surface_fingerprint: diagnosticFingerprint("second"), lease_fingerprint: expect.any(String) });
    expect(rows.at(-1)).not.toHaveProperty("request_fingerprint");
    const requestFingerprint = rows.at(-1)!.network_request_fingerprint;
    completed!({ ...request, statusCode: 429 });
    expect(rows.at(-1)).toMatchObject({ stage: "renderer_http_failed", http_status: 429, request_role: "unresolved_post" });
    completed!({ ...request, statusCode: 503 });
    expect(rows.at(-1)).toMatchObject({ http_status: 503 });
    const route = rows.at(-1)!.route_fingerprint;
    completed!({ ...request, url: "https://gemini.google.com/private-conversation?token=different-secret", statusCode: 429 });
    expect(rows.at(-1)!.route_fingerprint).toBe(route);
    completed!({ ...request, url: "https://gemini.google.com/other-request", statusCode: 429 });
    expect(rows.at(-1)!.route_fingerprint).not.toBe(route);
    const count = rows.length;
    completed!({ ...request, statusCode: 200, error: "" });
    completed!({ ...request, method: "GET", statusCode: 200, error: undefined });
    failed!({ ...request, resourceType: "image", error: "net::ERR_ABORTED" });
    expect(rows).toHaveLength(count);
    failed!({ ...request, statusCode: 200, error: "" });
    expect(rows.at(-1)).toMatchObject({ stage: "renderer_request_failed", failure_class: "unclassified", http_status: 200 });
    failed!({ ...request, timestamp: 1300, statusCode: 200, responseHeaders: headers, error: "net::ERR_ABORTED" });
    expect(rows.at(-1)).toMatchObject({ stage: "renderer_request_failed", browser_response: "event_stream",
      request_role: "stream_candidate", failure_class: "err_aborted", http_status: 200,
      network_request_fingerprint: requestFingerprint });
    for (const [url, domain] of [
      ["https://aistudio.google.com/internal/rpc?key=secret", "ai_studio"],
      ["https://example.googleapis.com/v1/projects/private-project?key=secret", "google_api"],
      ["https://accounts.google.com/check?key=secret", "google_accounts"],
      ["https://aistudio.google.com.example.org/api", "other"],
    ] as const) {
      completed!({ ...request, url, statusCode: 403 });
      expect(rows.at(-1)).toMatchObject({ stage: "renderer_http_failed", domain_class: domain,
        http_status: 403, method_class: "post", surface_correlated: true });
    }
    const text = JSON.stringify(rows);
    for (const value of ["secret", "private-conversation", "gemini.google.com", "old-request", "unrelated-request",
      "private-project", "aistudio.google.com", "example.googleapis.com"])
      expect(text).not.toContain(value);
    first();
    expect(failed).not.toBeNull();
    second();
    expect(failed).toBeNull();
    expect(completed).toBeNull();
  } finally { first(); second(); stop?.(); }
});
