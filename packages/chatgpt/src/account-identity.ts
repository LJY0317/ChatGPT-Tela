import {
  BROWSER_PAGE_AUTOMATION,
  type BrowserSurfaceLease,
} from "@tela/browser-host";
import { diagnosticDurationMs, emitDiagnosticEvent } from "@tela/core";

export interface ChatGptAccountIdentity {
  /** Stable pseudonymous identity; raw user/account ids never leave the ChatGPT page. */
  readonly accountFingerprint: string;
  /** Pseudonymous fingerprint of the active ChatGPT account/workspace container id only. */
  readonly containerFingerprint: string;
  /** Coarse ChatGPT account container only; never includes a workspace name or raw id. */
  readonly accountStructure: "personal" | "workspace" | "unknown";
}

/** Explicit unauthenticated session shapes; transport/unknown responses stay unavailable. */
const SIGNED_OUT_SESSION = `(value) => value === null || (typeof value === "object" && !Array.isArray(value)
  && (value.user === null || Object.keys(value).length === 0))`;

export class ChatGptWebLoginRequiredError extends Error {
  readonly code = "tela_web_login_required";
  constructor() {
    super("Sign in to ChatGPT in this profile's Web browser, then close the window to reconnect Web models.");
    this.name = "ChatGptWebLoginRequiredError";
  }
}

const ACCOUNT_IDENTITY_PROBE = `async () => {
  const started = performance.now();
  let fetchStarted;
  let fetchEnded;
  let deadlineFired = false;
  const result = (state, reasonClass, fields = {}) => ({ state, reasonClass, ...fields,
    ...(fetchStarted === undefined ? {} : { fetchStartMs: Math.round(fetchStarted - started) }),
    ...(fetchEnded === undefined ? {} : { fetchDurationMs: Math.round(fetchEnded - fetchStarted) }),
    deadlineFired });
  if (location.origin !== "https://chatgpt.com") return result("unavailable", "wrong_origin");
  const controller = new AbortController();
  const timeout = setTimeout(() => { deadlineFired = true; controller.abort(); }, 5000);
  try {
    let response;
    try {
      fetchStarted = performance.now();
      response = await fetch("/api/auth/session", {
        credentials: "same-origin", cache: "no-store", signal: controller.signal,
      });
      fetchEnded = performance.now();
    } catch {
      fetchEnded = performance.now();
      return result("unavailable", controller.signal.aborted ? "probe_timeout" : "network_error");
    }
    const url = new URL(response.url);
    if (url.origin !== "https://chatgpt.com" || url.pathname !== "/api/auth/session") {
      return result("unavailable", "redirected", { httpStatus: response.status });
    }
    if (response.status === 401) return result("signed-out", "unauthorized", { httpStatus: response.status });
    if (!response.ok) return result("unavailable", response.status === 403 ? "forbidden"
      : response.status === 429 ? "rate_limited" : response.status >= 500 ? "server_error" : "http_error",
      { httpStatus: response.status });
    let session;
    try { session = await response.json(); }
    catch { return result("unavailable", "invalid_response", { httpStatus: response.status }); }
    if ((${SIGNED_OUT_SESSION})(session)) return result("signed-out", "empty_session", { httpStatus: response.status });
    const userId = session && session.user && session.user.id;
    const accountId = session && session.account && session.account.id;
    if (typeof userId !== "string" || !userId || userId.length > 256
      || typeof accountId !== "string" || !accountId || accountId.length > 256) {
      return result("unavailable", "invalid_session_shape", { httpStatus: response.status,
        userPresent: !!(session && session.user), userIdValid: typeof userId === "string" && !!userId && userId.length <= 256,
        accountPresent: !!(session && session.account), accountIdValid: typeof accountId === "string" && !!accountId && accountId.length <= 256 });
    }
    const structure = session && session.account && session.account.structure;
    const bytes = new TextEncoder().encode(userId + "\\0" + accountId);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const containerDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accountId));
    return result("signed-in", "verified", {
      accountFingerprint: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join(""),
      containerFingerprint: Array.from(new Uint8Array(containerDigest), byte => byte.toString(16).padStart(2, "0")).join(""),
      accountStructure: structure === "personal" ? "personal" : structure === "workspace" ? "workspace" : "unknown",
      httpStatus: response.status,
    });
  } finally {
    clearTimeout(timeout);
  }
}`;

const AUTH_REASON_CLASSES = new Set([
  "verified", "wrong_origin", "redirected", "unauthorized", "empty_session", "forbidden",
  "rate_limited", "server_error", "http_error", "network_error", "probe_timeout",
  "invalid_response", "invalid_session_shape", "observation_aborted", "page_evaluation_failed",
]);

interface AuthShapeObservation {
  readonly userPresent?: boolean;
  readonly userIdValid?: boolean;
  readonly accountPresent?: boolean;
  readonly accountIdValid?: boolean;
}

