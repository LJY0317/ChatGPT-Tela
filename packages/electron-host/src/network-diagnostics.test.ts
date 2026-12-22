import { expect, test } from "bun:test";
import { diagnosticFingerprint, observeDiagnosticEvents, withDiagnosticContext, type StructuralDiagnosticEvent } from "@tela/core";
import { retainRendererNetworkDiagnostics, retainRendererNetworkObserver } from "./network-diagnostics";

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

test("mutating network observer confirms 2xx, rejects 405/network errors, and returns unknown when unobserved", async () => {
  let sendHeaders: ((details: any) => void) | null = null;
  let failed: ((details: any) => void) | null = null;
  let completed: ((details: any) => void) | null = null;
  const session = {
    webRequest: {
      onSendHeaders(listener: any) { sendHeaders = listener; },
      onErrorOccurred(listener: any) { failed = listener; },
      onCompleted(listener: any) { completed = listener; },
    },
  };
  const observer = retainRendererNetworkObserver(session as any, {
    webContentsId: 7,
    origin: { profile_fingerprint: diagnosticFingerprint("p"), surface_fingerprint: diagnosticFingerprint("s") },
  });
  try {
    // 1. Confirmed on 200 POST to expected origin
    const m1 = observer.mark();
    const p1 = observer.waitForSaveOutcome(m1, "https://gemini.google.com", 200);
    sendHeaders!({ id: 101, webContentsId: 7, url: "https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=rename", method: "POST", resourceType: "xhr" });
    completed!({ id: 101, webContentsId: 7, url: "https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=rename", method: "POST", resourceType: "xhr", statusCode: 200 });
    expect(await p1).toMatchObject({ outcome: "confirmed", httpStatus: 200, routeFingerprint: diagnosticFingerprint("/_/BardChatUi/data/batchexecute") });

    // 2. Rejected on 405 POST
    const m2 = observer.mark();
    const p2 = observer.waitForSaveOutcome(m2, "https://gemini.google.com", 200);
    sendHeaders!({ id: 102, webContentsId: 7, url: "https://gemini.google.com/_/BardChatUi/data/batchexecute", method: "POST", resourceType: "xhr" });
    completed!({ id: 102, webContentsId: 7, url: "https://gemini.google.com/_/BardChatUi/data/batchexecute", method: "POST", resourceType: "xhr", statusCode: 405 });
    expect(await p2).toMatchObject({ outcome: "rejected", httpStatus: 405, routeFingerprint: diagnosticFingerprint("/_/BardChatUi/data/batchexecute") });

    // 3. Rejected on network error
    const m3 = observer.mark();
    const p3 = observer.waitForSaveOutcome(m3, "https://gemini.google.com", 200);
    sendHeaders!({ id: 103, webContentsId: 7, url: "https://gemini.google.com/_/BardChatUi/data/batchexecute", method: "POST", resourceType: "xhr" });
    failed!({ id: 103, webContentsId: 7, url: "https://gemini.google.com/_/BardChatUi/data/batchexecute", method: "POST", resourceType: "xhr", error: "net::ERR_ABORTED" });
    expect(await p3).toMatchObject({ outcome: "rejected", failureClass: "err_aborted" });

    // 4. Unknown when no mutating request occurs within cap
    const m4 = observer.mark();
    expect(await observer.waitForSaveOutcome(m4, "https://gemini.google.com", 30)).toMatchObject({ outcome: "unknown" });
  } finally {
    observer.release();
  }
});

