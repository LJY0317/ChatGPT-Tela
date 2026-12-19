import { diagnosticContext, diagnosticDurationMs, diagnosticFailureFields, emitDiagnosticEvent } from "@tela/core";
import { LocalChatPermissionError, parseLocalChatPermissionMode, type LocalChatPermissionMode } from "./local-chat-permission";
import {
  parseChatCapabilityContract,
  parseServiceStatus,
  type ChatCapabilityContract,
  type ServiceRuntimeDescriptor,
  type ServiceStatus,
  type TelaServiceId,
} from "./index";

function errorMessage(value: unknown, fallback: string): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const error = (value as { error?: unknown }).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return fallback;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && message.trim() ? message : fallback;
}

/** Keeps observed HTTP status through forwarding without exposing response payloads to diagnostics. */
export class ServiceHttpError extends Error {
  readonly code = "tela_service_http_error";
  constructor(readonly httpStatus: number, message: string) { super(message); this.name = "ServiceHttpError"; }
}

/** Exact authenticated response from the shutdown admission boundary, not an HTTP error guess. */
export class ServiceShutdownNotStartedError extends ServiceHttpError {
  constructor(readonly reason?: "work_not_ready") {
    super(409, "The service acknowledged that shutdown was not started"); this.name = "ServiceShutdownNotStartedError";
  }
}

/** A responding endpoint must prove the expected status contract and exact instance. */
export class ServiceStatusValidationError extends Error {}

export class LocalServiceClient {
  readonly descriptor: ServiceRuntimeDescriptor;

  constructor(descriptor: ServiceRuntimeDescriptor) {
    this.descriptor = descriptor;
  }