function recordAccountProbe(input: {
  readonly kind: "identity" | "display";
  readonly state: "signed-in" | "signed-out" | "unavailable";
  readonly reasonClass: string;
  readonly httpStatus?: number;
  readonly shape?: AuthShapeObservation;
  readonly startedAt: number;
  readonly fetchStartMs?: number | undefined;
  readonly fetchDurationMs?: number | undefined;
  readonly deadlineFired?: boolean | undefined;
  readonly externalAborted?: boolean | undefined;
  readonly leaseAcquireDurationMs?: number;
}): void {
  const reasonClass = AUTH_REASON_CLASSES.has(input.reasonClass) ? input.reasonClass : "page_evaluation_failed";
  const fields = {
    probe_kind: input.kind,
    auth_state: input.state,
    reason_class: reasonClass,
    duration_ms: diagnosticDurationMs(input.startedAt),
    ...(Number.isSafeInteger(input.fetchStartMs) && input.fetchStartMs! >= 0 ? { fetch_start_ms: input.fetchStartMs! } : {}),
    ...(Number.isSafeInteger(input.fetchDurationMs) && input.fetchDurationMs! >= 0 ? { fetch_duration_ms: input.fetchDurationMs! } : {}),
    ...(Number.isSafeInteger(input.leaseAcquireDurationMs) && input.leaseAcquireDurationMs! >= 0 ? { lease_acquire_duration_ms: input.leaseAcquireDurationMs! } : {}),
    cancellation_source: input.externalAborted ? "external_signal" : input.deadlineFired ? "fetch_deadline"
      : input.reasonClass === "observation_aborted" || (input.state === "unavailable" && input.fetchStartMs === undefined) ? "unknown" : "none",
    ...(typeof input.shape?.userPresent === "boolean" ? { user_present: input.shape.userPresent } : {}),
    ...(typeof input.shape?.userIdValid === "boolean" ? { user_key_valid: input.shape.userIdValid } : {}),
    ...(typeof input.shape?.accountPresent === "boolean" ? { account_present: input.shape.accountPresent } : {}),
    ...(typeof input.shape?.accountIdValid === "boolean" ? { account_key_valid: input.shape.accountIdValid } : {}),
    ...(Number.isInteger(input.httpStatus) && input.httpStatus! >= 100 && input.httpStatus! <= 599
      ? { http_status: input.httpStatus! } : {}),
  };
  emitDiagnosticEvent("chatgpt_tela_web_auth", "session_probe_observed", fields);
  if (input.state === "signed-out") {
    emitDiagnosticEvent("chatgpt_tela_web_auth", "auth_session_signed_out", fields);
  } else if (input.state === "unavailable") {
    emitDiagnosticEvent("chatgpt_tela_web_auth", "auth_probe_failed", fields);
  }
}

function probeFailureReason(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return "observation_aborted";
  if (error instanceof Error && error.name === "AbortError") return "observation_aborted";
  return "page_evaluation_failed";
}

export async function observeChatGptAccountIdentity(
  surface: BrowserSurfaceLease,
  signal?: AbortSignal,
  timing?: { readonly leaseAcquireDurationMs?: number },
): Promise<ChatGptAccountIdentity> {
  const page = surface.capability(BROWSER_PAGE_AUTOMATION);
  const startedAt = Date.now();
  if (!page) {
    recordAccountProbe({ kind: "identity", state: "unavailable", reasonClass: "page_evaluation_failed", startedAt, ...timing, externalAborted: signal?.aborted });
    throw new Error("browser surface does not expose page automation for ChatGPT account identity");
  }
  let identity: AuthShapeObservation & { state?: string; reasonClass?: string; httpStatus?: number; accountFingerprint?: string; containerFingerprint?: string; accountStructure?: string; fetchStartMs?: number; fetchDurationMs?: number; deadlineFired?: boolean };
  try { identity = await page.evaluate<null, typeof identity>(ACCOUNT_IDENTITY_PROBE, null, signal); }
  catch (error) {
    recordAccountProbe({ kind: "identity", state: "unavailable", reasonClass: probeFailureReason(error, signal), startedAt, ...timing, externalAborted: signal?.aborted });
    throw new Error("ChatGPT account identity observation failed");
  }
  const state = identity?.state === "signed-in" || identity?.state === "signed-out" ? identity.state : "unavailable";
  const reasonClass = typeof identity?.reasonClass === "string" && AUTH_REASON_CLASSES.has(identity.reasonClass) ? identity.reasonClass : "page_evaluation_failed";
  recordAccountProbe({ kind: "identity", state, reasonClass, shape: identity, ...timing, externalAborted: signal?.aborted,
    fetchStartMs: identity?.fetchStartMs, fetchDurationMs: identity?.fetchDurationMs, deadlineFired: identity?.deadlineFired,
    ...(typeof identity?.httpStatus === "number" ? { httpStatus: identity.httpStatus } : {}), startedAt });
  if (state === "unavailable") throw new Error("ChatGPT account identity is unavailable");
  if (identity?.state === "signed-out") throw new ChatGptWebLoginRequiredError();
  if (!/^[a-f0-9]{64}$/.test(identity.accountFingerprint ?? "")) {
    throw new Error("ChatGPT account identity probe returned an invalid fingerprint");
  }
  if (!/^[a-f0-9]{64}$/.test(identity.containerFingerprint ?? "")) {
    throw new Error("ChatGPT account identity probe returned an invalid container fingerprint");
  }
  if (!["personal", "workspace", "unknown"].includes(identity.accountStructure ?? "")) {
    throw new Error("ChatGPT account identity probe returned an invalid account structure");
  }
  return Object.freeze({
    accountFingerprint: identity.accountFingerprint!,
    containerFingerprint: identity.containerFingerprint!,
    accountStructure: identity.accountStructure as ChatGptAccountIdentity["accountStructure"],
  });
}