test("Gemini stream candidate records request, first byte and terminal evidence on the exact lease", () => {
  let sendHeaders: ((details: any) => void) | null = null;
  let responseStarted: ((details: any) => void) | null = null;
  let completed: ((details: any) => void) | null = null;
  let failed: ((details: any) => void) | null = null;
  const session = { webRequest: {
    onSendHeaders(listener: any) { sendHeaders = listener; },
    onResponseStarted(listener: any) { responseStarted = listener; },
    onCompleted(listener: any) { completed = listener; },
    onErrorOccurred(listener: any) { failed = listener; },
  } };
  const rows: StructuralDiagnosticEvent[] = [];
  const stop = observeDiagnosticEvents(row => { if (row.stage === "renderer_stream_candidate") rows.push(row); });
  const lease = diagnosticFingerprint("stream-lease");
  const observer = retainRendererNetworkObserver(session, {
    webContentsId: 7, origin: { lease_fingerprint: lease, request_fingerprint: diagnosticFingerprint("old-turn") },
  });
  try {
    const request = { id: 11, webContentsId: 7, method: "POST", resourceType: "xhr",
      url: "https://gemini.google.com/provider-rpc/StreamGenerate?param=sensitive-query", timestamp: 1000 };
    const privateField = { enumerable: true, get(): never { throw new Error("sensitive field was read"); } };
    sendHeaders!({ ...request, id: 12, url: "https://gemini.google.com/provider-rpc/batchexecute" });
    sendHeaders!({ ...request, id: 13, webContentsId: 9 });
    sendHeaders!(Object.defineProperty({ ...request }, "requestHeaders", privateField));
    expect(rows).toEqual([expect.objectContaining({
      phase: "started", network_timestamp_ms: 1000, duration_ms: 0, lease_fingerprint: lease,
    })]);
    const firstByte = Object.defineProperty({ ...request, timestamp: 1300, statusCode: 200 }, "responseHeaders", privateField);
    responseStarted!(firstByte);
    failed!({ ...request, timestamp: 1450, error: "net::ERR_CONNECTION_RESET" });
    const fingerprint = rows[0]!.network_request_fingerprint;
    expect(rows).toEqual([
      expect.objectContaining({ phase: "started", network_request_fingerprint: fingerprint }),
      expect.objectContaining({ phase: "response_started", http_status: 200, duration_ms: 300,
        network_request_fingerprint: fingerprint }),
      expect.objectContaining({ phase: "failed", http_status: 200, duration_ms: 450,
        failure_class: "err_connection_reset", network_request_fingerprint: fingerprint }),
    ]);
    sendHeaders!({ ...request, id: 21 });
    completed!({ ...request, id: 21, timestamp: 1100, statusCode: 503 });
    expect(rows.at(-1)).toMatchObject({ phase: "completed", http_status: 503, duration_ms: 100 });
    sendHeaders!({ ...request, id: 22, webContentsId: undefined, url: "https://gemini.google.com/other/RenamedStream" });
    expect(rows.at(-1)).toMatchObject({ phase: "started", rpc_name: "renamedstream", surface_correlated: false });
    completed!({ ...request, id: 12, url: "https://gemini.google.com/provider-rpc/batchexecute", timestamp: 7000, statusCode: 200 });
    expect(rows.at(-1)).toMatchObject({ phase: "completed", request_role: "long_unary", duration_ms: 6000 });
    const channel = { ...request, id: 23, method: "GET", url: "https://geminiweb-pa.clients6.google.com/v1/processSession?key=sensitive-query" };
    sendHeaders!({ ...channel, id: 24, url: "https://signaler-pa.clients6.google.com/channel" });
    sendHeaders!(channel);
    expect(rows.at(-1)).toMatchObject({ phase: "started", request_role: "answer_channel", rpc_name: "processsession" });
    completed!({ ...channel, timestamp: 61_000, statusCode: 200 });
    expect(rows.at(-1)).toMatchObject({ phase: "completed", request_role: "answer_channel", duration_ms: 60_000 });
    sendHeaders!({ ...request, id: 31, timestamp: Date.now() });
    observer.release();
    expect(rows.at(-1)).toMatchObject({ phase: "lease_released", lease_fingerprint: lease });
    expect(responseStarted).toBeNull();
    expect(JSON.stringify(rows)).not.toContain("sensitive-query");
    expect(JSON.stringify(rows)).not.toContain("provider-rpc");
    expect(rows.every(row => row.request_fingerprint === undefined)).toBe(true);
  } finally {
    observer.release();
    stop?.();
  }
});