  protected async request(
    path: string,
    method: "GET" | "POST",
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const started = Date.now(); let phase: "transport" | "decode" | "http" = "transport";
    const diagnostic = diagnosticContext();
    try {
      const response = await fetch(new URL(path, this.descriptor.endpoint), {
        method,
        headers: {
          authorization: `Bearer ${this.descriptor.bearerToken}`,
          ...(diagnostic.request_fingerprint ? { "x-tela-diagnostic-parent": diagnostic.request_fingerprint } : {}),
          ...(diagnostic.scope_fingerprint ? { "x-tela-diagnostic-scope": diagnostic.scope_fingerprint } : {}),
          ...(diagnostic.turn_fingerprint ? { "x-tela-diagnostic-turn": diagnostic.turn_fingerprint } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Bun's ordinary fetch idle timer must not expire an event-driven wait.
        ...(path === "v1/wait-shutdown-readiness" ? { timeout: false as const } : {}),
        ...(signal ? { signal } : {}),
      });
      phase = "decode";
      const value = await response.json().catch(error => {
        emitDiagnosticEvent("chatgpt_tela_service", "service_response_decode_failed", {
          service: this.descriptor.service, phase: "decode", http_status: response.status,
          ...diagnosticFailureFields(error), abort_observed: signal?.aborted === true,
        });
        return undefined;
      }) as unknown;
      phase = "http";
      if (!response.ok) {
        const receipt = value as Record<string, unknown> | undefined;
        if ((path === "v1/shutdown" || path === "v1/wait-shutdown-readiness") && method === "POST" && response.status === 409
          && receipt?.contractVersion === 1 && receipt.service === this.descriptor.service
          && receipt.instanceId === this.descriptor.instanceId && receipt.shutdown === "not-started") {
          throw new ServiceShutdownNotStartedError(receipt.reason === "work_not_ready" ? receipt.reason : undefined);
        }
        const message = errorMessage(value, `${this.descriptor.service} service request failed with HTTP ${response.status}`);
        if (path === "v1/local-call" && response.status === 403) {
          const denied = receipt?.error as { code?: unknown; permissionMode?: unknown } | undefined;
          const requested = (body as { permissionMode?: unknown } | undefined)?.permissionMode;
          if (denied?.code === "local_permission_denied" && denied.permissionMode === requested) {
            throw new LocalChatPermissionError(parseLocalChatPermissionMode(requested));
          }
        }
        throw new ServiceHttpError(response.status, message);
      }
      return value;
    } catch (error) {
      emitDiagnosticEvent("chatgpt_tela_service", "service_request_failed", {
        service: this.descriptor.service, phase, ...diagnosticFailureFields(error),
        duration_ms: diagnosticDurationMs(started), abort_observed: signal?.aborted === true,
      });
      throw error;
    }
  }

  async ingressStatus(signal?: AbortSignal, options?: { readonly publicTransport?: boolean }): Promise<{
    availability: string; cause: string; detail: string; nextAction?: { command: string; note: string };
  }> {
    if (this.descriptor.service !== "gateway") throw Error("Gateway is required for connector diagnostics");
    const value = await this.request(options?.publicTransport ? "v1/ingress?public=1" : "v1/ingress", "GET", undefined, signal) as {
      contractVersion?: number; availability?: string; cause?: string; detail?: string; nextAction?: { command?: unknown; note?: unknown };
    } | null;
    if (value?.contractVersion !== 1 || !["ready", "unavailable", "unconfigured"].includes(value.availability ?? "")
      || typeof value.cause !== "string" || typeof value.detail !== "string") throw Error("Invalid Gateway connector diagnosis");
    const next = value.nextAction;
    return { availability: value.availability!, cause: value.cause, detail: value.detail,
      ...(typeof next?.command === "string" && typeof next.note === "string" ? { nextAction: { command: next.command, note: next.note } } : {}) };
  }

  async status(signal?: AbortSignal, options?: { readonly shutdownReadiness?: boolean }): Promise<ServiceStatus> {
    const path = options?.shutdownReadiness ? "v1/status?shutdown-readiness=1" : "v1/status";
    const value = await this.request(path, "GET", undefined, signal);
    let status: ServiceStatus;
    try { status = parseServiceStatus(value); }
    catch (error) { throw new ServiceStatusValidationError("service status contract is invalid", { cause: error }); }
    if (status.service !== this.descriptor.service || status.instanceId !== this.descriptor.instanceId) {
      throw new ServiceStatusValidationError("service status identity does not match its runtime descriptor");
    }
    return status;
  }

  async shutdown(signal?: AbortSignal): Promise<void> {
    await this.request("v1/shutdown", "POST", {}, signal);
  }

  async close(): Promise<void> {}
}

export class ChatServiceClient extends LocalServiceClient {
  async waitForShutdownReadiness(signal?: AbortSignal): Promise<void> {
    const value = parseServiceStatus(await this.request("v1/wait-shutdown-readiness", "POST", {}, signal));
    if (value.service !== "chat" || value.instanceId !== this.descriptor.instanceId
      || value.state !== "ready" || value.shutdownReadiness !== "ready") throw new ServiceStatusValidationError("invalid Chat shutdown readiness receipt");
  }

  async maintenanceProcesses(): Promise<readonly { workspaceId: string; workspaceName: string; operationId: string; sessionId: number; startedAt: string; state: string; liveness: string }[]> {
    const value = await this.request("v1/maintenance/processes", "GET") as Record<string, unknown>;
    if (value.contractVersion !== 1 || value.instanceId !== this.descriptor.instanceId || !Array.isArray(value.processes)) throw Error("invalid maintenance process inventory");
    return value.processes as { workspaceId: string; workspaceName: string; operationId: string; sessionId: number; startedAt: string; state: string; liveness: string }[];
  }
  async workspacePolicyFingerprint(signal?: AbortSignal, method: "GET" | "POST" = "GET"): Promise<string | undefined> {
    const value = await this.request("v1/chat/workspace-policy", method, undefined, signal) as Record<string, unknown>;
    if (value.contractVersion !== 1 || value.service !== "chat") throw new Error("invalid Chat workspace policy");
    if (value.fingerprint === null) return undefined;
    if (typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.fingerprint)) throw new Error("invalid Chat workspace policy fingerprint");
    return value.fingerprint;
  }

  declare readonly descriptor: ServiceRuntimeDescriptor & { readonly service: "chat" };
  readonly service = "chat" as const;

  constructor(descriptor: ServiceRuntimeDescriptor & { readonly service: "chat" }, readonly localPermissionMode?: LocalChatPermissionMode) {
    super(descriptor);
    this.descriptor = descriptor;
  }

  async capabilities(signal?: AbortSignal): Promise<readonly string[]> {
    const value = await this.request("v1/capabilities", "GET", undefined, signal);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Chat capabilities response must be an object");
    const item = value as Record<string, unknown>;
    if (item.contractVersion !== 1 || item.service !== "chat" || !Array.isArray(item.capabilities)) {
      throw new Error("Chat capabilities response is invalid");
    }
    return Object.freeze(item.capabilities.map((entry, index) => {
      if (typeof entry !== "string" || !entry.trim() || /[\u0000\r\n]/.test(entry)) {
        throw new Error(`Chat capability[${index}] is invalid`);
      }
      return entry;
    }));
  }

  async capabilityCatalog(signal?: AbortSignal): Promise<readonly ChatCapabilityContract[]> {
    const value = await this.request("v1/capabilities", "GET", undefined, signal);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Chat capabilities response must be an object");
    const item = value as Record<string, unknown>;
    if (item.contractVersion !== 1 || item.service !== "chat" || !Array.isArray(item.catalog)) {
      throw new Error("Chat capability catalog response is invalid");
    }
    return Object.freeze(item.catalog.map((entry, index) => parseChatCapabilityContract(entry, `Chat capability[${index}]`)));
  }

  async call(capability: string, arguments_: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    if (!capability.trim() || /[\u0000\r\n]/.test(capability)) throw new Error("Chat capability is invalid");
    const restricted = this.localPermissionMode !== undefined && this.localPermissionMode !== "full";
    const value = await this.request(restricted ? "v1/local-call" : "v1/call", "POST", {
      capability, arguments: arguments_, ...(restricted ? { permissionMode: this.localPermissionMode } : {}),
    }, signal);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Chat capability response must be an object");
    const item = value as Record<string, unknown>;
    if (item.contractVersion !== 1 || item.service !== "chat" || item.capability !== capability || !("result" in item)) {
      throw new Error("Chat capability response identity is invalid");
    }
    return item.result;
  }
}

export function descriptorForService<S extends TelaServiceId>(
  descriptor: ServiceRuntimeDescriptor,
  service: S,
): ServiceRuntimeDescriptor & { readonly service: S } {
  if (descriptor.service !== service) {
    throw new Error(`runtime descriptor belongs to ${descriptor.service}, not ${service}`);
  }
  return descriptor as ServiceRuntimeDescriptor & { readonly service: S };
}
