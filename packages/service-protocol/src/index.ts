import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseChatCapabilitySemantics, type ChatCapabilitySemantics } from "./chat-capability-semantics";
export {
  chatCapabilityAnnotations,
  isStandardChatToolCapability,
  parseChatCapabilitySemantics,
  STANDARD_CHAT_TOOL_CAPABILITIES,
  type ChatCapabilitySemantics,
} from "./chat-capability-semantics";
export * from "./local-chat-permission";
export type BackendServiceId = "chat";
export type TelaServiceId = "gateway" | BackendServiceId;

export interface ServiceRuntimeDescriptor {
  readonly version: 1;
  readonly service: TelaServiceId;
  readonly instanceId: string;
  readonly installId: string;
  readonly pid: number;
  readonly endpoint: string;
  readonly bearerToken: string;
  readonly startedAt: string;
}

export interface ServiceStatus {
  readonly contractVersion: 1;
  readonly service: TelaServiceId;
  readonly instanceId: string;
  readonly state: "ready" | "degraded" | "stopping";
  readonly detail?: string;
  /** Advisory only: actual shutdown admission remains atomic at the service. */
  readonly shutdownReadiness?: "ready" | "blocked";
}

export interface ChatCapabilityContract {
  readonly capability: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly semantics?: ChatCapabilitySemantics;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || /[\u0000\r\n]/.test(value)) throw new Error(`${field} is invalid`);
  return value;
}

export function parseServiceRuntimeDescriptor(value: unknown): ServiceRuntimeDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("service descriptor must be an object");
  const item = value as Record<string, unknown>;
  if (item.version !== 1) throw new Error("unsupported service descriptor version");
  if (!(["gateway", "chat"] as const).includes(item.service as never)) throw new Error("service id is invalid");
  if (!Number.isSafeInteger(item.pid) || (item.pid as number) < 1) throw new Error("service pid is invalid");
  const endpoint = new URL(text(item.endpoint, "service endpoint"));
  if (endpoint.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
    || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error("service endpoint must be credential-free loopback http://");
  }
  const bearerToken = text(item.bearerToken, "service bearer token");
  if (bearerToken.length < 32) throw new Error("service bearer token is too short");
  return Object.freeze({
    version: 1,
    service: item.service as TelaServiceId,
    instanceId: text(item.instanceId, "service instance id"),
    installId: text(item.installId, "service install id"),
    pid: item.pid as number,
    endpoint: endpoint.href,
    bearerToken,
    startedAt: text(item.startedAt, "service startedAt"),
  });
}

export function readServiceRuntimeDescriptor(path: string): ServiceRuntimeDescriptor | undefined {
  if (!existsSync(path)) return undefined;
  return parseServiceRuntimeDescriptor(JSON.parse(readFileSync(path, "utf8")) as unknown);
}

export function writeServiceRuntimeDescriptor(path: string, descriptor: ServiceRuntimeDescriptor): void {
  const normalized = parseServiceRuntimeDescriptor(descriptor);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600, encoding: "utf8" });
  try { chmodSync(temporary, 0o600); } catch { /* Windows ACLs own permissions there. */ }
  renameSync(temporary, path);
}

export function removeServiceRuntimeDescriptor(
  path: string, owner: Pick<ServiceRuntimeDescriptor, "instanceId" | "pid" | "installId">,
): void {
  const current = readServiceRuntimeDescriptor(path);
  if (current?.instanceId === owner.instanceId && current.pid === owner.pid && current.installId === owner.installId) {
    rmSync(path, { force: true });
  }
}

export function parseServiceStatus(value: unknown): ServiceStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("service status must be an object");
  const item = value as Record<string, unknown>;
  if (item.contractVersion !== 1) throw new Error("unsupported service status version");
  if (!(["gateway", "chat"] as const).includes(item.service as never)) throw new Error("service status id is invalid");
  if (!(["ready", "degraded", "stopping"] as const).includes(item.state as never)) throw new Error("service status state is invalid");
  if (item.shutdownReadiness !== undefined && item.shutdownReadiness !== "ready" && item.shutdownReadiness !== "blocked") {
    throw new Error("service shutdown readiness is invalid");
  }
  return Object.freeze({ contractVersion: 1, service: item.service as TelaServiceId,
    instanceId: text(item.instanceId, "service status instance id"), state: item.state as ServiceStatus["state"],
    ...(item.detail === undefined ? {} : { detail: text(item.detail, "service status detail") }),
    ...(item.shutdownReadiness === undefined ? {} : { shutdownReadiness: item.shutdownReadiness as "ready" | "blocked" }) });
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}

export function parseChatCapabilityContract(value: unknown, field = "Chat capability"): ChatCapabilityContract {
  const item = object(value, field);
  const inputSchema = Object.freeze({ ...object(item.inputSchema, `${field} input schema`) });
  return Object.freeze({
    capability: text(item.capability, `${field} name`),
    description: typeof item.description === "string" ? item.description : "",
    inputSchema,
    ...(item.semantics === undefined ? {} : { semantics: parseChatCapabilitySemantics(item.semantics) }),
  });
}

/** Private, exact-slot, content-free inspection. No chat id/title/URL or mutation authority. */
