import type { OnCompletedListenerDetails, OnErrorOccurredListenerDetails, OnResponseStartedListenerDetails, OnSendHeadersListenerDetails, WebRequest } from "electron";
import { diagnosticContext, diagnosticFingerprint, emitDiagnosticEvent, withDiagnosticContext } from "@tela/core";
import type { BrowserMutatingSaveResult } from "@tela/browser-host";

type Origin = ReturnType<typeof diagnosticContext>;
type Owner = { readonly webContentsId: number | undefined; readonly origin: Origin };
type Observation = OnCompletedListenerDetails | OnErrorOccurredListenerDetails;
export type RendererRequestEvents = Pick<WebRequest, "onCompleted" | "onErrorOccurred">
  & Partial<Pick<WebRequest, "onSendHeaders" | "onResponseStarted">>;
type InFlightRequest = {
  readonly webContentsId: number;
  readonly startedAt: number;
  readonly readOnly?: true;
  readonly stream?: { readonly startedAt: number; readonly rpc: string; readonly unary: boolean; httpStatus?: number };
};
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const MAX_RECENT_MUTATING_REQUESTS = 50;
// Electron omits webContentsId for requests issued by a service worker.
const UNATTRIBUTED_RENDERER = -1;
const LONG_UNARY_RPC_MS = 5_000;
// Chat submits and long-polls its answer through this API host instead of the page origin.
const GEMINI_CHANNEL_HOST = /^geminiweb[a-z-]*\.clients6\.google\.com$/;

interface ObservedMutatingRequest {
  readonly id: number;
  readonly seq: number;
  readonly webContentsId: number;
  readonly origin: string;
  readonly routeFingerprint: string;
  readonly startedAt: number;
  settled: boolean;
  failed: boolean;
  httpStatus?: number;
  failureClass?: string;
}

// Electron permits one listener per webRequest event. Share it across the owned
// partition's surfaces, and detach when its last lease is released.
const sessions = new WeakMap<RendererRequestEvents, {
  readonly owners: Map<symbol, Owner>;
  readonly inFlight: Map<number, InFlightRequest>;
  readonly recentMutating: ObservedMutatingRequest[];
  nextSeq: number;
  readonly waiters: Set<() => void>;
}>();

export interface RendererNetworkDrainResult {
  readonly initialCount: number;
  readonly remainingCount: number;
  readonly timedOut: boolean;
  readonly waitedMs: number;
}

export interface RendererNetworkObserver {
  release(): void;
  markAutomatedInput(): void;
  mark(): number;
  waitForSaveOutcome(sinceMark: number, expectedOrigin: string, capMs: number, signal?: AbortSignal): Promise<BrowserMutatingSaveResult>;
  waitForMutatingRequests(capMs: number, signal?: AbortSignal): Promise<RendererNetworkDrainResult>;
}

export function retainRendererNetworkObserver(
  session: { readonly webRequest?: RendererRequestEvents } | undefined,
  owner: Owner,
): RendererNetworkObserver {
  const request = session?.webRequest;
  if (!request) {
    return {
      release() {},
      markAutomatedInput() {},
      mark() { return 0; },
      async waitForSaveOutcome() { return { outcome: "unknown", durationMs: 0 }; },
      async waitForMutatingRequests() { return { initialCount: 0, remainingCount: 0, timedOut: false, waitedMs: 0 }; },
    };
  }
  let current = sessions.get(request);
  const first = !current;
  if (!current) { current = { owners: new Map(), inFlight: new Map(), recentMutating: [], nextSeq: 1, waiters: new Set() }; sessions.set(request, current); }
  const entry = current;
  const key = Symbol();
  entry.owners.set(key, owner);
  let lastAutomatedInputAt: number | undefined;
  const notifyWaiters = () => {
    for (const waiter of [...entry.waiters]) waiter();
  };
  const ownerOf = (webContentsId: number | undefined) => webContentsId === undefined ? undefined
    : [...entry.owners.values()].find(item => item.webContentsId === webContentsId);
  // A surface can outlive the creating turn. Correlate by renderer and time.
  const rendererContext = (target: Owner | undefined) =>
    Object.fromEntries(Object.entries(target?.origin ?? owner.origin).filter(([key]) =>
      ["profile_fingerprint", "partition_fingerprint", "storage_fingerprint"].includes(key)
      || ((key === "surface_fingerprint" || key === "lease_fingerprint") && !!target)));
  const reportStream = (phase: "started" | "response_started" | "completed" | "failed" | "lease_released",
    id: number, item: InFlightRequest, timestamp: number, failureClass?: string) => {
    const target = ownerOf(item.webContentsId);
    if (!item.stream || (!target && item.webContentsId !== UNATTRIBUTED_RENDERER)) return;
    const { startedAt, httpStatus, rpc, unary } = item.stream;
    if (unary && timestamp - startedAt < LONG_UNARY_RPC_MS) return;
    withDiagnosticContext(rendererContext(target), () => {
      emitDiagnosticEvent("chatgpt_tela_browser", "renderer_stream_candidate", {
        phase, domain_class: "gemini", request_role: unary ? "long_unary" : item.readOnly ? "answer_channel" : "stream_candidate",
        rpc_name: rpc, surface_correlated: !!target,
        network_request_fingerprint: diagnosticFingerprint(JSON.stringify([item.webContentsId, id])),
        network_timestamp_ms: Math.round(timestamp),
        duration_ms: Math.max(0, Math.round(timestamp - startedAt)),
        ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
        ...(failureClass ? { failure_class: failureClass } : {}),
      });
    }, false);
  };
  const observeStart = (details: OnSendHeadersListenerDetails) => {
    try {
      if (details.resourceType === "webSocket") return;
      const mutating = MUTATING_METHODS.has(details.method.toUpperCase());
      const url = new URL(details.url);
      const channel = url.protocol === "https:" && GEMINI_CHANNEL_HOST.test(url.hostname) && details.method !== "OPTIONS";
      if (!mutating && !channel) return;
      const startedAt = Date.now();
      const existingStream = entry.inFlight.get(details.id)?.stream;
      // Record the RPC name instead of requiring a known one, so a renamed answer
      // stream stays visible. batchexecute is frequent and matters only when slow.
      const rpc = url.pathname.split("/").at(-1)!.toLowerCase();
      const stream = existingStream ?? (channel || (details.method === "POST" && url.origin === "https://gemini.google.com")
        ? { startedAt: details.timestamp, rpc: /^[a-z]{1,40}$/.test(rpc) ? rpc : "other", unary: rpc === "batchexecute" } : undefined);
      if (details.webContentsId === undefined && !stream) return;
      const item = { webContentsId: details.webContentsId ?? UNATTRIBUTED_RENDERER, startedAt, ...(mutating ? {} : { readOnly: true as const }), ...(stream ? { stream } : {}) };
      entry.inFlight.set(details.id, item);
      if (stream && !existingStream) reportStream("started", details.id, item, details.timestamp);
      if (details.webContentsId === undefined || !mutating) return;
      entry.recentMutating.push({
        id: details.id,
        seq: entry.nextSeq++,
        webContentsId: details.webContentsId,
        origin: url.origin,
        routeFingerprint: diagnosticFingerprint(url.pathname),
        startedAt,
        settled: false,
        failed: false,
      });
      if (entry.recentMutating.length > MAX_RECENT_MUTATING_REQUESTS) {
        entry.recentMutating.splice(0, entry.recentMutating.length - MAX_RECENT_MUTATING_REQUESTS);
      }
    } catch { /* Passive diagnostics cannot change a browser request or its outcome. */ }
  };
  const observeResponseStarted = (details: OnResponseStartedListenerDetails) => {
    try {
      const item = entry.inFlight.get(details.id);
      if (!item?.stream || item.stream.httpStatus !== undefined) return;
      item.stream.httpStatus = details.statusCode;
      reportStream("response_started", details.id, item, details.timestamp);
    } catch { /* Passive diagnostics cannot affect network processing. */ }
  };
  const observe = (phase: "completed" | "failed", details: Observation) => {
    try {
      const inFlight = entry.inFlight.get(details.id);
      const removed = entry.inFlight.delete(details.id);
      const httpStatus = "statusCode" in details ? details.statusCode : undefined;
      const failureClass = phase === "failed"
        ? ("error" in details && typeof details.error === "string" && /^net::ERR_[A-Z0-9_]+$/.test(details.error) ? details.error.slice(5).toLowerCase() : "unclassified")
        : undefined;
      const tracked = entry.recentMutating.find(item => item.id === details.id);
      if (tracked && !tracked.settled) {
        tracked.settled = true;
        tracked.failed = phase === "failed";
        if (httpStatus !== undefined) tracked.httpStatus = httpStatus;
        if (failureClass !== undefined) tracked.failureClass = failureClass;
      }
      if (removed || tracked) notifyWaiters();
      if (inFlight?.stream) {
        if (httpStatus !== undefined) inFlight.stream.httpStatus = httpStatus;
        reportStream(phase, details.id, inFlight, details.timestamp, failureClass);
      }
      if (details.resourceType !== "xhr" && details.resourceType !== "webSocket") return;
      // Electron completion details can carry an empty or undefined error field.
      // The actual callback, rather than that field's presence, identifies the transport outcome.
      const requestFailed = phase === "failed";
      if (phase === "completed" && httpStatus !== undefined && httpStatus < 400) return;
      const url = new URL(details.url);
      const originClass = url.hostname === "gemini.google.com" ? "gemini"
        : url.hostname === "aistudio.google.com" ? "ai_studio"
          : url.hostname === "accounts.google.com" ? "google_accounts"
            : url.hostname === "googleapis.com" || url.hostname.endsWith(".googleapis.com") ? "google_api" : "other";
      const target = ownerOf(details.webContentsId);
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
      withDiagnosticContext(rendererContext(target), () => {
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
  const detach = () => {
    try {
      request.onSendHeaders?.(null);
      request.onResponseStarted?.(null);
      request.onErrorOccurred(null);
      request.onCompleted(null);
    } catch { /* Diagnostic teardown only. */ }
  };
  if (first) {
    try {
      request.onSendHeaders?.(details => observeStart(details));
      request.onResponseStarted?.(details => observeResponseStarted(details));
      request.onErrorOccurred(details => observe("failed", details));
      request.onCompleted(details => observe("completed", details));
    } catch {
      entry.owners.delete(key); sessions.delete(request);
      detach();
      return {
        release() {},
        markAutomatedInput() {},
        mark() { return 0; },
        async waitForSaveOutcome() { return { outcome: "unknown", durationMs: 0 }; },
        async waitForMutatingRequests() { return { initialCount: 0, remainingCount: 0, timedOut: false, waitedMs: 0 }; },
      };
    }
  }
  const remainingAfterInput = (): number => {
    if (owner.webContentsId === undefined || lastAutomatedInputAt === undefined) return 0;
    let count = 0;
    for (const item of entry.inFlight.values()) {
      if (!item.readOnly && item.webContentsId === owner.webContentsId && item.startedAt >= lastAutomatedInputAt) count++;
    }
    return count;
  };
  const matchingMutating = (sinceMark: number, expectedOrigin: string) => {
    if (owner.webContentsId === undefined) return [];
    return entry.recentMutating.filter(item =>
      item.webContentsId === owner.webContentsId && item.seq > sinceMark && item.origin === expectedOrigin);
  };
  const evaluateSaveOutcome = (items: readonly ObservedMutatingRequest[], durationMs: number): BrowserMutatingSaveResult => {
    const settled = items.filter(item => item.settled);
    if (settled.length === 0) return { outcome: "unknown", durationMs };
    const rejected = settled.find(item => item.failed || (item.httpStatus !== undefined && item.httpStatus >= 400));
    if (rejected) {
      return {
        outcome: "rejected",
        ...(rejected.httpStatus !== undefined ? { httpStatus: rejected.httpStatus } : {}),
        routeFingerprint: rejected.routeFingerprint,
        ...(rejected.failureClass ? { failureClass: rejected.failureClass } : {}),
        durationMs,
      };
    }
    const confirmed = settled.find(item => item.httpStatus !== undefined && item.httpStatus >= 200 && item.httpStatus < 400);
    if (confirmed) {
      return {
        outcome: "confirmed",
        ...(confirmed.httpStatus !== undefined ? { httpStatus: confirmed.httpStatus } : {}),
        routeFingerprint: confirmed.routeFingerprint,
        durationMs,
      };
    }
    return { outcome: "unknown", durationMs };
  };
  return {
    release() {
      if (!entry.owners.has(key)) return;
      if (owner.webContentsId !== undefined) {
        for (const [id, item] of entry.inFlight) {
          if (item.webContentsId === owner.webContentsId || item.webContentsId === UNATTRIBUTED_RENDERER) reportStream("lease_released", id, item, Date.now());
        }
      }
      entry.owners.delete(key);
      if (entry.owners.size) return;
      sessions.delete(request);
      entry.inFlight.clear();
      notifyWaiters();
      detach();
    },
    markAutomatedInput() {
      lastAutomatedInputAt = Date.now();
    },
    mark() {
      return entry.nextSeq - 1;
    },
    async waitForSaveOutcome(sinceMark: number, expectedOrigin: string, capMs: number, signal?: AbortSignal): Promise<BrowserMutatingSaveResult> {
      const startedAt = Date.now();
      const currentItems = matchingMutating(sinceMark, expectedOrigin);
      const settledDone = (items: readonly ObservedMutatingRequest[]) =>
        items.length > 0 && items.every(item => item.settled);
      if (settledDone(currentItems) || signal?.aborted || capMs <= 0) {
        return evaluateSaveOutcome(currentItems, Math.max(0, Date.now() - startedAt));
      }
      return new Promise<BrowserMutatingSaveResult>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          entry.waiters.delete(check);
          signal?.removeEventListener("abort", finish);
          resolve(evaluateSaveOutcome(matchingMutating(sinceMark, expectedOrigin), Math.max(0, Date.now() - startedAt)));
        };
        const check = () => {
          if (settledDone(matchingMutating(sinceMark, expectedOrigin))) finish();
        };
        const timer = setTimeout(finish, capMs);
        entry.waiters.add(check);
        signal?.addEventListener("abort", finish, { once: true });
        check();
      });
    },
    async waitForMutatingRequests(capMs: number, signal?: AbortSignal): Promise<RendererNetworkDrainResult> {
      const initialCount = remainingAfterInput();
      if (initialCount === 0 || signal?.aborted) {
        return { initialCount, remainingCount: initialCount, timedOut: false, waitedMs: 0 };
      }
      const startedAt = Date.now();
      return new Promise<RendererNetworkDrainResult>(resolve => {
        let settled = false;
        const finish = (timedOut: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          entry.waiters.delete(check);
          signal?.removeEventListener("abort", onAbort);
          resolve({ initialCount, remainingCount: remainingAfterInput(), timedOut, waitedMs: Math.max(0, Date.now() - startedAt) });
        };
        const check = () => { if (remainingAfterInput() === 0) finish(false); };
        const onAbort = () => finish(false);
        const timer = setTimeout(() => finish(true), Math.max(0, capMs));
        entry.waiters.add(check);
        signal?.addEventListener("abort", onAbort, { once: true });
        check();
      });
    },
  };
}

export function retainRendererNetworkDiagnostics(
  session: { readonly webRequest?: RendererRequestEvents } | undefined,
  owner: Owner,
): () => void {
  return retainRendererNetworkObserver(session, owner).release;
}
